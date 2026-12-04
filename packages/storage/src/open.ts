import { openSqliteWorkerStore } from './store.js';
import type { SqliteStore, SqliteStoreOptions } from './store.js';

export const openSqliteStore: (options: SqliteStoreOptions) => Promise<SqliteStore> = openSqliteWorkerStore;
