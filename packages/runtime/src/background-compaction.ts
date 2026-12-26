import { waitForOperation } from '@saturn-universe/core';
import type { AgentSessionId, ContextAssembly, MessageId, SessionId, TurnId } from '@saturn-universe/core';
import { requiresAllRows } from './summary-records.js';
import type { AutoCompactionCandidate } from './compaction.js';
import { autoCompactSurface, commitAutoCompaction, prepareAutoCompaction } from './compaction.js';

type Dependencies = Parameters<typeof autoCompactSurface>[0] & {
  prewarmTrace?: {
    operationId(): string | undefined;
    carry?(): boolean;
    onQueued?(notify: () => void): () => void;
    finish(cancelled: boolean, prepared: boolean, reason?: string): Promise<void>;
  };
};
type Input = Parameters<typeof autoCompactSurface>[1];
type Prepared = Awaited<ReturnType<typeof prepareAutoCompaction>>;

interface PrewarmTiming {
  readonly policy: string;
  used: number;
  at: number;
  growth: number;
  summaryMs?: number;
}

interface PendingSummary {
  readonly startedAt: number;
  expiredAtSettlement?: boolean;
  readonly runId: Input['route']['runId'];
  readonly turnId: TurnId;
  readonly sessionId: SessionId;
  readonly signal: AbortSignal;
  readonly reusable: boolean;
  recoveredPayload: boolean;
  readonly policy: string;
  readonly controller: AbortController;
  readonly trace?: Dependencies['prewarmTrace'];
  settled?: Prepared;
  readonly result: Promise<Prepared | undefined>;
}

interface SummaryScope {
  readonly policy: string;
  readonly sessionId: SessionId;
  readonly sourceOperationId: string | undefined;
  readonly owner: symbol;
}

type SavedSummary = SummaryScope &
  (
    | { readonly candidate: Omit<AutoCompactionCandidate, 'route' | 'turnId'> }
    | { readonly work: PendingSummary }
  );

/** One bounded, memory-only store shared by the Mode mounts of a single Host. */
export class CompactionCache {
  private readonly entries = new Map<
    AgentSessionId,
    SavedSummary & { expires: number; activeUntil: number; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    private readonly capacity = 64,
    private readonly ttlMs = 300_000,
  ) {}

  save(id: AgentSessionId, entry: SavedSummary) {
    this.delete(id);
    const ttl = 'work' in entry ? Math.min(30_000, this.ttlMs) : this.ttlMs;
    if (this.capacity < 1 || ttl < 1) {
      if ('work' in entry) entry.work.controller.abort();
      return;
    }
    if (this.entries.size >= this.capacity) this.delete(this.entries.keys().next().value!);
    const timer = setTimeout(() => this.delete(id), ttl);
    timer.unref();
    const now = performance.now();
    this.entries.set(id, {
      ...entry,
      timer,
      expires: now + ttl,
      activeUntil: now + Math.min(60_000, this.ttlMs),
    });
  }

  get(id: AgentSessionId): SavedSummary | undefined {
    const entry = this.entries.get(id);
    if (entry && entry.expires <= performance.now()) {
      this.delete(id);
      return;
    }
    return entry;
  }

  // A matching foreground request reached pressure. Give already dispatched
  // work one bounded grace period, never a sliding lease or another attempt.
  claim(id: AgentSessionId, candidate: SavedSummary) {
    const entry = this.entries.get(id);
    if (entry !== candidate || !('work' in entry) || entry.activeUntil <= entry.expires) return;
    clearTimeout(entry.timer);
    entry.expires = entry.activeUntil;
    entry.timer = setTimeout(() => this.delete(id), Math.max(0, entry.expires - performance.now()));
    entry.timer.unref();
  }

  delete(id: AgentSessionId) {
    const entry = this.entries.get(id);
    if (entry) clearTimeout(entry.timer);
    this.entries.delete(id);
    if (entry && 'work' in entry && !entry.work.settled) entry.work.controller.abort();
  }

  invalidate(scope: SessionId | symbol) {
    for (const [id, entry] of this.entries)
      if (entry.owner === scope || entry.sessionId === scope) this.delete(id);
  }
}

