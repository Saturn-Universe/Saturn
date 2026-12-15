import { createHash } from 'node:crypto';
import { inventory } from './copy-inventory.js';
import { upgradeDeliveryNames, readDelivery } from './deliverables.js';
import { afterEach, beforeEach, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, link } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { saveDeliverables, listDeliveries, verifyDelivery, recoverWorkingFile } from './deliverables.js';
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

it('rescues a selected regular file without clearing the hold or creating a receipt', async () => {
  const file = path.join(work, 'reports', 'draft.md');
  const dest = path.join(data, 'recovered');
  await writeFile(file, 'draft');
  const record = await recoverWorkingFile(work, 'reports/draft.md', dest);
  expect(record.size).toBe(5);
  expect(await readFile(path.join(dest, 'reports', 'draft.md'), 'utf8')).toBe('draft');
  await expect(recoverWorkingFile(work, 'reports/draft.md', dest)).rejects.toMatchObject({ code: 'EEXIST' });
  await expect(recoverWorkingFile(work, 'reports/draft.md', path.join(work, 'nested'))).rejects.toThrow();
  for (const input of ['../outside', '.env.local', '/outside', 'reports/../draft.md', 'reports\\draft.md']) {
    await expect(recoverWorkingFile(work, input, path.join(data, 'new'))).rejects.toThrow();
  }
  await link(file, path.join(work, 'alias'));
  await expect(recoverWorkingFile(work, 'alias', path.join(data, 'linked'))).rejects.toThrow();
  expect(await readFile(file, 'utf8')).toBe('draft');
  expect((await listDeliveries(data).next()).done).toBe(true);
});

it('allows partial browsing without silently ignoring damaged receipts for accounting', async () => {
  await writeFile(path.join(work, 'reports', 'one.txt'), 'ok');
  const id = await saveDeliverables(data, work, owner, 'completed', ['reports']);
  const broken = path.join(data, 'deliveries', '0'.repeat(64) + '.json');
  await writeFile(broken, 'damaged');
  async function ids(onInvalid?: () => void) {
    const values = [];
    for await (const receipt of listDeliveries(data, onInvalid)) values.push(receipt.id);
    return values;
  }
  await expect(ids()).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });
  let skipped = 0;
  expect(await ids(() => skipped++)).toEqual([id]);
  expect(skipped).toBe(1);
  const signal = AbortSignal.abort();
  await expect(listDeliveries(data, () => {}, signal).next()).rejects.toBe(signal.reason);
  expect(await readFile(broken, 'utf8')).toBe('damaged');
});

it('refuses to release a copy on the strength of another owner’s verified receipt', async () => {
  const file = path.join(work, 'reports', 'x');
  await writeFile(file, 'only copy');
  const outputId = await saveDeliverables(data, work, owner, 'completed', ['reports']);
  const record = { ...owner, outputId, outputState: 'verified' };
  for (const other of [
    { memberId: 'other' },
    { runId: 'other' },
    { agentSessionId: 'other' },
    { sessionId: 'other' },
  ]) {
    await expect(
      removeSandboxWorkDir(data, data, path.dirname(work), { ...record, ...other }),
    ).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('only copy');
  }
  await removeSandboxWorkDir(data, data, path.dirname(work), record);
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps receipt IDs, sizes and bytes across mixed versions and repeated upgrades', async () => {
  const dir = path.join(data, 'deliveries');
  await mkdir(dir);
  const body = JSON.stringify({ ...owner, status: 'completed', files: [] });
  const id = createHash('sha256').update(body).digest('hex');
  await writeFile(path.join(dir, id + '.json'), body);
  await writeFile(path.join(work, 'reports', 'x'), 'ok');
  const next = await saveDeliverables(data, work, { ...owner, sessionId: 'other' }, 'completed', ['reports']);
  async function page(session: string) {
    const ids = [];
    for await (const r of listDeliveries(data, undefined, undefined, session)) ids.push(r.id);
    return ids;
  }
  expect(await page('session')).toEqual([id]);
  expect(await page('other')).toEqual([next]);
  expect((await readDelivery(data, id, 'session')).id).toBe(id);
  await expect(readDelivery(data, id, 'other')).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });
  expect(await upgradeDeliveryNames(data)).toEqual({ upgraded: 1 });
  expect(await upgradeDeliveryNames(data)).toEqual({ upgraded: 0 });
  expect((await readDelivery(data, id)).id).toBe(id);
  expect((await readDelivery(data, id, 'session')).id).toBe(id);
  const names = await readdir(dir);
  expect(names).toHaveLength(2);
  expect(names.every((n) => n.length === 69)).toBe(true);
  expect(await Promise.all(names.map((n) => readFile(path.join(dir, n), 'utf8')))).toContain(body);
  expect(await page('unknown')).toEqual([]);
  let checks = 0;
  await expect(
    upgradeDeliveryNames(data, true, () => {
      if (++checks === 2) throw new Error('lost ownership');
    }),
  ).rejects.toThrow('lost ownership');
  expect(await page('session')).toEqual([id]);
  expect(await page('other')).toEqual([next]);
  expect(await upgradeDeliveryNames(data, true)).toEqual({ upgraded: 1 });
  expect((await readdir(dir)).sort()).toEqual([id + '.json', next + '.json'].sort());
});
it('holds stopped copies at the quota and resumes when verified without deleting originals', async () => {
  const slot = path.join(data, 'sandboxes', 'run', 'main');
  const copy = path.join(slot, 'work');
  await mkdir(copy, { recursive: true });
  await writeFile(path.join(copy, 'file'), 'kept');
  const meta = path.join(slot, 'meta.json');
  await writeFile(meta, JSON.stringify({ ...owner, status: 'failed', outputState: 'pending' }));
  for (let pass = 0; pass < 2; pass++)
    await expect(inventory(data, data, false, 4)).rejects.toMatchObject({
      code: 'SANDBOX_DISK_LIMIT_EXCEEDED',
    });
  await writeFile(meta, JSON.stringify({ ...owner, status: 'failed', outputState: 'verified' }));
  await expect(inventory(data, data, false, 4)).resolves.toEqual([]);
  expect(await readFile(path.join(copy, 'file'), 'utf8')).toBe('kept');
});
it('fails before publishing an oversized output and deduplicates concurrent retries', async () => {
  await writeFile(path.join(work, 'reports', 'data'), '12345');
  await expect(
    saveDeliverables(data, work, owner, 'failed', ['reports'], undefined, 4),
  ).rejects.toMatchObject({ code: 'SANDBOX_DISK_LIMIT_EXCEEDED' });
  const save = () => saveDeliverables(data, work, owner, 'failed', ['reports']);
  const [a, b] = await Promise.all([save(), save()]);
  expect(a).toEqual(b);
  expect((await verifyDelivery(data, a!)).files).toHaveLength(1);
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
