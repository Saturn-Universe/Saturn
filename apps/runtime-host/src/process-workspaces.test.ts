import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createProcessManager, createWorkspaceSnapshotManager } from '@saturn-universe/tools';
import type { ProcessSnapshot } from '@saturn-universe/tools';
import { withProcessWorkspaceCleanup } from './process-workspaces.js';

it('stops an isolated workspace writer before merging and removing its directory', async () => {
  await mkdir('.tmp', { recursive: true });
  const root = await mkdtemp(path.resolve('.tmp/process-workspace-cleanup-'));
  await writeFile(path.join(root, 'base.txt'), 'base');
  const manager = createProcessManager({ directory: path.join(workspaceDataDir(root), 'processes') });
  const workspace = withProcessWorkspaceCleanup(createWorkspaceSnapshotManager(), manager, vi.fn());
  const scope = { workspaceId: 'workspace', runId: 'run', agentId: 'branch-agent' };
  try {
    const branch = await workspace.createBranchWorkspace({
      rootDir: root,
      searchId: 'search',
      branchId: 'branch',
      mode: 'isolated',
    });
    const processDirectory = path.join(branch.workingDirectory, 'nested');
    await mkdir(processDirectory);
    const process = await manager.start(
      {
        program: globalThis.process.execPath,
        args: [
          '-e',
          "require('node:fs').writeFileSync('artifact.txt', 'verified'); process.stdout.write('READY'); setInterval(() => {}, 1000);",
        ],
        cwd: processDirectory,
      },
      scope,
      'branch-writer',
    );
    await expect
      .poll(async () => (await manager.read(process.processId, scope)).stdout, { timeout: 5000 })
      .toContain('READY');
    await workspace.mergeBranchWorkspace(branch, root);
    expect((await manager.read(process.processId, scope)).status).toBe('exited');
    expect(await readFile(path.join(root, 'nested', 'artifact.txt'), 'utf8')).toBe('verified');
    await workspace.cleanupBranchWorkspace(branch, root);
    await expect(stat(branch.workingDirectory)).rejects.toHaveProperty('code', 'ENOENT');
  } finally {
    await manager.close();
  }
}, 15000);

it('retains an isolated directory and skips merge when process termination is unknown', async () => {
  const root = path.resolve('.tmp/process-unknown-workspace');
  const handle = {
    kind: 'shallow_copy' as const,
    workingDirectory: path.join(root, '.saturn', 'branches', 'search', 'branch'),
  };
  const merge = vi.fn();
  const cleanup = vi.fn();
  const report = vi.fn();
  const workspace = withProcessWorkspaceCleanup(
    {
      createBranchWorkspace: vi.fn(),
      mergeBranchWorkspace: merge,
      cleanupBranchWorkspace: cleanup,
    },
    {
      stopWorkspace: async () => [
        { processId: 'unknown-process', status: 'unknown', terminationConfirmed: false } as ProcessSnapshot,
      ],
    },
    report,
  );
  await expect(workspace.mergeBranchWorkspace(handle, root)).rejects.toMatchObject({
    code: 'PROCESS_CLEANUP_UNCONFIRMED',
  });
  await expect(workspace.cleanupBranchWorkspace(handle, root)).rejects.toMatchObject({
    code: 'PROCESS_CLEANUP_UNCONFIRMED',
  });
  expect(merge).not.toHaveBeenCalled();
  expect(cleanup).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledWith('unknown-process');
});