// "append" reuses a local request plan. The provider still receives the
// materialized history, so check the messages even on tool continuations.
export function hasPayloadPressure(
  assembly: Pick<ContextAssembly, 'messages'>,
  active: MessageId | undefined,
) {
  if (!active) return false;
  const largeHistory = assembly.messages.some(
    (message) =>
      message.role === 'user' &&
      'sourceMessageId' in message &&
      message.sourceMessageId !== active &&
      message.content.some((part) => part.type === 'text' && part.text.length >= 256_000),
  );
  return (
    largeHistory &&
    assembly.messages.some(
      (message) =>
        message.role === 'user' &&
        'sourceMessageId' in message &&
        message.sourceMessageId === active &&
        !message.content.some((part) => part.type === 'text' && requiresAllRows(part.text)),
    )
  );
}

/** Speculative work may prepare a summary, but only the foreground loop can install it. */
export class BackgroundCompaction {
  private readonly pending = new Map<AgentSessionId, PendingSummary>();
  private readonly timings = new Map<AgentSessionId, PrewarmTiming>();
  private readonly owner = Symbol();
  private readonly lifetime = new AbortController();

  constructor(private readonly cache = new CompactionCache()) {}

  close() {
    this.lifetime.abort();
    this.timings.clear();
    for (const [session, pending] of this.pending) this.clear(session, pending.turnId);
    this.cache.invalidate(this.owner);
  }

  finish(session: AgentSessionId, turnId: TurnId, completed: boolean) {
    const pending = this.pending.get(session);
    if (!completed) this.cache.delete(session);
    if (pending?.turnId !== turnId) return;
    if (!completed || !pending.reusable || pending.signal.aborted) return this.clear(session, turnId);
    const scope = {
      owner: this.owner,
      sessionId: pending.sessionId,
      policy: pending.policy,
      sourceOperationId: pending.trace?.operationId(),
    };
    const save = (prepared: Prepared) => {
      if (!prepared.prepared) return;
      const { route: _route, turnId: _turn, ...candidate } = prepared.candidate;
      this.cache.save(session, { ...scope, candidate });
    };
    if (!pending.settled && pending.trace?.carry?.()) {
      this.pending.delete(session);
      this.cache.save(session, { ...scope, work: pending });
      void pending.result.then((prepared) => {
        const entry = this.cache.get(session);
        if (!entry || !('work' in entry) || entry.work !== pending) return;
        this.cache.delete(session);
        if (prepared && !pending.signal.aborted) save(prepared);
      });
      return;
    }
    if (pending.settled) save(pending.settled);
    this.clear(session, turnId);
  }

  private cached(deps: Dependencies, input: Input) {
    const session = input.route.agentSessionId;
    const entry = this.cache.get(session);
    if (!entry) return;
    if (
      input.signal.aborted ||
      input.options?.prewarm === false ||
      input.options?.enabled === false ||
      entry.owner !== this.owner ||
      entry.policy !== this.policy(deps, input)
    ) {
      this.cache.delete(session);
      return;
    }
    return entry;
  }

  private observe(session: AgentSessionId, policy: string, used: number, now: number) {
    let timing = this.timings.get(session);
    this.timings.delete(session);
    // Ignore idle sessions and avoid learning from a different provider or policy.
    if (!timing || timing.policy !== policy || now - timing.at > 300_000)
      timing = { policy, used, at: now, growth: 0 };
    if (this.timings.size >= 64) this.timings.delete(this.timings.keys().next().value!);
    this.timings.set(session, timing);

    const growth = Math.max(0, used - timing.used);
    // A single very large tool result can consume most of the remaining window.
    // Otherwise require sustained growth to avoid reacting to isolated spikes.
    const projected = growth >= 200_000 ? growth : Math.min(growth, timing.growth);
    const interval = Math.max(1, now - timing.at);
    timing.growth = growth;
    timing.used = used;
    timing.at = now;
    // Include one extra step: the next observation may already cross the threshold.
    const steps =
      timing.summaryMs === undefined ? 3 : Math.min(8, 1 + Math.ceil(timing.summaryMs / interval));
    return { timing, projected: projected * steps };
  }

