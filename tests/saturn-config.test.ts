import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openSqliteStore } from '@saturn-universe/storage';
import type {
  RunId,
  ToolExecution,
  ToolContext,
  WorkspaceId,
  SessionId,
  CommandId,
} from '@saturn-universe/core';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { createSaturnConfigTool } from '../apps/runtime-host/src/saturn-config.js';
import { editTeamSettings, undoTeamEdit } from '../apps/runtime-host/src/team-config-edit.js';
import {
  sendHostCmd,
  stubHostEnvProbe,
  waitForRunTerminal,
  writeFixtureCatalog,
} from './fixtures/host-harness.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('preserves comments and CRLF, supports missing tables and refuses ambiguous multiline content', () => {
  for (const before of [
    'version = 1',
    '# note\r\n[modes."default@1".team]\r\n default_concurrency = 2  # keep\r\n',
    "[modes.'default@1'.team]\nmax_concurrency=1_0\n",
  ]) {
    const after = editTeamSettings(before, 'default@1', { default_concurrency: 7, max_concurrency: 9 });
    expect(after.text).toContain('7');
    if (before.includes('# keep')) expect(after.text).toContain(' default_concurrency = 7  # keep\r\n');
    expect(undoTeamEdit(after.text, after.edits)).toBe(before);
  }
  expect(() =>
    editTeamSettings('x = """\n[modes."default@1".team]\ndefault_concurrency = 3\n"""', 'default@1', {
      default_concurrency: 8,
    }),
  ).toThrow();
});

