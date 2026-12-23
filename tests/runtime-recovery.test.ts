import path from 'node:path';
import { expect, it, describe, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { stat, readFile } from 'node:fs/promises';
import {
  COMPACTION_SUMMARY_MARKER,
  eventPositionCodec,
  RuntimeError,
  slimModelRequest,
} from '@saturn-universe/core';
import type { CommandId, SessionId, ToolBinding, ModelRequest, StepId } from '@saturn-universe/core';
import { createRunLoop, createAgentLoop, recoverRuntime } from '@saturn-universe/runtime';
import { createCounterTool, createToolExecutor, Registry } from '@saturn-universe/tools';
import { resolveRetryPolicy } from '../apps/runtime-host/src/runtime-tuning.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';
import { toolHarness } from './fixtures/tool-fixtures.js';
import {
  callItem,
  nativeResponse,
  textItem,
  reasoningItem,
  sseResponse,
} from './fixtures/responses-fixtures.js';
import { config, hash } from './fixtures/event-fixtures.js';

it('reports delivery failure instead of completing a run with missing sandbox outputs', async () => {
  const f = await runtimeHarness();
  try {
    const loop = createRunLoop({
      ...f.runtime.deps,
      journal: f.runtime.journal,
      state: f.store.stateReader,
      environment: f.environment,
      agent: f.runtime.agent,
      tools: f.store.toolReader,
      beforeComplete: async () => ({
        code: 'JOB_EXPORT_FAILED',
        message: 'Missing output',
        retryable: false,
      }),
    });
    await loop.drive(f.task.runId, new AbortController().signal);
    const receipt = await f.store.receipt(`run:${f.task.runId}:terminal`);
    expect(receipt?.events).toContainEqual(
      expect.objectContaining({
        type: 'run.failed',
        payload: expect.objectContaining({ error: expect.objectContaining({ code: 'JOB_EXPORT_FAILED' }) }),
      }),
    );
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('failed');
  } finally {
    await f.close();
  }
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it('keeps the rest of a team running if a stopped Worker is still starting', async () => {
  const starting = gate();
  const f = await runtimeHarness({
    config: {
      ...config,
      teamAsyncCoordinator: true,
      teamAsyncWorkers: true,
      team: {
        concurrency: 2,
        members: [
          { id: 'alpha', parent: 'main', task: 'Start slowly.' },
          { id: 'beta', parent: 'main', task: 'Finish the remaining work.' },
        ],
      },
    },
  });
  const loop = createRunLoop({
    ...f.runtime.deps,
    journal: f.runtime.journal,
    state: f.store.stateReader,
    environment: f.environment,
    agent: f.runtime.agent,
    tools: f.store.toolReader,
    async onWorkerStart({ memberId, signal }) {
      if (memberId !== 'alpha') return;
      starting.release();
      signal!.throwIfAborted();
      await new Promise<never>((_, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    },
  });
  const { runId } = f.task;
  const { route } = await f.environment.load(runId);
  const drive = loop.drive(runId, new AbortController().signal);
  try {
    await Promise.race([
      starting.promise,
      drive.then(() => {
        throw new Error('Run ended before the worker started');
      }),
    ]);
    await expect(
      loop.stopMember(
        { runId, agentSessionId: route.agentSessionId, executionKey: 'stop-alpha' },
        'alpha',
        'Skip alpha',
      ),
    ).resolves.toMatchObject({ status: 'accepted' });
    await drive;
    expect((await f.store.stateReader.team!(runId))?.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'alpha', status: 'stopped' }),
        expect.objectContaining({ id: 'beta', status: 'completed' }),
      ]),
    );
    expect((await f.store.stateReader.run(runId)).status).toBe('completed');
  } finally {
    await loop.stop().catch(() => {});
    await f.close();
  }
});

it('preserves an in-flight model attempt when the Host suspends after the model response arrives', async () => {
  let suspend: () => void = () => {};
  const f = await runtimeHarness({
    gateway: (gateway) => ({
      ...gateway,
      async execute(request, options) {
        const response = await gateway.execute(request, options);
        suspend();
        return response;
      },
    }),
  });
  const { runId, turnId } = f.task;
  const { loop } = f.runtime;
  let stop: Promise<void> | undefined;
  suspend = () => {
    stop = loop.stop();
  };
  try {
    await loop.drive(runId, new AbortController().signal);
    expect(stop).toBeDefined();
    await stop;
    expect((await f.store.stateReader.run(runId)).status).toBe('running');
    expect((await f.store.stateReader.turn(turnId)).status).toBe('running');
    expect((await f.store.stateReader.modelAttempts(turnId)).map(({ status }) => status)).toEqual([
      'requested',
    ]);
    suspend = () => {};
    await f.reopen();
    await f.runtime.loop.drive(runId, new AbortController().signal);
    expect((await f.store.stateReader.run(runId)).status).toBe('completed');
    expect(await f.store.stateReader.modelAttempts(turnId)).toMatchObject([
      { status: 'failed', error: { code: 'response_not_committed', retryable: true } },
      { status: 'responded' },
    ]);
  } finally {
    await f.close();
  }
});

it('reassesses twice-failed Default tools and stops on the third even across Host restart', async () => {
  let stop: Promise<void> | undefined;
  let suspend: () => void = () => {};
  let calls = 0;
  const f = await runtimeHarness({
    config: { ...config, executionPolicy: 'standard' },
    model: (_body, index) => ({
      response: nativeResponse([callItem('counter', '{"delta":"invalid"}', `failure-${index}`)]),
    }),
    gateway: (gateway) => ({
      ...gateway,
      async execute(request, options) {
        const response = await gateway.execute(request, options);
        if (++calls === 3) suspend();
        return response;
      },
    }),
  });
  try {
    const { runId } = f.task;
    suspend = () => {
      stop = f.runtime.loop.stop();
    };
    await f.runtime.loop.drive(runId, new AbortController().signal);
    expect(stop).toBeDefined();
    await stop;
    expect(JSON.stringify(f.fixture.requests[2]?.body.input)).toContain('Reassess the repeated failure');
    await f.reopen();
    await f.runtime.loop.drive(runId, new AbortController().signal);
    await f.reopen();
    expect(await f.store.runDetails(runId)).toMatchObject({
      status: 'failed',
      deliveryOutcome: 'blocked',
      error: { code: 'TOOL_NO_PROGRESS' },
    });
    const events = await f.store.readForRuns([runId], []);
    expect(events.filter((e) => e.type === 'tool.call.settled')).toHaveLength(3);
  } finally {
    await f.close();
  }
});

it('counts a failed fan-out once and lets independent success reset Default retries', async () => {
  const f = await runtimeHarness({
    config: { ...config, executionPolicy: 'standard' },
    model: (_body, index) => ({
      response: nativeResponse(
        index === 5
          ? [textItem('Done')]
          : Array.from({ length: index === 0 ? 3 : 1 }, (_, i) =>
              callItem('counter', index === 2 ? '{"delta":1}' : '{"delta":"bad"}', `batch-${index}-${i}`),
            ),
      ),
    }),
  });
  try {
    await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    expect(await f.store.stateReader.run(f.task.runId)).toMatchObject({
      status: 'completed',
      deliveryOutcome: 'completed',
    });
    expect(JSON.stringify(f.fixture.requests[1]?.body.input)).not.toContain('Reassess the repeated failure');
  } finally {
    await f.close();
  }
});

it.each(['停止', 'Stop now!'])('cancels standard execution on explicit steering %s', async (content) => {
  const f = await runtimeHarness({
    config: { ...config, executionPolicy: 'standard' },
    model: () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }),
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'Approval' };
      },
    },
  });
  try {
    const { runId } = f.task;
    await f.runtime.loop.drive(runId, new AbortController().signal);
    await f.runtime.loop.steer(randomUUID() as CommandId, { type: 'run.steer', runId, content });
    await f.runtime.loop.drain();
    await f.reopen();
    expect((await f.store.stateReader.run(runId)).status).toBe('cancelled');
    expect(f.fixture.requests).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it.each([
  { batches: [4], same: true, prompts: 1, failed: false },
  { batches: [9], same: false, prompts: 1, failed: false },
  { batches: [3, 1], same: true, prompts: 1, failed: false },
  { batches: [8, 1], same: false, prompts: 1, failed: false },
  { batches: [3, 2], same: true, prompts: 1, failed: false },
  { batches: [10], same: false, prompts: 1, failed: false },
  { batches: [3, 1, 1, 1, 1], same: true, prompts: 1, failed: true },
])(
  'handles consecutive tool failures across batches $batches',
  async ({ batches, same, prompts, failed }) => {
    const f = await runtimeHarness({
      model: (_body, index) => ({
        response: nativeResponse(
          index < batches.length
            ? Array.from({ length: batches[index]! }, (_, i) => {
                const callId = `failed-${index}-${i}`;
                return callItem('counter', JSON.stringify({ delta: same ? 'invalid' : callId }), callId);
              })
            : [textItem('Recovered')],
        ),
      }),
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      const turn = await f.store.stateReader.turnResult(f.task.turnId);
      expect(turn).toMatchObject(
        failed ? { status: 'failed', error: { code: 'TOOL_NO_PROGRESS' } } : { status: 'completed' },
      );
      if (prompts)
        expect(JSON.stringify(f.fixture.requests[1]?.body.input)).toContain(
          'Recent tool calls have all failed',
        );
      const surface = await f.store.surfaceReader.read((await f.input()).agentSessionId);
      expect(
        surface.items.filter(
          ({ message }) =>
            message.role === 'user' &&
            JSON.stringify(message.content).includes('Recent tool calls have all failed'),
        ),
      ).toHaveLength(prompts);
    } finally {
      await f.close();
    }
  },
);

it.each([
  { coordinator: 'sync', approval: false },
  { coordinator: 'async', approval: false },
  { coordinator: 'sync', approval: true },
] as const)(
  'keeps the grandchild open after early input to the parent and $coordinator main (approval: $approval)',
  async ({ coordinator, approval }) => {
    const grandchildStarted = gate();
    const finishGrandchild = gate();
    const finishMain = gate();
    let childReleased = false;
    let earlyArchive = false;
    const f = await runtimeHarness({
      config: {
        ...config,
        teamAsyncCoordinator: coordinator === 'async',
        teamMaxDepth: 2,
        team: {
          concurrency: 2,
          members: [
            { id: 'reviewer', parent: 'main', task: 'Review the output.' },
            { id: 'copy', parent: 'reviewer', task: 'GATED_GRANDCHILD' },
          ],
        },
      },
      ...(approval
        ? {
            policy: {
              async evaluate() {
                return { decision: 'ask' as const, reason: 'Confirm the write' };
              },
            },
          }
        : {}),
      async model(body, index) {
        const first = JSON.stringify((body.input as unknown[])[0]);
        if (first.includes('GATED_GRANDCHILD')) {
          grandchildStarted.release();
          await finishGrandchild.promise;
          const hasToolResult = (body.input as { type: string }[]).some(
            ({ type }) => type === 'function_call_output',
          );
          return {
            response: nativeResponse(
              approval && !hasToolResult
                ? [callItem('counter', '{"delta":1}')]
                : [textItem('Copy finished', 'final_answer', `copy-${index}`)],
            ),
          };
        }
        if (!first.includes('Review the output.')) await finishMain.promise;
        return { response: nativeResponse([textItem('Review finished', 'final_answer', `review-${index}`)]) };
      },
    });
    const { runId } = f.task;
    const { journal, loop } = f.runtime;
    const append = journal.append.bind(journal);
    const observeArchive = vi.spyOn(journal, 'append').mockImplementation((key, events, ...rest) => {
      if (!childReleased && events.some(({ type }) => type === 'agent_session.archived')) earlyArchive = true;
      return append(key, events, ...rest);
    });
    const drive = loop.drive(runId, new AbortController().signal);
    const advance = () => Promise.race([loop.wakeTeam(runId), drive]);
    try {
      await Promise.race([
        grandchildStarted.promise,
        drive.then(() => {
          throw new Error('Team already stopped');
        }),
      ]);
      const initial = (await f.store.stateReader.team!(runId))!;
      const reviewer = initial.members.find(({ id }) => id === 'reviewer')!;
      expect(reviewer.status).toBe('waiting');
      const { workspaceId, sessionId } = (await f.environment.load(runId)).route;
      const commandId = randomUUID() as CommandId;
      await journal.append(commandId, [
        journal.event(
          'run.delivery.accepted',
          { kind: 'run', workspaceId, sessionId, runId },
          {
            key: commandId,
            commandId,
            agentSessionId: reviewer.agentSessionId,
            memberId: 'reviewer',
            kind: 'message',
            content: 'Review the heading while the copy is pending.',
          },
        ),
      ]);
      await advance();
      await expect
        .poll(
          async () =>
            (await f.store.stateReader.team!(runId))?.members.find(({ id }) => id === 'reviewer')?.childWait,
        )
        .toEqual({ memberIds: ['copy'], mode: 'all' });
      const root = initial.members.find(({ id }) => id === 'main')!;
      const rootCommand = randomUUID() as CommandId;
      await journal.append(rootCommand, [
        journal.event(
          'run.delivery.accepted',
          { kind: 'run', workspaceId, sessionId, runId },
          {
            key: rootCommand,
            commandId: rootCommand,
            agentSessionId: root.agentSessionId,
            memberId: 'main',
            kind: 'message',
            content: 'Acknowledge this while the review is pending.',
          },
        ),
      ]);
      finishMain.release();
      await advance();
      await expect
        .poll(
          async () =>
            (await f.store.stateReader.team!(runId))?.members.find(({ id }) => id === 'main')?.status,
        )
        .toBe('completed');
      // Give the scheduler a complete pass with the main result committed and the grandchild still gated.
      await advance();
      await advance();
      expect(earlyArchive).toBe(false);
      expect(await f.store.stateReader.run(runId)).toMatchObject({ status: 'running' });
      expect((await f.store.stateReader.ownedAgentSessions(runId)).map(({ status }) => status)).toEqual([
        'open',
        'open',
      ]);

      childReleased = true;
      finishGrandchild.release();
      await drive;
      if (approval) {
        expect(await f.store.stateReader.run(runId)).toMatchObject({
          status: 'paused',
          pauseReason: 'approval',
        });
        const [pending] = await f.store.pendingApprovals(runId);
        const request = pending!.approval!.request;
        await f.reopen();
        expect(await f.store.recoverableRuns()).toEqual([runId]);
        await f.runtime.executor.resolveApproval(
          {
            approvalId: request.approvalId,
            toolCallId: request.toolCallId,
            approved: false,
            decidedAt: f.clock.now(),
            decidedBy: 'test',
            reason: 'Skip the optional write',
          },
          randomUUID() as CommandId,
        );
        await f.runtime.loop.resume(runId, randomUUID() as CommandId);
        await f.runtime.loop.drive(runId, new AbortController().signal);
      }
      await f.reopen();
      expect(await f.store.recoverableRuns()).toEqual([]);
      const finished = (await f.store.stateReader.team!(runId))!;
      expect(finished.inbox.filter((m) => !m.readAt)).toHaveLength(0);
      expect(finished.inbox.filter((m) => m.from === 'reviewer')).toHaveLength(1);
      expect(await f.store.stateReader.run(runId)).toMatchObject({
        status: 'completed',
        activeTurnIds: [],
        blockedTurnIds: [],
      });
      expect((await f.store.stateReader.ownedAgentSessions(runId)).map(({ status }) => status)).toEqual([
        'archived',
        'archived',
      ]);
      expect((await f.store.stateReader.team!(runId))?.members.map(({ status }) => status)).toEqual([
        'completed',
        'completed',
        'completed',
      ]);
    } finally {
      finishMain.release();
      finishGrandchild.release();
      await Promise.allSettled([drive]);
      observeArchive.mockRestore();
      await f.close();
    }
  },
  25_000,
);

it('cancels concurrent team Turns and archives each worker stream without starting its waiting parent', async () => {
  const entered = gate();
  const blocked = gate();
  const f = await runtimeHarness({
    config: {
      ...config,
      team: {
        concurrency: 2,
        members: [
          { id: 'lead', parent: 'main', task: 'Review the two results' },
          { id: 'left', parent: 'lead', task: 'Left task' },
          { id: 'right', parent: 'lead', task: 'Right task' },
        ],
      },
    },
    async model(_request, index) {
      if (index === 1) entered.release();
      await blocked.promise;
      return { response: nativeResponse() };
    },
  });
  const runId = f.task.runId;
  const drive = f.runtime.loop.drive(runId, new AbortController().signal);
  const reached = Promise.race([
    entered.promise,
    drive.then(() => {
      throw new Error('Team stopped before both workers entered');
    }),
  ]);
  try {
    await reached;
    await f.runtime.loop.cancel(runId, randomUUID() as CommandId, 'cancel both workers');
    expect(await f.store.stateReader.run(runId)).toMatchObject({
      status: 'cancelled',
      activeTurnIds: [],
      reservedTokens: 0,
    });
    expect(f.fixture.requests).toHaveLength(2);
    const team = await f.store.stateReader.team!(runId);
    expect(team?.members.map(({ id, status, turnId }) => [id, status, Boolean(turnId)])).toEqual([
      ['main', 'interrupted', true],
      ['lead', 'interrupted', false],
      ['left', 'interrupted', true],
      ['right', 'interrupted', true],
    ]);
    expect((await f.store.stateReader.ownedAgentSessions(runId)).map(({ status }) => status)).toEqual([
      'archived',
      'archived',
      'archived',
    ]);
  } finally {
    blocked.release();
    await Promise.allSettled([drive]);
    await f.close();
  }
});

it('waits for a competing team model reservation and reuses its uncharged tokens', async () => {
  const firstResponse = gate();
  const waitingForBudget = gate();
  const f = await runtimeHarness({
    config: {
      ...config,
      limits: { ...config.limits, maxTotalTokens: 185 },
      team: {
        concurrency: 2,
        members: [
          { id: 'left', parent: 'main', task: 'Left task' },
          { id: 'right', parent: 'main', task: 'Right task' },
        ],
      },
    },
    clock: {
      now: () => new Date().toISOString(),
      async delay(ms, signal) {
        waitingForBudget.release();
        await new Promise<void>((resolve) => setTimeout(resolve, ms));
        signal.throwIfAborted();
      },
    },
    async model(_request, index) {
      if (!index) await firstResponse.promise;
      return { response: nativeResponse() };
    },
  });
  const runId = f.task.runId;
  const drive = f.runtime.loop.drive(runId, new AbortController().signal);
  try {
    await Promise.race([
      waitingForBudget.promise,
      drive.then(() => {
        throw new Error('Team stopped before the competing reservation');
      }),
    ]);
    expect(await f.store.stateReader.run(runId)).toMatchObject({ modelAttempts: 1, reservedTokens: 120 });
    firstResponse.release();
    await drive;
    expect(await f.store.stateReader.run(runId)).toMatchObject({
      status: 'completed',
      modelAttempts: 3,
      reservedTokens: 0,
      chargedUsage: { inputTokens: 60, outputTokens: 30 },
    });
  } finally {
    firstResponse.release();
    await Promise.allSettled([drive]);
    await f.close();
  }
});

it('converges an immediate cancellation that commits before a previously scheduled Run start', async () => {
  const entered = gate(),
    blocked = gate();
  const f = await runtimeHarness();
  const loop = createRunLoop({
    ...f.runtime.deps,
    state: f.store.stateReader,
    environment: f.environment,
    agent: f.runtime.agent,
    tools: f.store.toolReader,
    journal: {
      ...f.runtime.journal,
      async append(...args) {
        if (args[0] === `run:${f.task.runId}:start`) {
          entered.release();
          await blocked.promise;
        }
        return f.runtime.journal.append(...args);
      },
    },
  });
  const drive = loop.drive(f.task.runId, new AbortController().signal);
  let work: Promise<void> | undefined;
  try {
    await entered.promise;
    ({ work } = await loop.requestCancel(f.task.runId, randomUUID() as CommandId, 'immediate cancel'));
    blocked.release();
    await Promise.all([work, drive]);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('cancelled');
    expect((await f.store.stateReader.turn(f.task.turnId)).status).toBe('interrupted');
    expect(f.fixture.requests).toHaveLength(0);
  } finally {
    blocked.release();
    await Promise.allSettled([drive, ...(work ? [work] : [])]);
    await f.close();
  }
});

it('returns tracked cancellation work before a blocked driver finishes and converges concurrent cancellation commands', async () => {
  const entered = gate(),
    blocked = gate();
  const f = await runtimeHarness({
    model: () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }),
    policy: {
      async evaluate() {
        entered.release();
        await blocked.promise;
        return { decision: 'ask', reason: 'audit' };
      },
    },
  });
  let drive: Promise<void> | undefined;
  try {
    drive = f.runtime.loop.drive(f.task.runId, new AbortController().signal);
    await entered.promise;
    const commandId = randomUUID() as CommandId;
    const requests = await Promise.all([
      f.runtime.loop.requestCancel(f.task.runId, commandId, 'audit'),
      f.runtime.loop.requestCancel(f.task.runId, randomUUID() as CommandId, 'other cancellation'),
      f.runtime.loop.requestCancel(f.task.runId, commandId, 'audit'),
    ]);
    let settled = false;
    void requests[0]!.work.then(() => {
      settled = true;
    });
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('cancelling');
    expect(await f.store.recoverableRuns()).toEqual([f.task.runId]);
    expect(settled).toBe(false);
    blocked.release();
    await Promise.all(requests.map((request) => request.work));
    await drive;
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('cancelled');
    expect(await f.store.recoverableRuns()).toEqual([]);
    const facts = await f.store.readForRuns([f.task.runId], []);
    expect(facts.filter((event) => event.type === 'run.cancel_requested')).toHaveLength(1);
    expect(facts.filter((event) => event.type === 'run.cancelled')).toHaveLength(1);
    const head = await f.store.head();
    const timeline = await f.store.readRunTimeline(f.task.runId, eventPositionCodec.parse('0'), head, 32);
    expect(timeline.map(({ type }) => type)).toEqual(['run.started', 'run.cancelled']);
    await f.runtime.loop.cancel(f.task.runId, commandId, 'audit');
    expect(await f.store.head()).toBe(head);
  } finally {
    blocked.release();
    await drive;
    await f.close();
  }
});

