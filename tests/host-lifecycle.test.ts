import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { RuntimeError } from '@saturn-universe/core';
import type { CommandId, HostCommand, RunId, SessionId, TurnId, WorkspaceId } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { createCommandHandler } from '@saturn-universe/runtime';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { CommandQueue } from '../apps/runtime-host/src/ipc.js';
import { command, config, event, hash } from './fixtures/event-fixtures.js';

const loop = vi.hoisted(() => ({
  drive:
    vi.fn<
      (id: RunId, signal: AbortSignal, prepare?: (signal: AbortSignal) => Promise<void>) => Promise<void>
    >(),
  requestCancel:
    vi.fn<(id: RunId, commandId: CommandId, reason: string) => Promise<{ work: Promise<void> }>>(),
  resume: vi.fn(),
  stop: vi.fn(),
}));
vi.mock('@saturn-universe/runtime', async (original) => ({
  ...(await original<typeof import('@saturn-universe/runtime')>()),
  createRunLoop: () => ({
    ...loop,
    async cancel(id: RunId, commandId: CommandId, reason: string) {
      const { work } = await loop.requestCancel(id, commandId, reason);
      await work;
    },
  }),
}));
beforeEach(() => {
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  loop.drive.mockReset().mockResolvedValue();
  loop.requestCancel.mockReset();
  loop.resume.mockReset().mockResolvedValue(undefined);
  loop.stop.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function gate() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function fixture() {
  const root = await mkdtemp(path.resolve('.tmp/audit-host-lifecycle-'));
  vi.stubEnv('SATURN_HOME', path.join(root, 'home'));
  const store = await openSqliteStore({
    filename: path.join(root, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  const admission = createCommandHandler({
    commit: store,
    reader: store,
    receipt: (id, value) => store.receipt(id, value),
    hash,
    id: randomUUID,
    now: () => new Date().toISOString(),
    epoch: store.epoch,
    rootUri: pathToFileURL(root).href,
  });
  const { workspaceId } = (await admission.handle(randomUUID() as CommandId, {
    type: 'workspace.create',
    rootUri: pathToFileURL(root).href,
  })) as { workspaceId: WorkspaceId };
  const host = await composeRuntime(store, root);
  const send = (command: HostCommand) =>
    host.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    });
  async function seed() {
    const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'audit' })) as {
      sessionId: SessionId;
    };
    const run = (await admission.handle(randomUUID() as CommandId, {
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId,
        content: [{ type: 'text', text: 'audit' }],
        config,
      },
    })) as { runId: RunId; turnId: TurnId };
    return { ...run, sessionId };
  }
  return {
    store,
    host,
    send,
    seed,
    workspaceId,
    async close() {
      await host.close();
      await store.close();
    },
  };
}

it('returns a recovery initialization Promise while scheduling all Run drives in the background', async () => {
  const f = await fixture();
  const initialization = gate();
  const drive = gate();
  try {
    const runs = [await f.seed(), await f.seed()];
    loop.drive.mockReturnValue(drive.promise);
    const snapshot = f.store.snapshot.bind(f.store);
    vi.spyOn(f.store, 'snapshot').mockImplementationOnce(async () => {
      await initialization.promise;
      return snapshot();
    });
    let initialized = false;
    const recovery = f.host.recover().then(() => {
      initialized = true;
    });
    await Promise.resolve();
    expect(initialized).toBe(false);
    expect(loop.drive).not.toHaveBeenCalled();
    initialization.resolve();
    await recovery;
    expect(loop.drive.mock.calls.map(([id]) => id).sort()).toEqual(runs.map((run) => run.runId).sort());
  } finally {
    initialization.resolve();
    drive.resolve();
    await f.close();
  }
});

it('limits startup recovery preparation without waiting for prepared Runs to finish', async () => {
  const f = await fixture();
  const first = gate();
  const remaining = gate();
  const driving = gate();
  try {
    for (let index = 0; index < 10; index++) await f.seed();
    let started = 0;
    loop.drive.mockImplementation(async (_id, signal, prepare) => {
      const position = started++;
      await (position === 0 ? first.promise : remaining.promise);
      await prepare?.(signal);
      await driving.promise;
    });
    await f.host.recover();
    expect(started).toBe(8);
    expect(
      await f.send({ type: 'session.create', workspaceId: f.workspaceId, title: 'concurrent' }),
    ).toHaveProperty('sessionId');
    first.resolve();
    await vi.waitFor(() => expect(started).toBe(9));
    remaining.resolve();
    await vi.waitFor(() => expect(started).toBe(10));
  } finally {
    first.resolve();
    remaining.resolve();
    driving.resolve();
    await f.close();
  }
});

it('releases the mutation lane after cancellation acceptance and records a later driver failure', async () => {
  const f = await fixture();
  const completion = gate();
  try {
    const run = await f.seed();
    loop.requestCancel.mockResolvedValue({ work: completion.promise });
    const queue = new CommandQueue();
    const cancelled = await queue.submit(() =>
      f.send({ type: 'run.cancel', runId: run.runId, reason: 'audit' }),
    );
    expect(cancelled).toMatchObject({ runId: run.runId });
    expect(
      await queue.submit(() =>
        f.send({ type: 'session.create', workspaceId: f.workspaceId, title: 'other Run' }),
      ),
    ).toHaveProperty('sessionId');
    completion.reject(new RuntimeError('AUDIT_DRIVER_FAILURE', 'synthetic failure'));
    await vi.waitFor(() =>
      expect(f.host.status.driverFailures).toContainEqual(
        expect.objectContaining({
          runId: run.runId,
          code: 'AUDIT_DRIVER_FAILURE',
          diagnosticId: expect.any(String),
        }),
      ),
    );
    await queue.close();
  } finally {
    completion.resolve();
    await f.close();
  }
});

