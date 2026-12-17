import { spawn } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { saturnHomeDir } from '@saturn-universe/protocol';
import {
  clearGatewayState,
  defaultGatewayHost,
  gatewayAlreadyOwned,
  gatewayBindFailed,
  gatewayPaths,
  gatewayUrl,
  readGatewayState,
  tryGatewayLock,
  validToken,
} from '@saturn-universe/web-gateway';
import type { GatewayState, GatewayStatus } from '@saturn-universe/web-gateway';
import { CommandError } from './cli-diagnostics.js';

const startupMs = 10_000;
const shutdownMs = 5000;
const pollMs = 100;

async function control(
  state: GatewayState,
  endpoint: 'health' | 'bootstrap' | 'shutdown',
): Promise<Record<string, unknown> | undefined> {
  const url = gatewayUrl(state);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const address = hostname;
  const body = endpoint === 'health' ? undefined : JSON.stringify({ expectedEpoch: state.epoch });
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: address,
        port: state.port,
        path: '/internal/' + endpoint,
        method: body ? 'POST' : 'GET',
        headers: {
          Host: url.host,
          'X-Saturn-Control-Token': state.controlToken,
          ...(body
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
              }
            : {}),
        },
        agent: false,
        signal: AbortSignal.timeout(750),
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          resolve(undefined);
          return;
        }
        let data = '';
        response.setEncoding('utf8');
        response.on('error', reject);
        response.on('data', (chunk: string) => {
          data += chunk;
          if (data.length > 8192) request.destroy(new Error('Oversized gateway response'));
        });
        response.once('end', () => {
          try {
            const value: unknown = JSON.parse(data);
            resolve(
              value && typeof value === 'object' && !Array.isArray(value)
                ? (value as Record<string, unknown>)
                : undefined,
            );
          } catch {
            resolve(undefined);
          }
        });
      },
    );
    request.once('error', reject);
    request.end(body);
  });
}

async function healthy(state: GatewayState): Promise<boolean> {
  const health = await control(state, 'health').catch(() => undefined);
  return (
    health?.pid === state.pid &&
    health.epoch === state.epoch &&
    health.host === state.host &&
    health.port === state.port &&
    health.version === state.version
  );
}

export async function webGatewayStatus(): Promise<GatewayStatus> {
  const home = saturnHomeDir();
  const state = await readGatewayState(home).catch(() => undefined);
  if (state && (await healthy(state))) {
    return {
      status: 'running',
      pid: state.pid,
      url: (state.publicOrigin ?? gatewayUrl(state).origin) + '/',
      logPath: state.logPath,
    };
  }
  return { status: 'stopped', logPath: gatewayPaths(home).log };
}

async function login(
  state: GatewayState,
  host?: string,
  port?: number,
  publicOrigin?: string,
  orgMode = false,
  requiredRoots: readonly string[] = [],
): Promise<{ url: string; pid: number; logPath: string } | undefined> {
  if (
    (host !== undefined && host !== state.host) ||
    (port && port !== state.port) ||
    publicOrigin !== state.publicOrigin ||
    orgMode !== (state.mode === 'org') ||
    requiredRoots.some((root) => !state.workspaceRoots?.includes(root))
  )
    throw new CommandError(
      'WEB_LISTEN_CONFLICT',
      'Web 网关已在 ' +
        gatewayUrl(state).origin +
        ' 运行。请先执行 saturn shutdown web（独立安装时用 saturn-web shutdown），再更改监听地址或端口。',
    );
  if (orgMode)
    return { url: new URL(publicOrigin ?? gatewayUrl(state)).href, pid: state.pid, logPath: state.logPath };
  const reply = await control(state, 'bootstrap').catch(() => undefined);
  if (!validToken(reply?.token)) return;
  const url = gatewayUrl(state);
  const browserUrl = new URL(state.publicOrigin ?? url.href);
  browserUrl.searchParams.set('token', reply.token);
  return { url: browserUrl.href, pid: state.pid, logPath: state.logPath };
}

