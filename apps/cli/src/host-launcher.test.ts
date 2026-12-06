import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hostStatusFixture } from '../test-fixtures/host-status.js';
import {
  DEFAULT_HOST_READY_TIMEOUT_MS,
  buildHostSpawnEnv,
  ensureHost,
  resolveHostEntry,
  restartHost,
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

  it('falls back to 60s for empty, malformed, non-integer, or sub-1000ms values', () => {
    for (const raw of ['', '   ', 'abc', '12.5', '0', '-100', '500']) {
      expect(resolveHostReadyTimeoutMs({ SATURN_HOST_READY_TIMEOUT_MS: raw })).toBe(60_000);
    }
  });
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

  it('fails restart when the old Host still answers after the shutdown deadline', async () => {
    const request = vi.mocked(client.request);
    request.mockImplementation(async (_root, command) => ({
      requestId: 'response',
      ok: true,
      result:
        (command as { type: string }).type === 'host.shutdown' ? { stopping: true } : hostStatusFixture({}),
    }));
    try {
      await expect(restartHost(process.cwd(), undefined, {})).rejects.toMatchObject({ code: 'HOST_TIMEOUT' });
    } finally {
      request.mockReset();
    }
  });

  it('retries startup while the old process is still releasing ownership', async () => {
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
      const host = await restartHost(root, undefined, {});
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
