import { createHash, randomUUID } from 'node:crypto';
import { openSync, closeSync, fstatSync, readFileSync, lstatSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { constants, zstdCompress, zstdDecompressSync } from 'node:zlib';
import { Sqlite, type Database } from './driver.js';

// A disposable image of the immutable base only. Never cache the lease or overlay
// from an active connection. Bump the format if the query schema or row encoding changes.
const format = Buffer.from('SATSQL01');
const compress = promisify(zstdCompress);
const maxPacked = 192 * 1024 * 1024;
const maxImage = 768 * 1024 * 1024;
const checksum = (key: Buffer, data: Buffer) =>
  createHash('sha256').update(format).update(key).update(data).digest();

export function readQueryImage(filename: string, key: Buffer): Database | undefined {
  try {
    if (!lstatSync(filename + '.query-cache', { throwIfNoEntry: false })?.isFile()) return;
    const fd = openSync(filename + '.query-cache', 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxPacked + 32) return;
      const file = readFileSync(fd);
      const data = file.subarray(32);
      if (!checksum(key, data).equals(file.subarray(0, 32))) return;
      return new Sqlite(zstdDecompressSync(data, { maxOutputLength: maxImage, chunkSize: 1024 * 1024 }));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export async function writeQueryImage(filename: string, key: Buffer, db: Database) {
  const destination = filename + '.query-cache';
  const temp = destination + '.' + randomUUID();
  try {
    const pages = Number(db.prepare('PRAGMA main.page_count').get()!.page_count);
    const size = Number(db.prepare('PRAGMA main.page_size').get()!.page_size);
    if (pages * size > maxImage) return;
    // Snapshot before the overlay is applied. Compress and publish outside the startup path.
    const data = await compress(db.serialize(), {
      chunkSize: 1024 * 1024,
      params: { [constants.ZSTD_c_compressionLevel]: 1 },
    });
    if (data.length > maxPacked) return;
    await writeFile(temp, Buffer.concat([checksum(key, data), data]), { flag: 'wx', mode: 0o600 });
    await rename(temp, destination);
  } catch {
    // A missing cache, low disk space or a competing writer must never block startup.
    await unlink(temp).catch(() => {});
  }
}
