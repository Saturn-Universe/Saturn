import { closeSync, fstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

export const gatewayLogLimit = 10 * 1024 * 1024;

export function rotatingLog(filename: string, limit = gatewayLogLimit) {
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  return (chunk: string | Uint8Array) => {
    const bytes = Buffer.from(chunk);
    const data = bytes.subarray(Math.max(0, bytes.length - limit));
    let fd = openSync(filename, 'a', 0o600);
    try {
      if (fstatSync(fd).size + data.length > limit) {
        closeSync(fd);
        fd = -1;
        try {
          unlinkSync(filename + '.1');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        renameSync(filename, filename + '.1');
        fd = openSync(filename, 'a', 0o600);
      }
      writeSync(fd, data);
    } finally {
      if (fd !== -1) closeSync(fd);
    }
  };
}
