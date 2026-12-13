import { parentPort, workerData } from 'node:worker_threads';
import { encodeDelta } from './checkpoint-frames.js';
import { openHistoryReader } from './archive-database.js';
import { archiveContexts } from './archive-context.js';
import { databaseHead, replayTail } from './event-log.js';
import {
  readCheckpoint,
  snapshotDigest,
  encodeProjectionCheckpoint,
  type CheckpointData,
  type CheckpointTarget,
} from './projection-checkpoint.js';

export type CheckpointReply = { data: CheckpointData } | { error: string };

export type CheckpointRequest = CheckpointTarget & {
  delta?: { changes: Record<string, unknown>; hash: string };
};

function prepare(target: CheckpointRequest): CheckpointData {
  if (target.delta) {
    const { compressed, bytes } = encodeDelta(target.delta.changes, target.delta.hash);
    return {
      generation: target.generation,
      position: target.position,
      compressed,
      bytes,
      digest: snapshotDigest(compressed),
    };
  }
  const db = openHistoryReader(workerData as string);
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
  return encodeProjectionCheckpoint(state, target.generation, archiveContexts.get(db));
}

const port = parentPort!;
port.on('message', (target: CheckpointRequest) => {
  try {
    const data = prepare(target);
    const compressed = Uint8Array.from(data.compressed);
    port.postMessage({ data: { ...data, compressed } } satisfies CheckpointReply, [compressed.buffer]);
  } catch (error) {
    port.postMessage({
      error: error instanceof Error ? error.message : String(error),
    } satisfies CheckpointReply);
  }
});
