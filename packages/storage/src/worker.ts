import { totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { columnArchives } from './archive-columns.js';
import { updatePackedPreview } from './archive-preview.js';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import {
  isPackedFile,
  usedQueryImage,
  hasQueryBase,
  verifiedQueryImage,
  markQueryImageVerified,
  verifyPreparedBase,
  pendingQueryImage,
  queryCacheMinBytes,
  attachArchiveWriter,
  backupHistory,
  connectHistory,
  hydrateArchive,
  isArchiveConnection,
  openHistoryReader,
} from './archive-database.js';
import { archiveContexts, archivedCheckpoint } from './archive-context.js';
import { stateDigest } from './state-digest.js';
import { encodeEventPayload } from './event-payload.js';
import { createProjectionPayloadWriter } from './projection-payload.js';
import { parentPort, Worker, workerData } from 'node:worker_threads';
import { existsSync, mkdirSync, statSync } from 'node:fs';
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
  isTerminalRunStatus,
} from '@saturn-universe/core';
import type {
  ArtifactRef,
  HostCommand,
  SessionFolder,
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
  coreProjectionName,
  coreProjectionVersion,
  initialProjection,
  projectBatchWithChanges,
  transferableProjection,
  sessionHasActiveRun,
  type ProjectionState,
} from '@saturn-universe/projections';
import { Sqlite, type Database, type Statement } from './driver.js';
import { deleteRetiredCheckpoints, initializeDatabaseSchema } from './database-schema.js';
import { canonicalDigest } from './integrity.js';
import {
  insertProjectionGeneration,
  persistProjection,
  writableCheckpoint,
  seedCheckpoint,
  installCheckpoint,
  snapshotDigest,
  encodeProjectionCheckpoint,
  type CheckpointTarget,
  type CheckpointData,
} from './projection-checkpoint.js';
import { decodeCommit } from './validation.js';
import { databaseHead, eventFromRow, safeCount, readCompleteEventLog, replayTail } from './event-log.js';
import type { CheckpointReply, CheckpointRequest } from './checkpoint-worker.js';
import { collectDelta, encodeDeltaInSlices } from './checkpoint-frames.js';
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
  previewRoot?: string;
  filename: string;
  instanceId: string;
  resumeEpoch?: number;
  artifactRoot: string;
  checkpointInterval: number;
  explicitCheckpointInterval: boolean;
  autoCompact: boolean;
}
const options = workerData as SqliteWorkerOptions;
const memoryBudget = Math.min(totalmem(), process.constrainedMemory() || Infinity);
const LARGE_CHECKPOINT_BYTES = 4_000_000;
const LARGE_CHECKPOINT_COOLDOWN_MS = 180_000;
const DATABASE_BUSY_TIMEOUT_MS = 5000;
const REQUEST_BUSY_TIMEOUT_MS = 100;
const WAL_CHECKPOINT_BYTES = 2 * 1024 * 1024;
mkdirSync(path.dirname(options.filename), { recursive: true });
const connectingAt = performance.now();
let db = connectHistory(
  options.filename,
  false,
  options.autoCompact ? queryCacheMinBytes : undefined,
  options.previewRoot
    ? { rootUri: options.previewRoot, send: (preview) => port.postMessage({ startupPreview: preview }) }
    : undefined,
  { parallelVerification: true },
);
const archiveConnectMs = isArchiveConnection(db) ? performance.now() - connectingAt : 0;
const artifactStore = new LocalArtifactStore(options.artifactRoot);
let epoch = 0;
let generation = 1;
let state = initialProjection();
let checkpoint = checkpointMark('0' as EventPosition, 0);
let sqliteBase: { base: ProjectionState; stateHash: string } | undefined;
let checkpointWorker: Worker | undefined;
let checkpointTask: Promise<void> | undefined;
let checkpointRequested = false;
let closingCheckpoints = false;
let startupTimings = { checkpointMs: 0, replayMs: 0 };

interface PreparedArchive {
  staged: string;
  epoch: number;
  head: string;
  stateHash: string;
}
let archiveProcess: ChildProcess | undefined;
let preparedArchive: PreparedArchive | undefined;
let queryImage: Uint8Array | undefined;
let archiveSwitch: Promise<void> | undefined;
let lastArchiveAttempt: string | undefined;

