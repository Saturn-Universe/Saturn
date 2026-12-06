import { constants as bufferLimits } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { RuntimeError } from '@saturn-universe/core';

// The encoded columns hold JSON objects. A tagged JSON string is disjoint from
// those objects and still satisfies the SQLite json_valid checks.
export const largeJsonBytes = 1024;
export const eventBlobPrefix = '"sha256:';
const params = { [constants.ZSTD_c_checksumFlag]: 1 };
const prefix = '"zstd1:';
export function packStoredJson(text: string): string {
  if (Buffer.byteLength(text) < largeJsonBytes || !text.startsWith('{')) return text;
  const input = Buffer.from(text);
  const compressed = compressStoredJson(input);
  if (prefix.length + 4 * Math.ceil(compressed.length / 3) + 1 >= input.length) return text;
  return prefix + compressed.toString('base64') + '"';
}

export function unpackStoredJson(text: string): string {
  if (!text.startsWith(prefix)) return text;
  return decompressStoredJson(Buffer.from(text.slice(prefix.length, -1), 'base64')).toString('utf8');
}

export function compressStoredJson(input: Buffer): Buffer {
  return zstdCompressSync(input, { params });
}

export function decompressStoredJson(compressed: Buffer): Buffer {
  return zstdDecompressSync(compressed, { maxOutputLength: 3 * bufferLimits.MAX_STRING_LENGTH });
}

export function decodeEventPayload(text: string, compressed: Buffer | null): string {
  const shared = text.startsWith('[');
  if (!shared && !text.startsWith(eventBlobPrefix)) return unpackStoredJson(text);
  if (!compressed) throw new RuntimeError('CORRUPT_DATABASE', 'missing event payload blob');
  const bytes = decompressStoredJson(compressed);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (shared) {
    const [hash, shell] = JSON.parse(text);
    const target = shell?.message ?? shell;
    if (hash !== digest || target?.result !== null)
      throw new RuntimeError('CORRUPT_DATABASE', 'invalid shared tool result');
    target.result = JSON.parse(bytes.toString('utf8'));
    return JSON.stringify(shell);
  }
  if (eventBlobPrefix + digest + '"' !== text)
    throw new RuntimeError('CORRUPT_DATABASE', 'event payload blob digest mismatch');
  return bytes.toString('utf8');
}

export function decodeProjectionPayload(text: string | null, parent: string | null): string | null {
  if (text === null) return null;
  if (!text.startsWith('[')) return unpackStoredJson(text);
  if (parent === null) throw new RuntimeError('CORRUPT_DATABASE', 'missing projection payload event');
  const [, ...path] = JSON.parse(text) as string[];
  if (!path.length) return parent;
  const result = valueAtPath(JSON.parse(parent), path);
  if (result === undefined) throw new RuntimeError('CORRUPT_DATABASE', 'missing projection payload path');
  return JSON.stringify(result);
}

export function valueAtPath(payload: unknown, path: readonly string[]): unknown {
  let value = payload;
  for (const key of path) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
