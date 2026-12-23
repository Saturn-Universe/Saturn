import { beforeEach, expect, it, vi } from 'vitest';
import type { AgentExecutionScope, TurnId } from '@saturn-universe/core';
import { BackgroundCompaction } from '../packages/runtime/src/background-compaction.js';
import {
  autoCompactSurface,
  commitAutoCompaction,
  prepareAutoCompaction,
} from '../packages/runtime/src/compaction.js';
import { config, hash } from './fixtures/event-fixtures.js';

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
