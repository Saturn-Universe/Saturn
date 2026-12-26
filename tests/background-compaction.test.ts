import { beforeEach, expect, it, vi } from 'vitest';
import type { AgentExecutionScope, TurnId } from '@saturn-universe/core';
import { BackgroundCompaction, CompactionCache } from '../packages/runtime/src/background-compaction.js';
import {
  autoCompactSurface,
  commitAutoCompaction,
  prepareAutoCompaction,
} from '../packages/runtime/src/compaction.js';
import { config, hash, binding } from './fixtures/event-fixtures.js';

vi.mock('../packages/runtime/src/compaction.js', () => ({
  autoCompactSurface: vi.fn(),
  prepareAutoCompaction: vi.fn(),
  commitAutoCompaction: vi.fn(),
}));

const route = { runId: 'run', agentSessionId: 'session' } as AgentExecutionScope;
const turnId = 'turn' as TurnId;
const deps = { hash } as Parameters<typeof autoCompactSurface>[0];
const input = { route, turnId, config, signal: new AbortController().signal, contextWindow: 100_000 };
const candidate = {
  route,
  turnId,
  preparedSurfaceSeq: 5,
  sourceIdentity: 'prefix',
  replacedCount: 2,
  summary: 'Keep the first constraint.',
  summaryModelRef: 'fixture',
  halvings: 0,
};
beforeEach(() => vi.resetAllMocks());

it('prepares once in the lead window and installs only when the foreground needs the summary', async () => {
  const worker = new BackgroundCompaction();
  vi.mocked(prepareAutoCompaction).mockResolvedValue({ prepared: true, candidate });
  vi.mocked(commitAutoCompaction).mockResolvedValue({ compacted: false, reason: 'stale_candidate' });
  vi.mocked(autoCompactSurface).mockResolvedValue({ compacted: false, reason: 'no_safe_prefix' });
  worker.warm(deps, input, 65_000, 80_000);
  expect(prepareAutoCompaction).not.toHaveBeenCalled();
  worker.warm(deps, input, 72_000, 80_000);
  worker.warm(deps, input, 75_000, 80_000);
  await Promise.resolve();
  expect(prepareAutoCompaction).toHaveBeenCalledTimes(1);
  expect(commitAutoCompaction).not.toHaveBeenCalled();
  await expect(worker.compact(deps, input)).resolves.toMatchObject({ reason: 'no_safe_prefix' });
  expect(commitAutoCompaction).toHaveBeenCalledTimes(1);
  expect(autoCompactSurface).toHaveBeenCalledTimes(1);
});

it('cancels superseded preparation and never installs an abandoned turn', async () => {
  const worker = new BackgroundCompaction();
  vi.mocked(prepareAutoCompaction).mockResolvedValue({ prepared: true, candidate });
  worker.warm(deps, input, 72_000, 80_000);
  const firstSignal = vi.mocked(prepareAutoCompaction).mock.calls[0]![1].signal;
  const next = { ...input, turnId: 'next' as TurnId };
  worker.warm(deps, next, 72_000, 80_000);
  const nextSignal = vi.mocked(prepareAutoCompaction).mock.calls[1]![1].signal;
  worker.clear(route.agentSessionId, turnId);
  expect(firstSignal.aborted).toBe(true);
  expect(nextSignal.aborted).toBe(false);
  worker.clear(route.agentSessionId, next.turnId);
  expect(nextSignal.aborted).toBe(true);
  await worker.compact(deps, next);
  expect(commitAutoCompaction).not.toHaveBeenCalled();
  expect(autoCompactSurface).toHaveBeenCalledOnce();
});

