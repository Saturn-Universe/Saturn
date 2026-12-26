import { replayTail } from './event-log.js';
import { largeLegacyCheckpoint, readLargeLegacyCheckpoint } from './legacy-checkpoint.js';
import { compressStoredJson, decompressStoredJson, unpackStoredJson } from './stored-json.js';
import {
  type ReleaseSurface,
  applyCheckpointDelta,
  checkpointDelta,
  checkpointDeltaBase,
  decodeCheckpointFrames,
  encodeCheckpointFrames,
  isCheckpointDelta,
  isFramedCheckpoint,
} from './checkpoint-frames.js';
import { archiveContexts, archivedCheckpoint, type ArchiveContext } from './archive-context.js';
import { createHash } from 'node:crypto';
import { isEventPosition, RuntimeError } from '@saturn-universe/core';
import type { EventPosition } from '@saturn-universe/core';
import {
  coreProjectionName,
  coreProjectionVersion,
  deferredCollection,
  initialProjection,
} from '@saturn-universe/projections';
import type { ProjectionChanges, ProjectionState } from '@saturn-universe/projections';
import type { Database, Statement } from './driver.js';
import { writeProjectionRows } from './persist.js';
import { createProjectionPayloadWriter } from './projection-payload.js';

const globalScope = 'global';
// An optional acceleration row. Older readers can replay from the global
// snapshot, and replacing that snapshot invalidates this row.
const deltaScope = 'global.delta';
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