it('converges cancellation that commits after the driver reads completion but before its terminal append', async () => {
  const entered = gate(),
    blocked = gate();
  const f = await runtimeHarness();
  let holdTerminal = true;
  const loop = createRunLoop({
    ...f.runtime.deps,
    state: f.store.stateReader,
    environment: f.environment,
    agent: f.runtime.agent,
    tools: f.store.toolReader,
    journal: {
      ...f.runtime.journal,
      async append(...args) {
        if (args[0] === `run:${f.task.runId}:terminal` && holdTerminal) {
          holdTerminal = false;
          entered.release();
          await blocked.promise;
        }
        return f.runtime.journal.append(...args);
      },
    },
  });
  const drive = loop.drive(f.task.runId, new AbortController().signal);
  let work: Promise<void> | undefined;
  try {
    await entered.promise;
    ({ work } = await loop.requestCancel(
      f.task.runId,
      randomUUID() as CommandId,
      'cancel at terminal boundary',
    ));
    blocked.release();
    await work;
    await drive;
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('cancelled');
    expect((await f.store.stateReader.turn(f.task.turnId)).status).toBe('completed');
    const events = await f.store.readForRuns([f.task.runId], []);
    expect(
      events.filter((event) => ['run.completed', 'run.cancelled', 'run.failed'].includes(event.type)),
    ).toHaveLength(1);
  } finally {
    blocked.release();
    await Promise.allSettled([drive, ...(work ? [work] : [])]);
    await f.close();
  }
});

