import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { eventPositionCodec, RuntimeError, transitionRun } from '@saturn-universe/core';
import type { CommandId, StepId, MessageId, RunId, EventIntent, SessionId } from '@saturn-universe/core';
import { toolHarness } from './fixtures/tool-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { createRuntimeJournal } from '@saturn-universe/runtime';
import { config, hash } from './fixtures/event-fixtures.js';

const Database = createRequire(import.meta.url)('better-sqlite3');

async function startRun(f: Awaited<ReturnType<typeof runtimeHarness>>) {
  const { route } = await f.environment.load(f.task.runId);
  const scope = {
    kind: 'run' as const,
    workspaceId: route.workspaceId,
    sessionId: route.sessionId,
    runId: route.runId,
  };
  const journal = f.runtime.journal;
  await journal.append('start', [
    journal.event('run.started', scope, { startedAt: f.clock.now() }),
    journal.event('turn.started', route, { turnId: f.task.turnId, startedAt: f.clock.now() }),
  ]);
  return { route, scope };
}

it('submits overlapping appends in one request each and allocates same-Turn ordinals once', async () => {
  const f = await runtimeHarness();
  try {
    const { route } = await startRun(f);
    const requests: string[] = [];
    const journal = createRuntimeJournal({
      ...f.runtime.deps,
      receipt: async () => {
        throw new Error('unexpected separate receipt request');
      },
      reader: {
        snapshot: async () => {
          throw new Error('unexpected separate snapshot request');
        },
        async appendJournal(request) {
          requests.push(request.commandId);
          return f.store.appendJournal(request);
        },
      },
    });
    const append = (key: string) =>
      journal.append(
        key,
        [
          journal.event('step.started', route, {
            step: {
              id: randomUUID() as StepId,
              turnId: f.task.turnId,
              ordinal: 0,
              kind: 'runtime',
              status: 'running',
            },
          }),
        ],
        f.task.turnId,
      );
    const pending = [append('first'), append('second'), append('first')] as const;
    expect(requests).toEqual(['first', 'second', 'first']);
    const [first, second, duplicate] = await Promise.all(pending);
    expect(first.events).toMatchObject([{ payload: { step: { ordinal: 1 } } }]);
    expect(second.events).toMatchObject([{ payload: { step: { ordinal: 2 } } }]);
    expect(duplicate).toEqual({ ...first, deduplicated: true });
    expect(await f.store.nextStepOrdinal(f.task.turnId)).toBe(3);
  } finally {
    await f.close();
  }
});

it('resolves a journal version conflict with the matching committed receipt only', async () => {
  const f = await runtimeHarness();
  try {
    const { scope } = await startRun(f);
    const conflict = new RuntimeError('VERSION_CONFLICT', 'stream version changed');
    const journal = createRuntimeJournal({
      ...f.runtime.deps,
      reader: {
        snapshot: () => f.store.snapshot(),
        async appendJournal(request) {
          if (request.commandId === 'committed-before-conflict') await f.store.appendJournal(request);
          throw conflict;
        },
      },
    });
    const intent = journal.event('run.cancel_requested', scope, { reason: 'verify receipt' });
    await expect(journal.append('committed-before-conflict', [intent])).resolves.toMatchObject({
      deduplicated: true,
      events: [{ id: intent.id }],
    });
    await expect(journal.append('uncommitted-conflict', [intent])).rejects.toBe(conflict);
  } finally {
    await f.close();
  }
});

