import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeError, eventPositionCodec } from '@saturn-universe/core';
import type {
  AdmissionSnapshot,
  CommitRequest,
  CommitReceipt,
  EventPosition,
  EventReader,
  ExpectedStream,
  RuntimeCommit,
  StreamRef,
  RuntimeEvent,
  RunId,
  ApprovalId,
  AgentSessionId,
  SessionDetails,
  SessionId,
  SessionHistoryMessage,
  SessionHistoryPage,
  SessionListItem,
  SessionUsageSummary,
  ContextStateReader,
  SurfaceReader,
  RuntimeStateReader,
  ToolExecutionReader,
  ToolExecutionQuery,
  ToolCallId,
  JournalWriter,
  JournalAppendRequest,
  EventId,
  TurnId,
  ExecutionEnvironmentReader,
  RuntimeCommand,
  HostCommand,
} from '@saturn-universe/core';
import type { ArtifactStore } from '@saturn-universe/core';
import type { ProjectionState } from '@saturn-universe/projections';
import { LocalArtifactStore } from './artifacts.js';
import type { RunDetails, readRunDependencies, readSessionExport } from './queries.js';
import type {
  SqliteWorkerMethods,
  SqliteWorkerOptions,
  SqliteWorkerReply,
  SqliteWorkerRequest,
} from './worker.js';

type WorkerResult<Method extends keyof SqliteWorkerMethods> = Awaited<
  ReturnType<SqliteWorkerMethods[Method]>
>;

export interface SqliteStore extends RuntimeCommit, EventReader, JournalWriter {
  readonly epoch: number;
  readonly failure: RuntimeError | undefined;
  readonly startupTimings: {
    readonly checkpointMs: number;
    readonly replayMs: number;
    readonly archiveHydrationMs?: number;
    readonly queryImageHit?: boolean;
  };
  snapshot(): Promise<{
    generation: number;
    state: ProjectionState;
  }>;
  receipt(commandId: string, commandHash?: string): Promise<CommitReceipt | null>;
  admission(command: RuntimeCommand): Promise<AdmissionSnapshot>;
  environmentReader: ExecutionEnvironmentReader;
  runDetails(runId: RunId): Promise<RunDetails>;
  progressState(runId: RunId, memberRevision?: number): Promise<WorkerResult<'progressState'>>;
  pendingApprovals(runId: RunId): Promise<readonly import('@saturn-universe/core').ToolExecution[]>;
  sessionDetails(sessionId: SessionId): Promise<SessionDetails>;
  sessionUpdate(
    command: Extract<HostCommand, { type: 'session.update' }>,
  ): Promise<WorkerResult<'sessionUpdate'>>;
  sessionModeState(sessionId: SessionId): Promise<WorkerResult<'sessionModeState'>>;
  sessionUsage(sessionId: SessionId): Promise<SessionUsageSummary>;
  sessionHistory(
    command: Extract<HostCommand, { type: 'session.history' | 'session.history.message' }>,
  ): Promise<SessionHistoryPage | SessionHistoryMessage>;
  sessionList(
    command: Extract<HostCommand, { type: 'session.list' }>,
    sessionIds?: readonly string[],
  ): Promise<readonly SessionListItem[]>;
  runSessionId(runId: RunId): Promise<SessionId | undefined>;
  agentSessionOwner(agentSessionId: AgentSessionId): Promise<WorkerResult<'agentSessionOwner'>>;
  approvalResolution(runId: RunId, approvalId: ApprovalId): Promise<WorkerResult<'approvalResolution'>>;
  sessionExport(
    command: Extract<HostCommand, { type: 'session.export' }>,
  ): Promise<ReturnType<typeof readSessionExport>>;
  workspaceRoots(): Promise<readonly string[]>;
  checkpointIdleWal(): Promise<WorkerResult<'checkpointIdleWal'>>;
  recoverableRuns(): Promise<readonly RunId[]>;
  runDependencies(inFlight: readonly RunId[]): Promise<ReturnType<typeof readRunDependencies>>;
  hasNumericReview(runId: RunId): Promise<boolean>;
  readRunTimeline(
    runId: RunId,
    after: EventPosition,
    through: EventPosition,
    limit: number,
  ): Promise<readonly RuntimeEvent[]>;
  readRunPage(
    runId: RunId,
    after: EventPosition,
    through: EventPosition,
    limit: number,
  ): Promise<readonly RuntimeEvent[]>;
  streamHeads(streams: readonly StreamRef[]): Promise<readonly ExpectedStream[]>;
  nextStepOrdinal(turnId: TurnId): Promise<number>;
  readForRuns(
    runIds: readonly RunId[],
    eventIds: readonly EventId[],
    after?: EventPosition,
  ): Promise<readonly RuntimeEvent[]>;
  surfaceReader: SurfaceReader;
  contextReader: ContextStateReader;
  stateReader: RuntimeStateReader;
  toolReader: ToolExecutionReader & {
    readMany(ids: readonly ToolCallId[]): Promise<WorkerResult<'callsById'>>;
    resultIndex(
      agentSessionId: AgentSessionId,
      beforeSeq: number,
      beforePart: number,
    ): Promise<WorkerResult<'resultIndex'>>;
    settled(runId: RunId, query: ToolExecutionQuery): Promise<WorkerResult<'settledToolExecutions'>>;
  };
  artifactStore: ArtifactStore;
  verify(): Promise<{
    sqliteVersion: string;
    quickCheck: string;
  }>;
  rebuild(through?: EventPosition): Promise<{
    generation: number;
    through: EventPosition;
    digest: string;
  }>;
  backup(destination: string): Promise<{
    through: EventPosition;
    manifestPath: string;
  }>;
  subscribe(listener: (cursor: EventPosition) => void): () => void;
  close(): Promise<void>;
}
type StartupPreview = import('./history-archive.js').StartupPreview;
export interface SqliteStoreOptions {
  startupPreview?: { rootUri: string; send: (pages: StartupPreview[]) => void };
  filename: string;
  instanceId: string;
  maxQueue?: number;
  artifactRoot?: string;
  checkpointInterval?: number;
  autoCompact?: boolean;
  stallTimeoutMs?: number;
  onFailure?: (error: RuntimeError) => void;
}

