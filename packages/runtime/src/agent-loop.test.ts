import { describe, expect, it, vi } from 'vitest';
import type {
  AgentId,
  AgentSessionId,
  AssistantMessage,
  CommandId,
  ContextAssembly,
  ContextComposer,
  EventId,
  EventIntent,
  EventPosition,
  MessageId,
  ModelAttemptState,
  ModelGateway,
  ModelResponse,
  ProviderBinding,
  RequestId,
  RunConfig,
  RunId,
  RunState,
  RuntimeEvent,
  SessionId,
  ToolExecutor,
  ToolRegistry,
  Turn,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { createAgentLoop, modelRetryDelayMs } from './agent-loop.js';
import * as compaction from './compaction.js';
import * as toolResultPruning from './tool-result-pruning.js';

const retry = { modelMaxAttemptsPerCall: 3, toolMaxAttemptsPerCall: 1, baseDelayMs: 2000, maxDelayMs: 5000 };

it('uses 2s and 4s retry backoff with bounded injectable jitter', () => {
  expect([1, 2].map((attempt) => modelRetryDelayMs(retry, attempt, undefined, () => 0.5))).toEqual([
    2000, 4000,
  ]);
  expect([0, 1].map((random) => modelRetryDelayMs(retry, 1, undefined, () => random))).toEqual([1700, 2300]);
  expect([0, 1].map((random) => modelRetryDelayMs(retry, 2, undefined, () => random))).toEqual([3400, 4600]);
  expect(modelRetryDelayMs(retry, 3, undefined, () => 1)).toBe(5000);
});

it('uses Retry-After directly, including zero and a delay above the backoff cap', () => {
  for (const delay of [0, 1000, 15000]) expect(modelRetryDelayMs(retry, 2, delay, () => 1)).toBe(delay);
  expect(modelRetryDelayMs(retry, 2, 86_400_000, () => 1)).toBe(86_400_000);
});

it('treats Retry-After as a lower bound for transient provider retries in agent-first runs', () => {
  const autonomousRetry = { ...retry, toolOutcomePolicy: 'agent_first' as const };
  expect(modelRetryDelayMs(autonomousRetry, 2, 0, () => 0.5, true)).toBe(4000);
  expect(modelRetryDelayMs(autonomousRetry, 2, 15000, () => 0.5, true)).toBe(15000);
  expect(modelRetryDelayMs(autonomousRetry, 2, 86_400_000, () => 0.5, true)).toBe(86_400_000);
  expect(modelRetryDelayMs(retry, 2, 0, () => 0.5, true)).toBe(0);
});

describe('workerSoftCheckpointMs reminder', () => {
  async function runWithClock(
    agentDepth: number,
    stepClockMs: readonly number[],
    options?: {
      failSoftCheckpoint?: boolean;
      progress?: boolean;
      checkpointMs?: number;
      restoredProgress?: Turn['workerProgress'];
      interruptFirst?: 'delivery' | 'parent' | 'unknown';
      steerAt?: 'model' | 'tool';
      withdraw?: boolean;
      oneSoftCheckpoint?: true;
      inputTokens?: () => number;
      thresholdTokens?: number;
      beforeModel?: () => void;
    },
  ) {
    let seq = 0;
    let clockIdx = 0;
    const nowIso = () => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + (stepClockMs[clockIdx] ?? 0)).toISOString();
    const runId = 'run-sc' as RunId;
    const workspaceId = 'ws-sc' as WorkspaceId;
    const sessionId = 'sess-sc' as SessionId;
    const agentId = 'ag-sc' as AgentId;
    const agentSessionId = 'as-sc' as AgentSessionId;
    const turnId = 'turn-sc' as TurnId;
    const route = { kind: 'agent_session' as const, workspaceId, sessionId, runId, agentId, agentSessionId };
    const config: RunConfig = {
      modeRef: 'review@1',
      model: { providerId: 'fixture', modelId: 'fixed', profileRef: 'prof' },
      agentDepth,
      workerSoftCheckpointMs: options?.checkpointMs ?? 900_000,
      ...(options?.thresholdTokens ? { compaction: { thresholdTokens: options.thresholdTokens } } : {}),
      ...(options?.oneSoftCheckpoint ? { workerSoftCheckpointOnce: true } : {}),
      policyVersion: 'default-v1' as RunConfig['policyVersion'],
      toolSetVersion: '1',
      limits: {
        maxModelAttempts: 120,
        subagentMaxModelAttempts: 120,
        maxToolCalls: 120,
        maxSteps: 250,
        maxTotalTokens: 100_000,
        wallTimeMs: 0,
        modelTimeoutMs: 10_000,
        toolTimeoutMs: 10_000,
        maxParallelTools: 1,
      },
      retry,
      responses: { storage: 'local_stateless' },
    };
    let turn: Turn = {
      id: turnId,
      runId,
      agentSessionId,
      inputMessageId: 'msg-in' as MessageId,
      ordinal: 1,
      status: 'running',
      startedAt: nowIso(),
      ...(options?.restoredProgress ? { workerProgress: options.restoredProgress } : {}),
    };
    const attempts: ModelAttemptState[] = [];
    const appended: EventIntent[] = [];
    let lastAssistant: AssistantMessage | undefined;
    let invokeCount = 0;
    const order: string[] = [];
    const steerWorker = () =>
      loop.steer(agentSessionId, 'steer-worker' as CommandId, {
        type: 'run.steer',
        runId,
        agentSessionId,
        source: 'main',
        content: 'Use the corrected target.',
      });

    const binding: ProviderBinding = {
      profileId: 'prof',
      profileRevision: '1',
      endpointFingerprint: 'ep',
      credentialScopeRef: 'cred',
      modelId: 'fixed',
      codecId: 'openai-responses',
      codecVersion: 1,
      compatibilityKey: 'compat',
      capabilityDigest: 'cap',
    };

    const composer: ContextComposer = {
      async assemble() {
        return {
          messages: [],
          binding,
          responses: {
            version: 1,
            binding,
            epochId: 'ep-1',
            decision: { kind: 'full_reset', reason: 'initial' },
            fullInputDigest: 'fd',
            configurationDigest: 'cd',
            replaySources: [],
            transport: { mode: 'stateless' },
            fullInput: [],
          },
          tools: [],
          model: config.model,
          surfaceSeq: 1,
          selectedMessageIds: [],
          omittedMessageIds: [],
          providerVersions: {},
          estimate: { inputTokens: options?.inputTokens?.() ?? 100, accuracy: 'conservative_estimate' },
          outputReserve: 1024,
          assemblyHash: 'ah',
          warnings: [],
        } as unknown as ContextAssembly;
      },
      async rebuildAfterOverflow(req) {
        return composer.assemble(req);
      },
    };

    const gateway: ModelGateway = {
      async describe() {
        return {
          binding,
          capabilities: {
            contextWindow: 128_000,
            maxOutputTokens: 4096,
            tools: true,
            parallelToolCalls: true,
            structuredOutput: false,
            streaming: false,
            images: false,
            files: false,
            responses: { stateful: false, reasoning: false },
          } as unknown as Awaited<ReturnType<ModelGateway['describe']>>['capabilities'],
        };
      },
      async execute(request, invocation): Promise<ModelResponse> {
        options?.beforeModel?.();
        invokeCount += 1;
        if (invokeCount < stepClockMs.length) {
          if (options?.steerAt === 'model') {
            const interrupt = () =>
              loop.interruptForDelivery(
                agentSessionId,
                options.interruptFirst === 'unknown'
                  ? undefined
                  : {
                      kind: 'steer',
                      status: 'accepted',
                      actor: { kind: 'user', id: 'local' },
                      agentSessionId,
                      commandId: 'local-user',
                      key: 'delivery-id',
                      memberId: 'w1',
                      content: 'New instruction',
                      position: '1' as EventPosition,
                    },
              );
            if (options.interruptFirst === 'delivery' || options.interruptFirst === 'unknown') interrupt();
            await steerWorker();
            if (options.interruptFirst === 'parent') interrupt();
            expect(invocation.signal.aborted).toBe(true);
            invocation.signal.throwIfAborted();
          }
          clockIdx = invokeCount;
          return {
            requestId: request.id,
            providerResponseId: 'resp-1',
            content: [],
            toolCalls: [
              {
                outputIndex: 0,
                providerCallId: 'pc-1',
                toolName: 'noop',
                arguments: { kind: 'json', value: {} },
              },
            ],
            continuation: { mode: 'stateless' } as unknown as ModelResponse['continuation'],
            turnDisposition: 'continue',
            finishReason: 'tool_calls',
            usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
          };
        }
        order.push('next model request');
        return {
          requestId: request.id,
          providerResponseId: 'resp-2',
          content: [
            {
              type: 'text',
              text:
                options?.steerAt && order.includes('steering recorded') ? 'Corrected target used' : 'DONE',
            },
          ],
          toolCalls: [],
          continuation: { mode: 'stateless' } as unknown as ModelResponse['continuation'],
          turnDisposition: 'final',
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
        };
      },
      async generate(request, options) {
        return gateway.execute(request, options);
      },
      async *stream() {},
    };

    const executor: ToolExecutor = {
      async executeBatch(batch) {
        if (options?.steerAt === 'tool') {
          await steerWorker();
          if (options.withdraw) {
            expect(loop.withdrawSteering(agentSessionId, runId, 'another')).toBe(false);
            expect(loop.withdrawSteering(agentSessionId, runId, 'steer-worker')).toBe(true);
            expect(loop.withdrawSteering(agentSessionId, runId, 'steer-worker')).toBe(false);
          }
          expect(batch.signal.aborted).toBe(false);
          expect(order).not.toContain('steering recorded');
          order.push('tool batch settled');
        }
        if (options?.progress)
          turn = { ...turn, workerProgress: { since: nowIso(), checkpointLevel: 0, recentResults: [] } };
        return { status: 'settled', callIds: [] };
      },
      async recover() {
        return { status: 'settled', callIds: [] };
      },
    };

    const loop = createAgentLoop({
      logger: { info() {}, error() {} },
      environment: {
        async load() {
          return {
            route,
            config,
            membership: {
              runId,
              agentSessionId,
              agentId,
              role: 'worker',
              teamMemberId: 'w1',
              config,
            },
            workingDirectory: 'file:///w',
          };
        },
      },
      state: {
        async run(): Promise<RunState> {
          return {
            runId,
            status: 'running',
            deadlineAt: '2099-01-01T00:00:00Z',
            lastRunSeq: 1,
            throughPosition: '1' as EventPosition,
            activeTurnIds: [turnId],
            blockedTurnIds: [],
            unresolvedCallIds: [],
            modelAttempts: attempts.length,
            toolCallsStarted: 0,
            stepsStarted: 0,
            chargedUsage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
            reservedTokens: 0,
          };
        },
        async turn() {
          return turn;
        },
        async turns() {
          return [turn];
        },
        async ownedAgentSessions() {
          return [];
        },
        async turnResult() {
          return null;
        },
        async steps() {
          return [];
        },
        async modelAttempts() {
          return attempts;
        },
        async pendingTools() {
          return [];
        },
      },
      surface: {
        async read() {
          return {
            agentSessionId,
            projectionVersion: 2,
            lastStreamSeq: 1,
            throughPosition: '1' as EventPosition,
            generation: 1,
            groups: [],
            continuations: [],
            pendingRequestIds: [],
            items: [],
          };
        },
      },
      journal: {
        event(type, eventScope, payload) {
          return {
            id: `ev-${++seq}` as EventId,
            type,
            eventVersion: 1,
            scope: eventScope,
            occurredAt: nowIso(),
            causationId: null,
            payload,
          } as EventIntent;
        },
        async receipt() {
          return null;
        },
        async append(key, events) {
          if (options?.failSoftCheckpoint && key.includes(':soft-checkpoint:')) {
            throw new Error('simulated soft checkpoint rejection');
          }
          appended.push(...events);
          for (const ev of events) {
            if (ev.type === 'message.user.added' && ev.payload.steeringSource === 'main')
              order.push('steering recorded');
            if (
              ev.type === 'message.user.added' &&
              ev.payload.message.runtimeReminder === 'worker_checkpoint'
            )
              turn = {
                ...turn,
                workerProgress: {
                  since: turn.workerProgress?.since ?? turn.startedAt!,
                  checkpointLevel: ev.payload.checkpointLevel!,
                  lastReminderAt: nowIso(),
                  recentResults: [],
                },
              };
            if (ev.type === 'model.failed') {
              const idx = attempts.findIndex((a) => a.stepId === ev.payload.stepId);
              if (idx >= 0) {
                attempts[idx] = { ...attempts[idx]!, status: 'failed', error: ev.payload.error };
              }
            }
            if (ev.type === 'turn.completed') turn = { ...turn, status: 'completed' };
            if (ev.type === 'message.assistant.added') lastAssistant = ev.payload.message;
            if (ev.type === 'model.responded') {
              const idx = attempts.findIndex((a) => a.stepId === ev.payload.stepId);
              if (idx >= 0) {
                attempts[idx] = {
                  status: 'responded',
                  stepId: ev.payload.stepId,
                  request: attempts[idx]!.request,
                  response: ev.payload.response,
                  assistant: lastAssistant ?? {
                    id: 'asst-fallback' as MessageId,
                    agentSessionId,
                    runId,
                    turnId,
                    role: 'assistant',
                    content: [],
                    toolCalls: [],
                  },
                };
              }
            } else if (ev.type === 'model.requested') {
              attempts.push({
                status: 'requested',
                stepId: ev.payload.stepId,
                request: ev.payload.request,
              });
            }
          }
          return {
            commandId: `cmd-${seq}` as CommandId,
            events: events as unknown as readonly RuntimeEvent[],
            lastPosition: String(seq) as EventPosition,
            deduplicated: false,
          };
        },
      },
      clock: {
        now: nowIso,
        async delay() {},
      },
      composer,
      gateway,
      executor,
      registry: {
        async snapshot() {
          return { version: '1', definitions: [] };
        },
        async resolve() {
          return {
            definition: {
              name: 'noop',
              version: '1',
              description: 'noop',
              effects: 'read',
              source: { kind: 'builtin' },
              inputSchema: {},
              supportsIdempotencyKey: false,
              supportsReconcile: false,
              concurrency: 'parallel_safe',
              timeoutMs: 1000,
            },
            handler: {
              async invoke() {
                return { effect: 'none', outcome: { status: 'success', content: [] } };
              },
            },
          };
        },
      } as unknown as ToolRegistry,
      hash: () => 'h',
      id: () => `id-${++seq}` as RequestId,
    });

    const result = await loop.resume(
      { ...route, turnId, inputMessageId: turn.inputMessageId },
      new AbortController().signal,
    );
    return {
      result,
      appended,
      order,
      lastAssistant,
      softCheckpoints: appended.filter(
        (ev): ev is Extract<EventIntent, { type: 'message.user.added' }> =>
          ev.type === 'message.user.added' &&
          JSON.stringify(ev.payload.message.content).includes('[Soft Checkpoint'),
      ),
    };
  }

  it.each([
    ['steady progress', Array.from({ length: 26 }, (_, i) => 4 * i), true, 0],
    ['no progress', Array.from({ length: 101 }, (_, i) => i), false, 3],
    ['delayed wake', [0, 60, 60, 60, 60], false, 1],
  ] as const)('worker progress replay: %s', async (_label, steps, progress, expected) => {
    const run = await runWithClock(
      1,
      steps.map((m) => m * 60000),
      { checkpointMs: 300000, progress },
    );
    expect(run.result.status).toBe('completed');
    expect(run.softCheckpoints).toHaveLength(expected);
    if (expected === 3) expect(run.softCheckpoints.map((e) => e.payload.checkpointLevel)).toEqual([1, 2, 3]);
  });
  it('resumes an existing stall and respects disabled checkpoints', async () => {
    const restoredProgress = {
      since: '2026-01-01T00:00:00Z',
      checkpointLevel: 2,
      lastReminderAt: '2026-01-01T00:15:00Z',
      recentResults: [],
    };
    const run = await runWithClock(1, [0, 1200000, 1800000], { checkpointMs: 300000, restoredProgress });
    expect(run.softCheckpoints.map((e) => e.payload.checkpointLevel)).toEqual([3]);
    expect((await runWithClock(1, [0, 3600000], { checkpointMs: 0 })).softCheckpoints).toHaveLength(0);
  });
  it.each(['delivery', 'parent', 'unknown'] as const)(
    'preserves the first steering cause: %s',
    async (interruptFirst) => {
      const run = await runWithClock(1, [0, 0], { steerAt: 'model', interruptFirst });
      expect(run.appended.find((e) => e.type === 'model.failed')?.payload.error).toMatchObject({
        code: 'steered',
        steering:
          interruptFirst === 'parent'
            ? { source: 'parent', commandId: 'steer-worker' }
            : interruptFirst === 'delivery'
              ? { source: 'user', commandId: 'local-user', deliveryKey: 'delivery-id' }
              : { source: 'unknown' },
      });
    },
  );
  it('withdraws only pending steering without interrupting tools or recording the message', async () => {
    const run = await runWithClock(1, [0, 0], { steerAt: 'tool', withdraw: true });
    expect(run.result.status).toBe('completed');
    expect(run.order).not.toContain('steering recorded');
  });

  it.each([
    { steerAt: 'model', order: ['steering recorded', 'next model request'] },
    { steerAt: 'tool', order: ['tool batch settled', 'steering recorded', 'next model request'] },
  ] as const)('applies a coordinator correction during $steerAt', async ({ steerAt, order }) => {
    const run = await runWithClock(1, [0, 0], { steerAt });
    expect(run.result.status).toBe('completed');
    expect(run.order).toEqual(order);
    expect(run.lastAssistant?.content).toEqual([{ type: 'text', text: 'Corrected target used' }]);
  });

  it('injects periodic steering soft checkpoint reminder for Depth-1 worker when threshold elapses and skips Depth-2 helper', async () => {
    const d1 = await runWithClock(1, [0, 960_000]);
    expect(d1.result.status).toBe('completed');
    expect(d1.softCheckpoints).toHaveLength(1);
    expect(d1.softCheckpoints[0]!.payload.steering).toBe(true);
    expect(JSON.stringify(d1.softCheckpoints[0]!.payload.message.content)).toContain('16m elapsed');

    const d2 = await runWithClock(2, [0, 1_800_000]);
    expect(d2.result.status).toBe('completed');
    expect(d2.softCheckpoints).toHaveLength(0);
  });

  it('keeps the worker turn running cleanly when soft checkpoint append fails', async () => {
    const res = await runWithClock(1, [0, 960_000], { failSoftCheckpoint: true });
    expect(res.result.status).toBe('completed');
    expect(res.softCheckpoints).toHaveLength(0);
  });

  it('gives new nested Workers the default soft checkpoint after 15 minutes', async () => {
    const run = await runWithClock(2, [0, 900_000], { oneSoftCheckpoint: true });
    expect(run.result.status).toBe('completed');
    expect(run.softCheckpoints).toHaveLength(1);
    expect(run.softCheckpoints[0]!.payload.steering).toBe(true);
  });

  it('tries local retention without forcing emergency pruning or a blocking summary when the request still fits', async () => {
    const prune = vi
      .spyOn(toolResultPruning, 'persistToolResultPruning')
      .mockResolvedValue({ changed: false, prunedCalls: 0 });
    const summarize = vi
      .spyOn(compaction, 'autoCompactSurface')
      .mockResolvedValue({ compacted: false, reason: 'preflight_window_insufficient' });
    try {
      const run = await runWithClock(1, [0, 0], {
        thresholdTokens: 80_000,
        inputTokens: () => 90_000,
        beforeModel: () => expect(summarize.mock.calls.every(([, input]) => input.localOnly)).toBe(true),
      });
      expect(run.result.status).toBe('completed');
      expect(summarize).toHaveBeenCalled();
      expect(prune.mock.calls.every(([, input]) => !input.emergency)).toBe(true);
      const starts = run.appended.filter((e) => e.type === 'compaction.started');
      const ends = run.appended.filter((e) => e.type === 'compaction.completed');
      expect(starts.length).toBeGreaterThan(0);
      expect(starts.map((e) => e.payload.operationId)).toEqual(ends.map((e) => e.payload.operationId));
      expect(ends[0]!.payload).toMatchObject({ outcome: 'skipped', attempts: 0 });
    } finally {
      prune.mockRestore();
      summarize.mockRestore();
    }
  });
});
