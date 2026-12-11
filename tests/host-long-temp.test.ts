import { spawn, spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveHostEndpoint } from '@saturn-universe/protocol';
import { expect, it } from 'vitest';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';

const { fixtureEntrypoint, invokeCli } = await import(
  pathToFileURL(path.resolve('tests/fixtures/cli-process-fixture.mjs')).href
);
const { observeHost } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-observer.mjs')).href
);

it.skipIf(process.platform === 'win32')(
  'starts, serves CLI requests and shuts down when both Unix endpoint candidates are too long',
  async () => {
    const base = await realpath(await mkdtemp(path.resolve('.tmp/ipc-long-')));
    const root = path.join(base, 'workspace-' + 'a'.repeat(100));
    const tmpdir = path.join(base, 'temp-' + '界'.repeat(40));
    await Promise.all([mkdir(root), mkdir(tmpdir)]);
    const env = { ...fixtureProcessEnvironment(), TMPDIR: tmpdir, SATURN_HOME: path.join(base, 'data') };
    const child = spawn(process.execPath, [...fixtureEntrypoint('host', env), root], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const host = observeHost(child, new Set(), 60000);
    try {
      const { endpoint, privateFallback } = resolveHostEndpoint(root, { tmpdir });
      const gateway = resolveHostEndpoint(root, { tmpdir, gateway: true }).endpoint;
      await expect(host.ready).resolves.toMatchObject({ ready: true, endpoint });
      expect((await lstat(privateFallback!.directory)).mode & 0o777).toBe(0o700);
      for (const address of [endpoint, gateway]) expect((await lstat(address)).isSocket()).toBe(true);
      const status = await invokeCli(root, ['status'], env);
      expect(status).toMatchObject({ exitCode: 0, frames: [{ ok: true }] });
      const shutdown = await invokeCli(root, ['shutdown'], env);
      expect(shutdown).toMatchObject({ exitCode: 0, frames: [{ ok: true, result: { stopping: true } }] });
      expect(await host.exited).toBe(0);
      for (const address of [endpoint, gateway])
        await expect(lstat(address)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await host.exited;
    }
  },
  120000,
);

it.skipIf(process.platform === 'win32')(
  'does not advertise readiness to a separate gateway through a private fallback',
  async () => {
    const base = await realpath(await mkdtemp(path.resolve('.tmp/ipc-gateway-long-')));
    const root = path.join(base, 'w'.repeat(100));
    const tmpdir = path.join(base, 't'.repeat(100));
    await Promise.all([mkdir(root), mkdir(tmpdir)]);
    const env = { ...fixtureProcessEnvironment(), TMPDIR: tmpdir, SATURN_HOME: path.join(base, 'data') };
    const result = spawnSync(
      process.execPath,
      [...fixtureEntrypoint('host', env), root, '--gateway-identity', '12345'],
      {
        env,
        encoding: 'utf8',
        timeout: 30000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: 'IPC_DIRECTORY_UNAVAILABLE',
      message: expect.stringMatching(/bytes.*shorter local directory.*gateway/),
    });
  },
);
