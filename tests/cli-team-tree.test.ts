import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import type {
  RunId,
  SessionHistoryMessage,
  SessionHistoryPage,
  SessionId,
  TeamConfig,
  TeamState,
} from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

const { invokeCli } = await import(
  pathToFileURL(path.resolve('tests/fixtures/cli-process-fixture.mjs')).href
);
const { startHost, facts, hostCommand } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);
const final = (text: string, id: string) => ({
  response: nativeResponse([textItem(text, 'final_answer', 'msg_' + id)]),
});
const call = (name: string, args: object, id: string) => ({
  response: nativeResponse([callItem(name, JSON.stringify(args), id)]),
});

async function setup(
  handler: Parameters<typeof modelFixture>[0],
  options: {
    workspaceTools?: boolean;
    modelLimit?: number;
    toolSetVersion?: string;
    teamMaxConcurrency?: number;
  } = {},
) {
  const fixture = await modelFixture(handler);
  const root = await mkdtemp(path.resolve('.tmp/m7-cli-'));
  const filename = path.join(workspaceDataDir(root), 'runtime.sqlite');
  const catalog = path.join(root, '.saturn/config.toml');
  const teamFile = path.join(root, 'team.json');
  await mkdir(path.dirname(catalog));
  await writeFile(
    catalog,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        workspace_tools: options.workspaceTools ?? false,
        run_defaults: {
          max_model_attempts: options.modelLimit ?? 12,
          ...(options.toolSetVersion ? { tool_set_version: options.toolSetVersion } : {}),
        },
        ...(options.teamMaxConcurrency !== undefined
          ? {
              modes: { 'default@1': { team: { max_concurrency: options.teamMaxConcurrency } } },
              // Each worker holds a model request at the same barrier. Reserve a
              // slot for every worker and the coordinator in this fixture only.
              host: {
                model_admission: {
                  member_limit: options.teamMaxConcurrency + 1,
                  group_limit: options.teamMaxConcurrency + 1,
                },
              },
            }
          : {}),
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:M7_FIXTURE_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
      }),
    ),
  );
  const env = { ...fixtureProcessEnvironment(), M7_FIXTURE_KEY: 'synthetic-m7-key' };
  const children = new Set();
  let host = startHost(root, catalog, env, children);
  async function cli(...args: string[]) {
    return invokeCli(root, args, env);
  }
  async function result(...args: string[]) {
    const reply = await cli(...args);
    expect(reply.frames).toMatchObject([{ ok: true }]);
    return reply.frames[0].result;
  }
  async function stop() {
    if (host.child.exitCode === null && host.child.signalCode === null) await cli('shutdown');
    await host.exited;
  }
  try {
    await host.ready;
  } catch (error) {
    await fixture.close();
    throw error;
  }
  return {
    root,
    filename,
    teamFile,
    fixture,
    cli,
    result,
    ipc: (command: object) => hostCommand(root, command),
    human: (...args: string[]) => invokeCli(root, args, env, false),
    async submit(
      team: TeamConfig,
      text: string,
      commandId: string = randomUUID(),
    ): Promise<{ runId: RunId; turnId: string; sessionId: SessionId }> {
      await writeFile(teamFile, JSON.stringify(team));
      return result('submit', '--text', text, '--team-file', teamFile, '--command-id', commandId);
    },
    wait: (id: RunId) => cli('wait', id, '--poll-ms', '20', '--timeout-ms', '20000'),
    async restart() {
      host.child.kill('SIGKILL');
      await host.exited;
      host = startHost(root, catalog, env, children);
      await host.ready;
    },
    stop,
    async close() {
      try {
        await stop();
      } finally {
        await fixture.close();
      }
    },
  };
}

