import { seedPackedHistory } from './fixtures/packed-history.js';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { RuntimeError } from '@saturn-universe/core';
import type {
  ApprovalId,
  CommandId,
  EventPosition,
  HostCommand,
  MemberActor,
  RunId,
  RunProgressPage,
  RuntimeEvent,
  SessionHistoryPage,
  SessionExportPage,
  SessionId,
  TeamState,
  TodoItem,
  ToolCallId,
  WorkspaceId,
} from '@saturn-universe/core';
import { openSqliteStore, readWorkspaceSessionPreview } from '@saturn-universe/storage';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { authorizeMemberScope } from '../apps/runtime-host/src/remote-access.js';
import {
  formatProviderCatalog,
  parseProviderCatalog,
  parseProviderToml,
} from '../apps/runtime-host/src/provider-catalog.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { extractSpawnTeamCall } from '../packages/runtime/src/team-loop.js';
import { Sqlite } from '../packages/storage/src/driver.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

const { startHost, hostCommand } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);

afterEach(() => vi.unstubAllEnvs());

const final = (text: string, id: string) => ({
  response: nativeResponse([textItem(text, 'final_answer', 'msg_' + id)]),
});
const call = (name: string, args: object, id: string) => ({
  response: nativeResponse([callItem(name, JSON.stringify(args), id)]),
});

function hostNodeScript(filename: string): string {
  return process.platform === 'win32'
    ? `& '${process.execPath.replaceAll("'", "''")}' '${filename}'`
    : `exec '${process.execPath.replaceAll("'", "'\\''")}' '${filename}'`;
}

async function setupTeamHost(
  handler: Parameters<typeof modelFixture>[0],
  options: {
    workspaceTools?: boolean;
    todoTools?: boolean;
    asyncCoordinator?: boolean;
    asyncWorkers?: boolean;
    concurrency?: number;
    maxDepth?: number;
    attempts?: number;
    diagnostics?: string[];
    workerRouting?: boolean;
    workerProfiles?: boolean;
    remoteWrite?: boolean;
    wallTimeMs?: number;
  } = {},
) {
  const fixture = await modelFixture(handler);
  const root = await mkdtemp(path.resolve('.tmp/v01-team-'));
  const home = await mkdtemp(path.resolve('.tmp/v01-team-home-'));
  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('SATURN_V01_TEAM_KEY', 'synthetic-v01-team-key');

  await mkdir(path.join(root, '.saturn'), { recursive: true });
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'main',
    workspace_tools: options.workspaceTools ?? false,
    run_defaults: {
      max_model_attempts: options.attempts ?? (options.asyncCoordinator ? 24 : 16),
      ...(options.wallTimeMs !== undefined ? { wall_time_ms: options.wallTimeMs } : {}),
      ...(options.asyncCoordinator ? { mode_ref: 'async@1', max_parallel_tools: 1 } : {}),
      ...(options.workerRouting ? { mode_ref: 'planner@1', max_total_tokens: 50000 } : {}),
    },
    modes: {
      ...(!options.asyncCoordinator && options.asyncWorkers !== undefined
        ? { 'default@1': { team: { async_workers: options.asyncWorkers } } }
        : {}),
      ...(options.todoTools
        ? { 'default@1': { tools: { allowed_tools: ['read_file', 'todo_write'] } } }
        : {}),
      ...(options.asyncCoordinator
        ? {
            'async@1': {
              display_name: 'Async Team Mode',
              ...(options.remoteWrite ? { remote_write: true } : {}),
              sandbox: { backend: 'host', scope: 'none' },
              team: {
                async_coordinator: true,
                default_concurrency: options.concurrency ?? 4,
                ...(options.asyncWorkers !== undefined ? { async_workers: options.asyncWorkers } : {}),
                ...(options.maxDepth !== undefined ? { max_depth: options.maxDepth } : {}),
              },
            },
          }
        : {}),
      ...(options.workerRouting
        ? {
            'planner@1': {
              tools: { workspace_tools: true },
              team: { max_depth: 2 },
              worker: { provider_id: 'worker-provider', max_total_tokens: 14000, max_turns: 1 },
            },
          }
        : {}),
    },
    profiles: {
      main: {
        provider_id: 'main-provider',
        ...(options.workerProfiles ? { pricing: { input_per_million: 21, output_per_million: 22 } } : {}),
        revision: '1',
        codec_version: 1,
        base_url: fixture.baseURL,
        model_id: 'fixed',
        credential_ref: 'env:SATURN_V01_TEAM_KEY',
        capabilities: fixture.profile.models.fixed,
      },
      ...(options.workerRouting || options.workerProfiles
        ? {
            fast: {
              provider_id: 'main-provider',
              revision: '1',
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: 'fast',
              credential_ref: 'env:SATURN_V01_TEAM_KEY',
              capabilities: fixture.profile.models.fixed,
            },
            light: {
              provider_id: 'worker-provider',
              revision: '1',
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: 'light',
              credential_ref: 'env:SATURN_V01_TEAM_KEY',
              capabilities: fixture.profile.models.fixed,
            },
            unavailable: {
              provider_id: 'unavailable-provider',
              revision: '1',
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: 'unavailable',
              credential_ref: 'env:SATURN_V01_FIXTURE_MISSING_KEY',
              capabilities: fixture.profile.models.fixed,
            },
          }
        : {}),
    },
    team_presets: {
      duo: {
        concurrency: 2,
        members: [
          { id: 'alpha', parent: 'main', task: 'Alpha handles {{prompt}}' },
          { id: 'beta', parent: 'main', task: 'Beta reviews {{prompt}}' },
        ],
      },
    },
  });
  await writeFile(path.join(root, '.saturn/config.toml'), formatProviderCatalog(catalog));

  const dbPath = path.join(workspaceDataDir(root), 'runtime.sqlite');
  let store = await openSqliteStore({ filename: dbPath, instanceId: randomUUID() });
  const { diagnostics } = options;
  const diagnosticDestination = diagnostics
    ? { write: (line: string) => void diagnostics.push(line) }
    : undefined;
  let host = await composeRuntime(store, root, {}, diagnosticDestination);

  const send = (command: HostCommand, commandId = randomUUID() as CommandId) =>
    host.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId,
      command,
    });
  const ws = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
    workspaceId: WorkspaceId;
  };
  const sess = (await send({
    type: 'session.create',
    workspaceId: ws.workspaceId,
    title: 'dynamic-team-test',
  })) as { sessionId: SessionId };

  return {
    root,
    fixture,
    get store() {
      return store;
    },
    get host() {
      return host;
    },
    send,
    workspaceId: ws.workspaceId,
    sessionId: sess.sessionId,
    async reopen() {
      const database = new Sqlite(dbPath, { readonly: true });
      const snapshot = path.join(root, '.saturn/restart.sqlite');
      try {
        // Capture the committed state before graceful shutdown can cancel a live driver.
        await database.backup(snapshot);
      } finally {
        database.close();
      }
      await host.close();
      await store.close();
      store = await openSqliteStore({ filename: snapshot, instanceId: randomUUID() });
      host = await composeRuntime(store, root, {}, diagnosticDestination);
      await host.recover();
    },
    async close() {
      await host.close();
      await store.close();
      await fixture.close();
    },
  };
}

it.each([false, true])(
  'keeps the original catalog and credential for a Worker spawned after a reload (workerProfile: %s)',
  async (override) => {
    const gate = deferred();
    const f = await setupTeamHost(
      async (_body, index) => {
        if (!index) {
          await gate.promise;
          return call(
            'spawn_team',
            { reason: 'Delegate', members: [{ id: 'helper', task: 'WORK_ITEM' }] },
            'spawn_late',
          );
        }
        return final('Done', 'item' + index);
      },
      { workspaceTools: true, workerRouting: !override, workerProfiles: true },
    );
    const submit = async () =>
      (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Organize a review.' }],
          ...(override && !f.fixture.requests.length ? { workerProfile: 'light' } : {}),
        },
      })) as { runId: RunId };
    try {
      const { runId } = await submit();
      await expect.poll(() => f.fixture.requests.length, { timeout: 5000 }).toBe(1);
      const config = path.join(f.root, '.saturn', 'config.toml');
      const initial = await readFile(config, 'utf8');
      vi.stubEnv('SATURN_V01_TEAM_KEY', 'synthetic-replacement-key');
      await writeFile(
        config,
        initial.replaceAll('light', 'new-light').replace('input_per_million = 21', 'input_per_million = 99'),
      );
      await f.host.refreshProviders();
      expect(f.host.status.providerReload).toEqual({ state: 'applied', generation: 2 });
      const usage = () => f.send({ type: 'session.usage', sessionId: f.sessionId });
      expect(await usage()).toMatchObject({ pricing: { inputPerMillion: 21 } });
      gate.resolve();
      await expect
        .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
        .toBe('completed');
      expect(f.fixture.requests.some((r) => r.body.model === 'light')).toBe(true);
      expect(
        f.fixture.requests.every((r) => r.headers.authorization === 'Bearer synthetic-v01-team-key'),
      ).toBe(true);
      await expect.poll(usage).not.toHaveProperty('pricing');
      const next = await submit();
      await expect
        .poll(async () => (await f.store.stateReader.run(next.runId)).status, { timeout: 10000 })
        .toBe('completed');
      expect(await usage()).toMatchObject({ pricing: { inputPerMillion: 99 } });
      expect(f.fixture.requests.at(-1)?.headers.authorization).toBe('Bearer synthetic-replacement-key');
      expect(JSON.stringify(await f.send({ type: 'session.export', sessionId: f.sessionId }))).not.toContain(
        'synthetic-',
      );
    } finally {
      gate.resolve();
      await f.close();
    }
  },
  30000,
);

it('preserves main roles across dynamic planning and previews only complete graphemes', async () => {
  const first = 'x'.repeat(118) + '👩🏽‍💻abc';
  const f = await setupTeamHost(
    async (body, index) => {
      if (!index) return final('BEFORE_TEAM', 'old');
      if (index === 1)
        return call(
          'spawn_team',
          { reason: 'Delegate', members: [{ id: 'helper', task: 'WORK_ITEM' }] },
          'spawn_a',
        );
      if (JSON.stringify((body.input as unknown[])[0]).includes('WORK_ITEM'))
        return final('HELPER_DONE', 'worker');
      return final('AFTER_TEAM', 'main_' + index);
    },
    { workspaceTools: true },
  );
  try {
    for (const text of [first, 'Organize one review.']) {
      const { runId } = (await f.send({
        type: 'run.submit',
        input: { workspaceId: f.workspaceId, sessionId: f.sessionId, content: [{ type: 'text', text }] },
      })) as { runId: RunId };
      await expect
        .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 7500 })
        .toBe('completed');
    }
    const preview = await f.send({ type: 'session.list' });
    expect(preview).toMatchObject([{ firstUserMessage: 'x'.repeat(118) + '…' }]);
    const page = (await f.send({
      type: 'session.export',
      sessionId: f.sessionId,
    })) as unknown as SessionExportPage;
    expect(JSON.stringify(page.records)).toContain(first);
    for (const label of ['BEFORE_TEAM', 'AFTER_TEAM', 'HELPER_DONE']) {
      const row = page.records.find(
        (r) => r.kind === 'message.assistant.added' && JSON.stringify(r.payload).includes(label),
      );
      expect(row).toMatchObject(
        label === 'HELPER_DONE'
          ? { memberId: 'helper', agentRole: 'worker' }
          : { memberId: 'main', agentRole: 'main' },
      );
    }
  } finally {
    await f.close();
  }
}, 15000);

it.each([
  { steer: false, asyncWorkers: undefined, restart: false, concurrency: 2 },
  { steer: true, asyncWorkers: undefined, restart: false, concurrency: 2 },
  { steer: true, asyncWorkers: undefined, restart: true, concurrency: 2 },
  { steer: true, asyncWorkers: true, restart: false, concurrency: 2 },
  { steer: true, asyncWorkers: undefined, restart: false, concurrency: 1 },
])(
  'integrates late nested reports once ($steer, $asyncWorkers, $restart, $concurrency)',
  async ({ steer, asyncWorkers, restart, concurrency }) => {
    const leaf = deferred();
    let started = 0;
    let integrated = 0;
    let delivered = 0;
    const f = await setupTeamHost(
      async (body, index) => {
        const input = JSON.stringify(body.input);
        if (input.includes('LEAF_TASK')) {
          started++;
          await leaf.promise;
          return final('EVIDENCE_902', 'leaf_' + index);
        }
        if (input.includes('PARENT_TASK')) {
          if (input.includes('EVIDENCE_902')) {
            integrated++;
            return final('SYNTHESIS_902', 'parent_' + index);
          }
          return final('Acknowledged', 'early_' + index);
        }
        if (input.includes('SYNTHESIS_902')) delivered++;
        return final(input.includes('SYNTHESIS_902') ? 'VERIFIED_902' : 'Missing evidence', 'root_' + index);
      },
      asyncWorkers === undefined ? {} : { asyncWorkers },
    );
    try {
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'ROOT_TASK' }],
          config: {
            team: {
              concurrency,
              members: [
                { id: 'lead', parent: 'main', task: 'PARENT_TASK' },
                { id: 'leaf', parent: 'lead', task: 'LEAF_TASK' },
              ],
            },
          },
        },
      })) as { runId: RunId };
      const team = async () => (await f.store.stateReader.team!(runId))!;
      await expect.poll(() => started, { timeout: 7500 }).toBe(1);
      if (steer) {
        expect(
          await f.send({ type: 'run.steer', runId, memberId: 'lead', content: 'Check the heading.' }),
        ).toMatchObject({ accepted: true });
        if (concurrency > 1) {
          await expect
            .poll(async () => (await team()).members.find((m) => m.id === 'lead')?.childWait, {
              timeout: 5000,
            })
            .toEqual({ memberIds: ['leaf'], mode: 'all' });
          expect((await team()).inbox).toHaveLength(0);
          if (restart) {
            await f.reopen();
            await expect.poll(() => started, { timeout: 7500 }).toBeGreaterThan(1);
          }
        }
      }
      leaf.resolve();
      await expect
        .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 7500 })
        .toBe('completed');
      const result = await team();
      expect([integrated, delivered]).toEqual([1, 1]);
      expect(result.inbox).toMatchObject([
        { from: 'leaf', to: 'lead', readAt: expect.anything() },
        { from: 'lead', to: 'main', readAt: expect.anything() },
      ]);
      const output = await f.send({ type: 'session.export', sessionId: f.sessionId });
      expect(JSON.stringify(output)).toContain('VERIFIED_902');
      const lead = result.members.find((m) => m.id === 'lead')!;
      const turns = steer && concurrency > 1 ? 2 : 1;
      expect(await f.store.sessionDetails(lead.agentSessionId as unknown as SessionId)).toMatchObject({
        turnCount: turns,
        stepCount: turns,
      });
    } finally {
      leaf.resolve();
      await f.close();
    }
  },
  30000,
);

