import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import path from 'node:path';
import { isContainedPath } from '@saturn-universe/tools';

export interface SessionPaths {
  readonly sessionDir: string;
  readonly assetsDir: string;
  readonly pluginsDir: string;
  readonly sandboxesDir: string;
  readonly processesDir: string;
}

export interface PluginSessionPaths {
  readonly sessionDir: string;
  readonly assetsDir: string;
  readonly pluginDataDir: string;
}

export function sanitizeSessionSegment(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.length > 128) {
    throw new Error(`Invalid session path segment: "${value}"`);
  }
  if (!/^[A-Za-z0-9._-]+$/u.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid session path segment: "${value}"`);
  }
  return trimmed;
}

export function resolveSessionPaths(workspaceRoot: string, sessionId: string): SessionPaths {
  const safeSession = sanitizeSessionSegment(sessionId);
  const resolvedRoot = workspaceDataDir(path.resolve(workspaceRoot));
  const sessionDir = path.join(resolvedRoot, 'sessions', safeSession);
  if (!isContainedPath(resolvedRoot, sessionDir)) {
    throw new Error(`Session path escapes workspace root: "${sessionId}"`);
  }
  return {
    sessionDir,
    assetsDir: path.join(sessionDir, 'assets'),
    pluginsDir: path.join(sessionDir, 'plugins'),
    sandboxesDir: path.join(sessionDir, 'sandboxes'),
    processesDir: path.join(sessionDir, 'processes'),
  };
}

export function resolvePluginSessionPaths(
  workspaceRoot: string,
  sessionId: string,
  pluginId: string,
): PluginSessionPaths {
  const safePlugin = sanitizeSessionSegment(pluginId);
  const paths = resolveSessionPaths(workspaceRoot, sessionId);
  const pluginDataDir = path.join(paths.pluginsDir, safePlugin);
  if (!isContainedPath(paths.pluginsDir, pluginDataDir)) {
    throw new Error(`Plugin session path escapes session plugins root: "${pluginId}"`);
  }
  return {
    sessionDir: paths.sessionDir,
    assetsDir: paths.assetsDir,
    pluginDataDir,
  };
}
