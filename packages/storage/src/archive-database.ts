import { readQueryImage, writeQueryImage } from './archive-image-cache.js';
import { previewSchema } from './archive-preview.js';
import { existsSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { Sqlite, type Database, type SqlValue } from './driver.js';
import { quoteIdentifier, restoreHistory, tableLayout, type ChangesByTable } from './history-archive.js';

const connections = new WeakMap<
  Database,
  { filename: string; readonly: boolean; key?: Buffer | undefined; loaded?: boolean; pending?: Promise<void> }
>();
export const packedSchema = `
  CREATE TABLE saturn_archive (id INTEGER PRIMARY KEY CHECK(id=1), data BLOB NOT NULL);
  CREATE TABLE saturn_overlay (
    table_name TEXT NOT NULL, row_key ANY NOT NULL, row_data BLOB,
    PRIMARY KEY(table_name,row_key)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE saturn_retired_objects (seq INTEGER PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL);
  CREATE TABLE saturn_archive_status (
    id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL,head INTEGER NOT NULL,roots TEXT NOT NULL,generation INTEGER NOT NULL
  );
  ${previewSchema}
`;
export function isPackedFile(db: Database) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='saturn_archive'").get();
}
export function isArchiveConnection(db: Database) {
  return connections.has(db);
}

export function pendingQueryImage(db: Database) {
  return connections.get(db)?.pending;
}

export function usedQueryImage(db: Database) {
  return connections.get(db)?.loaded === true;
}

export function connectHistory(filename: string, readonly = false, cacheMinBytes?: number): Database {
  if (!existsSync(filename) && !readonly) return new Sqlite(filename);
  const disk = new Sqlite(filename, { readonly, fileMustExist: true });
  if (!isPackedFile(disk)) return disk;
  let key: Buffer | undefined;
  try {
    if (cacheMinBytes !== undefined && !readonly) {
      const row = disk
        .prepare('SELECT substr(data,-32) AS digest FROM saturn_archive WHERE id=1 AND length(data)>=?')
        .get(cacheMinBytes);
      if (Buffer.isBuffer(row?.digest)) key = row.digest;
    }
  } finally {
    disk.close();
  }
  const cached = key && readQueryImage(filename, key);
  const db = cached ?? new Sqlite(':memory:');
  try {
    db.prepare('ATTACH DATABASE ? AS durable').run(filename);
    connections.set(db, { filename, readonly, key, loaded: !!cached });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Hold one SQLite transaction across base selection and overlay hydration.
// The in-memory SQL tables preserve native constraints and indexed query plans.
// TEMP triggers commit the latest dirty rows to the single attached durable DB.
export function hydrateArchive(db: Database, source = db): void {
  const connection = connections.get(db);
  if (!connection) return;
  const prefix = source === db ? 'durable.' : '';
  const bytes = source.prepare('SELECT data FROM ' + prefix + 'saturn_archive WHERE id=1').get()?.data;
  if (!Buffer.isBuffer(bytes)) throw new Error('Missing Saturn history archive');
  const changes: ChangesByTable = new Map();
  for (const row of source
    .prepare('SELECT table_name,row_key,row_data FROM ' + prefix + 'saturn_overlay')
    .safeIntegers()
    .iterate()) {
    const table = String(row.table_name);
    let group = changes.get(table);
    if (!group) {
      group = new Map();
      changes.set(table, group);
    }
    const key = Buffer.isBuffer(row.row_key) ? row.row_key.toString('hex') : BigInt(String(row.row_key));
    group.set(key, {
      key,
      values: Buffer.isBuffer(row.row_data) ? (deserialize(row.row_data) as SqlValue[]) : null,
    });
  }
  // Re-check inside the transaction: a compactor can replace the base after connect.
  const digest = bytes.subarray(-32);
  if (connection.loaded && !connection.key?.equals(digest)) throw new Error('Stale query image');
  const image = connection.loaded
    ? 'loaded'
    : connection.key
      ? () => {
          connection.pending = writeQueryImage(connection.filename, Buffer.from(digest), db);
        }
      : undefined;
  const layout = restoreHistory(db, bytes, changes, image);
  if (connection.readonly) return;
  trackArchiveWrites(db, layout);
}

function trackArchiveWrites(db: Database, layout: ReturnType<typeof restoreHistory>) {
  db.exec('CREATE INDEX IF NOT EXISTS archive_session_time ON events(session_id,occurred_at)');
  db.function(
    'saturn_encode_row',
    { deterministic: true, varargs: true, safeIntegers: true },
    (...values: SqlValue[]) => serialize(values),
  );
  for (const { name, columns, rowKey } of layout) {
    const table = quoteIdentifier(name);
    const key = quoteIdentifier(rowKey);
    const fields = (rowKey === 'rowid' ? ['rowid', ...columns] : columns).map(
      (col) => 'NEW.' + quoteIdentifier(col),
    );
    const write = (row: string, data: string) => `INSERT INTO saturn_overlay(table_name,row_key,row_data)
      VALUES('${name}',${row}.${key},${data}) ON CONFLICT(table_name,row_key) DO UPDATE SET row_data=excluded.row_data;`;
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      const value =
        operation === 'DELETE'
          ? write('OLD', 'NULL')
          : write('NEW', 'saturn_encode_row(' + fields.join(',') + ')');
      db.exec(`CREATE TEMP TRIGGER ${quoteIdentifier('archive_' + operation + '_' + name)}
        AFTER ${operation} ON main.${table} BEGIN ${value} END`);
    }
  }
  db.exec(`CREATE TEMP TRIGGER archive_head AFTER INSERT ON main.events BEGIN
      UPDATE saturn_archive_status SET head=NEW.position WHERE id=1; END;
    CREATE TEMP TRIGGER archive_generation AFTER UPDATE ON main.projection_meta BEGIN
      UPDATE saturn_archive_status SET generation=NEW.active_generation WHERE id=1; END;
    CREATE TEMP TRIGGER archive_epoch AFTER UPDATE ON main.host_leases BEGIN
      UPDATE saturn_archive_status SET epoch=NEW.epoch WHERE id=1; END;
    CREATE TEMP TRIGGER archive_first_epoch AFTER INSERT ON main.host_leases BEGIN
      UPDATE saturn_archive_status SET epoch=NEW.epoch WHERE id=1; END;`);
}

export function openHistoryReader(filename: string) {
  const source = new Sqlite(filename, { readonly: true, fileMustExist: true });
  try {
    // Select the format and the rows under the same snapshot, including when a
    // live Host publishes an archive between opening a reader and its first query.
    source.exec('BEGIN');
    if (!isPackedFile(source)) return source;
    const db = new Sqlite(':memory:');
    try {
      connections.set(db, { filename, readonly: true });
      db.pragma('foreign_keys=OFF');
      db.transaction(() => hydrateArchive(db, source))();
      db.pragma('foreign_keys=ON');
    } catch (error) {
      db.close();
      throw error;
    }
    source.close();
    return db;
  } catch (error) {
    source.close();
    throw error;
  }
}

export function attachArchiveWriter(db: Database, filename: string) {
  db.prepare('ATTACH DATABASE ? AS durable').run(filename);
  connections.set(db, { filename, readonly: false });
  trackArchiveWrites(db, tableLayout(db));
}

export async function backupHistory(db: Database, destination: string) {
  const connection = connections.get(db);
  if (!connection) return db.backup(destination);
  const disk = new Sqlite(connection.filename, { readonly: true, fileMustExist: true });
  try {
    return await disk.backup(destination);
  } finally {
    disk.close();
  }
}
