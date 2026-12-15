import { constants } from 'node:buffer';
import { createHash } from 'node:crypto';
import { workerData, type MessagePort } from 'node:worker_threads';
import { createZstdDecompress } from 'node:zlib';

const { compressed, port, pending } = workerData as {
  compressed: Uint8Array;
  port: MessagePort;
  pending: Int32Array;
};

// The reader is synchronous inside a SQLite transaction. Limit read-ahead to
// two batches so a fast inflater cannot queue the entire decoded checkpoint.
function send(message: unknown, transfer: ArrayBuffer[] = []) {
  while (Atomics.load(pending, 0) >= 2) Atomics.wait(pending, 0, 2);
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
function flush(boundary: number) {
  pieces.push(Buffer.from('}'.repeat(boundary)));
  const data = Buffer.concat(pieces);
  send({ boundary, data }, data.length >= batchSize ? [data.buffer] : []);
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
  const stream = createZstdDecompress({ chunkSize: batchSize });
  stream.end(compressed);
  for await (const chunk of stream) scan(chunk);
  flush(0);
  send({ bytes, digest: hash.digest('hex') });
} catch {
  send({ error: true });
} finally {
  port.close();
}