export async function launchWebGateway(
  root: string,
  host?: string,
  port?: number,
  publicOrigin?: string,
  workspaces: string[] = [],
  orgMode = false,
) {
  const home = saturnHomeDir();
  const requiredRoots = await Promise.all(
    workspaces.map(async (workspace) => {
      const target = path.isAbsolute(workspace) ? workspace : path.resolve(root, workspace);
      if (/^[\\/]{2}/.test(target) || target.includes('\0'))
        throw new CommandError('USAGE', '授权目录必须是本地目录。');
      return realpath(target).catch(() => {
        throw new CommandError('USAGE', '授权目录不可用。');
      });
    }),
  );
  const logPath = gatewayPaths(home).log;
  const existing = await readGatewayState(home);
  if (existing && (await healthy(existing))) {
    const result = await login(existing, host, port, publicOrigin, orgMode, requiredRoots);
    if (result) return { ...result, reused: true };
  }
  const entry = fileURLToPath(new URL('./web-daemon.js', import.meta.url));
  const child = spawn(
    process.execPath,
    [
      entry,
      '--host',
      host ?? defaultGatewayHost,
      '--port',
      String(port ?? 0),
      ...(publicOrigin ? ['--public-origin', publicOrigin] : []),
      ...(orgMode ? ['--org-mode'] : []),
      ...requiredRoots.flatMap((workspace) => ['--workspace', workspace]),
      '--',
      root,
    ],
    {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, SATURN_HOME: home },
    },
  );
  let spawnFailed = false;
  let exitCode: number | null | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('error', () => {
      spawnFailed = true;
      resolve();
    });
    child.once('exit', (code) => {
      exitCode = code;
      resolve();
    });
  });
  child.unref();
  let keep = false;
  try {
    const deadline = performance.now() + startupMs;
    while (performance.now() < deadline) {
      const state = await readGatewayState(home);
      if (state && (await healthy(state))) {
        const result = await login(state, host, port, publicOrigin, orgMode, requiredRoots);
        if (result) {
          keep = state.pid === child.pid;
          return { ...result, reused: !keep };
        }
      }
      if (spawnFailed || (exitCode !== undefined && exitCode !== gatewayAlreadyOwned)) {
        const code = exitCode === gatewayBindFailed ? 'WEB_BIND_FAILED' : 'WEB_START_FAILED';
        const message =
          code === 'WEB_BIND_FAILED'
            ? 'Web 网关无法监听 ' +
              (host ?? defaultGatewayHost) +
              ' 的端口 ' +
              (port ?? 0) +
              '。请检查地址与端口占用。'
            : 'Web 网关启动失败。';
        throw new CommandError(code, message + ' 日志 ' + logPath);
      }
      await delay(pollMs);
    }
    throw new CommandError('WEB_START_TIMEOUT', '等待 Web 网关就绪超时。日志 ' + logPath);
  } finally {
    if (!keep && !spawnFailed && exitCode === undefined && child.pid) {
      // Only reclaim this invocation's own candidate, never a competing winner.
      child.ref();
      child.kill();
      if (!(await Promise.race([exited.then(() => true), delay(1500, false, { ref: false })]))) {
        child.kill('SIGKILL');
        await exited;
      }
      await cleanupStopped(home);
    }
  }
}

async function processAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
  if (process.platform === 'linux') {
    const status = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '');
    if (
      status
        .slice(status.lastIndexOf(')') + 1)
        .trimStart()
        .startsWith('Z ')
    )
      return false;
  }
  return true;
}

async function cleanupStopped(home: string): Promise<boolean> {
  const paths = gatewayPaths(home);
  const found = await Promise.all(
    [paths.lock, paths.state, paths.state + '.tmp'].map((filename) =>
      stat(filename).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      ),
    ),
  );
  if (!found.some(Boolean)) return true;
  const unlock = tryGatewayLock(home);
  if (!unlock) return false;
  try {
    await clearGatewayState(home);
    return true;
  } finally {
    unlock();
  }
}

export async function shutdownWebGateway(): Promise<{ stopped: boolean; alreadyStopped: boolean }> {
  const home = saturnHomeDir();
  const deadline = performance.now() + shutdownMs;
  let targeted: GatewayState | undefined;
  while (performance.now() < deadline) {
    if (await cleanupStopped(home)) return { stopped: true, alreadyStopped: true };
    const state = await readGatewayState(home);
    if (state && (await healthy(state))) {
      const response = await control(state, 'shutdown').catch(() => undefined);
      if (response?.stopping === true) {
        targeted = state;
        break;
      }
    }
    await delay(pollMs);
  }

  if (targeted) {
    const { pid, epoch } = targeted;
    const until = performance.now() + shutdownMs;
    while (performance.now() < until && (await processAlive(pid))) await delay(pollMs);
    const current = await readGatewayState(home);
    if (
      current?.pid === pid &&
      current.epoch === epoch &&
      (await processAlive(pid)) &&
      !(await cleanupStopped(home))
    ) {
      // Only signal a process that authenticated and acknowledged this shutdown, with its state still in place.
      try {
        process.kill(pid);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    const cleanupDeadline = performance.now() + 1500;
    do {
      const left = await readGatewayState(home);
      if (left?.epoch !== epoch || (await cleanupStopped(home)))
        return { stopped: true, alreadyStopped: false };
      // Windows can report a terminated process before its file handles have been closed.
      await delay(pollMs);
    } while (performance.now() < cleanupDeadline);
  } else if (await cleanupStopped(home)) {
    return { stopped: true, alreadyStopped: true };
  }

  throw new CommandError('WEB_SHUTDOWN_TIMEOUT', '未能确认 Web 网关已关闭。日志 ' + gatewayPaths(home).log);
}
