import { NO_PROVIDER_CREDENTIAL } from '@saturn-universe/core';
import { Admission, Endpoint, Quota, PrewarmWait } from './admission.js';
import type {
  ModelRequest,
  ModelInvocationOptions,
  ProviderPool,
  Usage,
  ModelError,
} from '@saturn-universe/core';
import { GatewayError } from './errors.js';

type RouteOptions = ModelInvocationOptions & { yieldPrewarm?: () => void };

interface Lease {
  member: number;
  route: ProviderPool['members'][number];
  single: boolean;
  valid(): boolean;
  observe(headers: Headers): void;
  withdraw(): void;
  finish(usage?: Usage): void;
  fail(error: GatewayError, partialOutput: boolean): GatewayError;
}

export class PoolRouter {
  private readonly states;
  private readonly affinity = new Map<string, number>();
  private failovers = 0;
  private readonly group;
  constructor(
    readonly pool: ProviderPool,
    private readonly admission = new Admission(),
    readonly single = false,
  ) {
    const shared = <T>(map: Map<string, T>, key: string, fallback: T) => {
      const value = map.get(key) ?? fallback;
      map.set(key, value);
      return value;
    };
    const keys = pool.members.map((route) =>
      route.apiKeyRef === NO_PROVIDER_CREDENTIAL ? new URL(route.baseURL).origin : route.apiKeyRef,
    );
    this.group = shared(admission.groups, JSON.stringify([...new Set(keys)].sort()), { active: 0 });
    this.states = pool.members.map((route, index) => ({
      route,
      index,
      score: 0,
      quota: shared(
        admission.quotas,
        keys[index]!,
        new Quota(Math.max(admission.memberLimit, admission.standaloneLimit)),
      ),
      endpoint: shared(admission.endpoints, new URL(route.baseURL).origin, new Endpoint()),
      localUntil: 0,
      get until() {
        return Math.max(this.localUntil, this.quota.until, this.endpoint.until);
      },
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
  schedule(
    request: ModelRequest,
    options: RouteOptions,
    hasKey: (ref: string) => boolean,
    expiresAt: number,
    boundMember?: number,
  ) {
    if (!this.admission.enabled) return Promise.resolve(this.acquire(request, options, hasKey));
    return this.admission.wait(request.agentSessionId, options, () =>
      this.acquire(request, options, hasKey, expiresAt, boundMember),
    );
  }
  acquire(request: ModelRequest, options: RouteOptions, hasKey: (ref: string) => boolean): Lease;
  acquire(
    request: ModelRequest,
    options: RouteOptions,
    hasKey: (ref: string) => boolean,
    expiresAt: number,
    boundMember?: number,
  ): Lease | number | PrewarmWait;
  acquire(
    request: ModelRequest,
    options: RouteOptions,
    hasKey: (ref: string) => boolean,
    expiresAt?: number,
    boundMember?: number,
  ): Lease | number | PrewarmWait {
    const now = Date.now();
    const session = request.agentSessionId;
    const pinned =
      !this.single &&
      request.responses.fullInput.some(
        (item) =>
          item.encrypted_content !== undefined ||
          item.provider_options !== undefined ||
          (Array.isArray(item.content) &&
            item.content.some((part) => part && typeof part === 'object' && 'provider_options' in part)),
      );
    const previous = boundMember ?? options.previousPoolMember;
    if (pinned && (!previous || !this.states[previous - 1]))
      throw new GatewayError('continuation_unavailable');
    const eligible = (pinned || boundMember ? [this.states[previous! - 1]!] : this.states).filter(
      (s) => s.route.apiKeyRef === NO_PROVIDER_CREDENTIAL || hasKey(s.route.apiKeyRef),
    );
    if (!eligible.length) throw new GatewayError('auth');
    const background = options.purpose === 'worker' || options.purpose === 'prewarm';
    const memberLimit = this.single ? this.admission.standaloneLimit : this.admission.memberLimit;
    const capacity = this.single
      ? memberLimit
      : Math.min(this.admission.groupLimit, this.states.length * memberLimit);
    const reserve = background && capacity > 1 ? 1 : 0;
    // Small summaries also defer if this route exposed a live token budget.
    // Do not take the only post-429 probe while waiting for capacity.
    const defer =
      expiresAt !== undefined &&
      options.purpose === 'prewarm' &&
      memberLimit > 1 &&
      (request.budget.estimatedInputTokens >= 32_000 ||
        eligible.some((s) => s.quota.tokens.hasHint(s.route.modelId, now)));
    let budgetAt = Infinity;
    const available = eligible.filter((s) => {
      if (s.until > now || (defer && s.quota.capacity === 1)) return false;
      if (expiresAt === undefined) return true;
      if (
        this.group.active >= capacity - reserve ||
        s.quota.active >= Math.min(memberLimit, s.quota.capacity) ||
        s.endpoint.probing
      )
        return false;
      if (options.purpose === 'prewarm') {
        const retryAt = s.quota.tokens.retryAt(s.route.modelId, request.budget.estimatedInputTokens, now);
        if (retryAt !== undefined) {
          budgetAt = Math.min(budgetAt, retryAt);
          return false;
        }
      }
      return true;
    });
    const ready =
      available.length > 1 ? available.filter((s) => s.index + 1 !== options.failedPoolMember) : available;
    if (!ready.length) {
      const first = eligible.reduce((a, b) => (a.until <= b.until ? a : b));
      if (expiresAt !== undefined) {
        if (Number.isFinite(budgetAt)) return new PrewarmWait(budgetAt);
        if (
          defer &&
          eligible.some((s) => s.quota.capacity === 1 || (s.quota.limit < memberLimit && s.quota.active > 0))
        )
          return new PrewarmWait();
        // A 429 shrinks this credential to a single recovery probe. A prewarm
        // dispatched before the throttle may still occupy that slot. Yield
        // only when the cooldown has elapsed and no other route is ready.
        if (options.purpose === 'main' || options.purpose === 'summary') {
          const blocked = eligible.find(
            ({ quota, until, endpoint }) =>
              until <= now &&
              quota.until > 0 &&
              !endpoint.probing &&
              quota.active > 0 &&
              quota.active === quota.prewarms.size,
          );
          if (blocked) for (const yieldSlot of blocked.quota.prewarms) yieldSlot();
        }
        const next = Math.min(...eligible.map((s) => (s.until > now ? s.until : Infinity)));
        if (first.until <= now || next < expiresAt || options.purpose === 'prewarm') return next;
      }
      throw new GatewayError(
        'rate_limit',
        expiresAt === undefined,
        false,
        first.until - now,
        expiresAt === undefined ? undefined : 'Model rate_limit cooldown exceeds request deadline',
        this.single
          ? {}
          : {
              pool: {
                member: first.index + 1,
                alternateAvailable: false,
                partialOutput: false,
                retryAtMs: first.until,
              },
            },
      );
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
    // A speculative detour for token capacity must not move the session.
    if (this.pool.stickyPerSession && options.purpose !== 'prewarm') {
      this.affinity.set(session, state.index);
      if (this.affinity.size > 4096) this.affinity.delete(this.affinity.keys().next().value!);
    }
    const chosen = state;
    const { quota, endpoint } = chosen;
    const generation = quota.generation;
    const observe =
      expiresAt === undefined
        ? undefined
        : quota.tokens.reserve(
            chosen.route.modelId,
            request.budget.estimatedInputTokens,
            options.purpose === 'prewarm',
          );
    const probe = endpoint.until > 0;
    if (probe) endpoint.probing = true;
    this.group.active++;
    quota.active++;
    const yieldPrewarm = options.purpose === 'prewarm' ? options.yieldPrewarm : undefined;
    if (yieldPrewarm) quota.prewarms.add(yieldPrewarm);
    chosen.inFlight++;
    chosen.requests++;
    if (options.failedPoolMember && options.failedPoolMember !== chosen.index + 1) this.failovers++;
    const member = chosen.index + 1;
    let released = false;
    const release = (usage?: Usage) => {
      released = true;
      observe?.();
      this.group.active--;
      quota.active--;
      if (yieldPrewarm) quota.prewarms.delete(yieldPrewarm);
      if (probe) endpoint.probing = false;
      chosen.inFlight--;
      if (usage) chosen.tokens += usage.inputTokens + usage.outputTokens;
    };
    return {
      member,
      observe: (headers) => {
        if (released || !observe) return;
        observe(headers);
        this.admission.drain();
      },
      route: chosen.route,
      single: this.single,
      withdraw: () => {
        if (released) return;
        release();
        chosen.requests--;
        this.admission.drain();
      },
      valid: () =>
        !released &&
        (!this.admission.enabled ||
          (quota.generation === generation &&
            chosen.until <= Date.now() &&
            quota.active <= quota.capacity &&
            (!endpoint.until || probe))),
      finish: (usage?: Usage) => {
        if (released) return;
        release(usage);
        quota.success(generation);
        if (!endpoint.until || probe) endpoint.failures = endpoint.until = 0;
        this.admission.drain();
      },
      fail: (error: GatewayError, partialOutput: boolean) => {
        if (released) return error;
        const e =
          !this.single &&
          error.poolFailure &&
          error.error.code !== 'auth' &&
          error.error.code !== 'context_overflow'
            ? { ...error.error, code: 'rate_limit' as const, retryable: true }
            : error.error;
        release(e.usage);
        quota.successes = 0;
        const duration = cooldown(e, error.poolFailure);
        const time = Date.now();
        if (this.admission.enabled && e.details?.phase === 'dns') {
          if (++endpoint.failures >= 2) endpoint.until = time + 10000;
        } else if (!endpoint.until && (e.code === 'rate_limit' || e.code === 'provider_internal'))
          endpoint.failures = 0;
        if (this.admission.enabled && e.code === 'rate_limit' && error.poolFailure !== 'quarantine')
          quota.throttle(time, e.retryAfterMs, memberLimit, error.poolFailure === 'token_throttle');
        if (duration && !this.single) {
          chosen.localUntil = Math.max(
            chosen.localUntil,
            Math.min(8_640_000_000_000_000, time + Math.max(duration, e.retryAfterMs ?? 0)),
          );
          chosen.score = 0;
          for (const [id, index] of this.affinity) if (index === chosen.index) this.affinity.delete(id);
        }
        this.admission.drain();
        if (this.single) return error;
        const earliest = Math.min(...eligible.map((s) => s.until));
        const alternateAvailable = !!duration && !partialOutput && !e.outcomeUnknown && earliest <= time;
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
