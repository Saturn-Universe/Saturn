import { checkpointText } from './checkpoint-text.js';
import { compressStoredJson, decompressStoredJson } from './stored-json.js';
import {
  deferredChanges,
  copyProjectionCollection,
  type ProjectionState,
} from '@saturn-universe/projections';

// Each frame contains complete JSON records. Large histories never need a single
// JavaScript string for the entire projection. The string dictionary spans frames.
const magic = Buffer.from('SATCKP1\n');
const frameBytes = 1024 * 1024;
const internLength = 128;

export function isFramedCheckpoint(bytes: Buffer): boolean {
  return bytes.subarray(0, magic.length).equals(magic);
}

export function encodeCheckpointFrames(state: ProjectionState) {
  const strings = new Map<string, number>();
  const frames: Buffer[] = [magic];
  let records: string[] = [];
  let frameSize = 0;
  let bytes = 0;
  function flush() {
    if (!records.length) return;
    const compressed = compressStoredJson(Buffer.from(records.join('\n')));
    const size = Buffer.allocUnsafe(4);
    size.writeUInt32LE(compressed.length);
    frames.push(size, compressed);
    records = [];
    frameSize = 0;
  }
  function encodeString(_key: string, value: unknown) {
    if (typeof value !== 'string') return value;
    if (value.length < internLength) return value.startsWith('\0') ? '\0!' + value : value;
    const known = strings.get(value);
    if (known !== undefined) return '\0@' + known;
    strings.set(value, strings.size);
    return '\0=' + value;
  }
  function append(record: unknown[]) {
    const text = JSON.stringify(record, encodeString);
    const length = Buffer.byteLength(text) + 1;
    if (frameSize + length > frameBytes) flush();
    records.push(text);
    frameSize += length;
    bytes += length;
  }
  for (const [group, value] of Object.entries(state)) {
    if (group === 'through') append([group, value]);
    else {
      append([group]);
      for (const key of Object.keys(value)) append([group, key, value[key]]);
    }
  }
  flush();
  return { compressed: Buffer.concat(frames), bytes };
}

export function decodeCheckpointFrames(bytes: Buffer): { state: unknown; bytes: number } {
  const strings: string[] = [];
  const state: Record<string, unknown> = Object.create(null);
  let decodedBytes = 0;
  let expand: ((value: string) => string) | undefined;
  function decodeString(_key: string, value: unknown) {
    if (typeof value !== 'string') return value;
    if (!value.startsWith('\0')) return value;
    if (value.startsWith('\0!')) return value.slice(2);
    if (value.startsWith('\0=')) {
      const text = expand ? expand(value.slice(2)) : value.slice(2);
      strings.push(text);
      return text;
    }
    const index = Number(value.slice(2));
    if (value !== '\0@' + index || !Number.isSafeInteger(index) || index < 0 || index >= strings.length)
      throw new Error('Invalid checkpoint string reference');
    return strings[index]!;
  }
  let group: string | undefined;
  let collection: Record<string, unknown> | undefined;
  for (let pos = magic.length; pos < bytes.length; ) {
    const size = bytes.readUInt32LE(pos);
    pos += 4;
    if (!size || size > bytes.length - pos) throw new Error('Invalid checkpoint frame length');
    const frame = decompressStoredJson(bytes.subarray(pos, pos + size));
    pos += size;
    decodedBytes += frame.length + 1;
    const decoded = checkpointText(frame, true);
    expand = decoded.expand;
    for (const line of decoded.json.split('\n')) {
      const record: unknown = JSON.parse(line, decodeString);
      if (!Array.isArray(record) || typeof record[0] !== 'string')
        throw new Error('Invalid checkpoint record');
      const [name, key, value] = record;
      if (
        record.length === 3 &&
        name === group &&
        collection &&
        typeof key === 'string' &&
        !Object.hasOwn(collection, key)
      ) {
        collection[key] = value;
      } else if (!Object.hasOwn(state, name) && record.length === 1 && name !== 'through') {
        group = name;
        collection = Object.create(null) as Record<string, unknown>;
        state[name] = collection;
      } else if (record.length === 2 && name === 'through' && !Object.hasOwn(state, name)) {
        state[name] = key;
      } else throw new Error('Invalid checkpoint collection');
    }
  }
  return { state, bytes: decodedBytes };
}

const deltaMagic = Buffer.from('SATDEL1\n');
export function isCheckpointDelta(bytes: Buffer) {
  return bytes.subarray(0, deltaMagic.length).equals(deltaMagic);
}

export function checkpointDelta(state: ProjectionState, base: ProjectionState, hash: string) {
  return encodeDelta(collectDelta(state, base), hash);
}

// Keep shared archive getters cold. Only changed rows cross the worker boundary.
export function collectDelta(state: ProjectionState, base: ProjectionState) {
  const changes: Record<string, unknown> = { through: state.through };
  for (const name of Object.keys(state) as (keyof ProjectionState)[]) {
    if (name === 'through' || state[name] === base[name]) continue;
    const previous = base[name] as Record<string, unknown>;
    const current = state[name] as Record<string, unknown>;
    const patch = deferredChanges(previous, current);
    if (patch) {
      changes[name] = patch;
      continue;
    }
    const group: Record<string, unknown[]> = Object.create(null);
    for (const key of Object.keys(current)) {
      if (!Object.hasOwn(previous, key) || current[key] !== previous[key]) group[key] = [current[key]];
    }
    for (const key of Object.keys(previous)) if (!Object.hasOwn(current, key)) group[key] = [];
    changes[name] = group;
  }
  return changes;
}

export function encodeDelta(changes: Record<string, unknown>, hash: string) {
  const encoded = encodeCheckpointFrames(changes as unknown as ProjectionState);
  return {
    compressed: Buffer.concat([deltaMagic, Buffer.from(hash, 'hex'), encoded.compressed]),
    bytes: encoded.bytes,
  };
}

export function checkpointDeltaBase(bytes: Buffer) {
  return bytes.toString('hex', deltaMagic.length, deltaMagic.length + 32);
}

export function applyCheckpointDelta(bytes: Buffer, base: ProjectionState, hash: string) {
  if (checkpointDeltaBase(bytes) !== hash) throw new Error('Checkpoint delta base mismatch');
  const decoded = decodeCheckpointFrames(bytes.subarray(deltaMagic.length + 32));
  const patch = decoded.state as Record<string, unknown>;
  const result: Record<string, unknown> = { ...base, through: patch.through };
  for (const [name, group] of Object.entries(patch)) {
    if (name === 'through') continue;
    if (!Object.hasOwn(base, name) || !group || typeof group !== 'object')
      throw new Error('Invalid checkpoint delta');
    const entries = copyProjectionCollection(result[name] as Record<string, unknown>);
    for (const [key, replacement] of Object.entries(group)) {
      if (!Array.isArray(replacement) || replacement.length > 1)
        throw new Error('Invalid checkpoint replacement');
      if (replacement.length)
        Object.defineProperty(entries, key, {
          value: replacement[0],
          writable: true,
          enumerable: true,
          configurable: true,
        });
      else delete entries[key];
    }
    result[name] = entries;
  }
  return { state: result, bytes: decoded.bytes };
}
