import { cliDisplay, formatDetails, writeSuccess } from './cli-display.js';
import {
  removeSandboxWorkDir,
  resolveSandboxWorkDir,
  sandboxDirectoryExists,
  workspaceDataDir,
} from '@saturn-universe/storage/workspace-paths';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, opendir, readdir, readFile, realpath, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs, promisify } from 'node:util';
import { CliError, UsageError } from './cli-diagnostics.js';
import { topicHelp } from './cli-help.js';
import { sendHostCommand } from './host-command.js';

const execFileAsync = promisify(execFile);

const sandboxHelp = topicHelp('sandbox');
type ContainerState = 'running' | 'stopped' | 'pending' | 'missing' | 'unknown' | 'none';
type DockerStatus = 'available' | 'unavailable';
type DockerContainer = { readonly id: string; readonly state: ContainerState };
type DiskSandbox = SandboxListEntry & {
  readonly memberDir: string;
  readonly runDir: string;
  readonly workLocation?: 'project';
  readonly live?: DockerContainer;
};

export interface SandboxListEntry {
  readonly sessionId?: string;
  readonly runId: string;
  readonly role: 'main' | 'worker' | 'target';
  readonly memberId: string;
  readonly sandboxProfile: string;
  readonly backend: string;
  readonly image: string;
  readonly containerId: string;
  readonly containerRunning: boolean | null;
  readonly containerState: ContainerState;
  readonly workDir: string;
  readonly sizeBytes: number;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
  readonly outputState?: string;
}

export interface SandboxListResult {
  readonly workspaceRoot: string;
  readonly workspaceHash: string;
  readonly sandboxes: readonly SandboxListEntry[];
  readonly totalSizeBytes: number;
  readonly activeContainers: number | null;
  readonly dockerStatus: DockerStatus;
}

export interface SandboxCleanResult {
  readonly workspaceRoot: string;
  readonly removedSandboxes: number;
  readonly removedContainers: number;
  readonly removedNetworks: number;
  readonly freedBytes: number;
  readonly dockerStatus: DockerStatus;
  readonly planned?: {
    readonly sandboxes: number;
    readonly containers: number;
    readonly networks: number;
    readonly bytes: number;
  };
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

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', args, { timeout: 8000, windowsHide: true });
  return stdout;
}

function containerState(value: string): ContainerState {
  if (['running', 'restarting', 'paused'].includes(value)) return 'running';
  if (['dead', 'exited'].includes(value)) return 'stopped';
  if (['created', 'removing'].includes(value)) return 'pending';
  return 'unknown';
}

function isDockerId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-fA-F0-9]{12,64}$/.test(value);
}

async function listLiveContainers(workspaceHash: string): Promise<readonly DockerContainer[] | undefined> {
  try {
    const output = await docker(
      'ps',
      '-a',
      '--no-trunc',
      '--filter',
      'label=saturn.managed=true',
      '--filter',
      `label=saturn.workspace=${workspaceHash}`,
      '--format',
      '{{json .}}',
    );
    return output
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => {
        const parsed = JSON.parse(line) as { ID?: string; State?: string };
        if (!isDockerId(parsed.ID) || !parsed.State) throw new Error('Invalid Docker container state');
        return { id: parsed.ID, state: containerState(parsed.State) };
      });
  } catch {
    return undefined;
  }
}

function active(container: DockerContainer): boolean {
  return container.state === 'running' || container.state === 'pending';
}

interface RawMeta {
  readonly workLocation?: unknown;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly role?: 'main' | 'worker' | 'target';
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
  readonly outputState?: string;
}

async function inspectNetwork(id: string, workspaceHash: string) {
  try {
    const [network] = JSON.parse(await docker('network', 'inspect', id)) as {
      Id: string;
      Name: string;
      Labels: Record<string, string> | null;
      Containers: Record<string, unknown> | null;
    }[];
    if (
      network?.Id === id &&
      /^saturn-(?:net|egress)-/.test(network.Name) &&
      network.Labels?.['saturn.managed'] === 'true' &&
      network.Labels['saturn.workspace'] === workspaceHash
    ) {
      return { id, runId: network.Labels['saturn.run'], containers: Object.keys(network.Containers ?? {}) };
    }
  } catch {
    // A network that cannot be attributed and inspected is ineligible for cleanup.
  }
}

