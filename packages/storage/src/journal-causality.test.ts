import { expect, it } from 'vitest';
import { eventPositionCodec } from '@saturn-universe/core';
import type { CommandId, EventIntent, RunId, RuntimeEvent } from '@saturn-universe/core';
import { Sqlite } from './driver.js';
import { CausalIndex, causalIndexMigration } from './journal-causality.js';

it('chooses the latest eligible position within each type priority, including prior events of the batch', () => {
  const db = new Sqlite(':memory:');
  try {
    db.exec(`CREATE TABLE events (position INTEGER PRIMARY KEY, event_id TEXT UNIQUE, event_type TEXT,
      run_id TEXT, correlation_id TEXT); ${causalIndexMigration}`);
    const index = new CausalIndex((sql) => db.prepare(sql));
    const insert = db.prepare('INSERT INTO events VALUES (?,?,?,?,?)');
    const event = (type: EventIntent['type'], id: string, payload: unknown) =>
      ({
        type,
        id,
        scope: { runId: 'run' },
        payload,
        causationId: null,
      }) as EventIntent;
    const record = (position: number, intent: EventIntent) => {
      insert.run(position, intent.id, intent.type, 'run', intent.id);
      return index.record({
        ...intent,
        envelopeVersion: 1,
        stream: { kind: 'run', id: 'run' as RunId },
        streamSeq: position,
        position: eventPositionCodec.fromDatabase(BigInt(position)),
        recordedAt: '2026-01-01T00:00:00.000Z',
        metadata: {
          actor: { kind: 'runtime', id: 'test' },
          causationId: null,
          correlationId: intent.id,
          commandId: 'cmd' as CommandId,
          commandHash: 'a'.repeat(64),
          commandEventIndex: 0,
          commandEventCount: 1,
        },
      } as RuntimeEvent);
    };
    const failed = (id: string) => event('tool.call.failed', id, { toolCallId: 'call', attemptId: id });
    record(1, failed('old-failure'));
    record(2, failed('latest-failure'));
    record(
      3,
      event('tool.approval.resolved', 'later-approval', {
        decision: { toolCallId: 'call', approvalId: 'approval' },
      }),
    );
    const starting = event('tool.call.started', 'attempt-started', {
      attempt: { id: 'attempt', toolCallId: 'call', stepId: 'step' },
    });
    const completed = event('tool.call.completed', 'attempt-completed', {
      attemptId: 'attempt',
      result: { toolCallId: 'call' },
    });
    const step = event('step.completed', 'step-completed', { stepId: 'step' });
    expect(index.resolve([starting, completed, step], 'command', 3n)).toMatchObject({
      correlationId: 'latest-failure',
      events: [
        { causationId: 'latest-failure' },
        { causationId: 'attempt-started' },
        { causationId: 'attempt-completed' },
      ],
    });
    // A cold run must still see older candidates. A new run uses only the
    // writable tail, even with an empty in-process causality cache.
    for (const cutoff of [0n, 3n]) {
      const replay = new CausalIndex(
        (sql) => db.prepare(sql),
        () => cutoff,
      );
      expect(replay.resolve([starting], 'command', 3n).events[0]?.causationId).toBe('latest-failure');
      expect(replay.byId('old-failure' as import('@saturn-universe/core').EventId)?.position).toBe(1n);
    }
    const next = record(4, failed('committed-retry'))!;
    index.publish([next]);
    expect(index.resolve([starting], 'command', 4n).events[0]?.causationId).toBe('committed-retry');
  } finally {
    db.close();
  }
});