it('runs a nested team with isolated requests, durable direct reports, and a root result', async () => {
  const tasks = { main: 'TASK ROOT', draft: 'TASK DRAFT', scout: 'TASK SCOUT', audit: 'TASK AUDIT' };
  const reports = {
    main: 'ROOT FINAL ' + '段😀'.repeat(5_700),
    draft: 'DRAFT RESULT',
    scout: 'SCOUT RESULT',
    audit: 'AUDIT RESULT',
  };
  const requests = new Map<keyof typeof tasks, string>();
  let releaseLeaves!: () => void;
  const leaves = new Promise<void>((resolve) => {
    releaseLeaves = resolve;
  });
  const f = await setup(async (body) => {
    const joined = JSON.stringify(body);
    const id = Object.entries(tasks).find(([, task]) => joined.includes(task))?.[0] as
      | keyof typeof tasks
      | undefined;
    if (!id) return { status: 400 };
    requests.set(id, joined);
    if (id === 'scout' || id === 'audit') await leaves;
    return final(reports[id], id);
  });
  try {
    const team: TeamConfig = {
      concurrency: 2,
      members: [
        { id: 'draft', parent: 'main', task: tasks.draft },
        { id: 'scout', parent: 'draft', task: tasks.scout },
        { id: 'audit', parent: 'main', task: tasks.audit },
      ],
    };
    const submitted = await f.submit(team, tasks.main, 'm7-team-tree-once');
    const { runId } = submitted;
    expect(await f.submit(team, tasks.main, 'm7-team-tree-once')).toEqual(submitted);
    await expect.poll(() => [...requests.keys()].sort(), { timeout: 10000 }).toEqual(['audit', 'scout']);
    const running: Omit<TeamState, 'inbox'> = await f.result('team', runId);
    const model = await f.ipc({ type: 'run.model', runId });
    expect(model).toMatchObject({ modelId: 'fixed' });
    expect(await f.result('status')).toMatchObject({
      selectedProfile: 'fixture',
      profiles: [{ name: 'fixture', modelId: model.modelId }],
    });
    expect(running.concurrency).toBe(2);
    expect(running.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'main', parent: null }),
        expect.objectContaining({ id: 'draft', parent: 'main' }),
        expect.objectContaining({ id: 'scout', parent: 'draft', status: 'running' }),
        expect.objectContaining({ id: 'audit', parent: 'main', status: 'running' }),
      ]),
    );
    expect(new Set(running.members.map((member) => member.agentSessionId)).size).toBe(4);
    const observed = f.wait(runId);
    releaseLeaves();
    expect(await observed).toMatchObject({
      exitCode: 0,
      frames: [{ result: { status: 'completed', runId } }],
    });
    const progress = await f.result('progress', runId, '--limit', '2');
    expect(progress).toMatchObject({ runId, status: 'completed', hasMore: true });
    expect(progress.events).toHaveLength(2);
    expect(await f.ipc({ type: 'run.progress', runId, after: '0', limit: 2 })).toEqual(progress);
    const timeline = await f.result('query', runId, '--timeline');
    expect(timeline).toMatchObject({
      runId,
      status: 'completed',
      events: expect.arrayContaining([expect.objectContaining({ type: 'run.completed' })]),
    });
    expect(await f.ipc({ type: 'run.timeline', runId, after: '0' })).toEqual(timeline);
    expect(f.fixture.requests).toHaveLength(4);
    for (const [member, request] of requests) {
      for (const [taskMember, task] of Object.entries(tasks)) {
        if (taskMember === member) expect(request).toContain(task);
        else expect(request).not.toContain(task);
      }
    }
    expect(requests.get('draft')).toContain(reports.scout);
    expect(requests.get('draft')).not.toContain(reports.audit);
    expect(requests.get('main')).toContain(reports.draft);
    expect(requests.get('main')).toContain(reports.audit);
    expect(requests.get('main')).not.toContain(reports.scout);

    const { sessionId, ...board }: Omit<TeamState, 'inbox'> & { sessionId: SessionId } = await f.result(
      'team',
      runId,
    );
    expect(sessionId).toBe(submitted.sessionId);
    expect(board.tasks).toHaveLength(3);
    expect(board.tasks.every((task) => task.status === 'completed' && task.resultMessageId)).toBe(true);
    expect((await f.human('team', runId)).stdout).toContain('Task scout completed');
    const inbox: Pick<TeamState, 'inbox'> = await f.result('inbox', runId);
    expect(inbox.inbox).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: 'scout',
          to: 'draft',
          text: reports.scout,
          readAt: expect.any(String),
        }),
        expect.objectContaining({
          from: 'draft',
          to: 'main',
          text: reports.draft,
          readAt: expect.any(String),
        }),
        expect.objectContaining({
          from: 'audit',
          to: 'main',
          text: reports.audit,
          readAt: expect.any(String),
        }),
      ]),
    );
    expect(inbox.inbox).toHaveLength(3);
    expect((await f.result('inbox', runId, '--member', 'main')).inbox).toEqual(
      inbox.inbox.filter((message) => message.to === 'main'),
    );
    expect((await f.human('inbox', runId, '--member', 'draft')).stdout).toContain(
      'Report scout -> draft read',
    );

    const events = facts(f.root);
    const rootSession = board.members.find((member) => member.id === 'main')!.agentSessionId;
    const rootFinal = events.find(
      (event: any) =>
        event.event_type === 'message.assistant.added' &&
        event.payload.message.agentSessionId === rootSession,
    );
    const done = events.find((event: any) => event.event_type === 'run.completed');
    expect(done).toMatchObject({ run_id: runId, payload: { resultMessageId: rootFinal.payload.message.id } });
    expect(rootFinal.payload.message.content).toEqual([{ type: 'text', text: reports.main }]);
    expect(events.filter((event: any) => event.event_type === 'run.created')).toHaveLength(1);

    const historyRequest = { type: 'session.history', sessionId, limit: 1 };
    const latestPage: SessionHistoryPage = await f.ipc(historyRequest);
    expect(latestPage.messages).toHaveLength(1);
    const preview = latestPage.messages[0]!;
    expect(preview).toMatchObject({ role: 'assistant', nextOffset: preview.text.length });
    expect(latestPage.nextBefore).toBe(preview.position);
    const tail: SessionHistoryMessage = await f.ipc({
      type: 'session.history.message',
      sessionId,
      position: preview.position,
      offset: preview.nextOffset,
    });
    expect(tail).toMatchObject({ id: preview.id, position: preview.position, role: 'assistant' });
    expect(preview.text + tail.text).toBe(reports.main);
    const olderPage: SessionHistoryPage = await f.ipc({
      ...historyRequest,
      through: latestPage.through,
      before: latestPage.nextBefore,
    });
    expect(olderPage).toMatchObject({ through: latestPage.through, messages: [{ text: tasks.main }] });

    await f.stop();
    const store = await openSqliteStore({ filename: f.filename, instanceId: randomUUID() });
    try {
      await store.rebuild();
      expect(await store.stateReader.team!(runId)).toEqual({ ...board, ...inbox });
      const scoutSession = board.members.find((member) => member.id === 'scout')!.agentSessionId;
      const member = await store.sessionDetails(scoutSession as unknown as SessionId);
      expect(member.member).toEqual({
        id: 'scout',
        agentSessionId: scoutSession,
        parentSessionId: sessionId,
      });
      const history = await store.sessionHistory({
        type: 'session.history',
        sessionId,
        agentSessionId: scoutSession,
        limit: 40,
      });
      if (!('messages' in history)) throw new Error('Expected a history page');
      expect(history.messages.map(({ text }) => text)).toEqual([tasks.scout, reports.scout]);
      const parentHistory = await store.sessionHistory({ type: 'session.history', sessionId, limit: 40 });
      if (!('messages' in parentHistory)) throw new Error('Expected a parent history page');
      expect(parentHistory.messages.map(({ text }) => text)).toEqual([tasks.main, preview.text]);
    } finally {
      await store.close();
    }
  } finally {
    releaseLeaves();
    await f.close();
  }
}, 60000);

