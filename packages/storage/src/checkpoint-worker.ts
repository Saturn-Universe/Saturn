import { parentPort, workerData } from 'node:worker_threads';
import { Sqlite } from './driver.js';
import { databaseHead, replayTail } from './event-log.js';
import {
  readCheckpoint,
  encodeProjectionCheckpoint,
  type CheckpointData,
  type CheckpointTarget,
} from './projection-checkpoint.js';

export type CheckpointReply = { data: CheckpointData } | { error: string };

const port = parentPort!;
port.on('message', (target: CheckpointTarget) => {
  try {
    const db = new Sqlite(workerData as string, { readonly: true, fileMustExist: true });
    let state;
    try {
      db.pragma('busy_timeout=5000');
      state = db.transaction(() => {
        const { state: base } = readCheckpoint(db, target.generation, databaseHead(db));
        return replayTail(db, base, target.position);
      })();
    } finally {
      db.close();
    }
    // The WAL read transaction is already released before encoding the snapshot.
    const data = encodeProjectionCheckpoint(state, target.generation);
    const compressed = Uint8Array.from(data.compressed);
    port.postMessage({ data: { ...data, compressed } } satisfies CheckpointReply, [compressed.buffer]);
  } catch (error) {
    port.postMessage({
      error: error instanceof Error ? error.message : String(error),
    } satisfies CheckpointReply);
  }
});