export function validateCheckpoint(stored: unknown): ProjectionState {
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

// An immutable event already owns the original content. Keep only a verifier
// in the surface until that specific message is requested. Never trust mutable
// projection rows or substitute content from another event.
interface CheckpointSource {
  filename: string;
  statement: (sql: string) => Statement;
}
function textDigest(text: string) {
  // Hash code units directly, preserving even lone surrogate escapes.
  return createHash('sha256').update(text, 'utf16le').digest('hex');
}
function coldMessages(source: CheckpointSource) {
  // Keep the loader outside the traversal so that it cannot retain parsed blocks.
  // Bound the active working set per restored projection. Repeated context
  // reads can reuse verified immutable messages without another SQLite query.
  const hot = new Map<() => string, string>();
  const limit = 8 * 1024 * 1024;
  let units = 0;
  const loader = (id: string, messageId: string, slot: number, hash: string) => {
    function readText(): string {
      const hit = hot.get(readText);
      if (hit !== undefined) {
        hot.delete(readText);
        hot.set(readText, hit);
        return hit;
      }
      const stored = source
        .statement('SELECT event_type,payload_json FROM events_decoded WHERE event_id=?')
        .get(id);
      const payload = stored && JSON.parse(String(stored.payload_json));
      // A compacted handoff is projected as a user message, but its source
      // is the replacement in the compaction event, not message.user.added.
      const message =
        stored?.event_type === 'surface.compacted'
          ? payload?.compaction?.replacement
          : stored?.event_type === 'message.user.added'
            ? payload?.message
            : undefined;
      const part = message?.role === 'user' && message.id === messageId ? message.content?.[slot] : undefined;
      const text = part?.type === 'text' ? part.text : undefined;
      if (typeof text !== 'string' || textDigest(text) !== hash)
        throw new RuntimeError('CORRUPT_DATABASE', 'Checkpoint message does not match source event');
      if (text.length <= limit) {
        while (units + text.length > limit) {
          const oldest = hot.keys().next().value!;
          units -= hot.get(oldest)!.length;
          hot.delete(oldest);
        }
        units += text.length;
        hot.set(readText, text);
      }
      return text;
    }
    return readText;
  };
  function retire(
    message: ProjectionState['surfaces'][string]['items'][number]['message'],
    sourceEventId: string,
    release?: Parameters<ReleaseSurface>[1],
  ) {
    if (message.role !== 'user') return;
    message.content.forEach((part, i) => {
      if (part.type !== 'text' || part.text.length < 16384) return;
      const readText = loader(sourceEventId, message.id, i, textDigest(part.text));
      release?.(part, readText);
      Object.defineProperty(part, 'text', { get: readText, enumerable: true, configurable: true });
    });
  }
  const surface: ReleaseSurface = (value, release) => {
    for (const item of value.items) retire(item.message, item.sourceEventId, release);
  };
  return { surface, retire };
}

export function readCheckpoint(
  db: Database,
  generation: number,
  head: EventPosition,
  source?: CheckpointSource,
) {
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
      `SELECT CASE WHEN typeof(snapshot_json)='blob' AND octet_length(snapshot_json)>? THEN NULL ELSE snapshot_json END AS snapshot_json,
        rowid,octet_length(snapshot_json) AS size,snapshot_hash,projection_version,CAST(through_position AS TEXT) cursor,
              through_position=0 OR EXISTS(
                SELECT 1 FROM events
                WHERE position=checkpoints.through_position AND command_event_index=command_event_count-1
              ) AS command_boundary
       FROM checkpoints WHERE generation=? AND projection_name=? AND scope_key=?
       ORDER BY through_position DESC LIMIT 1`,
    )
    .get(source ? 64 * 1024 * 1024 : 2147483647, generation, coreProjectionName, globalScope);
  if (!row || row.projection_version !== coreProjectionVersion)
    throw new RuntimeError('REBUILD_REQUIRED', 'missing or outdated checkpoint');
  if (!row.command_boundary)
    throw new RuntimeError('REBUILD_REQUIRED', 'checkpoint cursor is not a committed command boundary');
  // The generation digest is populated only for a checkpoint at the head.
  if (active.digest !== null && (row.cursor !== head || active.digest !== row.snapshot_hash))
    throw new RuntimeError('REBUILD_REQUIRED', 'checkpoint does not match the projection generation digest');
  let decoded: unknown;
  let bytes: number;
  let digest: string;
  try {
    const archive = archiveContexts.get(db);
    const cold = source ? coldMessages(source) : undefined;
    if (source && cold && row.snapshot_json === null) {
      if (!isEventPosition(row.cursor) || BigInt(row.cursor) > BigInt(head))
        throw new Error('Invalid checkpoint cursor');
      try {
        const root = Number(
          db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='checkpoints'").get()!.rootpage,
        );
        const legacy = readLargeLegacyCheckpoint(
          { filename: source.filename, root, id: Number(row.rowid), size: Number(row.size) },
          false,
          cold.surface,
        );
        if (legacy.digest !== row.snapshot_hash) throw new Error('Stale main database');
        decoded = legacy.state;
        bytes = legacy.bytes;
        digest = legacy.digest;
      } catch {
        // SQLite is authoritative if pages are in the WAL, the layout is
        // unsupported or the file digest changed. Avoid materializing the
        // same oversized BLOB during fallback or a later clean shutdown.
        const state = replayTail(db, initialProjection(), row.cursor, undefined, false, (events) => {
          for (const event of events)
            if (event.type === 'message.user.added') cold.retire(event.payload.message, event.id);
        });
        return { state, bytes: Number(row.size), digest: String(row.snapshot_hash), replayed: true };
      }
    } else if (archive && row.snapshot_json === archivedCheckpoint) {
      decoded = archive.base;
      digest = archive.stateHash;
      bytes = 4_000_000;
    } else if (archive && Buffer.isBuffer(row.snapshot_json) && isCheckpointDelta(row.snapshot_json)) {
      digest = snapshotDigest(row.snapshot_json);
      const patched = applyCheckpointDelta(row.snapshot_json, archive.base, archive.stateHash);
      decoded = patched.state;
      bytes = patched.bytes;
    } else if (Buffer.isBuffer(row.snapshot_json) && isFramedCheckpoint(row.snapshot_json)) {
      digest = snapshotDigest(row.snapshot_json);
      if (digest !== row.snapshot_hash) throw new Error('invalid checkpoint digest');
      const framed = decodeCheckpointFrames(row.snapshot_json, cold?.surface);
      decoded = framed.state;
      bytes = framed.bytes;
    } else if (Buffer.isBuffer(row.snapshot_json) && largeLegacyCheckpoint(row.snapshot_json)) {
      const legacy = readLargeLegacyCheckpoint(row.snapshot_json, true, cold?.surface);
      decoded = legacy.state;
      bytes = legacy.bytes;
      digest = legacy.digest;
    } else {
      const serialized = Buffer.isBuffer(row.snapshot_json)
        ? decompressStoredJson(row.snapshot_json)
        : unpackStoredJson(String(row.snapshot_json));
      digest = snapshotDigest(serialized);
      bytes = Buffer.byteLength(serialized);
      decoded = JSON.parse(typeof serialized === 'string' ? serialized : serialized.toString('utf8'));
    }
  } catch {
    throw new RuntimeError('REBUILD_REQUIRED', 'invalid checkpoint encoding');
  }
  if (digest !== row.snapshot_hash) throw new RuntimeError('REBUILD_REQUIRED', 'invalid checkpoint digest');
  const state = validateCheckpoint(decoded);
  if (state.through !== row.cursor || BigInt(state.through) > BigInt(head))
    throw new RuntimeError('REBUILD_REQUIRED', 'invalid checkpoint cursor');
  return { state, bytes, digest };
}

