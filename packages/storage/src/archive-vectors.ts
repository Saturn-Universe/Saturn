import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export function compressArchive(input: Buffer, level: number): Buffer {
  return zstdCompressSync(input, {
    params: {
      [constants.ZSTD_c_compressionLevel]: level,
      [constants.ZSTD_c_windowLog]: 27,
      [constants.ZSTD_c_enableLongDistanceMatching]: 1,
      [constants.ZSTD_c_checksumFlag]: 1,
    },
  });
}

export function expandArchive(input: Buffer): Buffer {
  return zstdDecompressSync(input, {
    params: { [constants.ZSTD_d_windowLogMax]: 28 },
    maxOutputLength: 2 ** 31 - 1,
  });
}

export function appendUnsigned(output: number[], value: number): void {
  while (value >= 128) {
    output.push(128 | value % 128);
    value = Math.floor(value / 128);
  }
  output.push(value);
}

export function readUnsigned(bytes: Buffer, cursor: { at: number }): number {
  let value = 0;
  let scale = 1;
  while (scale <= 2 ** 49) {
    const digit = bytes[cursor.at++];
    if (digit === undefined) break;
    value += (digit % 128) * scale;
    if (digit < 128) return value;
    scale *= 128;
  }
  throw new Error('Invalid integer in Saturn archive');
}

export function encodeVector(values: readonly number[], delta: boolean): Buffer {
  const out: number[] = [];
  let previous = 0;
  for (const value of values) {
    const difference = value - previous;
    appendUnsigned(out, delta ? (difference < 0 ? -2 * difference - 1 : 2 * difference) : value);
    previous = value;
  }
  return Buffer.from(out);
}

export function decodeVector(bytes: Buffer, delta: boolean): number[] {
  const out: number[] = [];
  const cursor = { at: 0 };
  let previous = 0;
  while (cursor.at < bytes.length) {
    const value = readUnsigned(bytes, cursor);
    previous = delta ? previous + (value % 2 ? -(value + 1) / 2 : value / 2) : value;
    out.push(previous);
  }
  return out;
}
