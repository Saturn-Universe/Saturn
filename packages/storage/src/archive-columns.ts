import { projectionColumns } from './projection-payload.js';
import { decodeProjectionPayload } from './stored-json.js';
import type { ArchiveReader } from './archive-values.js';
import type { Database, SqlValue } from './driver.js';

// Only the private index stores references. The original archive, live
// event rows, backup, export and write-through overlay remain self-contained.
const prefix = '"saturn-cell:';
export const projectedFields = (table: string) => projectionColumns.find(([t]) => t === table)?.[2];
type Decode = (value: unknown) => SqlValue;
export const columnArchives = new WeakSet<Database>();

// All fields used for filtering, ordering, scope checks, unique keys and
// foreign keys stay native. SQLite only evaluates the other expressions
// for columns the caller actually selects.
export const indirectEventFields = new Set([
  'recorded_at',
  'causation_id',
  'command_hash',
  'actor_json',
  'traceparent',
  'links_json',
]);

export function bindArchiveColumns(db: Database, reader: () => ArchiveReader, unpack: Decode) {
  columnArchives.add(db);
  const expand = (value: string | null) =>
    value?.startsWith(prefix)
      ? (unpack(reader().get(Number(value.slice(prefix.length, -1)))) as string)
      : value;
  db.function('saturn_expand_cell', { deterministic: true }, expand);
  db.function(
    'saturn_decode_projection',
    { deterministic: true },
    (value: string | null, parent: string | null) => decodeProjectionPayload(expand(value), parent),
  );
  db.function('saturn_event_field', { deterministic: true }, (id: string) =>
    unpack(reader().get(Number(id))),
  );
  db.function('saturn_column', { deterministic: true }, (token: number, index: number) => {
    const source = reader();
    const value = unpack(source.get(source.column(token, index)));
    // JS numbers from a SQLite scalar function otherwise have REAL affinity.
    return typeof value === 'number' ? BigInt(value) : value;
  });
}

export function installColumnViews(db: Database, causes: string[], cutoff: bigint) {
  const sql = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='events_decoded'").get()!.sql);
  const pending = new Set(indirectEventFields);
  const view = sql.replace(/e\.([a-z_]+)/g, (text: string, field: string) => {
    if (!pending.delete(field)) return text;
    return (
      'CASE WHEN e.position<=' +
      cutoff +
      ' THEN saturn_event_field(' +
      text +
      ') ELSE ' +
      text +
      ' END AS ' +
      field
    );
  });
  if (pending.size) throw new Error('Unsupported event view');
  db.exec('DROP VIEW events_decoded;' + view);
  // The first archive field is the physical rowid. A negative kind is
  // reserved for immutable rows. New and rebuilt facts use ordinary codes.
  const fields = causes.map((field, i) =>
    field === 'position' || field === 'run_id'
      ? field
      : 'CASE WHEN event_kind<0 THEN saturn_column(-event_kind,' +
        (i + 1) +
        ') ELSE ' +
        field +
        ' END AS ' +
        field,
  );
  db.exec('CREATE VIEW archive_causes AS SELECT ' + fields.join(',') + ' FROM causal_facts');
}

export function eventReference(reader: ArchiveReader, field: string, token: number, unpack: Decode) {
  if (field === 'actor_json' || field === 'links_json') {
    const text = unpack(reader.get(token));
    if (typeof text !== 'string') throw new Error('Invalid archived JSON');
    JSON.parse(text);
  } else if (!reader.isText(token, field !== 'command_hash' && field !== 'recorded_at')) {
    throw new Error('Invalid archived event field');
  }
  return String(token);
}

// Only canonical objects can be replaced. Arrays locate event payloads
// and compressed or noncanonical strings retain their normal SQL codecs.
export function projectionCell(reader: ArchiveReader, token: number, unpack: Decode) {
  return reader.jsonObjectToken(token) !== undefined ? prefix + token + '"' : unpack(reader.get(token));
}

export function indexCauses(
  db: Database,
  source: ArchiveReader,
  range: { start: number; count: number; columns: string[] },
  unpack: Decode,
) {
  const fields = range.columns;
  if (fields.slice(0, 4).join(',') !== 'archive_rowid,position,event_kind,run_id')
    throw new Error('Unsupported causal layout');
  const prefix = 'INSERT INTO causal_facts(position,event_kind,run_id) VALUES ';
  const insert = db.prepare(prefix + '(?,?,?)');
  const batch = db.prepare(prefix + Array(32).fill('(?,?,?)').join(','));
  const values: SqlValue[] = [];
  for (let i = range.start; i < range.start + range.count; i++) {
    const token = source.roots[i]!;
    const position = source.column(token, 1);
    const kind = source.get(source.column(token, 2));
    if (source.column(token, 0) !== position || !Number.isSafeInteger(kind) || (kind as number) < 0)
      throw new Error('Invalid archived cause');
    for (let j = 4; j < fields.length; j++)
      if (!source.isText(source.column(token, j), true)) throw new Error('Invalid archived causal field');
    values.push(unpack(source.get(position)), -token, unpack(source.get(source.column(token, 3))));
    if (values.length === 96) {
      batch.run(...values);
      values.length = 0;
    }
  }
  for (let i = 0; i < values.length; i += 3) insert.run(...values.slice(i, i + 3));
}