it.each([
  [1, false, false],
  [2, false, true],
  [2, true, false],
] as const)(
  'continues the original Worker turn with %i slot(s), subtree stop %s and restart %s',
  async (concurrency, stopSubtree, restart) => {
    const child = deferred();
    const childUpdate = deferred();
    const readyToStop = deferred();
    let childStarted = false;
    let sawParentWork = false;
    let sawLiveChildUpdate = false;
    const assignment = restart
      ? 'ASYNC_CHILD_ASSIGNMENT ' + 'unit test '.repeat(900) + 'END_MARK'
      : 'ASYNC_CHILD_ASSIGNMENT';
    const f = await setupTeamHost(
      async (body) => {
        const input = body.input as { type: string; call_id?: string }[];
        const first = JSON.stringify(input[0]);
        const text = JSON.stringify(input);
        const output = (id: string) =>
          input.some((item) => item.type === 'function_call_output' && item.call_id === id);
        if (first.includes('ASYNC_CHILD_ASSIGNMENT')) {
          expect(first).toContain(assignment);
          childStarted = true;
          if (concurrency > 1 && !output('async_helper_progress'))
            return call('team_notify_parent', { message: 'ASYNC_CHILD_PROGRESS' }, 'async_helper_progress');
          childUpdate.resolve();
          await child.promise;
          return final('ASYNC_CHILD_EVIDENCE', 'async_child_done');
        }
        if (first.includes('ASYNC_PARENT_ASSIGNMENT')) {
          if (text.includes('ASYNC_CHILD_EVIDENCE'))
            return final('ASYNC_PARENT_SYNTHESIS', 'async_parent_done');
          if (output('async_parent_progress')) {
            sawLiveChildUpdate = text.includes('ASYNC_CHILD_PROGRESS');
            return call('team_wait', { memberIds: ['helper'] }, 'async_parent_wait');
          }
          if (output('async_parent_own_read')) {
            sawParentWork = text.includes('Parent work');
            if (concurrency > 1) await childUpdate.promise;
            return call('team_notify_parent', { message: 'ASYNC_PARENT_PROGRESS' }, 'async_parent_progress');
          }
          if (output('async_child_spawn'))
            return call('read_file', { path: 'parent.txt' }, 'async_parent_own_read');
          return call(
            'spawn_team',
            {
              members: [{ id: 'helper', task: assignment }],
            },
            'async_child_spawn',
          );
        }
        if (text.includes('ASYNC_PARENT_SYNTHESIS')) return final('Run completed', 'async_root_done');
        if (output('async_stop_subtree')) return final('Subtree stop requested', 'async_root_stopped');
        if (text.includes('ASYNC_PARENT_PROGRESS')) {
          if (!stopSubtree) return final('The child is still working', 'async_root_interim');
          await readyToStop.promise;
          return call(
            'team_stop_member',
            { memberId: 'parent', reason: 'End regression subtree' },
            'async_stop_subtree',
          );
        }
        return call(
          'spawn_team',
          {
            members: [{ id: 'parent', task: 'ASYNC_PARENT_ASSIGNMENT' }],
          },
          'async_parent_spawn',
        );
      },
      { asyncCoordinator: true, asyncWorkers: true, maxDepth: 2, concurrency, workspaceTools: true },
    );
    try {
      await writeFile(path.join(f.root, 'parent.txt'), 'Parent work');
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Coordinate one nested task.' }],
        },
      })) as { runId: RunId };
      await expect
        .poll(
          async () => {
            const team = await f.store.stateReader.team!(runId);
            return team?.members.find(({ id }) => id === 'parent')?.childWait;
          },
          { timeout: 7500 },
        )
        .toEqual({ memberIds: ['helper'], mode: 'all' });
      expect(sawParentWork).toBe(true);
      expect(sawLiveChildUpdate).toBe(concurrency > 1);
      await expect.poll(() => childStarted).toBe(true);
      const joined = await f.store.stateReader.team!(runId);
      const parent = joined!.members.find(({ id }) => id === 'parent')!;
      const first = await f.store.stateReader.turn(parent.turnId!);
      const attempts = await f.store.stateReader.modelAttempts(first.id);
      expect(
        attempts
          .filter(({ status }) => status === 'responded')
          .flatMap((attempt) =>
            'response' in attempt ? attempt.response.toolCalls.map(({ toolName }) => toolName) : [],
          ),
      ).toEqual(['spawn_team', 'read_file', 'team_notify_parent', 'team_wait']);
      expect(
        joined?.inbox.some(
          ({ from, to, messageId }) => from === 'parent' && to === 'main' && !messageId.startsWith('notify:'),
        ),
      ).toBe(false);
      if (stopSubtree) readyToStop.resolve();
      else {
        await expect
          .poll(async () => {
            const team = await f.store.stateReader.team!(runId);
            return team?.members.find(({ id }) => id === 'main')?.status;
          })
          .toBe('completed');
        if (restart) {
          childStarted = false;
          await f.reopen();
          await expect.poll(() => childStarted, { timeout: 7500 }).toBe(true);
          const resumed = await f.store.stateReader.team!(runId);
          expect(resumed?.members.filter(({ id }) => id === 'helper')).toHaveLength(1);
          expect(resumed?.members.find(({ id }) => id === 'parent')?.childWait).toEqual(parent.childWait);
        }
        child.resolve();
      }
      await expect
        .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 7500 })
        .toBe('completed');
      const team = await f.store.stateReader.team!(runId);
      expect(
        team?.inbox.filter(
          ({ from, to, messageId }) => from === 'parent' && to === 'main' && !messageId.startsWith('notify:'),
        ),
      ).toHaveLength(1);
      if (stopSubtree)
        expect(team?.members.slice(1).map(({ status }) => status)).toEqual(['stopped', 'stopped']);
      else
        expect(
          team?.inbox
            .filter(({ from, to }) => from === 'helper' && to === 'parent')
            .every(({ readAt }) => readAt),
        ).toBe(true);
    } finally {
      child.resolve();
      childUpdate.resolve();
      readyToStop.resolve();
      await f.close();
    }
  },
  20000,
);

it.each([
  ['strict', false, false],
  ['default', false, true],
  ['full', false, false],
  ['default', true, false],
] as const)(
  'exposes ask_operator only with interactive default permissions (%s, non-interactive %s)',
  async (permissionMode, nonInteractive, visible) => {
    const f = await setupTeamHost(() => final('Completed.', 'operator_availability'), {
      asyncCoordinator: true,
    });
    try {
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Check tool availability.' }],
          permissionMode,
          nonInteractive,
        },
      })) as { runId: RunId };
      await expect.poll(async () => (await f.store.stateReader.run(runId)).status).toBe('completed');
      expect(JSON.stringify(f.fixture.requests[0]!.body.tools).includes('ask_operator')).toBe(visible);
    } finally {
      await f.close();
    }
  },
);

async function restoreWorker(rotated: boolean) {
  let spawned = false;
  let workerSawConfirmation = false;
  const f = await setupTeamHost(
    (body) => {
      const input = body.input as { type: string; call_id?: string; output?: string }[];
      const output = input.find(
        ({ type, call_id }) => type === 'function_call_output' && call_id === 'external',
      );
      if (output) {
        workerSawConfirmation = output.output?.includes('external_complete') ?? false;
        return final('Operator confirmed. Worker finished.', 'worker_answered');
      }
      if (input.some(({ type }) => type === 'function_call_output'))
        return final('Coordinator finished.', 'coordinator');
      const history = JSON.stringify(input);
      if (history.includes('OPERATOR EXTERNAL TASK'))
        return call(
          'ask_operator',
          { kind: 'external', prompt: 'Finish linking the account in the browser.' },
          'external',
        );
      if (history.includes('SIBLING INDEPENDENT TASK')) return final('Sibling finished.', 'sibling');
      if (!spawned && history.includes('Open external operator request')) {
        spawned = true;
        return call(
          'spawn_team',
          {
            reason: 'Run independently',
            concurrency: 1,
            members: [
              { id: 'alpha', parent: 'main', task: 'OPERATOR EXTERNAL TASK' },
              { id: 'beta', parent: 'main', task: 'SIBLING INDEPENDENT TASK' },
            ],
          },
          'spawn_operator',
        );
      }
      return final('Coordinator finished.', 'coordinator');
    },
    { asyncCoordinator: true, remoteWrite: true, workerProfiles: true },
  );
  try {
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Open external operator request' }],
        workerProfile: 'light',
        permissionMode: 'default',
      },
    })) as { runId: RunId };
    await expect
      .poll(
        async () => (await f.store.stateReader.team!(runId))?.members.map(({ id, status }) => [id, status]),
        { timeout: 8000 },
      )
      .toEqual(
        expect.arrayContaining([
          ['alpha', 'paused'],
          ['beta', 'completed'],
        ]),
      );
    const [waiting] = await f.store.pendingApprovals(runId);
    const { approvalId: requestId } = waiting!.approval!.request;
    expect(
      await f.send({ type: 'run.progress', runId, after: '0' as EventPosition, limit: 100 }),
    ).toMatchObject({
      pendingApprovals: [
        expect.objectContaining({
          approvalId: requestId,
          memberId: 'alpha',
          operator: { kind: 'external', prompt: 'Finish linking the account in the browser.' },
        }),
      ],
      events: expect.arrayContaining([
        expect.objectContaining({ type: 'operator.requested', agentSessionId: waiting!.agentSessionId }),
      ]),
    });
    if (rotated) vi.stubEnv('SATURN_V01_TEAM_KEY', 'synthetic-rotated-on-restart');
    await f.reopen();
    if (rotated) {
      await expect
        .poll(async () => (await f.store.stateReader.run(runId)).pluginBlock, { timeout: 8000 })
        .toBeDefined();
      await expect(f.send({ type: 'run.resume', runId })).rejects.toMatchObject({
        code: 'PLUGIN_VERSION_UNAVAILABLE',
      });
      // The coordinator may finish one last request while SQLite is copied.
      expect(
        f.fixture.requests.every((r) => r.headers.authorization === 'Bearer synthetic-v01-team-key'),
      ).toBe(true);
      return;
    }
    expect(await f.store.pendingApprovals(runId)).toMatchObject([
      {
        agentSessionId: waiting!.agentSessionId,
        turnId: waiting!.turnId,
        approval: { status: 'pending', request: { approvalId: requestId } },
      },
    ]);
    await expect(
      f.send({
        type: 'tool.approval.resolve',
        decision: {
          approvalId: requestId,
          toolCallId: waiting!.call.id,
          approved: true,
          decidedAt: new Date().toISOString(),
          decidedBy: 'local',
          reason: 'bypass',
        },
      }),
    ).rejects.toMatchObject({ code: 'OPERATOR_RESPONSE_REQUIRED' });
    await expect(
      f.send({
        type: 'operator.respond',
        runId,
        requestId,
        response: { kind: 'text', text: 'wrong kind' },
      }),
    ).rejects.toMatchObject({ code: 'OPERATOR_RESPONSE_INVALID' });
    const lead: MemberActor = {
      kind: 'user',
      id: 'lead',
      memberId: 'lead',
      deviceId: 'lead-device',
      name: 'Lead',
      role: 'lead',
    };
    const command = {
      type: 'operator.respond',
      runId,
      requestId,
      response: { kind: 'external_complete' },
    } as const;
    const { sessionId: otherSessionId } = (await f.send({
      type: 'session.create',
      workspaceId: f.workspaceId,
      title: 'Separate Run',
    })) as { sessionId: SessionId };
    const { runId: otherRunId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: otherSessionId,
        content: [{ type: 'text', text: 'Independent session.' }],
      },
    })) as { runId: RunId };
    await expect(f.send({ ...command, runId: otherRunId })).rejects.toMatchObject({
      code: 'OPERATOR_REQUEST_NOT_FOUND',
    });
    const envelope = {
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    } as const;
    await expect(
      authorizeMemberScope(f.store, {
        ...envelope,
        actor: lead,
        memberScope: { sessionIds: ['other-session'] },
      }),
    ).rejects.toMatchObject({ code: 'REMOTE_FORBIDDEN' });
    await expect(
      f.host.handle({ ...envelope, actor: { ...lead, role: 'collaborator' } }),
    ).rejects.toMatchObject({ code: 'REMOTE_FORBIDDEN' });
    const receipt = await f.host.handle({ ...envelope, actor: lead });
    expect(receipt).toMatchObject({ requestId, runId, outcome: 'resolved' });
    expect(await f.host.handle({ ...envelope, actor: lead })).toEqual(receipt);
    expect(
      await f.host.handle({ ...envelope, commandId: randomUUID() as CommandId, actor: lead }),
    ).toMatchObject({ outcome: 'already_processed' });
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 8000 })
      .toBe('completed');
    const settled = await f.store.toolReader.read(waiting!.call.id);
    expect(settled).toMatchObject({
      agentSessionId: waiting!.agentSessionId,
      turnId: waiting!.turnId,
      status: 'settled',
      result: { outcome: { status: 'success', data: { kind: 'external_complete' } } },
    });
    expect(workerSawConfirmation).toBe(true);
    const frozen = await f.store.environmentReader.load(runId, waiting!.agentSessionId);
    expect(frozen.config.model).toMatchObject({ providerId: 'worker-provider', modelId: 'light' });
  } finally {
    await f.close();
  }
}
it.each([false, true])(
  'restores paused Workers with original credentials (rotated: %s)',
  restoreWorker,
  25000,
);

it.each(['cancel', 'expire'] as const)(
  'settles an operator choice request when it expires or is cancelled (%s)',
  async (finish) => {
    let asked = false;
    const f = await setupTeamHost(
      () => {
        if (asked) return final('Operator request closed.', 'operator_closed');
        asked = true;
        return call(
          'ask_operator',
          {
            kind: 'choice',
            prompt: 'Select a configuration.',
            options: [
              { id: 'low', label: 'Low' },
              { id: 'high', label: 'High' },
            ],
          },
          'choose_operator',
        );
      },
      { ...(finish === 'expire' ? { wallTimeMs: 1500 } : {}) },
    );
    try {
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Request a choice.' }],
          permissionMode: 'default',
        },
      })) as { runId: RunId };
      await expect
        .poll(async () => (await f.store.pendingApprovals(runId)).length, { timeout: 6000 })
        .toBe(1);
      const [waiting] = await f.store.pendingApprovals(runId);
      const requestId = waiting!.approval!.request.approvalId;
      if (finish === 'cancel') {
        await expect(
          f.send({
            type: 'operator.respond',
            runId,
            requestId,
            response: { kind: 'choice', optionId: 'invalid' },
          }),
        ).rejects.toMatchObject({ code: 'OPERATOR_RESPONSE_INVALID' });
        await f.send({ type: 'operator.respond', runId, requestId, response: { kind: 'cancel' } });
      }
      await expect
        .poll(async () => (await f.store.toolReader.read(waiting!.call.id)).status, { timeout: 7000 })
        .toBe('settled');
      const code = finish === 'cancel' ? 'OPERATOR_REQUEST_CANCELLED' : 'OPERATOR_REQUEST_EXPIRED';
      expect((await f.store.toolReader.read(waiting!.call.id)).result?.outcome).toMatchObject({
        status: 'denied',
        error: { code },
      });
      if (finish === 'expire')
        await expect(
          f.send({
            type: 'operator.respond',
            runId,
            requestId,
            response: { kind: 'choice', optionId: 'low' },
          }),
        ).rejects.toMatchObject({ code });
    } finally {
      await f.close();
    }
  },
  15000,
);

it('rejects unavailable worker profiles before submission and freezes a local route for static workers', async () => {
  const f = await setupTeamHost((_body, index) => final('Done', 'route' + index), { workerRouting: true });
  const input = {
    workspaceId: f.workspaceId,
    sessionId: f.sessionId,
    content: [{ type: 'text' as const, text: 'Review' }],
  };
  try {
    for (const [workerProfile, code] of [
      ['missing', 'INVALID_CONFIG'],
      [' ', 'INVALID_CONFIG'],
      ['unavailable', 'CREDENTIAL_UNAVAILABLE'],
    ] as const) {
      await expect(f.send({ type: 'run.submit', input: { ...input, workerProfile } })).rejects.toMatchObject({
        code,
      });
    }
    expect(f.fixture.requests).toHaveLength(0);
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        ...input,
        workerProfile: 'fast',
        config: {
          team: {
            members: [
              { id: 'inherited', parent: 'main', task: 'Review' },
              {
                id: 'explicit',
                parent: 'main',
                task: 'Check',
                providerId: 'worker-provider',
                modelId: 'light',
              },
            ],
          },
        },
      },
    })) as { runId: RunId };
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');
    const { config } = await f.store.environmentReader.load(runId);
    expect(config.model.providerSnapshot).toBeTruthy();
    expect(config.workerModel).toMatchObject({
      modelId: 'fast',
      providerSnapshot: config.model.providerSnapshot,
    });
    expect(f.fixture.requests.map((r) => r.body.model).sort()).toEqual(['fast', 'fixed', 'light']);
  } finally {
    await f.close();
  }
}, 15000);