it('preserves a completed terminal Run when a stale cancel append loses the race', async () => {
  const entered = gate(),
    blocked = gate();
  const f = await runtimeHarness({ model: () => ({ response: nativeResponse(), delayMs: 50 }) });
  const commandId = randomUUID() as CommandId;
  const loop = createRunLoop({
    ...f.runtime.deps,
    state: f.store.stateReader,
    environment: f.environment,
    agent: f.runtime.agent,
    tools: f.store.toolReader,
    journal: {
      ...f.runtime.journal,
      async append(...args) {
        if (args[0] === commandId) {
          entered.release();
          await blocked.promise;
        }
        return f.runtime.journal.append(...args);
      },
    },
  });
  const drive = loop.drive(f.task.runId, new AbortController().signal);
  const cancel = loop.cancel(f.task.runId, commandId, 'late cancel');
  try {
    await entered.promise;
    await drive;
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
    blocked.release();
    await cancel;
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
  } finally {
    blocked.release();
    await Promise.allSettled([drive, cancel]);
    await f.close();
  }
});

it('keeps background driver failure observable through requestCancel work and drain', async () => {
  const f = await runtimeHarness();
  const entered = gate(),
    blocked = gate();
  const failure = new Error('audit driver failure');
  const loop = createRunLoop({
    ...f.runtime.deps,
    journal: f.runtime.journal,
    state: f.store.stateReader,
    environment: f.environment,
    tools: f.store.toolReader,
    agent: {
      async execute() {
        throw failure;
      },
      async resume() {
        entered.release();
        await blocked.promise;
        throw failure;
      },
    },
  });
  try {
    const { work } = await loop.requestCancel(f.task.runId, randomUUID() as CommandId, 'audit');
    await entered.promise;
    const drained = loop.drain();
    const checkedWork = expect(work).rejects.toBe(failure);
    const checkedDrain = expect(drained).rejects.toBe(failure);
    blocked.release();
    await Promise.all([checkedWork, checkedDrain]);
  } finally {
    blocked.release();
    await f.close();
  }
});

