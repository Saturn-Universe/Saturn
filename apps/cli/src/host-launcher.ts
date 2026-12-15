import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { totalmem } from 'node:os';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { matchesModeSelector, parseHostStatusResult, workspaceHashKey } from '@saturn-universe/protocol';
import type { HostStatusSnapshot, ModeSummary, PermissionMode } from '@saturn-universe/protocol';
import { request, workspaceRoot } from './client.js';
import { CliError, CommandError, isHostConnectionError, safeCode } from './cli-diagnostics.js';
import { sendHostCommand } from './host-command.js';

import type { StartupPreview } from '@saturn-universe/storage';

export interface HostLaunchOptions {
  readonly onStartupPreview?: (pages: StartupPreview[]) => void;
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
const HOST_SHUTDOWN_TIMEOUT_MS = 24_000;
const HOST_SHUTDOWN_REQUEST_TIMEOUT_MS = 2000;
const HOST_STARTUP_CANCEL_GRACE_MS = 200;

export function resolveHostReadyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SATURN_HOST_READY_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_HOST_READY_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1000 || parsed > 2_147_483_647) {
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

export async function inspectHostModes(root: string, signal?: AbortSignal): Promise<readonly ModeSummary[]> {
  const hostEntry = await resolveHostEntry();
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [hostEntry, root, '--inspect-modes'], {
      timeout: resolveHostReadyTimeoutMs(),
      windowsHide: true,
      signal,
    });
    return JSON.parse(stdout) as ModeSummary[];
  } catch (error) {
    signal?.throwIfAborted();
    const { stderr } = error as { stderr?: string };
    throw (stderr && parseHostStartupError(stderr)) || new CliError('HOST_UNAVAILABLE');
  }
}

export async function inspectHostPermission(
  root: string,
  options: HostLaunchOptions,
  signal: AbortSignal,
): Promise<PermissionMode | undefined> {
  const { config, mode } = options;
  const currentMode =
    mode ??
    (
      await probeHost(root, config ? options : undefined, 1_000, signal).catch((error) => {
        if (config && (!(error instanceof CliError) || !isHostConnectionError(error.code))) throw error;
      })
    )?.status.activeMode.ref;
  signal.throwIfAborted();
  const entry = await resolveHostEntry();
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        entry,
        root,
        '--inspect-permission',
        ...(config ? ['--config', config] : []),
        ...(currentMode ? ['--mode', currentMode] : []),
      ],
      { timeout: resolveHostReadyTimeoutMs(), windowsHide: true, signal },
    );
    const { permissionMode } = JSON.parse(stdout) as { permissionMode?: unknown };
    if (permissionMode === 'default' || permissionMode === 'strict' || permissionMode === 'full')
      return permissionMode;
    if (permissionMode !== undefined) throw new CliError('INVALID_REPLY');
  } catch (error) {
    if (error instanceof CliError) throw error;
    signal.throwIfAborted();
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

// glibc reads these only at process startup. On small boards a growing
// mmap threshold can leave the large decode buffers in per-thread arenas.
export function buildRuntimeHostEnv(
  base: NodeJS.ProcessEnv,
  platform = process.platform,
  memory = Math.min(totalmem(), process.constrainedMemory() || Infinity),
): NodeJS.ProcessEnv {
  const env = buildHostSpawnEnv(base);
  if (
    platform !== 'linux' ||
    memory > 512 * 1024 * 1024 ||
    env.GLIBC_TUNABLES !== undefined ||
    Object.keys(env).some((key) => key.startsWith('MALLOC_'))
  )
    return env;
  return {
    ...env,
    MALLOC_ARENA_MAX: '2',
    MALLOC_TRIM_THRESHOLD_: '131072',
    SATURN_HOST_ALLOCATOR_DEFAULTS: '1',
  };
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

function stopUnreadyChild(child: ChildProcess): Promise<void> {
  if (!child.pid || !childIsRunning(child)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      child.off('exit', finish);
      resolve();
    };
    const timer = setTimeout(() => {
      if (childIsRunning(child)) child.kill('SIGKILL');
      finish();
    }, HOST_STARTUP_CANCEL_GRACE_MS);
    child.once('exit', finish);
    child.kill();
  });
}

