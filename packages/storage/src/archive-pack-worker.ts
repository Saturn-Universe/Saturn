import { parentPort, workerData } from 'node:worker_threads';
import { stageImage } from './archive-image-cache.js';

const { file, key, fd, metadata } = workerData;
const digest = stageImage(file, key, fd, metadata);
if (digest) parentPort!.postMessage(digest);
