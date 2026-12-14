import {
  packWhileChecking,
  buildQueryImage,
  readQueryImage,
  writeQueryImage,
} from './archive-image-cache.js';
import { ArchiveReader } from './archive-values.js';
import { columnArchives, projectedFields } from './archive-columns.js';
import { createHash } from 'node:crypto';
import { previewSchema } from './archive-preview.js';
import { sessionClocks } from './archive-context.js';
import { closeSync, existsSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { Sqlite, type Database, type SqlValue } from './driver.js';
import {
  buildQueryTables,
  quoteIdentifier,
  restoreHistory,
  tableLayout,
  type StartupState,
  type PreviewSink,
  type ChangesByTable,
} from './history-archive.js';

export const queryCacheMinBytes = 8 * 1024 * 1024;
const connections = new WeakMap<
  Database,
  {
    filename: string;
    readonly: boolean;
    key?: Buffer | undefined;
    prewarm?: boolean;
    preview?: PreviewSink | undefined;
    plan?: StartupState | undefined;
    fingerprint?: string;
    enforcingOverlay?: boolean;
    building?: StartupState;
    prepared?: ReturnType<typeof buildQueryImage>;
    pending?: Promise<void>;
  }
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

// The memo is scoped to a checksummed image and the exact non-lease rows
// verified when it was built. Lease rows change on every open and have no FKs.
export function verifiedQueryImage(db: Database) {
  const connection = connections.get(db);
  return (
    (!!connection?.enforcingOverlay && db.inTransaction) ||
    (!!connection?.fingerprint && connection.plan?.verified === connection.fingerprint)
  );
}

function finishFingerprint(db: Database, signature: ReturnType<typeof createHash>) {
  // Compaction re-emits these rows. Hash their effective contents rather than
  // treating an identical replacement as a change.
  for (const table of ['checkpoints', 'projection_generations']) {
    for (const row of db
      .prepare('SELECT rowid,* FROM ' + table + ' ORDER BY rowid')
      .safeIntegers()
      .iterate())
      signature.update(serialize(row));
  }
  return signature.digest('hex');
}

function startFingerprint(db: Database) {
  return createHash('sha256').update(String(db.prepare('SELECT sqlite_source_id() AS id').get()!.id));
}

// Certify the freshly built base before any live data is applied. Even if the
// cache was lost after many writes, its replacement remains reusable on the
// next edit. Run this outside the durable write transaction.
export async function verifyPreparedBase(db: Database, check: (db: Database) => void) {
  const connection = connections.get(db);
  const prepared = connection?.prepared;
  if (!prepared) return;
  const fd = prepared.fd;
  prepared.fd = undefined;
  try {
    const verified = finishFingerprint(db, startFingerprint(db));
    if (fd !== undefined && connection.key)
      await packWhileChecking(connection.filename, connection.key, fd, { ...prepared.plan, verified }, () =>
        check(db),
      );
    else check(db);
    prepared.plan.verified = verified;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function markQueryImageVerified(db: Database) {
  const connection = connections.get(db);
  if (connection?.building && connection.fingerprint) {
    connection.building.verified = connection.fingerprint;
    delete connection.building;
  }
}

export function usedQueryImage(db: Database) {
  return !!connections.get(db)?.plan;
}

export function hasQueryBase(db: Database) {
  const connection = connections.get(db);
  return !!(connection?.plan || connection?.prepared);
}

function prepareBase(
  disk: Database,
  filename: string,
  key: Buffer,
  preview?: PreviewSink,
  concurrent = false,
) {
  if (process.platform === 'win32') return;
  const bytes = disk.prepare('SELECT data FROM saturn_archive WHERE id=1').get()?.data;
  if (!Buffer.isBuffer(bytes) || !bytes.subarray(-32).equals(key)) return;
  try {
    return buildQueryImage(
      filename,
      (db) => {
        const reader = new ArchiveReader(bytes, 'consume');
        // This SELECT returned a private BLOB. The reader now owns separate
        // decoded blocks. Hydration checks the durable bytes again under lock.
        return buildQueryTables(db, reader, preview);
      },
      concurrent,
    );
  } catch (error) {
    // A filesystem may prohibit named scratch files or writing after unlink.
    // Let SQLite choose its normal temporary directory in that case.
    if (
      /^(EACCES|ENOSPC|EPERM|EROFS|SQLITE_(CANTOPEN|IOERR|FULL))/.test(
        String((error as NodeJS.ErrnoException)?.code),
      )
    )
      return;
    throw error;
  }
}

export function connectHistory(
  filename: string,
  readonly = false,
  cacheMinBytes?: number,
  preview?: PreviewSink,
  options?: { parallelVerification: boolean },
): Database {
  if (!existsSync(filename) && !readonly) return new Sqlite(filename);
  const disk = new Sqlite(filename, { readonly, fileMustExist: true });
  if (!isPackedFile(disk)) return disk;
  let key: Buffer | undefined;
  let cached: ReturnType<typeof readQueryImage>;
  let prepared: ReturnType<typeof prepareBase>;
  try {
    if (cacheMinBytes !== undefined && !readonly) {
      const row = disk
        .prepare('SELECT substr(data,-32) AS digest FROM saturn_archive WHERE id=1 AND length(data)>=?')
        .get(cacheMinBytes);
      if (Buffer.isBuffer(row?.digest)) {
        key = Buffer.from(row.digest);
        cached = readQueryImage(filename, key);
        if (!cached) prepared = prepareBase(disk, filename, key, preview, options?.parallelVerification);
      }
    }
  } finally {
    disk.close();
  }

  // An empty filename gives SQLite a private temporary database which may
  // spill pages under pressure during the initial, uncached restore.
  const db = cached?.db ?? prepared?.db ?? new Sqlite(key ? '' : ':memory:');
  try {
    if (key && !cached && !prepared) {
      db.pragma('main.cache_size=-32768');
      db.pragma('main.journal_mode=MEMORY');
    }
    db.prepare('ATTACH DATABASE ? AS durable').run(filename);
    connections.set(db, {
      filename,
      readonly,
      key,
      preview,
      plan: cached?.plan,
      ...(prepared && { prepared }),
    });
    return db;
  } catch (error) {
    if (prepared?.fd !== undefined) closeSync(prepared.fd);
    db.close();
    throw error;
  }
}

// Hold one SQLite transaction across base selection and overlay hydration.
// The private query tables preserve native constraints and indexed query plans.
// TEMP triggers commit the latest dirty rows to the single attached durable DB.
export function hydrateArchive(db: Database, source = db): void {
  const connection = connections.get(db);
  if (!connection) return;
  const prefix = source === db ? 'durable.' : '';
  const bytes = source.prepare('SELECT data FROM ' + prefix + 'saturn_archive WHERE id=1').get()?.data;
  if (!Buffer.isBuffer(bytes)) throw new Error('Missing Saturn history archive');
  if (connection.prewarm && bytes.length >= queryCacheMinBytes)
    connection.key = Buffer.from(bytes.subarray(-32));
  const signature = connection.key ? startFingerprint(db) : undefined;
  const plan = connection.plan ?? connection.prepared?.plan;
  // A snapshot checked with no overlay (except the lease) is a known-good
  // starting point. Replay changes with normal SQL constraints enabled and
  // defer FKs until COMMIT, since children and parents arrive out of order.
  // A memo for a different overlay cannot certify the underlying base.
  if (signature && plan && db.inTransaction && db.prepare('PRAGMA foreign_keys').get()?.foreign_keys === 1) {
    db.pragma('defer_foreign_keys=ON');
    connection.enforcingOverlay =
      !!plan.verified &&
      db.prepare('PRAGMA defer_foreign_keys').get()?.defer_foreign_keys === 1 &&
      finishFingerprint(db, signature.copy()) === plan.verified;
  }
  const changes: ChangesByTable = new Map();
  for (const row of source
    .prepare('SELECT table_name,row_key,row_data FROM ' + prefix + 'saturn_overlay')
    .safeIntegers()
    .iterate()) {
    const table = String(row.table_name);
    if (
      signature &&
      !connection.enforcingOverlay &&
      table !== 'host_leases' &&
      table !== 'checkpoints' &&
      table !== 'projection_generations'
    ) {
      signature.update(
        serialize([table, row.row_key, Buffer.isBuffer(row.row_data) ? row.row_data.length : null]),
      );
      if (Buffer.isBuffer(row.row_data)) signature.update(row.row_data);
    }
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
  const digest = Buffer.from(bytes.subarray(-32));
  if (hasQueryBase(db) && !connection.key?.equals(digest)) throw new Error('Stale query image');
  const prepared = connection.prepared;
  const image =
    plan ??
    (connection.key
      ? (plan: StartupState) => {
          connection.building = plan;
          connection.pending = writeQueryImage(connection.filename, digest, db, plan);
        }
      : undefined);
  const layout = restoreHistory(db, bytes, changes, image, connection.preview, 'consume');
  if (prepared?.blocks) {
    connection.building = prepared.plan;
    connection.pending = writeQueryImage(connection.filename, digest, db, prepared.plan, prepared.blocks);
    prepared.blocks = undefined;
  }
  if (signature && !connection.enforcingOverlay) {
    connection.fingerprint = finishFingerprint(db, signature);
  }
  if (connection.readonly) return;
  trackArchiveWrites(db, layout);
}

function trackArchiveWrites(db: Database, layout: ReturnType<typeof restoreHistory>) {
  if (!sessionClocks.has(db))
    db.exec('CREATE INDEX IF NOT EXISTS archive_session_time ON events(session_id,occurred_at)');
  db.function(
    'saturn_encode_row',
    { deterministic: true, varargs: true, safeIntegers: true },
    (...values: SqlValue[]) => serialize(values),
  );
  for (const { name, columns, rowKey } of layout) {
    const table = quoteIdentifier(name);
    const key = quoteIdentifier(rowKey);
    const projected = columnArchives.has(db) ? projectedFields(name) : undefined;
    const fields = (rowKey === 'rowid' ? ['rowid', ...columns] : columns).map((col) => {
      const value = 'NEW.' + quoteIdentifier(col);
      return projected?.includes(col) ? 'saturn_expand_cell(' + value + ')' : value;
    });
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

export function openHistoryReader(filename: string, prewarm = false) {
  const source = new Sqlite(filename, { readonly: true, fileMustExist: true });
  try {
    // Select the format and the rows under the same snapshot, including when a
    // live Host publishes an archive between opening a reader and its first query.
    source.exec('BEGIN');
    if (!isPackedFile(source)) return source;
    const key = prewarm
      ? source
          .prepare('SELECT substr(data,-32) AS digest FROM saturn_archive WHERE id=1 AND length(data)>=?')
          .get(queryCacheMinBytes)?.digest
      : undefined;
    const prepared = Buffer.isBuffer(key) ? prepareBase(source, filename, key) : undefined;
    const db = prepared?.db ?? new Sqlite(prewarm ? '' : ':memory:');
    try {
      connections.set(db, { filename, readonly: true, prewarm, ...(prepared && { prepared }) });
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