it('freezes static worker routes and limits before committing the Run', async () => {
  const f = await setupTeamHost(
    (body, index) => ({
      response: nativeResponse([textItem('ROUTE DONE', 'final_answer', `msg_route_${index}`)], {
        model: String(body.model),
      }),
    }),
    { workerRouting: true },
  );
  const input = {
    workspaceId: f.workspaceId,
    sessionId: f.sessionId,
    content: [{ type: 'text' as const, text: 'Use distinct worker routes' }],
  };
  try {
    await expect(
      f.send({
        type: 'run.submit',
        input: {
          ...input,
          config: {
            team: { members: [{ id: 'unknown', parent: 'main', task: 'Check', modelId: 'missing' }] },
          },
        },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_TEAM_CONFIG',
      message: expect.stringContaining('worker-provider/missing'),
    });
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        ...input,
        config: {
          team: {
            members: [
              { id: 'baseline', parent: 'main', task: 'Use the Run route', modeRef: 'default@1' },
              { id: 'light', parent: 'main', task: 'Use the Mode route', limits: { maxTurns: 2 } },
              {
                id: 'fast',
                parent: 'main',
                task: 'Override the Mode route',
                providerId: 'main-provider',
                modelId: 'fast',
              },
            ],
          },
        },
      },
    })) as { runId: RunId };
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');
    const team = (await f.store.stateReader.team?.(runId))!;
    const frozen = await Promise.all(
      team.members.map(async ({ id, agentSessionId }) => {
        const { config } = await f.store.environmentReader.load(runId, agentSessionId);
        return [
          id,
          { model: config.model, binding: config.providerBinding, limits: config.workerLimits },
        ] as const;
      }),
    );
    expect(Object.fromEntries(frozen)).toMatchObject({
      main: { model: { providerId: 'main-provider', modelId: 'fixed' } },
      baseline: { model: { providerId: 'main-provider', modelId: 'fixed' }, limits: undefined },
      light: {
        model: { providerId: 'worker-provider', modelId: 'light' },
        binding: { profileId: 'worker-provider' },
        limits: { maxTotalTokens: 14000, maxTurns: 2 },
      },
      fast: { model: { providerId: 'main-provider', modelId: 'fast' }, limits: { maxTurns: 1 } },
    });
    expect(f.fixture.requests.map(({ body }) => body.model).sort()).toEqual([
      'fast',
      'fixed',
      'fixed',
      'light',
    ]);
  } finally {
    await f.close();
  }
}, 15000);

it('continues other dynamic members within the Run budget after a worker reaches its restored token limit', async () => {
  const f = await setupTeamHost(
    (body, index) => {
      const model = String(body.model);
      const input = JSON.stringify((body.input as unknown[])[0]);
      if (model === 'light') {
        return {
          response: nativeResponse(
            [
              callItem(
                'edit_file',
                JSON.stringify({ path: 'sample.txt', old_text: 'before', new_text: 'after' }),
                'routing-edit',
              ),
            ],
            { model, usage: { input_tokens: 13990, output_tokens: 10, total_tokens: 14000 } },
          ),
        };
      }
      if (model === 'fast' || !input.includes('ROUTE_PLANNER') || index > 0)
        return {
          response: nativeResponse([textItem('ROUTE DONE', 'final_answer', `msg_route_${index}`)], { model }),
        };
      return {
        response: nativeResponse(
          [
            callItem(
              'spawn_team',
              JSON.stringify({
                reason: 'Independent tasks',
                concurrency: 2,
                members: [
                  { id: 'limited', task: 'Edit sample.txt' },
                  {
                    id: 'fast',
                    task: 'Prepare a report',
                    providerId: 'main-provider',
                    modelId: 'fast',
                    limits: { maxTotalTokens: 0, maxTurns: 0 },
                  },
                ],
              }),
              'routing-spawn',
            ),
          ],
          { model },
        ),
      };
    },
    { workerRouting: true },
  );
  try {
    await writeFile(path.join(f.root, 'sample.txt'), 'before\n');
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'ROUTE_PLANNER' }],
        config: { limits: { maxTurns: 4 } },
      },
    })) as { runId: RunId };
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('paused');
    const before = await f.store.stateReader.run(runId);
    const team = (await f.store.stateReader.team?.(runId))!;
    const limited = team.members.find(({ id }) => id === 'limited')!;
    const peer = team.members.find(({ id }) => id === 'fast')!;
    const { config } = await f.store.environmentReader.load(runId, limited.agentSessionId);
    expect(config).toMatchObject({
      model: { providerId: 'worker-provider', modelId: 'light' },
      providerBinding: { profileId: 'worker-provider' },
      workerLimits: { maxTotalTokens: 14000, maxTurns: 1 },
    });
    expect(before.workerBudgets?.[limited.agentSessionId]).toMatchObject({
      chargedUsage: { inputTokens: 13990, outputTokens: 10 },
      turnsStarted: 1,
      reservedTokens: 0,
    });
    const file = path.join(f.root, '.saturn/config.toml');
    const catalog = parseProviderToml(await readFile(file, 'utf8'));
    await writeFile(
      file,
      formatProviderCatalog({
        ...catalog,
        modes: {
          ...catalog.modes,
          'planner@1': {
            ...catalog.modes?.['planner@1'],
            worker: { provider_id: 'main-provider', model_id: 'fast', max_total_tokens: 0, max_turns: 5 },
          },
        },
      }),
    );
    await f.reopen();
    expect((await f.store.environmentReader.load(runId, limited.agentSessionId)).config).toEqual(config);
    expect((await f.store.stateReader.run(runId)).workerBudgets).toEqual(before.workerBudgets);
    const [pending] = await f.store.pendingApprovals(runId);
    await f.send({
      type: 'tool.approval.resolve',
      decision: {
        approvalId: pending!.approval!.request.approvalId,
        toolCallId: pending!.call.id,
        approved: false,
        decidedBy: 'test-user',
        decidedAt: new Date().toISOString(),
        reason: 'Continue after review',
      },
      resume: true,
    });
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');
    expect(await f.store.stateReader.turnResult(limited.turnId!)).toMatchObject({
      status: 'interrupted',
      reason: 'limit',
      budget: { resource: 'tokens', scope: 'worker', used: 14000, max: 14000 },
    });
    expect(await f.store.stateReader.turnResult(peer.turnId!)).toMatchObject({ status: 'completed' });
    const finished = await f.store.stateReader.run(runId);
    expect(finished.turnsStarted).toBe(4);
    expect(finished.chargedUsage.inputTokens + finished.chargedUsage.outputTokens).toBe(14090);
    expect(f.fixture.requests.map(({ body }) => body.model).sort()).toEqual([
      'fast',
      'fixed',
      'fixed',
      'light',
    ]);
  } finally {
    await f.close();
  }
}, 25000);

it('reports the required and available tokens when a Worker model request cannot be reserved', async () => {
  const f = await setupTeamHost((_, index) => final('Finished.', 'reservation_' + index), {
    workerRouting: true,
  });
  try {
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Collect the Worker findings.' }],
        config: {
          team: {
            members: [
              { id: 'limited', parent: 'main', task: 'Check one item.', limits: { maxTotalTokens: 1 } },
              {
                id: 'peer',
                parent: 'main',
                task: 'Check another item.',
                providerId: 'main-provider',
                modelId: 'fast',
                limits: { maxTotalTokens: 0 },
              },
            ],
          },
        },
      },
    })) as { runId: RunId };
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');

    const team = (await f.store.stateReader.team!(runId))!;
    const limited = team.members.find(({ id }) => id === 'limited')!;
    const peer = team.members.find(({ id }) => id === 'peer')!;
    const result = await f.store.stateReader.turnResult(limited.turnId!);
    const budget = { resource: 'tokens', scope: 'worker', used: 0, max: 1, required: 1025 };
    expect(result).toMatchObject({ status: 'interrupted', reason: 'limit', budget });
    expect(await f.store.stateReader.turnResult(peer.turnId!)).toMatchObject({ status: 'completed' });
    expect(f.fixture.requests.map(({ body }) => body.model).sort()).toEqual(['fast', 'fixed']);
    expect(team.inbox).toContainEqual(
      expect.objectContaining({
        from: 'limited',
        to: 'main',
        text: expect.stringMatching(/before dispatch[\s\S]*1025 tokens required, 1 available/),
      }),
    );
    expect(
      await f.send({ type: 'run.progress', runId, after: '0' as EventPosition, limit: 100 }),
    ).toMatchObject({
      events: expect.arrayContaining([
        expect.objectContaining({
          type: 'turn.interrupted',
          memberId: 'limited',
          reason: 'limit',
          limit: budget,
        }),
      ]),
    });
  } finally {
    await f.close();
  }
}, 25000);

it('enforces a worker Turn limit across delegated turns and lets the peer and coordinator continue', async () => {
  const f = await setupTeamHost(
    (body, index) => {
      const model = String(body.model);
      const firstInput = JSON.stringify((body.input as unknown[])[0]);
      if (firstInput.includes('TURN_LIMIT_DELEGATOR')) {
        return {
          response: nativeResponse(
            [
              callItem(
                'spawn_team',
                JSON.stringify({
                  reason: 'Delegate verification',
                  members: [
                    { id: 'child', task: 'TURN_LIMIT_CHILD', providerId: 'main-provider', modelId: 'fast' },
                  ],
                }),
                'turn-limit-spawn',
              ),
            ],
            { model },
          ),
        };
      }
      return {
        response: nativeResponse([textItem('TURN LIMIT PEER DONE', 'final_answer', `msg_turns_${index}`)], {
          model,
        }),
      };
    },
    { workerRouting: true },
  );
  try {
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Collect the worker findings.' }],
        config: {
          limits: { maxTurns: 4 },
          team: {
            members: [
              { id: 'delegator', parent: 'main', task: 'TURN_LIMIT_DELEGATOR' },
              {
                id: 'peer',
                parent: 'main',
                task: 'TURN_LIMIT_PEER',
                providerId: 'main-provider',
                modelId: 'fast',
              },
            ],
          },
        },
      },
    })) as { runId: RunId };
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');
    const team = (await f.store.stateReader.team?.(runId))!;
    const delegator = team.members.find(({ id }) => id === 'delegator')!;
    const child = team.members.find(({ id }) => id === 'child')!;
    const peer = team.members.find(({ id }) => id === 'peer')!;
    expect(await f.store.stateReader.turnResult(delegator.turnId!)).toMatchObject({
      status: 'interrupted',
      reason: 'limit',
      budget: { resource: 'turns', scope: 'worker', used: 1, max: 1 },
    });
    expect(await f.store.stateReader.turnResult(child.turnId!)).toMatchObject({ status: 'completed' });
    expect(await f.store.stateReader.turnResult(peer.turnId!)).toMatchObject({ status: 'completed' });
    expect((await f.store.stateReader.run(runId)).turnsStarted).toBe(4);
    expect(f.fixture.requests.map(({ body }) => body.model).sort()).toEqual([
      'fast',
      'fast',
      'fixed',
      'light',
    ]);
  } finally {
    await f.close();
  }
}, 15000);

it('injects host environment snapshot, updates todos via todo_write, and returns enriched session.query stats', async () => {
  const seenInstructions: string[] = [];
  const seenEnvironments: string[][] = [];
  const f = await setupTeamHost(
    (body, index) => {
      seenInstructions.push(typeof body.instructions === 'string' ? body.instructions : '');
      const input = body.input as {
        type: string;
        role?: string;
        call_id?: string;
        content?: { text?: string }[];
      }[];
      seenEnvironments.push(
        input.flatMap((item) =>
          item.role === 'user'
            ? (item.content ?? []).flatMap(({ text }) =>
                text?.includes('<environment_context>') ? [text] : [],
              )
            : [],
        ),
      );
      if (index === 0) {
        return call(
          'todo_write',
          {
            todos: [
              { id: 't1', content: 'Inspect config', status: 'completed' },
              { id: 't2', content: 'Verify output', status: 'in_progress' },
            ],
          },
          'todo_1',
        );
      }
      if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'todo_1')) {
        return final('RUN1_DONE', 'r1_done');
      }
      return final('RUN2_DONE', 'r2_done');
    },
    { workspaceTools: true, todoTools: true },
  );

  try {
    await writeFile(path.join(f.root, 'sample.txt'), 'hello\n', 'utf8');

    const initialSession = (await f.send({
      type: 'session.query',
      sessionId: f.sessionId,
    })) as unknown as { runCount: number; turnCount: number; todos: TodoItem[] };
    expect(initialSession).toMatchObject({
      id: f.sessionId,
      runCount: 0,
      turnCount: 0,
      todos: [],
    });

    const run1 = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Track progress and finish run 1.' }],
        config: { continuation: { enabled: false } },
      },
    })) as { runId: RunId };

    await expect
      .poll(async () => (await f.store.stateReader.run(run1.runId)).status, { timeout: 10000 })
      .toBe('completed');
    expect((await f.store.runDetails(run1.runId)).deliveryOutcome).toBe('completed');
    expect(f.fixture.requests).toHaveLength(2);
    expect(f.fixture.completionReviews).toHaveLength(0);

    expect(seenInstructions[0]).toContain('Use read_file for a known path');
    expect(seenInstructions[0]).not.toContain('<environment_context>');
    expect(seenEnvironments[0]).toEqual([expect.stringContaining('Host environment:')]);
    expect(seenEnvironments[0]?.[0]).toContain('sample.txt');
    expect(seenEnvironments[1]).toEqual(seenEnvironments[0]);

    const progress = (await f.send({
      type: 'run.progress',
      runId: run1.runId,
      after: '0' as EventPosition,
      limit: 100,
      interactive: true,
    })) as { events: Record<string, unknown>[] };
    expect(progress.events).toContainEqual(
      expect.objectContaining({
        type: 'tool.call.settled',
        toolName: 'todo_write',
        toolStatus: 'success',
        todos: [
          { id: 't1', content: 'Inspect config', status: 'completed' },
          { id: 't2', content: 'Verify output', status: 'in_progress' },
        ],
      }),
    );

    const run2 = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Run 2 question' }],
      },
    })) as { runId: RunId };

    await expect
      .poll(async () => (await f.store.stateReader.run(run2.runId)).status, { timeout: 10000 })
      .toBe('completed');

    const sessionAfter = (await f.send({
      type: 'session.query',
      sessionId: f.sessionId,
    })) as unknown as { runCount: number; turnCount: number; todos: TodoItem[] };
    expect(sessionAfter).toMatchObject({
      id: f.sessionId,
      runCount: 2,
      turnCount: 2,
      todos: [
        { id: 't1', content: 'Inspect config', status: 'completed' },
        { id: 't2', content: 'Verify output', status: 'in_progress' },
      ],
    });
  } finally {
    await f.close();
  }
}, 20000);

it.each([128, 256])(
  'admits and schedules %i workers from a single spawn_team call',
  async (count) => {
    const members = Array.from({ length: count }, (_, i) => ({
      id: `bulk-${i}`,
      parent: 'main',
      task: `BULK_WORKER_${i} Review module ${i} and report concrete findings. ${'Inspect the implementation, cross-check its tests, and cite the files behind each finding. '.repeat(12)}`,
    }));
    const scheduled = new Set<string>();
    const f = await setupTeamHost(
      (body, index) => {
        if (index === 0)
          return call('spawn_team', { reason: `Review ${count} independent modules`, members }, 'bulk');
        const item = JSON.stringify((body.input as unknown[])[0]);
        const worker = item.match(/BULK_WORKER_(\d+)/)?.[1];
        if (worker !== undefined) {
          const tools = body.tools as { name: string }[];
          expect(tools.some(({ name }) => name === 'read_file')).toBe(true);
          scheduled.add(worker);
          return final(`Module ${worker} reviewed.`, `bulk_${worker}`);
        }
        return final('All modules reviewed.', 'bulk_done');
      },
      { workspaceTools: true, attempts: 0 },
    );

    try {
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Review every assigned module.' }],
        },
      })) as { runId: RunId };
      await expect
        .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 60000 })
        .toBe('completed');
      const team = await f.store.stateReader.team?.(runId);
      expect(team?.pendingAdmission).toBeUndefined();
      expect(team?.members).toHaveLength(count + 1);
      expect(team?.tasks.every(({ status }) => status === 'completed')).toBe(true);
      expect(scheduled.size).toBe(count);
      const events = await f.store.readForRuns([runId], []);
      const plans = events.filter(
        (event): event is RuntimeEvent<'run.team.planned'> => event.type === 'run.team.planned',
      );
      expect(plans).toHaveLength(1);
      expect(plans[0]?.payload.team?.members).toHaveLength(count);
      const workers = events.filter(
        (event): event is RuntimeEvent<'run.agent.attached'> =>
          event.type === 'run.agent.attached' && event.payload.membership.role === 'worker',
      );
      expect(workers).toHaveLength(count);
      expect(new Set(workers.map(({ metadata }) => metadata.commandId)).size).toBeGreaterThan(1);
      expect(workers.every(({ payload }) => payload.membership.config.team === undefined)).toBe(true);
      expect(workers.filter(({ payload }) => payload.membership.config.toolSnapshot)).toHaveLength(1);
      expect(workers.filter(({ payload }) => payload.sharedWorkerConfigFrom)).toHaveLength(count - 1);
      const worker = workers.at(-1)!.payload.membership;
      const { config } = await f.store.environmentReader.load(runId, worker.agentSessionId);
      expect(config.team?.members.map(({ id }) => id)).toEqual([worker.teamMemberId]);
      expect(config.toolSnapshot?.definitions.some(({ name }) => name === 'read_file')).toBe(true);
    } finally {
      await f.close();
    }
  },
  70000,
);