// Keep large dictionaries immutable across journal appends. Reusing the
// archive overlay avoids copying every historical run on each worker step.
export function writableCheckpoint(
  db: Database,
  generation: number,
  head: EventPosition,
  source: CheckpointSource,
) {
  const { state, bytes, digest, replayed } = readCheckpoint(
    db,
    generation,
    head,
    archiveContexts.has(db) ? undefined : source,
  );
  if (archiveContexts.has(db) || bytes < 16 * 1024 * 1024) return { state, bytes, base: undefined };
  for (const name of requiredCollections) {
    const rows = (state as unknown as Record<string, Record<string, unknown>>)[name]!;
    const keys = Object.keys(rows);
    if (keys.length < 1024) continue;
    const view = deferredCollection(
      keys.map((key, index) => [key, index]),
      (index) => rows[keys[index]!],
    );
    Object.assign(state, { [name]: view });
  }
  const base = { base: state, stateHash: digest };
  if (replayed) return { state, bytes, base };
  const row = db
    .prepare(
      `SELECT snapshot_json,snapshot_hash,CAST(through_position AS TEXT) cursor
    FROM checkpoints WHERE generation=? AND projection_name=? AND scope_key=? AND projection_version=?
      AND through_position>? AND through_position<=?
      AND EXISTS(SELECT 1 FROM events WHERE position=checkpoints.through_position
        AND command_event_index=command_event_count-1)
    ORDER BY through_position DESC LIMIT 1`,
    )
    .get(
      generation,
      coreProjectionName,
      deltaScope,
      coreProjectionVersion,
      BigInt(state.through),
      BigInt(head),
    );
  if (
    row &&
    Buffer.isBuffer(row.snapshot_json) &&
    isCheckpointDelta(row.snapshot_json) &&
    snapshotDigest(row.snapshot_json) === row.snapshot_hash
  ) {
    try {
      const patched = applyCheckpointDelta(row.snapshot_json, state, digest);
      const current = validateCheckpoint(patched.state);
      if (current.through === row.cursor) return { state: current, bytes, base };
    } catch {
      // A corrupt or stale cache never invalidates the verified global snapshot.
    }
  }
  return { state, bytes, base };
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

export function encodeProjectionCheckpoint(
  state: ProjectionState,
  generation: number,
  archive?: ArchiveContext,
): CheckpointData {
  if (archive) {
    const { compressed, bytes } = checkpointDelta(state, archive.base, archive.stateHash);
    return { generation, position: state.through, compressed, digest: snapshotDigest(compressed), bytes };
  }
  // Short histories keep the inexpensive single-frame path. Long runs can exceed
  // V8's maximum string length even when the compressed checkpoint is small.
  if (BigInt(state.through) >= 4096n) {
    const { compressed, bytes } = encodeCheckpointFrames(state);
    return { generation, position: state.through, compressed, digest: snapshotDigest(compressed), bytes };
  }
  let serialized: Buffer;
  try {
    serialized = Buffer.from(JSON.stringify(state));
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    const { compressed, bytes } = encodeCheckpointFrames(state);
    return { generation, position: state.through, compressed, digest: snapshotDigest(compressed), bytes };
  }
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
  const snapshot = Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength);
  if (!archiveContexts.has(db) && isCheckpointDelta(snapshot)) {
    const base = db
      .prepare(
        'SELECT snapshot_hash FROM checkpoints WHERE generation=? AND projection_name=? AND scope_key=? ORDER BY through_position DESC LIMIT 1',
      )
      .get(generation, coreProjectionName, globalScope);
    if (base?.snapshot_hash !== checkpointDeltaBase(snapshot)) return false;
    db.prepare('DELETE FROM checkpoints WHERE generation=? AND projection_name=? AND scope_key=?').run(
      generation,
      coreProjectionName,
      deltaScope,
    );
    db.prepare(
      `INSERT INTO checkpoints(generation,projection_name,scope_key,projection_version,through_position,through_stream_seq,snapshot_json,snapshot_hash)
      VALUES (?,?,?,?,?,0,?,?)`,
    ).run(generation, coreProjectionName, deltaScope, coreProjectionVersion, cursor, snapshot, digest);
    return true;
  }
  writeCheckpoint(db, generation, position, snapshot, digest, head);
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
  db.prepare('DELETE FROM checkpoints WHERE generation=? AND projection_name=? AND scope_key IN (?,?)').run(
    generation,
    coreProjectionName,
    globalScope,
    deltaScope,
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
