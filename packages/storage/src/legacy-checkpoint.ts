import type { ReleaseSurface } from './checkpoint-frames.js';
import type { ProjectionState } from '@saturn-universe/projections';
import { checkpointText } from './checkpoint-text.js';
import { isMarkedAsUntransferable, MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';

// Saturn writes single-segment Zstd frames. For multi-segment frames the
// content size follows the window descriptor. Unknown sizes take the bounded
// path too. The header is only a routing hint, never an allocation size.
export function largeLegacyCheckpoint(input: Buffer): boolean {
  if (input.length < 10) return false;
  const descriptor = input[4]!;
  const sizeCode = descriptor >> 6;
  const single = Boolean(descriptor & 32);
  if (sizeCode === 0) return !single;
  if (sizeCode === 1) return false;
  if (sizeCode === 3 || descriptor & 3) return true;
  return input.readUInt32LE(single ? 5 : 6) >= 16 * 1024 * 1024;
}

type Part = { boundary: number; data: Uint8Array } | { digest: string; bytes: number } | { error: true };

export type CheckpointFile = { filename: string; root: number; id: number; size: number };
export function readLargeLegacyCheckpoint(
  compressed: Buffer | CheckpointFile,
  consume = false,
  release?: ReleaseSurface,
) {
  const pending = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./legacy-inflate.js', import.meta.url), {
    workerData: { compressed, pending, port: port2 },
    // Only the private SQLite result can be detached. Never transfer a pooled slice.
    transferList:
      consume &&
      Buffer.isBuffer(compressed) &&
      compressed.buffer instanceof ArrayBuffer &&
      compressed.byteLength === compressed.buffer.byteLength &&
      !isMarkedAsUntransferable(compressed.buffer)
        ? [port2, compressed.buffer]
        : [port2],
  });
  worker.on('error', () => {}); // Startup failure is handled by the synchronous timeout below.
  const state: Record<string, unknown> = Object.create(null);
  let current: string | undefined;
  try {
    for (;;) {
      if (Atomics.wait(pending, 0, 0, 30000) === 'timed-out') throw new Error('checkpoint decoder stalled');
      const part = receiveMessageOnPort(port1)?.message as Part | undefined;
      if (!part || 'error' in part) throw new Error('invalid checkpoint stream');
      if ('digest' in part) return { state, ...part };
      const { boundary, data } = part;

      // A cut replaces one comma with closing and opening braces. Both
      // sides must contain a member, otherwise a trailing comma could pass.
      const { json, expand } = checkpointText(Buffer.from(data.buffer, data.byteOffset, data.length), false);
      const parsed = JSON.parse(
        json,
        expand ? (_key, value: unknown) => (typeof value === 'string' ? expand(value) : value) : undefined,
      );
      const keys = Object.keys(parsed);
      if (keys.length !== 1) throw new Error('invalid checkpoint member');
      const key = current ?? keys[0]!;
      const value = parsed[keys[0]!];
      if (key === 'surfaces' && release && value && typeof value === 'object') {
        for (const surface of Object.values(value as ProjectionState['surfaces'])) release(surface);
      }
      if (current !== undefined || boundary === 2) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length)
          throw new Error('invalid checkpoint collection');
        const collection = current === undefined ? Object.create(null) : state[key];
        Object.assign(collection, value);
        state[key] = collection;
      } else state[key] = value;
      current = boundary === 2 ? key : undefined;
      // The producer may overwrite this slot immediately after acknowledgement.
      Atomics.sub(pending, 0, 1);
      Atomics.notify(pending, 0);
    }
  } finally {
    port1.close();
    void worker.terminate();
  }
}
