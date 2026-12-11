import { expect, it, vi } from 'vitest';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import type { EventPosition, RunId, RunState } from '@saturn-universe/core';
import { maxFrameBytes } from '@saturn-universe/protocol';
import type { ProtocolReply } from '@saturn-universe/protocol';
import { openSqliteStore } from '@saturn-universe/storage';
import { createCommandDispatch } from '../apps/runtime-host/src/command-dispatch.js';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { receiveCommands, ReplyWriter } from '../apps/runtime-host/src/ipc.js';

async function exchange(serve: (socket: Socket) => void, send: (socket: Socket) => void) {
  const peers = new Set<Socket>();
  const server = createServer((socket) => {
    peers.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => peers.delete(socket));
    serve(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('Missing TCP address');
  const socket = connect(address.port, '127.0.0.1');
  let text = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    text += String(chunk);
  });
  try {
    const ended = once(socket, 'end');
    await once(socket, 'connect');
    send(socket);
    await ended;
    return text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ProtocolReply);
  } finally {
    socket.destroy();
    for (const peer of peers) peer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const command = (requestId: string) =>
  JSON.stringify({
    protocolVersion: 1,
    requestId,
    commandId: requestId,
    command: { type: 'host.status' },
  }) + '\n';
const failure = (requestId: string): ProtocolReply => ({
  requestId,
  ok: false,
  error: { code: 'INVALID_COMMAND', message: 'invalid', retryable: false },
});

it('serves the run summary over IPC when the details exceed the frame limit', async () => {
  const root = await mkdtemp(path.resolve('.tmp/run-summary-ipc-'));
  const store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: 'summary' });
  try {
    const runtime = await composeRuntime(store, root);
    const dispatch = createCommandDispatch({
      execute: runtime.handle,
      epoch: store.epoch,
      status: vi.fn(),
      prepareIdleShutdown: vi.fn(),
      shutdown: vi.fn(),
    });
    try {
      const runId = 'large-run' as RunId;
      const state: RunState = {
        runId,
        status: 'failed',
        lastRunSeq: 1,
        throughPosition: '1' as EventPosition,
        activeTurnIds: [],
        blockedTurnIds: [],
        unresolvedCallIds: [],
        modelAttempts: 0,
        toolCallsStarted: 0,
        stepsStarted: 0,
        chargedUsage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
        reservedTokens: 0,
      };
      const readRun = vi.spyOn(store.stateReader, 'run').mockResolvedValue(state);
      const readDetails = vi.spyOn(store, 'runDetails').mockResolvedValue({
        ...state,
        steps: [],
        turns: [],
        turnResults: {},
        tools: [],
        error: { code: 'FAILED', diagnosticId: 'large', message: 'x'.repeat(maxFrameBytes) },
      });
      const request = (type: 'run.summary' | 'run.query') =>
        exchange(
          (socket) => {
            const writer = new ReplyWriter(socket);
            receiveCommands(
              socket,
              writer,
              async (request, connection) => {
                const reply = await dispatch.submit(request, connection);
                setImmediate(() => writer.end());
                return reply;
              },
              failure,
            );
          },
          (socket) => {
            socket.write(
              JSON.stringify({
                protocolVersion: 1,
                requestId: type,
                commandId: type,
                command: { type, runId },
              }) + '\n',
            );
          },
        );
      await expect(request('run.summary')).resolves.toEqual([
        { requestId: 'run.summary', ok: true, result: { runId, status: 'failed' } },
      ]);
      expect(readRun).toHaveBeenCalledExactlyOnceWith(runId);
      expect(readDetails).not.toHaveBeenCalled();
      await expect(request('run.query')).resolves.toMatchObject([
        { requestId: 'run.query', ok: false, error: { code: 'REPLY_TOO_LARGE' } },
      ]);
      expect(readDetails).toHaveBeenCalledExactlyOnceWith(runId);
    } finally {
      await dispatch.close();
      await runtime.close();
    }
  } finally {
    await store.close();
  }
}, 15000);

it('drains accepted replies before the byte-limit terminal error and rejects later writes', async () => {
  const payload = 'x'.repeat(maxFrameBytes - 1024);
  const replies = await exchange(
    (socket) => {
      const writer = new ReplyWriter(socket);
      expect(writer.write({ requestId: 'one', ok: true, result: payload })).toBe(true);
      expect(writer.write({ requestId: 'two', ok: true, result: payload })).toBe(true);
      expect(writer.write({ requestId: 'overflow', ok: true, result: payload })).toBe(false);
      expect(writer.write({ requestId: 'late', ok: true, result: null })).toBe(false);
    },
    () => {},
  );
  expect(replies.map((reply) => reply.requestId)).toEqual(['one', 'two', 'overflow']);
  expect(replies.slice(0, 2).every((reply) => reply.ok && reply.result === payload)).toBe(true);
  expect(replies[2]).toMatchObject({ ok: false, error: { code: 'HOST_BUSY' } });
}, 15000);

it.each([false, true])(
  'rejects an oversized frame once after earlier commands finish (newline=%s)',
  async (newline) => {
    const handled: string[] = [];
    const replies = await exchange(
      (socket) => {
        const writer = new ReplyWriter(socket);
        receiveCommands(
          socket,
          writer,
          async (request) => {
            handled.push(request.requestId);
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { requestId: request.requestId, ok: true, result: 'accepted' };
          },
          failure,
        );
      },
      (socket) => {
        socket.write(command('first'));
        socket.write('x'.repeat(maxFrameBytes + 1) + (newline ? '\n' : ''));
        socket.write(command('after-invalid'));
      },
    );
    expect(handled).toEqual(['first']);
    expect(replies).toEqual([
      { requestId: 'first', ok: true, result: 'accepted' },
      {
        requestId: 'unknown',
        ok: false,
        error: {
          code: 'INVALID_COMMAND',
          message: 'frame too large',
          retryable: false,
        },
      },
    ]);
  },
  15000,
);

it('limits each frame instead of rejecting a chunk containing several valid frames', async () => {
  const padding = ' '.repeat(maxFrameBytes / 2);
  const replies = await exchange(
    (socket) => {
      const writer = new ReplyWriter(socket);
      let received = 0;
      receiveCommands(
        socket,
        writer,
        async (request) => {
          if (++received === 2) setImmediate(() => writer.end());
          return { requestId: request.requestId, ok: true, result: null };
        },
        failure,
      );
    },
    (socket) => socket.write(padding + command('one') + padding + command('two')),
  );
  expect(replies.map((reply) => reply.requestId)).toEqual(['one', 'two']);
}, 15000);
