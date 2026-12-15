import { projectSandboxWorkDir, workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostStatusFixture } from '../test-fixtures/host-status.js';
import { CliError } from './cli-diagnostics.js';
import * as hostCommands from './host-command.js';
import { cleanSandboxes, listSandboxes } from './sandbox-cli.js';
import { renderBanner } from './renderer.js';
import { renderOrbitalFrame, type OrbitalViewModel } from './tui.js';

const tempDirs: string[] = [];
const { execDocker } = vi.hoisted(() => ({
  execDocker: vi.fn<(args: string[]) => Promise<{ stdout: string }>>(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: Object.assign(actual.execFile.bind(undefined), {
      [Symbol.for('nodejs.util.promisify.custom')]: (command: string, args: string[]) => {
        if (command !== 'docker') throw new Error('Unexpected subprocess in sandbox CLI test');
        return execDocker(args);
      },
    }),
  };
});

beforeEach(() => {
  execDocker.mockReset().mockResolvedValue({ stdout: '' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.resolve('.tmp', 'sandbox-cli-'));
  tempDirs.push(dir);
  return dir;
}

async function writeSandboxFixture(root: string, member: string[], meta: Record<string, unknown>) {
  const directory = path.join(workspaceDataDir(root), 'sandboxes', ...member);
  await mkdir(path.join(directory, 'work'), { recursive: true });
  await writeFile(path.join(directory, 'work', 'fixture.txt'), 'output');
  await writeFile(path.join(directory, 'meta.json'), JSON.stringify(meta));
  return directory;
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

  it('lists and cleans a recorded project copy while leaving adjacent project data alone', async () => {
    const root = await makeTempWorkspace();
    const dataDir = workspaceDataDir(root);
    const memberDir = path.join(dataDir, 'sessions', 'session', 'sandboxes', 'run', 'main');
    const workDir = projectSandboxWorkDir(root, dataDir, memberDir);
    const adjacent = path.join(root, '.saturn', 'keep.txt');
    await mkdir(memberDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    await writeFile(adjacent, 'project data');
    const meta = JSON.stringify({ workLocation: 'project', workDir, status: 'completed' });
    await writeFile(path.join(memberDir, 'meta.json'), meta);
    await writeFile(path.join(workDir, 'output.bin'), Buffer.alloc(1024));

    await expect(listSandboxes(root, { sessionId: 'session' })).resolves.toMatchObject({
      sandboxes: [{ workDir, sizeBytes: Buffer.byteLength(meta) + 1024 }],
    });
    await expect(cleanSandboxes(root, { sessionId: 'session' })).resolves.toMatchObject({
      removedSandboxes: 1,
    });
    await expect(access(path.dirname(workDir))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(memberDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(adjacent)).resolves.toBeUndefined();
  });

  it('keeps the sandbox record for retry when project work cleanup cannot verify its directory', async () => {
    const root = await makeTempWorkspace();
    const other = await makeTempWorkspace();
    const dataDir = workspaceDataDir(root);
    const memberDir = path.join(dataDir, 'sandboxes', 'run', 'main');
    const workDir = projectSandboxWorkDir(root, dataDir, memberDir);
    const otherFile = path.join(other, 'work', 'retained.txt');
    await mkdir(path.dirname(otherFile));
    await writeFile(otherFile, 'adjacent data');
    await mkdir(path.dirname(path.dirname(workDir)), { recursive: true });
    await symlink(other, path.dirname(workDir), 'junction');
    await mkdir(memberDir, { recursive: true });
    await writeFile(
      path.join(memberDir, 'meta.json'),
      JSON.stringify({ workLocation: 'project', workDir, status: 'completed' }),
    );

    await expect(cleanSandboxes(root)).resolves.toMatchObject({ removedSandboxes: 0 });
    await expect(access(memberDir)).resolves.toBeUndefined();
    await expect(access(otherFile)).resolves.toBeUndefined();
    await rm(path.dirname(workDir));
    await mkdir(workDir, { recursive: true });
    await expect(cleanSandboxes(root)).resolves.toMatchObject({ removedSandboxes: 1 });
    await expect(access(otherFile)).resolves.toBeUndefined();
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

  it('lists targets and preserves Docker-unknown directories even with explicit --all', async () => {
    const root = await makeTempWorkspace();
    const target = await writeSandboxFixture(root, ['run-one', 'targets', 'owner', 'service'], {
      role: 'target',
      status: 'running',
      containerId: 'a'.repeat(64),
    });
    execDocker.mockRejectedValue(new Error('Docker unavailable'));
    const listing = await listSandboxes(root);
    expect(listing).toMatchObject({ dockerStatus: 'unavailable', activeContainers: null });
    expect(listing.sandboxes).toEqual([
      expect.objectContaining({
        role: 'target',
        memberId: 'service',
        containerState: 'unknown',
        containerRunning: null,
      }),
    ]);
    await expect(cleanSandboxes(root, { all: true, yes: true })).resolves.toMatchObject({
      removedSandboxes: 0,
      removedContainers: 0,
      dockerStatus: 'unavailable',
    });
    await expect(access(target)).resolves.toBeUndefined();
    expect(execDocker.mock.calls.every(([args]) => args[0] === 'ps')).toBe(true);
  });

  it('removes stopped orphans without force and preserves active or unexpired TTL records', async () => {
    const root = await makeTempWorkspace();
    const exited = '1'.repeat(64);
    const running = '2'.repeat(64);
    const retained = '3'.repeat(64);
    const orphan = await writeSandboxFixture(root, ['orphan', 'targets', 'owner', 'server'], {
      role: 'target',
      status: 'running',
      containerId: exited,
    });
    const live = await writeSandboxFixture(root, ['live', 'main'], {
      role: 'main',
      status: 'completed',
      containerId: running,
    });
    const ttl = await writeSandboxFixture(root, ['ttl', 'main'], {
      role: 'main',
      status: 'completed',
      containerId: retained,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    execDocker.mockImplementation(async ([command]) => ({
      stdout:
        command === 'ps'
          ? [
              { ID: exited, State: 'exited' },
              { ID: running, State: 'running' },
              { ID: retained, State: 'exited' },
            ]
              .map((entry) => JSON.stringify(entry))
              .join('\n')
          : '',
    }));

    await expect(cleanSandboxes(root)).resolves.toMatchObject({ removedSandboxes: 1, removedContainers: 1 });
    expect(execDocker.mock.calls.filter(([args]) => args[0] === 'rm')).toEqual([[['rm', exited]]]);
    await expect(access(orphan)).rejects.toThrow();
    await expect(access(live)).resolves.toBeUndefined();
    await expect(access(ttl)).resolves.toBeUndefined();
  });

  it('keeps pending outputs and their live containers even for --all --yes', async () => {
    const root = await makeTempWorkspace();
    const id = 'f'.repeat(64);
    const slot = await writeSandboxFixture(root, ['keep', 'main'], {
      role: 'main',
      status: 'running',
      containerId: id.slice(0, 12),
      outputState: 'pending',
    });
    execDocker.mockImplementation(async ([command]) => ({
      stdout: command === 'ps' ? JSON.stringify({ ID: id, State: 'running' }) : '',
    }));
    await expect(cleanSandboxes(root, { all: true, dryRun: true })).resolves.toMatchObject({
      planned: { sandboxes: 0, containers: 0 },
    });
    await expect(cleanSandboxes(root, { all: true, yes: true })).resolves.toMatchObject({
      removedSandboxes: 0,
      removedContainers: 0,
    });
    expect(execDocker.mock.calls.some(([args]) => args[0] === 'rm')).toBe(false);
    await expect(access(path.join(slot, 'work', 'fixture.txt'))).resolves.toBeUndefined();
  });

  it('plans cleanup without side effects and needs consent before removing a live container', async () => {
    const root = await makeTempWorkspace();
    const id = 'a'.repeat(64);
    const live = await writeSandboxFixture(root, ['live', 'main'], {
      role: 'main',
      status: 'running',
      containerId: id,
    });
    execDocker.mockImplementation(async ([command]) => ({
      stdout: command === 'ps' ? JSON.stringify({ ID: id, State: 'running' }) : '',
    }));

    await expect(cleanSandboxes(root, { all: true, dryRun: true })).resolves.toMatchObject({
      planned: { sandboxes: 1, containers: 1 },
      removedSandboxes: 0,
      removedContainers: 0,
    });
    await expect(cleanSandboxes(root, { all: true })).rejects.toMatchObject({
      code: 'USAGE',
      detail: expect.stringContaining('--all --yes'),
    });
    expect(execDocker.mock.calls.some(([args]) => args[0] === 'rm')).toBe(false);
    await expect(access(live)).resolves.toBeUndefined();
    await expect(cleanSandboxes(root, { all: true, yes: true })).resolves.toMatchObject({
      removedSandboxes: 1,
      removedContainers: 1,
    });
    expect(execDocker.mock.calls.filter(([args]) => args[0] === 'rm')).toEqual([[['rm', '-f', id]]]);
    await expect(access(live)).rejects.toThrow();
  });

  it('removes only empty networks with both Saturn labels and the matching workspace hash', async () => {
    const root = await makeTempWorkspace();
    const { workspaceHash } = await listSandboxes(root);
    const available = 'a'.repeat(64);
    const attached = 'b'.repeat(64);
    const foreign = 'c'.repeat(64);
    execDocker.mockImplementation(async ([command, subcommand, id]) => {
      if (command === 'network' && subcommand === 'ls')
        return { stdout: [available, attached, foreign].join('\n') };
      if (command === 'network' && subcommand === 'inspect')
        return {
          stdout: JSON.stringify([
            {
              Id: id,
              Name: 'saturn-net-test',
              Labels: {
                'saturn.managed': 'true',
                'saturn.workspace': id === foreign ? 'foreign' : workspaceHash,
              },
              Containers: id === attached ? { ['d'.repeat(64)]: {} } : {},
            },
          ]),
        };
      return { stdout: '' };
    });
    await expect(cleanSandboxes(root)).resolves.toMatchObject({ removedNetworks: 1 });
    expect(execDocker.mock.calls.filter(([args]) => args[1] === 'rm')).toEqual([
      [['network', 'rm', available]],
    ]);
  });

  it('removes the owned network after force-removing its active container', async () => {
    const root = await makeTempWorkspace();
    const { workspaceHash } = await listSandboxes(root);
    const container = 'a'.repeat(64);
    const network = 'b'.repeat(64);
    const query = vi.spyOn(hostCommands, 'sendHostCommand').mockRejectedValue(new CliError('HOST_TIMEOUT'));
    let removed = false;
    execDocker.mockImplementation(async ([command, action]) => {
      if (command === 'ps') return { stdout: JSON.stringify({ ID: container, State: 'running' }) };
      if (command === 'rm') removed = true;
      if (command === 'network' && action === 'ls') return { stdout: network };
      if (command === 'network' && action === 'inspect')
        return {
          stdout: JSON.stringify([
            {
              Id: network,
              Name: 'saturn-net-active',
              Labels: {
                'saturn.managed': 'true',
                'saturn.workspace': workspaceHash,
                'saturn.run': 'run-active',
              },
              Containers: removed ? {} : { [container]: {} },
            },
          ]),
        };
      return { stdout: '' };
    });
    await expect(cleanSandboxes(root, { all: true, yes: true })).resolves.toMatchObject({
      removedContainers: 1,
      removedNetworks: 1,
    });
    expect(query).not.toHaveBeenCalled();
    expect(execDocker.mock.calls.filter(([args]) => args.includes('rm'))).toEqual([
      [['rm', '-f', container]],
      [['network', 'rm', network]],
    ]);
  });
});
