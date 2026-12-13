import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { workspaceDataDir } from './workspace-paths.js';
import { DEFAULT_SESSION_LIST_LIMIT, sameWorkspaceRootUri } from '@saturn-universe/core';
import type { SessionListItem, WorkspaceId } from '@saturn-universe/core';
import { coreProjectionName, coreProjectionVersion } from '@saturn-universe/projections';
import { decodeEventPayload } from './stored-json.js';
import { supportsSessionPreview } from './database-schema.js';
import { readSessionList } from './queries.js';

export type SessionPreviewErrorCode =
  | 'SESSION_PREVIEW_UNREADABLE'
  | 'SESSION_PREVIEW_LOCKED'
  | 'SESSION_PREVIEW_CORRUPT'
  | 'SESSION_PREVIEW_UNSUPPORTED'
  | 'SESSION_PREVIEW_WORKSPACE_MISMATCH';

export class SessionPreviewError extends Error {
  constructor(
    readonly code: SessionPreviewErrorCode,
    cause?: unknown,
    readonly dataDir?: string,
  ) {
    super(code, { cause });
  }
}

export function readWorkspaceSessionPreview(
  root: string,
  offset = 0,
): readonly SessionListItem[] | undefined {
  try {
    if (!Number.isSafeInteger(offset) || offset < 0) return undefined;
    return readSnapshot(root, DEFAULT_SESSION_LIST_LIMIT, offset);
  } catch {
    // The interactive preview can defer to normal Host startup and recovery.
    return undefined;
  }
}

/** Read one committed snapshot without acquiring a Host lease or running migrations. */
export async function readOfflineWorkspaceSessions(
  root: string,
  limit: number,
): Promise<readonly SessionListItem[]> {
  const retryDelays = [25, 50];
  for (let attempt = 0; ; attempt++) {
    try {
      return readSnapshot(root, limit);
    } catch (cause) {
      const error = classifyPreviewError(cause);
      const wait = retryDelays[attempt];
      if (error.code !== 'SESSION_PREVIEW_LOCKED' || wait === undefined) throw error;
      await delay(wait);
    }
  }
}

function readSnapshot(root: string, limit: number, offset = 0): readonly SessionListItem[] {
  const workspace = realpathSync.native(root);
  const dataDir = workspaceDataDir(workspace);
  const filename = path.join(dataDir, 'runtime.sqlite');
  try {
    const file = lstatSync(filename, { throwIfNoEntry: false });
    if (!file) {
      // Legacy histories are normally located by their main database file.
      const legacy = path.join(workspace, '.saturn', 'runtime.sqlite');
      for (const candidate of new Set([filename, legacy])) {
        const wal = lstatSync(candidate + '-wal', { throwIfNoEntry: false });
        if (wal && (!wal.isFile() || wal.size > 0))
          throw new SessionPreviewError(
            'SESSION_PREVIEW_UNREADABLE',
            { code: 'ENOENT' },
            path.dirname(candidate),
          );
      }
      return [];
    }
    if (!file.isFile()) throw new SessionPreviewError('SESSION_PREVIEW_UNREADABLE', undefined, dataDir);
    return readDatabase(filename, pathToFileURL(workspace).href, limit, offset);
  } catch (cause) {
    throw classifyPreviewError(cause, dataDir);
  }
}

function readDatabase(
  filename: string,
  rootUri: string,
  limit: number,
  offset: number,
): readonly SessionListItem[] {
  // Include committed WAL frames in the snapshot. SQLite may need to create sidecars for the read.
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 0 });
  try {
    db.function('saturn_decode_event', { deterministic: true }, (value, blob) =>
      decodeEventPayload(String(value), blob instanceof Uint8Array ? Buffer.from(blob) : null),
    );
    db.exec('BEGIN');
    const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'");
    if (hasTable.get('saturn_archive_status')) {
      const snapshot = db.prepare('SELECT roots FROM saturn_archive_status WHERE id=1').get();
      if (!snapshot) throw new SessionPreviewError('SESSION_PREVIEW_CORRUPT');
      const roots: unknown = JSON.parse(String(snapshot.roots));
      if (!Array.isArray(roots) || !roots.every((root) => typeof root === 'string'))
        throw new SessionPreviewError('SESSION_PREVIEW_CORRUPT');
      if (roots.length && (roots.length !== 1 || !sameWorkspaceRootUri(roots[0]!, rootUri)))
        throw new SessionPreviewError('SESSION_PREVIEW_WORKSPACE_MISMATCH');
      return db
        .prepare(
          'SELECT updated_at,item FROM saturn_session_preview ORDER BY updated_at DESC,ordinal DESC LIMIT ? OFFSET ?',
        )
        .all(limit, offset)
        .map((row) => ({
          ...(JSON.parse(String(row.item)) as SessionListItem),
          updatedAt: String(row.updated_at),
        }));
    }
    if (!hasTable.get('schema_migrations') || !supportsSessionPreview(db))
      throw new SessionPreviewError('SESSION_PREVIEW_UNSUPPORTED');
    const active = db
      .prepare(
        `SELECT g.generation, g.versions_json, g.through_position=0 AS empty_log FROM projection_meta m
         JOIN projection_generations g ON g.generation=m.active_generation
         WHERE m.singleton=1 AND g.status='active'
         AND g.through_position=(SELECT COALESCE(MAX(position),0) FROM events)`,
      )
      .get();
    if (!active || JSON.parse(String(active.versions_json))?.[coreProjectionName] !== coreProjectionVersion)
      throw new SessionPreviewError('SESSION_PREVIEW_UNSUPPORTED');
    const generation = Number(active.generation);
    const roots = db
      .prepare('SELECT workspace_id,root_uri FROM workspaces WHERE generation=? LIMIT 2')
      .all(generation);
    if (!roots.length) {
      if (active.empty_log === 1) return [];
      throw new SessionPreviewError('SESSION_PREVIEW_CORRUPT');
    }
    const row = roots[0]!;
    if (roots.length !== 1 || !sameWorkspaceRootUri(String(row.root_uri), rootUri))
      throw new SessionPreviewError('SESSION_PREVIEW_WORKSPACE_MISMATCH');
    return readSessionList(db, undefined, generation, {
      type: 'session.list',
      workspaceId: row.workspace_id as WorkspaceId,
      limit,
      offset,
    });
  } finally {
    db.close();
  }
}

function classifyPreviewError(cause: unknown, dataDir?: string): SessionPreviewError {
  if (cause instanceof SessionPreviewError) return cause;
  if (cause instanceof SyntaxError) return new SessionPreviewError('SESSION_PREVIEW_CORRUPT', cause);
  const error = cause as { code?: string; errcode?: number; path?: string } | undefined;
  if (error?.code === 'ERR_SQLITE_ERROR' && error.errcode !== undefined) {
    switch (error.errcode & 0xff) {
      case 5: // SQLITE_BUSY
      case 6: // SQLITE_LOCKED
        return new SessionPreviewError('SESSION_PREVIEW_LOCKED', cause);
      case 1: // SQLITE_ERROR, such as a missing table in a supported schema
      case 11: // SQLITE_CORRUPT
      case 26: // SQLITE_NOTADB
        return new SessionPreviewError('SESSION_PREVIEW_CORRUPT', cause);
    }
  }
  const failedPath = error?.path;
  const directory =
    typeof failedPath === 'string' && /^runtime\.sqlite(?:-wal)?$/.test(path.basename(failedPath))
      ? path.dirname(failedPath)
      : dataDir;
  return new SessionPreviewError('SESSION_PREVIEW_UNREADABLE', cause, directory);
}
