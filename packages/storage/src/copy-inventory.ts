import { createHash } from 'node:crypto';
import { lstat, opendir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import { resolveSandboxWorkDir, projectSandboxesDir, sandboxDirectoryExists } from './workspace-paths.js';
import { verifyDelivery } from './deliverables.js';
async function* directories(anchor: string, name: string) {
  if (!(await sandboxDirectoryExists(anchor, name))) return;
  for await (const entry of await opendir(name)) if (entry.isDirectory()) yield path.join(name, entry.name);
}

interface Copy {
  location: string;
  state: string;
  sessionId?: string;
  runId?: string;
  memberId?: string;
  copyId?: string;
  bytes?: number;
  reason?: string;
  retryable?: boolean;
  receipt?: string;
  slot?: string;
  native?: boolean;
  held?: boolean;
}
export async function inventory(root: string, data: string, details = false, limit?: number) {
  const known = new Set<string>();
  const rows: Copy[] = [];
  let pending = 0;
  async function countPending(location: string) {
    pending += await copyBytes(location);
    if (limit !== undefined && pending >= limit)
      throw new RuntimeError(
        'SANDBOX_DISK_LIMIT_EXCEEDED',
        'Retained work reached the disk limit. Inspect saturn artifacts inventory --details before starting more work.',
      );
  }
  function owner(record: Record<string, unknown>) {
    return Object.fromEntries(
      ['sessionId', 'runId', 'memberId']
        .filter((k) => typeof record[k] === 'string')
        .map((k) => [k, record[k] as string]),
    );
  }
  async function identity(location: string) {
    const info = await lstat(location, { bigint: true });
    if (!info.isDirectory()) throw new Error();
    return createHash('sha256')
      .update(JSON.stringify([location, String(info.dev), String(info.ino), String(info.birthtimeNs)]))
      .digest('hex')
      .slice(0, 24);
  }
  async function inspect(member: string) {
    try {
      const meta = path.join(member, 'meta.json');
      const st = await lstat(meta);
      if (!st.isFile() || st.size > 1024 * 1024) throw new Error();
      const record = JSON.parse(await readFile(meta, 'utf8'));
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error();
      const location = resolveSandboxWorkDir(root, data, member, record);
      if (limit !== undefined) {
        if (
          record.outputState === 'pending' &&
          record.status !== 'running' &&
          (await sandboxDirectoryExists(record.workLocation === 'project' ? root : data, location))
        )
          await countPending(location);
        return;
      }
      known.add(location);
      const exists = await sandboxDirectoryExists(record.workLocation === 'project' ? root : data, location);
      rows.push({
        location,
        ...owner(record),
        ...(exists ? { copyId: await identity(location) } : {}),
        state: !exists ? 'missing' : record.outputState === 'pending' ? 'pending' : 'present',
        ...(details
          ? {
              slot: member,
              receipt: record.outputId,
              reason: record.outputFailure,
              retryable:
                record.outputState === 'pending' &&
                ['completed', 'failed', 'cancelled', 'quota_exceeded'].includes(record.status),
              ...(exists ? { bytes: await copyBytes(location) } : {}),
            }
          : {}),
      });
    } catch (error) {
      if (limit !== undefined) {
        if (error instanceof RuntimeError) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      rows.push({ location: member, state: 'unverified' });
    }
  }
  async function containers(dir: string) {
    for await (const run of directories(data, dir)) {
      const main = path.join(run, 'main');
      try {
        if (await sandboxDirectoryExists(data, main)) await inspect(main);
      } catch (error) {
        if (limit !== undefined) throw error;
        rows.push({ location: main, state: 'inaccessible' });
      }
      for await (const worker of directories(data, path.join(run, 'workers'))) await inspect(worker);
    }
  }
  await containers(path.join(data, 'sandboxes'));
  for await (const session of directories(data, path.join(data, 'sessions')))
    await containers(path.join(session, 'sandboxes'));
  for await (const slot of directories(data, path.join(data, 'native'))) {
    const location = path.join(slot, 'work');
    try {
      const held = await lstat(path.join(slot, 'held.json')).then(
        () => true,
        (e: NodeJS.ErrnoException) => {
          if (e.code !== 'ENOENT') throw e;
          return false;
        },
      );
      const meta = path.join(slot, held ? 'held.json' : 'lease.json');
      const st = await lstat(meta);
      if (!st.isFile() || st.size > 1024 * 1024) throw new Error();
      const lease = JSON.parse(await readFile(meta, 'utf8'));
      const { record } = lease;
      if (
        !record ||
        typeof record.runId !== 'string' ||
        typeof record.agentSessionId !== 'string' ||
        createHash('sha256')
          .update(JSON.stringify([record.runId, record.agentSessionId]))
          .digest('hex') !== path.basename(slot)
      )
        throw new Error();
      if (limit !== undefined) {
        if ((held || lease.status) && !lease.outputId && (await sandboxDirectoryExists(data, location)))
          await countPending(location);
        continue;
      }
      const exists = await sandboxDirectoryExists(data, location);
      rows.push({
        location,
        ...owner(record),
        ...(exists ? { copyId: await identity(location) } : {}),
        state: !exists ? 'missing' : lease.outputId ? 'verified' : 'pending',
        ...(details
          ? {
              slot,
              native: true,
              held,
              receipt: lease.outputId,
              reason: lease.failure ?? (held && !lease.outputId ? 'interrupted' : undefined),
              retryable: Boolean((held || lease.status) && !record.readonly),
              ...(exists ? { bytes: await copyBytes(location) } : {}),
            }
          : {}),
      });
    } catch (error) {
      if (limit !== undefined) {
        if (error instanceof RuntimeError) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      rows.push({ location, state: 'unverified' });
    }
  }
  if (limit !== undefined) return rows;
  for await (const slot of directories(root, projectSandboxesDir(root))) {
    const location = path.join(slot, 'work');
    if (!known.has(location)) rows.push({ location, state: 'unassigned' });
  }
  if (details)
    for (const row of rows)
      if (row.receipt) {
        try {
          const receipt = await verifyDelivery(data, row.receipt, undefined, row.sessionId);
          if (
            receipt.runId !== row.runId ||
            receipt.memberId !== row.memberId ||
            receipt.sessionId !== row.sessionId
          )
            throw new Error();
          row.state = 'verified';
        } catch {
          row.state = 'unverified';
          row.reason = 'ARTIFACT_INVALID';
        }
      }
  return rows;
}

async function copyBytes(root: string): Promise<number> {
  let bytes = 0;
  for await (const e of await opendir(root)) {
    const f = path.join(root, e.name);
    const info = await lstat(f);
    if (info.isDirectory()) bytes += await copyBytes(f);
    if (info.isFile()) bytes += info.size;
  }
  return bytes;
}
