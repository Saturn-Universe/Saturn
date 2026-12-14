import { expect, it } from 'vitest';
import type { AgentSessionId } from '@saturn-universe/core';
import { createCoordinatorWatchdog } from './team-loop.js';

it('skips one idle poll only when every worker has made progress', () => {
  const heartbeat = createCoordinatorWatchdog();
  const workers = ['one', 'two'].map((id) => ({
    status: 'running' as const,
    agentSessionId: id as AgentSessionId,
  }));
  const budget = (outputTokens: number) => ({
    chargedUsage: { inputTokens: 10, outputTokens, accuracy: 'reported' as const },
    reservedTokens: 0,
    turnsStarted: 1,
  });
  const baseline = { one: budget(1), two: budget(1) };
  const progress = { one: budget(2), two: budget(2) };
  heartbeat.reset(baseline, 10);
  expect(heartbeat.delay(0, workers, progress, 100, 13)).toBe(0);
  expect(heartbeat.delay(100, workers, undefined, 100, 13)).toBe(100);
  expect(heartbeat.delay(100, workers, { ...baseline, one: budget(2) }, 100, 13)).toBe(100);
  expect(heartbeat.delay(100, workers, progress, 100, 13)).toBe(200);
  expect(heartbeat.delay(100, workers, progress, 200, 13)).toBe(200);
  heartbeat.reset(undefined, 10);
  expect(heartbeat.delay(100, workers.slice(0, 1), undefined, 100, 11)).toBe(100);
  expect(heartbeat.delay(100, workers.slice(0, 1), undefined, 100, 12)).toBe(200);
  heartbeat.reset(progress, 10);
  expect(heartbeat.delay(100, workers, progress, 100, 13)).toBe(100);
});
