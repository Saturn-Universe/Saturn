import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, opendir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { CliError } from './cli-diagnostics.js';
import { topicHelp } from './cli-help.js';

const execFileAsync = promisify(execFile);

const sandboxHelp = topicHelp('sandbox');

export interface SandboxListEntry {
  readonly sessionId?: string;
  readonly runId: string;
  readonly role: 'main' | 'worker';
  readonly memberId: string;
  readonly sandboxProfile: string;
  readonly backend: string;
  readonly image: string;
  readonly containerId: string;
  readonly containerRunning: boolean;
  readonly workDir: string;
  readonly sizeBytes: number;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
}

export interface SandboxListResult {
  readonly workspaceRoot: string;
  readonly workspaceHash: string;
  readonly sandboxes: readonly SandboxListEntry[];
  readonly totalSizeBytes: number;
  readonly activeContainers: number;
}

export interface SandboxCleanResult {
  readonly workspaceRoot: string;
  readonly removedSandboxes: number;
  readonly removedContainers: number;
  readonly freedBytes: number;
}

function workspaceHashFor(root: string): string {
  const normalized = process.platform === 'win32' ? root.toLowerCase() : root;
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

async function computeDirBytes(directory: string): Promise<number> {
  let total = 0;
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop()!;
    let dir: Awaited<ReturnType<typeof opendir>>;
    try {
      dir = await opendir(current);
    } catch {
      continue;
    }
    for await (const entry of dir) {
      const fullPath = path.join(current, entry.name);
      const info = await lstat(fullPath).catch(() => undefined);
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) pending.push(fullPath);
      else if (info.isFile()) total += info.size;
    }
  }
  return total;
}

async function listLiveContainers(
  workspaceHash: string,
): Promise<Map<string, { id: string; state: string }>> {
  const map = new Map<string, { id: string; state: string }>();
  try {
    const { stdout } = await execFileAsync(
      'docker',
      [
        'ps',
        '-a',
        '--filter',
        'label=saturn.managed=true',
        '--filter',
        `label=saturn.workspace=${workspaceHash}`,
        '--format',
        '{{json .}}',
      ],
      { timeout: 8000, windowsHide: true },
    );
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { ID?: string; State?: string };
        if (parsed.ID) {
          map.set(parsed.ID, { id: parsed.ID, state: parsed.State ?? 'unknown' });
        }
      } catch {
        // Ignore malformed docker line
      }
    }
  } catch {
    // Docker unavailable; report disk metadata only.
  }
  return map;
}

