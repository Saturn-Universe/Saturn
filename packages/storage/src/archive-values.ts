import { createHash } from 'node:crypto';
import { packStrings, unpackStrings } from './archive-strings.js';
import { compressArchive, decodeVector, encodeVector, expandArchive } from './archive-vectors.js';

type Primitive = null | number | boolean;
type ColumnGroup = { keys: number[]; cols: number[] };
type VariableGroup = { lengths: number; data: number };
interface Directory {
  groups: (ColumnGroup | VariableGroup)[];
  ids: number;
  idSizes: number;
  textSizes: number;
  primitives: number;
  shapes: number;
  roots: number;
  sizes: number[];
}
type DecodedGroup =
  | { keys: string[]; columns: Uint32Array[]; load: (index: number) => Uint32Array; nullPrototype: boolean }
  | { offsets: Uint32Array; children: Uint32Array };
const magic = Buffer.from('SATPACK1');
const checksum = (bytes: Buffer) => createHash('sha256').update(bytes).digest();

// Tokens are integer indices tagged modulo three: string, scalar or container.
// Store one copy of each distinct container. Common object shapes share a column
// per key. Arrays and wide maps use variable-length rows.
export class ArchiveWriter {
  private readonly strings = new Map<string, number>();
  private readonly primitives = new Map<Primitive, number>();
  private readonly nodeShapes: number[] = [];
  private readonly shapes = new Map<string, number>();
  private readonly groups: { keys: number[]; rows: number[][]; seen: Map<string, number> }[] = [];
  readonly roots: number[] = [];

  constructor() {
    this.shape('array', []);
    this.shape('map', []);
  }

  private shape(key: string, keys: number[]) {
    let index = this.shapes.get(key);
    if (index === undefined) {
      index = this.groups.length;
      this.shapes.set(key, index);
      this.groups.push({ keys, rows: [], seen: new Map() });
    }
    return index;
  }

  private string(text: string) {
    const known = this.strings.get(text);
    if (known !== undefined) return known * 3;
    const index = this.strings.size;
    this.strings.set(text, index);
    return index * 3;
  }

  add(value: unknown): number {
    if (typeof value === 'string') return this.string(value);
    if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      const known = this.primitives.get(value);
      if (known !== undefined) return known;
      const token = this.primitives.size * 3 + 1;
      this.primitives.set(value, token);
      return token;
    }
    if (typeof value !== 'object') throw new Error('Expected a JSON value in archive');
    let shape: number;
    let children: number[];
    if (Array.isArray(value)) {
      shape = 0;
      children = Array.from(value, (child) => this.add(child ?? null));
    } else {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).filter((key) => record[key] !== undefined);
      if (keys.length > 32) {
        shape = 1;
        children = [];
        for (const key of keys) children.push(this.string(key), this.add(record[key]));
      } else {
        const names = keys.map((key) => this.string(key));
        shape = this.shape(names.join(','), names);
        children = keys.map((key) => this.add(record[key]));
      }
    }
    const group = this.groups[shape]!;
    const signature = children.join(',');
    const known = group.seen.get(signature);
    if (known !== undefined) return known;
    const token = this.nodeShapes.length * 3 + 2;
    group.seen.set(signature, token);
    group.rows.push(children);
    this.nodeShapes.push(shape);
    return token;
  }

  finish(): Buffer {
    const parts: Buffer[] = [];
    const append = (bytes: Buffer) => parts.push(bytes) - 1;
    const vector = (values: readonly number[], delta = false) => append(encodeVector(values, delta));
    const strings = packStrings(this.strings);
    const map = (token: number) => (token % 3 === 0 ? strings.remap[token / 3]! * 3 : token);
    const groups = this.groups.map(({ rows, keys }, i) => {
      if (i < 2) {
        const flat: number[] = [];
        for (const row of rows) for (const child of row) flat.push(map(child));
        return { lengths: vector(rows.map((row) => row.length)), data: vector(flat, true) };
      }
      return {
        keys: keys.map(map),
        cols: keys.map((_, col) =>
          vector(
            rows.map((row) => map(row[col]!)),
            true,
          ),
        ),
      };
    });
    const directory: Directory = {
      groups,
      ids: append(strings.ids),
      idSizes: vector(strings.idSizes),
      textSizes: vector(strings.textSizes),
      primitives: append(Buffer.from(JSON.stringify([...this.primitives.keys()]))),
      shapes: vector(this.nodeShapes),
      roots: vector(this.roots.map(map), true),
      sizes: parts.map((b) => b.length),
    };
    const header = Buffer.from(JSON.stringify(directory));
    const length = Buffer.alloc(4);
    length.writeUInt32LE(header.length);
    const structure = compressArchive(Buffer.concat([length, header, ...parts]), 15);
    const text = compressArchive(strings.text, 16);
    const sizes = Buffer.alloc(8);
    sizes.writeUInt32LE(structure.length);
    sizes.writeUInt32LE(text.length, 4);
    const data = Buffer.concat([magic, sizes, structure, text]);
    return Buffer.concat([data, checksum(data)]);
  }
}

