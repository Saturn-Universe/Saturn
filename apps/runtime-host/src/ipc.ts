import { RuntimeError } from '@saturn-universe/core';
import type { HostCommand } from '@saturn-universe/core';
import type { Socket } from 'node:net';
import {
  decodeCommand,
  encodeReply,
  formatCommandErrorDetail,
  IpcFrameReader,
  maxFrameBytes,
  parseCommandErrorDetail,
} from '@saturn-universe/protocol';
import type { ProtocolReply } from '@saturn-universe/protocol';

export class CommandQueue {
  private tail = Promise.resolve();
  private pending = 0;
  private closing = false;

  constructor(private readonly limit = 64) {}

  submit<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new RuntimeError('HOST_CLOSING', 'Host is shutting down'));
    if (this.pending >= this.limit)
      return Promise.reject(new RuntimeError('HOST_BUSY', 'Host queue is full'));
    this.pending++;
    const result = this.tail.then(work);
    this.tail = result
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => this.pending--);
    return result;
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.tail;
  }
}

export class ReplyWriter {
  private tail = Promise.resolve();
  private bytes = 0;
  private pending = 0;
  private closing = false;

  constructor(private readonly socket: Socket) {}

  write(reply: ProtocolReply): boolean {
    if (this.closing || this.socket.destroyed || !this.socket.writable) return false;
    let frame = encodeReply(reply);
    if (Buffer.byteLength(frame) > maxFrameBytes)
      frame = encodeReply({
        requestId: reply.requestId,
        ok: false,
        error: { code: 'REPLY_TOO_LARGE', message: 'Host reply exceeds frame limit', retryable: false },
      });
    const length = Buffer.byteLength(frame);
    if (this.pending >= 64 || this.bytes + length > 2 * maxFrameBytes) {
      this.end({
        requestId: reply.requestId,
        ok: false,
        error: { code: 'HOST_BUSY', message: 'Reply queue is full', retryable: true },
      });
      return false;
    }
    this.pending++;
    this.bytes += length;
    this.tail = this.tail
      .then(() => writeReply(this.socket, frame))
      .catch(() => {
        this.socket.destroy();
      })
      .finally(() => {
        this.pending--;
        this.bytes -= length;
      });
    return true;
  }

  end(reply?: ProtocolReply): void {
    if (this.closing) return;
    this.closing = true;
    this.socket.pause();
    this.tail = this.tail
      .then(async () => {
        if (reply) await writeReply(this.socket, encodeReply(reply));
        this.socket.end();
      })
      .catch(() => {
        this.socket.destroy();
      });
  }

  async drain(): Promise<void> {
    await this.tail;
  }
}

async function writeReply(socket: Socket, frame: string): Promise<void> {
  if (socket.destroyed || !socket.writable) throw new Error('Reply socket is closed');
  if (socket.write(frame)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('drain', drained);
      socket.off('close', closed);
      socket.off('error', failed);
    };
    const drained = () => {
      cleanup();
      resolve();
    };
    const closed = () => {
      cleanup();
      reject(new Error('Reply socket closed before draining'));
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => failed(new Error('Reply drain timed out')), 5000);
    socket.once('drain', drained);
    socket.once('close', closed);
    socket.once('error', failed);
  });
}

export function receiveCommands(
  socket: Socket,
  writer: ReplyWriter,
  handle: (request: ReturnType<typeof decodeCommand>, connection: AbortSignal) => Promise<ProtocolReply>,
  failure: (requestId: string, error: unknown, commandType?: HostCommand['type']) => ProtocolReply,
  decode = decodeCommand,
): void {
  const reader = new IpcFrameReader(maxFrameBytes);
  const connection = new AbortController();
  socket.once('close', () => connection.abort());
  let rejected = false;
  const pending = new Set<Promise<void>>();
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    if (rejected) return;
    reader.append(String(chunk));
    let frame: string | null | undefined;
    while ((frame = reader.take()) !== undefined) {
      if (frame === null) {
        rejectFrame();
        return;
      }
      let request: ReturnType<typeof decodeCommand>;
      try {
        request = decode(frame);
      } catch (error) {
        writer.write(failure('unknown', error));
        continue;
      }
      const work = handle(request, connection.signal)
        .then(
          (reply) => {
            writer.write(reply);
          },
          (error) => {
            writer.write(failure(request.requestId, error, request.command.type));
          },
        )
        .finally(() => pending.delete(work));
      pending.add(work);
    }
  });
  function rejectFrame() {
    rejected = true;
    socket.pause();
    void Promise.all(pending).then(() =>
      writer.end({
        requestId: 'unknown',
        ok: false,
        error: { code: 'INVALID_COMMAND', message: 'frame too large', retryable: false },
      }),
    );
  }
}

export function commandFailure(
  requestId: string,
  error: unknown,
  diagnosticId: string,
): Extract<ProtocolReply, { ok: false }> {
  const runtimeError = error instanceof RuntimeError ? error : undefined;
  const code = runtimeError?.code ?? 'INTERNAL';
  const detail = runtimeError && parseCommandErrorDetail(code, runtimeError.message);
  return {
    requestId,
    ok: false,
    error: {
      code,
      message:
        (detail ? formatCommandErrorDetail(detail) : 'Command failed') +
        ' [diagnosticId: ' +
        diagnosticId +
        ']',
      retryable: ['VERSION_CONFLICT', 'STORAGE_BUSY', 'HOST_BUSY', 'SESSION_BUSY'].includes(code),
    },
  };
}