it.each(['run.started', 'run.team.planned'] as const)(
  'terminalizes the run when the driver unexpectedly fails during %s',
  async (eventType) => {
    const diagnostics: string[] = [];
    const f = await setupTeamHost(
      () =>
        call(
          'spawn_team',
          {
            reason: 'Dispatch two independent checks',
            members: [
              { id: 'one', task: 'Check one' },
              { id: 'two', task: 'Check two' },
            ],
          },
          'failure',
        ),
      { diagnostics },
    );
    const append = f.store.appendJournal;
    const message = 'Injected driver failure with synthetic-v01-team-key';
    const code = eventType === 'run.started' ? 'DRIVER_FAILED' : 'INVALID_COMMAND';
    f.store.appendJournal = (request) =>
      request.events.some(({ type }) => type === eventType)
        ? Promise.reject(code === 'DRIVER_FAILED' ? new Error(message) : new RuntimeError(code, message))
        : append(request);
    try {
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Dispatch two checks' }],
        },
      })) as { runId: RunId };
      await expect.poll(async () => (await f.store.stateReader.run(runId)).status).toBe('failed');
      const diagnostic = diagnostics
        .map((line) => JSON.parse(line))
        .find((row) => row.code === 'DRIVER_FAILED');
      expect(diagnostic).toMatchObject({ runId, diagnosticId: expect.any(String) });
      const error = {
        code,
        diagnosticId: diagnostic.diagnosticId,
        message: 'Injected driver failure with [REDACTED]',
      };
      expect(await f.send({ type: 'run.query', runId })).toMatchObject({
        status: 'failed',
        activeTurnIds: [],
        error,
      });
      const progress = (await f.send({
        type: 'run.progress',
        runId,
        after: '0' as EventPosition,
        limit: 100,
        interactive: true,
      })) as { events: unknown[] };
      expect(progress.events).toContainEqual(expect.objectContaining({ type: 'run.failed', error }));
      const events = await f.store.readForRuns([runId], []);
      expect(events.filter(({ type }) => type === 'run.failed')).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain('synthetic-v01-team-key');
    } finally {
      await f.close();
    }
  },
);

it('stops a Worker context overflow when its settled tool history cannot be reduced', async () => {
  const workerInputs: unknown[] = [];
  const f = await setupTeamHost(
    (body) => {
      const input = body.input as { type: string; call_id?: string }[];
      if (JSON.stringify(input[0]).includes('CONTEXT_WORKER_ASSIGNMENT')) {
        workerInputs.push(input);
        if (workerInputs.length === 1) return call('read_file', { path: 'worker.txt' }, 'worker_read');
        return { status: 400, text: '{"error":{"code":"context_length_exceeded"}}' };
      }
      if (
        input.some((item) => item.type === 'function_call_output' && item.call_id === 'spawn_context_worker')
      )
        return final('Worker report received.', 'coordinator');
      return call(
        'spawn_team',
        {
          reason: 'Check the worker fixture',
          members: [{ id: 'helper', task: 'CONTEXT_WORKER_ASSIGNMENT' }],
        },
        'spawn_context_worker',
      );
    },
    { workspaceTools: true },
  );
  try {
    await writeFile(path.join(f.root, 'worker.txt'), 'Worker fixture.');
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Delegate a worker read.' }],
      },
    })) as { runId: RunId };
    await expect
      .poll(
        async () =>
          (await f.store.stateReader.team!(runId))?.members.find(({ id }) => id === 'helper')?.status,
        {
          timeout: 7500,
        },
      )
      .toBe('failed');
    const worker = (await f.store.stateReader.team!(runId))!.members.find(({ id }) => id === 'helper')!;
    expect(workerInputs).toHaveLength(2);
    expect(await f.store.stateReader.turnResult(worker.turnId!)).toMatchObject({
      status: 'failed',
      error: { code: 'context_overflow', message: expect.stringContaining('no safe prefix') },
    });
    expect(
      (await f.store.readForRuns([runId], [])).filter(
        (event) => event.type === 'tool.call.settled' && event.stream.id === worker.agentSessionId,
      ),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('isolates implicit read snapshots for parallel workers and rejects the stale writer', async () => {
  const file = 'shared.txt';
  const workerToolLists: string[][] = [];
  const f = await setupTeamHost(
    (body) => {
      const input = body.input as {
        type: string;
        call_id?: string;
        name?: string;
        output?: string;
        content?: { text?: string }[];
      }[];
      const tools = Array.isArray(body.tools) ? (body.tools as { name: string }[]).map((t) => t.name) : [];
      const firstText = JSON.stringify(input[0] ?? '');
      const isWorkerPrompt = firstText.includes('TASK ALPHA') || firstText.includes('TASK BETA');

      if (isWorkerPrompt) {
        workerToolLists.push(tools);
        const writer = firstText.includes('TASK ALPHA') ? 'alpha' : 'beta';
        const editOut = input.find(
          (item) => item.type === 'function_call_output' && item.call_id === 'edit_' + writer,
        );
        if (editOut) {
          return final(
            writer + (editOut.output?.includes('FILE_VERSION_CONFLICT') ? ' stale' : ' applied'),
            writer,
          );
        }
        const readOut = input.find(
          (item) => item.type === 'function_call_output' && item.call_id === 'read_' + writer,
        );
        if (!readOut) return call('read_file', { path: file }, 'read_' + writer);
        return call('edit_file', { path: file, old_text: 'before', new_text: writer }, 'edit_' + writer);
      }

      if (JSON.stringify(input).includes('All team workers have completed their tasks')) {
        return final('MAIN TEAM FINAL', 'main_final');
      }
      if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'spawn_1')) {
        return final('Team spawned; waiting for worker reports.', 'main_spawned');
      }
      return call(
        'spawn_team',
        {
          reason: 'Two parallel workers will test shared file edit',
          concurrency: 2,
          members: [
            { id: 'alpha', parent: 'main', task: 'TASK ALPHA' },
            { id: 'beta', parent: 'main', task: 'TASK BETA' },
          ],
        },
        'spawn_1',
      );
    },
    { workspaceTools: true },
  );

  try {
    await writeFile(path.join(f.root, file), 'before\n');
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Update shared.txt cleanly.' }],
      },
    })) as { runId: RunId };

    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('paused');

    for (const toolNames of workerToolLists) {
      expect(toolNames).not.toContain('spawn_team');
      expect(toolNames).not.toContain('todo_write');
      expect(toolNames).toContain('read_file');
      expect(toolNames).toContain('glob');
      expect(toolNames).toContain('grep');
    }

    const details = (await f.send({ type: 'run.query', runId })) as {
      tools: {
        call: { id: string; toolName: string; toolVersion: string };
        approval?: { request: { approvalId: string } };
      }[];
    };
    const edits = details.tools.filter((t) => t.call.toolName === 'edit_file');
    expect(edits).toHaveLength(2);
    for (const edit of edits) expect(edit.call.toolVersion).toBe('5');

    for (const [idx, edit] of edits.entries()) {
      await f.send({
        type: 'tool.approval.resolve',
        decision: {
          approvalId: edit.approval!.request.approvalId as ApprovalId,
          toolCallId: edit.call.id as ToolCallId,
          approved: true,
          decidedBy: 'test-user',
          decidedAt: new Date().toISOString(),
          reason: 'approve test edit',
        },
        resume: idx === edits.length - 1,
      });
    }

    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');

    const inbox = (await f.send({ type: 'team.inbox', runId })) as unknown as Pick<TeamState, 'inbox'>;
    const reports = inbox.inbox.map((m) => m.text).sort();
    expect(reports).toEqual(['alpha applied', 'beta stale']);
    expect(await readFile(path.join(f.root, file), 'utf8')).toBe('alpha\n');

    const progress = (await f.send({
      type: 'run.progress',
      runId,
      after: '0' as EventPosition,
      limit: 200,
      interactive: true,
    })) as { events: Record<string, unknown>[] };
    expect(progress.events).toContainEqual(
      expect.objectContaining({
        type: 'tool.call.settled',
        toolName: 'spawn_team',
        toolStatus: 'success',
        team: expect.objectContaining({ concurrency: 2 }),
      }),
    );
    expect(progress.events).toContainEqual(
      expect.objectContaining({ type: 'run.team.planned', decision: 'team' }),
    );
    expect(progress.events).toContainEqual(
      expect.objectContaining({
        type: 'run.team.message.sent',
        from: 'alpha',
        to: 'main',
        text: 'alpha applied',
      }),
    );
    expect(progress.events).toContainEqual(
      expect.objectContaining({ type: 'message.assistant.added', memberId: 'alpha', text: 'alpha applied' }),
    );
    expect(progress.events).toContainEqual(
      expect.objectContaining({
        type: 'message.assistant.added',
        memberId: 'main',
        text: 'MAIN TEAM FINAL',
      }),
    );
  } finally {
    await f.close();
  }
}, 30000);

it.each([
  ['second wave', ['implementation']],
  ['duplicate member ID', ['scout']],
  ['mixed historical and new IDs', ['scout', 'implementation']],
  ['Run member limit', Array.from({ length: 15 }, (_, index) => `implementation-${index}`)],
] as const)(
  'handles %s after the first team wave',
  async (scenario, secondIds) => {
    const f = await setupTeamHost((body) => {
      const input = body.input as { type: string; call_id?: string }[];
      const first = JSON.stringify(input[0] ?? '');
      const joined = JSON.stringify(input);
      if (first.includes('WAVE ONE TASK')) return final('WAVE ONE REPORT', 'wave-one-worker');
      if (first.includes('WAVE TWO TASK')) return final('WAVE TWO REPORT', 'wave-two-worker');
      if (joined.includes('WAVE TWO REPORT')) return final('Both waves are done.', 'all-done');
      const settled = (id: string) =>
        input.some((item) => item.type === 'function_call_output' && item.call_id === id);
      if (joined.includes('WAVE ONE REPORT')) {
        if (settled('spawn-second')) return final('Second wave requested.', 'second-requested');
        return call(
          'spawn_team',
          {
            reason: 'Implement the changes after scouting',
            members: secondIds.map((id) => ({ id, parent: 'main', task: 'WAVE TWO TASK' })),
          },
          'spawn-second',
        );
      }
      if (settled('spawn-first')) return final('First wave requested.', 'first-requested');
      return call(
        'spawn_team',
        {
          reason: 'Scout the available fixtures',
          members: [{ id: 'scout', parent: 'main', task: 'WAVE ONE TASK' }],
        },
        'spawn-first',
      );
    });
    try {
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Inspect and implement in two waves' }],
          teamHint: { maxMembers: 15 },
        },
      })) as { runId: RunId };
      const accepted = scenario === 'second wave';
      await expect
        .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
        .toBe('completed');
      if (!accepted) {
        const settlements = (await f.store.readForRuns([runId], [])).filter(
          (event) => event.type === 'tool.call.settled',
        );
        expect(settlements.at(-1)?.payload.message.result.outcome).toMatchObject({
          status: 'error',
          error: { code: 'INVALID_TEAM_CONFIG' },
        });
      }
      await f.store.rebuild();
      const team = (await f.store.stateReader.team!(runId))!;
      const workers = accepted ? ['scout', 'implementation'] : ['scout'];
      expect(team.members.map(({ id }) => id)).toEqual(['main', ...workers]);
      expect(team.tasks.map(({ memberId, status }) => [memberId, status])).toEqual(
        workers.map((id) => [id, 'completed']),
      );
      expect(team.inbox.map(({ from, to, text, readAt }) => [from, to, text, Boolean(readAt)])).toEqual([
        ['scout', 'main', 'WAVE ONE REPORT', true],
        ...(accepted ? [['implementation', 'main', 'WAVE TWO REPORT', true]] : []),
      ]);
      const sessions = await f.store.stateReader.ownedAgentSessions(runId);
      for (const [index, worker] of team.members.slice(1).entries()) {
        const report = index === 0 ? 'WAVE ONE REPORT' : 'WAVE TWO REPORT';
        expect(sessions.find(({ id }) => id === worker.agentSessionId)?.status).toBe('archived');
        expect(JSON.stringify((await f.store.surfaceReader.read(worker.agentSessionId)).items)).toContain(
          report,
        );
      }
      if (accepted) {
        const root = await f.store.surfaceReader.read(team.members[0]!.agentSessionId);
        const reports = root.items.filter(
          ({ message }) =>
            message.role === 'user' &&
            JSON.stringify(message.content).includes('Team reports from direct reports'),
        );
        expect(reports).toHaveLength(2);
        expect(JSON.stringify(reports[0])).toContain('WAVE ONE REPORT');
        expect(JSON.stringify(reports[1])).toContain('WAVE TWO REPORT');
        expect(JSON.stringify(reports[1])).not.toContain('WAVE ONE REPORT');
      }
    } finally {
      await f.close();
    }
  },
  20000,
);

it('injects teamHint prompt, applies teamHint concurrency fallback, and enforces maxMembers', async () => {
  const seenInstructions: string[] = [];
  let spawnExceeds = false;
  let recoveredFromLimit = false;

  const f = await setupTeamHost((body) => {
    seenInstructions.push(typeof body.instructions === 'string' ? body.instructions : '');
    const input = body.input as { type: string; call_id?: string }[];
    const firstText = JSON.stringify(input[0] ?? '');
    if (firstText.includes('WORKER TASK')) return final('WORKER DONE', 'w');
    if (JSON.stringify(input).includes('All team workers have completed'))
      return final('SYNTH DONE', 'm_synth');
    if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'sp_exceed')) {
      expect(JSON.stringify(input)).toContain('spawn_team exceeded the Run limit of 2 workers');
      recoveredFromLimit = true;
      return call(
        'spawn_team',
        { reason: 'Retry within the limit', members: [{ id: 'w1', parent: 'main', task: 'WORKER TASK 1' }] },
        'sp_retry',
      );
    }
    return call(
      'spawn_team',
      {
        reason: 'Split work',
        members: spawnExceeds
          ? [
              { id: 'w1', parent: 'main', task: 'WORKER TASK 1' },
              { id: 'w2', parent: 'main', task: 'WORKER TASK 2' },
              { id: 'w3', parent: 'main', task: 'WORKER TASK 3' },
            ]
          : [{ id: 'w1', parent: 'main', task: 'WORKER TASK 1' }],
      },
      spawnExceeds ? 'sp_exceed' : 'sp_ok',
    );
  });

  try {
    await expect(
      f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Conflicting selectors' }],
          teamPreset: 'duo',
          teamHint: { force: true },
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    const okRun = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Use team hint' }],
        teamHint: { force: true, maxMembers: 2, concurrency: 3 },
      },
    })) as { runId: RunId };

    await expect
      .poll(async () => (await f.store.stateReader.run(okRun.runId)).status, { timeout: 10000 })
      .toBe('completed');

    expect(seenInstructions[0]).toContain('Team mode hint (/team):');
    expect(seenInstructions[0]).toContain('Maximum worker members: 2.');
    expect(seenInstructions[0]).toContain('Requested worker concurrency: 3.');
    const team = await f.store.stateReader.team!(okRun.runId);
    expect(team?.concurrency).toBe(3);

    spawnExceeds = true;
    const badSess = (await f.send({
      type: 'session.create',
      workspaceId: f.workspaceId,
      title: 'max-members-exceeded',
    })) as { sessionId: SessionId };
    const badRun = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: badSess.sessionId,
        content: [{ type: 'text', text: 'Exceed maxMembers' }],
        teamHint: { maxMembers: 2 },
      },
    })) as { runId: RunId };

    await expect
      .poll(async () => (await f.store.stateReader.run(badRun.runId)).status, { timeout: 10000 })
      .toBe('completed');
    expect(recoveredFromLimit).toBe(true);
    expect((await f.store.stateReader.team?.(badRun.runId))?.tasks.map(({ memberId }) => memberId)).toEqual([
      'w1',
    ]);
    const events = await f.store.readForRuns([badRun.runId], []);
    const settlements = events.filter((event) => event.type === 'tool.call.settled');
    expect(settlements.map((event) => event.payload.message.result.outcome.status)).toEqual([
      'error',
      'success',
    ]);
    expect(settlements[0]?.payload.message.turnId).toBe(settlements[1]?.payload.message.turnId);
  } finally {
    await f.close();
  }
}, 20000);

