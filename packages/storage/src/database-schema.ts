import { RuntimeError } from '@saturn-universe/core';
import type { Database, ReadDatabase } from './driver.js';
import { storeEventPayload } from './event-payload.js';
import { unpackStoredJson } from './stored-json.js';
import { canonicalDigest } from './integrity.js';
import { migrateProjectionPayloads, projectionPayloadMigration } from './projection-payload.js';
import { migration } from './migration.js';
import { teamProjectionMigration } from './team-migration.js';
import { causalIndexMigration } from './journal-causality.js';

// Version 3 keeps JSON objects readable alongside packed values. Rewrite rows and
// restore the append-only guard in the same transaction as the ledger update.
const packedJsonMigration = `
DROP TRIGGER events_no_update;
UPDATE events SET payload_json=saturn_pack_json(payload_json) WHERE length(CAST(payload_json AS BLOB))>=1024;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
UPDATE checkpoints SET snapshot_json=saturn_pack_json(snapshot_json) WHERE length(CAST(snapshot_json AS BLOB))>=1024;
UPDATE session_messages SET message_json=saturn_pack_json(message_json) WHERE length(CAST(message_json AS BLOB))>=1024;
UPDATE model_requests SET request_json=saturn_pack_json(request_json) WHERE length(CAST(request_json AS BLOB))>=1024;
UPDATE model_requests SET response_json=saturn_pack_json(response_json) WHERE length(CAST(response_json AS BLOB))>=1024;
UPDATE tool_calls SET definition_json=saturn_pack_json(definition_json) WHERE length(CAST(definition_json AS BLOB))>=1024;
UPDATE tool_calls SET result_json=saturn_pack_json(result_json) WHERE length(CAST(result_json AS BLOB))>=1024;
UPDATE tool_executions SET observation_json=saturn_pack_json(observation_json) WHERE length(CAST(observation_json AS BLOB))>=1024;
CREATE VIEW events_decoded AS SELECT
  position,event_id,envelope_version,event_type,event_version,workspace_id,scope_kind,session_id,run_id,
  agent_id,agent_session_id,stream_id,stream_seq,occurred_at,recorded_at,correlation_id,causation_id,
  command_id,command_hash,command_event_index,command_event_count,actor_json,traceparent,links_json,
  saturn_unpack_json(payload_json) AS payload_json FROM events;
`;
const eventPayloadMigration = `
CREATE TABLE blobs (
  hash BLOB PRIMARY KEY CHECK(length(hash)=32),
  zstd BLOB NOT NULL
) STRICT, WITHOUT ROWID;
DROP VIEW events_decoded;
CREATE VIEW events_decoded AS SELECT
  e.position,e.event_id,e.envelope_version,e.event_type,e.event_version,e.workspace_id,e.scope_kind,e.session_id,e.run_id,
  e.agent_id,e.agent_session_id,e.stream_id,e.stream_seq,e.occurred_at,e.recorded_at,e.correlation_id,e.causation_id,
  e.command_id,e.command_hash,e.command_event_index,e.command_event_count,e.actor_json,e.traceparent,e.links_json,
  saturn_decode_event(e.payload_json,b.zstd) AS payload_json
FROM events e LEFT JOIN blobs b ON b.hash=CASE WHEN substr(e.payload_json,1,8)='"sha256:'
  THEN unhex(substr(e.payload_json,9,64)) END;
`;

export const deleteRetiredCheckpoints = `
DELETE FROM checkpoints WHERE generation IN (
  SELECT generation FROM projection_generations WHERE status='retired'
);
`;

const blobCheckpointMigration = `
ALTER TABLE checkpoints RENAME TO legacy_checkpoints;
CREATE TABLE checkpoints (
  generation INTEGER NOT NULL REFERENCES projection_generations(generation),
  projection_name TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  projection_version INTEGER NOT NULL CHECK(projection_version > 0),
  through_position INTEGER NOT NULL CHECK(through_position >= 0),
  through_stream_seq INTEGER NOT NULL CHECK(through_stream_seq >= 0),
  snapshot_json ANY NOT NULL CHECK(typeof(snapshot_json)='blob' OR
    (typeof(snapshot_json)='text' AND json_valid(snapshot_json))),
  snapshot_hash TEXT NOT NULL,
  PRIMARY KEY(generation, projection_name, scope_key, through_position)
) STRICT;
INSERT INTO checkpoints SELECT * FROM legacy_checkpoints;
DROP TABLE legacy_checkpoints;
`;

