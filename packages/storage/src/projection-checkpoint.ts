import { compressStoredJson, decompressStoredJson, unpackStoredJson } from './stored-json.js';
import { createHash } from 'node:crypto';
import { isEventPosition, RuntimeError } from '@saturn-universe/core';
import type { EventPosition } from '@saturn-universe/core';
import { coreProjectionName, coreProjectionVersion, initialProjection } from '@saturn-universe/projections';
import type { ProjectionChanges, ProjectionState } from '@saturn-universe/projections';
import type { Database } from './driver.js';
import { writeProjectionRows } from './persist.js';
import { createProjectionPayloadWriter } from './projection-payload.js';

const globalScope = 'global';
const projectionVersions = JSON.stringify({ [coreProjectionName]: coreProjectionVersion });
const { through: _through, indexes, ...collections } = initialProjection();
const requiredCollections = Object.keys(collections);
const requiredIndexes = Object.keys(indexes);

export function snapshotDigest(serialized: string | Uint8Array): string {
  return createHash('sha256').update(serialized).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeCheckpoint(serialized: string): ProjectionState {
  let stored: unknown;
  try {
    stored = JSON.parse(serialized);
  } catch {
    throw new RuntimeError('REBUILD_REQUIRED', 'invalid checkpoint data');
  }
  if (!isRecord(stored) || !isEventPosition(stored.through))
    throw new RuntimeError('REBUILD_REQUIRED', 'invalid checkpoint data');
  const storedIndexes = stored.indexes;
  if (
    !requiredCollections.every((key) => isRecord(stored[key])) ||
    !isRecord(storedIndexes) ||
    !requiredIndexes.every((key) => isRecord(storedIndexes[key]))
  )
    throw new RuntimeError('REBUILD_REQUIRED', 'incomplete checkpoint collections');
  return stored as unknown as ProjectionState;
}

export function insertProjectionGeneration(db: Database, generation: number, status: 'active' | 'building') {
  db.prepare(
    'INSERT INTO projection_generations (generation,status,through_position,versions_json,digest) VALUES(?,?,0,?,NULL)',
  ).run(generation, status, projectionVersions);
}

export function persistProjection(
  db: Database,
  state: ProjectionState,
  generation: number,
  changes?: ProjectionChanges,
  payloads = createProjectionPayloadWriter(db),
): void {
  writeProjectionRows(db, state, generation, payloads, changes);
  db.prepare('UPDATE projection_generations SET through_position=?,digest=NULL WHERE generation=?').run(
    BigInt(state.through),
    generation,
  );
}

export function readCheckpoint(db: Database, generation: number, head: EventPosition) {
  const active = db
    .prepare(
      'SELECT status,versions_json,digest,CAST(through_position AS TEXT) cursor FROM projection_generations WHERE generation=?',
    )
    .get(generation);
  if (!active || active.status !== 'active' || active.cursor !== head)
    throw new RuntimeError('REBUILD_REQUIRED', 'projection generation is inactive or behind EventLog');
  let versions: unknown;
  try {
    versions = JSON.parse(String(active.versions_json));
  } catch {
    throw new RuntimeError('REBUILD_REQUIRED', 'invalid projection generation versions');
  }
  if (!isRecord(versions) || versions[coreProjectionName] !== coreProjectionVersion)
    throw new RuntimeError('REBUILD_REQUIRED', 'projection generation version is outdated');

  const row = db
    .prepare(
      `SELECT snapshot_json,snapshot_hash,projection_version,CAST(through_position AS TEXT) cursor,
              through_position=0 OR EXISTS(
                SELECT 1 FROM events
                WHERE position=checkpoints.through_position AND command_event_index=command_event_count-1
              ) AS command_boundary
       FROM checkpoints WHERE generation=? AND projection_name=? AND scope_key=?
       ORDER BY through_position DESC LIMIT 1`,
    )
    .get(generation, coreProjectionName, globalScope);
  if (!row || row.projection_version !== coreProjectionVersion)
    throw new RuntimeError('REBUILD_REQUIRED', 'missing or outdated checkpoint');
  if (!row.command_boundary)
    throw new RuntimeError('REBUILD_REQUIRED', 'checkpoint cursor is not a committed command boundary');
  let serialized: string | Buffer;
  try {
    serialized = Buffer.isBuffer(row.snapshot_json)
      ? decompressStoredJson(row.snapshot_json)
      : unpackStoredJson(String(row.snapshot_json));
  } catch {
    throw new RuntimeError('REBUILD_REQUIRED', 'invalid checkpoint encoding');
  }
  const digest = snapshotDigest(serialized);
  if (digest !== row.snapshot_hash) throw new RuntimeError('REBUILD_REQUIRED', 'invalid checkpoint digest');
  // The generation digest is populated only for a checkpoint at the head.
  if (active.digest !== null && (row.cursor !== head || active.digest !== digest))
    throw new RuntimeError('REBUILD_REQUIRED', 'checkpoint does not match the projection generation digest');
  const state = decodeCheckpoint(typeof serialized === 'string' ? serialized : serialized.toString('utf8'));
  if (state.through !== row.cursor || BigInt(state.through) > BigInt(head))
    throw new RuntimeError('REBUILD_REQUIRED', 'invalid checkpoint cursor');
  return { state, bytes: typeof serialized === 'string' ? Buffer.byteLength(serialized) : serialized.length };
}

export interface CheckpointTarget {
  generation: number;
  position: EventPosition;
}

export interface CheckpointData extends CheckpointTarget {
  compressed: Uint8Array;
  digest: string;
  bytes: number;
}

export function encodeProjectionCheckpoint(state: ProjectionState, generation: number): CheckpointData {
  const serialized = Buffer.from(JSON.stringify(state));
  return {
    generation,
    position: state.through,
    compressed: compressStoredJson(serialized),
    digest: snapshotDigest(serialized),
    bytes: serialized.length,
  };
}

// A newly built generation can always recover by replaying from the empty projection.
// This small, fixed seed is prepared outside SQLite transactions.
const emptySnapshot = Buffer.from(JSON.stringify(initialProjection()));
const emptyDigest = snapshotDigest(emptySnapshot);
const emptyCompressed = compressStoredJson(emptySnapshot);

export function seedCheckpoint(db: Database, generation: number, head: EventPosition) {
  writeCheckpoint(db, generation, '0' as EventPosition, emptyCompressed, emptyDigest, head);
}

export function installCheckpoint(db: Database, data: CheckpointData, head: EventPosition): boolean {
  const { generation, position, compressed, digest } = data;
  const eligible = db.prepare(`SELECT 1 FROM projection_meta m JOIN projection_generations g
    ON g.generation=m.active_generation WHERE m.singleton=1 AND g.generation=? AND g.status='active'
    AND g.through_position=? AND g.through_position>=?
    AND EXISTS(SELECT 1 FROM events WHERE position=? AND command_event_index=command_event_count-1)
    AND NOT EXISTS(SELECT 1 FROM checkpoints WHERE generation=g.generation AND projection_name=?
      AND scope_key=? AND through_position>=?)`);
  const cursor = BigInt(position);
  if (!eligible.get(generation, BigInt(head), cursor, cursor, coreProjectionName, globalScope, cursor))
    return false;
  writeCheckpoint(
    db,
    generation,
    position,
    Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength),
    digest,
    head,
  );
  return true;
}

function writeCheckpoint(
  db: Database,
  generation: number,
  position: EventPosition,
  snapshot: Buffer,
  digest: string,
  head: EventPosition,
) {
  db.prepare('DELETE FROM checkpoints WHERE generation=? AND projection_name=? AND scope_key=?').run(
    generation,
    coreProjectionName,
    globalScope,
  );
  db.prepare(
    `INSERT INTO checkpoints (generation,projection_name,scope_key,projection_version,through_position,
      through_stream_seq,snapshot_json,snapshot_hash) VALUES(?,?,?,?,?,0,?,?)`,
  ).run(
    generation,
    coreProjectionName,
    globalScope,
    coreProjectionVersion,
    BigInt(position),
    snapshot,
    digest,
  );
  db.prepare('UPDATE projection_generations SET digest=? WHERE generation=?').run(
    position === head ? digest : null,
    generation,
  );
}
