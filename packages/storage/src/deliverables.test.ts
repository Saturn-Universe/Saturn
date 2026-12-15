import { afterEach, beforeEach, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, link } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { saveDeliverables, listDeliveries, verifyDelivery } from './deliverables.js';
import { removeSandboxWorkDir } from './workspace-paths.js';

let data: string;
let work: string;
const owner = { runId: 'run', sessionId: 'session', agentSessionId: 'worker', memberId: 'review' };
beforeEach(async () => {
  data = await mkdtemp(path.join(tmpdir(), 'test-output-'));
  work = path.join(data, 'slot', 'work');
  await mkdir(path.join(work, 'reports'), { recursive: true });
});
afterEach(async () => {
  await rm(data, { recursive: true, force: true });
});

it('deduplicates retry and two owners while keeping a byte-exact stream and refusing export conflicts', async () => {
  const payload = Buffer.alloc(129 * 1024 + 1, 53);
  await writeFile(path.join(work, 'reports', 'large.bin'), payload);
  await writeFile(path.join(work, 'notes.txt'), 'private scratch');
  const save = () => saveDeliverables(data, work, owner, 'cancelled', ['reports']);
  const id = await save();
  expect(await save()).toEqual(id);
  await saveDeliverables(data, work, { ...owner, memberId: 'other' }, 'failed', ['reports']);
  expect(await readdir(path.join(data, 'artifacts', 'sha256'))).toHaveLength(1);
  const records = [];
  for await (const receipt of listDeliveries(data)) records.push(receipt);
  expect(records).toHaveLength(2);
  expect(records[0]?.files).toHaveLength(1);
  const dest = path.join(data, 'out');
  await verifyDelivery(data, id!, dest);
  const file = path.join(dest, 'reports', 'large.bin');
  expect((await readFile(file)).equals(payload)).toBe(true);
  await writeFile(file, 'user edit');
  await expect(verifyDelivery(data, id!, dest)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readFile(file, 'utf8')).toBe('user edit');
  await expect(verifyDelivery(data, '../bad')).rejects.toThrow();
});

it('never discards a pending or corrupt working copy', async () => {
  const file = path.join(work, 'reports', 'notes.md');
  await writeFile(file, 'original');
  const id = await saveDeliverables(data, work, owner, 'completed', ['reports']);
  const record = await verifyDelivery(data, id!);
  const blob = path.join(data, 'artifacts', 'sha256', record.files[0]!.sha256);
  await writeFile(blob, 'damaged');
  for (const outputState of ['pending', 'verified']) {
    await expect(
      removeSandboxWorkDir(data, data, path.dirname(work), { outputState, outputId: id }),
    ).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('original');
  }
  await expect(saveDeliverables(data, work, owner, 'completed', ['reports'])).rejects.toThrow();
});

it('rejects hardlinks and protected files without a receipt', async () => {
  const file = path.join(work, 'source');
  await writeFile(file, 'private');
  await link(file, path.join(work, 'reports', 'alias'));
  await expect(saveDeliverables(data, work, owner, 'completed', ['reports'])).rejects.toThrow();
  await expect(saveDeliverables(data, work, owner, 'completed', ['..'])).rejects.toThrow();
  expect((await listDeliveries(data).next()).done).toBe(true);
});
