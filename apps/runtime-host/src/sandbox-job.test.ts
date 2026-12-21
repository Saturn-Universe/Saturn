import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ToolContext } from '@saturn-universe/core';
import { createArtifactStore } from '@saturn-universe/storage';
import { createDockerContainerRunner, createProcessManager } from '@saturn-universe/tools';
import type { ContainerSandboxSession } from '@saturn-universe/tools';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSandboxJobDeliveries, defineSandboxJob } from './sandbox-job.js';

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const ctx = {
  workspaceId: 'ws',
  sessionId: 'session',
  runId: 'run',
  agentId: 'agent',
  agentSessionId: 'main',
  executionKey: 'turn:1',
  signal: new AbortController().signal,
} as ToolContext;
const definition = {
  id: 'report',
  program: '/usr/bin/report',
  outputs: [{ path: 'records/样本 输出.bin', maxBytes: 4 }],
};
const bytes = Buffer.from([0, 255, 13, 10]);
let root: string;
let services: ReturnType<typeof setup>;
function setup(root: string) {
  const runner = createDockerContainerRunner();
  // Stand in for docker exec. Keep the real process journal, streams and artifact store.
  const start = vi.spyOn(runner, 'buildExecProcessInput').mockImplementation(() => ({
    program: process.execPath,
    args: ['-e', ''],
    cwd: root,
    stopCommand: { program: process.execPath, args: ['-e', ''], cwd: root },
  }));
  const stream = vi.spyOn(runner, 'spawnExec').mockImplementation((_id, _command, _dir, signal) =>
    spawn(process.execPath, ['-e', 'process.stdout.write(Buffer.from([0,255,13,10]))'], {
      cwd: root,
      signal,
      windowsHide: true,
    }),
  );
  const sandbox = vi.fn(() => ({
    runner,
    session: { containerId: 'container', containerWorkDir: '/workspace' } as ContainerSandboxSession,
  }));
  return {
    root,
    processes: createProcessManager({ directory: path.join(root, 'processes') }),
    artifacts: createArtifactStore(path.join(root, 'artifacts')),
    sandbox,
    start,
    stream,
  };
}
beforeEach(async () => {
  root = await mkdtemp(path.resolve('.tmp/job-'));
  services = setup(root);
});
afterEach(async () => {
  await services.processes.close();
  await rm(root, { recursive: true, force: true });
});

it('reuses a managed process, scopes its handle and publishes complete binary output after teardown', async () => {
  const task = defineSandboxJob('reports', definition, services);
  const [a, b] = await Promise.all([task.start(ctx), task.start(ctx)]);
  expect(a.handle).toBe(b.handle);
  // The supervisor may still be staging an atomic update of the same journal.
  const journal = await readdir(path.join(root, 'processes'));
  expect(journal.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))).toHaveLength(1);
  await expect(
    task.read({ ...ctx, agentSessionId: 'other' as ToolContext['agentSessionId'] }, a.handle),
  ).rejects.toMatchObject({ code: 'PROCESS_NOT_FOUND' });
  await expect.poll(async () => (await task.read(ctx, a.handle)).status).toBe('exited');
  const [published, other] = await Promise.all([task.publish(ctx, a.handle), task.publish(ctx, a.handle)]);
  expect(other).toEqual(published);
  expect(await readFile(path.join(published.directory, definition.outputs[0]!.path))).toEqual(bytes);
  expect(published.files[0]).toEqual({
    path: definition.outputs[0]!.path,
    byteLength: 4,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  const manifest = JSON.parse(Buffer.from(await services.artifacts.read(published.manifest)).toString());
  expect(manifest).toMatchObject({ runId: 'run', files: published.files, handle: a.handle });
  services.sandbox.mockImplementation(() => {
    throw new Error('sandbox was removed');
  });
  expect(await task.publish(ctx, a.handle)).toEqual(published);
  await writeFile(path.join(published.directory, definition.outputs[0]!.path), Buffer.alloc(4));
  await expect(task.publish(ctx, a.handle)).rejects.toMatchObject({ code: 'JOB_OUTPUT_CORRUPT' });
});