function scheduleArchive() {
  if (!options.autoCompact || closingCheckpoints || archiveProcess || state.through === lastArchiveAttempt)
    return;
  const base = archiveContexts.get(db)?.base.through;
  if (
    base !== undefined &&
    BigInt(state.through) - BigInt(base) < 256n &&
    Number(db.prepare('SELECT coalesce(sum(length(row_data)),0) AS n FROM durable.saturn_overlay').get()?.n) <
      LARGE_CHECKPOINT_BYTES
  )
    return;
  const size =
    (statSync(options.filename, { throwIfNoEntry: false })?.size ?? 0) +
    (statSync(options.filename + '-wal', { throwIfNoEntry: false })?.size ?? 0);
  if (size < queryCacheMinBytes || state.through === '0') return;
  // The packer opens a second projection and stages a query image. Keep
  // the SQLite history intact if these would crowd out the live host.
  // A later terminal event or reopen will reconsider the available budget.
  // On small Linux systems the CLI and packer share the Host's memory
  // limit. Account for those processes and the staging copy as well as
  // the live database before forking. Free pages may be reused by SQLite.
  const headroom = Math.min(memoryBudget - process.memoryUsage.rss(), process.availableMemory());
  if (checkpoint.bytes + 2 * size + 32 * 1024 * 1024 > headroom) return;
  if (Object.values(state.runs).some((run) => !isTerminalRunStatus(run.status))) return;
  lastArchiveAttempt = state.through;
  const child = fork(
    new URL('./compact-process.js', import.meta.url),
    [options.filename, String(epoch), state.through],
    {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
    },
  );
  archiveProcess = child;
  child.unref();
  child.on('message', (message: PreparedArchive | { error: string }) => {
    if ('error' in message) {
      process.emitWarning(message.error, { code: 'HISTORY_COMPACTION' });
      return;
    }
    if (closingCheckpoints) return;
    if (isArchiveConnection(db)) {
      preparedArchive = message;
      tryInstallArchive();
      return;
    }
    const warm = new Worker(new URL('./archive-query-image.js', import.meta.url), {
      workerData: options.filename,
    });
    warm.once('message', (pages: Uint8Array) => {
      if (closingCheckpoints || child !== archiveProcess) return;
      queryImage = pages;
      preparedArchive = message;
      tryInstallArchive();
    });
    warm.once('error', (error) => {
      process.emitWarning(error.message, { code: 'HISTORY_COMPACTION' });
      if (child.connected) child.send('discard');
    });
  });
  child.on('error', (error) => process.emitWarning(error.message, { code: 'HISTORY_COMPACTION' }));
  child.on('exit', () => {
    if (archiveProcess === child) {
      archiveProcess = undefined;
      preparedArchive = undefined;
      if (!closingCheckpoints && lastArchiveAttempt !== state.through) scheduleArchive();
    }
  });
}

// Display names and folders are workspace library metadata, independent of the
// immutable journal and disposable projection images. Attach on demand so old
// workspaces stay untouched until the first edit.
const libraryFile = options.filename + '.library.sqlite';
const libraries = new WeakSet<typeof db>();
function library(create = false) {
  if (libraries.has(db)) return true;
  if (!existsSync(libraryFile)) {
    if (!create) return false;
    // ATTACH inherits the existing journal's fileMustExist flag after restart.
    // Create only the sidecar, keeping the journal's open flags unchanged.
    new Sqlite(libraryFile).close();
  }
  db.prepare('ATTACH DATABASE ? AS library').run(libraryFile);
  db.exec(`CREATE TABLE IF NOT EXISTS library.session_display (
    session_id TEXT PRIMARY KEY, title TEXT NOT NULL,
    folder TEXT NOT NULL CHECK(folder IN ('active','archived','removed'))
  )`);
  libraries.add(db);
  return true;
}
function displayTitle(id: string) {
  if (!library()) return;
  const row = db.prepare('SELECT title FROM library.session_display WHERE session_id=?').get(id);
  return row ? String(row.title) : undefined;
}
function resetReaders() {
  journalStatements.clear();
  causalIndex.clearCache();
  Object.assign(
    commands,
    createProjectionReaders(db, () => ({ state, generation }), displayTitle),
  );
}

function tryInstallArchive() {
  const image = preparedArchive;
  if (!image || draining || checkpointTask || closingCheckpoints) return;
  preparedArchive = undefined;
  archiveSwitch = publishArchive(image).finally(() => {
    archiveSwitch = undefined;
  });
}

