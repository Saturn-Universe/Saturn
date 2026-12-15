// Read-only fast path for large legacy rows. A separate process owns the file
// descriptor: closing a second descriptor in the writer can release POSIX locks.
// The caller holds the SQLite write transaction and verifies the full digest
// against its SQL snapshot. A stale main file (e.g. uncheckpointed WAL pages)
// must fall back to the EventLog.
import { openSync, readSync, closeSync, fstatSync } from 'node:fs';

const [filename, rootText, idText, lengthText] = process.argv.slice(2);
const fd = openSync(filename!, 'r');
const size = Number(lengthText);
const root = Number(rootText);
const id = Number(idText);
function read(data: Buffer, offset: number) {
  let n = 0;
  while (n < data.length) {
    const got = readSync(fd, data, n, data.length - n, offset + n);
    if (!got) throw new Error('Incomplete SQLite page');
    n += got;
  }
}
function integer(page: Buffer, start: number) {
  let value = 0;
  for (let i = start; i < start + 8; i++) {
    const b = page.readUInt8(i);
    value = value * 128 + (b & 127);
    if (b < 128) return [value, i + 1] as const;
  }
  throw new Error('Unsupported SQLite varint');
}
async function stream() {
  const header = Buffer.alloc(100);
  read(header, 0);
  const width = header.readUInt16BE(16);
  if (width !== 4096 || header[20] !== 0) throw new Error('Unsupported page layout');
  const pages = Math.floor(fstatSync(fd).size / width);
  const page = Buffer.alloc(width);
  read(page, (root - 1) * width);
  if (page[0] !== 13) throw new Error('Expected a table leaf');
  for (let i = 0; i < page.readUInt16BE(3); i++) {
    const [length, row] = integer(page, page.readUInt16BE(8 + 2 * i));
    const [rowid, begin] = integer(page, row);
    if (rowid !== id) continue;
    // SQLite table leaf payload split, file format section 1.6.
    const min = Math.floor(((width - 12) * 32) / 255) - 23;
    const candidate = min + ((length - min) % (width - 4));
    const local = candidate <= width - 35 ? candidate : min;
    // In schema v8+ the only column after snapshot_json is its 64-byte hex digest.
    const start = length - size - 64;
    if (start < 1 || start >= local || begin + local + 4 > width)
      throw new Error('Unsupported checkpoint record');
    let next = page.readUInt32BE(begin + local);
    process.stdout.write(page.subarray(begin + start, begin + local));
    let remaining = size - (local - start);
    const block = Buffer.allocUnsafe(256 * width);
    // Read adjacent overflow pages together. Back off on a fragmented chain
    // and never request a block extending past the end of the file.
    let window = 256;
    while (remaining > 0) {
      if (next < 2 || next > pages) throw new Error('Invalid overflow page');
      const count = Math.min(window, pages - next + 1, Math.ceil(remaining / (width - 4)));
      read(block.subarray(0, count * width), (next - 1) * width);
      let written = 0;
      for (let j = 0; j < count; j++) {
        const at = j * width;
        const n = Math.min(width - 4, remaining);
        const following = block.readUInt32BE(at);
        block.copy(block, written, at + 4, at + 4 + n);
        written += n;
        remaining -= n;
        const contiguous = following === next + 1;
        next = following;
        if (!contiguous) break;
      }
      window = written < count * (width - 4) ? 1 : Math.min(256, window * 2);
      await new Promise<void>((resolve, reject) =>
        process.stdout.write(block.subarray(0, written), (error) => (error ? reject(error) : resolve())),
      );
    }
    return;
  }
  throw new Error('Missing checkpoint row');
}
try {
  await stream();
} finally {
  closeSync(fd);
}
