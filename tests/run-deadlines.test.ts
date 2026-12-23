import { expect, expectTypeOf, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  canonicalJson,
  requireStartedRun,
  RuntimeError,
  type CommandId,
  type EventPosition,
  type RuntimeLimits,
  type StartedRunState,
  type RunState,
} from '@saturn-universe/core';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { callItem, nativeResponse, textItem } from './fixtures/responses-fixtures.js';
import { recoverRuntime } from '@saturn-universe/runtime';
import { resolveActiveMode } from '../apps/runtime-host/src/modes.js';
import { resolveRunDefaults } from '../apps/runtime-host/src/provider-catalog.js';
import { config, hash } from './fixtures/event-fixtures.js';

it('extends a paused worker deadline past its old limit, caps it at the Run deadline and replays it', async () => {
  const f = await runtimeHarness({
    config: {
      ...config,
      limits: { ...config.limits, wallTimeMs: 20_000, subagentWallTimeMs: 5000 },
      team: { members: [{ id: 'workerA', parent: 'main', task: 'Collect approval evidence' }] },
    },
    model: (_body, index) => ({
      response: nativeResponse(index === 0 ? [callItem('counter', '{"delta":1}')] : undefined),
    }),
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'Approval' };
      },
    },
  });
  try {
    const { runId } = f.task;
    await f.runtime.loop.drive(runId, new AbortController().signal);
    const run = await f.store.stateReader.run(runId);
    const [turnId] = run.blockedTurnIds;
    const paused = await f.store.stateReader.turn(turnId!);
    expect(paused).toMatchObject({ status: 'paused', pausedAt: f.clock.now() });
    const [tool] = await f.store.toolReader.pending(turnId!);
    f.advance(16_000);
    expect(Date.parse(f.clock.now())).toBeGreaterThan(Date.parse(paused.deadlineAt!));
    expect(tool?.approval?.request.expiresAt).toBe(run.deadlineAt);
    await f.reopen();
    await f.runtime.executor.resolveApproval(
      {
        approvalId: tool!.approval!.request.approvalId,
        toolCallId: tool!.call.id,
        approved: true,
        decidedBy: 'test',
        decidedAt: f.clock.now(),
        reason: 'Approved',
      },
      randomUUID() as CommandId,
    );
    await f.runtime.loop.drive(runId, new AbortController().signal);
    const current = await f.store.snapshot();
    expect(current.state.turns[turnId!]).toMatchObject({ status: 'completed', deadlineAt: run.deadlineAt });
    expect(current.state.turns[turnId!]?.pausedAt).toBeUndefined();
    const events = await f.store.readRunPage(runId, '0' as EventPosition, await f.store.head(), 128);
    expect(events.find(({ type }) => type === 'turn.resumed')?.payload).toMatchObject({
      turnId,
      deadlineAt: run.deadlineAt,
    });
    f.advance(100_000);
    await f.store.rebuild();
    expect((await f.store.snapshot()).state).toEqual(current.state);
  } finally {
    await f.close();
  }
});

