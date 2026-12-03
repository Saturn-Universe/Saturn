import { storeEventPayload } from './event-payload.js';
import { createProjectionPayloadWriter } from './projection-payload.js';
import { parentPort, workerData } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  eventPositionCodec,
  MAX_EVENT_POSITION,
  RuntimeError,
  streamForScope,
  streamKey,
  streamsRequiredForCommit,
  terminalRunEventTypes,
} from '@saturn-universe/core';
import type {
  ArtifactRef,
  CommitRequest,
  CommitReceipt,
  EventId,
  EventPosition,
  JournalAppendRequest,
  RunId,
  RuntimeCommand,
  RuntimeEvent,
  SessionId,
  StreamRef,
  TurnId,
} from '@saturn-universe/core';
import {
  initialProjection,
  projectBatch,
  projectBatchWithChanges,
  sessionHasActiveRun,
  type ProjectionState,
} from '@saturn-universe/projections';
import { Sqlite, type Row, type Database, type Statement } from './driver.js';
import { deleteRetiredCheckpoints, initializeDatabaseSchema } from './database-schema.js';
import { canonicalDigest } from './integrity.js';
import {
  insertProjectionGeneration,
  persistProjection,
  readCheckpoint,
  writeCheckpoint,
} from './projection-checkpoint.js';
import { decodeCommit, decodeStoredRuntimeEvent } from './validation.js';
import { CausalIndex } from './journal-causality.js';
import {
  LocalArtifactStore,
  artifactBundleDirectory,
  artifactBundlePath,
  artifactRefKey,
  claimArtifactDirectory,
  collectArtifactRefs,
  publishArtifactDirectory,
} from './artifacts.js';
import {
  createProjectionReaders,
  readAdmission,
  readRecoverableRuns,
  readRunDependencies,
  readSessionExport,
  readSessionHistory,
  readSessionList,
} from './queries.js';
import {
  backupPaths,
  hashBackupDatabase,
  writeBackupManifest,
  type BackupManifestInput,
} from './backup-manifest.js';
const port = parentPort!;
export interface SqliteWorkerOptions {
  filename: string;
  instanceId: string;
  artifactRoot: string;
  checkpointInterval: number;
  explicitCheckpointInterval: boolean;
}
const options = workerData as SqliteWorkerOptions;
const LARGE_CHECKPOINT_BYTES = 4_000_000;
const LARGE_CHECKPOINT_COOLDOWN_MS = 180_000;
const DATABASE_BUSY_TIMEOUT_MS = 5000;
const WAL_CHECKPOINT_BYTES = 2 * 1024 * 1024;
const db = new Sqlite(options.filename);
const artifactStore = new LocalArtifactStore(options.artifactRoot);
let epoch = 0;
let generation = 1;
let state = initialProjection();
let checkpoint = checkpointMark('0' as EventPosition, 0);
let startupTimings = { checkpointMs: 0, replayMs: 0 };
let queue = Promise.resolve();

function checkpointMark(position: EventPosition, bytes: number) {
  return { position, bytes, atMs: Date.now() };
}

export type SqliteWorkerMethods = typeof commands;
export type SqliteWorkerRequest<Method extends keyof SqliteWorkerMethods = keyof SqliteWorkerMethods> = {
  id: number;
  method: Method;
  args: Parameters<SqliteWorkerMethods[Method]>;
};
export type SqliteWorkerReply = { id: number } & (
  | { value: unknown; error?: never }
  | { error: { code: string; message: string }; value?: never }
);

