import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, opendir, link, unlink } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import type { ArtifactRef, RunId } from '@saturn-universe/core';

const limit = 8 * 1024 * 1024;
const day = 86400000;
const pattern = /^sx1\.(\d{5,6})\.([0-9a-f]{64})$/;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const expired = () =>
  new RuntimeError('ARTIFACT_EXPIRED', 'This handoff has expired. Request a fresh export.');
const changed = () =>
  new RuntimeError('ARTIFACT_CORRUPT', 'Handoff integrity check failed. Request a fresh export.');
type Header = ArtifactRef & {
  contract: string;
  producer: string;
  originRun: RunId;
  consumer: string;
  expiresAt: number;
};

// Only collect expired, Host-named handoffs. No startup scan or background timer.
async function collect(root: string, now: number) {
  const directory = await opendir(root);
  let budget = 64;
  for await (const item of directory) {
    const match = pattern.exec(item.name);
    if (!item.isFile() || !match || Number(match[1]) * day > now) continue;
    await unlink(path.join(root, item.name)).catch(() => {});
    if (!--budget) break;
  }
}

export async function publishExchange(
  root: string,
  input: {
    producer: string;
    originRun: RunId;
    consumer: string;
    contract: string;
    mediaType: string;
    bytes: Uint8Array;
  },
  now: number,
) {
  if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength < 1 || input.bytes.byteLength > limit)
    throw new RuntimeError('ARTIFACT_INPUT_INVALID', 'Provide between one byte and 8 MiB per document.');
  const bytes = Buffer.from(input.bytes);
  const sha256 = digest(bytes),
    epoch = Math.floor(now / day) + 8;
  const header: Header = {
    artifactId: 'sha256:' + sha256,
    sha256,
    byteLength: bytes.length,
    mediaType: input.mediaType,
    contract: input.contract,
    producer: input.producer,
    originRun: input.originRun,
    consumer: input.consumer,
    expiresAt: epoch * day,
  };
  const prefix = Buffer.from(JSON.stringify(header) + '\n');
  if (prefix.length > 4096)
    throw new RuntimeError('ARTIFACT_INPUT_INVALID', 'Handoff metadata is too large.');
  const id = 'sx1.' + epoch + '.' + digest(prefix);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temp = path.join(root, '.pending-' + randomUUID());
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(prefix);
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temp, path.join(root, id));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      await readExchange(root, id, input.consumer, [input.contract], now);
    }
  } finally {
    await unlink(temp).catch(() => {});
  }
  await collect(root, now).catch(() => {});
  return { ...header, id };
}

export async function readExchange(
  root: string,
  id: string,
  consumer: string,
  accept: readonly string[],
  now: number,
) {
  const match = typeof id === 'string' && pattern.exec(id);
  if (!match) throw new RuntimeError('ARTIFACT_NOT_FOUND', 'Use the handoff ID returned by the producer.');
  if (Number(match[1]) * day <= now) throw expired();
  const file = await open(path.join(root, id), 'r').catch(() => {
    throw new RuntimeError('ARTIFACT_NOT_FOUND', 'This handoff is not in the current Saturn home.');
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit + 4096) throw changed();
    const prefix = Buffer.alloc(Math.min(4096, stat.size));
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    const start = prefix.indexOf(10) + 1;
    if (!start || start > bytesRead || digest(prefix.subarray(0, start)) !== match[2]) throw changed();
    const header = JSON.parse(prefix.toString('utf8', 0, start - 1)) as Header;
    if (
      header.expiresAt !== Number(match[1]) * day ||
      header.byteLength !== stat.size - start ||
      header.byteLength > limit ||
      header.artifactId !== 'sha256:' + header.sha256
    )
      throw changed();
    if (header.consumer !== consumer)
      throw new RuntimeError('ARTIFACT_DENIED', 'Ask the producer to authorize this plugin.');
    if (!accept.includes(header.contract))
      throw new RuntimeError('ARTIFACT_INCOMPATIBLE', 'This consumer does not accept the document version.');
    const bytes = Buffer.alloc(header.byteLength);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await file.read(bytes, offset, bytes.length - offset, start + offset);
      if (!result.bytesRead) throw changed();
      offset += result.bytesRead;
    }
    if (digest(bytes) !== header.sha256) throw changed();
    return { ref: { ...header, id }, bytes };
  } finally {
    await file.close();
  }
}
