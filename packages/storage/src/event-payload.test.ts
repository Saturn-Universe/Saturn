import { expect, it } from 'vitest';
import type {
  AgentSessionId,
  AttemptId,
  MessageId,
  RunId,
  ToolCallId,
  ToolResult,
  TurnId,
} from '@saturn-universe/core';
import { Sqlite } from './driver.js';
import { encodeEventPayload } from './event-payload.js';
import { decodeEventPayload } from './stored-json.js';

it('stores a shared tool result once while preserving each event payload byte for byte', () => {
  const db = new Sqlite(':memory:');
  try {
    db.exec('CREATE TABLE blobs (hash BLOB PRIMARY KEY, zstd BLOB NOT NULL)');
    const result: ToolResult = {
      toolCallId: 'call' as ToolCallId,
      effect: 'none',
      outcome: { status: 'success', content: [{ type: 'text', text: '内容'.repeat(1024) }] },
    };
    const payloads = [
      { type: 'tool.call.completed', payload: { attemptId: 'attempt' as AttemptId, result } },
      {
        type: 'tool.call.settled',
        payload: {
          message: {
            id: 'message' as MessageId,
            agentSessionId: 'agent' as AgentSessionId,
            runId: 'run' as RunId,
            turnId: 'turn' as TurnId,
            role: 'tool',
            result,
          },
        },
      },
    ] as const;
    const stored = payloads.map((event) => encodeEventPayload(db, event));
    const rows = db.prepare('SELECT zstd FROM blobs').all();
    expect(rows).toHaveLength(1);
    const bytes = rows[0]!.zstd;
    if (!Buffer.isBuffer(bytes)) throw new Error('Expected a compressed result');
    for (const [i, text] of stored.entries()) {
      expect(text.length).toBeLessThan(256);
      expect(decodeEventPayload(text, bytes)).toBe(JSON.stringify(payloads[i]!.payload));
      expect(() => decodeEventPayload(text, null)).toThrow('missing event payload');
    }
  } finally {
    db.close();
  }
});
