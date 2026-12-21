import path from 'node:path';
import { afterEach, expect, it, vi, describe } from 'vitest';
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  canonicalJson,
  eventPositionCodec,
  RuntimeError,
  slimModelRequest,
  streamForScope,
  streamsRequiredForCommit,
} from '@saturn-universe/core';
import type {
  AgentExecutionScope,
  AgentId,
  AgentSessionId,
  CommandId,
  EventPosition,
  EventScope,
  RunId,
  RunProgressPage,
  SessionId,
  SessionHistoryMessage,
  SessionHistoryPage,
  TurnId,
  WorkspaceId,
  RuntimeEvent,
  ApprovalId,
  StepId,
  ToolMessage,
  ResponsesHistoryPlan,
} from '@saturn-universe/core';
import { createCommandHandler, createRuntimeJournal } from '@saturn-universe/runtime';
import {
  coreProjectionName,
  coreProjectionVersion,
  initialProjection,
  initialSurface,
  projectBatchWithChanges,
  reduceSurface,
  projectBatch,
} from '@saturn-universe/projections';
import { openSqliteStore, restoreSqliteBackup } from '@saturn-universe/storage';
import type { SqliteStore } from '@saturn-universe/storage';
import { Sqlite } from '../packages/storage/src/driver.js';
import { captureHistory, restoreHistory } from '../packages/storage/src/history-archive.js';
import { decodeEventPayload } from '../packages/storage/src/stored-json.js';
import { persistProjection } from '../packages/storage/src/projection-checkpoint.js';
import {
  createProjectionReaders,
  readAdmission,
  readSessionHistory,
  readSessionList,
} from '../packages/storage/src/queries.js';
import { decodeCommit, decodeStoredRuntimeEvent } from '../packages/storage/src/validation.js';
import {
  binding,
  command,
  config,
  event,
  hash,
  modelPair,
  time,
  toolDefinition,
} from './fixtures/event-fixtures.js';
import { createRequire } from 'node:module';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { toolHarness } from './fixtures/tool-fixtures.js';
import { resumeTeamAdmission, spawnTeam } from '../packages/runtime/src/team-admission.js';
import { createLiveText, runProgress } from '../apps/runtime-host/src/progress.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: vi.fn(async (source: string, destination: string) => {
      if (destination.includes('other-device') && !source.includes('other-device'))
        throw Object.assign(new Error('cross-device rename'), { code: 'EXDEV' });
      await databasePublication.before?.(destination, 'rename');
      return actual.rename(source, destination);
    }),
    link: vi.fn(async (source: string, destination: string) => {
      await databasePublication.before?.(destination, 'link');
      return actual.link(source, destination);
    }),
  };
});

const plan: ResponsesHistoryPlan = {
  version: 1,
  binding,
  epochId: 'audit',
  decision: { kind: 'new' },
  fullInput: [],
  fullInputDigest: hash([]),
  configurationDigest: 'audit',
  replaySources: [],
  transport: { kind: 'local_replay' },
};

const stores = new Set<SqliteStore>();
const databasePublication = vi.hoisted(() => ({
  before: undefined as ((destination: string, method: 'rename' | 'link') => Promise<void>) | undefined,
}));
afterEach(async () => {
  databasePublication.before = undefined;
  vi.restoreAllMocks();
  for (const store of stores) await store.close();
  stores.clear();
});

async function fixture(withArtifact = false, prompt = 'audit') {
  const root = await mkdtemp(path.resolve('.tmp/audit-storage-'));
  const filename = path.join(root, 'runtime.sqlite');
  const store = await openSqliteStore({ filename, instanceId: 'audit' });
  stores.add(store);
  const handler = createCommandHandler({
    commit: store,
    reader: store,
    receipt: (id, digest) => store.receipt(id, digest),
    hash,
    id: randomUUID,
    now: () => time,
    epoch: store.epoch,
    rootUri: pathToFileURL(root).href,
  });
  const { workspaceId } = (await handler.handle(randomUUID() as CommandId, {
    type: 'workspace.create',
    rootUri: pathToFileURL(root).href,
  })) as { workspaceId: WorkspaceId };
  const w = { workspaceId };
  const { sessionId } = (await handler.handle(randomUUID() as CommandId, {
    type: 'session.create',
    workspaceId,
    title: 'audit',
  })) as { sessionId: SessionId };
  const s = { sessionId };
  const artifact = withArtifact
    ? await store.artifactStore.put(new TextEncoder().encode('audit artifact'), 'application/octet-stream')
    : undefined;
  const task = (await handler.handle(randomUUID() as CommandId, {
    type: 'run.submit',
    input: {
      ...w,
      ...s,
      content: artifact ? [{ type: 'file', artifact, name: 'audit.bin' }] : [{ type: 'text', text: prompt }],
      config,
    },
  })) as { runId: RunId; turnId: TurnId };
  const member = Object.values((await store.snapshot()).state.memberships)[0]!;
  const route: AgentExecutionScope = {
    kind: 'agent_session',
    ...w,
    ...s,
    runId: task.runId,
    agentId: member.agentId,
    agentSessionId: member.agentSessionId,
  };
  const runScope = { kind: 'run' as const, ...w, ...s, runId: task.runId };
  await command(store, [
    event('run.started', runScope, { startedAt: time }),
    event('turn.started', route, { turnId: task.turnId, startedAt: time }),
  ]);
  return { root, filename, store, handler, task, route, runScope, artifact };
}

it('creates the session library on the first folder edit after a Host restart', async () => {
  const f = await fixture();
  const sessionId = f.runScope.sessionId;
  await f.store.close();
  stores.delete(f.store);
  const store = await openSqliteStore({ filename: f.filename, instanceId: 'first-edit' });
  stores.add(store);
  for (const folder of ['archived', 'active', 'removed', 'active'] as const) {
    await store.sessionUpdate({ type: 'session.update', sessionId, folder });
    expect(await store.sessionList({ type: 'session.list', folder })).toMatchObject([
      { id: sessionId, folder },
    ]);
  }
});

