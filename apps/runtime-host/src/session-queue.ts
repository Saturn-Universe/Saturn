import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RuntimeError, type HostCommand } from '@saturn-universe/core';
import { privateWorkspaceDir } from '@saturn-universe/storage/workspace-paths';
import { validHostCommandResult, type HostCommandResults } from '@saturn-universe/protocol';

type QueueCommand = Extract<HostCommand, { type: 'session.queue' }>;

// The workspace has exactly one Host. No await between checking the revision
// and replacing the file, including calls through different mode runtimes.
export function sessionQueue(root: string, command: QueueCommand): HostCommandResults['session.queue'] {
  const dir = path.join(privateWorkspaceDir(root), 'followups');
  const key = createHash('sha256').update(command.sessionId).digest('hex');
  const filename = path.join(dir, key + '.json');
  let state: HostCommandResults['session.queue'] = { revision: 'empty', items: [], applied: false };
  try {
    const data = JSON.parse(readFileSync(filename, 'utf8'));
    if (!validHostCommandResult(command, data))
      throw new RuntimeError('INVALID_COMMAND', 'Invalid saved queue');
    state = { ...data, applied: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!command.replace || state.revision !== command.replace.revision) return state;
  const next = { revision: randomUUID(), items: [...command.replace.items], applied: true };
  const raw = JSON.stringify(next);
  if (Buffer.byteLength(raw) > 256 * 1024) throw new RuntimeError('INVALID_COMMAND', 'Queue exceeds 256 KiB');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, next.revision + '.tmp');
  writeFileSync(tmp, raw, { flag: 'wx', mode: 0o600, flush: true });
  try {
    renameSync(tmp, filename);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
  return next;
}
