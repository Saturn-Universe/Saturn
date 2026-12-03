import { parentPort, workerData } from 'node:worker_threads';
import { Sqlite } from './driver.js';
import { databaseHead, replayTail } from './event-log.js';
import {
  readCheckpoint,
  snapshotDigest,
  type CheckpointData,
  type CheckpointTarget,
} from './projection-checkpoint.js';
import { compressStoredJson } from './stored-json.js';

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
    const serialized = Buffer.from(JSON.stringify(state));
    const digest = snapshotDigest(serialized);
    const compressed = Uint8Array.from(compressStoredJson(serialized));
    port.postMessage(
      { data: { ...target, compressed, digest, bytes: serialized.length } } satisfies CheckpointReply,
      [compressed.buffer],
    );
  } catch (error) {
    port.postMessage({
      error: error instanceof Error ? error.message : String(error),
    } satisfies CheckpointReply);
  }
});