export function verifyArchive(data: Buffer) {
  if (
    !data.subarray(0, 8).equals(magic) ||
    data.length < 48 ||
    !checksum(data.subarray(0, -32)).equals(data.subarray(-32))
  )
    throw new Error('Invalid Saturn archive digest');
}

// Only pass a standalone allocation privately owned by the caller.
export function releaseBlock(block: Buffer | Uint32Array) {
  if (block.byteLength >= 512 * 1024 && block.byteOffset === 0 && block.buffer instanceof ArrayBuffer)
    (block.buffer as ArrayBuffer & { transfer(length: number): ArrayBuffer }).transfer(0);
}

export function indexArchiveRows(locations: Uint32Array, groups: number) {
  // Pack the shape and its row into the original shape vector when
  // even the worst-case row fits. Wide layouts keep separate full-width
  // arrays. This affects only the reader, never the serialized archive.
  const counts = new Uint32Array(groups);
  const bits = 32 - Math.clz32(counts.length - 1);
  const wide = bits >= 32 || locations.length > 2 ** (32 - bits);

  const shapeMask = wide ? 0xffffffff : 2 ** bits - 1;
  const wideRows = wide ? new Uint32Array(locations.length) : undefined;
  for (let i = 0; i < locations.length; i++) {
    const shape = locations[i]!;
    if (shape >= counts.length) throw new Error('Invalid archive shape');
    const row = counts[shape]!;
    counts[shape] = row + 1;
    if (wideRows) wideRows[i] = row;
    else locations[i] = (row << bits) | shape;
  }
  return { shift: bits, shapeMask, wideRows };
}

export class ArchiveReader {
  private readonly stringCount: number;
  private readonly strings: (token: number) => string;
  private readonly primitives: Primitive[];
  private readonly locations: Uint32Array;
  private readonly shapeMask: number;
  private readonly shift: number;
  private readonly wideRows?: Uint32Array;
  private readonly groups: (DecodedGroup | undefined)[];
  private readonly decodeGroup: (shape: number) => DecodedGroup;
  private readonly decodeRoots: () => Uint32Array;
  private rootVector?: Uint32Array;

  get roots() {
    return (this.rootVector ??= this.decodeRoots());
  }

  private readonly blocks: (Buffer | Uint32Array)[];

  constructor(data: Buffer, ownership: 'borrow' | 'consume' = 'borrow') {
    verifyArchive(data);
    const structureSize = data.readUInt32LE(8);
    if (16 + structureSize + data.readUInt32LE(12) + 32 !== data.length)
      throw new Error('Invalid archive lengths');
    const structure = expandArchive(data.subarray(16, 16 + structureSize));
    const text = expandArchive(data.subarray(16 + structureSize, -32));
    if (ownership === 'consume') releaseBlock(data);
    this.blocks = [structure, text];
    let offset = 4 + structure.readUInt32LE(0);
    const directory = JSON.parse(structure.toString('utf8', 4, offset)) as Directory;
    const parts = directory.sizes.map((size) => {
      const part = structure.subarray(offset, offset + size);
      offset += size;
      return part;
    });
    if (offset !== structure.length) throw new Error('Invalid Saturn archive directory');
    const vector = (id: number, delta = false) => {
      const values = decodeVector(parts[id]!, delta);
      if (values.byteLength >= 512 * 1024) this.blocks.push(values);
      return values;
    };
    const idSizes = vector(directory.idSizes);
    const textSizes = vector(directory.textSizes);
    this.stringCount = idSizes.length + textSizes.length;
    this.strings = unpackStrings(parts[directory.ids]!, idSizes, text, textSizes);
    this.primitives = JSON.parse(parts[directory.primitives]!.toString());
    this.locations = vector(directory.shapes);
    // Indexed queries already have row tokens and need no table scan.
    this.decodeRoots = () => vector(directory.roots, true);
    // Most nested event and projection shapes are never read during startup.
    // Keep their original vectors packed until a query needs that shape.
    this.groups = new Array(directory.groups.length);
    this.decodeGroup = (shape) => {
      const group = directory.groups[shape]!;
      if ('keys' in group) {
        const keys = group.keys.map((key) => this.strings(key / 3));
        // A history page often needs only the actor and payload of an
        // event. Leave the other encoded vectors in the archive until used.
        const columns: Uint32Array[] = [];
        return {
          keys,
          // Use V8 shared shapes for repeated records, but never invoke the legacy prototype setter.
          nullPrototype: keys.includes('__proto__'),
          columns,
          load: (index) => (columns[index] = vector(group.cols[index]!, true)),
        };
      }
      const lengths = vector(group.lengths);
      const offsets = new Uint32Array(lengths.length + 1);
      for (let i = 0; i < lengths.length; i++) offsets[i + 1] = offsets[i]! + lengths[i]!;
      return { offsets, children: vector(group.data, true) };
    };
    const index = indexArchiveRows(this.locations, directory.groups.length);
    this.shift = index.shift;
    this.shapeMask = index.shapeMask;
    if (index.wideRows) {
      this.wideRows = index.wideRows;
      this.blocks.push(index.wideRows);
    }
  }

