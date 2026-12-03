import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';

export async function acquireOwnership(
  key: string,
  dataDir: string,
  options: { startupTimeoutMs?: number; releaseTimeoutMs?: number } = {},
): Promise<{ lost: Promise<void>; isHeld(): boolean; release(): Promise<void> }> {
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
    await waitUntilOwned(child, options.startupTimeoutMs ?? 15000);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    throw error;
  }
  let release: Promise<void> | undefined;
  return {
    lost: exited,
    isHeld: () => !release && child.exitCode === null && child.signalCode === null,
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
        '--no-fork',
        path.join(dataDir, 'host.lock'),
        'sh',
        '-c',
        'printf "OWNED\\n"; exec cat >/dev/null',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
  return spawn(
    path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    ),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$m=[Threading.Mutex]::new($false,$env:SATURN_MUTEX_NAME);$held=$false;try {try {$held=$m.WaitOne(0)} catch [Threading.AbandonedMutexException] {$held=$true};if(-not $held){exit 73};[Console]::Out.WriteLine("OWNED");[Console]::Out.Flush();[Console]::In.ReadLine()|Out-Null} finally {if($held){$m.ReleaseMutex()};$m.Dispose()}',
    ],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, SATURN_MUTEX_NAME: `LocalSaturn-${key}` },
    },
  );
}

function waitUntilOwned(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', data);
      child.off('error', error);
      child.off('exit', exit);
    };
    const error = () => {
      cleanup();
      reject(new RuntimeError('WORKSPACE_OWNED', 'OS ownership process failed'));
    };
    const exit = () => {
      cleanup();
      reject(new RuntimeError('WORKSPACE_OWNED', 'Workspace is already owned or OS ownership failed'));
    };
    const data = (chunk: Buffer) => {
      buffer += chunk.toString();
      if (buffer.includes('OWNED\n') || buffer.includes('OWNED\r\n')) {
        cleanup();
        resolve();
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new RuntimeError('OWNERSHIP_TIMEOUT', 'OS ownership startup timed out'));
    }, timeoutMs);
    child.once('error', error);
    child.once('exit', exit);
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