it('does not await a pending summary on a soft trigger or restart it after the hard deadline', async () => {
  const worker = new BackgroundCompaction();
  vi.mocked(prepareAutoCompaction).mockImplementation(() => new Promise(() => {}));
  worker.warm(deps, input, 82_000, 80_000);
  expect(await worker.ready(deps, input)).toBeUndefined();
  const signal = vi.mocked(prepareAutoCompaction).mock.calls[0]![1].signal;
  const outcome = await worker.compact(deps, { ...input, deadline: performance.now() + 50 });
  expect(outcome).toEqual({ compacted: false, reason: 'summary_timeout' });
  expect(signal.aborted).toBe(true);
  expect(autoCompactSurface).not.toHaveBeenCalled();
  expect(commitAutoCompaction).not.toHaveBeenCalled();
});

it('commits a ready candidate before pruning without generating a second summary', async () => {
  const worker = new BackgroundCompaction();
  vi.mocked(prepareAutoCompaction).mockResolvedValue({ prepared: true, candidate });
  vi.mocked(commitAutoCompaction).mockResolvedValue({
    compacted: true,
    compactionId: 'ok',
    boundary: 'turn',
    halvings: 0,
    replacedCount: 2,
  });
  worker.warm(deps, input, 72_000, 80_000);
  await vi.waitFor(async () => expect(await worker.ready(deps, input)).toMatchObject({ compacted: true }));
  expect(autoCompactSurface).not.toHaveBeenCalled();
  expect(commitAutoCompaction).toHaveBeenCalledOnce();
});

const warmInput = {
  ...input,
  binding,
  route: { ...route, workspaceId: 'w', sessionId: 's', agentId: 'a' } as AgentExecutionScope,
};
const nextInput = {
  ...warmInput,
  route: { ...warmInput.route, runId: 'second' as AgentExecutionScope['runId'] },
  turnId: 'followup' as TurnId,
};
async function save(worker: BackgroundCompaction, sample = warmInput, completed = true) {
  vi.mocked(prepareAutoCompaction).mockResolvedValue({
    prepared: true,
    candidate: { ...candidate, route: sample.route },
  });
  worker.warm(deps, sample, 72_000, 80_000);
  await Promise.resolve();
  await Promise.resolve();
  worker.finish(sample.route.agentSessionId, sample.turnId, completed);
}

it('stores no old routing or signal and retries adoption with the current route only', async () => {
  const cache = new CompactionCache();
  const worker = new BackgroundCompaction(cache);
  const controller = new AbortController();
  await save(worker, { ...warmInput, signal: controller.signal });
  const saved = cache.get(route.agentSessionId);
  if (!saved || !('candidate' in saved)) throw Error('Expected a completed summary');
  expect(saved.candidate).not.toHaveProperty('route');
  expect(saved.candidate).not.toHaveProperty('turnId');
  expect(saved).not.toHaveProperty('signal');
  controller.abort();
  vi.mocked(commitAutoCompaction).mockResolvedValue({
    compacted: true,
    compactionId: 'ok',
    boundary: 'turn',
    halvings: 0,
    replacedCount: 2,
  });
  await expect(worker.ready(deps, nextInput)).resolves.toMatchObject({ compacted: true });
  const [, adopted, signal] = vi.mocked(commitAutoCompaction).mock.calls[0]!;
  expect(adopted).toMatchObject({ route: nextInput.route, turnId: nextInput.turnId });
  expect(signal?.aborted).toBe(false);
  expect(cache.get(route.agentSessionId)).toBeUndefined();
});

it.each([
  { route: { ...nextInput.route, workspaceId: 'different' } },
  { route: { ...nextInput.route, sessionId: 'different' } },
  { route: { ...nextInput.route, agentId: 'different' } },
  { config: { ...config, modeRef: 'different' } },
  { config: { ...config, policyVersion: 'different' } },
  { config: { ...config, toolSetVersion: 'different' } },
  { config: { ...config, model: { ...config.model, profileRef: 'different' } } },
  { binding: { ...binding, credentialScopeRef: 'different' } },
  { binding: { ...binding, profileRevision: 'different' } },
  { options: { prewarm: false } },
  { options: { enabled: false } },
  { signal: AbortSignal.abort() },
])('invalidates incompatible or cancelled adoption %#', async (change) => {
  const cache = new CompactionCache();
  const worker = new BackgroundCompaction(cache);
  await save(worker);
  expect(cache.get(route.agentSessionId)).toBeDefined();
  await worker.ready(deps, { ...nextInput, ...change } as typeof nextInput);
  expect(cache.get(route.agentSessionId)).toBeUndefined();
  await worker.ready(deps, nextInput);
  expect(commitAutoCompaction).not.toHaveBeenCalled();
});