async function publishArchive(image: PreparedArchive) {
  const original = db;
  let installed = false;
  try {
    if (image.head !== state.through || image.epoch !== epoch || !holdsWriteLease()) return;
    if (!isArchiveConnection(db)) {
      if (!queryImage) throw new Error('Missing warm query image');
      db = new Sqlite(Buffer.from(queryImage.buffer, queryImage.byteOffset, queryImage.byteLength));
      db.pragma(`busy_timeout=${REQUEST_BUSY_TIMEOUT_MS}`);
      resetReaders();
    }
    // Reads continue against the complete in-memory image while the publisher
    // fsyncs the new base. Mutations retain their queue order across the switch.
    await new Promise<void>((resolve, reject) => {
      const publisher = new Worker(new URL('./publish-process.js', import.meta.url), {
        workerData: {
          filename: options.filename,
          staged: image.staged,
          head: image.head,
          epoch: image.epoch,
        },
      });
      publisher.once('message', () => resolve());
      publisher.once('error', reject);
      publisher.once('exit', (code) => reject(new Error('Archive publisher exited ' + code)));
    });
    installed = true;
    if (db !== original) {
      attachArchiveWriter(db, options.filename);
      original.close();
    }
    db.transaction(() => {
      db.prepare('DELETE FROM checkpoints WHERE generation=?').run(generation);
      db.prepare(
        'INSERT INTO checkpoints(rowid,generation,projection_name,scope_key,projection_version,through_position,through_stream_seq,snapshot_json,snapshot_hash) VALUES(1,?,?,?,?,?,0,?,?)',
      ).run(
        generation,
        coreProjectionName,
        'global',
        coreProjectionVersion,
        BigInt(image.head),
        archivedCheckpoint,
        image.stateHash,
      );
      db.prepare('UPDATE projection_generations SET digest=? WHERE generation=?').run(
        image.stateHash,
        generation,
      );
    }).immediate();
    sqliteBase = undefined;
    archiveContexts.set(db, {
      base: state,
      stateHash: image.stateHash,
      indexedAfter: archiveContexts.get(db)?.indexedAfter,
    });
    checkpoint = checkpointMark(state.through, LARGE_CHECKPOINT_BYTES);
  } catch (error) {
    if (!installed && db !== original) {
      db.close();
      db = original;
      resetReaders();
      installed = isPackedFile(original);
    }
    if (installed) {
      // The disk transaction is authoritative. Recover a fresh query connection
      // before servicing another request if the warm handoff failed.
      db.close();
      db = connectHistory(options.filename);
      db.pragma(`busy_timeout=${REQUEST_BUSY_TIMEOUT_MS}`);
      db.pragma('foreign_keys=OFF');
      db.transaction(() => {
        hydrateArchive(db);
        requireWriteLease();
        state = loadState(generation);
      }).immediate();
      db.pragma('foreign_keys=ON');
      resetReaders();
    }
    process.emitWarning(error instanceof Error ? error.message : String(error), {
      code: 'HISTORY_COMPACTION',
    });
  } finally {
    queryImage = undefined;
    if (archiveProcess?.connected) archiveProcess.send(installed ? 'installed' : 'discard');
  }
}

function checkpointMark(position: EventPosition, bytes: number) {
  return { position, bytes, atMs: Date.now() };
}

function shouldCheckpoint(): boolean {
  return (
    BigInt(state.through) - BigInt(checkpoint.position) >= BigInt(options.checkpointInterval) &&
    (options.explicitCheckpointInterval ||
      checkpoint.bytes < LARGE_CHECKPOINT_BYTES ||
      Date.now() - checkpoint.atMs >= LARGE_CHECKPOINT_COOLDOWN_MS)
  );
}

function scheduleCheckpoint(force = false): void {
  checkpointRequested ||= force;
  if (!closingCheckpoints && !checkpointTask && (checkpointRequested || shouldCheckpoint()))
    void startCheckpoint();
}

