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
