import { frameLengthHint } from './archive-vectors.js';
import { releaseBlock } from './archive-values.js';
import { Worker } from 'node:worker_threads';
import { createHash, randomUUID } from 'node:crypto';
import {
  writeSync,
  readSync,
  writeFileSync,
  unlinkSync,
  openSync,
  closeSync,
  fstatSync,
  lstatSync,
} from 'node:fs';
import { rename, unlink, open } from 'node:fs/promises';
import { promisify } from 'node:util';
import { constants, zstdCompress, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import type { StartupState } from './history-archive.js';
import { Sqlite, type Database } from './driver.js';

// A disposable image of the immutable base only. Never cache the lease or overlay
// from an active connection. Bump the format if the query schema or row encoding changes.
const format = Buffer.from('SATSQL07');
const columnFormat = Buffer.from('SATSQL06');
const previousFormat = Buffer.from('SATSQL05');
const legacyFormat = Buffer.from('SATSQL04');
const compress = promisify(zstdCompress);
const maxPacked = 192 * 1024 * 1024;
const maxImage = 768 * 1024 * 1024;
const imageHash = (key: Buffer, version = format) => createHash('sha256').update(version).update(key);

const blockSize = 8 * 1024 * 1024;
const maxPlan = 48 * 1024 * 1024;
// Match repeated SQLite page prefixes across an entire block. The frame
// stays compatible with existing readers and the same decompression limit.
const options = {
  params: {
    [constants.ZSTD_c_compressionLevel]: 1,
    [constants.ZSTD_c_windowLog]: 23,
    [constants.ZSTD_c_hashLog]: 19,
  },
  chunkSize: 1024 * 1024,
};

function block(data: Buffer, metadata = false) {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length + (metadata ? 0xc0000000 : 0));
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
      for (const pages of blocks) {
        writeFileSync(fd, pages);
        // zlib owns a dedicated slab for each decompressed block. Once
        // copied to the private file the next read can reclaim it immediately.
        releaseBlock(pages);
      }
    } finally {
      closeSync(fd);
    }
    db = new Sqlite(scratch, { fileMustExist: true });
    db.pragma('main.journal_mode=MEMORY');
    db.pragma('main.cache_size=-16384');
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
      let pos = 0;
      function read(length: number) {
        if (!length || length > stat.size - pos) throw new Error('Invalid image block');
        const bytes = Buffer.allocUnsafe(length);
        for (let offset = 0; offset < length; ) {
          const n = readSync(fd, bytes, offset, length - offset, pos);
          if (!n) throw new Error('Truncated query image');
          pos += n;
          offset += n;
        }
        return bytes;
      }
      const expected = read(32);
      // Reserve the top bits of the bounded metadata length. An older
      // reader rejects a newer format as oversized before opening its pages.
      const first = read(4);
      const tag = first.readUInt32LE() >>> 30;
      if (tag === 1) return;
      const hash = imageHash(key, tag === 3 ? format : tag === 2 ? columnFormat : previousFormat);
      const legacy = tag === 0 ? imageHash(key, legacyFormat) : undefined;
      function take(limit: number, header = read(4)) {
        const n = header === first ? header.readUInt32LE() & 0x3fffffff : header.readUInt32LE();
        if (n > limit + 1024 * 1024) throw new Error('Oversized compressed block');
        const packed = read(n);
        hash.update(header).update(packed);
        legacy?.update(header).update(packed);
        // A large startup plan can span several page slabs. Decode it
        // in one bounded buffer to avoid a second metadata copy at concat.
        const hint = header === first ? frameLengthHint(packed) : 0;
        const expanded = zstdDecompressSync(packed, {
          maxOutputLength: limit,
          chunkSize: hint > blockSize && hint <= limit ? hint + 1 : Math.min(limit + 1, blockSize + 1),
        });
        releaseBlock(packed);
        return expanded;
      }
      const metadata = take(maxPlan, first);
      let plan!: StartupState;
      function* pages() {
        let total = 0;
        while (pos < stat.size) {
          const chunk = take(blockSize);
          total += chunk.length;
          if (total > maxImage) throw new Error('Oversized query image');
          yield chunk;
        }
        // openPages exhausts the iterator before SQLite can inspect the file.
        if (!total || (!hash.digest().equals(expected) && !legacy?.digest().equals(expected)))
          throw new Error('Invalid query image digest');
        plan = JSON.parse(metadata.toString()) as StartupState;
        releaseBlock(metadata);
      }
      const db = openPages(filename, pages());
      return { db, plan };
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

// A fresh scratch file can be read in blocks once the base transaction commits.
// The descriptor must be closed before the overlay starts changing these pages.
export function buildQueryImage(filename: string, restore: (db: Database) => StartupState, stream = false) {
  const scratch = filename + '.query-' + randomUUID();
  const fd = openSync(scratch, 'wx+', 0o600);
  let db: Database | undefined;
  let linked = true;
  let retained = false;
  try {
    db = new Sqlite(scratch, { fileMustExist: true });

    db.pragma('page_size=8192');
    // Private images are discarded wholesale. Avoid pointer maps and
    // auto-vacuum work on every page split during bulk insertion.
    db.pragma('auto_vacuum=NONE');
    db.pragma('foreign_keys=OFF');
    db.pragma('main.cache_size=-16384');
    db.pragma('main.journal_mode=MEMORY');
    // Give SQLite a valid header before unlinking. An empty file can cause
    // SQLite to reopen the pathname to inspect its filesystem on first write.
    db.exec('VACUUM');
    unlinkSync(scratch);
    linked = false;
    const plan = db.transaction(restore)(db);
    retained = stream && fstatSync(fd).size >= 32 * 1024 * 1024;
    return { db, plan, blocks: retained ? undefined : packFile(fd), fd: retained ? fd : undefined };
  } catch (error) {
    db?.close();
    throw error;
  } finally {
    if (!retained) closeSync(fd);
    if (linked) unlinkSync(scratch);
  }
}

