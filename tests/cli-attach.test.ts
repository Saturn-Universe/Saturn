import { expect, it, vi } from 'vitest';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeReply, resolveHostEndpoint } from '@saturn-universe/protocol';
import { attach } from '../apps/cli/src/attach.js';
import { CliError } from '../apps/cli/src/cli-diagnostics.js';
import { request } from '../apps/cli/src/client.js';
import { argumentsFor, execute } from '../apps/cli/src/commands.js';
import { createReplRunObserver } from '../apps/cli/src/repl-run-observer.js';
import type { CliOutput } from '../apps/cli/src/results.js';

// Resolve workspace packages to source; these tests must not depend on a prior build.
vi.mock('@saturn-universe/protocol', () => import('../packages/protocol/src/index.js'));
vi.mock('@saturn-universe/core', () => import('../packages/core/src/index.js'));

const root = path.resolve('.tmp');
const { endpoint } = resolveHostEndpoint(root);

async function serve(
  handle: (
    request: { requestId: string; commandId: string; command: { after: string; [field: string]: unknown } },
    socket: Socket,
  ) => void,
) {
  if (process.platform !== 'win32') await mkdir(path.dirname(endpoint), { recursive: true });
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {
      /* A timed-out observer closes its socket. */
    });
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', (chunk) => handle(JSON.parse(String(chunk)), socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, resolve);
  });
  return {
    server,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function page(requestId: string, cursor: string, status = 'running', hasMore = false) {
  return (
    JSON.stringify({ requestId, ok: true, result: { runId: 'run', cursor, status, hasMore, events: [] } }) +
    '\n'
  );
}

it('enforces the attach deadline while every durable page hasMore', async () => {
  let calls = 0;
  const host = await serve((request, socket) => {
    calls++;
    setTimeout(() => socket.end(page(request.requestId, String(calls), 'running', true)), 3);
  });
  const started = Date.now();
  try {
    await expect(
      attach(
        root,
        argumentsFor(['attach', 'run', '--timeout-ms', '100']),
        () => undefined,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'HOST_TIMEOUT' });
    expect(calls).toBeGreaterThan(1);
    expect(Date.now() - started).toBeLessThan(2000);
  } finally {
    await host.close();
  }
});

it.each([
  { cursor: '7', hasMore: true },
  { cursor: '6', hasMore: false },
  { cursor: '7.0', hasMore: false },
  { cursor: '8', through: '9', hasMore: false },
  { cursor: '8', hasMore: false, runId: 'different-run' },
  { cursor: '8', hasMore: false, events: [{ type: 'turn.started', position: '9' }] },
  { cursor: '8', hasMore: false, status: 'running', pluginBlock: { message: 'Plugin unavailable' } },
  { cursor: '8', hasMore: false, status: 'paused', pauseReason: 7 },
])('rejects an inconsistent progress page before displaying it %#', async (fields) => {
  let calls = 0;
  const displayed = vi.fn();
  const host = await serve((request, socket) => {
    if (++calls > 1) return void socket.end(page(request.requestId, '8', 'completed'));
    socket.end(
      JSON.stringify({
        requestId: request.requestId,
        ok: true,
        result: { runId: 'run', status: 'completed', events: [], ...fields },
      }) + '\n',
    );
  });
  try {
    await expect(
      attach(
        root,
        argumentsFor(['attach', 'run', '--after', '7', '--timeout-ms', '1000']),
        displayed,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REPLY' });
    expect(calls).toBe(1);
    expect(displayed).not.toHaveBeenCalled();
  } finally {
    await host.close();
  }
});

it('waits for the last progress page before reporting a plugin block', async () => {
  const requested: string[] = [];
  const displayed = vi.fn();
  const pluginBlock = { code: 'PLUGIN_VERSION_UNAVAILABLE', message: 'Plugin unavailable' };
  const host = await serve(({ requestId, command }, socket) => {
    requested.push(command.after);
    const hasMore = command.after === '7';
    const cursor = hasMore ? '8' : '9';
    socket.end(
      encodeReply({
        requestId,
        ok: true,
        result: {
          runId: 'run',
          status: 'paused',
          pauseReason: 'approval',
          pluginBlock,
          cursor,
          through: '9',
          hasMore,
          events: [{ type: 'turn.started', position: cursor }],
        },
      }),
    );
  });
  try {
    await expect(
      attach(
        root,
        argumentsFor(['attach', 'run', '--after', '7', '--timeout-ms', '1000']),
        displayed,
        new AbortController().signal,
      ),
    ).resolves.toEqual({ cursor: '9', status: 'paused', pauseReason: pluginBlock.code });
    expect(requested).toEqual(['7', '8']);
    expect(displayed).toHaveBeenCalledTimes(2);
    expect(displayed).toHaveBeenLastCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ cursor: '9', pauseReason: 'approval', pluginBlock }),
      }),
    );
  } finally {
    await host.close();
  }
});

