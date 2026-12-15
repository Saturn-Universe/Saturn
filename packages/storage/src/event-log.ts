import { archiveContexts } from './archive-context.js';
import { eventPositionCodec, RuntimeError } from '@saturn-universe/core';
import type { EventPosition, RuntimeEvent } from '@saturn-universe/core';
import {
  createProjectionReplay,
  projectBatchWithChanges,
  type ProjectionState,
} from '@saturn-universe/projections';
import type { Database, Row, Statement } from './driver.js';
import { canonicalDigest } from './integrity.js';
import { decodeStoredRuntimeEvent } from './validation.js';

export function databaseHead(db: Database): EventPosition {
  return eventPositionCodec.parse(
    db.prepare('SELECT CAST(COALESCE(MAX(position),0) AS TEXT) value FROM events').get()!.value,
  );
}

export function eventFromRow(row: Row): RuntimeEvent {
  if (row.envelope_version !== 1n || row.event_version !== 1n)
    throw new RuntimeError('MIGRATION_REQUIRED', 'unknown event version');
  const scope = {
    kind: row.scope_kind,
    workspaceId: row.workspace_id,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(row.run_id ? { runId: row.run_id } : {}),
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.agent_session_id ? { agentSessionId: row.agent_session_id } : {}),
  };
  return decodeStoredRuntimeEvent({
    id: row.event_id,
    type: row.event_type,
    envelopeVersion: 1,
    eventVersion: 1,
    scope,
    stream: { kind: row.scope_kind, id: row.stream_id },
    streamSeq: safeCount(row.stream_seq as bigint),
    position: eventPositionCodec.fromDatabase(row.position as bigint),
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    payload: JSON.parse(String(row.payload_json)),
    metadata: {
      actor: JSON.parse(String(row.actor_json)),
      correlationId: row.correlation_id,
      causationId: row.causation_id,
      commandId: row.command_id,
      commandHash: row.command_hash,
      commandEventIndex: safeCount(row.command_event_index as bigint),
      commandEventCount: safeCount(row.command_event_count as bigint),
      ...(row.traceparent ? { traceparent: row.traceparent } : {}),
      ...(row.links_json !== '[]' ? { links: JSON.parse(String(row.links_json)) } : {}),
    },
  });
}
export function safeCount(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RuntimeError('STORAGE_CAPACITY', 'event counter exceeds safe integer');
  return Number(value);
}
// Replay and backup coverage read ranges that begin and end at command boundaries.
export function* readCompleteEventLog(
  database: Database,
  after: EventPosition,
  through: EventPosition,
  allowWrite = false,
) {
  const select = 'SELECT * FROM events_decoded WHERE position>? AND position<=? ORDER BY position';
  const rows = allowWrite
    ? readEventPages(database.prepare(select + ' LIMIT 128').safeIntegers(), BigInt(after), BigInt(through))
    : database.prepare(select).safeIntegers().iterate(BigInt(after), BigInt(through));
  let first: RuntimeEvent['metadata'] | undefined;
  let nextIndex = 0;
  for (const row of rows) {
    const event = eventFromRow(row);
    const metadata = event.metadata;
    first ??= metadata;
    if (
      metadata.commandId !== first.commandId ||
      metadata.commandEventIndex !== nextIndex ||
      metadata.commandEventCount !== first.commandEventCount ||
      metadata.commandHash !== first.commandHash
    )
      throw new RuntimeError('PROJECTION_FAILED', 'incomplete or inconsistent command batch');
    nextIndex++;
    const endsCommand = nextIndex === first.commandEventCount;
    if (endsCommand) {
      first = undefined;
      nextIndex = 0;
    }
    yield { event, endsCommand };
  }
  if (first) throw new RuntimeError('PROJECTION_FAILED', 'incomplete command batch');
}

// Materialize a page before deriving index rows. SQLite disallows writes while
// an iterator is active on the same connection.
function* readEventPages(query: Statement, after: bigint, through: bigint) {
  while (after < through) {
    const page = query.all(after, through);
    if (!page.length) break;
    yield* page;
    after = page.at(-1)!.position as bigint;
  }
}

export function replayTail(
  db: Database,
  state: ProjectionState,
  through: EventPosition,
  recordCause?: (event: RuntimeEvent) => void,
  preserveBase = false,
  afterBatch?: (events: readonly RuntimeEvent[]) => void,
): ProjectionState {
  // A packed checkpoint shares unchanged objects with its immutable base.
  // Copy on write when replaying its tail so later checkpoint deltas compare
  // against the original state.
  const apply =
    (preserveBase || archiveContexts.has(db)) && recordCause === undefined
      ? (events: RuntimeEvent[]) => {
          state = projectBatchWithChanges(state, events, canonicalDigest).state;
        }
      : createProjectionReplay(state, canonicalDigest);
  let batch: RuntimeEvent[] = [];
  for (const { event, endsCommand } of readCompleteEventLog(
    db,
    state.through,
    through,
    recordCause !== undefined,
  )) {
    recordCause?.(event);
    batch.push(event);
    if (endsCommand) {
      apply(batch);
      afterBatch?.(batch);
      batch = [];
    }
  }
  if (state.through !== through)
    throw new RuntimeError('PROJECTION_FAILED', 'EventLog tail ended before head');
  return state;
}