it('restores independent member approvals and rejects a stale edit after another member writes', async () => {
  const file = 'shared.txt';
  const f = await setup(
    (body) => {
      const input = body.input as { type: string; call_id?: string; output?: string }[];
      const text = JSON.stringify(input);
      if (text.includes('EDIT SUMMARY')) return final('SUMMARY COMPLETE', 'root');
      const writer = text.includes('EDIT ALPHA') ? 'alpha' : 'beta';
      const editResult = input.find(
        (item) => item.type === 'function_call_output' && item.call_id === 'edit_' + writer,
      );
      if (editResult)
        return final(
          writer +
            (editResult.output?.includes('FILE_VERSION_CONFLICT') ? ' stale revision' : ' write applied'),
          writer,
        );
      const readResult = input.find(
        (item) => item.type === 'function_call_output' && item.call_id === 'read_' + writer,
      );
      if (!readResult) return call('read_file', { path: file }, 'read_' + writer);
      const revision = /SHA-256: ([a-f0-9]{64})/.exec(readResult.output ?? '')?.[1];
      if (!revision) return { status: 400 };
      return call(
        'edit_file',
        { path: file, old_text: 'original', new_text: writer, expected_sha256: revision },
        'edit_' + writer,
      );
    },
    { workspaceTools: true, toolSetVersion: '7' },
  );
  try {
    await writeFile(path.join(f.root, file), 'original\n');
    const { runId } = await f.submit(
      {
        members: [
          { id: 'alpha', parent: 'main', task: 'EDIT ALPHA' },
          { id: 'beta', parent: 'main', task: 'EDIT BETA' },
        ],
        concurrency: 2,
      },
      'EDIT SUMMARY',
    );
    expect(await f.wait(runId)).toMatchObject({
      exitCode: 0,
      frames: [{ result: { status: 'paused', pauseReason: 'approval' } }],
    });
    const before = await f.result('query', runId);
    const updates = before.tools.filter((tool: any) => tool.call.toolName === 'edit_file');
    expect(updates).toHaveLength(2);
    expect(new Set(updates.map((tool: any) => tool.call.arguments.value.expected_sha256)).size).toBe(1);
    for (const update of updates)
      expect(update).toMatchObject({
        call: { toolVersion: '4' },
        memberId: expect.any(String),
        approval: { status: 'pending' },
        attempts: [],
      });
    expect((await f.result('inbox', runId)).inbox).toEqual([]);
    expect((await f.cli('resume', runId)).frames).toMatchObject([
      { ok: false, error: { code: 'RUN_BLOCKED' } },
    ]);
    await f.restart();
    expect((await f.result('query', runId)).tools).toEqual(before.tools);
    for (const update of updates) {
      await f.result(
        'approval',
        runId,
        '--approval',
        update.approval.request.approvalId,
        '--tool-call',
        update.call.id,
        '--approve',
        '--defer-resume',
      );
    }
    expect((await f.result('query', runId)).status).toBe('paused');
    expect(await readFile(path.join(f.root, file), 'utf8')).toBe('original\n');
    await f.result('resume', runId);
    expect(await f.wait(runId)).toMatchObject({ exitCode: 0, frames: [{ result: { status: 'completed' } }] });
    const after = await f.result('query', runId);
    const edits = after.tools.filter((tool: any) => tool.call.toolName === 'edit_file');
    expect(edits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ result: expect.objectContaining({ effect: 'applied' }) }),
        expect.objectContaining({
          result: expect.objectContaining({
            effect: 'none',
            outcome: { status: 'error', error: expect.objectContaining({ code: 'FILE_VERSION_CONFLICT' }) },
          }),
        }),
      ]),
    );
    expect(edits.every((tool: any) => tool.attempts.length === 1)).toBe(true);
    const reports: TeamState['inbox'] = (await f.result('inbox', runId, '--member', 'main')).inbox;
    const writer = reports.find((report) => report.text.endsWith('write applied'))?.from;
    expect(writer).toMatch(/^(alpha|beta)$/);
    expect(await readFile(path.join(f.root, file), 'utf8')).toBe(writer + '\n');
    expect(reports.some((report) => report.text.endsWith('stale revision'))).toBe(true);
    expect(facts(f.root).filter((event: any) => event.event_type === 'tool.approval.resolved')).toHaveLength(
      2,
    );
    expect((await f.result('status')).driverFailures).toEqual([]);
  } finally {
    await f.close();
  }
}, 60000);