async function encodeCheckpoint(target: CheckpointTarget): Promise<CheckpointData> {
  // During close all prior writes have drained. This worker already owns the exact final state.
  const archive = archiveContexts.get(db) ?? sqliteBase;
  if (closingCheckpoints) return encodeProjectionCheckpoint(state, target.generation, archive);
  // Capture exactly this immutable state before the next journal append.
  // Reopening a packed DB in the checkpoint worker would rebuild all its tables.
  const request: CheckpointRequest = archive
    ? { ...target, delta: { changes: collectDelta(state, archive.base), hash: archive.stateHash } }
    : target;
  if (request.delta && memoryBudget <= 512 * 1024 * 1024) {
    // Avoid a second V8 isolate and a structured clone of the complete patch.
    const data = await encodeDeltaInSlices(request.delta.changes, request.delta.hash);
    return { ...target, ...data, digest: snapshotDigest(data.compressed) };
  }
  const worker = (checkpointWorker ??= new Worker(new URL('./checkpoint-worker.js', import.meta.url), {
    workerData: options.filename,
  }));
  return new Promise((resolve, reject) => {
    const onMessage = (reply: CheckpointReply) => {
      cleanup();
      if ('data' in reply) resolve(reply.data);
      else reject(new Error(reply.error));
    };
    const onError = (error: Error) => {
      cleanup();
      checkpointWorker = undefined;
      void worker.terminate();
      reject(error);
    };
    const onExit = (code: number) => onError(new Error(`checkpoint worker exited ${code}`));
    function cleanup() {
      worker.off('message', onMessage).off('error', onError).off('exit', onExit);
    }
    worker.once('message', onMessage).once('error', onError).once('exit', onExit);
    try {
      worker.postMessage(request);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function startCheckpoint(): Promise<void> | undefined {
  checkpointRequested = false;
  if (state.through === '0') return;
  const target = { generation, position: state.through };
  checkpointTask = encodeCheckpoint(target)
    .then((data) => {
      if (generation !== data.generation || BigInt(data.position) <= BigInt(checkpoint.position))
        return false;
      const installed = db
        .transaction(() => holdsWriteLease() && installCheckpoint(db, data, head()))
        .immediate();
      if (installed) checkpoint = checkpointMark(data.position, sqliteBase ? checkpoint.bytes : data.bytes);
      return installed;
    })
    .catch((error: unknown) => {
      if (generation !== target.generation) return false;
      process.emitWarning(
        `Could not create projection checkpoint: ${error instanceof Error ? error.message : String(error)}`,
        {
          code: 'CHECKPOINT_FAILED',
        },
      );
      return false;
    })
    .then((installed) => {
      checkpointTask = undefined;
      if (
        installed &&
        !checkpointRequested &&
        !options.explicitCheckpointInterval &&
        checkpoint.bytes >= LARGE_CHECKPOINT_BYTES &&
        checkpointWorker
      ) {
        // The next automatic snapshot is minutes away. Release the encoder
        // and its independent SQLite projection during this cooldown.
        void checkpointWorker.terminate();
        checkpointWorker = undefined;
      }
      if (installed || checkpointRequested) scheduleCheckpoint();
      tryInstallArchive();
    });
  return checkpointTask;
}

type WriteRequest = SqliteWorkerRequest<'commit'> | SqliteWorkerRequest<'appendJournal'>;

export type SqliteWorkerMethods = typeof commands & {
  commit(request: CommitRequest): CommitReceipt;
  appendJournal(request: JournalAppendRequest): CommitReceipt;
};
export type SqliteWorkerRequest<Method extends keyof SqliteWorkerMethods = keyof SqliteWorkerMethods> = {
  id: number;
  method: Method;
  args: Parameters<SqliteWorkerMethods[Method]>;
};
type WorkerResult =
  | { value: unknown; error?: never }
  | { error: { code: string; message: string }; value?: never };
export type SqliteWorkerReply = { id: number } & WorkerResult;

const pendingRequests: SqliteWorkerRequest[] = [];
let draining = false;
const maxWriteBatch = 64;
const concurrentWriteWindowMs = 3;

port.on('message', (request: SqliteWorkerRequest) => {
  pendingRequests.push(request);
  if (draining) return;
  draining = true;
  // Collect messages already arriving in this turn without a timer on single writes.
  setImmediate(() => void drainRequests());
});

function isWrite(request: SqliteWorkerRequest): request is WriteRequest {
  return request.method === 'commit' || request.method === 'appendJournal';
}

function failure(error: unknown): Extract<WorkerResult, { error: unknown }> {
  const sqliteCode = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return {
    error: {
      code:
        error instanceof RuntimeError
          ? error.code
          : /^SQLITE_BUSY(?:_|$)/.test(sqliteCode ?? '')
            ? 'STORAGE_BUSY'
            : 'STORAGE_UNAVAILABLE',
      message: error instanceof Error ? error.message : 'storage failed',
    },
  };
}

async function drainRequests() {
  while (pendingRequests.length) {
    const request = pendingRequests.shift()!;
    const { id } = request;
    if (
      archiveSwitch &&
      (isWrite(request) ||
        request.method === 'rebuild' ||
        request.method === 'sessionUpdate' ||
        request.method === 'backup' ||
        request.method === 'close' ||
        request.method === 'open')
    )
      await archiveSwitch;
    if (isWrite(request)) {
      // A queued second write signals contention. Give the rest of its burst a
      // bounded window when no read or maintenance operation is already waiting.
      if (
        pendingRequests.length < maxWriteBatch - 1 &&
        pendingRequests.length &&
        pendingRequests.every(isWrite)
      )
        await delay(concurrentWriteWindowMs);
      const batch = [request];
      while (batch.length < maxWriteBatch && pendingRequests[0] && isWrite(pendingRequests[0])) {
        batch.push(pendingRequests.shift() as WriteRequest);
      }
      commitBatch(batch);
      continue;
    }
    try {
      if (!Object.hasOwn(commands, request.method))
        throw new RuntimeError('UNSUPPORTED', 'unknown storage operation');
      // The sender correlates the method with its argument tuple before posting.
      const handler = commands[request.method as keyof typeof commands] as (
        ...received: SqliteWorkerRequest['args']
      ) => unknown;
      port.postMessage({ id, value: await handler(...request.args) } satisfies SqliteWorkerReply);
    } catch (error) {
      port.postMessage({ id, ...failure(error) } satisfies SqliteWorkerReply);
    }
  }
  draining = false;
  tryInstallArchive();
}
const commands = {
  ...createProjectionReaders(db, () => ({ state, generation }), displayTitle),
  open,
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
  snapshot: () => ({ generation, state: transferableProjection(state) }),
  sessionHistory: (command: Parameters<typeof readSessionHistory>[3]) =>
    readSessionHistory(db, state, generation, command),
  sessionList: (
    command: Parameters<typeof readSessionList>[3],
    sessionIds?: readonly string[],
    defaultModeRef?: string,
  ) => readSessionList(db, state, generation, command, sessionIds, library(), defaultModeRef),
  sessionUpdate(command: Extract<HostCommand, { type: 'session.update' }>) {
    const { sessionId, title, folder } = command;
    const session = state.sessions[sessionId];
    if (!session || !Object.hasOwn(state.sessions, sessionId))
      throw new RuntimeError('NOT_FOUND', 'Session not found');
    library(true);
    return db
      .transaction(() => {
        requireWriteLease();
        if (
          command.expectedTitle !== undefined &&
          (displayTitle(sessionId) ?? session.title) !== command.expectedTitle
        )
          throw new RuntimeError('TITLE_CHANGED', 'Session was renamed');
        const row = db
          .prepare(
            `INSERT INTO library.session_display(session_id,title,folder)
          VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET
            title=COALESCE(?,title), folder=COALESCE(?,folder)
          RETURNING title,folder`,
          )
          .get(sessionId, title ?? session.title, folder ?? 'active', title ?? null, folder ?? null)!;
        return { sessionId, title: String(row.title), folder: row.folder as SessionFolder };
      })
      .immediate();
  },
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
        event_type IN ('run.started','run.paused','run.resumed',${terminalEventParameters},'run.plugin.availability','run.completion_guard',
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
      for (const row of query.iterate(runId, BigInt(after ?? '0'))) {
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
      await backupHistory(db, stagedDatabase);
      const backup = openHistoryReader(stagedDatabase);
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
          stateDigest: stateDigest(projection),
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
  async close() {
    closingCheckpoints = true;
    await checkpointTask;
    await checkpointWorker?.terminate();
    checkpointWorker = undefined;
    if (
      checkpointRequested ||
      shouldCheckpoint() ||
      // The packed delta contains only writes since compaction. Saving a
      // short tail on clean shutdown avoids replaying it on every restart.
      (archiveContexts.has(db) && state.through !== checkpoint.position) ||
      BigInt(state.through) - BigInt(checkpoint.position) >= 256n
    )
      await startCheckpoint();
    await pendingQueryImage(db);
    db.pragma(isArchiveConnection(db) ? 'durable.wal_checkpoint(TRUNCATE)' : 'wal_checkpoint(TRUNCATE)');
    db.close();
    if (archiveProcess?.connected) {
      const child = archiveProcess;
      await new Promise<void>((resolve) => child.send('closed', () => resolve()));
    }
  },
};
async function enableWriteAheadLog(): Promise<void> {
  const deadline = performance.now() + DATABASE_BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.pragma(isArchiveConnection(db) ? 'durable.journal_mode=WAL' : 'journal_mode=WAL');
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!/^SQLITE_BUSY(?:_|$)/.test(code ?? '') || performance.now() >= deadline) throw error;
      await delay(25);
    }
  }
}

function persistedLeaseEpoch(): number {
  const query = isArchiveConnection(db)
    ? 'SELECT epoch FROM durable.saturn_archive_status WHERE id=1'
    : 'SELECT epoch FROM host_leases WHERE singleton=1';
  return Number(db.prepare(query).get()?.epoch ?? 0);
}

function holdsWriteLease(): boolean {
  return epoch > 0 && persistedLeaseEpoch() === epoch;
}

function requireWriteLease(requestEpoch = epoch): void {
  if (requestEpoch !== epoch || !holdsWriteLease()) throw new RuntimeError('STALE_HOST', 'stale host epoch');
}

async function open() {
  try {
    return await openDatabase();
  } catch (error) {
    // An offline compactor may have published after this connection was opened.
    // Retry a rejected cache exactly once using the authoritative archive.
    if (!hasQueryBase(db) && (isArchiveConnection(db) || !isPackedFile(db))) throw error;
    db.close();
    db = connectHistory(options.filename);
    resetReaders();
    return openDatabase();
  }
}
async function openDatabase() {
  db.pragma(`busy_timeout=${DATABASE_BUSY_TIMEOUT_MS}`);
  db.pragma(isArchiveConnection(db) && !hasQueryBase(db) ? 'foreign_keys=OFF' : 'foreign_keys=ON');
  const verifyingAt = performance.now();
  await verifyPreparedBase(db, verify);
  const verifyingMs = performance.now() - verifyingAt;
  db.pragma('page_size=4096');
  if (!hasQueryBase(db)) db.pragma('auto_vacuum=INCREMENTAL');
  await enableWriteAheadLog();
  // Reuse OS-backed pages for integrity scans and recovery reads. SQLite caps
  // the mapping at the database size and falls back to ordinary reads.
  if (!isArchiveConnection(db)) db.pragma('mmap_size=268435456');
  db.pragma('synchronous=FULL');
  const pageBytes = Number(db.prepare('PRAGMA page_size').get()!.page_size);
  db.pragma('wal_autocheckpoint=' + Math.max(1, Math.floor(WAL_CHECKPOINT_BYTES / pageBytes)));
  let rebuiltOnOpen = false;
  let archiveHydrationMs = 0;
  const integrity = db
    .transaction(() => {
      if (isArchiveConnection(db)) {
        const started = performance.now();
        hydrateArchive(db);
        archiveHydrationMs = Math.round(archiveConnectMs + verifyingMs + performance.now() - started);
      }
      if (
        initializeDatabaseSchema(db, () => {
          for (const { event } of readCompleteEventLog(db, eventPositionCodec.parse('0'), head(), true))
            causalIndex.record(event);
        })
      ) {
        insertProjectionGeneration(db, 1, 'active');
        db.prepare('INSERT INTO projection_meta VALUES(1,1)').run();
        persistProjection(db, state, 1);
        seedCheckpoint(db, 1, state.through);
      }
      const verified = verify(db, verifiedQueryImage(db));
      markQueryImageVerified(db);
      // Release pages touched by the integrity scan before decoding a large
      // checkpoint on small boards and memory-limited containers.
      if (!isArchiveConnection(db) && memoryBudget <= 1024 ** 3) db.pragma('mmap_size=33554432');

      const currentEpoch = persistedLeaseEpoch();
      if (options.resumeEpoch !== undefined) {
        const owner = db.prepare('SELECT owner_instance_id FROM host_leases WHERE singleton=1').get();
        if (currentEpoch !== options.resumeEpoch || owner?.owner_instance_id !== options.instanceId)
          throw new RuntimeError('STALE_HOST', 'storage worker could not resume the Host lease');
        epoch = currentEpoch;
      } else {
        epoch = currentEpoch + 1;
        db.prepare(
          'INSERT INTO host_leases VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET epoch=excluded.epoch,owner_instance_id=excluded.owner_instance_id,acquired_at=excluded.acquired_at',
        ).run(epoch, options.instanceId, new Date().toISOString());
      }
      const meta = db.prepare('SELECT active_generation FROM projection_meta WHERE singleton=1').get();
      generation = Number(meta?.active_generation ?? 0);
      try {
        if (!meta) throw new RuntimeError('REBUILD_REQUIRED', 'missing projection metadata');
        state = loadState(generation);
      } catch (error) {
        if (!(error instanceof RuntimeError) || error.code !== 'REBUILD_REQUIRED') throw error;
        rebuildProjection();
        rebuiltOnOpen = true;
      }
      if (state.through !== head())
        throw new RuntimeError('REBUILD_REQUIRED', 'projection head differs from EventLog');
      return verified;
    })
    .immediate();
  db.pragma('foreign_keys=ON');
  reclaimFreePages();
  if (
    options.autoCompact &&
    isArchiveConnection(db) &&
    (db.prepare('SELECT 1 FROM durable.saturn_retired_objects LIMIT 1').get() ||
      Number(db.prepare('PRAGMA durable.freelist_count').get()?.freelist_count) > 1024)
  ) {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./reclaim-process.js', import.meta.url)), options.filename],
      { stdio: 'ignore', detached: true, windowsHide: true },
    );
    child.on('error', (error) => process.emitWarning(error.message, { code: 'HISTORY_COMPACTION' }));
    child.unref();
  }
  if (rebuiltOnOpen) scheduleCheckpoint(true);
  scheduleArchive();
  db.pragma(`busy_timeout=${REQUEST_BUSY_TIMEOUT_MS}`);
  return {
    epoch,
    generation,
    startupTimings: { ...startupTimings, archiveHydrationMs, queryImageHit: usedQueryImage(db) },
    ...integrity,
  };
}

function reclaimFreePages(): void {
  // Startup can rebuild under an outer transaction; reclaim after it commits.
  if (db.inTransaction || isArchiveConnection(db)) return;
  try {
    if (db.prepare('PRAGMA auto_vacuum').get()!.auto_vacuum === 0) {
      // Existing WAL databases need a one-time rewrite to add auto-vacuum metadata.
      db.pragma('auto_vacuum=INCREMENTAL');
      db.exec('VACUUM');
    } else {
      // Bound page relocation during startup. Free pages remain available
      // for reuse without moving an entire large checkpoint on every open.
      db.exec('PRAGMA incremental_vacuum(256)');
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

const causalIndex = new CausalIndex(
  journalStatement,
  () => archiveContexts.get(db)?.indexedAfter,
  () => columnArchives.has(db),
);

function commitBatch(batch: readonly WriteRequest[]): void {
  let next = state;
  const staged: ReturnType<typeof stageCommit>[] = [];
  let results: WorkerResult[];
  try {
    results = db
      .transaction(() => {
        const multiple = batch.length > 1;
        // Once the SQL transaction has staged a write, its causal facts are newer
        // than the committed cache. Query the transaction directly until publish.
        const stage = (request: WriteRequest) => stageCommit(request, next, next === state);
        // better-sqlite3 implements nested transactions as SAVEPOINTs.
        const write = multiple ? db.transaction(stage) : stage;
        const results = batch.map((request) => {
          try {
            const change = write(request);
            next = change.state;
            staged.push(change);
            return { value: change.receipt };
          } catch (error) {
            if (!multiple || !db.inTransaction) throw error;
            return failure(error);
          }
        });
        if (isArchiveConnection(db)) {
          const events = staged.flatMap((change) =>
            change.receipt.deduplicated ? [] : change.receipt.events,
          );
          if (events.length) updatePackedPreview(db, next, generation, events);
        }
        return results;
      })
      .immediate();
  } catch (error) {
    for (const { id } of batch) port.postMessage({ id, ...failure(error) } satisfies SqliteWorkerReply);
    return;
  }
  state = next;
  for (const change of staged) {
    change.payloads.publish();
    causalIndex.publish(change.causes);
  }
  for (const [index, { id }] of batch.entries()) {
    port.postMessage({ id, ...results[index]! } satisfies SqliteWorkerReply);
  }
  if (staged.some(({ receipt }) => !receipt.deduplicated)) scheduleCheckpoint();
  if (
    options.autoCompact &&
    staged.some(({ receipt }) =>
      receipt.events.some((event) => terminalRunEventTypes.some((type) => type === event.type)),
    )
  )
    scheduleArchive();
}

function stageCommit(source: WriteRequest, previousState: ProjectionState, useCausalCache: boolean) {
  const direct = source.method === 'commit' ? decodeCommit(source.args[0]) : undefined;
  const journal = source.method === 'appendJournal' ? source.args[0] : undefined;
  const input = journal ?? direct!;
  const payloads = createProjectionPayloadWriter(db);
  const causes: NonNullable<ReturnType<CausalIndex['record']>>[] = [];
  const previous = journalStatement('SELECT command_hash FROM command_receipts WHERE command_id=?').get(
    input.commandId,
  );
  if (previous) {
    if (previous.command_hash !== input.commandHash)
      throw new RuntimeError('IDEMPOTENCY_CONFLICT', 'command ID already has another hash');
    return { state: previousState, receipt: receipt(input.commandId, true), payloads, causes };
  }
  let intents = input.events;
  if (journal?.turnId !== undefined) {
    const turnId = journal.turnId;
    let ordinal = nextStepOrdinal(turnId);
    intents = intents.map((event) => {
      if (event.type !== 'step.started') return event;
      const step = event.payload.step;
      if (step.turnId !== turnId)
        throw new RuntimeError('INVALID_COMMAND', 'Step ordinal allocation Turn does not match the intent');
      return { ...event, payload: { step: { ...step, ordinal: ordinal++ } } };
    });
  }
  requireWriteLease(input.hostEpoch);
  if (
    intents.some((event) => event.type === 'tool.call.started' && event.payload.attempt.hostEpoch !== epoch)
  )
    throw new RuntimeError('STALE_HOST', 'tool attempt epoch differs from owning Host');
  // A journal append takes its snapshot under the same immediate write transaction.
  // This includes the Run stream for every AgentSession event that carries a Run ID.
  const expected = (
    journal ? readStreamHeads([...streamsRequiredForCommit(intents).values()]) : [...direct!.expected]
  ).sort((a, b) => streamKey(a.stream).localeCompare(streamKey(b.stream)));
  for (const item of expected) {
    const current = journal
      ? (previousState.streams[streamKey(item.stream)] ?? 0)
      : readStreamHead(item.stream);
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
  const causal = journal
    ? causalIndex.resolve(intents, input.commandId, position, useCausalCache)
    : undefined;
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
    : direct!;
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
    if (fact) causes.push(fact);
    events.push(event);
    eventIds.add(event.id);
  }
  let next: ProjectionState;
  try {
    const projected = projectBatchWithChanges(previousState, events, canonicalDigest);
    next = projected.state;
    persistProjection(db, next, generation, projected.changes, payloads);
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError('PROJECTION_FAILED', error instanceof Error ? error.message : 'projector failed');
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
    state: next,
    receipt: {
      commandId: request.commandId,
      events,
      lastPosition: events.at(-1)!.position,
      deduplicated: false,
    },
    payloads,
    causes,
  };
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
    encodeEventPayload(db, e),
  );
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
function loadState(g: number): ProjectionState {
  const start = performance.now();
  const eventHead = head();
  const {
    state: snapshot,
    bytes,
    base,
  } = writableCheckpoint(db, g, eventHead, { filename: options.filename, statement: journalStatement });
  const recoveredCheckpoint = checkpointMark(snapshot.through, bytes);
  const replayStart = performance.now();
  const replayed = replayTail(db, snapshot, eventHead, undefined, Boolean(base));
  sqliteBase = base;
  checkpoint = recoveredCheckpoint;
  startupTimings = {
    checkpointMs: Math.round(replayStart - start),
    replayMs: Math.round(performance.now() - replayStart),
  };
  return replayed;
}
function rebuild(through?: EventPosition) {
  rebuildProjection(through);
  scheduleCheckpoint(true);
  return { generation, through: state.through, digest: stateDigest(state) };
}

function rebuildProjection(through?: EventPosition) {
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
      const replayed = replayTail(db, initialProjection(), eventHead, (event) => causalIndex.record(event));
      insertProjectionGeneration(db, target, 'building');
      persistProjection(db, replayed, target);
      seedCheckpoint(db, target, eventHead);
      db.exec(`DELETE FROM event_streams;
      INSERT INTO event_streams SELECT scope_kind,stream_id,MAX(stream_seq) FROM events GROUP BY scope_kind,stream_id;
      DELETE FROM command_receipts;
      INSERT INTO command_receipts SELECT command_id,MIN(command_hash),COUNT(*),MIN(position),MAX(position) FROM events_decoded GROUP BY command_id;`);
      db.prepare("UPDATE projection_generations SET status='retired' WHERE status='active'").run();
      db.prepare("UPDATE projection_generations SET status='active' WHERE generation=?").run(target);
      db.prepare(
        'INSERT INTO projection_meta VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET active_generation=excluded.active_generation',
      ).run(target);
      db.exec(deleteRetiredCheckpoints);
      return { target, replayed };
    })
    .immediate();
  generation = rebuilt.target;
  state = rebuilt.replayed;
  sqliteBase = undefined;
  checkpoint = checkpointMark('0' as EventPosition, 0);
  causalIndex.clearCache();
  reclaimFreePages();
}
function verify(database: Database, reuseCheckedImage = false) {
  const sqliteVersion = String(database.prepare('SELECT sqlite_version() value').get()!.value);
  const [major, minor, patch] = sqliteVersion.split('.').map(Number);
  if (major! < 3 || (major === 3 && (minor! < 51 || (minor === 51 && patch! < 3))))
    throw new RuntimeError('UNSUPPORTED_SQLITE', 'SQLite 3.51.3 or newer required');
  // Explicit verification and backups always scan all tables. At startup a
  // verified base with SQL-enforced changes only needs the durable store and
  // fresh lease checked. Deferred FK failures roll back the opening transaction.
  const quickCheck = String(
    database.prepare(reuseCheckedImage ? 'PRAGMA main.quick_check(host_leases)' : 'PRAGMA quick_check').get()!
      .quick_check,
  );
  if (
    quickCheck !== 'ok' ||
    (reuseCheckedImage
      ? database.prepare('PRAGMA durable.quick_check').get()?.quick_check !== 'ok'
      : database.prepare('PRAGMA foreign_key_check').all().length)
  )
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
