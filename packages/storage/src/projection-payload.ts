import { createHash } from 'node:crypto';
import type { Database, Statement } from './driver.js';
import { largeJsonBytes, packStoredJson, unpackStoredJson, valueAtPath } from './stored-json.js';

const sourcePaths: Record<string, readonly (readonly string[])[] | undefined> = {
  'message.user.added': [['message']],
  'message.assistant.added': [['message']],
  'surface.compacted': [['compaction', 'replacement']],
  'model.requested': [['request']],
  'model.responded': [['response']],
  'tool.call.requested': [['call'], ['definition']],
  'tool.call.settled': [['message'], ['message', 'result']],
  'tool.call.completed': [[], ['result']],
  'tool.call.failed': [[]],
  'tool.call.outcome_unknown': [[]],
  'tool.call.reconciled': [[], ['decision', 'result']],
};

const maxCachedReferences = 2048;
interface SourceCache {
  readonly committed: Map<string, string>;
  readonly insert: Statement;
  readonly lookup: Statement;
}
const caches = new WeakMap<Database, SourceCache>();

function remember(references: Map<string, string>, hash: string, reference: string): string {
  references.delete(hash);
  references.set(hash, reference);
  if (references.size > maxCachedReferences) references.delete(references.keys().next().value!);
  return reference;
}

export type ProjectionPayloadWriter = ReturnType<typeof createProjectionPayloadWriter>;

export function createProjectionPayloadWriter(db: Database) {
  let cache = caches.get(db);
  if (!cache) {
    cache = {
      committed: new Map(),
      insert: db.prepare(
        'INSERT INTO projection_payload_sources (hash,position,path) VALUES(?,?,?) ON CONFLICT(hash) DO NOTHING',
      ),
      lookup: db.prepare('SELECT position,path FROM projection_payload_sources WHERE hash=?').safeIntegers(),
    };
    caches.set(db, cache);
  }
  const { committed, insert, lookup } = cache;
  const staged = new Map<string, string>();
  const byObject = new WeakMap<object, string>();
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const cached = (hash: string) => {
    const reference = staged.get(hash) ?? committed.get(hash);
    if (reference) return remember(staged, hash, reference);
    return undefined;
  };
  const lookupReference = (hash: string) => {
    const row = lookup.get(Buffer.from(hash, 'hex'));
    if (!row) return undefined;
    const path = JSON.parse(String(row.path)) as string[];
    return remember(staged, hash, JSON.stringify([String(row.position), ...path]));
  };
  function storeSerialized(text: string): string {
    if (Buffer.byteLength(text) <= largeJsonBytes) return packStoredJson(text);
    const hash = digest(text);
    return cached(hash) ?? lookupReference(hash) ?? packStoredJson(text);
  }
  return {
    index(position: bigint, type: string, payload: unknown) {
      for (const path of sourcePaths[type] ?? []) {
        const value = valueAtPath(payload, path);
        if (typeof value !== 'object' || value === null) continue;
        const text = JSON.stringify(value);
        if (Buffer.byteLength(text) <= largeJsonBytes) continue;
        const hash = digest(text);
        let reference = cached(hash);
        if (!reference) {
          reference = insert.run(Buffer.from(hash, 'hex'), position, JSON.stringify(path)).changes
            ? remember(staged, hash, JSON.stringify([String(position), ...path]))
            : lookupReference(hash)!;
        }
        byObject.set(value, reference);
      }
    },
    store(value: unknown): string {
      const reference = typeof value === 'object' && value !== null ? byObject.get(value) : undefined;
      return reference ?? storeSerialized(JSON.stringify(value));
    },
    storeSerialized,
    publish() {
      // Only called after the write transaction has committed its source events.
      for (const [hash, reference] of staged) remember(committed, hash, reference);
    },
  };
}

export const projectionColumns = [
  [
    'session_messages',
    'generation,message_id,agent_session_id,run_id,turn_id,role,source_event_id,order_seq,order_part,active,superseded_by,message_json',
    ['message_json'],
  ],
  [
    'model_requests',
    'generation,request_id,requested_event_id,responded_event_id,agent_session_id,run_id,turn_id,step_id,status,request_json,response_json,assistant_message_id,failure_json,charged_usage_json,reserved_tokens,retry_at',
    ['request_json', 'response_json'],
  ],
  [
    'tool_calls',
    'generation,tool_call_id,agent_session_id,run_id,turn_id,assistant_message_id,provider_call_id,call_index,execution_key,policy_version,status,call_json,definition_json,result_message_id,result_json',
    ['call_json', 'definition_json', 'result_json'],
  ],
  [
    'tool_executions',
    'generation,attempt_id,tool_call_id,step_id,attempt_number,execution_key,executor_instance_id,host_epoch,started_at,status,observation_json,retry_at',
    ['observation_json'],
  ],
] satisfies [string, string, string[]][];

export const projectionPayloadMigration =
  `
CREATE TABLE projection_payload_sources (
  hash BLOB PRIMARY KEY CHECK(length(hash)=32),
  position INTEGER NOT NULL REFERENCES events(position),
  path TEXT NOT NULL CHECK(json_valid(path))
) STRICT, WITHOUT ROWID;
` +
  projectionColumns
    .map(([table, columnList, encoded]) => {
      const columns = columnList.split(',').map((column) =>
        encoded.includes(column)
          ? `saturn_decode_projection(t.${column}, (
        SELECT e.payload_json FROM events_decoded e WHERE e.position=
          CASE WHEN substr(t.${column},1,1)='[' THEN CAST(json_extract(t.${column},'$[0]') AS INTEGER) END
      )) AS ${column}`
          : `t.${column}`,
      );
      return `CREATE VIEW ${table}_decoded AS SELECT ${columns.join(',')} FROM ${table} t;`;
    })
    .join('\n');

export function migrateProjectionPayloads(db: Database): void {
  const writer = createProjectionPayloadWriter(db);
  const types = Object.keys(sourcePaths);
  const events = db
    .prepare(
      `SELECT position,event_type,payload_json FROM events_decoded WHERE position>?
       AND event_type IN (${types.map(() => '?').join(',')}) ORDER BY position LIMIT 128`,
    )
    .safeIntegers();
  let position = 0n;
  for (;;) {
    const rows = events.all(position, ...types);
    if (!rows.length) break;
    for (const row of rows) {
      position = row.position as bigint;
      writer.index(position, String(row.event_type), JSON.parse(String(row.payload_json)));
    }
  }
  for (const [table, , columns] of projectionColumns) {
    const next = db
      .prepare(`SELECT rowid,${columns.join(',')} FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 128`)
      .safeIntegers();
    const updates = columns.map((column) => db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`));
    let cursor = 0n;
    for (;;) {
      const rows = next.all(cursor);
      if (!rows.length) break;
      for (const row of rows) {
        cursor = row.rowid as bigint;
        columns.forEach((column, i) => {
          const stored = row[column];
          if (typeof stored !== 'string') return;
          const encoded = writer.storeSerialized(unpackStoredJson(stored));
          if (stored !== encoded) updates[i]!.run(encoded, cursor);
        });
      }
    }
  }
}
