import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { compactSqliteHistory, installPreparedHistory, reclaimArchivedPages } from './compact-history.js';

const [filename, requestedEpoch, requestedHead] = process.argv.slice(2);
if (!filename || !requestedEpoch || !requestedHead || !process.send)
  throw new Error('Missing compaction request');
let decision: 'discard' | 'installed' | 'closed' | undefined;
let signal!: () => void;
const decided = new Promise<void>((resolve) => {
  signal = resolve;
});
process.on('message', (message) => {
  if (message === 'installed' || message === 'discard' || message === 'closed') {
    decision ??= message;
    signal();
  }
});
process.on('disconnect', () => {
  decision ??= 'closed';
  signal();
});
if (!process.connected) {
  decision = 'closed';
  signal();
}
const directory = await mkdtemp(path.join(path.dirname(filename), '.saturn-history-'));
const staged = path.join(directory, 'candidate.sqlite');
try {
  const packed = await compactSqliteHistory(filename, staged);
  if (
    packed.epoch === Number(requestedEpoch) &&
    packed.through === requestedHead &&
    packed.bytes < packed.originalBytes
  ) {
    if (process.connected && !decision)
      process.send(
        { staged, head: packed.through, epoch: packed.epoch, stateHash: packed.stateHash },
        undefined,
        {},
        () => {},
      );
    await decided;
    if (decision === 'installed') await reclaimArchivedPages(filename);
    if (decision === 'closed') installPreparedHistory(filename, staged, packed.through, packed.epoch);
  }
} catch (error) {
  if (process.connected)
    process.send({ error: error instanceof Error ? error.message : String(error) }, undefined, {}, () => {});
} finally {
  if (process.connected) process.disconnect();
  await rm(directory, { recursive: true, force: true });
}
