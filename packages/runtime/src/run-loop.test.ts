import { describe, expect, it } from 'vitest';
import { RuntimeError } from '@saturn-universe/core';
import type {
  AgentId,
  AgentInput,
  AgentLoop,
  AgentResult,
  AgentSessionId,
  CommandId,
  CommitReceipt,
  EventId,
  EventPosition,
  ExecutionEnvironment,
  MessageId,
  RunConfig,
  RunState,
  SessionSurface,
  TeamMemberState,
  ToolCallId,
  Turn,
  TurnId,
} from '@saturn-universe/core';
import { createContinuationCompletionPolicy } from './completion-policy.js';
import { createRunLoop } from './run-loop.js';
import {
  createJournal,
  createStateReader,
  createSurfaceReader,
  createTeamLoopHarness,
  makeBaseRunConfig,
  makeBaseRunState,
  makeSpawnTeamSurfaceItems,
  makeUserSurfaceItem,
  TEST_MAIN_ROUTE as route,
  TEST_MAIN_SESSION_ID as agentSessionId,
  TEST_RUN_ID as runId,
  TEST_TS,
  unusedLoopDeps,
} from './test-harness.js';

function createRunLoopHarness(options: {
  initialTurns?: Turn[];
  teamMembers?: TeamMemberState[];
  steer?: NonNullable<Parameters<typeof createRunLoop>[0]['agent']['steer']>;
  initialRunStatus?: RunState['status'];
  search?: RunConfig['search'];
  completionPolicy?: Parameters<typeof createRunLoop>[0]['completionPolicy'];
  completionGuard?: Parameters<typeof createRunLoop>[0]['completionGuard'];
  createCheckpoint?: Parameters<typeof createRunLoop>[0]['createCheckpoint'];
  toolTimeoutMs?: number;
  onRunRead?: () => void;
  onResumeTurn: (
    turn: Turn,
    index: number,
  ) => {
    items: SessionSurface['items'];
    finalMessageId: MessageId;
  };
}) {
  let seq = 0;
  let resumeCount = 0;
  const base = makeBaseRunConfig();
  const config: RunConfig = {
    ...base,
    ...(options.toolTimeoutMs !== undefined
      ? { limits: { ...base.limits, toolTimeoutMs: options.toolTimeoutMs } }
      : {}),
    ...(options.teamMembers ? { teamAsyncCoordinator: true } : {}),
    ...(options.search ? { search: options.search } : {}),
  };
  const turns: Turn[] = options.initialTurns
    ? [...options.initialTurns]
    : [
        {
          id: 't-1' as TurnId,
          runId,
          agentSessionId,
          inputMessageId: 'm-1' as MessageId,
          ordinal: 1,
          status: 'queued',
        },
      ];
  let runState = makeBaseRunState({
    status: options.initialRunStatus ?? 'created',
    activeTurnIds: turns.filter((t) => t.status === 'queued' || t.status === 'running').map((t) => t.id),
    ...(options.initialRunStatus === 'running' ? { deadlineAt: '2099-01-01T00:00:00Z' } : {}),
  });
  const surfaceItems: SessionSurface['items'][number][] = [
    makeUserSurfaceItem('t-1' as TurnId, 'm-1' as MessageId, 'Fix parser and verify'),
  ];

  const agent = {
    ...(options.steer ? { steer: options.steer } : {}),
    async execute() {
      throw new Error('unexpected execute');
    },
    async resume(input: AgentInput): Promise<AgentResult> {
      resumeCount += 1;
      const idx = turns.findIndex((t) => t.id === input.turnId);
      const turn = turns[idx]!;
      const produced = options.onResumeTurn(turn, resumeCount);
      surfaceItems.push(...produced.items);
      turns[idx] = { ...turn, status: 'completed' };
      runState = {
        ...runState,
        modelAttempts: runState.modelAttempts + 1,
        stepsStarted: runState.stepsStarted + 1,
      };
      return {
        status: 'completed',
        turnId: input.turnId,
        finalMessageId: produced.finalMessageId,
        usage: runState.chargedUsage,
      };
    },
  } satisfies AgentLoop & Pick<Parameters<typeof createRunLoop>[0]['agent'], 'steer'>;

  const { committed, journal } = createJournal(
    () => `ev-${++seq}` as EventId,
    (_key, events) => {
      for (const event of events) {
        if (event.type === 'run.started') {
          runState = { ...runState, status: 'running', deadlineAt: '2099-01-01T00:00:00Z' };
        } else if (event.type === 'run.completed') {
          runState = { ...runState, status: 'completed' };
        } else if (event.type === 'run.failed') {
          runState = { ...runState, status: 'failed' };
        } else if (event.type === 'run.cancel_requested') {
          runState = { ...runState, status: 'cancelling' };
        } else if (event.type === 'run.cancelled') {
          runState = { ...runState, status: 'cancelled' };
        } else if (event.type === 'run.completion_guard') {
          const { completionGuardReason: _, ...rest } = runState;
          runState = {
            ...rest,
            ...(event.payload.reason ? { completionGuardReason: event.payload.reason } : {}),
          };
        } else if (event.type === 'turn.queued') {
          turns.push({
            id: event.payload.turnId,
            runId,
            agentSessionId,
            inputMessageId: event.payload.inputMessageId,
            ordinal: event.payload.ordinal,
            status: 'queued',
          });
        } else if (event.type === 'message.user.added') {
          surfaceItems.push({
            sourceEventId: event.id,
            orderSeq: surfaceItems.length + 1,
            orderPart: 0,
            active: true,
            message: event.payload.message,
          });
        }
      }
    },
  );

  const loop = createRunLoop({
    ...unusedLoopDeps,
    id: () => `id-${++seq}`,
    ...(options.createCheckpoint ? { createCheckpoint: options.createCheckpoint } : {}),
    ...(options.completionPolicy ? { completionPolicy: options.completionPolicy } : {}),
    ...(options.completionGuard ? { completionGuard: options.completionGuard } : {}),
    environment: {
      async load(_runId, target = agentSessionId): Promise<ExecutionEnvironment> {
        return { route: { ...route, agentSessionId: target }, config, workingDirectory: 'file:///w' };
      },
    },
    state: createStateReader({
      getRunState: () => runState,
      getTeamState: () =>
        options.teamMembers
          ? { runId, concurrency: 1, members: options.teamMembers, tasks: [], inbox: [] }
          : null,
      turns,
      ...(options.onRunRead ? { onRunRead: options.onRunRead } : {}),
    }),
    surface: createSurfaceReader(() => surfaceItems),
    agent,
    journal,
  });

  return { loop, committed, turns, getRunState: () => runState };
}

