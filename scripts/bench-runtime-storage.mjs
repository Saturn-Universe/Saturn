// Usage after pnpm build: node scripts/bench-runtime-storage.mjs SNAPSHOT.sqlite [MIN_FACTOR]
// Accept a consistent snapshot of a finished workspace. Output contains metrics only.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { compactSqliteHistory, openSqliteStore } from '../packages/storage/dist/index.js';
import { openHistoryReader } from '../packages/storage/dist/archive-database.js';
import { Sqlite } from '../packages/storage/dist/driver.js';

function digestEvents(filename) {
  const db = openHistoryReader(filename);
  try {
    const hash = createHash('sha256');
    let events = 0;
    for (const row of db.prepare('SELECT * FROM events_decoded ORDER BY position').safeIntegers().iterate()) {
      hash.update(
        JSON.stringify(row, (_, value) => (typeof value === 'bigint' ? String(value) : value)) + '\n',
      );
      events++;
    }
    return { events, digest: hash.digest('hex') };
  } finally {
    db.close();
  }
}

async function measure(filename) {
  const start = performance.now();
  const store = await openSqliteStore({ filename, instanceId: randomUUID() });
  try {
    const opened = performance.now();
    const list = await store.sessionList({ type: 'session.list', limit: 50 });
    const listed = performance.now();
    const hash = createHash('sha256').update(JSON.stringify(list));
    for (const session of list)
      hash.update(
        JSON.stringify(
          await store.sessionHistory({ type: 'session.history', sessionId: session.id, limit: 25 }),
        ),
      );
    return {
      openMs: Math.round(opened - start),
      listMs: Math.round(listed - opened),
      historyMs: Math.round(performance.now() - listed),
      pages: list.length,
      digest: hash.digest('hex'),
    };
  } finally {
    await store.close();
  }
}

if (process.argv.length !== 3 && process.argv.length !== 4)
  throw new Error('Expected the path to a finished SQLite snapshot');
const minimum = Number(process.argv[3] ?? 0);
if (!Number.isFinite(minimum) || minimum < 0) throw new Error('Invalid minimum reduction factor');
const directory = await mkdtemp(path.join(tmpdir(), 'saturn-storage-benchmark-'));
try {
  const baseline = path.join(directory, 'baseline.sqlite');
  const packed = path.join(directory, 'compact.sqlite');
  const src = new Sqlite(path.resolve(process.argv[2]), { readonly: true, fileMustExist: true });
  try {
    await src.backup(baseline);
  } finally {
    src.close();
  }
  const originalBytes = (await stat(baseline)).size;
  const before = digestEvents(baseline);
  const built = await compactSqliteHistory(baseline, packed);
  assert.deepEqual(digestEvents(packed), before);
  const original = await measure(baseline);
  const compact = await measure(packed);
  assert.equal(original.digest, compact.digest);
  const compactBytes = (await stat(packed)).size;
  console.log(
    JSON.stringify(
      {
        ...before,
        through: built.through,
        originalBytes,
        compactBytes,
        factor: originalBytes / compactBytes,
        original,
        compact,
      },
      null,
      2,
    ),
  );
  assert.ok(originalBytes / compactBytes >= minimum, 'Disk reduction below the requested minimum');
} finally {
  await rm(directory, { recursive: true, force: true });
}
