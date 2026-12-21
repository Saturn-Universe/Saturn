import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import {
  decodeCommand,
  decodeReply,
  encodeIpcFrame,
  IpcFrameReader,
  maxFrameBytes,
  maxReplyBodyBytes,
  resolveHostEndpoint,
} from '@saturn-universe/protocol';
import type { ProtocolReply, WebProviderInput } from '@saturn-universe/protocol';

export function failure(requestId: string, code: string, message: string, retryable = false): ProtocolReply {
  return { requestId, ok: false, error: { code, message, retryable } };
}

function localPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    !/^[\\/]{2}/.test(value) &&
    (process.platform !== 'win32' || !/^(?:[a-z]:(?![\\/])|[\\/](?![\\/]))/i.test(value))
  );
}

export async function canonicalWorkspacePath(value: unknown, defaultRoot: string): Promise<string> {
  if (!localPath(defaultRoot) || (value !== undefined && !localPath(value)))
    throw new Error('Invalid workspace path');
  const root = await realpath(path.resolve(defaultRoot, value ?? '.'));
  if (!localPath(root) || !(await stat(root)).isDirectory()) throw new Error('Invalid workspace directory');
  return root;
}

export async function workspacePath(
  value: unknown,
  defaultRoot: string,
  allowedRoots: readonly string[] = [defaultRoot],
  exact = false,
): Promise<string> {
  const root = await canonicalWorkspacePath(value, defaultRoot);
  for (const canonical of allowedRoots) {
    // Roots were canonicalized when granted. A renamed root replaced by a
    // junction must not grant the new target.
    if (!localPath(canonical) || !path.isAbsolute(canonical)) continue;
    const relative = path.relative(canonical, root);
    if (
      !relative ||
      (!exact && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
    )
      return root;
  }
  throw new Error('Workspace directory is not authorized');
}

export async function exchangeHostCommand(
  root: string,
  command: unknown,
  signal: AbortSignal,
  requestId = randomUUID() as string,
  timeoutMs?: number,
  webProvider?: WebProviderInput,
): Promise<ProtocolReply> {
  const invalid = (message: string) => failure(requestId, 'INVALID_COMMAND', message);
  let frame: string;
  let timeout: number;
  try {
    const request = decodeCommand(
      JSON.stringify({ protocolVersion: 1, requestId, commandId: requestId, command, webProvider }),
    );
    frame = encodeIpcFrame(request);
    if (Buffer.byteLength(frame) > maxFrameBytes) return invalid('Host command exceeds the IPC frame limit');
    timeout = timeoutMs ?? (request.command.type === 'surface.compact' ? 605_000 : 30_000);
  } catch {
    return invalid('Invalid Host command');
  }
  signal.throwIfAborted();
  const { endpoint } = resolveHostEndpoint(root);
  return new Promise((resolve) => {
    const socket = connect({ path: endpoint, signal });
    const reader = new IpcFrameReader(maxReplyBodyBytes);
    const timer = setTimeout(
      () => finish(failure(requestId, 'HOST_TIMEOUT', 'Host request timed out', true)),
      timeout,
    );
    function finish(reply: ProtocolReply) {
      clearTimeout(timer);
      resolve(reply);
      socket.destroy();
    }
    const invalidReply = () => finish(failure(requestId, 'INVALID_REPLY', 'Invalid Host reply'));
    const disconnected = () =>
      finish(failure(requestId, 'HOST_DISCONNECTED', 'Host connection closed', true));
    socket.setEncoding('utf8');
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
        finish(failure(requestId, 'HOST_UNAVAILABLE', 'Workspace Host is unavailable', true));
      else disconnected();
    });
    socket.once('close', disconnected);
    socket.once('connect', () => socket.write(frame));
    socket.on('data', (chunk: string) => {
      reader.append(chunk);
      const line = reader.take();
      if (line === null) return invalidReply();
      if (line === undefined) return;
      try {
        const reply = decodeReply(line);
        if (reply.requestId !== requestId) return invalidReply();
        finish(reply);
      } catch {
        invalidReply();
      }
    });
  });
}

export async function* streamProgress(root: string, command: unknown, signal: AbortSignal) {
  const requestId = randomUUID();
  const request = decodeCommand(
    JSON.stringify({ protocolVersion: 1, requestId, commandId: requestId, command }),
  );
  const socket = connect({ path: resolveHostEndpoint(root).endpoint, signal });
  const reader = new IpcFrameReader(maxReplyBodyBytes);
  socket.setEncoding('utf8');
  try {
    socket.write(encodeIpcFrame(request));
    for await (const chunk of socket) {
      reader.append(String(chunk));
      for (;;) {
        const frame = reader.take();
        if (frame === undefined) break;
        if (frame === null) throw Error('Invalid progress frame');
        const reply = decodeReply(frame);
        if (reply.requestId !== requestId) throw Error('Invalid progress response');
        yield reply;
      }
    }
    throw Error('Host disconnected');
  } finally {
    socket.destroy();
  }
}