it.each(['together', 'in two groups'] as const)(
  'commits independent journal commands submitted %s and rolls back conflicting commands',
  async (timing) => {
    const f = await runtimeHarness();
    const db = new Database(path.join(f.root, 'runtime.sqlite'));
    try {
      const { route, scope } = await startRun(f);
      const journal = f.runtime.journal;
      const usage = (await f.store.stateReader.run(f.task.runId)).chargedUsage;
      const expected = await f.store.streamHeads([{ kind: 'run', id: route.runId }]);
      const first = journal.event('run.cancel_requested', scope, { reason: 'group' });
      const invalid = journal.event('run.cancel_requested', scope, { reason: 'duplicate transition' });
      const interrupt = journal.event('turn.interrupted', route, {
        turnId: f.task.turnId,
        reason: 'cancelled',
        usage,
        unresolvedCallIds: [],
      });

      const committedEvent = db.prepare('SELECT command_id, event_id FROM events WHERE position=?');
      const observed: unknown[] = [];
      const unsubscribe = f.store.subscribe((cursor) => {
        observed.push(committedEvent.get(eventPositionCodec.toDatabase(cursor)));
      });
      const cancel = journal.append('cancel', [first]);
      if (timing === 'in two groups') await cancel;
      const results = await Promise.allSettled([
        cancel,
        journal.append('invalid-cancel', [invalid]),
        journal.append('cancel', [invalid]),
        f.store.commit({
          commandId: 'stale-cancel' as CommandId,
          commandHash: hash(invalid),
          correlationId: 'stale-cancel',
          actor: { kind: 'runtime', id: 'test' },
          hostEpoch: f.store.epoch,
          events: [invalid],
          expected,
        }),
        journal.append('interrupt', [interrupt]),
      ]);
      await expect(journal.append('cancel', [first])).resolves.toMatchObject({
        deduplicated: true,
        events: [{ id: first.id }],
      });
      unsubscribe();
      expect(results).toMatchObject([
        { status: 'fulfilled', value: { events: [{ id: first.id }] } },
        { status: 'rejected', reason: { code: 'INVALID_TRANSITION' } },
        { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } },
        { status: 'rejected', reason: { code: 'VERSION_CONFLICT' } },
        { status: 'fulfilled', value: { events: [{ metadata: { causationId: first.id } }] } },
      ]);
      expect(observed).toEqual([
        { command_id: 'cancel', event_id: first.id },
        { command_id: 'interrupt', event_id: interrupt.id },
      ]);
      expect(await f.store.receipt('invalid-cancel')).toBeNull();
      expect(await f.store.receipt('stale-cancel')).toBeNull();
      expect(db.prepare('SELECT 1 FROM events WHERE event_id=?').get(invalid.id)).toBeUndefined();
      const cancelled = await journal.append('finish-cancel', [
        journal.event('run.cancelled', scope, { reason: 'group', unresolvedCallIds: [] }),
      ]);
      expect(cancelled.events[0]?.metadata.causationId).toBe(interrupt.id);
    } finally {
      db.close();
      await f.close();
    }
  },
);

