// A single non-Latin character can widen a whole JSON record in V8. Extract
// large string values before decoding the structural JSON. Matching blocks
// share immutable strings only within this batch; no cache survives recovery.
const blockSize = 4096;
const minimum = 4 * blockSize;
const marker = '\\u0001';
const dictionaryPrefix = '\\u0000=';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function hasLargeLiteral(bytes: Buffer) {
  // A plain literal of at least two strides contains a full quote-free stride.
  for (let i = 0; i + minimum / 2 <= bytes.length; i += minimum / 2) {
    if (!bytes.subarray(i, i + minimum / 2).includes(34)) return true;
  }
  return false;
}

type Block = { bytes: Buffer; text: string };
function blockText(bytes: Buffer, cache: Map<number, Block>) {
  let text = '';
  for (let at = 0; at < bytes.length; ) {
    let end = Math.min(at + blockSize, bytes.length);
    // Never split a UTF-8 code point. The fatal decoder validates the rest.
    while (end < bytes.length && (bytes[end]! & 192) === 128 && end > at) end--;
    if (end === at) throw new Error('Invalid checkpoint text');
    // A JSON escape consumes up to six bytes. Move the cut before any
    // partial escape, accounting for escaped backslashes at the cut.
    if (end < bytes.length) {
      const slash = bytes.subarray(Math.max(at, end - 5), end).indexOf(92);
      if (slash >= 0) {
        end = Math.max(at, end - 5) + slash;
        let run = end;
        while (run > at && bytes[run - 1] === 92) run--;
        end -= (end - run) % 2;
      }
    }
    if (end <= at) throw new Error('Invalid checkpoint escape');
    const block = bytes.subarray(at, end);
    const slot = block.length >= 4 ? (block.readUInt32LE(0) + block.length) % 257 : 0;
    let entry = cache.get(slot);
    if (!entry || !entry.bytes.equals(block)) {
      const value = utf8.decode(block);
      const decoded: string = block.includes(92) ? JSON.parse('"' + value + '"') : value;
      if (decoded === value && /[\x00-\x1f]/.test(value))
        throw new Error('Unescaped checkpoint control character');
      entry = { bytes: block, text: decoded };
      cache.set(slot, entry);
    }
    text += entry.text;
    at = end;
  }
  return text;
}

export function checkpointText(bytes: Buffer, framed: boolean) {
  const plain = () => ({ json: utf8.decode(bytes), expand: undefined });
  // U+0001 has only one legal spelling in JSON. Never reinterpret user text.
  if (bytes.length < minimum || !hasLargeLiteral(bytes) || bytes.includes(marker)) return plain();
  const cache = new Map<number, Block>();
  const values: string[] = [];
  const parts: Buffer[] = [];
  let from = 0;
  let start = -1;
  for (let q = bytes.indexOf(34); q !== -1; q = bytes.indexOf(34, q + 1)) {
    if (start < 0) {
      start = q + 1;
      continue;
    }
    let back = q;
    while (back > start && bytes[back - 1] === 92) back--;
    if ((q - back) % 2) continue;
    const begin = start;
    start = -1;
    if (q - begin < minimum) continue;
    // Never substitute an object key, even in whitespace-padded legacy JSON.
    let next = q + 1;
    while (next < bytes.length && bytes[next]! <= 32) next++;
    if (bytes[next] === 58) continue;
    const content =
      framed && bytes.toString('latin1', begin, begin + dictionaryPrefix.length) === dictionaryPrefix
        ? begin + dictionaryPrefix.length
        : begin;
    const literal = bytes.subarray(content, q);
    if (framed && content === begin) continue;
    parts.push(bytes.subarray(from, content), Buffer.from(marker + values.length));
    values.push(blockText(literal, cache));
    from = q;
  }
  if (!values.length) return plain();
  parts.push(bytes.subarray(from));
  return {
    json: utf8.decode(Buffer.concat(parts)),
    expand: (value: string) => (value.startsWith('\x01') ? values[Number(value.slice(1))]! : value),
  };
}
