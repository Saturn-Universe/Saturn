import { sameWorkspaceRootUri } from '@saturn-universe/core';
import type { ProjectionState } from '@saturn-universe/projections';
import { coreProjectionName, coreProjectionVersion, deferredCollection } from '@saturn-universe/projections';
import {
  projectedFields,
  projectionCell,
  installColumnViews,
  bindArchiveColumns,
  indexCauses,
} from './archive-columns.js';
import { indexEvents } from './archive-events.js';
import { ArchiveReader, ArchiveWriter, verifyArchive } from './archive-values.js';
import { archiveContexts, archivedCheckpoint, sessionClocks } from './archive-context.js';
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

// Retain only the directories of expensive per-run records. Historical values
// are immutable and are decoded once, on the first read of that specific key.
const deferred = new Set([
  'memberships',
  'surfaces',
  'models',
  'calls',
  'attempts',
  'steps',
  'terminal',
  'teams',
]);
export interface StartupState {
  verified?: string;
  sessionTimes?: Record<string, string>;
  direct?: boolean;
  stateHash: string;
  hot: Record<string, unknown>;
  records: Record<string, [string, number][]>;
}

function planStartup(reader: ArchiveReader, directory: ArchiveDirectory): StartupState {
  const hot: StartupState['hot'] = Object.create(null);
  const records: StartupState['records'] = Object.create(null);
  for (const [key, token] of reader.entries(reader.roots[directory.stateRoot]!)) {
    if (deferred.has(key)) records[key] = reader.entries(token);
    else hot[key] = reader.get(token);
  }
  return { stateHash: directory.stateHash, hot, records, sessionTimes: Object.create(null) };
}

function startupProjection(plan: StartupState, decode: (token: number) => unknown) {
  const state = { ...plan.hot };
  for (const [name, entries] of Object.entries(plan.records)) {
    state[name] = deferredCollection(entries, decode);
  }
  return state as unknown as ProjectionState;
}

export interface StartupPreview {
  sessionId: string;
  messages: { role: 'user' | 'assistant'; text: string; steering?: true }[];
}

export interface PreviewSink {
  rootUri: string;
  send: (preview: StartupPreview[]) => void;
}