it('requires local approval even with full permissions and restores the exact file after restart', async () => {
  const dir = await mkdtemp(path.resolve('.tmp/config-approval-'));
  const root = path.join(dir, 'workspace'),
    home = path.join(dir, 'home');
  await mkdir(root);
  await mkdir(home);
  stubHostEnvProbe(root);
  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('SATURN_CONFIG_TEST_KEY', 'secret-value');
  const file = path.join(home, 'config.toml');
  let next: Record<string, unknown> | undefined;
  const fixture = await modelFixture(() => {
    if (!next) return { response: nativeResponse([textItem('Done', 'final_answer', 'done')]) };
    const input = next;
    next = undefined;
    return { response: nativeResponse([callItem('saturn_config', JSON.stringify(input), 'config')]) };
  });
  await writeFixtureCatalog(file, fixture, {
    credentialEnv: 'SATURN_CONFIG_TEST_KEY',
    extraCatalog: { modes: { 'default@1': { team: { default_concurrency: 2, max_concurrency: 5 } } } },
  });
  const original = (await readFile(file, 'utf8')) + '\n# private-comment-123\n';
  await writeFile(file, original);
  const open = () =>
    openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
  let store = await open();
  let host = await composeRuntime(store, root, {});
  const restart = async () => {
    await host.close();
    await store.close();
    store = await open();
    host = await composeRuntime(store, root, {});
    await host.recover();
  };
  let workspaceId: WorkspaceId;
  const submit = async (action: string, values: Record<string, unknown> = {}) => {
    next = { action, ...values };
    const { sessionId } = (await sendHostCmd(host, {
      type: 'session.create',
      workspaceId,
      title: 'Change',
    })) as { sessionId: SessionId };
    const { runId } = (await sendHostCmd(host, {
      type: 'run.submit',
      input: { workspaceId, sessionId, permissionMode: 'full', content: [{ type: 'text', text: action }] },
    })) as { runId: RunId };
    await expect
      .poll(async () => (await store.stateReader.run(runId)).status, { timeout: 6000 })
      .toMatch(/paused|completed|failed/);
    return runId;
  };
  const read = async (runId: RunId) => {
    const result = (await sendHostCmd(host, { type: 'run.query', runId })) as { tools: ToolExecution[] };
    return result.tools[0]!;
  };
  const decide = async (runId: RunId, approved: boolean) => {
    const call = await read(runId);
    expect(call.approval?.status).toBe('pending');
    await sendHostCmd(host, {
      type: 'tool.approval.resolve',
      decision: {
        approvalId: call.approval!.request.approvalId,
        toolCallId: call.call.id,
        approved,
        decidedAt: new Date().toISOString(),
        decidedBy: 'local',
        reason: 'fixture',
      },
    });
    expect((await waitForRunTerminal(store, runId)).status).toBe('completed');
    return (await read(runId)).result;
  };
  const values = { defaultConcurrency: 8, maxConcurrency: 9 };
  try {
    await host.recover();
    ({ workspaceId } = (await sendHostCmd(host, {
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    })) as { workspaceId: WorkspaceId });
    const preview = await read(await submit('preview', values));
    expect(preview.result).toMatchObject({
      effect: 'none',
      outcome: { status: 'success', data: { applied: false, after: { defaultConcurrency: 8, ceiling: 9 } } },
    });
    expect((await read(await submit('validate', { defaultConcurrency: 12 }))).result?.outcome.status).toBe(
      'error',
    );
    expect(await decide(await submit('apply', values), false)).toMatchObject({ effect: 'none' });
    expect(await readFile(file, 'utf8')).toBe(original);
    const stale = await submit('apply', values);
    await writeFile(file, original + '# external edit\n');
    expect(await decide(stale, true)).toMatchObject({ effect: 'none' });
    expect(await readFile(file, 'utf8')).toBe(original + '# external edit\n');
    await writeFile(file, original);
    const run = await submit('apply', values);
    const approval = (await read(run)).approval!.request;
    expect(approval.reason).toContain('default_concurrency 2 → 8');
    expect(approval.reason).toContain('max_concurrency 5 → 9');
    await expect(
      host.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        actor: {
          kind: 'user',
          id: 'remote',
          memberId: 'external',
          deviceId: 'test',
          name: 'lead',
          role: 'lead',
        },
        command: {
          type: 'tool.approval.resolve',
          decision: {
            approvalId: approval.approvalId,
            toolCallId: approval.toolCallId,
            approved: true,
            reason: 'remote',
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'REMOTE_FORBIDDEN' });
    const pending = await store.toolReader.read(approval.toolCallId);
    const recover = async () => {
      const handler = createSaturnConfigTool(
        {
          environmentReader: store.environmentReader,
          toolReader: {
            ...store.toolReader,
            pending: async () => [
              {
                ...pending,
                approval: {
                  status: 'approved',
                  request: approval,
                  decision: {
                    approvalId: approval.approvalId,
                    toolCallId: approval.toolCallId,
                    approved: true,
                    reason: 'fixture',
                    decidedBy: 'local',
                    decidedAt: new Date().toISOString(),
                  },
                },
              },
            ],
          },
        },
        root,
        'default@1',
        file,
        'user',
      ).handler;
      return handler.reconcile!(pending.executionKey, { turnId: pending.turnId } as ToolContext, {
        action: 'apply',
        ...values,
      });
    };
    expect(await recover()).toMatchObject({ kind: 'not_applied' });
    await restart();
    expect(await decide(run, true)).toMatchObject({ effect: 'applied', outcome: { status: 'success' } });
    expect(await recover()).toMatchObject({ kind: 'completed', result: { effect: 'applied' } });
    const changed = await readFile(file, 'utf8');
    expect(changed).toContain('# private-comment-123');
    expect(changed).not.toBe(original);
    expect((await store.environmentReader.load(run)).config.teamDefaultConcurrency).toBe(2);
    const saved = await readdir(path.join(home, 'config-changes'));
    expect(saved).toHaveLength(1);
    expect(await readFile(path.join(home, 'config-changes', saved[0]!), 'utf8')).not.toContain(
      'private-comment',
    );
    await restart();
    const repeated = await submit('apply', values);
    expect((await store.environmentReader.load(repeated)).config.teamDefaultConcurrency).toBe(8);
    expect((await read(repeated)).result).toMatchObject({
      effect: 'none',
      outcome: { data: { changed: false } },
    });
    await writeFile(file, changed + '# keep\n');
    expect((await read(await submit('rollback'))).result?.outcome.status).toBe('error');
    expect(await readFile(file, 'utf8')).toBe(changed + '# keep\n');
    await writeFile(file, changed);
    expect(await decide(await submit('rollback'), true)).toMatchObject({ effect: 'applied' });
    expect(await readFile(file, 'utf8')).toBe(original);
    expect(JSON.stringify(fixture.requests.map((r) => r.body))).not.toContain('private-comment-123');
  } finally {
    await host.close();
    await store.close();
    await fixture.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
