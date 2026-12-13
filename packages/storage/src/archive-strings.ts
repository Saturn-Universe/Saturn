import { appendUnsigned, readUnsigned } from './archive-vectors.js';

// UUIDs and hashes are also embedded in log lines, tool arguments and composite IDs.
// 0xfe and 0xff never occur in valid UTF-8. Preserve unpaired UTF-16 surrogates verbatim.
const identifiers =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?<![0-9a-fA-F])[0-9a-f]{64}(?![0-9a-fA-F])/g;

export function packStrings(values: ReadonlyMap<string, number>) {
  const ids = new Map<string, number>();
  const rawIds: Buffer[] = [];
  const texts: { bytes: Buffer; original: number }[] = [];
  const remap = new Uint32Array(values.size);
  for (const [text, original] of values) {
    if (/[\uD800-\uDFFF]/u.test(text)) {
      texts.push({ bytes: Buffer.concat([Buffer.from([254]), Buffer.from(text, 'utf16le')]), original });
      continue;
    }
    const chunks: Buffer[] = [];
    let start = 0;
    for (const match of text.matchAll(identifiers)) {
      const value = match[0];
      let id = ids.get(value);
      if (id === undefined) {
        id = ids.size;
        ids.set(value, id);
        rawIds.push(Buffer.from(value.replaceAll('-', ''), 'hex'));
      }
      if (value === text) {
        remap[original] = id;
        start = -1;
        break;
      }
      const reference = [255];
      appendUnsigned(reference, id);
      chunks.push(Buffer.from(text.slice(start, match.index)), Buffer.from(reference));
      start = match.index + value.length;
    }
    if (start < 0) continue;
    const tail = Buffer.from(text.slice(start));
    texts.push({ bytes: chunks.length ? Buffer.concat([...chunks, tail]) : tail, original });
  }
  texts.sort((a, b) => Buffer.compare(a.bytes, b.bytes));
  texts.forEach(({ original }, i) => {
    remap[original] = ids.size + i;
  });
  return {
    remap,
    ids: Buffer.concat(rawIds),
    idSizes: rawIds.map((b) => b.length),
    text: Buffer.concat(texts.map((t) => t.bytes)),
    textSizes: texts.map((t) => t.bytes.length),
  };
}

export function unpackStrings(ids: Buffer, idSizes: Uint32Array, text: Buffer, textSizes: Uint32Array) {
  // Keep text as UTF-8 slices. Most historical strings are never requested by
  // a session page, so materialize them only when their token is visited.
  function offsets(sizes: Uint32Array, total: number) {
    let next = 0;
    for (let i = 0; i < sizes.length; i++) {
      const length = sizes[i]!;
      if (sizes === idSizes && length !== 16 && length !== 32) throw new Error('Invalid identifier width');
      sizes[i] = next;
      next += length;
    }
    if (next !== total) throw new Error('Invalid string block');
  }
  offsets(idSizes, ids.length);
  offsets(textSizes, text.length);
  // IDs are frequently reused across adjacent rows but most are never needed
  // again. Tag each slot so collisions only evict, never alias, another token.
  const slots = Math.min(32768, idSizes.length + textSizes.length);
  const keys = new Uint32Array(slots);
  const values = new Array<string>(slots);
  function remember(token: number, text: string) {
    if (text.length < 256) {
      const slot = token % slots;
      keys[slot] = token + 1;
      values[slot] = text;
    }
    return text;
  }
  function id(index: number) {
    if (index >= idSizes.length) throw new Error('Invalid embedded identifier');
    const start = idSizes[index]!;
    const s = ids.toString('hex', start, idSizes[index + 1] ?? ids.length);
    return s.length === 64
      ? s
      : [s.slice(0, 8), s.slice(8, 12), s.slice(12, 16), s.slice(16, 20), s.slice(20)].join('-');
  }
  return function lookup(token: number): string {
    const slot = token % slots;
    if (keys[slot] === token + 1) return values[slot]!;
    if (token < idSizes.length) return remember(token, id(token));
    const i = token - idSizes.length;
    if (i >= textSizes.length) throw new Error('Invalid string index');
    const bytes = text.subarray(textSizes[i]!, textSizes[i + 1] ?? text.length);
    if (bytes[0] === 254) return remember(token, bytes.toString('utf16le', 1));
    let start = 0;
    let result = '';
    for (let next = bytes.indexOf(255); next !== -1; next = bytes.indexOf(255, start)) {
      const cursor = { at: next + 1 };
      const index = readUnsigned(bytes, cursor);
      if (index >= idSizes.length) throw new Error('Invalid embedded identifier');
      result += bytes.toString('utf8', start, next) + lookup(index);
      start = cursor.at;
    }
    const value = result + bytes.toString('utf8', start);
    return remember(token, value);
  };
}
