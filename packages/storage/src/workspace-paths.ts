import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function saturnHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.SATURN_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), '.saturn');
}

function workspaceHashKey(root: string, platform: string = process.platform): string {
  return createHash('sha256')
    .update(platform === 'win32' ? root.toLowerCase() : root)
    .digest('hex');
}

// Never load unsent user input from a legacy, potentially checked-in workspace.
export function privateWorkspaceDir(root: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(saturnHomeDir(env), 'workspaces', workspaceHashKey(realpathSync.native(root)));
}

// Callers share the canonical workspace root used for Host ownership.
export function workspaceDataDir(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const canonicalRoot = realpathSync.native(root);
  const legacy = path.join(canonicalRoot, '.saturn');
  const current = path.join(saturnHomeDir(env), 'workspaces', workspaceHashKey(canonicalRoot));
  if (!lstatSync(path.join(legacy, 'runtime.sqlite'), { throwIfNoEntry: false })) return current;
  if (lstatSync(path.join(current, 'runtime.sqlite'), { throwIfNoEntry: false }))
    throw new Error('Conflicting Saturn histories in the workspace and user data directory');
  return legacy;
}

export interface SandboxWorkRecord {
  readonly workLocation?: unknown;
  readonly workDir?: unknown;
}

export function projectSandboxesDir(root: string): string {
  return path.join(root, '.saturn', 'sandboxes');
}

function containedRelativePath(root: string, target: string): string {
  const relative = path.relative(root, target);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('Path escapes the sandbox directory');
  }
  return relative;
}

export function projectSandboxWorkDir(root: string, dataDir: string, memberDir: string): string {
  const relative = containedRelativePath(dataDir, memberDir);
  return path.join(projectSandboxesDir(root), `work-${workspaceHashKey(relative).slice(0, 32)}`, 'work');
}

export function resolveSandboxWorkDir(
  root: string,
  dataDir: string,
  memberDir: string,
  record: SandboxWorkRecord,
): string {
  if (record.workLocation === undefined) return path.join(memberDir, 'work');
  if (record.workLocation !== 'project') throw new Error('Unknown sandbox work directory location');
  const workDir = projectSandboxWorkDir(root, dataDir, memberDir);
  if (
    typeof record.workDir !== 'string' ||
    !path.isAbsolute(record.workDir) ||
    path.relative(workDir, record.workDir)
  ) {
    throw new Error('Sandbox work directory does not match its recorded location');
  }
  return workDir;
}

/** Check existing path segments without traversing a symbolic link or junction. */
export async function sandboxDirectoryExists(anchor: string, directory: string): Promise<boolean> {
  const relative = containedRelativePath(anchor, directory);
  let current = anchor;
  for (const segment of ['', ...relative.split(path.sep).filter(Boolean)]) {
    current = path.join(current, segment);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) return false;
    if (!info.isDirectory()) throw new Error(`Sandbox path is not a directory: ${current}`);
  }
  return true;
}

export async function removeSandboxWorkDir(
  root: string,
  dataDir: string,
  memberDir: string,
  record: SandboxWorkRecord,
): Promise<void> {
  const workDir = resolveSandboxWorkDir(root, dataDir, memberDir, record);
  const project = record.workLocation === 'project';
  const directory = project ? path.dirname(workDir) : workDir;
  const anchor = project ? root : dataDir;
  if (
    (await sandboxDirectoryExists(anchor, workDir)) ||
    (project && (await sandboxDirectoryExists(anchor, directory)))
  ) {
    await rm(directory, { recursive: true, force: true });
  }
}