async function removeDockerContainer(containerId: string): Promise<boolean> {
  if (!containerId) return false;
  try {
    await execFileAsync('docker', ['rm', '-f', containerId], { timeout: 10000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

interface RawMeta {
  readonly sessionId?: string;
  readonly runId?: string;
  readonly role?: 'main' | 'worker';
  readonly memberId?: string;
  readonly sandboxProfile?: string;
  readonly backend?: string;
  readonly image?: string;
  readonly containerId?: string;
  readonly workDir?: string;
  readonly status?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly expiresAt?: string;
}

async function listSandboxesRoots(root: string): Promise<{ sessionId?: string; dir: string }[]> {
  const dataDir = workspaceDataDir(root);
  const roots: { sessionId?: string; dir: string }[] = [{ dir: path.join(dataDir, 'sandboxes') }];
  const sessionsDir = path.join(dataDir, 'sessions');
  try {
    for (const entry of (await readdir(sessionsDir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.isDirectory()) {
        roots.push({
          sessionId: entry.name,
          dir: path.join(sessionsDir, entry.name, 'sandboxes'),
        });
      }
    }
  } catch {
    // No session sandbox directories
  }
  return roots;
}

async function collectSandboxes(
  root: string,
  sessionIdFilter?: string,
): Promise<{
  workspaceHash: string;
  entries: Array<SandboxListEntry & { readonly memberDir: string; readonly runDir: string }>;
}> {
  const workspaceHash = workspaceHashFor(root);
  const candidateRoots = await listSandboxesRoots(root);
  const liveContainers = await listLiveContainers(workspaceHash);
  const results: Array<SandboxListEntry & { readonly memberDir: string; readonly runDir: string }> = [];

  for (const { sessionId: dirSessionId, dir: sandboxesRoot } of candidateRoots) {
    let runDirs: string[];
    try {
      runDirs = await readdir(sandboxesRoot);
    } catch {
      continue;
    }

    for (const runEntry of runDirs.sort()) {
      const runDir = path.join(sandboxesRoot, runEntry);
      const memberDirs: string[] = [path.join(runDir, 'main')];
      try {
        const workersDir = path.join(runDir, 'workers');
        for (const worker of (await readdir(workersDir)).sort()) {
          memberDirs.push(path.join(workersDir, worker));
        }
      } catch {
        // No workers directory
      }

      for (const memberDir of memberDirs) {
        const metaPath = path.join(memberDir, 'meta.json');
        let raw: RawMeta;
        try {
          raw = JSON.parse(await readFile(metaPath, 'utf8')) as RawMeta;
        } catch {
          continue;
        }
        const effectiveSessionId = raw.sessionId ?? dirSessionId;
        if (sessionIdFilter && effectiveSessionId !== sessionIdFilter) continue;
        const workDir = raw.workDir ?? path.join(memberDir, 'work');
        const sizeBytes = await computeDirBytes(memberDir);
        const containerId = raw.containerId ?? '';
        const live = containerId
          ? [...liveContainers.values()].find(
              (c) => containerId.startsWith(c.id) || c.id.startsWith(containerId),
            )
          : undefined;
        results.push({
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          runId: raw.runId ?? runEntry,
          role: raw.role ?? 'main',
          memberId: raw.memberId ?? path.basename(memberDir),
          sandboxProfile: raw.sandboxProfile ?? 'default',
          backend: raw.backend ?? 'unknown',
          image: raw.image ?? '',
          containerId,
          containerRunning: live?.state === 'running',
          workDir,
          sizeBytes,
          status: raw.status ?? 'unknown',
          createdAt: raw.createdAt ?? '',
          updatedAt: raw.updatedAt ?? '',
          ...(raw.expiresAt ? { expiresAt: raw.expiresAt } : {}),
          memberDir,
          runDir,
        });
      }
    }
  }

  return { workspaceHash, entries: results };
}

export async function listSandboxes(
  root: string,
  options: { readonly sessionId?: string } = {},
): Promise<SandboxListResult> {
  const { workspaceHash, entries } = await collectSandboxes(root, options.sessionId);
  const sandboxes: SandboxListEntry[] = entries.map(({ memberDir: _m, runDir: _r, ...rest }) => rest);
  return {
    workspaceRoot: root,
    workspaceHash,
    sandboxes,
    totalSizeBytes: sandboxes.reduce((sum, item) => sum + item.sizeBytes, 0),
    activeContainers: sandboxes.filter((item) => item.containerRunning).length,
  };
}

export async function cleanSandboxes(
  root: string,
  options: { readonly all?: boolean; readonly olderThanHours?: number; readonly sessionId?: string } = {},
): Promise<SandboxCleanResult> {
  const { workspaceHash, entries } = await collectSandboxes(root, options.sessionId);
  const now = Date.now();
  const cutoffMs =
    options.olderThanHours !== undefined ? now - options.olderThanHours * 3600 * 1000 : undefined;

  let removedSandboxes = 0;
  let removedContainers = 0;
  let freedBytes = 0;
  const touchedRunDirs = new Set<string>();
  const removedIds = new Set<string>();

  for (const entry of entries) {
    const ts = Date.parse(entry.updatedAt || entry.createdAt);
    const expired = entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= now;
    const matches = options.all
      ? true
      : cutoffMs !== undefined
        ? Number.isFinite(ts) && ts <= cutoffMs
        : entry.status !== 'running' || expired;
    if (!matches) continue;

    if (entry.containerId) {
      removedIds.add(entry.containerId);
      if (await removeDockerContainer(entry.containerId)) {
        removedContainers++;
      }
    }
    await rm(entry.memberDir, { recursive: true, force: true });
    removedSandboxes++;
    freedBytes += entry.sizeBytes;
    touchedRunDirs.add(entry.runDir);
  }

  if (options.all && !options.sessionId) {
    const live = await listLiveContainers(workspaceHash);
    for (const container of live.values()) {
      const alreadyRemoved = [...removedIds].some(
        (id) => id.startsWith(container.id) || container.id.startsWith(id),
      );
      if (!alreadyRemoved && (await removeDockerContainer(container.id))) {
        removedContainers++;
      }
    }
  }

  for (const runDir of touchedRunDirs) {
    try {
      const workersDir = path.join(runDir, 'workers');
      const workers = await readdir(workersDir).catch(() => []);
      if (workers.length === 0) await rm(workersDir, { recursive: true, force: true }).catch(() => {});
      const remaining = await readdir(runDir).catch(() => []);
      if (remaining.length === 0) await rm(runDir, { recursive: true, force: true }).catch(() => {});
    } catch {
      // Ignore cleanup errors
    }
  }

  return {
    workspaceRoot: root,
    removedSandboxes,
    removedContainers,
    freedBytes,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export async function runSandboxCommand(args: string[], root: string): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean' },
        all: { type: 'boolean' },
        'older-than': { type: 'string' },
        session: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    throw new CliError('USAGE');
  }

  const [sub = 'list', ...extra] = parsed.positionals;
  const json = Boolean(parsed.values.json);
  const sessionRaw = typeof parsed.values.session === 'string' ? parsed.values.session.trim() : undefined;
  const sessionId = sessionRaw || undefined;
  if (parsed.values.help || sub === 'help') {
    if (json) process.stdout.write(JSON.stringify({ ok: true, result: { help: sandboxHelp } }) + '\n');
    else process.stdout.write(sandboxHelp + '\n');
    return;
  }
  if (extra.length || !['list', 'clean'].includes(sub)) {
    throw new CliError('USAGE');
  }

  if (sub === 'list') {
    if (parsed.values.all || parsed.values['older-than'] !== undefined) {
      throw new CliError('USAGE');
    }
    const result = await listSandboxes(root, sessionId ? { sessionId } : {});
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
      return;
    }
    if (!result.sandboxes.length) {
      process.stdout.write(`No sandboxes found for ${result.workspaceRoot}.\n`);
      return;
    }
    process.stdout.write(
      `Sandboxes for ${result.workspaceRoot} (active=${result.activeContainers}, total=${formatBytes(result.totalSizeBytes)}):\n`,
    );
    for (const item of result.sandboxes) {
      const containerTag = item.containerId
        ? `${item.containerId.slice(0, 12)}(${item.containerRunning ? 'up' : 'gone'})`
        : 'none';
      const sessionTag = item.sessionId ? `${item.sessionId.slice(0, 8)}/` : '';
      process.stdout.write(
        `  - ${sessionTag}${item.runId} [${item.role}:${item.memberId}/${item.sandboxProfile}] ${item.backend} status=${item.status} container=${containerTag} size=${formatBytes(item.sizeBytes)}\n`,
      );
    }
    return;
  }

  const all = Boolean(parsed.values.all);
  const olderThanRaw = parsed.values['older-than'];
  if (all && olderThanRaw !== undefined) {
    throw new CliError('USAGE');
  }
  let olderThanHours: number | undefined;
  if (olderThanRaw !== undefined) {
    olderThanHours = Number(olderThanRaw);
    if (!Number.isFinite(olderThanHours) || olderThanHours <= 0) {
      throw new CliError('USAGE');
    }
  }
  const result = await cleanSandboxes(root, {
    all,
    ...(olderThanHours !== undefined ? { olderThanHours } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
  if (json) {
    process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
    return;
  }
  process.stdout.write(
    `Cleaned ${result.removedSandboxes} sandbox(es), removed ${result.removedContainers} container(s), freed ${formatBytes(result.freedBytes)}.\n`,
  );
}