export interface SqliteWorkerStore extends SqliteStore {
  backupCoverage(through: EventPosition): Promise<WorkerResult<'backupCoverage'>>;
}

export async function openSqliteWorkerStore(options: SqliteStoreOptions): Promise<SqliteWorkerStore> {
  const artifactRoot = options.artifactRoot ?? path.join(path.dirname(options.filename), 'artifacts');
  const checkpointInterval = options.checkpointInterval ?? 2048;
  if (!Number.isSafeInteger(checkpointInterval) || checkpointInterval < 1)
    throw new RuntimeError('INVALID_CONFIG', 'checkpointInterval must be a positive integer');
  const artifactStore = new LocalArtifactStore(artifactRoot);
  type Pending = {
    request: SqliteWorkerRequest;
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
    replayed?: true;
  };
  const pending = new Map<number, Pending>();
  const listeners = new Set<(cursor: EventPosition) => void>();
  const busyDelays = [25, 50, 100, 200, 400];
  const stallTimeoutMs = options.stallTimeoutMs;
  let nextId = 0;
  let epoch: number | undefined;
  let worker: Worker;
  let closed = false;
  let closing: Promise<void> | undefined;
  let failure: RuntimeError | undefined;
  let recovering: Promise<void> | undefined;
  let replacementUnproven = false;
  let awaitingRecovery = 0;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let probeId: number | undefined;
  function watchProgress() {
    clearInterval(stallTimer);
    stallTimer = undefined;
    probeId = undefined;
    if (epoch === undefined || stallTimeoutMs === undefined || !pending.size || recovering) return;
    const interval = Math.max(1, Math.min(1000, Math.ceil(stallTimeoutMs / 2)));
    const probeGraceMs = Math.min(5000, stallTimeoutMs);
    let lastCheck = Date.now();
    let deadline = lastCheck + stallTimeoutMs;
    let probing = false;
    stallTimer = setInterval(() => {
      const now = Date.now();
      // A suspended Host may wake before its queued worker messages are delivered.
      if (now < lastCheck || now - lastCheck > 2 * interval)
        deadline = now + (probing ? probeGraceMs : stallTimeoutMs);
      lastCheck = now;
      if (now < deadline) return;
      if (!probing) {
        probing = true;
        deadline = now + probeGraceMs;
        try {
          // Queued behind the admitted work, so a live thread can deliver any missing replies first.
          probeId = ++nextId;
          worker.postMessage({ id: probeId, method: 'head', args: [] } satisfies SqliteWorkerRequest);
        } catch (error) {
          recover(worker, 'storage worker probe could not be sent', error);
        }
        return;
      }
      recover(worker, 'storage worker stopped responding');
    }, interval).unref();
  }
  function fail(message: string, cause?: unknown): RuntimeError {
    if (!failure) {
      failure = new RuntimeError('STORAGE_UNAVAILABLE', message);
      if (cause !== undefined) failure.cause = cause;
      for (const entry of pending.values()) entry.reject(failure);
      pending.clear();
      watchProgress();
      if (epoch !== undefined && !closing) {
        try {
          options.onFailure?.(failure);
        } catch {
          // Retain the original storage failure even if the Host's failure observer throws.
        }
      }
    }
    return failure;
  }
  function openThread(resumeEpoch?: number): Worker {
    const thread = new Worker(new URL('./worker.js', import.meta.url), {
      workerData: {
        filename: options.filename,
        instanceId: options.instanceId,
        artifactRoot,
        checkpointInterval,
        autoCompact: options.autoCompact ?? false,
        ...(options.startupPreview && resumeEpoch === undefined
          ? { previewRoot: options.startupPreview.rootUri }
          : {}),
        explicitCheckpointInterval: options.checkpointInterval !== undefined,
        ...(resumeEpoch !== undefined ? { resumeEpoch } : {}),
      } satisfies SqliteWorkerOptions,
    });
    thread.on('message', (message: SqliteWorkerReply | { startupPreview: StartupPreview[] }) => {
      if (thread !== worker) return;
      if ('startupPreview' in message) {
        try {
          options.startupPreview?.send(message.startupPreview);
        } catch {
          /* optional display only */
        }
        return;
      }
      const { id, value, error } = message;
      if (id === probeId) {
        // The FIFO probe confirms the worker drained earlier requests. Replay only the missing replies.
        const interrupted = [...pending.values()].filter(({ request }) => request.id < id);
        for (const entry of interrupted) pending.delete(entry.request.id);
        for (const entry of interrupted) {
          if (!entry.replayed && canReplay(entry.request.method)) send({ ...entry, replayed: true });
          else entry.reject(new RuntimeError('STORAGE_UNAVAILABLE', 'storage reply was lost'));
        }
        watchProgress();
        if (!error && typeof value === 'string') notifyCursor(value as EventPosition);
        return;
      }
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (!recovering) replacementUnproven = false;
      watchProgress();
      if (error) entry.reject(new RuntimeError(error.code, error.message));
      else entry.resolve(value);
    });
    thread.on('error', (cause) => recover(thread, cause.message, cause));
    thread.on('exit', (code) => recover(thread, `storage worker exited ${code}`));
    return thread;
  }

  function canReplay(method: keyof SqliteWorkerMethods): boolean {
    // Reads and the original receipt-bearing mutations are safe. Filesystem maintenance must reenter explicitly.
    return (
      method !== 'open' &&
      method !== 'close' &&
      method !== 'backup' &&
      method !== 'rebuild' &&
      method !== 'checkpointIdleWal'
    );
  }

  function recover(thread: Worker, message: string, cause?: unknown) {
    if (thread !== worker || closed || failure) return;
    if (recovering) {
      // The replacement failed while opening. The original thread's exit belongs to the recovery already in progress.
      for (const entry of pending.values()) {
        if (entry.request.method === 'open' || entry.request.method === 'head')
          entry.reject(new RuntimeError('STORAGE_UNAVAILABLE', message));
      }
      return;
    }
    if (
      epoch === undefined ||
      stallTimeoutMs === undefined ||
      closing ||
      replacementUnproven ||
      [...pending.values()].some((entry) => entry.replayed)
    ) {
      fail(message, cause);
      void thread.terminate().catch(() => undefined);
      return;
    }
    const interrupted = [...pending.values()];
    pending.clear();
    clearInterval(stallTimer);
    stallTimer = undefined;
    probeId = undefined;
    const resumeEpoch = epoch;
    const restore = Promise.resolve().then(async () => {
      try {
        await within(thread.terminate(), 5000, 'storage worker did not exit');
        worker = openThread(resumeEpoch);
        replacementUnproven = true;
        const replacement = await within(post('open'), 30_000, 'replacement storage worker did not open');
        if (replacement.epoch !== resumeEpoch)
          throw new RuntimeError('STALE_HOST', 'replacement storage worker changed the Host lease');
        const cursor = await within(post('head'), 5000, 'replacement storage worker did not reply');
        notifyCursor(cursor);
        for (const entry of interrupted) {
          if (canReplay(entry.request.method)) send({ ...entry, replayed: true });
          else entry.reject(new RuntimeError('STORAGE_UNAVAILABLE', message));
        }
      } catch (error) {
        const unavailable = fail(message, error);
        for (const entry of interrupted) entry.reject(unavailable);
        void worker.terminate().catch(() => undefined);
      } finally {
        recovering = undefined;
        watchProgress();
      }
    });
    recovering = restore;
  }

  function send(entry: Pending) {
    const { id } = entry.request;
    pending.set(id, entry);
    if (pending.size === 1) watchProgress();
    try {
      worker.postMessage(entry.request);
    } catch (error) {
      pending.delete(id);
      if (!pending.size) watchProgress();
      entry.reject(error);
    }
  }

  function post<Method extends keyof SqliteWorkerMethods>(
    method: Method,
    ...args: Parameters<SqliteWorkerMethods[Method]>
  ): Promise<WorkerResult<Method>> {
    const id = ++nextId;
    return new Promise<WorkerResult<Method>>((resolve, reject) => {
      send({
        request: { id, method, args },
        resolve: (value) => resolve(value as WorkerResult<Method>),
        reject,
      });
    });
  }

  async function call<Method extends keyof SqliteWorkerMethods>(
    method: Method,
    ...args: Parameters<SqliteWorkerMethods[Method]>
  ): Promise<WorkerResult<Method>> {
    const maxQueue = options.maxQueue ?? 1024;
    for (let attempt = 0; ; attempt++) {
      if (closed || (closing && method !== 'close'))
        throw new RuntimeError('STORAGE_UNAVAILABLE', 'store is closed');
      if (recovering) {
        if (awaitingRecovery >= maxQueue && method !== 'close')
          throw new RuntimeError('STORAGE_BUSY', 'storage queue full');
        awaitingRecovery++;
        try {
          await recovering;
        } finally {
          awaitingRecovery--;
        }
      }
      if (failure) throw failure;
      if (closed || (closing && method !== 'close'))
        throw new RuntimeError('STORAGE_UNAVAILABLE', 'store is closed');
      if (method !== 'close' && pending.size >= maxQueue)
        throw new RuntimeError('STORAGE_BUSY', 'storage queue full');
      try {
        return await post(method, ...args);
      } catch (error) {
        const backoff = busyDelays[attempt];
        if (
          backoff === undefined ||
          !canReplay(method) ||
          !(error instanceof RuntimeError) ||
          error.code !== 'STORAGE_BUSY'
        )
          throw error;
        await delay(backoff);
      }
    }
  }
  worker = openThread();
  let opened: WorkerResult<'open'>;
  try {
    opened = await post('open');
    epoch = opened.epoch;
  } catch (error) {
    closed = true;
    await worker.terminate();
    throw error;
  }
  const surfaceReader: SurfaceReader = { read: (id) => call('surface', id) };
  const toolReader: SqliteStore['toolReader'] = {
    read: (id) => call('call', id),
    readMany: (ids) => call('callsById', ids),
    resultIndex: (id, seq, part) => call('resultIndex', id, seq, part),
    settled: (id, query) => call('settledToolExecutions', id, query),
    pending: (id) => call('pending', id),
    approval: (id) => call('approval', id),
  };
  const stateReader: RuntimeStateReader = {
    run: (id) => call('run', id),
    resumePreference: (id, turnId) => call('resumePreference', id, turnId),
    team: (id) => call('team', id),
    searches: (id) => call('searches', id),
    turn: (id) => call('turn', id),
    turns: (id) => call('turns', id),
    ownedAgentSessions: (id) => call('ownedAgentSessions', id),
    turnResult: (id) => call('turnResult', id),
    steps: (id) => call('steps', id),
    modelAttempts: (id) => call('modelAttempts', id),
    pendingTools: toolReader.pending,
  };
  const notifyCommit = async (pending: Promise<CommitReceipt>) => {
    const result = await pending;
    if (!result.deduplicated) notifyCursor(result.lastPosition);
    return result;
  };
  function notifyCursor(cursor: EventPosition) {
    for (const listener of listeners) {
      try {
        listener(cursor);
      } catch {
        /* Consumers recover from the durable cursor. */
      }
    }
  }
  return {
    epoch: opened.epoch,
    get failure() {
      return failure;
    },
    startupTimings: opened.startupTimings,
    commit: (request: CommitRequest) => notifyCommit(call('commit', request)),
    appendJournal: (request: JournalAppendRequest) => notifyCommit(call('appendJournal', request)),
    snapshot: () => call('snapshot'),
    admission: (command) => call('admission', command),
    environmentReader: { load: (id, agentSessionId) => call('environment', id, agentSessionId) },
    runDetails: (id) => call('runDetails', id),
    progressState: (id, memberRevision) => call('progressState', id, memberRevision),
    pendingApprovals: (id) => call('pendingApprovals', id),
    sessionDetails: (id) => call('sessionDetails', id),
    sessionUpdate: (command) => call('sessionUpdate', command),
    sessionModeState: (id) => call('sessionModeState', id),
    sessionUsage: (id) => call('sessionUsage', id),
    sessionHistory: (command) => call('sessionHistory', command),
    sessionList: (command, sessionIds) => call('sessionList', command, sessionIds),
    runSessionId: (runId) => call('runSessionId', runId),
    agentSessionOwner: (id) => call('agentSessionOwner', id),
    approvalResolution: (runId, approvalId) => call('approvalResolution', runId, approvalId),
    sessionExport: (command) => call('sessionExport', command),
    workspaceRoots: () => call('workspaceRoots'),
    checkpointIdleWal: () => call('checkpointIdleWal'),
    recoverableRuns: () => call('recoverableRuns'),
    runDependencies: (inFlight) => call('runDependencies', inFlight),
    hasNumericReview: (runId) => call('hasNumericReview', runId),
    readRunTimeline: (runId, after, through, limit) => call('readRunTimeline', runId, after, through, limit),
    nextStepOrdinal: (turnId) => call('nextStepOrdinal', turnId),
    readForRuns: (runIds, eventIds, after) => call('readForRuns', runIds, eventIds, after),
    streamHeads: (streams) => call('streamHeads', streams),
    receipt: (id, hash) => call('receipt', id, hash),
    head: () => call('head'),
    readStream: (stream: StreamRef, afterSeq: number, limit: number) => {
      validatePage(afterSeq, limit);
      return call('readStream', stream, afterSeq, limit);
    },
    readGlobal: (after, through, limit) => {
      validatePage(0, limit);
      return call('readGlobal', eventPositionCodec.parse(after), eventPositionCodec.parse(through), limit);
    },
    readRunPage: (runId, after, through, limit) => {
      validatePage(0, limit);
      return call(
        'readRunPage',
        runId,
        eventPositionCodec.parse(after),
        eventPositionCodec.parse(through),
        limit,
      );
    },
    surfaceReader,
    stateReader,
    toolReader,
    artifactStore,
    contextReader: {
      read: (agentSessionId, runId) => call('context', agentSessionId, runId),
    },
    verify: () => call('verify'),
    rebuild: (through) => call('rebuild', through),
    backup: (destination) => call('backup', destination),
    backupCoverage: (through) => call('backupCoverage', through),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      if (closing) return closing;
      if (closed) return Promise.resolve();
      closing = (async () => {
        try {
          await call('close');
        } finally {
          closed = true;
          try {
            await worker.terminate();
          } finally {
            closing = undefined;
          }
        }
      })();
      return closing;
    },
  };
}

async function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function validatePage(after: number, limit: number): void {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
    throw new RuntimeError('INVALID_QUERY', 'invalid query cursor/limit');
}