it('accepts a caught-up progress query when the global cursor is ahead of a completed run', async () => {
  const result = {
    runId: 'run',
    status: 'completed',
    cursor: '12',
    through: '10',
    hasMore: false,
    events: [],
  };
  const host = await serve((request, socket) => {
    socket.end(JSON.stringify({ requestId: request.requestId, ok: true, result }) + '\n');
  });
  try {
    await expect(execute(root, argumentsFor(['progress', 'run', '--after', '12']))).resolves.toEqual(result);
  } finally {
    await host.close();
  }
});

it('publishes changes to the completion guard reason without new events', async () => {
  const reasons = [undefined, 'Waiting for review', 'Waiting for review', undefined, undefined];
  let calls = 0;
  const displayed = vi.fn();
  const host = await serve(({ requestId }, socket) => {
    const completionGuardReason = reasons[calls++];
    socket.end(
      encodeReply({
        requestId,
        ok: true,
        result: {
          runId: 'run',
          cursor: '7',
          status: calls === reasons.length ? 'completed' : 'running',
          hasMore: false,
          events: [],
          ...(completionGuardReason ? { completionGuardReason } : {}),
        },
      }),
    );
  });
  try {
    await attach(
      root,
      argumentsFor(['attach', 'run', '--after', '7', '--poll-ms', '1', '--timeout-ms', '1000']),
      displayed,
      new AbortController().signal,
    );
    expect(
      displayed.mock.calls.map(([frame]) => [frame.result.status, frame.result.completionGuardReason]),
    ).toEqual([
      ['running', undefined],
      ['running', 'Waiting for review'],
      ['running', undefined],
      ['completed', undefined],
    ]);
  } finally {
    await host.close();
  }
});

it.each([true, false])(
  'publishes retained metric changes only for interactive progress (%s)',
  async (interactiveProgress) => {
    const displayed = vi.fn();
    const commands: unknown[] = [];
    const host = await serve(({ requestId, commandId, command }, socket) => {
      commands.push({ commandId, command });
      const status = commands.length === 4 ? 'completed' : 'running';
      const lastInputTokens = commands.length < 3 ? 10 : 25;
      socket.end(
        encodeReply({
          requestId,
          ok: true,
          result: {
            runId: 'run',
            status,
            cursor: '7',
            hasMore: false,
            events: [],
            telemetry: { main: { lastInputTokens } },
          },
        }),
      );
    });
    try {
      const args = argumentsFor([
        'attach',
        'run',
        '--after',
        '7',
        '--limit',
        '2',
        '--command-id',
        'watch-run',
        '--poll-ms',
        '1',
        '--timeout-ms',
        '1000',
      ]);
      await expect(
        attach(root, { ...args, interactiveProgress }, displayed, new AbortController().signal),
      ).resolves.toEqual({ cursor: '7', status: 'completed' });
      expect(commands).toEqual(
        Array(4).fill({
          commandId: 'watch-run',
          command: {
            type: 'run.progress',
            runId: 'run',
            after: '7',
            limit: 2,
            ...(interactiveProgress ? { interactive: true } : {}),
          },
        }),
      );
      expect(
        displayed.mock.calls.map(([frame]) => [
          frame.result.status,
          frame.result.telemetry.main.lastInputTokens,
        ]),
      ).toEqual(
        interactiveProgress
          ? [
              ['running', 10],
              ['running', 25],
              ['completed', 25],
            ]
          : [
              ['running', 10],
              ['completed', 25],
            ],
      );
    } finally {
      await host.close();
    }
  },
);

