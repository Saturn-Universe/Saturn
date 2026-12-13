import type { ProjectionState } from '@saturn-universe/projections';
import { coreProjectionName, coreProjectionVersion } from '@saturn-universe/projections';
import { ArchiveReader, ArchiveWriter } from './archive-values.js';
import { archiveContexts, archivedCheckpoint } from './archive-context.js';
import { databaseHead, replayTail } from './event-log.js';
import { initializeDatabaseSchema, supportsSessionPreview } from './database-schema.js';
import { readCheckpoint } from './projection-checkpoint.js';
import { previewRows } from './archive-preview.js';
import { stateDigest } from './state-digest.js';
import { decodeEventPayload } from './stored-json.js';
import type { Database, SqlValue } from './driver.js';

export const quoteIdentifier = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const excluded = new Set(['blobs', 'checkpoints', 'schema_migrations']);
interface TableRange {
  start: number;
  count: number;
  columns: string[];
  rowKey: string;
}
interface ArchiveDirectory {
  tables: Record<string, TableRange>;
  stateRoot: number;
  generation: number;
  stateHash: string;
}

export function tableLayout(db: Database) {
  return db
    .prepare(
      "SELECT name,wr FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => {
      const name = String(row.name);
      const columns = db.prepare('PRAGMA table_info(' + quoteIdentifier(name) + ')').all();
      const primary = columns.filter((col) => col.pk);
      if (row.wr && primary.length !== 1) throw new Error('Unsupported compound archive row key');
      return {
        name,
        columns: columns.map((col) => String(col.name)),
        rowKey: row.wr ? String(primary[0]!.name) : 'rowid',
      };
    });
}

function packCell(value: unknown, column: string): unknown {
  if (typeof value === 'bigint')
    return Number.isSafeInteger(Number(value)) ? Number(value) : { integer: String(value) };
  if (Buffer.isBuffer(value)) return { binary: value.toString('hex') };
  if (typeof value === 'string' && column.endsWith('_json')) {
    const parsed: unknown = JSON.parse(value);
    if (JSON.stringify(parsed) === value) return [parsed];
  }
  return value;
}

export function unpackCell(value: unknown): SqlValue {
  if (Array.isArray(value)) return JSON.stringify(value[0]);
  if (value && typeof value === 'object') {
    if ('integer' in value) return BigInt(String(value.integer));
    if ('binary' in value) return Buffer.from(String(value.binary), 'hex');
    throw new Error('Invalid archived SQL column');
  }
  return value as SqlValue;
}

// Call inside one consistent SQLite read transaction. Source rows and their
// physical rowids stay in lockstep with the event head and recovery checkpoint.
export function captureHistory(db: Database) {
  if (!supportsSessionPreview(db)) throw new Error('Unsupported schema for history compaction');
  const generation = Number(
    db.prepare('SELECT active_generation FROM projection_meta WHERE singleton=1').get()!.active_generation,
  );
  const head = databaseHead(db);
  const { state: saved } = readCheckpoint(db, generation, head);
  const state = replayTail(db, saved, head);
  const writer = new ArchiveWriter();
  const tables: Record<string, TableRange> = Object.create(null);
  for (const { name, columns, rowKey } of tableLayout(db)) {
    if (excluded.has(name)) continue;
    const events = name === 'events';
    const source = quoteIdentifier(events ? 'events_decoded' : name);
    const key = events ? 'position' : rowKey;
    const fields = rowKey === 'rowid' ? ['archive_rowid', ...columns] : columns;
    const rows = db
      .prepare(
        'SELECT ' +
          (rowKey === 'rowid' ? key + ' AS archive_rowid,' : '') +
          '* FROM ' +
          source +
          ' ORDER BY ' +
          key,
      )
      .safeIntegers();
    const start = writer.roots.length;
    for (const row of rows.iterate()) {
      const record: Record<string, unknown> = Object.create(null);
      for (const col of fields)
        record[col] =
          events && col === 'payload_json' ? JSON.parse(String(row[col])) : packCell(row[col], col);
      writer.roots.push(writer.add(record));
    }
    tables[name] = { start, count: writer.roots.length - start, columns: fields, rowKey };
  }
  const stateRoot = writer.roots.length;
  writer.roots.push(writer.add(state));
  const directory: ArchiveDirectory = { tables, stateRoot, generation, stateHash: stateDigest(state) };
  writer.roots.push(writer.add(directory));
  const preview = previewRows(db, state, generation, Object.keys(state.sessions));
  return {
    encode: () => writer.finish(),
    head,
    preview,
    stateHash: directory.stateHash,
    rootUris: Object.values(state.workspaces).map((workspace) => workspace.rootUri),
  };
}

export interface OverlayRow {
  key: string | bigint;
  values: SqlValue[] | null;
}
export type ChangesByTable = Map<string, Map<string | bigint, OverlayRow>>;
const packedPayloadPrefix = '"saturn-packed:';