async function probeHost(
  root: string,
  options: HostLaunchOptions | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ManagedHost> {
  const status = await sendHostCommand(root, { type: 'host.status' }, { timeoutMs, signal });
  signal?.throwIfAborted();
  if (options?.config && workspaceHashKey(path.resolve(options.config)) !== status.launch?.configPathKey) {
    throw new CommandError(
      'HOST_CONFIG_MISMATCH',
      '当前工作区 Host 使用了不同的配置。请指定启动该 Host 时使用的 TOML，或运行 saturn shutdown 后重试。',
    );
  }
  if (options?.mode && !matchesModeSelector(options.mode, status.activeMode.ref, status.availableModes)) {
    throw new CliError('MODE_MISMATCH');
  }
  if (
    options &&
    Boolean(options.allowUnsafeSandboxFallback) !== Boolean(status.launch?.allowUnsafeSandboxFallback)
  ) {
    throw new CliError('HOST_CONFIG_MISMATCH');
  }
  return { owned: false, status };
}

export function connectHost(root: string, options: HostLaunchOptions): Promise<ManagedHost> {
  return probeHost(root, options, Math.min(8_000, resolveHostReadyTimeoutMs()));
}

export function ensureHost(
  root: string,
  options: HostLaunchOptions = {},
  signal?: AbortSignal,
): Promise<ManagedHost> {
  return connectOrLaunchHost(root, options, signal, true);
}

async function connectOrLaunchHost(
  root: string,
  options: HostLaunchOptions,
  signal: AbortSignal | undefined,
  waitForContender: boolean,
): Promise<ManagedHost> {
  const timeoutMs = resolveHostReadyTimeoutMs();
  const timeout = AbortSignal.timeout(timeoutMs);
  const startup = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const gatedStartup = Boolean(options.detach && signal);
  const deadline = performance.now() + timeoutMs;
  try {
    startup.throwIfAborted();
    const workspace = await workspaceRoot(root);
    startup.throwIfAborted();
    try {
      return await probeHost(workspace, options, Math.min(8000, timeoutMs), startup);
    } catch (error) {
      startup.throwIfAborted();
      if (
        !(error instanceof CliError) ||
        (error.code !== 'HOST_UNAVAILABLE' && (!waitForContender || !isHostConnectionError(error.code)))
      )
        throw error;
    }

    const hostEntry = await resolveHostEntry();
    try {
      return await launchHost(workspace, hostEntry, options, startup, gatedStartup);
    } catch (error) {
      startup.throwIfAborted();
      if (!waitForContender || !(error instanceof CliError) || error.code !== 'WORKSPACE_OWNED') throw error;
    }

    // Probe IPC while the winner initializes. A few spaced lock attempts allow a takeover if it exits.
    const contendedAt = performance.now();
    const remainingMs = deadline - contendedAt;
    const takeovers = [Math.min(250, remainingMs / 8), Math.min(2000, remainingMs / 3), remainingMs * 0.75];
    let nextTakeoverAt = contendedAt + takeovers.shift()!;
    for (let backoffMs = 50; ; backoffMs = Math.min(500, backoffMs * 2)) {
      startup.throwIfAborted();
      try {
        return await probeHost(workspace, options, 500, startup);
      } catch (error) {
        startup.throwIfAborted();
        if (!(error instanceof CliError) || !isHostConnectionError(error.code)) throw error;
      }
      if (performance.now() >= nextTakeoverAt) {
        try {
          return await launchHost(workspace, hostEntry, options, startup, gatedStartup);
        } catch (error) {
          startup.throwIfAborted();
          if (!(error instanceof CliError) || error.code !== 'WORKSPACE_OWNED') throw error;
        }
        nextTakeoverAt = contendedAt + (takeovers.shift() ?? Infinity);
      }
      await delay(Math.min(backoffMs, Math.max(0, nextTakeoverAt - performance.now())), undefined, {
        signal: startup,
      });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw new CliError('HOST_TIMEOUT');
    throw error;
  }
}

async function launchHost(
  root: string,
  hostEntry: string,
  options: HostLaunchOptions,
  signal: AbortSignal,
  gatedStartup: boolean,
): Promise<ManagedHost> {
  signal.throwIfAborted();
  const flags: string[] = [];
  if (options.config) flags.push('--config', options.config);
  if (options.profile) flags.push('--profile', options.profile);
  if (options.taskProfile) flags.push('--task-profile', options.taskProfile);
  if (options.mode) flags.push('--mode', options.mode);
  if (options.allowUnsafeSandboxFallback) flags.push('--allow-unsafe-sandbox-fallback');

  const child = spawn(process.execPath, [hostEntry, root, ...flags], {
    stdio: gatedStartup ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: Boolean(options.detach),
    env: buildRuntimeHostEnv(
      gatedStartup
        ? {
            ...process.env,
            SATURN_HOST_STARTUP_HANDOFF: '1',
            SATURN_HOST_PREVIEW: options.onStartupPreview ? '1' : '0',
          }
        : process.env,
    ),
  });
  const stdout = child.stdout!;
  const stderr = child.stderr!;

  function releaseChild() {
    if (child.connected) child.disconnect();
    stdout.destroy();
    stderr.destroy();
    child.unref();
  }

  let stdoutBuffer = '';
  let stderrBuffer = '';
  const status = await new Promise<HostStatusSnapshot | undefined>((resolve, reject) => {
    let settled = false;
    let permitted = false;

    function ready(value: unknown) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(parseHostStatusResult(value));
    }

    function onMessage(message: unknown) {
      if (settled || !child.connected) return;
      if (!permitted && message && typeof message === 'object' && 'saturnStartupPreview' in message) {
        // The private child channel carries display-only excerpts. It cannot
        // grant the startup permit or serve as a Host command response.
        if (!signal.aborted && Array.isArray(message.saturnStartupPreview)) {
          try {
            options.onStartupPreview?.(message.saturnStartupPreview);
          } catch {
            /* best effort */
          }
        }
        return;
      }
      if (message === 'saturn:host-prepared' && !permitted) {
        // The child cannot accept commands before this message. Once sent, it may serve other clients.
        permitted = true;
        child.send('saturn:host-start', () => {});
      } else if (permitted && message && typeof message === 'object' && 'saturnHostReady' in message) {
        ready(message.saturnHostReady);
      }
    }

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
            ready((parsed as Record<string, unknown>).status);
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
      // A spawn or kill error can still arrive as the abort path releases the child.
      child.once('error', () => {});
      stdout.resume();
      stderr.resume();
      if (gatedStartup) {
        if (permitted) {
          // Allow the committed Host to finish starting even if it has not sent its status yet.
          if (stdout instanceof Socket) stdout.unref();
          if (stderr instanceof Socket) stderr.unref();
          child.channel?.unref();
          child.unref();
        } else {
          void stopUnreadyChild(child).then(releaseChild);
        }
        reject(signal.reason);
        return;
      }
      const exited = waitForChildExit(child);
      if (childIsRunning(child)) child.kill();
      void exited.then(() => reject(signal.reason), reject);
    };

    const cleanup = () => {
      stdout.off('data', onStdout);
      stderr.off('data', onStderr);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    };

    stdout.on('data', onStdout);
    stderr.on('data', onStderr);
    if (gatedStartup) child.on('message', onMessage);
    child.once('error', onError);
    child.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });

  // Drain remaining stdio streams so child buffers never block.
  stdout.resume();
  stderr.resume();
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
          await sendHostCommand(
            root,
            { type: 'host.shutdown', expectedEpoch: status.epoch },
            { timeoutMs: HOST_SHUTDOWN_REQUEST_TIMEOUT_MS },
          );
        } catch (error) {
          // A lost endpoint or changed epoch can mean the old process is already draining.
          const mayBeDraining =
            error instanceof CliError &&
            (isHostConnectionError(error.code) || error.code === 'HOST_EPOCH_MISMATCH');
          if (!mayBeDraining && childIsRunning(child)) child.kill();
        }
        await exited;
      }
      stdout.destroy();
      stderr.destroy();
    })();
    return stopPromise;
  };

  if (options.detach) releaseChild();
  return { owned: true, status, stop };
}

