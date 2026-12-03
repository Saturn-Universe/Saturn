import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cachedUpdateNotice, refreshUpdateCache, updateCommand } from './update-notifier.js';

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'saturn-update-'));
  env = { SATURN_HOME: home };
});
afterEach(() => rm(home, { recursive: true, force: true }));

it('uses only the dev tag, limits refreshes to one per day, and persists dismissals', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ latest: '8.0.0', dev: '0.9.0-dev.1' }));
  await refreshUpdateCache(env, '0.1.3-dev.1', request);
  await refreshUpdateCache(env, '0.1.3-dev.1', request);
  expect(request).toHaveBeenCalledTimes(1);
  expect(cachedUpdateNotice(env)).toBe('0.9.0-dev.1');
  expect(await updateCommand(false, env)).toContain('@saturn-universe/cli@0.9.0-dev.1');
  await updateCommand(true, env);
  expect(cachedUpdateNotice(env)).toBeUndefined();
  expect(JSON.parse(await readFile(path.join(home, 'update-check.json'), 'utf8'))).toMatchObject({
    channel: 'dev',
    latestVersion: '0.9.0-dev.1',
    dismissedVersion: '0.9.0-dev.1',
    shownCount: 0,
  });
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
