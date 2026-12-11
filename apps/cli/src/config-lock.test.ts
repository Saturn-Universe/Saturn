import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { withProjectProviderTransitionLock } from './config-lock.js';
import { updateUserConfigToml } from './user-config.js';

let home: string;
let config: string;
let legacyLock: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  home = await mkdtemp(path.resolve('.tmp/user-config-lock-'));
  config = path.join(home, 'config.toml');
  legacyLock = path.join(home, '.config.lock');
  env = { ...process.env, SATURN_HOME: home };
  await writeFile(config, 'version = 1\n');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function updateConfig() {
  return updateUserConfigToml(
    (document) => {
      document.workspace_tools = false;
    },
    { env },
  );
}

it('recovers a user config edit after a different process holding the lock is terminated', async () => {
  const module = new URL('../dist/config-lock.js', import.meta.url).href;
  const holder = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { withUserConfigLock } from ${JSON.stringify(module)};
await withUserConfigLock({ env: process.env }, async () => {
  process.stdout.write('locked');
  // Keep the resolver reachable so the pending callback retains the SQLite lock.
  await new Promise(resolve => setTimeout(resolve, 30_000));
});`,
    ],
    { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const exited = once(holder, 'close');
  let editing: ReturnType<typeof updateConfig> | undefined;
  try {
    const ready = await Promise.race([once(holder.stdout, 'data'), exited.then(() => [])]);
    expect(String(ready[0])).toBe('locked');
    await expect(stat(legacyLock)).rejects.toMatchObject({ code: 'ENOENT' });

    editing = updateConfig();
    expect(await Promise.race([editing.then(() => 'finished'), delay(100, 'waiting')])).toBe('waiting');
    expect(await readFile(config, 'utf8')).toBe('version = 1\n');

    expect(holder.kill('SIGKILL')).toBe(true);
    await exited;
    await editing;
    expect(await readFile(config, 'utf8')).toContain('workspace_tools = false');
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
    await exited;
    await editing?.catch(() => {});
  }
});

it('allows only one provider save and reload per workspace across processes', async () => {
  const module = new URL('../dist/config-lock.js', import.meta.url).href;
  const holder = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { withProjectProviderTransitionLock } from ${JSON.stringify(module)};
await withProjectProviderTransitionLock(process.cwd(), async () => {
  const released = new Promise(resolve => process.stdin.once('data', resolve));
  process.stdout.write('reloading');
  await released;
  process.stdin.pause();
});`,
    ],
    { cwd: home, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  const exited = once(holder, 'close');
  let next: Promise<string> | undefined;
  try {
    const ready = await Promise.race([once(holder.stdout, 'data'), exited.then(() => [])]);
    expect(String(ready[0])).toBe('reloading');
    next = withProjectProviderTransitionLock(home, async () => 'switched');
    expect(await Promise.race([next, delay(100, 'waiting')])).toBe('waiting');
    holder.stdin.end('release');
    await expect(next).resolves.toBe('switched');
    expect(await exited).toEqual([0, null]);
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
    await exited;
    await next?.catch(() => {});
  }
});

it.each(['directory', 'file'])(
  'updates configuration with a leftover %s at the retired lock path',
  async (kind) => {
    if (kind === 'directory') await mkdir(legacyLock);
    const leftover = kind === 'directory' ? path.join(legacyLock, 'leftover') : legacyLock;
    const contents = 'pre-release configuration lock\n';
    await writeFile(leftover, contents, 'utf8');

    await updateConfig();

    expect(await readFile(config, 'utf8')).toContain('workspace_tools = false');
    expect(await readFile(leftover, 'utf8')).toBe(contents);
  },
  10_000,
);
