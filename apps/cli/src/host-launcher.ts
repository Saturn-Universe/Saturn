import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { matchesModeSelector, parseHostStatusResult } from '@saturn-universe/protocol';
import type { HostStatusSnapshot, ModeSummary } from '@saturn-universe/protocol';
import { request } from './client.js';
import { CliError, isHostConnectionError, safeCode } from './cli-diagnostics.js';
import { sendHostCommand } from './host-command.js';

export interface HostLaunchOptions {
  readonly config?: string;
  readonly profile?: string;
  readonly taskProfile?: string;
  readonly mode?: string;
  readonly allowUnsafeSandboxFallback?: boolean;
  readonly detach?: boolean;
}

export interface ManagedHost {
  readonly owned: boolean;
  readonly status: HostStatusSnapshot;
  stop?(): Promise<void>;
}

export const DEFAULT_HOST_READY_TIMEOUT_MS = 60_000;
const HOST_SHUTDOWN_TIMEOUT_MS = 14_000;
const HOST_STOP_OBSERVATION_MS = 3000;
const HOST_RESTART_OWNERSHIP_MS = 5000;

export function resolveHostReadyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SATURN_HOST_READY_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_HOST_READY_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1000) {
    return DEFAULT_HOST_READY_TIMEOUT_MS;
  }
  return parsed;
}

export async function resolveHostEntry(): Promise<string> {
  const selfDir = path.dirname(await realpath(fileURLToPath(import.meta.url)));
  const packageHost = (() => {
    try {
      return createRequire(import.meta.url).resolve('@saturn-universe/runtime-host/dist/index.js');
    } catch {
      return undefined;
    }
  })();
  const candidates = [
    process.env.SATURN_HOST_ENTRY?.trim(),
    packageHost,
    path.resolve(selfDir, '../runtime-host/dist/index.js'),
    path.resolve(selfDir, '../../runtime-host/dist/index.js'),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next layout candidate.
    }
  }
  throw new CliError('HOST_UNAVAILABLE');
}

function parseHostStartupError(stderrText: string): CliError | undefined {
  for (const line of stderrText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.error === 'string') {
          const diagnosticId = typeof record.diagnosticId === 'string' ? record.diagnosticId : randomUUID();
          return new CliError(safeCode(record.error), diagnosticId);
        }
      }
    } catch {
      // Ignore non-JSON stderr lines.
    }
  }
  return undefined;
}

export async function inspectHostModes(root: string): Promise<readonly ModeSummary[]> {
  const hostEntry = await resolveHostEntry();
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [hostEntry, root, '--inspect-modes'], {
      timeout: resolveHostReadyTimeoutMs(),
      windowsHide: true,
    });
    return JSON.parse(stdout) as ModeSummary[];
  } catch (error) {
    const { stderr } = error as { stderr?: string };
    throw (stderr && parseHostStartupError(stderr)) || new CliError('HOST_UNAVAILABLE');
  }
}

export function shouldEnableEnvProxy(env: NodeJS.ProcessEnv): boolean {
  return (
    env.NODE_USE_ENV_PROXY === undefined &&
    Boolean(
      env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || env.HTTP_PROXY?.trim() || env.http_proxy?.trim(),
    )
  );
}

export function buildHostSpawnEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (shouldEnableEnvProxy(baseEnv)) {
    return { ...baseEnv, NODE_USE_ENV_PROXY: '1' };
  }
  return baseEnv;
}

function childIsRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function waitForChildExit(child: ChildProcess): Promise<void> {
  if (!childIsRunning(child)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (childIsRunning(child)) child.kill('SIGKILL');
    }, HOST_SHUTDOWN_TIMEOUT_MS);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function ensureHost(
  root: string,
  options: HostLaunchOptions = {},
  signal?: AbortSignal,
): Promise<ManagedHost> {
  try {
    const status = await sendHostCommand(root, { type: 'host.status' }, { timeoutMs: 8000, signal });
    if (options.mode && !matchesModeSelector(options.mode, status.activeMode.ref, status.availableModes)) {
      throw new CliError('MODE_MISMATCH');
    }
    return { owned: false, status };
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== 'HOST_UNAVAILABLE') throw error;
  }

  const hostEntry = await resolveHostEntry();
  signal?.throwIfAborted();
  const flags: string[] = [];
  if (options.config) flags.push('--config', options.config);
  if (options.profile) flags.push('--profile', options.profile);
  if (options.taskProfile) flags.push('--task-profile', options.taskProfile);
  if (options.mode) flags.push('--mode', options.mode);
  if (options.allowUnsafeSandboxFallback) flags.push('--allow-unsafe-sandbox-fallback');

  const child = spawn(process.execPath, [hostEntry, root, ...flags], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: Boolean(options.detach),
    env: buildHostSpawnEnv(process.env),
  });

  let stdoutBuffer = '';
  let stderrBuffer = '';
  const status = await new Promise<HostStatusSnapshot | undefined>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      stopBeforeReady(new CliError('HOST_TIMEOUT'));
    }, resolveHostReadyTimeoutMs());

    const onStdout = (chunk: Buffer | string) => {
      stdoutBuffer += String(chunk);
      let newlineIndex: number;
      while ((newlineIndex = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (!line) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            (parsed as Record<string, unknown>).ready === true
          ) {
            if (!settled) {
              settled = true;
              cleanup();
              resolve(parseHostStatusResult((parsed as Record<string, unknown>).status));
            }
            return;
          }
        } catch {
          // Ignore non-JSON stdout lines before readiness.
        }
      }
    };

    const onStderr = (chunk: Buffer | string) => {
      if (stderrBuffer.length < 16384) stderrBuffer += String(chunk);
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new CliError('HOST_UNAVAILABLE'));
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(parseHostStartupError(stderrBuffer) ?? new CliError('HOST_UNAVAILABLE'));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      stopBeforeReady(signal?.reason);
    };

    function stopBeforeReady(error: unknown) {
      child.stdout.resume();
      child.stderr.resume();
      const exited = waitForChildExit(child);
      if (childIsRunning(child)) child.kill();
      void exited.then(() => reject(error), reject);
    }

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('error', onError);
      child.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('error', onError);
    child.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });

  // Drain remaining stdio streams so child buffers never block.
  child.stdout.resume();
  child.stderr.resume();
  if (!status) {
    const exited = waitForChildExit(child);
    if (childIsRunning(child)) child.kill();
    await exited;
    throw new CliError('INVALID_REPLY');
  }

  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (childIsRunning(child)) {
        const exited = waitForChildExit(child);
        try {
          const listeningHost = await sendHostCommand(root, { type: 'host.status' }, { timeoutMs: 2000 });
          if (childIsRunning(child)) {
            if (listeningHost.epoch === status.epoch)
              await sendHostCommand(root, { type: 'host.shutdown' }, { timeoutMs: 2000 });
            else child.kill();
          }
        } catch {
          // The IPC listener may have closed while the owned Host is still exiting.
          if (childIsRunning(child)) child.kill();
        }
        await exited;
      }
      child.stdout.destroy();
      child.stderr.destroy();
    })();
    return stopPromise;
  };

  if (options.detach) {
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
  return { owned: true, status, stop };
}

export async function stopHost(root: string, currentHost?: ManagedHost): Promise<void> {
  if (currentHost?.owned && currentHost.stop) {
    await currentHost.stop();
  } else {
    try {
      await sendHostCommand(
        root,
        { type: 'host.shutdown' },
        { timeoutMs: 2000, signal: AbortSignal.timeout(2000) },
      );
    } catch (error) {
      if (
        !(error instanceof CliError) ||
        error.code === 'HOST_UNAVAILABLE' ||
        !isHostConnectionError(error.code)
      )
        throw error;
    }
  }
  const deadline = performance.now() + HOST_STOP_OBSERVATION_MS;
  const signal = AbortSignal.timeout(HOST_STOP_OBSERVATION_MS);
  for (
    let remaining = deadline - performance.now();
    remaining > 0 && !signal.aborted;
    remaining = deadline - performance.now()
  ) {
    const timeout = Math.ceil(remaining);
    try {
      // Any valid reply proves that the endpoint is still present, including a shutdown error reply.
      await request(root, { type: 'host.status' }, randomUUID(), Math.min(500, timeout), signal);
    } catch (error) {
      if (!(error instanceof CliError) || !isHostConnectionError(error.code)) throw error;
      if (error.code === 'HOST_UNAVAILABLE') return;
    }
    const remainingAfterProbe = deadline - performance.now();
    if (remainingAfterProbe > 0) await delay(Math.min(50, remainingAfterProbe));
  }
  throw new CliError('HOST_TIMEOUT', undefined, true);
}

export async function restartHost(
  root: string,
  currentHost: ManagedHost | undefined,
  options: HostLaunchOptions,
  signal?: AbortSignal,
): Promise<ManagedHost> {
  try {
    await stopHost(root, currentHost);
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== 'HOST_UNAVAILABLE') throw error;
  }
  const deadline = performance.now() + HOST_RESTART_OWNERSHIP_MS;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await ensureHost(root, options, signal);
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!(error instanceof CliError) || error.code !== 'WORKSPACE_OWNED' || remaining <= 0) throw error;
      // The listener may be gone while the previous process is still releasing its workspace lock.
      await delay(Math.min(100, remaining), undefined, { signal });
      if (performance.now() >= deadline) throw error;
    }
  }
}
