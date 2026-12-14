import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { RunId } from '@saturn-universe/core';
import { createArtifactExchange } from './artifact-exchange.js';

it('routes two producers to a single recipient, detects changes, and checks scope and expiry after restart', async () => {
  await mkdir(path.resolve('.tmp'), { recursive: true });
  const home = await mkdtemp(path.resolve('.tmp/exchange-'));
  const contract = 'saturn.markdown@1';
  const consumer = 'knowledge-wiki';
  const read = () => createArtifactExchange(consumer, () => 'wiki' as RunId, [contract], home).read;
  try {
    const ids = [];
    for (const producer of ['notes', 'reports']) {
      const dir = path.join(home, producer);
      await mkdir(dir);
      const data = Buffer.from('# ' + producer + '\n' + 'abc'.repeat(100000));
      await writeFile(path.join(dir, 'review.md'), data);
      const send = createArtifactExchange(producer, () => producer as RunId, [], home);
      const input = {
        contract,
        consumer,
        bytes: await readFile(path.join(dir, 'review.md')),
        mediaType: 'text/markdown',
      };
      const ref = await send.publish(input);
      expect(await send.publish(input)).toEqual(ref);
      ids.push(ref.id);
      expect(JSON.stringify(ref).length).toBeLessThan(600);
      expect(ref).toMatchObject({
        contract,
        consumer,
        producer,
        originRun: producer,
        byteLength: data.length,
      });
      const delivery = await read()(ref.id);
      expect(Buffer.from(delivery.bytes).equals(data)).toBe(true);
      expect((await read()(ref.id)).ref).toEqual(ref);
      await expect(
        createArtifactExchange('wrong', () => 'r' as RunId, [contract], home).read(ref.id),
      ).rejects.toMatchObject({ code: 'ARTIFACT_DENIED' });
      await expect(
        createArtifactExchange(consumer, () => 'r' as RunId, ['saturn.markdown@2'], home).read(ref.id),
      ).rejects.toMatchObject({ code: 'ARTIFACT_INCOMPATIBLE' });
      const target = path.join(home, 'exchange', 'v1', ref.id);
      const contents = await readFile(target);
      contents[contents.length - 1] = 0;
      await writeFile(target, contents);
      await expect(read()(ref.id)).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' });
    }
    expect(ids[0]).not.toBe(ids[1]);
    await expect(read()('../not-an-id')).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 9 * 86400000);
    await expect(read()(ids[0]!)).rejects.toMatchObject({ code: 'ARTIFACT_EXPIRED' });
  } finally {
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  }
}, 15000);