it.skipIf(process.platform !== 'win32')(
  'retries a staged directory rename after a Windows file lock is released',
  async () => {
    const task = defineSandboxJob('reports', definition, services);
    const { handle } = await task.start(ctx);
    await expect.poll(async () => (await task.read(ctx, handle)).status).toBe('exited');
    const { rename } = await vi.importActual<typeof fs>('node:fs/promises');
    let attempts = 0;
    let lockedError: unknown;
    const spy = vi.mocked(fs.rename).mockImplementation(async (source, target) => {
      if (!path.basename(String(source)).startsWith('.publishing-') || ++attempts !== 1)
        return rename(source, target);
      const lock = await fs.open(path.join(String(source), 'manifest.json'), 'r');
      try {
        return await rename(source, target);
      } catch (error) {
        lockedError = error;
        throw error;
      } finally {
        await lock.close();
      }
    });
    try {
      const published = await task.publish(ctx, handle);
      expect(lockedError).toMatchObject({ code: expect.stringMatching(/^(EPERM|EBUSY|EACCES)$/) });
      expect(attempts).toBe(2);
      expect(await readFile(path.join(published.directory, definition.outputs[0]!.path))).toEqual(bytes);
    } finally {
      spy.mockRestore();
    }
  },
);

it('discards the entire staged export when a later file exceeds its limit', async () => {
  const task = defineSandboxJob(
    'reports',
    { ...definition, outputs: [...definition.outputs, { path: 'second.bin', maxBytes: 3 }] },
    services,
  );
  const { handle } = await task.start(ctx);
  await expect.poll(async () => (await task.read(ctx, handle)).status).toBe('exited');
  await expect(task.publish(ctx, handle)).rejects.toMatchObject({ code: 'JOB_OUTPUT_LIMIT' });
  expect(await readdir(path.join(workspaceDataDir(root), 'sessions/session/plugins/reports/jobs'))).toEqual(
    [],
  );
});

it.each(['legacy workspace', 'user data directory'])(
  'keeps a durable delivery record in the %s when launch is interrupted',
  async (location) => {
    if (location === 'legacy workspace') {
      // The existing database selects the legacy workspace data directory.
      await mkdir(path.join(root, '.saturn'));
      await writeFile(path.join(root, '.saturn', 'runtime.sqlite'), '');
    }
    const deliveries = createSandboxJobDeliveries(root);
    expect(await deliveries.pending(ctx.runId)).toEqual([]);
    let recorded: readonly string[] = [];
    vi.spyOn(services.processes, 'start').mockImplementationOnce(async () => {
      recorded = await deliveries.pending(ctx.runId);
      throw new Error('Host interrupted before spawning');
    });
    const task = defineSandboxJob('reports', definition, { ...services, deliveries });
    await expect(task.start(ctx)).rejects.toThrow('Host interrupted before spawning');
    expect(recorded).toHaveLength(1);
    const reopened = createSandboxJobDeliveries(root);
    defineSandboxJob('reports', definition, { ...services, deliveries: reopened });
    expect(await reopened.pending(ctx.runId)).toEqual(recorded);
    await expect(reopened.collect(ctx, recorded[0]!)).rejects.toMatchObject({ code: 'PROCESS_NOT_FOUND' });
    expect(await reopened.pending(ctx.runId)).toEqual(recorded);
    expect(services.stream).not.toHaveBeenCalled();
  },
);

it('cancels a running job and never publishes its output', async () => {
  services.start.mockImplementation(() => ({
    program: process.execPath,
    args: ['-e', 'setTimeout(()=>{},60000)'],
    cwd: root,
  }));
  const task = defineSandboxJob('reports', definition, services);
  const { handle } = await task.start(ctx);
  await expect(task.publish(ctx, handle)).rejects.toMatchObject({ code: 'JOB_NOT_SUCCESSFUL' });
  const stopped = await task.stop(ctx, handle);
  expect(stopped.terminationConfirmed).toBe(true);
  await expect(task.publish(ctx, handle)).rejects.toMatchObject({ code: 'JOB_NOT_SUCCESSFUL' });
  expect(services.stream).not.toHaveBeenCalled();
});

it('rejects paths outside the image or declared output tree and refuses failed jobs', async () => {
  expect(() =>
    defineSandboxJob('reports', { ...definition, program: '/workspace/report' }, services),
  ).toThrow();
  for (const output of ['../payload', '/absolute', 'C:/file', 'sub/CON.txt']) {
    expect(() =>
      defineSandboxJob('reports', { ...definition, outputs: [{ path: output, maxBytes: 10 }] }, services),
    ).toThrow();
  }
  services.start.mockImplementation(() => ({
    program: process.execPath,
    args: ['-e', 'process.exit(1)'],
    cwd: root,
  }));
  const task = defineSandboxJob('reports', definition, services);
  const { handle } = await task.start(ctx);
  await expect.poll(async () => (await task.read(ctx, handle)).exitCode).toBe(1);
  await expect(task.publish(ctx, handle)).rejects.toMatchObject({ code: 'JOB_NOT_SUCCESSFUL' });
  expect(services.stream).not.toHaveBeenCalled();
});
