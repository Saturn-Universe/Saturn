import type { AgentSessionId, TurnId } from '@saturn-universe/core';
import { autoCompactSurface, commitAutoCompaction, prepareAutoCompaction } from './compaction.js';

type Dependencies = Parameters<typeof autoCompactSurface>[0];
type Input = Parameters<typeof autoCompactSurface>[1];
type Prepared = Awaited<ReturnType<typeof prepareAutoCompaction>>;

interface PendingSummary {
  readonly turnId: TurnId;
  readonly policy: string;
  readonly controller: AbortController;
  readonly result: Promise<Prepared | undefined>;
}

/** Speculative work may prepare a summary, but only the foreground loop can install it. */
export class BackgroundCompaction {
  private readonly pending = new Map<AgentSessionId, PendingSummary>();

  warm(deps: Dependencies, input: Input, used: number, threshold: number): void {
    const lead = Math.min(32_000, Math.floor(threshold / 8));
    if (used < threshold - lead || used >= threshold || input.signal.aborted) return;
    const session = input.route.agentSessionId;
    const policy = this.policy(deps, input);
    const previous = this.pending.get(session);
    if (previous?.policy === policy) return;
    if (previous) this.clear(session, previous.turnId);
    const controller = new AbortController();
    const signal = AbortSignal.any([input.signal, controller.signal]);
    const result = prepareAutoCompaction(deps, { ...input, signal }).catch(() => {
      if (!signal.aborted) deps.logger?.info({ runId: input.route.runId }, 'Background compaction failed');
      return undefined;
    });
    this.pending.set(session, { turnId: input.turnId, policy, controller, result });
  }

  async compact(deps: Dependencies, input: Input): ReturnType<typeof autoCompactSurface> {
    const session = input.route.agentSessionId;
    const pending = this.pending.get(session);
    if (pending && pending.policy === this.policy(deps, input)) {
      try {
        const prepared = await pending.result;
        input.signal.throwIfAborted();
        if (this.pending.get(session) !== pending || pending.controller.signal.aborted)
          return { compacted: false, reason: 'summary_cancelled' };
        if (prepared?.prepared) {
          const committed = await commitAutoCompaction(
            deps,
            prepared.candidate,
            AbortSignal.any([input.signal, pending.controller.signal]),
            'background',
          );
          if (committed.compacted || committed.reason !== 'stale_candidate') return committed;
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
      input.options ?? null,
    ]);
  }
}
