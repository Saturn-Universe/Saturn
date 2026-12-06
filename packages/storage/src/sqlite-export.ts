import { link, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { isArchiveConnection, openHistoryReader } from './archive-database.js';
import { databaseHead } from './event-log.js';
import { encodeProjectionCheckpoint, readCheckpoint } from './projection-checkpoint.js';
import { quoteIdentifier as quote } from './history-archive.js';
import { Sqlite } from './driver.js';
import { supportsSessionPreview } from './database-schema.js';

// Publish a query snapshot only after every table and index is complete. The
// output is self-contained for sqlite3 clients without Saturn SQL functions.
export async function exportSqliteHistory(filename: string, destination: string) {
  const parent = path.dirname(path.resolve(destination));
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, '.saturn-sql-export-'));
  const staged = path.join(directory, 'query.sqlite');
  try {
    const source = openHistoryReader(filename);
    try {
      const db = new Sqlite(staged);
      try {
        db.pragma('foreign_keys=OFF');
        source.transaction(() =>
          db.transaction(() => {
            if (!supportsSessionPreview(source))
              throw new Error('Unsupported source schema for SQLite export');
            const tables = source
              .prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
              .all();
            const views = new Set(
              source
                .prepare("SELECT name FROM sqlite_schema WHERE type='view'")
                .all()
                .map((row) => row.name),
            );
            for (const { name, sql } of tables) {
              if (typeof name !== 'string' || name === 'schema_migrations') continue;
              const decoded = name + '_decoded';
              const from = views.has(decoded) ? decoded : name;
              const cols = source.prepare('PRAGMA table_info(' + quote(name) + ')').all();
              const names = cols.map((col) => String(col.name));
              db.exec(String(sql));
              const insert = db.prepare(
                'INSERT INTO ' + quote(name) + ' VALUES (' + names.map(() => '?').join(',') + ')',
              );
              for (const row of source
                .prepare('SELECT * FROM ' + quote(from))
                .safeIntegers()
                .iterate())
                insert.run(...names.map((col) => row[col]!));
              if (from === decoded)
                db.exec('CREATE VIEW ' + quote(decoded) + ' AS SELECT * FROM ' + quote(name));
            }
            if (isArchiveConnection(source)) {
              const generation = Number(
                source.prepare('SELECT active_generation FROM projection_meta WHERE singleton=1').get()!
                  .active_generation,
              );
              const head = databaseHead(source);
              const { state } = readCheckpoint(source, generation, head);
              const snapshot = encodeProjectionCheckpoint(state, generation);
              db.prepare(
                'UPDATE checkpoints SET snapshot_json=?,snapshot_hash=? WHERE generation=? AND through_position=?',
              ).run(Buffer.from(snapshot.compressed), snapshot.digest, generation, BigInt(snapshot.position));
              db.prepare('UPDATE projection_generations SET digest=? WHERE generation=?').run(
                snapshot.position === head ? snapshot.digest : null,
                generation,
              );
            }
            for (const row of source
              .prepare(
                "SELECT sql FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL AND tbl_name<>'schema_migrations'",
              )
              .all())
              db.exec(String(row.sql));
            db.exec(
              'CREATE TABLE saturn_export_info AS SELECT 1 AS version,COALESCE(MAX(position),0) AS through_position FROM events',
            );
          })(),
        )();
        if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
          throw new Error('Invalid SQLite query export');
      } finally {
        db.close();
      }
    } finally {
      source.close();
    }
    // A hard link claims the final name atomically, including concurrent exports.
    await link(staged, destination);
    return { destination: path.resolve(destination) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
