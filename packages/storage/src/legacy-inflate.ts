import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import type { CheckpointFile } from './legacy-checkpoint.js';
import { constants } from 'node:buffer';
import { createHash } from 'node:crypto';
import { workerData, type MessagePort } from 'node:worker_threads';
import { createZstdDecompress } from 'node:zlib';

const { compressed, port, pending } = workerData as {
  compressed: Uint8Array | CheckpointFile;
  port: MessagePort;
  pending: Int32Array;
};

// The reader is synchronous inside a SQLite transaction. Limit read-ahead to
// two batches so a fast inflater cannot queue the entire decoded checkpoint.
function waitForSlot() {
  while (Atomics.load(pending, 0) >= 2) Atomics.wait(pending, 0, 2);
}

function send(message: unknown, transfer: ArrayBuffer[] = []) {
  waitForSlot();
  port.postMessage(message, transfer);
  Atomics.add(pending, 0, 1);
  Atomics.notify(pending, 0);
}

const batchSize = 1024 * 1024;
const hash = createHash('sha256');
let bytes = 0;
let depth = 0;
let quoted = false;
let escaped = false;
let pieces: Buffer[] = [];
let size = 0;
// FIFO acknowledgements let the inflater reuse a pair of buffers without
// waiting for GC. Transfer exceptional records so they do not pin large slots.
const slots: Buffer[] = [];
let sequence = 0;
function flush(boundary: number) {
  pieces.push(Buffer.from('}'.repeat(boundary)));
  waitForSlot();
  const index = sequence++ % 2;
  const length = pieces.reduce((sum, piece) => sum + piece.length, 0);
  if (length > 16 * batchSize) {
    const data = Buffer.concat(pieces, length);
    send({ boundary, data }, [data.buffer]);
  } else {
    let slot = slots[index];
    if (!slot || slot.length < length) {
      slot = Buffer.from(new SharedArrayBuffer(Math.ceil(length / batchSize) * batchSize));
      slots[index] = slot;
    }
    const data = slot.subarray(0, length);
    let offset = 0;
    for (const piece of pieces) offset += piece.copy(data, offset);
    send({ boundary, data });
  }
  pieces = [Buffer.from(boundary === 2 ? '{"":{' : '{')];
  size = 0;
}

// Cut only at commas between top-level collections or their direct members.
// Keep arbitrary nested values intact and leave all syntax checking to JSON.parse.
function scan(chunk: Buffer) {
  bytes += chunk.length;
  if (bytes > 3 * constants.MAX_STRING_LENGTH) throw new Error('oversized checkpoint');
  hash.update(chunk);
  let start = 0;
  for (let i = 0; i < chunk.length; i++) {
    if (quoted) {
      const quote = chunk.indexOf(34, i);
      const end = quote < 0 ? chunk.length : quote;
      let j = end;
      while (j > i && chunk[j - 1] === 92) j--;
      escaped = Boolean((end - j) % 2) !== (j === i && escaped);
      if (quote < 0) break;
      quoted = escaped;
      escaped = false;
      i = quote;
      continue;
    }
    const ch = chunk[i];
    if (ch === 34) quoted = true;
    else if (ch === 123 || ch === 91) depth++;
    else if (ch === 125 || ch === 93) depth--;
    else if (ch === 44 && (depth === 1 || (depth === 2 && size + i - start >= batchSize))) {
      pieces.push(chunk.subarray(start, i));
      flush(depth);
      start = i + 1;
    }
  }
  pieces.push(chunk.subarray(start));
  size += chunk.length - start;
}

try {
  const stream = createZstdDecompress({
    chunkSize: compressed instanceof Uint8Array ? batchSize : 128 * 1024,
  });
  const feed =
    compressed instanceof Uint8Array
      ? undefined
      : pipeline(
          spawn(
            process.execPath,
            [
              fileURLToPath(new URL('./checkpoint-stream.js', import.meta.url)),
              compressed.filename,
              String(compressed.root),
              String(compressed.id),
              String(compressed.size),
            ],
            { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
          ).once('error', (error) => stream.destroy(error)).stdout,
          stream,
        );
  if (compressed instanceof Uint8Array) stream.end(compressed);
  void feed?.catch(() => {});
  for await (const chunk of stream) scan(chunk);
  await feed;
  flush(0);
  send({ bytes, digest: hash.digest('hex') });
} catch {
  send({ error: true });
} finally {
  port.close();
}
