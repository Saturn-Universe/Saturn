import type { ModelInvocationOptions } from '@saturn-universe/core';
import { defaultTeamConcurrency } from '@saturn-universe/core';
import { GatewayError } from './errors.js';
import { TokenBudget } from './token-budget.js';

export interface ModelAdmissionOptions {
  /** Concurrent requests per credential. Defaults to two for pools, a team plus coordinator otherwise. */
  readonly memberLimit?: number;
  /** Concurrent requests across one set of credential references. Defaults to four for pools. */
  readonly groupLimit?: number;
}

// A throttled credential needs a successful foreground probe, not a timer
// that wakes every speculative request at the end of Retry-After.
export class PrewarmWait {
  constructor(readonly until = Infinity) {}
}

type Waiter = {
  priority: number;
  session: string;
  run(): number | undefined;
};

// Capacity waits are woken by release. Only cooldowns need a timer.
export class Admission {
  readonly memberLimit: number;
  readonly groupLimit: number;
  readonly standaloneLimit: number;
  readonly enabled: boolean;
  readonly key: string;
  constructor(settings: false | ModelAdmissionOptions = {}) {
    this.enabled = settings !== false;
    this.memberLimit = settings && settings.memberLimit !== undefined ? settings.memberLimit : 2;
    this.groupLimit = settings && settings.groupLimit !== undefined ? settings.groupLimit : 4;
    this.standaloneLimit = settings
      ? Math.min(
          settings.memberLimit ?? defaultTeamConcurrency + 1,
          settings.groupLimit ?? defaultTeamConcurrency + 1,
        )
      : defaultTeamConcurrency + 1;
    if (![this.memberLimit, this.groupLimit].every((n) => Number.isSafeInteger(n) && n > 0))
      throw new RangeError('Model admission limits must be positive safe integers');
    this.key = this.enabled ? [this.memberLimit, this.groupLimit, this.standaloneLimit].join('/') : 'off';
  }
  private readonly pending = new Set<Waiter>();
  private readonly served = new Map<string, number>();
  private sequence = 0;
  private timer?: ReturnType<typeof setTimeout>;
  readonly quotas = new Map<string, Quota>();
  readonly endpoints = new Map<string, Endpoint>();
  readonly groups = new Map<string, { active: number }>();

  wait<T extends object>(
    session: string,
    options: ModelInvocationOptions,
    tryAcquire: () => T | number | PrewarmWait,
  ) {
    const { signal, purpose } = options;
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      const remove = () => {
        this.pending.delete(waiter);
        signal.removeEventListener('abort', cancel);
      };
      const cancel = () => {
        remove();
        reject(signal.reason);
        this.drain();
      };
      let notified = false;
      const recoveryDeadline = Date.now() + Math.min(30_000, Math.floor(options.timeoutMs / 2));
      const waiter: Waiter = {
        priority: purpose === 'worker' ? 1 : purpose === 'prewarm' ? 2 : 0,
        session,
        run: () => {
          try {
            if (notified && purpose === 'prewarm' && Date.now() >= recoveryDeadline)
              throw new GatewayError('cancelled', false, false, undefined, 'Prewarm recovery wait expired');
            const result = tryAcquire();
            if (typeof result === 'number' || result instanceof PrewarmWait) {
              if (purpose !== 'prewarm' || result instanceof PrewarmWait) {
                if (!notified) options.onQueued?.();
                notified = true;
                return result instanceof PrewarmWait ? Math.min(result.until, recoveryDeadline) : result;
              }
              throw new GatewayError('cancelled', false, false, undefined, 'No spare model capacity');
            }
            resolve(result);
          } catch (error) {
            reject(error);
          }
          remove();
        },
      };
      this.pending.add(waiter);
      signal.addEventListener('abort', cancel, { once: true });
      this.drain();
    });
  }

  drain() {
    clearTimeout(this.timer);
    let next = Infinity;
    // One turn per worker session before serving another request from that session.
    const rank = (w: Waiter) => this.served.get(w.session) ?? 0;
    const turns = new Map<string, number>();
    const waiting = [...this.pending].map((waiter) => {
      const turn = turns.get(waiter.session) ?? 0;
      turns.set(waiter.session, turn + 1);
      return { waiter, turn };
    });
    waiting.sort(
      (a, b) => a.waiter.priority - b.waiter.priority || a.turn - b.turn || rank(a.waiter) - rank(b.waiter),
    );
    for (const { waiter } of waiting) {
      if (!this.pending.has(waiter)) continue;
      const until = waiter.run();
      if (until !== undefined) next = Math.min(next, until);
      else this.served.set(waiter.session, ++this.sequence);
    }
    if (!this.pending.size) this.served.clear();
    if (this.pending.size && Number.isFinite(next))
      this.timer = setTimeout(() => this.drain(), Math.min(2147483647, Math.max(1, next - Date.now())));
  }
}

export class Quota {
  readonly tokens = new TokenBudget();
  readonly prewarms = new Set<() => void>();
  active = 0;
  limit: number;
  constructor(readonly maximum: number) {
    this.limit = maximum;
  }
  get capacity() {
    return this.until ? 1 : this.limit;
  }
  until = 0;
  generation = 0;
  failures = 0;
  successes = 0;

  throttle(now: number, retryAfterMs?: number, ceiling = this.maximum, tokenLimited = false) {
    if (now >= this.until) {
      // A token bucket is not a concurrency limit. Keep one extra slot after
      // a successful probe, without raising a previously reduced limit.
      const current = Math.min(ceiling, this.limit);
      this.limit = Math.max(tokenLimited ? Math.min(2, current) : 1, Math.floor(current / 2));
      this.generation++;
      this.failures++;
      this.successes = 0;
    }
    const base = Math.max(1000, retryAfterMs || 10000);
    const backoff = this.failures > 1 ? Math.min(120000, base * 2 ** Math.min(7, this.failures - 1)) : 0;
    const delay = Math.max(retryAfterMs || 10000, Math.ceil(backoff * (1 + Math.random() / 4)));
    this.until = Math.max(this.until, Math.min(8_640_000_000_000_000, now + delay));
  }

  success(generation: number) {
    // A slow request sent before a 429 cannot count as a recovery probe.
    if (generation !== this.generation || this.until > Date.now()) return;
    this.failures = 0;
    this.until = 0;
    if (this.limit < this.maximum && ++this.successes >= 2) {
      this.limit++;
      this.successes = 0;
    }
  }
}

export class Endpoint {
  failures = 0;
  until = 0;
  probing = false;
}
