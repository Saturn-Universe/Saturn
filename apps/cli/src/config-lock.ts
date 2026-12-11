import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { projectMcpConfigPath, saturnHomeDir, workspaceConfigPath } from '@saturn-universe/protocol';

const SQLITE_BUSY = 5;
const sqlitePrimaryCodeMask = 0xff;

export async function withSqliteWriteLock<T>(
  filename: string,
  timeoutError: () => Error,
  update: () => Promise<T>,
): Promise<T> {
  const { DatabaseSync } = await import('node:sqlite');
  const lock = new DatabaseSync(filename, { timeout: 0 });
  const deadline = performance.now() + 4_000;
  try {
    // Keep the lock file's identity stable. The transaction provides the lock without storing config data.
    for (;;) {
      try {
        lock.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        const { code, errcode } = error as { code?: string; errcode?: number };
        if (
          code !== 'ERR_SQLITE_ERROR' ||
          errcode === undefined ||
          (errcode & sqlitePrimaryCodeMask) !== SQLITE_BUSY
        )
          throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw timeoutError();
        await delay(Math.min(40, remaining));
      }
    }
    return await update();
  } finally {
    lock.close();
  }
}

export async function withProjectMcpConfigLock<T>(workdir: string, update: () => Promise<T>): Promise<T> {
  const lockDir = path.dirname(workspaceConfigPath(workdir));
  await mkdir(lockDir, { recursive: true });
  return withSqliteWriteLock(
    path.join(lockDir, 'mcp-config.lock'),
    () => new Error(`Another project MCP config update is in progress: ${projectMcpConfigPath(workdir)}`),
    update,
  );
}

export async function withProjectProviderTransitionLock<T>(
  workdir: string,
  update: () => Promise<T>,
): Promise<T> {
  const lockDir = path.dirname(workspaceConfigPath(workdir));
  await mkdir(lockDir, { recursive: true });
  return withSqliteWriteLock(
    path.join(lockDir, 'provider-transition.lock'),
    () => new Error('当前工作区的另一个 Saturn 正在切换 Provider，请稍后重试。'),
    update,
  );
}

export async function withUserConfigLock<T>(
  { env, timeoutError }: { readonly env: NodeJS.ProcessEnv; readonly timeoutError?: () => Error },
  update: () => Promise<T>,
): Promise<T> {
  const home = saturnHomeDir(env);
  await mkdir(home, { recursive: true, mode: 0o700 });
  return withSqliteWriteLock(
    path.join(home, '.config-write.lock'),
    timeoutError ?? (() => new Error('Another config update is in progress in SATURN_HOME.')),
    update,
  );
}