it('wakes the async coordinator to retry a merged batch that exceeded the remaining Run quota', async () => {
  const releasePeer = deferred();
  let triedBatch = false;
  let retried = false;
  const nextWorker = { id: 'follow-up', parent: 'main', task: 'COORDINATOR_RETRY_CHILD' };
  const f = await setupTeamHost(
    async (body, index) => {
      const input = body.input as unknown[];
      const first = JSON.stringify(input[0] ?? '');
      const history = JSON.stringify(input);
      if (first.includes('COORDINATOR_RETRY_FAST')) return final('FIRST_REVIEW_COMPLETE', 'first_review');
      if (first.includes('COORDINATOR_RETRY_PEER')) {
        await releasePeer.promise;
        return final('Ongoing review complete', 'peer_review');
      }
      if (first.includes('COORDINATOR_RETRY_CHILD'))
        return final('Follow-up review complete', 'added_review');
      if (index === 0)
        return call(
          'spawn_team',
          {
            reason: 'Start the initial review',
            members: [
              { id: 'first-review', parent: 'main', task: 'COORDINATOR_RETRY_FAST' },
              { id: 'ongoing-review', parent: 'main', task: 'COORDINATOR_RETRY_PEER' },
            ],
          },
          'retry_initial',
        );
      if (!retried && history.includes('The previous spawn_team request was rejected')) {
        retried = true;
        return call(
          'spawn_team',
          { reason: 'Use the one remaining slot', members: [nextWorker] },
          'retry_one',
        );
      }
      if (!triedBatch && history.includes('FIRST_REVIEW_COMPLETE')) {
        triedBatch = true;
        return {
          response: nativeResponse([
            callItem(
              'spawn_team',
              JSON.stringify({ reason: 'More review', members: [nextWorker] }),
              'retry_a',
            ),
            callItem(
              'spawn_team',
              JSON.stringify({ reason: 'Extra review', members: [{ ...nextWorker, id: 'extra' }] }),
              'retry_b',
            ),
          ]),
        };
      }
      return final('Reports reviewed', `review_done_${index}`);
    },
    { asyncCoordinator: true },
  );
  try {
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Assess the fixture documents.' }],
        teamHint: { maxMembers: 3 },
      },
    })) as { runId: RunId };
    const tasks = async () => (await f.store.stateReader.team?.(runId))?.tasks;
    await expect
      .poll(async () => (await tasks())?.find(({ memberId }) => memberId === 'follow-up')?.status, {
        timeout: 5000,
      })
      .toBe('completed');
    expect(retried).toBe(true);
    expect((await tasks())?.find(({ memberId }) => memberId === 'ongoing-review')?.status).toBe('running');
    releasePeer.resolve();
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 5000 })
      .toBe('completed');
    expect((await tasks())?.map(({ memberId }) => memberId)).toEqual([
      'first-review',
      'ongoing-review',
      'follow-up',
    ]);
    const events = await f.store.readForRuns([runId], []);
    expect(
      events.filter((event) => event.type === 'run.team.message.sent' && event.payload.from === '@runtime'),
    ).toMatchObject([{ payload: { to: 'main', text: expect.stringContaining('Run limit of 3 workers') } }]);
  } finally {
    releasePeer.resolve();
    await f.close();
  }
}, 20000);

it.each(['last slot', 'same ID'] as const)(
  'recovers a depth-1 worker when concurrent sub-spawns compete for the %s',
  async (conflict) => {
    const allowAdmission = deferred();
    const releasePeer = deferred();
    const leftChild = 'left-child';
    const rightChild = conflict === 'same ID' ? leftChild : 'right-child';
    const f = await setupTeamHost(
      async (body, index) => {
        const input = body.input as unknown[];
        const first = JSON.stringify(input[0] ?? '');
        const history = JSON.stringify(input);
        if (history.includes('The previous spawn_team request was rejected'))
          return final('Finished without a child', `recovered_${index}`);
        if (first.includes('SPAWN_RACE_PEER')) {
          await releasePeer.promise;
          return final('Peer completed', 'peer_done');
        }
        if (first.includes('SPAWN_RACE_CHILD')) return final('CHILD_RESULT', 'child_done');
        const worker = /SPAWN_RACE_(left|right)/.exec(first)?.[1];
        if (worker) {
          if (history.includes('CHILD_RESULT')) return final('Child evidence reviewed', `${worker}_done`);
          return call(
            'spawn_team',
            {
              reason: 'Delegate one independent review',
              members: [
                { id: worker === 'left' ? leftChild : rightChild, parent: worker, task: 'SPAWN_RACE_CHILD' },
              ],
            },
            `spawn_${worker}`,
          );
        }
        if (index === 0)
          return call(
            'spawn_team',
            {
              reason: 'Start unrelated work and two reviews',
              members: [
                { id: 'peer', parent: 'main', task: 'SPAWN_RACE_PEER' },
                ...['left', 'right'].map((id) => ({ id, parent: 'main', task: `SPAWN_RACE_${id}` })),
              ],
            },
            'race_start',
          );
        return final('Team progress reviewed', `main_${index}`);
      },
      { asyncCoordinator: true, maxDepth: 2 },
    );

    const appendJournal = f.store.appendJournal.bind(f.store);
    const waitForAdmission = vi.spyOn(f.store, 'appendJournal').mockImplementation(async (request) => {
      if (request.events.some((event) => event.type === 'run.team.planned' && event.payload.team?.rootId))
        await allowAdmission.promise;
      return appendJournal(request);
    });
    try {
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Review the local test documents.' }],
          teamHint: { maxMembers: conflict === 'last slot' ? 4 : 5 },
        },
      })) as { runId: RunId };
      const readEvents = () => f.store.readForRuns([runId], []);
      await expect
        .poll(
          async () =>
            (await readEvents()).filter(
              (event) =>
                event.type === 'tool.call.settled' &&
                event.payload.message.result.outcome.status === 'success',
            ).length,
          { timeout: 5000 },
        )
        .toBe(3);
      allowAdmission.resolve();

      const matchingNotice = (event: RuntimeEvent): event is RuntimeEvent<'run.team.message.sent'> =>
        event.type === 'run.team.message.sent' && event.payload.from === '@runtime';
      await expect
        .poll(async () => (await readEvents()).filter(matchingNotice), { timeout: 5000 })
        .toHaveLength(1);
      const [notice] = (await readEvents()).filter(matchingNotice);
      const rejectedMember = notice!.payload.to;
      expect(['left', 'right']).toContain(rejectedMember);
      expect(notice!.payload.text).toContain(
        conflict === 'last slot'
          ? 'spawn_team exceeded the Run limit of 4 workers'
          : `spawn_team reused member ID "${leftChild}"`,
      );
      await expect
        .poll(
          async () =>
            (await readEvents()).some(
              (event) =>
                event.type === 'run.team.message.sent' &&
                event.payload.from === rejectedMember &&
                event.payload.text.includes('Finished without a child'),
            ),
          { timeout: 5000 },
        )
        .toBe(true);
      expect(
        (await f.store.stateReader.team?.(runId))?.tasks.find(({ memberId }) => memberId === 'peer')?.status,
      ).toBe('running');

      releasePeer.resolve();
      await expect
        .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 5000 })
        .toBe('completed');
      const events = await readEvents();
      expect(events.filter((event) => event.type === 'run.team.planned')).toHaveLength(2);
      expect(events.filter(matchingNotice)).toHaveLength(1);
      await f.store.rebuild();
      expect((await f.store.stateReader.team?.(runId))?.tasks).toHaveLength(4);
    } finally {
      allowAdmission.resolve();
      releasePeer.resolve();
      waitForAdmission.mockRestore();
      await f.close();
    }
  },
  20000,
);

it('expands teamPreset {{prompt}} and rejects unknown teamPreset', async () => {
  const seenPrompts: string[] = [];
  const f = await setupTeamHost((body) => {
    const text = JSON.stringify(body.input);
    seenPrompts.push(text);
    if (text.includes('Alpha handles')) return final('ALPHA OK', 'a');
    if (text.includes('Beta reviews')) return final('BETA OK', 'b');
    return final('MAIN PRESET OK', 'm');
  });

  try {
    await expect(
      f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'auth module' }],
          teamPreset: 'missing',
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'auth module' }],
        teamPreset: 'duo',
      },
    })) as { runId: RunId };

    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');

    expect(seenPrompts.some((p) => p.includes('Alpha handles auth module'))).toBe(true);
    expect(seenPrompts.some((p) => p.includes('Beta reviews auth module'))).toBe(true);
  } finally {
    await f.close();
  }
}, 20000);

it.each([false, true])(
  'recovers cleanly across Host restarts mid-worker after dynamic spawn_team (packed=%s)',
  checkWorkerCrashRecovery,
  45000,
);

async function checkWorkerCrashRecovery(packed: boolean) {
  let workerGate!: () => void;
  let workerEntered!: () => void;
  const workerGatePromise = new Promise<void>((r) => {
    workerGate = r;
  });
  const workerEnteredPromise = new Promise<void>((r) => {
    workerEntered = r;
  });
  let spawnCalls = 0;

  const fixture = await modelFixture(async (body) => {
    const input = body.input as { type: string; call_id?: string }[];
    const joined = JSON.stringify(input);
    if (joined.includes('WORKER RECOVERY TASK')) {
      workerEntered();
      await workerGatePromise;
      return final('WORKER DONE', 'w1');
    }
    if (joined.includes('All team workers have completed')) {
      return final('MAIN RECOVERY DONE', 'main_synth');
    }
    if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'spawn_rec')) {
      return final('Spawned worker w1.', 'main_spawn');
    }
    spawnCalls++;
    return call(
      'spawn_team',
      {
        reason: 'Recovery test team',
        members: [{ id: 'w1', parent: 'main', task: 'WORKER RECOVERY TASK' }],
      },
      'spawn_rec',
    );
  });

  const root = await mkdtemp(path.resolve('.tmp/v01-team-rec-'));
  const home = await mkdtemp(path.resolve('.tmp/v01-team-rec-home-'));
  const catalogPath = path.join(root, '.saturn/config.toml');
  await mkdir(path.dirname(catalogPath), { recursive: true });
  await writeFile(
    catalogPath,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'main',
        run_defaults: { max_model_attempts: 12 },
        profiles: {
          main: {
            provider_id: 'main-provider',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:SATURN_V01_TEAM_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
      }),
    ),
  );
  const env = {
    ...fixtureProcessEnvironment(),
    SATURN_HOME: home,
    SATURN_V01_TEAM_KEY: 'synthetic-v01-team-key',
  };
  if (packed) await seedPackedHistory(root, env);
  const children = new Set<unknown>();
  let host = startHost(root, catalogPath, env, children);
  await host.ready;

  try {
    const ws = (await hostCommand(root, {
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    })) as {
      workspaceId: WorkspaceId;
    };
    const sess = (await hostCommand(root, {
      type: 'session.create',
      workspaceId: ws.workspaceId,
      title: 'crash-recovery',
    })) as { sessionId: SessionId };
    const { runId } = (await hostCommand(root, {
      type: 'run.submit',
      input: {
        workspaceId: ws.workspaceId,
        sessionId: sess.sessionId,
        content: [{ type: 'text', text: 'Test crash recovery' }],
      },
    })) as { runId: RunId };

    await workerEnteredPromise;
    const callsBeforeCrash = spawnCalls;
    host.child.kill('SIGKILL');
    await host.exited;
    if (packed) {
      vi.stubEnv('SATURN_HOME', home);
      expect(readWorkspaceSessionPreview(root)?.find((item) => item.id === sess.sessionId)).toMatchObject({
        runCount: 1,
        latestRunId: runId,
        title: 'crash-recovery',
      });
    }

    workerGate();
    host = startHost(root, catalogPath, env, children);
    await host.ready;

    await expect
      .poll(
        async () => ((await hostCommand(root, { type: 'run.query', runId })) as { status: string }).status,
        { timeout: 15000 },
      )
      .toBe('completed');

    expect(spawnCalls).toBe(callsBeforeCrash);
    const team = (await hostCommand(root, { type: 'team.query', runId })) as Omit<TeamState, 'inbox'>;
    expect(team.tasks).toHaveLength(1);
    expect(team.tasks[0]?.status).toBe('completed');
    await hostCommand(root, { type: 'host.shutdown' });
    await host.exited;
  } finally {
    workerGate();
    if (host.child.exitCode === null && host.child.signalCode === null) {
      host.child.kill('SIGKILL');
      await host.exited;
    }
    await fixture.close();
    expect(children.size).toBe(0);
  }
}

it('pages large shell output as plain text and filters with query via read_tool_result', async () => {
  const seenOutputs: Record<string, string> = {};
  const f = await setupTeamHost(
    (body) => {
      const input = body.input as { type: string; call_id?: string; output?: string }[];
      for (const item of input) {
        if (item.type === 'function_call_output' && item.call_id && item.output !== undefined) {
          seenOutputs[item.call_id] = item.output;
        }
      }
      if (!seenOutputs['proc_big']) {
        return call('shell', { command: hostNodeScript('big_output.cjs') }, 'proc_big');
      }
      if (!seenOutputs['page_0']) {
        const toolCallId = /tool_call_id=([^,]+)/.exec(seenOutputs['proc_big'])?.[1];
        return call('read_tool_result', { tool_call_id: toolCallId, byte_offset: 0 }, 'page_0');
      }
      if (!seenOutputs['query_needle']) {
        const toolCallId = /tool_call_id=([^,]+)/.exec(seenOutputs['proc_big'])?.[1];
        return call(
          'read_tool_result',
          { tool_call_id: toolCallId, query: 'NEEDLE_MATCH_TOKEN_XYZ' },
          'query_needle',
        );
      }
      return final('FOUND NEEDLE_MATCH_TOKEN_XYZ', 'done');
    },
    { workspaceTools: true },
  );

  try {
    await writeFile(
      path.join(f.root, 'big_output.cjs'),
      [
        'for (let i = 1; i <= 250; i++) {',
        '  if (i === 150) console.log("LINE_150: NEEDLE_MATCH_TOKEN_XYZ");',
        '  else console.log(`LINE_${String(i).padStart(3, "0")}: ` + "payload_data_".repeat(4));',
        '}',
      ].join('\n'),
      'utf8',
    );

    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        permissionMode: 'full',
        content: [{ type: 'text', text: 'Run big_output.cjs and locate NEEDLE_MATCH_TOKEN_XYZ.' }],
      },
    })) as { runId: RunId };

    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 15000 })
      .toBe('completed');

    expect(seenOutputs['proc_big']).toContain('Output truncated');
    expect(seenOutputs['proc_big']).toContain('bytes omitted]');
    expect(seenOutputs['proc_big']).toContain('LINE_001');
    expect(seenOutputs['proc_big']).toContain('LINE_250');
    expect(seenOutputs['proc_big']).not.toContain('NEEDLE_MATCH_TOKEN_XYZ');

    const pageOutcome = JSON.parse(seenOutputs['page_0']!) as {
      content: { text: string }[];
    };
    expect(pageOutcome.content[0]?.text).toContain('Process exit: 0\nstdout:\nLINE_001:');
    expect(pageOutcome.content[0]?.text).not.toMatch(/^\{"content":/);
    expect(seenOutputs['query_needle']).toContain('152: LINE_150: NEEDLE_MATCH_TOKEN_XYZ');
    expect(seenOutputs['query_needle']).toContain('151: LINE_149:');
    expect(seenOutputs['query_needle']).toContain('153: LINE_151:');

    const details = (await f.send({ type: 'run.query', runId })) as {
      tools: {
        call: { id: string; toolName: string; arguments: { kind: string; value?: Record<string, unknown> } };
        result: { outcome: { status: string; data?: Record<string, unknown> } };
      }[];
    };
    const pageTool = details.tools.find(
      (t) => t.call.toolName === 'read_tool_result' && t.call.arguments.value?.byte_offset === 0,
    );
    expect(pageTool?.result.outcome).toMatchObject({
      status: 'success',
      data: {
        next_byte_offset: expect.any(Number),
        total_bytes: expect.any(Number),
        total_lines: expect.any(Number),
      },
    });
    expect(Number(pageTool?.result.outcome.data?.total_bytes)).toBeGreaterThan(8192);

    const queryTool = details.tools.find(
      (t) =>
        t.call.toolName === 'read_tool_result' && t.call.arguments.value?.query === 'NEEDLE_MATCH_TOKEN_XYZ',
    );
    expect(queryTool?.result.outcome).toMatchObject({
      status: 'success',
      data: {
        matched_lines: 1,
      },
    });
  } finally {
    await f.close();
  }
}, 25000);

