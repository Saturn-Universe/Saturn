import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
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