it('waits for a guard wake and continues through the existing turn admission', async () => {
  let ready = false;
  const h = createRunLoopHarness({
    completionGuard:
      () =>
      ({ turnId }) => {
        if (!ready) return { kind: 'wait', reason: 'Waiting for an external result' };
        return turnId === 't-1'
          ? { kind: 'continue', reason: 'Result received', input: 'Review the result before completing.' }
          : { kind: 'allow' };
      },
    onResumeTurn: (turn) => ({ items: [], finalMessageId: turn.id as string as MessageId }),
  });
  const drive = h.loop.drive(runId, new AbortController().signal);
  await expect.poll(() => h.getRunState().completionGuardReason).toBe('Waiting for an external result');
  expect(h.turns).toHaveLength(1);
  ready = true;
  expect(h.loop.wakeCoordinator(runId)).toBe(true);
  h.loop.wakeCoordinator(runId);
  await drive;
  expect(h.getRunState().status).toBe('completed');
  expect(h.turns).toHaveLength(2);
  expect(h.loop.wakeCoordinator(runId)).toBe(false);
});

it('cancels a guarded Run even if its guard throws', async () => {
  const h = createRunLoopHarness({
    completionGuard: () => () => {
      throw new Error('test guard failure');
    },
    onResumeTurn: (turn) => ({ items: [], finalMessageId: turn.id as string as MessageId }),
  });
  const drive = h.loop.drive(runId, new AbortController().signal);
  await expect.poll(() => h.getRunState().completionGuardReason).toBe('Completion guard failed');
  await h.loop.cancel(runId, 'test-guard-cancel' as CommitReceipt['commandId'], 'Cancelled by operator');
  await drive;
  expect(h.getRunState().status).toBe('cancelled');
  expect(h.loop.wakeCoordinator(runId)).toBe(false);
});

it('suspends an active Run for Host shutdown without requesting cancellation', async () => {
  const h = createRunLoopHarness({
    completionGuard: () => () => ({ kind: 'wait', reason: 'Waiting for evidence' }),
    onResumeTurn: (turn) => ({ items: [], finalMessageId: turn.id as string as MessageId }),
  });
  const work = h.loop.drive(runId, new AbortController().signal);
  await expect.poll(() => h.getRunState().completionGuardReason).toBe('Waiting for evidence');
  await h.loop.stop();
  await work;
  expect(h.getRunState().status).toBe('running');
  expect(h.committed.flatMap(({ events }) => events.map(({ type }) => type))).not.toContain(
    'run.cancel_requested',
  );
});

