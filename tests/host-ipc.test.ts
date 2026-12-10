import { expect, it, vi } from 'vitest';
import { createServer, connect } from 'node:net';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CommandQueue, ReplyWriter } from '../apps/runtime-host/src/ipc.js';
import { acquireOwnership } from '../apps/runtime-host/src/ownership.js';
import { createCommandDispatch } from '../apps/runtime-host/src/command-dispatch.js';
import { decodeCommand } from '@saturn-universe/protocol';
import type { EventPosition, HostCommand, RunId, SessionId } from '@saturn-universe/core';

it('skips disconnected satellite reads queued before the latest selection', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const executed: string[] = [];
  const dispatch = createCommandDispatch({
    epoch: 1,
    async execute(request) {
      executed.push(request.requestId);
      if (request.requestId === 'busy') await gate;
      return {};
    },
    status: vi.fn(),
    prepareIdleShutdown: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn(),
  });
  function read(id: string, connection = new AbortController()) {
    const request = decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: id,
        commandId: id,
        command: { type: 'session.query', sessionId: id },
      }),
    );
    return dispatch.submit(request, connection.signal);
  }
  const busy = read('busy');
  await Promise.resolve();
  const a = new AbortController();
  const b = new AbortController();
  const results = Promise.allSettled([read('A', a), read('B', b), read('C')]);
  a.abort();
  b.abort();
  release();
  await busy;
  expect((await results).map((result) => result.status)).toEqual(['rejected', 'rejected', 'fulfilled']);
  expect(executed).toEqual(['busy', 'C']);
  await dispatch.close();
});

it('serves a read lane while a mutation is blocked and bounds queued work', async () => {
  const mutations = new CommandQueue(2);
  const reads = new CommandQueue(2);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = mutations.submit(async () => {
    await gate;
    return 1;
  });
  const second = mutations.submit(async () => 2);
  await expect(mutations.submit(async () => 3)).rejects.toMatchObject({ code: 'HOST_BUSY' });
  expect(await reads.submit(async () => 'status')).toBe('status');
  release();
  expect(await Promise.all([first, second])).toEqual([1, 2]);
  await Promise.all([mutations.close(), reads.close()]);
  await expect(mutations.submit(async () => 4)).rejects.toMatchObject({ code: 'HOST_CLOSING' });
});

it('serves context and history reads while progress is awaiting storage', async () => {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const stoppedAtProgress = new Promise<void>((resolve) => (started = resolve));
  const dispatch = createCommandDispatch({
    epoch: 1,
    async execute({ command }) {
      if (command.type === 'run.progress') {
        started();
        await gate;
      }
      return command.type;
    },
    status: vi.fn(),
    prepareIdleShutdown: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn(),
  });
  function submit(command: HostCommand) {
    const request = decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID(),
        command,
      }),
    );
    return dispatch.submit(request, new AbortController().signal);
  }
  const runId = 'r' as RunId;
  const progress = submit({ type: 'run.progress', runId, after: '0' as EventPosition, limit: 10 });
  try {
    await stoppedAtProgress;
    const reads = Promise.all([
      submit({ type: 'context.query', runId }),
      submit({ type: 'session.history', sessionId: 's' as SessionId, limit: 10 }),
    ]);
    await expect(reads).resolves.toMatchObject([{ result: 'context.query' }, { result: 'session.history' }]);
  } finally {
    release();
    await progress;
    await dispatch.close();
  }
});

it('writes replies to a real socket with backpressure and survives client disconnect', async () => {
  let finish!: Promise<void>;
  const server = createServer((socket) => {
    socket.on('error', () => {
      /* Client disconnect is intentionally exercised. */
    });
    const writer = new ReplyWriter(socket);
    for (let index = 0; index < 6; index++)
      writer.write({ requestId: String(index), ok: true, result: 'x'.repeat(1024 * 1024) });
    finish = writer.drain().then(() => {
      socket.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('No listen address');
  const socket = connect(address.port, '127.0.0.1');
  await once(socket, 'connect');
  socket.pause();
  await new Promise((resolve) => setImmediate(resolve));
  socket.destroy();
  await finish;
  server.close();
  await once(server, 'close');
});

it('returns HOST_BUSY when a real socket reply queue exceeds its bound', async () => {
  const server = createServer((socket) => {
    socket.on('error', () => {
      /* The saturated peer may close before draining. */
    });
    const writer = new ReplyWriter(socket);
    for (let index = 0; index < 70; index++)
      writer.write({ requestId: String(index), ok: true, result: index });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('No address');
  const socket = connect(address.port, '127.0.0.1');
  let text = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    text += chunk;
  });
  await once(socket, 'end');
  const replies = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(replies).toHaveLength(65);
  expect(replies.slice(0, 64)).toEqual(
    Array.from({ length: 64 }, (_, index) => ({ requestId: String(index), ok: true, result: index })),
  );
  expect(replies[64]).toMatchObject({ requestId: '64', ok: false, error: { code: 'HOST_BUSY' } });
  socket.destroy();
  server.close();
  await once(server, 'close');
});

it('cleans a real ownership process after startup timeout and permits reacquisition', async () => {
  const root = await mkdtemp(path.resolve('.tmp/ownership-'));
  const key = randomUUID();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const timeout = expect(acquireOwnership(key, root, { startupTimeoutMs: 1 })).rejects.toMatchObject({
      code: 'OWNERSHIP_TIMEOUT',
    });
    vi.advanceTimersByTime(1);
    await timeout;
  } finally {
    vi.useRealTimers();
  }
  const owner = await acquireOwnership(key, root);
  await expect(acquireOwnership(key, root)).rejects.toMatchObject({ code: 'WORKSPACE_OWNED' });
  await Promise.all([owner.release(), owner.release()]);
  await owner.lost;
  const next = await acquireOwnership(key, root);
  await next.release();
}, 15000);

it('reports ownership helper spawn failures separately from lock contention', async () => {
  const root = await mkdtemp(path.resolve('.tmp/ownership-helper-'));
  vi.stubEnv(process.platform === 'win32' ? 'SystemRoot' : 'PATH', root);
  try {
    await expect(acquireOwnership(randomUUID(), root)).rejects.toMatchObject({ code: 'OWNERSHIP_FAILED' });
  } finally {
    vi.unstubAllEnvs();
  }
});

it.skipIf(process.platform === 'win32')('reports an inaccessible lock path as a helper failure', async () => {
  const root = await mkdtemp(path.resolve('.tmp/ownership-path-'));
  await expect(acquireOwnership(randomUUID(), path.join(root, 'missing'))).rejects.toMatchObject({
    code: 'OWNERSHIP_FAILED',
  });
});
