import type { ArchiveReader } from './archive-values.js';
import type { Database, SqlValue } from './driver.js';

const fields = [
  'archive_rowid',
  'position',
  'event_id',
  'envelope_version',
  'event_type',
  'event_version',
  'workspace_id',
  'scope_kind',
  'session_id',
  'run_id',
  'agent_id',
  'agent_session_id',
  'stream_id',
  'stream_seq',
  'occurred_at',
  'recorded_at',
  'correlation_id',
  'causation_id',
  'command_id',
  'command_hash',
  'command_event_index',
  'command_event_count',
  'actor_json',
  'traceparent',
  'links_json',
  'payload_json',
] as const;
const col = Object.fromEntries(fields.map((name, i) => [name, i])) as Record<(typeof fields)[number], number>;
export const eventPayloadColumn = col.payload_json;

// For immutable events a single row token in recorded_at addresses the
// whole envelope. Live rows never use this encoding. Keep hot filters,
// clocks, stream/command identity and foreign key targets native.
const indirect = [
  'workspace_id',
  'agent_id',
  'recorded_at',
  'correlation_id',
  'causation_id',
  'command_hash',
  'actor_json',
  'traceparent',
  'links_json',
];

export function eventView(db: Database, cutoff: bigint) {
  const sql = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='events_decoded'").get()!.sql);
  const pending = new Set(indirect);
  const call = 'saturn_decode_event(e.payload_json,b.zstd)';
  if (!sql.includes(call)) throw new Error('Unsupported event payload');
  const view = sql
    .replace(
      call,
      `CASE WHEN e.position<=${cutoff} AND e.event_type!='message.user.added' THEN saturn_row_payload(CAST(e.recorded_at AS INTEGER)) ELSE ${call} END`,
    )
    .replace(/e\.([a-z_]+)/g, (text: string, field: string) => {
      if (!pending.delete(field)) return text;
      return `CASE WHEN e.position<=${cutoff} THEN saturn_column(CAST(e.recorded_at AS INTEGER),${col[field as keyof typeof col]}) ELSE ${text} END AS ${field}`;
    });
  if (pending.size) throw new Error('Unsupported event view');
  db.exec('DROP VIEW events_decoded;' + view);
}

export function indexEvents(
  db: Database,
  reader: ArchiveReader,
  range: { start: number; count: number; columns: string[] },
  unpack: (value: unknown) => SqlValue,
  sessionTimes: Record<string, string>,
) {
  if (range.columns.join(',') !== fields.join(',')) throw new Error('Unsupported event layout');
  const prefix = 'INSERT INTO events(' + fields.slice(1).join(',') + ') VALUES ';
  // Constant placeholders satisfy the SQL layout without binding the
  // same values for each historical row. The view never returns them.
  const constants: Partial<Record<keyof typeof col, string>> = {
    correlation_id: "''",
    causation_id: 'NULL',
    command_hash: "''",
    actor_json: "'{}'",
    traceparent: 'NULL',
    links_json: "'[]'",
  };
  const tuple =
    '(' +
    fields
      .slice(1)
      .map((key) => constants[key] ?? '?')
      .join(',') +
    ')';
  const width = tuple.split('?').length - 1;
  const insert = db.prepare(prefix + tuple);
  const batch = db.prepare(prefix + Array(32).fill(tuple).join(','));
  const values: SqlValue[] = [];
  const last: number[] = [];
  const cells: SqlValue[] = [];
  function read(row: number, index: number) {
    const token = reader.column(row, index);
    if (last[index] !== token) {
      last[index] = token;
      cells[index] = unpack(reader.get(token));
    }
    return cells[index]!;
  }
  function json(row: number, index: number) {
    const token = reader.column(row, index);
    if (last[index] === token) return;
    const text = read(row, index);
    if (typeof text !== 'string') throw new Error('Invalid archived JSON');
    JSON.parse(text);
  }
  for (let i = range.start; i < range.start + range.count; i++) {
    const row = reader.roots[i]!;
    const payload = reader.column(row, col.payload_json);
    const workspace = reader.column(row, col.workspace_id),
      agent = reader.column(row, col.agent_id);
    if (
      !reader.hasToken(payload) ||
      reader.column(row, col.archive_rowid) !== reader.column(row, col.position) ||
      !reader.isText(workspace, false) ||
      !reader.isText(agent, true) ||
      !reader.isText(reader.column(row, col.recorded_at), false) ||
      !reader.isText(reader.column(row, col.correlation_id), false) ||
      !reader.isText(reader.column(row, col.causation_id), true) ||
      !reader.isText(reader.column(row, col.command_hash), false) ||
      !reader.isText(reader.column(row, col.traceparent), true)
    )
      throw new Error('Invalid archived event');
    json(row, col.actor_json);
    json(row, col.links_json);
    const scope = read(row, col.scope_kind),
      session = read(row, col.session_id),
      time = read(row, col.occurred_at),
      type = read(row, col.event_type);
    if (
      typeof session === 'string' &&
      typeof time === 'string' &&
      (sessionTimes[session] === undefined || sessionTimes[session]! < time)
    )
      sessionTimes[session] = time;

    // Keep scope checks intact: workspace streams compare the actual
    // workspace ID, other scopes check agent presence (not its value).
    values.push(
      read(row, col.position),
      read(row, col.event_id),
      read(row, col.envelope_version),
      type,
      read(row, col.event_version),
      scope === 'workspace' ? read(row, col.workspace_id) : '',
      scope,
      session,
      read(row, col.run_id),
      reader.isText(agent, false) ? '' : null,
      read(row, col.agent_session_id),
      read(row, col.stream_id),
      read(row, col.stream_seq),
      time,
      String(row),
      read(row, col.command_id),
      read(row, col.command_event_index),
      read(row, col.command_event_count),
      type === 'message.user.added' ? JSON.stringify(reader.get(payload)) : '{}',
    );
    if (values.length === 32 * width) {
      batch.run(...values);
      values.length = 0;
    }
  }
  for (let i = 0; i < values.length; i += width) insert.run(...values.slice(i, i + width));
}