async function listRemovableNetworks(
  workspaceHash: string,
  containerIds: ReadonlySet<string>,
  mayOwnRun?: (runId: string) => Promise<boolean>,
) {
  try {
    const ids = await docker(
      'network',
      'ls',
      '--no-trunc',
      '--filter',
      'label=saturn.managed=true',
      '--filter',
      `label=saturn.workspace=${workspaceHash}`,
      '--format',
      '{{.ID}}',
    );
    const removable: string[] = [];
    for (const id of ids.split(/\s+/).filter(isDockerId)) {
      const network = await inspectNetwork(id, workspaceHash);
      if (!network?.containers.every((container) => containerIds.has(container))) continue;
      if (network.runId && (await mayOwnRun?.(network.runId))) continue;
      removable.push(network.id);
    }
    return removable;
  } catch {
    return [];
  }
}

function activeRunCheck(root: string) {
  const checks = new Map<string, Promise<boolean>>();
  return (runId: string) => {
    const check =
      checks.get(runId) ??
      sendHostCommand(root, { type: 'run.query', runId }, { timeoutMs: 1000 }).then(
        (run) => !['completed', 'failed', 'cancelled'].includes(run.status),
        (error: unknown) =>
          !(error instanceof CliError && ['NOT_FOUND', 'HOST_UNAVAILABLE'].includes(error.code)),
      );
    checks.set(runId, check);
    return check;
  };
}

