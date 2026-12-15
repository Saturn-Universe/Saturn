import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { RuntimeError, type SandboxConfig } from '@saturn-universe/core';
import {
  hostShellInvocation,
  isContainedPath,
  runBoundedHostProcess,
  type ExecutionBackend,
  type ExecutionTarget,
} from '@saturn-universe/tools';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
export interface NativeView {
  key: string;
  root: string;
  readonly: boolean;
}

export function selectBackend(config: SandboxConfig) {
  const { backend } = config;
  if (backend !== 'auto' && backend !== 'native') return backend;
  if (config.scope !== 'per_run_and_worker' || config.fallbackPolicy === 'allow_host_fallback')
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      'Native and auto require isolated workspaces without Host fallback',
    );
  const containerOnly =
    config.image ||
    (config.network && config.network !== 'none') ||
    config.networkName ||
    config.proxyUrl ||
    config.strictProxy ||
    config.env ||
    config.extraHosts ||
    config.capAdd?.length ||
    config.kvm ||
    config.tmpfsSizeMb ||
    config.readonlyMounts?.length ||
    (config.resources && Object.keys(config.resources).some((k) => k !== 'diskSoftLimitMb')) ||
    config.allowTargetServices ||
    config.workerAllowTargetServices ||
    config.maxTargetsPerRun ||
    config.allowedTargetCapabilities?.length ||
    config.maxConcurrentContainers;
  if (containerOnly && backend === 'native')
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Requested features require a container provider');
  return containerOnly ? 'docker' : 'native';
}

function unavailable(message: string): never {
  throw new RuntimeError('SANDBOX_UNAVAILABLE', message);
}

export async function runnerPath() {
  if (windows) {
    const bin = path.join(import.meta.dirname, '../dist/saturn-native.exe');
    try {
      const hash = await readFile(bin + '.sha256', 'utf8');
      if (
        createHash('sha256')
          .update(await readFile(bin))
          .digest('hex') === hash
      )
        return bin;
    } catch {
      /* report one stable error without leaking installation paths */
    }
    return unavailable(
      'Windows sandbox helper missing or damaged. Build with pnpm build:native or install a Windows build.',
    );
  }
  if (process.platform !== 'linux') return unavailable('Native sandbox is not available on this platform');
  for (const bin of ['/usr/bin/bwrap', path.join(os.homedir(), '.local/lib/saturn/bwrap')]) {
    const st = await lstat(bin).catch(() => undefined);
    if (st?.isFile() && (st.uid === 0 || st.uid === process.getuid?.()) && !(st.mode & 0o6022)) return bin;
  }
  return unavailable('Native Linux sandbox requires a non-setuid bubblewrap installation.');
}