it.each(['pause', 'cancel'] as const)(
  'guards Agent step writes interleaved with Run %s',
  async (transition) => {
    const f = await runtimeHarness();
    try {
      const { route, scope } = await startRun(f);
      const journal = f.runtime.journal;
      const step = (ordinal: number) =>
        journal.event('step.started', route, {
          step: {
            id: randomUUID() as StepId,
            turnId: f.task.turnId,
            ordinal,
            kind: 'runtime',
            status: 'running',
          },
        });
      const before = await f.store.streamHeads([
        { kind: 'run', id: route.runId },
        { kind: 'agent_session', id: route.agentSessionId },
      ]);
      const stop = journal.append('stop', [
        transition === 'pause'
          ? journal.event('run.paused', scope, { reason: 'recovery_review', blockedTurnId: f.task.turnId })
          : journal.event('run.cancel_requested', scope, { reason: 'test' }),
      ]);
      const write = journal.append('racing-agent', [step(0)], f.task.turnId);
      await expect(write).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
      await stop;
      await expect(
        f.store.commit({
          commandId: 'stale-agent' as CommandId,
          commandHash: hash('stale-agent'),
          correlationId: 'stale-agent',
          actor: { kind: 'runtime', id: 'test' },
          hostEpoch: f.store.epoch,
          events: [step(1)],
          expected: before,
        }),
      ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      expect(await f.store.nextStepOrdinal(f.task.turnId)).toBe(1);
      expect(await f.store.receipt('racing-agent')).toBeNull();
    } finally {
      await f.close();
    }
  },
);

it('keeps the cause index transactional and retries without scanning decoded history', async () => {
  const f = await runtimeHarness();
  const db = new Database(path.join(f.root, 'runtime.sqlite'));
  try {
    const { route, scope } = await startRun(f);
    const journal = f.runtime.journal;
    const history = db
      .prepare("SELECT position,payload_json FROM events WHERE event_type='run.created'")
      .get();
    const update = db.prepare('UPDATE events SET payload_json=? WHERE position=?');
    const through = await f.store.head();
    db.exec(`CREATE TRIGGER fail_projection BEFORE UPDATE ON runs
      BEGIN SELECT RAISE(ABORT,'injected projection failure'); END`);
    const failed = journal.event('run.cancel_requested', scope, { reason: 'test' });
    await expect(journal.append('failed', [failed])).rejects.toMatchObject({ code: 'PROJECTION_FAILED' });
    expect(db.prepare('SELECT 1 FROM causal_facts WHERE position>?').get(BigInt(through))).toBeUndefined();
    db.exec('DROP TRIGGER fail_projection; DROP TRIGGER events_no_update');
    update.run(JSON.stringify('sha256:' + '0'.repeat(64)), history.position);
    try {
      const cancel = await journal.append('replacement', [
        journal.event('run.cancel_requested', scope, { reason: 'retry' }),
      ]);
      const usage = (await f.store.stateReader.run(f.task.runId)).chargedUsage;
      const interrupted = await journal.append('interrupt', [
        journal.event('turn.interrupted', route, {
          turnId: f.task.turnId,
          reason: 'cancelled',
          usage,
          unresolvedCallIds: [],
        }),
      ]);
      expect(interrupted.events[0]!.metadata.causationId).toBe(cancel.events[0]!.id);
    } finally {
      update.run(history.payload_json, history.position);
      db.exec(`CREATE TRIGGER events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'events are append-only'); END`);
    }
  } finally {
    db.close();
    await f.close();
  }
});

it('backfills causes from a pre-index database and repairs them during rebuild', async () => {
  const f = await runtimeHarness();
  try {
    const { route, scope } = await startRun(f);
    const queued = (await f.store.readForRuns([f.task.runId], [])).find(
      ({ type }) => type === 'turn.queued',
    )!;
    await f.store.close();
    const db = new Database(path.join(f.root, 'runtime.sqlite'));
    try {
      db.exec('DROP TABLE causal_facts; DELETE FROM schema_migrations WHERE version>=7');
    } finally {
      db.close();
    }
    await f.reopen();
    const turnStarted = (await f.store.receipt('start'))!.events[1]!;
    expect(turnStarted.metadata.causationId).toBe(queued.id);
    const journal = f.runtime.journal;
    const pausedTurn = await journal.append('pause-turn', [
      journal.event('turn.paused', route, {
        turnId: f.task.turnId,
        reason: 'approval',
      }),
    ]);
    const check = new Database(path.join(f.root, 'runtime.sqlite'));
    try {
      expect(
        check.prepare('SELECT turn_id FROM causal_facts WHERE position=?').get(BigInt(turnStarted.position)),
      ).toEqual({ turn_id: f.task.turnId });
      check.exec('DELETE FROM causal_facts');
    } finally {
      check.close();
    }
    await f.store.rebuild();
    await f.reopen();
    const pause = await f.runtime.journal.append('pause-run', [
      f.runtime.journal.event('run.paused', scope, {
        reason: 'approval',
        blockedTurnId: f.task.turnId,
      }),
    ]);
    expect(pause.events[0]!.metadata.causationId).toBe(pausedTurn.events[0]!.id);
  } finally {
    await f.close();
  }
});

it('reports illegal Run transitions with the stable INVALID_TRANSITION runtime error', () => {
  expect(() => transitionRun('completed', 'run.started')).toThrowError(
    expect.objectContaining({ code: 'INVALID_TRANSITION', name: 'RuntimeError' }),
  );
});

it('preserves semantic JSON argument and result fields named id, ordinal or decidedAt in the default hash', async () => {
  const f = await toolHarness();
  try {
    const original = (await f.store.receipt('model-response'))!.events;
    const rebuilt = original.map((event) => ({
      ...event,
      id: randomUUID(),
      occurredAt: f.clock.now(),
      causationId: null,
    })) as unknown as EventIntent[];
    await f.journal.append('model-response', rebuilt);
    for (const key of ['id', 'ordinal', 'decidedAt']) {
      await expect(
        f.journal.append(
          'model-response',
          rebuilt.map((event) =>
            event.type === 'tool.call.requested'
              ? {
                  ...event,
                  payload: {
                    ...event.payload,
                    call: {
                      ...event.payload.call,
                      arguments: { kind: 'json', value: { delta: 1, [key]: 'changed' } },
                    },
                  },
                }
              : event,
          ),
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    }
    await f.executor.executeBatch(f.input);
    const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
    const command = `attempt:${call.attempts[0]!.id}:complete`;
    const completed = (await f.store.receipt(command))!.events.map((event) => ({
      ...event,
      id: randomUUID(),
      occurredAt: f.clock.now(),
      causationId: null,
    })) as unknown as EventIntent[];
    await f.journal.append(command, completed);
    for (const key of ['id', 'ordinal', 'decidedAt']) {
      await expect(
        f.journal.append(
          command,
          completed.map((event) =>
            event.type === 'tool.call.completed' && event.payload.result.outcome.status === 'success'
              ? {
                  ...event,
                  payload: {
                    ...event.payload,
                    result: {
                      ...event.payload.result,
                      outcome: {
                        ...event.payload.result.outcome,
                        data: { delta: 1, [key]: 'changed' },
                      },
                    },
                  },
                }
              : event,
          ),
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    }
  } finally {
    await f.close();
  }
});

it('deduplicates default append identity across regenerated Step IDs, ordinals and timestamps while rejecting semantic changes', async () => {
  const f = await toolHarness();
  try {
    const append = (kind: 'runtime' | 'tool' = 'runtime') =>
      f.journal.append(
        'audit-stable-step',
        [
          f.journal.event('step.started', f.route, {
            step: {
              id: randomUUID() as StepId,
              turnId: f.task.turnId,
              ordinal: 0,
              kind,
              status: 'running',
            },
          }),
        ],
        f.task.turnId,
      );
    const first = await append();
    const head = await f.store.head();
    for (let n = 0; n < 3; n++) {
      f.advance(1000);
      await f.reopen();
      expect((await append()).events.map((event) => event.id)).toEqual(first.events.map((event) => event.id));
      expect(await f.store.head()).toBe(head);
    }
    await expect(append('tool')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(
      f.journal.append('audit-stable-step', [
        f.journal.event(
          'step.started',
          { ...f.route, runId: 'different-run' as RunId },
          {
            step: {
              id: randomUUID() as StepId,
              turnId: f.task.turnId,
              ordinal: 2,
              kind: 'runtime',
              status: 'running',
            },
          },
        ),
      ]),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  } finally {
    await f.close();
  }
});

it('ignores generated settlement IDs but strictly compares outcome errors and text', async () => {
  const f = await toolHarness();
  try {
    const original = f.toolCalls[0]!;
    const append = (text = 'rejected', count = 1, startedAt = 'user-time') =>
      f.journal.append('audit-settle', [
        f.journal.event('tool.call.settled', f.route, {
          message: {
            id: randomUUID() as MessageId,
            agentSessionId: f.route.agentSessionId,
            runId: f.task.runId,
            turnId: f.task.turnId,
            role: 'tool',
            result: {
              toolCallId: original.id,
              effect: 'none',
              outcome: {
                status: 'error',
                error: { code: `INVALID_${count}`, message: text + startedAt, retryable: false },
              },
            },
          },
        }),
      ]);
    await append();
    const head = await f.store.head();
    await f.reopen();
    await append();
    expect(await f.store.head()).toBe(head);
    await expect(append('changed')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(append('rejected', 2)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(append('rejected', 1, 'changed-time')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
  } finally {
    await f.close();
  }
});

it('does not normalize explicit user command identities', async () => {
  const f = await toolHarness();
  try {
    const journal = f.journal;
    const command = { type: 'audit-explicit', input: { id: randomUUID(), decidedAt: f.clock.now() } };
    const events = [
      journal.event('step.started', f.route, {
        step: {
          id: randomUUID() as StepId,
          turnId: f.task.turnId,
          ordinal: 2,
          kind: 'runtime',
          status: 'running',
        },
      }),
    ];
    await journal.append('audit-explicit', events, undefined, command);
    await expect(
      journal.append('audit-explicit', events, undefined, {
        ...command,
        input: { ...command.input, decidedAt: '2026-11-11T00:00:00Z' },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(
      journal.append('audit-explicit', events, undefined, {
        ...command,
        input: { ...command.input, id: randomUUID() },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  } finally {
    await f.close();
  }
});

it('strictly hashes explicit approval decisions, including the caller supplied decidedAt', async () => {
  const f = await toolHarness({
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'audit' };
      },
    },
  });
  try {
    await f.executor.executeBatch(f.input);
    const call = await f.store.toolReader.read(f.toolCalls[0]!.id);
    const decision = {
      approvalId: call.approval!.request.approvalId,
      toolCallId: call.call.id,
      approved: true,
      decidedBy: 'user',
      decidedAt: f.clock.now(),
      reason: 'approved',
    };
    const commandId = randomUUID() as CommandId;
    await f.executor.resolveApproval(decision, commandId);
    await f.reopen();
    await f.executor.resolveApproval(decision, commandId);
    f.advance(1000);
    await expect(
      f.executor.resolveApproval({ ...decision, decidedAt: f.clock.now() }, commandId),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  } finally {
    await f.close();
  }
});

it('associates failed model and Step facts with the Turn before assigning its terminal cause', async () => {
  const f = await runtimeHarness({
    model: () => ({ status: 401, text: '{"error":{"code":"invalid_api_key"}}' }),
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const events = await f.store.readForRuns([f.task.runId], []);
    const model = events.find((event) => event.type === 'model.failed')!;
    const step = events.find((event) => event.type === 'step.failed')!;
    const turn = events.find((event) => event.type === 'turn.failed')!;
    expect(step.metadata.causationId).toBe(model.id);
    expect(turn.metadata.causationId).toBe(step.id);
    const digest = (await f.store.snapshot()).state;
    await f.store.rebuild();
    expect((await f.store.snapshot()).state).toEqual(digest);
  } finally {
    await f.close();
  }
});

it('finds an external Turn failure on a reused agent stream before a run-only append', async () => {
  const f = await runtimeHarness();
  try {
    const previous = (await f.environment.load(f.task.runId)).route;
    await f.runtime.loop.cancel(f.task.runId, randomUUID() as CommandId, 'release main session');
    const task = await f.submit();
    const { route } = await f.environment.load(task.runId);
    expect(route.agentSessionId).toBe(previous.agentSessionId);
    const scope = {
      kind: 'run' as const,
      workspaceId: route.workspaceId,
      sessionId: route.sessionId,
      runId: task.runId,
    };
    const journal = createRuntimeJournal(f.runtime.deps);
    await journal.append('start-with-journal', [
      journal.event('run.started', scope, { startedAt: f.clock.now() }),
      journal.event('turn.started', route, { turnId: task.turnId, startedAt: f.clock.now() }),
    ]);
    const error = { code: 'LIMIT', message: 'test', retryable: false };
    const usage = (await f.store.stateReader.run(task.runId)).chargedUsage;
    const external = await f.runtime.journal.append('external-turn-failure', [
      f.runtime.journal.event('turn.failed', route, { turnId: task.turnId, error, usage }),
    ]);
    const result = await journal.append('finish-run-only', [
      journal.event('run.failed', scope, { error, usage }),
    ]);
    expect(result.events[0]?.metadata.causationId).toBe(external.events[0]?.id);
  } finally {
    await f.close();
  }
});

it('uses persisted causes for two runs in one batch', async () => {
  const f = await runtimeHarness();
  try {
    const { workspaceId } = (await f.environment.load(f.task.runId)).route;
    const otherSession = (await f.runtime.handler.handle(randomUUID() as CommandId, {
      type: 'session.create',
      workspaceId,
      title: 'Second session',
    })) as { sessionId: SessionId };
    const other = await f.runtime.loop.submit({
      commandId: randomUUID() as CommandId,
      workspaceId,
      sessionId: otherSession.sessionId,
      content: [{ type: 'text', text: 'Second run' }],
      config,
    });
    const tasks = [f.task, other];
    const routes = await Promise.all(tasks.map(async ({ runId }) => (await f.environment.load(runId)).route));
    const expectedCauses = await Promise.all(
      tasks.map(
        async ({ runId }) =>
          (await f.store.readForRuns([runId], [])).find(({ type }) => type === 'turn.queued')!.id,
      ),
    );
    const journal = f.runtime.journal;
    await journal.append(
      'start-both-runs',
      routes.map(({ workspaceId, sessionId, runId }) =>
        journal.event(
          'run.started',
          { kind: 'run', workspaceId, sessionId, runId },
          { startedAt: f.clock.now() },
        ),
      ),
    );
    const receipt = await journal.append(
      'start-both-turns',
      routes.map((route, index) =>
        journal.event('turn.started', route, { turnId: tasks[index]!.turnId, startedAt: f.clock.now() }),
      ),
    );
    expect(receipt.events.map(({ metadata }) => metadata.causationId)).toEqual(expectedCauses);
  } finally {
    await f.close();
  }
});
