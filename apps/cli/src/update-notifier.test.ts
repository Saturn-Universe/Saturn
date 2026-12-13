import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  cachedUpdateNotice,
  checkForUpdate,
  refreshUpdateCache,
  scheduleUpdateCheck,
} from './update-notifier.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'saturn-update-'));
  env = { SATURN_HOME: home };
});
afterEach(() => rm(home, { recursive: true, force: true }));

it('enables the environment proxy in the background updater and respects an explicit opt-out', () => {
  const unref = vi.fn();
  vi.mocked(spawn).mockReturnValue({ on: vi.fn(), unref } as unknown as ChildProcess);
  const proxy = 'http://127.0.0.1:8800';
  scheduleUpdateCheck({ ...env, HTTPS_PROXY: proxy });
  expect(spawn).toHaveBeenLastCalledWith(
    process.execPath,
    expect.any(Array),
    expect.objectContaining({
      env: { ...env, HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: '1' },
    }),
  );
  scheduleUpdateCheck({ ...env, HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: '0' });
  expect(spawn).toHaveBeenLastCalledWith(
    process.execPath,
    expect.any(Array),
    expect.objectContaining({
      env: { ...env, HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: '0' },
    }),
  );
  expect(unref).toHaveBeenCalledTimes(2);
});

it('uses only the dev tag and limits background refreshes to one per day', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ latest: '8.0.0', dev: '0.9.0-dev.1' }));
  await refreshUpdateCache(env, '0.1.3-dev.1', request);
  await refreshUpdateCache(env, '0.1.3-dev.1', request);
  expect(request).toHaveBeenCalledTimes(1);
  expect(cachedUpdateNotice(env, '0.1.3-dev.1')).toBe('0.9.0-dev.1');
  expect(JSON.parse(await readFile(path.join(home, 'update-check.json'), 'utf8'))).toMatchObject({
    channel: 'dev',
    latestVersion: '0.9.0-dev.1',
    shownCount: 0,
  });
});

it('checks explicitly against the current channel and verifies the exact npm release', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ latest: '8.0.0', dev: '0.9.0-dev.1' }))
    .mockResolvedValueOnce(Response.json({ version: '0.9.0-dev.1' }));
  await expect(checkForUpdate('0.1.3-dev.8', request)).resolves.toEqual({
    current: '0.1.3-dev.8',
    target: '0.9.0-dev.1',
  });
  expect(request.mock.calls[1]?.[0]).toMatch(/registry\.npmjs\.org\/@saturn-universe%2fcli\/0\.9\.0-dev\.1$/);
});

it('distinguishes an up-to-date installation from an unavailable version check', async () => {
  const current = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ latest: '1.0.0' }));
  await expect(checkForUpdate('1.0.0', current)).resolves.toEqual({ current: '1.0.0' });
  expect(current).toHaveBeenCalledTimes(1);
  const offline = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'));
  await expect(checkForUpdate('1.0.0', offline)).rejects.toThrow('无法查询 Saturn 更新');
});

it('recognizes a dev version published under npm latest without offering it to stable installs', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ latest: '0.1.3-dev.8' }))
    .mockResolvedValueOnce(Response.json({ version: '0.1.3-dev.8' }));
  await expect(checkForUpdate('0.1.3-dev.1', request)).resolves.toMatchObject({ target: '0.1.3-dev.8' });
  expect(request.mock.calls.every(([url]) => String(url).includes('registry.npmjs.org'))).toBe(true);
});

it('does not offer a GitHub release that npm has not published', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ latest: '2.0.0-dev.1' }))
    .mockResolvedValueOnce(Response.json({ tag_name: 'v1.2.0' }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(checkForUpdate('1.0.0', request)).rejects.toThrow('无法确认 npm 上的 Saturn 1.2.0');
});

it('falls back to a stable GitHub release when npm latest is a dev version', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ latest: '0.9.0-dev.1' }))
    .mockResolvedValueOnce(Response.json({ tag_name: 'v0.8.1' }));
  await refreshUpdateCache(env, '0.8.0', request);
  expect(request.mock.calls[1]?.[0]).toMatch(/releases\/latest$/);
  expect(JSON.parse(await readFile(path.join(home, 'update-check.json'), 'utf8'))).toMatchObject({
    channel: 'latest',
    latestVersion: '0.8.1',
  });
});

it('does not contact either source when explicitly disabled', async () => {
  const request = vi.fn<typeof fetch>();
  await writeFile(path.join(home, 'config.toml'), 'version = 1\ncheck_updates = false\n');
  await refreshUpdateCache(env, '0.1.3-dev.1', request);
  await refreshUpdateCache(
    { ...env, SATURN_HOME: path.join(home, 'other'), SATURN_NO_UPDATE_NOTIFIER: '1' },
    '0.1.3-dev.1',
    request,
  );
  expect(request).not.toHaveBeenCalled();
});
import { spawn, type ChildProcess } from 'node:child_process';

it('tracks latest for promoted prereleases while keeping normal dev builds on dev', async () => {
  const promoted = '0.1.5-dev.2';
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ latest: promoted, dev: '0.1.5-dev.3' }))
    .mockResolvedValueOnce(Response.json({ version: promoted }))
    .mockResolvedValueOnce(Response.json({ latest: '0.1.5', dev: '0.1.6-dev.1' }))
    .mockResolvedValueOnce(Response.json({ version: '0.1.5' }));
  await expect(checkForUpdate('0.1.5-dev.1', request)).resolves.toMatchObject({ target: promoted });
  await expect(checkForUpdate(promoted, request)).resolves.toMatchObject({ target: '0.1.5' });
});