export function restoreHistory(
  db: Database,
  bytes: Buffer,
  changes: ChangesByTable,
  image?: 'loaded' | (() => void),
) {
  const reader = new ArchiveReader(bytes);
  const directory = reader.get(reader.roots.at(-1)!) as ArchiveDirectory;
  const base = reader.get(reader.roots[directory.stateRoot]!) as ProjectionState;
  archiveContexts.set(db, { base, stateHash: directory.stateHash });
  db.function('saturn_decode_event', { deterministic: true }, (text: string, blob: Buffer | null) =>
    text.startsWith(packedPayloadPrefix)
      ? JSON.stringify(reader.get(Number(text.slice(packedPayloadPrefix.length, -1))))
      : decodeEventPayload(text, blob),
  );
  if (!image) return restoreTables(db, reader, directory, base, changes);
  const layout = image === 'loaded' ? tableLayout(db) : restoreTables(db, reader, directory, base, new Map());
  if (typeof image === 'function') image();
  // Overlay values are full replacements. Remove old rows first so swaps of
  // unique keys never collide with a base row waiting to be replaced.
  for (const { name, columns, rowKey } of layout) {
    const rows = changes.get(name);
    if (!rows?.size || name === 'schema_migrations') continue;
    const table = quoteIdentifier(name);
    if (name !== 'events') {
      const drop = db.prepare('DELETE FROM ' + table + ' WHERE ' + quoteIdentifier(rowKey) + '=?');
      for (const key of rows.keys()) drop.run(typeof key === 'string' ? Buffer.from(key, 'hex') : key);
    }
    const fields = rowKey === 'rowid' ? ['rowid', ...columns] : columns;
    const insert = db.prepare(
      'INSERT INTO ' +
        table +
        '(' +
        fields.map(quoteIdentifier).join(',') +
        ') VALUES (' +
        fields.map(() => '?').join(',') +
        ')',
    );
    for (const row of rows.values()) if (row.values) insert.run(...row.values);
  }
  return layout;
}

function restoreTables(
  db: Database,
  reader: ArchiveReader,
  directory: ArchiveDirectory,
  base: ProjectionState,
  changes: ChangesByTable,
) {
  initializeDatabaseSchema(db, () => {
    throw new Error('Expected an empty archive query database');
  });
  const indexes = db
    .prepare("SELECT name,sql FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL")
    .all();
  for (const index of indexes) db.exec('DROP INDEX ' + quoteIdentifier(String(index.name)));
  const changesToCheckpoints = changes.get('checkpoints');
  const layout = tableLayout(db);
  const supportedTables = new Set(layout.map((table) => table.name));
  if (Object.keys(directory.tables).some((name) => !supportedTables.has(name)))
    throw new Error('Unsupported archived table');
  for (const { name, columns, rowKey } of layout) {
    if (name === 'schema_migrations' || name === 'checkpoints') continue;
    const range = directory.tables[name];
    const sqlColumns = rowKey === 'rowid' ? ['rowid', ...columns] : columns;
    const insert = db.prepare(
      'INSERT INTO ' +
        quoteIdentifier(name) +
        '(' +
        sqlColumns.map(quoteIdentifier).join(',') +
        ') VALUES (' +
        sqlColumns.map(() => '?').join(',') +
        ')',
    );
    const overlay = changes.get(name);
    if (range) {
      const fields = rowKey === 'rowid' ? ['archive_rowid', ...columns] : columns;
      if (JSON.stringify(range.columns) !== JSON.stringify(fields) || range.rowKey !== rowKey)
        throw new Error('Invalid archived table layout');
      const keyIndex = rowKey === 'rowid' ? 0 : fields.indexOf(rowKey);
      const values: SqlValue[] = [];
      for (let i = range.start; i < range.start + range.count; i++) {
        const token = reader.roots[i]!;
        if (overlay?.size) {
          const key = unpackCell(reader.get(reader.column(token, keyIndex)));
          if (overlay.has(Buffer.isBuffer(key) ? key.toString('hex') : BigInt(String(key)))) continue;
        }
        for (let j = 0; j < fields.length; j++) {
          const cell = reader.column(token, j);
          values[j] =
            name === 'events' && fields[j] === 'payload_json'
              ? packedPayloadPrefix + cell + '"'
              : unpackCell(reader.get(cell));
        }
        insert.run(...values);
      }
    } else if (name !== 'blobs') throw new Error('Missing archived table: ' + name);
    for (const row of overlay?.values() ?? []) if (row.values) insert.run(...row.values);
  }
  // The seed has a stable rowid so an overlay replacement can supersede it.
  if (!changesToCheckpoints?.has(1n)) {
    db.prepare(
      'INSERT INTO checkpoints(rowid,generation,projection_name,scope_key,projection_version,through_position,through_stream_seq,snapshot_json,snapshot_hash) VALUES(1,?,?,?,?,?,0,?,?)',
    ).run(
      directory.generation,
      coreProjectionName,
      'global',
      coreProjectionVersion,
      BigInt(base.through),
      archivedCheckpoint,
      directory.stateHash,
    );
  }
  for (const row of changesToCheckpoints?.values() ?? []) {
    if (row.values)
      db.prepare(
        'INSERT INTO checkpoints(rowid,generation,projection_name,scope_key,projection_version,through_position,through_stream_seq,snapshot_json,snapshot_hash) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(...row.values);
  }
  // Older source generations may have had a checkpoint behind the event head.
  if (!changes.has('projection_generations'))
    db.prepare('UPDATE projection_generations SET digest=? WHERE generation=?').run(
      directory.stateHash,
      directory.generation,
    );
  for (const index of indexes) db.exec(String(index.sql));
  return layout;
}
