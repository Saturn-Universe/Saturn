import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import type { AgentSessionId, RunId, SandboxReadonlyMount, ToolObservation } from '@saturn-universe/core';
import { isContainedPath, relativePathWithin } from './path-containment.js';
import { createWindowsJob } from './windows-job.js';
import { processEnvironment } from './process-manager.js';
import type { ProcessStartInput } from './process-manager.js';
import type { ProcessOutput } from './process-output.js';

export interface ExecutionTarget {
  readonly runId?: RunId;
  readonly agentSessionId?: AgentSessionId;
}

export interface ExecCommandInput {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stdin?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly output: ProcessOutput;
  readonly effect: 'none' | 'applied';
  onContainer?(containerId: string, confirmTermination?: () => Promise<boolean>): void;
}

export interface ResolvedExecutionContext {
  readonly kind: 'host' | 'native' | 'container';
  readonly effectiveRoot: string;
  readonly hostWorkspaceRoot?: string;
  readonly containerWorkDir?: string;
  readonly readonly?: boolean;
  readonly readonlyMounts?: readonly SandboxReadonlyMount[];
  readonly containerId?: string;
  readonly backend: ExecutionBackend;
}

export interface ExecutionBackend {
  readonly kind: 'host' | 'native' | 'container';
  resolveContext(workingDirectory: string, target?: ExecutionTarget): ResolvedExecutionContext;
  shellInvocation(
    command: string,
    target?: ExecutionTarget,
  ): {
    readonly program: string;
    readonly args: readonly string[];
  };
  runCommand(input: ExecCommandInput, target?: ExecutionTarget): Promise<ToolObservation>;
  readContainerFile?(
    containerPath: string,
    offset: number,
    limit: number,
    signal: AbortSignal,
    target?: ExecutionTarget,
  ): Promise<{ readonly bytes: Buffer; readonly more: boolean }>;
  spawnRipgrep?(
    args: readonly string[],
    cwd: string,
    signal: AbortSignal,
    target?: ExecutionTarget,
  ): ChildProcess | undefined;
  wrapStartProcess?(
    input: ProcessStartInput,
    target?: ExecutionTarget,
    executionKey?: string,
    signal?: AbortSignal,
    onContainer?: (containerId: string) => void,
  ): ProcessStartInput | Promise<ProcessStartInput>;
}

/**
 * Verifies every existing path segment from `canonicalRoot` to `candidatePath`
 * remains strictly inside `canonicalRoot` without following symlinks outside.
 */
export async function assertSandboxPathContained(
  canonicalRoot: string,
  candidatePath: string,
): Promise<string> {
  const resolvedRoot = await realpath(canonicalRoot);
  const resolvedCandidate = path.resolve(resolvedRoot, candidatePath);
  const relative = relativePathWithin(resolvedRoot, resolvedCandidate);
  if (relative === undefined) {
    throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Path escapes sandbox work directory');
  }
  if (!relative) return resolvedRoot;
  const parts = relative.split(path.sep).filter(Boolean);
  let current = resolvedRoot;
  let canonicalParent = resolvedRoot;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    current = path.join(current, part);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return path.join(canonicalParent, ...parts.slice(i));
      }
      throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Path cannot be verified inside sandbox');
    }
    if (info.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = await realpath(current);
      } catch {
        throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Symlink escapes sandbox work directory');
      }
      if (!isContainedPath(resolvedRoot, realTarget)) {
        throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Symlink escapes sandbox work directory');
      }
      canonicalParent = realTarget;
      current = realTarget;
    } else {
      canonicalParent = path.join(canonicalParent, part);
    }
  }
  return canonicalParent;
}

export async function computeDirectoryBytes(directory: string): Promise<number> {
  let total = 0;
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop()!;
    let dir: Awaited<ReturnType<typeof opendir>>;
    try {
      dir = await opendir(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for await (const entry of dir) {
      const fullPath = path.join(current, entry.name);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(fullPath);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        pending.push(fullPath);
      } else if (info.isFile()) {
        total += info.size;
      }
    }
  }
  return total;
}

export function hostShellInvocation(command: string): {
  readonly program: string;
  readonly args: readonly string[];
} {
  if (process.platform === 'win32') {
    const script = [
      '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      // Load the OS modules directly so common cmdlets do not trigger a search of installed modules.
      'Import-Module -Name "$PSHOME\\Modules\\Microsoft.PowerShell.Management", "$PSHOME\\Modules\\Microsoft.PowerShell.Utility" -ErrorAction Stop',
      command,
      'if ($?) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1',
    ].join('\n');
    return {
      program: path.join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ),
      args: [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
    };
  }
  return { program: '/bin/sh', args: ['-c', command] };
}

function waitForChildEvent(child: ChildProcess, event: 'exit' | 'close', timeoutMs: number) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      child.off(event, finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once(event, finish);
  });
}