it('restores session library edits independently of Run progress after restarting storage', async () => {
  const f = await fixture();
  const sessionId = f.runScope.sessionId;
  const request = { type: 'session.update', sessionId } as const;
  const list = { type: 'session.list' } as const;
  const head = await f.store.head();
  await expect(f.store.sessionList({ ...list, folder: 'active' })).resolves.toMatchObject([
    { folder: 'active' },
  ]);
  await f.store.sessionUpdate({ ...request, title: 'Design_50% 计划' });
  await expect(
    f.store.sessionUpdate({ ...request, expectedTitle: 'New session', title: 'Late model title' }),
  ).rejects.toMatchObject({ code: 'TITLE_CHANGED' });
  await f.store.sessionUpdate({ ...request, folder: 'archived' });
  await expect(f.store.sessionList({ ...list, folder: 'active' })).resolves.toEqual([]);
  await expect(
    f.store.sessionList({ ...list, folder: 'archived', search: 'design_50%' }),
  ).resolves.toMatchObject([{ id: sessionId, title: 'Design_50% 计划' }]);
  await expect(f.store.sessionList({ ...list, folder: 'all', search: 'd%' })).resolves.toEqual([]);
  await f.store.sessionUpdate({ ...request, folder: 'removed' });
  await f.store.close();
  stores.delete(f.store);
  const reopened = await openSqliteStore({ filename: f.filename, instanceId: 'reopen-library' });
  stores.add(reopened);
  await expect(reopened.sessionList({ ...list, folder: 'removed', search: '计划' })).resolves.toMatchObject([
    { id: sessionId, folder: 'removed' },
  ]);
  await expect(reopened.sessionDetails(sessionId)).resolves.toMatchObject({ title: 'Design_50% 计划' });
  await expect(reopened.sessionList(list)).resolves.toMatchObject([{ id: sessionId }]);
  await expect(reopened.sessionUpdate({ ...request, folder: 'active' })).resolves.toEqual({
    sessionId,
    title: 'Design_50% 计划',
    folder: 'active',
  });
  await expect(reopened.head()).resolves.toBe(head);
  await expect(
    reopened.sessionUpdate({ ...request, sessionId: 'missing' as SessionId, title: 'New' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('filters the effective session Mode before offset and limit, including after reopening', async () => {
  const f = await fixture();
  const { workspaceId } = f.runScope;
  const ids: SessionId[] = [];
  for (let index = 0; index < 35; index++) {
    const { sessionId } = (await f.handler.handle(randomUUID() as CommandId, {
      type: 'session.create',
      workspaceId,
      title: 'Mixed ' + index,
    })) as { sessionId: SessionId };
    if (index < 3) {
      ids.unshift(sessionId);
      await command(f.store, [
        event('session.mode.selected', { kind: 'session', workspaceId, sessionId }, { modeRef: 'ctf@1' }),
      ]);
    }
  }
  const list = {
    type: 'session.list',
    modeRef: 'ctf@1',
    folder: 'active',
    search: 'mixed',
    workspaceId,
    limit: 2,
  } as const;
  const page = await f.store.sessionList(list);
  expect(page.map((s) => s.id)).toEqual(ids.slice(0, 2));
  expect(page.every((s) => s.modeRef === 'ctf@1')).toBe(true);
  expect((await f.store.sessionList({ ...list, offset: 2 })).map((s) => s.id)).toEqual(ids.slice(2));
  expect((await f.store.sessionList({ ...list, offset: 1 }, ids.slice(1))).map((s) => s.id)).toEqual(
    ids.slice(2),
  );
  expect(await f.store.sessionList({ ...list, modeRef: 'ctf@2' })).toEqual([]);
  expect(
    await f.store.sessionList({ ...list, modeRef: 'custom@1', limit: 50 }, undefined, 'custom@1'),
  ).toHaveLength(32);
  expect(
    await f.store.sessionList(
      { type: 'session.list', modeRef: 'default@1', search: 'audit' },
      undefined,
      'custom@1',
    ),
  ).toMatchObject([{ id: f.runScope.sessionId }]);
  await f.store.sessionUpdate({ type: 'session.update', sessionId: ids[0]!, folder: 'archived' });
  await f.store.sessionUpdate({ type: 'session.update', sessionId: ids[1]!, folder: 'removed' });
  await f.store.close();
  stores.delete(f.store);
  const reopened = await openSqliteStore({ filename: f.filename, instanceId: 'mode-page' });
  stores.add(reopened);
  for (const [index, folder] of (['archived', 'removed', 'active'] as const).entries()) {
    expect((await reopened.sessionList({ ...list, folder })).map((s) => s.id)).toEqual([ids[index]]);
  }
});

it('seeks by session for the first user message in the session list', async () => {
  const f = await fixture();
  const snapshot = await f.store.snapshot();
  const db = new Sqlite(f.filename);
  const prepare = vi.spyOn(db, 'prepare');
  try {
    const list = readSessionList(db, snapshot.state, snapshot.generation, { type: 'session.list' });
    expect(list).toHaveLength(1);
    const sql = prepare.mock.calls.find(([query]) => query.includes("event_type='message.user.added'"))![0];
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(list[0]!.id, snapshot.generation);
    expect(plan).toContainEqual(
      expect.objectContaining({ detail: expect.stringContaining('events_session_position') }),
    );
  } finally {
    prepare.mockRestore();
    db.close();
  }
});

it('clears a resumed pause in memory, SQL and runDetails; excludes stale running/queued results', async () => {
  const f = await fixture();
  const pause = { turnId: f.task.turnId, reason: 'recovery_review' as const };
  await command(f.store, [event('turn.paused', f.route, pause)]);
  expect((await f.store.runDetails(f.task.runId)).turnResults[f.task.turnId]).toEqual(pause);
  await command(f.store, [event('turn.resumed', f.route, { turnId: f.task.turnId, reason: 'audit' })]);
  const snapshot = await f.store.snapshot();
  expect(snapshot.state.terminal).not.toHaveProperty(f.task.turnId);
  expect((await f.store.runDetails(f.task.runId)).turnResults).toEqual({});
  const db = new Sqlite(f.filename);
  try {
    expect(
      db.prepare('SELECT terminal_json FROM turns WHERE turn_id=?').get(f.task.turnId)!.terminal_json,
    ).toBeNull();
    for (const status of ['running', 'queued'] as const) {
      const state = structuredClone(snapshot.state);
      state.turns[f.task.turnId] = { ...state.turns[f.task.turnId]!, status };
      state.terminal[f.task.turnId] = pause;
      const prepare = vi.spyOn(db, 'prepare');
      try {
        const details = createProjectionReaders(db, () => ({
          state,
          generation: snapshot.generation,
        })).runDetails(f.task.runId);
        expect(details.turnResults).toEqual({});
        expect(details.startedAt).toBe(time);
        const statements = prepare.mock.calls.map(([sql]) => sql);
        const events = statements.filter((sql) => sql.includes('FROM events'));
        expect(events).toHaveLength(1);
        expect(events[0]).toContain("event_type='run.started'");
        expect(statements.some((sql) => /FROM (steps|tool_calls)\b/.test(sql))).toBe(false);
        const plan = db.prepare('EXPLAIN QUERY PLAN ' + events[0]).all(f.task.runId);
        expect(plan).toContainEqual(
          expect.objectContaining({ detail: expect.stringContaining('events_run_position') }),
        );
      } finally {
        prepare.mockRestore();
      }
    }
    const prepare = vi.spyOn(db, 'prepare');
    expect(() => createProjectionReaders(db, () => snapshot).runDetails('missing' as RunId)).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(prepare).not.toHaveBeenCalled();
    for (const input of [
      { type: 'run.query' as const, runId: 'missing' as RunId },
      { type: 'surface.query' as const, agentSessionId: 'missing' as typeof f.route.agentSessionId },
    ]) {
      const admission = readAdmission(db, snapshot.state, snapshot.generation, input);
      expect(admission.state.runStates).toEqual({});
      expect(admission.state.surfaces).toEqual({});
    }
  } finally {
    db.close();
  }
});

async function settledApprovalFixture() {
  const f = await fixture();
  const pair = modelPair(f.route, f.task.turnId, plan, true);
  pair.request = {
    ...pair.request,
    context: {
      ...pair.request.context,
      surfaceSeq: (await f.store.surfaceReader.read(f.route.agentSessionId)).lastStreamSeq,
    },
  };
  const stepId = 'audit-model' as StepId;
  const call = pair.assistant.toolCalls[0]!;
  await command(f.store, [
    event('step.started', f.route, {
      step: { id: stepId, turnId: f.task.turnId, ordinal: 1, kind: 'model', status: 'running' },
    }),
    event('model.requested', f.route, { stepId, request: slimModelRequest(pair.request) }),
    event('model.responded', f.route, { stepId, response: pair.response }),
    event('message.assistant.added', f.route, { requestId: pair.request.id, message: pair.assistant }),
    event('step.completed', f.route, { stepId }),
    ...pair.assistant.toolCalls.map((toolCall) =>
      event('tool.call.requested', f.route, {
        call: toolCall,
        turnId: f.task.turnId,
        definition: toolDefinition,
        policyVersion: '1',
        executionKey: toolCall.id,
      }),
    ),
  ]);
  const approvalId = 'audit-approval' as ApprovalId;
  await command(f.store, [
    event('tool.approval.requested', f.route, {
      request: {
        approvalId,
        toolCallId: call.id,
        toolVersion: '1',
        argumentsHash: hash(call.arguments),
        policyVersion: '1',
        expiresAt: '2026-11-10T00:10:00.000Z',
        reason: 'audit',
        resources: [],
      },
    }),
  ]);
  const result: ToolMessage = {
    id: 'audit-result' as ToolMessage['id'],
    agentSessionId: f.route.agentSessionId,
    runId: f.task.runId,
    turnId: f.task.turnId,
    role: 'tool',
    result: {
      toolCallId: call.id,
      effect: 'none',
      outcome: { status: 'denied', error: { code: 'CANCELLED', message: 'cancelled', retryable: false } },
    },
  };
  await command(f.store, [
    event('tool.call.denied', f.route, { toolCallId: call.id, reason: 'cancelled' }),
    event('tool.call.settled', f.route, { message: result }),
  ]);
  return { ...f, call, approvalId, result };
}

it('rejects a late approval without resetting settled facts or losing SQL result links', async () => {
  const f = await settledApprovalFixture();
  const before = await f.store.snapshot();
  const head = await f.store.head();
  await expect(
    command(f.store, [
      event('tool.approval.resolved', f.route, {
        decision: {
          approvalId: f.approvalId,
          toolCallId: f.call.id,
          approved: true,
          decidedBy: 'audit',
          decidedAt: time,
          reason: 'late',
        },
      }),
    ]),
  ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
  expect(await f.store.head()).toBe(head);
  expect(await f.store.snapshot()).toEqual(before);
  const db = new Sqlite(f.filename);
  try {
    // Rewriting an already settled call in a later delta must retain its original message link.
    const delta = projectBatchWithChanges(before.state, [], hash).changes;
    delta.calls.add(f.call.id);
    db.transaction(() => persistProjection(db, before.state, before.generation, delta)).immediate();
    expect(
      db.prepare('SELECT status,result_message_id FROM tool_calls WHERE tool_call_id=?').get(f.call.id),
    ).toEqual({ status: 'settled', result_message_id: f.result.id });
  } finally {
    db.close();
  }
});

it('enforces event scope contracts on submissions and stored events', async () => {
  const { store } = await fixture();
  const events = await store.readGlobal('0' as EventPosition, await store.head(), 100);
  const scopes = new Map(events.map(({ scope }) => [scope.kind, scope]));
  expect([...scopes.keys()].sort()).toEqual(['agent_session', 'run', 'session', 'workspace']);

  for (const stored of events) {
    const { id, type, eventVersion, scope, occurredAt, payload, metadata } = stored;
    const makeRequest = (eventScope: EventScope) => {
      const batch = [{ id, type, eventVersion, scope: eventScope, occurredAt, payload, causationId: null }];
      return {
        commandId: metadata.commandId,
        commandHash: hash(batch),
        correlationId: metadata.correlationId,
        actor: metadata.actor,
        hostEpoch: store.epoch,
        expected: [...streamsRequiredForCommit(batch).values()].map((stream) => ({ stream, lastSeq: 0 })),
        events: batch,
      };
    };
    const valid = makeRequest(scope);
    expect(decodeCommit(valid)).toBe(valid);
    expect(decodeStoredRuntimeEvent(stored)).toBe(stored);

    for (const alternate of scopes.values()) {
      if (scope.kind === alternate.kind) continue;
      expect(() => decodeCommit(makeRequest(alternate)), type).toThrowError(
        expect.objectContaining({ code: 'INVALID_COMMAND', message: 'invalid commit structure' }),
      );
      expect(
        () => decodeStoredRuntimeEvent({ ...stored, scope: alternate, stream: streamForScope(alternate) }),
        type,
      ).toThrowError(
        expect.objectContaining({ code: 'MIGRATION_REQUIRED', message: 'unknown or invalid event schema' }),
      );
    }
  }
});

it('rebuilds a historical team whose worker attachment contains the complete roster', async () => {
  const f = await fixture();
  const { workspaceId, sessionId, runId } = f.runScope;
  const agentId = 'legacy-worker' as AgentId;
  const agentSessionId = 'legacy-worker-session' as AgentSessionId;
  const team = { members: [{ id: 'legacy', parent: 'main', task: 'Replay the historical attachment' }] };
  const live = createLiveText();
  const progress = async () =>
    (await runProgress(
      f.store,
      {
        type: 'run.progress',
        runId,
        after: await f.store.head(),
        limit: 100,
      },
      live,
    )) as unknown as RunProgressPage;
  const { inputMessageId } = await f.store.stateReader.turn(f.task.turnId);
  live.update(
    { ...f.route, agentId, agentSessionId, turnId: f.task.turnId, inputMessageId },
    { phase: 'thinking' },
  );
  expect((await progress()).liveAgents?.legacy).toBeUndefined();
  await command(f.store, [
    event('run.team.planned', f.runScope, {
      plannerAgentSessionId: f.route.agentSessionId,
      decision: 'team',
      reason: 'Historical plan',
      team,
    }),
    event(
      'agent.created',
      { kind: 'workspace', workspaceId },
      {
        agent: {
          id: agentId,
          workspaceId,
          role: 'worker',
          defaultScope: 'run',
          modeRef: config.modeRef,
          createdAt: time,
        },
      },
    ),
    event(
      'agent_session.created',
      { kind: 'agent_session', workspaceId, sessionId, runId, agentId, agentSessionId },
      {
        agentSession: {
          id: agentSessionId,
          workspaceId,
          agentId,
          owner: { scope: 'run', sessionId, runId },
          status: 'open',
          createdAt: time,
        },
      },
    ),
    event('run.agent.attached', f.runScope, {
      membership: {
        runId,
        agentId,
        agentSessionId,
        role: 'worker',
        teamMemberId: 'legacy',
        config: { ...config, team, agentDepth: 1 },
      },
    }),
  ]);
  expect((await progress()).liveAgents?.legacy).toMatchObject({ agentSessionId, phase: 'thinking' });
  await f.store.rebuild();
  expect((await f.store.stateReader.team!(runId))?.members.map(({ id }) => id)).toEqual(['main', 'legacy']);
  expect((await f.store.environmentReader.load(runId, agentSessionId)).config.team).toEqual(team);
});

it('looks up distinct off-page tool calls in one progress request', async () => {
  const f = await toolHarness({
    calls: [
      { name: 'counter', args: '{"delta":1}' },
      { name: 'counter', args: '{"delta":2}' },
    ],
  });
  try {
    const after = await f.store.head();
    await f.executor.executeBatch(f.input);
    const ids = f.toolCalls.map(({ id }) => id);
    const readMany = vi.spyOn(f.store.toolReader, 'readMany');
    const read = vi.spyOn(f.store.toolReader, 'read');
    const page = (await runProgress(f.store, {
      type: 'run.progress',
      runId: f.task.runId,
      after,
      limit: 100,
      interactive: true,
    })) as unknown as RunProgressPage;
    expect(readMany).toHaveBeenCalledTimes(1);
    expect(new Set(readMany.mock.calls[0]?.[0])).toEqual(new Set(ids));
    expect(read).not.toHaveBeenCalled();
    expect(page.events.filter(({ type }) => type === 'tool.call.settled')).toEqual(
      expect.arrayContaining(
        ids.map((id) => expect.objectContaining({ toolCallId: id, toolName: 'counter' })),
      ),
    );
  } finally {
    await f.close();
  }
});

it('replays and resumes a partially committed team admission without duplicating workers', async () => {
  const f = await fixture();
  await command(f.store, [
    event('turn.failed', f.route, {
      turnId: f.task.turnId,
      error: { code: 'FIXTURE', message: 'End the fixture turn', retryable: false },
      usage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
    }),
  ]);
  const dependencies = (store: SqliteStore) => {
    const deps = {
      commit: store,
      reader: store,
      receipt: (id: string, digest: string) => store.receipt(id, digest),
      stateReader: store.stateReader,
      state: store.stateReader,
      environment: store.environmentReader,
      hash,
      id: randomUUID,
      now: () => time,
      epoch: store.epoch,
      rootUri: pathToFileURL(f.root).href,
    };
    return { ...deps, journal: createRuntimeJournal(deps) };
  };
  const initial = dependencies(f.store);
  const append = initial.journal.append;
  const afterFirstBatch = new Error('process stopped after committing the first admission batch');
  initial.journal.append = (key, ...args) => {
    if (key.includes(':admit:')) throw afterFirstBatch;
    return append(key, ...args);
  };
  const team = {
    members: Array.from({ length: 66 }, (_, i) => ({ id: `resume-${i}`, parent: 'main', task: `Task ${i}` })),
  };
  await expect(
    spawnTeam(
      initial,
      f.runScope,
      'interrupted-spawn',
      config,
      f.route.agentSessionId,
      'Resume fixture',
      team,
    ),
  ).rejects.toBe(afterFirstBatch);
  const partial = await f.store.stateReader.team!(f.task.runId);
  expect(partial?.pendingAdmission?.team).toEqual(team);
  expect(partial?.members.length).toBeGreaterThan(1);
  expect(partial?.members.length).toBeLessThan(67);
  await f.store.close();
  stores.delete(f.store);

  const reopened = await openSqliteStore({ filename: f.filename, instanceId: randomUUID() });
  stores.add(reopened);
  await reopened.rebuild();
  expect(await reopened.stateReader.team!(f.task.runId)).toEqual(partial);
  const resumed = dependencies(reopened);
  await resumeTeamAdmission(resumed, f.runScope, await reopened.stateReader.team!(f.task.runId));
  await spawnTeam(
    resumed,
    f.runScope,
    'interrupted-spawn',
    config,
    f.route.agentSessionId,
    'Resume fixture',
    team,
  );
  await reopened.rebuild();
  const complete = await reopened.stateReader.team!(f.task.runId);
  expect(complete?.pendingAdmission).toBeUndefined();
  expect(complete?.members.map(({ id }) => id)).toEqual(['main', ...team.members.map(({ id }) => id)]);
  expect(complete?.members.slice(0, partial?.members.length)).toEqual(partial?.members);
});

it('explains commit size and identity validation failures', () => {
  const intent = event(
    'workspace.archived',
    { kind: 'workspace', workspaceId: 'workspace' as WorkspaceId },
    {
      reason: 'archived',
    },
  );
  const request = {
    commandId: 'validation',
    commandHash: hash(intent),
    correlationId: 'validation',
    actor: { kind: 'runtime', id: 'audit' },
    hostEpoch: 1,
    expected: [],
    events: [intent],
  };
  const { commandId: _commandId, ...missingId } = request;
  for (const [invalid, message] of [
    [{ ...request, events: [] }, /empty event batch/],
    [{ ...request, events: Array.from({ length: 1001 }, () => intent) }, /event count 1001 exceeds 1000/],
    [
      { ...request, correlationId: '界'.repeat(3 * 1024 * 1024) },
      /serialized batch size \d+ bytes exceeds 8 MiB/,
    ],
    [{ ...request, commandHash: 'bad-hash' }, /invalid commandHash/],
    [missingId, /missing commandId/],
  ] as const) {
    expect(() => decodeCommit(invalid)).toThrowError(
      expect.objectContaining({ code: 'INVALID_COMMAND', message: expect.stringMatching(message) }),
    );
  }
});

it('accepts undefined optional Usage fields and rejects prototype names and inherited required properties', async () => {
  const f = await fixture();
  const stepId = 'usage-step' as StepId;
  const pair = modelPair(f.route, f.task.turnId, plan, false);
  pair.request = {
    ...pair.request,
    context: {
      ...pair.request.context,
      surfaceSeq: (await f.store.surfaceReader.read(f.route.agentSessionId)).lastStreamSeq,
    },
  };
  const usage = { ...pair.response.usage };
  Object.assign(usage, { cachedInputTokens: undefined, reasoningTokens: undefined });
  const events = [event('model.responded', f.route, { stepId, response: { ...pair.response, usage } })];
  const request = {
    commandId: randomUUID() as CommandId,
    commandHash: hash(events),
    correlationId: 'audit',
    actor: { kind: 'runtime' as const, id: 'audit' },
    hostEpoch: f.store.epoch,
    expected: [
      { stream: { kind: 'agent_session' as const, id: f.route.agentSessionId }, lastSeq: 0 },
      { stream: { kind: 'run' as const, id: f.task.runId }, lastSeq: 0 },
    ],
    events,
  };
  expect(decodeCommit(request)).toBe(request);
  expect(() => decodeCommit({ ...request, expected: request.expected.slice(0, 1) })).toThrowError(
    expect.objectContaining({ code: 'INVALID_COMMAND', message: 'missing Run OCC guard' }),
  );
  expect(() => decodeCommit({ ...request, expected: request.expected.slice(1) })).toThrowError(
    expect.objectContaining({
      code: 'INVALID_COMMAND',
      message: 'missing expected stream or invalid event identity/time',
    }),
  );
  for (const key of ['toString', 'constructor', '__proto__']) {
    const extra = { ...request, [key]: 'unexpected' };
    expect(() => decodeCommit(extra)).toThrowError(expect.objectContaining({ code: 'INVALID_COMMAND' }));
  }
  const { commandId, ...rest } = request;
  expect(() => decodeCommit(Object.assign(Object.create({ commandId }), rest))).toThrowError(
    expect.objectContaining({ code: 'INVALID_COMMAND' }),
  );
  await command(f.store, [
    event('step.started', f.route, {
      step: { id: stepId, turnId: f.task.turnId, ordinal: 1, kind: 'model', status: 'running' },
    }),
    event('model.requested', f.route, { stepId, request: slimModelRequest(pair.request) }),
    ...events,
    event('message.assistant.added', f.route, { requestId: pair.request.id, message: pair.assistant }),
    event('step.completed', f.route, { stepId }),
  ]);
});

it('selects the latest session usage by its full SQLite event position regardless of row order', async () => {
  const f = await fixture();
  const allocator = new Sqlite(f.filename);
  try {
    allocator.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='events'").run(9223372036854750000n);
  } finally {
    allocator.close();
  }

  const positions = [];
  for (const ordinal of [1, 2]) {
    const pair = modelPair(f.route, f.task.turnId, plan, false);
    const stepId = `usage-${ordinal}` as StepId;
    const surface = await f.store.surfaceReader.read(f.route.agentSessionId);
    pair.request = {
      ...pair.request,
      budget: { ...pair.request.budget, ...(ordinal === 2 ? { windowInputTokens: 615_936 } : {}) },
      context: { ...pair.request.context, surfaceSeq: surface.lastStreamSeq },
    };
    const requestedAt = Date.parse(time) + (ordinal - 1) * 5000;
    const respondedAt = requestedAt + ordinal ** 2 * 1000;
    const receipt = await command(f.store, [
      event('step.started', f.route, {
        step: { id: stepId, turnId: f.task.turnId, ordinal, kind: 'model', status: 'running' },
      }),
      {
        ...event('model.requested', f.route, { stepId, request: slimModelRequest(pair.request) }),
        occurredAt: new Date(requestedAt).toISOString(),
      },
      {
        ...event('model.responded', f.route, {
          stepId,
          response: {
            ...pair.response,
            usage: { inputTokens: 20, outputTokens: ordinal * 10, accuracy: 'reported' },
          },
        }),
        occurredAt: new Date(respondedAt).toISOString(),
      },
      event('message.assistant.added', f.route, { requestId: pair.request.id, message: pair.assistant }),
      event('step.completed', f.route, { stepId }),
    ]);
    positions.push(receipt.events.find(({ type }) => type === 'model.responded')!.position);
    if (ordinal === 1)
      expect((await f.store.sessionUsage(f.route.sessionId)).latest).not.toHaveProperty('windowInputTokens');
  }
  expect(BigInt(positions[0]!)).toBeLessThan(BigInt(positions[1]!));
  expect(Number(positions[0])).toBe(Number(positions[1]));

  const snapshot = await f.store.snapshot();
  const db = new Sqlite(f.filename, { readonly: true });
  try {
    const reader = createProjectionReaders(db, () => snapshot);
    const reads = new Set<string>();
    snapshot.state.models = new Proxy(snapshot.state.models, {
      get(target, key) {
        reads.add(String(key));
        return Reflect.get(target, key);
      },
    });
    for (const direction of ['OFF', 'ON']) {
      db.pragma(`reverse_unordered_selects=${direction}`);
      expect(reader.sessionUsage(f.route.sessionId)).toMatchObject({
        latest: { inputTokens: 20, outputTokens: 20, outputTokensPerSec: 5, windowInputTokens: 615_936 },
        total: { inputTokens: 40, outputTokens: 30, requests: 2 },
        agents: [
          { memberId: 'main', inputTokens: 40, outputTokens: 30, requests: 2, unknownUsageRequests: 0 },
        ],
        avgOutputTokensPerSec: 6,
      });
      expect(reads.size).toBe(1);
    }
  } finally {
    db.close();
  }
  expect(await f.store.sessionUsage(f.route.sessionId)).toMatchObject({ latest: { outputTokens: 20 } });
});

it('loads visible history positions and payloads in the same SQLite query', async () => {
  const f = await fixture();
  const { state, generation } = await f.store.snapshot();
  const db = new Sqlite(f.filename, { readonly: true });
  try {
    const prepared = vi.spyOn(db, 'prepare');
    const page = readSessionHistory(db, state, generation, {
      type: 'session.history',
      sessionId: f.route.sessionId,
      limit: 1,
    });
    expect(page).toMatchObject({
      through: state.through,
      messages: [{ role: 'user', text: 'audit', position: expect.any(String) }],
    });
    expect(prepared.mock.calls.filter(([sql]) => sql.includes('FROM events'))).toHaveLength(1);
  } finally {
    db.close();
  }
});

it.each([false, true])(
  'reuses decoded chunks within the authorized history route (packed=%s)',
  async (packed) => {
    // Put a surrogate pair directly across the requested UTF-16 boundary.
    const text = 'A'.repeat(16_383) + '🪐' + 'B'.repeat(96 * 1024);
    const otherText = 'C'.repeat(70 * 1024);
    const f = await fixture(false, text);
    const { workspaceId, sessionId } = f.route;
    const { sessionId: other } = (await f.handler.handle(randomUUID() as CommandId, {
      type: 'session.create',
      workspaceId,
      title: 'second history',
    })) as { sessionId: SessionId };
    await f.handler.handle(randomUUID() as CommandId, {
      type: 'run.submit',
      input: { workspaceId, sessionId: other, content: [{ type: 'text', text: otherText }], config },
    });
    const { state, generation } = await f.store.snapshot();
    const source = new Sqlite(f.filename, { readonly: true });
    const db = packed ? new Sqlite(':memory:') : source;
    try {
      const registered = vi.spyOn(db, 'function');
      if (packed) {
        const bytes = source.transaction(() => captureHistory(source).encode())();
        // Restore the mutually referencing archive tables before enabling constraints, as the worker does.
        db.pragma('foreign_keys=OFF');
        db.transaction(() => restoreHistory(db, bytes, new Map()))();
        db.pragma('foreign_keys=ON');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      }
      const decode =
        registered.mock.calls.find(([name]) => name === 'saturn_decode_event')?.[2] ?? decodeEventPayload;
      registered.mockRestore();
      let decodes = 0;
      db.function('saturn_decode_event', { deterministic: true }, (value: string, blob: Buffer | null) => {
        decodes++;
        return decode(value, blob);
      });
      const first = (id: SessionId) =>
        (
          readSessionHistory(db, state, generation, {
            type: 'session.history',
            sessionId: id,
            limit: 1,
          }) as SessionHistoryPage
        ).messages[0]!;
      const part = (id: SessionId, position: string, offset: number, gen = generation) =>
        readSessionHistory(db, state, gen, {
          type: 'session.history.message',
          sessionId: id,
          position: eventPositionCodec.parse(position),
          offset,
        }) as SessionHistoryMessage;
      const a = first(sessionId);
      const b = first(other);
      expect(a.nextOffset).toBe(16_383);
      const coldDecodes = decodes;
      expect(coldDecodes).toBeGreaterThan(0);
      expect(() => part(sessionId, a.position, 16_384)).toThrow('Invalid message offset');
      expect(() => part(sessionId, a.position, text.length + 1)).toThrow('Invalid message offset');
      expect(() => part(other, a.position, a.nextOffset!)).toThrow();
      expect(() =>
        readSessionHistory(db, state, generation, {
          type: 'session.history.message',
          sessionId,
          agentSessionId: f.route.agentSessionId,
          position: eventPositionCodec.parse(a.position),
          offset: a.nextOffset!,
        }),
      ).toThrow();
      let pa = a,
        pb = b;
      let ta = a.text,
        tb = b.text;
      // Interleave the real CLI's page -> history.message cursor sequence for two readers.
      while (pa.nextOffset !== undefined || pb.nextOffset !== undefined) {
        if (pa.nextOffset !== undefined) {
          pa = part(sessionId, a.position, pa.nextOffset);
          ta += pa.text;
        }
        if (pb.nextOffset !== undefined) {
          pb = part(other, b.position, pb.nextOffset);
          tb += pb.text;
        }
      }
      expect([ta, tb]).toEqual([text, otherText]);
      expect(decodes).toBe(coldDecodes);
      // A generation without this main-session binding cannot use either cached value.
      expect(() => part(sessionId, a.position, a.nextOffset!, generation + 1)).toThrow();
      const before = decodes;
      expect(part(sessionId, a.position, a.nextOffset!).text).toBe(text.slice(16_383, 32_767));
      expect(decodes - before).toBe(1);
      expect(part(sessionId, a.position, text.length)).toMatchObject({ text: '' });
      expect(decodes - before).toBe(1);
    } finally {
      if (db !== source) db.close();
      source.close();
    }
  },
);

it('reports Surface protocol errors as INVALID_TRANSITION', () => {
  const state = initialSurface(
    'surface' as AgentExecutionScope['agentSessionId'],
    '0' as RuntimeEvent['position'],
  );
  const e = {
    scope: { kind: 'agent_session', agentSessionId: state.agentSessionId },
    streamSeq: 2,
    position: '1',
  } as RuntimeEvent;
  expect(() => reduceSurface(state, e)).toThrowError(expect.objectContaining({ code: 'INVALID_TRANSITION' }));
  try {
    reduceSurface(state, e);
  } catch (error) {
    expect(error).toBeInstanceOf(RuntimeError);
  }
});

it.each([
  'retired',
  'behind',
  'old-version',
  'checkpoint-digest',
  'checkpoint-shape',
  'checkpoint-bytes',
  'packed-checkpoint',
])('rebuilds only invalid projection cache: %s', async (failure) => {
  const f = await fixture();
  const before = await f.store.snapshot();
  await f.store.close();
  stores.delete(f.store);
  const db = new Sqlite(f.filename);
  try {
    if (failure === 'retired') db.exec("UPDATE projection_generations SET status='retired'");
    if (failure === 'behind') db.exec('UPDATE projection_generations SET through_position=0');
    if (failure === 'old-version') db.exec('UPDATE checkpoints SET projection_version=4');
    if (failure === 'checkpoint-digest') db.exec("UPDATE checkpoints SET snapshot_hash='bad'");
    if (failure === 'checkpoint-shape') db.exec("UPDATE checkpoints SET snapshot_json='[]'");
    if (failure === 'packed-checkpoint')
      db.prepare('UPDATE checkpoints SET snapshot_json=?').run(JSON.stringify('zstd1:AAAA'));
    if (failure === 'checkpoint-bytes')
      db.exec("UPDATE checkpoints SET snapshot_json=CAST(x'00' || substr(snapshot_json,2) AS BLOB)");
  } finally {
    db.close();
  }
  const reopened = await openSqliteStore({ filename: f.filename, instanceId: 'reopen' });
  stores.add(reopened);
  const after = await reopened.snapshot();
  expect(after.generation).toBeGreaterThan(before.generation);
  expect(after.state).toEqual(before.state);
});

it('rebuilds outdated projection rows even with a current-version checkpoint', async () => {
  const f = await fixture();
  const step = {
    id: 'generation-step' as StepId,
    turnId: f.task.turnId,
    ordinal: 1,
    kind: 'model' as const,
    status: 'running' as const,
  };
  await command(f.store, [event('step.started', f.route, { step })]);
  const before = await f.store.snapshot();
  const details = await f.store.runDetails(f.task.runId);
  expect(details.steps).toEqual([step]);
  await f.store.close();
  stores.delete(f.store);

  const db = new Sqlite(f.filename);
  try {
    db.prepare('UPDATE projection_generations SET versions_json=? WHERE generation=?').run(
      JSON.stringify({ [coreProjectionName]: coreProjectionVersion - 1 }),
      before.generation,
    );
    db.prepare('DELETE FROM steps WHERE generation=? AND step_id=?').run(before.generation, step.id);
  } finally {
    db.close();
  }

  const reopened = await openSqliteStore({ filename: f.filename, instanceId: 'outdated-generation' });
  stores.add(reopened);
  expect((await reopened.runDetails(f.task.runId)).steps).toEqual(details.steps);
  const recovered = await reopened.snapshot();
  expect(recovered.generation).toBeGreaterThan(before.generation);
  expect(recovered.state).toEqual(before.state);
});

it.each(['inside a command', 'in a gap between events'])(
  'rebuilds when a checkpoint cursor lies %s',
  async (failure) => {
    const f = await fixture();
    const checkpoint = (await f.store.snapshot()).state;
    let position = BigInt(checkpoint.through) - 1n;
    if (failure === 'in a gap between events') {
      position = 9007199254740993n;
      const allocator = new Sqlite(f.filename);
      try {
        allocator.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='events'").run(position);
      } finally {
        allocator.close();
      }
      await command(f.store, [
        event('turn.paused', f.route, { turnId: f.task.turnId, reason: 'recovery_review' }),
      ]);
    }
    const before = await f.store.snapshot();
    await f.store.close();
    stores.delete(f.store);
    const db = new Sqlite(f.filename);
    try {
      const cached = { ...checkpoint, through: position.toString() };
      db.prepare('UPDATE checkpoints SET through_position=?,snapshot_json=?,snapshot_hash=?').run(
        position,
        canonicalJson(cached),
        hash(cached),
      );
    } finally {
      db.close();
    }
    const reopened = await openSqliteStore({ filename: f.filename, instanceId: 'boundary-reopen' });
    stores.add(reopened);
    const after = await reopened.snapshot();
    expect(after.generation).toBeGreaterThan(before.generation);
    expect(after.state).toEqual(before.state);
  },
);

it('keeps checkpoint scheduling unchanged when a large checkpoint rolls back at commit', async () => {
  const f = await fixture();
  const before = await f.store.snapshot();
  const db = new Sqlite(f.filename);
  const createSession = (title: string) =>
    f.handler.handle(randomUUID() as CommandId, {
      type: 'session.create',
      workspaceId: f.route.workspaceId,
      title,
    });
  try {
    const checkpoint = db.prepare('SELECT CAST(MAX(through_position) AS TEXT) position FROM checkpoints');
    const original = checkpoint.get()!.position;
    db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='events'").run(4096n);
    db.exec(`
      CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE fixture_deferred (
        parent_id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER fixture_checkpoint_rollback AFTER INSERT ON command_receipts BEGIN
        INSERT INTO fixture_deferred VALUES (1);
      END;
    `);
    await expect(createSession('x'.repeat(4_200_000))).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
      message: 'FOREIGN KEY constraint failed',
    });
    expect(await f.store.snapshot()).toEqual(before);
    expect(checkpoint.get()!.position).toBe(original);

    db.exec('DROP TRIGGER fixture_checkpoint_rollback');
    await createSession('retry');
    const head = await f.store.head();
    await vi.waitFor(() => expect(checkpoint.get()!.position).toBe(head));
  } finally {
    db.close();
  }
});

it('invalidates a v4 running checkpoint with a stale pause and agrees with a full v5 rebuild', async () => {
  const f = await fixture();
  const pause = { turnId: f.task.turnId, reason: 'recovery_review' as const };
  await command(f.store, [event('turn.paused', f.route, pause)]);
  await command(f.store, [event('turn.resumed', f.route, { turnId: f.task.turnId, reason: 'audit' })]);
  const expected = await f.store.snapshot();
  await f.store.close();
  stores.delete(f.store);
  const legacy = structuredClone(expected.state);
  legacy.terminal[f.task.turnId] = pause;
  const db = new Sqlite(f.filename);
  try {
    db.prepare(
      'UPDATE checkpoints SET projection_version=4,through_position=?,snapshot_json=?,snapshot_hash=?',
    ).run(BigInt(legacy.through), JSON.stringify(legacy), hash(legacy));
    db.prepare('UPDATE turns SET terminal_json=? WHERE turn_id=?').run(JSON.stringify(pause), f.task.turnId);
  } finally {
    db.close();
  }
  const reopened = await openSqliteStore({ filename: f.filename, instanceId: 'v5' });
  stores.add(reopened);
  const current = await reopened.snapshot();
  expect(current.generation).toBeGreaterThan(expected.generation);
  expect(current.state).toEqual(expected.state);
  expect((await reopened.runDetails(f.task.runId)).turnResults).toEqual({});
  expect((await reopened.rebuild()).digest).toBe(hash(current.state));
});

it('rejects a real V3 backup backed by a retired SQLite schema', async () => {
  const root = await mkdtemp(path.resolve('.tmp/audit-storage-v4-'));
  const source = path.resolve('packages/storage/test/fixtures/projection-v4/backup.sqlite');
  const destination = path.join(root, 'runtime.sqlite');
  await expect(restoreSqliteBackup({ source, destination, instanceId: 'v4-restore' })).rejects.toMatchObject({
    code: 'MIGRATION_REQUIRED',
  });
  expect(await readdir(root)).toEqual([]);
});

it.each(['schema', 'event', 'projection', 'batch'] as const)(
  'preserves %s errors instead of silently rebuilding',
  async (failure) => {
    const f = await fixture();
    await f.store.close();
    stores.delete(f.store);
    const db = new Sqlite(f.filename);
    try {
      if (failure === 'schema') db.exec("UPDATE schema_migrations SET checksum='bad'");
      if (failure === 'event') {
        db.exec('DROP TRIGGER events_no_update');
        db.exec('UPDATE events SET event_version=999 WHERE position=(SELECT MAX(position) FROM events)');
      }
      if (failure === 'batch') {
        db.exec('DROP TRIGGER events_no_update');
        db.exec(
          'UPDATE events SET command_event_count=command_event_count+1 WHERE command_id=(SELECT command_id FROM events ORDER BY position DESC LIMIT 1)',
        );
      }
      if (failure === 'projection') {
        const snapshot = initialProjection();
        snapshot.streams[`workspace:${f.route.workspaceId}`] = 999;
        db.prepare('UPDATE checkpoints SET snapshot_json=?,snapshot_hash=?').run(
          canonicalJson(snapshot),
          hash(snapshot),
        );
      }
    } finally {
      db.close();
    }
    await expect(openSqliteStore({ filename: f.filename, instanceId: 'bad-reopen' })).rejects.toMatchObject({
      code:
        failure === 'projection'
          ? 'INVALID_TRANSITION'
          : failure === 'batch'
            ? 'PROJECTION_FAILED'
            : 'MIGRATION_REQUIRED',
    });
    const check = new Sqlite(f.filename);
    try {
      expect(check.prepare('SELECT COUNT(*) n FROM projection_generations').get()!.n).toBe(1);
    } finally {
      check.close();
    }
  },
);

it.each([
  [
    'an incomplete command',
    'UPDATE events SET command_event_count=command_event_count+1 WHERE command_id=(SELECT command_id FROM events ORDER BY position DESC LIMIT 1)',
  ],
  [
    'inconsistent command hashes',
    "UPDATE events SET command_hash='different-hash' WHERE position=(SELECT MAX(position) FROM events)",
  ],
])('does not publish a backup with %s', async (_failure, corrupt) => {
  const f = await fixture();
  const db = new Sqlite(f.filename);
  try {
    db.exec('DROP TRIGGER events_no_update');
    db.exec(corrupt);
  } finally {
    db.close();
  }
  const dest = await mkdtemp(path.join(f.root, 'backup-'));
  await expect(f.store.rebuild()).rejects.toMatchObject({ code: 'PROJECTION_FAILED' });
  await expect(f.store.backup(path.join(dest, 'runtime.sqlite'))).rejects.toMatchObject({
    code: 'PROJECTION_FAILED',
  });
  expect(await readdir(dest)).toEqual([]);
});

it('stages artifacts beside their destination before verified publication, and never overwrites an existing destination', async () => {
  const f = await fixture(true);
  const source = path.join(f.root, 'backup.sqlite');
  await f.store.backup(source);
  const destination = path.join(f.root, 'restored', 'runtime.sqlite');
  const artifactRoot = path.join(f.root, 'other-device', 'artifacts');
  await restoreSqliteBackup({ source, destination, artifactRoot, instanceId: 'restore' });
  expect((await stat(destination)).isFile()).toBe(true);
  expect((await stat(artifactRoot)).isDirectory()).toBe(true);
  expect(await readFile(path.join(artifactRoot, 'sha256', f.artifact!.sha256), 'utf8')).toBe(
    'audit artifact',
  );
  expect(await readdir(path.dirname(artifactRoot))).toEqual(['artifacts']);
  const original = await readFile(destination);
  await expect(
    restoreSqliteBackup({ source, destination, artifactRoot, instanceId: 'collision' }),
  ).rejects.toMatchObject({ code: 'DESTINATION_EXISTS' });
  expect(await readFile(destination)).toEqual(original);
});

it.each([false, true])(
  'has one database publication winner when hard links are unavailable: %s',
  async (withoutLinks) => {
    const f = await fixture();
    const source = path.join(f.root, 'backup.sqlite');
    await f.store.backup(source);
    const expectedHead = await f.store.head();
    const root = await mkdtemp(path.resolve('.tmp/restore-publication-race-'));
    const destination = path.join(root, 'runtime.sqlite');
    const artifactRoots = [path.join(root, 'first-artifacts'), path.join(root, 'second-artifacts')];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let databaseWriters = 0;
    databasePublication.before = async (filename, method) => {
      if (filename !== destination) return;
      if (++databaseWriters === 2) release();
      await barrier;
      if (withoutLinks && method === 'link')
        throw Object.assign(new Error('hard links unavailable'), {
          code: process.platform === 'win32' ? 'EISDIR' : 'ENOTSUP',
        });
    };

    const timer = setTimeout(release, 2000);
    let outcomes;
    try {
      outcomes = await Promise.allSettled(
        artifactRoots.map((artifactRoot, index) =>
          restoreSqliteBackup({ source, destination, artifactRoot, instanceId: 'restore-' + index }),
        ),
      );
    } finally {
      clearTimeout(timer);
    }

    expect(databaseWriters).toBe(2);
    expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const winner = outcomes[0]!.status === 'fulfilled' ? 0 : 1;
    expect(outcomes[1 - winner]).toMatchObject({
      status: 'rejected',
      reason: { code: 'DESTINATION_EXISTS' },
    });
    expect((await stat(artifactRoots[winner]!)).isDirectory()).toBe(true);
    await expect(stat(artifactRoots[1 - winner]!)).rejects.toMatchObject({ code: 'ENOENT' });
    const restored = await openSqliteStore({ filename: destination, instanceId: 'verify' });
    stores.add(restored);
    expect(await restored.head()).toBe(expectedHead);
  },
);

it('preserves a database created by another writer immediately before restore publication', async () => {
  const f = await fixture();
  const source = path.join(f.root, 'backup.sqlite');
  await f.store.backup(source);
  const root = await mkdtemp(path.resolve('.tmp/restore-existing-at-commit-'));
  const destination = path.join(root, 'runtime.sqlite');
  databasePublication.before = async (target) => {
    if (target === destination) await writeFile(target, 'other writer', { flag: 'wx' });
  };
  await expect(restoreSqliteBackup({ source, destination, instanceId: 'restore' })).rejects.toMatchObject({
    code: 'DESTINATION_EXISTS',
  });
  expect(await readFile(destination, 'utf8')).toBe('other writer');
  expect(await readdir(root)).toEqual(['runtime.sqlite']);
});

describe('Scoped storage access and crash replay', () => {
  const Database = createRequire(import.meta.url)('better-sqlite3');

  it('updates Model and Tool state without updating their immutable payload columns', async () => {
    const model = await runtimeHarness();
    try {
      const db = new Database(path.join(model.root, 'runtime.sqlite'));
      try {
        db.exec(`CREATE TRIGGER immutable_request BEFORE UPDATE OF request_json ON model_requests
          BEGIN SELECT RAISE(ABORT, 'immutable request rewritten'); END`);
        await model.runtime.loop.drive(model.task.runId, new AbortController().signal);
        expect(db.prepare('SELECT status FROM model_requests').all()).toEqual([{ status: 'responded' }]);
      } finally {
        db.close();
      }
    } finally {
      await model.close();
    }

    const tools = await toolHarness();
    try {
      const db = new Database(path.join(tools.root, 'runtime.sqlite'));
      try {
        db.exec(`CREATE TRIGGER immutable_call BEFORE UPDATE OF call_json,definition_json ON tool_calls
          BEGIN SELECT RAISE(ABORT, 'immutable call rewritten'); END`);
        await tools.executor.executeBatch(tools.input);
        expect(db.prepare('SELECT status FROM tool_calls').all()).toEqual([{ status: 'settled' }]);
      } finally {
        db.close();
      }
    } finally {
      await tools.close();
    }
  });

  it('appends with scoped cause/head queries, without global history or snapshot reads', async () => {
    const f = await runtimeHarness();
    try {
      const { route } = await f.environment.load(f.task.runId);
      const reader = {
        ...f.store,
        async snapshot(): ReturnType<typeof f.store.snapshot> {
          throw new Error('global snapshot forbidden');
        },
        async readGlobal(): ReturnType<typeof f.store.readGlobal> {
          throw new Error('global log forbidden');
        },
      };
      const journal = createRuntimeJournal({ ...f.runtime.deps, reader });
      const result = await journal.append('scoped-start', [
        journal.event(
          'run.started',
          { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
          { startedAt: f.clock.now() },
        ),
        journal.event('turn.started', route, { turnId: f.task.turnId, startedAt: f.clock.now() }),
      ]);
      expect(result.events.every((event) => event.metadata.causationId !== null)).toBe(true);
      expect(new Set(result.events.map((event) => event.metadata.correlationId)).size).toBe(1);
    } finally {
      await f.close();
    }
  });

  it('writes only touched rows, keeps a lagging checkpoint and rolls SQL failures back', async () => {
    const f = await runtimeHarness();
    const db = new Database(path.join(f.root, 'runtime.sqlite'));
    try {
      const { route } = await f.environment.load(f.task.runId);
      const before = await f.store.snapshot();
      const checkpoint = db.prepare('SELECT snapshot_json FROM checkpoints').get().snapshot_json;
      db.exec(
        "CREATE TRIGGER unrelated_write BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT,'unrelated row rewritten'); END",
      );
      const events = [
        f.runtime.journal.event(
          'run.started',
          { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
          { startedAt: f.clock.now() },
        ),
        f.runtime.journal.event('turn.started', route, { turnId: f.task.turnId, startedAt: f.clock.now() }),
      ];
      const receipt = await f.runtime.journal.append('small-start', events);
      expect(db.prepare('SELECT snapshot_json FROM checkpoints').get().snapshot_json).toEqual(checkpoint);
      const expected = projectBatch(before.state, receipt.events, hash);
      expect(expected.workspaces[route.workspaceId]).toBe(before.state.workspaces[route.workspaceId]);
      expect(before.state.runStates[route.runId]!.status).toBe('created');
      const head = await f.store.head();
      const state = await f.store.snapshot();
      db.exec(
        "CREATE TRIGGER fail_projection BEFORE INSERT ON steps BEGIN SELECT RAISE(ABORT,'injected persist failure'); END",
      );
      const key = randomUUID();
      const stepEvents = [
        f.runtime.journal.event('step.started', route, {
          step: {
            id: 'step-after-failure' as import('@saturn-universe/core').StepId,
            turnId: f.task.turnId,
            ordinal: 1,
            kind: 'runtime',
            status: 'running',
          },
        }),
      ];
      const step = () => f.runtime.journal.append(key, stepEvents);
      await expect(step()).rejects.toMatchObject({ code: 'PROJECTION_FAILED' });
      expect(await f.store.head()).toBe(head);
      expect(await f.store.snapshot()).toEqual(state);
      expect(db.prepare('SELECT * FROM command_receipts WHERE command_id=?').get(key)).toBeUndefined();
      db.exec('DROP TRIGGER fail_projection');
      const valid = await step();
      expect(valid.deduplicated).toBe(false);
      expect(await f.store.stateReader.steps(f.task.turnId)).toHaveLength(1);
      const after = await f.store.head();
      expect((await step()).deduplicated).toBe(true);
      expect(await f.store.head()).toBe(after);
      db.exec('DROP TRIGGER unrelated_write');
      await f.reopen();
      expect((await f.store.snapshot()).state).toEqual(projectBatch(expected, valid.events, hash));
      expect((await f.store.stateReader.run(f.task.runId)).throughPosition).toBe(after);
      const rebuilt = await f.store.rebuild();
      expect(rebuilt.digest).toBe(hash((await f.store.snapshot()).state));
    } finally {
      db.close();
      await f.close();
    }
  });

  it.each(['missing', 'corrupt', 'old-version', 'future-version'] as const)(
    'rebuilds a %s checkpoint from complete EventLog batches',
    async (failure) => {
      const f = await runtimeHarness();
      try {
        const before = (await f.store.snapshot()).state;
        const db = new Database(path.join(f.root, 'runtime.sqlite'));
        if (failure === 'missing') db.exec('DELETE FROM checkpoints');
        if (failure === 'corrupt') db.exec("UPDATE checkpoints SET snapshot_hash='bad'");
        if (failure === 'old-version') db.exec('UPDATE checkpoints SET projection_version=2');
        if (failure === 'future-version') db.exec('UPDATE checkpoints SET projection_version=999');
        db.close();
        await f.reopen();
        expect((await f.store.snapshot()).state).toEqual(before);
        expect((await f.store.stateReader.run(f.task.runId)).status).toBe('created');
        await f.runtime.loop.cancel(f.task.runId, randomUUID() as CommandId, 'Valid after recovery');
        expect((await f.store.stateReader.run(f.task.runId)).status).toBe('cancelled');
      } finally {
        await f.close();
      }
    },
  );

  it('serves current entity and Context views without reparsing a checkpoint', async () => {
    const f = await runtimeHarness();
    try {
      const before = await f.store.snapshot();
      const { route } = await f.environment.load(f.task.runId);
      const db = new Database(path.join(f.root, 'runtime.sqlite'));
      db.exec("UPDATE checkpoints SET snapshot_hash='not-readable'");
      db.close();
      expect(await f.store.stateReader.run(f.task.runId)).toEqual(before.state.runStates[f.task.runId]);
      expect(await f.store.stateReader.turn(f.task.turnId)).toEqual(before.state.turns[f.task.turnId]);
      expect(await f.store.stateReader.steps(f.task.turnId)).toEqual([]);
      expect(await f.store.stateReader.modelAttempts(f.task.turnId)).toEqual([]);
      expect(await f.store.stateReader.pendingTools(f.task.turnId)).toEqual([]);
      const context = await f.store.contextReader.read(route.agentSessionId, f.task.runId);
      expect(context.generation).toBe(before.generation);
      expect(context.surface.generation).toBe(context.generation);
      expect(context.throughPosition).toBe(before.state.through);
      expect(context.surface.items).toEqual(before.state.surfaces[route.agentSessionId]!.items);
      expect((await f.store.surfaceReader.read(route.agentSessionId)).items).toEqual(context.surface.items);
    } finally {
      await f.close();
    }
  });

  it('isolates Run cause queries after restart and keeps real causation/correlation', async () => {
    const f = await runtimeHarness();
    try {
      const { route } = await f.environment.load(f.task.runId);
      const session = (await f.runtime.handler.handle(randomUUID() as CommandId, {
        type: 'session.create',
        workspaceId: route.workspaceId,
        title: 'Unrelated',
      })) as { sessionId: import('@saturn-universe/core').SessionId };
      const other = await f.runtime.loop.submit({
        commandId: randomUUID() as CommandId,
        workspaceId: route.workspaceId,
        sessionId: session.sessionId,
        content: [{ type: 'text', text: 'unrelated' }],
        config: (await f.environment.load(f.task.runId)).config,
      });
      await f.reopen();
      const events = await f.store.readForRuns([f.task.runId], []);
      expect(events.length).toBeGreaterThan(0);
      expect(events.some((event) => 'runId' in event.scope && event.scope.runId === other.runId)).toBe(false);
      const created = events.find((event) => event.type === 'run.created')!;
      const result = await f.runtime.journal.append('restart-start', [
        f.runtime.journal.event(
          'run.started',
          { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
          { startedAt: f.clock.now() },
        ),
      ]);
      expect(result.events[0]!.metadata).toMatchObject({
        causationId: created.id,
        correlationId: created.metadata.correlationId,
      });
    } finally {
      await f.close();
    }
  });

  it('replays a valid checkpoint tail in its generation after a process crash', async () => {
    const root = await mkdtemp(path.resolve('.tmp/m3-a2-crash-'));
    const child = fork('tests/fixtures/storage-crash-fixture.mjs', [root], {
      execPath: process.execPath,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr!.on('data', (data) => {
      stderr += String(data);
    });
    try {
      const ready = await Promise.race([
        once(child, 'message').then(
          ([message]) =>
            message as {
              runId: import('@saturn-universe/core').RunId;
              through: string;
              checkpoint: string;
              generation: number;
              digest: string;
            },
        ),
        once(child, 'exit').then(() => {
          throw new Error(`Crash fixture exited early: ${stderr}`);
        }),
      ]);
      expect(BigInt(ready.checkpoint)).toBeLessThan(BigInt(ready.through));
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      const store = await openSqliteStore({
        filename: path.join(root, 'runtime.sqlite'),
        instanceId: randomUUID(),
        checkpointInterval: 4,
      });
      try {
        const recovered = await store.snapshot();
        expect(recovered.generation).toBe(ready.generation);
        expect(recovered.state.through).toBe(ready.through);
        expect(hash(recovered.state)).toBe(ready.digest);
        expect(await store.stateReader.run(ready.runId)).toMatchObject({ status: 'running' });
        expect((await store.rebuild()).digest).toBe(ready.digest);
      } finally {
        await store.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
});