it('evicts the oldest entry globally, expires idle summaries and clears a closing Mode', async () => {
  vi.useFakeTimers();
  try {
    const cache = new CompactionCache(1, 500);
    const a = new BackgroundCompaction(cache);
    const b = new BackgroundCompaction(cache);
    await save(a);
    const other = {
      ...warmInput,
      route: { ...warmInput.route, agentSessionId: 'other' as AgentExecutionScope['agentSessionId'] },
    };
    await save(b, other);
    expect(cache.get(route.agentSessionId)).toBeUndefined();
    expect(cache.get(other.route.agentSessionId)).toBeDefined();
    vi.advanceTimersByTime(501);
    expect(cache.get(other.route.agentSessionId)).toBeUndefined();
    await save(a);
    cache.invalidate(warmInput.route.sessionId);
    expect(cache.get(route.agentSessionId)).toBeUndefined();
    await save(b, other);
    b.close();
    expect(cache.get(other.route.agentSessionId)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('never carries undispatched work or an interrupted turn across boundaries', async () => {
  const cache = new CompactionCache();
  const worker = new BackgroundCompaction(cache);
  await save(worker, warmInput, false);
  expect(cache.get(route.agentSessionId)).toBeUndefined();
  vi.mocked(prepareAutoCompaction).mockResolvedValue({ prepared: true, candidate });
  worker.warm(deps, warmInput, 72_000, 80_000);
  worker.finish(route.agentSessionId, turnId, true);
  await Promise.resolve();
  await Promise.resolve();
  expect(cache.get(route.agentSessionId)).toBeUndefined();
  worker.warm(deps, warmInput, 72_000, 80_000);
  worker.close();
  expect(vi.mocked(prepareAutoCompaction).mock.calls.at(-1)![1].signal.aborted).toBe(true);
});

it('allows foreground hard recovery when prewarming is disabled', async () => {
  const worker = new BackgroundCompaction();
  const disabled = { ...input, options: { prewarm: false } };
  worker.warm(deps, disabled, 85_000, 80_000);
  expect(prepareAutoCompaction).not.toHaveBeenCalled();
  await worker.compact(deps, disabled);
  expect(autoCompactSurface).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'allows only demanded work extra time with a fixed upper bound (late=%s)',
  async (late) => {
    vi.useFakeTimers();
    const worker = new BackgroundCompaction();
    try {
      const first = { ...input, binding, contextWindow: 1_000_000, canReadToolResults: true };
      const second = { ...first, turnId: 'second' as TurnId };
      const traced = {
        ...deps,
        prewarmTrace: { operationId: () => 'op', carry: () => true, finish: async () => {} },
      };
      vi.mocked(prepareAutoCompaction).mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ prepared: true, candidate }), late ? 61_000 : 47_000),
          ),
      );
      vi.mocked(commitAutoCompaction).mockResolvedValue({
        compacted: true,
        compactionId: 'ok',
        boundary: 'turn',
        halvings: 0,
        replacedCount: 2,
      });
      worker.warm(traced, first, 760_000, 780_000);
      const signal = vi.mocked(prepareAutoCompaction).mock.calls[0]![1].signal;
      worker.finish(route.agentSessionId, turnId, true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await worker.ready(traced, second)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(35_000);
      expect(signal.aborted).toBe(false);
      expect(await worker.ready(traced, second)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(17_000);
      const result = await worker.ready(traced, second);
      expect(signal.aborted).toBe(late);
      expect(result?.compacted ?? false).toBe(!late);
      expect(prepareAutoCompaction).toHaveBeenCalledOnce();
      expect(commitAutoCompaction).toHaveBeenCalledTimes(late ? 0 : 1);
    } finally {
      worker.close();
      vi.useRealTimers();
    }
  },
);

it.each([true, false])(
  'reserves hard recovery time without leaking a speculative candidate (carried %s)',
  async (carried) => {
    vi.useFakeTimers();
    const worker = new BackgroundCompaction();
    try {
      const traced = {
        ...deps,
        prewarmTrace: { operationId: () => 'op', carry: () => true, finish: async () => {} },
      };
      const initial = { ...warmInput, contextWindow: 900_000, deadline: performance.now() + 90_000 };
      let resolve!: (value: { prepared: true; candidate: typeof candidate }) => void;
      vi.mocked(prepareAutoCompaction).mockImplementation(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      );
      vi.mocked(autoCompactSurface).mockResolvedValue({ compacted: false, reason: 'no_safe_prefix' });
      worker.warm(traced, initial, 780_000, 800_000);
      const signal = vi.mocked(prepareAutoCompaction).mock.calls[0]![1].signal;
      if (carried) worker.finish(route.agentSessionId, turnId, true);
      const current = carried ? { ...initial, ...nextInput, contextWindow: 900_000 } : initial;
      const result = worker.compact(traced, current);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(autoCompactSurface).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ reason: 'no_safe_prefix' });
      expect(signal.aborted).toBe(true);
      expect(autoCompactSurface).toHaveBeenCalledExactlyOnceWith(traced, current);
      resolve({ prepared: true, candidate });
      await vi.advanceTimersByTimeAsync(1);
      expect(await worker.ready(traced, current)).toBeUndefined();
      expect(commitAutoCompaction).not.toHaveBeenCalled();
    } finally {
      worker.close();
      vi.useRealTimers();
    }
  },
);

