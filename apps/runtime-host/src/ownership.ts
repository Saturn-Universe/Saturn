import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import { windowsPowerShell, pipeScriptArgs } from '@saturn-universe/protocol/host-bootstrap';
import { windowsGatewayGrant } from './gateway-ipc.js';

// flock uses sysexits codes for its own failures, including 73 for EX_CANTCREAT.
const OWNERSHIP_CONFLICT_EXIT_CODE = process.platform === 'win32' ? 73 : 200;

export async function acquireOwnership(
  key: string,
  dataDir: string,
  options: { startupTimeoutMs?: number; releaseTimeoutMs?: number } = {},
): Promise<{
  lost: Promise<void>;
  isHeld(): boolean;
  release(): Promise<void>;
  applyWindowsGrant(request: string): Promise<void>;
}> {
  const child = startOwner(key, dataDir);
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });
  child.stdin.on('error', () => {
    /* Exit or broken ownership pipe is observed through lost. */
  });
  child.stderr.resume();
  try {
    await waitForReply(child, 'OWNED', options.startupTimeoutMs ?? 15000);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    throw error;
  }
  let release: Promise<void> | undefined;
  return {
    lost: exited,
    isHeld: () => !release && child.exitCode === null && child.signalCode === null,
    async applyWindowsGrant(request) {
      const applied = waitForReply(child, 'GRANTED', 10_000);
      child.stdin.write(request + '\n');
      await applied;
    },
    release() {
      release ??= releaseOwner(child, exited, options.releaseTimeoutMs ?? 5000);
      return release;
    },
  };
}

function startOwner(key: string, dataDir: string): ChildProcessWithoutNullStreams {
  if (process.platform !== 'win32')
    return spawn(
      'flock',
      // exec keeps the lock descriptor in the observed process; killing a flock parent can orphan its lock holder.
      [
        '-n',
        '-E',
        String(OWNERSHIP_CONFLICT_EXIT_CODE),
        '--no-fork',
        path.join(dataDir, 'host.lock'),
        'sh',
        '-c',
        'printf "OWNED\\n"; exec cat >/dev/null',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
  return spawn(
    windowsPowerShell(),
    pipeScriptArgs(`
${windowsGatewayGrant}
$m=[Threading.Mutex]::new($false,$env:SATURN_MUTEX_NAME)
$held=$false
try {
  try { $held=$m.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held=$true }
  if (-not $held) { exit ${OWNERSHIP_CONFLICT_EXIT_CODE} }
  [Console]::Out.WriteLine('OWNED')
  [Console]::Out.Flush()
  $line=[Console]::In.ReadLine()
  if ($line) {
    $fields=$line.Split('|')
    try {
      Set-SaturnGatewayAccess $fields[0] $fields[1] $fields[2]
      [Console]::Out.WriteLine('GRANTED')
    } catch { [Console]::Out.WriteLine('FAILED') }
    [Console]::Out.Flush()
    [Console]::In.ReadLine() | Out-Null
  }
} finally { if ($held) { $m.ReleaseMutex() }; $m.Dispose() }`),
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, SATURN_MUTEX_NAME: `LocalSaturn-${key}` },
    },
  );
}

function waitForReply(
  child: ChildProcessWithoutNullStreams,
  expected: 'OWNED' | 'GRANTED',
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', data);
      child.off('error', error);
      child.off('close', close);
    };
    const error = () => {
      cleanup();
      reject(new RuntimeError('OWNERSHIP_FAILED', 'OS ownership process failed'));
    };
    const close = (code: number | null, signal: NodeJS.Signals | null) => {
      if (expected !== 'OWNED' || signal || code !== OWNERSHIP_CONFLICT_EXIT_CODE) return error();
      cleanup();
      reject(new RuntimeError('WORKSPACE_OWNED', 'Workspace is already owned'));
    };
    const data = (chunk: Buffer) => {
      buffer += chunk.toString();
      if (!buffer.includes('\n')) return;
      if (buffer.trim() === expected) {
        cleanup();
        resolve();
      } else {
        cleanup();
        reject(
          expected === 'OWNED'
            ? new RuntimeError('OWNERSHIP_FAILED', 'Invalid OS ownership response')
            : new Error('Windows ownership helper failed to apply gateway access'),
        );
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        expected === 'OWNED'
          ? new RuntimeError('OWNERSHIP_TIMEOUT', 'OS ownership startup timed out')
          : new Error('Windows gateway access timed out'),
      );
    }, timeoutMs);
    if (child.exitCode !== null || child.signalCode !== null) return close(child.exitCode, child.signalCode);
    child.once('error', error);
    child.once('close', close);
    child.stdout.on('data', data);
  });
}

async function releaseOwner(
  child: ChildProcessWithoutNullStreams,
  exited: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return exited;
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    child.stdin.end('\n');
    await exited;
  } finally {
    clearTimeout(timer);
  }
}