it('lets all attached drivers settle after Host suspension closes storage', async () => {
  let waiting = false;
  let closed = false;
  const h = createRunLoopHarness({
    completionGuard:
      () =>
      ({ signal }) => {
        waiting = true;
        return new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    onRunRead: () => {
      if (closed) throw new RuntimeError('STORAGE_UNAVAILABLE', 'Storage is closed');
    },
    onResumeTurn: (turn) => ({ items: [], finalMessageId: turn.id as string as MessageId }),
  });
  const drive = h.loop.drive(runId, new AbortController().signal);
  await expect.poll(() => waiting).toBe(true);
  const attached = h.loop.drive(runId, new AbortController().signal);
  const stop = h.loop.stop();
  closed = true;
  await Promise.all([drive, attached, stop]);
  expect(h.getRunState().status).toBe('running');
});

it('reports a guard timeout and retries after the prior invocation exits', async () => {
  let blocked: AbortSignal | undefined;
  const h = createRunLoopHarness({
    toolTimeoutMs: 25,
    completionGuard:
      () =>
      ({ signal }) => {
        if (blocked) return { kind: 'allow' };
        blocked = signal;
        return new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    onResumeTurn: (turn) => ({ items: [], finalMessageId: turn.id as string as MessageId }),
  });
  const drive = h.loop.drive(runId, new AbortController().signal);
  await expect.poll(() => h.getRunState().completionGuardReason).toBe('Completion guard timed out');
  expect(blocked?.aborted).toBe(true);
  await drive;
  expect(h.getRunState().status).toBe('completed');
});

it('bounds a non-cooperative guard without overlapping calls and saves a checkpoint', async () => {
  let calls = 0;
  const h = createRunLoopHarness({
    toolTimeoutMs: 25,
    completionGuard: () => () => {
      calls++;
      return new Promise<never>(() => {});
    },
    createCheckpoint: async (input) => ({
      sourceRunId: input.runId,
      originalInputId: input.inputMessageId,
      summary: 'Work completed before the guard stopped responding',
    }),
    onResumeTurn: (turn) => ({ items: [], finalMessageId: turn.id as string as MessageId }),
  });
  await h.loop.drive(runId, new AbortController().signal);
  expect(calls).toBe(1);
  expect(h.committed.flatMap(({ events }) => events)).toContainEqual(
    expect.objectContaining({
      type: 'run.failed',
      payload: expect.objectContaining({
        error: expect.objectContaining({
          code: 'COMPLETION_GUARD_FAILED',
          checkpoint: expect.objectContaining({ sourceRunId: runId }),
        }),
      }),
    }),
  );
}, 20_000);

it.each(['COMPLETION_BLOCKED', 'COMPLETION_UNVERIFIED'] as const)(
  'keeps %s on the failed Run event',
  async (code) => {
    const h = createRunLoopHarness({
      completionPolicy: { decide: () => ({ kind: 'fail', code, reason: 'Required evidence missing' }) },
      onResumeTurn: (turn) => ({ items: [], finalMessageId: turn.id as string as MessageId }),
    });
    await h.loop.drive(runId, new AbortController().signal);
    expect(h.committed.flatMap(({ events }) => events)).toContainEqual(
      expect.objectContaining({
        type: 'run.failed',
        payload: expect.objectContaining({ error: expect.objectContaining({ code }) }),
      }),
    );
  },
);

it('completes with an explicit warning when the auxiliary judge is unavailable', async () => {
  const warning = { code: 'judge_unavailable', message: 'Judge unavailable' } as const;
  const h = createRunLoopHarness({
    completionPolicy: { decide: () => ({ kind: 'complete', warning }) },
    onResumeTurn: (turn) => ({ items: [], finalMessageId: turn.id as string as MessageId }),
  });
  await h.loop.drive(runId, new AbortController().signal);
  expect(h.committed.flatMap(({ events }) => events)).toContainEqual(
    expect.objectContaining({
      type: 'run.completed',
      payload: expect.objectContaining({ completionWarning: warning }),
    }),
  );
});

it('routes coordinator steering only to an active worker in the same Run', async () => {
  const activeWorker = 'as-active' as AgentSessionId;
  const deliveries: { target: AgentSessionId; content: string }[] = [];
  const h = createRunLoopHarness({
    onResumeTurn() {
      throw new Error('unexpected resume');
    },
    teamMembers: [
      { id: 'main', parent: null, agentSessionId, status: 'running' },
      { id: 'active', parent: 'main', agentSessionId: activeWorker, status: 'running' },
      {
        id: 'finished',
        parent: 'main',
        agentSessionId: 'as-finished' as AgentSessionId,
        status: 'completed',
      },
    ],
    async steer(target, _commandId, command) {
      deliveries.push({ target, content: command.content });
      expect(command.source).toBe('main');
    },
  });
  const caller = { runId, agentSessionId, executionKey: 'test-steer' };
  await expect(h.loop.steerMember(caller, 'active', 'Use the new target')).resolves.toMatchObject({
    status: 'accepted',
  });
  await expect(h.loop.steerMember(caller, 'finished', 'new target')).resolves.toMatchObject({
    status: 'ended',
    message: 'Worker "finished" has already ended.',
  });
  for (const id of ['main', 'other-run-worker', 'invalid / id'])
    await expect(h.loop.steerMember(caller, id, 'new target')).resolves.toMatchObject({
      status: 'invalid_target',
    });
  await expect(
    h.loop.steerMember({ ...caller, agentSessionId: activeWorker }, 'active', 'new target'),
  ).resolves.toMatchObject({ status: 'forbidden' });
  expect(deliveries).toEqual([
    { target: activeWorker, content: '[Steering directive from main]\nUse the new target' },
  ]);
});

describe('createRunLoop multi-turn continuation', () => {
  it('admits a durable continuation turn with idempotent key and completes on verified turn', async () => {
    const policy = createContinuationCompletionPolicy({ now: () => Date.parse('2026-01-01T00:00:00Z') });
    const h = createRunLoopHarness({
      completionPolicy: policy,
      onResumeTurn(turn, index) {
        if (index === 1) {
          const callId = 'tc-edit' as ToolCallId;
          const asstId = 'm-asst-1' as MessageId;
          const finalId = 'm-final-1' as MessageId;
          return {
            finalMessageId: finalId,
            items: [
              {
                sourceEventId: 'ev-a1' as EventId,
                orderSeq: 2,
                orderPart: 0,
                active: true,
                message: {
                  id: asstId,
                  agentSessionId,
                  runId,
                  turnId: turn.id,
                  role: 'assistant',
                  content: [],
                  toolCalls: [
                    {
                      id: callId,
                      assistantMessageId: asstId,
                      providerCallId: 'pc-1',
                      callIndex: 0,
                      toolName: 'edit_file',
                      toolVersion: '2',
                      arguments: { kind: 'json', value: { path: 'src/parser.ts' } },
                    },
                  ],
                },
              },
              {
                sourceEventId: 'ev-t1' as EventId,
                orderSeq: 2,
                orderPart: 1,
                active: true,
                message: {
                  id: 'm-tool-1' as MessageId,
                  agentSessionId,
                  runId,
                  turnId: turn.id,
                  role: 'tool',
                  result: {
                    toolCallId: callId,
                    effect: 'applied',
                    outcome: { status: 'success', content: [{ type: 'text', text: 'patched' }] },
                  },
                },
              },
              {
                sourceEventId: 'ev-f1' as EventId,
                orderSeq: 3,
                orderPart: 0,
                active: true,
                message: {
                  id: finalId,
                  agentSessionId,
                  runId,
                  turnId: turn.id,
                  role: 'assistant',
                  content: [{ type: 'text', text: 'Patched src/parser.ts.' }],
                  toolCalls: [],
                },
              },
            ],
          };
        }

        const callId = 'tc-verify' as ToolCallId;
        const asstId = 'm-asst-2' as MessageId;
        const finalId = 'm-final-2' as MessageId;
        return {
          finalMessageId: finalId,
          items: [
            {
              sourceEventId: 'ev-a2' as EventId,
              orderSeq: 4,
              orderPart: 0,
              active: true,
              message: {
                id: asstId,
                agentSessionId,
                runId,
                turnId: turn.id,
                role: 'assistant',
                content: [],
                toolCalls: [
                  {
                    id: callId,
                    assistantMessageId: asstId,
                    providerCallId: 'pc-2',
                    callIndex: 0,
                    toolName: 'run_process',
                    toolVersion: '1',
                    arguments: { kind: 'json', value: { program: 'pnpm', args: ['test'], cwd: '.' } },
                  },
                ],
              },
            },
            {
              sourceEventId: 'ev-t2' as EventId,
              orderSeq: 4,
              orderPart: 1,
              active: true,
              message: {
                id: 'm-tool-2' as MessageId,
                agentSessionId,
                runId,
                turnId: turn.id,
                role: 'tool',
                result: {
                  toolCallId: callId,
                  effect: 'none',
                  outcome: {
                    status: 'success',
                    content: [{ type: 'text', text: '10 passed' }],
                    data: { exitCode: 0 },
                  },
                },
              },
            },
            {
              sourceEventId: 'ev-f2' as EventId,
              orderSeq: 5,
              orderPart: 0,
              active: true,
              message: {
                id: finalId,
                agentSessionId,
                runId,
                turnId: turn.id,
                role: 'assistant',
                content: [{ type: 'text', text: 'All tests passed after edit.' }],
                toolCalls: [],
              },
            },
          ],
        };
      },
    });

    await h.loop.drive(runId, new AbortController().signal);
    expect(h.getRunState().status).toBe('completed');
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1]).toMatchObject({ ordinal: 2, status: 'completed' });
    const contCommit = h.committed.find((c) => c.key === `run:${runId}:continue:2`);
    expect(contCommit?.events.map((e) => e.type)).toEqual(['turn.queued', 'message.user.added']);
    expect(contCommit?.events[0]?.payload).toMatchObject({ completionContinuation: true });
    const terminalCommit = h.committed.find((c) => c.key === `run:${runId}:terminal`);
    expect(terminalCommit?.events[0]).toMatchObject({
      type: 'run.completed',
      payload: { resultMessageId: 'm-final-2' },
    });
  });

  it('keeps legacy bare string continue failing with NEW_TURN_INPUT_REQUIRED', async () => {
    const h = createRunLoopHarness({
      completionPolicy: {
        decide: () => 'continue',
      },
      onResumeTurn(turn) {
        return {
          finalMessageId: 'm-final-legacy' as MessageId,
          items: [
            {
              sourceEventId: 'ev-f' as EventId,
              orderSeq: 2,
              orderPart: 0,
              active: true,
              message: {
                id: 'm-final-legacy' as MessageId,
                agentSessionId,
                runId,
                turnId: turn.id,
                role: 'assistant',
                content: [{ type: 'text', text: 'done' }],
                toolCalls: [],
              },
            },
          ],
        };
      },
    });

    await h.loop.drive(runId, new AbortController().signal);
    expect(h.getRunState().status).toBe('failed');
    const terminalCommit = h.committed.find((c) => c.key === `run:${runId}:terminal`);
    expect(terminalCommit?.events[0]).toMatchObject({
      type: 'run.failed',
      payload: { error: { code: 'NEW_TURN_INPUT_REQUIRED' } },
    });
  });

  it('resumes an already-queued continuation turn on recovery without creating a duplicate turn', async () => {
    const policy = createContinuationCompletionPolicy({ now: () => Date.parse('2026-01-01T00:00:00Z') });
    const h = createRunLoopHarness({
      initialRunStatus: 'running',
      initialTurns: [
        {
          id: 't-1' as TurnId,
          runId,
          agentSessionId,
          inputMessageId: 'm-1' as MessageId,
          ordinal: 1,
          status: 'completed',
        },
        {
          id: 't-2' as TurnId,
          runId,
          agentSessionId,
          inputMessageId: 'm-2' as MessageId,
          ordinal: 2,
          status: 'queued',
        },
      ],
      completionPolicy: policy,
      onResumeTurn(turn) {
        expect(turn.id).toBe('t-2');
        return {
          finalMessageId: 'm-final-rec' as MessageId,
          items: [
            {
              sourceEventId: 'ev-f-rec' as EventId,
              orderSeq: 3,
              orderPart: 0,
              active: true,
              message: {
                id: 'm-final-rec' as MessageId,
                agentSessionId,
                runId,
                turnId: turn.id,
                role: 'assistant',
                content: [{ type: 'text', text: 'Verified after recovery.' }],
                toolCalls: [],
              },
            },
          ],
        };
      },
    });

    await h.loop.drive(runId, new AbortController().signal);
    expect(h.getRunState().status).toBe('completed');
    expect(h.turns).toHaveLength(2);
    expect(h.committed.some((c) => c.key.includes(':continue:'))).toBe(false);
  });

  it('spawns a team dynamically when main settles spawn_team, drives workers, and queues synthesis turn', async () => {
    const h = createTeamLoopHarness({
      userPrompt: 'Run two parallel checks',
      async onResume(input, _signal, ctx) {
        const idx = ctx.turns.findIndex((t) => t.id === input.turnId);
        const turn = ctx.turns[idx]!;
        if (input.agentSessionId === agentSessionId && turn.ordinal === 1) {
          const finalId = 'm-spawn-final' as MessageId;
          ctx.surfaceItems.push(
            ...makeSpawnTeamSurfaceItems(turn.id, {
              reason: 'Two independent checks',
              members: [
                { id: 'w1', parent: 'main', task: 'Check A' },
                { id: 'w2', parent: 'main', task: 'Check B' },
              ],
              finalMessageId: finalId,
            }),
          );
          ctx.turns[idx] = { ...turn, status: 'completed' };
          const res: AgentResult = {
            status: 'completed',
            turnId: turn.id,
            finalMessageId: finalId,
            usage: ctx.getRunState().chargedUsage,
          };
          ctx.turnResults.set(turn.id, res);
          return res;
        }
        const memberId = ctx
          .getTeamState()
          ?.members.find((m) => m.agentSessionId === input.agentSessionId)?.id;
        return ctx.completeTurn(
          input,
          input.agentSessionId === agentSessionId ? 'SYNTHESIS COMPLETE' : `REPORT FROM ${memberId}`,
        );
      },
    });
    await h.loop.drive(runId, new AbortController().signal);
    expect(h.getRunState().status).toBe('completed');
    expect(h.committed.some((c) => c.key === `team:${runId}:spawn:1`)).toBe(true);
    expect(h.committed.some((c) => c.key === `team:${runId}:prepare:main`)).toBe(true);
    const mainTurns = h.turns.filter((t) => t.agentSessionId === agentSessionId);
    expect(mainTurns).toHaveLength(2);
    expect(mainTurns[1]?.ordinal).toBe(2);
    const prepMain = h.committed.find((c) => c.key === `team:${runId}:prepare:main`);
    const userAdded = prepMain?.events.find((e) => e.type === 'message.user.added');
    expect(userAdded?.payload.message.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('All team workers have completed their tasks and reported back to you'),
    });
  });

  it('isolates onWorkerStart failures per worker, notifies parent, and lets sibling workers finish', async () => {
    const completedCallbacks: { memberId: string; status: string }[] = [];
    const h = createTeamLoopHarness({
      userPrompt: 'Run two solvers',
      onWorkerStart: async ({ memberId }) => {
        if (memberId === 'w2') {
          throw new RuntimeError(
            'SANDBOX_CONTAINER_LIMIT_EXCEEDED',
            'Maximum of 10 concurrent sandbox containers reached',
          );
        }
      },
      onWorkerComplete: async ({ memberId, status }) => {
        completedCallbacks.push({ memberId, status });
      },
      async onResume(input, _signal, ctx) {
        const idx = ctx.turns.findIndex((t) => t.id === input.turnId);
        const turn = ctx.turns[idx]!;
        if (input.agentSessionId === agentSessionId && turn.ordinal === 1) {
          const finalId = 'm-spawn-final' as MessageId;
          ctx.surfaceItems.push(
            ...makeSpawnTeamSurfaceItems(turn.id, {
              reason: 'Two isolated solvers',
              members: [
                { id: 'w1', parent: 'main', workSubpath: 'chal-1', task: 'Solve A' },
                { id: 'w2', parent: 'main', workSubpath: 'chal-2', task: 'Solve B' },
              ],
              finalMessageId: finalId,
            }),
          );
          ctx.turns[idx] = { ...turn, status: 'completed' };
          const res: AgentResult = {
            status: 'completed',
            turnId: turn.id,
            finalMessageId: finalId,
            usage: ctx.getRunState().chargedUsage,
          };
          ctx.turnResults.set(turn.id, res);
          return res;
        }
        const memberId = ctx
          .getTeamState()
          ?.members.find((m) => m.agentSessionId === input.agentSessionId)?.id;
        return ctx.completeTurn(
          input,
          input.agentSessionId === agentSessionId ? 'DIAGNOSED AND HANDLED' : `REPORT FROM ${memberId}`,
        );
      },
    });

    await h.loop.drive(runId, new AbortController().signal);
    expect(h.getRunState().status).toBe('completed');
    expect(completedCallbacks).toEqual(
      expect.arrayContaining([
        { memberId: 'w1', status: 'completed' },
        { memberId: 'w2', status: 'failed' },
      ]),
    );
    const w2Inbox = h.getTeamState()?.inbox.find((m) => m.from === 'w2' && m.to === 'main');
    expect(JSON.parse(w2Inbox?.text ?? '{}')).toMatchObject({
      status: 'failed',
      memberId: 'w2',
      error: { code: 'SANDBOX_CONTAINER_LIMIT_EXCEEDED' },
    });
    const prepMain = h.committed.find((c) => c.key === `team:${runId}:prepare:main`);
    const wakeText = String(
      (
        prepMain?.events.find((e) => e.type === 'message.user.added')?.payload.message.content[0] as {
          text?: string;
        }
      )?.text ?? '',
    );
    expect(wakeText).toContain('REPORT FROM w1');
    expect(wakeText).toContain('SANDBOX_CONTAINER_LIMIT_EXCEEDED');
  });

  it('respects a concurrency of 1 below teamMaxConcurrency in async coordinator mode', async () => {
    const w1Id = 'as_w1' as AgentSessionId;
    const w2Id = 'as_w2' as AgentSessionId;
    const mainFinalTurn = 't-main-done' as TurnId;
    let w1Entered = false;
    let bothConcurrent = false;

    const h = createTeamLoopHarness({
      config: { teamMaxDepth: 2, teamAsyncCoordinator: true, teamMaxActiveDepth1: 3, teamMaxConcurrency: 5 },
      initialRunState: {
        status: 'running',
        deadlineAt: '2099-01-01T00:00:00Z',
        lastRunSeq: 5,
        throughPosition: '5' as EventPosition,
      },
      initialTurns: [
        {
          id: 't-1' as TurnId,
          runId,
          agentSessionId,
          inputMessageId: 'm-1' as MessageId,
          ordinal: 1,
          status: 'completed',
        },
      ],
      initialTeamState: {
        runId,
        concurrency: 1,
        members: [
          { id: 'main', parent: null, agentSessionId, status: 'completed', turnId: 't-1' as TurnId },
          { id: 'w1', parent: 'main', agentSessionId: w1Id, status: 'waiting' },
          { id: 'w2', parent: 'main', agentSessionId: w2Id, status: 'waiting' },
        ],
        tasks: [
          { memberId: 'w1', task: 'Solve A', status: 'waiting' },
          { memberId: 'w2', task: 'Solve B', status: 'waiting' },
        ],
        inbox: [],
        plan: {
          plannerAgentSessionId: agentSessionId,
          decision: 'team',
          reason: 'Persisted downgraded concurrency',
          plannedAt: TEST_TS,
        },
      },
      initialWorkerEnvs: [
        [w1Id, 'ag_w1' as AgentId],
        [w2Id, 'ag_w2' as AgentId],
      ],
      initialTurnResults: [
        [
          't-1' as TurnId,
          {
            status: 'completed',
            turnId: 't-1' as TurnId,
            finalMessageId: 'm-main-1' as MessageId,
            usage: { inputTokens: 100, outputTokens: 50, accuracy: 'reported' },
          },
        ],
      ],
      mapQueuedTurnId: (key, turnId) => (key.includes(':prepare:main') ? mainFinalTurn : turnId),
      async onResume(input, _signal, ctx) {
        if (input.agentSessionId === w1Id) {
          w1Entered = true;
          await new Promise((resolve) => setTimeout(resolve, 20));
          w1Entered = false;
        } else if (input.agentSessionId === w2Id && w1Entered) {
          bothConcurrent = true;
        }
        const memberLabel =
          ctx.getTeamState()?.members.find((m) => m.agentSessionId === input.agentSessionId)?.id ?? 'main';
        return ctx.completeTurn(input, `REPORT FROM ${memberLabel}`);
      },
    });

    await h.loop.drive(runId, new AbortController().signal);
    expect(bothConcurrent).toBe(false);
    expect(h.getRunState().status).toBe('completed');
  });

  it('allows steer to wake an idle asyncCoordinator main while workers remain active', async () => {
    const w1Id = 'as_w1_steer' as AgentSessionId;
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let workerStartedResolve!: () => void;
    const workerStarted = new Promise<void>((resolve) => {
      workerStartedResolve = resolve;
    });
    let mainSawSteerDuringWorker = false;
    let workerDone = false;

    const h = createTeamLoopHarness({
      config: {
        teamMaxDepth: 2,
        teamAsyncCoordinator: true,
        coordinatorPollIntervalMs: 600_000,
        teamMaxActiveDepth1: 3,
        teamMaxConcurrency: 5,
      },
      initialRunState: {
        status: 'running',
        deadlineAt: '2099-01-01T00:00:00Z',
        lastRunSeq: 5,
        throughPosition: '5' as EventPosition,
      },
      initialTurns: [
        {
          id: 't-1' as TurnId,
          runId,
          agentSessionId,
          inputMessageId: 'm-1' as MessageId,
          ordinal: 1,
          status: 'completed',
        },
      ],
      initialTeamState: {
        runId,
        concurrency: 5,
        members: [
          { id: 'main', parent: null, agentSessionId, status: 'completed', turnId: 't-1' as TurnId },
          { id: 'w1', parent: 'main', agentSessionId: w1Id, status: 'waiting' },
        ],
        tasks: [{ memberId: 'w1', task: 'Analyze binary', status: 'waiting' }],
        inbox: [],
        plan: {
          plannerAgentSessionId: agentSessionId,
          decision: 'team',
          reason: 'Idle coordinator awaiting steer',
          plannedAt: TEST_TS,
        },
      },
      initialWorkerEnvs: [[w1Id, 'ag_w1_steer' as AgentId]],
      initialTurnResults: [
        [
          't-1' as TurnId,
          {
            status: 'completed',
            turnId: 't-1' as TurnId,
            finalMessageId: 'm-main-1' as MessageId,
            usage: { inputTokens: 100, outputTokens: 50, accuracy: 'reported' },
          },
        ],
      ],
      async steer() {
        throw new RuntimeError('STEER_UNAVAILABLE', 'The target agent has no active turn accepting steering');
      },
      async onResume(input, _signal, ctx) {
        if (input.agentSessionId === w1Id) {
          workerStartedResolve();
          await workerGate;
          workerDone = true;
        } else if (input.agentSessionId === agentSessionId && !workerDone) {
          const runState = ctx.getRunState();
          const delivery = runState.deliveries?.find(({ status }) => status === 'accepted');
          mainSawSteerDuringWorker = delivery?.kind === 'steer' && delivery.agentSessionId === agentSessionId;
          ctx.setRunState({
            ...runState,
            deliveries: (runState.deliveries ?? []).map((entry) =>
              entry === delivery ? { ...entry, status: 'delivered' } : entry,
            ),
          });
          releaseWorker();
        }
        const memberLabel =
          ctx.getTeamState()?.members.find((m) => m.agentSessionId === input.agentSessionId)?.id ?? 'main';
        return ctx.completeTurn(input, `REPORT FROM ${memberLabel}`);
      },
    });

    const driving = h.loop.drive(runId, new AbortController().signal);
    await workerStarted;
    await h.loop.steer('cmd-idle-steer' as CommandId, {
      type: 'run.steer',
      runId,
      content: 'Use concurrency: 5 now',
    });
    await driving;
    expect(mainSawSteerDuringWorker).toBe(true);
    expect(h.getRunState().status).toBe('completed');
    expect(h.getRunState().deliveries).toMatchObject([
      {
        commandId: 'cmd-idle-steer',
        agentSessionId,
        kind: 'steer',
        content: 'Use concurrency: 5 now',
        status: 'delivered',
      },
    ]);
    const wakeInputs = h.committed.flatMap((c) => c.events).filter((e) => e.type === 'message.user.added');
    expect(JSON.stringify(wakeInputs)).not.toContain('Use concurrency: 5 now');
  });

  it('cleans up active worker resources via onWorkerComplete when team driver exits with an unhandled error', async () => {
    const w1Id = 'as_w1_crash' as AgentSessionId;
    const w2Id = 'as_w2_crash' as AgentSessionId;
    const workerCompletions: { memberId: string; status: string }[] = [];

    const h = createTeamLoopHarness({
      config: { teamMaxDepth: 1, teamAsyncCoordinator: true, teamMaxConcurrency: 5 },
      initialRunState: {
        status: 'running',
        deadlineAt: '2099-01-01T00:00:00Z',
        lastRunSeq: 5,
        throughPosition: '5' as EventPosition,
      },
      initialTurns: [
        {
          id: 't-1' as TurnId,
          runId,
          agentSessionId,
          inputMessageId: 'm-1' as MessageId,
          ordinal: 1,
          status: 'completed',
        },
      ],
      initialTeamState: {
        runId,
        concurrency: 5,
        members: [
          { id: 'main', parent: null, agentSessionId, status: 'completed', turnId: 't-1' as TurnId },
          { id: 'w1', parent: 'main', agentSessionId: w1Id, status: 'waiting' },
          { id: 'w2', parent: 'main', agentSessionId: w2Id, status: 'waiting' },
        ],
        tasks: [
          { memberId: 'w1', task: 'Worker 1', status: 'waiting' },
          { memberId: 'w2', task: 'Worker 2', status: 'waiting' },
        ],
        inbox: [],
        plan: {
          plannerAgentSessionId: agentSessionId,
          decision: 'team',
          reason: 'Driver crash cleanup test',
          plannedAt: TEST_TS,
        },
      },
      initialWorkerEnvs: [
        [w1Id, 'ag_w1_crash' as AgentId],
        [w2Id, 'ag_w2_crash' as AgentId],
      ],
      defaultTurnResult: () => ({
        status: 'completed',
        turnId: 't-1' as TurnId,
        finalMessageId: 'm-1' as MessageId,
        usage: { inputTokens: 100, outputTokens: 50, accuracy: 'reported' },
      }),
      onWorkerComplete: async ({ memberId, status }) => {
        workerCompletions.push({ memberId, status });
      },
      async onResume(input, abortSignal, ctx) {
        if (input.agentSessionId === w1Id) {
          throw new RuntimeError('INVALID_TRANSITION', 'simulated projector crash');
        }
        await new Promise<void>((resolve) => {
          if (abortSignal.aborted) return resolve();
          abortSignal.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          status: 'interrupted',
          turnId: input.turnId,
          reason: 'cancelled',
          unresolvedCallIds: [],
          usage: ctx.getRunState().chargedUsage,
        };
      },
    });

    await expect(h.loop.drive(runId, new AbortController().signal)).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });
    expect(workerCompletions).toEqual(
      expect.arrayContaining([
        { memberId: 'w1', status: 'interrupted' },
        { memberId: 'w2', status: 'interrupted' },
      ]),
    );
  });

  it('records the requested concurrency while retaining the active limit on async coordinator backfill', async () => {
    const w1Id = 'as_w1_conc' as AgentSessionId;
    const w2Id = 'as_w2_conc' as AgentSessionId;
    let w2Release!: () => void;
    const w2Gate = new Promise<void>((resolve) => {
      w2Release = resolve;
    });
    let w2StartedResolve!: () => void;
    const w2Started = new Promise<void>((resolve) => {
      w2StartedResolve = resolve;
    });
    let mainSpawnedBackfill = false;

    const h = createTeamLoopHarness({
      config: {
        modeRef: 'review@1',
        teamMaxDepth: 2,
        teamAsyncCoordinator: true,
        coordinatorPollIntervalMs: 600_000,
        teamMaxActiveDepth1: 5,
        teamMaxConcurrency: 5,
      },
      initialRunState: {
        status: 'running',
        deadlineAt: '2099-01-01T00:00:00Z',
        lastRunSeq: 5,
        throughPosition: '5' as EventPosition,
      },
      initialTurns: [
        {
          id: 't-1' as TurnId,
          runId,
          agentSessionId,
          inputMessageId: 'm-1' as MessageId,
          ordinal: 1,
          status: 'completed',
        },
      ],
      initialTeamState: {
        runId,
        concurrency: 5,
        members: [
          { id: 'main', parent: null, agentSessionId, status: 'completed', turnId: 't-1' as TurnId },
          { id: 'w1', parent: 'main', agentSessionId: w1Id, status: 'waiting' },
          { id: 'w2', parent: 'main', agentSessionId: w2Id, status: 'waiting' },
        ],
        tasks: [
          { memberId: 'w1', task: 'Challenge 1', status: 'waiting' },
          { memberId: 'w2', task: 'Challenge 2', status: 'waiting' },
        ],
        inbox: [],
        plan: {
          plannerAgentSessionId: agentSessionId,
          decision: 'team',
          reason: 'Wave 1 with concurrency 5',
          plannedAt: TEST_TS,
        },
      },
      initialWorkerEnvs: [
        [w1Id, 'ag_w1_conc' as AgentId],
        [w2Id, 'ag_w2_conc' as AgentId],
      ],
      initialTurnResults: [
        [
          't-1' as TurnId,
          {
            status: 'completed',
            turnId: 't-1' as TurnId,
            finalMessageId: 'm-main-1' as MessageId,
            usage: { inputTokens: 100, outputTokens: 50, accuracy: 'reported' },
          },
        ],
      ],
      async onResume(input, abortSignal, ctx) {
        if (abortSignal.aborted) {
          return {
            status: 'interrupted',
            turnId: input.turnId,
            reason: 'cancelled',
            unresolvedCallIds: [],
            usage: ctx.getRunState().chargedUsage,
          };
        }
        if (input.agentSessionId === w2Id) {
          w2StartedResolve();
          await w2Gate;
        }
        const memberLabel =
          ctx.getTeamState()?.members.find((m) => m.agentSessionId === input.agentSessionId)?.id ?? 'main';
        if (input.agentSessionId === agentSessionId && !mainSpawnedBackfill) {
          mainSpawnedBackfill = true;
          ctx.surfaceItems.push(
            ...makeSpawnTeamSurfaceItems(input.turnId, {
              reason: 'Backfill 1 worker with smaller concurrency',
              concurrency: 2,
              members: [{ id: 'w3', parent: 'main', workSubpath: 'chal-3', task: 'Challenge 3' }],
              includeAssistantCall: false,
            }),
          );
        } else if (memberLabel === 'w3') {
          w2Release();
        }
        return ctx.completeTurn(input, `DONE:${memberLabel}`);
      },
    });

    const driving = h.loop.drive(runId, new AbortController().signal);
    await w2Started;
    await driving;

    expect(h.getRunState().status).toBe('completed');
    const plannedBackfill = h.committed
      .flatMap((c) => c.events)
      .find((e) => e.type === 'run.team.planned' && e.payload.team?.members.some((m) => m.id === 'w3'));
    expect(plannedBackfill?.type).toBe('run.team.planned');
    if (plannedBackfill?.type === 'run.team.planned') {
      expect(plannedBackfill.payload.team?.concurrency).toBe(2);
    }
    expect(h.getTeamState()?.concurrency).toBe(5);
    expect(h.getTeamState()?.members.map((m) => `${m.id}:${m.status}`)).toEqual([
      'main:completed',
      'w1:completed',
      'w2:completed',
      'w3:completed',
    ]);
  });
});
