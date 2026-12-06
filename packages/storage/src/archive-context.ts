import type { ProjectionState } from '@saturn-universe/projections';
import type { Database } from './driver.js';

export interface ArchiveContext {
  readonly base: ProjectionState;
  readonly stateHash: string;
}
export const archiveContexts = new WeakMap<Database, ArchiveContext>();
export const archivedCheckpoint = '"saturn-archive-checkpoint-v1"';
