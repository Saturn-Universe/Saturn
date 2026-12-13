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

export function frameLengthHint(input: Buffer): number {
  // A zstd frame with a four-byte content size and no dictionary can
  // expand into one slab. Leave room for the last byte so zlib won't
  // allocate another slab and concatenate them. Bound untrusted hints.
  const flags = input[4] ?? 0;
  const offset = flags & 32 ? 5 : 6;
  return input.length >= offset + 4 && input.readUInt32LE(0) === 0xfd2fb528 && (flags & 0xc3) === 0x80
    ? input.readUInt32LE(offset)
    : 0;
}

export function expandArchive(input: Buffer): Buffer {
  const length = frameLengthHint(input);
  return zstdDecompressSync(input, {
    params: { [constants.ZSTD_d_windowLogMax]: 28 },
    chunkSize: length > 1024 * 1024 && length <= 192 * 1024 * 1024 ? length + 1 : 1024 * 1024,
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

export function decodeVector(bytes: Buffer, delta: boolean): Uint32Array {
  // Each varint has exactly one terminating byte. Avoid growing and copying
  // millions of array elements while expanding the archive directory.
  let count = 0;
  for (let i = 0; i < bytes.length; i++) count += 1 - (bytes[i]! >>> 7);
  const out = new Uint32Array(count);
  let at = 0;
  let previous = 0;
  for (let i = 0; i < bytes.length; ) {
    let digit = bytes[i++]!;
    let value = digit & 127;
    for (let scale = 128; digit >= 128; scale *= 128) {
      if (i === bytes.length || scale > 2 ** 49) throw new Error('Invalid integer in Saturn archive');
      digit = bytes[i++]!;
      value += (digit & 127) * scale;
    }
    previous = delta ? previous + (value & 1 ? -(value + 1) / 2 : value / 2) : value;
    if (previous < 0 || previous > 0xffffffff) throw new Error('Invalid archive vector index');
    out[at++] = previous;
  }
  return out;
}
