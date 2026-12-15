import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentId,
  AgentSessionId,
  AttemptId,
  JsonValue,
  RunId,
  SessionId,
  ToolContext,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertSandboxPathContained,
  buildDockerRunArgs,
  buildTargetDockerRunArgs,
  CONTAINER_PROCESS_LAUNCH_SCRIPT,
  CONTAINER_PROCESS_STOP_SCRIPT,
  confirmWorkspaceContainerStopped,
  createContainerSandboxBackend,
  createDockerContainerRunner,
  createHostExecutionBackend,
  createWorkspaceTools,
  isWorkspaceContainerWriteQuarantined,
  validateTargetCapabilities,
  validateTargetName,
  validateTargetSeedFilePath,
} from './index.js';
import type { ContainerRunner, ContainerSandboxSession } from './index.js';
import { globWorkspace } from './workspace-discovery.js';

const tempDirs: string[] = [];

function findPosixShell() {
  if (process.platform !== 'win32') return '/bin/sh';
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true });
  if (git.status !== 0) return;
  const shell = path.resolve(git.stdout.trim(), '../../../usr/bin/sh.exe');
  return existsSync(shell) ? shell : undefined;
}

const posixShell = findPosixShell();

function runStopScript(cwd: string, setup: string, token: string, mode: 'sync' | 'probe') {
  const script = CONTAINER_PROCESS_STOP_SCRIPT.replaceAll('/proc', 'fake-proc');
  return spawnSync(posixShell!, ['-c', `${setup}\n${script}`, '--', 'pidfile', token, mode], {
    cwd,
    env: { ...process.env, PATH: [path.dirname(posixShell!), process.env.PATH].join(path.delimiter) },
  });
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.resolve('.tmp', prefix));
  tempDirs.push(dir);
  return dir;
}

function makeContext(
  workingDirectory: string,
  agentSessionId = 'agent-sess-1' as AgentSessionId,
): ToolContext {
  return {
    workspaceId: 'ws-1' as WorkspaceId,
    sessionId: 'sess-1' as SessionId,
    runId: 'run-1' as RunId,
    agentId: 'agent-1' as AgentId,
    agentSessionId,
    turnId: 'turn-1' as TurnId,
    attemptId: 'att-1' as AttemptId,
    executionKey: 'exec-key-1',
    workingDirectory,
    signal: new AbortController().signal,
    logger: {
      info: () => {},
      error: () => {},
    },
  };
}

