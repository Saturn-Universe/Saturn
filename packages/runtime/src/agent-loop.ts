import {
  BudgetError,
  ContextWindowError,
  contextCompactionThreshold,
  defaultModelTotalTimeoutMs,
  DEFAULT_SUBAGENT_WALL_TIME_MS,
  earlierDeadline,
  isLimited,
  maxModelReasoningSummaryLength,
  modelReasoningSummary,
  modelTokenBudget,
  modelTokenBudgets,
  reportDiagnostic,
  resolveSubagentMaxModelAttempts,
  resolveSubagentWallTimeMs,
  rewriteModelRequest,
  RuntimeError,
  slimModelRequest,
  teamChildReport,
  teamReportContext,
  TokenEstimateCalibration,
  turnStartBudget,
  validateStartedRun,
  waitForOperation,
  workerCheckpointLevel,
} from '@saturn-universe/core';
import type {
  AgentLoop,
  ContextAssembly,
  ExecutionEnvironment,
  AgentExecutionScope,
  RunConfig,
  RunState,
  LoggerPort,
  AgentInput,
  AgentResult,
  ExecutionEnvironmentReader,
  RuntimeStateReader,
  RuntimeJournal,
  RuntimeClock,
  ContextComposer,
  ModelGateway,
  ToolExecutor,
  ToolRegistry,
  SurfaceReader,
  ModelRequest,
  ModelResponse,
  ModelInvocationOptions,
  ModelStreamEvent,
  ModelAttemptState,
  ModelError,
  SteeringCause,
  Delivery,
  ModelGatewayError,
  PersistedModelRequest,
  ToolCall,
  ToolBatchInput,
  MessageId,
  StepId,
  RequestId,
  Hash,
  RuntimeFailure,
  RuntimeHooks,
  EventIntent,
  EventId,
  BudgetUsage,
  LiveAgentTelemetry,
  Usage,
  HostCommand,
  CommandId,
  RunId,
  AgentSessionId,
  TeamChildWait,
} from '@saturn-universe/core';
import {
  autoCompactSurface,
  commitAutoCompaction,
  prepareAutoCompaction,
  resolveAutoCompactionOptions,
  type AutoCompactionOptions,
} from './compaction.js';
import { BackgroundCompaction, CompactionCache, hasPayloadPressure } from './background-compaction.js';
import { ContextTrace, InvocationTrace } from './request-trace.js';
import { assessToolProgress } from './tool-progress.js';
import { workerStopReason } from './team-loop.js';
import { hostSuspension } from './host-suspension.js';
import { persistToolResultPruning } from './tool-result-pruning.js';

type LiveAgentState = Omit<LiveAgentTelemetry, 'memberId' | 'agentSessionId' | 'reasoningSummary'>;
export type LiveAgentUpdate = {
  [K in keyof LiveAgentState]?: LiveAgentState[K] | undefined;
} & { readonly reasoningDelta?: string; readonly resetReasoning?: boolean };

export interface AgentLoopDependencies {
  checkRunResources?(input: AgentInput, signal: AbortSignal): Promise<void>;
  logger: LoggerPort;
  environment: ExecutionEnvironmentReader;
  state: RuntimeStateReader;
  surface: SurfaceReader;
  journal: RuntimeJournal;
  clock: RuntimeClock;
  composer: ContextComposer;
  gateway: ModelGateway;
  hooks?: (config: RunConfig, environment: ExecutionEnvironment) => RuntimeHooks;
  executor: ToolExecutor;
  registry: ToolRegistry;
  hash: Hash;
  id(): string;
  random?: () => number;
  allowsRemoteInput?: (runId: RunId, agentSessionId: AgentSessionId) => Promise<boolean>;
  autoCompaction?: boolean | AutoCompactionOptions;
  compactionCache?: CompactionCache;
  liveText?: {
    append(input: AgentInput, delta: Extract<ModelStreamEvent, { type: 'text_delta' }>): void;
    clear(requestId: RequestId): void;
  };
  liveAgents?: {
    update(input: AgentInput, patch: LiveAgentUpdate): void;
    clearAgent(input: AgentInput): void;
  };
}

export function modelRetryDelayMs(
  retry: RunConfig['retry'],
  attempt: number,
  retryAfterMs: number | undefined,
  random = Math.random,
  transientProviderFailure = false,
): number {
  const responseDelay = retryAfterMs === undefined ? undefined : Math.max(0, retryAfterMs);
  if (retryAfterMs !== undefined && (!transientProviderFailure || retry.toolOutcomePolicy !== 'agent_first'))
    return responseDelay!;
  const minimum = transientProviderFailure ? (retry.transportBaseDelayMs ?? 2_000) : retry.baseDelayMs;
  const maximum = transientProviderFailure ? (retry.transportMaxDelayMs ?? 30_000) : retry.maxDelayMs;
  const base = Math.min(maximum, minimum * 2 ** (attempt - 1));
  const sample = Math.max(0, Math.min(1, random()));
  const backoffMs = Math.min(maximum, Math.round(base * (0.85 + 0.3 * sample)));
  return responseDelay === undefined ? backoffMs : Math.max(backoffMs, responseDelay);
}

function isTransientProviderFailure(code: ModelError['code']): boolean {
  return (
    code === 'rate_limit' ||
    code === 'provider_internal' ||
    code === 'transport' ||
    code === 'timeout' ||
    code === 'native_capture_incomplete' ||
    code === 'MODEL_STREAM_INCOMPLETE'
  );
}

function completeCallInTruncatedResponse(
  response: ModelResponse,
  call: ModelResponse['toolCalls'][number],
): boolean {
  const item = response.continuation.outputItems[call.outputIndex];
  return (
    call.arguments.kind === 'json' &&
    item?.kind === 'function_call' &&
    (item.value.status === 'completed' ||
      (item.value.status === undefined && response.continuation.capture.source === 'sdk'))
  );
}

function recoverableModelResponse(response: ModelResponse, hash: Hash): ModelResponse {
  const { finishReason, continuation } = response;
  if (finishReason !== 'length' && finishReason !== 'content_filter') return response;
  const { structuredOutput: _partial, ...rest } = response;
  if (finishReason === 'content_filter') {
    return {
      ...rest,
      content: [],
      toolCalls: [],
      turnDisposition: 'continue',
      continuation: {
        ...continuation,
        outputItems: [],
        outputDigest: hash([]),
        providerMetadata: { responseId: continuation.responseId },
      },
    };
  }
  const completeCalls = new Map(
    response.toolCalls
      .filter((call) => completeCallInTruncatedResponse(response, call))
      .map((call) => [call.outputIndex, call]),
  );
  const toolCalls: ModelResponse['toolCalls'][number][] = [];
  let outputIndex = 0;
  const outputItems = continuation.outputItems.filter((item, index) => {
    if (item.kind === 'function_call') {
      const call = completeCalls.get(index);
      if (!call) return false;
      toolCalls.push({ ...call, outputIndex });
    }
    outputIndex++;
    return true;
  });
  return {
    ...rest,
    toolCalls,
    turnDisposition: toolCalls.length ? 'tool_calls' : 'continue',
    continuation: {
      ...continuation,
      outputItems,
      outputDigest: hash(outputItems.map((item) => item.value)),
    },
  };
}

type ContextBuild =
  | { assembly: ContextAssembly; error?: undefined }
  | { assembly?: undefined; error: BudgetError };

function isContextBudgetError(error: unknown): error is BudgetError {
  return (
    error instanceof BudgetError &&
    ['CONTEXT_BUDGET_EXCEEDED', 'CONTINUATION_BUDGET_EXCEEDED'].includes(error.code)
  );
}

function changedModelInput(
  next: Pick<PersistedModelRequest, 'responses'>,
  previous: PersistedModelRequest,
): boolean {
  return (
    next.responses.fullInputDigest !== previous.responses.fullInputDigest ||
    next.responses.configurationDigest !== previous.responses.configurationDigest
  );
}

function modelAssembly(assembly: ContextAssembly) {
  return {
    binding: assembly.binding,
    messages: assembly.messages,
    responses: assembly.responses,
    tools: assembly.tools,
    maxOutputTokens: assembly.outputReserve,
    budget: {
      estimatedInputTokens: assembly.estimate.inputTokens,
      reservedTotalTokens: assembly.estimate.inputTokens + assembly.outputReserve,
      accuracy: assembly.estimate.accuracy,
      ...(assembly.windowInputTokens === undefined ? {} : { windowInputTokens: assembly.windowInputTokens }),
    },
    context: {
      surfaceSeq: assembly.surfaceSeq,
      selectedMessageIds: assembly.selectedMessageIds,
      assemblyHash: assembly.assemblyHash,
      providerVersions: assembly.providerVersions,
    },
  };
}

type SteeringCommand = Extract<HostCommand, { type: 'run.steer' }> & { readonly source?: 'main' };
interface TurnSteering {
  readonly input: AgentInput;
  readonly pending: Map<CommandId, SteeringCommand>;
  consuming?: CommandId | undefined;
  accepting: boolean;
  attempt?: ((cause: SteeringCause) => void) | undefined;
}

function deliveryCause(delivery: Delivery): SteeringCause {
  const { actor, commandId, key } = delivery;
  const source =
    actor.kind === 'user'
      ? 'user'
      : actor.kind === 'agent'
        ? 'parent'
        : actor.kind === 'runtime'
          ? 'system'
          : 'unknown';
  return { source, commandId, deliveryKey: key };
}