it('starts recovery for a second Run while the first driver remains pending', async () => {
  const f = await runtimeHarness();
  const blocked = gate();
  let secondCompleted = false;
  let work: Promise<void> | undefined;
  try {
    const { route } = await f.environment.load(f.task.runId);
    const { sessionId } = (await f.runtime.handler.handle(randomUUID() as CommandId, {
      type: 'session.create',
      workspaceId: route.workspaceId,
      title: 'second recovery',
    })) as { sessionId: SessionId };
    const second = await f.runtime.loop.submit({
      commandId: randomUUID() as CommandId,
      workspaceId: route.workspaceId,
      sessionId,
      content: [{ type: 'text', text: 'second' }],
      config,
    });
    const controller = new AbortController();
    work = recoverRuntime({
      reader: f.store,
      state: f.store.stateReader,
      tools: f.store.toolReader,
      executor: f.runtime.executor,
      clock: f.clock,
      hash,
      signal: controller.signal,
      loop: {
        resume: f.runtime.loop.resume,
        async drive(runId, signal) {
          expect(signal).toBe(controller.signal);
          if (runId === f.task.runId) await blocked.promise;
          await f.runtime.loop.drive(runId, signal);
          if (runId === second.runId) secondCompleted = true;
        },
      },
    });
    await expect.poll(() => secondCompleted, { timeout: 3000 }).toBe(true);
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('created');
    expect((await f.store.stateReader.run(second.runId)).status).toBe('completed');
    blocked.release();
    await work;
    expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
    const head = await f.store.head();
    await recoverRuntime({
      reader: f.store,
      state: f.store.stateReader,
      tools: f.store.toolReader,
      executor: f.runtime.executor,
      clock: f.clock,
      hash,
      loop: f.runtime.loop,
    });
    expect(await f.store.head()).toBe(head);
  } finally {
    blocked.release();
    if (work) await work;
    await f.close();
  }
});

it('stops local recovery after abort without aborting a persistent Run tool', async () => {
  const entered = gate();
  const finished = gate();
  let toolAborted = false,
    drives = 0;
  const definition: ToolBinding['definition'] = {
    name: 'audit-signal',
    version: '1',
    description: 'signal audit',
    inputSchema: { type: 'object' },
    source: { kind: 'builtin' },
    effects: 'idempotent_write',
    supportsIdempotencyKey: true,
    supportsReconcile: false,
    concurrency: 'parallel',
    timeoutMs: 5000,
  };
  const f = await toolHarness({
    bindings: [
      {
        definition,
        handler: {
          async invoke(_value, context) {
            entered.release();
            context.signal.addEventListener(
              'abort',
              () => {
                toolAborted = true;
              },
              { once: true },
            );
            await finished.promise;
            return { effect: 'none', outcome: { status: 'success', content: [] } };
          },
        },
      },
    ],
    calls: [{ name: 'audit-signal', args: '{}' }],
    logger: { info() {}, error() {} },
  });
  const controller = new AbortController();
  const work = recoverRuntime({
    reader: f.store,
    state: f.store.stateReader,
    tools: f.store.toolReader,
    clock: f.clock,
    hash,
    signal: controller.signal,
    executor: {
      executeBatch: f.executor.executeBatch,
      async recover(input) {
        expect(input.signal.aborted).toBe(false);
        return f.executor.recover(input);
      },
    },
    loop: {
      async drive() {
        drives++;
      },
      async resume() {
        throw new Error('unexpected resume');
      },
    },
  });
  try {
    await entered.promise;
    controller.abort();
    expect(toolAborted).toBe(false);
    finished.release();
    await work;
    expect(toolAborted).toBe(false);
    expect(drives).toBe(0);
    expect((await f.store.toolReader.read(f.toolCalls[0]!.id)).result?.outcome.status).toBe('success');
  } finally {
    controller.abort();
    finished.release();
    await work;
    await f.close();
  }
});

