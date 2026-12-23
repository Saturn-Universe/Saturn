import { it, expect } from 'vitest';
import type { EventPosition, RunId } from '@saturn-universe/core';
import { runTimeline } from './progress.js';

it('keeps legacy steering unattributed and reports internal reminders separately', async () => {
  const events = [
    {
      type: 'model.failed',
      payload: { requestId: 'old', error: { code: 'steered', message: 'Superseded by user steering' } },
    },
    {
      type: 'model.failed',
      payload: {
        requestId: 'new',
        error: {
          code: 'steered',
          message: 'Superseded by parent steering',
          steering: { source: 'parent', commandId: 'parent-id' },
        },
      },
    },
    {
      type: 'message.user.added',
      payload: {
        message: { runtimeReminder: 'worker_checkpoint' },
        steering: true,
        steeringSource: 'system',
      },
    },
  ].map((event, index) => ({
    ...event,
    position: String(index + 1),
    scope: { kind: 'agent_session', agentSessionId: 'a' },
    id: String(index),
    occurredAt: '2026-01-01T00:00:00Z',
  }));
  const store = {
    stateReader: { run: async () => ({ status: 'running', throughPosition: '3' }) },
    readRunTimeline: async () => events,
  } as unknown as Parameters<typeof runTimeline>[0];
  expect(
    await runTimeline(store, { type: 'run.timeline', runId: 'run' as RunId, after: '0' as EventPosition }),
  ).toMatchObject({
    events: [
      { steeringSource: 'unknown', error: { message: 'Superseded by steering (source unknown)' } },
      { steeringSource: 'parent', steeringId: 'parent-id' },
      { type: 'runtime.reminder', steeringSource: 'system', reminder: 'worker_checkpoint' },
    ],
  });
});