  warm(
    deps: Dependencies,
    input: Input,
    used: number,
    threshold: number,
    historyPressure = false,
    payloadPressure = false,
  ): void {
    if (
      this.lifetime.signal.aborted ||
      this.cached(deps, input) ||
      input.options?.prewarm === false ||
      input.options?.enabled === false
    )
      return;
    const baseline = Math.min(32_000, Math.floor(threshold / 8));
    const adaptive = threshold > 256_000;
    if (input.signal.aborted || (!adaptive && used < threshold - baseline)) return;
    const session = input.route.agentSessionId;
    const policy = this.policy(deps, input);
    const now = performance.now();
    const observation = adaptive ? this.observe(session, policy, used, now) : undefined;
    const lead = observation
      ? Math.min(256_000, Math.floor(threshold / 3), Math.max(baseline, observation.projected))
      : baseline;
    // Optional history can fall out before the assembled request crosses
    // the threshold. A long tool chain can also keep growing in tiny steps
    // after a large jump. Let the next requests overlap useful preparation.
    const early = adaptive && historyPressure && used >= threshold * 0.7;
    // A jump can open the adaptive lead window while the large input is
    // still protected. Before the first tool step, do not fill the cache
    // with a prefix that misses it. Retry selection as the tail advances.
    let payloadOnly =
      (!early && used < threshold - lead) ||
      (payloadPressure && !historyPressure && used < threshold - baseline);
    if (payloadOnly && !payloadPressure) return;
    const previous = this.pending.get(session);
    let recoveredPayload = false;
    if (
      previous?.turnId === input.turnId &&
      previous.runId === input.route.runId &&
      previous.policy === policy
    ) {
      if (previous.settled?.prepared !== false) return;
      // A 429 recovery probe may displace a prewarm. Transport retries
      // replay the original request. A new step or repeated explicit
      // rejection may re-admit one cheap attempt.
      recoveredPayload = previous.recoveredPayload;
      if (
        previous.settled.reason === 'summary_cancelled' &&
        payloadPressure &&
        historyPressure &&
        !previous.signal.aborted &&
        !previous.expiredAtSettlement &&
        !recoveredPayload
      ) {
        recoveredPayload = true;
        payloadOnly = true;
      } else if (previous.settled.reason !== 'no_safe_prefix') return;
    }
    if (previous) this.clear(session, previous.turnId);
    const controller = new AbortController();
    const signal = AbortSignal.any([input.signal, controller.signal]);
    const result = prepareAutoCompaction(deps, {
      ...input,
      signal,
      speculative: true,
      ...(payloadOnly && { payloadOnly: true }),
    }).catch(() => {
      if (!signal.aborted) deps.logger?.info({ runId: input.route.runId }, 'Background compaction failed');
      return undefined;
    });
    const pending: PendingSummary = {
      startedAt: now,
      runId: input.route.runId,
      turnId: input.turnId,
      sessionId: input.route.sessionId,
      signal,
      reusable: !!(input.binding ?? input.config.providerBinding),
      recoveredPayload,
      policy,
      controller,
      result,
      trace: deps.prewarmTrace,
    };
    this.pending.set(session, pending);
    void result.then((prepared) => {
      if (prepared) pending.settled = prepared;
      // An early Retry-After that exceeds the prewarm budget is also reported as
      // summary_timeout. Observing it later must not turn it into a fresh attempt.
      pending.expiredAtSettlement =
        input.deadline !== undefined && Math.ceil(performance.now()) >= input.deadline;
      if (observation && !signal.aborted && prepared?.prepared && prepared.candidate.summaryModelRef)
        observation.timing.summaryMs = performance.now() - now;
      void pending.trace?.finish(
        signal.aborted,
        !!prepared?.prepared,
        prepared && !prepared.prepared ? prepared.reason : undefined,
      );
    });
  }

  // Only inspect finished work. Checking a soft budget must never wait on
  // a provider, take an unfinished lease or consume an unrelated candidate.
  readyPayload(deps: Dependencies, input: Input) {
    const entry = this.cached(deps, input);
    if (entry) return 'candidate' in entry ? entry.candidate.payloadSourceId : undefined;
    const pending = this.pending.get(input.route.agentSessionId);
    if (
      pending?.settled?.prepared &&
      !pending.signal.aborted &&
      pending.turnId === input.turnId &&
      pending.runId === input.route.runId &&
      pending.policy === this.policy(deps, input)
    )
      return pending.settled.candidate.payloadSourceId;
    return undefined;
  }

