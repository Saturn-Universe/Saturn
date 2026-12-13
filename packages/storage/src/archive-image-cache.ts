import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync, unlinkSync, openSync, closeSync, fstatSync, readFileSync, lstatSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { constants, zstdCompress, zstdDecompressSync } from 'node:zlib';
import type { StartupState } from './history-archive.js';
import { Sqlite, type Database } from './driver.js';

// A disposable image of the immutable base only. Never cache the lease or overlay
// from an active connection. Bump the format if the query schema or row encoding changes.
const format = Buffer.from('SATSQL04');
const compress = promisify(zstdCompress);
const maxPacked = 192 * 1024 * 1024;
const maxImage = 768 * 1024 * 1024;
const checksum = (key: Buffer, data: Buffer) =>
  createHash('sha256').update(format).update(key).update(data).digest();

const blockSize = 8 * 1024 * 1024;
const maxPlan = 48 * 1024 * 1024;
const options = { params: { [constants.ZSTD_c_compressionLevel]: 1 }, chunkSize: 1024 * 1024 };

function block(data: Buffer) {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  return [header, data];
}

// A private disposable database keeps the SQLite page cache bounded. Remove its
// directory entry before applying any writes. Only the attached durable DB persists.
function openPages(filename: string, blocks: Iterable<Buffer>) {
  if (process.platform === 'win32') return new Sqlite(Buffer.concat([...blocks]));
  const scratch = filename + '.query-' + randomUUID();
  const fd = openSync(scratch, 'wx', 0o600);
  let db: Database | undefined;
  try {
    try {
      for (const pages of blocks) writeFileSync(fd, pages);
    } finally {
      closeSync(fd);
    }
    db = new Sqlite(scratch, { fileMustExist: true });
    db.pragma('main.journal_mode=MEMORY');
    db.pragma('main.cache_size=-32768');
    unlinkSync(scratch);
    return db;
  } catch (error) {
    db?.close();
    try {
      unlinkSync(scratch);
    } catch {
      /* best effort */
    }
    throw error;
  }
}

export function readQueryImage(filename: string, key: Buffer) {
  try {
    if (!lstatSync(filename + '.query-cache', { throwIfNoEntry: false })?.isFile()) return;
    const fd = openSync(filename + '.query-cache', 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxPacked + 32) return;
      const file = readFileSync(fd);
      const data = file.subarray(32);
      if (!checksum(key, data).equals(file.subarray(0, 32))) return;
      let pos = 0;
      function take(limit: number) {
        const n = data.readUInt32LE(pos);
        pos += 4;
        if (!n || n > data.length - pos) throw new Error('Invalid image block');
        const packed = data.subarray(pos, pos + n);
        pos += n;
        return zstdDecompressSync(packed, {
          maxOutputLength: limit,
          chunkSize: Math.min(limit + 1, blockSize + 1),
        });
      }
      const plan = JSON.parse(take(maxPlan).toString()) as StartupState;
      function* pages() {
        let total = 0;
        while (pos < data.length) {
          const chunk = take(blockSize);
          total += chunk.length;
          if (total > maxImage) throw new Error('Oversized query image');
          yield chunk;
        }
      }
      return { db: openPages(filename, pages()), plan };
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export async function writeQueryImage(filename: string, key: Buffer, db: Database, plan: StartupState) {
  const destination = filename + '.query-cache';
  const temp = destination + '.' + randomUUID();
  try {
    const pages = Number(db.prepare('PRAGMA main.page_count').get()!.page_count);
    const size = Number(db.prepare('PRAGMA main.page_size').get()!.page_size);
    if (pages * size > maxImage) return;

    // Snapshot before the overlay is applied. Compress and publish outside the startup path.
    const image = db.serialize();
    // Yield until the synchronous open transaction finishes its integrity checks.
    await Promise.resolve();
    const metadata = Buffer.from(JSON.stringify(plan));
    if (metadata.length > maxPlan) return;
    const chunks = block(await compress(metadata, options));
    let length = chunks[1]!.length + 4;
    for (let i = 0; i < image.length; i += blockSize) {
      const slice = await compress(image.subarray(i, i + blockSize), options);
      length += slice.length + 4;
      if (length > maxPacked) return;
      chunks.push(...block(slice));
    }
    const data = Buffer.concat(chunks);
    await writeFile(temp, Buffer.concat([checksum(key, data), data]), { flag: 'wx', mode: 0o600 });
    await rename(temp, destination);
  } catch {
    await unlink(temp).catch(() => {});
  }
}