const sharedToolResultView = `
DROP VIEW events_decoded;
CREATE VIEW events_decoded AS SELECT
  e.position,e.event_id,e.envelope_version,e.event_type,e.event_version,e.workspace_id,e.scope_kind,e.session_id,e.run_id,
  e.agent_id,e.agent_session_id,e.stream_id,e.stream_seq,e.occurred_at,e.recorded_at,e.correlation_id,e.causation_id,
  e.command_id,e.command_hash,e.command_event_index,e.command_event_count,e.actor_json,e.traceparent,e.links_json,
  saturn_decode_event(e.payload_json,b.zstd) AS payload_json
FROM events e LEFT JOIN blobs b ON b.hash=CASE WHEN substr(e.payload_json,1,8)='"sha256:'
  THEN unhex(substr(e.payload_json,9,64))
  WHEN substr(e.payload_json,1,1)='[' THEN unhex(substr(e.payload_json,3,64)) END;
`;

const schemaLedger = (
  [
    [1, migration],
    [2, teamProjectionMigration],
    [3, packedJsonMigration],
    [4, eventPayloadMigration],
    [5, projectionPayloadMigration],
    [6, deleteRetiredCheckpoints],
    [7, causalIndexMigration],
    [8, blobCheckpointMigration],
    [9, sharedToolResultView],
  ] as const
).map(([version, sql]) => ({
  version,
  checksum: canonicalDigest(sql),
  sql: version === 1 ? sql.replace(/^PRAGMA .*;\n/gm, '') : sql,
}));

function appliedSchemaVersion(database: ReadDatabase): number {
  const rows = database.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all();
  return rows.every((row, index) => {
    const expected = schemaLedger[index];
    return expected && row.version === expected.version && row.checksum === expected.checksum;
  })
    ? rows.length
    : 0;
}

export function supportsSessionPreview(database: ReadDatabase): boolean {
  // Both formats expose the same session projections and logical event view.
  const version = appliedSchemaVersion(database);
  return version === 8 || version === 9;
}

// The caller holds a write transaction through schema initialization and lease acquisition.
export function initializeDatabaseSchema(
  database: Database,
  populateCausalIndex: () => void,
  scratchMigration?: (sql: string) => string,
) {
  let appliedCount = 0;
  const initialized = Boolean(
    database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get(),
  );
  if (initialized) {
    appliedCount = appliedSchemaVersion(database);
    if (appliedCount < 2) {
      throw new RuntimeError('MIGRATION_REQUIRED', 'unsupported schema version or checksum');
    }
    if (appliedCount === schemaLedger.length) return false;
  } else if (database.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
    throw new RuntimeError('MIGRATION_REQUIRED', 'database has no Saturn schema ledger');

  const pending = schemaLedger.slice(appliedCount);
  for (const { version, sql } of pending) {
    database.exec(!initialized && version === 1 && scratchMigration ? scratchMigration(sql) : sql);
    if (version === 4) migrateEventPayloads(database);
    if (version === 5) migrateProjectionPayloads(database);
    if (version === 7 && initialized) populateCausalIndex();
  }
  const record = database.prepare(
    'INSERT INTO schema_migrations (version,checksum,applied_at) VALUES(?,?,?)',
  );
  const appliedAt = new Date().toISOString();
  for (const { version, checksum } of pending) record.run(version, checksum, appliedAt);
  return !initialized;
}

function migrateEventPayloads(db: Database): void {
  const guard = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='events_no_update'").get()!.sql);
  db.exec('DROP TRIGGER events_no_update');
  const page = db
    .prepare('SELECT position,payload_json FROM events WHERE position>? ORDER BY position LIMIT 128')
    .safeIntegers();
  const update = db.prepare('UPDATE events SET payload_json=? WHERE position=?');
  let cursor = 0n;
  for (;;) {
    const rows = page.all(cursor);
    if (!rows.length) break;
    for (const row of rows) {
      const text = String(row.payload_json);
      const packed = storeEventPayload(db, unpackStoredJson(text));
      if (packed !== text) update.run(packed, row.position!);
    }
    cursor = rows.at(-1)!.position as bigint;
  }
  db.exec(guard);
}
