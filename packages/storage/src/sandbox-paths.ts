import { lstat } from 'node:fs/promises';
import path from 'node:path';

export function containedRelativePath(root: string, target: string): string {
  const relative = path.relative(root, target);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('Path escapes the sandbox directory');
  }
  return relative;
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
