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

export function unpackStrings(ids: Buffer, idSizes: number[], text: Buffer, textSizes: number[]) {
  const values: string[] = [];
  let offset = 0;
  for (const size of idSizes) {
    if (size !== 16 && size !== 32) throw new Error('Invalid identifier width');
    const s = ids.toString('hex', offset, offset + size);
    offset += size;
    values.push(
      size === 32
        ? s
        : [s.slice(0, 8), s.slice(8, 12), s.slice(12, 16), s.slice(16, 20), s.slice(20)].join('-'),
    );
  }
  if (offset !== ids.length) throw new Error('Invalid identifier block');
  offset = 0;
  for (const size of textSizes) {
    const bytes = text.subarray(offset, offset + size);
    offset += size;
    if (bytes[0] === 254) {
      values.push(bytes.toString('utf16le', 1));
      continue;
    }
    let start = 0;
    let result = '';
    for (let next = bytes.indexOf(255); next !== -1; next = bytes.indexOf(255, start)) {
      const cursor = { at: next + 1 };
      const index = readUnsigned(bytes, cursor);
      if (index >= idSizes.length) throw new Error('Invalid embedded identifier');
      result += bytes.toString('utf8', start, next) + values[index];
      start = cursor.at;
    }
    values.push(result + bytes.toString('utf8', start));
  }
  if (offset !== text.length) throw new Error('Invalid string block');
  return values;
}