it.each(['live', 'restart', 'restart-deferred'])(
  'honors an approval made while a teammate is still running (%s)',
  async (variant) => {
    const contents = 'before\n';
    const file = 'early.txt';
    const revision = createHash('sha256').update(contents).digest('hex');
    let releaseSibling!: () => void;
    const sibling = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    const f = await setup(
      async (body) => {
        const input = body.input as { type: string }[];
        const text = JSON.stringify(input);
        if (text.includes('EARLY REPORT')) return final('ROOT FINISHED', 'root');
        if (text.includes('EARLY SIBLING')) {
          await sibling;
          return final('SIBLING FINISHED', 'sibling');
        }
        if (input.some(({ type }) => type === 'function_call_output')) return final('EDIT FINISHED', 'edit');
        return call(
          'edit_file',
          { path: file, old_text: 'before', new_text: 'after', expected_sha256: revision },
          'edit',
        );
      },
      { workspaceTools: true, toolSetVersion: '7' },
    );
    try {
      await writeFile(path.join(f.root, file), contents);
      const { runId } = await f.submit(
        {
          concurrency: 2,
          members: [
            { id: 'workerA', parent: 'main', task: 'EARLY WRITER' },
            { id: 'workerB', parent: 'main', task: 'EARLY SIBLING' },
          ],
        },
        'EARLY REPORT',
      );
      await expect
        .poll(async () => (await f.result('progress', runId)).pendingApprovals, { timeout: 10000 })
        .toMatchObject([{ memberId: 'workerA', toolName: 'edit_file', resources: expect.any(Array) }]);
      expect(
        f.fixture.requests.some((request) => JSON.stringify(request.body.input).includes('EARLY SIBLING')),
      ).toBe(true);
      const run = await f.result('query', runId);
      expect(run.status).toBe('running');
      const edit = run.tools[0];
      const turn = run.turns.find(({ id }: { id: string }) => id === edit.turnId);
      expect(turn).toMatchObject({
        status: 'paused',
        pausedAt: expect.any(String),
        deadlineAt: expect.any(String),
      });
      const progress = await f.result('progress', runId, '--after', run.throughPosition);
      expect(progress).toMatchObject({
        status: 'running',
        liveAgents: {
          main: { phase: 'idle' },
          workerA: { phase: 'waiting_approval', currentTool: 'edit_file', stepCount: 1 },
          workerB: { phase: 'thinking', requestStartedAt: expect.any(String) },
        },
        pendingApprovals: [
          {
            memberId: 'workerA',
            approvalId: edit.approval.request.approvalId,
            toolCallId: edit.call.id,
            turnId: turn.id,
            reason: expect.any(String),
            expiresAt: expect.any(String),
          },
        ],
      });
      await f.result(
        'approval',
        runId,
        '--tool-call',
        edit.call.id,
        '--approval',
        edit.approval.request.approvalId,
        '--approve',
        ...(variant === 'restart-deferred' ? ['--defer-resume'] : []),
      );
      if (variant === 'live') {
        const page = await f.result('progress', runId, '--after', run.throughPosition);
        const resumed = page.events.find(({ type }: { type: string }) => type === 'turn.resumed');
        expect(resumed).toMatchObject({ turnId: turn.id, memberId: 'workerA', reason: 'approval' });
        expect(Date.parse(resumed.deadlineAt)).toBeGreaterThan(Date.parse(turn.deadlineAt));
        await expect
          .poll(
            async () => {
              const state = await f.result('team', runId);
              return Object.fromEntries(
                state.members.map(({ id, status }: { id: string; status: string }) => [id, status]),
              );
            },
            { timeout: 4000 },
          )
          .toMatchObject({ workerA: 'completed', workerB: 'running' });
        expect((await f.result('progress', runId)).pendingApprovals).toEqual([]);
        expect((await f.result('query', runId)).status).toBe('running');
      } else if (variant === 'restart-deferred') {
        expect(await readFile(path.join(f.root, file), 'utf8')).toBe(contents);
      } else {
        // Keep the sibling blocked while the approved edit records its outcome before the restart.
        await expect
          .poll(async () => (await f.result('query', runId)).tools[0], { timeout: 10000 })
          .toMatchObject({ status: 'settled', result: { effect: 'applied' } });
      }
      if (variant !== 'live') await f.restart();
      releaseSibling();
      if (variant === 'restart-deferred') {
        expect(await f.wait(runId)).toMatchObject({
          exitCode: 0,
          frames: [{ result: { status: 'paused' } }],
        });
        await f.restart();
        expect((await f.result('query', runId)).status).toBe('paused');
        expect(await readFile(path.join(f.root, file), 'utf8')).toBe(contents);
        await f.result('resume', runId);
      }
      await expect
        .poll(async () => (await f.result('query', runId)).status, { timeout: 10000 })
        .toBe('completed');
      expect(await readFile(path.join(f.root, file), 'utf8')).toBe('after\n');
      expect((await f.result('inbox', runId)).inbox).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            from: 'workerA',
            to: 'main',
            text: 'EDIT FINISHED',
            readAt: expect.any(String),
          }),
          expect.objectContaining({
            from: 'workerB',
            to: 'main',
            text: 'SIBLING FINISHED',
            readAt: expect.any(String),
          }),
        ]),
      );
      expect((await f.result('status')).driverFailures).toEqual([]);
    } finally {
      releaseSibling();
      await f.close();
    }
  },
  60000,
);