it.each([1_000, 90_000])('distinguishes early backoff from an expired prewarm after %i ms', async (ms) => {
  vi.useFakeTimers();
  const worker = new BackgroundCompaction();
  try {
    const initial = { ...warmInput, contextWindow: 900_000, deadline: performance.now() + 90_000 };
    vi.mocked(prepareAutoCompaction).mockImplementation(
      () => new Promise((r) => setTimeout(() => r({ prepared: false, reason: 'summary_timeout' }), ms)),
    );
    vi.mocked(autoCompactSurface).mockResolvedValue({ compacted: false, reason: 'no_safe_prefix' });
    worker.warm(deps, initial, 780_000, 800_000);
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(worker.slowPrewarm(deps, initial)).toBe(ms === 90_000);
    expect(worker.slowPrewarm(deps, { ...initial, turnId: nextInput.turnId })).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(worker.slowPrewarm(deps, initial)).toBe(false);
    await vi.advanceTimersByTimeAsync(90_000 - ms);
    const current = { ...initial, deadline: performance.now() + 90_000 };
    const result = await worker.compact(deps, current);
    expect(result).toMatchObject({ reason: ms === 90_000 ? 'no_safe_prefix' : 'summary_timeout' });
    expect(autoCompactSurface).toHaveBeenCalledTimes(ms === 90_000 ? 1 : 0);
  } finally {
    worker.close();
    vi.useRealTimers();
  }
});

it('honors foreground cancellation during a reserved wait', async () => {
  const worker = new BackgroundCompaction();
  const controller = new AbortController();
  const pressure = {
    ...input,
    signal: controller.signal,
    contextWindow: 900_000,
    deadline: performance.now() + 90_000,
  };
  vi.mocked(prepareAutoCompaction).mockImplementation(() => new Promise(() => {}));
  worker.warm(deps, pressure, 780_000, 800_000);
  const result = worker.compact(deps, pressure);
  controller.abort(new Error('cancelled during wait'));
  await expect(result).rejects.toThrow('cancelled during wait');
  expect(autoCompactSurface).not.toHaveBeenCalled();
  expect(commitAutoCompaction).not.toHaveBeenCalled();
  worker.close();
});

