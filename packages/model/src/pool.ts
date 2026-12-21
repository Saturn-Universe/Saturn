import type {
  ModelRequest,
  ModelInvocationOptions,
  ProviderPool,
  Usage,
  ModelError,
} from '@saturn-universe/core';
import { GatewayError } from './errors.js';

export class PoolRouter {
  private readonly states;
  private readonly affinity = new Map<string, number>();
  private failovers = 0;
  constructor(readonly pool: ProviderPool) {
    this.states = pool.members.map((route, index) => ({
      route,
      index,
      score: 0,
      until: 0,
      requests: 0,
      tokens: 0,
      inFlight: 0,
    }));
  }
  status(available: (ref: string) => boolean) {
    const now = Date.now();
    return {
      active: this.states.filter((s) => available(s.route.apiKeyRef) && s.until <= now).length,
      total: this.states.length,
      failovers: this.failovers,
      members: this.states.map(({ index, requests, tokens, inFlight, until, route }) => ({
        available: available(route.apiKeyRef),
        member: index + 1,
        requests,
        tokens,
        inFlight,
        ...(until > now ? { cooldownUntil: until } : {}),
      })),
    };
  }
  acquire(request: ModelRequest, options: ModelInvocationOptions, hasKey: (ref: string) => boolean) {
    const now = Date.now();
    const session = request.agentSessionId;
    const pinned = request.responses.fullInput.some(
      (item) =>
        item.encrypted_content !== undefined ||
        item.provider_options !== undefined ||
        (Array.isArray(item.content) &&
          item.content.some((part) => part && typeof part === 'object' && 'provider_options' in part)),
    );
    const previous = options.previousPoolMember;
    if (pinned && (!previous || !this.states[previous - 1]))
      throw new GatewayError('continuation_unavailable');
    const eligible = (pinned ? [this.states[previous! - 1]!] : this.states).filter((s) =>
      hasKey(s.route.apiKeyRef),
    );
    if (!eligible.length) throw new GatewayError('auth');
    const available = eligible.filter((s) => s.until <= now);
    const ready =
      available.length > 1 ? available.filter((s) => s.index + 1 !== options.failedPoolMember) : available;
    if (!ready.length) {
      const first = eligible.reduce((a, b) => (a.until <= b.until ? a : b));
      throw new GatewayError('rate_limit', true, false, first.until - now, undefined, {
        pool: {
          member: first.index + 1,
          alternateAvailable: false,
          partialOutput: false,
          retryAtMs: first.until,
        },
      });
    }
    const sticky = this.affinity.get(session);
    let state = ready.find((s) => s.index === sticky);
    if (!state) {
      const strategy = this.pool.strategy;
      if (strategy === 'priority') state = ready[0]!;
      else if (strategy === 'least-in-flight')
        state = ready.reduce((a, b) => (a.inFlight <= b.inFlight ? a : b));
      else {
        let total = 0;
        for (const s of ready) {
          const weight = strategy === 'weighted' ? s.route.weight : 1;
          total += weight;
          s.score += weight;
        }
        state = ready.reduce((a, b) => (a.score >= b.score ? a : b));
        state.score -= total;
      }
    }
    if (this.pool.stickyPerSession) {
      this.affinity.set(session, state.index);
      if (this.affinity.size > 4096) this.affinity.delete(this.affinity.keys().next().value!);
    }
    const chosen = state;
    chosen.inFlight++;
    chosen.requests++;
    if (options.failedPoolMember && options.failedPoolMember !== chosen.index + 1) this.failovers++;
    const member = chosen.index + 1;
    const finish = (usage?: Usage) => {
      chosen.inFlight--;
      if (usage) chosen.tokens += usage.inputTokens + usage.outputTokens;
    };
    return {
      member,
      route: chosen.route,
      finish,
      fail: (error: GatewayError, partialOutput: boolean) => {
        const e =
          error.poolFailure && error.error.code !== 'auth' && error.error.code !== 'context_overflow'
            ? { ...error.error, code: 'rate_limit' as const, retryable: true }
            : error.error;
        finish(e.usage);
        const duration = cooldown(e, error.poolFailure);
        const time = Date.now();
        if (duration) {
          chosen.until = Math.max(
            chosen.until,
            Math.min(8_640_000_000_000_000, time + Math.max(duration, e.retryAfterMs ?? 0)),
          );
          chosen.score = 0;
          for (const [id, index] of this.affinity) if (index === chosen.index) this.affinity.delete(id);
        }
        const earliest = Math.min(...eligible.map((s) => s.until));
        const alternateAvailable = !!duration && !partialOutput && earliest <= time;
        return new GatewayError(
          e.code,
          !partialOutput && (e.retryable || alternateAvailable),
          e.outcomeUnknown,
          e.retryAfterMs,
          e.message,
          {
            ...e,
            pool: {
              member,
              alternateAvailable,
              partialOutput,
              ...(earliest > time ? { retryAtMs: earliest } : {}),
            },
          },
        );
      },
    };
  }
}

function cooldown(e: ModelError, failure: GatewayError['poolFailure']) {
  if (e.code === 'auth' || (e.code === 'rate_limit' && failure === 'quarantine')) return 300_000;
  if (e.code === 'rate_limit') return e.retryAfterMs || 10_000;
  if (
    e.code === 'transport' ||
    e.code === 'provider_internal' ||
    (e.code === 'timeout' && e.details?.timeoutKind !== 'deadline')
  )
    return 2_000;
  return 0;
}
