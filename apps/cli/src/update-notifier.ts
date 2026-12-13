import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { styleText } from 'node:util';
import { gt, prerelease, rcompare, valid } from 'semver';
import { parse } from 'smol-toml';
import { saturnHomeDir, userConfigPath } from '@saturn-universe/protocol';
import { atomicWriteText } from './config-file.js';
import { withUserConfigLock } from './config-lock.js';
import { buildHostSpawnEnv } from './host-launcher.js';
import { SATURN_CLI_VERSION, latestPrereleases } from './version.js';

const intervalMs = 86_400_000;
type Channel = 'dev' | 'latest';
interface UpdateCache {
  readonly channel: Channel;
  readonly latestVersion: string | null;
  readonly checkedAt: number;
  readonly shownCount: number;
}

function channel(version: string): Channel {
  if (latestPrereleases.has(version)) return 'latest';
  return prerelease(version)?.[0] === 'dev' ? 'dev' : 'latest';
}

function validVersion(value: unknown, target: Channel): value is string {
  return (
    typeof value === 'string' &&
    valid(value) === value &&
    (target === 'dev' ? channel(value) === 'dev' : prerelease(value) === null || latestPrereleases.has(value))
  );
}

function cacheFile(env: NodeJS.ProcessEnv) {
  return path.join(saturnHomeDir(env), 'update-check.json');
}

function enabled(env: NodeJS.ProcessEnv): boolean {
  if (env.SATURN_NO_UPDATE_NOTIFIER === '1') return false;
  try {
    return parse(readFileSync(userConfigPath(env), 'utf8')).check_updates !== false;
  } catch {
    return true;
  }
}

function readCache(env: NodeJS.ProcessEnv, target: Channel): UpdateCache | undefined {
  try {
    const value = JSON.parse(readFileSync(cacheFile(env), 'utf8')) as UpdateCache;
    if (
      value.channel === target &&
      Number.isSafeInteger(value.checkedAt) &&
      Number.isSafeInteger(value.shownCount) &&
      value.shownCount >= 0 &&
      (value.latestVersion === null || validVersion(value.latestVersion, target))
    )
      return value;
  } catch {
    // A missing or damaged cache never affects startup.
  }
  return undefined;
}

async function json(url: string, request: typeof fetch): Promise<unknown> {
  try {
    const response = await request(url, {
      signal: AbortSignal.timeout(2_000),
      headers: { accept: 'application/json', 'user-agent': 'saturn-cli' },
    });
    if (response.ok) return await response.json();
    await response.body?.cancel();
  } catch {
    // The next source may be reachable; offline failures are silent.
  }
  return undefined;
}

async function latestForChannel(target: Channel, request: typeof fetch): Promise<string | undefined> {
  const tags = (await json(
    'https://registry.npmjs.org/-/package/@saturn-universe%2fcli/dist-tags',
    request,
  )) as Record<string, unknown> | undefined;
  let latest = tags?.[target];
  if (target === 'dev' && !validVersion(latest, target) && validVersion(tags?.latest, target)) {
    latest = tags.latest;
  }
  if (!validVersion(latest, target)) {
    const releases = await json(
      'https://api.github.com/repos/Saturn-Universe/Saturn/releases' +
        (target === 'dev' ? '?per_page=30' : '/latest'),
      request,
    );
    latest = (Array.isArray(releases) ? releases : [releases])
      .flatMap((release: { tag_name?: unknown; draft?: boolean } | undefined) =>
        !release?.draft && typeof release?.tag_name === 'string' ? [release.tag_name.replace(/^v/, '')] : [],
      )
      .filter((version) => validVersion(version, target))
      .sort(rcompare)[0];
  }
  return validVersion(latest, target) ? latest : undefined;
}

