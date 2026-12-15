// No model, network, user database or application cache. Both readers run in
// fresh processes on the same receipts before and after an in-place upgrade.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { opendir, mkdir, mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionDeliverySummary } from '../apps/cli/dist/artifacts-cli.js';
import { workspaceDataDir } from '../packages/storage/dist/workspace-paths.js';
import { upgradeDeliveryNames } from '../packages/storage/dist/deliverables.js';

if (process.argv[2] === 'read') {
  const root = process.argv[3];
  const times = {};
  for (const session of ['s0', 's1', 's2', 'empty']) {
    const start = performance.now();
    const result = await sessionDeliverySummary(root, session, 0);
    times[session] = Math.round((performance.now() - start) * 10) / 10;
    assert.equal(result.split('Run ').length - 1, session === 'empty' ? 0 : 5);
  }
  console.log(JSON.stringify({ ms: times, maxRssKiB: process.resourceUsage().maxRSS }));
} else {
  const count = Number(process.argv[2] ?? 1000);
  assert(Number.isSafeInteger(count) && count >= 100 && count <= 100000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'saturn-receipt-sample-'));
  process.env.SATURN_HOME = path.join(root, 'home');
  const data = workspaceDataDir(root);
  const dir = path.join(data, 'deliveries');
  async function measure() {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'read', root], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    const sums = Buffer.alloc(32);
    let files = 0,
      bytes = 0,
      blocks = 0;
    for await (const e of await opendir(dir)) {
      const file = path.join(dir, e.name),
        info = await stat(file);
      const digest = createHash('sha256')
        .update(await readFile(file))
        .digest();
      for (let i = 0; i < 32; i++) sums[i] ^= digest[i];
      files++;
      bytes += info.size;
      blocks += info.blocks ?? 0;
      assert.equal(e.name.length, 69);
    }
    return {
      ...JSON.parse(child.stdout),
      files,
      bytes,
      allocated: blocks ? blocks * 512 : null,
      digest: sums.toString('hex'),
    };
  }
  try {
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < count; i++) {
      const body = JSON.stringify({
        sessionId: 's' + (i % 10),
        runId: 'r' + i,
        memberId: 'a',
        agentSessionId: 'a',
        status: 'completed',
        files: [{ name: 'result', size: 1, sha256: 'a'.repeat(64) }],
      });
      await writeFile(path.join(dir, createHash('sha256').update(body).digest('hex') + '.json'), body);
    }
    const before = await measure();
    const start = performance.now();
    assert.equal((await upgradeDeliveryNames(data)).upgraded, count);
    const upgradeMs = Math.round(performance.now() - start);
    const after = await measure();
    for (const field of ['files', 'bytes', 'allocated', 'digest']) assert.equal(after[field], before[field]);
    console.log({ platform: process.platform, upgradeMs, before, after });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
