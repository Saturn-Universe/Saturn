import type {
  AgentExecutionScope,
  AgentInput,
  CompactionTraceRef,
  EventDataMap,
  EventIntent,
  LiveAgentTelemetry,
  LoggerPort,
  RuntimeJournal,
  RuntimeClock,
  ModelGateway,
  ModelGatewayError,
  ModelInvocationOptions,
  ModelTiming,
  RunScope,
  Usage,
} from '@saturn-universe/core';
import { waitForOperation } from '@saturn-universe/core';

const elapsed = (start: number) => Math.max(0, Math.round(performance.now() - start));

/** An absent dispatch flag means a third-party gateway did not report admission. */
export class InvocationTrace {
  private queuedAt?: number;
  private sent?: { queueMs: number; poolMember?: number };
  private firstTokenMs?: number;
  private duration?: number;
  constructor(
    private readonly purpose: ModelTiming['purpose'],
    private readonly started = performance.now(),
  ) {}
  callbacks(update: (queued: boolean) => void) {
    return {
      purpose: this.purpose,
      onQueued: () => {
        this.queuedAt = performance.now();
        update(true);
      },
      onDispatch: (info) => {
        this.sent = info;
        if (this.queuedAt !== undefined) update(false);
      },
    } satisfies Partial<ModelInvocationOptions>;
  }
  visible() {
    this.firstTokenMs ??= elapsed(this.started);
  }
  complete() {
    this.duration ??= elapsed(this.started);
  }
  snapshot(phase?: string): ModelTiming {
    return {
      purpose: this.purpose,
      elapsedMs: this.duration ?? elapsed(this.started),
      ...(this.sent
        ? { ...this.sent, dispatched: true }
        : this.queuedAt !== undefined
          ? { dispatched: false, queueMs: elapsed(this.queuedAt) }
          : phase === 'queued'
            ? { dispatched: false, queueMs: 0 }
            : {}),
      ...(this.firstTokenMs !== undefined ? { firstTokenMs: this.firstTokenMs } : {}),
    };
  }
}

type Stage = NonNullable<LiveAgentTelemetry['activityStage']>;
interface TraceDeps {
  journal: RuntimeJournal;
  clock: RuntimeClock;
  id(): string;
  logger: LoggerPort;
  liveAgents?: {
    update(
      input: AgentInput,
      patch: { [K in keyof LiveAgentTelemetry]?: LiveAgentTelemetry[K] | undefined },
    ): void;
  };
}