port.on('message', ({ id, method, args }: SqliteWorkerRequest) => {
  queue = queue.then(async () => {
    try {
      if (!Object.hasOwn(commands, method))
        throw new RuntimeError('UNSUPPORTED', 'unknown storage operation');
      // The sender correlates the method with its argument tuple before posting.
      const handler = commands[method] as (...received: SqliteWorkerRequest['args']) => unknown;
      const value = await handler(...args);
      port.postMessage({ id, value } satisfies SqliteWorkerReply);
    } catch (error) {
      port.postMessage({
        id,
        error: {
          code: error instanceof RuntimeError ? error.code : 'STORAGE_UNAVAILABLE',
          message: error instanceof Error ? error.message : 'storage failed',
        },
      } satisfies SqliteWorkerReply);
    }
  });
});
const commands = {
  ...createProjectionReaders(db, () => ({ state, generation })),
  open,
  commit: (request: CommitRequest) => commit({ direct: decodeCommit(request) }),
  appendJournal: (request: JournalAppendRequest) => commit({ journal: request }),
  head,
  readStream(stream: StreamRef, after: number, limit: number) {
    return db
      .prepare(
        'SELECT * FROM events_decoded WHERE scope_kind=? AND stream_id=? AND stream_seq>? ORDER BY stream_seq LIMIT ?',
      )
      .safeIntegers()
      .all(stream.kind, stream.id, after, limit)
      .map(eventFromRow);
  },
  readGlobal,
  readRunPage(runId: RunId, after: EventPosition, through: EventPosition, limit: number) {
    return db
      .prepare(
        'SELECT * FROM events_decoded WHERE run_id=? AND position>? AND position<=? ORDER BY position LIMIT ?',
      )
      .safeIntegers()
      .all(runId, BigInt(after), BigInt(through), limit)
      .map(eventFromRow);
  },
  snapshot: () => ({ generation, state }),
  sessionHistory: (command: Parameters<typeof readSessionHistory>[3]) =>
    readSessionHistory(db, state, generation, command),
  sessionList: (command: Parameters<typeof readSessionList>[3], sessionIds?: readonly string[]) =>
    readSessionList(db, state, generation, command, sessionIds),
  runSessionId: (id: RunId) => state.runs[id]?.sessionId,
  agentSessionOwner: (id: string) => state.agentSessions[id]?.owner,
  approvalResolution(runId: RunId, approvalId: string) {
    const row = db
      .prepare(
        `SELECT * FROM events_decoded WHERE run_id=? AND event_type='tool.approval.resolved'
       AND json_extract(payload_json, '$.decision.approvalId')=? LIMIT 1`,
      )
      .safeIntegers()
      .get(runId, approvalId);
    const event = row && eventFromRow(row);
    if (event?.type !== 'tool.approval.resolved')
      throw new RuntimeError('NOT_FOUND', 'Approval resolution not found');
    return event;
  },
  sessionModeState(sessionId: SessionId) {
    const session = state.sessions[sessionId];
    if (!session) throw new RuntimeError('NOT_FOUND', 'Session not found');
    const stream = { kind: 'session', id: sessionId } as const;
    return {
      session,
      busy: sessionHasActiveRun(state, sessionId),
      lastSeq: state.streams[streamKey(stream)] ?? 0,
    };
  },
  sessionExport: (command: Parameters<typeof readSessionExport>[3]) =>
    readSessionExport(db, state, generation, command),
  workspaceRoots: () => Object.values(state.workspaces).map((workspace) => workspace.rootUri),
  recoverableRuns: () => readRecoverableRuns(db, generation),
  runDependencies: (inFlight: readonly RunId[]) => readRunDependencies(db, state, generation, inFlight),
  readRunTimeline(id: RunId, after: EventPosition, through: EventPosition, limit: number) {
    const terminalEventParameters = terminalRunEventTypes.map(() => '?').join(', ');
    return db
      .prepare(
        `SELECT * FROM events_decoded WHERE run_id=? AND position>? AND position<=? AND (
        event_type IN ('run.started','run.paused','run.resumed',${terminalEventParameters},'run.plugin.availability',
          'run.team.planned','run.team.member.stop_requested','run.team.message.sent','run.search.started','run.search.branch.created',
          'run.search.branch.evaluated','run.search.converged','model.failed')
        OR (event_type='tool.call.settled' AND json_extract(payload_json,'$.message.result.outcome.data.kind') IN ('todo_write','review_numeric_data'))
      ) ORDER BY position LIMIT ?`,
      )
      .safeIntegers()
      .all(id, BigInt(after), BigInt(through), ...terminalRunEventTypes, limit)
      .map(eventFromRow);
  },
  hasNumericReview(runId: RunId) {
    return Boolean(
      db
        .prepare(
          `SELECT 1 FROM events_decoded WHERE run_id=? AND event_type IN ('tool.call.completed','tool.call.settled')
        AND (json_extract(payload_json,'$.result.outcome.data.kind')='review_numeric_data'
          OR json_extract(payload_json,'$.message.result.outcome.data.kind')='review_numeric_data') LIMIT 1`,
        )
        .get(runId),
    );
  },
  admission: (command: RuntimeCommand) => readAdmission(db, state, generation, command),
  streamHeads: readStreamHeads,
  nextStepOrdinal,
  readForRuns(runIds: readonly RunId[], eventIds: readonly EventId[], after?: EventPosition) {
    const rows = new Map<string, RuntimeEvent>();
    const query = journalStatement(
      'SELECT * FROM events_decoded WHERE run_id=? AND position>? ORDER BY position',
    ).safeIntegers();
    for (const runId of runIds)
      for (const row of query.all(runId, BigInt(after ?? '0'))) {
        const event = eventFromRow(row);
        rows.set(event.id, event);
      }
    for (const id of eventIds) {
      if (rows.has(id)) continue;
      const row = db.prepare('SELECT * FROM events_decoded WHERE event_id=?').safeIntegers().get(id);
      if (row) {
        const event = eventFromRow(row);
        rows.set(event.id, event);
      }
    }
    return [...rows.values()].sort((a, b) => (BigInt(a.position) < BigInt(b.position) ? -1 : 1));
  },
  receipt(commandId: string, commandHash?: string) {
    const row = db.prepare('SELECT command_hash FROM command_receipts WHERE command_id=?').get(commandId);
    if (!row) return null;
    if (commandHash !== undefined && row.command_hash !== commandHash)
      throw new RuntimeError('IDEMPOTENCY_CONFLICT', 'command ID already has another hash');
    return receipt(commandId, true);
  },
  verify: () => verify(db),
  rebuild,
  backupCoverage: (through: EventPosition) => scanBackupCoverage(db, through),
  async backup(destination: string) {
    const { manifestPath, bundlePath, markerPath } = backupPaths(destination);
    const files = [destination, manifestPath, markerPath];
    if ([...files, bundlePath].some(existsSync))
      throw new RuntimeError('DESTINATION_EXISTS', 'backup destination exists');
    const projection = state;
    const through = projection.through;
    if (head() !== through)
      throw new RuntimeError('INVALID_BACKUP', 'backup projection head differs from EventLog');
    await mkdir(path.dirname(destination), { recursive: true });
    const stage = await mkdtemp(path.join(path.dirname(destination), '.saturn-backup-'));
    const stagedDatabase = path.join(stage, 'runtime.sqlite');
    const stagedBundle = path.join(stage, 'bundle');
    const stagedManifest = path.join(stage, 'manifest.json');
    const stagedMarker = path.join(stage, 'complete');
    const published: string[] = [];
    try {
      await db.backup(stagedDatabase);
      const backup = new Sqlite(stagedDatabase, { readonly: true });
      let manifest: BackupManifestInput;
      try {
        const integrity = verify(backup);
        const actualThrough = databaseHead(backup);
        if (actualThrough !== through)
          throw new RuntimeError('INVALID_BACKUP', 'backup head changed during snapshot');
        const { eventCount, refs } = scanBackupCoverage(backup, through);
        const artifacts = [...refs.values()].sort((a, b) =>
          artifactRefKey(a).localeCompare(artifactRefKey(b)),
        );
        const copied = new Set<string>();
        for (const ref of artifacts) {
          await artifactStore.read(ref);
          if (copied.has(ref.sha256)) continue;
          const relative = artifactBundlePath(ref);
          const target = path.join(stagedBundle, relative.replaceAll('/', path.sep));
          await mkdir(path.dirname(target), { recursive: true });
          await copyFile(artifactStore.pathFor(ref), target);
          copied.add(ref.sha256);
        }
        manifest = {
          through,
          eventCount,
          integrity,
          stateDigest: canonicalDigest(projection),
          databaseSha256: await hashBackupDatabase(stagedDatabase),
          artifacts,
        };
      } finally {
        backup.close();
      }
      await writeBackupManifest(stagedManifest, stagedMarker, manifest);
      // The bundle directory is the exclusive claim. A losing writer must never clean up winner files.
      await claimArtifactDirectory(bundlePath, 'backup');
      published.push(bundlePath);
      if (files.some(existsSync)) throw new RuntimeError('DESTINATION_EXISTS', 'backup destination exists');
      await rename(stagedDatabase, destination);
      published.push(destination);
      if (manifest.artifacts.length) {
        await publishArtifactDirectory(
          path.join(stagedBundle, artifactBundleDirectory),
          path.join(bundlePath, artifactBundleDirectory),
        );
      }
      await rename(stagedManifest, manifestPath);
      published.push(manifestPath);
      await rename(stagedMarker, markerPath);
      published.push(markerPath);
      return { through, manifestPath };
    } catch (error) {
      for (const target of published.reverse()) await rm(target, { recursive: true, force: true });
      throw error;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  },
  close() {
    if (generation > 0 && BigInt(state.through) - BigInt(checkpoint.position) >= 256n) {
      const bytes = db
        .transaction(() => (holdsWriteLease() ? writeCheckpoint(db, state, generation) : undefined))
        .immediate();
      if (bytes !== undefined) checkpoint = checkpointMark(state.through, bytes);
    }
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
  },
};
async function enableWriteAheadLog(): Promise<void> {
  const deadline = performance.now() + DATABASE_BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.pragma('journal_mode=WAL');
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!/^SQLITE_BUSY(?:_|$)/.test(code ?? '') || performance.now() >= deadline) throw error;
      await delay(25);
    }
  }
}