  private shape(node: number) {
    if (node >= this.locations.length) throw new Error('Invalid archive node');
    return (this.locations[node]! & this.shapeMask) >>> 0;
  }
  private row(node: number) {
    return this.wideRows ? this.wideRows[node]! : this.locations[node]! >>> this.shift;
  }

  // A one-shot bulk reader owns these large zlib allocations. Release
  // them before verification and compression overlap. Never detach a
  // pooled buffer or the caller's archive.
  dispose() {
    for (const block of this.blocks) releaseBlock(block);
  }

  private group(shape: number) {
    return (this.groups[shape] ??= this.decodeGroup(shape));
  }

  // Inspect dictionary keys without expanding the referenced subtrees.
  entries(token: number): [string, number][] {
    const node = Math.floor(token / 3);
    const shape = this.shape(node);
    if (token % 3 !== 2 || !shape) throw new Error('Expected archive dictionary');
    const group = this.group(shape);
    const row = this.row(node);
    if ('columns' in group)
      return group.keys.map((key, i) => [key, (group.columns[i] ?? group.load(i))[row]!]);
    const result: [string, number][] = [];
    for (let i = group.offsets[row]!; i < group.offsets[row + 1]!; i += 2)
      result.push([String(this.get(group.children[i]!)), group.children[i + 1]!]);
    return result;
  }

  // Canonical JSON cells have already round-tripped through JSON.stringify
  // at compaction. Keep arrays (event paths) and strings (zstd) in SQL.
  jsonObjectToken(token: number) {
    const node = Math.floor(token / 3);
    if (token % 3 !== 2 || this.shape(node) !== 0) return;
    const group = this.group(0);
    const row = this.row(node);
    if ('children' in group && group.offsets[row + 1] === group.offsets[row]! + 1) {
      const child = group.children[group.offsets[row]!]!;
      if (child % 3 === 2 && this.shape(Math.floor(child / 3))) return child;
    }
  }

  hasToken(token: number) {
    const index = Math.floor(token / 3);
    return token % 3 === 0
      ? index < this.stringCount
      : token % 3 === 1
        ? index < this.primitives.length
        : index < this.locations.length;
  }

  isText(token: number, nullable: boolean) {
    if (token % 3 === 0) return token / 3 < this.stringCount;
    return nullable && token % 3 === 1 && this.primitives[Math.floor(token / 3)] === null;
  }

  // Row columns can be indexed without decoding an event body.
  column(token: number, index: number): number {
    const node = Math.floor(token / 3);
    const group = this.group(this.shape(node));
    if (!('columns' in group)) throw new Error('Expected an archive row');
    return (group.columns[index] ?? group.load(index))[this.row(node)]!;
  }

  get(token: number): unknown {
    const index = Math.floor(token / 3);
    if (token % 3 === 0) return this.strings(index);
    if (token % 3 === 1) return this.primitives[index];
    const shape = this.shape(index);
    const group = this.group(shape);
    const row = this.row(index);
    if ('columns' in group) {
      const result: Record<string, unknown> = group.nullPrototype ? Object.create(null) : {};
      for (let i = 0; i < group.keys.length; i++)
        result[group.keys[i]!] = this.get((group.columns[i] ?? group.load(i))[row]!);
      return result;
    }
    const start = group.offsets[row]!;
    const end = group.offsets[row + 1]!;
    if (shape === 0) {
      const result: unknown[] = [];
      for (let i = start; i < end; i++) result.push(this.get(group.children[i]!));
      return result;
    }
    const result: Record<string, unknown> = Object.create(null);
    for (let i = start; i < end; i += 2)
      result[String(this.get(group.children[i]!))] = this.get(group.children[i + 1]!);
    return result;
  }
}