it('reports a worker model timeout with settled tool evidence while a sibling completes normally', async () => {
  let releaseWorkerB!: () => void;
  const workerB = new Promise<void>((resolve) => {
    releaseWorkerB = resolve;
  });
  let timeouts = 0;
  const f = await runtimeHarness({
    config: {
      ...config,
      team: {
        concurrency: 2,
        members: [
          { id: 'workerA', parent: 'main', task: 'Run WORKER A evidence collection' },
          { id: 'workerB', parent: 'main', task: 'Run WORKER B verification' },
        ],
      },
    },
    model: async (body) => {
      const input = JSON.stringify(body.input);
      if (input.includes('Team reports from direct reports'))
        return { response: nativeResponse([textItem('main finished')]) };
      if (input.includes('WORKER B')) {
        await workerB;
        return { response: nativeResponse([textItem('worker B complete result')]) };
      }
      return {
        response: nativeResponse([textItem('worker A evidence summary'), callItem('counter', '{"delta":3}')]),
      };
    },
    gateway: (gateway) => ({
      ...gateway,
      async execute(request, invocation) {
        const input = JSON.stringify(request.responses?.fullInput);
        if (input.includes('WORKER A') && input.includes('function_call_output')) {
          timeouts++;
          throw Object.assign(new Error('Model request timed out'), {
            error: {
              code: 'timeout',
              message: 'Model request timed out',
              retryable: true,
              outcomeUnknown: true,
            },
          });
        }
        return gateway.execute(request, invocation);
      },
    }),
  });
  const { runId } = f.task;
  const drive = f.runtime.loop.drive(runId, new AbortController().signal);
  try {
    await expect
      .poll(async () =>
        (await f.store.stateReader.team?.(runId))?.inbox.some(({ from }) => from === 'workerA'),
      )
      .toBe(true);
    expect((await f.store.stateReader.team?.(runId))?.members).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'workerB', status: 'running' })]),
    );
    expect(timeouts).toBe(config.retry.modelMaxAttemptsPerCall);
    releaseWorkerB();
    await drive;
    const team = (await f.store.stateReader.team?.(runId))!;
    expect((await f.store.stateReader.run(runId)).status).toBe('completed');
    expect(team.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'workerA', status: 'failed' }),
        expect.objectContaining({ id: 'workerB', status: 'completed' }),
      ]),
    );
    const report = team.inbox.find(({ from }) => from === 'workerA')!;
    expect(report).toMatchObject({ to: 'main', readAt: expect.any(String) });
    expect(JSON.parse(report.text)).toMatchObject({
      status: 'failed',
      error: { code: 'timeout', message: 'Model request timed out' },
      summary: expect.stringContaining('worker A evidence summary'),
      tools: [{ toolName: 'counter', status: 'success', evidence: expect.stringContaining('3') }],
    });
    expect(team.inbox).toContainEqual(
      expect.objectContaining({
        from: 'workerB',
        to: 'main',
        text: 'worker B complete result',
        readAt: expect.any(String),
      }),
    );
    expect((await f.store.stateReader.ownedAgentSessions(runId)).map(({ status }) => status)).toEqual([
      'archived',
      'archived',
    ]);
  } finally {
    releaseWorkerB();
    await drive.catch(() => {});
    await f.close();
  }
});

it('refills a paused slot and resumes a fully blocked Team within its concurrency limit', async () => {
  const f = await runtimeHarness({
    config: {
      ...config,
      team: {
        concurrency: 1,
        members: [
          { id: 'workerA', parent: 'main', task: 'Collect A' },
          { id: 'workerB', parent: 'main', task: 'Collect B' },
        ],
      },
    },
    model: (body) => ({
      response: nativeResponse(
        JSON.stringify(body.input).includes('function_call_output') ||
          JSON.stringify(body.input).includes('Team reports from direct reports')
          ? [textItem('Completed')]
          : [callItem('counter', '{"delta":1}')],
      ),
    }),
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'Approval' };
      },
    },
  });
  try {
    const { runId } = f.task;
    const drive = () => f.runtime.loop.drive(runId, new AbortController().signal);
    await drive();
    const { status, blockedTurnIds } = await f.store.stateReader.run(runId);
    expect(status).toBe('paused');
    expect(blockedTurnIds).toHaveLength(2);
    for (const turnId of blockedTurnIds) {
      const [tool] = await f.store.toolReader.pending(turnId);
      await f.runtime.executor.resolveApproval(
        {
          approvalId: tool!.approval!.request.approvalId,
          toolCallId: tool!.call.id,
          approved: true,
          decidedBy: 'test',
          decidedAt: f.clock.now(),
          reason: 'Approved',
        },
        randomUUID() as CommandId,
        false,
      );
    }
    await f.runtime.loop.resume(runId, randomUUID() as CommandId);
    expect((await f.store.stateReader.run(runId)).blockedTurnIds).toHaveLength(1);
    await drive();
    expect((await f.store.stateReader.run(runId)).status).toBe('completed');
  } finally {
    await f.close();
  }
});

expectTypeOf<StartedRunState['deadlineAt']>().toEqualTypeOf<string>();
expectTypeOf<RunState['deadlineAt']>().toEqualTypeOf<string | undefined>();