function persistedLeaseEpoch(): number {
  return Number(db.prepare('SELECT epoch FROM host_leases WHERE singleton=1').get()?.epoch ?? 0);
}

function holdsWriteLease(): boolean {
  return epoch > 0 && persistedLeaseEpoch() === epoch;
}

function requireWriteLease(requestEpoch = epoch): void {
  if (requestEpoch !== epoch || !holdsWriteLease()) throw new RuntimeError('STALE_HOST', 'stale host epoch');
}

async function open() {
  db.pragma(`busy_timeout=${DATABASE_BUSY_TIMEOUT_MS}`);
  db.pragma('foreign_keys=ON');
  db.pragma('page_size=4096');
  db.pragma('auto_vacuum=INCREMENTAL');
  await enableWriteAheadLog();
  db.pragma('synchronous=FULL');
  const pageBytes = Number(db.prepare('PRAGMA page_size').get()!.page_size);
  db.pragma('wal_autocheckpoint=' + Math.max(1, Math.floor(WAL_CHECKPOINT_BYTES / pageBytes)));
  const integrity = db
    .transaction(() => {
      if (
        initializeDatabaseSchema(db, () => {
          for (const { event } of readCompleteEventLog(db, eventPositionCodec.parse('0'), head(), true))
            causalIndex.record(event);
        })
      ) {
        insertProjectionGeneration(db, 1, 'active');
        db.prepare('INSERT INTO projection_meta VALUES(1,1)').run();
        persistProjection(db, state, 1);
        writeCheckpoint(db, state, 1);
      }
      const verified = verify(db);

      epoch = persistedLeaseEpoch() + 1;
      db.prepare(
        'INSERT INTO host_leases VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET epoch=excluded.epoch,owner_instance_id=excluded.owner_instance_id,acquired_at=excluded.acquired_at',
      ).run(epoch, options.instanceId, new Date().toISOString());
      const meta = db.prepare('SELECT active_generation FROM projection_meta WHERE singleton=1').get();
      generation = Number(meta?.active_generation ?? 0);
      try {
        if (!meta) throw new RuntimeError('REBUILD_REQUIRED', 'missing projection metadata');
        state = loadState(generation);
      } catch (error) {
        if (!(error instanceof RuntimeError) || error.code !== 'REBUILD_REQUIRED') throw error;
        rebuild();
      }
      if (state.through !== head())
        throw new RuntimeError('REBUILD_REQUIRED', 'projection head differs from EventLog');
      return verified;
    })
    .immediate();
  reclaimFreePages();
  return { epoch, generation, startupTimings, ...integrity };
}

