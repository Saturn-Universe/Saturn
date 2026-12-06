import { MAX_SESSION_LIST_LIMIT, terminalRunEventTypes } from '@saturn-universe/core';
import type { RuntimeEvent, SessionListItem } from '@saturn-universe/core';
import type { ProjectionState } from '@saturn-universe/projections';
import type { Database } from './driver.js';
import { readSessionList } from './queries.js';

export const previewSchema = `CREATE TABLE saturn_session_preview (
  session_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, ordinal INTEGER NOT NULL, item TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX saturn_preview_order ON saturn_session_preview(updated_at DESC,ordinal DESC);`;

export interface PreviewRow {
  item: SessionListItem;
  ordinal: bigint;
}
export function previewRows(
  db: Database,
  state: ProjectionState,
  generation: number,
  ids: string[],
): PreviewRow[] {
  const result: PreviewRow[] = [];
  const order = db
    .prepare('SELECT rowid AS ordinal FROM sessions WHERE generation=? AND session_id=?')
    .safeIntegers();
  for (let i = 0; i < ids.length; i += MAX_SESSION_LIST_LIMIT) {
    const items = readSessionList(
      db,
      state,
      generation,
      { type: 'session.list', limit: MAX_SESSION_LIST_LIMIT },
      ids.slice(i, i + MAX_SESSION_LIST_LIMIT),
    );
    for (const item of items)
      result.push({ item, ordinal: order.get(generation, item.id)!.ordinal as bigint });
  }
  return result;
}

export function savePreviewRows(db: Database, rows: PreviewRow[], prefix: '' | 'durable.') {
  const upsert = db.prepare(
    'INSERT INTO ' +
      prefix +
      'saturn_session_preview VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET updated_at=excluded.updated_at,ordinal=excluded.ordinal,item=excluded.item',
  );
  for (const { item, ordinal } of rows) upsert.run(item.id, item.updatedAt, ordinal, JSON.stringify(item));
}

const summaryEvents = new Set<string>([
  'session.created',
  'session.agent.bound',
  'session.mode.selected',
  'session.archived',
  'run.created',
  'run.agent.attached',
  'run.started',
  'run.paused',
  'run.resumed',
  'run.cancel_requested',
  'message.user.added',
  ...terminalRunEventTypes,
]);

// Most commits only advance a session timestamp. Refresh its complete summary
// when a lifecycle or input event changes the fields presented by resume.
export function updatePackedPreview(
  db: Database,
  state: ProjectionState,
  generation: number,
  events: RuntimeEvent[],
) {
  const changed = new Set<string>();
  const times = new Map<string, string>();
  let newRoot = false;
  for (const event of events) {
    if (event.type === 'workspace.created') newRoot = true;
    if (!('sessionId' in event.scope) || !event.scope.sessionId) continue;
    const id = event.scope.sessionId;
    if (summaryEvents.has(event.type)) changed.add(id);
    if ((times.get(id) ?? '') < event.occurredAt) times.set(id, event.occurredAt);
  }
  if (changed.size) savePreviewRows(db, previewRows(db, state, generation, [...changed]), 'durable.');
  const update = db.prepare(
    'UPDATE durable.saturn_session_preview SET updated_at=max(updated_at,?) WHERE session_id=?',
  );
  for (const [id, time] of times) if (!changed.has(id)) update.run(time, id);
  if (newRoot)
    db.prepare('UPDATE durable.saturn_archive_status SET roots=? WHERE id=1').run(
      JSON.stringify(Object.values(state.workspaces).map((row) => row.rootUri)),
    );
}
