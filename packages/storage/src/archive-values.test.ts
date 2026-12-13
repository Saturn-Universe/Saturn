import { expect, it } from 'vitest';
import { ArchiveReader, ArchiveWriter } from './archive-values.js';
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
