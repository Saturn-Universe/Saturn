import { expect, it, vi } from 'vitest';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { once } from 'node:events';
import { resolveHostEndpoint } from '@saturn-universe/protocol';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { createHostLogger } from '../apps/runtime-host/src/logger.js';

const startup = vi.hoisted(() => {
  const credential = 'fixture-host-private-credential';
  let recovered!: () => void;
  let lost!: () => void;
  let mutationStarted!: () => void;
  let releaseMutation!: () => void;
  const recovery = new Promise<void>((resolve) => {
    recovered = resolve;
  });
  const ownership = new Promise<void>((resolve) => {
    lost = resolve;
  });
  const mutation = new Promise<void>((resolve) => {
    releaseMutation = resolve;
  });
  const started = new Promise<void>((resolve) => {
    mutationStarted = resolve;
  });
  return {
    credential,
    recovered,
    lost,
    ownership,
    recover: vi.fn(() => recovery),
    close: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    unsubscribeCursor: vi.fn(),
    mutation,
    started,
    mutationStarted,
    releaseMutation,
    handle: vi.fn(async (request: { command: { type: string } }) => {
      if (request.command.type === 'context.query') {
        throw Object.assign(
          new TypeError(`context lookup failed for ${credential}`, {
            cause: new Error(`store lookup failed for ${credential}`),
          }),
          { code: 'FIXTURE_QUERY_FAILED' },
        );
      }
      if (request.command.type === 'run.cancel') {
        mutationStarted();
        await mutation;
      }
      return {};
    }),
  };
});
vi.mock('@saturn-universe/storage/open', () => ({
  openSqliteStore: async () => ({
    epoch: 1,
    workspaceRoots: async () => [],
    startupTimings: { checkpointMs: 0, replayMs: 0 },
    head: async () => '0',
    subscribe: () => startup.unsubscribeCursor,
    close: async () => {},
  }),
}));
vi.mock('../apps/runtime-host/src/ownership.js', () => ({
  acquireOwnership: async () => ({
    lost: startup.ownership,
    isHeld: () => true,
    release: startup.release,
    applyWindowsGrant: async () => {},
  }),
}));
vi.mock('../apps/runtime-host/src/composition.js', () => ({
  composeRuntime: async (
    _store: unknown,
    _root: string,
    _args: unknown,
    destination: Parameters<typeof createHostLogger>[1],
  ) => ({
    recover: startup.recover,
    close: startup.close,
    handle: startup.handle,
    logger: createHostLogger([startup.credential], destination),
    status: {},
  }),
}));

it('opens its real IPC listener and emits ready only after recovery initialization completes', async () => {
  const root = await realpath(await mkdtemp(path.resolve('.tmp/audit-host-startup-')));
  const { endpoint } = resolveHostEndpoint(root);
  const argv = process.argv;
  const signals = new Map((['SIGINT', 'SIGTERM'] as const).map((name) => [name, process.listeners(name)]));
  let output = '';
  let socket: Socket | undefined;
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  try {
    process.argv = [process.execPath, 'runtime-host', root];
    await import('../apps/runtime-host/src/index.js');
    await vi.waitFor(() => expect(startup.recover).toHaveBeenCalledOnce());
    expect(output).not.toContain('"ready":true');
    const early = connect(endpoint);
    await once(early, 'error');
    early.destroy();
    startup.recovered();
    await vi.waitFor(() => expect(output).toContain('"ready":true'), { timeout: 15000 });
    socket = connect(endpoint);
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      reply += String(chunk);
    });
    const ended = once(socket, 'end');
    await once(socket, 'connect');
    socket.write(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'blocked-mutation',
        commandId: 'blocked-mutation',
        command: { type: 'run.cancel', runId: 'blocked', reason: 'audit' },
      }) + '\n',
    );
    await startup.started;
    socket.write(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'usage',
        commandId: 'usage',
        command: { type: 'session.usage', sessionId: 'session' },
      }) + '\n',
    );
    await vi.waitFor(() => expect(reply).toContain('"requestId":"usage"'));
    socket.write(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'context',
        commandId: 'context',
        command: { type: 'context.query', runId: 'run' },
      }) + '\n',
    );
    await vi.waitFor(() => expect(reply).toContain('"requestId":"context"'));
    socket.write('invalid JSON\n');
    await vi.waitFor(() => expect(reply).toContain('"requestId":"unknown"'));
    socket.write(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'shutdown',
        commandId: 'shutdown',
        command: { type: 'host.shutdown' },
      }) + '\n',
    );
    await vi.waitFor(() => expect(reply).toContain('"requestId":"shutdown"'));
    startup.releaseMutation();
    await ended;
    socket.destroy();
    const replies = reply
      .trim()
      .split('\n')
      .map((frame) => JSON.parse(frame));
    expect(replies.find((frame) => frame.requestId === 'shutdown')).toMatchObject({
      requestId: 'shutdown',
      ok: true,
      result: { stopping: true },
    });
    expect(replies.map((frame) => frame.requestId)).toEqual([
      'usage',
      'context',
      'unknown',
      'shutdown',
      'blocked-mutation',
    ]);
    const log = await readFile(path.join(workspaceDataDir(root), 'host-diagnostics.jsonl'), 'utf8');
    const records = log
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const internal = records.find(({ requestId }) => requestId === 'context');
    expect(internal).toMatchObject({
      msg: 'Host command failed',
      diagnosticId: expect.any(String),
      commandType: 'context.query',
      code: 'INTERNAL',
      epoch: 1,
      errorName: 'TypeError',
      errorMessage: 'context lookup failed for [REDACTED]',
      stack: expect.stringContaining('TypeError: context lookup failed for [REDACTED]'),
      causeMessage: 'store lookup failed for [REDACTED]',
      causeStack: expect.stringContaining('Error: store lookup failed for [REDACTED]'),
    });
    expect(replies.find((frame) => frame.requestId === 'context')).toEqual({
      requestId: 'context',
      ok: false,
      error: {
        code: 'INTERNAL',
        message: `Command failed [diagnosticId: ${internal.diagnosticId}]`,
        retryable: false,
      },
    });
    const invalid = records.find(({ requestId }) => requestId === 'unknown');
    expect(invalid).toMatchObject({ msg: 'Host command failed', code: 'INVALID_COMMAND' });
    expect(invalid).not.toHaveProperty('stack');
    expect(invalid).not.toHaveProperty('commandType');
    expect(log).not.toContain(startup.credential);
    await vi.waitFor(() => expect(startup.release).toHaveBeenCalledOnce());
    expect(startup.unsubscribeCursor).toHaveBeenCalledOnce();
  } finally {
    startup.releaseMutation();
    socket?.destroy();
    startup.recovered();
    startup.lost();
    process.argv = argv;
    for (const [name, before] of signals)
      for (const listener of process.listeners(name))
        if (!before.includes(listener)) process.removeListener(name, listener);
    write.mockRestore();
  }
}, 10000);
