import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentExecutionScope, TurnId } from '@saturn-universe/core';
import { BackgroundCompaction } from '../packages/runtime/src/background-compaction.js';
import { prepareAutoCompaction } from '../packages/runtime/src/compaction.js';
import { binding, config, hash } from './fixtures/event-fixtures.js';

vi.mock('../packages/runtime/src/compaction.js', () => ({ prepareAutoCompaction: vi.fn() }));

const route = { runId: 'run', agentSessionId: 'session' } as AgentExecutionScope;
const turnId = 'turn' as TurnId;
const deps = { hash } as Parameters<BackgroundCompaction['warm']>[0];
const input = { route, turnId, config, signal: new AbortController().signal, contextWindow: 1_000_000 };
let worker: BackgroundCompaction;
const prepare = vi.mocked(prepareAutoCompaction);

beforeEach(() => {
  vi.useFakeTimers();
  worker = new BackgroundCompaction();
  prepare.mockReset().mockImplementation(() => new Promise(() => {}));
});
afterEach(() => {
  worker.close();
  vi.useRealTimers();
});

it.each(['queued', 'failed', 'expired', 'close', 'policy', 'disabled', 'cancelled next turn'] as const)(
  'bounds cross-turn work and cancels on %s',
  async (reason) => {
    const first = { ...input, binding };
    const next = { ...first, turnId: 'later' as TurnId };
    const traced = {
      ...deps,
      prewarmTrace: {
        operationId: () => 'op',
        carry: () => reason !== 'queued',
        finish: async () => {},
      },
    };
    worker.warm(traced, first, 760_000, 780_000);
    const signal = prepare.mock.calls[0]![1].signal;
    worker.finish(route.agentSessionId, turnId, reason !== 'failed');
    if (reason !== 'queued' && reason !== 'failed') {
      expect(signal.aborted).toBe(false);
      worker.warm(traced, next, 760_000, 780_000);
      expect(prepare).toHaveBeenCalledOnce();
      if (reason === 'expired') {
        vi.advanceTimersByTime(29_999);
        expect(signal.aborted).toBe(false);
        vi.advanceTimersByTime(1);
      }
      if (reason === 'close') worker.close();
      if (reason === 'policy') await worker.ready(traced, { ...next, contextWindow: 500_000 });
      if (reason === 'disabled') await worker.ready(traced, { ...next, options: { prewarm: false } });
      if (reason === 'cancelled next turn') worker.finish(route.agentSessionId, next.turnId, false);
    }
    expect(signal.aborted).toBe(true);
  },
);

it('starts once after a large jump within the bounded lead window', () => {
  worker.warm(deps, input, 10_000, 780_000);
  worker.warm(deps, input, 300_000, 780_000);
  worker.warm(deps, input, 523_999, 780_000);
  expect(prepare).not.toHaveBeenCalled();
  worker.warm(deps, input, 600_000, 780_000);
  worker.warm(deps, input, 760_000, 780_000);
  expect(prepare).toHaveBeenCalledOnce();
});

it('can anticipate one enormous step across turns but ignores an isolated smaller spike', () => {
  worker.warm(deps, input, 360_000, 780_000);
  worker.warm(deps, input, 540_000, 780_000);
  expect(prepare).not.toHaveBeenCalled();
  worker.finish(route.agentSessionId, turnId, true);
  worker.warm(deps, { ...input, turnId: 'next' as TurnId }, 740_000, 780_000);
  expect(prepare).toHaveBeenCalledOnce();
});

it.each([
  [4000, 1000, 1],
  [4000, 4000, 0],
  [500, 1000, 0],
])(
  'uses summary duration %i and foreground interval %i to predict lead',
  async (duration, interval, expected) => {
    prepare.mockResolvedValueOnce({
      prepared: true,
      candidate: {
        route,
        turnId,
        preparedSurfaceSeq: 5,
        sourceIdentity: 'prefix',
        replacedCount: 2,
        summary: 'Keep the first constraint.',
        summaryModelRef: 'fixture',
        halvings: 0,
      },
    });
    worker.warm(deps, input, 750_000, 780_000);
    vi.advanceTimersByTime(duration);
    await Promise.resolve();
    await Promise.resolve();
    worker.clear(route.agentSessionId, turnId);
    prepare.mockClear();
    for (const used of [650_000, 670_000, 690_000]) {
      vi.advanceTimersByTime(interval);
      worker.warm(deps, input, used, 780_000);
    }
    expect(prepare).toHaveBeenCalledTimes(expected);
  },
);

it('resets observations after idle time and isolates policies and sessions', () => {
  worker.warm(deps, input, 300_000, 780_000);
  worker.warm(
    deps,
    { ...input, route: { ...route, agentSessionId: 'other' } as AgentExecutionScope },
    600_000,
    780_000,
  );
  vi.advanceTimersByTime(300_001);
  worker.warm(deps, input, 600_000, 780_000);
  worker.warm(deps, input, 350_000, 780_000);
  worker.warm(deps, { ...input, contextWindow: 999_000 }, 600_000, 780_000);
  expect(prepare).not.toHaveBeenCalled();
});

it('preserves the small-window lead and respects prewarm opt-outs', () => {
  for (const used of [10_000, 40_000, 69_999]) worker.warm(deps, input, used, 80_000);
  for (const options of [{ prewarm: false }, { enabled: false }])
    worker.warm(deps, { ...input, options }, 760_000, 780_000);
  expect(prepare).not.toHaveBeenCalled();
});

it('prepares earlier under actual history pressure, without a second in-flight request', () => {
  worker.warm(deps, input, 550_000, 780_000);
  expect(prepare).not.toHaveBeenCalled();
  worker.warm(deps, input, 545_999, 780_000, true);
  expect(prepare).not.toHaveBeenCalled();
  worker.warm(deps, input, 546_000, 780_000, true);
  worker.warm(deps, input, 700_000, 780_000, true);
  expect(prepare).toHaveBeenCalledOnce();
  expect(prepare.mock.calls[0]![1]).toMatchObject({ speculative: true, turnId });
});

it('leaves the small-window lead and prewarm opt-out in force under history pressure', () => {
  worker.warm(deps, { ...input, contextWindow: 100_000 }, 57_000, 90_000, true);
  worker.warm(deps, { ...input, options: { prewarm: false } }, 750_000, 780_000, true);
  expect(prepare).not.toHaveBeenCalled();
});

it('allows one cheap replacement after a cancelled prewarm on a large tool continuation', async () => {
  prepare.mockResolvedValue({ prepared: false, reason: 'summary_cancelled' });
  const warm = () => worker.warm(deps, input, 650_000, 819_000, true, true);
  warm();
  await vi.advanceTimersByTimeAsync(1);
  worker.warm(deps, input, 650_000, 819_000, true, false);
  expect(prepare).toHaveBeenCalledOnce();
  warm();
  expect(prepare.mock.calls[1]![1].payloadOnly).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  warm();
  expect(prepare).toHaveBeenCalledTimes(2);
});

it.each(['summary_timeout', 'summary_cancelled'] as const)(
  'never restarts a timed-out or aborted turn after %s',
  async (reason) => {
    const controller = new AbortController();
    const current = { ...input, signal: controller.signal };
    prepare.mockResolvedValue({ prepared: false, reason });
    worker.warm(deps, current, 650_000, 819_000, true, true);
    await vi.advanceTimersByTimeAsync(1);
    if (reason === 'summary_cancelled') controller.abort();
    worker.warm(deps, input, 650_000, 819_000, true, true);
    expect(prepare).toHaveBeenCalledOnce();
  },
);
