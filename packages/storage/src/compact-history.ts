import { savePreviewRows } from './archive-preview.js';
import { mkdir, mkdtemp, link, rm, stat, rename } from 'node:fs/promises';
import path from 'node:path';
import { isTerminalRunStatus } from '@saturn-universe/core';
import { Sqlite, type Database } from './driver.js';
import {
  isPackedFile,
  openHistoryReader,
  packedSchema,
  markQueryImageVerified,
  pendingQueryImage,
} from './archive-database.js';
import { captureHistory, quoteIdentifier } from './history-archive.js';
import { databaseHead } from './event-log.js';
import { initializeDatabaseSchema } from './database-schema.js';

function snapshotIdentity(db: Database) {
  if (isPackedFile(db))
    return db
      .prepare('SELECT CAST(head AS TEXT) AS head, epoch, generation FROM saturn_archive_status WHERE id=1')
      .get()!;
  return {
    head: databaseHead(db),
    generation:
      db.prepare('SELECT active_generation FROM projection_meta WHERE singleton=1').get()
        ?.active_generation ?? 0,
    epoch: db.prepare('SELECT epoch FROM host_leases WHERE singleton=1').get()?.epoch ?? 0,
  };
}

// The caller holds workspace ownership during an in-place rewrite. SQLite
// commits the format switch atomically. A crash before VACUUM only leaves free pages.
export async function compactSqliteHistory(filename: string, destination?: string, prewarm = false) {
  const target = path.resolve(destination ?? filename);
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(path.join(parent, '.saturn-compact-'));
  const staged = path.join(staging, 'compact.sqlite');
  try {
    const source = openHistoryReader(filename);
    let history: ReturnType<typeof captureHistory>;
    let identity: ReturnType<typeof snapshotIdentity>;
    try {
      const generation = source
        .prepare('SELECT active_generation FROM projection_meta WHERE singleton=1')
        .get()?.active_generation;
      const runs = source.prepare('SELECT DISTINCT status FROM runs WHERE generation=?').all(generation!);
      if (runs.some((row) => !isTerminalRunStatus(String(row.status))))
        throw new Error('Active runs must finish before compacting history');
      history = captureHistory(source);
      identity = snapshotIdentity(source);
    } finally {
      source.close();
    }
    const stateHash = history.stateHash;
    const stagedDb = new Sqlite(staged);
    try {
      stagedDb.transaction(() => {
        stagedDb.exec(packedSchema);
        stagedDb.prepare('INSERT INTO saturn_archive VALUES(1,?)').run(history.encode());
        savePreviewRows(stagedDb, history.preview, '');
        stagedDb
          .prepare('INSERT INTO saturn_archive_status VALUES(1,?,?,?,?)')
          .run(identity.epoch!, BigInt(history.head), JSON.stringify(history.rootUris), identity.generation!);
      })();
    } finally {
      stagedDb.close();
    }
    const check = openHistoryReader(staged, prewarm);
    try {
      if (
        databaseHead(check) !== identity.head ||
        check.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
        check.prepare('PRAGMA foreign_key_check').get()
      )
        throw new Error('Invalid compacted history');
      markQueryImageVerified(check);
    } finally {
      check.close();
      await pendingQueryImage(check);
    }
    const wal = await stat(filename + '-wal').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    const originalBytes = (await stat(filename)).size + (wal?.size ?? 0);
    if (target !== path.resolve(filename)) {
      await link(staged, target);
    } else {
      installPreparedHistory(filename, staged, String(identity.head), Number(identity.epoch));
    }
    if (prewarm) await rename(staged + '.query-cache', target + '.query-cache').catch(() => {});
    return {
      through: String(identity.head),
      epoch: Number(identity.epoch),
      stateHash,
      originalBytes,
      bytes: (await stat(target)).size,
      filename: target,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function installPreparedHistory(
  filename: string,
  staged: string,
  head: string,
  epoch: number,
  reclaim = true,
) {
  const db = new Sqlite(filename, { fileMustExist: true });
  const expected = new Sqlite(':memory:');
  try {
    if (isPackedFile(db)) expected.exec(packedSchema);
    else initializeDatabaseSchema(expected, () => {});
    const known = new Set(
      expected
        .prepare('SELECT name FROM sqlite_schema')
        .all()
        .map((row) => row.name),
    );
    db.prepare('ATTACH DATABASE ? AS staged').run(staged);
    db.pragma('foreign_keys=OFF');
    db.pragma('secure_delete=OFF');
    db.transaction(() => {
      const current = snapshotIdentity(db);
      const preparedGeneration = db
        .prepare('SELECT generation FROM staged.saturn_archive_status WHERE id=1')
        .get()?.generation;
      if (current.epoch !== epoch || current.head !== head || current.generation !== preparedGeneration)
        throw new Error('History changed during compaction');
      if (isPackedFile(db)) {
        db.exec(
          'UPDATE main.saturn_archive SET data=(SELECT data FROM staged.saturn_archive WHERE id=1) WHERE id=1; DELETE FROM main.saturn_overlay; DELETE FROM main.saturn_archive_status; INSERT INTO main.saturn_archive_status SELECT * FROM staged.saturn_archive_status; DELETE FROM main.saturn_session_preview; INSERT INTO main.saturn_session_preview SELECT * FROM staged.saturn_session_preview',
        );
        return;
      }
      const objects = db
        .prepare(
          "SELECT name,type FROM main.sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'view' THEN 0 WHEN 'trigger' THEN 1 WHEN 'index' THEN 2 ELSE 3 END",
        )
        .all();
      for (const { name } of objects)
        if (!known.has(name)) throw new Error('Unknown database object during compaction: ' + name);
      // Fence old writers and old binaries immediately. Retire the large b-trees
      // after publication so their reclamation does not hold up history queries.
      db.exec('DROP TABLE main.schema_migrations; DROP TABLE main.host_leases');
      db.exec(packedSchema);
      const retire = db.prepare('INSERT INTO main.saturn_retired_objects(name,kind) VALUES(?,?)');
      for (const { name, type } of objects)
        if (name !== 'schema_migrations' && name !== 'host_leases') retire.run(name!, type!);
      db.exec(
        'INSERT INTO main.saturn_archive SELECT * FROM staged.saturn_archive; INSERT INTO main.saturn_archive_status SELECT * FROM staged.saturn_archive_status; DELETE FROM main.saturn_session_preview; INSERT INTO main.saturn_session_preview SELECT * FROM staged.saturn_session_preview',
      );
    }).immediate();
    db.exec('DETACH DATABASE staged');
    if (!reclaim) return;
    while (retireObject(db)) {
      /* Each object commits independently. */
    }
    try {
      db.exec('VACUUM');
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch (error) {
      // The switch is already durable. A reader may defer physical reclamation.
      if (!/^SQLITE_(BUSY|LOCKED)/.test(String((error as NodeJS.ErrnoException).code))) throw error;
      process.emitWarning('Archive committed; SQLite page reclamation deferred');
    }
  } finally {
    expected.close();
    db.close();
  }
}

function retireObject(db: Database): boolean {
  return db
    .transaction(() => {
      const row = db.prepare('SELECT seq,name,kind FROM saturn_retired_objects ORDER BY seq LIMIT 1').get();
      if (!row) return false;
      if (
        !['table', 'view', 'index', 'trigger'].includes(String(row.kind)) ||
        String(row.name).startsWith('saturn_')
      )
        throw new Error('Invalid retired SQLite object');
      db.exec(
        'DROP ' + String(row.kind).toUpperCase() + ' IF EXISTS main.' + quoteIdentifier(String(row.name)),
      );
      db.prepare('DELETE FROM saturn_retired_objects WHERE seq=?').run(row.seq!);
      return true;
    })
    .immediate();
}

// A new Host can hold the write lock during recovery. Resume between its
// transactions, keeping each batch of physical page moves short.
export async function reclaimArchivedPages(filename: string) {
  const db = new Sqlite(filename, { fileMustExist: true });
  try {
    db.pragma('busy_timeout=100');
    db.pragma('foreign_keys=OFF');
    db.pragma('secure_delete=OFF');
    if (!isPackedFile(db)) return;
    const incremental = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum) === 2;
    for (;;) {
      try {
        if (!retireObject(db)) {
          if (!Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count)) break;
          db.exec(incremental ? 'PRAGMA incremental_vacuum(2048)' : 'VACUUM');
        }
        db.pragma('wal_checkpoint(PASSIVE)');
        await new Promise<void>((resolve) => setImmediate(resolve));
      } catch (error) {
        if (!/^SQLITE_(BUSY|LOCKED)/.test(String((error as NodeJS.ErrnoException).code))) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
    }
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}
