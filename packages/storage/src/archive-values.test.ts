import { expect, it, vi } from 'vitest';
import {
  copyProjectionCollection,
  deferredCollection,
  transferableProjection,
  initialProjection,
} from '@saturn-universe/projections';
import { applyCheckpointDelta, checkpointDelta } from './checkpoint-frames.js';
import { ArchiveReader, ArchiveWriter, indexArchiveRows } from './archive-values.js';
import { decodeVector, encodeVector } from './archive-vectors.js';
import { unpackStrings } from './archive-strings.js';
import { validateCheckpoint } from './projection-checkpoint.js';
import { stateDigest } from './state-digest.js';
import { canonicalDigest } from './integrity.js';

it('round trips identical subtrees, typed identifiers, arbitrary keys and UTF-16 strings', () => {
  const uuid = '5e32c228-5f70-4064-a561-2b13d0926c2c';
  const hash = '3c3d'.repeat(16);
  const input = JSON.parse('{"__proto__":"data"}');
  input.texts = [uuid, hash, uuid + '/' + hash, hash.toUpperCase(), '', '\0', '\ud800', '\udc00', '汉字🪐'];
  input.wide = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [String(i), ['child', i]]));
  input.shared = [input.wide, input.wide];
  const writer = new ArchiveWriter();
  writer.roots.push(writer.add(input), writer.add(input));
  const encoded = writer.finish();
  const reader = new ArchiveReader(encoded);
  expect(reader.roots[0]).toBe(reader.roots[1]);
  expect(JSON.stringify(reader.get(reader.roots[0]!))).toBe(JSON.stringify(input));
  const decoded = reader.get(reader.roots[0]!) as Record<string, unknown>;
  expect(Object.hasOwn(decoded, '__proto__')).toBe(true);
  expect(decoded.__proto__).toBe('data');
  expect(stateDigest(input)).toBe(canonicalDigest(input));
  encoded[32] = encoded[32]! ^ 1;
  expect(() => new ArchiveReader(encoded)).toThrow('digest');
});

it('preserves high row bits and falls back before a packed location overflows', () => {
  const shapes = 65536;
  const max = new Uint32Array(65536).fill(shapes - 1);
  const packed = indexArchiveRows(max, shapes);
  expect(packed.wideRows).toBeUndefined();
  expect(max.at(-1)).toBe(0xffffffff);
  expect(max.at(-1)! >>> packed.shift).toBe(65535);
  expect(max.at(-1)! & packed.shapeMask).toBe(65535);
  const large = new Uint32Array(max.length + 1).fill(shapes - 1);
  const wide = indexArchiveRows(large, shapes);
  expect(wide.wideRows?.at(-1)).toBe(65536);
  expect(large.at(-1)).toBe(65535);
  expect(() => indexArchiveRows(Uint32Array.of(2), 2)).toThrow('Invalid archive shape');
});

it('reads sparse columns in any order before materializing complete records', () => {
  const writer = new ArchiveWriter();
  const records = [
    { key: 'one', user: { name: 'A' }, data: [1] },
    { key: 'two', user: { name: 'B' }, data: [2] },
  ];
  for (const record of records) writer.roots.push(writer.add(record));
  const reader = new ArchiveReader(writer.finish());
  const [a, b] = reader.roots;
  expect(reader.get(reader.column(b!, 2))).toEqual([2]);
  expect(reader.get(reader.column(a!, 0))).toEqual('one');
  expect(reader.get(a!)).toEqual(records[0]);
  expect(reader.get(b!)).toEqual(records[1]);
  expect(reader.hasToken(0xffffffff)).toBe(false);
});

it('preserves full uint32 vectors, signed deltas and rejects malformed values', () => {
  const values = [0xffffffff, 0, 127, 128, 16384, 1, 0x80000000];
  for (const delta of [false, true])
    expect([...decodeVector(encodeVector(values, delta), delta)]).toEqual(values);
  expect(() => decodeVector(Buffer.from([128]), false)).toThrow('Invalid integer');
  expect(() => decodeVector(Buffer.from([1]), true)).toThrow('Invalid archive vector');
  expect(() => decodeVector(encodeVector([2 ** 32], false), false)).toThrow('Invalid archive vector');
});

