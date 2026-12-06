import { archiveContexts } from './archive-context.js';
import { createHash } from 'node:crypto';
import type { EventDataMap, EventType } from '@saturn-universe/core';
import type { Database, Statement } from './driver.js';
import { compressStoredJson, eventBlobPrefix, largeJsonBytes } from './stored-json.js';

const statements = new WeakMap<Database, { find: Statement; insert: Statement }>();

export function storeEventPayload(db: Database, text: string): string {
  if (Buffer.byteLength(text) <= largeJsonBytes) return text;
  return eventBlobPrefix + storeBlob(db, text) + '"';
}

function storeBlob(db: Database, text: string): string {
  const input = Buffer.from(text);
  const hash = createHash('sha256').update(input).digest();
  let queries = statements.get(db);
  if (!queries) {
    queries = {
      find: db.prepare('SELECT 1 FROM blobs WHERE hash=?'),
      insert: db.prepare('INSERT INTO blobs (hash,zstd) VALUES(?,?)'),
    };
    statements.set(db, queries);
  }
  if (!queries.find.get(hash)) queries.insert.run(hash, compressStoredJson(input));
  else if (archiveContexts.has(db)) {
    // A live writer can still cache a blob from the previous base image. A new
    // reference must make that blob durable even if it was interned before repacking.
    db.prepare('UPDATE blobs SET zstd=zstd WHERE hash=?').run(hash);
  }
  return hash.toString('hex');
}

// A completed call and its settlement carry the same tool result in different envelopes.
// Store the envelope inline and share the immutable result across both event types.
type EventBody = { [K in EventType]: { type: K; payload: EventDataMap[K] } }[EventType];
export function encodeEventPayload(db: Database, event: EventBody): string {
  if (event.type === 'tool.call.completed' || event.type === 'tool.call.settled') {
    const body = JSON.stringify(
      event.type === 'tool.call.completed' ? event.payload.result : event.payload.message.result,
    );
    if (Buffer.byteLength(body) > largeJsonBytes) {
      const shell =
        event.type === 'tool.call.completed'
          ? { ...event.payload, result: null }
          : { ...event.payload, message: { ...event.payload.message, result: null } };
      return JSON.stringify([storeBlob(db, body), shell]);
    }
  }
  return storeEventPayload(db, JSON.stringify(event.payload));
}
