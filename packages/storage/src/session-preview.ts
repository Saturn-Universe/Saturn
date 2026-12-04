import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { sameWorkspaceRootUri } from '@saturn-universe/core';
import type { SessionListItem, WorkspaceId } from '@saturn-universe/core';
import { coreProjectionName, coreProjectionVersion } from '@saturn-universe/projections';
import { decodeEventPayload } from './stored-json.js';
import { hasCurrentDatabaseSchema } from './database-schema.js';
import { readSessionList } from './queries.js';

/** Read one committed snapshot without acquiring a Host lease or running migrations. */
export function readWorkspaceSessionPreview(root: string): readonly SessionListItem[] | undefined {
  let db: DatabaseSync | undefined;
  try {
    const workspace = realpathSync.native(root);
    const filename = path.join(workspace, '.saturn', 'runtime.sqlite');
    const file = lstatSync(filename, { throwIfNoEntry: false });
    if (!file) return [];
    if (!file.isFile()) return undefined;
    db = new DatabaseSync(filename, { readOnly: true, timeout: 0 });
    db.function('saturn_decode_event', { deterministic: true }, (value, blob) =>
      decodeEventPayload(String(value), blob instanceof Uint8Array ? Buffer.from(blob) : null),
    );
    db.exec('BEGIN');
    if (!hasCurrentDatabaseSchema(db)) return undefined;
    const active = db
      .prepare(
        `SELECT g.generation, g.versions_json, g.through_position=0 AS empty_log FROM projection_meta m
         JOIN projection_generations g ON g.generation=m.active_generation
         WHERE m.singleton=1 AND g.status='active'
         AND g.through_position=(SELECT COALESCE(MAX(position),0) FROM events)`,
      )
      .get();
    if (!active || JSON.parse(String(active.versions_json))[coreProjectionName] !== coreProjectionVersion)
      return undefined;
    const generation = Number(active.generation);
    const roots = db
      .prepare('SELECT workspace_id,root_uri FROM workspaces WHERE generation=? LIMIT 2')
      .all(generation);
    if (!roots.length) return active.empty_log === 1 ? [] : undefined;
    const row = roots[0]!;
    if (roots.length !== 1 || !sameWorkspaceRootUri(String(row.root_uri), pathToFileURL(workspace).href))
      return undefined;
    return readSessionList(db, undefined, generation, {
      type: 'session.list',
      workspaceId: row.workspace_id as WorkspaceId,
    });
  } catch {
    // Locked, old, or damaged stores require the normal Host startup and recovery path.
    return undefined;
  } finally {
    db?.close();
  }
}