async function listDirectories(dir: string): Promise<string[]> {
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return [];
  return (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function listRunMembers(runDir: string): Promise<string[]> {
  const members: string[] = [];
  for (const name of await listDirectories(runDir)) {
    const dir = path.join(runDir, name);
    if (name === 'main') members.push(dir);
    else if (name === 'workers')
      for (const worker of await listDirectories(dir)) members.push(path.join(dir, worker));
    else if (name === 'targets') {
      for (const ownerOrTarget of await listDirectories(dir)) {
        const owner = path.join(dir, ownerOrTarget);
        if ((await lstat(path.join(owner, 'meta.json')).catch(() => undefined))?.isFile())
          members.push(owner);
        else for (const target of await listDirectories(owner)) members.push(path.join(owner, target));
      }
    }
  }
  return members;
}

async function listSandboxesRoots(dataDir: string): Promise<{ sessionId?: string; dir: string }[]> {
  const roots: { sessionId?: string; dir: string }[] = [{ dir: path.join(dataDir, 'sandboxes') }];
  const sessionsDir = path.join(dataDir, 'sessions');
  for (const sessionId of await listDirectories(sessionsDir)) {
    roots.push({ sessionId, dir: path.join(sessionsDir, sessionId, 'sandboxes') });
  }
  return roots;
}

async function collectSandboxes(
  root: string,
  sessionIdFilter?: string,
): Promise<{
  dataDir: string;
  workspaceRoot: string;
  workspaceHash: string;
  liveContainers: readonly DockerContainer[] | undefined;
  entries: DiskSandbox[];
}> {
  const workspaceHash = workspaceHashFor(root);
  const workspaceRoot = await realpath(root);
  const dataDir = workspaceDataDir(root);
  const candidateRoots = await listSandboxesRoots(dataDir);
  const liveContainers = await listLiveContainers(workspaceHash);
  const results: DiskSandbox[] = [];

  for (const { sessionId: dirSessionId, dir: sandboxesRoot } of candidateRoots) {
    if (!(await sandboxDirectoryExists(dataDir, sandboxesRoot).catch(() => false))) continue;
    for (const runEntry of await listDirectories(sandboxesRoot)) {
      const runDir = path.join(sandboxesRoot, runEntry);
      for (const memberDir of await listRunMembers(runDir)) {
        const metaPath = path.join(memberDir, 'meta.json');
        let raw: RawMeta;
        let workDir: string;
        try {
          if (!(await sandboxDirectoryExists(dataDir, memberDir))) continue;
          if (!(await lstat(metaPath)).isFile()) continue;
          raw = JSON.parse(await readFile(metaPath, 'utf8')) as RawMeta;
          if (!raw || typeof raw !== 'object') continue;
          workDir = resolveSandboxWorkDir(workspaceRoot, dataDir, memberDir, raw);
        } catch {
          continue;
        }
        const effectiveSessionId = raw.sessionId ?? dirSessionId;
        if (sessionIdFilter && effectiveSessionId !== sessionIdFilter) continue;
        const projectWork = raw.workLocation === 'project';
        let sizeBytes = await computeDirBytes(memberDir);
        if (projectWork && (await sandboxDirectoryExists(workspaceRoot, workDir).catch(() => false))) {
          sizeBytes += await computeDirBytes(workDir);
        }
        const containerId = raw.containerId ?? '';
        const matches = isDockerId(containerId)
          ? liveContainers?.filter(({ id }) => id.startsWith(containerId))
          : undefined;
        const live = matches?.length === 1 ? matches[0] : undefined;
        const state = !containerId
          ? 'none'
          : (live?.state ?? (matches?.length === 0 ? 'missing' : 'unknown'));
        results.push({
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          runId: raw.runId ?? runEntry,
          role: raw.role ?? 'main',
          memberId: raw.memberId ?? path.basename(memberDir),
          sandboxProfile: raw.sandboxProfile ?? 'default',
          backend: raw.backend ?? 'unknown',
          image: raw.image ?? '',
          containerId,
          containerRunning: state === 'unknown' ? null : state === 'running',
          containerState: state,
          workDir,
          sizeBytes,
          status: raw.status ?? 'unknown',
          ...(raw.outputState ? { outputState: raw.outputState } : {}),
          createdAt: raw.createdAt ?? '',
          updatedAt: raw.updatedAt ?? '',
          ...(raw.expiresAt ? { expiresAt: raw.expiresAt } : {}),
          memberDir,
          runDir,
          ...(projectWork ? { workLocation: 'project' } : {}),
          ...(live ? { live } : {}),
        });
      }
    }
  }

  return { dataDir, workspaceRoot, workspaceHash, liveContainers, entries: results };
}

export async function listSandboxes(
  root: string,
  options: { readonly sessionId?: string } = {},
): Promise<SandboxListResult> {
  const { workspaceHash, liveContainers, entries } = await collectSandboxes(root, options.sessionId);
  const sandboxes: SandboxListEntry[] = entries.map(
    ({ memberDir: _m, runDir: _r, live: _live, workLocation: _location, ...rest }) => rest,
  );
  return {
    workspaceRoot: root,
    workspaceHash,
    sandboxes,
    totalSizeBytes: sandboxes.reduce((sum, item) => sum + item.sizeBytes, 0),
    activeContainers:
      liveContainers === undefined ? null : sandboxes.filter((item) => item.containerRunning).length,
    dockerStatus: liveContainers === undefined ? 'unavailable' : 'available',
  };
}

export async function cleanSandboxes(
  root: string,
  options: {
    readonly all?: boolean;
    readonly olderThanHours?: number;
    readonly sessionId?: string;
    readonly dryRun?: boolean;
    readonly yes?: boolean;
    readonly confirmActive?: (count: number) => Promise<boolean>;
  } = {},
): Promise<SandboxCleanResult> {
  const { dataDir, workspaceRoot, workspaceHash, liveContainers, entries } = await collectSandboxes(
    root,
    options.sessionId,
  );
  const now = Date.now();
  const cutoffMs =
    options.olderThanHours !== undefined ? now - options.olderThanHours * 3600 * 1000 : undefined;
  const mayOwnRun = activeRunCheck(root);
  const selected: DiskSandbox[] = [];
  for (const entry of entries) {
    if (entry.outputState && entry.outputState !== 'verified') continue;
    const { containerState: state, live } = entry;
    if (state === 'unknown' || (live && active(live) && !options.all)) continue;
    const orphan = entry.status === 'running' && (state === 'stopped' || state === 'missing');
    if (orphan && !options.all && (await mayOwnRun(entry.runId))) continue;
    const matches = options.all
      ? true
      : cutoffMs !== undefined
        ? Date.parse(entry.updatedAt || entry.createdAt) <= cutoffMs
        : orphan ||
          (entry.status !== 'running' &&
            (entry.expiresAt === undefined || Date.parse(entry.expiresAt) <= now));
    if (matches && (options.all || entry.status !== 'running' || orphan)) selected.push(entry);
  }
  const containers = new Map<string, DockerContainer>();
  for (const entry of selected) if (entry.live) containers.set(entry.live.id, entry.live);
  if (options.all && !options.sessionId && liveContainers) {
    const protectedIds = entries
      .filter((e) => e.outputState && e.outputState !== 'verified' && isDockerId(e.containerId))
      .map((e) => e.containerId);
    for (const container of liveContainers) {
      if (protectedIds.some((id) => container.id.startsWith(id))) {
        containers.delete(container.id);
        continue;
      }
      if (container.state !== 'unknown') containers.set(container.id, container);
    }
  }
  const networks =
    liveContainers && !options.sessionId
      ? await listRemovableNetworks(
          workspaceHash,
          new Set(containers.keys()),
          options.all ? undefined : mayOwnRun,
        )
      : [];
  const base = {
    workspaceRoot: root,
    dockerStatus: liveContainers === undefined ? ('unavailable' as const) : ('available' as const),
    removedSandboxes: 0,
    removedContainers: 0,
    removedNetworks: 0,
    freedBytes: 0,
  };
  if (options.dryRun) {
    return {
      ...base,
      planned: {
        sandboxes: selected.length,
        containers: containers.size,
        networks: networks.length,
        bytes: selected.reduce((sum, entry) => sum + entry.sizeBytes, 0),
      },
    };
  }
  const activeCount = [...containers.values()].filter(active).length;
  if (activeCount && !options.yes && !(await options.confirmActive?.(activeCount))) {
    throw new UsageError('清理仍在运行的容器需要确认。先使用 --dry-run 查看范围，也可明确传入 --all --yes。');
  }

  const removedIds = new Set<string>();
  for (const container of containers.values()) {
    try {
      await docker('rm', ...(active(container) ? ['-f'] : []), container.id);
      removedIds.add(container.id);
    } catch {
      // Keep the workspace if Docker could not confirm removal.
    }
  }
  for (const entry of selected) {
    if (entry.live && !removedIds.has(entry.live.id)) continue;
    try {
      if (!(await sandboxDirectoryExists(dataDir, entry.memberDir))) continue;
      const metaPath = path.join(entry.memberDir, 'meta.json');
      if (!(await lstat(metaPath)).isFile()) continue;
      const current = JSON.parse(await readFile(metaPath, 'utf8')) as RawMeta;
      if (
        !current ||
        (current.containerId ?? '') !== entry.containerId ||
        (current.updatedAt ?? '') !== entry.updatedAt ||
        (current.status ?? 'unknown') !== entry.status ||
        current.workLocation !== entry.workLocation ||
        path.relative(entry.workDir, resolveSandboxWorkDir(workspaceRoot, dataDir, entry.memberDir, current))
      )
        continue;
      await removeSandboxWorkDir(workspaceRoot, dataDir, entry.memberDir, current);
      await rm(entry.memberDir, { recursive: true, force: true });
    } catch {
      // Preserve metadata so a failed cleanup can be retried.
      continue;
    }
    base.removedSandboxes++;
    base.freedBytes += entry.sizeBytes;
    let parent = path.dirname(entry.memberDir);
    for (;;) {
      if (
        !(await rmdir(parent).then(
          () => true,
          () => false,
        )) ||
        parent === entry.runDir
      )
        break;
      parent = path.dirname(parent);
    }
  }
  for (const networkId of networks) {
    const network = await inspectNetwork(networkId, workspaceHash);
    if (
      network?.containers.length === 0 &&
      (await docker('network', 'rm', networkId).then(
        () => true,
        () => false,
      ))
    ) {
      base.removedNetworks++;
    }
  }
  return { ...base, removedContainers: removedIds.size };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function confirmActiveContainers(count: number): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^(?:y|yes)$/i.test(
      (await terminal.question(`确认停止并删除 ${count} 个仍活动的容器？[y/N] `)).trim(),
    );
  } finally {
    terminal.close();
  }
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
        'dry-run': { type: 'boolean' },
        yes: { type: 'boolean' },
        session: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    throw new UsageError('用法：saturn sandbox list | clean，运行 saturn sandbox --help 查看参数。');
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
  if (sub === 'doctor' && !extra.length) {
    const { diagnoseNativeSandbox } = await import('@saturn-universe/runtime-host');
    const result = await diagnoseNativeSandbox();
    process.stdout.write(
      json
        ? JSON.stringify({ ok: result.available, result }) + '\n'
        : process.stdout.isTTY
          ? formatDetails('沙箱检查', [
              {
                name: result.provider,
                meta: result.platform,
                status: result.available ? 'ok' : 'error',
                detail: result.available ? '隔离工作区检查通过' : (result.reason ?? '不可用'),
              },
            ]) + '\n'
          : [
              '',
              '  Native Sandbox   ' + result.provider + ' · ' + result.platform,
              result.available ? '  ✓ Isolated workspace probe passed' : '  × ' + result.reason,
              '',
            ].join('\n') + '\n',
    );
    if (!result.available) process.exitCode = 1;
    return;
  }
  if (extra.length || !['list', 'clean'].includes(sub)) {
    throw new UsageError('用法：saturn sandbox doctor | list | clean。');
  }

  if (sub === 'list') {
    if (
      parsed.values.all ||
      parsed.values['older-than'] !== undefined ||
      parsed.values['dry-run'] ||
      parsed.values.yes
    ) {
      throw new UsageError('清理参数仅用于 saturn sandbox clean。');
    }
    const result = await listSandboxes(root, sessionId ? { sessionId } : {});
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
      return;
    }
    if (result.dockerStatus === 'unavailable') process.stderr.write('Docker 无法访问，容器状态未知。\n');
    if (process.stdout.isTTY) {
      const ui = cliDisplay();
      process.stdout.write(
        formatDetails(
          '沙箱 · ' + formatBytes(result.totalSizeBytes),
          result.sandboxes.map((item) => ({
            name: item.runId,
            meta: [item.status, item.backend, formatBytes(item.sizeBytes)].join(' · '),
            detail: [
              item.sessionId,
              item.role,
              item.memberId,
              item.sandboxProfile,
              item.containerId?.slice(0, 12),
              item.containerState,
              item.outputState === 'pending' ? '保存待确认' : '',
            ]
              .filter(Boolean)
              .join(' · '),
            path: item.workDir,
          })),
          '当前工作区没有沙箱。',
          ui,
        ) + '\n',
      );
      return;
    }
    if (!result.sandboxes.length) {
      process.stdout.write(`No sandboxes found for ${result.workspaceRoot}.\n`);
      return;
    }
    process.stdout.write(
      `Sandboxes for ${result.workspaceRoot} (active=${result.activeContainers ?? 'unknown'}, total=${formatBytes(result.totalSizeBytes)}):\n`,
    );
    for (const item of result.sandboxes) {
      const containerTag = item.containerId
        ? `${item.containerId.slice(0, 12)}(${item.containerState})`
        : 'none';
      const sessionTag = item.sessionId ? `${item.sessionId.slice(0, 8)}/` : '';
      process.stdout.write(
        `  - ${sessionTag}${item.runId} [${item.role}:${item.memberId}/${item.sandboxProfile}] ${item.backend} status=${item.status}${item.outputState === 'pending' ? ' · 保存待确认' : ''} container=${containerTag} size=${formatBytes(item.sizeBytes)}\n    ${item.workDir}\n`,
      );
    }
    return;
  }

  const all = Boolean(parsed.values.all);
  const olderThanRaw = parsed.values['older-than'];
  if (all && olderThanRaw !== undefined) {
    throw new UsageError('--all 和 --older-than 只能使用一个。');
  }
  if (parsed.values.yes && !all) {
    throw new UsageError('--yes 仅用于确认 --all。');
  }
  let olderThanHours: number | undefined;
  if (olderThanRaw !== undefined) {
    olderThanHours = Number(olderThanRaw);
    if (!Number.isFinite(olderThanHours) || olderThanHours <= 0) {
      throw new UsageError('--older-than 需要一个大于 0 的小时数。');
    }
  }
  const result = await cleanSandboxes(root, {
    all,
    dryRun: Boolean(parsed.values['dry-run']),
    yes: Boolean(parsed.values.yes),
    ...(process.stdin.isTTY && process.stderr.isTTY && !json
      ? { confirmActive: confirmActiveContainers }
      : {}),
    ...(olderThanHours !== undefined ? { olderThanHours } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
  if (json) {
    process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
    return;
  }
  if (result.dockerStatus === 'unavailable')
    process.stderr.write('Docker 无法访问，已保留状态未知的容器和工作目录。\n');
  if (result.planned) {
    const { sandboxes, containers, networks, bytes } = result.planned;
    if (process.stdout.isTTY) {
      process.stdout.write(
        cliDisplay().key(
          '计划清理',
          sandboxes + ' 个沙箱 · ' + containers + ' 个容器 · ' + networks + ' 个网络 · ' + formatBytes(bytes),
          'accent',
        ) + '\n',
      );
      return;
    }
    process.stdout.write(
      `Planned cleanup of ${sandboxes} sandbox(es), ${containers} container(s), ${networks} network(s), and ${formatBytes(bytes)}.\n`,
    );
    return;
  }
  writeSuccess(
    '已清理 ' +
      result.removedSandboxes +
      ' 个沙箱 · ' +
      result.removedContainers +
      ' 个容器 · ' +
      result.removedNetworks +
      ' 个网络 · 释放 ' +
      formatBytes(result.freedBytes),
    `Cleaned ${result.removedSandboxes} sandbox(es), removed ${result.removedContainers} container(s) and ${result.removedNetworks} network(s), freed ${formatBytes(result.freedBytes)}.`,
  );
}
