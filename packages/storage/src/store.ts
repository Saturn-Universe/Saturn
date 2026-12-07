import { Worker } from 'node:worker_threads';
import path from 'node:path';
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
  readonly startupTimings: { readonly checkpointMs: number; readonly replayMs: number };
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
export interface SqliteStoreOptions {
  filename: string;
  instanceId: string;
  maxQueue?: number;
  artifactRoot?: string;
  checkpointInterval?: number;
  autoCompact?: boolean;
  stallTimeoutMs?: number;
}

export interface SqliteWorkerStore extends SqliteStore {
  backupCoverage(through: EventPosition): Promise<WorkerResult<'backupCoverage'>>;
}

export async function openSqliteWorkerStore(options: SqliteStoreOptions): Promise<SqliteWorkerStore> {
  const artifactRoot = options.artifactRoot ?? path.join(path.dirname(options.filename), 'artifacts');
  const checkpointInterval = options.checkpointInterval ?? 2048;
  if (!Number.isSafeInteger(checkpointInterval) || checkpointInterval < 1)
    throw new RuntimeError('INVALID_CONFIG', 'checkpointInterval must be a positive integer');
  const worker = new Worker(new URL('./worker.js', import.meta.url), {
    workerData: {
      filename: options.filename,
      instanceId: options.instanceId,
      artifactRoot,
      checkpointInterval,
      autoCompact: options.autoCompact ?? false,
      explicitCheckpointInterval: options.checkpointInterval !== undefined,
    } satisfies SqliteWorkerOptions,
  });
  const artifactStore = new LocalArtifactStore(artifactRoot);
  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  const listeners = new Set<(cursor: EventPosition) => void>();
  let nextId = 0;
  let closed = false;
  let closing: Promise<void> | undefined;
  let failure: RuntimeError | undefined;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const stallTimeoutMs = options.stallTimeoutMs;
  function watchProgress() {
    clearInterval(stallTimer);
    stallTimer = undefined;
    if (stallTimeoutMs === undefined || !pending.size) return;
    const interval = Math.max(1, Math.min(1000, Math.ceil(stallTimeoutMs / 2)));
    let lastCheck = Date.now();
    let deadline = lastCheck + stallTimeoutMs;
    stallTimer = setInterval(() => {
      const now = Date.now();
      // If the Host itself was suspended, give the worker time to deliver queued replies on wake.
      if (now < lastCheck || now - lastCheck > 2 * interval) deadline = now + stallTimeoutMs;
      lastCheck = now;
      if (now < deadline) return;
      fail('storage worker stopped responding');
      void worker.terminate().catch(() => undefined);
    }, interval).unref();
  }
  worker.on('message', ({ id, value, error }: SqliteWorkerReply) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    watchProgress();
    if (error) request.reject(new RuntimeError(error.code, error.message));
    else request.resolve(value);
  });
  const fail = (message: string, cause?: Error) => {
    if (closed || failure) return;
    const error = new RuntimeError('STORAGE_UNAVAILABLE', message);
    if (cause) error.cause = cause;
    failure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    watchProgress();
  };
  worker.on('error', (cause) => fail(cause.message, cause));
  worker.on('exit', (code) => fail(`storage worker exited ${code}`));
  function call<Method extends keyof SqliteWorkerMethods>(
    method: Method,
    ...args: Parameters<SqliteWorkerMethods[Method]>
  ): Promise<WorkerResult<Method>> {
    if (failure) return Promise.reject(failure);
    if (closed || (closing && method !== 'close'))
      return Promise.reject(new RuntimeError('STORAGE_UNAVAILABLE', 'store is closed'));
    // Closing is queued behind admitted work even when the application queue is full.
    if (method !== 'close' && pending.size >= (options.maxQueue ?? 1024))
      return Promise.reject(new RuntimeError('STORAGE_BUSY', 'storage queue full'));
    const id = ++nextId;
    return new Promise<WorkerResult<Method>>((resolve, reject) => {
      pending.set(id, { resolve: (value) => resolve(value as WorkerResult<Method>), reject });
      if (method !== 'open' && pending.size === 1) watchProgress();
      try {
        worker.postMessage({ id, method, args } satisfies SqliteWorkerRequest<Method>);
      } catch (error) {
        pending.delete(id);
        if (!pending.size) watchProgress();
        reject(error);
      }
    });
  }
  let opened: WorkerResult<'open'>;
  try {
    opened = await call('open');
  } catch (error) {
    closed = true;
    await worker.terminate();
    throw error;
  }
  const surfaceReader: SurfaceReader = { read: (id) => call('surface', id) };
  const toolReader: SqliteStore['toolReader'] = {
    read: (id) => call('call', id),
    readMany: (ids) => call('callsById', ids),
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
    if (!result.deduplicated)
      for (const listener of listeners) {
        try {
          listener(result.lastPosition);
        } catch {
          /* Consumers recover from the durable cursor. */
        }
      }
    return result;
  };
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
    sessionModeState: (id) => call('sessionModeState', id),
    sessionUsage: (id) => call('sessionUsage', id),
    sessionHistory: (command) => call('sessionHistory', command),
    sessionList: (command, sessionIds) => call('sessionList', command, sessionIds),
    runSessionId: (runId) => call('runSessionId', runId),
    agentSessionOwner: (id) => call('agentSessionOwner', id),
    approvalResolution: (runId, approvalId) => call('approvalResolution', runId, approvalId),
    sessionExport: (command) => call('sessionExport', command),
    workspaceRoots: () => call('workspaceRoots'),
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
function validatePage(after: number, limit: number): void {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
    throw new RuntimeError('INVALID_QUERY', 'invalid query cursor/limit');
}