it('enforces one shared model attempt across two workers and preserves the resulting failure', async () => {
  const f = await setup(() => final('WORKER RESULT', 'worker'), { modelLimit: 1 });
  try {
    const { runId } = await f.submit(
      {
        concurrency: 2,
        members: [
          { id: 'first', parent: 'main', task: 'TASK FIRST' },
          { id: 'second', parent: 'main', task: 'TASK SECOND' },
        ],
      },
      'TASK FINAL',
    );
    expect(await f.wait(runId)).toMatchObject({ exitCode: 4, frames: [{ result: { status: 'failed' } }] });
    expect(await f.result('query', runId)).toMatchObject({
      modelAttempts: 1,
      reservedTokens: 0,
      error: { code: 'LIMIT' },
    });
    expect(f.fixture.requests.length).toBeLessThanOrEqual(1);
    expect(facts(f.root).filter((event: any) => event.event_type === 'model.requested')).toHaveLength(1);
    expect(facts(f.root).filter((event: any) => event.event_type === 'run.failed')).toHaveLength(1);
    expect((await f.result('status')).driverFailures).toEqual([]);
  } finally {
    await f.close();
  }
}, 60000);

it('rejects an invalid team file before creating a workspace, Session, or Run', async () => {
  const f = await setup(() => final('FORBIDDEN', 'unexpected'));
  try {
    await writeFile(f.teamFile, JSON.stringify({ members: [{ id: 'loop', parent: 'loop', task: 'cycle' }] }));
    const rejected = await f.cli('submit', '--text', 'ROOT TASK', '--team-file', f.teamFile);
    expect(rejected).toMatchObject({
      exitCode: 2,
      frames: [{ ok: false, error: { code: 'INVALID_TEAM_CONFIG' } }],
    });
    expect(f.fixture.requests).toEqual([]);
    expect(facts(f.root)).toEqual([]);
  } finally {
    await f.close();
  }
}, 60000);