function reclaimFreePages(): void {
  // Startup can rebuild under an outer transaction; reclaim after it commits.
  if (db.inTransaction) return;
  try {
    if (db.prepare('PRAGMA auto_vacuum').get()!.auto_vacuum === 0) {
      // Existing WAL databases need a one-time rewrite to add auto-vacuum metadata.
      db.pragma('auto_vacuum=INCREMENTAL');
      db.exec('VACUUM');
    } else {
      db.exec('PRAGMA incremental_vacuum');
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (!/^(SQLITE_BUSY|SQLITE_LOCKED|SQLITE_FULL)(_|$)/.test(code)) throw error;
    process.emitWarning('SQLite page reclamation deferred until the next open', { code });
  }
}

// The storage worker owns one connection. These statements use fixed SQL and
// synchronous get/all/run calls, so they cannot overlap an active iterator.
const journalStatements = new Map<string, Statement>();
function journalStatement(sql: string): Statement {
  let statement = journalStatements.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    journalStatements.set(sql, statement);
  }
  return statement;
}

const causalIndex = new CausalIndex(journalStatement);

function commit(source: { direct: CommitRequest } | { journal: JournalAppendRequest }): CommitReceipt {
  const journal = 'journal' in source;
  const input = journal ? source.journal : source.direct;
  let next = state;
  let nextCheckpoint = checkpoint;
  const payloads = createProjectionPayloadWriter(db);
  const committedCauses: NonNullable<ReturnType<CausalIndex['record']>>[] = [];
  const result = db
    .transaction(() => {
      const previous = journalStatement('SELECT command_hash FROM command_receipts WHERE command_id=?').get(
        input.commandId,
      );
      if (previous) {
        if (previous.command_hash !== input.commandHash)
          throw new RuntimeError('IDEMPOTENCY_CONFLICT', 'command ID already has another hash');
        return receipt(input.commandId, true);
      }
      let intents = input.events;
      if (journal && source.journal.turnId !== undefined) {
        const turnId = source.journal.turnId;
        let ordinal = nextStepOrdinal(turnId);
        intents = intents.map((event) => {
          if (event.type !== 'step.started') return event;
          const step = event.payload.step;
          if (step.turnId !== turnId)
            throw new RuntimeError(
              'INVALID_COMMAND',
              'Step ordinal allocation Turn does not match the intent',
            );
          return { ...event, payload: { step: { ...step, ordinal: ordinal++ } } };
        });
      }
      requireWriteLease(input.hostEpoch);
      if (
        intents.some(
          (event) => event.type === 'tool.call.started' && event.payload.attempt.hostEpoch !== epoch,
        )
      )
        throw new RuntimeError('STALE_HOST', 'tool attempt epoch differs from owning Host');
      // A journal append takes its snapshot under the same immediate write transaction.
      // This includes the Run stream for every AgentSession event that carries a Run ID.
      const expected = (
        journal
          ? readStreamHeads([...streamsRequiredForCommit(intents).values()])
          : [...source.direct.expected]
      ).sort((a, b) => streamKey(a.stream).localeCompare(streamKey(b.stream)));
      for (const item of expected) {
        const current = journal ? (state.streams[streamKey(item.stream)] ?? 0) : readStreamHead(item.stream);
        if (current !== item.lastSeq) throw new RuntimeError('VERSION_CONFLICT', 'stream version changed');
      }
      const events: RuntimeEvent[] = [];
      const seqs = new Map(expected.map(({ stream, lastSeq }) => [streamKey(stream), lastSeq]));
      const recordedAt = new Date().toISOString();
      let position = BigInt(head());
      const allocated = BigInt(
        String(
          journalStatement("SELECT CAST(seq AS TEXT) value FROM sqlite_sequence WHERE name='events'").get()
            ?.value ?? '0',
        ),
      );
      if (allocated > position) position = allocated;
      const causal = journal ? causalIndex.resolve(intents, input.commandId, position) : undefined;
      const request = journal
        ? decodeCommit({
            commandId: input.commandId,
            commandHash: input.commandHash,
            hostEpoch: input.hostEpoch,
            actor: input.actor,
            expected,
            correlationId: causal!.correlationId,
            events: causal!.events,
          })
        : source.direct;
      const eventIds = new Set<EventId>();
      for (const [index, intent] of request.events.entries()) {
        if (position === MAX_EVENT_POSITION)
          throw new RuntimeError('STORAGE_CAPACITY', 'EventPosition exhausted');
        position += 1n;
        const stream = streamForScope(intent.scope);
        const key = streamKey(stream);
        const streamSeq = seqs.get(key)! + 1;
        seqs.set(key, streamSeq);
        if (!Number.isSafeInteger(streamSeq))
          throw new RuntimeError('STORAGE_CAPACITY', 'stream sequence exhausted');
        if (
          intent.causationId &&
          !eventIds.has(intent.causationId) &&
          !journalStatement('SELECT 1 FROM events WHERE event_id=?').get(intent.causationId)
        )
          throw new RuntimeError('INVALID_TRANSITION', 'missing or future causation');
        const event = {
          id: intent.id,
          type: intent.type,
          envelopeVersion: 1,
          eventVersion: intent.eventVersion,
          scope: intent.scope,
          stream,
          streamSeq,
          position: eventPositionCodec.fromDatabase(position),
          occurredAt: intent.occurredAt,
          recordedAt,
          metadata: {
            actor: request.actor,
            correlationId: request.correlationId,
            causationId: intent.causationId,
            commandId: request.commandId,
            commandHash: request.commandHash,
            commandEventIndex: index,
            commandEventCount: request.events.length,
          },
          payload: intent.payload,
        } as RuntimeEvent;
        insertEvent(event);
        payloads.index(position, event.type, event.payload);
        const fact = causalIndex.record(event, causal?.facts[index]);
        if (fact) committedCauses.push(fact);
        events.push(event);
        eventIds.add(event.id);
      }
      try {
        const projected = projectBatchWithChanges(state, events, canonicalDigest);
        next = projected.state;
        persistProjection(db, next, generation, projected.changes, payloads);
        const shouldCheckpoint =
          BigInt(next.through) - BigInt(checkpoint.position) >= BigInt(options.checkpointInterval) &&
          (options.explicitCheckpointInterval ||
            checkpoint.bytes < LARGE_CHECKPOINT_BYTES ||
            Date.now() - checkpoint.atMs >= LARGE_CHECKPOINT_COOLDOWN_MS);
        if (shouldCheckpoint) {
          nextCheckpoint = checkpointMark(next.through, writeCheckpoint(db, next, generation));
        }
      } catch (error) {
        if (error instanceof RuntimeError) throw error;
        throw new RuntimeError(
          'PROJECTION_FAILED',
          error instanceof Error ? error.message : 'projector failed',
        );
      }
      for (const item of expected) {
        const seq = seqs.get(streamKey(item.stream))!;
        if (seq === item.lastSeq) continue;
        journalStatement(
          'INSERT INTO event_streams VALUES(?,?,?) ON CONFLICT(scope_kind,stream_id) DO UPDATE SET last_seq=excluded.last_seq',
        ).run(item.stream.kind, item.stream.id, seq);
      }
      journalStatement('INSERT INTO command_receipts VALUES(?,?,?,?,?)').run(
        request.commandId,
        request.commandHash,
        events.length,
        BigInt(events[0]!.position),
        BigInt(events.at(-1)!.position),
      );
      return {
        commandId: request.commandId,
        events,
        lastPosition: events.at(-1)!.position,
        deduplicated: false,
      };
    })
    .immediate();
  // The projection and its checkpoint schedule are published only after SQLite commits.
  state = next;
  checkpoint = nextCheckpoint;
  payloads.publish();
  causalIndex.publish(committedCauses);
  return result;
}
function insertEvent(e: RuntimeEvent): void {
  const s = e.scope;
  journalStatement(
    `INSERT INTO events(position,event_id,envelope_version,event_type,event_version,workspace_id,scope_kind,session_id,run_id,agent_id,agent_session_id,stream_id,stream_seq,occurred_at,recorded_at,correlation_id,causation_id,command_id,command_hash,command_event_index,command_event_count,actor_json,payload_json) VALUES(${Array(23).fill('?').join(',')})`,
  ).run(
    BigInt(e.position),
    e.id,
    1,
    e.type,
    e.eventVersion,
    s.workspaceId,
    s.kind,
    'sessionId' in s ? (s.sessionId ?? null) : null,
    'runId' in s ? (s.runId ?? null) : null,
    'agentId' in s ? s.agentId : null,
    'agentSessionId' in s ? s.agentSessionId : null,
    e.stream.id,
    e.streamSeq,
    e.occurredAt,
    e.recordedAt,
    e.metadata.correlationId,
    e.metadata.causationId,
    e.metadata.commandId,
    e.metadata.commandHash,
    e.metadata.commandEventIndex,
    e.metadata.commandEventCount,
    JSON.stringify(e.metadata.actor),
    storeEventPayload(db, JSON.stringify(e.payload)),
  );
}
function eventFromRow(row: Row): RuntimeEvent {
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
function safeCount(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RuntimeError('STORAGE_CAPACITY', 'event counter exceeds safe integer');
  return Number(value);
}
function readStreamHead(stream: StreamRef): number {
  const row = journalStatement('SELECT last_seq FROM event_streams WHERE scope_kind=? AND stream_id=?')
    .safeIntegers()
    .get(stream.kind, stream.id);
  return row ? safeCount(row.last_seq as bigint) : 0;
}
function readStreamHeads(streams: readonly StreamRef[]) {
  return streams.map((stream) => ({ stream, lastSeq: readStreamHead(stream) }));
}
function nextStepOrdinal(turnId: TurnId): number {
  return Number(
    journalStatement(
      'SELECT COALESCE(MAX(ordinal),0)+1 value FROM steps WHERE generation=? AND turn_id=?',
    ).get(generation, turnId)!.value,
  );
}
function readGlobal(after: EventPosition, through: EventPosition, limit: number): RuntimeEvent[] {
  return db
    .prepare('SELECT * FROM events_decoded WHERE position>? AND position<=? ORDER BY position LIMIT ?')
    .safeIntegers()
    .all(BigInt(after), BigInt(through), limit)
    .map(eventFromRow);
}

// Replay and backup coverage read ranges that begin and end at command boundaries.
function* readCompleteEventLog(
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

function scanBackupCoverage(database: Database, through: EventPosition) {
  const refs = new Map<string, ArtifactRef>();
  let eventCount = 0;
  const start = eventPositionCodec.parse('0');
  let lastPosition = start;
  for (const {
    event: { payload, position },
  } of readCompleteEventLog(database, start, through)) {
    for (const ref of collectArtifactRefs(payload)) refs.set(artifactRefKey(ref), ref);
    eventCount++;
    lastPosition = position;
  }
  if (lastPosition !== through)
    throw new RuntimeError('INVALID_BACKUP', 'backup event stream ended before through');
  return { eventCount, refs };
}

function receipt(commandId: string, deduplicated: boolean): CommitReceipt {
  const events = journalStatement(
    'SELECT * FROM events_decoded WHERE command_id=? ORDER BY command_event_index',
  )
    .safeIntegers()
    .all(commandId)
    .map(eventFromRow);
  return {
    commandId: commandId as CommitReceipt['commandId'],
    events,
    lastPosition: events.at(-1)!.position,
    deduplicated,
  };
}
function head(): EventPosition {
  return databaseHead(db);
}
function databaseHead(database: Database): EventPosition {
  return eventPositionCodec.parse(
    database.prepare('SELECT CAST(COALESCE(MAX(position),0) AS TEXT) value FROM events').get()!.value,
  );
}
function loadState(g: number): ProjectionState {
  const start = performance.now();
  const eventHead = head();
  const { state: snapshot, bytes } = readCheckpoint(db, g, eventHead);
  const recoveredCheckpoint = checkpointMark(snapshot.through, bytes);
  const replayStart = performance.now();
  const replayed = replayTail(snapshot, eventHead);
  checkpoint = recoveredCheckpoint;
  startupTimings = {
    checkpointMs: Math.round(replayStart - start),
    replayMs: Math.round(performance.now() - replayStart),
  };
  return replayed;
}
function replayTail(
  initial: ProjectionState,
  through: EventPosition,
  rebuildCausality = false,
): ProjectionState {
  let replayed = initial;
  let batch: RuntimeEvent[] = [];
  for (const { event, endsCommand } of readCompleteEventLog(db, initial.through, through, rebuildCausality)) {
    if (rebuildCausality) causalIndex.record(event);
    batch.push(event);
    if (endsCommand) {
      replayed = projectBatch(replayed, batch, canonicalDigest);
      batch = [];
    }
  }
  if (replayed.through !== through)
    throw new RuntimeError('PROJECTION_FAILED', 'EventLog tail ended before head');
  return replayed;
}
function rebuild(through?: EventPosition) {
  const rebuilt = db
    .transaction(() => {
      requireWriteLease();
      const eventHead = head();
      if (through !== undefined && through !== eventHead)
        throw new RuntimeError('INVALID_COMMAND', 'offline rebuild must include current head');
      const target = Number(
        db.prepare('SELECT COALESCE(MAX(generation),0)+1 value FROM projection_generations').get()!.value,
      );
      db.exec('DELETE FROM causal_facts');
      const replayed = replayTail(initialProjection(), eventHead, true);
      insertProjectionGeneration(db, target, 'building');
      persistProjection(db, replayed, target);
      const checkpointBytes = writeCheckpoint(db, replayed, target);
      db.exec(`DELETE FROM event_streams;
      INSERT INTO event_streams SELECT scope_kind,stream_id,MAX(stream_seq) FROM events GROUP BY scope_kind,stream_id;
      DELETE FROM command_receipts;
      INSERT INTO command_receipts SELECT command_id,MIN(command_hash),COUNT(*),MIN(position),MAX(position) FROM events GROUP BY command_id;`);
      db.prepare("UPDATE projection_generations SET status='retired' WHERE status='active'").run();
      db.prepare("UPDATE projection_generations SET status='active' WHERE generation=?").run(target);
      db.prepare(
        'INSERT INTO projection_meta VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET active_generation=excluded.active_generation',
      ).run(target);
      db.exec(deleteRetiredCheckpoints);
      return { target, replayed, checkpointBytes };
    })
    .immediate();
  generation = rebuilt.target;
  state = rebuilt.replayed;
  checkpoint = checkpointMark(state.through, rebuilt.checkpointBytes);
  causalIndex.clearCache();
  reclaimFreePages();
  return { generation, through: state.through, digest: canonicalDigest(state) };
}
function verify(database: Database) {
  const sqliteVersion = String(database.prepare('SELECT sqlite_version() value').get()!.value);
  const [major, minor, patch] = sqliteVersion.split('.').map(Number);
  if (major! < 3 || (major === 3 && (minor! < 51 || (minor === 51 && patch! < 3))))
    throw new RuntimeError('UNSUPPORTED_SQLITE', 'SQLite 3.51.3 or newer required');
  const quickCheck = String(database.prepare('PRAGMA quick_check').get()!.quick_check);
  if (quickCheck !== 'ok' || database.prepare('PRAGMA foreign_key_check').all().length)
    throw new RuntimeError('CORRUPT_DATABASE', 'database integrity failed');
  return {
    sqliteVersion,
    quickCheck,
    compileOptions: database
      .prepare('PRAGMA compile_options')
      .all()
      .map((row) => row.compile_options),
  };
}