export async function stopHost(
  root: string,
  currentHost?: ManagedHost,
  signal?: AbortSignal,
  ifIdle = false,
): Promise<void> {
  signal?.throwIfAborted();
  if (!ifIdle && currentHost?.owned && currentHost.stop) {
    // The owned child handle identifies the old process even if another Host binds the endpoint.
    const stopped = currentHost.stop();
    const timeout = AbortSignal.timeout(HOST_SHUTDOWN_TIMEOUT_MS + 1000);
    const waiting = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let cancel!: () => void;
    try {
      await Promise.race([
        stopped,
        new Promise<never>((_, reject) => {
          cancel = () =>
            reject(signal?.aborted ? signal.reason : new CliError('HOST_TIMEOUT', undefined, true));
          waiting.addEventListener('abort', cancel, { once: true });
          if (waiting.aborted) cancel();
        }),
      ]);
    } finally {
      waiting.removeEventListener('abort', cancel);
    }
    return;
  }

  try {
    await sendHostCommand(
      root,
      {
        type: 'host.shutdown',
        ...(currentHost && { expectedEpoch: currentHost.status.epoch }),
        ...(ifIdle && { ifIdle: true }),
      },
      { timeoutMs: HOST_SHUTDOWN_REQUEST_TIMEOUT_MS, signal },
    );
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof CliError && error.code === 'HOST_EPOCH_MISMATCH') return;
    if (
      !(error instanceof CliError) ||
      error.code === 'HOST_UNAVAILABLE' ||
      !isHostConnectionError(error.code)
    )
      throw error;
  }

  const deadline = performance.now() + HOST_SHUTDOWN_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(HOST_SHUTDOWN_TIMEOUT_MS);
  const observation = signal ? AbortSignal.any([signal, timeout]) : timeout;
  for (
    let remaining = deadline - performance.now();
    remaining > 0 && !observation.aborted;
    remaining = deadline - performance.now()
  ) {
    try {
      const reply = await request(
        root,
        { type: 'host.status' },
        randomUUID(),
        Math.min(500, Math.ceil(remaining)),
        observation,
      );
      const status = reply.ok && parseHostStatusResult(reply.result);
      if (status && currentHost && status.epoch !== currentHost.status.epoch) return;
    } catch (error) {
      if (!(error instanceof CliError) || !isHostConnectionError(error.code)) throw error;
      if (error.code === 'HOST_UNAVAILABLE') return;
    }
    const remainingAfterProbe = deadline - performance.now();
    if (remainingAfterProbe > 0 && !observation.aborted)
      await delay(Math.min(100, remainingAfterProbe), undefined, { signal: observation }).catch((error) => {
        if (!observation.aborted) throw error;
      });
  }
  signal?.throwIfAborted();
  throw new CliError('HOST_TIMEOUT', undefined, true);
}