function environment(): NodeJS.ProcessEnv {
  if (!windows) return { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  const { SystemRoot, USERPROFILE, LOCALAPPDATA, APPDATA } = process.env;
  if (!SystemRoot || !USERPROFILE || !LOCALAPPDATA || !APPDATA)
    return unavailable('Missing Windows user profile');
  const system = path.join(SystemRoot, 'System32');
  return {
    SystemRoot,
    WINDIR: SystemRoot,
    USERPROFILE,
    LOCALAPPDATA,
    APPDATA,
    PATH: system + ';' + SystemRoot + ';' + path.join(system, 'WindowsPowerShell', 'v1.0'),
    ComSpec: path.join(system, 'cmd.exe'),
    PATHEXT: '.EXE;.COM',
    SystemDrive: path.parse(system).root.slice(0, 2),
  };
}

function shell(command: string) {
  if (!windows) return hostShellInvocation(command);
  // A process may access the working directory without listing its ancestors.
  return hostShellInvocation(
    [
      '$ErrorActionPreference = "Stop"',
      'New-PSDrive -Name Saturn -PSProvider FileSystem -Root ([Environment]::CurrentDirectory) | Out-Null',
      'Set-Location -LiteralPath "Saturn:\\"',
      '$ErrorActionPreference = "Continue"',
      command,
    ].join('\n'),
  );
}

function launch(bin: string, view: NativeView, cwd: string, command: string, argv: readonly string[]) {
  if (
    !isContainedPath(view.root, cwd) ||
    path.relative(realpathSync.native(view.root), view.root) ||
    !isContainedPath(view.root, realpathSync.native(cwd))
  )
    return unavailable('Native sandbox workspace changed');
  const env = environment();
  if (windows) {
    const program = path.isAbsolute(command)
      ? command
      : command === 'node' || command === 'node.exe'
        ? process.execPath
        : path.resolve(cwd, command.toLowerCase().endsWith('.exe') ? command : command + '.exe');
    if (!program.toLowerCase().endsWith('.exe'))
      return unavailable('Native Windows processes require an executable');
    return { program: bin, args: [view.key, 'exec', cwd, program, ...argv], cwd: path.dirname(bin), env };
  }
  const args = [
    '--unshare-user',
    '--unshare-all',
    '--disable-userns',
    '--new-session',
    '--die-with-parent',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--setenv',
    'PATH',
    '/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--tmpfs',
    '/tmp',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
  ];
  for (const dir of ['bin', 'lib', 'lib64', 'sbin']) {
    if (existsSync('/usr/' + dir))
      args.push('--ro-bind', '/usr/' + dir, '/usr/' + dir, '--symlink', 'usr/' + dir, '/' + dir);
  }
  args.push(
    view.readonly ? '--ro-bind' : '--bind',
    view.root,
    '/workspace',
    '--chdir',
    path.posix.join('/workspace', path.relative(view.root, cwd)),
    '--',
    command,
    ...argv,
  );
  return { program: bin, args, cwd: '/', env };
}

export async function createNativeView(bin: string, view: NativeView) {
  if (windows)
    await exec(bin, [view.key, view.readonly ? 'create-readonly' : 'create', view.root], {
      windowsHide: true,
      cwd: path.dirname(bin),
      env: environment(),
      timeout: 10000,
    });
  else await mkdir(view.root, { mode: 0o700 });
}
export async function releaseNativeView(bin: string, view: NativeView) {
  if (windows)
    await exec(bin, [view.key, 'release'], {
      windowsHide: true,
      cwd: path.dirname(bin),
      env: environment(),
      timeout: 10000,
    });
}

// Run an actual child. Checking for an executable misses disabled user namespaces
// and AppContainer policy failures. Never execute the probe in the user's project.
export async function probeNative(signal?: AbortSignal) {
  const bin = await runnerPath();
  const temp = await mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'saturn-isolation-'));
  const view = { root: path.join(temp, 'work'), readonly: false, key: randomUUID().replaceAll('-', '') };
  try {
    await createNativeView(bin, view);
    await writeFile(path.join(temp, 'private.txt'), 'private', { flag: 'wx' });
    const invocation = windows
      ? { program: environment().ComSpec!, args: [] }
      : shell('test ! -e ../private.txt && test ! -e /mnt/c && printf ok > probe.txt');
    const input = launch(bin, view, view.root, invocation.program, invocation.args);
    if (windows) input.args[1] = 'probe';
    await exec(input.program, input.args, {
      cwd: input.cwd,
      env: input.env,
      timeout: 10000,
      signal,
      windowsHide: true,
    });
    if ((await readFile(path.join(view.root, 'probe.txt'), 'utf8')).trim() !== 'ok')
      return unavailable('Native probe failed');
    return bin;
  } catch {
    signal?.throwIfAborted();
    return unavailable(
      windows
        ? 'Native isolation self-test failed. Check AppContainer support and NTFS permissions.'
        : 'Native isolation self-test failed. Check bubblewrap --disable-userns support and unprivileged user namespace policy.',
    );
  } finally {
    await releaseNativeView(bin, view).catch(() => {});
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function diagnoseNative() {
  const provider = windows ? 'AppContainer' : process.platform === 'linux' ? 'Bubblewrap' : 'unsupported';
  try {
    await probeNative();
    return { provider, available: true, platform: process.platform };
  } catch (error) {
    return {
      provider,
      available: false,
      platform: process.platform,
      reason: error instanceof RuntimeError ? error.message : 'Native self-test unavailable',
    };
  }
}

export function nativeExecutionBackend(
  resolve: (target?: ExecutionTarget) => { bin: string; view: NativeView },
): ExecutionBackend {
  const backend: ExecutionBackend = {
    kind: 'native',
    resolveContext(_cwd, target) {
      const { view } = resolve(target);
      return {
        kind: 'native',
        effectiveRoot: view.root,
        hostWorkspaceRoot: view.root,
        readonly: view.readonly,
        backend,
      };
    },
    shellInvocation: shell,
    runCommand(input, target) {
      const { bin, view } = resolve(target);
      const cmd = launch(bin, view, input.cwd, input.program, input.args);
      return runBoundedHostProcess(
        cmd.program,
        cmd.args,
        cmd.cwd,
        input.signal,
        input.effect,
        input.output,
        input.stdin,
        input.timeoutMs,
        cmd.env,
      );
    },
    wrapStartProcess(input, target) {
      const { bin, view } = resolve(target);
      return {
        ...input,
        ...launch(bin, view, input.cwd, input.program, input.args),
        nativeWorkspace: view.root,
      };
    },
  };
  return backend;
}
