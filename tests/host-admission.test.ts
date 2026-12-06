import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import type {
  CommandId,
  EventPosition,
  HostCommand,
  RunId,
  RunProgressPage,
  RunTimelinePage,
  SessionId,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { validHostCommandResult } from '@saturn-universe/protocol';
import { openSqliteStore } from '@saturn-universe/storage';
import { renderConversationEvent } from '../apps/cli/src/renderer.js';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { runProgress } from '../apps/runtime-host/src/progress.js';
import {
  formatProviderCatalog,
  parseProviderCatalog,
  profileModel,
} from '../apps/runtime-host/src/provider-catalog.js';
import { createCommandHandler } from '@saturn-universe/runtime';
import { command, config, event, hash } from './fixtures/event-fixtures.js';
import { modelFixture } from './fixtures/responses-fixtures.js';

beforeEach(() => {
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
});
afterEach(() => vi.unstubAllEnvs());

async function createRoot() {
  const root = await mkdtemp(path.resolve('.tmp/audit-host-admission-'));
  vi.stubEnv('SATURN_HOME', path.join(root, 'home'));
  return root;
}

async function fixture(configured = false, baseURL = 'http://127.0.0.1:50000/v1') {
  const root = await createRoot();
  vi.stubEnv('AUDIT_HOST_SYNTHETIC_KEY', 'synthetic-audit-key');
  if (configured) {
    await mkdir(path.join(root, '.saturn'));
    await writeFile(
      path.join(root, '.saturn/config.toml'),
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'fixture',
          profiles: {
            fixture: {
              provider_id: 'fixture',
              revision: '1',
              codec_version: 1,
              base_url: baseURL,
              model_id: 'fixed',
              credential_ref: 'env:AUDIT_HOST_SYNTHETIC_KEY',
            },
          },
        }),
      ),
    );
  }
  const store = await openSqliteStore({
    filename: path.join(root, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  const host = await composeRuntime(store, root);
  const send = (command: HostCommand, commandId = randomUUID() as CommandId) =>
    host.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId,
      command,
    });
  const { workspaceId } = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
    workspaceId: WorkspaceId;
  };
  const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'audit' })) as {
    sessionId: SessionId;
  };
  return {
    root,
    store,
    host,
    send,
    workspaceId,
    sessionId,
    async close() {
      await host.close();
      await store.close();
    },
  };
}