it('emits a block-only change before returning the stopped result', async () => {
  const displayed = vi.fn();
  const pluginBlock = { code: 'PLUGIN_VERSION_UNAVAILABLE', message: 'Plugin unavailable' };
  let calls = 0;
  const host = await serve(({ requestId }, socket) => {
    socket.end(
      encodeReply({
        requestId,
        ok: true,
        result: {
          runId: 'run',
          status: 'running',
          cursor: '7',
          hasMore: false,
          events: [],
          ...(++calls > 1 ? { pluginBlock } : {}),
        },
      }),
    );
  });
  try {
    await expect(
      attach(
        root,
        argumentsFor(['attach', 'run', '--after', '7', '--poll-ms', '1', '--timeout-ms', '1000']),
        displayed,
        new AbortController().signal,
      ),
    ).resolves.toEqual({ cursor: '7', status: 'paused', pauseReason: pluginBlock.code });
    expect(displayed).toHaveBeenCalledTimes(2);
    expect(displayed).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ pluginBlock }) }),
    );
  } finally {
    await host.close();
  }
});

it('times out an ordinary IPC request even while the reply is arriving in fragments', async () => {
  let sentReply = false;
  const host = await serve(({ requestId }, socket) => {
    socket.write(encodeReply({ requestId, ok: true, result: [] }).trimEnd());
    sentReply = true;
    let remaining = 5;
    const timer = setInterval(() => {
      if (--remaining > 0) socket.write(' ');
      else {
        clearInterval(timer);
        socket.end('\n');
      }
    }, 100);
    socket.once('close', () => clearInterval(timer));
  });
  try {
    await expect(request(root, { type: 'workspace.query' }, 'deadline-test', 300)).rejects.toMatchObject({
      code: 'HOST_TIMEOUT',
      retryable: true,
    });
    expect(sentReply).toBe(true);
  } finally {
    await host.close();
  }
});