it.each(['before', 'during'] as const)('takes over when prewarm queues %s the hard wait', async (when) => {
  let enterQueue: (() => void) | undefined;
  const stop = vi.fn();
  const worker = new BackgroundCompaction();
  const pressure = { ...warmInput, contextWindow: 900_000, deadline: performance.now() + 90_000 };
  const traced = {
    ...deps,
    prewarmTrace: {
      operationId: () => 'op',
      onQueued: (notify: () => void) => {
        enterQueue = notify;
        if (when === 'before') notify();
        return stop;
      },
      finish: async () => {},
    },
  };
  vi.mocked(prepareAutoCompaction).mockImplementation(() => new Promise(() => {}));
  vi.mocked(autoCompactSurface).mockResolvedValue({ compacted: false, reason: 'no_safe_prefix' });
  worker.warm(traced, pressure, 780_000, 800_000);
  const signal = vi.mocked(prepareAutoCompaction).mock.calls[0]![1].signal;
  const waiting = vi.fn();
  const result = worker.compact(traced, pressure, waiting);
  if (when === 'during') enterQueue?.();
  await expect(result).resolves.toMatchObject({
    reason: 'no_safe_prefix',
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(waiting).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
  expect(signal.aborted).toBe(true);
  expect(autoCompactSurface).toHaveBeenCalledExactlyOnceWith(traced, pressure);
  worker.close();
});

it('keeps hard recovery available after speculative admission is cancelled', async () => {
  const worker = new BackgroundCompaction();
  vi.mocked(prepareAutoCompaction).mockResolvedValue({ prepared: false, reason: 'summary_cancelled' });
  vi.mocked(autoCompactSurface).mockResolvedValue({ compacted: false, reason: 'no_safe_prefix' });
  worker.warm(deps, input, 72_000, 80_000);
  await expect(worker.compact(deps, input)).resolves.toMatchObject({ reason: 'no_safe_prefix' });
  expect(autoCompactSurface).toHaveBeenCalledOnce();
  worker.close();
});

it('does not pin an unrelated prefix when a large input jumps into the adaptive lead window', async () => {
  const worker = new BackgroundCompaction();
  const large = { ...warmInput, contextWindow: 921_936 };
  vi.mocked(prepareAutoCompaction)
    .mockResolvedValueOnce({ prepared: false, reason: 'no_safe_prefix' })
    .mockResolvedValueOnce({ prepared: true, candidate });
  worker.warm(deps, large, 30_000, 830_000);
  worker.warm(deps, large, 601_169, 830_000, false, true);
  expect(prepareAutoCompaction).toHaveBeenCalledWith(deps, expect.objectContaining({ payloadOnly: true }));
  await vi.waitFor(() => {
    worker.warm(deps, large, 602_000, 830_000, true, true);
    expect(prepareAutoCompaction).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(prepareAutoCompaction).mock.calls[1]![1].payloadOnly).toBeUndefined();
  worker.close();
});

it('keeps ordinary preparation available near the threshold even on a large jump', () => {
  const worker = new BackgroundCompaction();
  vi.mocked(prepareAutoCompaction).mockResolvedValue({ prepared: false, reason: 'no_safe_prefix' });
  const large = { ...warmInput, contextWindow: 921_936 };
  worker.warm(deps, large, 30_000, 830_000);
  worker.warm(deps, large, 810_000, 830_000, false, true);
  expect(vi.mocked(prepareAutoCompaction).mock.calls[0]![1].payloadOnly).toBeUndefined();
  worker.close();
});