  // Share the existing single re-admission with normal request planning.
  // Never replace a live, expired, or explicitly aborted operation.
  claimDisplacedPayload(deps: Dependencies, input: Input) {
    const pending = this.pending.get(input.route.agentSessionId);
    if (
      !pending ||
      pending.recoveredPayload ||
      pending.signal.aborted ||
      pending.expiredAtSettlement ||
      pending.turnId !== input.turnId ||
      pending.runId !== input.route.runId ||
      pending.policy !== this.policy(deps, input) ||
      pending.settled?.prepared !== false ||
      pending.settled.reason !== 'summary_cancelled'
    )
      return false;
    pending.recoveredPayload = true;
    return true;
  }

  async ready(deps: Dependencies, input: Input) {
    const session = input.route.agentSessionId;
    const cached = this.cached(deps, input);
    if (cached && 'work' in cached && input.contextWindow > 256_000) this.cache.claim(session, cached);
    if (cached && 'candidate' in cached) {
      this.cache.delete(session);
      const result = await commitAutoCompaction(
        deps,
        { ...cached.candidate, route: input.route, turnId: input.turnId },
        AbortSignal.any([input.signal, this.lifetime.signal]),
        'background',
      );
      return cached.sourceOperationId && result.compacted
        ? { ...result, sourceOperationId: cached.sourceOperationId }
        : result;
    }
    const pending = this.pending.get(session);
    if (
      !pending?.settled ||
      pending.turnId !== input.turnId ||
      pending.runId !== input.route.runId ||
      pending.policy !== this.policy(deps, input)
    )
      return;
    if (!pending.settled.prepared) return;
    try {
      const result = await commitAutoCompaction(
        deps,
        pending.settled.candidate,
        AbortSignal.any([input.signal, pending.signal]),
        'background',
      );
      const sourceOperationId = pending.trace?.operationId();
      return sourceOperationId && result.compacted ? { ...result, sourceOperationId } : result;
    } finally {
      if (this.pending.get(session) === pending) this.clear(session, input.turnId);
    }
  }

  slowPrewarm(deps: Dependencies, input: Input): boolean {
    if (input.contextWindow <= 256_000) return false;
    const cached = this.cached(deps, input);
    const current = this.pending.get(input.route.agentSessionId);
    const work =
      cached && 'work' in cached
        ? cached.work
        : current?.turnId === input.turnId &&
            current.runId === input.route.runId &&
            current.policy === this.policy(deps, input)
          ? current
          : undefined;
    return !!work && !work.signal.aborted && !work.settled && performance.now() - work.startedAt >= 45_000;
  }

  private async wait(pending: PendingSummary, input: Input, onWait?: () => void) {
    const remaining =
      input.deadline === undefined ? undefined : Math.floor(input.deadline - performance.now());
    if (remaining !== undefined && remaining <= 0) return { timedOut: true };
    // A queued prewarm can itself be waiting for foreground recovery.
    // A retry can enter the queue after we start waiting for the first attempt.
    const queued = new AbortController();
    const unsubscribe = pending.settled ? undefined : pending.trace?.onQueued?.(() => queued.abort());
    if (!pending.settled && !queued.signal.aborted) onWait?.();
    // Hard pressure still needs time to generate a fresh summary if speculative
    // work stalls. Both calls share the original foreground deadline.
    const reserve = input.contextWindow > 256_000 && remaining !== undefined && remaining >= 60_000;
    const timeout = new AbortController();
    const timer =
      remaining === undefined ? undefined : setTimeout(() => timeout.abort(), reserve ? 30_000 : remaining);
    const signal = AbortSignal.any([
      input.signal,
      pending.signal,
      this.lifetime.signal,
      timeout.signal,
      queued.signal,
    ]);
    const prepared = await waitForOperation(signal, () => pending.result)
      .catch((error) => {
        if (!signal.aborted) throw error;
        return undefined;
      })
      .finally(() => {
        clearTimeout(timer);
        unsubscribe?.();
      });
    input.signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    const now = performance.now();
    const timedOut = input.deadline !== undefined && now >= input.deadline;
    if (prepared && !prepared.prepared && prepared.reason === 'summary_timeout') {
      const recover =
        pending.expiredAtSettlement && input.contextWindow > 256_000 && (input.deadline ?? 0) - now >= 30_000;
      return { timedOut: !recover };
    }
    return {
      prepared,
      timedOut: timedOut || (timeout.signal.aborted && !reserve),
      stoppedWaiting: timeout.signal.aborted || queued.signal.aborted,
    };
  }