it('bounds an unresponsive IPC request by the attach deadline', async () => {
  const host = await serve(() => undefined);
  const started = Date.now();
  try {
    await expect(
      attach(
        root,
        argumentsFor(['attach', 'run', '--timeout-ms', '50']),
        () => undefined,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'HOST_TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(2000);
  } finally {
    await host.close();
  }
});

it('expires the observation deadline even while an incomplete reply keeps the socket active', async () => {
  let peerClosed = false;
  let completedReply = false;
  const displayed = vi.fn();
  const host = await serve((request, socket) => {
    const completeAt = performance.now() + 400;
    const timer = setInterval(() => {
      if (performance.now() < completeAt) {
        socket.write(' ');
      } else {
        clearInterval(timer);
        completedReply = true;
        socket.end(page(request.requestId, '1', 'completed'));
      }
    }, 10);
    socket.once('close', () => {
      clearInterval(timer);
      peerClosed = true;
    });
  });
  try {
    await expect(
      attach(
        root,
        argumentsFor(['attach', 'run', '--timeout-ms', '120', '--reconnect']),
        displayed,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'HOST_TIMEOUT' });
    await vi.waitFor(() => expect(peerClosed).toBe(true));
    expect(completedReply).toBe(false);
    expect(displayed).not.toHaveBeenCalled();
  } finally {
    await host.close();
  }
});

it('detaches during an unresponsive IPC request and keeps the last durable cursor', async () => {
  let observeRequest!: () => void;
  const requested = new Promise<void>((resolve) => (observeRequest = resolve));
  let peerClosed = false;
  const host = await serve((_request, socket) => {
    socket.once('close', () => (peerClosed = true));
    observeRequest();
  });
  const abort = new AbortController();
  const displayed = vi.fn();
  const observing = attach(
    root,
    argumentsFor(['attach', 'run', '--after', '7', '--reconnect', '--timeout-ms', '1000']),
    displayed,
    abort.signal,
  );
  try {
    await Promise.race([requested, observing]);
    abort.abort();
    await expect(observing).resolves.toEqual({ cursor: '7', detached: true });
    await vi.waitFor(() => expect(peerClosed).toBe(true));
    expect(displayed).not.toHaveBeenCalled();
  } finally {
    await host.close();
  }
});

it('reconnects actual IPC connections after disconnect, closing and retryable busy replies, retaining the cursor', async () => {
  const cursors: string[] = [];
  const frames: CliOutput[] = [];
  let calls = 0;
  const errors = ['HOST_CLOSING', 'HOST_BUSY', 'STORAGE_BUSY'];
  const host = await serve((request, socket) => {
    cursors.push(request.command.after);
    calls++;
    if (calls === 1) return void socket.end(page(request.requestId, '7'));
    if (calls === 2) return socket.destroy();
    if (calls <= 5)
      return void socket.end(
        JSON.stringify({
          requestId: request.requestId,
          ok: false,
          error: { code: errors[calls - 3], message: 'Host unavailable', retryable: calls !== 3 },
        }) + '\n',
      );
    socket.end(page(request.requestId, '8', 'completed'));
  });
  try {
    const result = await attach(
      root,
      argumentsFor(['attach', 'run', '--reconnect', '--poll-ms', '1']),
      (frame) => frames.push(frame),
      new AbortController().signal,
    );
    expect(result).toEqual({ cursor: '8', status: 'completed' });
    expect(cursors).toEqual(['0', '7', '7', '7', '7', '7']);
    expect(frames.filter((frame) => !frame.ok).map((frame) => !frame.ok && frame.error.code)).toEqual([
      'HOST_DISCONNECTED',
      'HOST_CLOSING',
      'HOST_BUSY',
      'STORAGE_BUSY',
    ]);
  } finally {
    await host.close();
  }
});

it('follows across an actual Host listener restart without resetting the durable cursor', async () => {
  const frames: CliOutput[] = [];
  let restart: Promise<Awaited<ReturnType<typeof serve>>> | undefined;
  const host = await serve((request, socket) => socket.end(page(request.requestId, '12')));
  try {
    const result = await attach(
      root,
      argumentsFor(['attach', 'run', '--reconnect', '--poll-ms', '1', '--timeout-ms', '2000']),
      (frame) => {
        frames.push(frame);
        if (frame.ok && !restart)
          restart = host.close().then(async () => {
            await delay(40);
            return serve((request, socket) => {
              expect(request.command.after).toBe('12');
              socket.end(page(request.requestId, '13', 'completed'));
            });
          });
      },
      new AbortController().signal,
    );
    expect(result).toEqual({ cursor: '13', status: 'completed' });
    expect(frames.some((frame) => !frame.ok && frame.error.code === 'HOST_UNAVAILABLE')).toBe(true);
  } finally {
    if (restart) await (await restart).close();
    else await host.close();
  }
});

it('lets local observation recover failed storage and retain the Run cursor', async () => {
  const cursors: string[] = [];
  let recovered = false;
  const host = await serve((request, socket) => {
    cursors.push(request.command.after);
    if (cursors.length === 1) return void socket.end(page(request.requestId, '7'));
    if (recovered) return void socket.end(page(request.requestId, '8', 'completed'));
    socket.end(
      encodeReply({
        requestId: request.requestId,
        ok: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Storage fault', retryable: false },
      }),
    );
  });
  const recoverLocalHost = vi.fn(async () => {
    recovered = true;
  });
  try {
    await expect(
      attach(
        root,
        { ...argumentsFor(['attach', 'run', '--reconnect', '--poll-ms', '1']), recoverLocalHost },
        () => {},
        new AbortController().signal,
      ),
    ).resolves.toEqual({ cursor: '8', status: 'completed' });
    expect(recoverLocalHost).toHaveBeenCalledOnce();
    expect(recoverLocalHost).toHaveBeenCalledWith('STORAGE_UNAVAILABLE', expect.any(AbortSignal));
    expect(cursors).toEqual(['0', '7', '7']);
  } finally {
    await host.close();
  }
});

it('recovers a second REPL outage after an unchanged progress page', async () => {
  const cursors: string[] = [];
  const host = await serve((request, socket) => {
    cursors.push(request.command.after);
    const call = cursors.length;
    if (call === 1 || call === 5) return void socket.end(page(request.requestId, '7'));
    if (call === 7) return void socket.end(page(request.requestId, '8', 'completed'));
    socket.end(
      encodeReply({
        requestId: request.requestId,
        ok: false,
        error: {
          code: call === 6 ? 'STORAGE_UNAVAILABLE' : 'HOST_TIMEOUT',
          message: 'Unavailable',
          retryable: true,
        },
      }),
    );
  });
  const recoverLocalHost = vi.fn<(code: string, signal: AbortSignal) => Promise<void>>(async () => {});
  const runCursors = new Map<string, string>();
  const observer = createReplRunObserver(root, runCursors, recoverLocalHost);
  try {
    await expect(
      observer.follow({
        runId: 'run',
        after: '0',
        approvals: { resolved: 0, observe() {}, async finishPause() {} },
        onReconnect() {},
        onPage: () => false,
      }),
    ).resolves.toMatchObject({ cursor: '8', status: 'completed' });
    expect(recoverLocalHost.mock.calls.map(([code]) => code)).toEqual([
      'HOST_TIMEOUT',
      'STORAGE_UNAVAILABLE',
    ]);
    expect(cursors).toEqual(['0', '7', '7', '7', '7', '7', '7']);
    expect(runCursors.get('run')).toBe('8');
  } finally {
    observer.close();
    await host.close();
  }
});

it('keeps its cursor through a timed-out recovery and a second outage before progress is readable', async () => {
  const cursors: string[] = [];
  const host = await serve((request, socket) => {
    cursors.push(request.command.after);
    if (cursors.length === 1) return void socket.end(page(request.requestId, '7'));
    if (cursors.length === 5) return void socket.end(page(request.requestId, '8', 'completed'));
    socket.end(
      encodeReply({
        requestId: request.requestId,
        ok: false,
        error: { code: 'HOST_UNAVAILABLE', message: 'Host waking', retryable: true },
      }),
    );
  });
  const recoverLocalHost = vi.fn(async () => {}).mockRejectedValueOnce(new CliError('HOST_TIMEOUT'));
  try {
    await expect(
      attach(
        root,
        {
          ...argumentsFor(['attach', 'run', '--reconnect', '--poll-ms', '1']),
          recoverLocalHost,
        },
        () => {},
        new AbortController().signal,
      ),
    ).resolves.toEqual({ cursor: '8', status: 'completed' });
    expect(cursors).toEqual(['0', '7', '7', '7', '7']);
    expect(recoverLocalHost).toHaveBeenCalledTimes(3);
  } finally {
    await host.close();
  }
});

it('only attempts one storage restart until progress is readable', async () => {
  const host = await serve((request, socket) => {
    socket.end(
      encodeReply({
        requestId: request.requestId,
        ok: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Storage fault', retryable: false },
      }),
    );
  });
  const recoverLocalHost = vi.fn(async () => {});
  try {
    await expect(
      attach(
        root,
        { ...argumentsFor(['attach', 'run', '--reconnect', '--poll-ms', '1']), recoverLocalHost },
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    expect(recoverLocalHost).toHaveBeenCalledOnce();
  } finally {
    await host.close();
  }
});

it('returns the local Host startup failure instead of polling a failed restart', async () => {
  const recoverLocalHost = vi.fn(async () => {
    throw new Error('injected startup failure');
  });
  await expect(
    attach(
      root,
      { ...argumentsFor(['attach', 'run', '--reconnect', '--poll-ms', '1']), recoverLocalHost },
      () => {},
      new AbortController().signal,
    ),
  ).rejects.toThrow('injected startup failure');
  expect(recoverLocalHost).toHaveBeenCalledOnce();
});

it('skips calls already reconciled when a batch is repeated after losing a reply', async () => {
  const recorded: string[] = [];
  const host = await serve((request, socket) => {
    const { command, requestId } = request;
    if (command.type === 'run.query') {
      const tools = ['call-a', 'call-b'].map((id) => ({
        call: { id, toolName: 'fixture' },
        status: recorded.includes(id) ? 'settled' : 'outcome_unknown',
      }));
      return void socket.end(
        encodeReply({ requestId, ok: true, result: { runId: 'run', status: 'cancelled', tools } }),
      );
    }
    expect(command.type).toBe('tool.reconcile');
    const toolCallId = String(command.toolCallId);
    expect(request.commandId).toMatch(/^cli:reconcile:/);
    recorded.push(toolCallId);
    if (toolCallId === 'call-a') return void socket.destroy();
    socket.end(encodeReply({ requestId, ok: true, result: { toolCallId, cursor: '4' } }));
  });
  try {
    const args = argumentsFor([
      'reconcile',
      'run',
      '--all-unknown',
      '--abandon-unknown',
      '--reason',
      'Unknown',
    ]);
    await expect(execute(root, args)).rejects.toMatchObject({ code: 'HOST_DISCONNECTED' });
    await expect(execute(root, args)).resolves.toMatchObject({ toolCallIds: ['call-b'], cursor: '4' });
    await expect(execute(root, args)).resolves.toMatchObject({ toolCallIds: [] });
    expect(recorded).toEqual(['call-a', 'call-b']);
  } finally {
    await host.close();
  }
});

it.each(['HOST_BUSY', 'STORAGE_BUSY'])('rejects nonretryable %s even with --reconnect', async (code) => {
  let calls = 0;
  const host = await serve((request, socket) => {
    calls++;
    socket.end(
      JSON.stringify({
        requestId: request.requestId,
        ok: false,
        error: { code, message: 'rejected', retryable: false },
      }) + '\n',
    );
  });
  try {
    await expect(
      attach(
        root,
        argumentsFor(['attach', 'run', '--reconnect']),
        () => undefined,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code, retryable: false });
    expect(calls).toBe(1);
  } finally {
    await host.close();
  }
});
