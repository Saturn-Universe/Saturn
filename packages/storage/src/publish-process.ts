import { parentPort, workerData } from 'node:worker_threads';
import { installPreparedHistory } from './compact-history.js';

const { filename, staged, head, epoch } = workerData as {
  filename: string;
  staged: string;
  head: string;
  epoch: number;
};
installPreparedHistory(filename, staged, head, epoch, false);
parentPort!.postMessage(true);