export async function checkForUpdate(installed = SATURN_CLI_VERSION, request = fetch) {
  const target = channel(installed);
  const latest = await latestForChannel(target, request);
  if (!latest) throw new Error('无法查询 Saturn 更新，请检查网络后重试。');
  if (!gt(latest, installed)) return { current: installed };
  const published = await json(
    'https://registry.npmjs.org/@saturn-universe%2fcli/' + encodeURIComponent(latest),
    request,
  );
  if ((published as { version?: unknown } | undefined)?.version !== latest)
    throw new Error(`无法确认 npm 上的 Saturn ${latest}，请稍后重试。`);
  return { current: installed, target: latest };
}

export async function refreshUpdateCache(
  env: NodeJS.ProcessEnv = process.env,
  installed = SATURN_CLI_VERSION,
  request = fetch,
): Promise<void> {
  if (!enabled(env)) return;
  const target = channel(installed);
  const previous = readCache(env, target);
  if (previous && Date.now() - previous.checkedAt < intervalMs) return;
  const latest = await latestForChannel(target, request);
  await withUserConfigLock({ env }, async () => {
    if (!enabled(env)) return;
    const current = readCache(env, target);
    if (current && Date.now() - current.checkedAt < intervalMs) return;
    const latestVersion = latest ?? current?.latestVersion ?? null;
    const next: UpdateCache = {
      channel: target,
      latestVersion,
      checkedAt: Date.now(),
      shownCount: current?.latestVersion === latestVersion ? current.shownCount : 0,
    };
    await atomicWriteText(cacheFile(env), JSON.stringify(next) + '\n', 0o600);
  });
}

export function scheduleUpdateCheck(env: NodeJS.ProcessEnv = process.env): void {
  if (!enabled(env)) return;
  const cached = readCache(env, channel(SATURN_CLI_VERSION));
  if (cached && Date.now() - cached.checkedAt < intervalMs) return;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import(process.argv[1]).then((m) => m.refreshUpdateCache()).catch(() => {})',
      import.meta.url,
    ],
    { detached: true, windowsHide: true, stdio: 'ignore', env: buildHostSpawnEnv(env) },
  );
  child.on('error', () => {
    /* Background checks never affect the CLI. */
  });
  child.unref();
}

function newer(
  cache: UpdateCache | undefined,
  installed: string,
): cache is UpdateCache & { latestVersion: string } {
  return Boolean(cache?.latestVersion && valid(installed) && gt(cache.latestVersion, installed));
}

export function cachedUpdateNotice(
  env: NodeJS.ProcessEnv = process.env,
  installed = SATURN_CLI_VERSION,
): string | undefined {
  if (!enabled(env)) return undefined;
  const cached = readCache(env, channel(installed));
  return newer(cached, installed) ? cached.latestVersion : undefined;
}

export function watchUpdateNotice(onChange: (version: string | undefined) => void): () => void {
  let displayed = cachedUpdateNotice();
  onChange(displayed);
  const timer = setInterval(() => {
    const next = cachedUpdateNotice();
    if (next !== displayed) {
      displayed = next;
      onChange(next);
    }
  }, 4_000);
  timer.unref();
  return () => clearInterval(timer);
}

const upgradeCommand = (version: string) =>
  'npm install -g @saturn-universe/cli@' + version + ' --registry=https://registry.npmjs.org/';

export async function printUpdateNotice(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!process.stderr.isTTY || env.CI || !enabled(env)) return;
  const target = channel(SATURN_CLI_VERSION);
  const cached = readCache(env, target);
  if (!newer(cached, SATURN_CLI_VERSION) || cached.shownCount >= 3) return;
  await withUserConfigLock({ env }, async () => {
    const current = readCache(env, target);
    if (!newer(current, SATURN_CLI_VERSION) || current.shownCount >= 3) return;
    await atomicWriteText(
      cacheFile(env),
      JSON.stringify({ ...current, shownCount: current.shownCount + 1 }) + '\n',
      0o600,
    );
    process.stderr.write(
      styleText('dim', '↑ v' + current.latestVersion + ' · ' + upgradeCommand(current.latestVersion)) + '\n',
    );
  });
}