it.each([false, true])(
  'keeps automatic continuation specific to the external Mode (external: %s)',
  async (external) => {
    const seenInputs: string[] = [];
    const f = await setupTeamHost(
      (body, index) => {
        const input = body.input as { type: string; call_id?: string; output?: string }[];
        seenInputs.push(JSON.stringify(input));
        if (index === 0) {
          return call('read_file', { path: 'check.txt' }, 'read_check');
        }
        if (index === 1) {
          return final('目前还不能确定最终状态，还需要继续检查该文件。', 'premature_bail');
        }
        if (index === 2) {
          return call(
            'shell',
            {
              command: `${process.platform === 'win32' ? 'findstr' : 'grep'} VERIFIED_OK check.txt`,
            },
            'verify_cmd',
          );
        }
        return final('已通过只读命令核实：STATUS=VERIFIED_OK。', 'verified_final');
      },
      { workspaceTools: true, workerRouting: external },
    );

    try {
      await writeFile(path.join(f.root, 'check.txt'), 'STATUS=VERIFIED_OK\n', 'utf8');
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: f.sessionId,
          content: [{ type: 'text', text: 'Inspect check.txt and verify STATUS.' }],
          permissionMode: 'full',
        },
      })) as { runId: RunId };

      await expect
        .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 15000 })
        .toBe('completed');

      if (!external) {
        expect(f.fixture.requests).toHaveLength(2);
        expect(f.fixture.completionReviews).toHaveLength(0);
        expect(await f.store.stateReader.turns(runId)).toHaveLength(1);
        expect((await f.store.runDetails(runId)).tools.map(({ call }) => call.toolName)).toEqual([
          'read_file',
        ]);
        return;
      }
      expect(f.fixture.requests).toHaveLength(4);
      expect(seenInputs[2]).toContain('use the available tools to implement and verify the remaining work');
      const turns = await f.store.stateReader.turns(runId);
      expect(turns).toHaveLength(2);
      expect(turns.every((t) => t.status === 'completed')).toBe(true);
      const checked = (await f.store.runDetails(runId)).tools.find(({ call }) => call.toolName === 'shell');
      expect(checked?.result?.outcome).toMatchObject({ status: 'success', data: { exitCode: 0 } });
    } finally {
      await f.close();
    }
  },
  25000,
);

it('supports two-level team delegation when mode team.max_depth=2 and hides spawn_team at depth 2 and default max_depth=1', async () => {
  let w1Tools: string[] = [];
  let leafTools: string[] = [];
  let defaultWorkerTools: string[] = [];
  let w1SubWorkSubpathSchema: unknown;

  const fixture = await modelFixture(async (body) => {
    const input = body.input as { type: string; call_id?: string }[];
    const tools = ((body.tools as { name: string }[] | undefined) ?? []).map((t) => t.name);
    const firstUser = JSON.stringify(input[0] ?? '');
    const joined = JSON.stringify(input);

    // Default max_depth=1 worker
    if (firstUser.includes('DEFAULT_DEPTH1_TASK')) {
      defaultWorkerTools = tools;
      return final('DEFAULT_WORKER_DONE', 'dw_done');
    }

    // Depth-2 leaf worker
    if (firstUser.includes('DEPTH2_LEAF_TASK')) {
      leafTools = tools;
      return final('LEAF1_VERIFIED_EVIDENCE', 'leaf1_done');
    }

    // Depth-1 worker turns
    if (firstUser.includes('DEPTH1_SUBTEAM_TASK')) {
      if (joined.includes('All of your delegated sub-workers')) {
        expect(joined).toContain('LEAF1_VERIFIED_EVIDENCE');
        return final('W1_SYNTHESIZED_REPORT', 'w1_synth');
      }
      if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'w1_subspawn')) {
        return final('Delegated leaf1.', 'w1_wait');
      }
      w1Tools = tools;
      const spawnDef = (
        body.tools as { name: string; parameters?: { properties?: Record<string, unknown> } }[] | undefined
      )?.find((t) => t.name === 'spawn_team');
      const membersSchema = spawnDef?.parameters?.properties?.members as
        | { items?: { properties?: Record<string, unknown> } }
        | undefined;
      w1SubWorkSubpathSchema = membersSchema?.items?.properties?.workSubpath;
      return call(
        'spawn_team',
        {
          reason: 'Delegate leaf verification',
          members: [{ id: 'leaf1', parent: 'w1', task: 'DEPTH2_LEAF_TASK', workSubpath: 'sub' }],
        },
        'w1_subspawn',
      );
    }

    // Main synthesis turn
    if (joined.includes('All team workers have completed')) {
      if (joined.includes('W1_SYNTHESIZED_REPORT')) {
        return final('MAIN_DEPTH2_OK', 'main_depth2_done');
      }
      return final('MAIN_DEFAULT_OK', 'main_default_done');
    }

    // Main post-spawn turns
    if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'main_spawn_d2')) {
      return final('Spawned depth-1 worker w1.', 'main_wait_d2');
    }
    if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'main_spawn_d1')) {
      return final('Spawned default worker d1.', 'main_wait_d1');
    }

    if (firstUser.includes('Run default depth 1')) {
      return call(
        'spawn_team',
        {
          reason: 'Default depth test',
          members: [{ id: 'd1', parent: 'main', task: 'DEFAULT_DEPTH1_TASK' }],
        },
        'main_spawn_d1',
      );
    }

    return call(
      'spawn_team',
      {
        reason: 'Two-level delegation',
        members: [{ id: 'w1', parent: 'main', task: 'DEPTH1_SUBTEAM_TASK', workSubpath: 'mod-a' }],
      },
      'main_spawn_d2',
    );
  });

  const root = await mkdtemp(path.resolve('.tmp/v01-team-depth2-'));
  const home = await mkdtemp(path.resolve('.tmp/v01-team-depth2-home-'));
  const catalogPath = path.join(root, '.saturn/config.toml');
  await mkdir(path.dirname(catalogPath), { recursive: true });
  await writeFile(
    catalogPath,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'main',
        workspace_tools: true,
        run_defaults: { mode_ref: 'deep@1', max_model_attempts: 12 },
        modes: {
          'deep@1': {
            display_name: 'Deep Team',
            team: { max_depth: 2 },
          },
        },
        profiles: {
          main: {
            provider_id: 'main-provider',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:SATURN_V01_TEAM_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
      }),
    ),
  );
  const env = {
    ...fixtureProcessEnvironment(),
    SATURN_HOME: home,
    SATURN_V01_TEAM_KEY: 'synthetic-v01-team-key',
  };
  const children = new Set<unknown>();
  const host = startHost(root, catalogPath, env, children);
  await host.ready;

  try {
    const ws = (await hostCommand(root, { type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    const sess = (await hostCommand(root, {
      type: 'session.create',
      workspaceId: ws.workspaceId,
      title: 'depth-2-team',
    })) as { sessionId: SessionId };

    const deepRun = (await hostCommand(root, {
      type: 'run.submit',
      input: {
        workspaceId: ws.workspaceId,
        sessionId: sess.sessionId,
        content: [{ type: 'text', text: 'Run two-level team' }],
        config: { modeRef: 'deep@1' },
      },
    })) as { runId: RunId };

    await expect
      .poll(
        async () =>
          ((await hostCommand(root, { type: 'run.query', runId: deepRun.runId })) as { status: string })
            .status,
        {
          timeout: 20000,
        },
      )
      .toBe('completed');

    expect(w1Tools).toContain('spawn_team');
    expect(w1SubWorkSubpathSchema).toBeDefined();
    expect(leafTools).not.toContain('spawn_team');

    const deepTeam = (await hostCommand(root, { type: 'team.query', runId: deepRun.runId })) as Omit<
      TeamState,
      'inbox'
    >;
    expect(deepTeam.tasks.map((t) => `${t.memberId}:${t.status}`)).toEqual(
      expect.arrayContaining(['w1:completed', 'leaf1:completed']),
    );

    await hostCommand(root, { type: 'host.shutdown' });
    await host.exited;

    const rootDefault = await mkdtemp(path.resolve('.tmp/v01-team-default-d1-'));
    const homeDefault = await mkdtemp(path.resolve('.tmp/v01-team-default-d1-home-'));
    const defaultCatalogPath = path.join(rootDefault, '.saturn/config.toml');
    await mkdir(path.dirname(defaultCatalogPath), { recursive: true });
    await writeFile(
      defaultCatalogPath,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'main',
          run_defaults: { max_model_attempts: 12 },
          profiles: {
            main: {
              provider_id: 'main-provider',
              revision: '1',
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: 'fixed',
              credential_ref: 'env:SATURN_V01_TEAM_KEY',
              capabilities: fixture.profile.models.fixed,
            },
          },
        }),
      ),
    );
    const envDefault = { ...env, SATURN_HOME: homeDefault };
    const hostDefault = startHost(rootDefault, defaultCatalogPath, envDefault, children);
    await hostDefault.ready;
    try {
      const ws2 = (await hostCommand(rootDefault, {
        type: 'workspace.create',
        rootUri: pathToFileURL(rootDefault).href,
      })) as { workspaceId: WorkspaceId };
      const sess2 = (await hostCommand(rootDefault, {
        type: 'session.create',
        workspaceId: ws2.workspaceId,
        title: 'default-depth-1',
      })) as { sessionId: SessionId };
      const defaultRun = (await hostCommand(rootDefault, {
        type: 'run.submit',
        input: {
          workspaceId: ws2.workspaceId,
          sessionId: sess2.sessionId,
          content: [{ type: 'text', text: 'Run default depth 1' }],
        },
      })) as { runId: RunId };

      await expect
        .poll(
          async () =>
            (
              (await hostCommand(rootDefault, { type: 'run.query', runId: defaultRun.runId })) as {
                status: string;
              }
            ).status,
          { timeout: 15000 },
        )
        .toBe('completed');

      expect(defaultWorkerTools).not.toContain('spawn_team');
      await hostCommand(rootDefault, { type: 'host.shutdown' });
      await hostDefault.exited;
    } finally {
      if (hostDefault.child.exitCode === null && hostDefault.child.signalCode === null) {
        hostDefault.child.kill('SIGKILL');
        await hostDefault.exited;
      }
    }
  } finally {
    if (host.child.exitCode === null && host.child.signalCode === null) {
      host.child.kill('SIGKILL');
      await host.exited;
    }
    await fixture.close();
    expect(children.size).toBe(0);
  }
}, 45000);

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

it('pauses only the coordinator on approval while a dynamically spawned worker is running', async () => {
  const slowStarted = deferred();
  const releaseSlow = deferred();
  let spawned = false;
  const f = await setupTeamHost(
    async (body) => {
      const input = body.input as unknown[];
      const first = JSON.stringify(input[0]);
      if (first.includes('APPROVAL_FAST_WORKER')) {
        await slowStarted.promise;
        return final('APPROVAL_FAST_REPORT', 'approval_fast');
      }
      if (first.includes('APPROVAL_SLOW_WORKER')) {
        slowStarted.resolve();
        await releaseSlow.promise;
        return final('APPROVAL_SLOW_REPORT', 'approval_slow');
      }
      if (!spawned) {
        spawned = true;
        return call(
          'spawn_team',
          {
            reason: 'Check two inputs',
            concurrency: 2,
            members: [
              { id: 'fast', parent: 'main', task: 'APPROVAL_FAST_WORKER' },
              { id: 'slow', parent: 'main', task: 'APPROVAL_SLOW_WORKER' },
            ],
          },
          'approval_spawn',
        );
      }
      const log = JSON.stringify(input);
      if (log.includes('"call_id":"approval_edit"') || log.includes('APPROVAL_SLOW_REPORT'))
        return final('Coordinator done', 'approval_done');
      if (log.includes('APPROVAL_FAST_REPORT'))
        return call(
          'edit_file',
          { path: 'approval.txt', old_text: 'before', new_text: 'after' },
          'approval_edit',
        );
      return final('Waiting for reports', 'approval_wait');
    },
    { workspaceTools: true, asyncCoordinator: true },
  );

  try {
    await writeFile(path.join(f.root, 'approval.txt'), 'before\n');
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Edit after a report' }],
      },
    })) as { runId: RunId };
    expect((await f.store.environmentReader.load(runId)).config.team).toBeUndefined();
    await expect
      .poll(async () => (await f.store.stateReader.team?.(runId))?.members, { timeout: 8000 })
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'main', status: 'paused' }),
          expect.objectContaining({ id: 'slow', status: 'running' }),
        ]),
      );
    expect((await f.store.stateReader.run(runId)).status).toBe('running');
    releaseSlow.resolve();
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 8000 })
      .toBe('paused');
    const [pending] = await f.store.pendingApprovals(runId);
    await f.send({
      type: 'tool.approval.resolve',
      decision: {
        approvalId: pending!.approval!.request.approvalId,
        toolCallId: pending!.call.id,
        approved: false,
        decidedBy: 'test',
        decidedAt: new Date().toISOString(),
        reason: 'Review complete',
      },
      resume: true,
    });
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 8000 })
      .toBe('completed');
  } finally {
    releaseSlow.resolve();
    await f.close();
  }
}, 25000);