// A read-only excerpt of the last compacted snapshot, never a replay cursor.
// Reuse the worker's verified archive reader before building any SQL indexes.
// Do not emit tool results, reasoning, worker messages or internal user prompts.
function previewArchive(
  reader: ArchiveReader,
  directory: ArchiveDirectory,
  state: Pick<ProjectionState, 'sessions' | 'runs' | 'indexes' | 'workspaces'>,
  sink: PreviewSink,
) {
  try {
    const roots = Object.values(state.workspaces);
    if (roots.length !== 1 || !sameWorkspaceRootUri(roots[0]!.rootUri, sink.rootUri)) return;
    const range = directory.tables.events!;
    const [type, session, agent, run, payload] = [
      'event_type',
      'session_id',
      'agent_session_id',
      'run_id',
      'payload_json',
    ].map((name) => range.columns.indexOf(name));
    const pages = new Map<string, StartupPreview>();
    let remaining = 65536;
    const end = range.start + range.count;
    for (let i = end - 1; i >= Math.max(range.start, end - 262144) && remaining > 0; i--) {
      const token = reader.roots[i]!;
      const column = (index: number) => reader.get(reader.column(token, index));
      const event = column(type!);
      if (event !== 'message.user.added' && event !== 'message.assistant.added') continue;
      const sessionId = column(session!);
      if (
        typeof sessionId !== 'string' ||
        sessionId.length > 256 ||
        !Object.hasOwn(state.sessions, sessionId)
      )
        continue;
      const page = pages.get(sessionId);
      if (
        page
          ? page.messages.length >= 6 &&
            (event !== 'message.user.added' || page.messages.some((m) => m.role === 'user'))
          : pages.size >= 24
      )
        continue;
      const main = state.indexes.mainBindingBySession[sessionId];
      if (!main || column(agent!) !== main) continue;
      const current = state.runs[String(column(run!))];
      if (current?.sessionId !== sessionId) continue;
      const { message, steering } = column(payload!) as {
        message: { id: string; runtimeReminder?: string; content?: { type: string; text?: string }[] };
        steering?: boolean;
      };
      const user = event === 'message.user.added';
      if (user && (message.runtimeReminder || (steering !== true && message.id !== current.inputMessageId)))
        continue;
      const text = message.content
        ?.filter((p) => p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (!text) continue;
      const size = Math.min(remaining, 2048);
      const entry = page ?? { sessionId, messages: [] };
      if (entry.messages.length === 6) entry.messages.shift();
      entry.messages.unshift({
        role: user ? 'user' : 'assistant',
        text: text.length > size ? text.slice(0, size) + '…' : text,
        ...(user && steering === true ? { steering: true as const } : {}),
      });
      pages.set(sessionId, entry);
      remaining -= Math.min(text.length, size);
    }
    if (pages.size) sink.send([...pages.values()]);
  } catch {
    // An unavailable excerpt must never prevent the normal restore.
  }
}

export function buildQueryTables(db: Database, source: Buffer | ArchiveReader, preview?: PreviewSink) {
  const reader = Buffer.isBuffer(source) ? new ArchiveReader(source) : source;
  const directory = reader.get(reader.roots.at(-1)!) as ArchiveDirectory;
  const plan = planStartup(reader, directory);
  // A disposable index needs only hot fields. Build the deferred key
  // maps once on the live connection, after the base has been verified.
  const base = plan.hot as Pick<ProjectionState, 'through' | 'sessions' | 'runs' | 'indexes' | 'workspaces'>;
  if (preview) previewArchive(reader, directory, base, preview);
  plan.direct = true;
  restoreTables(db, reader, directory, base, new Map(), 'startup', plan.sessionTimes);
  reader.dispose();
  return plan;
}

// The overlay isn't stored in dependency order. In SQLite, once a child
// references a missing parent, each parent insertion can scan unindexed
// children to resolve deferred constraints. Install parents first, especially
// events before receipts and causal facts. Cycles still resolve at COMMIT.
function overlayOrder(db: Database, layout: ReturnType<typeof tableLayout>, changes: ChangesByTable) {
  const pending = new Map(layout.filter((t) => changes.has(t.name)).map((t) => [t.name, t]));
  const ordered: typeof layout = [];
  function visit(name: string) {
    const table = pending.get(name);
    if (!table) return;
    pending.delete(name);
    for (const parent of db.prepare('PRAGMA foreign_key_list(' + quoteIdentifier(name) + ')').all())
      visit(String(parent.table));
    ordered.push(table);
  }
  visit('events');
  for (const name of pending.keys()) visit(name);
  return ordered;
}

export function restoreHistory(
  db: Database,
  bytes: Buffer,
  changes: ChangesByTable,
  image?: StartupState | ((plan: StartupState) => void),
  preview?: PreviewSink,
  ownership: 'borrow' | 'consume' = 'borrow',
) {
  let reader: ArchiveReader | undefined;
  const read = () => (reader ??= new ArchiveReader(bytes, ownership));
  const decode = (token: number) => read().get(token);
  let directory: ArchiveDirectory | undefined;
  let plan: StartupState | undefined;
  if (typeof image === 'object') {
    verifyArchive(bytes);
    plan = image;
  } else {
    reader = read();
    directory = reader.get(reader.roots.at(-1)!) as ArchiveDirectory;
    if (image) {
      plan = planStartup(reader, directory);
      plan.direct = true;
    }
  }
  const base = plan
    ? startupProjection(plan, decode)
    : (reader!.get(reader!.roots[directory!.stateRoot]!) as ProjectionState);
  if (preview && reader && directory) previewArchive(reader, directory, base, preview);
  archiveContexts.set(db, {
    base,
    stateHash: plan?.stateHash ?? directory!.stateHash,
    indexedAfter: image ? BigInt(base.through) : undefined,
  });
  db.function('saturn_decode_event', { deterministic: true }, (text: string, blob: Buffer | null) =>
    text.startsWith(packedPayloadPrefix)
      ? JSON.stringify(decode(Number(text.slice(packedPayloadPrefix.length, -1))))
      : decodeEventPayload(text, blob),
  );
  if (plan?.direct) bindArchiveColumns(db, read, unpackCell);
  // Apply the same boundary on cache hits, rebuilds and full reads. A
  // failed cached open can fall back to a full restore of the same overlay.
  const cutoff = BigInt(base.through);
  for (const [key, row] of changes.get('events') ?? []) {
    if (
      typeof key !== 'bigint' ||
      key <= cutoff ||
      !row.values ||
      row.values[0] !== key ||
      row.values[1] !== key
    )
      throw new Error('Invalid event archive overlay');
  }
  // Negative codes are private references. Only ordinary kinds or
  // tombstones (during projection rebuild) can come from the durable DB.
  for (const { values } of changes.get('causal_facts')?.values() ?? []) {
    if (values && (typeof values[2] !== 'bigint' || values[2] < 0n))
      throw new Error('Invalid causal archive overlay');
  }
  if (!image) return restoreTables(db, reader!, directory!, base, changes, 'complete');
  const layout =
    typeof image === 'object'
      ? tableLayout(db)
      : restoreTables(db, reader!, directory!, base, new Map(), 'startup', plan!.sessionTimes);
  if (typeof image === 'function') image(plan!);
  // Session ordering only needs one maximum per session. Install the clock
  // before overlay inserts, so both replay and live appends update it in the
  // same transaction. Older images keep using their original covering index.
  if (plan?.sessionTimes) {
    db.exec(
      'CREATE TEMP TABLE archive_session_clock(session_id TEXT PRIMARY KEY, occurred_at TEXT NOT NULL) WITHOUT ROWID',
    );
    const insert = db.prepare('INSERT INTO temp.archive_session_clock VALUES(?,?)');
    for (const [session, time] of Object.entries(plan.sessionTimes)) insert.run(session, time);
    db.exec(`CREATE TEMP TRIGGER archive_update_clock AFTER INSERT ON main.events WHEN NEW.session_id IS NOT NULL BEGIN
      INSERT INTO archive_session_clock VALUES(NEW.session_id,NEW.occurred_at)
      ON CONFLICT(session_id) DO UPDATE SET occurred_at=excluded.occurred_at
      WHERE excluded.occurred_at>archive_session_clock.occurred_at;
    END`);
    sessionClocks.add(db);
  }
  // Overlay values are full replacements. Remove old rows first so swaps of
  // unique keys never collide with a base row waiting to be replaced.
  for (const { name, columns, rowKey } of overlayOrder(db, layout, changes)) {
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

// Build the three event uniqueness constraints in sorted order after bulk load.
// This is only used for the private startup image, never durable tables or exports.
// Abort on migration drift. An image must not become visible without all three.
const eventKeys = [
  ['event_id TEXT NOT NULL UNIQUE,', 'event_id TEXT NOT NULL,', 'event_id'],
  ['UNIQUE(scope_kind, stream_id, stream_seq),', '', 'scope_kind, stream_id, stream_seq'],
  ['UNIQUE(command_id, command_event_index),', '', 'command_id, command_event_index'],
] as const;
function deferEventKeys(sql: string) {
  for (const [constraint, replacement] of eventKeys) {
    if (!sql.includes(constraint)) throw new Error('Invalid event key layout');
    sql = sql.replace(constraint, replacement);
  }
  return sql;
}

// Startup SQL only reads these two paths. Runtime membership, export and
// re-compaction use the full config from the projection or the complete
// archive. Do not copy shared tool schemas into every private index row.
function membershipIndex(reader: ArchiveReader, token: number) {
  const config = reader.jsonObjectToken(token);
  if (config === undefined) return unpackCell(reader.get(token));
  const index: Record<string, unknown> = {};
  for (const [key, child] of reader.entries(config)) {
    if (key === 'modeRef' || key === 'checkpoint') index[key] = reader.get(child);
  }
  return JSON.stringify(index);
}

// These are strict rowid tables with non-null primary key fields. A
// bulk-built UNIQUE index enforces the same identity and is available
// before we enable foreign keys, replay the overlay or accept any writes.
function deferRowKeys(sql: string, keys: { table: string; columns: string }[]) {
  return deferEventKeys(sql).replace(
    /CREATE TABLE (steps|model_requests|session_messages|tool_calls|tool_executions|command_receipts) \([\s\S]*?\) STRICT;/g,
    (statement: string, table: string) =>
      statement.replace(
        /command_id TEXT PRIMARY KEY|(?:PRIMARY KEY|UNIQUE)\((generation, [a-z_, ]+)\),/g,
        (_: string, columns?: string) => {
          keys.push({ table, columns: columns ?? 'command_id' });
          return columns ? '' : 'command_id TEXT NOT NULL';
        },
      ),
  );
}

function restoreTables(
  db: Database,
  reader: ArchiveReader,
  directory: ArchiveDirectory,
  base: Pick<ProjectionState, 'through'>,
  changes: ChangesByTable,
  indexesFor: 'startup' | 'complete',
  sessionTimes?: Record<string, string>,
) {
  const keys: { table: string; columns: string }[] = [];
  initializeDatabaseSchema(
    db,
    () => {
      throw new Error('Expected an empty archive query database');
    },
    indexesFor === 'startup' ? (sql) => deferRowKeys(sql, keys) : undefined,
  );
  const indexes = db
    .prepare("SELECT name,sql FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL")
    .all();
  const startup = indexesFor === 'startup';
  const indexesToBuild = indexes.filter((index) => {
    db.exec('DROP INDEX ' + quoteIdentifier(String(index.name)));
    if (!startup || !String(index.name).startsWith('causal_')) return true;
    // The base contains no tail rows. Evaluate the cutoff as rows arrive
    // rather than scanning the entire table separately for each empty index.
    db.exec(String(index.sql).replace(' WHERE ', ' WHERE position>' + BigInt(base.through) + ' AND '));
    return false;
  });
  const changesToCheckpoints = changes.get('checkpoints');
  const layout = tableLayout(db);
  if (startup)
    installColumnViews(db, layout.find((t) => t.name === 'causal_facts')!.columns, BigInt(base.through));
  const supportedTables = new Set(layout.map((table) => table.name));
  if (Object.keys(directory.tables).some((name) => !supportedTables.has(name)))
    throw new Error('Unsupported archived table');
  for (const { name, columns, rowKey } of layout) {
    if (name === 'schema_migrations' || name === 'checkpoints') continue;
    const range = directory.tables[name];
    const sqlColumns = rowKey === 'rowid' ? ['rowid', ...columns] : columns;
    const prefix =
      'INSERT INTO ' + quoteIdentifier(name) + '(' + sqlColumns.map(quoteIdentifier).join(',') + ') VALUES ';
    const tuple = '(' + sqlColumns.map(() => '?').join(',') + ')';
    const insert = db.prepare(prefix + tuple);
    const overlay = changes.get(name);
    if (range) {
      const fields = rowKey === 'rowid' ? ['archive_rowid', ...columns] : columns;
      if (JSON.stringify(range.columns) !== JSON.stringify(fields) || range.rowKey !== rowKey)
        throw new Error('Invalid archived table layout');
      if (startup && name === 'events') {
        indexEvents(db, reader, range, unpackCell, sessionTimes!);
        continue;
      }
      if (startup && name === 'causal_facts') {
        indexCauses(db, reader, range, unpackCell);
        continue;
      }
      const keyIndex = rowKey === 'rowid' ? 0 : fields.indexOf(rowKey);
      const config = startup && name === 'run_agents' ? fields.indexOf('config_json') : -1;
      const projected = startup ? projectedFields(name) : undefined;
      const fromProjection = fields.map((field) => projected?.includes(field));
      const typeIndex = fields.indexOf('event_type');
      const payload = name === 'events' ? fields.indexOf('payload_json') : -1;
      // Adjacent rows often share IDs, actor JSON and tool definitions. Reuse
      // only the previous row, never an unbounded dictionary of serialized JSON.
      const tokens: number[] = [];
      const last: SqlValue[] = [];
      // Amortize JS/native transitions while bounding the number of bound parameters.
      const batchSize = Math.min(32, Math.floor(999 / fields.length));
      const batch =
        batchSize > 1 && range.count >= batchSize
          ? db.prepare(prefix + Array(batchSize).fill(tuple).join(','))
          : undefined;
      const values: SqlValue[] = [];
      for (let i = range.start; i < range.start + range.count; i++) {
        const token = reader.roots[i]!;
        if (overlay?.size) {
          const key = unpackCell(reader.get(reader.column(token, keyIndex)));
          if (overlay.has(Buffer.isBuffer(key) ? key.toString('hex') : BigInt(String(key)))) continue;
        }
        const offset = values.length;
        for (let j = 0; j < fields.length; j++) {
          const cell = reader.column(token, j);
          if (j === payload) {
            values[offset + j] =
              values[offset + typeIndex] === 'message.user.added'
                ? JSON.stringify(reader.get(cell))
                : packedPayloadPrefix + cell + '"';
          } else {
            if (tokens[j] !== cell) {
              tokens[j] = cell;
              if (fromProjection[j]) last[j] = projectionCell(reader, cell, unpackCell);
              else last[j] = j === config ? membershipIndex(reader, cell) : unpackCell(reader.get(cell));
            }
            values[offset + j] = last[j]!;
          }
        }
        if (!batch || values.length === batchSize * fields.length) {
          (batch ?? insert).run(...values);
          values.length = 0;
        }
      }
      for (let i = 0; i < values.length; i += fields.length)
        insert.run(...values.slice(i, i + fields.length));
    } else if (name !== 'blobs') throw new Error('Missing archived table: ' + name);
    for (const row of overlay?.values() ?? []) if (row.values) insert.run(...row.values);
  }
  if (
    startup &&
    String(db.prepare('SELECT CAST(COALESCE(MAX(position),0) AS TEXT) AS head FROM events').get()!.head) !==
      base.through
  )
    throw new Error('Archive event boundary differs from checkpoint');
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
  // SQLite exports copy their indexes directly from the restored schema.
  if (indexesFor === 'complete') {
    for (const index of indexes) db.exec(String(index.sql));
    return layout;
  }
  for (const [index, [, , columns]] of eventKeys.entries())
    db.exec('CREATE UNIQUE INDEX archive_event_key_' + index + ' ON events(' + columns + ')');
  for (const [index, { table, columns }] of keys.entries())
    db.exec('CREATE UNIQUE INDEX archive_row_key_' + index + ' ON ' + table + '(' + columns + ')');
  // These are disposable query tables. Explicit causal references use the
  // position PK, so only index the writable tail for new runs. Keep every
  // historical row available to export, rebuild and historical lookups.
  for (const index of indexesToBuild) {
    if (index.name === 'events_correlation_position' || index.name === 'events_causation') continue;
    // Timeline and history scans already have scope/position indexes.
    // Only index types used by point lookups and recovery across streams.
    if (index.name === 'events_type_position') {
      db.exec(
        String(index.sql) +
          " WHERE event_type='message.user.added' OR event_type='surface.compacted' OR event_type='run.failed' OR event_type='run.started' OR event_type='turn.paused' OR event_type='tool.approval.resolved' OR event_type='tool.call.requested'",
      );
    } else db.exec(String(index.sql));
  }
  return layout;
}
