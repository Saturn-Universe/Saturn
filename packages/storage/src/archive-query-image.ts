import { parentPort, workerData } from 'node:worker_threads';
import { Sqlite } from './driver.js';

const db = new Sqlite(workerData as string, { readonly: true, fileMustExist: true });
try {
  const view = db.serialize();
  // sqlite3_deserialize() needs a rollback-journal header for an in-memory database.
  view[18] = view[19] = 1;
  const pages = Uint8Array.from(view);
  parentPort!.postMessage(pages, [pages.buffer]);
} finally {
  db.close();
}