it('keeps four async worker slots when an incremental spawn requests concurrency one', async () => {
  const releaseWorkers = deferred();
  const started = new Set<string>();
  const f = await setupTeamHost(
    async (body, index) => {
      const input = body.input as unknown[];
      const worker = /ASYNC_SLOT_[1-4]/.exec(JSON.stringify(input[0]))?.[0];
      if (worker) {
        started.add(worker);
        await releaseWorkers.promise;
        return final(`${worker} completed`, worker);
      }
      const joined = JSON.stringify(input);
      if (index === 0) {
        return call(
          'spawn_team',
          {
            reason: 'Use the mode default for the first three workers',
            members: [1, 2, 3].map((i) => ({ id: `w${i}`, parent: 'main', task: `ASYNC_SLOT_${i}` })),
          },
          'initial_slots',
        );
      }
      if (joined.includes('Fill the fourth slot') && !joined.includes('incremental_slot')) {
        return call(
          'spawn_team',
          {
            reason: 'Fill one available slot',
            concurrency: 1,
            members: [{ id: 'w4', parent: 'main', task: 'ASYNC_SLOT_4' }],
          },
          'incremental_slot',
        );
      }
      return final('Reviewed the worker updates', `slot_ack_${index}`);
    },
    { asyncCoordinator: true },
  );
  try {
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Dispatch the initial wave.' }],
      },
    })) as { runId: RunId };
    await expect.poll(() => started.size, { timeout: 5000 }).toBe(3);
    expect((await f.store.stateReader.team?.(runId))?.concurrency).toBe(4);
    await expect
      .poll(async () => (await f.store.stateReader.team?.(runId))?.members.find(({ id }) => id === 'main'))
      .toMatchObject({ status: 'waiting' });
    const beforeSteer = (await f.store.stateReader.run(runId)).throughPosition;
    const steer = { type: 'run.steer', runId, content: 'Fill the fourth slot' } as const;
    const steerId = randomUUID() as CommandId;
    expect(await Promise.all([f.send(steer, steerId), f.send(steer, steerId)])).toEqual([
      { runId, accepted: true },
      { runId, accepted: true },
    ]);
    await expect
      .poll(async () => (await f.store.stateReader.team?.(runId))?.members.find(({ id }) => id === 'w4'))
      .toBeDefined();
    expect((await f.store.stateReader.team?.(runId))?.concurrency).toBe(4);
    await expect.poll(() => started.has('ASYNC_SLOT_4'), { timeout: 5000 }).toBe(true);
    const team = await f.store.stateReader.team?.(runId);
    expect(
      team?.members.filter(({ parent, status }) => parent === 'main' && status === 'running'),
    ).toHaveLength(4);

    expect(await f.send(steer, steerId)).toEqual({ runId, accepted: true });
    await expect(
      f.send({ ...steer, content: 'Reuse a command ID with different content' }, steerId),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const progress = (await f.send({
      type: 'run.progress',
      runId,
      after: beforeSteer,
      limit: 128,
      interactive: true,
    })) as unknown as RunProgressPage;
    expect(
      progress.events.filter(
        (event) =>
          event.type === 'message.user.added' &&
          'text' in event &&
          typeof event.text === 'string' &&
          event.text.includes(steer.content),
      ),
    ).toMatchObject([{ memberId: 'main', steering: true, text: steer.content }]);

    releaseWorkers.resolve();
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 5000 })
      .toBe('completed');
    await f.store.rebuild();
    expect((await f.store.stateReader.team?.(runId))?.concurrency).toBe(4);
    const history = (await f.send({
      type: 'session.history',
      sessionId: f.sessionId,
      limit: 40,
    })) as unknown as SessionHistoryPage;
    expect(history.messages.filter(({ steering }) => steering)).toMatchObject([
      { role: 'user', text: steer.content },
    ]);
  } finally {
    releaseWorkers.resolve();
    await f.close();
  }
}, 20000);

it('lets distinct Host workSubpaths write in parallel and queues an inherited subpath', async () => {
  const allowWrites = deferred();
  const f = await setupTeamHost(
    async (body, index) => {
      const input = body.input as { type: string; call_id?: string }[];
      const task = JSON.stringify(input[0]);
      const toolReturned = (id: string) =>
        input.some((item) => item.type === 'function_call_output' && item.call_id === id);
      if (task.includes('SUBPATH_HOLDER_TASK')) {
        if (toolReturned('subpath_hold')) return final('Released sub-a', 'subpath_holder_done');
        return call('shell', { command: hostNodeScript('hold.cjs'), cwd: 'sub-a' }, 'subpath_hold');
      }
      if (task.includes('SUBPATH_WRITE_B') || task.includes('SUBPATH_WRITE_C')) {
        const id = task.includes('SUBPATH_WRITE_B') ? 'b' : 'c';
        if (toolReturned(`subpath_write_${id}`)) return final(`Worker ${id} finished`, `subpath_done_${id}`);
        await allowWrites.promise;
        const dir = id === 'b' ? 'sub-b' : 'sub-a';
        return call('write_file', { path: `${dir}/${id}.txt`, content: `from ${id}` }, `subpath_write_${id}`);
      }
      if (index === 0) {
        return call(
          'spawn_team',
          {
            reason: 'Write in independent and inherited workspaces',
            members: [
              { id: 'a', parent: 'main', task: 'SUBPATH_HOLDER_TASK', workSubpath: 'sub-a' },
              { id: 'b', parent: 'main', task: 'SUBPATH_WRITE_B', workSubpath: 'sub-b' },
              { id: 'parent', parent: 'main', task: 'Synthesize the helper report', workSubpath: 'sub-a/' },
              { id: 'c', parent: 'parent', task: 'SUBPATH_WRITE_C' },
            ],
          },
          'subpath_spawn',
        );
      }
      return final('Reviewed subpath work', `subpath_ack_${index}`);
    },
    { workspaceTools: true, asyncCoordinator: true, maxDepth: 2 },
  );
  const holder = path.join(f.root, 'sub-a');
  const releaseFile = path.join(holder, 'release');
  try {
    await mkdir(holder);
    await mkdir(path.join(f.root, 'sub-b'));
    await writeFile(
      path.join(holder, 'hold.cjs'),
      [
        "const fs = require('node:fs');",
        "fs.writeFileSync('started', 'holding');",
        "const timer = setInterval(() => { if (fs.existsSync('release')) clearInterval(timer); }, 20);",
      ].join('\n'),
    );
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        permissionMode: 'full',
        content: [{ type: 'text', text: 'Run the subpath permit test.' }],
      },
    })) as { runId: RunId };
    await expect
      .poll(() => readFile(path.join(holder, 'started'), 'utf8').catch(() => ''), { timeout: 5000 })
      .toBe('holding');
    allowWrites.resolve();
    await expect
      .poll(() => readFile(path.join(f.root, 'sub-b', 'b.txt'), 'utf8').catch(() => ''), { timeout: 5000 })
      .toBe('from b');
    await expect
      .poll(
        async () => (await f.store.stateReader.team?.(runId))?.members.find(({ id }) => id === 'b')?.status,
      )
      .toBe('completed');
    await expect
      .poll(
        async () => {
          const progress = (await f.send({
            type: 'run.progress',
            runId,
            after: '0' as EventPosition,
            limit: 1,
          })) as {
            liveAgents: Record<string, { currentTool?: string }>;
          };
          return progress.liveAgents.c?.currentTool;
        },
        { timeout: 5000 },
      )
      .toBe('write_file (queued)');
    await expect(readFile(path.join(holder, 'c.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    await writeFile(releaseFile, '');
    await expect
      .poll(() => readFile(path.join(holder, 'c.txt'), 'utf8').catch(() => ''), { timeout: 5000 })
      .toBe('from c');
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 5000 })
      .toBe('completed');
  } finally {
    allowWrites.resolve();
    await writeFile(releaseFile, '').catch(() => {});
    await f.close();
  }
}, 25000);

it('stops one worker after progress, waits for tool cleanup, and backfills while another worker continues', async () => {
  const releaseB = deferred();
  const stopReason = 'Worker A has collected enough evidence';
  let aPid: number | undefined;
  let cStartedWhileBRunning = false;
  let bWaiting = false;
  let stopReportSeen = false;
  let mainTools: string[] = [];
  let workerTools: string[] = [];
  const f = await setupTeamHost(
    async (body, index) => {
      const input = body.input as { type: string; call_id?: string; output?: string }[];
      const task = JSON.stringify(input[0]);
      const joined = JSON.stringify(input);
      const returned = (callId: string) =>
        input.find((item) => item.type === 'function_call_output' && item.call_id === callId)?.output;
      const names = ((body.tools as { name: string }[] | undefined) ?? []).map(({ name }) => name);
      if (task.includes('STOP_TEST_A')) {
        workerTools = names;
        if (returned('a_run')) return final('A unexpectedly resumed', 'a_unexpected');
        if (returned('a_notify'))
          return call('shell', { command: hostNodeScript('wait-for-abort.cjs') }, 'a_run');
        return call('team_notify_parent', { message: 'A is ready for a decision' }, 'a_notify');
      }
      if (task.includes('STOP_TEST_B')) {
        bWaiting = true;
        await releaseB.promise;
        bWaiting = false;
        return final('B completed normally', 'b_done');
      }
      if (task.includes('STOP_TEST_C')) {
        cStartedWhileBRunning = bWaiting;
        return final('C used the released slot', 'c_done');
      }

      mainTools = names;
      if (joined.includes('tool_outcome_unconfirmed'))
        return final('Unexpected tool outcome', `unknown_${index}`);
      if (joined.includes('requestedBy') && joined.includes(stopReason) && joined.includes('cleanup')) {
        stopReportSeen = true;
        if (!returned('stop_again'))
          return call('team_stop_member', { memberId: 'A', reason: 'Retry' }, 'stop_again');
        if (!returned('stop_missing'))
          return call('team_stop_member', { memberId: 'missing', reason: 'Retry' }, 'stop_missing');
        return final('Main processed the stop report', `reported_${index}`);
      }
      if (returned('stop_a')) return final('Main requested the stop', `requested_${index}`);
      if (joined.includes('A is ready for a decision') && !stopReportSeen) {
        await expect.poll(() => bWaiting, { timeout: 5000 }).toBe(true);
        const pidPath = path.join(f.root, 'a.pid');
        await expect
          .poll(() => readFile(pidPath, 'utf8').catch(() => ''), { timeout: 5000 })
          .toMatch(/^\d+$/);
        aPid = Number(await readFile(pidPath, 'utf8'));
        return call('team_stop_member', { memberId: 'A', reason: stopReason }, 'stop_a');
      }
      if (joined.includes('C used the released slot') || stopReportSeen)
        return final('Main reviewed the team update', `review_${index}`);
      return call(
        'spawn_team',
        {
          reason: 'Run two workers and queue a third',
          concurrency: 2,
          members: [
            { id: 'A', parent: 'main', task: 'STOP_TEST_A' },
            { id: 'B', parent: 'main', task: 'STOP_TEST_B' },
            { id: 'C', parent: 'main', task: 'STOP_TEST_C' },
          ],
        },
        'stop_spawn',
      );
    },
    { workspaceTools: true, asyncCoordinator: true },
  );
  try {
    await writeFile(
      path.join(f.root, 'wait-for-abort.cjs'),
      [
        "require('node:fs').writeFileSync('a.pid', String(process.pid));",
        'setTimeout(() => process.exit(7), 12000);',
      ].join('\n'),
    );
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        permissionMode: 'full',
        content: [{ type: 'text', text: 'Coordinate the stop test.' }],
      },
    })) as { runId: RunId };
    await expect.poll(() => cStartedWhileBRunning, { timeout: 10000 }).toBe(true);
    await expect.poll(() => stopReportSeen, { timeout: 5000 }).toBe(true);
    expect(mainTools).toEqual(expect.arrayContaining(['team_steer_member', 'team_stop_member']));
    expect(workerTools).not.toContain('team_stop_member');
    expect(workerTools).not.toContain('team_steer_member');
    expect(aPid).toBeDefined();
    expect(() => process.kill(aPid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));

    releaseB.resolve();
    await expect
      .poll(async () => (await f.store.stateReader.run(runId)).status, { timeout: 10000 })
      .toBe('completed');
    const team = (await f.send({ type: 'team.query', runId })) as unknown as Omit<TeamState, 'inbox'>;
    expect(team.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'A',
          status: 'stopped',
          stopRequest: { requestedBy: 'main', reason: stopReason },
        }),
        expect.objectContaining({ id: 'B', status: 'completed' }),
        expect.objectContaining({ id: 'C', status: 'completed' }),
      ]),
    );
    expect(team.tasks).toContainEqual(expect.objectContaining({ memberId: 'A', status: 'stopped' }));
    const { inbox } = (await f.send({ type: 'team.inbox', runId, memberId: 'main' })) as unknown as Pick<
      TeamState,
      'inbox'
    >;
    const report = inbox.find(
      ({ messageId, from, to }) => messageId.includes(':stop-report:') && from === 'A' && to === 'main',
    );
    expect(JSON.parse(report!.text)).toEqual({
      status: 'stopped',
      memberId: 'A',
      requestedBy: 'main',
      reason: stopReason,
      cleanup: 'complete',
    });
    expect(report?.readAt).toBeDefined();
    const a = team.members.find(({ id }) => id === 'A')!;
    const main = team.members.find(({ id }) => id === 'main')!;
    const workerSurface = await f.store.surfaceReader.read(a.agentSessionId);
    expect(workerSurface.items).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({
          role: 'tool',
          result: expect.objectContaining({
            outcome: expect.objectContaining({
              status: 'cancelled',
              data: expect.objectContaining({ terminationConfirmed: true }),
            }),
          }),
        }),
      }),
    );
    const mainSurface = await f.store.surfaceReader.read(main.agentSessionId);
    const outcomes = mainSurface.items.flatMap(({ message }) =>
      message.role === 'tool' ? [message.result.outcome] : [],
    );
    expect(outcomes).toContainEqual(
      expect.objectContaining({ data: expect.objectContaining({ memberId: 'A', status: 'ended' }) }),
    );
    expect(outcomes).toContainEqual(
      expect.objectContaining({ error: expect.objectContaining({ code: 'INVALID_TARGET' }) }),
    );
  } finally {
    releaseB.resolve();
    await f.close();
  }
}, 30000);

