import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Sqlite as Database } from '../../packages/storage/dist/driver.js';
import { request } from '../../apps/cli/dist/client.js';
import { CliError } from '../../apps/cli/dist/cli-diagnostics.js';
import { fixtureEntrypoint } from './cli-process-fixture.mjs';
import { observeHost, processFailure } from './host-process-observer.mjs';

export async function until(read, predicate, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  throw new Error('SCENARIO_WAIT_EXPIRED');
}

export async function hostCommand(root, command, commandId = randomUUID()) {
  try {
    const reply = await request(root, command, commandId);
    if (!reply.ok) throw reply.error;
    return reply.result;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw processFailure(error.code, 'protocol', {
      diagnosticId: error.diagnosticId,
      retryable: error.retryable,
    });
  }
}

export function startHost(root, config, env, children, extraArgs = []) {
  const child = spawn(
    process.execPath,
    [...fixtureEntrypoint('host', env), root, '--config', config, ...extraArgs],
    {
      cwd: path.resolve(import.meta.dirname, '../..'),
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return observeHost(child, children);
}

export function facts(root, env = process.env) {
  const db = new Database(path.join(workspaceDataDir(root, env), 'runtime.sqlite'), { readonly: true });
  try {
    return db
      .prepare(
        'SELECT position,event_id,event_type,run_id,causation_id,correlation_id,occurred_at,recorded_at,payload_json FROM events_decoded ORDER BY position',
      )
      .all()
      .map((row) => ({ ...row, payload: JSON.parse(row.payload_json), payload_json: undefined }));
  } finally {
    db.close();
  }
}
export async function effects(root) {
  return (
    await readFile(path.join(root, '.saturn/counter/effects.jsonl'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    })
  )
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse);
}