/** Trace a foreground pressure episode without putting diagnostic messages on the model surface. */
export class ContextTrace {
  private readonly assembledAt = performance.now();
  private readonly scope: RunScope;
  private ref?: CompactionTraceRef;
  private started?: number;
  private stageAt = 0;
  private current?: Stage;
  private readonly durations = { pruning: 0, retaining: 0, waiting: 0 };
  private attempts = 0;
  private compacted = false;
  private reason: string | undefined;
  private sourceOperationId: string | undefined;
  private background = false;
  private active?: InvocationTrace;
  private queuedDuringWait?: () => void;
  private carried = false;
  private finished = false;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly d: TraceDeps,
    private readonly input: AgentInput,
    private readonly route: AgentExecutionScope,
  ) {
    const { workspaceId, sessionId, runId } = route;
    this.scope = { kind: 'run', workspaceId, sessionId, runId };
  }

  private reference() {
    return (this.ref ??= {
      operationId: this.d.id(),
      agentSessionId: this.input.agentSessionId,
      turnId: this.input.turnId,
    });
  }

  private record(event: EventIntent) {
    // Preserve causal order without putting a journal round trip on each network attempt.
    this.writes = this.writes
      .then(async () => {
        await this.d.journal.append('trace:' + event.id, [event]);
      })
      .catch(() => {
        this.d.logger.error(
          { runId: this.input.runId, type: event.type },
          'Unable to persist compaction diagnostic',
        );
      });
  }

  start(
    trigger: EventDataMap['compaction.started']['trigger'],
    pressure: Pick<
      EventDataMap['compaction.started'],
      'estimatedInputTokens' | 'reportedInputTokens' | 'thresholdTokens' | 'inputBudgetTokens'
    > = {},
  ) {
    this.background = trigger === 'prewarm';
    this.started = performance.now();
    this.record(
      this.d.journal.event('compaction.started', this.scope, {
        ...this.reference(),
        trigger,
        assemblyMs: elapsed(this.assembledAt),
        ...pressure,
      }),
    );
  }

  private closeStage() {
    const stage = this.current;
    if (stage === 'pruning' || stage === 'retaining' || stage === 'waiting')
      this.durations[stage] += elapsed(this.stageAt);
  }

  stage(stage: Stage) {
    if (this.finished) return;
    this.closeStage();
    this.current = stage;
    this.stageAt = performance.now();
    const now = this.d.clock.now();
    this.d.liveAgents?.update(this.input, {
      phase: 'compacting',
      activityStage: stage,
      requestStartedAt: now,
      lastActivityAt: now,
      retryAttempt: this.attempts > 1 ? this.attempts : undefined,
      retryMaxAttempts: undefined,
    });
  }

  outcome(result: { compacted: boolean; reason?: string; sourceOperationId?: string }) {
    this.compacted ||= result.compacted;
    if (result.sourceOperationId) this.sourceOperationId = result.sourceOperationId;
    this.reason = result.reason;
  }

  deps<T extends TraceDeps & { gateway: ModelGateway }>(d: T, purpose: 'summary' | 'prewarm') {
    if (purpose === 'prewarm') {
      const child = new ContextTrace(this.d, this.input, this.route);
      return {
        ...d,
        gateway: child.gateway(d, purpose),
        prewarmTrace: {
          operationId: () => child.ref?.operationId,
          onQueued: (notify: () => void) => {
            child.queuedDuringWait = notify;
            if (child.active?.snapshot().dispatched === false) notify();
            return () => {
              delete child.queuedDuringWait;
            };
          },
          carry: () => {
            if (!child.active?.snapshot().dispatched) return false;
            child.carried = true;
            return true;
          },
          finish: (cancelled: boolean, prepared: boolean, reason?: string) => {
            child.reason = reason;
            return child.finish(cancelled, prepared);
          },
        },
      };
    }
    return { ...d, gateway: this.gateway(d, purpose) };
  }

  private gateway(d: TraceDeps & { gateway: ModelGateway }, purpose: 'summary' | 'prewarm'): ModelGateway {
    const gateway: ModelGateway = {
      describe: (model) => d.gateway.describe(model),
      execute: (request, options) => d.gateway.execute(request, options),
      stream: (request, options) => d.gateway.stream(request, options),
      generate: async (request, options) => {
        // Only the already dispatched attempt may finish after its turn.
        if (this.carried) throw new Error('Prewarm turn completed');
        const foreground = purpose === 'summary';
        if (!foreground && this.started === undefined) this.start('prewarm');
        const ref = this.reference();
        this.attempts++;
        if (foreground) this.stage('summary');
        const timing = new InvocationTrace(purpose);
        this.active = timing;
        const interruption = () => (options.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled');
        let usage: Usage | undefined;
        let errorCode: string | undefined;
        let phase: string | undefined;
        try {
          const response = await waitForOperation(options.signal, () =>
            d.gateway.generate(request, {
              ...options,
              ...timing.callbacks((queued) => {
                if (foreground) this.stage(queued ? 'queued' : 'summary');
                else if (queued) this.queuedDuringWait?.();
              }),
            }),
          );
          usage = response.usage;
          if (options.signal.aborted) errorCode = interruption();
          return response;
        } catch (error) {
          const failure = (error as ModelGatewayError | null)?.error;
          errorCode = options.signal.aborted ? interruption() : (failure?.code ?? 'protocol');
          usage = failure?.usage;
          phase = failure?.details?.phase;
          if (foreground) this.stage('backoff');
          throw error;
        } finally {
          delete this.active;
          this.record(
            d.journal.event('compaction.attempt', this.scope, {
              ...ref,
              requestId: request.id,
              callGroupId: request.callGroupId,
              attempt: request.attempt,
              model: request.model.providerId + '/' + request.model.modelId,
              timing: timing.snapshot(phase),
              ...(errorCode ? { errorCode } : {}),
              ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {}),
              ...(usage?.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
            }),
          );
        }
      },
    };
    return gateway;
  }

  async finish(cancelled: boolean, completed: boolean) {
    if (this.started === undefined || this.finished) return;
    this.finished = true;
    this.closeStage();
    const failed = !completed || cancelled;
    this.record(
      this.d.journal.event(failed ? 'compaction.failed' : 'compaction.completed', this.scope, {
        ...this.reference(),
        durationMs: elapsed(this.started),
        outcome: cancelled
          ? 'cancelled'
          : failed
            ? 'failed'
            : this.background
              ? 'prepared'
              : this.compacted
                ? 'compacted'
                : 'skipped',
        ...(this.sourceOperationId ? { sourceOperationId: this.sourceOperationId } : {}),
        ...(this.reason ? { reason: this.reason } : {}),
        pruningMs: this.durations.pruning,
        retainingMs: this.durations.retaining,
        waitingMs: this.durations.waiting,
        attempts: this.attempts,
      }),
    );
    await this.writes;
  }
}
