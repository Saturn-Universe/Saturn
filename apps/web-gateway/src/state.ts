import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { pipeScriptArgs, windowsPowerShell } from '@saturn-universe/protocol/host-bootstrap';

export const defaultGatewayHost = '127.0.0.1';
export const gatewayAlreadyOwned = 73;
export const gatewayBindFailed = 74;

export interface GatewayState {
  pid: number;
  host: string;
  port: number;
  epoch: string;
  version: string;
  startedAt: string;
  controlToken: string;
  logPath: string;
  publicOrigin?: string;
  mode?: 'org';
  workspaceRoots?: string[];
}

export type GatewayStatus =
  | { status: 'stopped'; logPath: string }
  | { status: 'running'; pid: number; url: string; logPath: string };

export function gatewayPaths(home: string) {
  return {
    state: path.join(home, 'web-gateway.json'),
    lock: path.join(home, 'web-gateway.lock'),
    log: path.join(home, 'logs', 'web-gateway.log'),
  };
}

export function newToken(): string {
  return randomBytes(32).toString('hex');
}

export function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function normalizeGatewayHost(value: string): string {
  if (value === '127.0.0.1') return value;
  if (value === '::1' || value === '[::1]') return '::1';
  throw new Error('Web gateway listen host must be 127.0.0.1 or ::1');
}

export function normalizePublicOrigin(value: string): string {
  if (!/^https:\/\/[^/?#\\\s\u0000-\u001f\u007f]+\/?$/i.test(value))
    throw new Error('Public origin must be an HTTPS origin without a path');
  const url = new URL(value);
  if (url.username || url.password || value.includes('@')) throw new Error('Invalid public origin');
  return url.origin;
}

export function gatewayAuthority(host: string, port: number): string {
  return (host.includes(':') ? '[' + host + ']' : host) + (port === 80 ? '' : ':' + port);
}

export function gatewayUrl({ host, port }: Pick<GatewayState, 'host' | 'port'>): URL {
  return new URL('http://' + gatewayAuthority(normalizeGatewayHost(host), port) + '/');
}

export async function readGatewayState(home: string): Promise<GatewayState | undefined> {
  const paths = gatewayPaths(home);
  const source = await readFile(paths.state, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (source === undefined) return undefined;
  try {
    const state = JSON.parse(source) as GatewayState;
    if (
      Number.isSafeInteger(state.pid) &&
      state.pid > 0 &&
      normalizeGatewayHost(state.host) === state.host &&
      Number.isInteger(state.port) &&
      state.port > 0 &&
      state.port <= 65535 &&
      typeof state.epoch === 'string' &&
      /^[\da-f-]{36}$/.test(state.epoch) &&
      typeof state.version === 'string' &&
      typeof state.startedAt === 'string' &&
      validToken(state.controlToken) &&
      (state.publicOrigin === undefined ||
        normalizePublicOrigin(state.publicOrigin) === state.publicOrigin) &&
      (state.mode === undefined || state.mode === 'org') &&
      (state.workspaceRoots === undefined ||
        (Array.isArray(state.workspaceRoots) &&
          state.workspaceRoots.every((root) => typeof root === 'string'))) &&
      state.logPath === paths.log
    )
      return state;
  } catch {
    // A partial or invalid record is stale once the OS lock can be acquired.
  }
}

// SQLite holds a cross-platform OS file lock and releases it on process death.
// The empty lock file keeps a stable identity across competing opens and must stay in place.
export function tryGatewayLock(home: string): (() => void) | undefined {
  const { lock } = gatewayPaths(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(lock, { timeout: 0 });
  try {
    database.exec('BEGIN IMMEDIATE');
    return () => database.close();
  } catch (error) {
    database.close();
    if ((error as { errcode?: number }).errcode === 5) return undefined;
    throw error;
  }
}

async function removeFile(filename: string): Promise<void> {
  await unlink(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

// Both operations require the gateway lock.
export async function clearGatewayState(home: string): Promise<void> {
  const { state } = gatewayPaths(home);
  await Promise.all([removeFile(state), removeFile(state + '.tmp')]);
}

export async function writePrivateFile(filename: string, value: string | Buffer): Promise<void> {
  const file = await open(filename, 'wx', 0o600);
  try {
    if (process.platform === 'win32') {
      // Windows ignores POSIX group and other bits. Apply an owner-only DACL before writing secrets.
      const script = `
$file = [IO.FileInfo]::new($env:SATURN_WEB_STATE_FILE)
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = $file.GetAccessControl()
$acl.SetAccessRuleProtection($true,$false)
foreach ($rule in @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))) {$acl.RemoveAccessRuleSpecific($rule)}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','Allow'))
$file.SetAccessControl($acl)`;
      await promisify(execFile)(windowsPowerShell(), pipeScriptArgs(script), {
        env: { ...process.env, SATURN_WEB_STATE_FILE: filename },
        windowsHide: true,
        timeout: 5000,
      });
    }
    await file.writeFile(value);
  } finally {
    await file.close();
  }
}

export async function publishGatewayState(home: string, value: GatewayState): Promise<void> {
  const { state } = gatewayPaths(home);
  const temporary = state + '.tmp';
  await writePrivateFile(temporary, JSON.stringify(value) + '\n');
  await rename(temporary, state);
}
