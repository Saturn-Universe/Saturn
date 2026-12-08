import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RuntimeError } from '@saturn-universe/core';
import { isInsideSkillDir } from '@saturn-universe/protocol';
import { resolve } from 'import-meta-resolve';

const hostRequire = createRequire(import.meta.url);

class PluginEntryError extends Error {}

async function bundledEntry(directory: string, entry: string, legacy: boolean) {
  const local = path.resolve(directory, entry);
  if (!isInsideSkillDir(directory, local)) throw new PluginEntryError('entry is outside the Mode directory');
  if (legacy && entry.startsWith('./modes/')) {
    try {
      await lstat(local);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const modes = path.dirname(directory);
      const supplied = path.resolve(path.dirname(modes), entry);
      if (!isInsideSkillDir(modes, supplied))
        throw new PluginEntryError('entry is outside the user modes directory');
      return { supplied, boundary: modes };
    }
  }
  return { supplied: local, boundary: directory };
}

export async function resolvePluginEntry(
  id: string,
  directory: string,
  entry: string,
  bundled?: 'local' | 'legacy',
) {
  try {
    // Drive-relative paths would otherwise fall back to that drive's working directory on Windows.
    const root = path.parse(entry).root;
    if (process.platform === 'win32' && root && (!path.isAbsolute(entry) || root.length === 1))
      throw new PluginEntryError('a Windows absolute path requires a drive or network share');
    const { supplied, boundary } = bundled
      ? await bundledEntry(directory, entry, bundled === 'legacy')
      : { supplied: path.resolve(directory, entry), boundary: undefined };
    const target = await realpath(supplied);
    if (boundary && !isInsideSkillDir(boundary, target))
      throw new PluginEntryError('entry resolves outside its directory');
    if ((await stat(target)).isFile()) return { filename: target };
    const directoryManifest = path.join(target, 'package.json');
    if (boundary && !isInsideSkillDir(boundary, await realpath(directoryManifest)))
      throw new PluginEntryError('package manifest resolves outside its directory');
    const manifest = await readManifest(directoryManifest);
    const entryFile =
      typeof manifest?.name === 'string' && manifest.exports !== undefined && manifest.exports !== null
        ? fileURLToPath(resolve(manifest.name, pathToFileURL(directoryManifest).href))
        : hostRequire.resolve(target);
    const filename = await realpath(entryFile);
    if (boundary && !isInsideSkillDir(boundary, filename))
      throw new PluginEntryError('entry resolves outside its directory');
    if ((await stat(filename)).isFile()) return { filename, directoryManifest };
    throw new PluginEntryError('resolved entry is not a regular file');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const reason =
      error instanceof PluginEntryError
        ? error.message
        : error instanceof SyntaxError || code === 'ERR_INVALID_PACKAGE_CONFIG'
          ? 'package.json is invalid'
          : code === 'ENOENT' || code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND'
            ? 'entry or package manifest was not found'
            : code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || code === 'ERR_INVALID_PACKAGE_TARGET'
              ? 'package exports do not resolve to an entry module'
              : 'could not read the local module or package entry';
    throw new RuntimeError('PLUGIN_ENTRY_INVALID', `Plugin ${id}: ${reason}`);
  }
}

export async function readManifest(filename: string): Promise<Record<string, unknown> | undefined> {
  try {
    const manifest: unknown = JSON.parse(await readFile(filename, 'utf8'));
    if (!isRecord(manifest)) throw new SyntaxError('Invalid package manifest');
    return manifest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
