import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const UNSUPPORTED_SOCKET_FS_TYPES = new Set(['9p', 'drvfs']);

function unescapeMountPath(value: string): string {
  return value.replace(/\\(040|011|012|134)/g, (_match, octal: string) => {
    switch (octal) {
      case '040':
        return ' ';
      case '011':
        return '\t';
      case '012':
        return '\n';
      case '134':
        return '\\';
      default:
        return _match;
    }
  });
}

export function workspaceHashKey(root: string, platform: string = process.platform): string {
  return createHash('sha256')
    .update(platform === 'win32' ? root.toLowerCase() : root)
    .digest('hex');
}

export function isUnsupportedUnixSocketFs(targetPath: string, mountsContent?: string): boolean {
  let content = mountsContent;
  if (content === undefined) {
    try {
      content = readFileSync('/proc/mounts', 'utf8');
    } catch {
      return false;
    }
  }
  const normalizedTarget = targetPath.length > 1 ? targetPath.replace(/\/+$/, '') : targetPath;
  let bestMountLength = -1;
  let bestFsType: string | undefined;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/);
    if (fields.length < 3) continue;
    const rawMount = unescapeMountPath(fields[1]!);
    const mountPoint = rawMount.length > 1 ? rawMount.replace(/\/+$/, '') : rawMount;
    const fsType = fields[2]!;
    const matches =
      mountPoint === '/' || normalizedTarget === mountPoint || normalizedTarget.startsWith(`${mountPoint}/`);
    if (matches && mountPoint.length > bestMountLength) {
      bestMountLength = mountPoint.length;
      bestFsType = fsType;
    }
  }
  return bestFsType !== undefined && UNSUPPORTED_SOCKET_FS_TYPES.has(bestFsType);
}

export interface HostEndpointOptions {
  readonly platform?: string;
  readonly tmpdir?: string;
  readonly gateway?: boolean;
  readonly mountsContent?: string;
}

interface HostEndpoint {
  readonly key: string;
  readonly endpoint: string;
  /** Only the Host creates this directory, never clients resolving an address. */
  readonly privateFallback?: { readonly directory: string; readonly unavailableMessage: string };
}

export function resolveHostEndpoint(root: string, options: HostEndpointOptions = {}): HostEndpoint {
  const platform = options.platform ?? process.platform;
  const workspaceKey = workspaceHashKey(root, platform);
  const key = options.gateway
    ? createHash('sha256')
        .update('gateway:' + workspaceKey)
        .digest('hex')
    : workspaceKey;
  if (platform === 'win32') {
    return { key, endpoint: `\\\\.\\pipe\\saturn-${key}` };
  }
  const defaultEndpoint = path.posix.join(root, '.saturn', options.gateway ? 'gateway.sock' : 'runtime.sock');
  const needsFallback =
    Buffer.byteLength(defaultEndpoint) > MAX_UNIX_SOCKET_PATH_BYTES ||
    (platform === 'linux' && isUnsupportedUnixSocketFs(root, options.mountsContent));
  if (needsFallback) {
    const socketDir = options.tmpdir ?? os.tmpdir();
    const filename = `saturn-${key.slice(0, 32)}.sock`;
    const tmpEndpoint = path.posix.join(socketDir, filename);
    const tmpEndpointBytes = Buffer.byteLength(tmpEndpoint);
    if (tmpEndpointBytes <= MAX_UNIX_SOCKET_PATH_BYTES) return { key, endpoint: tmpEndpoint };
    // Bounded, independent of both the workspace and TMPDIR, and unique per OS user.
    // The filename retains its workspace and runtime/gateway identity.
    const directory = `/tmp/saturn-ipc-${process.geteuid?.() ?? 'local'}`;
    return {
      key,
      endpoint: path.posix.join(directory, filename),
      privateFallback: {
        directory,
        unavailableMessage: `TMPDIR socket path is ${tmpEndpointBytes} bytes; no usable short private socket directory. Set TMPDIR to a shorter local directory.`,
      },
    };
  }
  return { key, endpoint: defaultEndpoint };
}

// Do not follow symlinks or adopt another user's directory. Clients may probe
// before the Host creates the directory, which is distinct from an invalid path.
export async function privateIpcDirectoryState(
  directory: string,
): Promise<'ready' | 'absent' | 'unavailable'> {
  try {
    const stat = await lstat(directory);
    return stat.isDirectory() && stat.uid === process.geteuid?.() && (stat.mode & 0o777) === 0o700
      ? 'ready'
      : 'unavailable';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unavailable';
  }
}