  async compact(
    deps: Dependencies,
    input: Input,
    onWait?: () => void,
  ): ReturnType<typeof autoCompactSurface> {
    const session = input.route.agentSessionId;
    const cached = this.cached(deps, input);
    if (cached) {
      if ('work' in cached) {
        const result = await this.wait(cached.work, input, onWait);
        if (result.timedOut) return { compacted: false, reason: 'summary_timeout' };
        if (result.stoppedWaiting && this.cache.get(session) === cached) this.cache.delete(session);
      }
      const adopted = await this.ready(deps, input);
      if (adopted && (adopted.compacted || adopted.reason !== 'stale_candidate')) return adopted;
    }
    const pending = this.pending.get(session);
    if (
      pending &&
      pending.turnId === input.turnId &&
      pending.runId === input.route.runId &&
      pending.policy === this.policy(deps, input)
    ) {
      try {
        const { prepared, timedOut } = await this.wait(pending, input, onWait);
        if (this.pending.get(session) !== pending || pending.controller.signal.aborted)
          return { compacted: false, reason: 'summary_cancelled' };
        if (timedOut) return { compacted: false, reason: 'summary_timeout' };
        if (
          prepared &&
          !prepared.prepared &&
          prepared.reason !== 'no_safe_prefix' &&
          prepared.reason !== 'preflight_window_insufficient' &&
          prepared.reason !== 'summary_cancelled' &&
          prepared.reason !== 'summary_call_failed'
        )
          return { compacted: false, reason: prepared.reason };
        if (prepared?.prepared) {
          const committed = await commitAutoCompaction(
            deps,
            prepared.candidate,
            AbortSignal.any([input.signal, pending.signal]),
            'background',
          );
          if (committed.compacted || committed.reason !== 'stale_candidate') {
            const sourceOperationId = pending.trace?.operationId();
            return sourceOperationId && committed.compacted ? { ...committed, sourceOperationId } : committed;
          }
        }
      } finally {
        if (this.pending.get(session) === pending) this.clear(session, input.turnId);
      }
    } else if (pending) {
      this.clear(session, pending.turnId);
    }
    return autoCompactSurface(deps, input);
  }

  clear(session: AgentSessionId, turnId: TurnId): void {
    const pending = this.pending.get(session);
    if (pending?.turnId !== turnId) return;
    this.pending.delete(session);
    pending.controller.abort();
  }

  private policy(deps: Dependencies, input: Input): string {
    const { workspaceId, sessionId, agentSessionId, agentId } = input.route;
    const {
      modeRef,
      policyVersion,
      model,
      providerBinding,
      toolSetVersion,
      toolSnapshot,
      pluginBindings,
      contextExtensions,
      disabledSkills,
      remoteInitiated,
      nonInteractive,
      responses,
      executionPolicy,
    } = input.config;
    return deps.hash({
      workspaceId,
      sessionId,
      agentSessionId,
      agentId,
      modeRef,
      policyVersion,
      model,
      providerBinding,
      summaryFallback: input.config.summaryFallback ?? null,
      binding: input.binding ?? providerBinding,
      toolSetVersion,
      toolSnapshot,
      pluginBindings,
      contextExtensions,
      disabledSkills,
      remoteInitiated,
      nonInteractive,
      responses,
      executionPolicy,
      contextWindow: input.contextWindow,
      canReadToolResults: input.canReadToolResults ?? false,
      options: input.options ?? null,
    });
  }
}