it('retries terminal writes when storage is temporarily busy during driver failure', async () => {
  const f = await fixture();
  try {
    const run = await f.seed();
    let failures = 0;
    const append = f.store.appendJournal.bind(f.store);
    vi.spyOn(f.store, 'appendJournal').mockImplementation((request) => {
      if (request.events.some(({ type }) => type === 'run.failed') && failures < 2) {
        failures++;
        return Promise.reject(new RuntimeError('STORAGE_BUSY', 'injected queue pressure'));
      }
      return append(request);
    });
    loop.drive.mockRejectedValueOnce(new Error('driver failure'));
    await f.host.recover();
    await vi.waitFor(async () => expect((await f.store.stateReader.run(run.runId)).status).toBe('failed'));
    expect(failures).toBe(2);
    expect(f.host.status.driverFailures).toEqual([
      expect.objectContaining({ runId: run.runId, code: 'DRIVER_FAILED' }),
    ]);
  } finally {
    await f.close();
  }
});

it('re-drives a Run from persistent state when storage briefly rejects the driver', async () => {
  const f = await fixture();
  try {
    const run = await f.seed();
    loop.drive.mockRejectedValueOnce(new RuntimeError('STORAGE_BUSY', 'injected queue pressure'));
    await f.host.recover();
    await vi.waitFor(() => expect(loop.drive).toHaveBeenCalledTimes(2));
    expect(loop.drive.mock.calls.every(([runId]) => runId === run.runId)).toBe(true);
    expect(f.host.status.driverFailures).toEqual([]);
    expect((await f.store.stateReader.run(run.runId)).status).toBe('created');
  } finally {
    await f.close();
  }
});

it('stops re-driving persistent storage contention and records the failure', async () => {
  const f = await fixture();
  try {
    const run = await f.seed();
    loop.drive.mockRejectedValue(new RuntimeError('STORAGE_BUSY', 'injected queue pressure'));
    await f.host.recover();
    await vi.waitFor(async () => expect((await f.store.stateReader.run(run.runId)).status).toBe('failed'));
    expect(loop.drive).toHaveBeenCalledTimes(5);
    expect(f.host.status.driverFailures).toEqual([
      expect.objectContaining({ runId: run.runId, code: 'STORAGE_BUSY' }),
    ]);
  } finally {
    await f.close();
  }
});

it('preserves a paused Run deadline after a rejected cancellation and clears it after acceptance', async () => {
  const f = await fixture();
  const completion = gate();
  try {
    const run = await f.seed();
    const binding = Object.values((await f.store.snapshot()).state.bindings)[0]!;
    const scope = {
      kind: 'run' as const,
      workspaceId: f.workspaceId,
      sessionId: run.sessionId,
      runId: run.runId,
    };
    const route = {
      ...scope,
      kind: 'agent_session' as const,
      agentId: binding.agentId,
      agentSessionId: binding.agentSessionId,
    };
    await command(f.store, [
      event('run.started', scope, { startedAt: new Date().toISOString() }),
      event('turn.started', route, { turnId: run.turnId, startedAt: new Date().toISOString() }),
      event('turn.paused', route, { turnId: run.turnId, reason: 'recovery_review' }),
      event('run.paused', scope, { blockedTurnId: run.turnId, reason: 'recovery_review' }),
    ]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await f.host.recover();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    loop.requestCancel.mockRejectedValueOnce(new RuntimeError('IDEMPOTENCY_CONFLICT', 'conflicting command'));
    await expect(f.send({ type: 'run.cancel', runId: run.runId, reason: 'audit' })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect(vi.getTimerCount()).toBe(1);
    loop.requestCancel.mockResolvedValueOnce({ work: completion.promise });
    await f.send({ type: 'run.cancel', runId: run.runId, reason: 'audit' });
    expect(vi.getTimerCount()).toBe(0);
    expect(loop.requestCancel).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    completion.resolve();
    await f.close();
  }
});

it('re-drives a paused Run when persistent state resumes during an active recovery drive', async () => {
  const f = await fixture();
  const active = gate();
  try {
    const run = await f.seed();
    const binding = Object.values((await f.store.snapshot()).state.bindings)[0]!;
    const scope = {
      kind: 'run' as const,
      workspaceId: f.workspaceId,
      sessionId: run.sessionId,
      runId: run.runId,
    };
    const route = {
      ...scope,
      kind: 'agent_session' as const,
      agentId: binding.agentId,
      agentSessionId: binding.agentSessionId,
    };
    await command(f.store, [
      event('run.started', scope, { startedAt: new Date().toISOString() }),
      event('turn.started', route, { turnId: run.turnId, startedAt: new Date().toISOString() }),
      event('turn.paused', route, { turnId: run.turnId, reason: 'recovery_review' }),
      event('run.paused', scope, { blockedTurnId: run.turnId, reason: 'recovery_review' }),
    ]);
    loop.drive
      .mockReset()
      .mockImplementationOnce(async () => active.promise)
      .mockResolvedValue(undefined);
    const recovery = f.host.recover();
    await vi.waitFor(() => expect(loop.drive).toHaveBeenCalledOnce());
    expect((await f.store.stateReader.run(run.runId)).status).toBe('paused');
    await command(f.store, [
      event('turn.resumed', route, { turnId: run.turnId, reason: 'user' }),
      event('run.resumed', scope, { reason: 'user' }),
    ]);
    await f.send({ type: 'run.resume', runId: run.runId });
    active.resolve();
    await recovery;
    await vi.waitFor(() => expect(loop.drive).toHaveBeenCalledTimes(2));
    expect((await f.store.stateReader.run(run.runId)).status).toBe('running');
  } finally {
    active.resolve();
    await f.close();
  }
});