export async function restartHost(
  root: string,
  currentHost: ManagedHost | undefined,
  options: HostLaunchOptions,
  signal?: AbortSignal,
): Promise<ManagedHost> {
  try {
    await stopHost(root, currentHost, signal, true);
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== 'HOST_UNAVAILABLE') throw error;
  }
  return connectWithRetry(root, options, signal);
}

export async function restartProviderHost(
  root: string,
  currentHost: ManagedHost | undefined,
  options: HostLaunchOptions,
): Promise<ManagedHost> {
  if (!currentHost) {
    try {
      currentHost = await probeHost(root, undefined, HOST_SHUTDOWN_REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (!(error instanceof CliError) || error.code !== 'HOST_UNAVAILABLE') throw error;
      // There is no epoch to stop. A concurrent startup may still win the workspace lock.
      const host = await connectWithRetry(root, options);
      if (host.owned) return host;
      currentHost = host;
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const host = await restartHost(root, currentHost, options);
    if (host.owned) return host;
    // A replacement connected by another client may still be using the previous credentials.
    // Use the observed epoch if we request another idle shutdown.
    currentHost = host;
  }
  throw new CliError('HOST_EPOCH_MISMATCH', undefined, true);
}

async function connectWithRetry(root: string, options: HostLaunchOptions, signal?: AbortSignal) {
  const deadline = performance.now() + HOST_SHUTDOWN_TIMEOUT_MS;
  for (;;) {
    signal?.throwIfAborted();
    try {
      // Recovery already has a lock retry deadline from the shutdown path.
      return await connectOrLaunchHost(root, options, signal, false);
    } catch (error) {
      signal?.throwIfAborted();
      const remaining = deadline - performance.now();
      if (
        !(error instanceof CliError) ||
        (error.code !== 'WORKSPACE_OWNED' && !isHostConnectionError(error.code)) ||
        remaining <= 0
      )
        throw error;
      // The old workspace lock can outlive its listener, and a replacement may still be starting.
      await delay(Math.min(100, remaining), undefined, { signal });
      if (performance.now() >= deadline) throw error;
    }
  }
}

export async function recoverHost(
  root: string,
  currentHost: ManagedHost | undefined,
  options: HostLaunchOptions,
  code: string,
  signal: AbortSignal,
): Promise<ManagedHost> {
  try {
    const host = await probeHost(root, options, HOST_SHUTDOWN_REQUEST_TIMEOUT_MS, signal);
    const sameHost = currentHost?.status.epoch === host.status.epoch;
    if (code !== 'STORAGE_UNAVAILABLE' || !sameHost)
      return sameHost && currentHost?.owned ? { ...currentHost, status: host.status } : host;
  } catch (error) {
    signal.throwIfAborted();
    if (
      !(error instanceof CliError) ||
      (!isHostConnectionError(error.code) && error.code !== 'STORAGE_UNAVAILABLE')
    )
      throw error;
  }
  if (code === 'STORAGE_UNAVAILABLE') return restartHost(root, currentHost, options, signal);
  return connectWithRetry(root, options, signal);
}
