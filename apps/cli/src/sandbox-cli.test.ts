import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostStatusFixture } from '../test-fixtures/host-status.js';
import { cleanSandboxes, listSandboxes } from './sandbox-cli.js';
import { renderBanner } from './renderer.js';
import { renderOrbitalFrame, type OrbitalViewModel } from './tui.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.resolve('.tmp', 'sandbox-cli-'));
  tempDirs.push(dir);
  return dir;
}

describe('saturn sandbox CLI & TUI status display', () => {
  it('lists and cleans sandboxes by status, age (--older-than), and --all', async () => {
    const root = await makeTempWorkspace();
    const oldRunDir = path.join(workspaceDataDir(root), 'sandboxes', 'run-old', 'main');
    const newRunDir = path.join(workspaceDataDir(root), 'sandboxes', 'run-new', 'workers', 'w1');
    await mkdir(path.join(oldRunDir, 'work'), { recursive: true });
    await mkdir(path.join(newRunDir, 'work'), { recursive: true });
    await writeFile(path.join(oldRunDir, 'work', 'a.bin'), Buffer.alloc(1024));
    await writeFile(path.join(newRunDir, 'work', 'b.bin'), Buffer.alloc(2048));

    const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const nowIso = new Date().toISOString();

    await writeFile(
      path.join(oldRunDir, 'meta.json'),
      JSON.stringify({
        runId: 'run-old',
        role: 'main',
        memberId: 'main',
        sandboxProfile: 'main',
        backend: 'docker',
        image: 'saturn-sandbox:latest',
        containerId: '',
        workDir: path.join(oldRunDir, 'work'),
        status: 'completed',
        createdAt: twoDaysAgo,
        updatedAt: twoDaysAgo,
      }),
    );
    await writeFile(
      path.join(newRunDir, 'meta.json'),
      JSON.stringify({
        runId: 'run-new',
        role: 'worker',
        memberId: 'w1',
        sandboxProfile: 'readonly',
        backend: 'docker',
        image: 'saturn-sandbox:latest',
        containerId: '',
        workDir: path.join(newRunDir, 'work'),
        status: 'running',
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    );

    const listed = await listSandboxes(root);
    expect(listed.sandboxes).toHaveLength(2);
    expect(listed.totalSizeBytes).toBeGreaterThanOrEqual(3072);

    // Clean only sandboxes older than 24 hours
    const cleanedOld = await cleanSandboxes(root, { olderThanHours: 24 });
    expect(cleanedOld.removedSandboxes).toBe(1);
    await expect(access(oldRunDir)).rejects.toThrow();
    await expect(access(newRunDir)).resolves.toBeUndefined();

    // Clean all remaining sandboxes
    const cleanedAll = await cleanSandboxes(root, { all: true });
    expect(cleanedAll.removedSandboxes).toBe(1);
    await expect(access(newRunDir)).rejects.toThrow();

    // Per-session sandboxes under .saturn/sessions/<sessionId>/sandboxes/
    const sess1Dir = path.join(workspaceDataDir(root), 'sessions', 'sess-one', 'sandboxes', 'run-1', 'main');
    const sess2Dir = path.join(workspaceDataDir(root), 'sessions', 'sess-two', 'sandboxes', 'run-2', 'main');
    await mkdir(path.join(sess1Dir, 'work'), { recursive: true });
    await mkdir(path.join(sess2Dir, 'work'), { recursive: true });
    await writeFile(path.join(sess1Dir, 'work', 'x.bin'), Buffer.alloc(512));
    await writeFile(path.join(sess2Dir, 'work', 'y.bin'), Buffer.alloc(1024));
    await writeFile(
      path.join(sess1Dir, 'meta.json'),
      JSON.stringify({
        sessionId: 'sess-one',
        runId: 'run-1',
        role: 'main',
        memberId: 'main',
        status: 'completed',
      }),
    );
    await writeFile(
      path.join(sess2Dir, 'meta.json'),
      JSON.stringify({
        sessionId: 'sess-two',
        runId: 'run-2',
        role: 'main',
        memberId: 'main',
        status: 'completed',
      }),
    );
    expect((await listSandboxes(root)).sandboxes).toHaveLength(2);
    expect((await listSandboxes(root, { sessionId: 'sess-one' })).sandboxes).toHaveLength(1);
    const cleanedSess1 = await cleanSandboxes(root, { all: true, sessionId: 'sess-one' });
    expect(cleanedSess1.removedSandboxes).toBe(1);
    await expect(access(sess1Dir)).rejects.toThrow();
    await expect(access(sess2Dir)).resolves.toBeUndefined();
  });

  it('renders active sandbox and unsafe fallback status in TUI dock, sidebar, and banner', () => {
    const baseModel: OrbitalViewModel = {
      workdir: '/tmp/ws',
      hostPhase: 'ready',
      profileLabel: 'GPT-5',
      credReady: true,
      workspaceTools: true,
      activeMode: {
        ref: 'security@1',
        displayName: '通用安全任务模式',
        description: 'Security mode',
      },
      sandbox: {
        backend: 'docker',
        scope: 'per_run_and_worker',
        state: 'ready',
        image: 'saturn-sandbox:latest',
        activeContainers: 2,
        fallbackActive: false,
      },
      skillRefs: [],
      runCount: 1,
      turnCount: 1,
      todos: [],
      inboxCount: 0,
      activeRun: true,
      satellites: [{ id: 'main', role: 'main', status: 'running' }],
      entries: [],
      scrollOffset: 0,
      showSidebar: true,
      buffer: '',
      cursor: 0,
      color: false,
    };

    const frame = renderOrbitalFrame(baseModel, 120, 30);
    const joined = frame.lines.join('\n');
    expect(joined).toContain('sandbox:docker(2)');
    expect(joined).toContain('Sandbox docker · 2 containers');

    const fallbackFrame = renderOrbitalFrame(
      {
        ...baseModel,
        sandbox: {
          backend: 'docker',
          scope: 'per_run_and_worker',
          state: 'fallback_host',
          activeContainers: 0,
          fallbackActive: true,
        },
      },
      120,
      30,
    );
    const fallbackJoined = fallbackFrame.lines.join('\n');
    expect(fallbackJoined).toContain('⚠ sandbox:docker→host');

    const banner = renderBanner({
      workdir: '/tmp/ws',
      skillRefs: [],
      ownedHost: true,
      status: hostStatusFixture({
        epoch: 1,
        ...(baseModel.activeMode ? { activeMode: baseModel.activeMode } : {}),
        ...(baseModel.sandbox ? { sandbox: baseModel.sandbox } : {}),
      }),
    });
    expect(banner).toContain('Sandbox:');
    expect(banner).toContain('docker');
  });
});