it.skipIf(!process.env.SATURN_TEAM_SWITCH_BENCH)(
  'times repeated terminal switches while ten workers extend long histories',
  async () => {
    const { vi } = await import('vitest');
    const { startRepl } = await import('../apps/cli/src/repl.js');
    const client = await import('../apps/cli/src/client.js');
    const tui = await import('../apps/cli/src/tui.js');
    const ids = Array.from({ length: 10 }, (_, i) => 'w' + String(i).padStart(2, '0'));
    const warmup = 12;
    const passes = 6;
    const counts = new Map<string, number>();
    const gates = Array.from({ length: passes + 1 }, () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    });
    let stopping = false;
    const f = await setup(
      async (body) => {
        const id = /LOCAL_DOC_(w\d\d)/.exec(JSON.stringify(body.input))?.[1];
        if (!id || stopping) return final('Complete', 'main');
        const n = counts.get(id) ?? 0;
        counts.set(id, n + 1);
        if (n >= warmup) await gates[n - warmup]?.promise;
        if (n === warmup + passes || stopping) return final('Finished ' + id, id);
        const label = 'PAGE_' + id + '_' + n;
        const paragraph = '混合文本检查 · Review the local document and record the relevant paragraph.';
        const text = Array.from({ length: 28 }, (_, i) => label + ' ' + i + ' ' + paragraph).join('\n\n');
        return {
          response: nativeResponse([
            textItem(text, 'commentary', 'msg_' + id + '_' + n),
            callItem('read_file', JSON.stringify({ path: 'sample.txt' }), 'read_' + id + '_' + n),
          ]),
        };
      },
      { workspaceTools: true, modelLimit: 300, teamMaxConcurrency: ids.length },
    );
    const saved = new Map<object, Map<string, PropertyDescriptor | undefined>>();
    function setProp(obj: object, key: string, value: unknown) {
      if (!saved.has(obj)) saved.set(obj, new Map());
      saved.get(obj)!.set(key, Object.getOwnPropertyDescriptor(obj, key));
      Object.defineProperty(obj, key, { configurable: true, value });
    }
    let repl: Promise<void> | undefined;
    let leave: (() => void) | undefined;
    let frame = '';
    let current:
      | {
          id: string;
          agent: string;
          expected: string;
          start: number;
          request: number;
          response: number;
          first: number;
          fresh: number;
        }
      | undefined;
    const samples: {
      pass: number;
      id: string;
      first: number;
      fresh: number;
      queue: number | null;
      ipc: number | null;
      paint: number | null;
      markdownMs: number;
      markdownCalls: number;
    }[] = [];
    let markdownMs = 0;
    let markdownCalls = 0;
    let caughtUp = false;
    async function until(check: () => boolean, name: string, timeout = 60000) {
      const deadline = performance.now() + timeout;
      while (!check()) {
        if (performance.now() > deadline)
          throw new Error(
            'Timeout ' +
              name +
              ' ' +
              JSON.stringify([...counts]) +
              ' ' +
              JSON.stringify(current) +
              ' ' +
              frame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').slice(-1400),
          );
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }
    try {
      await writeFile(path.join(f.root, 'sample.txt'), 'LOCAL_FILE_OK');
      const run = await f.submit(
        { concurrency: 10, members: ids.map((id) => ({ id, parent: 'main', task: 'LOCAL_DOC_' + id })) },
        'Review documents.',
      );
      await until(() => ids.every((id) => counts.get(id) === warmup + 1), 'initial worker histories', 180000);
      const team = await f.ipc({ type: 'team.query', runId: run.runId });
      expect(
        team.members.filter((m: { status: string }) => m.status === 'running').length,
      ).toBeGreaterThanOrEqual(10);
      const routes = new Map<string, string>(
        team.members.map((m: { id: string; agentSessionId: string }) => [m.id, m.agentSessionId]),
      );
      const markdown = await import('../apps/cli/src/markdown.js');
      const renderMarkdown = markdown.renderMarkdown;
      vi.spyOn(markdown, 'renderMarkdown').mockImplementation((...args) => {
        if (!current) return renderMarkdown(...args);
        const start = performance.now();
        try {
          return renderMarkdown(...args);
        } finally {
          markdownCalls++;
          markdownMs += performance.now() - start;
        }
      });
      const request = client.request;
      vi.spyOn(client, 'request').mockImplementation(async (...args) => {
        const command = args[1] as { type: string; agentSessionId?: string };
        const sample = current;
        const isTarget =
          sample && command.type === 'session.history' && command.agentSessionId === sample.agent;
        if (isTarget) sample.request = performance.now();
        const reply = await request(...args);
        if (isTarget) sample.response = performance.now();
        if (command.type === 'run.progress' && reply.ok && !(reply.result as { hasMore?: boolean }).hasMore)
          caughtUp = true;
        return reply;
      });
      const create = tui.createOrbitalTui;
      vi.spyOn(tui, 'createOrbitalTui').mockImplementation((options) => {
        const view = create(options);
        leave = () => view.leave();
        return view;
      });
      setProp(process.stdin, 'isTTY', true);
      setProp(process.stdin, 'setRawMode', () => {});
      setProp(process.stdout, 'isTTY', true);
      setProp(process.stdout, 'columns', 150);
      setProp(process.stdout, 'rows', 40);
      // The renderer sends only changed rows. Preserve their absolute screen positions.
      const rows = Array<string>(40).fill('');
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        const raw = String(chunk);
        if (raw.includes('\x1b[?1049h') || raw.includes('\x1b[2J')) rows.fill('');
        const changed: string[] = [];
        for (const [, y, x, body] of raw.matchAll(/\x1b\[(\d+);(\d+)H(.*?)(?=\x1b\[\d+;\d+H|$)/gs)) {
          const line = body!.replaceAll(/\x1b\[\?(?:7|25)[hl]/g, '');
          if (x !== '1' || !line) continue;
          rows[Number(y) - 1] = line;
          changed.push(line);
        }
        frame = rows.join('\n');
        const s = changed.join('\n');
        if (current && s.includes('PAGE_' + current.id + '_')) {
          current.first ||= performance.now();
          if (s.includes(current.expected)) current.fresh ||= performance.now();
        }
        return true;
      });
      repl = startRepl({ workdir: f.root, sessionId: run.sessionId });
      await until(() => caughtUp && frame.includes('w09'), 'attached view');
      for (let pass = 0; pass < passes; pass++) {
        gates[pass]!.release();
        for (const id of ids) {
          const row =
            frame.split('\n').findIndex((line) =>
              line
                .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
                .slice(-42)
                .includes(id),
            ) + 1;
          expect(row, 'sidebar row ' + id).toBeGreaterThan(0);
          const s = {
            id,
            agent: routes.get(id)!,
            expected: `PAGE_${id}_${warmup + pass} `,
            start: performance.now(),
            request: 0,
            response: 0,
            first: 0,
            fresh: 0,
          };
          markdownMs = 0;
          markdownCalls = 0;
          current = s;
          process.stdin.emit('data', `\x1b[<0;120;${row}M\x1b[<0;120;${row}m`);
          await until(() => s.fresh > 0 && (pass > 0 || s.response > 0), 'render ' + id, 10000);
          if (!pass) expect(s.response).toBeGreaterThan(s.start);
          else expect(s.request).toBe(0);
          samples.push({
            pass,
            id,
            first: s.first - s.start,
            fresh: s.fresh - s.start,
            queue: s.request ? s.request - s.start : null,
            ipc: s.response ? s.response - s.request : null,
            paint: s.response ? Math.max(s.fresh - s.response, 0) : null,
            markdownMs,
            markdownCalls,
          });
          current = undefined;
        }
        await until(() => ids.every((id) => counts.get(id) === warmup + pass + 2), 'next concurrent wave');
      }
      leave?.();
      await repl;
      stopping = true;
      gates.at(-1)!.release();
      expect((await f.wait(run.runId)).frames.at(-1)?.result.status).toBe('completed');
      expect(f.fixture.requests.length).toBe(191);
    } finally {
      stopping = true;
      for (const gate of gates) gate.release();
      leave?.();
      await repl;
      vi.restoreAllMocks();
      for (const [obj, props] of saved)
        for (const [key, desc] of props) {
          if (desc) Object.defineProperty(obj, key, desc);
          else Reflect.deleteProperty(obj, key);
        }
      await f.close();
    }
    expect(samples).toHaveLength(passes * ids.length);
    console.info('TEAM_SWITCH_SAMPLES ' + JSON.stringify(samples));
  },
  300000,
);
