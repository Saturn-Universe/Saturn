import { expect, it, vi } from 'vitest';
import { Admission, Quota } from './admission.js';

it('halves only once per congestion window and grows after successful probes', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    const quota = new Quota(8);
    const old = quota.generation;
    quota.throttle(0, 40000);
    quota.throttle(10, 40000);
    expect(quota.limit).toBe(4);
    expect(quota.until).toBe(40010);
    now.mockReturnValue(40010);
    quota.success(old);
    expect(quota.capacity).toBe(1);
    quota.throttle(40010, 40000);
    expect(quota.limit).toBe(2);
    expect(quota.until).toBeGreaterThanOrEqual(120010);
    now.mockReturnValue(quota.until);
    quota.success(quota.generation);
    expect(quota.capacity).toBe(2);
    quota.success(quota.generation);
    expect(quota.capacity).toBe(3);
  } finally {
    now.mockRestore();
  }
});

it('rotates queued worker sessions after foreground work', async () => {
  const queue = new Admission();
  let open = false;
  const order: string[] = [];
  const tasks = ['a', 'a', 'b', 'main', 'b'].map((session) =>
    queue.wait(
      session,
      {
        signal: new AbortController().signal,
        timeoutMs: 100,
        purpose: session === 'main' ? 'main' : 'worker',
      },
      () => {
        if (!open) return Infinity;
        order.push(session);
        return {};
      },
    ),
  );
  open = true;
  queue.drain();
  await Promise.all(tasks);
  expect(order).toEqual(['main', 'a', 'b', 'a', 'b']);
});

it('accounts for pending inputs once and ignores other models and stale token hints', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const budget = new Quota(4).tokens;
    const headers = new Headers({
      'x-ratelimit-limit-tokens': '100000',
      'x-ratelimit-remaining-tokens': '10000',
      'x-ratelimit-reset-tokens': '54s',
    });
    budget.reserve('a', 30000)(headers);
    expect(budget.retryAt('a', 4000, 1000)).toBeUndefined();
    const release = budget.reserve('a', 5000);
    expect(budget.retryAt('a', 4000, 1000)).toBe(2800);
    expect(budget.retryAt('b', 4000, 1000)).toBeUndefined();
    release();
    release(headers);
    expect(budget.retryAt('a', 4000, 1000)).toBeUndefined();
    expect(budget.retryAt('a', 20000, 1000)).toBe(19000);
    expect(budget.retryAt('a', 20000, 19000)).toBeUndefined();
    expect(budget.retryAt('a', 100000, 55000)).toBeUndefined();
    for (const reset of ['', 'NaN', '0ms', '2m', '1h', '-1s']) {
      const other = new Quota(4).tokens;
      headers.set('x-ratelimit-reset-tokens', reset);
      other.reserve('b', 10)(headers);
      expect(other.retryAt('b', 100000, 1000)).toBeUndefined();
    }
  } finally {
    now.mockRestore();
  }
});

it('does not let a short summary reset a depleted foreground bucket', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const tokens = new Quota(4).tokens;
    const report = (left: number, reset: string) =>
      new Headers({
        'x-ratelimit-limit-tokens': '2000000',
        'x-ratelimit-remaining-tokens': String(left),
        'x-ratelimit-reset-tokens': reset,
      });
    tokens.reserve('luna', 800000)(report(100000, '57s'));
    tokens.reserve('luna', 5000, true)(report(1999720, '8ms'));
    expect(tokens.retryAt('luna', 100000, 1000)).toBe(4150);
    tokens.reserve('luna', 10000)(report(2000000, '0s'));
    expect(tokens.retryAt('luna', 100000, 1000)).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});