export async function runBoundedHostProcess(
  program: string,
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
  effect: 'none' | 'applied',
  output: ProcessOutput,
  stdin?: string,
  timeoutMs = 30_000,
  env: NodeJS.ProcessEnv = processEnvironment(),
): Promise<ToolObservation> {
  signal.throwIfAborted();
  let child: ReturnType<typeof spawn>;
  const job = createWindowsJob();
  try {
    child = spawn(program, [...args], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: stdin !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    job?.close();
    return {
      outcome: {
        status: 'error',
        error: {
          code: 'PROCESS_START_FAILED',
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        },
      },
      effect: 'none',
    };
  }
  const assigned = child.pid && job?.assign(child.pid);
  return new Promise<ToolObservation>((resolve) => {
    let launched = false;
    let settled = false;
    let stopping = false;
    let closed = false;
    let spillWrite: Promise<void> | undefined;
    const finish = async (
      observe: (capture: Awaited<ReturnType<ProcessOutput['finish']>>) => ToolObservation,
    ) => {
      if (settled) return;
      settled = true;
      job?.close();
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      await spillWrite;
      resolve(observe(await output.finish()));
    };
    const collect = (stream: 0 | 1) => (chunk: Buffer) => {
      const write = output.append(chunk, stream);
      if (!write) return;
      child.stdout?.pause();
      child.stderr?.pause();
      spillWrite = write.then(() => {
        child.stdout?.resume();
        child.stderr?.resume();
      });
    };
    const stop = () => {
      if (stopping || settled) return;
      stopping = true;
      void (async () => {
        const terminationConfirmed =
          assigned && job
            ? (await job.stop().catch(() => false)) && path.basename(program).toLowerCase() !== 'wsl.exe'
            : await terminateProcessTree(child.pid, program);
        if (!terminationConfirmed && child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL');
        // Windows can finish taskkill before the target exits and releases its working directory.
        if (process.platform === 'win32' && launched && child.exitCode === null && child.signalCode === null)
          await waitForChildEvent(child, 'exit', 3000);
        if (!closed) await waitForChildEvent(child, 'close', 300);
        const confirmed = terminationConfirmed && (child.exitCode !== null || child.signalCode !== null);
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        const cancelled =
          signal.aborted && (signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError';
        void finish((capture) => ({
          outcome: {
            status: cancelled ? 'cancelled' : 'error',
            error: {
              code: cancelled ? 'CANCELLED' : 'TIMEOUT',
              message: confirmed
                ? `Process ${cancelled ? 'cancelled' : 'timed out'} and was terminated`
                : `Process ${cancelled ? 'cancelled' : 'timed out'}; tree termination could not be confirmed`,
              retryable: false,
            },
            data: {
              ...capture,
              exitCode: child.exitCode,
              signal: child.signalCode,
              terminationConfirmed: confirmed,
            },
          },
          effect: !launched ? 'none' : confirmed ? effect : 'unknown',
        }));
      })();
    };
    const abort = stop;
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    child.stdin?.on('error', () => {
      // Ignore EPIPE when the child exits before consuming all stdin.
    });
    child.stdout?.on('data', collect(0));
    child.stderr?.on('data', collect(1));
    child.once('spawn', () => {
      launched = true;
      if (stdin !== undefined && child.stdin && !child.stdin.destroyed) {
        child.stdin.end(stdin, 'utf8');
      }
    });
    child.on('error', (error) => {
      if (!launched)
        void finish(() => ({
          outcome: {
            status: 'error',
            error: { code: 'PROCESS_START_FAILED', message: error.message, retryable: false },
          },
          effect: 'none',
        }));
    });
    child.once('close', (code, exitSignal) => {
      closed = true;
      if (!launched || stopping) return;
      void finish(({ stdout, stderr, ...capture }) => {
        const data = { exitCode: code, signal: exitSignal, ...capture };
        if (capture.spillError)
          return {
            effect,
            outcome: {
              status: 'error',
              error: {
                code: 'PROCESS_OUTPUT_SPILL_FAILED',
                message: capture.spillError,
                retryable: false,
              },
              data: { ...data, stdout, stderr },
            },
          };
        const spill = capture.spillPath
          ? `\nOutput truncated (${capture.totalBytes} bytes, ${capture.totalLines} lines). Use read_file at ${capture.spillPath} for the bounded spill output.`
          : '';
        return {
          outcome: {
            status: 'success',
            content: [
              {
                type: 'text',
                text: `Process exit: ${code ?? exitSignal}${spill}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
              },
            ],
            data,
          },
          effect,
        };
      });
    });
  });
}

export async function terminateProcessTree(pid: number | undefined, program: string): Promise<boolean> {
  if (!pid) return false;
  if (process.platform === 'win32') {
    const confirmed = await new Promise<boolean>((resolve) => {
      const killer = spawn(
        path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' },
      );
      const timer = setTimeout(() => {
        killer.kill();
        resolve(false);
      }, 3000);
      killer.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      killer.once('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
    return confirmed && path.basename(program).toLowerCase() !== 'wsl.exe';
  }
  const alive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
  }
  for (let i = 0; i < 40 && alive(); i++) await new Promise<void>((resolve) => setTimeout(resolve, 20));
  return !alive();
}

export function createHostExecutionBackend(
  resolveHostRoot: (workingDirectory: string) => string,
  resolveWorkerWorkspace?: (
    target?: ExecutionTarget,
  ) => { readonly effectiveRoot: string; readonly hostWorkspaceRoot: string } | undefined,
): ExecutionBackend {
  const backend: ExecutionBackend = {
    kind: 'host',
    resolveContext(workingDirectory, target) {
      const workspace = resolveWorkerWorkspace?.(target);
      return {
        kind: 'host',
        ...(workspace ?? { effectiveRoot: resolveHostRoot(workingDirectory) }),
        backend,
      };
    },
    shellInvocation(command) {
      return hostShellInvocation(command);
    },
    runCommand(input) {
      return runBoundedHostProcess(
        input.program,
        input.args,
        input.cwd,
        input.signal,
        input.effect,
        input.output,
        input.stdin,
        input.timeoutMs,
      );
    },
  };
  return backend;
}