it('rejects an explicit model before admission when no Provider is configured', async () => {
  const f = await fixture();
  try {
    const before = await f.store.head();
    for (const selection of [{ model: config.model }, { config }]) {
      const commandId = randomUUID() as CommandId;
      await expect(
        f.send(
          {
            type: 'run.submit',
            input: {
              workspaceId: f.workspaceId,
              sessionId: f.sessionId,
              content: [{ type: 'text', text: 'audit' }],
              ...selection,
            },
          },
          commandId,
        ),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      expect(await f.store.receipt(commandId)).toBeNull();
    }
    expect(await f.store.head()).toBe(before);
  } finally {
    await f.close();
  }
});

it('rejects conflicting and empty Run selectors before admission', async () => {
  const f = await fixture(true);
  try {
    for (const input of [
      { profile: 'fixture', model: config.model },
      { profile: 'fixture', config },
      { profile: '' },
      { taskProfile: '   ' },
    ]) {
      const commandId = randomUUID() as CommandId;
      await expect(
        f.send(
          {
            type: 'run.submit',
            input: {
              workspaceId: f.workspaceId,
              sessionId: f.sessionId,
              content: [{ type: 'text', text: 'audit' }],
              ...input,
            },
          },
          commandId,
        ),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      expect(await f.store.receipt(commandId)).toBeNull();
    }
  } finally {
    await f.close();
  }
});

it('rejects a file as working directory without creating a Run or invoking a model', async () => {
  const f = await fixture(true);
  try {
    const filename = path.join(f.root, 'not-a-directory.txt');
    await writeFile(filename, 'audit fixture');
    const before = await f.store.head();
    await expect(
      f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'audit' }],
          workingDirectoryUri: pathToFileURL(filename).href,
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND' });
    expect(await f.store.head()).toBe(before);
    expect(Object.keys((await f.store.snapshot()).state.runs)).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('accepts an internal working directory named with two dots and rejects a sibling root', async () => {
  const model = await modelFixture();
  try {
    const f = await fixture(true, model.baseURL);
    try {
      const inside = path.join(f.root, '..fixtures');
      await mkdir(inside);
      const outside = await mkdtemp(path.join(path.dirname(f.root), 'audit-host-outside-'));
      const submit = (workingDirectory: string) =>
        f.send({
          type: 'run.submit',
          input: {
            workspaceId: f.workspaceId,
            sessionId: f.sessionId,
            content: [{ type: 'text', text: 'audit' }],
            workingDirectoryUri: pathToFileURL(workingDirectory).href,
          },
        });
      await expect(submit(outside)).rejects.toMatchObject({ code: 'INVALID_COMMAND' });
      const { runId } = (await submit(inside)) as { runId: RunId };
      const environment = await f.store.environmentReader.load(runId);
      expect(environment.workingDirectory).toBe(pathToFileURL(inside).href);
    } finally {
      await f.close();
    }
  } finally {
    await model.close();
  }
});

it('pages run progress and timeline across unrelated events without reading the global event log', async () => {
  const f = await fixture();
  try {
    const admission = createCommandHandler({
      commit: f.store,
      reader: f.store,
      receipt: (id, value) => f.store.receipt(id, value),
      hash,
      id: randomUUID,
      now: () => new Date().toISOString(),
      epoch: f.store.epoch,
      rootUri: pathToFileURL(f.root).href,
    });
    const { runId, turnId, cursor } = (await admission.handle(randomUUID() as CommandId, {
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'audit' }],
        config,
      },
    })) as { runId: RunId; turnId: TurnId; cursor: EventPosition };
    const submitted = (await runProgress(f.store, {
      type: 'run.progress',
      runId,
      after: '0' as EventPosition,
      limit: 32,
      interactive: true,
    })) as { events: { type: string; messageId?: string }[] };
    const input = submitted.events.find((entry) => entry.type === 'message.user.added');
    expect(input?.messageId).toEqual(expect.any(String));
    const history = await f.send({
      type: 'session.history',
      sessionId: f.sessionId,
      through: cursor,
      limit: 1,
    });
    expect(history).toMatchObject({
      messages: [{ id: input?.messageId, runId, role: 'user', text: 'audit' }],
    });
    for (let index = 0; index < 80; index++)
      await f.send({ type: 'session.create', workspaceId: f.workspaceId, title: 'unrelated' });
    const binding = Object.values((await f.store.snapshot()).state.bindings)[0]!;
    const route = {
      kind: 'agent_session' as const,
      workspaceId: f.workspaceId,
      sessionId: f.sessionId,
      runId,
      agentId: binding.agentId,
      agentSessionId: binding.agentSessionId,
    };
    const runScope = { kind: 'run' as const, workspaceId: f.workspaceId, sessionId: f.sessionId, runId };
    await command(f.store, [
      event('run.started', runScope, { startedAt: new Date().toISOString() }),
      event('turn.started', route, { turnId, startedAt: new Date().toISOString() }),
    ]);
    const global = vi.spyOn(f.store, 'readGlobal');
    const pages = vi.spyOn(f.store, 'readRunPage');
    const first = await runProgress(f.store, { type: 'run.progress', runId, after: cursor, limit: 1 });
    expect(first).toMatchObject({ hasMore: true, events: [{ type: 'run.started' }] });
    const next = await runProgress(f.store, {
      type: 'run.progress',
      runId,
      after: (first as { cursor: EventPosition }).cursor,
      limit: 1,
    });
    expect(next).toMatchObject({ hasMore: false, events: [{ type: 'turn.started' }] });
    expect((next as { cursor: string }).cursor).toBe((next as { through: string }).through);

    await command(
      f.store,
      Array.from({ length: 32 }, (_, index) =>
        event('run.plugin.availability', runScope, {
          block: index % 2 === 0 ? { code: 'PLUGIN_VERSION_UNAVAILABLE', message: 'Unavailable' } : null,
        }),
      ),
    );
    const timeline = { type: 'run.timeline', runId, after: cursor } as const;
    const firstTimeline = (await f.send(timeline)) as unknown as RunTimelinePage;
    expect(validHostCommandResult(timeline, firstTimeline)).toBe(true);
    expect(firstTimeline.events).toHaveLength(32);
    expect(firstTimeline.nextAfter).toBe(firstTimeline.events.at(-1)?.position);
    if (firstTimeline.nextAfter === undefined) throw new Error('Expected a timeline continuation');
    const resume = { ...timeline, after: firstTimeline.nextAfter };
    const lastTimeline = await f.send(resume);
    expect(validHostCommandResult(resume, lastTimeline)).toBe(true);
    expect(lastTimeline).toMatchObject({ events: [{ type: 'run.plugin.availability', pluginBlock: null }] });
    expect(lastTimeline).not.toHaveProperty('nextAfter');
    expect(global).not.toHaveBeenCalled();
    expect(pages).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});

it.each([
  {
    message: 'spawn_team reused member ID "worker-1". Use a fresh ID.',
    detail: 'spawn_team reused member ID "worker-1"',
  },
  {
    message: 'spawn_team exceeded the Run limit of 2 workers (0 remaining).',
    detail: 'spawn_team exceeded the Run limit of 2 workers',
  },
  { message: 'spawn_team reused member ID "invalid\u001b[31m"' },
  { message: 'Worker route failed: internal details' },
  {
    message: 'Explicit diagnostic detail',
    diagnosticId: 'diagnostic-1',
    detail: 'Explicit diagnostic detail',
  },
])('publishes a safe team Run failure detail for $message', async ({ message, detail, diagnosticId }) => {
  const f = await fixture();
  try {
    const admission = createCommandHandler({
      commit: f.store,
      reader: f.store,
      receipt: (id, value) => f.store.receipt(id, value),
      hash,
      id: randomUUID,
      now: () => new Date().toISOString(),
      epoch: f.store.epoch,
      rootUri: pathToFileURL(f.root).href,
    });
    const { runId, turnId, cursor } = (await admission.handle(randomUUID() as CommandId, {
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'audit' }],
        config,
      },
    })) as { runId: RunId; turnId: TurnId; cursor: EventPosition };
    const { agentId, agentSessionId } = Object.values((await f.store.snapshot()).state.bindings)[0]!;
    const scope = { kind: 'run' as const, workspaceId: f.workspaceId, sessionId: f.sessionId, runId };
    const route = { ...scope, kind: 'agent_session' as const, agentId, agentSessionId };
    const error = {
      code: 'INVALID_TEAM_CONFIG',
      message,
      retryable: false,
      ...(diagnosticId ? { diagnosticId } : {}),
    };
    const { chargedUsage: usage } = await f.store.stateReader.run(runId);
    const failed = event('run.failed', scope, { error, usage });
    await command(f.store, [
      event('run.started', scope, { startedAt: new Date().toISOString() }),
      event('turn.failed', route, { turnId, error, usage }),
      failed,
    ]);
    const progress = { type: 'run.progress', runId, after: cursor, limit: 8, interactive: true } as const;
    const result = await f.send(progress);
    expect(validHostCommandResult(progress, result)).toBe(true);
    const failure = (result as unknown as RunProgressPage).events.find(({ type }) => type === 'run.failed');
    expect(failure).toHaveProperty('error', {
      code: error.code,
      diagnosticId: diagnosticId ?? failed.id,
      ...(detail ? { message: detail } : {}),
    });
    expect(renderConversationEvent(failure!)?.text).toBe(
      `运行失败 · INVALID_TEAM_CONFIG${detail ? ` · ${detail}` : ''}`,
    );
  } finally {
    await f.close();
  }
});

