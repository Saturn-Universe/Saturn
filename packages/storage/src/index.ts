import { openSqliteWorkerStore } from './store.js';
import type { SqliteStore, SqliteStoreOptions } from './store.js';

export type { RunDetails } from './queries.js';
export type { SessionExportPage, SessionExportRecord } from '@saturn-universe/core';
export type {
  SessionDetails,
  SessionListItem,
  SessionUsageBucket,
  SessionUsageSummary,
} from '@saturn-universe/core';
export { restoreSqliteBackup } from './restore.js';
export { readWorkspaceSessionPreview } from './session-preview.js';
export {
  LocalArtifactStore,
  createArtifactStore,
  collectArtifactRefs,
  artifactBundlePath,
} from './artifacts.js';
export type { SqliteStore } from './store.js';
export const openSqliteStore: (options: SqliteStoreOptions) => Promise<SqliteStore> = openSqliteWorkerStore;
