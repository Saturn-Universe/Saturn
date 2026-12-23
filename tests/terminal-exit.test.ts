import { expect, it, vi } from 'vitest';
import { RuntimeError } from '@saturn-universe/core';
import { decodeCommand, decodeGatewayCommand, type HostStatusSnapshot } from '@saturn-universe/protocol';
import { createCommandDispatch } from '../apps/runtime-host/src/command-dispatch.js';
import { randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';

function frame(tui: 'open' | 'exit') {
  return JSON.stringify({
    protocolVersion: 1,
    requestId: randomUUID(),
    commandId: randomUUID(),
    command: { type: 'host.status', tui },
  });
}
it('rejects remote lifecycle frames', () => {
  for (const action of ['open', 'exit'] as const)
    expect(() => decodeGatewayCommand(frame(action))).toThrow(/local only/);
});

it.each(['shutdown', 'if_idle', undefined] as const)(
  'handles final local exit with policy %s',
  async (exitPolicy) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const shutdown = vi.fn();
    let busy = true;
    const prepareIdleShutdown = vi.fn(async () => {
      if (busy) throw new RuntimeError('HOST_ACTIVE_RUNS', 'busy');
    });
    const dispatch = createCommandDispatch({
      epoch: 1,
      execute: vi.fn(),
      status: () => ({ exitPolicy }) as HostStatusSnapshot,
      prepareIdleShutdown,
      shutdown,
    });
    const send = (client: AbortController, action: 'open' | 'exit') =>
      dispatch.submit(decodeCommand(frame(action)), client.signal);
    const a = new AbortController(),
      b = new AbortController(),
      c = new AbortController();
    const advance = async () => {
      await vi.advanceTimersByTimeAsync(1200);
      await tick();
    };
    try {
      await send(a, 'open');
      await send(b, 'open');
      await send(a, 'exit');
      a.abort();
      await advance();
      expect(shutdown).not.toHaveBeenCalled();
      await send(b, 'exit');
      b.abort();
      await advance();
      if (exitPolicy === 'if_idle') {
        expect(prepareIdleShutdown).toHaveBeenCalled();
        expect(shutdown).not.toHaveBeenCalled();
        await send(c, 'open');
        busy = false;
        await advance();
        expect(shutdown).not.toHaveBeenCalled();
        await send(c, 'exit');
        await advance();
      } else expect(prepareIdleShutdown).not.toHaveBeenCalled();
      expect(shutdown).toHaveBeenCalledTimes(exitPolicy ? 1 : 0);
    } finally {
      await dispatch.close();
      vi.useRealTimers();
    }
  },
);

it('guards managed shutdown with PID, epoch and live TUI leases even on keep-alive', async () => {
  const shutdown = vi.fn();
  const prepareIdleShutdown = vi.fn(async (eligible?: () => boolean) => {
    expect(eligible?.()).toBe(true);
  });
  const dispatch = createCommandDispatch({
    epoch: 3,
    execute: vi.fn(),
    status: () => ({
      epoch: 3,
      hostPid: process.pid,
      cursor: '0',
      activeMode: { ref: 'default@1', displayName: 'Default', description: '' },
      availableModes: [],
    }),
    prepareIdleShutdown,
    shutdown,
  });
  const tui = new AbortController(),
    client = new AbortController();
  const stop = (pid = process.pid, epoch = 3, ifIdle = true) =>
    dispatch.submit(
      decodeCommand(
        JSON.stringify({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID(),
          command: { type: 'host.shutdown', expectedEpoch: epoch, unattendedPid: pid, ifIdle },
        }),
      ),
      client.signal,
    );
  try {
    await expect(stop(process.pid + 1)).rejects.toMatchObject({ code: 'HOST_EPOCH_MISMATCH' });
    await expect(stop(process.pid, 2)).rejects.toMatchObject({ code: 'HOST_EPOCH_MISMATCH' });
    await expect(stop(process.pid, 3, false)).rejects.toMatchObject({ code: 'HOST_EPOCH_MISMATCH' });
    await expect(dispatch.submit(decodeCommand(frame('open')), tui.signal)).resolves.toMatchObject({
      result: { terminalCount: 1 },
    });
    await expect(stop()).rejects.toMatchObject({ code: 'HOST_BUSY' });
    expect(prepareIdleShutdown).not.toHaveBeenCalled();
    tui.abort();
    await expect(stop()).resolves.toMatchObject({ result: { stopping: true } });
    await tick();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(prepareIdleShutdown).toHaveBeenCalledOnce();
  } finally {
    await dispatch.close();
  }
});

it.each(['reconnect', 'mutation', 'epoch'] as const)(
  'invalidates an expiring idle shutdown on %s',
  async (scenario) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const shutdown = vi.fn();
    let owned = true;
    const client = new AbortController();
    let resolve!: () => void;
    const barrier = new Promise<void>((done) => {
      resolve = done;
    });
    const prepareIdleShutdown = vi.fn(async (eligible?: () => boolean) => {
      await barrier;
      if (!eligible?.()) throw new RuntimeError('HOST_BUSY', 'changed');
    });
    const checkpoint = vi.fn(async () => ({ busy: 0, log: 13, checkpointed: 12 }));
    const dispatch = createCommandDispatch({
      epoch: 4,
      shutdown,
      prepareIdleShutdown,
      execute: async () => null,
      status: () => ({ epoch: 4 }) as HostStatusSnapshot,
      idle: {
        timeoutMs: 100,
        ownsEpoch: (e) => owned && e === 4,
        blocker: async () => undefined,
        checkpoint,
        failed: vi.fn(),
      },
    });
    try {
      dispatch.activity();
      await vi.advanceTimersByTimeAsync(201);
      expect(prepareIdleShutdown).toHaveBeenCalledOnce();
      expect(checkpoint).toHaveBeenCalledOnce();
      let mutation;
      if (scenario === 'epoch') owned = false;
      else if (scenario === 'reconnect') await dispatch.submit(decodeCommand(frame('open')), client.signal);
      else
        mutation = dispatch.submit(
          decodeCommand(
            JSON.stringify({
              protocolVersion: 1,
              requestId: randomUUID(),
              commandId: randomUUID(),
              command: { type: 'workspace.create', rootUri: 'file:///example' },
            }),
          ),
          client.signal,
        );
      resolve();
      await mutation;
      await vi.advanceTimersByTimeAsync(500);
      await tick();
      expect(shutdown).not.toHaveBeenCalled();
      if (scenario !== 'epoch') {
        client.abort();
        await vi.advanceTimersByTimeAsync(201);
        await tick();
        expect(shutdown).toHaveBeenCalledOnce();
      }
    } finally {
      resolve();
      await dispatch.close();
      vi.useRealTimers();
    }
  },
);

it('does a single idle checkpoint without opting into shutdown', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const shutdown = vi.fn();
  const checkpoint = vi.fn(async () => ({ busy: 0, log: 10, checkpointed: 10 }));
  const dispatch = createCommandDispatch({
    epoch: 1,
    shutdown,
    status: () => ({ epoch: 1 }) as HostStatusSnapshot,
    execute: vi.fn(),
    prepareIdleShutdown: vi.fn(),
    idle: { ownsEpoch: () => true, blocker: async () => undefined, checkpoint, failed: vi.fn() },
  });
  try {
    dispatch.activity();
    await vi.advanceTimersByTimeAsync(600000);
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await dispatch.close();
    vi.useRealTimers();
  }
});