for (const code of ['RUN_BUDGET_EXCEEDED', 'CONTEXT_BUDGET_EXCEEDED'])
  it(`routes ${code} to the appropriate Turn result without invoking the gateway`, async () => {
    const f = await runtimeHarness();
    try {
      const agent = createAgentLoop({
        logger: { info() {}, error() {} },
        environment: f.environment,
        state: f.store.stateReader,
        surface: f.store.surfaceReader,
        journal: f.runtime.journal,
        clock: f.clock,
        composer: {
          ...f.runtime.composer,
          async assemble() {
            throw new RuntimeError(code, 'controlled budget shortage');
          },
        },
        gateway: f.fixture.gateway,
        executor: f.runtime.executor,
        registry: f.registry,
        hash,
        id: randomUUID,
      });
      const loop = createRunLoop({
        ...f.runtime.deps,
        journal: f.runtime.journal,
        state: f.store.stateReader,
        environment: f.environment,
        agent,
        tools: f.store.toolReader,
      });
      await loop.drive(f.task.runId, new AbortController().signal);
      expect(await f.store.stateReader.turnResult(f.task.turnId)).toMatchObject(
        code === 'RUN_BUDGET_EXCEEDED'
          ? { status: 'interrupted', reason: 'limit' }
          : { status: 'failed', error: { code } },
      );
      expect(f.fixture.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

it.each([false, true])(
  'continues a truncated response with complete calls (streaming: %s)',
  async (stream) => {
    const f = await runtimeHarness({
      config: { ...config, streamText: stream },
      model: (_body, index) => {
        const response =
          index === 0
            ? nativeResponse(
                [
                  { ...callItem('counter', '{"delta":90}', 'partial'), status: 'in_progress' },
                  callItem('counter', '{"delta":1}', 'complete'),
                ],
                { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
              )
            : nativeResponse([textItem('Recovered')]);
        return stream ? { sse: true, text: sseResponse(response) } : { response };
      },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      const run = await f.store.runDetails(f.task.runId);
      expect(run).toMatchObject({ status: 'completed', toolCallsStarted: 1 });
      expect(run.tools).toMatchObject([
        {
          status: 'settled',
          call: { providerCallId: 'complete' },
          result: { outcome: { status: 'success' } },
        },
      ]);
      expect(f.fixture.requests).toHaveLength(2);
      const replay = JSON.stringify(f.fixture.requests[1]?.body);
      expect(replay).not.toContain('partial');
      expect(replay.match(/function_call_output/g)).toHaveLength(1);
      const effects = await readFile(path.join(f.root, 'counter/effects.jsonl'), 'utf8');
      expect(effects.trim().split('\n')).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

it('finishes recovery initialization before a recovered tool settles and aborts that tool on Run cancellation', async () => {
  const f = await runtimeHarness({
    model: () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }),
    config: { ...config, limits: { ...config.limits, toolTimeoutMs: 30000 } },
    policy: {
      async evaluate() {
        return { decision: 'ask', reason: 'Approval' };
      },
    },
  });
  const stop = new AbortController();
  let drive: Promise<void> | undefined;
  try {
    await f.runtime.loop.drive(f.task.runId, stop.signal);
    const pending = (await f.store.toolReader.pending(f.task.turnId))[0]!;
    await f.runtime.executor.resolveApproval(
      {
        approvalId: pending.approval!.request.approvalId,
        toolCallId: pending.call.id,
        decidedAt: f.clock.now(),
        decidedBy: 'test',
        approved: true,
        reason: 'Approved',
      },
      randomUUID() as CommandId,
    );
    await f.reopen();
    const registry = new Registry();
    const holdDir = path.join(f.root, 'counter-hold');
    const holdCounter = createCounterTool(holdDir, { holdAfterApply: true });
    registry.register(holdCounter.definition, holdCounter.handler);
    const executor = createToolExecutor({
      logger: { info() {}, error() {} },
      registry,
      reader: f.store.toolReader,
      artifactReader: f.store.artifactStore,
      state: f.store.stateReader,
      environment: f.environment,
      journal: f.runtime.journal,
      policy: {
        async evaluate() {
          return { decision: 'allow' };
        },
      },
      clock: f.clock,
      hash,
      id: randomUUID,
      epoch: f.store.epoch,
      instanceId: 'hold-audit',
    });
    const agent = createAgentLoop({
      logger: { info() {}, error() {} },
      environment: f.environment,
      state: f.store.stateReader,
      surface: f.store.surfaceReader,
      journal: f.runtime.journal,
      clock: f.clock,
      composer: f.runtime.composer,
      gateway: f.fixture.gateway,
      executor,
      registry,
      hash,
      id: randomUUID,
    });
    const loop = createRunLoop({
      ...f.runtime.deps,
      journal: f.runtime.journal,
      state: f.store.stateReader,
      environment: f.environment,
      agent,
      tools: f.store.toolReader,
    });
    await recoverRuntime(
      {
        reader: f.store,
        state: f.store.stateReader,
        tools: f.store.toolReader,
        executor,
        clock: f.clock,
        hash,
        loop,
      },
      (runId, prepare) => {
        drive = loop.drive(runId, stop.signal, prepare);
      },
    );
    expect(drive).toBeDefined();
    const ledger = path.join(holdDir, 'effects.jsonl');
    await expect
      .poll(
        () =>
          stat(ledger).then(
            () => true,
            () => false,
          ),
        { timeout: 3000 },
      )
      .toBe(true);
    const startedAt = Date.now();
    const { work } = await loop.requestCancel(f.task.runId, randomUUID() as CommandId, 'cancel live tool');
    await Promise.all([work, drive]);
    expect(Date.now() - startedAt).toBeLessThan(3000);
    const state = await f.store.stateReader.run(f.task.runId);
    expect(state.status).toBe('cancelled');
    expect(state.unresolvedCallIds).toHaveLength(1);
    expect((await f.store.stateReader.turn(f.task.turnId)).status).toBe('interrupted');
  } finally {
    stop.abort();
    await drive?.catch(() => undefined);
    await f.close();
  }
}, 10000);

describe('Durable model and tool execution', () => {
  it('commits model.requested before a real SDK POST and completes one Turn and Run exactly once', async () => {
    let observed = false;
    let readPending: () => Promise<boolean> = async () => false;
    const f = await runtimeHarness({
      model: async () => {
        observed = await readPending();
        return { response: nativeResponse() };
      },
    });
    try {
      readPending = async () =>
        (await f.store.stateReader.modelAttempts(f.task.turnId)).some(
          (attempt) => attempt.status === 'requested',
        );
      await Promise.all([
        f.runtime.loop.drive(f.task.runId, new AbortController().signal),
        f.runtime.loop.drive(f.task.runId, new AbortController().signal),
      ]);
      expect(observed).toBe(true);
      expect(f.fixture.requests).toHaveLength(1);
      expect(await f.store.stateReader.run(f.task.runId)).toMatchObject({
        status: 'completed',
        modelAttempts: 1,
        stepsStarted: 1,
        reservedTokens: 0,
        chargedUsage: { inputTokens: 20, outputTokens: 10 },
      });
      const facts = await f.store.readGlobal(
        '0' as import('@saturn-universe/core').EventPosition,
        await f.store.head(),
        1000,
      );
      expect(facts.findIndex((e) => e.type === 'model.requested')).toBeLessThan(
        facts.findIndex((e) => e.type === 'model.responded'),
      );
      const head = await f.store.head();
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(await f.store.head()).toBe(head);
    } finally {
      await f.close();
    }
  });

  it('records direct execution causation and preserves it across projection rebuild', async () => {
    const f = await runtimeHarness({
      model: (_body, index) => ({
        response: nativeResponse(index === 0 ? [callItem('counter', '{"delta":1}')] : [textItem()]),
      }),
      policy: {
        async evaluate() {
          return { decision: 'ask', reason: 'approve' };
        },
      },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      const firstCall = (await f.store.toolReader.pending(f.task.turnId))[0]!;
      await f.runtime.executor.resolveApproval(
        {
          approvalId: firstCall.approval!.request.approvalId,
          toolCallId: firstCall.call.id,
          approved: true,
          decidedBy: 'test',
          decidedAt: f.clock.now(),
          reason: 'approved',
        },
        randomUUID() as CommandId,
      );
      await f.runtime.loop.resume(f.task.runId, randomUUID() as CommandId);
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      const read = async () =>
        await f.store.readGlobal(
          '0' as import('@saturn-universe/core').EventPosition,
          await f.store.head(),
          1000,
        );
      const facts = await read();
      const one = (type: string, predicate: (event: { type: string }) => boolean = () => true) =>
        facts.find((event) => event.type === type && predicate(event))!;
      const runCreated = one('run.created');
      const turnQueued = one('turn.queued');
      const runStarted = one('run.started');
      const turnStarted = one('turn.started');
      expect(runStarted.metadata.causationId).toBe(runCreated.id);
      expect(turnStarted.metadata.causationId).toBe(turnQueued.id);
      const user = one('message.user.added');
      const requests = facts.filter((event) => event.type === 'model.requested');
      const responses = facts.filter((event) => event.type === 'model.responded');
      expect(requests).toHaveLength(2);
      expect(requests[0]!.metadata.causationId).toBe(user.id);
      expect(responses[0]!.metadata.causationId).toBe(requests[0]!.id);
      expect(one('message.assistant.added').metadata.causationId).toBe(responses[0]!.id);
      const requested = one('tool.call.requested');
      const approvalRequested = one('tool.approval.requested');
      const approvalResolved = one('tool.approval.resolved');
      const started = one('tool.call.started');
      const completed = one('tool.call.completed');
      const settled = one('tool.call.settled');
      expect(requested.metadata.causationId).toBe(one('message.assistant.added').id);
      expect(approvalRequested.metadata.causationId).toBe(requested.id);
      expect(one('turn.paused').metadata.causationId).toBe(approvalRequested.id);
      expect(one('run.paused').metadata.causationId).toBe(one('turn.paused').id);
      expect(approvalResolved.metadata.causationId).toBe(approvalRequested.id);
      expect(started.metadata.causationId).toBe(approvalResolved.id);
      expect(completed.metadata.causationId).toBe(started.id);
      expect(settled.metadata.causationId).toBe(completed.id);
      expect(requests[1]!.metadata.causationId).toBe(settled.id);
      expect(responses[1]!.metadata.causationId).toBe(requests[1]!.id);
      expect(one('run.completed').metadata.causationId).toBe(one('turn.completed').id);
      const execution = facts.filter((event) => 'runId' in event.scope && event.scope.runId === f.task.runId);
      const correlations = new Set(execution.map((event) => event.metadata.correlationId));
      expect(correlations.size).toBe(1);
      const positions = new Map(facts.map((event) => [event.id, BigInt(event.position)]));
      for (const event of execution)
        if (event.metadata.causationId)
          expect(positions.get(event.metadata.causationId)!).toBeLessThan(positions.get(event.id)!);
      const before = execution.map((event) => [
        event.id,
        event.metadata.causationId,
        event.metadata.correlationId,
      ]);
      await f.store.rebuild();
      const rebuilt = await read();
      expect(
        rebuilt
          .filter((event) => execution.some((item) => item.id === event.id))
          .map((event) => [event.id, event.metadata.causationId, event.metadata.correlationId]),
      ).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it('rebuilds context_overflow only at a safe historical boundary and records the new epoch/reset', async () => {
    const f = await runtimeHarness({
      model: (_body, index) =>
        index === 1
          ? { status: 400, text: '{"error":{"code":"context_length_exceeded"}}' }
          : { response: nativeResponse() },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      const second = await f.submit();
      await f.runtime.loop.drive(second.runId, new AbortController().signal);
      const attempts = await f.store.stateReader.modelAttempts(second.turnId);
      expect(attempts.map((attempt) => attempt.status)).toEqual(['failed', 'responded']);
      expect(attempts[1]!.request.responses.decision).toMatchObject({
        kind: 'reset',
        reason: 'history_trimmed',
      });
      expect(attempts[1]!.request.responses.epochId).not.toBe(attempts[0]!.request.responses.epochId);
      expect(f.fixture.requests[2]!.body.input).toHaveLength(1);
      expect(attempts[1]!.request.context.selectedMessageIds).toHaveLength(1);
      expect(attempts[1]!.request.responses).not.toHaveProperty('fullInput');
      expect((await f.store.stateReader.run(second.runId)).status).toBe('completed');
    } finally {
      await f.close();
    }
  });

  it('does not retry a context overflow when the effective provider input cannot change', async () => {
    const f = await runtimeHarness({
      model: () => ({ status: 400, text: '{"error":{"code":"context_length_exceeded"}}' }),
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(f.fixture.requests).toHaveLength(1);
      expect(await f.store.stateReader.turnResult(f.task.turnId)).toMatchObject({
        status: 'failed',
        error: { code: 'context_overflow', message: expect.stringContaining('no safe prefix') },
      });
    } finally {
      await f.close();
    }
  });

  it('summarizes earlier constraints before trimming after a first-request provider overflow', async () => {
    const constraint = 'NEVER overwrite manual workspace edits.';
    const earlierDetail = `${constraint} ${'Earlier fixture details. '.repeat(180)}`;
    const recentDetail = 'RECENT_RAW_RESPONSE';
    const f = await runtimeHarness({
      config: {
        ...config,
        retry: { ...config.retry, baseDelayMs: 1, maxDelayMs: 2 },
        compaction: { minPrefixChars: 1, minRecentSteps: 2, tailWindowRatio: 0 },
      },
      tokenCounter: {
        async estimate({ responses }) {
          const wire = JSON.stringify(responses.fullInput);
          const inputTokens =
            wire.includes(COMPACTION_SUMMARY_MARKER) && wire.includes(recentDetail) ? 30_000 : 20;
          return { inputTokens, accuracy: 'conservative_estimate' };
        },
      },
      model: (body, index) => {
        if (JSON.stringify(body).includes('You are compacting earlier conversation history'))
          return {
            response: nativeResponse([
              textItem(
                JSON.stringify({
                  sections: [
                    { source: 1, summary: `User constraint to retain: ${constraint}` },
                    { source: 2, summary: 'Earlier task request.' },
                  ],
                }),
              ),
            ]),
          };
        if (index === 3) return { status: 400, text: '{"error":{"code":"context_length_exceeded"}}' };
        const text =
          [earlierDetail, 'Earlier progress.', recentDetail][index] ?? 'Completed after compaction.';
        return { response: nativeResponse([textItem(text)]) };
      },
    });
    try {
      const signal = new AbortController().signal;
      await f.runtime.loop.drive(f.task.runId, signal);
      for (let i = 0; i < 2; i++) {
        const earlier = await f.submit();
        await f.runtime.loop.drive(earlier.runId, signal);
      }
      const overflowed = await f.submit();
      await f.runtime.loop.drive(overflowed.runId, signal);
      expect((await f.store.stateReader.run(overflowed.runId)).status).toBe('completed');
      const attempts = await f.store.stateReader.modelAttempts(overflowed.turnId);
      expect(attempts.map(({ status }) => status)).toEqual(['failed', 'responded']);
      expect(f.fixture.requests).toHaveLength(6);
      expect(JSON.stringify(f.fixture.requests[4]!.body.input)).toContain(constraint);
      const retried = JSON.stringify(f.fixture.requests[5]!.body.input);
      expect(retried).toContain(COMPACTION_SUMMARY_MARKER);
      expect(retried).toContain(constraint);
      expect(retried).not.toContain(recentDetail);
      expect(attempts[1]!.request.responses.fullInputDigest).not.toBe(
        attempts[0]!.request.responses.fullInputDigest,
      );
    } finally {
      await f.close();
    }
  });

  it('records a hard context limit with the usable input budget before invoking the provider', async () => {
    const required = 2_000_000;
    const f = await runtimeHarness({
      tokenCounter: { estimate: async () => ({ inputTokens: required, accuracy: 'conservative_estimate' }) },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(f.fixture.requests).toHaveLength(0);
      const { capabilities } = await f.fixture.gateway.describe(config.model);
      const failed = (await f.store.readForRuns([f.task.runId], [])).find(
        (event) => event.type === 'run.failed',
      );
      expect(failed?.payload.error).toMatchObject({
        code: 'CONTEXT_BUDGET_EXCEEDED',
        budget: {
          resource: 'context',
          max: capabilities.contextWindow - 100 - 64,
          required,
        },
      });
      expect(failed?.payload.error).not.toHaveProperty('checkpoint');
    } finally {
      await f.close();
    }
  });

  it('refuses implicit reset after tool continuation has started', async () => {
    const f = await runtimeHarness({
      model: (_body, index) =>
        index === 0
          ? { response: nativeResponse([reasoningItem(), callItem('counter', '{"delta":1}')]) }
          : { status: 400, text: '{"error":{"code":"context_length_exceeded"}}' },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(f.fixture.requests).toHaveLength(2);
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('failed');
      expect(
        (await f.store.stateReader.modelAttempts(f.task.turnId)).every(
          (attempt) => attempt.request.responses.decision.kind !== 'reset',
        ),
      ).toBe(true);
    } finally {
      await f.close();
    }
  });

  it('handles two approval groups in the same Turn with distinct durable pause commands', async () => {
    const f = await runtimeHarness({
      model: (_body, index) => ({
        response: nativeResponse(
          index < 2 ? [callItem('counter', '{"delta":1}', `call_group_${index}`)] : [textItem()],
        ),
      }),
      policy: {
        async evaluate() {
          return { decision: 'ask', reason: 'approve' };
        },
      },
    });
    try {
      for (let group = 0; group < 2; group++) {
        await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
        expect((await f.store.stateReader.run(f.task.runId)).status).toBe('paused');
        const call = (await f.store.toolReader.pending(f.task.turnId))[0]!;
        await f.runtime.executor.resolveApproval(
          {
            approvalId: call.approval!.request.approvalId,
            toolCallId: call.call.id,
            approved: true,
            decidedBy: 'test',
            decidedAt: f.clock.now(),
            reason: 'approved',
          },
          randomUUID() as CommandId,
        );
        await f.runtime.loop.resume(f.task.runId, randomUUID() as CommandId);
      }
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
      expect(f.fixture.requests).toHaveLength(3);
      const ledger = (await readFile(path.join(f.root, 'counter/effects.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { executionKey: string });
      expect(new Set(ledger.map((record) => record.executionKey)).size).toBe(2);
    } finally {
      await f.close();
    }
  });

  it('archives run-owned Agent Sessions at the terminal Run boundary while retaining the main Session', async () => {
    const f = await runtimeHarness();
    try {
      const { route } = await f.environment.load(f.task.runId);
      const agentId = randomUUID() as import('@saturn-universe/core').AgentId;
      const agentSessionId = randomUUID() as import('@saturn-universe/core').AgentSessionId;
      await f.runtime.journal.append('attach-worker', [
        f.runtime.journal.event(
          'agent.created',
          { kind: 'workspace', workspaceId: route.workspaceId },
          {
            agent: {
              id: agentId,
              workspaceId: route.workspaceId,
              role: 'worker',
              defaultScope: 'run',
              modeRef: 'm2',
              createdAt: f.clock.now(),
            },
          },
        ),
        f.runtime.journal.event(
          'agent_session.created',
          { ...route, agentId, agentSessionId },
          {
            agentSession: {
              id: agentSessionId,
              workspaceId: route.workspaceId,
              agentId,
              owner: { scope: 'run', sessionId: route.sessionId, runId: route.runId },
              status: 'open',
              createdAt: f.clock.now(),
            },
          },
        ),
        f.runtime.journal.event(
          'run.agent.attached',
          { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
          { membership: { runId: route.runId, agentSessionId, agentId, role: 'worker', config } },
        ),
      ]);
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      const snapshot = await f.store.snapshot();
      expect(snapshot.state.agentSessions[agentSessionId]!.status).toBe('archived');
      expect(snapshot.state.agentSessions[route.agentSessionId]!.status).toBe('open');
    } finally {
      await f.close();
    }
  });

  it('cancels cleanly when approval preflight returns after the cancellation fact', async () => {
    let entered: () => void = () => {};
    let release: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await runtimeHarness({
      model: () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }),
      policy: {
        async evaluate() {
          entered();
          await gate;
          return { decision: 'ask', reason: 'Approve' };
        },
      },
    });
    try {
      const drive = f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      await waiting;
      const cancel = f.runtime.loop.cancel(
        f.task.runId,
        randomUUID() as CommandId,
        'Cancel during preflight',
      );
      while ((await f.store.stateReader.run(f.task.runId)).status !== 'cancelling')
        await new Promise((resolve) => setTimeout(resolve, 1));
      release();
      await cancel;
      await drive;
      expect(await f.store.stateReader.run(f.task.runId)).toMatchObject({
        status: 'cancelled',
        toolCallsStarted: 0,
      });
      expect(await f.store.toolReader.pending(f.task.turnId)).toHaveLength(0);
    } finally {
      release();
      await f.close();
    }
  });

  it('graceful stop preserves an active model turn for recovery', async () => {
    const f = await runtimeHarness({ model: () => ({ response: nativeResponse(), delayMs: 100 }) });
    try {
      const drive = f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      while (!f.fixture.requests.length) await new Promise((resolve) => setTimeout(resolve, 1));
      await f.runtime.loop.stop();
      await drive;
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('running');
      expect((await f.store.surfaceReader.read((await f.input()).agentSessionId)).items).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it('runs a tool/model cycle with ordered native replay and retains the main Session across Runs', async () => {
    const f = await runtimeHarness({
      model: (_body, index) => ({
        response: nativeResponse(
          index === 0 ? [reasoningItem(), callItem('counter', '{"delta":2}')] : [textItem()],
        ),
      }),
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(await f.store.stateReader.run(f.task.runId)).toMatchObject({
        status: 'completed',
        modelAttempts: 2,
        toolCallsStarted: 1,
        stepsStarted: 3,
      });
      const input = f.fixture.requests[1]!.body.input as {
        type: string;
        call_id?: string;
        encrypted_content?: string;
      }[];
      expect(input.map((item) => item.type)).toEqual([
        'message',
        'reasoning',
        'function_call',
        'function_call_output',
      ]);
      expect(input[1]!.encrypted_content).toBe('opaque-encrypted-state');
      expect(input[2]!.call_id).toBe(input[3]!.call_id);
      expect(
        (await readFile(path.join(f.root, 'counter/effects.jsonl'), 'utf8')).trim().split('\n'),
      ).toHaveLength(1);
      const main = (await f.input()).agentSessionId;
      const second = await f.submit();
      await f.runtime.loop.drive(second.runId, new AbortController().signal);
      expect((await f.input(second.runId, second.turnId)).agentSessionId).toBe(main);
      expect((await f.store.snapshot()).state.agentSessions[main]!.status).toBe('open');
    } finally {
      await f.close();
    }
  });

  it('pauses an approval, reopens SQLite, resumes the same Turn and sends the paired result only once', async () => {
    const f = await runtimeHarness({
      model: (_body, index) => ({
        response: nativeResponse(index === 0 ? [callItem('counter', '{"delta":1}')] : [textItem()]),
      }),
      policy: {
        async evaluate() {
          return { decision: 'ask', reason: 'Approve local write' };
        },
      },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('paused');
      const call = (await f.store.toolReader.pending(f.task.turnId))[0]!;
      const approval = call.approval!.request;
      await f.reopen();
      expect(await f.store.recoverableRuns()).toEqual([f.task.runId]);
      expect((await f.store.runDependencies([])).configs).toHaveLength(1);
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(f.fixture.requests).toHaveLength(1);
      await f.runtime.executor.resolveApproval(
        {
          approvalId: approval.approvalId,
          toolCallId: call.call.id,
          approved: true,
          decidedBy: 'test',
          decidedAt: f.clock.now(),
          reason: 'approved',
        },
        randomUUID() as CommandId,
      );
      await f.runtime.loop.resume(f.task.runId, randomUUID() as CommandId);
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
      expect(await f.store.recoverableRuns()).toEqual([]);
      const timeline = await f.store.readRunTimeline(
        f.task.runId,
        eventPositionCodec.parse('0'),
        await f.store.head(),
        32,
      );
      expect(timeline.at(-1)?.type).toBe('run.completed');
      expect((await f.store.runDependencies([])).configs).toEqual([]);
      expect((await f.store.runDependencies([f.task.runId])).configs).toHaveLength(1);
      expect(f.fixture.requests).toHaveLength(2);
      expect((await f.store.toolReader.read(call.call.id)).attempts).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it('retries with new request IDs while preserving frozen messages/tools/native input', async () => {
    const f = await runtimeHarness({
      model: (_body, index) =>
        index === 0 ? { status: 503, text: '{"error":{"code":"busy"}}' } : { response: nativeResponse() },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      const attempts = await f.store.stateReader.modelAttempts(f.task.turnId);
      expect(attempts.map((a) => a.status)).toEqual(['failed', 'responded']);
      expect(attempts[0]!.request.id).not.toBe(attempts[1]!.request.id);
      expect(attempts[1]!.request.retryOf).toBe(attempts[0]!.request.id);
      expect(attempts[1]!.request.responses).toEqual(attempts[0]!.request.responses);
      expect(f.fixture.requests[1]!.body).toEqual(f.fixture.requests[0]!.body);
      expect(await f.store.stateReader.run(f.task.runId)).toMatchObject({
        status: 'completed',
        chargedUsage: { inputTokens: 20, outputTokens: 10, accuracy: 'reported' },
        reservedTokens: 0,
        unknownUsageRequests: 1,
        unknownUsageTokens: attempts[0]!.request.budget.reservedTotalTokens,
      });
    } finally {
      await f.close();
    }
  });

  it('recovers an uncommitted model attempt conservatively, with one explicit retry and a stable recovery command', async () => {
    const f = await runtimeHarness();
    try {
      const input = await f.input();
      const { route } = await f.environment.load(f.task.runId);
      const scope = {
        kind: 'run' as const,
        workspaceId: route.workspaceId,
        sessionId: route.sessionId,
        runId: route.runId,
      };
      await f.runtime.journal.append('start', [
        f.runtime.journal.event('run.started', scope, { startedAt: f.clock.now() }),
        f.runtime.journal.event('turn.started', route, { turnId: input.turnId, startedAt: f.clock.now() }),
      ]);
      const assembly = await f.runtime.composer.assemble({
        ...input,
        config,
        signal: new AbortController().signal,
      });
      const id = randomUUID() as ModelRequest['id'];
      const stepId = randomUUID() as StepId;
      const request: ModelRequest = {
        ...f.fixture.request,
        id,
        runId: input.runId,
        turnId: input.turnId,
        agentSessionId: input.agentSessionId,
        callGroupId: id,
        messages: assembly.messages,
        responses: assembly.responses,
        binding: assembly.binding,
        tools: assembly.tools,
        context: {
          surfaceSeq: assembly.surfaceSeq,
          selectedMessageIds: assembly.selectedMessageIds,
          assemblyHash: assembly.assemblyHash,
          providerVersions: assembly.providerVersions,
        },
      };
      await f.runtime.journal.append(
        'before-crash',
        [
          f.runtime.journal.event('step.started', route, {
            step: { id: stepId, turnId: input.turnId, ordinal: 0, kind: 'model', status: 'running' },
          }),
          f.runtime.journal.event('model.requested', route, { stepId, request: slimModelRequest(request) }),
        ],
        input.turnId,
      );
      await f.reopen();
      await f.runtime.loop.drive(input.runId, new AbortController().signal);
      expect(f.fixture.requests).toHaveLength(1);
      expect((await f.store.stateReader.modelAttempts(input.turnId)).map((a) => a.status)).toEqual([
        'failed',
        'responded',
      ]);
      const head = await f.store.head();
      await f.reopen();
      await f.runtime.loop.drive(input.runId, new AbortController().signal);
      expect(await f.store.head()).toBe(head);
    } finally {
      await f.close();
    }
  });

  it('continues commentary-only output and bounds recovery of output-limited or filtered responses', async () => {
    const f = await runtimeHarness({
      model: (_body, index) => ({
        response: nativeResponse([
          textItem(index === 0 ? 'Working' : 'Done', index === 0 ? 'commentary' : 'final_answer'),
        ]),
      }),
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(f.fixture.requests).toHaveLength(2);
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
    } finally {
      await f.close();
    }
    for (const reason of ['max_output_tokens', 'content_filter']) {
      const t = await runtimeHarness({
        model: () => ({
          response: nativeResponse([textItem()], { status: 'incomplete', incomplete_details: { reason } }),
        }),
      });
      try {
        await t.runtime.loop.drive(t.task.runId, new AbortController().signal);
        expect(t.fixture.requests).toHaveLength(reason === 'content_filter' ? 2 : 3);
        expect((await t.store.stateReader.run(t.task.runId)).status).toBe('failed');
        expect((await t.store.stateReader.turn(t.task.turnId)).status).toBe(
          reason === 'content_filter' ? 'failed' : 'interrupted',
        );
      } finally {
        await t.close();
      }
    }
  });

  it('recovers from one filtered response without replaying its content or invoking its calls', async () => {
    const f = await runtimeHarness({
      model: (_body, index) => ({
        response:
          index === 0
            ? nativeResponse([textItem('filtered fragment'), callItem('counter', '{"delta":70}')], {
                status: 'incomplete',
                incomplete_details: { reason: 'content_filter' },
              })
            : nativeResponse([textItem('Finished an alternative step')]),
      }),
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(await f.store.runDetails(f.task.runId)).toMatchObject({
        status: 'completed',
        toolCallsStarted: 0,
      });
      expect(f.fixture.requests).toHaveLength(2);
      const replay = JSON.stringify(f.fixture.requests[1]?.body);
      expect(replay).toContain('previous response is unavailable');
      expect(replay).not.toContain('filtered fragment');
    } finally {
      await f.close();
    }
  });

  it.each([30_000, 60_000])('continues after a %i ms provider outage', async (outageMs) => {
    const nowMs = Date.parse('2026-11-10T06:00:00Z');
    let elapsedMs = 0;
    const f = await runtimeHarness({
      // Only advance the virtual runtime clock here. Gateway cooldowns use real time
      // and are exercised with fake timers in provider-registry.test.ts.
      admission: false,
      config: { ...config, retry: resolveRetryPolicy() },
      clock: {
        now: () => new Date(nowMs + elapsedMs).toISOString(),
        async delay(delayMs, signal) {
          signal.throwIfAborted();
          elapsedMs += delayMs;
        },
      },
      model: (_body, index) =>
        elapsedMs < outageMs
          ? {
              status: index % 2 === 0 ? 429 : 503,
              response: { error: { code: 'temporarily_unavailable' } },
              ...(outageMs === 60_000 ? { headers: { 'retry-after': '0' } } : {}),
            }
          : { response: nativeResponse([textItem('Recovered')]) },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('completed');
      expect(elapsedMs).toBeGreaterThanOrEqual(outageMs);
      expect(f.fixture.requests.length).toBeLessThanOrEqual(resolveRetryPolicy().modelMaxAttemptsPerCall);
    } finally {
      await f.close();
    }
  });

  it.each([
    { wallTimeMs: 60_000, expectedAttempts: 2, expectedStatus: 'completed', expectedElapsedMs: 25_000 },
    { wallTimeMs: 20_000, expectedAttempts: 1, expectedStatus: 'failed', expectedElapsedMs: 0 },
  ])('honors Retry-After within a $wallTimeMs ms Run deadline', async (data) => {
    const nowMs = Date.parse('2026-11-10T06:00:00Z');
    let elapsedMs = 0;
    const f = await runtimeHarness({
      // Only advance the virtual runtime clock here. Gateway cooldowns use real time
      // and are exercised with fake timers in provider-registry.test.ts.
      admission: false,
      config: {
        ...config,
        limits: { ...config.limits, wallTimeMs: data.wallTimeMs },
        retry: resolveRetryPolicy(),
      },
      clock: {
        now: () => new Date(nowMs + elapsedMs).toISOString(),
        async delay(delayMs, signal) {
          signal.throwIfAborted();
          elapsedMs += delayMs;
        },
      },
      model: (_body, index) =>
        index === 0
          ? {
              status: 429,
              headers: { 'retry-after': '25' },
              response: { error: { code: 'rate_limit_exceeded' } },
            }
          : { response: nativeResponse([textItem('Recovered')]) },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe(data.expectedStatus);
      expect(elapsedMs).toBe(data.expectedElapsedMs);
      expect(f.fixture.requests).toHaveLength(data.expectedAttempts);
    } finally {
      await f.close();
    }
  });

  it('rejects assistant/tool acceptance after cancellation commits before the model returns', async () => {
    const f = await runtimeHarness({
      model: () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]), delayMs: 100 }),
    });
    try {
      const drive = f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      while (!f.fixture.requests.length) await new Promise((resolve) => setTimeout(resolve, 1));
      await f.runtime.loop.cancel(f.task.runId, randomUUID() as CommandId, 'test cancellation');
      await drive;
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('cancelled');
      expect(
        (await f.store.surfaceReader.read((await f.input()).agentSessionId)).items.map(
          (item) => item.message.role,
        ),
      ).toEqual(['user']);
      expect(await f.store.toolReader.pending(f.task.turnId)).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('counts approval downtime against the absolute wall deadline and interrupts without tool execution', async () => {
    const f = await runtimeHarness({
      model: () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }),
      policy: {
        async evaluate() {
          return { decision: 'ask', reason: 'approve' };
        },
      },
    });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      f.advance(config.limits.wallTimeMs! + 1);
      await f.reopen();
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(await f.store.stateReader.run(f.task.runId)).toMatchObject({
        status: 'failed',
        toolCallsStarted: 0,
      });
      expect((await f.store.stateReader.turn(f.task.turnId)).status).toBe('interrupted');
    } finally {
      await f.close();
    }
  });

  it('exhausts bounded model retries and refuses to reset a live native/tool continuation', async () => {
    const f = await runtimeHarness({ model: () => ({ status: 500, text: '{"error":{"code":"busy"}}' }) });
    try {
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      expect(f.fixture.requests).toHaveLength(config.retry.modelMaxAttemptsPerCall);
      expect((await f.store.stateReader.run(f.task.runId)).status).toBe('failed');
      const state = await f.store.snapshot();
      await f.store.rebuild();
      expect(hash((await f.store.snapshot()).state)).toBe(hash(state.state));
    } finally {
      await f.close();
    }
  });
});
