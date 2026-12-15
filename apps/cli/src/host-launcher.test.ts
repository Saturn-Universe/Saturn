import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { workspaceHashKey } from '@saturn-universe/protocol';
import { hostStatusFixture } from '../test-fixtures/host-status.js';
import {
  DEFAULT_HOST_READY_TIMEOUT_MS,
  buildHostSpawnEnv,
  buildRuntimeHostEnv,
  ensureHost,
  recoverHost,
  resolveHostEntry,
  restartHost,
  restartProviderHost,
  resolveHostReadyTimeoutMs,
  stopHost,
} from './host-launcher.js';
import * as client from './client.js';
import { CliError } from './cli-diagnostics.js';

vi.mock('./client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./client.js')>();
  return {
    ...actual,
    request: vi.fn(actual.request),
  };
});

it.each([false, true])('bounds launcher cancellation and preserves a permitted Host (%s)', async (permit) => {
  const root = await mkdtemp(path.resolve('.tmp/host-startup-handoff-'));
  const script = path.join(root, 'host.mjs');
  const marker = path.join(root, 'started');
  const stop = path.join(root, 'stop');
  await writeFile(
    script,
    `import { existsSync, writeFileSync } from 'node:fs';
const markStarted = () => writeFileSync(${JSON.stringify(marker)}, String(process.pid));
const timer = setInterval(() => { if (existsSync(${JSON.stringify(stop)})) clearInterval(timer); }, 20);
setTimeout(() => clearInterval(timer), 4000).unref();
process.on('SIGTERM', () => {});
if (${permit}) {
  process.once('message', (message) => { if (message === 'saturn:host-start') markStarted(); });
  process.send('saturn:host-prepared');
} else markStarted();`,
  );
  vi.stubEnv('SATURN_HOST_ENTRY', script);
  const request = vi.mocked(client.request).mockRejectedValue(new CliError('HOST_UNAVAILABLE'));
  const controller = new AbortController();
  const startup = ensureHost(root, { detach: true }, controller.signal);
  const outcome = startup.catch((error: unknown) => error);
  try {
    const pid = await vi.waitFor(async () => Number(await readFile(marker, 'utf8')), { timeout: 2000 });
    const reason = new Error('Stop waiting for startup');
    controller.abort(reason);
    await expect(outcome).resolves.toBe(reason);
    if (permit) expect(process.kill(pid, 0)).toBe(true);
    else await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 2000 });
    expect(request.mock.calls.map(([, command]) => command)).toEqual([{ type: 'host.status' }]);
    await writeFile(stop, '');
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 2000 });
  } finally {
    controller.abort();
    await outcome;
    await writeFile(stop, '');
    request.mockReset();
    vi.unstubAllEnvs();
  }
});

describe('buildHostSpawnEnv', () => {
  it('enables NODE_USE_ENV_PROXY when proxy variables are configured', () => {
    const env = buildHostSpawnEnv({ HTTPS_PROXY: 'http://127.0.0.1:7900' });
    expect(env.NODE_USE_ENV_PROXY).toBe('1');
  });

  it('respects an explicit NODE_USE_ENV_PROXY setting', () => {
    const env = buildHostSpawnEnv({
      HTTPS_PROXY: 'http://127.0.0.1:7900',
      NODE_USE_ENV_PROXY: '0',
    });
    expect(env.NODE_USE_ENV_PROXY).toBe('0');
  });

  it('leaves env untouched when no proxy variables are set', () => {
    const base = { PATH: '/usr/bin' };
    expect(buildHostSpawnEnv(base)).toBe(base);
  });
});