export function createAgentLoop(d: AgentLoopDependencies) {
  const steering = new Map<AgentSessionId, TurnSteering>();
  const compactionCache = d.compactionCache ?? new CompactionCache();
  const background = new BackgroundCompaction(compactionCache);
  const calibration = new TokenEstimateCalibration(d.hash);

  async function execute(input: AgentInput, signal: AbortSignal): Promise<AgentResult> {
    const previous = steering.get(input.agentSessionId);
    const turn: TurnSteering = {
      input,
      pending: previous?.input.turnId === input.turnId ? previous.pending : new Map(),
      accepting: !signal.aborted,
    };
    steering.set(input.agentSessionId, turn);
    let result: AgentResult | undefined;
    try {
      result = await executeTurn(input, signal, turn);
      return result;
    } finally {
      background.finish(
        input.agentSessionId,
        input.turnId,
        result?.status === 'completed' && !signal.aborted,
      );
      turn.accepting = false;
      if (steering.get(input.agentSessionId) === turn && (result?.status !== 'paused' || !turn.pending.size))
        steering.delete(input.agentSessionId);
      d.liveAgents?.clearAgent(input);
    }
  }

  async function appendSteering(turn: TurnSteering, route: AgentExecutionScope): Promise<void> {
    for (const [commandId, command] of [...turn.pending]) {
      if (!turn.pending.has(commandId)) continue;
      // Withdrawal cannot race the durable append once consumption has begun.
      turn.consuming = commandId;
      await d.journal.append(
        `steer:${commandId}`,
        [
          d.journal.event('message.user.added', route, {
            steering: true,
            steeringSource: command.source ?? 'user',
            steeringId: commandId,
            message: {
              id: d.id() as MessageId,
              agentSessionId: route.agentSessionId,
              runId: route.runId,
              turnId: turn.input.turnId,
              role: 'user',
              content: [{ type: 'text', text: command.content }],
            },
          }),
        ],
        undefined,
        command,
      );
      turn.pending.delete(commandId);
      turn.consuming = undefined;
    }
  }

  async function drainDeliveries(
    input: AgentInput,
    route: AgentExecutionScope,
    pending: NonNullable<import('@saturn-universe/core').RunState['deliveries']>,
  ) {
    for (const delivery of pending) {
      if (delivery.status !== 'accepted' || delivery.agentSessionId !== input.agentSessionId) continue;
      const allowed =
        !('memberId' in delivery.actor) || (await d.allowsRemoteInput?.(input.runId, input.agentSessionId));
      const cause = deliveryCause(delivery);
      const event = allowed
        ? d.journal.event('message.user.added', route, {
            deliveryKey: delivery.key,
            ...(delivery.kind === 'steer'
              ? {
                  steering: true,
                  steeringId: delivery.commandId,
                  steeringSource: cause.source === 'parent' ? 'main' : cause.source,
                }
              : {}),
            message: {
              id: d.id() as MessageId,
              role: 'user',
              runId: input.runId,
              turnId: input.turnId,
              agentSessionId: input.agentSessionId,
              content: [{ type: 'text', text: delivery.content }],
            },
          })
        : d.journal.event(
            'run.delivery.closed',
            { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
            { key: delivery.key },
          );
      await d.journal.append('deliver:' + delivery.key, [event], undefined, delivery.key, delivery.actor);
    }
  }

  async function executeTurn(
    input: AgentInput,
    signal: AbortSignal,
    steering: TurnSteering,
  ): Promise<AgentResult> {
    const env = await d.environment.load(input.runId, input.agentSessionId);
    const { route, config } = env;
    const workerId = env.membership?.role === 'worker' ? env.membership.teamMemberId : undefined;
    const asyncMemberId = config.teamAsyncWorkers ? workerId : undefined;
    const previous = await d.state.turnResult(input.turnId);
    if (previous && previous.status !== 'paused') return previous;
    const entry = await d.state.run(input.runId);
    if (entry.status === 'cancelling' || signal.aborted)
      return interrupt(input, 'cancelled', undefined, signal);
    const hooks = d.hooks?.(config, env);
    const startedRun = validateStartedRun(entry, config.limits);
    let turn = await d.state.turn(input.turnId);
    const beforeStart = turn.status === 'queued' ? await d.state.run(input.runId) : undefined;
    if (beforeStart?.status === 'running') {
      const checkTurnBudget = (run: RunState) =>
        turnStartBudget(run, input.agentSessionId, config.limits.maxTurns, config.workerLimits?.maxTurns);
      const exhausted = checkTurnBudget(beforeStart);
      if (exhausted) return interrupt(input, 'limit', exhausted);
      try {
        await d.journal.append(`turn:${input.turnId}:start`, [
          d.journal.event('turn.started', route, { turnId: input.turnId, startedAt: d.clock.now() }),
        ]);
      } catch (error) {
        if (error instanceof RuntimeError && error.code === 'RUN_BUDGET_EXCEEDED') {
          const budget = checkTurnBudget(await d.state.run(input.runId));
          if (budget) return interrupt(input, 'limit', budget);
        }
        throw error;
      }
      turn = await d.state.turn(input.turnId);
    }
    if (d.liveAgents)
      d.liveAgents.update(input, {
        phase: 'idle',
        stepCount: (await d.state.steps(input.turnId)).at(-1)?.ordinal ?? 0,
      });
    const deadlineAt = earlierDeadline(startedRun.deadlineAt, turn.deadlineAt);
    const subagentWall = resolveSubagentWallTimeMs(config.limits);
    const limitWallTimeMs =
      turn.deadlineAt && isLimited(subagentWall)
        ? subagentWall
        : isLimited(config.limits.wallTimeMs)
          ? config.limits.wallTimeMs
          : undefined;
    let lastWireRequest: ModelRequest | undefined;
    const turnStartedAtMs = Date.parse(turn.startedAt ?? d.clock.now());
    let lastCheckpointKey: string | undefined;
    while (true) {
      const run = await d.state.run(input.runId);
      if (run.status === 'cancelling' || signal.aborted)
        return interrupt(input, 'cancelled', undefined, signal);
      if (deadlineAt && Date.parse(d.clock.now()) >= Date.parse(deadlineAt))
        return interrupt(input, 'timeout', elapsedBudget(limitWallTimeMs, deadlineAt));
      turn = await d.state.turn(input.turnId);
      if (turn.status === 'paused') {
        const paused = await d.state.turnResult(turn.id);
        if (paused?.status === 'paused') return paused;
        continue;
      }
      if (d.checkRunResources) await d.checkRunResources(input, signal);
      const attempts = await d.state.modelAttempts(input.turnId);
      const last = attempts.at(-1);
      if (last?.status === 'requested') {
        await failAttempt(input, last, {
          code: 'response_not_committed',
          message: 'Uncommitted model response after recovery',
          retryable: true,
          outcomeUnknown: true,
        });
        continue;
      }
      if (last?.status === 'responded') {
        const result = await consumePreviousResponse(
          input,
          signal,
          last,
          attempts,
          config.executionPolicy === 'standard',
          route,
          steering,
          workerId,
          asyncMemberId,
        );
        if (result) return result;
        if (last.response.turnDisposition === 'final') steering.accepting = true;
      }
      // Executing a tool batch can take arbitrarily long. Read the queue after it settles.
      const ready = last?.status === 'responded' ? await d.state.run(input.runId) : run;
      if (ready.deliveries) await drainDeliveries(input, route, ready.deliveries);
      if (asyncMemberId) await drainChildReports(route, input, asyncMemberId);
      if (steering.pending.size) {
        if (signal.aborted || (await d.state.run(input.runId)).status === 'cancelling')
          return interrupt(input, 'cancelled', undefined, signal);
        try {
          await appendSteering(steering, route);
        } catch (error) {
          if (signal.aborted || (await d.state.run(input.runId)).status === 'cancelling')
            return interrupt(input, 'cancelled', undefined, signal);
          throw error;
        }
        if (steering.pending.size) continue;
      }
      const state = await d.state.run(input.runId);
      const isSubagentTurn = Boolean(
        turn.deadlineAt || env.membership?.role === 'worker' || env.membership?.searchBranchId !== undefined,
      );
      const softCheckpointMs = config.workerSoftCheckpointMs;
      const oneSoftCheckpoint = config.workerSoftCheckpointOnce === true;
      if (
        state.status === 'running' &&
        turn.status === 'running' &&
        isSubagentTurn &&
        (oneSoftCheckpoint || (config.agentDepth ?? 1) === 1) &&
        softCheckpointMs !== undefined &&
        softCheckpointMs > 0
      ) {
        // A tool or parent report may have advanced the durable clock while we waited.
        const latest = last?.status === 'responded' ? await d.state.turn(input.turnId) : turn;
        const nowMs = Date.parse(d.clock.now());
        const progress = latest.workerProgress;
        const since = oneSoftCheckpoint || !progress ? turnStartedAtMs : Date.parse(progress.since);
        const elapsedMs = nowMs - since;
        const hardLimitMs = deadlineAt ? Date.parse(deadlineAt) - turnStartedAtMs : Infinity;
        const onceAt =
          hardLimitMs <= softCheckpointMs
            ? Math.max(0, hardLimitMs - Math.min(120_000, hardLimitMs / 2))
            : softCheckpointMs;
        const level = oneSoftCheckpoint
          ? !progress?.lastReminderAt && elapsedMs >= onceAt
            ? 1
            : 0
          : workerCheckpointLevel(
              nowMs,
              softCheckpointMs,
              progress ?? { since: new Date(since).toISOString(), checkpointLevel: 0, recentResults: [] },
            );
        const checkpointKey = `turn:${input.turnId}:soft-checkpoint:${since}:${level}`;
        if (
          level &&
          checkpointKey !== lastCheckpointKey &&
          latest.status === 'running' &&
          !signal.aborted &&
          (!deadlineAt || nowMs < Date.parse(deadlineAt))
        ) {
          lastCheckpointKey = checkpointKey;
          const elapsedMin = Math.max(1, Math.round(elapsedMs / 60_000));
          try {
            await d.journal.append(checkpointKey, [
              d.journal.event('message.user.added', route, {
                steering: true,
                steeringSource: 'system',
                checkpointLevel: level,
                message: {
                  runtimeReminder: 'worker_checkpoint',
                  id: d.id() as MessageId,
                  agentSessionId: route.agentSessionId,
                  runId: route.runId,
                  turnId: input.turnId,
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text: `${oneSoftCheckpoint ? '[Soft Checkpoint]' : `[Soft Checkpoint · ${elapsedMin}m elapsed]`} Record the results you have verified and any remaining blockers. If progress has stalled, return a concise summary so the coordinator can decide how to proceed.`,
                    },
                  ],
                },
              }),
            ]);
          } catch (error) {
            d.logger.info(
              {
                runId: input.runId,
                turnId: input.turnId,
                code: error instanceof RuntimeError ? error.code : 'SOFT_CHECKPOINT_SKIPPED',
                error: error instanceof Error ? error.message : String(error),
              },
              'Skipped non-fatal worker soft checkpoint reminder',
            );
          }
        }
      }
      const subagentMaxAttempts = isSubagentTurn ? resolveSubagentMaxModelAttempts(config.limits) : 0;
      const tokenBudgets = modelTokenBudgets(state, config, input.agentSessionId);
      const counters: BudgetUsage[] = [
        ...(isLimited(config.limits.maxModelAttempts)
          ? [
              {
                resource: 'modelAttempts' as const,
                used: state.modelAttempts,
                max: config.limits.maxModelAttempts,
              },
            ]
          : []),
        ...(isLimited(subagentMaxAttempts)
          ? [
              {
                resource: 'modelAttempts' as const,
                used: attempts.filter((attempt) => attempt.status === 'responded').length,
                max: subagentMaxAttempts,
                scope: 'worker' as const,
              },
            ]
          : []),
        ...(isLimited(config.limits.maxSteps)
          ? [{ resource: 'steps' as const, used: state.stepsStarted, max: config.limits.maxSteps }]
          : []),
        ...tokenBudgets.map(({ usage, max, scope }) => modelTokenBudget(usage, max, undefined, scope)),
      ];
      const exhausted = counters.find(({ used, max }) => used >= max);
      if (exhausted) return interrupt(input, 'limit', exhausted);
      const planned = await planRequest(
        input,
        signal,
        route,
        config,
        attempts,
        deadlineAt,
        limitWallTimeMs,
        state.reservedTokens,
        hooks,
        lastWireRequest,
        turn.transportResumeRequestId,
        env.membership?.role === 'main' && env.membership.searchBranchId === undefined,
      );
      if (!planned) continue;
      if ('status' in planned) return planned;
      if (deadlineAt && Date.parse(d.clock.now()) >= Date.parse(deadlineAt))
        return interrupt(input, 'timeout', elapsedBudget(limitWallTimeMs, deadlineAt));
      const request = planned;
      lastWireRequest = request;
      const requestBudget = tokenBudgets
        .map(({ usage, max, scope }) =>
          modelTokenBudget(usage, max, request.budget.reservedTotalTokens, scope),
        )
        .find(({ required, max }) => required! > max);
      if (requestBudget) return interrupt(input, 'limit', requestBudget);
      try {
        if (steering.pending.size) continue;
        const result = await runModelAttempt(
          input,
          signal,
          env,
          request,
          deadlineAt,
          limitWallTimeMs,
          steering,
          attempts,
        );
        if (result) return result;
      } finally {
        steering.attempt = undefined;
        if (config.streamText) d.liveText?.clear(request.id);
      }
    }
  }

  async function consumePreviousResponse(
    input: AgentInput,
    signal: AbortSignal,
    last: Extract<ModelAttemptState, { status: 'responded' }>,
    attempts: readonly ModelAttemptState[],
    standard: boolean,
    route: AgentExecutionScope,
    steering: TurnSteering,
    workerId?: string,
    asyncMemberId?: string,
  ): Promise<AgentResult | undefined> {
    const reason = last.response.finishReason;
    const outputLimit = () =>
      interrupt(input, 'limit', {
        resource: 'modelOutput',
        used: last.response.usage.outputTokens,
        max: last.request.maxOutputTokens,
      });
    // A response recorded by an older Host may already contain untrimmed tool requests.
    if (
      reason === 'length' &&
      last.response.toolCalls.some((call) => !completeCallInTruncatedResponse(last.response, call))
    )
      return outputLimit();
    const consecutiveResponses = (matching: (response: ModelResponse) => boolean, limit: number) => {
      let count = 0;
      for (let index = attempts.length - 1; index >= 0; index--) {
        const attempt = attempts[index]!;
        if (attempt.status !== 'responded') continue;
        if (!matching(attempt.response)) break;
        if (++count === limit) break;
      }
      return count;
    };
    if (
      reason === 'content_filter' &&
      consecutiveResponses((response) => response.finishReason === 'content_filter', 2) === 2
    )
      return failTurn(input, {
        code: 'CONTENT_FILTER',
        message: 'Model output was filtered and the current step could not be recovered',
        retryable: false,
      });
    if (last.response.toolCalls.length) {
      const group: ToolBatchInput = {
        runId: input.runId,
        turnId: input.turnId,
        agentSessionId: input.agentSessionId,
        assistantMessageId: last.assistant.id,
        signal,
        ...(d.liveAgents && {
          onToolWaiting(currentTool: string, lastActivityAt: string) {
            d.liveAgents?.update(input, {
              phase: 'tool',
              currentTool: `${currentTool} (queued)`,
              lastActivityAt,
            });
          },
          onToolStarted(currentTool: string, stepCount: number, lastActivityAt: string) {
            d.liveAgents?.update(input, { phase: 'tool', currentTool, stepCount, lastActivityAt });
          },
        }),
      };
      const result = await d.executor.executeBatch(group);
      d.liveAgents?.update(input, { phase: 'idle', lastActivityAt: d.clock.now() });
      if (signal.aborted || (await d.state.run(input.runId)).status === 'cancelling')
        return interrupt(input, 'cancelled', undefined, signal);
      if (result.status === 'paused')
        return { status: 'paused', turnId: input.turnId, reason: result.reason };
      if (result.status === 'cancelled') return interrupt(input, 'cancelled', undefined, signal);
      if (result.status === 'interrupted') return interrupt(input, result.reason, result.budget);
      if (standard) {
        const surface = await d.surface.read(input.agentSessionId);
        const progress = assessToolProgress(surface.items, last.assistant, d.hash);
        if (progress?.stop)
          return failTurn(input, { code: 'TOOL_NO_PROGRESS', message: progress.message, retryable: false });
        if (progress) await promptForProgress(input, route, last.request.id, progress.message);
      } else {
        // A parallel batch represents one decision. Give the model the entire batch's
        // feedback before counting another failure, regardless of fan-out.
        const batches = attempts
          .flatMap((attempt) => (attempt.status === 'responded' ? [attempt.assistant.toolCalls] : []))
          .slice(-10);
        if (batches.reduce((total, batch) => total + batch.length, 0) >= 3) {
          const recentIds = new Set(batches.flat().map(({ id }) => id));
          const surface = await d.surface.read(input.agentSessionId);
          const outcomes = new Map(
            surface.items.flatMap(({ message }) =>
              message.role === 'tool' && recentIds.has(message.result.toolCallId)
                ? [[message.result.toolCallId, message.result.outcome] as const]
                : [],
            ),
          );
          const failures: string[] = [];
          const failedCalls: string[] = [];
          for (const batch of batches.reverse()) {
            const keys: string[] = [];
            for (const call of batch) {
              const outcome = outcomes.get(call.id);
              if (!outcome || outcome.status === 'success') break;
              keys.push(d.hash([call.toolName, call.arguments, outcome.error.code]));
            }
            if (!keys.length || keys.length !== batch.length) break;
            failedCalls.push(...keys.reverse());
            failures.push(d.hash([...new Set(keys)].sort()));
          }
          const repeated = failures.findIndex((key) => key !== failures[0]);
          const same = repeated === -1 ? failures.length : repeated;
          if (same >= 5 || failures.length >= 10)
            return failTurn(input, {
              code: 'TOOL_NO_PROGRESS',
              message: 'Repeated tool failures prevented further progress',
              retryable: false,
            });
          // Warn on the first large failed batch as well as across small batches.
          // Only the hard stop above requires repeated decisions.
          const changed = failedCalls.findIndex((key) => key !== failedCalls[0]);
          const identical = changed < 0 ? failedCalls.length : changed;
          const batchSize = last.assistant.toolCalls.length;
          if (
            (identical >= 3 && identical - batchSize < 3) ||
            (failedCalls.length >= 8 && failedCalls.length - batchSize < 8)
          )
            await promptForProgress(
              input,
              route,
              last.request.id,
              'Recent tool calls have all failed. Read the error details and try a different approach before repeating a tool call.',
            );
        }
      }
      const spawnCallIds = new Set(
        last.assistant.toolCalls.filter((call) => call.toolName === 'spawn_team').map((call) => call.id),
      );
      const waitCallIds = new Set(
        last.assistant.toolCalls.filter((call) => call.toolName === 'team_wait').map((call) => call.id),
      );
      if (reason !== 'length' && (spawnCallIds.size > 0 || waitCallIds.size > 0) && !steering.pending.size) {
        const surface = await d.surface.read(input.agentSessionId);
        let legacySpawn = false;
        let childWait: TeamChildWait | undefined;
        for (const item of surface.items) {
          if (!item.active || item.message.role !== 'tool' || item.message.turnId !== input.turnId) continue;
          const { toolCallId, outcome } = item.message.result;
          if (
            outcome.status !== 'success' ||
            !outcome.data ||
            typeof outcome.data !== 'object' ||
            Array.isArray(outcome.data)
          )
            continue;
          const { kind, team, memberIds, mode } = outcome.data as Record<string, unknown>;
          if (spawnCallIds.has(toolCallId) && kind === 'spawn_team' && team) legacySpawn = true;
          if (
            asyncMemberId &&
            waitCallIds.has(toolCallId) &&
            kind === 'team_wait' &&
            Array.isArray(memberIds) &&
            memberIds.length &&
            memberIds.every((id) => typeof id === 'string') &&
            (mode === 'all' || mode === 'any')
          )
            childWait = { memberIds, mode };
        }
        if (childWait && asyncMemberId) {
          const team = await d.state.team?.(input.runId);
          if (
            team &&
            (childWait.mode === 'all'
              ? childWait.memberIds.every(
                  (id) => teamChildReport(team.inbox, id, asyncMemberId)?.readAt !== undefined,
                )
              : childWait.memberIds.some(
                  (id) => teamChildReport(team.inbox, id, asyncMemberId)?.readAt !== undefined,
                ))
          )
            childWait = undefined;
        }
        if (legacySpawn || childWait) {
          const current = await d.state.run(input.runId);
          const usage = current.chargedUsage;
          if (
            steering.pending.size ||
            current.deliveries?.some(
              (d) => d.agentSessionId === input.agentSessionId && d.status === 'accepted',
            ) ||
            (current.deliveries?.length && surface.items.at(-1)?.message.role === 'user')
          )
            return;
          steering.accepting = false;
          const completed: AgentResult = {
            status: 'completed',
            turnId: input.turnId,
            finalMessageId: last.assistant.id,
            usage,
          };
          await d.journal.append(`turn:${input.turnId}:completed`, [
            d.journal.event('turn.completed', route, {
              turnId: input.turnId,
              finalMessageId: last.assistant.id,
              usage,
              ...(childWait ? { childWait } : {}),
            }),
          ]);
          return completed;
        }
      }
    } else if (reason !== 'length' && last.response.turnDisposition === 'final') {
      const current = await d.state.run(input.runId);
      const usage = current.chargedUsage;
      if (
        current.deliveries?.some(
          (d) => d.agentSessionId === input.agentSessionId && d.status === 'accepted',
        ) ||
        steering.pending.size
      )
        return;
      if (current.deliveries?.length) {
        const surface = await d.surface.read(input.agentSessionId);
        if (surface.items.at(-1)?.message.role === 'user') return;
      }
      steering.accepting = false;
      // Direct input can wake a synchronous parent before its children finish.
      // End this turn without publishing a final report until their evidence is delivered.
      const team = workerId ? await d.state.team?.(input.runId) : undefined;
      const pendingChildren =
        team && workerId
          ? team.members
              .filter(
                ({ id, parent }) => parent === workerId && !teamChildReport(team.inbox, id, workerId)?.readAt,
              )
              .map(({ id }) => id)
          : [];
      const result: AgentResult = {
        status: 'completed',
        turnId: input.turnId,
        finalMessageId: last.assistant.id,
        usage,
      };
      await d.journal.append(`turn:${input.turnId}:completed`, [
        d.journal.event('turn.completed', route, {
          turnId: input.turnId,
          finalMessageId: last.assistant.id,
          usage,
          ...(pendingChildren?.length ? { childWait: { memberIds: pendingChildren, mode: 'all' } } : {}),
        }),
      ]);
      return result;
    }
    if (reason === 'length' || reason === 'content_filter') {
      if (
        reason === 'length' &&
        consecutiveResponses((response) => response.finishReason === 'length', 3) === 3
      )
        return outputLimit();
      await d.journal.append(`request:${last.request.id}:output-recovery`, [
        d.journal.event('message.user.added', route, {
          steeringSource: 'system',
          steering: true,
          message: {
            id: d.id() as MessageId,
            agentSessionId: input.agentSessionId,
            runId: input.runId,
            turnId: input.turnId,
            runtimeReminder: 'model_recovery',
            role: 'user',
            content: [
              {
                type: 'text',
                text:
                  reason === 'length'
                    ? '[Runtime] The previous response reached its output limit. Continue from the verified progress and existing tool results. Finish the next step concisely and send only complete tool requests.'
                    : '[Runtime] The previous response is unavailable. Continue from the verified task context. Work on another part of the task if needed, or report the specific step that is blocked.',
              },
            ],
          },
        }),
      ]);
    } else if (!last.response.toolCalls.length && last.response.turnDisposition === 'continue') {
      const count = consecutiveResponses(
        (response) =>
          !response.toolCalls.length &&
          response.turnDisposition === 'continue' &&
          response.finishReason === 'stop',
        4,
      );
      if (count === 4)
        return failTurn(input, {
          code: 'MODEL_NO_PROGRESS',
          message: 'The model repeatedly returned without a tool call or final answer',
          retryable: false,
        });
      if (count === 2)
        await promptForProgress(
          input,
          route,
          last.request.id,
          'Provide a final answer if the task is done, or issue the tool call needed for the next concrete step.',
        );
    }
  }

  async function promptForProgress(
    input: AgentInput,
    route: AgentExecutionScope,
    requestId: RequestId,
    text: string,
  ) {
    await d.journal.append(`request:${requestId}:progress-recovery`, [
      d.journal.event('message.user.added', route, {
        steeringSource: 'system',
        steering: true,
        message: {
          id: d.id() as MessageId,
          agentSessionId: input.agentSessionId,
          runId: input.runId,
          turnId: input.turnId,
          runtimeReminder: 'model_recovery',
          role: 'user',
          content: [{ type: 'text', text: `[Runtime] ${text}` }],
        },
      }),
    ]);
  }

  async function drainChildReports(route: AgentExecutionScope, input: AgentInput, memberId: string) {
    const team = await d.state.team?.(input.runId);
    if (!team) return;
    const direct = new Set(team.members.filter(({ parent }) => parent === memberId).map(({ id }) => id));
    const unread = team.inbox.filter(
      ({ from, to, readAt }) => to === memberId && direct.has(from) && !readAt,
    );
    if (!unread.length) return;
    const { workspaceId, sessionId, runId, agentSessionId } = route;
    const scope = { kind: 'run', workspaceId, sessionId, runId } as const;
    const ids = unread.map(({ messageId }) => messageId);
    await d.journal.append(
      `team:${runId}:${memberId}:reports:${d.hash(ids)}`,
      [
        d.journal.event('message.user.added', route, {
          teamReportIds: ids,
          message: {
            id: d.id() as MessageId,
            agentSessionId,
            runId,
            turnId: input.turnId,
            role: 'user',
            content: [
              {
                type: 'text',
                text: teamReportContext(unread),
              },
            ],
          },
        }),
        ...ids.map((messageId) => d.journal.event('run.team.message.read', scope, { messageId, memberId })),
      ],
      undefined,
      { agentSessionId, turnId: input.turnId, ids },
    );
  }

  function softThreshold(config: RunConfig, threshold: number) {
    const policy = config.compaction ?? d.autoCompaction;
    return typeof policy === 'object' &&
      (policy.thresholdRatio !== undefined || policy.thresholdTokens !== undefined)
      ? Infinity
      : Math.max(256_000, Math.floor(threshold / 2));
  }

  async function buildRequestContext(
    input: AgentInput,
    config: RunConfig,
    route: AgentExecutionScope,
    signal: AbortSignal,
    trace: ContextTrace,
    options: Required<AutoCompactionOptions>,
    deadlineAt: string | undefined,
    lastResponded?: Extract<ModelAttemptState, { status: 'responded' }>,
    overflow?: { previous: PersistedModelRequest; safeHistoricalBoundary: boolean },
  ): Promise<ContextAssembly> {
    const deadline =
      performance.now() +
      Math.min(
        options.summaryTimeoutMs,
        config.limits.modelTimeoutMs,
        deadlineAt ? Date.parse(deadlineAt) - Date.parse(d.clock.now()) : Infinity,
      );
    const contextInput = { ...input, config, signal };
    const build = async (): Promise<ContextBuild> => {
      try {
        return { assembly: await d.composer.assemble(contextInput) };
      } catch (error) {
        if (!isContextBudgetError(error)) throw error;
        return { error };
      }
    };
    const initial = await build();
    const initialAssembly = initial.assembly;
    let modelInfo: Awaited<ReturnType<ModelGateway['describe']>> | undefined;
    if ((options.enabled || overflow) && initialAssembly?.contextWindow === undefined)
      modelInfo = await d.gateway.describe(config.model).catch(() => undefined);
    const contextWindow = initialAssembly?.contextWindow ?? modelInfo?.capabilities.contextWindow;
    const effectiveInputBudget =
      initialAssembly?.windowInputTokens ??
      initial.error?.budget.max ??
      overflow?.previous.budget.windowInputTokens;
    const inputBudget = effectiveInputBudget ?? contextWindow;
    const pressure =
      options.enabled && contextWindow !== undefined && inputBudget !== undefined && inputBudget > 0
        ? {
            window: contextWindow,
            threshold: contextCompactionThreshold(contextWindow, inputBudget, options),
            input: {
              route,
              turnId: input.turnId,
              config,
              calibration,
              contextWindow: inputBudget,
              binding: initialAssembly?.binding ?? modelInfo?.binding ?? config.providerBinding,
              signal,
              options,
              deadline,
              canReadToolResults:
                initialAssembly?.tools.some((tool) => tool.canonicalName === 'read_tool_result') ??
                (initial.error instanceof ContextWindowError && initial.error.canReadToolResults),
            },
          }
        : undefined;
    const autoInput = pressure?.input;
    const adjust =
      initialAssembly && autoInput
        ? calibration.adjustment(initialAssembly.model, initialAssembly.binding)
        : undefined;
    // Appended continuations already include the previous reported usage and its
    // safety margin. Applying a whole-prompt correction would count that twice.
    const calibrated = (assembly: ContextAssembly) =>
      adjust &&
      assembly.estimate.accuracy === 'conservative_estimate' &&
      assembly.responses.decision.kind !== 'append'
        ? adjust(assembly.estimate.inputTokens)
        : assembly.estimate.inputTokens;
    const rejectionThreshold = (assembly: ContextAssembly) =>
      autoInput
        ? calibration.rejectionThreshold(
            assembly.model,
            assembly.binding,
            assembly.responses.decision.kind === 'append',
          )
        : Infinity;
    const predictedOverflow = (assembly: ContextAssembly | undefined) =>
      !!assembly &&
      assembly.windowInputTokens !== undefined &&
      (calibrated(assembly) > assembly.windowInputTokens ||
        assembly.estimate.inputTokens >= rejectionThreshold(assembly));
    // Only shed optional turns after trying to preserve their contents via
    // compaction. A learned ceiling is not grounds to reject a required input.
    const safeAssembly = async (assembly: ContextAssembly) => {
      if (!predictedOverflow(assembly)) return assembly;
      const raw = assembly.estimate.inputTokens;
      const target = Math.min(
        rejectionThreshold(assembly) - 1,
        Math.floor((assembly.windowInputTokens! * raw) / Math.max(1, calibrated(assembly))),
      );
      const smaller = await d.composer.assemble({ ...contextInput, preferredInputTokens: target });
      return smaller.estimate.inputTokens < raw ? smaller : assembly;
    };
    if (!autoInput) compactionCache.delete(input.agentSessionId);
    const threshold = Math.min(
      pressure?.threshold ?? Infinity,
      initialAssembly ? rejectionThreshold(initialAssembly) : Infinity,
    );
    let lastReductionSeq = initialAssembly?.lastContextReductionSeq ?? 0;
    if ((lastResponded || overflow) && initialAssembly?.lastContextReductionSeq === undefined) {
      const surface = await d.surface.read(input.agentSessionId);
      lastReductionSeq = Math.max(surface.lastCompactionSeq ?? 0, surface.lastToolResultPruningSeq ?? 0);
    }
    const reportedInput =
      lastResponded && lastReductionSeq <= lastResponded.request.context.surfaceSeq
        ? lastResponded.response.usage.inputTokens
        : 0;
    const estimatedInput = (assembly: ContextAssembly | undefined): number => {
      if (!assembly) return Infinity;
      if (
        !initialAssembly ||
        (lastResponded && (assembly.lastContextReductionSeq ?? 0) > lastResponded.request.context.surfaceSeq)
      )
        return calibrated(assembly);
      const savings = Math.max(0, initialAssembly.estimate.inputTokens - assembly.estimate.inputTokens);
      return Math.max(calibrated(assembly), reportedInput - savings);
    };

    const payloadThreshold = softThreshold(config, threshold);
    const payloadPressure = (assembly: ContextAssembly, used: number) =>
      used >= payloadThreshold && options.prewarm && hasPayloadPressure(assembly, input.inputMessageId);
    const warm = (assembly: ContextAssembly, used: number) => {
      if (!autoInput) return;
      const historyPressure = assembly.omittedMessageIds.length > 0 || lastResponded !== undefined;
      background.warm(
        trace.deps(d, 'prewarm'),
        autoInput,
        used,
        threshold,
        historyPressure,
        payloadPressure(assembly, used),
      );
    };
    const initialUsed = estimatedInput(initialAssembly);
    if (!overflow && initialAssembly && initialUsed < threshold) {
      // Avoid retransmitting an expensive prefix on every tool round. The
      // normal threshold, protected tail and hard recovery policy stay intact.
      const payload =
        autoInput && initialUsed >= payloadThreshold ? background.readyPayload(d, autoInput) : undefined;
      if (
        autoInput &&
        payload &&
        initialAssembly.selectedMessageIds.includes(payload) &&
        payloadPressure(initialAssembly, initialUsed)
      ) {
        trace.start('threshold', {
          estimatedInputTokens: calibrated(initialAssembly),
          thresholdTokens: payloadThreshold,
        });
        const ready = await background.ready(trace.deps(d, 'summary'), autoInput);
        if (ready) trace.outcome(ready);
        if (ready?.compacted) {
          const next = await build();
          if (!next.assembly) throw next.error;
          warm(next.assembly, estimatedInput(next.assembly));
          return safeAssembly(next.assembly);
        }
      }
      warm(initialAssembly, initialUsed);
      return initialAssembly;
    }

    trace.start(
      overflow ? 'overflow' : initialAssembly && !predictedOverflow(initialAssembly) ? 'threshold' : 'budget',
      {
        ...(initialAssembly && { estimatedInputTokens: calibrated(initialAssembly) }),
        ...(reportedInput > 0 && { reportedInputTokens: reportedInput }),
        ...(Number.isFinite(threshold) && { thresholdTokens: threshold }),
        ...(inputBudget !== undefined && { inputBudgetTokens: inputBudget }),
      },
    );
    let current = initial;
    let changedByReduction = overflow ? lastReductionSeq > overflow.previous.context.surfaceSeq : false;
    if (autoInput || overflow) {
      const inputTokens = initialAssembly
        ? initialUsed
        : (initial.error?.budget.required ?? overflow?.previous.budget.estimatedInputTokens);
      d.liveAgents?.update(input, {
        phase: 'compacting',
        lastActivityAt: d.clock.now(),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(effectiveInputBudget === undefined ? {} : { windowInputTokens: effectiveInputBudget }),
        ...(inputTokens === undefined ? {} : { lastInputTokens: inputTokens }),
      });
    }
    if (autoInput) {
      const ready = await background.ready(trace.deps(d, 'summary'), autoInput);
      if (ready) {
        trace.outcome(ready);
        if (ready.compacted) {
          changedByReduction = true;
          current = await build();
          if (
            !overflow &&
            current.assembly &&
            estimatedInput(current.assembly) < threshold &&
            !predictedOverflow(current.assembly)
          ) {
            warm(current.assembly, estimatedInput(current.assembly));
            return current.assembly;
          }
        }
      }
    }
    const prune = async (emergency: boolean) => {
      if (!pressure || !autoInput) return false;
      trace.stage('pruning');
      modelInfo ??= await d.gateway.describe(config.model).catch(() => undefined);
      const pruned = await persistToolResultPruning(d, {
        route,
        contextWindow: autoInput.contextWindow,
        ...(modelInfo ? { images: modelInfo.capabilities.images } : {}),
        ...(d.composer.toolResultPresentation
          ? {
              presentToolResult: await d.composer.toolResultPresentation(
                contextInput,
                pressure.window,
                autoInput.canReadToolResults,
              ),
            }
          : {}),
        options,
        signal,
        ...(emergency ? { emergency: true } : {}),
      });
      if (pruned.changed) {
        changedByReduction = true;
        current = await build();
      }
      return pruned.changed;
    };
    await prune(false);
    if (!current.assembly || predictedOverflow(current.assembly)) await prune(true);
    const smallerThanRejected = (assembly: ContextAssembly, previous: PersistedModelRequest) =>
      changedModelInput(assembly, previous) &&
      (assembly.estimate.inputTokens < previous.budget.estimatedInputTokens ||
        // A capped estimator can change its estimate after a provider overflow. Compare
        // both inputs with the same estimator, and break ties using the actual wire size.
        (initialAssembly?.responses.fullInputDigest === previous.responses.fullInputDigest &&
          assembly.estimate.inputTokens === initialAssembly.estimate.inputTokens &&
          JSON.stringify(assembly.responses.fullInput).length <
            JSON.stringify(initialAssembly.responses.fullInput).length));
    const reduced = (assembly: ContextAssembly | undefined) =>
      assembly && overflow && changedByReduction && smallerThanRejected(assembly, overflow.previous)
        ? assembly
        : undefined;
    if (
      autoInput &&
      (overflow || estimatedInput(current.assembly) >= threshold || predictedOverflow(current.assembly))
    ) {
      trace.stage('retaining');
      const local = await autoCompactSurface(trace.deps(d, 'summary'), { ...autoInput, localOnly: true });
      trace.outcome(local);
      if (local.compacted) {
        compactionCache.delete(input.agentSessionId);
        background.clear(input.agentSessionId, input.turnId);
        changedByReduction = true;
        current = await build();
      }
      if (!overflow && current.assembly && !predictedOverflow(current.assembly)) {
        if (!local.compacted && estimatedInput(current.assembly) >= threshold)
          warm(current.assembly, estimatedInput(current.assembly));
        return current.assembly;
      }
      const smaller = reduced(current.assembly);
      if (smaller) return safeAssembly(smaller);
      const deps = trace.deps(d, 'summary');
      // Only a prediction: keep the prewarm running if the composer can fit
      // the required chain and retain excerpts for any displaced history.
      if (!overflow && current.assembly && background.slowPrewarm(deps, autoInput)) {
        try {
          const fitted = await safeAssembly(current.assembly);
          if (
            !predictedOverflow(fitted) &&
            (fitted.omittedMessageIds.length === 0 ||
              fitted.messages.some(
                (m) => 'sourceBackgroundId' in m && m.sourceBackgroundId === 'history:omitted-turns',
              ))
          )
            return fitted;
        } catch (error) {
          if (!isContextBudgetError(error)) throw error;
        }
      }
      const outcome = await background.compact(deps, autoInput, () => trace.stage('waiting'));
      trace.outcome(outcome);
      if (outcome.compacted) {
        changedByReduction = true;
        current = await build();
      } else if (
        overflow &&
        (outcome.reason === 'no_safe_prefix' || outcome.reason === 'preflight_window_insufficient')
      ) {
        await prune(true);
      }
    }
    if (!overflow) {
      // A prediction alone must not reject a request that the composer admitted
      // when no safe historical reduction is available (e.g. a single new input).
      if (current.assembly) return safeAssembly(current.assembly);
      throw current.error;
    }
    const changedAssembly = reduced(current.assembly);
    if (overflow.safeHistoricalBoundary) {
      try {
        const trimmed = await d.composer.rebuildAfterOverflow(contextInput, overflow.previous);
        if (smallerThanRejected(trimmed, overflow.previous)) {
          if (!changedAssembly || estimatedInput(trimmed) < estimatedInput(changedAssembly)) return trimmed;
        }
      } catch (error) {
        if (
          !isContextBudgetError(error) &&
          !(error instanceof RuntimeError && error.code === 'CONTINUATION_PREFIX_CHANGED')
        ) {
          throw error;
        }
      }
    }
    if (changedAssembly) return safeAssembly(changedAssembly);
    if (current.error) throw current.error;
    throw new RuntimeError('context_overflow', 'Context overflow persisted with no safe prefix to reduce.');
  }

  async function contextForRequest(
    input: AgentInput,
    config: RunConfig,
    route: AgentExecutionScope,
    signal: AbortSignal,
    options: Required<AutoCompactionOptions>,
    deadlineAt: string | undefined,
    lastResponded?: Extract<ModelAttemptState, { status: 'responded' }>,
    overflow?: { previous: PersistedModelRequest; safeHistoricalBoundary: boolean },
  ): Promise<ContextAssembly> {
    const trace = new ContextTrace(d, input, route);
    let completed = false;
    try {
      const result = await buildRequestContext(
        input,
        config,
        route,
        signal,
        trace,
        options,
        deadlineAt,
        lastResponded,
        overflow,
      );
      completed = true;
      return result;
    } finally {
      await trace.finish(signal.aborted, completed);
    }
  }

  // A rejection can leave enough time for an already dispatched summary
  // to finish. After repeated rejection, a displaced preparation can
  // use its one re-admission on a small, validated historical prefix.
  async function reduceRejectedPayload(
    input: AgentInput,
    config: RunConfig,
    route: AgentExecutionScope,
    signal: AbortSignal,
    options: Required<AutoCompactionOptions>,
    request: ModelRequest,
    deadlineAt: string | undefined,
  ) {
    const budget = request.budget.windowInputTokens;
    if (!options.enabled || !options.prewarm || !budget) return false;
    // Use the input budget as an upper bound on the normal threshold.
    const thresholdTokens = softThreshold(config, budget);
    if (request.budget.estimatedInputTokens < thresholdTokens) return false;
    const autoInput = {
      route,
      turnId: input.turnId,
      config,
      signal,
      options,
      contextWindow: budget,
      binding: request.binding,
      canReadToolResults: request.tools.some((tool) => tool.canonicalName === 'read_tool_result'),
    };
    if (!hasPayloadPressure(request, input.inputMessageId)) return false;
    const source = background.readyPayload(d, autoInput);
    const remaining = deadlineAt ? Date.parse(deadlineAt) - Date.parse(d.clock.now()) : Infinity;
    if (
      source
        ? !request.context.selectedMessageIds.includes(source)
        : request.attempt < 2 ||
          remaining <= 0 ||
          signal.aborted ||
          !background.claimDisplacedPayload(d, autoInput)
    )
      return false;
    const trace = new ContextTrace(d, input, route);
    trace.start('threshold', { estimatedInputTokens: request.budget.estimatedInputTokens, thresholdTokens });
    let completed = false;
    try {
      const deps = trace.deps(d, 'summary');
      if (!source) {
        const prepared = await prepareAutoCompaction(deps, {
          ...autoInput,
          calibration,
          speculative: true,
          payloadOnly: true,
          singleAttempt: true,
          deadline: performance.now() + Math.min(30_000, remaining),
        });
        const candidate = prepared.prepared ? prepared.candidate : undefined;
        const result =
          candidate?.payloadSourceId && request.context.selectedMessageIds.includes(candidate.payloadSourceId)
            ? await commitAutoCompaction(deps, candidate, signal)
            : { compacted: false as const, reason: prepared.prepared ? 'no_safe_prefix' : prepared.reason };
        trace.outcome(result);
        completed = true;
        return result.compacted;
      }
      const ready = await background.ready(deps, autoInput);
      if (ready) trace.outcome(ready);
      completed = true;
      return ready?.compacted === true;
    } finally {
      await trace.finish(signal.aborted, completed);
    }
  }

  async function planRequest(
    input: AgentInput,
    signal: AbortSignal,
    route: AgentExecutionScope,
    config: RunConfig,
    attempts: readonly ModelAttemptState[],
    deadlineAt: string | undefined,
    limitWallTimeMs: number | undefined,
    reservedTokens: number,
    hooks: RuntimeHooks | undefined,
    previousWireRequest: ModelRequest | undefined,
    transportResumeRequestId: RequestId | undefined,
    mayPauseForTransport: boolean,
  ): Promise<ModelRequest | AgentResult | undefined> {
    const last = attempts.at(-1);
    const autoCompactOpts = resolveAutoCompactionOptions(config.compaction ?? d.autoCompaction);
    const maxOverflowCompactionRecoveries = 2;
    let request: ModelRequest;
    let overflowPrevious: PersistedModelRequest | undefined;
    try {
      const retryPrevious =
        last?.status === 'failed' &&
        last.request.id !== transportResumeRequestId &&
        last.error.code !== 'steered' &&
        !(await d.surface.read(input.agentSessionId)).items.some(
          (item) =>
            item.orderSeq > last.request.context.surfaceSeq &&
            item.message.turnId === input.turnId &&
            item.message.role === 'user',
        );
      if (retryPrevious) {
        const exhaustedPool =
          last.error.pool &&
          (last.error.pool.partialOutput ||
            (['auth', 'rate_limit', 'transport', 'timeout', 'provider_internal'].includes(last.error.code) &&
              (!last.error.retryable || last.request.attempt >= config.retry.modelMaxAttemptsPerCall)));
        if (
          mayPauseForTransport &&
          (exhaustedPool ||
            (config.retry.toolOutcomePolicy !== 'agent_first' &&
              last.error.code === 'transport' &&
              last.error.retryAfterMs === undefined &&
              last.error.retryable &&
              last.request.attempt >= config.retry.modelMaxAttemptsPerCall &&
              attempts
                .filter(({ request }) => request.callGroupId === last.request.callGroupId)
                .every(
                  (attempt) =>
                    attempt.status === 'failed' &&
                    attempt.error.code === 'transport' &&
                    attempt.error.retryable,
                )))
        ) {
          await d.journal.append(`transport:${last.request.id}:pause`, [
            d.journal.event('turn.paused', route, {
              turnId: input.turnId,
              reason: 'recovery_review',
              transportRequestId: last.request.id,
            }),
            ...((await d.state.team?.(input.runId))
              ? []
              : [
                  d.journal.event(
                    'run.paused',
                    {
                      kind: 'run',
                      workspaceId: route.workspaceId,
                      sessionId: route.sessionId,
                      runId: input.runId,
                    },
                    { reason: 'recovery_review', blockedTurnId: input.turnId },
                  ),
                ]),
          ]);
          return { status: 'paused', turnId: input.turnId, reason: 'recovery_review' };
        }
        const overflow = last.error.code === 'context_overflow';
        if (!last.error.retryable || (overflow && last.error.outcomeUnknown))
          return failTurn(input, { code: last.error.code, message: last.error.message, retryable: false });
        if (last.request.attempt >= config.retry.modelMaxAttemptsPerCall)
          return failTurn(input, {
            code: last.error.code,
            message:
              overflow && last.request.attempt > 1
                ? 'The provider still reports context overflow after the allowed recovery attempts.'
                : last.error.message,
            retryable: false,
          });
        if (overflow) {
          const overflowCount = attempts.filter(
            (attempt) =>
              attempt.request.callGroupId === last.request.callGroupId &&
              attempt.status === 'failed' &&
              attempt.error.code === 'context_overflow',
          ).length;
          if (overflowCount > maxOverflowCompactionRecoveries)
            return failTurn(input, {
              code: last.error.code,
              message: 'The provider still reports context overflow after the allowed recovery attempts.',
              retryable: false,
            });
          overflowPrevious = last.request;
        }

        const retryDelay = () =>
          Math.max(0, Date.parse(last.retryAt ?? d.clock.now()) - Date.parse(d.clock.now()));
        const retryExceedsDeadline = (delayMs: number) => {
          if (!deadlineAt) return false;
          const remainingMs = Date.parse(deadlineAt) - Date.parse(d.clock.now());
          if (delayMs < remainingMs) return false;
          d.logger.info(
            {
              runId: input.runId,
              turnId: input.turnId,
              requestId: last.request.id,
              phase: last.error.details?.phase ?? null,
              reason: 'retry_delay_reaches_deadline',
              delayMs,
              remainingMs,
              deadlineAt,
              retryAfterMs: last.error.retryAfterMs ?? null,
            },
            'Model retry stopped because the required delay reaches the Run or Turn deadline',
          );
          return true;
        };
        const initialDelay = retryDelay();
        if (deadlineAt && retryExceedsDeadline(initialDelay))
          return interrupt(input, 'timeout', elapsedBudget(limitWallTimeMs, deadlineAt, initialDelay));

        const delay = retryDelay();
        if (deadlineAt && retryExceedsDeadline(delay))
          return interrupt(input, 'timeout', elapsedBudget(limitWallTimeMs, deadlineAt, delay));
        const now = d.clock.now();
        d.liveAgents?.update(input, {
          phase: 'retrying',
          requestStartedAt: now,
          lastActivityAt: now,
          retryAttempt: last.request.attempt + 1,
          retryMaxAttempts: config.retry.modelMaxAttemptsPerCall,
        });
        try {
          let remaining = delay;
          while (remaining > 0) {
            // Node timers overflow above the signed 32-bit limit.
            const interval = Math.min(remaining, 2_147_483_647);
            await d.clock.delay(interval, signal);
            remaining -= interval;
          }
        } catch {
          return interrupt(input, 'cancelled', undefined, signal);
        }
        const surface = await d.surface.read(input.agentSessionId);
        const fullPrevious = previousWireRequest?.id === last.request.id ? previousWireRequest : undefined;
        const surfaceWasCompacted = (surface.lastCompactionSeq ?? 0) > last.request.context.surfaceSeq;
        const reducedAfterThrottle =
          !surfaceWasCompacted &&
          last.error.code === 'rate_limit' &&
          !hooks?.beforeModelRequest &&
          fullPrevious &&
          attempts.every(
            (attempt) =>
              attempt.request.callGroupId !== last.request.callGroupId ||
              (attempt.status === 'failed' &&
                attempt.error.code === 'rate_limit' &&
                !attempt.error.outcomeUnknown &&
                !attempt.error.pool?.partialOutput),
          ) &&
          (await reduceRejectedPayload(
            input,
            config,
            route,
            signal,
            autoCompactOpts,
            fullPrevious,
            deadlineAt,
          ));
        if (overflowPrevious || surfaceWasCompacted || reducedAfterThrottle) {
          const assembly = await contextForRequest(
            input,
            config,
            route,
            signal,
            autoCompactOpts,
            deadlineAt,
            undefined,
            overflowPrevious
              ? {
                  previous: overflowPrevious,
                  safeHistoricalBoundary: !attempts.some((attempt) => attempt.status === 'responded'),
                }
              : undefined,
          );
          request = {
            ...last.request,
            id: d.id() as RequestId,
            attempt: last.request.attempt + 1,
            retryOf: last.request.id,
            ...modelAssembly(assembly),
          };
        } else if (fullPrevious) {
          request = {
            ...fullPrevious,
            id: d.id() as RequestId,
            attempt: last.request.attempt + 1,
            retryOf: last.request.id,
            context: { ...last.request.context, surfaceSeq: surface.lastStreamSeq },
          };
        } else {
          const assembly = await d.composer.assemble(
            { ...input, config, signal },
            last.request.responses.appendedBackground ?? [],
          );
          request = {
            ...last.request,
            id: d.id() as RequestId,
            attempt: last.request.attempt + 1,
            retryOf: last.request.id,
            binding: assembly.binding,
            messages: assembly.messages,
            responses: assembly.responses,
            tools: assembly.tools,
            budget: {
              ...last.request.budget,
              ...(assembly.windowInputTokens === undefined
                ? {}
                : { windowInputTokens: assembly.windowInputTokens }),
            },
            context: { ...last.request.context, surfaceSeq: surface.lastStreamSeq },
          };
        }
      } else {
        const lastResponded = [...attempts]
          .reverse()
          .find(
            (attempt): attempt is Extract<ModelAttemptState, { status: 'responded' }> =>
              attempt.status === 'responded',
          );
        const assembly = await contextForRequest(
          input,
          config,
          route,
          signal,
          autoCompactOpts,
          deadlineAt,
          lastResponded,
        );
        const id = d.id() as RequestId;
        request = {
          id,
          callGroupId: id,
          attempt: 1,
          agentSessionId: input.agentSessionId,
          runId: input.runId,
          turnId: input.turnId,
          model: assembly.model,
          ...modelAssembly(assembly),
          responsesOptions: config.responses,
          output: { kind: 'text' },
        };
      }
      if (hooks?.beforeModelRequest) {
        const hook = hooks.beforeModelRequest;
        const hookSignal = AbortSignal.any([signal, AbortSignal.timeout(config.limits.modelTimeoutMs)]);
        const rewritten = await waitForOperation(hookSignal, () => rewriteModelRequest(request, hook));
        if (rewritten !== request) {
          if (!d.gateway.validateRequest)
            throw new RuntimeError(
              'MODEL_REQUEST_VALIDATOR_REQUIRED',
              'Rewritten request requires validation',
            );
          await d.gateway.validateRequest(rewritten);
          request = rewritten;
        }
        if (signal.aborted) return interrupt(input, 'cancelled', undefined, signal);
      }
      if (overflowPrevious && !changedModelInput(request, overflowPrevious))
        throw new RuntimeError(
          'context_overflow',
          'Context overflow persisted with no change to the model input.',
        );
    } catch (error) {
      if (signal.aborted) return interrupt(input, 'cancelled', undefined, signal);
      if (error instanceof RuntimeError && error.code === 'PLUGIN_VERSION_UNAVAILABLE') throw error;
      if (error instanceof RuntimeError && error.code === 'RUN_BUDGET_EXCEEDED') {
        const budget = error instanceof BudgetError ? error.budget : undefined;
        if (
          budget?.scope !== 'worker' &&
          config.team &&
          (reservedTokens || (await d.state.run(input.runId)).reservedTokens)
        ) {
          await waitForBudget(signal);
          return;
        }
        return interrupt(input, 'limit', budget);
      }
      reportDiagnostic(d.logger, error, d.id(), 'CONTEXT_FAILED', {
        runId: input.runId,
        turnId: input.turnId,
      });
      const modelError = (error as ModelGatewayError)?.error;
      return failTurn(input, {
        code: modelError?.code ?? (error instanceof RuntimeError ? error.code : 'CONTEXT_FAILED'),
        message:
          modelError?.message ??
          (error instanceof RuntimeError ? error.message : 'Context could not be assembled'),
        retryable: false,
        ...(error instanceof BudgetError ? { budget: error.budget } : {}),
      });
    }
    return request;
  }

  async function runModelAttempt(
    input: AgentInput,
    signal: AbortSignal,
    env: ExecutionEnvironment,
    request: ModelRequest,
    deadlineAt: string | undefined,
    limitWallTimeMs: number | undefined,
    steering: TurnSteering,
    attempts: readonly ModelAttemptState[],
  ): Promise<AgentResult | undefined> {
    const { route, config } = env;
    const stepId = d.id() as StepId;
    let requestedEventId: EventId;
    let stepCount: number | undefined;
    try {
      const started = await d.journal.append(
        `request:${request.id}:start`,
        [
          d.journal.event('step.started', route, {
            step: { id: stepId, turnId: input.turnId, ordinal: 0, kind: 'model', status: 'running' },
          }),
          d.journal.event('model.requested', route, { stepId, request: slimModelRequest(request) }),
        ],
        input.turnId,
      );
      requestedEventId = started.events[1]!.id;
      const step = started.events[0];
      if (step?.type === 'step.started') stepCount = step.payload.step.ordinal;
    } catch (error) {
      const current = await d.state.run(input.runId);
      if (current.status === 'cancelling' || signal.aborted)
        return interrupt(input, 'cancelled', undefined, signal);
      if (deadlineAt && Date.parse(d.clock.now()) >= Date.parse(deadlineAt))
        return interrupt(input, 'timeout', elapsedBudget(limitWallTimeMs, deadlineAt));
      if (
        (config.team || env.membership?.searchBranchId !== undefined) &&
        error instanceof RuntimeError &&
        error.code === 'RUN_BUDGET_EXCEEDED'
      ) {
        if (
          (isLimited(config.limits.maxModelAttempts) &&
            current.modelAttempts >= config.limits.maxModelAttempts) ||
          (isLimited(config.limits.maxSteps) && current.stepsStarted >= config.limits.maxSteps)
        )
          return interrupt(input, 'limit');
        for (const { usage, max, scope } of modelTokenBudgets(current, config, input.agentSessionId)) {
          const budget = modelTokenBudget(usage, max, undefined, scope);
          if (budget.used >= budget.max) return interrupt(input, 'limit', budget);
          if (
            scope === 'worker' &&
            budget.used + usage.reservedTokens + request.budget.reservedTotalTokens > max
          )
            return interrupt(
              input,
              'limit',
              modelTokenBudget(usage, max, usage.reservedTokens + request.budget.reservedTotalTokens, scope),
            );
        }
        // Another member reserved or charged tokens after this request was composed.
        // Rebuild against current usage or let the competing reservation settle first.
        if (current.reservedTokens) await waitForBudget(signal);
        return;
      }
      if (
        error instanceof RuntimeError &&
        ['VERSION_CONFLICT', 'INVALID_TRANSITION'].includes(error.code) &&
        (await d.surface
          .read(input.agentSessionId)
          .then(
            (surface) =>
              Math.max(surface.lastCompactionSeq ?? 0, surface.lastToolResultPruningSeq ?? 0) >
              request.context.surfaceSeq,
          ))
      )
        return; // A concurrent context reduction won admission. Rebuild from the new Surface.
      throw error;
    }
    let response: ModelResponse;
    let modelContextWindow: number | undefined;
    let firstTokenMs: number | undefined;
    const attemptStartMs = performance.now();
    const timing = new InvocationTrace(
      env.membership?.role === 'worker' || env.membership?.searchBranchId ? 'worker' : 'main',
      attemptStartMs,
    );
    const observation: { reasoningSummary?: string; usage?: Usage; timing: InvocationTrace } = { timing };
    const attempt = new AbortController();
    let interruptedBy: SteeringCause = { source: 'unknown' };
    steering.attempt = (cause) => {
      if (attempt.signal.aborted) return;
      interruptedBy = cause;
      attempt.abort();
    };
    const pending = steering.pending.entries().next().value;
    if (pending)
      steering.attempt({ source: pending[1].source === 'main' ? 'parent' : 'user', commandId: pending[0] });
    else {
      const delivery = (await d.state.run(input.runId)).deliveries?.find(
        (d) => d.status === 'accepted' && d.kind === 'steer' && d.agentSessionId === input.agentSessionId,
      );
      if (delivery) steering.attempt(deliveryCause(delivery));
    }
    const settleSteeredAttempt = () =>
      failAttempt(
        input,
        { request, stepId, status: 'requested' },
        {
          code: 'steered',
          message: `Superseded by ${interruptedBy.source} steering`,
          steering: interruptedBy,
          retryable: false,
          outcomeUnknown: false,
        },
        { timing, ...(observation.usage ? { usage: observation.usage } : {}) },
        attemptStartMs,
      );
    try {
      attempt.signal.throwIfAborted();
      const modelInfo = await d.gateway.describe(request.model);
      attempt.signal.throwIfAborted();
      modelContextWindow = modelInfo.capabilities.contextWindow;
      const previous = attempts.at(-1);
      const retryAsJson =
        previous?.status === 'failed' &&
        previous.error.retryWithoutStreaming === true &&
        previous.request.id === request.retryOf &&
        previous.request.callGroupId === request.callGroupId &&
        previous.request.binding.compatibilityKey === request.binding.compatibilityKey &&
        previous.request.responses.fullInputDigest === request.responses.fullInputDigest;
      const streaming = config.streamText && modelInfo.capabilities.streaming && !retryAsJson;
      const now = d.clock.now();
      const remainingMs = deadlineAt ? Date.parse(deadlineAt) - Date.parse(now) : Infinity;
      if (deadlineAt && remainingMs <= 0)
        return interrupt(input, 'timeout', elapsedBudget(limitWallTimeMs, deadlineAt));
      const { limits } = config;
      const idleMs = limits.streamIdleTimeoutMs ?? limits.modelTimeoutMs;
      const totalMs =
        limits.requestTotalTimeoutMs ??
        defaultModelTotalTimeoutMs(
          Math.max(idleMs, limits.modelTimeoutMs),
          request.responsesOptions.reasoning?.effort,
        );
      let previousPoolMember: number | undefined;
      let failedPoolMember: number | undefined;
      if (request.binding.credentialScopeRef.startsWith('pool:')) {
        const last = attempts.at(-1);
        if (last?.status === 'failed' && last.request.callGroupId === request.callGroupId)
          failedPoolMember = last.error.pool?.member;
        const latest = [...attempts].reverse().find((a) => a.status === 'responded');
        if (latest?.status === 'responded') previousPoolMember = latest.response.poolMember;
        else {
          const surface = await d.surface.read(input.agentSessionId);
          const prior = [...surface.continuations]
            .reverse()
            .find((c) => c.active && c.state.binding.compatibilityKey === request.binding.compatibilityKey);
          const member = prior?.state.providerMetadata.poolMember;
          if (typeof member === 'number') previousPoolMember = member;
        }
      }
      const invocation: ModelInvocationOptions = {
        ...timing.callbacks((queued) => {
          if (!attempt.signal.aborted && !signal.aborted)
            d.liveAgents?.update(input, {
              activityStage: queued ? 'queued' : undefined,
              requestStartedAt: d.clock.now(),
              lastActivityAt: d.clock.now(),
            });
        }),
        ...(previousPoolMember !== undefined ? { previousPoolMember } : {}),
        ...(failedPoolMember !== undefined ? { failedPoolMember } : {}),
        signal: AbortSignal.any([signal, attempt.signal]),
        timeoutMs: limits.modelTimeoutMs,
        streamIdleTimeoutMs: idleMs,
        requestTotalTimeoutMs: totalMs,
        ...(deadlineAt ? { deadlineTimeoutMs: remainingMs } : {}),
      };
      const resolution = config.reasoningResolution;
      const requested = resolution?.requested;
      const actual = request.responsesOptions.reasoning?.effort;
      const adjusted = requested && !['off', 'none'].includes(requested) && requested !== actual;
      d.liveAgents?.update(input, {
        phase: 'thinking',
        reasoningAdjustment: adjusted ? requested + ' → ' + (actual ?? 'off') : undefined,
        activityStage: undefined,
        ...(stepCount !== undefined ? { stepCount } : {}),
        requestStartedAt: now,
        lastActivityAt: now,
        resetReasoning: true,
        requestId: request.id,
        contextWindow: modelContextWindow,
        ...(request.budget.windowInputTokens !== undefined
          ? {
              windowInputTokens: request.budget.windowInputTokens,
              lastInputTokens: request.budget.estimatedInputTokens,
            }
          : {}),
        retryAttempt: request.attempt > 1 ? request.attempt : undefined,
        retryMaxAttempts: request.attempt > 1 ? config.retry.modelMaxAttemptsPerCall : undefined,
      });
      if (streaming) {
        const streamed = await streamResponse(input, request, invocation, observation, modelContextWindow);
        response = streamed.response;
        firstTokenMs = streamed.firstTokenMs;
      } else {
        response = await d.gateway.execute(request, invocation);
      }
      // A provider can return complete tool calls without emitting a delta.
      if (
        response.toolCalls.length ||
        response.content.some((part) => part.type !== 'text' || part.text.length)
      )
        timing.visible();
      timing.complete();
    } catch (error) {
      if (signal.reason === hostSuspension) throw hostSuspension;
      if (attempt.signal.aborted && !signal.aborted) {
        await settleSteeredAttempt();
        return;
      }
      const failure =
        (error as ModelGatewayError)?.error ??
        ({
          code: 'protocol',
          message: 'Model request failed',
          retryable: false,
          outcomeUnknown: true,
        } as ModelError);
      await failAttempt(
        input,
        { request, stepId, status: 'requested' },
        failure,
        observation,
        attemptStartMs,
      );
      if (deadlineAt && failure.details?.timeoutKind === 'deadline')
        return interrupt(input, 'timeout', elapsedBudget(limitWallTimeMs, deadlineAt));
      return;
    }
    observation.usage = response.usage;
    const finishedMs = performance.now();
    const rateStartMs = firstTokenMs ?? attemptStartMs;
    const rateElapsedSec = Math.max(0.05, (finishedMs - rateStartMs) / 1000);
    const outputTokensPerSec =
      response.usage.outputTokens > 0
        ? Number((response.usage.outputTokens / rateElapsedSec).toFixed(1))
        : undefined;
    d.liveAgents?.update(input, {
      phase: 'idle',
      requestStartedAt: undefined,
      requestId: undefined,
      retryAttempt: undefined,
      retryMaxAttempts: undefined,
      lastActivityAt: d.clock.now(),
      ...(modelContextWindow !== undefined ? { contextWindow: modelContextWindow } : {}),
      lastInputTokens: response.usage.inputTokens,
      lastOutputTokens: response.usage.outputTokens,
      lastCachedInputTokens: response.usage.cachedInputTokens ?? 0,
      ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
    });
    if (signal.reason === hostSuspension) throw hostSuspension;
    const cancelled = signal.aborted || (await d.state.run(input.runId)).status === 'cancelling';
    if (signal.reason === hostSuspension) throw hostSuspension;
    if (cancelled || signal.aborted) {
      await failAttempt(
        input,
        { request, stepId, status: 'requested' },
        {
          code: 'cancelled',
          message: 'Response rejected after cancellation',
          retryable: false,
          outcomeUnknown: false,
        },
        observation,
        attemptStartMs,
      );
      return;
    }
    if (deadlineAt && Date.parse(d.clock.now()) >= Date.parse(deadlineAt)) {
      await failAttempt(
        input,
        { request, stepId, status: 'requested' },
        {
          code: 'timeout',
          message: 'Run or Turn deadline reached before committing model response',
          retryable: false,
          outcomeUnknown: false,
        },
        observation,
        attemptStartMs,
      );
      return interrupt(input, 'timeout', elapsedBudget(limitWallTimeMs, deadlineAt));
    }
    const assistantId = d.id() as MessageId;
    const definitions = (await d.registry.snapshot(config)).definitions;
    if (signal.reason === hostSuspension) throw hostSuspension;
    if (attempt.signal.aborted && !signal.aborted) {
      await settleSteeredAttempt();
      return;
    }
    steering.attempt = undefined;
    response = recoverableModelResponse(response, d.hash);
    if (response.turnDisposition === 'final') steering.accepting = false;
    const toolCalls: ToolCall[] = response.toolCalls.map((call, callIndex) => ({
      id: d.id() as ToolCall['id'],
      assistantMessageId: assistantId,
      providerCallId: call.providerCallId,
      callIndex,
      toolName: call.toolName,
      toolVersion:
        definitions.find(
          (definition) =>
            definition.name === call.toolName &&
            request.tools.some(
              (tool) => tool.canonicalName === definition.name && tool.version === definition.version,
            ),
        )?.version ?? 'unresolved',
      arguments: call.arguments,
    }));
    const reasoningSummary =
      response.finishReason !== 'content_filter' &&
      observation.reasoningSummary &&
      !modelReasoningSummary(response).trim()
        ? observation.reasoningSummary
        : undefined;
    try {
      await d.journal.append(`request:${request.id}:response`, [
        d.journal.event(
          'model.responded',
          route,
          {
            stepId,
            response,
            timing: timing.snapshot(),
            ...(reasoningSummary ? { reasoningSummary } : {}),
          },
          requestedEventId,
        ),
        d.journal.event('message.assistant.added', route, {
          requestId: request.id,
          message: {
            id: assistantId,
            agentSessionId: input.agentSessionId,
            runId: input.runId,
            turnId: input.turnId,
            role: 'assistant',
            content: response.content,
            toolCalls,
            ...(response.structuredOutput === undefined
              ? {}
              : { structuredOutput: response.structuredOutput }),
          },
        }),
        ...toolCalls.map((call) =>
          d.journal.event('tool.call.requested', route, {
            turnId: input.turnId,
            call,
            executionKey: `saturn:${input.workspaceId}:${call.id}`,
            policyVersion: config.policyVersion,
            definition:
              call.toolVersion === 'unresolved'
                ? null
                : definitions.find(
                    (definition) =>
                      definition.name === call.toolName && definition.version === call.toolVersion,
                  )!,
          }),
        ),
        d.journal.event('step.completed', route, { stepId }),
      ]);
    } catch (error) {
      if ((await d.state.run(input.runId)).status === 'cancelling') {
        await failAttempt(
          input,
          { request, stepId, status: 'requested' },
          {
            code: 'cancelled',
            message: 'Response rejected after cancellation',
            retryable: false,
            outcomeUnknown: false,
          },
          observation,
          attemptStartMs,
        );
        return;
      }
      throw error;
    }
    if (response.requestId === request.id)
      calibration.observeAcceptance(
        request.model,
        request.binding,
        request.responses.decision.kind === 'append',
        request.budget.estimatedInputTokens,
      );
    if (
      response.requestId === request.id &&
      request.responses.decision.kind !== 'append' &&
      modelContextWindow !== undefined &&
      response.usage.inputTokens <= modelContextWindow
    ) {
      calibration.observe(
        request.model,
        request.binding,
        request.callGroupId,
        request.responses.fullInputDigest,
        { inputTokens: request.budget.estimatedInputTokens, accuracy: request.budget.accuracy },
        response.usage,
      );
    }
  }

  async function streamResponse(
    input: AgentInput,
    request: ModelRequest,
    invocation: ModelInvocationOptions,
    observation: { reasoningSummary?: string; usage?: Usage; timing: InvocationTrace },
    contextWindow?: number,
  ): Promise<{ readonly response: ModelResponse; readonly firstTokenMs?: number }> {
    let firstTokenMs: number | undefined;
    let streamedChars = 0;
    const estimateRate = (): number | undefined => {
      if (firstTokenMs === undefined || streamedChars <= 0) return undefined;
      const elapsedSec = (performance.now() - firstTokenMs) / 1000;
      if (elapsedSec < 0.05) return undefined;
      return Number((Math.max(1, streamedChars / 4) / elapsedSec).toFixed(1));
    };
    for await (const part of d.gateway.stream(request, invocation)) {
      switch (part.type) {
        case 'text_delta': {
          if (part.text.length > 0) {
            observation.timing.visible();
            if (firstTokenMs === undefined) firstTokenMs = performance.now();
            streamedChars += part.text.length;
          }
          d.liveText?.append(input, part);
          const rate = estimateRate();
          d.liveAgents?.update(input, {
            phase: 'streaming',
            lastActivityAt: d.clock.now(),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(rate !== undefined ? { outputTokensPerSec: rate } : {}),
          });
          break;
        }
        case 'reasoning_summary_delta': {
          observation.reasoningSummary = ((observation.reasoningSummary ?? '') + part.text).slice(
            0,
            maxModelReasoningSummaryLength,
          );
          if (part.text.length > 0) {
            if (firstTokenMs === undefined) firstTokenMs = performance.now();
            streamedChars += part.text.length;
          }
          const rate = estimateRate();
          d.liveAgents?.update(input, {
            reasoningDelta: part.text,
            lastActivityAt: d.clock.now(),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(rate !== undefined ? { outputTokensPerSec: rate } : {}),
          });
          break;
        }
        case 'tool_delta': {
          if (part.fragment.length > 0) {
            observation.timing.visible();
            if (firstTokenMs === undefined) firstTokenMs = performance.now();
            streamedChars += part.fragment.length;
          }
          const rate = estimateRate();
          d.liveAgents?.update(input, {
            lastActivityAt: d.clock.now(),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(rate !== undefined ? { outputTokensPerSec: rate } : {}),
          });
          break;
        }
        case 'activity':
          d.liveAgents?.update(input, { lastActivityAt: d.clock.now() });
          break;
        case 'usage':
          observation.usage = part.usage;
          break;
        case 'finished':
          return { response: part.response, ...(firstTokenMs !== undefined ? { firstTokenMs } : {}) };
        case 'failed':
          throw Object.assign(new Error(part.error.message), { error: part.error });
      }
    }
    const error: ModelError = {
      code: 'MODEL_STREAM_INCOMPLETE',
      message: 'Model stream ended without a final response',
      retryable: true,
      outcomeUnknown: true,
    };
    throw Object.assign(new Error(error.message), { error });
  }

  async function failAttempt(
    input: AgentInput,
    attempt: ModelAttemptState,
    error: ModelError,
    observation?: { reasoningSummary?: string; usage?: Usage; timing?: InvocationTrace },
    startedAt?: number,
  ): Promise<void> {
    const { route, config } = await d.environment.load(input.runId, input.agentSessionId);
    if (error.pool?.partialOutput && error.retryable) error = { ...error, retryable: false };
    const { usage: errorUsage, ...failure } = error;
    const usage = errorUsage ?? observation?.usage;
    const unknownUsagePolicy =
      !usage && error.retryable && isTransientProviderFailure(error.code)
        ? error.code === 'rate_limit' && error.outcomeUnknown === false
          ? 'none'
          : 'once_per_group'
        : undefined;
    let retryAt: string | undefined;
    if (error.retryable && attempt.request.attempt < config.retry.modelMaxAttemptsPerCall) {
      const nowMs = Date.parse(d.clock.now());
      // A member's Retry-After only applies to that member. Persist the pool's
      // earliest safe retry so a restart cannot reset a pool-wide cooldown.
      const delay = error.pool?.alternateAvailable
        ? 0
        : error.pool?.retryAtMs !== undefined
          ? Math.max(0, error.pool.retryAtMs - nowMs)
          : modelRetryDelayMs(
              config.retry,
              attempt.request.attempt,
              error.retryAfterMs,
              d.random,
              isTransientProviderFailure(error.code),
            );
      const retryTime = nowMs + delay;
      retryAt = new Date(Math.min(8.64e15, retryTime)).toISOString();
    }
    const settlement = await d.journal.append(`recover:${attempt.request.id}:model-failed`, [
      d.journal.event('model.failed', route, {
        ...(observation?.timing ? { timing: observation.timing.snapshot(error.details?.phase) } : {}),
        stepId: attempt.stepId,
        requestId: attempt.request.id,
        error: failure,
        ...(unknownUsagePolicy ? { unknownUsagePolicy } : {}),
        ...(usage?.accuracy === 'reported' ? { chargedUsage: usage } : {}),
        ...(observation?.reasoningSummary ? { reasoningSummary: observation.reasoningSummary } : {}),
        ...(retryAt ? { retryAt } : {}),
      }),
      d.journal.event('step.failed', route, {
        stepId: attempt.stepId,
        error: { code: error.code, message: error.message, retryable: error.retryable },
      }),
    ]);
    d.liveAgents?.update(input, { phase: 'idle', requestId: undefined, requestStartedAt: undefined });
    if (failure.code === 'context_overflow' && !failure.outcomeUnknown) {
      const { request } = attempt;
      calibration.observeOverflow(
        request.model,
        request.binding,
        request.responses.decision.kind === 'append',
        request.budget.estimatedInputTokens,
      );
    }
    const details = failure.details;
    if (error.code === 'steered') return;
    d.logger.error(
      {
        runId: input.runId,
        turnId: input.turnId,
        requestId: attempt.request.id,
        diagnosticId: settlement.events[0]!.id,
        attempt: attempt.request.attempt,
        code: error.code,
        retryable: error.retryable,
        ...(error.code === 'unsupported_capability' ? { reason: error.message } : {}),
        ...(error.providerCode && /^(?:sse_(?:error|timeout)|http_[45]\d\d)$/.test(error.providerCode)
          ? { providerCode: error.providerCode }
          : {}),
        ...(error.retryWithoutStreaming && retryAt ? { retryWithoutStreaming: true } : {}),
        ...(retryAt ? { retryAt } : {}),
        ...(details
          ? {
              ...details,
              ...(details.causes ? { causes: details.causes.map((cause) => ({ ...cause })) } : {}),
            }
          : startedAt === undefined
            ? {}
            : { elapsedMs: Math.round(performance.now() - startedAt) }),
      },
      'Model attempt failed',
    );
  }
  async function cleanup(input: AgentInput, reason: 'cancelled' | 'timeout' | 'limit'): Promise<void> {
    const pending = await d.state.pendingTools(input.turnId);
    const assistants = [...new Set(pending.map((call) => call.call.assistantMessageId))];
    const signal = reason === 'cancelled' ? AbortSignal.abort() : new AbortController().signal;
    for (const assistantMessageId of assistants) {
      await d.executor.executeBatch(
        { ...input, assistantMessageId, signal },
        reason === 'cancelled' ? undefined : reason,
      );
    }
  }
  async function interrupt(
    input: AgentInput,
    reason: 'cancelled' | 'timeout' | 'limit',
    budget?: BudgetUsage,
    signal?: AbortSignal,
  ): Promise<AgentResult> {
    if (signal?.reason === hostSuspension) throw hostSuspension;
    await cleanup(input, reason);
    const state = await d.state.run(input.runId);
    const { route } = await d.environment.load(input.runId, input.agentSessionId);
    const attempts = await d.state.modelAttempts(input.turnId);
    for (const attempt of attempts.filter((attempt) => attempt.status === 'requested'))
      await failAttempt(input, attempt, {
        code: reason === 'timeout' ? 'timeout' : 'cancelled',
        message: 'Model attempt interrupted',
        retryable: false,
        outcomeUnknown: true,
      });
    const current = await d.state.run(input.runId);
    const result: AgentResult = {
      status: 'interrupted',
      turnId: input.turnId,
      reason,
      unresolvedCallIds: state.unresolvedCallIds,
      usage: current.chargedUsage,
      ...(budget ? { budget } : {}),
    };
    await d.journal.append(`turn:${input.turnId}:interrupted`, [
      d.journal.event('turn.interrupted', route, {
        turnId: input.turnId,
        reason,
        ...(signal?.reason === workerStopReason ? { stoppedByMain: true } : {}),
        usage: current.chargedUsage,
        unresolvedCallIds: state.unresolvedCallIds,
        ...(budget ? { budget } : {}),
      }),
    ]);
    return result;
  }
  async function failTurn(input: AgentInput, error: RuntimeFailure): Promise<AgentResult> {
    await cleanup(input, 'cancelled');
    const { route } = await d.environment.load(input.runId, input.agentSessionId);
    const { chargedUsage: usage } = await d.state.run(input.runId);
    const events: EventIntent[] = [
      d.journal.event('turn.failed', route, { turnId: input.turnId, error, usage }),
    ];
    await d.journal.append(`turn:${input.turnId}:failed`, events);
    return { status: 'failed', turnId: input.turnId, error, usage };
  }
  return {
    execute,
    resume: execute,
    closeCompaction: () => background.close(),
    invalidateCompaction: (session: AgentInput['sessionId']) => compactionCache.invalidate(session),
    interruptForDelivery(agentSessionId: AgentSessionId, delivery?: Delivery) {
      steering.get(agentSessionId)?.attempt?.(delivery ? deliveryCause(delivery) : { source: 'unknown' });
    },
    async steer(agentSessionId: AgentSessionId, commandId: CommandId, command: SteeringCommand) {
      if (await d.journal.receipt(`steer:${commandId}`, command)) return;
      const turn = steering.get(agentSessionId);
      if (!turn?.accepting || turn.input.runId !== command.runId)
        throw new RuntimeError('STEER_UNAVAILABLE', 'The target agent has no active turn accepting steering');
      const pending = turn.pending.get(commandId);
      if (pending && (pending.content !== command.content || pending.source !== command.source))
        throw new RuntimeError('COMMAND_CONFLICT', 'Steering command ID is already in use');
      turn.pending.set(commandId, command);
      turn.attempt?.({ source: command.source === 'main' ? 'parent' : 'user', commandId });
    },
    withdrawSteering(agentSessionId: AgentSessionId, runId: RunId, steeringId: string) {
      const turn = steering.get(agentSessionId);
      return (
        !!turn &&
        turn.input.runId === runId &&
        turn.consuming !== steeringId &&
        turn.pending.delete(steeringId as CommandId)
      );
    },
    clearSteering(runId: RunId) {
      for (const [agentSessionId, turn] of steering) {
        if (turn.input.runId === runId) steering.delete(agentSessionId);
      }
    },
  } satisfies AgentLoop &
    Record<
      | 'steer'
      | 'clearSteering'
      | 'withdrawSteering'
      | 'interruptForDelivery'
      | 'closeCompaction'
      | 'invalidateCompaction',
      unknown
    >;

  function elapsedBudget(
    maxWallTimeMs: number | undefined,
    deadlineAt: string,
    pendingDelay = 0,
  ): BudgetUsage {
    const max = maxWallTimeMs ?? DEFAULT_SUBAGENT_WALL_TIME_MS;
    const used = Math.max(0, max + Date.parse(d.clock.now()) - Date.parse(deadlineAt));
    return { resource: 'timeMs', used, max, ...(pendingDelay ? { required: used + pendingDelay } : {}) };
  }

  async function waitForBudget(signal: AbortSignal): Promise<void> {
    try {
      await d.clock.delay(20, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