it('keeps created and cancelled-before-start Runs without a fabricated deadline', async () => {
  const f = await runtimeHarness();
  try {
    const created = await f.store.stateReader.run(f.task.runId);
    expect(created.status).toBe('created');
    expect(created.deadlineAt).toBeUndefined();
    expect(() => requireStartedRun(created)).toThrow(RuntimeError);
    expect(() => requireStartedRun(created)).toThrow(expect.objectContaining({ code: 'INVALID_RUN_STATE' }));
    await f.runtime.loop.cancel(f.task.runId, randomUUID() as CommandId, 'Before start');
    expect(await f.store.stateReader.run(f.task.runId)).toMatchObject({ status: 'cancelled' });
    expect((await f.store.stateReader.run(f.task.runId)).deadlineAt).toBeUndefined();
    expect(f.fixture.requests).toHaveLength(0);
    await f.reopen();
    expect((await f.store.stateReader.run(f.task.runId)).deadlineAt).toBeUndefined();
  } finally {
    await f.close();
  }
});

it('stops scheduling a persisted running Run with no deadline', async () => {
  const f = await runtimeHarness();
  try {
    const { route } = await f.environment.load(f.task.runId);
    await f.runtime.journal.append('start-before-corruption', [
      f.runtime.journal.event(
        'run.started',
        { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
        { startedAt: f.clock.now() },
      ),
    ]);
    const snapshot = await f.store.snapshot();
    const { deadlineAt: _, ...withoutDeadline } = snapshot.state.runStates[f.task.runId]!;
    snapshot.state.runStates[f.task.runId] = withoutDeadline;
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(path.join(f.root, 'runtime.sqlite'));
    db.prepare(
      'UPDATE checkpoints SET through_position=?,snapshot_json=?,snapshot_hash=? WHERE generation=?',
    ).run(
      BigInt(snapshot.state.through),
      canonicalJson(snapshot.state),
      hash(snapshot.state),
      snapshot.generation,
    );
    db.close();
    await f.reopen();
    expect((await f.store.stateReader.run(f.task.runId)).deadlineAt).toBeUndefined();
    await expect(f.runtime.loop.drive(f.task.runId, new AbortController().signal)).rejects.toMatchObject({
      code: 'INVALID_RUN_STATE',
    });
    expect(f.fixture.requests).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('retains the frozen deadline through pause, restart and resume', async () => {
  const f = await runtimeHarness({
    model: (_body, index) => ({
      response: nativeResponse(index === 0 ? [callItem('counter', '{"delta":1}')] : undefined),
    }),
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'Approval' };
      },
    },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const paused = requireStartedRun(await f.store.stateReader.run(f.task.runId));
    expect(paused.status).toBe('paused');
    f.advance(1000);
    await f.reopen();
    expect((await f.store.stateReader.run(f.task.runId)).deadlineAt).toBe(paused.deadlineAt);
    const call = (await f.store.toolReader.pending(f.task.turnId))[0]!;
    await f.runtime.executor.resolveApproval(
      {
        approvalId: call.approval!.request.approvalId,
        toolCallId: call.call.id,
        approved: true,
        decidedBy: 'test',
        decidedAt: f.clock.now(),
        reason: 'Approved',
      },
      randomUUID() as CommandId,
    );
    await f.runtime.loop.resume(f.task.runId, randomUUID() as CommandId);
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    expect(await f.store.stateReader.run(f.task.runId)).toMatchObject({
      status: 'completed',
      deadlineAt: paused.deadlineAt,
    });
  } finally {
    await f.close();
  }
});

it('rejects corrupt active state before recovery schedules or invokes a gateway', async () => {
  const f = await runtimeHarness();
  try {
    const state = await f.store.stateReader.run(f.task.runId);
    for (const deadlineAt of [undefined, 'invalid']) {
      const broken = { ...state, status: 'running' as const, ...(deadlineAt ? { deadlineAt } : {}) };
      expect(() => requireStartedRun(broken)).toThrow(expect.objectContaining({ code: 'INVALID_RUN_STATE' }));
      const snapshot = await f.store.snapshot();
      snapshot.state.runs[f.task.runId] = { ...snapshot.state.runs[f.task.runId]!, status: 'running' };
      let scheduled = false;
      await expect(
        recoverRuntime({
          reader: {
            async snapshot() {
              return snapshot;
            },
          },
          state: {
            ...f.store.stateReader,
            async run() {
              return broken;
            },
          },
          tools: f.store.toolReader,
          executor: f.runtime.executor,
          clock: f.clock,
          hash,
          loop: {
            async drive() {
              scheduled = true;
            },
            async resume() {
              scheduled = true;
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_RUN_STATE' });
      expect(scheduled).toBe(false);
      expect(f.fixture.requests).toHaveLength(0);
    }
  } finally {
    await f.close();
  }
});

it('allows main agent to run without a wall-clock deadline while enforcing subagentWallTimeMs on team workers', async () => {
  const { wallTimeMs: _omitted, ...unlimitedBaseLimits } = (await import('./fixtures/event-fixtures.js'))
    .config.limits;
  const unlimitedLimits = {
    ...unlimitedBaseLimits,
    subagentWallTimeMs: 5000,
    modelTimeoutMs: 5000,
  };
  let callIndex = 0;
  const f = await runtimeHarness({
    config: {
      ...(await import('./fixtures/event-fixtures.js')).config,
      limits: unlimitedLimits,
      retry: { ...config.retry, toolOutcomePolicy: 'agent_first' },
      team: {
        concurrency: 1,
        members: [
          { id: 'fast', parent: 'main', task: 'Finish quickly' },
          { id: 'slow', parent: 'main', task: 'Take too long' },
        ],
      },
    },
    model: (body) => {
      callIndex++;
      const text = JSON.stringify(body);
      if (text.includes('Finish quickly')) {
        return { response: nativeResponse([textItem('fast worker done')]) };
      }
      if (text.includes('Take too long')) {
        // Simulate the slow subagent exceeding its 5000ms subagentWallTimeMs
        f.advance(6000);
        return { response: nativeResponse([callItem('counter', '{"delta":1}')]) };
      }
      // Main agent receives both reports well after subagentWallTimeMs (advance another 10 hours!)
      f.advance(10 * 60 * 60 * 1000);
      return { response: nativeResponse([textItem('main completed without wall-clock limit')]) };
    },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const finalRun = await f.store.stateReader.run(f.task.runId);
    expect(finalRun.status).toBe('completed');
    expect(finalRun.deadlineAt).toBeUndefined();
    const team = await f.store.stateReader.team?.(f.task.runId);
    expect(team).toBeTruthy();
    const fast = team!.members.find((m) => m.id === 'fast')!;
    const slow = team!.members.find((m) => m.id === 'slow')!;
    const main = team!.members.find((m) => m.id === 'main')!;
    expect(fast.status).toBe('completed');
    expect(slow.status).toBe('interrupted');
    expect(main.status).toBe('completed');
    expect((await f.store.stateReader.turn(fast.turnId!)).deadlineAt).toBeDefined();
    expect((await f.store.stateReader.turn(slow.turnId!)).deadlineAt).toBeDefined();
    expect((await f.store.stateReader.turn(main.turnId!)).deadlineAt).toBeUndefined();
    const slowResult = await f.store.stateReader.turnResult(slow.turnId!);
    expect(slowResult).toMatchObject({ status: 'interrupted', reason: 'timeout' });
    const slowReport = team!.inbox.find((msg) => msg.from === 'slow' && msg.to === 'main');
    expect(slowReport?.text).toContain('reached its time limit');
    expect(callIndex).toBeGreaterThanOrEqual(3);
  } finally {
    await f.close();
  }
});

it('runs beyond 64 model attempts when Run budgets are unlimited (0) and preserves explicit positive limits', async () => {
  const baseConfig = (await import('./fixtures/event-fixtures.js')).config;
  const { wallTimeMs: _omitted, ...baseLimits } = baseConfig.limits;
  let attempts = 0;
  const f = await runtimeHarness({
    config: {
      ...baseConfig,
      limits: {
        ...baseLimits,
        maxModelAttempts: 0,
        maxToolCalls: 0,
        maxSteps: 0,
        maxTotalTokens: 0,
      },
    },
    model: () => {
      attempts += 1;
      if (attempts <= 65) {
        return {
          response: nativeResponse([callItem('counter', '{"delta":1}', `unlimited-call-${attempts}`)]),
        };
      }
      return { response: nativeResponse([textItem(`Completed after ${attempts} attempts`)]) };
    },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const finalRun = await f.store.stateReader.run(f.task.runId);
    expect(finalRun.status).toBe('completed');
    expect(finalRun.modelAttempts).toBe(66);
    expect(finalRun.toolCallsStarted).toBe(65);
    expect(attempts).toBe(66);
  } finally {
    await f.close();
  }

  // Explicit positive maxModelAttempts still enforces hard truncation
  let cappedAttempts = 0;
  const capped = await runtimeHarness({
    config: {
      ...baseConfig,
      limits: {
        ...baseLimits,
        maxModelAttempts: 2,
        maxToolCalls: 0,
        maxSteps: 0,
        maxTotalTokens: 0,
      },
    },
    model: () => {
      cappedAttempts += 1;
      return {
        response: nativeResponse([callItem('counter', '{"delta":1}', `capped-call-${cappedAttempts}`)]),
      };
    },
  });
  try {
    await capped.runtime.loop.drive(capped.task.runId, new AbortController().signal);
    const finalCapped = await capped.store.stateReader.run(capped.task.runId);
    expect(finalCapped.status).toBe('failed');
    expect(finalCapped.modelAttempts).toBe(2);
    expect(cappedAttempts).toBe(2);
    const details = await capped.store.runDetails(capped.task.runId);
    expect(details.error).toMatchObject({ code: 'LIMIT' });
    const cappedTurn = await capped.store.stateReader.turnResult(capped.task.turnId);
    expect(cappedTurn).toMatchObject({
      status: 'interrupted',
      reason: 'limit',
      budget: { resource: 'modelAttempts', used: 2, max: 2 },
    });
  } finally {
    await capped.close();
  }
}, 45000);

it('isolates a single worker hitting subagentMaxModelAttempts while sibling workers and main continue', async () => {
  const baseConfig = (await import('./fixtures/event-fixtures.js')).config;
  const { wallTimeMs: _omitted, ...baseLimits } = baseConfig.limits;
  let runawayCalls = 0;
  let healthyCalls = 0;
  const f = await runtimeHarness({
    config: {
      ...baseConfig,
      retry: { ...baseConfig.retry, toolOutcomePolicy: 'agent_first' },
      limits: {
        ...baseLimits,
        maxModelAttempts: 0,
        maxToolCalls: 0,
        maxSteps: 0,
        maxTotalTokens: 0,
        subagentMaxModelAttempts: 2,
        subagentWallTimeMs: 60000,
      },
      team: {
        concurrency: 2,
        members: [
          { id: 'runaway', parent: 'main', task: 'Keep calling counter until guarded' },
          { id: 'healthy', parent: 'main', task: 'Finish cleanly in one shot' },
        ],
      },
    },
    model: (body) => {
      const text = JSON.stringify(body);
      if (text.includes('Keep calling counter until guarded')) {
        runawayCalls += 1;
        if (runawayCalls === 2)
          return {
            status: 429,
            response: { error: { code: 'rate_limit_exceeded' } },
            headers: { 'retry-after': '0' },
          };
        return {
          response: nativeResponse([
            textItem(`Partial progress on attempt ${runawayCalls}`),
            callItem('counter', '{"delta":1}', `runaway-call-${runawayCalls}`),
          ]),
        };
      }
      if (text.includes('Finish cleanly in one shot')) {
        healthyCalls += 1;
        return { response: nativeResponse([textItem('Healthy sibling succeeded')]) };
      }
      return { response: nativeResponse([textItem('Main synthesized both worker reports')]) };
    },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const finalRun = await f.store.stateReader.run(f.task.runId);
    expect(finalRun.status).toBe('completed');
    const team = await f.store.stateReader.team?.(f.task.runId);
    expect(team).toBeTruthy();
    const runaway = team!.members.find((m) => m.id === 'runaway')!;
    const healthy = team!.members.find((m) => m.id === 'healthy')!;
    const main = team!.members.find((m) => m.id === 'main')!;
    expect(runaway.status).toBe('interrupted');
    expect(healthy.status).toBe('completed');
    expect(main.status).toBe('completed');
    expect(runawayCalls).toBe(3);
    expect(healthyCalls).toBe(1);
    const runawayResult = await f.store.stateReader.turnResult(runaway.turnId!);
    expect(runawayResult).toMatchObject({
      status: 'interrupted',
      reason: 'limit',
      unresolvedCallIds: [],
      budget: { resource: 'modelAttempts', used: 2, max: 2, scope: 'worker' },
    });
    const attempts = await f.store.stateReader.modelAttempts(runaway.turnId!);
    expect(attempts.map((attempt) => attempt.status)).toEqual(['responded', 'failed', 'responded']);
    expect(finalRun.modelAttempts).toBe(runawayCalls + healthyCalls + 1);
    const runawayReport = team!.inbox.find((msg) => msg.from === 'runaway' && msg.to === 'main');
    expect(runawayReport?.text).toContain('modelAttempts (2/2)');
    expect(runawayReport?.text).toContain('Partial progress on attempt 3');
    expect(runawayReport?.text).toContain('Observed tool evidence');
    const healthyReport = team!.inbox.find((msg) => msg.from === 'healthy' && msg.to === 'main');
    expect(healthyReport?.text).toContain('Healthy sibling succeeded');
  } finally {
    await f.close();
  }
}, 45000);

// Retry-After: 0 uses the provider router's real 10s cooldown, outside the
// runtime fixture's virtual clock. Keep both attempts within the test deadline.
it('reports persistent worker rate limits when per-request retries are exhausted', async () => {
  let calls = 0;
  const f = await runtimeHarness({
    config: {
      ...config,
      limits: { ...config.limits, subagentMaxModelAttempts: 1 },
      retry: { ...config.retry, modelMaxAttemptsPerCall: 2 },
      team: { members: [{ id: 'writer', parent: 'main', task: 'Read the draft' }] },
    },
    model: (body) => {
      if (JSON.stringify(body).includes('Read the draft')) {
        calls++;
        return {
          status: 429,
          response: { error: { code: 'rate_limit_exceeded' } },
          headers: { 'retry-after': '0' },
        };
      }
      return { response: nativeResponse([textItem('Worker could not read the draft')]) };
    },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const team = await f.store.stateReader.team?.(f.task.runId);
    const writer = team!.members.find((member) => member.id === 'writer')!;
    expect(await f.store.stateReader.turnResult(writer.turnId!)).toMatchObject({
      status: 'failed',
      error: { code: 'rate_limit' },
    });
    expect(calls).toBe(2);
  } finally {
    await f.close();
  }
}, 45000);

async function verifyLongWorkerTurn(limits: RuntimeLimits) {
  let workerAttempts = 0;
  const f = await runtimeHarness({
    config: {
      ...config,
      teamMaxDepth: 2,
      limits,
      team: {
        concurrency: 1,
        members: [{ id: 'deep-worker', parent: 'main', task: 'Run 28 model attempts past old 25 cap' }],
      },
    },
    model: (body) => {
      const text = JSON.stringify(body);
      if (text.includes('Run 28 model attempts past old 25 cap')) {
        workerAttempts += 1;
        if (workerAttempts === 1 && limits.subagentWallTimeMs === 0) {
          // Advance clock past DEFAULT_SUBAGENT_WALL_TIME_MS (900_000ms) mid-worker turn
          f.advance(2_000_000);
        }
        if (workerAttempts <= 27) {
          return {
            response: nativeResponse([
              callItem('counter', '{"delta":1}', `unlimited-worker-${workerAttempts}`),
            ]),
          };
        }
        return { response: nativeResponse([textItem('Worker completed 28 attempts without truncation')]) };
      }
      return { response: nativeResponse([textItem('Main received worker report')]) };
    },
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    const finalRun = await f.store.stateReader.run(f.task.runId);
    expect(finalRun.status).toBe('completed');
    expect(finalRun.deadlineAt).toBeUndefined();
    expect(workerAttempts).toBe(28);
    const team = await f.store.stateReader.team?.(f.task.runId);
    const worker = team!.members.find((m) => m.id === 'deep-worker')!;
    expect(worker.status).toBe('completed');
    const workerTurn = await f.store.stateReader.turn(worker.turnId!);
    if (limits.subagentWallTimeMs === 0) expect(workerTurn.deadlineAt).toBeUndefined();
    else expect(workerTurn.deadlineAt).toBeDefined();
    const report = team!.inbox.find((msg) => msg.from === 'deep-worker' && msg.to === 'main');
    expect(report?.text).toContain('Worker completed 28 attempts without truncation');
  } finally {
    await f.close();
  }
}

const defaultLimits = resolveRunDefaults(config.model, undefined, resolveActiveMode(undefined)).limits;

it('allows unlimited worker rounds and wall time when both limits are 0', async () => {
  await verifyLongWorkerTurn({
    ...defaultLimits,
    wallTimeMs: 0,
    subagentMaxModelAttempts: 0,
    subagentWallTimeMs: 0,
  });
}, 45000);

it('lets a default-mode worker finish a 28-round task', async () => {
  await verifyLongWorkerTurn(defaultLimits);
}, 45000);