it('supports async coordinator incremental wake-up, dynamic backfill, team_notify_parent, and watchdog heartbeat', async () => {
  const w2Gate = deferred<void>();
  const w3Gate = deferred<void>();
  const notifyGate = deferred<void>();
  const watchdogGate = deferred<void>();

  let w2Settled = false;
  let w3Settled = false;
  let mainWokeBeforeW2Settled = false;
  let w3SpawnedWhileW2InFlight = false;
  let mainWokeOnNotifyWhileW1Active = false;
  let mainWokeOnWatchdog = false;
  let s1Spawned = false;
  let s1Backfilled = false;
  let s2Spawned = false;
  let s3Spawned = false;
  let msgSeq = 0;
  const nextId = (prefix: string) => `${prefix}_${++msgSeq}`;
  let mainToolsSeen: string[] = [];
  let workerToolsSeen: string[] = [];
  let helperToolsSeen: string[] = [];

  const fixture = await modelFixture(async (body) => {
    const input = body.input as { type: string; call_id?: string }[];
    const lastItem = input.at(-1);
    const tools = ((body.tools as { name: string }[] | undefined) ?? []).map((t) => t.name);
    const firstUser = JSON.stringify(input[0] ?? '');
    const joined = JSON.stringify(input);

    // Scenario 1 workers (incremental wake-up & dynamic backfill)
    if (firstUser.includes('ASYNC_W1_FAST')) {
      return final('W1_FAST_REPORT', nextId('async_w1_done'));
    }
    if (firstUser.includes('ASYNC_W2_SLOW')) {
      await w2Gate.promise;
      w2Settled = true;
      return final('W2_SLOW_REPORT', nextId('async_w2_done'));
    }
    if (firstUser.includes('ASYNC_W3_BACKFILL')) {
      w2Gate.resolve();
      w3Gate.resolve();
      await w3Gate.promise;
      w3Settled = true;
      return final('W3_BACKFILL_REPORT', nextId('async_w3_done'));
    }

    // Scenario 2 workers (team_notify_parent + Depth-2 tool visibility)
    if (firstUser.includes('NOTIFY_D2_HELPER')) {
      helperToolsSeen = tools;
      return final('HELPER_DONE', nextId('notify_d2_done'));
    }
    if (firstUser.includes('NOTIFY_W1_TASK')) {
      workerToolsSeen = tools;
      if (joined.includes('HELPER_DONE')) {
        return final('NOTIFY_W1_FINAL_REPORT', nextId('notify_w1_final'));
      }
      if (lastItem?.type === 'function_call_output' && lastItem.call_id === 'notify_d1_spawn') {
        return final('Waiting for helper.', nextId('notify_w1_wait_d2'));
      }
      if (lastItem?.type === 'function_call_output' && lastItem.call_id === 'notify_parent_call') {
        await notifyGate.promise;
        return call(
          'spawn_team',
          {
            reason: 'Spawn depth-2 helper after notify',
            members: [{ id: 'helper-n1', parent: 'nw1', task: 'NOTIFY_D2_HELPER' }],
          },
          'notify_d1_spawn',
        );
      }
      return call(
        'team_notify_parent',
        { message: 'Offset leak confirmed', kind: 'milestone' },
        'notify_parent_call',
      );
    }

    // Scenario 3 worker (watchdog heartbeat)
    if (firstUser.includes('WATCHDOG_SLOW_TASK')) {
      await watchdogGate.promise;
      return final('WATCHDOG_W1_REPORT', nextId('watchdog_w1_done'));
    }

    // Main turns
    mainToolsSeen = tools;
    if (firstUser.includes('Scenario 1: async backfill')) {
      if (!s1Backfilled && joined.includes('W1_FAST_REPORT') && !joined.includes('W2_SLOW_REPORT')) {
        if (!w2Settled) mainWokeBeforeW2Settled = true;
        if (!w2Settled) w3SpawnedWhileW2InFlight = true;
        s1Backfilled = true;
        return call(
          'spawn_team',
          {
            reason: 'Backfill w3 while w2 is active',
            members: [{ id: 'w3', parent: 'main', task: 'ASYNC_W3_BACKFILL' }],
          },
          's1_backfill',
        );
      }
      if (joined.includes('All team workers have completed')) {
        return final('SCENARIO_1_CONVERGED', nextId('s1_done'));
      }
      if (s1Spawned) {
        return final('Acknowledged incremental update.', nextId('s1_ack'));
      }
      s1Spawned = true;
      return call(
        'spawn_team',
        {
          reason: 'Initial wave w1 + w2',
          concurrency: 3,
          members: [
            { id: 'w1', parent: 'main', task: 'ASYNC_W1_FAST' },
            { id: 'w2', parent: 'main', task: 'ASYNC_W2_SLOW' },
          ],
        },
        's1_spawn',
      );
    }

    if (firstUser.includes('Scenario 2: notify parent')) {
      if (
        joined.includes('[milestone] Offset leak confirmed') &&
        !joined.includes('NOTIFY_W1_FINAL_REPORT')
      ) {
        mainWokeOnNotifyWhileW1Active = true;
        notifyGate.resolve();
        return final('Acknowledged notification, returning to idle.', nextId('s2_ack'));
      }
      if (joined.includes('NOTIFY_W1_FINAL_REPORT')) {
        return final('SCENARIO_2_CONVERGED', nextId('s2_done'));
      }
      if (s2Spawned) {
        return final('Acknowledged update.', nextId('s2_idle'));
      }
      s2Spawned = true;
      return call(
        'spawn_team',
        {
          reason: 'Spawn nw1 for notify test',
          members: [{ id: 'nw1', parent: 'main', task: 'NOTIFY_W1_TASK' }],
        },
        's2_spawn',
      );
    }

    if (firstUser.includes('Scenario 3: watchdog')) {
      if (joined.includes('Coordinator Watchdog Heartbeat') && joined.includes('wd1')) {
        mainWokeOnWatchdog = true;
        watchdogGate.resolve();
        return final('Watchdog checked active worker wd1.', nextId('s3_watchdog_ack'));
      }
      if (joined.includes('WATCHDOG_W1_REPORT')) {
        return final('SCENARIO_3_CONVERGED', nextId('s3_done'));
      }
      if (s3Spawned) {
        return final('Returning to idle.', nextId('s3_idle'));
      }
      s3Spawned = true;
      return call(
        'spawn_team',
        {
          reason: 'Spawn wd1 for watchdog test',
          members: [{ id: 'wd1', parent: 'main', task: 'WATCHDOG_SLOW_TASK' }],
        },
        's3_spawn',
      );
    }

    return final('UNEXPECTED_MAIN_PROMPT', nextId('unexpected'));
  });

  const root = await mkdtemp(path.resolve('.tmp/v01-async-coord-'));
  const home = await mkdtemp(path.resolve('.tmp/v01-async-coord-home-'));
  const catalogPath = path.join(root, '.saturn/config.toml');
  await mkdir(path.dirname(catalogPath), { recursive: true });
  await writeFile(
    catalogPath,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'main',
        workspace_tools: true,
        run_defaults: { mode_ref: 'async@1', max_model_attempts: 24 },
        modes: {
          'async@1': {
            display_name: 'Async Team Mode',
            team: { max_depth: 2, async_coordinator: true, coordinator_poll_interval_ms: 120 },
          },
        },
        profiles: {
          main: {
            provider_id: 'main-provider',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:SATURN_V01_TEAM_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
      }),
    ),
  );
  const env = {
    ...fixtureProcessEnvironment(),
    SATURN_HOME: home,
    SATURN_V01_TEAM_KEY: 'synthetic-v01-team-key',
  };
  const children = new Set<unknown>();
  const host = startHost(root, catalogPath, env, children);
  await host.ready;

  try {
    const ws = (await hostCommand(root, { type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    const sess1 = (await hostCommand(root, {
      type: 'session.create',
      workspaceId: ws.workspaceId,
      title: 'async-coordinator-s1',
    })) as { sessionId: SessionId };
    const sess2 = (await hostCommand(root, {
      type: 'session.create',
      workspaceId: ws.workspaceId,
      title: 'async-coordinator-s2',
    })) as { sessionId: SessionId };
    const sess3 = (await hostCommand(root, {
      type: 'session.create',
      workspaceId: ws.workspaceId,
      title: 'async-coordinator-s3',
    })) as { sessionId: SessionId };

    // 1) Incremental wake-up + dynamic backfill
    const r1 = (await hostCommand(root, {
      type: 'run.submit',
      input: {
        workspaceId: ws.workspaceId,
        sessionId: sess1.sessionId,
        content: [{ type: 'text', text: 'Scenario 1: async backfill' }],
        config: { modeRef: 'async@1' },
      },
    })) as { runId: RunId };
    await expect
      .poll(
        async () =>
          ((await hostCommand(root, { type: 'run.query', runId: r1.runId })) as { status: string }).status,
        { timeout: 20000 },
      )
      .toBe('completed');
    expect(mainWokeBeforeW2Settled).toBe(true);
    expect(w3SpawnedWhileW2InFlight).toBe(true);
    expect(w2Settled).toBe(true);
    expect(w3Settled).toBe(true);
    const t1 = (await hostCommand(root, { type: 'team.query', runId: r1.runId })) as Omit<TeamState, 'inbox'>;
    expect(t1.tasks.map((t) => `${t.memberId}:${t.status}`)).toEqual(
      expect.arrayContaining(['w1:completed', 'w2:completed', 'w3:completed']),
    );

    // 2) team_notify_parent non-blocking wake-up + role/depth tool visibility
    const r2 = (await hostCommand(root, {
      type: 'run.submit',
      input: {
        workspaceId: ws.workspaceId,
        sessionId: sess2.sessionId,
        content: [{ type: 'text', text: 'Scenario 2: notify parent' }],
        config: { modeRef: 'async@1' },
      },
    })) as { runId: RunId };
    await expect
      .poll(
        async () =>
          ((await hostCommand(root, { type: 'run.query', runId: r2.runId })) as { status: string }).status,
        { timeout: 20000 },
      )
      .toBe('completed');
    expect(mainWokeOnNotifyWhileW1Active).toBe(true);
    expect(mainToolsSeen).not.toContain('team_notify_parent');
    expect(workerToolsSeen).toContain('team_notify_parent');
    expect(helperToolsSeen).not.toContain('team_notify_parent');

    // 3) Watchdog heartbeat
    const r3 = (await hostCommand(root, {
      type: 'run.submit',
      input: {
        workspaceId: ws.workspaceId,
        sessionId: sess3.sessionId,
        content: [{ type: 'text', text: 'Scenario 3: watchdog' }],
        config: { modeRef: 'async@1' },
      },
    })) as { runId: RunId };
    await expect
      .poll(
        async () =>
          ((await hostCommand(root, { type: 'run.query', runId: r3.runId })) as { status: string }).status,
        { timeout: 20000 },
      )
      .toBe('completed');
    expect(mainWokeOnWatchdog).toBe(true);

    await hostCommand(root, { type: 'host.shutdown' });
    await host.exited;
  } finally {
    w2Gate.resolve();
    w3Gate.resolve();
    notifyGate.resolve();
    watchdogGate.resolve();
    if (host.child.exitCode === null && host.child.signalCode === null) {
      host.child.kill('SIGKILL');
      await host.exited;
    }
    await fixture.close();
    expect(children.size).toBe(0);
  }
}, 60000);

it('ends main turn immediately upon spawn_team settlement and merges multi-call spawns in one turn', async () => {
  expect(
    extractSpawnTeamCall(
      {
        agentSessionId: 'as_main' as never,
        projectionVersion: 4,
        lastStreamSeq: 2,
        throughPosition: 2 as never,
        generation: 1,
        lastCompactionSeq: 0,
        pendingRequestIds: [],
        items: [
          {
            active: true,
            sourceEventId: 'e1' as never,
            orderSeq: 1,
            orderPart: 0,
            message: {
              id: 'm1' as never,
              agentSessionId: 'as_main' as never,
              runId: 'r1' as never,
              turnId: 't1' as never,
              role: 'tool',
              result: {
                toolCallId: 'tc1' as never,
                effect: 'none',
                outcome: {
                  status: 'success',
                  content: [],
                  data: {
                    kind: 'spawn_team',
                    reason: 'Wave 1',
                    team: { concurrency: 2, members: [{ id: 'w1', parent: 'main', task: 'Task 1' }] },
                  },
                },
              },
            },
          },
          {
            active: true,
            sourceEventId: 'e2' as never,
            orderSeq: 2,
            orderPart: 0,
            message: {
              id: 'm2' as never,
              agentSessionId: 'as_main' as never,
              runId: 'r1' as never,
              turnId: 't1' as never,
              role: 'tool',
              result: {
                toolCallId: 'tc2' as never,
                effect: 'none',
                outcome: {
                  status: 'success',
                  content: [],
                  data: {
                    kind: 'spawn_team',
                    reason: 'Wave 2',
                    team: { concurrency: 5, members: [{ id: 'w2', parent: 'main', task: 'Task 2' }] },
                  },
                },
              },
            },
          },
        ],
        groups: [],
        continuations: [],
      },
      't1' as never,
    ),
  ).toEqual({
    reason: 'Wave 1 / Wave 2',
    team: {
      concurrency: 5,
      members: [
        { id: 'w1', parent: 'main', task: 'Task 1' },
        { id: 'w2', parent: 'main', task: 'Task 2' },
      ],
    },
  });

  let mainExtraCallsInTurn1 = 0;
  let mainTurn1ModelCalls = 0;
  const f = await setupTeamHost((body) => {
    const input = body.input as { type: string; call_id?: string; content?: { text?: string }[] }[];
    const joined = JSON.stringify(input);
    if (joined.includes('Worker task fast')) {
      return final('FAST_WORKER_OK', `fw_${Date.now()}`);
    }
    if (joined.includes('All team workers have completed')) {
      return final('IMMEDIATE_SPAWN_CONVERGED', 'main_done');
    }
    mainTurn1ModelCalls += 1;
    if (input.some((item) => item.type === 'function_call_output' && item.call_id === 'call_imm_spawn')) {
      // Should NEVER reach here because spawn_team immediately terminates Turn 1!
      mainExtraCallsInTurn1 += 1;
      return final('SHOULD_NOT_HAPPEN', 'bad');
    }
    return call(
      'spawn_team',
      {
        reason: 'Launch worker immediately',
        members: [{ id: 'w_fast', parent: 'main', task: 'Worker task fast' }],
      },
      'call_imm_spawn',
    );
  });

  try {
    const submitted = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Run immediate spawn test' }],
      },
    })) as { runId: RunId };

    await expect
      .poll(async () => (await f.store.stateReader.run(submitted.runId)).status, { timeout: 15000 })
      .toBe('completed');

    expect(mainExtraCallsInTurn1).toBe(0);
    expect(mainTurn1ModelCalls).toBe(1);
    const team = await f.store.stateReader.team?.(submitted.runId);
    expect(team?.tasks.map((t) => `${t.memberId}:${t.status}`)).toEqual(['w_fast:completed']);
  } finally {
    await f.close();
  }
}, 20000);

it('keeps depth-2 helpers within the explicitly requested team concurrency', async () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const w1Gate = deferred();
  const w2Gate = deferred();
  const helperStarted = deferred();
  let activeHelpers = 0;
  let maxConcurrentHelpers = 0;

  const f = await setupTeamHost(async (body) => {
    const input = body.input as { type: string; call_id?: string }[];
    const first = JSON.stringify(input[0] ?? '');
    const joined = JSON.stringify(input);

    if (first.includes('DEPTH1_HOLD_1')) {
      await w1Gate.promise;
      return final('W1_HOLD_DONE', `w1_${Date.now()}`);
    }
    if (first.includes('DEPTH1_HOLD_2')) {
      await w2Gate.promise;
      return final('W2_HOLD_DONE', `w2_${Date.now()}`);
    }
    if (first.includes('DEPTH1_SPAWNER')) {
      if (joined.includes('HELPER_1_OK') && joined.includes('HELPER_2_OK')) {
        return final('DEPTH1_SPAWNER_SYNTHESIZED', `w3_done_${Date.now()}`);
      }
      return call(
        'spawn_team',
        {
          reason: 'Launch two parallel depth-2 helpers',
          members: [
            { id: 'h1', parent: 'w3', task: 'DEPTH2_HELPER_1' },
            { id: 'h2', parent: 'w3', task: 'DEPTH2_HELPER_2' },
          ],
        },
        'call_d2_spawn',
      );
    }
    if (first.includes('DEPTH2_HELPER_1') || first.includes('DEPTH2_HELPER_2')) {
      activeHelpers += 1;
      maxConcurrentHelpers = Math.max(maxConcurrentHelpers, activeHelpers);
      helperStarted.resolve();
      await new Promise((r) => setTimeout(r, 20));
      activeHelpers -= 1;
      return final(first.includes('DEPTH2_HELPER_1') ? 'HELPER_1_OK' : 'HELPER_2_OK', `h_${Math.random()}`);
    }

    if (joined.includes('All team workers have completed')) {
      return final('MULTILEVEL_CONC_CONVERGED', 'main_done');
    }
    if (
      joined.includes('W1_HOLD_DONE') ||
      joined.includes('W2_HOLD_DONE') ||
      joined.includes('DEPTH1_SPAWNER_SYNTHESIZED')
    ) {
      return final('Acknowledged wave update.', `ack_${Date.now()}`);
    }
    return call(
      'spawn_team',
      {
        reason: 'Depth-1 wave with concurrency 3 while teamMaxConcurrency=5',
        concurrency: 3,
        members: [
          { id: 'w1', parent: 'main', task: 'DEPTH1_HOLD_1' },
          { id: 'w2', parent: 'main', task: 'DEPTH1_HOLD_2' },
          { id: 'w3', parent: 'main', task: 'DEPTH1_SPAWNER' },
        ],
      },
      'call_d1_wave',
    );
  });

  try {
    const submitted = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        content: [{ type: 'text', text: 'Run multilevel concurrency cap test' }],
        config: {
          teamAsyncCoordinator: true,
          teamMaxDepth: 2,
          teamMaxActiveDepth1: 3,
          teamMaxConcurrency: 5,
        },
      },
    })) as { runId: RunId };

    await helperStarted.promise;
    await expect
      .poll(
        async () =>
          (await f.store.stateReader.team?.(submitted.runId))?.members.filter(
            (member) => member.parent === 'w3' && member.status === 'completed',
          ).length,
      )
      .toBe(2);
    w1Gate.resolve();
    w2Gate.resolve();

    await expect
      .poll(async () => (await f.store.stateReader.run(submitted.runId)).status, { timeout: 20000 })
      .toBe('completed');

    expect(maxConcurrentHelpers).toBe(1);
    const team = await f.store.stateReader.team?.(submitted.runId);
    expect(team?.tasks.map((t) => `${t.memberId}:${t.status}`)).toEqual(
      expect.arrayContaining([
        'w1:completed',
        'w2:completed',
        'w3:completed',
        'h1:completed',
        'h2:completed',
      ]),
    );
  } finally {
    w1Gate.resolve();
    w2Gate.resolve();
    helperStarted.resolve();
    await f.close();
  }
}, 25000);
