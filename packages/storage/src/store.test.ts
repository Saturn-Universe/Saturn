import { openSync, closeSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { canonicalJson, MAX_SESSION_HISTORY_PAGE_SIZE } from '@saturn-universe/core';
import type {
  AgentId,
  AgentSessionId,
  CommitRequest,
  EventIntent,
  CommandId,
  MessageId,
  JsonValue,
  RunConfig,
  RunId,
  SessionId,
  StepId,
  ToolCallId,
  TurnId,
  WorkspaceId,
  EventId,
  EventPosition,
} from '@saturn-universe/core';
import {
  compactSqliteHistory,
  exportSqliteHistory,
  openSqliteStore,
  restoreSqliteBackup,
} from '../dist/index.js';
import { writeFixtureBackupManifest } from '../test/backup-fixtures.js';
import { Sqlite } from './driver.js';
import { CausalIndex } from './journal-causality.js';
import { readSessionList } from './queries.js';
import { restoreHistory, buildQueryTables, captureHistory } from './history-archive.js';
import {
  connectHistory,
  hydrateArchive,
  openHistoryReader,
  packedSchema,
  pendingQueryImage,
  markQueryImageVerified,
  verifiedQueryImage,
  usedQueryImage,
} from './archive-database.js';
import { readOfflineWorkspaceSessions, readWorkspaceSessionPreview } from './session-preview.js';
import { workspaceDataDir } from './workspace-paths.js';
import { storeEventPayload } from './event-payload.js';
import {
  decodeCheckpointFrames,
  encodeCheckpointFrames,
  encodeDelta,
  encodeDeltaInSlices,
} from './checkpoint-frames.js';
import { readLargeLegacyCheckpoint } from '../dist/legacy-checkpoint.js';
import { compressStoredJson, decompressStoredJson, packStoredJson } from './stored-json.js';
import { readCheckpoint } from './projection-checkpoint.js';
import { migration } from './migration.js';

const workspaceId = 'w' as WorkspaceId;
const time = '2026-11-10T00:00:00.000Z';
const historicalBackup = path.resolve('packages/storage/test/fixtures/projection-v4/backup.sqlite');
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
function workspace(rootUri: string): EventIntent {
  return {
    id: randomUUID() as EventId,
    type: 'workspace.created',
    eventVersion: 1,
    scope: { kind: 'workspace', workspaceId },
    occurredAt: time,
    causationId: null,
    payload: { workspace: { id: workspaceId, rootUri, status: 'open', createdAt: time } },
  };
}
function request(epoch: number, events: readonly EventIntent[], seq = 0): CommitRequest {
  return {
    commandId: randomUUID() as CommandId,
    commandHash: hash(events),
    correlationId: 'test',
    actor: { kind: 'user', id: 'test' },
    hostEpoch: epoch,
    events,
    expected: [{ stream: { kind: 'workspace', id: workspaceId }, lastSeq: seq }],
  };
}

function seedAgent(epoch: number, uri: string, agentId: AgentId): CommitRequest {
  const createWorkspace = workspace(uri);
  return request(epoch, [
    createWorkspace,
    {
      ...createWorkspace,
      id: randomUUID() as EventId,
      type: 'agent.created',
      scope: { kind: 'workspace', workspaceId },
      payload: {
        agent: {
          id: agentId,
          workspaceId,
          role: 'main',
          defaultScope: 'session',
          modeRef: 'm1',
          createdAt: time,
        },
      },
    },
  ]);
}
function seedSession(
  epoch: number,
  sessionId: SessionId,
  agentId: AgentId,
  agentSessionId: AgentSessionId,
  title: string,
): CommitRequest {
  const event: EventIntent = {
    id: randomUUID() as EventId,
    type: 'session.created',
    eventVersion: 1,
    scope: { kind: 'session', workspaceId, sessionId },
    occurredAt: time,
    causationId: null,
    payload: {
      session: { id: sessionId, workspaceId, title, status: 'open', createdAt: time },
    },
  };
  const events: EventIntent[] = [
    event,
    {
      ...event,
      id: randomUUID() as EventId,
      type: 'agent_session.created',
      scope: { kind: 'agent_session', workspaceId, sessionId, agentId, agentSessionId },
      payload: {
        agentSession: {
          id: agentSessionId,
          workspaceId,
          agentId,
          owner: { scope: 'session', sessionId },
          status: 'open',
          createdAt: time,
        },
      },
    },
    {
      ...event,
      id: randomUUID() as EventId,
      type: 'session.agent.bound',
      payload: { binding: { sessionId, agentId, agentSessionId, role: 'main' } },
    },
  ];
  return {
    ...request(epoch, events),
    expected: [
      { stream: { kind: 'session', id: sessionId }, lastSeq: 0 },
      { stream: { kind: 'agent_session', id: agentSessionId }, lastSeq: 0 },
    ],
  };
}
describe('real worker SQLite commits', () => {
  it.each([false, true])(
    'reports partial PASSIVE progress with a long reader and drains after it leaves (packed=%s)',
    async (packed) => {
      const root = await mkdtemp(path.resolve('.tmp/idle-reader-'));
      const filename = path.join(root, 'runtime.sqlite');
      if (packed) {
        const seed = await openSqliteStore({ filename, instanceId: 'seed' });
        await seed.close();
        await compactSqliteHistory(filename);
      }
      const store = await openSqliteStore({ filename, instanceId: 'writer' });
      const reader = new Sqlite(filename, { readonly: true });
      try {
        reader.exec('BEGIN');
        reader.prepare('SELECT count(*) FROM sqlite_schema').get();
        const agentId = 'idle-agent' as AgentId;
        await store.commit(seedAgent(store.epoch, pathToFileURL(root).href, agentId));
        const pinned = await store.checkpointIdleWal();
        expect(pinned.log).toBeGreaterThan(pinned.checkpointed);
        reader.exec('ROLLBACK');
        const drained = await store.checkpointIdleWal();
        expect(drained.busy).toBe(0);
        expect(drained.checkpointed).toBe(drained.log);
        reader.exec('BEGIN');
        reader.prepare('SELECT count(*) FROM sqlite_schema').get();
        await store.commit(
          seedSession(store.epoch, 'idle' as SessionId, agentId, 'idle-main' as AgentSessionId, 'fixture'),
        );
        const closingAt = performance.now();
        await store.close();
        expect(performance.now() - closingAt).toBeLessThan(1500);
      } finally {
        reader.close();
        await store.close();
      }
    },
  );

  it('defers a foreign, stale, or unsupported session index to Host recovery', async () => {
    const root = await mkdtemp(path.resolve('.tmp/session-preview-'));
    const data = path.join(root, '.saturn');
    await mkdir(data);
    const filename = path.join(data, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'owner' });
    try {
      await store.commit(request(store.epoch, [workspace(pathToFileURL(root).href)]));
      expect(readWorkspaceSessionPreview(root)).toEqual([]);
      await expect(readOfflineWorkspaceSessions(root, 50)).resolves.toEqual([]);
    } finally {
      await store.close();
    }
    const db = new Sqlite(filename);
    try {
      db.exec('DELETE FROM schema_migrations WHERE version=9');
      expect(readWorkspaceSessionPreview(root)).toEqual([]);
      db.prepare('UPDATE workspaces SET root_uri=?').run(pathToFileURL(data).href);
      expect(readWorkspaceSessionPreview(root)).toBeUndefined();
      await expect(readOfflineWorkspaceSessions(root, 50)).rejects.toMatchObject({
        code: 'SESSION_PREVIEW_WORKSPACE_MISMATCH',
      });
      db.prepare('UPDATE workspaces SET root_uri=?').run(pathToFileURL(root).href);
      db.exec('UPDATE projection_generations SET through_position=0');
      expect(readWorkspaceSessionPreview(root)).toBeUndefined();
      await expect(readOfflineWorkspaceSessions(root, 50)).rejects.toMatchObject({
        code: 'SESSION_PREVIEW_UNSUPPORTED',
      });
      db.exec(
        "UPDATE projection_generations SET through_position=1; UPDATE schema_migrations SET checksum='old' WHERE version=1",
      );
      expect(readWorkspaceSessionPreview(root)).toBeUndefined();
      await expect(readOfflineWorkspaceSessions(root, 50)).rejects.toMatchObject({
        code: 'SESSION_PREVIEW_UNSUPPORTED',
      });
    } finally {
      db.close();
    }
  });

  it('reads committed sessions from the WAL with missing shared memory and reports a blocked sidecar', async () => {
    const root = await mkdtemp(path.resolve('.tmp/session-preview-wal-'));
    const data = path.join(root, '.saturn');
    await mkdir(data);
    const filename = path.join(data, 'runtime.sqlite');
    const source = path.join(root, 'source.sqlite');
    const agentId = 'wal-agent' as AgentId;
    const agentSessionId = 'wal-agent-session' as AgentSessionId;
    const sessionId = 'wal-only' as SessionId;
    const seed = await openSqliteStore({ filename: source, instanceId: 'seed' });
    try {
      await seed.commit(seedAgent(seed.epoch, pathToFileURL(root).href, agentId));
    } finally {
      await seed.close();
    }
    await copyFile(source, filename);
    await expect(readOfflineWorkspaceSessions(root, 50)).resolves.toEqual([]);
    await rm(filename + '-shm', { force: true });

    const writer = await openSqliteStore({ filename: source, instanceId: 'writer' });
    try {
      await writer.commit(seedSession(writer.epoch, sessionId, agentId, agentSessionId, 'From WAL'));
      await copyFile(source + '-wal', filename + '-wal');
    } finally {
      await writer.close();
    }

    const main = await readFile(filename);
    const wal = await readFile(filename + '-wal');
    expect(wal.length).toBeGreaterThan(32);
    expect(await readdir(data)).not.toContain('runtime.sqlite-shm');
    await expect(readOfflineWorkspaceSessions(root, 50)).resolves.toMatchObject([{ id: sessionId }]);
    expect(await readFile(filename)).toEqual(main);
    expect(await readFile(filename + '-wal')).toEqual(wal);

    const blockedRoot = await mkdtemp(path.resolve('.tmp/session-preview-blocked-wal-'));
    const blockedData = path.join(blockedRoot, '.saturn');
    const blockedFile = path.join(blockedData, 'runtime.sqlite');
    await mkdir(blockedData);
    await copyFile(filename, blockedFile);
    await mkdir(blockedFile + '-wal');
    await expect(readOfflineWorkspaceSessions(blockedRoot, 50)).rejects.toMatchObject({
      code: 'SESSION_PREVIEW_UNREADABLE',
      dataDir: blockedData,
      cause: { code: 'ERR_SQLITE_ERROR', errcode: expect.any(Number) },
    });
    expect(await readFile(filename)).toEqual(main);
    expect(await readFile(filename + '-wal')).toEqual(wal);
  });

  it.each(['workspace', 'Saturn home'])(
    'reports a nonempty WAL without its main database in %s',
    async (location) => {
      const root = await mkdtemp(path.resolve('.tmp/session-preview-orphaned-wal-'));
      const data = location === 'workspace' ? path.join(root, '.saturn') : workspaceDataDir(root);
      await mkdir(data, { recursive: true });
      const wal = path.join(data, 'runtime.sqlite-wal');
      await writeFile(wal, '');
      await expect(readOfflineWorkspaceSessions(root, 50)).resolves.toEqual([]);
      await writeFile(wal, 'orphaned data');
      await expect(readOfflineWorkspaceSessions(root, 50)).rejects.toMatchObject({
        code: 'SESSION_PREVIEW_UNREADABLE',
        dataDir: data,
        cause: { code: 'ENOENT' },
      });
      expect(await readFile(wal, 'utf8')).toBe('orphaned data');
    },
  );

  it('distinguishes absent, unreadable, unsupported, corrupt and locked session databases', async () => {
    const root = await mkdtemp(path.resolve('.tmp/session-preview-errors-'));
    const data = path.join(root, '.saturn');
    const filename = path.join(data, 'runtime.sqlite');
    await expect(readOfflineWorkspaceSessions(root, 50)).resolves.toEqual([]);

    await mkdir(filename, { recursive: true });
    await expect(readOfflineWorkspaceSessions(root, 50)).rejects.toMatchObject({
      code: 'SESSION_PREVIEW_UNREADABLE',
    });
    await rmdir(filename);
    await writeFile(filename, 'not a SQLite database');
    await expect(readOfflineWorkspaceSessions(root, 50)).rejects.toMatchObject({
      code: 'SESSION_PREVIEW_CORRUPT',
    });

    await rm(filename);
    const seed = new Sqlite(filename);
    try {
      seed.exec('CREATE TABLE unrelated (id INTEGER)');
    } finally {
      seed.close();
    }
    await expect(readOfflineWorkspaceSessions(root, 50)).rejects.toMatchObject({
      code: 'SESSION_PREVIEW_UNSUPPORTED',
    });

    // Hold the rollback-journal lock in another process because POSIX file locks are process-scoped.
    const lock = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { DatabaseSync } from 'node:sqlite';
         const db = new DatabaseSync(process.argv[1]);
         db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
         process.once('disconnect', () => {
           db.exec('ROLLBACK');
           db.close();
         });
         process.send('locked');`,
        '--',
        filename,
      ],
      { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true },
    );
    const exited = once(lock, 'exit');
    try {
      const [message] = await Promise.race([
        once(lock, 'message'),
        exited.then(([code, signal]) => {
          throw new Error(`SQLite lock process exited before acquiring the lock (${code ?? signal})`);
        }),
      ]);
      expect(message).toBe('locked');
      await expect(readOfflineWorkspaceSessions(root, 50)).rejects.toMatchObject({
        code: 'SESSION_PREVIEW_LOCKED',
      });
    } finally {
      if (lock.connected) lock.disconnect();
      await expect(exited).resolves.toEqual([0, null]);
    }
    await expect(readOfflineWorkspaceSessions(root, 50)).rejects.toMatchObject({
      code: 'SESSION_PREVIEW_UNSUPPORTED',
    });
  });
  it('reports a stable storage error when SQLite cannot open during worker startup', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-worker-startup-error-'));
    await expect(openSqliteStore({ filename: root, instanceId: 'owner' })).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
      cause: expect.any(Error),
    });
  });

  it('keeps the first fatal worker error for pending and later requests', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-worker-fatal-error-'));
    const postMessage = Worker.prototype.postMessage;
    let openedWorker!: Worker;
    const openSpy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      ...args: Parameters<Worker['postMessage']>
    ) {
      openedWorker = this;
      return postMessage.apply(this, args);
    });
    const store = await openSqliteStore({
      filename: path.join(root, 'runtime.sqlite'),
      instanceId: 'owner',
    }).finally(() => openSpy.mockRestore());
    try {
      const pending = store.head().catch((error: unknown) => error);
      const cause = new Error('injected worker failure');
      openedWorker.emit('error', cause);
      const first = await pending;
      await openedWorker.terminate();

      expect(first).toMatchObject({ code: 'STORAGE_UNAVAILABLE', cause });
      await expect(store.head()).rejects.toBe(first);
      await expect(store.close()).rejects.toBe(first);
    } finally {
      await store.close().catch(() => undefined);
    }
  });

  it('releases a queue slot when posting a request to the worker fails', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-post-failure-'));
    const store = await openSqliteStore({
      filename: path.join(root, 'runtime.sqlite'),
      instanceId: 'owner',
      maxQueue: 1,
    });
    try {
      const valid = request(store.epoch, [workspace(root)]);
      await expect(store.commit(new Proxy(valid, {}))).rejects.toMatchObject({ name: 'DataCloneError' });
      await expect(store.commit(valid)).resolves.toMatchObject({ lastPosition: '1' });
    } finally {
      await store.close();
    }
  });

  it.each([false, true])(
    'probes and replaces an unresponsive worker under the original Host lease (packed=%s)',
    async (packed) => {
      const root = await mkdtemp(path.resolve('.tmp/storage-worker-stall-'));
      const filename = path.join(root, 'runtime.sqlite');
      if (packed) {
        const seed = await openSqliteStore({ filename, instanceId: 'seed' });
        await seed.close();
        await compactSqliteHistory(filename);
      }
      const store = await openSqliteStore({
        filename,
        instanceId: 'owner',
        stallTimeoutMs: 100,
      });
      const post = vi
        .spyOn(Worker.prototype, 'postMessage')
        .mockImplementationOnce(() => {})
        .mockImplementationOnce(() => {});
      try {
        const epoch = store.epoch;
        await expect(store.head()).resolves.toBe('0');
        const methods = post.mock.calls.map(([message]) => message.method);
        expect(methods).toEqual(['head', 'head', 'open', 'head', 'head']);
        expect(post.mock.contexts[1]).not.toBe(post.mock.contexts[2]);
        expect(store.failure).toBeUndefined();
        expect(store.epoch).toBe(epoch);
        await expect(store.commit(request(epoch, [workspace(root)]))).resolves.toMatchObject({
          lastPosition: '1',
        });
      } finally {
        post.mockRestore();
        await store.close().catch(() => undefined);
      }
    },
  );

  it('recovers a lost commit reply without appending the same events twice', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-worker-lost-commit-'));
    const store = await openSqliteStore({
      filename: path.join(root, 'runtime.sqlite'),
      instanceId: 'owner',
      stallTimeoutMs: 100,
    });
    const intent = request(store.epoch, [workspace(root)]);
    const notifications: EventPosition[] = [];
    const unsubscribe = store.subscribe((cursor) => notifications.push(cursor));
    const post = vi.spyOn(Worker.prototype, 'postMessage');
    const originalEmit = Worker.prototype.emit;
    let dropped = false;
    const emit = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
      this: Worker,
      event,
      ...args: unknown[]
    ) {
      const reply = args[0] as { value?: { commandId?: string; deduplicated?: boolean } } | undefined;
      if (
        event === 'message' &&
        reply?.value?.commandId === intent.commandId &&
        !reply.value.deduplicated &&
        !dropped
      ) {
        dropped = true;
        return true;
      }
      return originalEmit.call(this, event, ...args);
    });
    try {
      await expect(store.commit(intent)).resolves.toMatchObject({
        commandId: intent.commandId,
        deduplicated: true,
        events: [{ id: intent.events[0]!.id }],
        lastPosition: '1',
      });
      expect(dropped).toBe(true);
      expect(post.mock.calls.map(([message]) => message.method)).toEqual(['commit', 'head', 'commit']);
      expect(notifications).toEqual(['1']);
      expect(await store.head()).toBe('1');
      expect(await store.readGlobal('0' as EventPosition, '1' as EventPosition, 10)).toHaveLength(1);
    } finally {
      post.mockRestore();
      emit.mockRestore();
      unsubscribe();
      await store.close();
    }
  });

  it('refuses to reopen a failed worker after another Host has acquired the database lease', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-worker-expired-lease-'));
    const filename = path.join(root, 'runtime.sqlite');
    const onFailure = vi.fn();
    const first = await openSqliteStore({ filename, instanceId: 'old', stallTimeoutMs: 100, onFailure });
    const second = await openSqliteStore({ filename, instanceId: 'new' });
    const post = vi
      .spyOn(Worker.prototype, 'postMessage')
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {});
    try {
      await expect(first.head()).rejects.toMatchObject({
        code: 'STORAGE_UNAVAILABLE',
        cause: { code: 'STALE_HOST' },
      });
      expect(onFailure).toHaveBeenCalledExactlyOnceWith(first.failure);
      await expect(second.commit(request(second.epoch, [workspace(root)]))).resolves.toMatchObject({
        lastPosition: '1',
      });
    } finally {
      post.mockRestore();
      await first.close().catch(() => undefined);
      await second.close();
    }
  });

  it.each([
    { lostReplay: false, probeFailed: false },
    { lostReplay: true, probeFailed: false },
    { lostReplay: true, probeFailed: true },
  ])(
    'leaves requests after a FIFO probe alone (earlier replay lost=$lostReplay, probe failed=$probeFailed)',
    async ({ lostReplay, probeFailed }) => {
      const root = await mkdtemp(path.resolve('.tmp/storage-probe-fifo-'));
      const stallTimeoutMs = 100;
      const store = await openSqliteStore({
        filename: path.join(root, 'runtime.sqlite'),
        instanceId: 'owner',
        stallTimeoutMs,
      });
      const originalPost = Worker.prototype.postMessage;
      const originalEmit = Worker.prototype.emit;
      let onReplayPosted!: () => void;
      const replayPosted = new Promise<void>((resolve) => {
        onReplayPosted = resolve;
      });
      let missingId: number | undefined;
      let failingProbeId: number | undefined;
      let probes = 0;
      let newer: Promise<PromiseSettledResult<unknown>[]> | undefined;
      const post = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
        this: Worker,
        message,
      ) {
        if (missingId === undefined) {
          missingId = message.id;
          return;
        }
        if (lostReplay && message.id === missingId) {
          onReplayPosted();
          return;
        }
        originalPost.call(this, message);
        if (
          !newer &&
          message.method === 'head' &&
          message.id !== missingId &&
          ++probes === (lostReplay ? 2 : 1)
        ) {
          if (probeFailed) failingProbeId = message.id;
          newer = Promise.allSettled([store.backup(path.join(root, 'backup.sqlite')), store.head()]);
        }
      });
      const emit = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
        this: Worker,
        event,
        ...args: unknown[]
      ) {
        if (
          event === 'message' &&
          failingProbeId !== undefined &&
          (args[0] as { id: number }).id === failingProbeId
        )
          return originalEmit.call(this, event, {
            id: failingProbeId,
            error: { code: 'STORAGE_BUSY', message: 'Injected probe read failure' },
          });
        return originalEmit.call(this, event, ...args);
      });
      // Advance only the watchdog clock. SQLite and worker replies still run normally, even on a slow runner.
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      try {
        const earlier = store.head();
        const earlierOutcome = lostReplay
          ? expect(earlier).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
          : expect(earlier).resolves.toBe('0');
        vi.advanceTimersByTime(stallTimeoutMs);
        if (lostReplay) {
          await replayPosted;
          vi.advanceTimersByTime(stallTimeoutMs);
        }
        await earlierOutcome;
        expect(await newer).toEqual([
          { status: 'fulfilled', value: expect.objectContaining({ through: '0' }) },
          { status: 'fulfilled', value: '0' },
        ]);
        const requests = post.mock.calls.map(([message]) => message);
        expect(requests.map(({ method }) => method)).toEqual(
          lostReplay
            ? ['head', 'head', 'head', 'head', 'backup', 'head']
            : ['head', 'head', 'backup', 'head', 'head'],
        );
        expect(requests.filter(({ id }) => id === missingId)).toHaveLength(2);
        expect(store.failure).toBeUndefined();
      } finally {
        post.mockRestore();
        emit.mockRestore();
        try {
          await store.close();
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  it('retries a rolled-back SQLite busy write and continues queued reads', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-sqlite-busy-'));
    const filename = path.join(root, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'owner' });
    const lock = new Sqlite(filename);
    lock.exec('BEGIN IMMEDIATE');
    const post = vi.spyOn(Worker.prototype, 'postMessage');
    const unlock = setTimeout(() => lock.exec('ROLLBACK'), 300);
    try {
      const committed = store.commit(request(store.epoch, [workspace(root)]));
      await expect(store.head()).resolves.toBe('0');
      await expect(committed).resolves.toMatchObject({ lastPosition: '1' });
      expect(post.mock.calls.filter(([message]) => message.method === 'commit').length).toBeGreaterThan(1);
      expect(store.failure).toBeUndefined();
    } finally {
      clearTimeout(unlock);
      post.mockRestore();
      lock.close();
      await store.close();
    }
  });

  it('accepts a pending reply after the Host was suspended for longer than the stall timeout', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-worker-wake-'));
    const store = await openSqliteStore({
      filename: path.join(root, 'runtime.sqlite'),
      instanceId: 'owner',
      stallTimeoutMs: 100,
    });
    const originalPost = Worker.prototype.postMessage;
    let deliver!: () => void;
    const post = vi.spyOn(Worker.prototype, 'postMessage').mockImplementationOnce(function (
      this: Worker,
      message,
    ) {
      deliver = () => originalPost.call(this, message);
    });
    vi.useFakeTimers();
    try {
      const head = store.head();
      const result = expect(head).resolves.toBe('0');
      vi.setSystemTime(Date.now() + 8 * 60 * 60 * 1000);
      vi.advanceTimersByTime(100);
      deliver();
      await result;
      expect(store.failure).toBeUndefined();
    } finally {
      vi.useRealTimers();
      post.mockRestore();
      await store.close();
    }
  });

  it('drains admitted writes during concurrent close with a full queue', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-close-queue-'));
    const filename = path.join(root, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'owner', maxQueue: 1 });
    const committed = store.commit(request(store.epoch, [workspace(root)]));
    const busy = store.head();
    const closed = store.close();
    const closedAgain = store.close();
    const rejectedDuringClose = store.head();
    const results = await Promise.allSettled([committed, busy, closed, closedAgain, rejectedDuringClose]);

    expect(results).toMatchObject([
      { status: 'fulfilled', value: { lastPosition: '1' } },
      { status: 'rejected', reason: { code: 'STORAGE_BUSY' } },
      { status: 'fulfilled' },
      { status: 'fulfilled' },
      { status: 'rejected', reason: { code: 'STORAGE_UNAVAILABLE' } },
    ]);
    expect(closedAgain).toBe(closed);

    const reopened = await openSqliteStore({ filename, instanceId: 'next-owner' });
    try {
      expect(await reopened.head()).toBe('1');
    } finally {
      await reopened.close();
    }
  });

  it.each(['new', 'existing'] as const)('serializes concurrent open of a %s database', async (kind) => {
    const root = await mkdtemp(path.resolve('.tmp/concurrent-storage-open-'));
    const filename = path.join(root, 'runtime.sqlite');
    const through = kind === 'existing' ? '1' : '0';
    if (kind === 'existing') {
      const store = await openSqliteStore({ filename, instanceId: 'initial-owner' });
      try {
        await store.commit(request(store.epoch, [workspace(root)]));
      } finally {
        await store.close();
      }
    }

    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) => openSqliteStore({ filename, instanceId: `owner-${index}` })),
    );
    const stores = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    try {
      expect(
        results.flatMap((result) => (result.status === 'rejected' ? [result.reason.message] : [])),
      ).toEqual([]);
      expect(new Set(stores.map((store) => store.epoch)).size).toBe(6);
      const snapshots = await Promise.all(stores.map((store) => store.snapshot()));
      expect(new Set(snapshots.map(({ generation }) => generation)).size).toBe(1);
      expect(snapshots.map(({ state }) => state.through)).toEqual(Array(6).fill(through));
    } finally {
      for (const store of stores) await store.close();
    }
  });

  it('rolls back the lease when rebuilding a stale checkpoint fails', async () => {
    const root = await mkdtemp(path.resolve('.tmp/checkpoint-rebuild-rollback-'));
    const filename = path.join(root, 'runtime.sqlite');
    const initial = await openSqliteStore({ filename, instanceId: 'initial-owner' });
    try {
      await initial.commit(request(initial.epoch, [workspace(root)]));
    } finally {
      await initial.close();
    }
    const db = new Sqlite(filename);
    try {
      const lease = db.prepare('SELECT epoch FROM host_leases WHERE singleton=1');
      const projection = db.prepare('SELECT active_generation FROM projection_meta WHERE singleton=1');
      const migrations = db.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version');
      const before = { lease: lease.get(), projection: projection.get(), migrations: migrations.all() };
      db.exec("UPDATE checkpoints SET projection_version=2 WHERE projection_name='core'");
      db.exec(
        "CREATE TRIGGER reject_upgrade BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT,'injected upgrade failure'); END",
      );

      await expect(openSqliteStore({ filename, instanceId: 'failed-upgrade' })).rejects.toThrow(
        'injected upgrade failure',
      );
      expect({ lease: lease.get(), projection: projection.get(), migrations: migrations.all() }).toEqual(
        before,
      );
      db.exec('DROP TRIGGER reject_upgrade');
    } finally {
      db.close();
    }
    const store = await openSqliteStore({ filename, instanceId: 'retry-upgrade' });
    try {
      expect(await store.head()).toBe('1');
    } finally {
      await store.close();
    }
  });

  it('deduplicates identical event payloads and rolls back uncommitted blobs', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-content-addressing-'));
    const filename = path.join(root, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'content-addressing' });
    const db = new Sqlite(filename);
    try {
      const opened = workspace('file:///' + 'same large payload/'.repeat(80));
      const blobs = db.prepare('SELECT count(*) AS n FROM blobs');
      db.exec(
        "CREATE TRIGGER reject_create BEFORE INSERT ON workspaces BEGIN SELECT RAISE(ABORT,'injected projection failure'); END",
      );
      await expect(store.commit(request(store.epoch, [opened]))).rejects.toMatchObject({
        code: 'PROJECTION_FAILED',
      });
      expect(blobs.get()?.n).toBe(0);
      db.exec('DROP TRIGGER reject_create');

      const receipt = await store.commit(request(store.epoch, [opened]));
      expect(receipt.events[0]?.payload).toEqual(opened.payload);
      const stored = db.prepare('SELECT payload_json FROM events').get()?.payload_json;
      const repacked = db
        .transaction(() => storeEventPayload(db, JSON.stringify(opened.payload)))
        .immediate();
      expect(repacked).toBe(stored);
      expect(stored).toBe(
        JSON.stringify('sha256:' + createHash('sha256').update(JSON.stringify(opened.payload)).digest('hex')),
      );
      expect(blobs.get()?.n).toBe(1);
    } finally {
      db.close();
      await store.close();
    }
  });

  it('migrates plain JSON atomically and preserves the original event and command receipt', async () => {
    const root = await mkdtemp(path.resolve('.tmp/storage-json-migration-'));
    const filename = path.join(root, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'original', checkpointInterval: 1 });
    const input = request(store.epoch, [workspace('file:///' + '資料/'.repeat(1024))]);
    const receipt = await store.commit(input);
    const snapshot = await store.snapshot();
    const events = await store.readGlobal('0' as EventPosition, snapshot.state.through, 10);
    await store.close();

    // Recreate the v2 representation for this single-workspace fixture.
    const db = new Sqlite(filename);
    try {
      const guard = String(
        db.prepare("SELECT sql FROM sqlite_schema WHERE name='events_no_update'").get()!.sql,
      );
      db.transaction(() => {
        db.exec(`DROP TRIGGER events_no_update;
          UPDATE events SET payload_json=(SELECT d.payload_json FROM events_decoded d WHERE d.position=events.position);
          DROP VIEW events_decoded;
          DROP TABLE blobs;
          DROP VIEW session_messages_decoded;
          DROP VIEW model_requests_decoded;
          DROP VIEW tool_calls_decoded;
          DROP VIEW tool_executions_decoded;
          DROP TABLE projection_payload_sources;
          DROP TABLE causal_facts;
          DELETE FROM schema_migrations WHERE version>=3;`);
        const packed = db.prepare('SELECT snapshot_json FROM checkpoints').get()?.snapshot_json;
        if (!Buffer.isBuffer(packed)) throw new Error('expected a BLOB checkpoint');
        db.prepare('UPDATE checkpoints SET snapshot_json=?').run(decompressStoredJson(packed).toString());
        db.exec(guard);
      })();
      db.exec(
        "CREATE TRIGGER reject_pack BEFORE UPDATE ON checkpoints BEGIN SELECT RAISE(ABORT,'interrupted migration'); END",
      );
      await expect(openSqliteStore({ filename, instanceId: 'failed' })).rejects.toThrow(
        'interrupted migration',
      );
      expect(db.prepare('SELECT max(version) AS version FROM schema_migrations').get()?.version).toBe(2);
      expect(db.prepare('SELECT json_type(payload_json) AS kind FROM events').get()?.kind).toBe('object');
      expect(() => db.exec('UPDATE events SET payload_json=payload_json')).toThrow('events are append-only');
      db.exec('DROP TRIGGER reject_pack');
    } finally {
      db.close();
    }

    const upgraded = await openSqliteStore({ filename, instanceId: 'retry' });
    try {
      expect(await upgraded.readGlobal('0' as EventPosition, snapshot.state.through, 10)).toEqual(events);
      expect((await upgraded.receipt(input.commandId, input.commandHash))?.events).toEqual(receipt.events);
      await upgraded.rebuild();
      expect((await upgraded.snapshot()).state).toEqual(snapshot.state);
      const physical = new Sqlite(filename, { readonly: true });
      try {
        expect(physical.prepare('SELECT json_type(payload_json) AS kind FROM events').get()?.kind).toBe(
          'text',
        );
        expect(
          physical.prepare('SELECT json_type(payload_json) AS kind FROM events_decoded').get()?.kind,
        ).toBe('object');
      } finally {
        physical.close();
      }
    } finally {
      await upgraded.close();
    }
  });

  it('rebuilds a previous projection version from EventLog before exposing current state', async () => {
    const root = await mkdtemp(path.resolve('.tmp/m2-projection-upgrade-'));
    const filename = path.join(root, 'runtime.sqlite');
    let store = await openSqliteStore({ filename, instanceId: 'old' });
    await store.commit(request(store.epoch, [workspace(root)]));
    const original = await store.snapshot();
    await store.close();
    const db = new Sqlite(filename);
    try {
      db.exec("UPDATE checkpoints SET projection_version=2 WHERE projection_name='core'");
    } finally {
      db.close();
    }
    store = await openSqliteStore({ filename, instanceId: 'new' });
    try {
      expect((await store.snapshot()).generation).toBeGreaterThan(original.generation);
      expect((await store.snapshot()).state).toEqual(original.state);
      expect(await store.head()).toBe('1');
      const upgraded = new Sqlite(filename, { readonly: true });
      try {
        // Existing databases store these checksums. Appending a migration must leave them intact.
        expect(
          upgraded
            .prepare('SELECT version,checksum FROM schema_migrations WHERE version<=2 ORDER BY version')
            .all(),
        ).toEqual([
          { version: 1, checksum: 'c07500c517d0dda37adfeb5a982d262596c07d1dc9c1b33af2890f3a3a2a5956' },
          { version: 2, checksum: 'e650da3f9d101131781d714bd19c30ba7e3fab19cc4a3bb425f090f61f6d0d0b' },
        ]);
        expect(upgraded.prepare('SELECT * FROM teams').all()).toEqual([]);
      } finally {
        upgraded.close();
      }
    } finally {
      await store.close();
    }
  });

  it('rejects a prerelease database before changing its schema or write lease', async () => {
    const root = await mkdtemp(path.resolve('.tmp/retired-storage-schema-'));
    const filename = path.join(root, 'runtime.sqlite');
    await copyFile(historicalBackup, filename);
    const db = new Sqlite(filename, { readonly: true });
    try {
      const migrations = db.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version');
      const lease = db.prepare('SELECT * FROM host_leases');
      const before = { migrations: migrations.all(), lease: lease.all() };
      expect(before.migrations.map(({ version }) => version)).toEqual([1]);
      const opening = openSqliteStore({ filename, instanceId: 'rejected-owner' });
      try {
        await expect(opening).rejects.toMatchObject({ code: 'MIGRATION_REQUIRED' });
      } finally {
        await opening.then(
          (store) => store.close(),
          () => {},
        );
      }
      expect({ migrations: migrations.all(), lease: lease.all() }).toEqual(before);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='teams'").get()).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('treats a nonempty SQLite database without a schema ledger as an unsupported format', async () => {
    const root = await mkdtemp(path.resolve('.tmp/unrecognized-storage-schema-'));
    const filename = path.join(root, 'runtime.sqlite');
    const db = new Sqlite(filename);
    try {
      db.exec('CREATE TABLE unrelated (value TEXT NOT NULL)');
      db.prepare('INSERT INTO unrelated VALUES (?)').run('existing data');
      await expect(openSqliteStore({ filename, instanceId: 'rejected-owner' })).rejects.toMatchObject({
        code: 'MIGRATION_REQUIRED',
      });
      expect(db.prepare('SELECT value FROM unrelated').all()).toEqual([{ value: 'existing data' }]);
      expect(
        db.prepare("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('decodes legacy collections across escaped quotes, nested records and UTF-8 boundaries', () => {
    const prefix = '{"messages":{"first":"';
    // Put the escape byte immediately before a decompression chunk boundary.
    const first = 'a'.repeat(1024 * 1024 - prefix.length - 1) + '"},中😀' + '\\'.repeat(6);
    const input = {
      messages: {
        first,
        ['__proto__']: { text: 'data' },
        second: [{ nested: ['{', '}', ']'], body: '测'.repeat(400000) }],
        third: { value: 'done' },
      },
      through: '42',
      indexes: {},
    };
    const bytes = Buffer.from(JSON.stringify(input));
    const compressed = compressStoredJson(bytes);
    expect(readLargeLegacyCheckpoint(compressed)).toEqual({
      state: input,
      bytes: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
    });
    expect(() => readLargeLegacyCheckpoint(compressed.subarray(0, -1))).toThrow();
    for (const invalid of [
      '{"a":{},}',
      '{"a":1,, "b":2}',
      '{"a":{"k":"' + 'x'.repeat(1024 * 1024) + '",}}',
    ]) {
      expect(() => readLargeLegacyCheckpoint(compressStoredJson(Buffer.from(invalid)))).toThrow();
    }
  });

  it('preserves long escaped values, dictionary references and keys across reused batches', () => {
    const key = 'k'.repeat(17000);
    const messages = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => {
        const text = 'a'.repeat(4090 + i) + '\u0003\\"\n😀' + '汉'.repeat(360000) + i;
        return [String(i), { [key]: text, repeated: text, marker: '\0@0' }];
      }),
    );
    const input = { messages };
    const compressed = compressStoredJson(Buffer.from(JSON.stringify(input)));
    const slice = Buffer.concat([compressed, Buffer.from('!')]).subarray(0, compressed.length);
    expect(readLargeLegacyCheckpoint(slice, true).state).toEqual(input);
    expect(slice.equals(compressed)).toBe(true);
    const framed = encodeCheckpointFrames(input as unknown as Parameters<typeof encodeCheckpointFrames>[0]);
    expect(decodeCheckpointFrames(framed.compressed)).toEqual({ state: input, bytes: framed.bytes });
  });

  it('keeps sliced deltas byte-identical across frame boundaries', async () => {
    const rows = Object.fromEntries(
      Array.from({ length: 256 }, (_, i) => [
        i,
        [{ text: String(i) + 'abc汉'.repeat(1600), shared: 'text'.repeat(500) }],
      ]),
    );
    const changes = { through: '256', rows };
    const hash = 'ab'.repeat(32);
    const expected = encodeDelta(changes, hash);
    const actual = await encodeDeltaInSlices(changes, hash);
    expect(actual.bytes).toBe(expected.bytes);
    expect(actual.compressed.equals(expected.compressed)).toBe(true);
  });

  it('streams an overflowing SQLite checkpoint without selecting its payload', async () => {
    const root = await mkdtemp(path.resolve('.tmp/overflow-'));
    const filename = path.join(root, 'runtime.sqlite');
    const db = new Sqlite(filename);
    try {
      const text = createHash('shake256', { outputLength: 2 * 1024 * 1024 })
        .update('fixture')
        .digest('base64');
      const input = { messages: { a: text, b: '你好' } };
      const bytes = Buffer.from(JSON.stringify(input));
      const compressed = compressStoredJson(bytes);
      const digest = createHash('sha256').update(bytes).digest('hex');
      db.exec('PRAGMA page_size=4096; CREATE TABLE checkpoints(snapshot_json BLOB, snapshot_hash TEXT)');
      db.prepare('INSERT INTO checkpoints(rowid,snapshot_json,snapshot_hash) VALUES(?,?,?)').run(
        129,
        compressed,
        digest,
      );
      const file = {
        filename,
        root: Number(
          db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='checkpoints'").get()!.rootpage,
        ),
        id: 129,
        size: compressed.length,
      };
      const restored = readLargeLegacyCheckpoint(file);
      expect(restored.digest).toBe(digest);
      expect(restored.state).toEqual(input);
      expect(() => readLargeLegacyCheckpoint({ ...file, id: 130 })).toThrow();
    } finally {
      db.close();
    }
  });

  it('recovers an oversized checkpoint from committed events when the main file is stale', async () => {
    const root = await mkdtemp(path.resolve('.tmp/stale-overflow-'));
    const filename = path.join(root, 'runtime.sqlite');
    const writer = await openSqliteStore({ filename, instanceId: 'seed', checkpointInterval: 1 });
    await writer.commit(seedAgent(writer.epoch, root, 'main' as AgentId));
    const before = await writer.snapshot();
    await writer.close();
    const db = new Sqlite(filename);
    try {
      db.pragma('wal_autocheckpoint=0');
      db.prepare('UPDATE checkpoints SET snapshot_json=zeroblob(?)').run(64 * 1024 * 1024 + 1);
      const recovered = await openSqliteStore({ filename, instanceId: 'reopen' });
      try {
        expect(await recovered.snapshot()).toEqual(before);
      } finally {
        await recovered.close();
      }
    } finally {
      db.close();
    }
  });

  it.each(['message.user.added', 'surface.compacted'])(
    'loads long user text by immutable event %s and preserves shared frame strings',
    async (eventType) => {
      const root = await mkdtemp(path.resolve('.tmp/cold-surface-'));
      const filename = path.join(root, 'runtime.sqlite');
      const writer = await openSqliteStore({ filename, instanceId: 'seed', checkpointInterval: 1 });
      await writer.commit(seedAgent(writer.epoch, root, 'main' as AgentId));
      const { state, generation } = await writer.snapshot();
      await writer.close();
      const text = 'abc汉😀'.repeat(6000);
      const message = { id: 'expected', role: 'user', content: [{ type: 'text', text }] };
      const encode = (value: typeof message) =>
        JSON.stringify(
          eventType === 'surface.compacted' ? { compaction: { replacement: value } } : { message: value },
        );
      const surface = { items: [{ sourceEventId: 'test-event', message }] };
      const input = { ...state, surfaces: { a: surface, b: surface } } as unknown as typeof state;
      const { compressed } = encodeCheckpointFrames(input);
      const digest = createHash('sha256').update(compressed).digest('hex');
      const db = new Sqlite(filename);
      try {
        db.prepare('UPDATE checkpoints SET snapshot_json=?,snapshot_hash=?').run(compressed, digest);
        db.prepare('UPDATE projection_generations SET digest=?').run(digest);
        db.exec('CREATE TEMP TABLE source_messages(event_id TEXT,event_type TEXT,payload_json TEXT)');
        db.prepare('INSERT INTO source_messages VALUES(?,?,?)').run('test-event', eventType, encode(message));
        const statement = vi.fn(() =>
          db.prepare('SELECT event_type,payload_json FROM source_messages WHERE event_id=?'),
        );
        const value = readCheckpoint(db, generation, state.through, { filename, statement }).state;
        expect(value).toEqual(input);
        expect(statement).toHaveBeenCalled();
        statement.mockClear();
        expect(value).toEqual(input);
        expect(statement).not.toHaveBeenCalled();
        for (const invalid of [
          { ...message, id: 'wrong' },
          { ...message, content: [{ type: 'text', text: text + '!' }] },
        ]) {
          db.prepare('UPDATE source_messages SET payload_json=?').run(encode(invalid));
          expect(() => readCheckpoint(db, generation, state.through, { filename, statement })).toThrow(
            'invalid checkpoint encoding',
          );
        }
        db.exec("UPDATE source_messages SET payload_json='{}'");
        expect(() => readCheckpoint(db, generation, state.through, { filename, statement })).toThrow(
          'invalid checkpoint encoding',
        );
      } finally {
        db.close();
      }
    },
  );

  it('keeps user markers literal and rejects malformed long checkpoint strings', () => {
    const text = 'x'.repeat(20000);
    const input = { data: [text, '\x010', '\x011', '\\u00010'] };
    expect(readLargeLegacyCheckpoint(compressStoredJson(Buffer.from(JSON.stringify(input)))).state).toEqual(
      input,
    );
    for (const bad of ['\\z', '\\u012X', '\n', '\0']) {
      const bytes = Buffer.from('{"a":"' + text + bad + '"}');
      expect(() => readLargeLegacyCheckpoint(compressStoredJson(bytes))).toThrow();
    }
  });

  it('restarts from large legacy JSON, replays its tail once and rebuilds after truncation', async () => {
    const root = await mkdtemp(path.resolve('.tmp/legacy-checkpoint-'));
    const filename = path.join(root, 'runtime.sqlite');
    const agent = 'main' as AgentId;
    const writer = await openSqliteStore({ filename, instanceId: 'writer', checkpointInterval: 1 });
    await writer.commit(seedAgent(writer.epoch, root, agent));
    const before = await writer.snapshot();
    await writer.close();
    // JSON whitespace crosses the large-frame threshold without changing the projection.
    const bytes = Buffer.from(JSON.stringify(before.state) + ' '.repeat(16 * 1024 * 1024));
    const compressed = compressStoredJson(bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const db = new Sqlite(filename);
    try {
      db.prepare('UPDATE checkpoints SET snapshot_json=?,snapshot_hash=?').run(compressed, digest);
      db.prepare('UPDATE projection_generations SET digest=?').run(digest);
      // Abort after receiving the first batch. The producer cannot finish
      // because neither slot is acknowledged. Reopening must need no cleanup.
      const { port1, port2 } = new MessageChannel();
      const pending = new Int32Array(new SharedArrayBuffer(4));
      const producer = new Worker(new URL('../dist/legacy-inflate.js', import.meta.url), {
        workerData: { compressed, pending, port: port2 },
        transferList: [port2],
      });
      try {
        const [batch] = await once(port1, 'message');
        expect(batch.boundary).toBe(1);
      } finally {
        await producer.terminate();
        port1.close();
      }
      const reader = await openSqliteStore({ filename, instanceId: 'reader' });
      expect(await reader.snapshot()).toEqual(before);
      const tail = seedSession(reader.epoch, 's' as SessionId, agent, 'as' as AgentSessionId, '测试');
      await reader.commit(tail);
      const after = await reader.snapshot();
      await reader.close();
      expect(db.prepare('SELECT through_position FROM checkpoints').get()?.through_position).toBe(2);
      const restarted = await openSqliteStore({ filename, instanceId: 'restart' });
      expect(await restarted.snapshot()).toEqual(after);
      expect((await restarted.commit({ ...tail, hostEpoch: restarted.epoch })).deduplicated).toBe(true);
      await restarted.close();
      db.prepare('UPDATE checkpoints SET snapshot_json=?').run(compressed.subarray(0, -1));
      const recovered = await openSqliteStore({ filename, instanceId: 'recover' });
      try {
        const rebuilt = await recovered.snapshot();
        expect(rebuilt.generation).toBeGreaterThan(after.generation);
        expect(rebuilt.state).toEqual(after.state);
      } finally {
        await recovered.close();
      }
    } finally {
      db.close();
    }
  });

  it('keeps a large SQLite base immutable and recovers a damaged delta from the journal', async () => {
    const root = await mkdtemp(path.resolve('.tmp/large-delta-'));
    const filename = path.join(root, 'runtime.sqlite');
    const agent = 'main' as AgentId;
    const open = (instanceId: string) => openSqliteStore({ filename, instanceId, checkpointInterval: 1 });
    const writer = await open('seed');
    await writer.commit(seedAgent(writer.epoch, root, agent));
    const before = await writer.snapshot();
    await writer.close();
    const bytes = Buffer.from(JSON.stringify(before.state) + ' '.repeat(16 * 1024 * 1024));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const db = new Sqlite(filename);
    try {
      db.prepare('UPDATE checkpoints SET snapshot_json=?,snapshot_hash=?').run(
        compressStoredJson(bytes),
        digest,
      );
      db.prepare('UPDATE projection_generations SET digest=?').run(digest);
      const first = await open('first');
      const request = seedSession(first.epoch, 's1' as SessionId, agent, 'as1' as AgentSessionId, 'one');
      await first.commit(request);
      const one = await first.snapshot();
      await first.close();
      const check = () =>
        db
          .prepare(
            'SELECT scope_key,CAST(through_position AS TEXT) AS position FROM checkpoints ORDER BY scope_key',
          )
          .all();
      expect(check()).toEqual([
        { scope_key: 'global', position: before.state.through },
        { scope_key: 'global.delta', position: one.state.through },
      ]);
      const second = await open('second');
      expect(await second.snapshot()).toEqual(one);
      expect((await second.commit({ ...request, hostEpoch: second.epoch })).deduplicated).toBe(true);
      await second.commit(
        seedSession(second.epoch, 's2' as SessionId, agent, 'as2' as AgentSessionId, 'two'),
      );
      const two = await second.snapshot();
      await second.close();
      expect(check()).toEqual([
        { scope_key: 'global', position: before.state.through },
        { scope_key: 'global.delta', position: two.state.through },
      ]);
      const third = await open('third');
      expect(await third.snapshot()).toEqual(two);
      await third.close();
      db.prepare("UPDATE checkpoints SET snapshot_json=zeroblob(64) WHERE scope_key='global.delta'").run();
      const restored = await open('restored');
      expect(await restored.snapshot()).toEqual(two);
      await restored.close();
    } finally {
      db.close();
    }
  });

  it('rebuilds an incomplete current-version checkpoint from EventLog', async () => {
    const root = await mkdtemp(path.resolve('.tmp/incomplete-checkpoint-'));
    const filename = path.join(root, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'writer', checkpointInterval: 1 });
    await store.commit(request(store.epoch, [workspace(root)]));
    const before = await store.snapshot();
    await store.close();

    const { runIdsBySession: _missing, ...indexes } = before.state.indexes;
    const serialized = JSON.stringify({ ...before.state, indexes });
    const db = new Sqlite(filename);
    try {
      db.prepare('UPDATE checkpoints SET snapshot_json=?,snapshot_hash=? WHERE generation=?').run(
        serialized,
        createHash('sha256').update(serialized).digest('hex'),
        before.generation,
      );
    } finally {
      db.close();
    }

    const reopened = await openSqliteStore({ filename, instanceId: 'reader' });
    try {
      const after = await reopened.snapshot();
      expect(after.generation).toBeGreaterThan(before.generation);
      expect(after.state).toEqual(before.state);
    } finally {
      await reopened.close();
    }
  });

  it('rebuilds a checkpoint whose valid bytes disagree with its generation digest', async () => {
    const root = await mkdtemp(path.resolve('.tmp/checkpoint-generation-digest-'));
    const filename = path.join(root, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'writer', checkpointInterval: 1 });
    await store.commit(request(store.epoch, [workspace(root)]));
    const before = await store.snapshot();
    await store.close();

    const db = new Sqlite(filename);
    try {
      const snapshot = JSON.stringify({
        ...before.state,
        workspaces: { [workspaceId]: { ...before.state.workspaces[workspaceId], rootUri: 'file:///wrong' } },
      });
      const digest = createHash('sha256').update(snapshot).digest('hex');
      db.prepare('UPDATE checkpoints SET snapshot_json=?,snapshot_hash=? WHERE generation=?').run(
        snapshot,
        digest,
        before.generation,
      );
    } finally {
      db.close();
    }

    const reopened = await openSqliteStore({ filename, instanceId: 'reader' });
    try {
      const recovered = await reopened.snapshot();
      expect.soft(recovered.state.workspaces[workspaceId]?.rootUri).toBe(root);
      expect(recovered.generation).toBeGreaterThan(before.generation);
    } finally {
      await reopened.close();
    }
  });

  it('commits, reads, deduplicates, checks OCC, notifies after commit and persists across reopen', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/store-'));
    const filename = path.join(dir, 'runtime.sqlite');
    let store = await openSqliteStore({ filename, instanceId: 'one' });
    try {
      const command = request(store.epoch, [workspace(dir)]);
      const notifications: string[] = [];
      store.subscribe((cursor) => {
        notifications.push(cursor);
        throw new Error('consumer error');
      });
      const first = await store.commit(command);
      expect(first.lastPosition).toBe('1');
      expect(notifications).toEqual(['1']);
      expect(await store.commit(command)).toEqual({ ...first, deduplicated: true });
      await expect(store.commit({ ...command, commandHash: hash('different') })).rejects.toMatchObject({
        code: 'IDEMPOTENCY_CONFLICT',
      });
      const archive = {
        ...workspace(dir),
        type: 'workspace.archived',
        payload: { reason: 'done' },
      } as EventIntent;
      await expect(store.commit(request(store.epoch, [archive]))).rejects.toMatchObject({
        code: 'VERSION_CONFLICT',
      });
      const race = request(store.epoch, [archive], 1);
      const results = await Promise.allSettled([
        store.commit(race),
        store.commit({ ...race, commandId: randomUUID() as CommandId }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await store.head()).toBe('2');
      expect(await store.readStream({ kind: 'workspace', id: workspaceId }, 0, 10)).toHaveLength(2);
      const before = await store.snapshot();
      const epoch = store.epoch;
      await store.close();
      store = await openSqliteStore({ filename, instanceId: 'two' });
      expect(store.epoch).toBe(epoch + 1);
      expect(await store.snapshot()).toEqual(before);
      expect(await store.commit(command)).toMatchObject({ deduplicated: true });
      await expect(store.commit({ ...request(epoch, [archive], 2) })).rejects.toMatchObject({
        code: 'STALE_HOST',
      });
    } finally {
      await store.close();
    }
  });

  it.each(['rebuild', 'close'] as const)(
    'keeps the current generation and checkpoint when the stale worker requests %s',
    async (operation) => {
      const root = await mkdtemp(path.resolve('.tmp/store-stale-generation-'));
      const filename = path.join(root, 'runtime.sqlite');
      const prior = await openSqliteStore({ filename, instanceId: 'prior' });
      let current: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
      try {
        const allocator = new Sqlite(filename);
        try {
          allocator.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('events',?)").run(255n);
        } finally {
          allocator.close();
        }
        const original = request(prior.epoch, [workspace(pathToFileURL(root).href)]);
        await expect(prior.commit(original)).resolves.toMatchObject({ lastPosition: '256' });

        current = await openSqliteStore({ filename, instanceId: 'current', checkpointInterval: 1 });
        expect(current.epoch).toBe(prior.epoch + 1);
        const archive = {
          ...workspace(pathToFileURL(root).href),
          type: 'workspace.archived',
          payload: { reason: 'done' },
        } as EventIntent;
        await expect(current.commit(request(current.epoch, [archive], 1))).resolves.toMatchObject({
          lastPosition: '257',
        });
        await expect(prior.commit(original)).resolves.toMatchObject({ deduplicated: true });
        const before = await current.snapshot();
        const db = new Sqlite(filename, { readonly: true });
        try {
          const activeCheckpoint = db.prepare(
            `SELECT generation,CAST(through_position AS TEXT) position FROM checkpoints
             WHERE generation=(SELECT active_generation FROM projection_meta WHERE singleton=1) AND scope_key='global'`,
          );
          const expected = { generation: before.generation, position: '257' };
          await vi.waitFor(() => expect(activeCheckpoint.get()).toEqual(expected), { timeout: 5000 });
          if (operation === 'rebuild') {
            await expect(prior.rebuild()).rejects.toMatchObject({ code: 'STALE_HOST' });
          } else {
            await prior.close();
          }
          expect(activeCheckpoint.get()).toEqual(expected);
          expect(await current.snapshot()).toEqual(before);
        } finally {
          db.close();
        }
      } finally {
        try {
          await current?.close();
        } finally {
          await prior.close();
        }
      }
    },
  );

  it('rolls back event, receipt, head and projection together on reducer failure and enforces append-only SQL', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/rollback-'));
    const filename = path.join(dir, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'rollback' });
    try {
      const bad = request(store.epoch, [workspace(dir), workspace(dir)]);
      await expect(store.commit(bad)).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
      expect(await store.head()).toBe('0');
      expect(await store.receipt(bad.commandId, bad.commandHash)).toBeNull();
      expect((await store.snapshot()).state.workspaces).toEqual({});
      await store.commit(request(store.epoch, [workspace(dir)]));
      const db = new Sqlite(filename);
      try {
        expect(() => db.prepare('UPDATE events SET event_version=2').run()).toThrow('append-only');
        expect(() => db.prepare('DELETE FROM events').run()).toThrow('append-only');
      } finally {
        db.close();
      }
    } finally {
      await store.close();
    }
  });

  it('rebuilds a generation and reopens a verified online backup', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/backup-'));
    const filename = path.join(dir, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'backup' });
    try {
      await store.commit(request(store.epoch, [workspace(dir)]));
      const original = await store.snapshot();
      const rebuilt = await store.rebuild();
      expect(rebuilt.generation).toBe(2);
      expect((await store.snapshot()).state).toEqual(original.state);
      const destination = path.join(dir, 'backup.sqlite');
      const backup = await store.backup(destination);
      expect(backup.through).toBe('1');
      const backupBytes = await readFile(destination);
      expect(JSON.parse(await readFile(backup.manifestPath, 'utf8'))).toMatchObject({
        databaseSha256: createHash('sha256').update(backupBytes).digest('hex'),
      });
      const restoreFile = path.join(dir, 'restored.sqlite');
      const requests = vi.spyOn(Worker.prototype, 'postMessage');
      try {
        expect(
          await restoreSqliteBackup({
            source: destination,
            destination: restoreFile,
            instanceId: 'restore-verifier',
          }),
        ).toMatchObject({ through: '1', eventCount: 1 });
        const methods = requests.mock.calls.map(([message]) => (message as { method: string }).method);
        expect(methods).toContain('backupCoverage');
        expect(methods).not.toContain('readGlobal');
      } finally {
        requests.mockRestore();
      }
      const restored = await openSqliteStore({ filename: restoreFile, instanceId: 'restore' });
      try {
        expect((await restored.snapshot()).state).toEqual(original.state);
        expect((await restored.verify()).quickCheck).toBe('ok');
      } finally {
        await restored.close();
      }
    } finally {
      await store.close();
    }
  });

  it('keeps the winning backup intact when independent workers publish to the same destination', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/concurrent-backup-'));
    const first = await openSqliteStore({ filename: path.join(dir, 'first.sqlite'), instanceId: 'first' });
    try {
      const second = await openSqliteStore({
        filename: path.join(dir, 'second.sqlite'),
        instanceId: 'second',
      });
      try {
        await first.commit(request(first.epoch, [workspace(dir)]));
        for (let attempt = 0; attempt < 3; attempt++) {
          const filename = path.join(dir, `backup-${attempt}.sqlite`);
          const results = await Promise.allSettled([first.backup(filename), second.backup(filename)]);
          expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
          const winner = results[0].status === 'fulfilled' ? 0 : 1;
          expect(results[1 - winner]).toMatchObject({
            status: 'rejected',
            reason: { code: 'DESTINATION_EXISTS' },
          });
          const restored = await restoreSqliteBackup({
            source: filename,
            destination: path.join(dir, `restored-${attempt}`, 'runtime.sqlite'),
            instanceId: 'restore',
          });
          expect(restored).toMatchObject({ through: winner === 0 ? '1' : '0', eventCount: 1 - winner });
        }
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  });

  it('publishes a backup only when the projection and SQLite snapshot cover the same EventLog head', async () => {
    const root = await mkdtemp(path.resolve('.tmp/store-stale-backup-'));
    const filename = path.join(root, 'runtime.sqlite');
    const prior = await openSqliteStore({ filename, instanceId: 'prior' });
    let current: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
    try {
      current = await openSqliteStore({ filename, instanceId: 'current' });
      const empty = path.join(root, 'empty.sqlite');
      await expect(prior.backup(empty)).resolves.toMatchObject({ through: '0' });
      await expect(
        restoreSqliteBackup({
          source: empty,
          destination: path.join(root, 'restore-empty', 'runtime.sqlite'),
          instanceId: 'restore-empty',
        }),
      ).resolves.toMatchObject({ through: '0', eventCount: 0 });

      await expect(
        current.commit(request(current.epoch, [workspace(pathToFileURL(root).href)])),
      ).resolves.toMatchObject({
        lastPosition: '1',
      });
      const output = await mkdtemp(path.join(root, 'output-'));
      const destination = path.join(output, 'backup.sqlite');
      await expect(prior.backup(destination)).rejects.toMatchObject({ code: 'INVALID_BACKUP' });
      expect(await readdir(output)).toEqual([]);
      await expect(current.backup(destination)).resolves.toMatchObject({ through: '1' });
      await expect(
        restoreSqliteBackup({
          source: destination,
          destination: path.join(root, 'restore-current', 'runtime.sqlite'),
          instanceId: 'restore-current',
        }),
      ).resolves.toMatchObject({ through: '1', eventCount: 1 });
    } finally {
      try {
        await current?.close();
      } finally {
        await prior.close();
      }
    }
  });

  it.each(['an unknown event version', 'an invalid event payload'])(
    'rejects a backup with %s before publishing its files',
    async (failure) => {
      const root = await mkdtemp(path.resolve('.tmp/store-invalid-backup-event-'));
      const filename = path.join(root, 'runtime.sqlite');
      const output = await mkdtemp(path.join(root, 'backup-'));
      const store = await openSqliteStore({ filename, instanceId: 'backup-event-check' });
      try {
        const committed = await store.commit(request(store.epoch, [workspace(pathToFileURL(root).href)]));
        const db = new Sqlite(filename);
        try {
          db.exec('DROP TRIGGER events_no_update');
          if (failure === 'an unknown event version') {
            db.prepare('UPDATE events SET event_version=999 WHERE position=?').run(
              BigInt(committed.lastPosition),
            );
          } else {
            db.prepare("UPDATE events SET payload_json='{}' WHERE position=?").run(
              BigInt(committed.lastPosition),
            );
          }
        } finally {
          db.close();
        }
        await expect(store.backup(path.join(output, 'runtime.sqlite'))).rejects.toMatchObject({
          code: 'MIGRATION_REQUIRED',
        });
        expect(await readdir(output)).toEqual([]);
        expect(await store.head()).toBe(committed.lastPosition);
      } finally {
        await store.close();
      }
    },
  );

  it('keeps the old generation after failed rebuild, then switches atomically on success', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/rebuild-failure-'));
    const filename = path.join(dir, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'rebuild-failure' });
    try {
      await store.commit(request(store.epoch, [workspace(dir)]));
      const original = await store.snapshot();
      const db = new Sqlite(filename);
      try {
        db.exec(
          "CREATE TRIGGER reject_rebuild BEFORE INSERT ON checkpoints WHEN NEW.generation>1 BEGIN SELECT RAISE(ABORT,'test projection failure'); END",
        );
        await expect(store.rebuild()).rejects.toThrow('test projection failure');
        expect(await store.snapshot()).toEqual(original);
        expect(
          db.prepare("SELECT COUNT(*) value FROM projection_generations WHERE status='active'").get()!.value,
        ).toBe(1);
        const checkpoints = db.prepare('SELECT generation FROM checkpoints ORDER BY generation');
        expect(checkpoints.all()).toEqual([{ generation: original.generation }]);
        db.exec('DROP TRIGGER reject_rebuild');
        const rebuilt = await store.rebuild();
        expect((await store.snapshot()).state).toEqual(original.state);
        expect(checkpoints.all()).toEqual([{ generation: rebuilt.generation }]);
        expect(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum).toBe(2);
      } finally {
        db.close();
      }
    } finally {
      await store.close();
    }
  });

  it('rolls back SQL projector failures and preserves positions above the JS safe-integer limit', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/positions-'));
    const filename = path.join(dir, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'positions' });
    try {
      const db = new Sqlite(filename);
      try {
        db.exec(
          "CREATE TRIGGER reject_workspace BEFORE INSERT ON workspaces BEGIN SELECT RAISE(ABORT,'test SQL projector failure'); END",
        );
        const cmd = request(store.epoch, [workspace(dir)]);
        await expect(store.commit(cmd)).rejects.toMatchObject({ code: 'PROJECTION_FAILED' });
        expect(await store.head()).toBe('0');
        expect(await store.receipt(cmd.commandId, cmd.commandHash)).toBeNull();
        db.exec('DROP TRIGGER reject_workspace');
        db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('events',?)").run(9007199254740992n);
      } finally {
        db.close();
      }
      const receipt = await store.commit(request(store.epoch, [workspace(dir)]));
      expect(receipt.lastPosition).toBe('9007199254740993');
      expect((await store.readGlobal('0' as EventPosition, receipt.lastPosition, 10))[0]!.position).toBe(
        '9007199254740993',
      );
      const allocator = new Sqlite(filename);
      try {
        allocator.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='events'").run(9223372036854775806n);
      } finally {
        allocator.close();
      }
      const archive = {
        ...workspace(dir),
        type: 'workspace.archived',
        payload: { reason: 'capacity test' },
      } as EventIntent;
      expect((await store.commit(request(store.epoch, [archive], 1))).lastPosition).toBe(
        '9223372036854775807',
      );
      await expect(
        store.commit(request(store.epoch, [{ ...archive, id: randomUUID() as EventId }], 2)),
      ).rejects.toMatchObject({ code: 'STORAGE_CAPACITY' });
      const snapshot = await store.snapshot();
      await store.rebuild();
      expect((await store.snapshot()).state).toEqual(snapshot.state);
    } finally {
      await store.close();
    }
  });

  it('restores business rows, stream heads and command receipts from EventLog after derived caches are removed', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/recovery-'));
    const filename = path.join(dir, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'recovery' });
    try {
      const original = request(store.epoch, [workspace(dir)]);
      const receipt = await store.commit(original);
      const db = new Sqlite(filename);
      try {
        db.exec(
          'DELETE FROM workspaces; DELETE FROM checkpoints; DELETE FROM event_streams; DELETE FROM command_receipts;',
        );
      } finally {
        db.close();
      }
      await store.rebuild();
      expect((await store.snapshot()).state.workspaces[workspaceId]!.rootUri).toBe(dir);
      expect(await store.commit(original)).toEqual({ ...receipt, deduplicated: true });
      const archive = {
        ...workspace(dir),
        type: 'workspace.archived',
        payload: { reason: 'recovered' },
      } as EventIntent;
      expect((await store.commit(request(store.epoch, [archive], 1))).lastPosition).toBe('2');
    } finally {
      await store.close();
    }
  });

  it('shares the exact SQLite stream head between readers and commit version checks', async () => {
    const root = await mkdtemp(path.resolve('.tmp/stream-head-count-'));
    const filename = path.join(root, 'runtime.sqlite');
    const store = await openSqliteStore({ filename, instanceId: 'stream-head-count' });
    const stream = { kind: 'workspace', id: workspaceId } as const;
    const db = new Sqlite(filename);
    try {
      expect(await store.streamHeads([stream])).toEqual([{ stream, lastSeq: 0 }]);
      await store.commit(request(store.epoch, [workspace(root)]));
      const before = await store.snapshot();
      const archive: EventIntent = {
        ...workspace(root),
        type: 'workspace.archived',
        scope: { kind: 'workspace', workspaceId },
        payload: { reason: 'stream head boundary' },
      };
      const updateHead = db.prepare('UPDATE event_streams SET last_seq=? WHERE scope_kind=? AND stream_id=?');
      const atCapacity = Number.MAX_SAFE_INTEGER;
      updateHead.run(BigInt(atCapacity), stream.kind, stream.id);
      expect(await store.streamHeads([stream])).toEqual([{ stream, lastSeq: atCapacity }]);
      await expect(store.commit(request(store.epoch, [archive], atCapacity))).rejects.toMatchObject({
        code: 'STORAGE_CAPACITY',
      });

      updateHead.run(BigInt(atCapacity) + 2n, stream.kind, stream.id);
      const retry = request(store.epoch, [archive], 1);
      await expect.soft(store.streamHeads([stream])).rejects.toMatchObject({ code: 'STORAGE_CAPACITY' });
      await expect.soft(store.commit(retry)).rejects.toMatchObject({ code: 'STORAGE_CAPACITY' });
      expect(await store.snapshot()).toEqual(before);
      expect(await store.head()).toBe(before.state.through);
      expect(await store.receipt(retry.commandId, retry.commandHash)).toBeNull();

      updateHead.run(1n, stream.kind, stream.id);
      expect((await store.commit(retry)).events[0]?.streamSeq).toBe(2);
      expect(await store.streamHeads([stream])).toEqual([{ stream, lastSeq: 2 }]);
    } finally {
      db.close();
      await store.close();
    }
  });
});

const legacyBackupManifestVariations = [
  'without indexes or teams',
  'without teams',
  'without searches',
  'without a digest',
  'without a bundle or digest',
] as const;
it.each(legacyBackupManifestVariations)(
  'rejects a retired backup %s before publishing anything',
  async (variant) => {
    const root = await mkdtemp(path.resolve('.tmp/m3c-legacy-backup-'));
    const store = await openSqliteStore({
      filename: path.join(root, 'source.sqlite'),
      instanceId: randomUUID(),
    });
    try {
      await store.commit(request(store.epoch, [workspace(root)]));
      const original = (await store.snapshot()).state;
      const { teams: _teams, ...preTeam } = original;
      const { indexes: _indexes, ...preIndexes } = preTeam;
      const { searches: _searches, ...preSearches } = original;
      const source = path.join(root, 'backup.sqlite');
      await store.backup(source);
      const manifest = JSON.parse(await readFile(source + '.manifest.json', 'utf8')) as Record<
        string,
        unknown
      >;
      switch (variant) {
        case 'without indexes or teams':
          manifest.stateDigest = hash(preIndexes);
          break;
        case 'without teams':
          manifest.stateDigest = hash(preTeam);
          break;
        case 'without searches':
          manifest.stateDigest = hash(preSearches);
          break;
        case 'without a digest':
          manifest.version = 2;
          delete manifest.stateDigest;
          break;
        case 'without a bundle or digest':
          manifest.version = 1;
          manifest.artifactIds = [];
          delete manifest.artifacts;
          delete manifest.stateDigest;
          break;
      }
      await writeFixtureBackupManifest(source, manifest);
      const target = await mkdtemp(path.join(root, 'restore-'));
      const destination = path.join(target, 'runtime.sqlite');
      await expect(
        restoreSqliteBackup({ source, destination, instanceId: randomUUID() }),
      ).rejects.toMatchObject({
        code: 'INVALID_BACKUP',
        message: variant.startsWith('without a ')
          ? 'unsupported backup manifest version'
          : 'restored state digest mismatch',
      });
      expect(await readdir(target)).toEqual([]);
    } finally {
      await store.close();
    }
  },
);

it.each(['todo_write', 'skill'] as const)('reads session pages with %s', async (toolName) => {
  const dir = await mkdtemp(path.resolve('.tmp/session-details-'));
  expect(readWorkspaceSessionPreview(dir)).toEqual([]);
  const dataDir = path.join(dir, '.saturn');
  await mkdir(dataDir);
  const filename = path.join(dataDir, 'runtime.sqlite');
  const store = await openSqliteStore({
    filename,
    instanceId: randomUUID(),
  });
  try {
    const sessionId = 's-det' as SessionId;
    const agentId = 'a-det' as AgentId;
    const agentSessionId = 'as-det' as AgentSessionId;
    const run1Id = 'r-det-1' as RunId;
    const turn1Id = 't-det-1' as TurnId;
    const msg1Id = 'm-det-1' as MessageId;
    const step1Id = 'st-det-1' as StepId;
    const asst1Id = 'ma-det-1' as MessageId;
    const call1Id = 'tc-det-1' as ToolCallId;
    const tool1Id = 'mt-det-1' as MessageId;
    const attempt1Id = 'att-det-1' as import('@saturn-universe/core').AttemptId;
    const run2Id = 'r-det-2' as RunId;
    const turn2Id = 't-det-2' as TurnId;
    const msg2Id = 'm-det-2' as MessageId;
    const todos = [{ id: '1', content: 'Task one', status: 'in_progress' }];
    const toolArguments: JsonValue =
      toolName === 'todo_write' ? { todos } : { action: 'load', skill: 'docs' };
    const document = '文'.repeat(96_000);
    const toolData: JsonValue = toolName === 'todo_write' ? { kind: 'todo_write', todos } : { document };

    const makeEvent = <T extends EventIntent['type']>(
      type: T,
      scope: EventIntent['scope'],
      payload: Extract<EventIntent, { type: T }>['payload'],
    ): EventIntent =>
      ({
        id: randomUUID() as EventId,
        type,
        eventVersion: 1,
        scope,
        occurredAt: time,
        causationId: null,
        payload,
      }) as EventIntent;

    const sessionScope = { kind: 'session' as const, workspaceId, sessionId };
    const agentCreateScope = {
      kind: 'agent_session' as const,
      workspaceId,
      sessionId,
      agentId,
      agentSessionId,
    };
    const agentRun1Scope = { ...agentCreateScope, runId: run1Id };
    const run1Scope = { kind: 'run' as const, workspaceId, sessionId, runId: run1Id };
    const run2Scope = { kind: 'run' as const, workspaceId, sessionId, runId: run2Id };
    const agentRun2Scope = { ...agentCreateScope, runId: run2Id };

    const cfg: RunConfig = {
      modeRef: 'm1',
      model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
      policyVersion: '1',
      toolSetVersion: '1',
      limits: {
        maxModelAttempts: 10,
        maxToolCalls: 10,
        maxSteps: 10,
        maxTotalTokens: 10000,
        wallTimeMs: 60000,
        modelTimeoutMs: 10000,
        toolTimeoutMs: 10000,
        maxParallelTools: 2,
      },
      retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
      responses: { storage: 'local_stateless' },
    };

    const reqId = 'req-det-1' as import('@saturn-universe/core').RequestId;
    const binding = {
      profileId: 'p',
      profileRevision: '1',
      endpointFingerprint: 'fp',
      credentialScopeRef: 'cred',
      modelId: 'm',
      codecId: 'saturn-responses',
      codecVersion: 1,
      compatibilityKey: 'ck',
      capabilityDigest: 'cd',
    };
    const modelReq = {
      id: reqId,
      callGroupId: 'cg-1',
      attempt: 1,
      agentSessionId,
      runId: run1Id,
      turnId: turn1Id,
      model: cfg.model,
      binding,
      responses: {
        version: 1 as const,
        binding,
        epochId: 'ep-1',
        decision: { kind: 'new' as const },
        fullInputDigest: hash([]),
        configurationDigest: 'cfg',
        replaySources: [],
        transport: { kind: 'local_replay' as const },
      },
      responsesOptions: cfg.responses,
      output: { kind: 'text' as const },
      maxOutputTokens: 100,
      budget: { estimatedInputTokens: 10, reservedTotalTokens: 110, accuracy: 'tokenizer' as const },
      context: { surfaceSeq: 4, selectedMessageIds: [], assemblyHash: 'ah', providerVersions: {} },
    };
    const fcItem = {
      kind: 'function_call' as const,
      value: {
        type: 'function_call' as const,
        id: 'fc-1',
        call_id: 'pc-1',
        name: toolName,
        arguments: JSON.stringify(toolArguments),
      },
    };
    const modelResp = {
      requestId: reqId,
      providerResponseId: 'resp-1',
      content: [],
      toolCalls: [
        {
          outputIndex: 0,
          providerCallId: 'pc-1',
          toolName,
          arguments: {
            kind: 'json' as const,
            value: toolArguments,
          },
        },
      ],
      turnDisposition: 'tool_calls' as const,
      finishReason: 'tool_calls' as const,
      usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' as const },
      continuation: {
        version: 1 as const,
        protocol: 'openai-responses' as const,
        binding,
        epochId: 'ep-1',
        responseId: 'resp-1',
        sourceRequestId: reqId,
        requestInputDigest: modelReq.responses.fullInputDigest,
        configurationDigest: 'cfg',
        outputItems: [fcItem],
        outputDigest: hash([fcItem.value]),
        providerMetadata: { reasoningSummary: 'Check the requested tool' },
        capture: { source: 'wire_json' as const, complete: true as const },
      },
    };
    const call = {
      id: call1Id,
      assistantMessageId: asst1Id,
      providerCallId: 'pc-1',
      callIndex: 0,
      toolName,
      toolVersion: '1',
      arguments: {
        kind: 'json' as const,
        value: toolArguments,
      },
    };
    const toolResult = {
      toolCallId: call1Id,
      effect: 'none' as const,
      outcome: {
        status: 'success' as const,
        content: [{ type: 'text' as const, text: 'updated' }],
        data: toolData,
      },
    };

    await store.commit({
      commandId: randomUUID() as CommandId,
      commandHash: hash('init'),
      correlationId: 'test',
      actor: { kind: 'user', id: 'test' },
      hostEpoch: store.epoch,
      expected: [
        { stream: { kind: 'workspace', id: workspaceId }, lastSeq: 0 },
        { stream: { kind: 'session', id: sessionId }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: agentSessionId }, lastSeq: 0 },
      ],
      events: [
        workspace(pathToFileURL(dir).href),
        makeEvent(
          'agent.created',
          { kind: 'workspace', workspaceId },
          {
            agent: {
              id: agentId,
              workspaceId,
              role: 'main',
              defaultScope: 'session',
              modeRef: 'm1',
              createdAt: time,
            },
          },
        ),
        makeEvent('session.created', sessionScope, {
          session: { id: sessionId, workspaceId, title: 'Details', status: 'open', createdAt: time },
        }),
        makeEvent('agent_session.created', agentCreateScope, {
          agentSession: {
            id: agentSessionId,
            workspaceId,
            agentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: time,
          },
        }),
        makeEvent('session.agent.bound', sessionScope, {
          binding: { sessionId, agentId, agentSessionId, role: 'main' },
        }),
      ],
    });

    expect(await store.sessionDetails(sessionId)).toMatchObject({
      id: sessionId,
      runCount: 0,
      turnCount: 0,
      todos: [],
    });

    await store.commit({
      commandId: randomUUID() as CommandId,
      commandHash: hash('run1'),
      correlationId: 'test',
      actor: { kind: 'user', id: 'test' },
      hostEpoch: store.epoch,
      expected: [
        { stream: { kind: 'run', id: run1Id }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: agentSessionId }, lastSeq: 1 },
      ],
      events: [
        makeEvent('run.created', run1Scope, {
          runId: run1Id,
          inputMessageId: msg1Id,
          workingDirectoryUri: dir,
        }),
        makeEvent('run.agent.attached', run1Scope, {
          membership: { runId: run1Id, agentId, agentSessionId, role: 'main', config: cfg },
        }),
        makeEvent('turn.queued', agentRun1Scope, { turnId: turn1Id, ordinal: 1, inputMessageId: msg1Id }),
        makeEvent('message.user.added', agentRun1Scope, {
          message: {
            id: msg1Id,
            agentSessionId,
            runId: run1Id,
            turnId: turn1Id,
            role: 'user',
            content: [{ type: 'text', text: 'hi' }],
          },
        }),
        makeEvent('run.started', run1Scope, { startedAt: time }),
        makeEvent('turn.started', agentRun1Scope, { turnId: turn1Id, startedAt: time }),
        makeEvent('step.started', agentRun1Scope, {
          step: { id: step1Id, turnId: turn1Id, ordinal: 1, kind: 'model', status: 'running' },
        }),
        makeEvent('model.requested', agentRun1Scope, { stepId: step1Id, request: modelReq }),
        makeEvent('model.responded', agentRun1Scope, { stepId: step1Id, response: modelResp }),
        makeEvent('message.assistant.added', agentRun1Scope, {
          requestId: reqId,
          message: {
            id: asst1Id,
            agentSessionId,
            runId: run1Id,
            turnId: turn1Id,
            role: 'assistant',
            content: [],
            toolCalls: [call],
          },
        }),
        makeEvent('step.completed', agentRun1Scope, { stepId: step1Id }),
        makeEvent('tool.call.requested', agentRun1Scope, {
          turnId: turn1Id,
          call,
          executionKey: 'ek-1',
          policyVersion: '1',
          definition: {
            name: toolName,
            version: '1',
            description: toolName,
            inputSchema: { type: 'object' },
            source: { kind: 'builtin' },
            effects: 'read',
            supportsIdempotencyKey: false,
            supportsReconcile: false,
            concurrency: 'serial_per_run',
            timeoutMs: 10000,
          },
        }),
        makeEvent('step.started', agentRun1Scope, {
          step: { id: 'st-det-2' as StepId, turnId: turn1Id, ordinal: 2, kind: 'tool', status: 'running' },
        }),
        makeEvent('tool.call.started', agentRun1Scope, {
          attempt: {
            id: attempt1Id,
            toolCallId: call1Id,
            stepId: 'st-det-2' as StepId,
            number: 1,
            executionKey: 'ek-1',
            executorInstanceId: 'exec',
            hostEpoch: store.epoch,
            startedAt: time,
          },
        }),
        makeEvent('tool.call.completed', agentRun1Scope, { attemptId: attempt1Id, result: toolResult }),
        makeEvent('step.completed', agentRun1Scope, { stepId: 'st-det-2' as StepId }),
        makeEvent('tool.call.settled', agentRun1Scope, {
          message: {
            id: tool1Id,
            agentSessionId,
            runId: run1Id,
            turnId: turn1Id,
            role: 'tool',
            result: toolResult,
          },
        }),
        makeEvent('turn.interrupted', agentRun1Scope, {
          turnId: turn1Id,
          reason: 'cancelled',
          usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
          unresolvedCallIds: [],
        }),
        makeEvent('run.cancel_requested', run1Scope, { reason: 'done' }),
        makeEvent('run.cancelled', run1Scope, { reason: 'done', unresolvedCallIds: [] }),
      ],
    });

    const allocator = new Sqlite(filename);
    try {
      allocator.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='events'").run(9007199254740992n);
    } finally {
      allocator.close();
    }
    const nextRun = await store.commit({
      commandId: randomUUID() as CommandId,
      commandHash: hash('run2'),
      correlationId: 'test',
      actor: { kind: 'user', id: 'test' },
      hostEpoch: store.epoch,
      expected: [
        { stream: { kind: 'run', id: run2Id }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: agentSessionId }, lastSeq: 16 },
      ],
      events: [
        makeEvent('run.created', run2Scope, {
          runId: run2Id,
          inputMessageId: msg2Id,
          workingDirectoryUri: dir,
        }),
        makeEvent('run.agent.attached', run2Scope, {
          membership: { runId: run2Id, agentId, agentSessionId, role: 'main', config: cfg },
        }),
        makeEvent('turn.queued', agentRun2Scope, { turnId: turn2Id, ordinal: 2, inputMessageId: msg2Id }),
        makeEvent('message.user.added', agentRun2Scope, {
          message: {
            id: msg2Id,
            agentSessionId,
            runId: run2Id,
            turnId: turn2Id,
            role: 'user',
            content: [{ type: 'text', text: 'next' }],
          },
        }),
      ],
    });

    expect(await store.sessionDetails(sessionId)).toMatchObject({
      id: sessionId,
      runCount: 2,
      turnCount: 2,
      stepCount: 2,
      mainTurn: { ordinal: 1, status: 'interrupted' },
      ...(toolName === 'todo_write' ? { todos } : {}),
    });
    const newest = await store.sessionHistory({ type: 'session.history', sessionId, limit: 1 });
    expect(newest).toMatchObject({ messages: [{ id: msg2Id, role: 'user', text: 'next' }] });
    if (!('messages' in newest) || !newest.nextBefore) throw new Error('Expected another history page');
    expect(newest.nextBefore).toBe(nextRun.lastPosition);
    expect(BigInt(newest.nextBefore)).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER));
    expect(
      await store.sessionHistory({
        type: 'session.history.message',
        sessionId,
        position: newest.messages[0]!.position as EventPosition,
        offset: 2,
      }),
    ).toMatchObject({ id: msg2Id, role: 'user', text: 'xt' });
    const older = await store.sessionHistory({
      type: 'session.history',
      sessionId,
      limit: MAX_SESSION_HISTORY_PAGE_SIZE,
      through: newest.through,
      before: newest.nextBefore as EventPosition,
    });
    const toolHistory = {
      id: tool1Id,
      role: 'tool',
      toolCallId: call1Id,
      toolName,
      toolStatus: 'success',
      toolArguments: JSON.stringify(toolArguments),
      toolOutput: 'updated',
    };
    const beforeTool = [
      { id: msg1Id, role: 'user', text: 'hi' },
      { id: reqId, role: 'thinking', text: 'Check the requested tool' },
    ];
    if (toolName === 'skill') {
      expect(older).toMatchObject({ messages: [toolHistory] });
      if (!('messages' in older) || !older.nextBefore) throw new Error('Expected continuation after tool');
      expect(older.nextBefore).toBe(older.messages[0]?.position);
      expect(older.messages[0]?.toolData).toEqual({ document });
      expect(
        await store.sessionHistory({
          type: 'session.history',
          sessionId,
          limit: MAX_SESSION_HISTORY_PAGE_SIZE,
          through: older.through,
          before: older.nextBefore as EventPosition,
        }),
      ).toMatchObject({ messages: beforeTool });
    } else {
      expect(older).toMatchObject({ messages: [...beforeTool, toolHistory] });
    }
    if (!('messages' in older)) throw new Error('Expected history page');
    expect(
      await store.sessionHistory({
        type: 'session.history.message',
        sessionId,
        position: older.messages.at(-1)!.position as EventPosition,
        offset: 0,
      }),
    ).toMatchObject(toolHistory);

    const exportThrough = await store.head();
    const firstExportPage = await store.sessionExport({ type: 'session.export', sessionId, limit: 1 });
    const workerAgentId = 'ag-worker-det' as AgentId;
    const workerSessionId = 'as-worker-det' as AgentSessionId;
    const workerScope = {
      kind: 'agent_session',
      workspaceId,
      sessionId,
      agentSessionId: workerSessionId,
      agentId: workerAgentId,
    } as const;
    const workerRun2Scope = {
      ...workerScope,
      runId: run2Id,
    } as const;
    const workerTurnId = 'tn-worker-det' as TurnId;
    const workerMsgId = 'msg-worker-det' as MessageId;
    await store.commit({
      commandId: randomUUID() as CommandId,
      commandHash: hash('worker-export'),
      correlationId: 'test',
      actor: { kind: 'user', id: 'test' },
      hostEpoch: store.epoch,
      expected: [
        { stream: { kind: 'workspace', id: workspaceId }, lastSeq: 2 },
        { stream: { kind: 'run', id: run2Id }, lastSeq: 2 },
        { stream: { kind: 'agent_session', id: workerSessionId }, lastSeq: 0 },
      ],
      events: [
        makeEvent(
          'agent.created',
          { kind: 'workspace', workspaceId },
          {
            agent: {
              id: workerAgentId,
              workspaceId,
              role: 'worker',
              defaultScope: 'session',
              modeRef: 'researcher',
              createdAt: time,
            },
          },
        ),
        makeEvent('agent_session.created', workerScope, {
          agentSession: {
            id: workerSessionId,
            workspaceId,
            agentId: workerAgentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: time,
          },
        }),
        makeEvent('run.agent.attached', run2Scope, {
          membership: {
            runId: run2Id,
            agentId: workerAgentId,
            agentSessionId: workerSessionId,
            role: 'worker',
            config: cfg,
          },
        }),
        makeEvent('turn.queued', workerRun2Scope, {
          turnId: workerTurnId,
          ordinal: 1,
          inputMessageId: workerMsgId,
        }),
        makeEvent('message.user.added', workerRun2Scope, {
          message: {
            id: workerMsgId,
            agentSessionId: workerSessionId,
            runId: run2Id,
            turnId: workerTurnId,
            role: 'user',
            content: [{ type: 'text', text: 'worker finding' }],
          },
        }),
      ],
    });

    const sessions = await store.sessionList({ type: 'session.list', workspaceId, limit: 10 });
    expect(readWorkspaceSessionPreview(dir)).toEqual(sessions);
    expect(readWorkspaceSessionPreview(dir, 1)).toEqual([]);
    expect(readWorkspaceSessionPreview(dir, -1)).toBeUndefined();
    expect(sessions).toMatchObject([
      {
        id: sessionId,
        modeRef: 'm1',
        firstUserMessage: 'hi',
      },
    ]);
    expect(await store.sessionList({ type: 'session.list' })).toEqual(sessions);
    expect(await store.sessionList({ type: 'session.list', workspaceId: 'other' as WorkspaceId })).toEqual(
      [],
    );

    let page = await store.sessionExport({ type: 'session.export', sessionId });
    const exportPages = [page.records];
    while (page.nextAfter) {
      const after = page.nextAfter as EventPosition;
      page = await store.sessionExport({ type: 'session.export', sessionId, after });
      if (page.nextAfter) expect(BigInt(page.nextAfter)).toBeGreaterThan(BigInt(after));
      exportPages.push(page.records);
    }
    if (toolName === 'skill') {
      const toolPage = exportPages.find((items) => items.some((item) => item.kind === 'tool.call.settled'));
      expect(toolPage?.map((item) => item.kind)).toEqual(['tool.call.settled']);
    }
    const records = exportPages.flat();
    expect(
      records.some((record) => record.agentRole === 'main' && record.kind === 'message.user.added'),
    ).toBe(true);
    expect(
      records.some(
        (record) =>
          record.agentRole === 'worker' &&
          record.agentId === workerAgentId &&
          record.kind === 'message.user.added',
      ),
    ).toBe(true);
    for (let i = 1; i < records.length; i += 1) {
      expect(records[i]!.ts >= records[i - 1]!.ts).toBe(true);
    }

    const originalRecords = records.filter((record) => BigInt(record.position) <= BigInt(exportThrough));
    const snapshotRecords = [...firstExportPage.records];
    page = firstExportPage;
    while (page.nextAfter) {
      const after = page.nextAfter as EventPosition;
      const request = { type: 'session.export' as const, sessionId, after, through: exportThrough };
      page = await store.sessionExport(request);
      if (page.nextAfter) expect(BigInt(page.nextAfter)).toBeGreaterThan(BigInt(after));
      snapshotRecords.push(...page.records);
    }
    expect(snapshotRecords.map(({ position }) => position)).toEqual(
      originalRecords.map(({ position }) => position),
    );
    expect(snapshotRecords.map(({ position }) => position)).toContain(nextRun.lastPosition);
    expect(firstExportPage).toHaveProperty('through', exportThrough);
    expect(page).toHaveProperty('through', exportThrough);
    await expect(
      store.sessionExport({
        type: 'session.export',
        sessionId,
        after: '1' as EventPosition,
        through: '0' as EventPosition,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
  } finally {
    await store.close();
  }
  const source = new Sqlite(filename, { readonly: true });
  const send = vi.fn();
  const rootUri = toolName === 'skill' ? 'file:///other' : pathToFileURL(dir).href;
  const db = new Sqlite(':memory:');
  try {
    db.pragma('foreign_keys=OFF');
    const bytes = source.transaction(() => captureHistory(source).encode())();
    const plan = db.transaction(() => buildQueryTables(db, bytes, { rootUri, send }))();
    db.transaction(() => restoreHistory(db, bytes, new Map(), plan))();
    for (const [name, order] of [
      ['events_decoded', 'position'],
      ['model_requests_decoded', 'generation,request_id'],
      ['session_messages_decoded', 'generation,message_id'],
      ['tool_calls_decoded', 'generation,tool_call_id'],
      ['tool_call_outcomes', 'generation,tool_call_id'],
      ['model_attempt_timings', 'position'],
      ['tool_executions_decoded', 'generation,attempt_id'],
    ]) {
      const sql = 'SELECT * FROM ' + name + ' ORDER BY ' + order;
      expect(db.prepare(sql).safeIntegers().all()).toEqual(source.prepare(sql).safeIntegers().all());
    }
    expect(db.prepare('SELECT status,outcome FROM tool_call_outcomes').all()).toContainEqual({
      status: 'settled',
      outcome: 'success',
    });
    expect(db.prepare('SELECT * FROM archive_causes ORDER BY position').safeIntegers().all()).toEqual(
      source.prepare('SELECT * FROM causal_facts ORDER BY position').safeIntegers().all(),
    );
    // Historical correlation IDs live only in the archive. Both causal
    // lookup paths must resolve them before attaching a new command.
    const causal = new CausalIndex(
      (sql) => db.prepare(sql),
      () => BigInt(plan.hot.through as string),
      () => true,
    );
    const original = new CausalIndex((sql) => source.prepare(sql));
    const correlated = source
      .prepare("SELECT event_id,run_id FROM events WHERE event_type='run.started'")
      .all();
    expect(correlated.length).toBeGreaterThan(0);
    for (const row of correlated) {
      const id = row.event_id as EventId;
      const run = String(row.run_id);
      expect(causal.byId(id)).toEqual(original.byId(id));
      expect(causal.latest(run, 'runId', run, 'run.started')).toEqual(
        original.latest(run, 'runId', run, 'run.started'),
      );
    }
    const queryFields = `SELECT run_id,agent_session_id,
      json_extract(config_json,'$.modeRef') mode,
      json_extract(config_json,'$.checkpoint.sourceRunId') source
      FROM run_agents ORDER BY rowid`;
    expect(db.prepare(queryFields).all()).toEqual(source.prepare(queryFields).all());
    expect(db.pragma('foreign_key_check')).toEqual([]);
    const keys = `SELECT t.name AS table_name,
      (SELECT group_concat(name, ',') FROM pragma_index_info(i.name) ORDER BY seqno) AS columns
      FROM sqlite_schema t, pragma_index_list(t.name) i
      WHERE t.type='table' AND i.[unique]=1 AND t.name IN
        ('command_receipts','steps','model_requests','tool_calls','session_messages','tool_executions')
      ORDER BY 1,2`;
    expect(db.prepare(keys).all()).toEqual(source.prepare(keys).all());
    // Update an archived row without changing the referenced payload.
    // The durable overlay must be usable without either the cache or its
    // column functions, including by the full backup/export reader.
    const packed = filename + '.columns';
    const disk = new Sqlite(packed);
    try {
      disk.exec(packedSchema);
      disk.prepare('INSERT INTO saturn_archive VALUES(1,?)').run(bytes);
    } finally {
      disk.close();
    }
    const query = 'SELECT * FROM session_messages_decoded ORDER BY generation,message_id';
    const expectedMessages = source.prepare(query).all();
    for (const hit of [false, true]) {
      const cached = connectHistory(packed, false, 0);
      try {
        expect(usedQueryImage(cached)).toBe(hit);
        cached.pragma('foreign_keys=OFF');
        cached.transaction(() => hydrateArchive(cached)).immediate();
        await pendingQueryImage(cached);
        cached.pragma('foreign_keys=ON');
        expect(cached.prepare(query).all()).toEqual(expectedMessages);
        if (!hit) {
          expect(
            cached.prepare(`SELECT 1 FROM session_messages WHERE message_json LIKE '"saturn-cell:%'`).get(),
          ).toBeDefined();
          cached.exec('UPDATE session_messages SET role=role');
          expect(
            cached
              .prepare(
                `SELECT 1 FROM durable.saturn_overlay WHERE instr(row_data,CAST('saturn-cell:' AS BLOB))>0`,
              )
              .get(),
          ).toBeUndefined();
        }
      } finally {
        cached.close();
      }
    }
    await rm(packed + '.query-cache');
    const complete = openHistoryReader(packed);
    try {
      expect(complete.prepare(query).all()).toEqual(expectedMessages);
      expect(complete.pragma('foreign_key_check')).toEqual([]);
    } finally {
      complete.close();
    }
    const corrupt = new Sqlite(packed);
    try {
      corrupt.exec("INSERT INTO saturn_overlay VALUES('events',1,NULL)");
      expect(() => openHistoryReader(packed)).toThrow('Invalid event archive overlay');
    } finally {
      corrupt.close();
    }
    if (toolName === 'skill') expect(send).not.toHaveBeenCalled();
    else {
      expect(send).toHaveBeenCalledOnce();
      const pages = send.mock.calls[0]![0];
      expect(pages).toMatchObject([{ sessionId: 's-det' }]);
      expect(pages[0].messages).toContainEqual({ role: 'user', text: 'hi' });
      expect(JSON.stringify(pages)).not.toContain('worker finding');
      expect(JSON.stringify(pages)).not.toContain('Check the requested tool');
    }
  } finally {
    db.close();
    source.close();
  }
});

it('writes background checkpoints as BLOB after commit and recovers BLOB and legacy Base64 snapshots', async () => {
  const root = await mkdtemp(path.resolve('.tmp/store-background-checkpoint-'));
  const filename = path.join(root, 'runtime.sqlite');
  const store = await openSqliteStore({ filename, instanceId: 'blob-writer', checkpointInterval: 1 });
  const db = new Sqlite(filename);
  const query = db.prepare('SELECT snapshot_json, CAST(through_position AS TEXT) position FROM checkpoints');
  try {
    db.exec(`CREATE TRIGGER checkpoint_requires_receipt BEFORE INSERT ON checkpoints
      WHEN NEW.through_position>0 AND NOT EXISTS (
        SELECT 1 FROM command_receipts WHERE last_position=NEW.through_position
      ) BEGIN SELECT RAISE(ABORT, 'checkpoint before receipt'); END`);
    const receipt = await store.commit(request(store.epoch, [workspace('file:///' + '資料/'.repeat(1024))]));
    const snapshot = await store.snapshot();
    await vi.waitFor(() => expect(query.get()).toMatchObject({ position: receipt.lastPosition }));
    const stored = query.get()?.snapshot_json;
    expect(Buffer.isBuffer(stored)).toBe(true);
    if (!Buffer.isBuffer(stored)) throw new Error('expected a BLOB checkpoint');
    const json = decompressStoredJson(stored).toString();
    expect(JSON.parse(json)).toEqual(snapshot.state);
    await store.close();

    const reopened = await openSqliteStore({ filename, instanceId: 'blob-reader' });
    try {
      expect(await reopened.snapshot()).toEqual(snapshot);
      expect((await reopened.rebuild()).digest).toBe(hash(snapshot.state));
    } finally {
      await reopened.close();
    }

    const legacy = packStoredJson(json);
    expect(legacy.startsWith('"zstd1:')).toBe(true);
    db.transaction(() => {
      db.exec('ALTER TABLE checkpoints RENAME TO blob_checkpoints');
      db.exec(migration.slice(migration.indexOf('CREATE TABLE checkpoints')));
      db.prepare(
        `INSERT INTO checkpoints SELECT generation,projection_name,scope_key,projection_version,
        through_position,through_stream_seq,?,snapshot_hash FROM blob_checkpoints`,
      ).run(legacy);
      db.exec('DROP TABLE blob_checkpoints; DELETE FROM schema_migrations WHERE version>=8');
    })();
    const migrated = await openSqliteStore({ filename, instanceId: 'legacy-reader' });
    try {
      expect((await migrated.snapshot()).state).toEqual(snapshot.state);
      expect(query.get()?.snapshot_json).toBe(legacy);
    } finally {
      await migrated.close();
    }
  } finally {
    await store.close();
    db.close();
  }
});

it('discards in-flight checkpoints from a rebuilt generation and retains the seed if writeback fails', async () => {
  const root = await mkdtemp(path.resolve('.tmp/store-checkpoint-rebuild-race-'));
  const filename = path.join(root, 'runtime.sqlite');
  const store = await openSqliteStore({ filename, instanceId: 'checkpoint-race', checkpointInterval: 1 });
  const db = new Sqlite(filename);
  try {
    db.exec(`CREATE TRIGGER reject_checkpoint BEFORE INSERT ON checkpoints
      WHEN NEW.through_position>0 BEGIN SELECT RAISE(ABORT,'injected background failure'); END`);
    const writing = store.commit(request(store.epoch, [workspace(root)]));
    const rebuilding = store.rebuild();
    const [receipt, rebuilt] = await Promise.all([writing, rebuilding]);
    expect(rebuilt.through).toBe(receipt.lastPosition);
    const snapshot = await store.snapshot();
    await store.close();
    expect(db.prepare('SELECT generation, through_position FROM checkpoints').all()).toEqual([
      { generation: rebuilt.generation, through_position: 0 },
    ]);
    db.exec('DROP TRIGGER reject_checkpoint');
    const recovered = await openSqliteStore({ filename, instanceId: 'checkpoint-recovery' });
    try {
      expect(await recovered.snapshot()).toEqual(snapshot);
    } finally {
      await recovered.close();
    }
  } finally {
    await store.close();
    db.close();
  }
});

it('flushes an up-to-date checkpoint on clean close when deferred by larger checkpointInterval', async () => {
  const root = await mkdtemp(path.resolve('.tmp/store-close-checkpoint-'));
  const filename = path.join(root, 'runtime.sqlite');
  const store = await openSqliteStore({ filename, instanceId: 'close-ckpt-1', checkpointInterval: 2048 });
  const scope = { kind: 'workspace', workspaceId } as const;
  try {
    const batch: EventIntent[] = [workspace(pathToFileURL(root).href)];
    for (let i = 1; i < 256; i += 1) {
      batch.push({
        id: randomUUID() as EventId,
        type: 'agent.created',
        eventVersion: 1,
        scope,
        occurredAt: time,
        causationId: null,
        payload: {
          agent: {
            id: `w-${i}` as AgentId,
            workspaceId,
            role: 'worker',
            defaultScope: 'session',
            modeRef: 'researcher',
            createdAt: time,
          },
        },
      });
    }
    await store.commit(request(store.epoch, batch));

    const beforeClose = new Sqlite(filename, { readonly: true });
    try {
      const ckpt = beforeClose
        .prepare("SELECT CAST(through_position AS TEXT) throughPos FROM checkpoints WHERE scope_key='global'")
        .get() as { throughPos?: string } | undefined;
      expect(ckpt?.throughPos).toBe('0');
    } finally {
      beforeClose.close();
    }
  } finally {
    await store.close();
  }

  const db = new Sqlite(filename, { readonly: true });
  try {
    const ckpt = db
      .prepare("SELECT CAST(through_position AS TEXT) throughPos FROM checkpoints WHERE scope_key='global'")
      .get() as { throughPos?: string } | undefined;
    expect(ckpt?.throughPos).toBe('256');
  } finally {
    db.close();
  }

  const reopened = await openSqliteStore({ filename, instanceId: 'close-ckpt-2' });
  try {
    const snap = await reopened.snapshot();
    expect(snap.state.through).toBe('256');
    expect(snap.state.workspaces[workspaceId]).toBeDefined();
  } finally {
    await reopened.close();
  }
});

it('keeps the latest session time across image reuse, replay, out-of-order appends and rollback', async () => {
  const dir = await mkdtemp(path.resolve('.tmp/archive-clock-'));
  const filename = path.join(dir, 'runtime.sqlite');
  const original = await openSqliteStore({ filename, instanceId: 'clock' });
  const sessionId = 'clock' as SessionId;
  try {
    const agentId = 'clock-agent' as AgentId;
    await original.commit(seedAgent(original.epoch, 'file:///clock', agentId));
    await original.commit(
      seedSession(original.epoch, sessionId, agentId, 'as-clock' as AgentSessionId, 'Clock'),
    );
  } finally {
    await original.close();
  }
  await compactSqliteHistory(filename);
  const later = '2026-11-11T00:00:00.000Z';
  for (const hit of [false, true]) {
    const db = connectHistory(filename, false, 0);
    try {
      expect(usedQueryImage(db)).toBe(hit);
      db.pragma('foreign_keys=OFF');
      db.transaction(() => hydrateArchive(db)).immediate();
      await pendingQueryImage(db);
      const updated = () =>
        readSessionList(db, undefined, 1, { type: 'session.list', workspaceId })[0]?.updatedAt;
      expect(updated()).toBe(hit ? later : time);
      expect(
        db.prepare("SELECT name FROM sqlite_schema WHERE name='archive_session_time'").get(),
      ).toBeUndefined();
      const fields = db
        .prepare('PRAGMA table_info(events)')
        .all()
        .map((row) => String(row.name));
      const source = db
        .prepare('SELECT * FROM events_decoded WHERE session_id=? ORDER BY position LIMIT 1')
        .get(sessionId)!;
      const insert = db.prepare('INSERT INTO events VALUES(' + fields.map(() => '?').join(',') + ')');
      function append(seq: number, at: string) {
        const values: typeof source = {
          ...source,
          position: null,
          stream_seq: seq,
          event_id: randomUUID(),
          command_id: randomUUID(),
          occurred_at: at,
        };
        insert.run(...fields.map((key) => values[key]!));
      }
      if (!hit) {
        append(3, later);
        append(4, time);
        expect(updated()).toBe(later);
        db.exec('BEGIN');
        append(5, '2026-11-14T00:00:00.000Z');
        expect(updated()).toBe('2026-11-14T00:00:00.000Z');
        db.exec('ROLLBACK');
        expect(updated()).toBe(later);
      }
    } finally {
      db.close();
    }
  }
});

it.skipIf(process.platform === 'win32')(
  'publishes streamed cache blocks only after successful verification',
  async () => {
    const { packWhileChecking, readQueryImage } = await import('../dist/archive-image-cache.js');
    const dir = await mkdtemp(path.resolve('.tmp/archive-stream-'));
    const filename = path.join(dir, 'base.sqlite');
    const db = new Sqlite(filename);
    db.exec('CREATE TABLE sample(value BLOB); INSERT INTO sample VALUES(zeroblob(9000000))');
    db.close();
    const fd = openSync(filename, 'r');
    const key = Buffer.alloc(32, 12);
    const plan = { stateHash: 'test', hot: {}, records: {} };
    try {
      await packWhileChecking(filename, key, fd, plan, () => {});
      const cached = readQueryImage(filename, key);
      try {
        expect(cached?.db.prepare('SELECT length(value) n FROM sample').get()?.n).toBe(9000000);
        expect(cached?.plan).toEqual(plan);
      } finally {
        cached?.db.close();
      }
      const before = await readFile(filename + '.query-cache');
      await expect(
        packWhileChecking(filename, key, fd, { ...plan, stateHash: 'invalid' }, () => {
          throw new Error('bad base');
        }),
      ).rejects.toThrow('bad base');
      expect(await readFile(filename + '.query-cache')).toEqual(before);
      expect((await readdir(dir)).sort()).toEqual(['base.sqlite', 'base.sqlite.query-cache']);
    } finally {
      closeSync(fd);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it('reuses the immutable query image, reapplies live rows and ignores damaged or stale images', async () => {
  const dir = await mkdtemp(path.resolve('.tmp/archive-image-'));
  const filename = path.join(dir, 'runtime.sqlite');
  const cache = filename + '.query-cache';
  const original = await openSqliteStore({ filename, instanceId: 'plain' });
  await original.commit(request(original.epoch, [workspace('file:///cached')]));
  await original.close();
  await compactSqliteHistory(filename);
  const check = async (hit: boolean, owner?: string, expectedEvents = 1, verified = hit) => {
    const db = connectHistory(filename, false, 0);
    try {
      expect(usedQueryImage(db)).toBe(hit);
      db.pragma('foreign_keys=OFF');
      db.transaction(() => hydrateArchive(db)).immediate();
      expect(verifiedQueryImage(db)).toBe(verified);
      const envelope = db
        .prepare('SELECT command_hash,actor_json,recorded_at,links_json FROM events_decoded WHERE position=1')
        .get();
      const complete = openHistoryReader(filename);
      try {
        expect(envelope).toEqual(
          complete
            .prepare(
              'SELECT command_hash,actor_json,recorded_at,links_json FROM events_decoded WHERE position=1',
            )
            .get(),
        );
      } finally {
        complete.close();
      }
      const uniqueKeys = db
        .prepare("SELECT name FROM pragma_index_list('events') WHERE [unique]=1")
        .all()
        .map(({ name }) =>
          db
            .prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
            .all(name!)
            .map((c) => c.name)
            .join(','),
        );
      expect(uniqueKeys.sort()).toEqual([
        'command_id,command_event_index',
        'event_id',
        'scope_kind,stream_id,stream_seq',
      ]);
      expect(db.pragma('quick_check')).toEqual([{ quick_check: 'ok' }]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      markQueryImageVerified(db);
      await pendingQueryImage(db);
      expect(db.prepare('SELECT event_type FROM events_decoded WHERE position=1').get()?.event_type).toBe(
        'workspace.created',
      );
      expect(db.prepare('SELECT count(*) AS n FROM events_decoded').get()?.n).toBe(expectedEvents);
      if (owner) {
        expect(db.prepare('SELECT owner_instance_id FROM host_leases').get()?.owner_instance_id).toBe(owner);
      }
      db.prepare('UPDATE host_leases SET owner_instance_id=?').run('changed');
    } finally {
      db.close();
    }
  };
  await check(false);
  const bytes = await readFile(cache);
  await check(true, 'changed');
  expect(await readFile(cache)).toEqual(bytes);
  const update = await openSqliteStore({ filename, instanceId: 'updated', checkpointInterval: 1 });
  try {
    await update.commit(
      request(
        update.epoch,
        [
          {
            id: randomUUID() as EventId,
            type: 'agent.created',
            eventVersion: 1,
            occurredAt: time,
            causationId: null,
            scope: { kind: 'workspace', workspaceId },
            payload: {
              agent: {
                id: 'cache-agent' as AgentId,
                workspaceId,
                role: 'main',
                defaultScope: 'session',
                modeRef: 'm1',
                createdAt: time,
              },
            },
          },
        ],
        1,
      ),
    );
  } finally {
    await update.close();
  }
  // The original image is a verified base. A new agent can be restored with
  // SQLite enforcing constraints, without a second scan of the full archive.
  for (const orphan of [false, true]) {
    const db = connectHistory(filename, false, 0);
    try {
      db.pragma('foreign_keys=ON');
      const hydrate = db.transaction(() => {
        if (orphan)
          db.exec("INSERT INTO durable.saturn_overlay SELECT 'workspaces',rowid,NULL FROM workspaces");
        hydrateArchive(db);
        expect(verifiedQueryImage(db)).toBe(true);
        expect(db.prepare('SELECT 1 FROM agents').get()).toBeDefined();
      });
      if (orphan) expect(() => hydrate.immediate()).toThrow(/FOREIGN KEY/);
      else hydrate.immediate();
      expect(db.inTransaction).toBe(false);
    } finally {
      db.close();
    }
  }
  await check(true, 'updated', 2, false);
  const invalidDigest = Buffer.from(bytes);
  invalidDigest[0] = invalidDigest[0]! ^ 1;
  await writeFile(cache, invalidDigest);
  await check(false, 'changed', 2);
  await writeFile(cache, bytes.subarray(0, 32));
  await check(false, 'changed', 2);
  // A compactor can replace the archive while the next Host prepares its private tables.
  if (process.platform !== 'win32') await rm(cache);
  const stale = connectHistory(filename, false, 0);
  try {
    await compactSqliteHistory(filename);
    expect(() => stale.transaction(() => hydrateArchive(stale)).immediate()).toThrow('Stale query image');
    expect(pendingQueryImage(stale)).toBeUndefined();
  } finally {
    stale.close();
  }
  expect(
    (await readdir(dir)).filter((name) => name.includes('.query-') && !name.endsWith('.query-cache')),
  ).toEqual([]);
  await check(false, 'changed', 2);
  await check(true, 'changed', 2);
  await rm(dir, { recursive: true, force: true });
});

it('writes through a packed history, fences stale writers and restores its backup and plain SQLite export', async () => {
  const dir = await mkdtemp(path.resolve('.tmp/archive-roundtrip-'));
  const filename = path.join(dir, 'runtime.sqlite');
  const original = await openSqliteStore({ filename, instanceId: 'plain' });
  const first = request(original.epoch, [workspace('file:///original')]);
  const receipt = await original.commit(first);
  await original.close();
  await compactSqliteHistory(filename);
  const old = await openSqliteStore({ filename, instanceId: 'first-packed-writer' });
  const current = await openSqliteStore({
    filename,
    instanceId: 'second-packed-writer',
    checkpointInterval: 1,
  });
  const agentId = 'agent-two' as AgentId;
  const event: EventIntent = {
    id: randomUUID() as EventId,
    type: 'agent.created',
    eventVersion: 1,
    occurredAt: time,
    causationId: null,
    scope: { kind: 'workspace', workspaceId },
    payload: {
      agent: {
        id: agentId,
        workspaceId,
        role: 'main',
        defaultScope: 'session',
        modeRef: 'm1',
        createdAt: time,
      },
    },
  };
  const second = request(current.epoch, [event], 1);
  try {
    expect((await current.receipt(first.commandId))?.events).toEqual(receipt.events);
    await expect(old.commit({ ...second, hostEpoch: old.epoch })).rejects.toMatchObject({
      code: 'STALE_HOST',
    });
    await current.commit(second);
  } finally {
    await old.close();
    await current.close();
  }
  const repaired = await openSqliteStore({ filename, instanceId: 'reopened-packed' });
  const backup = path.join(dir, 'backup.sqlite');
  try {
    expect((await repaired.snapshot()).state.agents[agentId]?.modeRef).toBe('m1');
    expect((await repaired.receipt(second.commandId))?.events[0]?.id).toBe(event.id);
    await repaired.backup(backup);
  } finally {
    await repaired.close();
  }
  const restored = path.join(dir, 'restored.sqlite');
  await restoreSqliteBackup({ source: backup, destination: restored, instanceId: 'restore-packed' });
  const exported = path.join(dir, 'query.sqlite');
  await exportSqliteHistory(restored, exported);
  const { DatabaseSync } = await import('node:sqlite');
  const native = new DatabaseSync(exported, { readOnly: true });
  try {
    const indexes = native.prepare("SELECT name,sql FROM sqlite_schema WHERE type='index'").all();
    expect(indexes.map((row) => row.name)).toEqual(
      expect.arrayContaining(['causal_run', 'events_causation', 'events_correlation_position']),
    );
    expect(indexes.find((row) => row.name === 'causal_run')?.sql).not.toContain('AND position>');
    expect(
      native
        .prepare(
          "SELECT coalesce(json_extract(payload_json,'$.workspace.rootUri'),json_extract(payload_json,'$.agent.modeRef')) AS uri FROM events_decoded ORDER BY position",
        )
        .all()
        .map((row) => row.uri),
    ).toEqual(['file:///original', 'm1']);
  } finally {
    native.close();
  }
});

it.each(['idle', 'closed', 'receiving a write'])(
  'compacts a large finished history while the store is %s',
  async (mode) => {
    const dir = await mkdtemp(path.resolve('.tmp/automatic-history-'));
    const filename = path.join(dir, 'runtime.sqlite');
    const seed = await openSqliteStore({ filename, instanceId: 'seed' });
    const first = request(seed.epoch, [workspace('file:///automatic')]);
    await seed.commit(first);
    await seed.close();
    const disk = new Sqlite(filename);
    try {
      // Model unreferenced pages above the maintenance threshold without a slow model run.
      disk.prepare('INSERT INTO blobs(hash,zstd) VALUES(randomblob(32),zeroblob(?))').run(9 * 1024 * 1024);
    } finally {
      disk.close();
    }
    const active = await openSqliteStore({ filename, instanceId: 'auto', autoCompact: true });
    const next = request(
      active.epoch,
      [
        {
          ...workspace('file:///automatic'),
          scope: { kind: 'workspace', workspaceId },
          type: 'workspace.archived',
          payload: { reason: 'finished' },
        },
      ],
      1,
    );
    try {
      if (mode === 'receiving a write') {
        const snapshot = openHistoryReader(filename);
        try {
          expect((await active.commit(next)).lastPosition).toBe('2');
          expect(snapshot.prepare('SELECT MAX(position) AS head FROM events_decoded').get()?.head).toBe(1);
        } finally {
          snapshot.close();
        }
      }
      if (mode === 'closed') await active.close();
      await vi.waitFor(
        () => {
          const probe = new Sqlite(filename, { readonly: true });
          try {
            expect(
              probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='saturn_archive'").get(),
            ).toBeDefined();
          } finally {
            probe.close();
          }
        },
        { timeout: 20000, interval: 50 },
      );
      if (mode === 'idle')
        expect((await active.receipt(first.commandId))?.events[0]?.id).toBe(first.events[0]?.id);
    } finally {
      await active.close();
    }
    const reopened = await openSqliteStore({ filename, instanceId: 'verify' });
    try {
      expect((await reopened.receipt(first.commandId))?.lastPosition).toBe('1');
      if (mode === 'receiving a write')
        expect((await reopened.receipt(next.commandId))?.events[0]?.id).toBe(next.events[0]?.id);
    } finally {
      await reopened.close();
    }
  },
  30000,
);