describe('ContainerSandboxBackend & security guards', () => {
  it.skipIf(!posixShell)('counts a process group containing only zombies as stopped', async () => {
    const root = await makeTempDir('docker-zombie-group-');
    await mkdir(path.join(root, 'fake-proc', 'self'), { recursive: true });
    await mkdir(path.join(root, 'fake-proc', '101'));
    await writeFile(path.join(root, 'fake-proc', 'self', 'stat'), 'self\n');
    await writeFile(path.join(root, 'fake-proc', '101', 'stat'), '101 (zombie) Z 1 909 909\n');
    await writeFile(path.join(root, 'pidfile'), '909\n');
    const result = runStopScript(root, 'kill() { return 0; }', '', 'probe');
    expect(result.status).toBe(0);
  });

  it.skipIf(!posixShell)(
    'tries token recovery for a truncated pidfile and does not wait ten seconds for KILL',
    async () => {
      const root = await makeTempDir('docker-token-group-');
      await mkdir(path.join(root, 'fake-proc', 'self'), { recursive: true });
      await mkdir(path.join(root, 'fake-proc', '101'));
      await writeFile(path.join(root, 'fake-proc', 'self', 'stat'), 'self\n');
      await writeFile(path.join(root, 'fake-proc', '101', 'stat'), '101 (worker) S 1 909 909\n');
      await writeFile(path.join(root, 'fake-proc', '101', 'environ'), 'SATURN_PROCESS_TOKEN=fixture\0');
      await writeFile(path.join(root, 'pidfile'), '909');
      const fixtures = `
kill() {
  case "$1" in
    -TERM) printf 'TERM\\n' >> signals ;;
    -KILL) printf 'KILL\\n' >> signals; rm -f fake-proc/101/environ ;;
  esac
  return 0
}
sleep() {
  [ "$1" = 1 ] || return 1
  printf 'sleep\\n' >> signals
}
`;
      const result = runStopScript(root, fixtures, 'fixture', 'sync');
      expect(result.status).toBe(0);
      expect(await readFile(path.join(root, 'signals'), 'utf8')).toBe('TERM\nsleep\nKILL\nsleep\n');
    },
  );

  it('builds hardened docker args for docker, gvisor, and sysbox and forbids docker.sock mounts', () => {
    const dockerArgs = buildDockerRunArgs({
      backend: 'docker',
      name: 'saturn-test-1',
      image: 'saturn-sandbox:latest',
      workDirHost: '/host/work',
      workDirContainer: '/workspace',
      network: 'none',
      capAdd: ['SYS_PTRACE'],
      readonlyMounts: [{ hostPath: '/host/chal', containerPath: '/readonly/chal' }],
      resources: { cpus: 2, memoryMb: 2048, pidsLimit: 256 },
      user: '1000:1000',
      workspaceHash: 'abcd1234',
      runId: 'run-1',
      memberId: 'main',
    });

    expect(dockerArgs).not.toContain('--gpus');
    expect(dockerArgs).toContain('--cap-drop=ALL');
    expect(dockerArgs).toContain('--security-opt=no-new-privileges');
    expect(dockerArgs).toContain('--cap-add=SYS_PTRACE');
    expect(dockerArgs).toContain('--network=none');
    expect(dockerArgs).toContain('--user');
    expect(dockerArgs).toContain('1000:1000');
    expect(dockerArgs).toContain('--cpus=2');
    expect(dockerArgs).toContain('--memory=2048m');
    expect(dockerArgs).toContain('--pids-limit=256');
    expect(dockerArgs).toContain('/tmp:rw,noexec,nosuid,size=512m');
    expect(dockerArgs).toContain('saturn.managed=true');
    expect(dockerArgs).toContain('saturn.workspace=abcd1234');
    expect(dockerArgs).toContain('saturn.run=run-1');
    expect(dockerArgs).toContain('saturn.member=main');
    expect(dockerArgs).toContain('/host/work:/workspace:rw');
    expect(dockerArgs).toContain('/host/chal:/readonly/chal:ro');
    expect(dockerArgs).not.toContain('SATURN_PROVIDER_API_KEY');

    const gvisorArgs = buildDockerRunArgs({
      backend: 'gvisor',
      name: 'saturn-gvisor',
      image: 'saturn-sandbox:latest',
      workDirHost: '/host/work',
      workDirContainer: '/workspace',
      network: 'none',
      workspaceHash: 'abcd1234',
      runId: 'run-1',
      memberId: 'main',
    });
    expect(gvisorArgs).toContain('--runtime=runsc');

    const sysboxArgs = buildDockerRunArgs({
      backend: 'sysbox',
      name: 'saturn-sysbox',
      image: 'saturn-sandbox:latest',
      workDirHost: '/host/work',
      workDirContainer: '/workspace',
      network: 'internal',
      user: '1000:1000',
      workspaceHash: 'abcd1234',
      runId: 'run-1',
      memberId: 'main',
    });
    expect(sysboxArgs).toContain('--runtime=sysbox-runc');
    expect(sysboxArgs).not.toContain('--user');

    expect(() =>
      buildDockerRunArgs({
        backend: 'docker',
        name: 'bad',
        image: 'saturn-sandbox:latest',
        workDirHost: '/var/run/docker.sock',
        workDirContainer: '/workspace',
        network: 'none',
        workspaceHash: 'abcd1234',
        runId: 'run-1',
        memberId: 'main',
      }),
    ).toThrow(/docker\.sock/i);

    expect(() =>
      buildDockerRunArgs({
        backend: 'docker',
        name: 'bad-ro',
        image: 'saturn-sandbox:latest',
        workDirHost: '/host/work',
        workDirContainer: '/workspace',
        network: 'none',
        readonlyMounts: [{ hostPath: '/etc/passwd', containerPath: '/etc/passwd' }],
        workspaceHash: 'abcd1234',
        runId: 'run-1',
        memberId: 'main',
      }),
    ).toThrow(/\/etc/i);

    const bridgeKvmArgs = buildDockerRunArgs({
      backend: 'docker',
      name: 'saturn-heavy-1',
      image: 'saturn-sandbox:latest',
      workDirHost: '/host/work',
      workDirContainer: '/workspace',
      network: 'bridge',
      kvm: true,
      readonlyMounts: [{ hostPath: '/host/linux-src', containerPath: '/readonly/linux-src' }],
      workspaceHash: 'abcd1234',
      runId: 'run-1',
      memberId: 'main',
    });
    expect(bridgeKvmArgs).toContain('--network=bridge');
    expect(bridgeKvmArgs).toContain('--device');
    expect(bridgeKvmArgs).toContain('/dev/kvm');
    expect(bridgeKvmArgs).toContain('/host/linux-src:/readonly/linux-src:ro');
    expect(bridgeKvmArgs).not.toContain('--privileged');

    for (const [hostPath, containerPath] of [
      ['/', '/readonly/root'],
      ['/etc', '/readonly/etc'],
      ['/etc/shadow', '/readonly/shadow'],
      ['/proc', '/readonly/proc'],
      ['/sys', '/readonly/sys'],
      ['/dev', '/readonly/dev'],
      ['/var/run/docker.sock', '/readonly/sock'],
      ['/workspace', '/readonly/ws'],
      ['/host/../etc', '/readonly/trav'],
      ['/host/safe', '/readonly/../etc'],
      ['/host/safe', '/etc/passwd'],
    ] as const) {
      expect(() =>
        buildDockerRunArgs({
          backend: 'docker',
          name: 'bad-mount',
          image: 'saturn-sandbox:latest',
          workDirHost: '/host/work',
          workDirContainer: '/workspace',
          network: 'none',
          readonlyMounts: [{ hostPath, containerPath }],
          workspaceHash: 'abcd1234',
          runId: 'run-1',
          memberId: 'main',
        }),
      ).toThrow(/SANDBOX|readonly|forbidden|protected|root|\.\./i);
    }
  });

  it('discovers a contained directory whose name starts with two dots', async () => {
    const root = await makeTempDir('sandbox-dot-directory-');
    const directory = path.join(root, '..fixtures');
    await mkdir(directory);
    await writeFile(path.join(directory, 'note.txt'), 'fixture');

    await expect(
      globWorkspace(
        { root, target: root, strictSymlinks: true },
        '..fixtures/*.txt',
        10,
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ paths: ['..fixtures/note.txt'] });
  });

  it('rejects host-side symlink escapes on read_file, write_file, edit_file, and glob', async () => {
    const base = await makeTempDir('sandbox-symlink-');
    const hostRoot = path.join(base, 'repo');
    const workDir = path.join(base, 'work');
    const outsideDir = path.join(base, 'outside-dir');
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    await mkdir(hostRoot, { recursive: true });
    await mkdir(workDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(outsideSecret, 'TOP_SECRET_HOST_DATA\n', 'utf8');
    await writeFile(path.join(workDir, 'safe.txt'), 'hello\n', 'utf8');

    const escapeDir = path.join(workDir, 'escape-dir');
    await symlink(outsideDir, escapeDir, process.platform === 'win32' ? 'junction' : 'dir');
    const escapedPath = path.join(escapeDir, 'secret.txt');
    await expect(assertSandboxPathContained(workDir, escapedPath)).rejects.toMatchObject({
      code: 'SANDBOX_SYMLINK_ESCAPE',
    });

    if (process.platform !== 'win32') {
      const escapingLink = path.join(workDir, 'escape.txt');
      const brokenEscapingLink = path.join(workDir, 'broken-escape.txt');
      await symlink(outsideSecret, escapingLink);
      await symlink(path.join(base, 'nonexistent-host-file'), brokenEscapingLink);

      await expect(assertSandboxPathContained(workDir, escapingLink)).rejects.toMatchObject({
        code: 'SANDBOX_SYMLINK_ESCAPE',
      });
      await expect(assertSandboxPathContained(workDir, brokenEscapingLink)).rejects.toMatchObject({
        code: 'SANDBOX_SYMLINK_ESCAPE',
      });
    }

    const session: ContainerSandboxSession = {
      runId: 'run-1' as RunId,
      agentSessionId: 'agent-sess-1' as AgentSessionId,
      memberId: 'main',
      containerId: 'cid-main',
      hostWorkDir: workDir,
      containerWorkDir: '/workspace',
      readonly: false,
      readonlyMounts: [],
      backend: 'docker',
      image: 'saturn-sandbox:latest',
      network: 'none',
    };

    const runner: ContainerRunner = {
      checkRuntime: async () => ({ ok: true }),
      hasImage: async () => true,
      listManagedContainers: async () => [],
      startContainer: async () => ({ containerId: 'cid-main' }),
      execInContainer: async () => ({ launched: true, exitCode: 0, signal: null }),
      execCaptureBuffer: async () => ({
        exitCode: 0,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        truncated: false,
      }),
      spawnExec: () => new EventEmitter() as unknown as ChildProcess,
      removeContainer: async () => {},
      buildExecProcessInput: (_id, _wd, input) => input,
    };

    const backend = createContainerSandboxBackend({
      runner,
      hostFallback: createHostExecutionBackend((wd) => wd),
      resolveSession: (target) => (target?.agentSessionId === 'agent-sess-1' ? session : undefined),
    });

    const tools = createWorkspaceTools(hostRoot, false, { phase2: true, executionBackend: backend });
    const byName = new Map(tools.map((t) => [t.definition.name, t]));
    const ctx = makeContext(hostRoot);

    const readTool = byName.get('read_file')!;
    await expect(
      readTool.handler.resolveResources!({ path: 'escape-dir/secret.txt' }, hostRoot, ctx),
    ).rejects.toMatchObject({
      code: 'SANDBOX_SYMLINK_ESCAPE',
    });
    if (process.platform !== 'win32') {
      await expect(
        readTool.handler.resolveResources!({ path: 'escape.txt' }, hostRoot, ctx),
      ).rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' });
      await expect(
        readTool.handler.resolveResources!({ path: 'broken-escape.txt' }, hostRoot, ctx),
      ).rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' });
    }

    const writeTool = byName.get('write_file')!;
    await expect(
      writeTool.handler.resolveResources!({ path: 'escape-dir/secret.txt', content: 'pwn' }, hostRoot, ctx),
    ).rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' });

    const editTool = byName.get('edit_file')!;
    await expect(
      editTool.handler.resolveResources!(
        { path: 'escape-dir/secret.txt', old_text: 'a', new_text: 'b' },
        hostRoot,
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' });

    const globTool = byName.get('glob')!;
    const globRes = await globTool.handler.resolveResources!({ pattern: '**/*' }, hostRoot, ctx);
    const globOut = await globTool.handler.invoke({ pattern: '**/*' }, { ...ctx, resources: globRes });
    expect(globOut.outcome.status).toBe('error');
    if (globOut.outcome.status === 'error') {
      expect(globOut.outcome.error.code).toBe('SANDBOX_SYMLINK_ESCAPE');
    }

    // Safe regular file inside workDir still reads cleanly
    const safeRes = await readTool.handler.resolveResources!({ path: 'safe.txt' }, hostRoot, ctx);
    const safeOut = await readTool.handler.invoke({ path: 'safe.txt' }, { ...ctx, resources: safeRes });
    expect(safeOut.outcome.status).toBe('success');
  });

  it('routes commands, grep, container readonly reads, and enforces readonly profile', async () => {
    const base = await makeTempDir('sandbox-routing-');
    const hostRoot = path.join(base, 'repo');
    const mainWork = path.join(base, 'main-work');
    const roWork = path.join(base, 'ro-work');
    await mkdir(hostRoot, { recursive: true });
    await mkdir(mainWork, { recursive: true });
    await mkdir(roWork, { recursive: true });
    await writeFile(path.join(mainWork, 'hello.txt'), 'needle line\n', 'utf8');
    await writeFile(path.join(roWork, 'hello.txt'), 'readonly needle\n', 'utf8');

    const sessions = new Map<AgentSessionId, ContainerSandboxSession>([
      [
        'main-sess' as AgentSessionId,
        {
          runId: 'run-1' as RunId,
          agentSessionId: 'main-sess' as AgentSessionId,
          memberId: 'main',
          containerId: 'cid-main',
          hostWorkDir: mainWork,
          containerWorkDir: '/workspace',
          readonly: false,
          readonlyMounts: [],
          backend: 'docker',
          image: 'saturn-sandbox:latest',
          network: 'none',
        },
      ],
      [
        'ro-sess' as AgentSessionId,
        {
          runId: 'run-1' as RunId,
          agentSessionId: 'ro-sess' as AgentSessionId,
          memberId: 'auditor',
          containerId: 'cid-ro',
          hostWorkDir: roWork,
          containerWorkDir: '/workspace',
          readonly: true,
          readonlyMounts: [],
          backend: 'docker',
          image: 'saturn-sandbox:latest',
          network: 'none',
        },
      ],
    ]);

    const execCalls: Array<{ containerId: string; command: readonly string[]; workdir: string }> = [];
    const runner: ContainerRunner = {
      checkRuntime: async () => ({ ok: true }),
      hasImage: async () => true,
      listManagedContainers: async () => [],
      startContainer: async () => ({ containerId: 'cid-main' }),
      async execInContainer(options) {
        execCalls.push({
          containerId: options.containerId,
          command: options.command,
          workdir: options.workdir,
        });
        // Emit > 70 KiB to exercise 64 KiB truncation & spill
        await options.onStdout(Buffer.from('X'.repeat(70 * 1024)));
        return { launched: true, exitCode: 0, signal: null };
      },
      async execCaptureBuffer(_containerId, command, options) {
        if (command.at(-1) === '/etc/paged') {
          const offset = command[0] === 'cat' ? 0 : Number(command.at(-2)) - 1;
          const file = Buffer.from('x'.repeat(32 * 1024 - 1) + '文\n' + 'y\n'.repeat(200_000));
          const stdout = file.subarray(offset, offset + (options?.maxBytes ?? file.length));
          return {
            exitCode: 0,
            stdout,
            stderr: Buffer.alloc(0),
            truncated: offset + stdout.length < file.length,
          };
        }
        if (command.includes('/etc/os-release')) {
          return {
            exitCode: 0,
            stdout: Buffer.from('PRETTY_NAME="Ubuntu 24.04 LTS"\n'),
            stderr: Buffer.alloc(0),
            truncated: false,
          };
        }
        return {
          exitCode: 1,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from('No such file'),
          truncated: false,
        };
      },
      spawnExec(_containerId, _command) {
        const child = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          exitCode: number | null;
          signalCode: string | null;
          kill: () => void;
        };
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => {};
        setImmediate(() => {
          child.stdout.end('/workspace/hello.txt\0' + '1:needle line\n');
          child.stderr.end();
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child as unknown as ChildProcess;
      },
      removeContainer: async () => {},
      buildExecProcessInput: (containerId, workdir, input) => ({
        program: 'docker',
        args: ['exec', '-i', '-w', workdir, containerId, input.program, ...input.args],
        cwd: process.cwd(),
      }),
    };

    const backend = createContainerSandboxBackend({
      runner,
      hostFallback: createHostExecutionBackend((wd) => wd),
      resolveSession: (target) => (target?.agentSessionId ? sessions.get(target.agentSessionId) : undefined),
    });

    const tools = createWorkspaceTools(hostRoot, false, { phase2: true, executionBackend: backend });
    const byName = new Map(tools.map((t) => [t.definition.name, t]));
    const mainCtx = makeContext(hostRoot, 'main-sess' as AgentSessionId);
    const roCtx = makeContext(hostRoot, 'ro-sess' as AgentSessionId);

    // shell runs in main container and truncates 70 KiB output via ProcessOutput
    const shellTool = byName.get('shell')!;
    const shellRes = await shellTool.handler.resolveResources!({ command: 'echo hi' }, hostRoot, mainCtx);
    const shellOut = await shellTool.handler.invoke(
      { command: 'echo hi' },
      { ...mainCtx, resources: shellRes },
    );
    expect(shellOut.outcome.status).toBe('success');
    if (shellOut.outcome.status === 'success') {
      expect((shellOut.outcome.data as { truncated: boolean }).truncated).toBe(true);
    }
    expect(execCalls[0]).toEqual({
      containerId: 'cid-main',
      command: ['/bin/sh', '-c', 'echo hi'],
      workdir: '/workspace',
    });

    // grep runs rg inside container
    const grepTool = byName.get('grep')!;
    const grepRes = await grepTool.handler.resolveResources!({ pattern: 'needle' }, hostRoot, mainCtx);
    const grepOut = await grepTool.handler.invoke({ pattern: 'needle' }, { ...mainCtx, resources: grepRes });
    expect(grepOut.outcome.status).toBe('success');
    if (grepOut.outcome.status === 'success') {
      expect(grepOut.outcome.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('hello.txt:1:needle line'),
      });
    }

    // read_file reads container system file via docker exec without touching host FS
    const readTool = byName.get('read_file')!;
    const pagedCtx = { ...mainCtx, resources: ['container_ro:/etc/paged'] };
    for (const [tool, input, message] of [
      [
        'read_file',
        { path: '/workspace/.saturn-wiki/missing.md' },
        'Path not found in the current workspace',
      ],
      [
        'glob',
        { path: '/workspace/.saturn-wiki/missing', pattern: '*' },
        'Path not found in the current workspace',
      ],
      ['grep', { path: '/workspace/.saturn', pattern: 'sample' }, 'Argument references a protected path'],
      ['glob', { path: '/other', pattern: '*' }, 'Path must stay inside the workspace'],
      ['read_file', { path: '/workspace/.env' }, 'Argument references a protected path'],
    ] as const) {
      await expect(
        byName.get(tool)!.handler.resolveResources!(input, hostRoot, mainCtx),
      ).rejects.toMatchObject({
        code: 'WORKSPACE_PATH_INVALID',
        message,
      });
    }
    await expect(
      backend.readContainerFile!('/other/missing', 0, 32, mainCtx.signal, mainCtx),
    ).rejects.toMatchObject({
      code: 'WORKSPACE_PATH_INVALID',
      message: 'Path not found inside the container. Host paths are not mounted automatically.',
    });
    const bytePage = await readTool.handler.invoke({ path: '/etc/paged', byte_offset: 0 }, pagedCtx);
    expect(bytePage.outcome).toMatchObject({ status: 'success', data: { next_byte_offset: 32 * 1024 - 1 } });
    const next = await readTool.handler.invoke({ path: '/etc/paged', byte_offset: 32 * 1024 - 1 }, pagedCtx);
    expect(next.outcome).toMatchObject({
      status: 'success',
      content: [{ text: expect.stringMatching(/^文/) }],
    });
    const linePage = await readTool.handler.invoke(
      { path: '/etc/paged', offset: 150_000, limit: 1 },
      pagedCtx,
    );
    expect(linePage.outcome).toMatchObject({
      status: 'success',
      data: { totalLines: 200_001, startLine: 150_000, hasMore: true },
      content: [{ text: '150000: y' }],
    });
    const roSysRes = await readTool.handler.resolveResources!({ path: '/etc/os-release' }, hostRoot, mainCtx);
    expect(roSysRes).toEqual(['container_ro:/etc/os-release']);
    const roSysOut = await readTool.handler.invoke(
      { path: '/etc/os-release' },
      { ...mainCtx, resources: roSysRes },
    );
    expect(roSysOut.outcome.status).toBe('success');
    if (roSysOut.outcome.status === 'success') {
      expect(roSysOut.outcome.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('Ubuntu 24.04'),
      });
    }

    // readonly worker denies writes
    const writeTool = byName.get('write_file')!;
    await expect(
      writeTool.handler.resolveResources!({ path: 'blocked.txt', content: 'nope' }, hostRoot, roCtx),
    ).rejects.toMatchObject({ code: 'SANDBOX_READONLY' });
  });

  it('allows immediate edit_file after write_file in container sandbox while detecting external changes', async () => {
    const base = await makeTempDir('sandbox-write-edit-');
    const hostRoot = path.join(base, 'repo');
    const mainWork = path.join(base, 'main-work');
    await mkdir(hostRoot, { recursive: true });
    await mkdir(mainWork, { recursive: true });

    const session: ContainerSandboxSession = {
      runId: 'run-1' as RunId,
      agentSessionId: 'main-sess' as AgentSessionId,
      memberId: 'main',
      containerId: 'cid-main',
      hostWorkDir: mainWork,
      containerWorkDir: '/workspace',
      readonly: false,
      readonlyMounts: [],
      backend: 'docker',
      image: 'saturn-sandbox:latest',
      network: 'none',
    };
    const runner: ContainerRunner = {
      checkRuntime: async () => ({ ok: true }),
      hasImage: async () => true,
      listManagedContainers: async () => [],
      startContainer: async () => ({ containerId: 'cid-main' }),
      execInContainer: async () => ({ launched: true, exitCode: 0, signal: null }),
      execCaptureBuffer: async () => ({
        exitCode: 1,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        truncated: false,
      }),
      spawnExec: () => new EventEmitter() as unknown as ChildProcess,
      removeContainer: async () => {},
      buildExecProcessInput: (_id, _wd, input) => input,
    };

    const backend = createContainerSandboxBackend({
      runner,
      hostFallback: createHostExecutionBackend((wd) => wd),
      resolveSession: (target) => (target?.agentSessionId === 'main-sess' ? session : undefined),
    });

    const tools = createWorkspaceTools(hostRoot, false, { phase2: true, executionBackend: backend });
    const byName = new Map(tools.map((t) => [t.definition.name, t]));
    const snapshots = new Map<string, string>();
    const invoke = async (name: string, input: Record<string, JsonValue>) => {
      const tool = byName.get(name)!;
      const ctx = { ...makeContext(hostRoot, 'main-sess' as AgentSessionId), fileSnapshots: snapshots };
      const resources = await tool.handler.resolveResources!(input, hostRoot, ctx);
      return tool.handler.invoke(input, { ...ctx, resources });
    };

    // 1. New file created via write_file followed immediately by edit_file (relative & /workspace/... paths)
    expect(
      await invoke('write_file', { path: 'exploit/README.md', content: 'Step 1: leak\n' }),
    ).toMatchObject({ effect: 'applied', outcome: { status: 'success', data: { created: true } } });
    expect(
      await invoke('edit_file', {
        path: 'exploit/README.md',
        old_text: 'Step 1: leak',
        new_text: 'Step 1: leak libc',
      }),
    ).toMatchObject({ effect: 'applied', outcome: { status: 'success' } });
    expect(
      await invoke('edit_file', {
        path: '/workspace/exploit/README.md',
        old_text: 'Step 1: leak libc',
        new_text: 'Step 1: full solve',
      }),
    ).toMatchObject({ effect: 'applied', outcome: { status: 'success' } });
    expect(await readFile(path.join(mainWork, 'exploit/README.md'), 'utf8')).toBe('Step 1: full solve\n');

    // 2. Overwrite existing file via write_file followed immediately by edit_file
    expect(await invoke('write_file', { path: 'exploit/solve.py', content: 'print("v1")\n' })).toMatchObject({
      effect: 'applied',
      outcome: { status: 'success', data: { created: true } },
    });
    expect(await invoke('write_file', { path: 'exploit/solve.py', content: 'print("v2")\n' })).toMatchObject({
      effect: 'applied',
      outcome: { status: 'success', data: { created: false } },
    });
    expect(
      await invoke('edit_file', {
        path: 'exploit/solve.py',
        old_text: 'v2',
        new_text: 'v3',
      }),
    ).toMatchObject({ effect: 'applied', outcome: { status: 'success' } });

    // 3. Genuine external modification still triggers FILE_VERSION_CONFLICT
    await writeFile(path.join(mainWork, 'exploit/solve.py'), 'print("external")\n', 'utf8');
    expect(
      await invoke('edit_file', {
        path: 'exploit/solve.py',
        old_text: 'external',
        new_text: 'v4',
      }),
    ).toMatchObject({
      effect: 'none',
      outcome: { status: 'error', error: { code: 'FILE_VERSION_CONFLICT' } },
    });
  });

  it('wraps container start_process with PID file, process token, and deterministic stopCommand', () => {
    const runner = createDockerContainerRunner('docker');
    const first = runner.buildExecProcessInput(
      'cid-123',
      '/workspace',
      { program: 'python3', args: ['-m', 'http.server', '8080'], cwd: '/workspace', timeoutMs: 60_000 },
      'run-1:step-1',
    );
    const retry = runner.buildExecProcessInput(
      'cid-123',
      '/workspace',
      { program: 'python3', args: ['-m', 'http.server', '8080'], cwd: '/workspace', timeoutMs: 60_000 },
      'run-1:step-1',
    );
    expect(first).toEqual(retry);
    expect(first.program).toBe('docker');
    expect(first.args.slice(0, 7)).toEqual([
      'exec',
      '-i',
      '-w',
      '/workspace',
      '-e',
      expect.stringMatching(/^SATURN_PROCESS_TOKEN=[a-f0-9]{24}$/),
      'cid-123',
    ]);
    expect(first.args.slice(7, 11)).toEqual(['/bin/sh', '-c', CONTAINER_PROCESS_LAUNCH_SCRIPT, '--']);
    const pidFile = first.args[11]!;
    expect(pidFile).toMatch(/^\/tmp\/\.saturn-proc-[a-f0-9]{24}\.pid$/);
    expect(first.args.slice(12)).toEqual(['python3', '-m', 'http.server', '8080']);

    const token = first.args[5]!.slice('SATURN_PROCESS_TOKEN='.length);
    expect(first.stopCommand).toMatchObject({
      program: 'docker',
      args: ['exec', 'cid-123', '/bin/sh', '-c', CONTAINER_PROCESS_STOP_SCRIPT, '--', pidFile, token],
    });
  });

  it('builds hardened target container args with internal network, allowlisted SYS_CHROOT, and :ro seed mounts', () => {
    const args = buildTargetDockerRunArgs({
      backend: 'docker',
      name: 'saturn-target-1',
      image: 'saturn-sandbox:latest',
      workDirHost: '/host/targets/target/work',
      workDirContainer: '/workspace',
      networkName: 'saturn-net-abcd1234-run1',
      networkAlias: 'target',
      command: 'socat TCP-LISTEN:9999,reuseaddr,fork EXEC:/workspace/chal',
      capAdd: ['SYS_CHROOT'],
      seedMounts: [{ hostPath: '/host/targets/target/seeds/0-flag', containerPath: '/flag' }],
      resources: { cpus: 2, memoryMb: 2048, pidsLimit: 256 },
      user: '1000:1000',
      workspaceHash: 'abcd1234',
      runId: 'run-1',
      targetName: 'target',
    });

    expect(args).not.toContain('--privileged');
    expect(args).toContain('--cap-drop=ALL');
    expect(args).toContain('--security-opt=no-new-privileges');
    expect(args).toContain('--cap-add=SYS_CHROOT');
    expect(args).toContain('--user');
    expect(args).toContain('0:0');
    expect(args).toContain('--network=saturn-net-abcd1234-run1');
    expect(args).toContain('--network-alias=target');
    expect(args).toContain('saturn.role=target');
    expect(args).toContain('saturn.run_id=run-1');
    expect(args).toContain('/host/targets/target/work:/workspace:rw');
    expect(args).toContain('/host/targets/target/seeds/0-flag:/flag:ro');
    expect(args.slice(-3)).toEqual([
      '/bin/sh',
      '-c',
      'socat TCP-LISTEN:9999,reuseaddr,fork EXEC:/workspace/chal',
    ]);

    const unprivilegedArgs = buildTargetDockerRunArgs({
      backend: 'docker',
      name: 'saturn-target-2',
      image: 'saturn-sandbox:latest',
      workDirHost: '/host/targets/svc/work',
      workDirContainer: '/workspace',
      networkName: 'saturn-net-abcd1234-run1',
      networkAlias: 'svc',
      command: 'python3 -m http.server 8000',
      user: '1000:1000',
      workspaceHash: 'abcd1234',
      runId: 'run-1',
      targetName: 'svc',
    });
    expect(unprivilegedArgs).toContain('--user');
    expect(unprivilegedArgs).toContain('1000:1000');
  });

  it('rejects disallowed target capabilities, invalid target names, and unsafe seedFiles paths', () => {
    expect(validateTargetName(undefined)).toBe('target');
    expect(validateTargetName('Pwn_Svc-1')).toBe('pwn_svc-1');
    expect(() => validateTargetName('../bad')).toThrow(/SANDBOX_TARGET_NAME_INVALID|Invalid target name/);
    expect(() => validateTargetName('bad name')).toThrow(/Invalid target name/);

    expect(validateTargetCapabilities(['sys_chroot', 'SYS_CHROOT'])).toEqual(['SYS_CHROOT']);
    for (const forbiddenCap of ['SYS_ADMIN', 'NET_ADMIN', 'ALL', 'SYS_PTRACE', 'DAC_OVERRIDE']) {
      expect(() => validateTargetCapabilities([forbiddenCap])).toThrow(/not permitted/);
    }

    expect(validateTargetSeedFilePath('/flag')).toBe('/flag');
    expect(validateTargetSeedFilePath('/opt/challenge/flag.txt')).toBe('/opt/challenge/flag.txt');
    for (const badPath of [
      'flag',
      '../flag',
      '/foo/../flag',
      '/',
      '/opt/dir/',
      '/var/run/docker.sock',
      '/proc/self/environ',
      '/sys/kernel',
      '/dev/null',
      '/etc/passwd',
      '/bin/sh',
      '/usr/bin/id',
      '/workspace/flag',
    ]) {
      expect(() => validateTargetSeedFilePath(badPath)).toThrow();
    }

    expect(() =>
      buildTargetDockerRunArgs({
        backend: 'docker',
        name: 'bad-cap',
        image: 'saturn-sandbox:latest',
        workDirHost: '/host/work',
        workDirContainer: '/workspace',
        networkName: 'saturn-net-1',
        networkAlias: 'target',
        command: 'sleep 10',
        capAdd: ['SYS_ADMIN'],
        workspaceHash: 'abcd1234',
        runId: 'run-1',
        targetName: 'target',
      }),
    ).toThrow(/not permitted/);

    expect(() =>
      buildTargetDockerRunArgs({
        backend: 'docker',
        name: 'bad-net',
        image: 'saturn-sandbox:latest',
        workDirHost: '/host/work',
        workDirContainer: '/workspace',
        networkName: 'host',
        networkAlias: 'target',
        command: 'sleep 10',
        workspaceHash: 'abcd1234',
        runId: 'run-1',
        targetName: 'target',
      }),
    ).toThrow(/isolated internal network/);
  });

  it('keeps writes fenced when a replacement container cannot confirm shell termination', async () => {
    const root = await makeTempDir('sandbox-recovery-fence-');
    const context = makeContext(root);
    let containerId = 'fence-test-stopped';
    const replacedId = 'fence-test-replacement';
    const currentSession = (): ContainerSandboxSession => ({
      runId: context.runId,
      agentSessionId: context.agentSessionId,
      memberId: 'main',
      containerId,
      backend: 'docker',
      image: 'saturn-sandbox:latest',
      hostWorkDir: root,
      containerWorkDir: '/workspace',
      readonly: false,
      readonlyMounts: [],
      network: 'none',
    });
    const backend = createContainerSandboxBackend({
      runner: {
        ...createDockerContainerRunner(),
        async execInContainer(input) {
          expect(input.containerId).toBe(replacedId);
          return {
            launched: true,
            exitCode: null,
            signal: null,
            timedOut: true,
            terminationConfirmed: false,
          };
        },
      },
      hostFallback: createHostExecutionBackend(() => root),
      resolveSession: currentSession,
      async recoverSession() {
        confirmWorkspaceContainerStopped(containerId);
        containerId = replacedId;
        return currentSession();
      },
    });
    const tools = createWorkspaceTools(root, false, { executionBackend: backend });
    const invoke = async (name: string, input: Record<string, JsonValue>) => {
      const tool = tools.find(({ definition }) => definition.name === name)!;
      const resources = await tool.handler.resolveResources!(input, context.workingDirectory, context);
      return tool.handler.invoke(input, { ...context, resources });
    };

    try {
      await expect(invoke('shell', { command: 'echo hello' })).resolves.toMatchObject({
        effect: 'unknown',
        outcome: { error: { code: 'TIMEOUT' } },
      });
      expect(isWorkspaceContainerWriteQuarantined(replacedId)).toBe(true);
      const write = { path: 'example.txt', content: 'clean' };
      await expect(invoke('write_file', write)).resolves.toMatchObject({
        outcome: { status: 'error', error: { code: 'WORKSPACE_WRITE_BUSY' } },
      });
      confirmWorkspaceContainerStopped(replacedId);
      await expect(invoke('write_file', write)).resolves.toMatchObject({ outcome: { status: 'success' } });
    } finally {
      confirmWorkspaceContainerStopped(replacedId);
    }
  });

  it.each([
    { reason: { disconnected: true }, code: 'SANDBOX_DISCONNECTED' },
    { reason: { timedOut: true }, code: 'TIMEOUT' },
  ])('unfences $code once the same container confirms process exit', async ({ reason, code }) => {
    const root = await makeTempDir('sandbox-disconnected-fence-');
    const context = makeContext(root);
    const session: ContainerSandboxSession = {
      runId: context.runId,
      agentSessionId: context.agentSessionId,
      memberId: 'main',
      containerId: 'fence-test-live',
      backend: 'docker',
      image: 'saturn-sandbox:latest',
      hostWorkDir: root,
      containerWorkDir: '/workspace',
      readonly: false,
      readonlyMounts: [],
      network: 'none',
    };
    let daemonReachable = false;
    let groupRunning = true;
    const reachableProbes = vi.fn();
    const confirmTermination = vi.fn(async () => {
      if (!daemonReachable) throw new Error('Docker connection lost');
      reachableProbes();
      return !groupRunning;
    });
    const backend = createContainerSandboxBackend({
      runner: {
        ...createDockerContainerRunner(),
        async execInContainer(input) {
          expect(input.containerId).toBe(session.containerId);
          return {
            launched: true,
            exitCode: null,
            signal: null,
            ...reason,
            terminationConfirmed: false,
            confirmTermination,
          };
        },
      },
      hostFallback: createHostExecutionBackend(() => root),
      resolveSession: () => session,
    });
    const tools = createWorkspaceTools(root, false, { executionBackend: backend });
    const invoke = async (name: string, input: Record<string, JsonValue>) => {
      const tool = tools.find(({ definition }) => definition.name === name)!;
      const resources = await tool.handler.resolveResources!(input, context.workingDirectory, context);
      return tool.handler.invoke(input, { ...context, resources });
    };
    const write = { path: 'confirmation.txt', content: 'proof received' };
    try {
      await expect(invoke('shell', { command: 'echo hello' })).resolves.toMatchObject({
        effect: 'unknown',
        outcome: { error: { code }, data: { terminationConfirmed: false } },
      });
      await vi.waitFor(() => expect(confirmTermination).toHaveBeenCalled(), { timeout: 1800 });
      expect(reachableProbes).not.toHaveBeenCalled();
      expect(isWorkspaceContainerWriteQuarantined(session.containerId)).toBe(true);

      daemonReachable = true;
      await vi.waitFor(() => expect(reachableProbes).toHaveBeenCalled(), { timeout: 1800 });
      await expect(invoke('write_file', write)).resolves.toMatchObject({
        outcome: { error: { code: 'WORKSPACE_WRITE_BUSY' } },
      });

      groupRunning = false;
      await vi.waitFor(() => expect(isWorkspaceContainerWriteQuarantined(session.containerId)).toBe(false), {
        timeout: 1800,
      });
      await expect(invoke('write_file', write)).resolves.toMatchObject({ outcome: { status: 'success' } });
    } finally {
      confirmWorkspaceContainerStopped(session.containerId);
    }
  });

  it('throws SANDBOX_UNAVAILABLE instead of falling back to host when failClosed is enabled', async () => {
    const base = await makeTempDir('sandbox-fail-closed-');
    const backend = createContainerSandboxBackend({
      runner: {
        checkRuntime: async () => ({ ok: true }),
        hasImage: async () => true,
        listManagedContainers: async () => [],
        startContainer: async () => ({ containerId: 'cid-never' }),
        execInContainer: async () => ({ launched: false, exitCode: 1, signal: null }),
        execCaptureBuffer: async () => ({
          exitCode: 0,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          truncated: false,
        }),
        spawnExec: () => {
          throw new Error('should not spawn');
        },
        removeContainer: async () => {},
        buildExecProcessInput: (_cid, _wd, input) => input,
      } satisfies ContainerRunner,
      hostFallback: createHostExecutionBackend((wd) => wd),
      resolveSession: () => undefined,
      failClosed: true,
    });
    const ctx = makeContext(base);
    const target = { agentSessionId: ctx.agentSessionId, runId: ctx.runId };
    expect(() => backend.resolveContext(base, target)).toThrow(
      /SANDBOX_UNAVAILABLE|refusing unsafe host fallback/i,
    );
    expect(() => backend.shellInvocation('id', target)).toThrow(
      /SANDBOX_UNAVAILABLE|refusing unsafe host fallback/i,
    );
    await expect(
      backend.wrapStartProcess!({ program: 'sh', args: ['-c', 'id'], cwd: base }, target),
    ).rejects.toThrow(/SANDBOX_UNAVAILABLE|refusing unsafe host fallback/i);
  });
});