it('lets per-run profile or model selectors override a Host startup taskProfile while rejecting invalid combinations', async () => {
  const fixtureModel = await modelFixture();
  const root = await createRoot();
  vi.stubEnv('AUDIT_HOST_SYNTHETIC_KEY', 'synthetic-audit-key');
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'primary',
    profiles: {
      primary: {
        provider_id: 'primary',
        revision: '1',
        codec_version: 1,
        base_url: fixtureModel.baseURL,
        model_id: 'fixed',
        credential_ref: 'env:AUDIT_HOST_SYNTHETIC_KEY',
        capabilities: fixtureModel.profile.models.fixed,
      },
      secondary: {
        provider_id: 'secondary',
        revision: '1',
        codec_version: 1,
        base_url: fixtureModel.baseURL,
        model_id: 'fixed',
        credential_ref: 'env:AUDIT_HOST_SYNTHETIC_KEY',
        capabilities: fixtureModel.profile.models.fixed,
      },
      task: {
        provider_id: 'task',
        revision: '1',
        codec_version: 1,
        base_url: fixtureModel.baseURL,
        model_id: 'fixed',
        credential_ref: 'env:AUDIT_HOST_SYNTHETIC_KEY',
        capabilities: fixtureModel.profile.models.fixed,
      },
    },
    task_profiles: { review: 'task' },
  });
  await mkdir(path.join(root, '.saturn'));
  await writeFile(path.join(root, '.saturn/config.toml'), formatProviderCatalog(catalog));
  const store = await openSqliteStore({
    filename: path.join(root, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  const host = await composeRuntime(store, root, { taskProfile: 'review' });
  const send = (inputCommand: HostCommand, commandId = randomUUID() as CommandId) =>
    host.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId,
      command: inputCommand,
    });
  try {
    const { workspaceId } = (await send({
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    })) as { workspaceId: WorkspaceId };
    const secondary = catalog.profiles.find((p) => p.name === 'secondary')!;
    const submitAndWait = async (extra: Record<string, unknown>) => {
      const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'override' })) as {
        sessionId: SessionId;
      };
      const { runId } = (await send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          content: [{ type: 'text', text: 'OK' }],
          ...extra,
        },
      })) as { runId: RunId };
      for (let i = 0; i < 200; i++) {
        const state = await store.stateReader.run(runId);
        if (['completed', 'failed', 'cancelled'].includes(state.status)) {
          expect(state.status).toBe('completed');
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return (await store.environmentReader.load(runId)).config.model;
    };
    expect((await submitAndWait({})).providerId).toBe('task');
    expect((await submitAndWait({ profile: 'secondary' })).providerId).toBe('secondary');
    expect((await submitAndWait({ model: profileModel(secondary) })).providerId).toBe('secondary');
    const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'conflict' })) as {
      sessionId: SessionId;
    };
    await expect(
      send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          content: [{ type: 'text', text: 'OK' }],
          profile: 'secondary',
          taskProfile: 'review',
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    await expect(
      composeRuntime(store, root, { profile: 'missing', taskProfile: 'review' }),
    ).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
    });
  } finally {
    await host.close();
    await store.close();
    await fixtureModel.close();
  }
}, 15000);
