import { waitForOperation } from '@saturn-universe/core';
import type { AgentSessionId, TurnId } from '@saturn-universe/core';
import { autoCompactSurface, commitAutoCompaction, prepareAutoCompaction } from './compaction.js';

type Dependencies = Parameters<typeof autoCompactSurface>[0] & {
  prewarmTrace?: {
    operationId(): string | undefined;
    finish(cancelled: boolean, prepared: boolean, reason?: string): Promise<void>;
  };
};
type Input = Parameters<typeof autoCompactSurface>[1];
type Prepared = Awaited<ReturnType<typeof prepareAutoCompaction>>;

interface PendingSummary {
  readonly turnId: TurnId;
  readonly policy: string;
  readonly controller: AbortController;
  readonly trace?: Dependencies['prewarmTrace'];
  settled?: Prepared;
  readonly result: Promise<Prepared | undefined>;
}

/** Speculative work may prepare a summary, but only the foreground loop can install it. */
export class BackgroundCompaction {
  private readonly pending = new Map<AgentSessionId, PendingSummary>();

  warm(deps: Dependencies, input: Input, used: number, threshold: number): void {
    const lead = Math.min(32_000, Math.floor(threshold / 8));
    if (used < threshold - lead || input.signal.aborted) return;
    const session = input.route.agentSessionId;
    const policy = this.policy(deps, input);
    const previous = this.pending.get(session);
    if (
      previous?.policy === policy &&
      (previous.settled?.prepared !== false || previous.settled.reason !== 'no_safe_prefix')
    )
      return;
    if (previous) this.clear(session, previous.turnId);
    const controller = new AbortController();
    const signal = AbortSignal.any([input.signal, controller.signal]);
    const result = prepareAutoCompaction(deps, { ...input, signal }).catch(() => {
      if (!signal.aborted) deps.logger?.info({ runId: input.route.runId }, 'Background compaction failed');
      return undefined;
    });
    const pending: PendingSummary = {
      turnId: input.turnId,
      policy,
      controller,
      result,
      trace: deps.prewarmTrace,
    };
    this.pending.set(session, pending);
    void result.then((prepared) => {
      if (prepared) pending.settled = prepared;
      void pending.trace?.finish(
        signal.aborted,
        !!prepared?.prepared,
        prepared && !prepared.prepared ? prepared.reason : undefined,
      );
    });
  }

  async ready(deps: Dependencies, input: Input) {
    const session = input.route.agentSessionId;
    const pending = this.pending.get(session);
    if (!pending?.settled || pending.policy !== this.policy(deps, input)) return;
    if (!pending.settled.prepared) return;
    try {
      const result = await commitAutoCompaction(
        deps,
        pending.settled.candidate,
        AbortSignal.any([input.signal, pending.controller.signal]),
        'background',
      );
      const sourceOperationId = pending.trace?.operationId();
      return sourceOperationId ? { ...result, sourceOperationId } : result;
    } finally {
      if (this.pending.get(session) === pending) this.clear(session, input.turnId);
    }
  }

  async compact(
    deps: Dependencies,
    input: Input,
    onWait?: () => void,
  ): ReturnType<typeof autoCompactSurface> {
    const session = input.route.agentSessionId;
    const pending = this.pending.get(session);
    if (pending && pending.policy === this.policy(deps, input)) {
      try {
        const remaining =
          input.deadline === undefined ? undefined : Math.floor(input.deadline - performance.now());
        if (remaining !== undefined && remaining <= 0) return { compacted: false, reason: 'summary_timeout' };
        if (!pending.settled) onWait?.();
        const signal =
          remaining === undefined
            ? input.signal
            : AbortSignal.any([input.signal, AbortSignal.timeout(remaining)]);
        const prepared = await waitForOperation(signal, () => pending.result).catch((error) => {
          if (!signal.aborted) throw error;
          return undefined;
        });
        input.signal.throwIfAborted();
        if (this.pending.get(session) !== pending || pending.controller.signal.aborted)
          return { compacted: false, reason: 'summary_cancelled' };
        if (signal.aborted) return { compacted: false, reason: 'summary_timeout' };
        if (
          prepared &&
          !prepared.prepared &&
          prepared.reason !== 'no_safe_prefix' &&
          prepared.reason !== 'preflight_window_insufficient' &&
          prepared.reason !== 'summary_call_failed'
        )
          return { compacted: false, reason: prepared.reason };
        if (prepared?.prepared) {
          const committed = await commitAutoCompaction(
            deps,
            prepared.candidate,
            AbortSignal.any([input.signal, pending.controller.signal]),
            'background',
          );
          if (committed.compacted || committed.reason !== 'stale_candidate') {
            const sourceOperationId = pending.trace?.operationId();
            return sourceOperationId ? { ...committed, sourceOperationId } : committed;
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
    return deps.hash([
      input.route.runId,
      input.turnId,
      input.config.model,
      input.config.toolSetVersion,
      input.contextWindow,
      input.canReadToolResults ?? false,
      input.options ?? null,
    ]);
  }
}