// Stage a cache with an invalid digest while the owner verifies the same
// immutable SQLite pages. Only the owner can publish the finished file.
export function stageImage(file: number, key: Buffer, fd: number, metadata: Uint8Array) {
  if (metadata.length > maxPlan) return;
  const hash = imageHash(key);
  let length = 0;
  writeFileSync(file, Buffer.alloc(32));
  const append = (data: Buffer) => {
    const first = length === 0;
    length += data.length + 4;
    if (length > maxPacked) throw new Error('Oversized query image');
    for (const part of block(data, first)) {
      hash.update(part);
      writeFileSync(file, part);
    }
  };
  append(zstdCompressSync(metadata, options));
  if (packFile(fd, append)) return hash.digest();
}

export async function packWhileChecking(
  filename: string,
  key: Buffer,
  fd: number,
  plan: StartupState,
  check: () => void,
) {
  const destination = filename + '.query-cache';
  const temp = destination + '.' + randomUUID();
  let file: number;
  try {
    file = openSync(temp, 'wx', 0o600);
  } catch {
    check();
    return;
  }
  const packing = new Promise<Uint8Array | undefined>((resolve) => {
    try {
      const metadata = Buffer.from(JSON.stringify(plan));
      if (metadata.length > maxPlan) return resolve(undefined);
      const worker = new Worker(new URL('./archive-pack-worker.js', import.meta.url), {
        workerData: { file, key, fd, metadata },
      });
      let digest: Uint8Array | undefined;
      worker.once('message', (data: Uint8Array) => {
        digest = data;
      });
      worker.once('error', () => {
        digest = undefined;
      });
      worker.once('exit', (code) => resolve(code === 0 ? digest : undefined));
    } catch {
      resolve(undefined);
    }
  });
  let verified = false;
  try {
    check();
    verified = true;
  } finally {
    // Join even after a failed check. Do not close the shared descriptors
    // or allow overlay writes before the compressor stops reading.
    const digest = await packing;
    try {
      if (verified && digest?.length === 32 && writeSync(file, digest, 0, 32, 0) === 32)
        await rename(temp, destination);
    } catch {
      // Cache publication is optional.
    } finally {
      closeSync(file);
      await unlink(temp).catch(() => {});
    }
  }
}

function packFile(fd: number, emit?: (part: Buffer) => void) {
  try {
    const size = fstatSync(fd).size;
    if (!size || size > maxImage) return;
    const buffer = Buffer.allocUnsafe(blockSize);
    const blocks: Buffer[] = [];
    let length = 0;
    for (let pos = 0; pos < size; ) {
      const n = readSync(fd, buffer, 0, Math.min(size - pos, blockSize), pos);
      if (!n) return;
      const data = zstdCompressSync(buffer.subarray(0, n), options);
      length += data.length + 4;
      if (length > maxPacked) return;
      if (emit) emit(data);
      else blocks.push(...block(data));
      pos += n;
    }
    return blocks;
  } catch {
    return undefined;
  }
}

export async function writeQueryImage(
  filename: string,
  key: Buffer,
  db: Database,
  plan: StartupState,
  packed?: Buffer[],
) {
  const destination = filename + '.query-cache';
  const temp = destination + '.' + randomUUID();
  try {
    const pages = Number(db.prepare('PRAGMA main.page_count').get()!.page_count);
    const size = Number(db.prepare('PRAGMA main.page_size').get()!.page_size);
    if (pages * size > maxImage) return;

    // If no blocks were prepared, capture the immutable base now, before the
    // caller applies the overlay. Publication always runs after verification.
    const image = packed ? undefined : db.serialize();
    // Yield until the synchronous open transaction finishes its integrity checks.
    await Promise.resolve();
    const metadata = Buffer.from(JSON.stringify(plan));
    if (metadata.length > maxPlan) return;
    const chunks = block(await compress(metadata, options), true);
    let length = chunks[1]!.length + 4;
    if (packed) chunks.push(...packed);
    else if (image)
      for (let i = 0; i < image.length; i += blockSize) {
        const slice = await compress(image.subarray(i, i + blockSize), options);
        length += slice.length + 4;
        if (length > maxPacked) return;
        chunks.push(...block(slice));
      }
    if (chunks.reduce((sum, b) => sum + b.length, 0) > maxPacked) return;
    const hash = imageHash(key);
    for (const chunk of chunks) hash.update(chunk);
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(hash.digest());
      for (const chunk of chunks) await file.writeFile(chunk);
    } finally {
      await file.close();
    }
    await rename(temp, destination);
  } catch {
    await unlink(temp).catch(() => {});
  }
}
