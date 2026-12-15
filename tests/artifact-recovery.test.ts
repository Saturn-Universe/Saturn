import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { resolveHostEndpoint } from '@saturn-universe/protocol/host-bootstrap';
import { acquireOwnership } from '../apps/runtime-host/src/ownership.js';

it('requires exclusive maintenance, isolates duplicate names and recovers a stopped worker across CLI restarts', async () => {
  const temp = await realpath(await mkdtemp(path.resolve('.tmp/recovery-restart-')));
  const root = path.join(temp, 'workspace'),
    env = { ...process.env, SATURN_HOME: path.join(temp, 'home') };
  await mkdir(root);
  const data = workspaceDataDir(root, env);
  const dir = path.join(data, 'sandboxes', 'one', 'main');
  const other = path.join(data, 'sandboxes', 'two', 'main');
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [path.resolve('apps/cli/dist/index.js'), '-C', root, 'artifacts', ...args, '--json'],
      { env, encoding: 'utf8', windowsHide: true },
    );
  const result = (...args: string[]) => {
    const p = cli(...args);
    expect(p.status, p.stderr + p.stdout).toBe(0);
    return JSON.parse(p.stdout).result;
  };
  try {
    for (const [slot, runId] of [
      [dir, 'one'],
      [other, 'two'],
    ] as const) {
      await mkdir(path.join(slot, 'work', 'reports'), { recursive: true });
      await writeFile(path.join(slot, 'work', 'reports', 'result.md'), runId);
      await writeFile(
        path.join(slot, 'meta.json'),
        JSON.stringify({
          agentSessionId: 'worker-' + runId,
          memberId: 'main',
          runId,
          sessionId: 's',
          status: runId === 'one' ? 'failed' : 'quota_exceeded',
          outputState: 'pending',
          outputDirectories: ['reports'],
          outputFailure: 'ENOSPC',
        }),
      );
    }
    function permissions(...args: string[]) {
      const call = spawnSync(
        process.execPath,
        [path.resolve('apps/cli/dist/index.js'), '-C', root, 'permissions', ...args],
        { env, encoding: 'utf8', windowsHide: true },
      );
      expect(call.status, call.stderr).toBe(0);
      return call.stdout;
    }
    permissions('set', 'auto');
    const grant = permissions(
      'grant',
      'session',
      's',
      'default@1',
      'write_file',
      'result.txt',
      'sandbox',
      'write summary',
    ).match(/[a-f0-9-]{36}/)![0];
    expect(permissions('list')).toContain(grant);
    permissions('revoke', grant);
    expect(permissions('list')).not.toContain(grant);
    expect(permissions('audit')).toContain(grant);
    const missing = path.join(data, 'sandboxes', 'three', 'main');
    await mkdir(missing, { recursive: true });
    expect(result('inventory').some((r: { state: string }) => r.state === 'unverified')).toBe(true);
    const [row] = result('inventory', '--session', 's', '--run', 'one', '--details');
    expect(row).toMatchObject({ state: 'pending', bytes: 3, reason: 'ENOSPC', retryable: true });
    await mkdir(path.join(root, '.saturn'));
    const lock = await acquireOwnership(resolveHostEndpoint(root).key, path.join(root, '.saturn'));
    try {
      expect(cli('discard', row.copyId, '--confirm', row.copyId).status).not.toBe(0);
      expect(cli('retry', row.copyId).status).not.toBe(0);
    } finally {
      await lock.release();
    }
    const receipt = result('retry', row.copyId).receipt;
    expect(result('verify', receipt).runId).toBe('one');
    expect(result('inventory', '--details', '--run', 'one')[0].state).toBe('verified');
    const [stopped] = result('inventory', '--details', '--run', 'two');
    expect(stopped).toMatchObject({ state: 'pending', retryable: true });
    expect(await readdir(path.join(data, 'deliveries'))).toHaveLength(1);
    const source = path.join(other, 'work', 'reports', 'result.md');
    const saved = result('save', stopped.copyId, '--file', 'reports/result.md').receipt;
    expect(result('discard', stopped.copyId)).toMatchObject({ preview: true, bytes: 3 });
    expect(result('discard', stopped.copyId, '--confirm', row.copyId).preview).toBe(true);
    expect(await readFile(source, 'utf8')).toBe('two');
    expect(result('discard', stopped.copyId, '--confirm', stopped.copyId).discarded).toBe(true);
    await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(result('verify', saved).runId).toBe('two');
    expect(result('verify', receipt).runId).toBe('one');
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60000);
