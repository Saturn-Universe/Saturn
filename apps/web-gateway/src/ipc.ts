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
import type { ProtocolReply } from '@saturn-universe/protocol';

export function failure(requestId: string, code: string, message: string, retryable = false): ProtocolReply {
  return { requestId, ok: false, error: { code, message, retryable } };
}

export async function workspacePath(value: unknown, defaultRoot: string): Promise<string> {
  if (value !== undefined && (typeof value !== 'string' || !value || value.includes('\0')))
    throw new Error('Invalid workspace path');
  const root = await realpath(path.resolve(defaultRoot, value ?? '.'));
  if (!(await stat(root)).isDirectory()) throw new Error('Invalid workspace directory');
  return root;
}

export async function exchangeHostCommand(
  root: string,
  command: unknown,
  signal: AbortSignal,
  requestId = randomUUID() as string,
  timeoutMs?: number,
): Promise<ProtocolReply> {
  const invalid = (message: string) => failure(requestId, 'INVALID_COMMAND', message);
  let frame: string;
  let timeout: number;
  try {
    const request = decodeCommand(
      JSON.stringify({ protocolVersion: 1, requestId, commandId: requestId, command }),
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