it('releases private expansion buffers without detaching the input archive', () => {
  const writer = new ArchiveWriter();
  const content = 'abcdef'.repeat(200000);
  writer.roots.push(writer.add([content]));
  const data = writer.finish();
  const reader = new ArchiveReader(data);
  reader.dispose();
  expect(new ArchiveReader(data).get(writer.roots[0]!)).toEqual([content]);
});

it('can evict and decode colliding string and embedded UUID tokens repeatedly', () => {
  const sizes = new Uint32Array(131072);
  sizes[32767] = 1;
  sizes[65535] = 2;
  sizes[131071] = 2;
  const lookup = unpackStrings(
    Buffer.alloc(16),
    new Uint32Array([16]),
    Buffer.from([65, 255, 0, 66, 67]),
    sizes,
  );
  const uuid = '00000000-0000-0000-0000-000000000000';
  for (let i = 0; i < 3; i++)
    expect([lookup(0), lookup(32768), lookup(65536), lookup(131072)]).toEqual([uuid, 'A', uuid, 'BC']);
});

it('keeps historical records cold when copying, checkpointing and replaying one changed key', () => {
  const decode = vi.fn((token: number) => ({ token }));
  const base = initialProjection();
  base.terminal = deferredCollection(
    [
      ['old', 1],
      ['edited', 2],
      ['removed', 3],
      ['__proto__', 4],
    ],
    decode,
  );
  const terminal = copyProjectionCollection(base.terminal);
  terminal.edited = { token: 5 };
  delete terminal.removed;
  terminal.added = { token: 6 };
  const hash = 'a'.repeat(64);
  const delta = checkpointDelta({ ...base, terminal }, base, hash);
  const restored = validateCheckpoint(applyCheckpointDelta(delta.compressed, base, hash).state);
  expect(decode).not.toHaveBeenCalledWith(1);
  expect(restored.terminal.edited).toEqual({ token: 5 });
  expect(restored.terminal.added).toEqual({ token: 6 });
  expect(Object.hasOwn(restored.terminal, 'removed')).toBe(false);
  expect(restored.terminal.old).toBe(base.terminal.old);
  expect(restored.terminal.__proto__).toEqual({ token: 4 });
  expect(base.terminal.edited).toEqual({ token: 2 });
  expect(base.terminal.removed).toEqual({ token: 3 });

  const next = copyProjectionCollection(restored.terminal);
  next.__proto__ = { token: 7 };
  delete next.added;
  next.removed = { token: 8 };
  const delta2 = checkpointDelta({ ...restored, terminal: next }, restored, hash);
  const rebuilt = validateCheckpoint(applyCheckpointDelta(delta2.compressed, restored, hash).state);
  expect(Object.keys(rebuilt.terminal).sort()).toEqual(['__proto__', 'edited', 'old', 'removed']);
  expect(rebuilt.terminal.__proto__).toEqual({ token: 7 });
  expect(rebuilt.terminal.removed).toEqual({ token: 8 });
  expect(restored.terminal.added).toEqual({ token: 6 });
  const transferred = structuredClone(transferableProjection(rebuilt));
  expect(transferred.terminal.__proto__).toEqual({ token: 7 });
  expect(stateDigest(transferred)).toBe(stateDigest(rebuilt));
});

it('reads directory tokens from both small and wide records without expanding child objects', () => {
  for (const count of [2, 70]) {
    const record = Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), { i }]));
    const writer = new ArchiveWriter();
    writer.roots.push(writer.add(record));
    const reader = new ArchiveReader(writer.finish());
    const entries = reader.entries(reader.roots[0]!);
    expect(Object.fromEntries(entries.map(([key, token]) => [key, reader.get(token)]))).toEqual(record);
  }
});