describe('buildRuntimeHostEnv', () => {
  it('limits glibc retention only for small Linux Hosts and preserves explicit tuning', () => {
    const base = { PATH: '/bin' };
    const size = 512 * 1024 * 1024;
    expect(buildRuntimeHostEnv(base, 'linux', size)).toMatchObject({
      MALLOC_ARENA_MAX: '2',
      MALLOC_TRIM_THRESHOLD_: '131072',
      SATURN_HOST_ALLOCATOR_DEFAULTS: '1',
    });
    expect(base).toEqual({ PATH: '/bin' });
    expect(buildRuntimeHostEnv(base, 'linux', size + 1)).toBe(base);
    expect(buildRuntimeHostEnv(base, 'win32', size)).toBe(base);
    for (const custom of [{ MALLOC_ARENA_MAX: '4' }, { GLIBC_TUNABLES: 'glibc.malloc.arena_max=4' }])
      expect(buildRuntimeHostEnv(custom, 'linux', size)).toBe(custom);
  });
});

describe('resolveHostEntry', () => {
  it('resolves @saturn-universe/runtime-host entry without SATURN_HOST_ENTRY', async () => {
    vi.stubEnv('SATURN_HOST_ENTRY', undefined);
    try {
      const entry = await resolveHostEntry();
      expect(entry).toMatch(/runtime-host[\\/]dist[\\/]index\.js$/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('ensureHost mode matching', () => {
  const modes = [
    { ref: 'default@1', displayName: '通用开发模式', description: 'Default mode' },
    { ref: 'security@1', displayName: '通用安全任务模式', description: 'Security mode' },
    { ref: 'security@2', displayName: '通用安全任务模式 v2', description: 'Security v2' },
  ] as const;

  it('rejects attaching when running Host activeMode differs from requested mode', async () => {
    const requestMock = vi.mocked(client.request);
    requestMock.mockResolvedValueOnce({
      requestId: 'req-1',
      ok: true,
      result: hostStatusFixture({
        activeMode: modes[0],
        availableModes: modes.slice(0, 2),
      }),
    });
    await expect(ensureHost(process.cwd(), { mode: 'security' })).rejects.toMatchObject({
      code: 'MODE_MISMATCH',
    });

    requestMock.mockResolvedValueOnce({
      requestId: 'req-2',
      ok: true,
      result: hostStatusFixture({
        activeMode: modes[1],
        availableModes: modes.slice(0, 2),
      }),
    });
    const host = await ensureHost(process.cwd(), { mode: 'security' });
    expect(host.status.activeMode.ref).toBe('security@1');
  });

  it('matches a short name against the highest available version', async () => {
    const requestMock = vi.mocked(client.request);
    requestMock.mockResolvedValueOnce({
      requestId: 'older-mode',
      ok: true,
      result: hostStatusFixture({ activeMode: modes[1], availableModes: modes }),
    });
    await expect(ensureHost(process.cwd(), { mode: 'security' })).rejects.toMatchObject({
      code: 'MODE_MISMATCH',
    });
    requestMock.mockResolvedValueOnce({
      requestId: 'selected-mode',
      ok: true,
      result: hostStatusFixture({ activeMode: modes[2], availableModes: modes }),
    });
    await expect(ensureHost(process.cwd(), { mode: 'security' })).resolves.toMatchObject({
      owned: false,
      status: { activeMode: modes[2] },
    });
  });
});

describe('resolveHostReadyTimeoutMs', () => {
  it('defaults to 60s when SATURN_HOST_READY_TIMEOUT_MS is unset', () => {
    expect(DEFAULT_HOST_READY_TIMEOUT_MS).toBe(60_000);
    expect(resolveHostReadyTimeoutMs({})).toBe(60_000);
  });

  it('honors a valid integer SATURN_HOST_READY_TIMEOUT_MS override', () => {
    expect(resolveHostReadyTimeoutMs({ SATURN_HOST_READY_TIMEOUT_MS: ' 90000 ' })).toBe(90_000);
  });

  it('falls back to 60s for invalid values or values outside the timer range', () => {
    for (const raw of ['', '   ', 'abc', '12.5', '0', '-100', '500', '2147483648']) {
      expect(resolveHostReadyTimeoutMs({ SATURN_HOST_READY_TIMEOUT_MS: raw })).toBe(60_000);
    }
  });
});

describe('ensureHost ownership contention', () => {
  const request = vi.mocked(client.request);

  async function withStartupFailure(code: string, test: (root: string) => Promise<void>) {
    const root = await mkdtemp(path.resolve('.tmp/host-startup-contention-'));
    const script = path.join(root, 'host.mjs');
    await writeFile(
      script,
      `console.error(JSON.stringify({ error: ${JSON.stringify(code)} })); process.exitCode = 1;`,
    );
    vi.stubEnv('SATURN_HOST_ENTRY', script);
    request.mockRejectedValue(new CliError('HOST_UNAVAILABLE'));
    try {
      await test(root);
    } finally {
      request.mockReset();
      vi.unstubAllEnvs();
    }
  }

  it('adopts the ready Host without treating per-Run profiles as Host configuration', async () => {
    await withStartupFailure('WORKSPACE_OWNED', async (root) => {
      const config = path.join(root, 'host.toml');
      const status = hostStatusFixture({
        epoch: 2,
        selectedProfile: 'owner/main',
        defaultProfile: 'owner/main',
        launch: { configPathKey: workspaceHashKey(config), allowUnsafeSandboxFallback: false },
      });
      request
        .mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE'))
        .mockRejectedValueOnce(new CliError('HOST_DISCONNECTED'))
        .mockResolvedValueOnce({ requestId: 'ready', ok: true, result: status });
      await expect(
        ensureHost(root, {
          config: path.relative(process.cwd(), config),
          profile: 'caller/main',
          taskProfile: 'caller/task',
        }),
      ).resolves.toEqual({ owned: false, status });
      expect(request.mock.calls.map(([, command]) => command)).toEqual([
        { type: 'host.status' },
        { type: 'host.status' },
        { type: 'host.status' },
      ]);
    });
  });

  it.each([
    [{ mode: 'security' }, 'MODE_MISMATCH'],
    [{ config: 'another.toml' }, 'HOST_CONFIG_MISMATCH'],
    [{ allowUnsafeSandboxFallback: true }, 'HOST_CONFIG_MISMATCH'],
  ])('surfaces incompatible settings after startup contention (%j)', async (options, code) => {
    await withStartupFailure('WORKSPACE_OWNED', async (root) => {
      request.mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE')).mockResolvedValueOnce({
        requestId: 'ready',
        ok: true,
        result: hostStatusFixture({
          launch: {
            configPathKey: workspaceHashKey(path.join(root, 'owner.toml')),
            allowUnsafeSandboxFallback: false,
          },
        }),
      });
      await expect(ensureHost(root, options)).rejects.toMatchObject({ code });
      expect(request).toHaveBeenCalledTimes(2);
    });
  });

  it('returns the abort reason while waiting for the contender', async () => {
    await withStartupFailure('WORKSPACE_OWNED', async (root) => {
      const controller = new AbortController();
      const reason = new Error('Cancelled before readiness');
      const waiting = expect(ensureHost(root, {}, controller.signal)).rejects.toBe(reason);
      try {
        await vi.waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(1));
      } finally {
        controller.abort(reason);
        await waiting;
      }
    });
  });

  it('returns HOST_TIMEOUT when the contender never becomes ready', async () => {
    await withStartupFailure('WORKSPACE_OWNED', async (root) => {
      vi.stubEnv('SATURN_HOST_READY_TIMEOUT_MS', '1000');
      await expect(ensureHost(root)).rejects.toMatchObject({ code: 'HOST_TIMEOUT' });
      expect(request.mock.calls.length).toBeGreaterThan(1);
    });
  });

  it('keeps the existing recovery deadline when the old process still holds the lock', async () => {
    await withStartupFailure('WORKSPACE_OWNED', async (root) => {
      vi.stubEnv('SATURN_HOST_READY_TIMEOUT_MS', '1000');
      let elapsed = 0;
      const now = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
      request.mockImplementation(async () => {
        if (request.mock.calls.length === 2) elapsed = 24_000;
        throw new CliError('HOST_UNAVAILABLE');
      });
      try {
        await expect(restartHost(root, undefined, {})).rejects.toMatchObject({ code: 'WORKSPACE_OWNED' });
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        now.mockRestore();
      }
    });
  });

  it.each(['OWNERSHIP_FAILED', 'OWNERSHIP_TIMEOUT', 'INVALID_CONFIG'])(
    'preserves startup failure %s without probing for another Host',
    async (code) => {
      await withStartupFailure(code, async (root) => {
        await expect(ensureHost(root)).rejects.toMatchObject({ code });
        expect(request).toHaveBeenCalledOnce();
      });
    },
  );
});

describe('Host restart and shutdown', () => {
  it('fails startup when the readiness frame omits the status snapshot', async () => {
    const root = await mkdtemp(path.resolve('.tmp/host-ready-status-'));
    const script = path.join(root, 'host.mjs');
    await writeFile(script, 'console.log(JSON.stringify({ ready: true })); setInterval(() => {}, 1000);');
    vi.stubEnv('SATURN_HOST_ENTRY', script);
    const request = vi.mocked(client.request);
    request.mockRejectedValue(new CliError('HOST_UNAVAILABLE'));
    try {
      await expect(
        ensureHost(root).then(async (host) => {
          await host.stop?.();
          return host;
        }),
      ).rejects.toMatchObject({ code: 'INVALID_REPLY' });
      expect(request.mock.calls.map(([, command]) => command)).toEqual([{ type: 'host.status' }]);
    } finally {
      request.mockReset();
      vi.unstubAllEnvs();
    }
  });

  it('confirms shutdown when the acknowledgement or status connection closes mid-request', async () => {
    const request = vi.mocked(client.request);
    request
      .mockRejectedValueOnce(new CliError('HOST_DISCONNECTED'))
      .mockRejectedValueOnce(new CliError('HOST_DISCONNECTED'))
      .mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE'));
    try {
      await expect(stopHost(process.cwd())).resolves.toBeUndefined();
      expect(request.mock.calls.slice(-3).map(([, command]) => command)).toEqual([
        { type: 'host.shutdown' },
        { type: 'host.status' },
        { type: 'host.status' },
      ]);
    } finally {
      request.mockReset();
    }
  });

  it('asks the owned Host to shut down without relying on a healthy second status reply', async () => {
    const root = await mkdtemp(path.resolve('.tmp/host-owned-stop-'));
    const script = path.join(root, 'host.mjs');
    const shutdownMarker = path.join(root, 'shutdown');
    await writeFile(
      script,
      `import { existsSync } from 'node:fs';
const shutdownMarker = ${JSON.stringify(shutdownMarker)};
console.log(JSON.stringify({ ready: true, status: ${JSON.stringify(hostStatusFixture({ epoch: 3 }))} }));
const waiting = setInterval(() => { if (existsSync(shutdownMarker)) clearInterval(waiting); }, 10);
setTimeout(() => clearInterval(waiting), 3000).unref();`,
    );
    vi.stubEnv('SATURN_HOST_ENTRY', script);
    const request = vi.mocked(client.request);
    request
      .mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE'))
      .mockImplementation(async (_root, command) => {
        if ((command as { type: string }).type === 'host.status') throw new CliError('STORAGE_UNAVAILABLE');
        await writeFile(shutdownMarker, '');
        return { requestId: 'shutdown', ok: true, result: { stopping: true } };
      });
    try {
      await stopHost(root, await ensureHost(root));
      expect(request.mock.calls.slice(-2).map(([, command]) => command)).toEqual([
        { type: 'host.status' },
        { type: 'host.shutdown', expectedEpoch: 3 },
      ]);
    } finally {
      request.mockReset();
      vi.unstubAllEnvs();
    }
  });

  it('fails restart when the old Host still answers after the shutdown deadline', async () => {
    const request = vi.mocked(client.request);
    let elapsed = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    request.mockImplementation(async (_root, command) => {
      if ((command as { type: string }).type === 'host.shutdown')
        return { requestId: 'response', ok: true, result: { stopping: true } };
      elapsed = 24_000;
      return { requestId: 'response', ok: true, result: hostStatusFixture({}) };
    });
    try {
      await expect(restartHost(process.cwd(), undefined, {})).rejects.toMatchObject({ code: 'HOST_TIMEOUT' });
    } finally {
      now.mockRestore();
      request.mockReset();
    }
  });

  it('keeps observing a slow shutdown past the old three-second cutoff', async () => {
    let elapsed = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const request = vi.mocked(client.request);
    request
      .mockResolvedValueOnce({ requestId: 'shutdown', ok: true, result: { stopping: true } })
      .mockImplementationOnce(async () => {
        elapsed = 3500;
        return { requestId: 'waiting', ok: true, result: hostStatusFixture({}) };
      })
      .mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE'));
    try {
      await expect(stopHost(process.cwd())).resolves.toBeUndefined();
    } finally {
      now.mockRestore();
      request.mockReset();
    }
  });

  it('reconnects after a status timeout without stopping the previous Host', async () => {
    const request = vi.mocked(client.request);
    const stop = vi.fn(async () => {});
    request
      .mockRejectedValueOnce(new CliError('HOST_TIMEOUT'))
      .mockResolvedValueOnce({ requestId: 'replacement', ok: true, result: hostStatusFixture({ epoch: 2 }) });
    try {
      await expect(
        recoverHost(
          process.cwd(),
          { owned: true, status: hostStatusFixture({ epoch: 1 }), stop },
          {},
          'HOST_TIMEOUT',
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ status: { epoch: 2 } });
      expect(stop).not.toHaveBeenCalled();
      expect(request.mock.calls.map(([, command]) => command)).toEqual([
        { type: 'host.status' },
        { type: 'host.status' },
      ]);
    } finally {
      request.mockReset();
    }
  });

  it('retains ownership when the status probe finds the original healthy Host', async () => {
    const request = vi.mocked(client.request);
    const stop = vi.fn(async () => {});
    request.mockResolvedValueOnce({
      requestId: 'healthy',
      ok: true,
      result: hostStatusFixture({ epoch: 1 }),
    });
    try {
      await expect(
        recoverHost(
          process.cwd(),
          { owned: true, status: hostStatusFixture({ epoch: 1 }), stop },
          {},
          'HOST_TIMEOUT',
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ owned: true, status: { epoch: 1 }, stop });
      expect(stop).not.toHaveBeenCalled();
    } finally {
      request.mockReset();
    }
  });

  it('adopts the replacement when an unowned Host rejects shutdown for the old epoch', async () => {
    const request = vi.mocked(client.request);
    request
      .mockResolvedValueOnce({
        requestId: 'stale-shutdown',
        ok: false,
        error: new CliError('HOST_EPOCH_MISMATCH'),
      })
      .mockResolvedValueOnce({ requestId: 'replacement', ok: true, result: hostStatusFixture({ epoch: 2 }) });
    try {
      await expect(
        restartHost(process.cwd(), { owned: false, status: hostStatusFixture({ epoch: 1 }) }, {}),
      ).resolves.toMatchObject({ owned: false, status: { epoch: 2 } });
      expect(request.mock.calls.slice(-2).map(([, command]) => command)).toEqual([
        { type: 'host.shutdown', expectedEpoch: 1, ifIdle: true },
        { type: 'host.status' },
      ]);
    } finally {
      request.mockReset();
    }
  });

  it('checks the replacement epoch and never interrupts an active replacement during provider reload', async () => {
    const request = vi.mocked(client.request);
    request
      .mockResolvedValueOnce({
        requestId: 'stale-shutdown',
        ok: false,
        error: new CliError('HOST_EPOCH_MISMATCH'),
      })
      .mockResolvedValueOnce({ requestId: 'replacement', ok: true, result: hostStatusFixture({ epoch: 2 }) })
      .mockResolvedValueOnce({
        requestId: 'busy-replacement',
        ok: false,
        error: new CliError('HOST_ACTIVE_RUNS'),
      });
    try {
      await expect(
        restartProviderHost(
          process.cwd(),
          { owned: false, status: hostStatusFixture({ epoch: 1 }) },
          { profile: 'openrouter/new-model' },
        ),
      ).rejects.toMatchObject({ code: 'HOST_ACTIVE_RUNS' });
      expect(request.mock.calls.map(([, command]) => command)).toEqual([
        { type: 'host.shutdown', expectedEpoch: 1, ifIdle: true },
        { type: 'host.status' },
        { type: 'host.shutdown', expectedEpoch: 2, ifIdle: true },
      ]);
    } finally {
      request.mockReset();
    }
  });

  it('probes for an epoch whenever provider reload has no local Host snapshot', async () => {
    const request = vi.mocked(client.request);
    request
      .mockResolvedValueOnce({ requestId: 'found-host', ok: true, result: hostStatusFixture({ epoch: 7 }) })
      .mockResolvedValueOnce({ requestId: 'busy-host', ok: false, error: new CliError('HOST_ACTIVE_RUNS') });
    try {
      await expect(restartProviderHost(process.cwd(), undefined, {})).rejects.toMatchObject({
        code: 'HOST_ACTIVE_RUNS',
      });
      expect(request.mock.calls.map(([, command]) => command)).toEqual([
        { type: 'host.status' },
        { type: 'host.shutdown', expectedEpoch: 7, ifIdle: true },
      ]);
    } finally {
      request.mockReset();
    }
  });

  it('cancels explicit shutdown observation while awaiting the owned Host child exit', async () => {
    const controller = new AbortController();
    const stop = vi.fn(() => new Promise<void>(() => {}));
    const restarting = stopHost(
      process.cwd(),
      { owned: true, status: hostStatusFixture({}), stop },
      controller.signal,
    );
    controller.abort(new Error('Observation ended'));

    await expect(restarting).rejects.toThrow('Observation ended');
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([
    { operation: 'cold start', start: (root: string) => ensureHost(root) },
    { operation: 'restart', start: (root: string) => restartHost(root, undefined, {}) },
  ])('takes over during $operation after the first contender releases ownership', async ({ start }) => {
    const root = await mkdtemp(path.resolve('.tmp/host-restart-owner-'));
    const script = path.join(root, 'host.mjs');
    await writeFile(
      script,
      `import { existsSync, writeFileSync } from 'node:fs';
const marker = ${JSON.stringify(path.join(root, 'attempted'))};
if (existsSync(marker)) {
  console.log(JSON.stringify({ ready: true, status: ${JSON.stringify(hostStatusFixture({ epoch: 2 }))} }));
} else {
  writeFileSync(marker, '');
  console.error(JSON.stringify({ error: 'WORKSPACE_OWNED' }));
  process.exitCode = 1;
}
`,
    );
    vi.stubEnv('SATURN_HOST_ENTRY', script);
    const request = vi.mocked(client.request).mockRejectedValue(new CliError('HOST_UNAVAILABLE'));
    try {
      const host = await start(root);
      try {
        expect(host).toMatchObject({ owned: true, status: { epoch: 2 } });
      } finally {
        await host.stop?.();
      }
    } finally {
      request.mockReset();
      vi.unstubAllEnvs();
    }
  });
});
