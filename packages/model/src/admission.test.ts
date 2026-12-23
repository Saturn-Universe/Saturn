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
