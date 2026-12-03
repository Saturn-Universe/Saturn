import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { saturnHomeDir } from '@saturn-universe/protocol';
import type { Member } from './remote-http.js';
import { atomicWriteText } from './config-file.js';

const heartbeatMs = 4_000;
const onlineMs = 65_000;
function directory(workspace: string) {
  const root = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
  return path.join(saturnHomeDir(), 'gateway-presence', createHash('sha256').update(root).digest('hex'));
}

interface Presence {
  readonly address: string;
  readonly updatedAt: number;
  readonly members: readonly Pick<Member, 'name' | 'role'>[];
}

export function startGatewayPresence(workspace: string, address: string) {
  const filename = path.join(directory(workspace), randomUUID() + '.json');
  const online = new Map<string, { member: Pick<Member, 'name' | 'role'>; seenAt: number }>();
  let writing: Promise<void> | undefined;
  function write() {
    if (writing) return;
    const updatedAt = Date.now();
    const members: Presence['members'][number][] = [];
    for (const [id, { member, seenAt }] of online) {
      if (updatedAt - seenAt > onlineMs) online.delete(id);
      else members.push(member);
    }
    const snapshot: Presence = { address, updatedAt, members };
    writing = atomicWriteText(filename, JSON.stringify(snapshot), 0o600)
      .catch(() => {
        /* Presence is auxiliary telemetry. */
      })
      .finally(() => {
        writing = undefined;
      });
  }
  const timer = setInterval(write, heartbeatMs);
  timer.unref();
  write();
  return {
    touch({ memberId, name, role }: Member) {
      if (online.size < 4096 || online.has(memberId))
        online.set(memberId, { member: { name, role }, seenAt: Date.now() });
    },
    async close() {
      clearInterval(timer);
      await writing;
      await rm(filename, { force: true });
    },
  };
}

export async function readGatewayPresence(workspace: string): Promise<Presence | undefined> {
  const dir = directory(workspace);
  const files = await readdir(dir).catch(() => [] as string[]);
  let latest: Presence | undefined;
  for (const filename of files) {
    if (!/^[a-f\d-]{36}\.json$/.test(filename)) continue;
    let data: Presence;
    try {
      data = JSON.parse(await readFile(path.join(dir, filename), 'utf8')) as Presence;
    } catch {
      continue;
    }
    if (
      data &&
      typeof data.address === 'string' &&
      Number.isFinite(data.updatedAt) &&
      Date.now() - data.updatedAt <= heartbeatMs * 3 &&
      Array.isArray(data.members) &&
      data.members.every(
        (member) =>
          member &&
          typeof member.name === 'string' &&
          ['observer', 'collaborator', 'lead'].includes(member.role),
      ) &&
      (!latest || latest.updatedAt < data.updatedAt)
    )
      latest = data;
  }
  return latest;
}
