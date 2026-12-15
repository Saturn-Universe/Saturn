import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { withSqliteWriteLock } from '@saturn-universe/protocol';
import { projectMcpConfigPath, saturnHomeDir, workspaceConfigPath } from '@saturn-universe/protocol';

export { withSqliteWriteLock };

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
