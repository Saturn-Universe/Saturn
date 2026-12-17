import { connect } from 'node:net';
import { realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  decodeCommand,
  decodeCommandInput,
  decodeReply,
  encodeIpcFrame,
  IpcFrameReader,
  maxReplyBodyBytes,
  parseCommandErrorDetail,
  privateIpcDirectoryState,
  resolveHostEndpoint,
  restoreRunProgressActivities,
  validHostCommandResult,
} from '@saturn-universe/protocol';
import type { ProtocolReply } from '@saturn-universe/protocol';
import { CliError, CommandError, isHostConnectionError, safeCode } from './cli-diagnostics.js';

export const MAX_HOST_REQUEST_TIMEOUT_MS = 30_000;
const MAX_COMPACTION_REQUEST_TIMEOUT_MS = 605_000;

type HostReply =
  | Extract<ProtocolReply, { ok: true }>
  | (Omit<Extract<ProtocolReply, { ok: false }>, 'error'> & { readonly error: CliError });

export interface HostTransport {
  exchange(
    request: ReturnType<typeof decodeCommand>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string>;
}

export type HostTarget = string | HostTransport;

export class LocalHostUnavailableError extends CliError {
  constructor() {
    super('HOST_UNAVAILABLE', undefined, true);
  }
}

// Keep the terminal's lifetime separate from short-lived command sockets.
// An exit frame can only affect the Host that owns this connection.
export function terminalLease(root: string) {
  let socket: ReturnType<typeof connect> | undefined;
  let opened: Promise<void> | undefined;
  let epoch: number | undefined;
  let closed = false;
  const frame = (tui: 'open' | 'exit') =>
    encodeIpcFrame({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID(),
      command: { type: 'host.status', tui },
    });
  return {
    async attach(status: import('@saturn-universe/protocol').HostStatusSnapshot) {
      if (
        closed ||
        (!status.exitPolicy && !status.hostPid) ||
        (epoch === status.epoch && socket && !socket.destroyed)
      )
        return;
      const { endpoint, privateFallback } = resolveHostEndpoint(root);
      if (privateFallback && (await privateIpcDirectoryState(privateFallback.directory)) !== 'ready') return;
      if (closed) return;
      socket?.destroy();
      epoch = status.epoch;
      const lease = connect(endpoint);
      socket = lease;
      lease.on('error', () => lease.destroy());
      lease.setEncoding('utf8');
      const reader = new IpcFrameReader(maxReplyBodyBytes);
      // Host status is asynchronous. Wait for registration before sending an
      // explicit exit, and keep the socket alive until that reply arrives.
      opened = new Promise<void>((resolve) => {
        let registered = false;
        const timeout = setTimeout(() => lease.destroy(), 5000).unref();
        lease.once('close', () => {
          clearTimeout(timeout);
          resolve();
        });
        lease.on('data', (chunk) => {
          reader.append(String(chunk));
          const reply = reader.take();
          if (reply === undefined) return;
          if (reply === null || registered) {
            lease.destroy();
            return;
          }
          clearTimeout(timeout);
          registered = true;
          resolve();
        });
      });
      lease.write(frame('open'));
      lease.unref();
      return opened;
    },
    close(exit: boolean) {
      closed = true;
      if (!socket || socket.destroyed) return;
      if (!exit) {
        socket.destroy();
        return;
      }
      const lease = socket;
      lease.ref();
      const deadline = setTimeout(() => lease.destroy(), 1500).unref();
      lease.once('close', () => clearTimeout(deadline));
      void opened?.then(() => {
        if (!lease.destroyed) lease.write(frame('exit'));
      });
    },
  };
}

export function localHostTransport(root: string, gateway = false): HostTransport {
  const { endpoint, privateFallback } = resolveHostEndpoint(root, { gateway });
  if (privateFallback) {
    return {
      async exchange(envelope, timeout, signal) {
        const state = await privateIpcDirectoryState(privateFallback.directory);
        if (state === 'absent') throw new LocalHostUnavailableError();
        if (state !== 'ready')
          throw new CommandError('IPC_DIRECTORY_UNAVAILABLE', privateFallback.unavailableMessage);
        return exchangeIpc(endpoint, envelope, timeout, signal);
      },
    };
  }
  return { exchange: (envelope, timeout, signal) => exchangeIpc(endpoint, envelope, timeout, signal) };
}

// The Host body budget excludes the newline that delimits a local IPC frame.
export function serializeCommandBody(command: unknown, commandId: string): string {
  return JSON.stringify({ protocolVersion: 1, requestId: randomUUID(), commandId, command });
}

export async function request(
  target: HostTarget,
  command: unknown,
  commandId: string,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<HostReply> {
  signal?.throwIfAborted();
  let decoded: ReturnType<typeof decodeCommand>;
  try {
    const decode = typeof target === 'string' ? decodeCommand : decodeCommandInput;
    decoded = decode(serializeCommandBody(command, commandId));
  } catch {
    throw new CliError('INVALID_COMMAND');
  }
  const maximum =
    decoded.command.type === 'surface.compact'
      ? MAX_COMPACTION_REQUEST_TIMEOUT_MS
      : MAX_HOST_REQUEST_TIMEOUT_MS;
  const timeout = Math.min(timeoutMs ?? maximum, maximum);
  if (!Number.isFinite(timeout) || timeout < 0) throw new RangeError('Invalid Host request timeout');
  const transport = typeof target === 'string' ? localHostTransport(target) : target;
  const frame = await transport.exchange(decoded, timeout, signal);
  try {
    const reply = decodeReply(frame);
    if (
      reply.requestId !== decoded.requestId ||
      (reply.ok && !validHostCommandResult(decoded.command, reply.result))
    )
      throw new Error();
    if (!reply.ok) {
      const { code, message, retryable } = reply.error;
      const diagnostic = /\[diagnosticId: ([a-f0-9-]{36})\]/.exec(message);
      return {
        ...reply,
        error: new CliError(
          safeCode(code),
          diagnostic?.[1],
          retryable,
          diagnostic
            ? parseCommandErrorDetail(code, message.slice(0, diagnostic.index).trimEnd())
            : undefined,
        ),
      };
    }
    return decoded.command.type === 'run.progress'
      ? { ...reply, result: restoreRunProgressActivities(reply.result) }
      : reply;
  } catch {
    throw new CliError('INVALID_REPLY');
  }
}

async function exchangeIpc(
  endpoint: string,
  decoded: ReturnType<typeof decodeCommand>,
  timeout: number,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = timeout === 0 ? Infinity : performance.now() + timeout;
  return new Promise<string>((resolve, reject) => {
    const socket = connect({ path: endpoint, ...(signal ? { signal } : {}) });
    const reader = new IpcFrameReader(maxReplyBodyBytes);
    let settled = false;
    const timer = timeout === 0 ? undefined : setTimeout(() => fail('HOST_TIMEOUT'), timeout).unref();

    function settle(): boolean {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      return true;
    }

    function fail(code: string): void {
      if (!settle()) return;
      socket.destroy();
      reject(
        code === 'HOST_UNAVAILABLE'
          ? new LocalHostUnavailableError()
          : new CliError(code, undefined, isHostConnectionError(code)),
      );
    }

    socket.setEncoding('utf8');
    socket.once('error', (error: NodeJS.ErrnoException) =>
      fail(['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '') ? 'HOST_UNAVAILABLE' : 'HOST_DISCONNECTED'),
    );
    socket.once('connect', () => {
      if (settled) return;
      if (performance.now() >= deadline) return fail('HOST_TIMEOUT');
      socket.write(encodeIpcFrame(decoded));
    });
    socket.on('data', (chunk) => {
      if (settled) return;
      if (performance.now() >= deadline) return fail('HOST_TIMEOUT');
      reader.append(String(chunk));
      const body = reader.take();
      if (body === null) return fail('INVALID_REPLY');
      if (body === undefined || !settle()) return;
      socket.end();
      resolve(body);
    });
    socket.once('close', () => fail('HOST_DISCONNECTED'));
  });
}

export async function workspaceRoot(value: string): Promise<string> {
  try {
    return await realpath(path.resolve(value));
  } catch {
    throw new CliError('WORKSPACE_UNAVAILABLE');
  }
}
