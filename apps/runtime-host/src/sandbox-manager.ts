import { selectBackend } from './native-provider.js';
import { nativeSessions } from './native-sessions.js';
import { inventory } from '@saturn-universe/storage/copy-inventory';
import { fingerprint, saveDeliverables } from '@saturn-universe/storage/deliverables';
import { saturnHomeDir } from '@saturn-universe/protocol';
import {
  projectSandboxWorkDir,
  removeSandboxWorkDir,
  resolveSandboxWorkDir,
  sandboxDirectoryExists,
  workspaceDataDir,
} from '@saturn-universe/storage/workspace-paths';
import type { SandboxWorkRecord } from '@saturn-universe/storage/workspace-paths';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, existsSync, realpathSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError, validateWorkSubpath, waitForOperation } from '@saturn-universe/core';
import type {
  AgentSessionId,
  HostSandboxStatus,
  LoggerPort,
  ModeDefinition,
  RunId,
  SandboxBackendKind,
  SandboxConfig,
  SandboxLaunchConfig,
  SandboxNetworkMode,
  SandboxReadonlyMount,
  SessionId,
  WorkerSandboxProfile,
} from '@saturn-universe/core';
import type { RunResourceProvider, SandboxConfigProvider } from '@saturn-universe/plugin-sdk';
import {
  assertSandboxPathContained,
  computeDirectoryBytes,
  confirmWorkspaceContainerStopped,
  createContainerSandboxBackend,
  createDockerContainerRunner,
  createHostExecutionBackend,
  DEFAULT_ALLOWED_TARGET_CAPABILITIES,
  egressDestinations,
  isContainedPath,
  isWorkspaceContainerWriteQuarantined,
  validateReadonlyMount,
  validateTargetCapabilities,
  validateTargetName,
  validateTargetSeedFilePath,
} from '@saturn-universe/tools';
import type {
  ContainerBackendKind,
  ContainerRunner,
  ContainerSandboxSession,
  ExecutionBackend,
  TargetSeedMount,
} from '@saturn-universe/tools';
import { resolveSessionPaths } from './session-paths.js';
import { createSandboxLaunchConfig } from './sandbox-launch.js';
import { createRunConnection } from './run-connection.js';
import { createRunResources, type ResourceGrant } from './run-resources.js';

export interface SandboxMetaRecord {
  readonly version: 1;
  readonly workspaceRoot: string;
  readonly workspaceHash: string;
  readonly modeRef?: string;
  readonly sessionId?: string;
  readonly runId: string;
  readonly role: 'main' | 'worker' | 'target';
  readonly memberId: string;
  readonly agentSessionId: string;
  readonly sandboxProfile: WorkerSandboxProfile | 'main' | 'target';
  readonly backend: SandboxBackendKind;
  readonly image: string;
  readonly containerId: string;
  readonly containerName: string;
  readonly workDir: string;
  readonly workLocation?: 'project';
  readonly readonly: boolean;
  readonly workSubpath?: string;
  readonly network: SandboxNetworkMode;
  readonly networkName?: string;
  readonly port?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
  readonly outputState?: 'pending' | 'verified';
  readonly outputId?: string;
  readonly baselineHash?: string;
  readonly outputLimit?: number;
  readonly outputFailure?: string;
  readonly outputDirectories?: readonly string[];
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled' | 'quota_exceeded' | 'cleaned';
}

export interface SandboxProbeContext {
  readonly backend: string;
  readonly image?: string;
  readonly containerWorkDir?: string;
  readonly network?: string;
  readonly fallbackActive?: boolean;
  readonly probeSummary?: string;
  readonly capAdd?: readonly string[];
  readonly tmpNoexec?: boolean;
  readonly kvmActive?: boolean;
  readonly workSubpath?: string;
  readonly hostWorkspaceRoot?: string;
}

interface HostWorkerWorkspace {
  readonly subpath: string;
  readonly sourceDir: string;
  readonly workspaceRoot: string;
}

export interface WorkspaceSandboxCleanup {
  readonly started: boolean;
  run(cleanup: () => Promise<void>): Promise<void>;
}

export interface SandboxManagerOptions {
  readonly root: string;
  readonly mode: ModeDefinition;
  readonly logger: LoggerPort;
  readonly allowUnsafeFallback?: boolean;
  readonly runner?: ContainerRunner;
  readonly checkKvmAvailable?: () => boolean;
  readonly cleanupOrphans?: WorkspaceSandboxCleanup;
}

export interface SandboxTargetStartInput {
  readonly runId: RunId;
  readonly agentSessionId?: AgentSessionId;
  readonly name?: string;
  readonly command: string;
  readonly port: number;
  readonly capabilities?: readonly string[];
  readonly seedFiles?: Readonly<Record<string, string>>;
  readonly readyTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SandboxTargetStartResult {
  readonly targetId: string;
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly network: string;
  readonly status: 'running';
  readonly initialLogs: string;
}

export interface SandboxTargetStopResult {
  readonly targetId: string;
  readonly name: string;
  readonly status: 'stopped';
}

export interface SandboxTargetLogsResult {
  readonly targetId: string;
  readonly name: string;
  readonly logs: string;
  readonly truncated: boolean;
}

export interface SandboxMainSyncResult {
  readonly synced: readonly string[];
  readonly skipped: readonly string[];
  readonly partial: boolean;
}

export interface SandboxManager {
  readonly executionBackend: ExecutionBackend;
  jobSandbox(
    runId: RunId,
    agentSessionId: AgentSessionId,
    sessionId: string,
  ): { session: ContainerSandboxSession; runner: ContainerRunner };
  activate(signal?: AbortSignal): Promise<void>;
  registerConfigProvider(pluginId: string, version: string, provider: SandboxConfigProvider): () => void;
  registerRunResource(pluginId: string, version: string, provider: RunResourceProvider): () => void;
  resourceBindings(): readonly string[];
  checkResources(
    runId: RunId,
    agentSessionId: AgentSessionId,
    signal: AbortSignal,
  ): Promise<void> | undefined;
  ensureMainSandbox(
    runId: RunId,
    agentSessionId: AgentSessionId,
    sessionId?: string,
    signal?: AbortSignal,
    options?: { readonly preserveJobOutputs?: boolean },
  ): Promise<void>;
  syncMainWorkspaceSubpaths(
    runId: RunId,
    subpaths: readonly string[],
    sessionId?: string,
  ): Promise<SandboxMainSyncResult>;
  ensureWorkerSandbox(input: {
    readonly runId: RunId;
    readonly sessionId?: string;
    readonly memberId: string;
    readonly agentSessionId: AgentSessionId;
    readonly parentAgentSessionId?: AgentSessionId;
    readonly sandboxProfile?: WorkerSandboxProfile;
    readonly workSubpath?: string;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  isAgentIsolated(runId: RunId, agentSessionId: AgentSessionId): boolean;
  getHostWorkerWorkspace(runId: RunId, agentSessionId: AgentSessionId): HostWorkerWorkspace | undefined;
  teardownWorker(
    runId: RunId,
    agentSessionId: AgentSessionId,
    status: 'completed' | 'failed' | 'interrupted',
  ): Promise<void>;
  teardownRun(runId: RunId, status?: string): Promise<void>;
  getProbeContext(runId?: RunId, agentSessionId?: AgentSessionId): SandboxProbeContext | undefined;
  isTargetServicesEnabled(): boolean;
  isWorkerTargetServicesEnabled(): boolean;
  startTarget(input: SandboxTargetStartInput): Promise<SandboxTargetStartResult>;
  stopTarget(runId: RunId, name?: string, agentSessionId?: AgentSessionId): Promise<SandboxTargetStopResult>;
  getTargetLogs(
    runId: RunId,
    name?: string,
    tailLines?: number,
    agentSessionId?: AgentSessionId,
  ): Promise<SandboxTargetLogsResult>;
  readonly hasPendingWork?: boolean;
  status(): HostSandboxStatus;
  dispose(): Promise<void>;
}

const DEFAULT_IMAGES: Record<ContainerBackendKind, string> = {
  docker: 'saturn-sandbox:latest',
  gvisor: 'saturn-sandbox:latest',
  sysbox: 'saturn-sandbox:latest',
};

const defaultSnapshotExclusions = ['node_modules', '.venv', 'target'];

function isProtectedSnapshotName(name: string): boolean {
  const normalized = name.toLowerCase();
  return normalized === '.saturn' || normalized.startsWith('.env');
}

function snapshotDirectoryName(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

export function sanitizeSandboxSegment(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.\.+/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'unknown';
  return cleaned.slice(0, 64);
}

export function computeWorkspaceHash(workspaceRoot: string): string {
  const normalized = process.platform === 'win32' ? workspaceRoot.toLowerCase() : workspaceRoot;
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

async function writeMetaAtomic(metaPath: string, record: SandboxMetaRecord): Promise<void> {
  await mkdir(path.dirname(metaPath), { recursive: true });
  const temp = `${metaPath}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(record, null, 2) + '\n', 'utf8');
    } finally {
      await handle.close();
    }
    await rename(temp, metaPath);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

async function snapshotWorkspaceToWorkDir(
  workspaceRoot: string,
  workDir: string,
  excludedDirectories: ReadonlySet<string>,
  softLimitBytes?: number,
  baseline?: Map<string, string>,
  native = false,
): Promise<void> {
  const canonicalRoot = await realpath(workspaceRoot);
  if (!native) {
    await rm(workDir, { recursive: true, force: true });
    await mkdir(workDir, { recursive: true });
  }
  const homeDir = await realpath(saturnHomeDir()).catch(() => saturnHomeDir());
  let totalBytes = 0;

  async function walk(srcDir: string, destDir: string): Promise<void> {
    const entries = await readdir(srcDir, { withFileTypes: true });
    const copies: (() => Promise<void>)[] = [];
    const flush = async () => {
      const results = await Promise.allSettled(copies.splice(0).map((copy) => copy()));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    };
    for (const entry of entries) {
      if (
        isProtectedSnapshotName(entry.name) ||
        (native && (entry.name.toLowerCase() === '.git' || entry.isSymbolicLink()))
      )
        continue;
      const excludedDirectory = excludedDirectories.has(snapshotDirectoryName(entry.name));
      if (excludedDirectory && entry.isDirectory()) continue;
      const srcPath = path.join(srcDir, entry.name);
      if (srcPath === homeDir || srcPath === workDir) continue;
      const destPath = path.join(destDir, entry.name);
      // Keep the link check next to the copy and share the eight-file limit
      // across metadata reads and data transfers.
      const enqueue = (known?: import('node:fs').Stats) => {
        copies.push(async () => {
          const file = known ?? (await lstat(srcPath));
          if (!file.isFile() || (native && file.nlink !== 1)) return;
          totalBytes += file.size;
          if (softLimitBytes !== undefined && totalBytes > softLimitBytes) {
            throw new RuntimeError(
              'SANDBOX_DISK_LIMIT_EXCEEDED',
              `Workspace snapshot exceeded sandbox disk soft limit (${softLimitBytes} bytes)`,
            );
          }
          await copyFile(srcPath, destPath, fsConstants.COPYFILE_FICLONE);
          if (process.platform !== 'win32') {
            await chmod(destPath, file.mode & 0o777).catch(() => {});
          }
          if (baseline)
            baseline.set(
              path.relative(workDir, destPath).split(path.sep).join('/'),
              fingerprint(await lstat(destPath)),
            );
        });
      };
      if (native && entry.isFile()) {
        enqueue();
        if (copies.length === 8) await flush();
        continue;
      }
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(srcPath);
      } catch (error) {
        if (native) throw error;
        continue;
      }
      if (native && (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1))) continue;
      if (info.isSymbolicLink()) {
        const link = await readlink(srcPath).catch(() => undefined);
        if (!link || path.isAbsolute(link)) continue;
        const target = path.resolve(srcDir, link);
        if (!isContainedPath(canonicalRoot, target)) continue;
        if (isContainedPath(homeDir, target) || isContainedPath(workDir, target)) continue;
        const real = await realpath(srcPath).catch(() => undefined);
        if (!real || snapshotDirectoryName(real) !== snapshotDirectoryName(target)) continue;
        const targetInfo = await lstat(real).catch(() => undefined);
        if (!targetInfo || (!targetInfo.isDirectory() && !targetInfo.isFile())) continue;
        const segments = path.relative(canonicalRoot, real).split(path.sep);
        if (segments.some(isProtectedSnapshotName)) continue;
        const directorySegments = targetInfo.isDirectory() ? segments : segments.slice(0, -1);
        if (directorySegments.some((part) => excludedDirectories.has(snapshotDirectoryName(part)))) continue;
        if (excludedDirectory && targetInfo.isDirectory()) continue;
        try {
          await symlink(
            path.relative(srcDir, real) || '.',
            destPath,
            targetInfo.isDirectory() ? 'dir' : 'file',
          );
        } catch (error) {
          if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
          // Windows may require developer mode to preserve relative symlinks.
        }
        continue;
      }
      if (info.isDirectory()) {
        if (excludedDirectory) continue;
        await mkdir(destPath, { recursive: true });
        await walk(srcPath, destPath);
      } else if (info.isFile()) {
        enqueue(info);
        if (copies.length === 8) await flush();
      }
    }
    if (copies.length) await flush();
  }

  await walk(canonicalRoot, workDir);
}

async function resolveContainedSubpathDir(baseDir: string, subpath: string): Promise<string | undefined> {
  if (!existsSync(baseDir)) return undefined;
  const canonicalBase = await realpath(baseDir).catch(() => undefined);
  if (!canonicalBase) return undefined;
  const candidate = path.resolve(canonicalBase, ...subpath.split('/'));
  if (!isContainedPath(canonicalBase, candidate)) return undefined;
  try {
    const realTarget = await realpath(candidate);
    const info = await lstat(realTarget);
    if (
      canonicalBase !== realTarget &&
      isContainedPath(canonicalBase, realTarget) &&
      !path.relative(canonicalBase, realTarget).split(path.sep).some(isProtectedSnapshotName) &&
      info.isDirectory()
    ) {
      return realTarget;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function checkScopedHostPath(baseDir: string, candidate: string): void {
  const relative = path.relative(baseDir, candidate);
  if (!relative || relative.split(path.sep).some((part) => /^(\.git|\.saturn|\.env(?:\..*)?)$/i.test(part))) {
    throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Worker workSubpath resolves to a protected directory');
  }
}

async function resolveScopedHostSubpathDir(baseDir: string, subpath: string): Promise<string | undefined> {
  const base = await lstat(baseDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!base) return undefined;
  if (!base.isDirectory()) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Worker workSubpath base is not a directory');
  }
  const candidate = await assertSandboxPathContained(baseDir, subpath);
  checkScopedHostPath(baseDir, candidate);
  const info = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return undefined;
  if (!info.isDirectory()) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Worker workSubpath does not resolve to a directory');
  }
  return candidate;
}

async function resolveWorkSubpathSource(
  workspaceRoot: string,
  rawSubpath: string,
  sessionId?: string,
  mainWorkDir?: string,
  scopedHost = false,
  requireExisting = false,
): Promise<{ readonly subpath: string; readonly sourceDir: string }> {
  let subpath: string;
  try {
    subpath = validateWorkSubpath(rawSubpath);
  } catch (error) {
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      error instanceof Error ? error.message : `Invalid workSubpath: ${rawSubpath}`,
    );
  }
  const resolveDirectory = scopedHost ? resolveScopedHostSubpathDir : resolveContainedSubpathDir;
  const sourceRoot = scopedHost ? await realpath(workspaceRoot) : workspaceRoot;
  if (sessionId) {
    const { assetsDir } = resolveSessionPaths(sourceRoot, sessionId);
    if (scopedHost) {
      const anchor =
        workspaceDataDir(sourceRoot) === path.join(sourceRoot, '.saturn') ? sourceRoot : saturnHomeDir();
      const canonicalAnchor = await realpath(anchor);
      const expected = path.join(canonicalAnchor, path.relative(anchor, assetsDir));
      if (path.relative(expected, await assertSandboxPathContained(canonicalAnchor, expected)))
        throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'The session assets directory has moved');
    }
    const fromAssets = await resolveDirectory(assetsDir, subpath);
    if (fromAssets) return { subpath, sourceDir: fromAssets };
  }
  const canonicalRoot = scopedHost ? sourceRoot : await realpath(workspaceRoot);
  const candidate = path.resolve(canonicalRoot, ...subpath.split('/'));
  if (!isContainedPath(canonicalRoot, candidate)) {
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      `Worker workSubpath escapes workspace root: ${rawSubpath}`,
    );
  }
  const fromRoot = await resolveDirectory(canonicalRoot, subpath);
  if (fromRoot) return { subpath, sourceDir: fromRoot };
  if (mainWorkDir) {
    const fromMainSandbox = await resolveContainedSubpathDir(mainWorkDir, subpath);
    if (fromMainSandbox) return { subpath, sourceDir: fromMainSandbox };
  }
  const invalidDirectory = () =>
    new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      `Worker workSubpath must resolve to a directory inside workspace: ${subpath}`,
    );
  if (requireExisting) throw invalidDirectory();
  if (scopedHost) {
    const target = await assertSandboxPathContained(canonicalRoot, candidate);
    checkScopedHostPath(canonicalRoot, target);
    await mkdir(target, { recursive: true });
    const sourceDir = await resolveScopedHostSubpathDir(canonicalRoot, subpath);
    if (!sourceDir) throw invalidDirectory();
    return { subpath, sourceDir };
  }
  // Find the nearest existing ancestor without following dangling links. Resolve it
  // before creating anything so a missing child through an outside link cannot write there.
  let ancestor = candidate;
  const missing: string[] = [];
  try {
    while (ancestor !== canonicalRoot) {
      const info = await lstat(ancestor).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info) break;
      missing.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
    const realAncestor = await realpath(ancestor);
    if (
      !isContainedPath(canonicalRoot, realAncestor) ||
      path.relative(canonicalRoot, realAncestor).split(path.sep).some(isProtectedSnapshotName) ||
      !(await lstat(realAncestor)).isDirectory()
    )
      throw invalidDirectory();
    const target = path.join(realAncestor, ...missing);
    if (missing.length > 0) await mkdir(target, { recursive: true });
    const sourceDir = await resolveContainedSubpathDir(canonicalRoot, subpath);
    if (sourceDir) return { subpath, sourceDir };
  } catch {
    throw invalidDirectory();
  }
  throw invalidDirectory();
}

function resolveReadonlyMounts(
  workspaceRoot: string,
  mounts: SandboxConfig['readonlyMounts'],
): readonly SandboxReadonlyMount[] {
  if (!mounts?.length) return [];
  const resolved: SandboxReadonlyMount[] = [];
  for (const mount of mounts) {
    const preValidated = validateReadonlyMount(mount);
    const hostPath = path.isAbsolute(preValidated.hostPath)
      ? path.resolve(preValidated.hostPath)
      : path.resolve(workspaceRoot, preValidated.hostPath);
    const validated = validateReadonlyMount({
      hostPath,
      containerPath: preValidated.containerPath,
    });
    if (existsSync(hostPath)) {
      const realHost = realpathSync(hostPath);
      const canonical = validateReadonlyMount({
        hostPath: realHost,
        containerPath: validated.containerPath,
      });
      resolved.push(canonical);
    } else {
      resolved.push(validated);
    }
  }
  return resolved;
}

export function createSandboxManager(options: SandboxManagerOptions): SandboxManager {
  const { root, mode, logger, allowUnsafeFallback = false } = options;
  const checkKvmAvailable =
    options.checkKvmAvailable ?? (() => process.platform !== 'win32' && existsSync('/dev/kvm'));
  const sandboxConfig: SandboxConfig = mode.sandbox ?? {
    backend: 'host',
    scope: 'none',
    fallbackPolicy: 'fail_closed',
  };
  const snapshotExclusions = new Set(
    (sandboxConfig.snapshotExclude ?? defaultSnapshotExclusions).map(snapshotDirectoryName),
  );
  const ttlHours =
    sandboxConfig.retention?.mode === 'ttl' ? (sandboxConfig.retention.ttlHours ?? 24) : undefined;
  const retentionExpiry = (now: string) =>
    ttlHours === undefined
      ? {}
      : { expiresAt: new Date(Date.parse(now) + ttlHours * 3600 * 1000).toISOString() };
  const backend = selectBackend(sandboxConfig);
  if ((sandboxConfig.backend === 'auto' || backend === 'native') && allowUnsafeFallback)
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Native and auto do not allow unsafe Host fallback');
  const scope = sandboxConfig.scope ?? (backend === 'host' ? 'none' : 'per_run_and_worker');
  const scopeHostWorkers = backend === 'host' && scope === 'per_run_and_worker';
  const strict = sandboxConfig.network === 'strict_proxy';
  if (strict) {
    if (
      backend !== 'docker' ||
      scope === 'none' ||
      sandboxConfig.networkName !== undefined ||
      sandboxConfig.proxyUrl !== undefined ||
      Object.keys(sandboxConfig.extraHosts ?? {}).length ||
      !sandboxConfig.strictProxy ||
      sandboxConfig.fallbackPolicy === 'allow_host_fallback'
    )
      throw new RuntimeError(
        'SANDBOX_CONFIG_INVALID',
        'Strict proxy requires Docker isolation, an allowlist and Host-owned networking',
      );
    egressDestinations(sandboxConfig.strictProxy.allowedDestinations);
  } else if (sandboxConfig.strictProxy) {
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      'strict_proxy options require the strict_proxy network mode',
    );
  }
  const launchConfig = createSandboxLaunchConfig(sandboxConfig);
  const lifetime = new AbortController();
  const workspaceHash = computeWorkspaceHash(root);
  const workspaceRoot = realpathSync.native(root);
  const resources = createRunResources(workspaceRoot);
  const dataDir = workspaceDataDir(root);
  const sandboxesRoot = path.join(dataDir, 'sandboxes');
  const sessionsRoot = path.join(dataDir, 'sessions');
  const resolveSandboxesBase = (sessionId?: string) =>
    sessionId ? resolveSessionPaths(root, sessionId).sandboxesDir : sandboxesRoot;
  const runner = options.runner ?? createDockerContainerRunner();
  const connections = createRunConnection(runner, workspaceHash, logger);
  const hostWorkerWorkspaces = new Map<RunId, Map<AgentSessionId, HostWorkerWorkspace>>();
  const hostFallback = createHostExecutionBackend(
    (wd) => wd,
    ({ runId, agentSessionId } = {}) => {
      if (!runId || !agentSessionId) return;
      const workspace = getHostWorkerWorkspace(runId, agentSessionId);
      if (workspace) {
        return { effectiveRoot: workspace.sourceDir, hostWorkspaceRoot: workspace.workspaceRoot };
      }
    },
  );

  let state: HostSandboxStatus['state'] = backend === 'host' || scope === 'none' ? 'disabled' : 'unavailable';
  let fallbackActive = false;
  let statusReason: string | undefined;
  let disposed = false;
  let ttlCleanupTimer: ReturnType<typeof setInterval> | undefined;
  let workspaceRecoveryTimer: ReturnType<typeof setInterval> | undefined;

  interface ActiveEntry {
    readonly grant?: ResourceGrant;
    readonly session: ContainerSandboxSession;
    readonly launch: SandboxLaunchConfig;
    readonly metaPath: string;
    readonly memberDir: string;
    readonly workSubpath?: string;
    meta: SandboxMetaRecord;
  }

  interface ActiveTargetEntry {
    readonly name: string;
    readonly runId: RunId;
    readonly ownerAgentSessionId: AgentSessionId;
    readonly containerId: string;
    readonly containerName: string;
    readonly networkName: string;
    readonly port: number;
    readonly targetDir: string;
    readonly workDir: string;
    readonly seedDir: string;
    readonly metaPath: string;
    meta: SandboxMetaRecord;
  }

  interface UnrecordedProjectWork {
    readonly memberDir: string;
    readonly record: SandboxWorkRecord;
  }

  interface MemberNetworkState {
    readonly runId: RunId;
    readonly networkName: string;
    readonly connectedContainers: Set<string>;
  }

  interface StrictEgress extends MemberNetworkState {
    readonly proxyId: string;
  }

  const maxConcurrentContainers = sandboxConfig.maxConcurrentContainers ?? 6;
  const sessionsByAgentSession = new Map<AgentSessionId, ActiveEntry>();
  const sandboxRequiredSessions = new Set<AgentSessionId>();
  const quotaExceededSessions = new Map<
    AgentSessionId,
    { readonly entry: ActiveEntry; consecutiveFailures: number }
  >();
  const runMemberSessions = new Map<RunId, Set<AgentSessionId>>();
  const childSessionsByParent = new Map<AgentSessionId, Set<AgentSessionId>>();
  const parentBySession = new Map<AgentSessionId, AgentSessionId>();
  const runProbeContext = new Map<RunId, SandboxProbeContext>();
  const pendingAllocations = new Map<AgentSessionId, { runId: RunId; work: Promise<void> }>();
  const pendingRecoveries = new Map<AgentSessionId, Promise<ContainerSandboxSession | undefined>>();
  const pendingRunTeardowns = new Map<RunId, Promise<void>>();
  const pendingFinalizations = new Map<AgentSessionId, Promise<void>>();
  const runLaunchConfigs = new Map<RunId, Promise<SandboxLaunchConfig>>();
  const strictEgress = new Map<AgentSessionId, StrictEgress>();
  const memberNetworks = new Map<AgentSessionId, MemberNetworkState>();
  const memberTargets = new Map<AgentSessionId, Map<string, ActiveTargetEntry>>();
  const pendingTargets = new Map<AgentSessionId, Set<string>>();
  const pendingNetworkCreations = new Map<AgentSessionId, Promise<MemberNetworkState>>();
  const tornDownSessions = new Map<AgentSessionId, RunId>();
  let activeCleanup: Promise<void> | undefined;
  let cleanupRequested = false;
  let reservedContainers = 0;
  const slotWaiters: {
    runId: RunId;
    agentSessionId: AgentSessionId;
    grant(): void;
    cancel(error: unknown): void;
  }[] = [];

  function countActiveTargets(): number {
    let count = 0;
    for (const map of memberTargets.values()) count += map.size;
    return count;
  }

  function activeContainerCount(): number {
    return sessionsByAgentSession.size + countActiveTargets() + reservedContainers;
  }

  function dispatchSlots() {
    while (slotWaiters.length && activeContainerCount() < maxConcurrentContainers)
      slotWaiters.shift()!.grant();
  }

  function reserveContainer(
    runId: RunId,
    agentSessionId: AgentSessionId,
    signal: AbortSignal,
  ): Promise<() => void> {
    signal.throwIfAborted();
    if (tornDownSessions.get(agentSessionId) === runId)
      throw new RuntimeError('SANDBOX_UNAVAILABLE', 'The team member is closing');
    return new Promise((resolve, reject) => {
      const cancel = (error: unknown) => {
        const index = slotWaiters.indexOf(waiter);
        if (index >= 0) slotWaiters.splice(index, 1);
        clean();
        reject(error);
      };
      const abort = () => cancel(signal.reason);
      const timer = setTimeout(
        () =>
          cancel(
            new RuntimeError('SANDBOX_SLOT_WAIT_TIMEOUT', 'Timed out waiting for a sandbox container slot'),
          ),
        5 * 60_000,
      ).unref();
      const clean = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      };
      const waiter = {
        runId,
        agentSessionId,
        cancel,
        grant() {
          clean();
          reservedContainers++;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            reservedContainers--;
            dispatchSlots();
          });
        },
      };
      slotWaiters.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
      dispatchSlots();
    });
  }

  const resolvedImage =
    backend === 'host' || backend === 'native' ? undefined : (sandboxConfig.image ?? DEFAULT_IMAGES[backend]);
  const egressImage = sandboxConfig.strictProxy?.image ?? DEFAULT_IMAGES.docker;
  const containerBackend: ContainerBackendKind | undefined =
    backend === 'host' || backend === 'native' ? undefined : backend;
  const { gpuDevice, ...sharedResourceLimits } = sandboxConfig.resources ?? {};
  const softLimitBytes =
    sandboxConfig.resources?.diskSoftLimitMb !== undefined
      ? sandboxConfig.resources.diskSoftLimitMb * 1024 * 1024
      : undefined;

  async function readStoredSandbox(memberDir: string): Promise<Partial<SandboxMetaRecord> | undefined> {
    if (!(await sandboxDirectoryExists(dataDir, memberDir))) return;
    const metaPath = path.join(memberDir, 'meta.json');
    const info = await lstat(metaPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) return;
    if (!info.isFile()) throw new Error(`Sandbox metadata is not a regular file: ${metaPath}`);
    return JSON.parse(await readFile(metaPath, 'utf8')) as Partial<SandboxMetaRecord>;
  }

  async function storedWorkDir(memberDir: string, record: SandboxWorkRecord): Promise<string> {
    const workDir = resolveSandboxWorkDir(workspaceRoot, dataDir, memberDir, record);
    await sandboxDirectoryExists(record.workLocation === 'project' ? workspaceRoot : dataDir, workDir);
    return workDir;
  }

  async function prepareProjectWorkDir(memberDir: string, workDir: string): Promise<void> {
    await sandboxDirectoryExists(workspaceRoot, workDir);
    const directory = path.dirname(workDir);
    const created = await mkdir(directory, { recursive: true });
    const ignorePath = path.join(directory, '.gitignore');
    try {
      await writeFile(ignorePath, '*\n', { flag: 'wx' }).catch(async (error: NodeJS.ErrnoException) => {
        if (
          error.code !== 'EEXIST' ||
          !(await lstat(ignorePath)).isFile() ||
          (await readFile(ignorePath, 'utf8')).trim() !== '*'
        ) {
          throw error;
        }
      });
    } catch (error) {
      if (created) {
        await removeSandboxWorkDir(workspaceRoot, dataDir, memberDir, {
          workDir,
          workLocation: 'project',
        }).catch(() => {});
      }
      throw error;
    }
  }

  async function startWithSandboxWork<T>(
    memberDir: string,
    previous: Partial<SandboxMetaRecord> | undefined,
    signal: AbortSignal,
    prepare: (workDir: string) => Promise<void>,
    start: (workDir: string) => Promise<T>,
  ): Promise<{ workDir: string; workLocation?: 'project'; started: T }> {
    const legacyWorkDir = path.join(memberDir, 'work');
    const useLegacy = async (reason?: unknown) => {
      signal.throwIfAborted();
      if (reason !== undefined) {
        logger.info(
          {
            code: 'SANDBOX_WORK_DIR_FALLBACK',
            projectWorkDir: projectSandboxWorkDir(workspaceRoot, dataDir, memberDir),
            workDir: legacyWorkDir,
            reason: reason instanceof Error ? reason.message : String(reason),
          },
          'Using the original sandbox work directory because the project copy is unavailable',
        );
      }
      await sandboxDirectoryExists(dataDir, legacyWorkDir);
      await prepare(legacyWorkDir);
      signal.throwIfAborted();
      return { workDir: legacyWorkDir, started: await start(legacyWorkDir) };
    };
    if (previous) {
      const workDir = await storedWorkDir(memberDir, previous);
      if (previous.workLocation === 'project') await prepareProjectWorkDir(memberDir, workDir);
      await prepare(workDir);
      signal.throwIfAborted();
      return {
        workDir,
        ...(previous.workLocation ? { workLocation: previous.workLocation } : {}),
        started: await start(workDir),
      };
    }
    if (await sandboxDirectoryExists(dataDir, legacyWorkDir)) return useLegacy();

    const workDir = projectSandboxWorkDir(workspaceRoot, dataDir, memberDir);
    const directory = path.dirname(workDir);
    const record = { workDir, workLocation: 'project' as const };
    try {
      await prepareProjectWorkDir(memberDir, workDir);
    } catch (error) {
      return useLegacy(error);
    }
    try {
      await prepare(workDir);
      signal.throwIfAborted();
      return { ...record, started: await start(workDir) };
    } catch (error) {
      await removeSandboxWorkDir(workspaceRoot, dataDir, memberDir, record).catch(() => {});
      signal.throwIfAborted();
      const failure = error as (NodeJS.ErrnoException & { dest?: string }) | undefined;
      const unavailable =
        ['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTSUP'].includes(
          failure?.code ?? '',
        ) && [failure?.path, failure?.dest].some((file) => file && isContainedPath(directory, file));
      const mountRejected =
        error instanceof RuntimeError &&
        ['SANDBOX_START_FAILED', 'SANDBOX_TARGET_START_FAILED'].includes(error.code) &&
        /\b(?:file[- ]?sharing|not (?:been )?shared|volumes?|bind(?:s|ing)?|mount(?:s|ed|ing)?|permission denied)\b/i.test(
          error.message,
        );
      if (unavailable || mountRejected) return useLegacy(error);
      throw error;
    }
  }

  async function startMemberContainer(params: {
    readonly runId: RunId;
    readonly agentSessionId: AgentSessionId;
    readonly memberId: string;
    readonly workDir: string;
    readonly containerWorkDir: string;
    readonly readonly: boolean;
    readonly effectiveNetwork: SandboxNetworkMode;
    readonly readonlyMounts: readonly SandboxReadonlyMount[];
    readonly resourceGrant?: ResourceGrant;
    readonly replacing?: boolean;
    readonly launch: SandboxLaunchConfig;
    readonly signal?: AbortSignal;
    readonly logKvmUnavailable: boolean;
    readonly role: SandboxMetaRecord['role'];
  }): Promise<{ readonly containerId: string; readonly containerName: string; readonly kvmActive: boolean }> {
    const safeRun = sanitizeSandboxSegment(params.runId);
    const safeMember = sanitizeSandboxSegment(params.memberId);
    const kvmRequested = sandboxConfig.kvm === true;
    const kvmActive = kvmRequested && checkKvmAvailable();
    if (kvmRequested && !kvmActive && params.logKvmUnavailable) {
      logger.info(
        {
          code: 'SANDBOX_KVM_UNAVAILABLE',
          device: '/dev/kvm',
          modeRef: mode.ref,
          runId: params.runId,
          memberId: params.memberId,
        },
        'KVM requested but /dev/kvm is unavailable on host; continuing without KVM',
      );
    }
    const posixUser =
      process.platform !== 'win32' &&
      containerBackend !== 'sysbox' &&
      typeof process.getuid === 'function' &&
      typeof process.getgid === 'function'
        ? `${process.getuid()}:${process.getgid()}`
        : undefined;
    const containerName = `saturn-${workspaceHash}-${safeRun.slice(0, 12)}-${safeMember.slice(0, 16)}-${randomUUID().slice(0, 8)}`;
    if (params.resourceGrant)
      await params.resourceGrant.check(params.signal ?? lifetime.signal, params.replacing);
    params.signal?.throwIfAborted();
    const egress = params.effectiveNetwork === 'strict_proxy' ? await ensureStrictEgress(params) : undefined;
    const { containerId } = await runner
      .startContainer({
        backend: containerBackend!,
        name: containerName,
        image: resolvedImage!,
        workDirHost: params.workDir,
        workDirContainer: params.containerWorkDir,
        workDirReadOnly: params.readonly,
        network: params.effectiveNetwork,
        ...(egress
          ? { networkName: egress.networkName }
          : sandboxConfig.networkName
            ? { networkName: sandboxConfig.networkName }
            : {}),
        ...(!params.readonly && params.launch.proxyUrl ? { proxyUrl: params.launch.proxyUrl } : {}),
        ...(params.launch.env ? { env: params.launch.env } : {}),
        ...(!params.readonly && params.launch.extraHosts ? { extraHosts: params.launch.extraHosts } : {}),
        ...(sandboxConfig.capAdd ? { capAdd: sandboxConfig.capAdd } : {}),
        ...(params.readonlyMounts.length ? { readonlyMounts: params.readonlyMounts } : {}),
        ...(kvmActive ? { kvm: true } : {}),
        ...(sandboxConfig.tmpfsSizeMb !== undefined ? { tmpfsSizeMb: sandboxConfig.tmpfsSizeMb } : {}),
        ...(sandboxConfig.resources
          ? { resources: params.role === 'main' ? sandboxConfig.resources : sharedResourceLimits }
          : {}),
        ...(posixUser ? { user: posixUser } : {}),
        workspaceHash,
        runId: params.runId,
        memberId: params.memberId,
      })
      .catch((error: unknown) => {
        // A daemon can include the full host bind source in its diagnostic.
        if (params.resourceGrant)
          throw new RuntimeError('SANDBOX_START_FAILED', 'Could not start the sandbox with its Run dataset');
        throw error;
      });
    egress?.connectedContainers.add(containerId);
    return { containerId, containerName, kvmActive };
  }

  async function ensureStrictEgress({
    resourceGrant,
    runId,
    memberId,
    agentSessionId,
    signal,
  }: {
    readonly runId: RunId;
    readonly memberId: string;
    readonly agentSessionId: AgentSessionId;
    readonly signal?: AbortSignal;
    readonly resourceGrant?: ResourceGrant;
  }): Promise<StrictEgress> {
    if (connections.enabled && !resourceGrant?.approvedNetwork)
      throw new RuntimeError('RUN_RESOURCE_UNAVAILABLE', 'Approved service access is missing');
    const current = strictEgress.get(agentSessionId);
    if (current) return current;
    if (!runner.createInternalNetwork || !runner.startEgressProxy || !runner.removeNetwork)
      throw new RuntimeError(
        'SANDBOX_UNAVAILABLE',
        'Container runner does not support strict proxy isolation',
      );
    const networkName = `saturn-egress-${workspaceHash}-${randomUUID()}`;
    const labels = {
      'saturn.managed': 'true',
      'saturn.workspace': workspaceHash,
      'saturn.run': runId,
      'saturn.agent_session': agentSessionId,
      'saturn.member': memberId,
      'saturn.role': 'egress-proxy',
    };
    await runner.createInternalNetwork(networkName, labels, { isolated: true });
    try {
      signal?.throwIfAborted();
      const { containerId: proxyId } = await runner.startEgressProxy({
        name: `${networkName}-proxy`,
        image: egressImage,
        ...(resourceGrant?.approvedNetwork && { approvedNetwork: resourceGrant.approvedNetwork }),
        networkName,
        allowedDestinations: sandboxConfig.strictProxy!.allowedDestinations,
        labels,
        ...(signal ? { signal } : {}),
      });
      const created: StrictEgress = { runId, networkName, proxyId, connectedContainers: new Set() };
      strictEgress.set(agentSessionId, created);
      return created;
    } catch (error) {
      await runner.removeNetwork(networkName).catch(() => {});
      throw error;
    }
  }

  async function removeStrictEgress(agentSessionId: AgentSessionId) {
    const egress = strictEgress.get(agentSessionId);
    if (!egress) return;
    strictEgress.delete(agentSessionId);
    await runner.removeContainer(egress.proxyId).catch(() => {});
    await runner.removeNetwork?.(egress.networkName).catch(() => {});
  }

  function resolveRunLaunchConfig(runId: RunId, sessionId: string | undefined, signal: AbortSignal) {
    const existing = runLaunchConfigs.get(runId);
    if (existing) return existing;
    const pending = launchConfig
      .resolve({ runId, ...(sessionId !== undefined ? { sessionId: sessionId as SessionId } : {}), signal })
      .then((config) => {
        if (
          strict &&
          (config.proxyUrl !== undefined ||
            Object.keys(config.extraHosts ?? {}).length ||
            Object.keys(config.env ?? {}).some((key) => /^(?:https?|all)_proxy$/i.test(key)))
        )
          throw new RuntimeError(
            'SANDBOX_CONFIG_INVALID',
            'Strict proxy forbids proxy URL, proxy environment and extra host overrides',
          );
        return config;
      })
      .catch((error: unknown) => {
        runLaunchConfigs.delete(runId);
        throw error;
      });
    runLaunchConfigs.set(runId, pending);
    return pending;
  }

  async function recoverContainerSession(
    agentSessionId: AgentSessionId,
    signal?: AbortSignal,
  ): Promise<ContainerSandboxSession | undefined> {
    signal?.throwIfAborted();
    const inflight = pendingRecoveries.get(agentSessionId);
    if (inflight) return signal ? waitForOperation(signal, () => inflight) : inflight;
    const record = quotaExceededSessions.get(agentSessionId);
    const liveEntry = sessionsByAgentSession.get(agentSessionId);
    const entry = liveEntry ?? record?.entry;
    if (
      !entry ||
      disposed ||
      state !== 'ready' ||
      fallbackActive ||
      !containerBackend ||
      !resolvedImage ||
      tornDownSessions.get(agentSessionId) === entry.session.runId
    ) {
      return undefined;
    }

    const work = (async (): Promise<ContainerSandboxSession | undefined> => {
      if (liveEntry) {
        const inspected = await runner.inspectContainerState?.(liveEntry.session.containerId);
        if (!inspected || inspected.running) {
          if (entry.grant) await entry.grant.check(lifetime.signal);
          return liveEntry.session;
        }
        if (!inspected.exists && inspected.error)
          throw new RuntimeError(
            'SANDBOX_UNAVAILABLE',
            `Could not confirm sandbox state: ${inspected.error}`,
          );
        confirmWorkspaceContainerStopped(liveEntry.session.containerId);
        await runner.removeContainer(liveEntry.session.containerId);
        memberNetworks.get(agentSessionId)?.connectedContainers.delete(liveEntry.session.containerId);
        strictEgress.get(agentSessionId)?.connectedContainers.delete(liveEntry.session.containerId);
      }
      const workDir = await storedWorkDir(entry.memberDir, entry.meta);
      if (!(await lstat(workDir)).isDirectory()) {
        throw new RuntimeError('SANDBOX_UNAVAILABLE', 'The original sandbox work directory is missing');
      }
      if (!liveEntry && record && softLimitBytes !== undefined && record.consecutiveFailures >= 3) {
        const currentBytes = await computeDirectoryBytes(workDir);
        if (currentBytes > softLimitBytes) {
          throw new RuntimeError(
            'SANDBOX_DISK_LIMIT_EXCEEDED',
            `Sandbox disk soft limit still exceeded (${currentBytes} > ${softLimitBytes} bytes) after ${record.consecutiveFailures} recovery attempts. On the host, remove unneeded large files inside ${JSON.stringify(record.entry.session.hostWorkDir)}, then retry to remount the same /workspace.`,
          );
        }
        record.consecutiveFailures = 0;
      }
      // A dead container already owns a slot. Its replacement mounts the same persistent
      // work directory and trades the old slot for the new one without another snapshot.
      const release = liveEntry
        ? undefined
        : await reserveContainer(entry.session.runId, entry.session.agentSessionId, lifetime.signal);
      let startedContainerId: string | undefined;
      try {
        if (tornDownSessions.get(agentSessionId) === entry.session.runId) return undefined;
        const prevSession = entry.session;
        const { containerId, containerName } = await startMemberContainer({
          runId: prevSession.runId,
          agentSessionId,
          memberId: prevSession.memberId,
          workDir,
          containerWorkDir: prevSession.containerWorkDir,
          readonly: prevSession.readonly,
          effectiveNetwork: prevSession.network,
          readonlyMounts: prevSession.readonlyMounts,
          ...(entry.grant && { resourceGrant: entry.grant, replacing: true }),
          launch: entry.launch,
          signal: lifetime.signal,
          logKvmUnavailable: false,
          role: entry.meta.role,
        });
        startedContainerId = containerId;
        lifetime.signal.throwIfAborted();
        if (tornDownSessions.get(agentSessionId) === prevSession.runId)
          throw new RuntimeError('SANDBOX_UNAVAILABLE', 'The sandbox session is being closed');
        const nowIso = new Date().toISOString();
        const recoveredSession: ContainerSandboxSession = {
          ...prevSession,
          containerId,
        };
        const updatedMeta: SandboxMetaRecord = {
          ...entry.meta,
          containerId,
          containerName,
          status: 'running',
          updatedAt: nowIso,
        };
        const memberNetwork = memberNetworks.get(agentSessionId);
        if (memberNetwork && runner.connectNetwork) {
          if (recoveredSession.network === 'none') {
            await runner.disconnectNetwork?.('none', containerId).catch(() => {});
          }
          await runner.connectNetwork(memberNetwork.networkName, containerId);
          memberNetwork.connectedContainers.add(containerId);
        }
        await writeMetaAtomic(entry.metaPath, updatedMeta);
        sessionsByAgentSession.set(agentSessionId, {
          ...entry,
          session: recoveredSession,
          meta: updatedMeta,
        });
        let set = runMemberSessions.get(prevSession.runId);
        if (!set) runMemberSessions.set(prevSession.runId, (set = new Set()));
        set.add(agentSessionId);

        return recoveredSession;
      } catch (error) {
        if (startedContainerId) {
          await runner.removeContainer(startedContainerId).catch(() => {});
          memberNetworks.get(agentSessionId)?.connectedContainers.delete(startedContainerId);
          strictEgress.get(agentSessionId)?.connectedContainers.delete(startedContainerId);
        }
        throw error;
      } finally {
        release?.();
      }
    })().finally(() => {
      pendingRecoveries.delete(agentSessionId);
    });
    pendingRecoveries.set(agentSessionId, work);
    return signal ? waitForOperation(signal, () => work) : work;
  }

  function checkTargetRun(agentSessionId: AgentSessionId, runId?: RunId) {
    const entry =
      sessionsByAgentSession.get(agentSessionId) ?? quotaExceededSessions.get(agentSessionId)?.entry;
    if (entry && ((runId !== undefined && entry.session.runId !== runId) || (entry.grant && !runId)))
      throw new RuntimeError('SANDBOX_UNAVAILABLE', 'Sandbox session does not belong to this Run');
  }

  const containerBackendExecutor = createContainerSandboxBackend({
    runner,
    hostFallback,
    resolveSession: (target) => {
      if (state !== 'ready' || fallbackActive || !target?.agentSessionId) return undefined;
      checkTargetRun(target.agentSessionId, target.runId);
      return sessionsByAgentSession.get(target.agentSessionId)?.session;
    },
    failClosed: (target) =>
      strict ||
      Boolean(target?.agentSessionId && sandboxRequiredSessions.has(target.agentSessionId)) ||
      (!fallbackActive && !allowUnsafeFallback && sandboxConfig.fallbackPolicy !== 'allow_host_fallback'),
    resolveRecoveryContext: (target) => {
      if (state !== 'ready' || fallbackActive || !target?.agentSessionId) return undefined;
      const entry = quotaExceededSessions.get(target.agentSessionId)?.entry;
      if (!entry) return undefined;
      return {
        hostWorkDir: entry.session.hostWorkDir,
        containerWorkDir: entry.session.containerWorkDir,
        readonly: entry.session.readonly,
        readonlyMounts: entry.session.readonlyMounts,
      };
    },
    recoverSession: async (target, signal) => {
      if (!target?.agentSessionId) return undefined;
      checkTargetRun(target.agentSessionId, target.runId);
      return recoverContainerSession(target.agentSessionId, signal);
    },
    onAfterCommand: async (session) => {
      if (softLimitBytes === undefined) return;
      const bytes = await computeDirectoryBytes(session.hostWorkDir);
      if (sessionsByAgentSession.get(session.agentSessionId)?.session.containerId !== session.containerId)
        return;
      const softWarnBytes = Math.floor(softLimitBytes * 0.8);
      if (bytes <= softLimitBytes) {
        quotaExceededSessions.delete(session.agentSessionId);
        if (bytes > softWarnBytes) {
          const usedMb = (bytes / (1024 * 1024)).toFixed(1);
          const limitMb = (softLimitBytes / (1024 * 1024)).toFixed(1);
          const pct = Math.round((bytes / softLimitBytes) * 100);
          return `[SANDBOX DISK WARNING] /workspace is using ${usedMb} MiB / ${limitMb} MiB (${pct}%). Remove unused large attachments or temporary files soon to avoid container termination.`;
        }
        return;
      }
      const entry = sessionsByAgentSession.get(session.agentSessionId);
      const memberNetwork = memberNetworks.get(session.agentSessionId);
      if (memberNetwork?.connectedContainers.has(session.containerId)) {
        await runner.disconnectNetwork?.(memberNetwork.networkName, session.containerId).catch(() => {});
        memberNetwork.connectedContainers.delete(session.containerId);
      }
      await runner.removeContainer(session.containerId);
      confirmWorkspaceContainerStopped(session.containerId);
      strictEgress.get(session.agentSessionId)?.connectedContainers.delete(session.containerId);
      if (sessionsByAgentSession.get(session.agentSessionId)?.session.containerId !== session.containerId)
        return;
      sessionsByAgentSession.delete(session.agentSessionId);
      dispatchSlots();
      runMemberSessions.get(session.runId)?.delete(session.agentSessionId);
      if (entry) {
        const updated: SandboxMetaRecord = {
          ...entry.meta,
          status: 'quota_exceeded',
          updatedAt: new Date().toISOString(),
        };
        entry.meta = updated;
        await writeMetaAtomic(entry.metaPath, updated).catch(() => {});
        const prevFailures = quotaExceededSessions.get(session.agentSessionId)?.consecutiveFailures ?? 0;
        quotaExceededSessions.set(session.agentSessionId, {
          entry,
          consecutiveFailures: prevFailures + 1,
        });
      }
      throw new RuntimeError(
        'SANDBOX_DISK_LIMIT_EXCEEDED',
        `Sandbox disk soft limit exceeded (${bytes} > ${softLimitBytes} bytes); container ${session.containerId} terminated. A recovery container mounting the same /workspace will start on your next shell call—delete large files in /workspace immediately.`,
      );
    },
  });

  const native =
    backend === 'native'
      ? nativeSessions(
          dataDir,
          mode.ref,
          sandboxConfig.outputs ?? [],
          (source, dest, baseline) =>
            snapshotWorkspaceToWorkDir(source, dest, snapshotExclusions, softLimitBytes, baseline, true),
          softLimitBytes,
          workspaceRoot,
        )
      : undefined;
  const executionBackend: ExecutionBackend =
    native?.backend ?? (backend === 'host' || scope === 'none' ? hostFallback : containerBackendExecutor);

  function getHostWorkerWorkspace(runId: RunId, agentSessionId: AgentSessionId) {
    const workspace = hostWorkerWorkspaces.get(runId)?.get(agentSessionId);
    if (!workspace) return undefined;
    try {
      if (!path.relative(workspace.sourceDir, realpathSync(workspace.sourceDir))) return workspace;
    } catch {
      // A missing assignment is unusable, just like a redirected assignment.
    }
    throw new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'The assigned Host worker directory has moved');
  }

  async function bindHostWorkerWorkspace({
    runId,
    sessionId,
    agentSessionId,
    parentAgentSessionId,
    workSubpath,
    signal,
  }: Omit<
    Parameters<SandboxManager['ensureWorkerSandbox']>[0],
    'memberId' | 'sandboxProfile'
  >): Promise<void> {
    if (disposed || pendingRunTeardowns.has(runId) || getHostWorkerWorkspace(runId, agentSessionId)) return;
    const pending = pendingAllocations.get(agentSessionId);
    if (pending) return pending.work;
    const bindingSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    const work = (async () => {
      if (parentAgentSessionId) await pendingAllocations.get(parentAgentSessionId)?.work;
      bindingSignal.throwIfAborted();
      let workspace = parentAgentSessionId ? getHostWorkerWorkspace(runId, parentAgentSessionId) : undefined;
      if (workSubpath !== undefined && workSubpath !== workspace?.subpath) {
        const workspaceRoot = await realpath(root);
        workspace = {
          workspaceRoot,
          ...(await resolveWorkSubpathSource(workspaceRoot, workSubpath, sessionId, undefined, true)),
        };
      }
      bindingSignal.throwIfAborted();
      if (!workspace || pendingRunTeardowns.has(runId)) return;
      let assignments = hostWorkerWorkspaces.get(runId);
      if (!assignments) hostWorkerWorkspaces.set(runId, (assignments = new Map()));
      assignments.set(agentSessionId, workspace);
    })().finally(() => pendingAllocations.delete(agentSessionId));
    pendingAllocations.set(agentSessionId, { runId, work });
    return work;
  }

  function applyFallbackOrThrow(
    code: 'SANDBOX_UNAVAILABLE' | 'SANDBOX_IMAGE_MISSING',
    message: string,
  ): void {
    const canFallback =
      !strict &&
      sandboxConfig.resources?.gpuDevice === undefined &&
      (allowUnsafeFallback || sandboxConfig.fallbackPolicy === 'allow_host_fallback');
    if (!canFallback) {
      state = 'unavailable';
      statusReason = message;
      throw new RuntimeError(code, message);
    }
    state = 'fallback_host';
    fallbackActive = true;
    statusReason = message;
    logger.error(
      { code, backend, modeRef: mode.ref, image: resolvedImage ?? null },
      `WARNING: Sandbox unavailable (${message}); falling back to UNSAFE HOST EXECUTION.`,
    );
  }

  async function listSandboxRoots(): Promise<string[]> {
    const roots = [sandboxesRoot];
    try {
      for (const sessionEntry of await readdir(sessionsRoot, { withFileTypes: true })) {
        if (sessionEntry.isDirectory()) {
          roots.push(path.join(sessionsRoot, sessionEntry.name, 'sandboxes'));
        }
      }
    } catch {
      // No session directories yet.
    }
    return roots;
  }

  async function collectRunMetaPaths(runDir: string): Promise<string[]> {
    const metas: string[] = [];
    const directories = async (dir: string) =>
      (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory());
    for (const entry of await directories(runDir)) {
      const dir = path.join(runDir, entry.name);
      if (entry.name === 'main') metas.push(path.join(dir, 'meta.json'));
      else if (entry.name === 'workers') {
        for (const worker of await directories(dir)) metas.push(path.join(dir, worker.name, 'meta.json'));
      } else if (entry.name === 'targets') {
        for (const targetOrMember of await directories(dir)) {
          const targetDir = path.join(dir, targetOrMember.name);
          const directMeta = path.join(targetDir, 'meta.json');
          if (existsSync(directMeta)) metas.push(directMeta);
          else {
            for (const subTarget of await directories(targetDir))
              metas.push(path.join(targetDir, subTarget.name, 'meta.json'));
          }
        }
      }
    }
    return metas;
  }

  async function cleanExpiredRunsInRoot(baseRoot: string): Promise<void> {
    const runDirs = await readdir(baseRoot, { withFileTypes: true }).catch(() => []);
    const now = Date.now();
    for (const runEntry of runDirs) {
      if (disposed) return;
      if (!runEntry.isDirectory()) continue;
      const runDir = path.join(baseRoot, runEntry.name);
      const metas = await collectRunMetaPaths(runDir);
      for (const metaPath of metas) {
        if (disposed) return;
        try {
          const memberDir = path.dirname(metaPath);
          const parsed = await readStoredSandbox(memberDir);
          if (!parsed) continue;
          const expired = parsed.expiresAt !== undefined && Date.parse(parsed.expiresAt) <= now;
          if (parsed.outputState === 'pending') continue;
          if (parsed.status && parsed.status !== 'running' && expired) {
            await removeSandboxWorkDir(workspaceRoot, dataDir, memberDir, parsed);
            await rm(memberDir, { recursive: true, force: true });
            for (let parent = path.dirname(memberDir); parent !== baseRoot; parent = path.dirname(parent)) {
              // Only remove empty directories. A sibling can belong to a different retention policy.
              if (
                !(await rmdir(parent).then(
                  () => true,
                  () => false,
                ))
              )
                break;
            }
          }
        } catch {
          // Ignore missing/unreadable meta
        }
      }
    }
  }

  async function cleanExpiredTtlDirectories(): Promise<void> {
    if (disposed) return;
    const roots = await listSandboxRoots();
    for (const baseRoot of roots) {
      if (disposed) return;
      await cleanExpiredRunsInRoot(baseRoot);
    }
  }

  function scheduleCleanupDirectories(targetRoot?: string): void {
    if (disposed) return;
    if (activeCleanup) {
      cleanupRequested = true;
      return;
    }
    activeCleanup = (async () => {
      try {
        if (targetRoot) {
          await cleanExpiredRunsInRoot(targetRoot);
        } else {
          await cleanExpiredTtlDirectories();
        }
      } catch {
        // Best-effort background retention cleanup
      } finally {
        activeCleanup = undefined;
        if (cleanupRequested && !disposed) {
          cleanupRequested = false;
          scheduleCleanupDirectories();
        }
      }
    })();
  }

  async function allocateMemberSandbox(
    params: (
      | {
          role: 'main';
          sandboxProfile: 'main';
        }
      | {
          role: 'worker';
          sandboxProfile: WorkerSandboxProfile;
        }
    ) & {
      runId: RunId;
      sessionId?: string;
      memberId: string;
      agentSessionId: AgentSessionId;
      parentAgentSessionId?: AgentSessionId;
      workSubpath?: string;
      signal?: AbortSignal;
      preserveJobOutputs?: boolean;
    },
  ): Promise<void> {
    await pendingFinalizations.get(params.agentSessionId);
    if (disposed || state !== 'ready' || fallbackActive || !containerBackend || !resolvedImage) return;
    if (pendingRunTeardowns.has(params.runId)) return;
    checkTargetRun(params.agentSessionId, params.runId);
    if (sessionsByAgentSession.has(params.agentSessionId)) return;
    const inflight = pendingAllocations.get(params.agentSessionId);
    if (inflight && inflight.runId !== params.runId)
      throw new RuntimeError('SANDBOX_UNAVAILABLE', 'Sandbox allocation belongs to another Run');
    if (inflight) return inflight.work;

    const work = (async () => {
      if (sessionsByAgentSession.has(params.agentSessionId)) return;
      const signal = params.signal ? AbortSignal.any([params.signal, lifetime.signal]) : lifetime.signal;
      const release = await reserveContainer(params.runId, params.agentSessionId, signal);
      let startedContainerId: string | undefined;
      let unrecorded: UnrecordedProjectWork | undefined;
      try {
        signal.throwIfAborted();
        const effectiveSessionId = params.sessionId ?? findMainSessionForRun(params.runId)?.meta.sessionId;
        const launch = await resolveRunLaunchConfig(params.runId, effectiveSessionId, signal);
        const safeRun = sanitizeSandboxSegment(params.runId);
        const safeMember = sanitizeSandboxSegment(params.memberId);
        const runSandboxesRoot = resolveSandboxesBase(effectiveSessionId);
        const memberDir =
          params.role === 'main'
            ? path.join(runSandboxesRoot, safeRun, 'main')
            : path.join(runSandboxesRoot, safeRun, 'workers', safeMember);
        const metaPath = path.join(memberDir, 'meta.json');
        if (softLimitBytes !== undefined && !(await readStoredSandbox(memberDir)))
          await inventory(workspaceRoot, dataDir, false, softLimitBytes);

        const inheritedSubpath =
          params.workSubpath ??
          (params.parentAgentSessionId
            ? sessionsByAgentSession.get(params.parentAgentSessionId)?.workSubpath
            : undefined);
        const asyncCoordinator = mode.team?.asyncCoordinator === true;
        if (asyncCoordinator && params.role === 'worker' && !inheritedSubpath?.trim()) {
          throw new RuntimeError(
            'SANDBOX_CONFIG_INVALID',
            `Worker "${params.memberId}" in an async container team requires a non-empty workSubpath`,
          );
        }
        const mainDir = path.join(runSandboxesRoot, safeRun, 'main');
        const mainWorkDir =
          params.role === 'worker' && inheritedSubpath !== undefined
            ? (findMainSessionForRun(params.runId)?.session.hostWorkDir ??
              (await storedWorkDir(mainDir, (await readStoredSandbox(mainDir)) ?? {})))
            : undefined;
        const resolvedSubpath =
          inheritedSubpath !== undefined
            ? await resolveWorkSubpathSource(root, inheritedSubpath, effectiveSessionId, mainWorkDir)
            : undefined;
        let previous: Partial<SandboxMetaRecord> | undefined;
        if (params.preserveJobOutputs) {
          // An unacknowledged delivery may still need the original bind-mounted files.
          // Verify the prior allocation before using it in a replacement container.
          const invalid = () =>
            new RuntimeError(
              'JOB_EXPORT_FAILED',
              'The original sandbox work directory could not be verified',
            );
          try {
            previous = await readStoredSandbox(memberDir);
            if (
              (sandboxConfig.network ?? 'none') !== 'none' ||
              isTargetServicesEnabled() ||
              !previous ||
              previous.version !== 1 ||
              previous.workspaceHash !== workspaceHash ||
              previous.modeRef !== mode.ref ||
              previous.runId !== params.runId ||
              previous.sessionId !== effectiveSessionId ||
              previous.agentSessionId !== params.agentSessionId ||
              previous.role !== 'main' ||
              previous.network !== 'none' ||
              previous.readonly !== false
            )
              throw invalid();
            const originalWorkDir = await storedWorkDir(memberDir, previous);
            if (previous.workDir !== originalWorkDir || !(await lstat(originalWorkDir)).isDirectory())
              throw invalid();
          } catch {
            throw invalid();
          }
        } else {
          previous = await readStoredSandbox(memberDir);
        }

        const readonly = params.sandboxProfile === 'readonly';
        const containerWorkDir = '/workspace';
        const baseMounts = resolveReadonlyMounts(root, launch.readonlyMounts);
        signal.throwIfAborted();
        if (pendingRunTeardowns.has(params.runId))
          throw new RuntimeError('SANDBOX_UNAVAILABLE', 'The Run is closing');
        const consumer = {
          runId: params.runId,
          agentSessionId: params.agentSessionId,
          ...(effectiveSessionId !== undefined ? { sessionId: effectiveSessionId as SessionId } : {}),
          ...(params.role === 'main'
            ? { role: 'main' as const }
            : {
                role: 'worker' as const,
                sandboxProfile: params.sandboxProfile,
              }),
          signal,
        };
        const datasets = await resources.grant(consumer, baseMounts);
        const connection = connections.enabled ? await connections.grant(consumer) : undefined;
        const effectiveNetwork: SandboxNetworkMode =
          readonly || (connections.enabled && !connection) ? 'none' : (sandboxConfig.network ?? 'none');
        const readonlyMounts = datasets?.mounts ?? baseMounts;
        const grant: ResourceGrant | undefined = connection
          ? {
              mounts: readonlyMounts,
              approvedNetwork: connection.networkName,
              async check(checkSignal, reauthorize) {
                await datasets?.check(checkSignal, reauthorize);
                await connection.check(checkSignal);
              },
            }
          : datasets;
        // Keep the baseline outside the mount and load it only while publishing.
        // Explicit directories avoid walking unrelated project trees at teardown.
        const trackChanges =
          !readonly &&
          sandboxConfig.outputs === undefined &&
          (sandboxConfig.retention?.mode === 'ttl' || sandboxConfig.retention?.mode === 'on_success');
        let baselineHash = previous?.outputState === 'pending' ? previous.baselineHash : undefined;
        const { workDir, workLocation, started } = await startWithSandboxWork(
          memberDir,
          previous,
          signal,
          async (workDir) => {
            if (params.preserveJobOutputs) return;
            if (previous?.outputState === 'pending') {
              if (
                previous.runId !== params.runId ||
                previous.agentSessionId !== params.agentSessionId ||
                previous.sessionId !== effectiveSessionId ||
                previous.modeRef !== mode.ref ||
                previous.workSubpath !== resolvedSubpath?.subpath ||
                previous.readonly !== readonly ||
                previous.workDir !== workDir ||
                !(await lstat(workDir)).isDirectory()
              )
                throw new RuntimeError(
                  'ARTIFACT_SAVE_FAILED',
                  'Unverified outputs must be recovered before reusing this workspace',
                );
              return;
            }
            const source =
              resolvedSubpath?.sourceDir ??
              (asyncCoordinator && params.role === 'main' && effectiveSessionId
                ? resolveSessionPaths(root, effectiveSessionId).assetsDir
                : root);
            if (
              source !== root &&
              !resolvedSubpath &&
              !(await lstat(source).catch(() => undefined))?.isDirectory()
            ) {
              await rm(workDir, { recursive: true, force: true });
              await mkdir(workDir, { recursive: true });
              return;
            }
            const baseline = trackChanges ? new Map<string, string>() : undefined;
            await snapshotWorkspaceToWorkDir(source, workDir, snapshotExclusions, softLimitBytes, baseline);
            if (baseline) {
              const encoded = JSON.stringify([...baseline]);
              baselineHash = createHash('sha256').update(encoded).digest('hex');
              await mkdir(memberDir, { recursive: true });
              const tmp = path.join(memberDir, randomUUID() + '.partial');
              await writeFile(tmp, encoded, { flag: 'wx', mode: 0o600, flush: true });
              await rename(tmp, path.join(memberDir, 'inputs.json'));
            }
          },
          (workDir) =>
            startMemberContainer({
              runId: params.runId,
              agentSessionId: params.agentSessionId,
              memberId: params.memberId,
              workDir,
              containerWorkDir,
              readonly,
              effectiveNetwork,
              readonlyMounts,
              ...(grant && { resourceGrant: grant }),
              launch,
              signal,
              logKvmUnavailable: true,
              role: params.role,
            }),
        );
        const { containerId, containerName, kvmActive } = started;
        startedContainerId = containerId;
        if (workLocation && !previous) unrecorded = { memberDir, record: { workDir, workLocation } };
        signal.throwIfAborted();

        const nowIso = new Date().toISOString();
        const meta: SandboxMetaRecord = {
          version: 1,
          workspaceRoot: root,
          workspaceHash,
          modeRef: mode.ref,
          ...(effectiveSessionId !== undefined ? { sessionId: effectiveSessionId } : {}),
          runId: params.runId,
          role: params.role,
          memberId: params.memberId,
          agentSessionId: params.agentSessionId,
          sandboxProfile: params.sandboxProfile,
          backend,
          ...(!readonly
            ? {
                outputState: 'pending' as const,
                ...(softLimitBytes !== undefined ? { outputLimit: softLimitBytes } : {}),
                ...(baselineHash ? { baselineHash } : {}),
                outputDirectories: previous?.outputDirectories ?? sandboxConfig.outputs ?? ['deliverables'],
              }
            : {}),
          image: resolvedImage,
          containerId,
          containerName,
          workDir,
          ...(workLocation ? { workLocation } : {}),
          readonly,
          ...(resolvedSubpath ? { workSubpath: resolvedSubpath.subpath } : {}),
          network: effectiveNetwork,
          ...(strictEgress.has(params.agentSessionId)
            ? { networkName: strictEgress.get(params.agentSessionId)!.networkName }
            : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          ...retentionExpiry(nowIso),
          status: 'running',
        };
        await writeMetaAtomic(metaPath, meta);
        unrecorded = undefined;
        signal.throwIfAborted();

        const session: ContainerSandboxSession = {
          runId: params.runId,
          agentSessionId: params.agentSessionId,
          memberId: params.memberId,
          containerId,
          hostWorkDir: workDir,
          containerWorkDir,
          readonly,
          readonlyMounts,
          backend: containerBackend,
          image: resolvedImage,
          network: effectiveNetwork,
        };
        sessionsByAgentSession.set(params.agentSessionId, {
          session,
          launch,
          ...(grant && { grant }),
          metaPath,
          memberDir,
          ...(resolvedSubpath ? { workSubpath: resolvedSubpath.subpath } : {}),
          meta,
        });
        tornDownSessions.delete(params.agentSessionId);
        sandboxRequiredSessions.add(params.agentSessionId);
        release();

        let set = runMemberSessions.get(params.runId);
        if (!set) runMemberSessions.set(params.runId, (set = new Set()));
        set.add(params.agentSessionId);

        if (params.parentAgentSessionId) {
          let children = childSessionsByParent.get(params.parentAgentSessionId);
          if (!children) {
            children = new Set();
            childSessionsByParent.set(params.parentAgentSessionId, children);
          }
          children.add(params.agentSessionId);
          parentBySession.set(params.agentSessionId, params.parentAgentSessionId);
        }

        if (params.role === 'main') {
          let probeSummary: string | undefined;
          try {
            const probe = await runner.execCaptureBuffer(
              containerId,
              ['/usr/local/bin/saturn-sandbox-probe'],
              {
                workdir: containerWorkDir,
                maxBytes: 16384,
                timeoutMs: 5000,
              },
            );
            if (probe.exitCode === 0 && probe.stdout.length > 0) {
              probeSummary = probe.stdout.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 1024);
            }
          } catch {
            // Probe binary is optional in custom/minimal images.
          }
          runProbeContext.set(params.runId, {
            backend,
            image: resolvedImage,
            containerWorkDir,
            network: effectiveNetwork,
            fallbackActive: false,
            ...(sandboxConfig.capAdd?.length ? { capAdd: sandboxConfig.capAdd } : {}),
            tmpNoexec: true,
            ...(kvmActive ? { kvmActive: true } : {}),
            ...(probeSummary ? { probeSummary } : {}),
          });
        }
      } catch (error) {
        await discardFailedAllocation(startedContainerId, unrecorded);
        await removeStrictEgress(params.agentSessionId);
        throw error;
      } finally {
        release();
      }
    })().finally(() => {
      pendingAllocations.delete(params.agentSessionId);
    });

    pendingAllocations.set(params.agentSessionId, { runId: params.runId, work });
    return work;
  }

  function isTargetServicesEnabled(): boolean {
    return (
      !disposed &&
      state === 'ready' &&
      !fallbackActive &&
      backend !== 'host' &&
      scope !== 'none' &&
      Boolean(sandboxConfig.allowTargetServices)
    );
  }

  function isWorkerTargetServicesEnabled(): boolean {
    return isTargetServicesEnabled() && Boolean(sandboxConfig.workerAllowTargetServices);
  }

  function buildMemberNetworkName(runId: RunId, agentSessionId: AgentSessionId): string {
    const safeRunShort = sanitizeSandboxSegment(runId)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_')
      .slice(0, 12);
    const sessionHash = createHash('sha256').update(agentSessionId).digest('hex').slice(0, 8);
    return `saturn-net-${workspaceHash.slice(0, 8)}-${safeRunShort || 'run'}-${sessionHash}`;
  }

  function findMainSessionForRun(runId: RunId): ActiveEntry | undefined {
    const sessionIds = runMemberSessions.get(runId);
    if (!sessionIds) return undefined;
    for (const id of sessionIds) {
      const entry = sessionsByAgentSession.get(id);
      if (entry?.meta.role === 'main') return entry;
    }
    return undefined;
  }

  function resolveTargetOwner(runId: RunId, agentSessionId?: AgentSessionId): ActiveEntry {
    if (agentSessionId !== undefined) {
      const entry = sessionsByAgentSession.get(agentSessionId);
      if (!entry || entry.session.runId !== runId) {
        throw new RuntimeError(
          'SANDBOX_UNAVAILABLE',
          `No active sandbox session "${agentSessionId}" found for run "${runId}"`,
        );
      }
      return entry;
    }
    const mainEntry = findMainSessionForRun(runId);
    if (!mainEntry) {
      throw new RuntimeError(
        'SANDBOX_UNAVAILABLE',
        `No active main sandbox session found for run "${runId}"`,
      );
    }
    return mainEntry;
  }

  async function ensureMemberInternalNetwork(ownerEntry: ActiveEntry): Promise<MemberNetworkState> {
    const strictNetwork = strictEgress.get(ownerEntry.session.agentSessionId);
    if (strictNetwork) return strictNetwork;
    if (!runner.createInternalNetwork || !runner.connectNetwork) {
      throw new RuntimeError(
        'SANDBOX_UNAVAILABLE',
        'Container runner does not support isolated internal network management',
      );
    }
    const ownerSessionId = ownerEntry.session.agentSessionId;
    const existing = memberNetworks.get(ownerSessionId);
    let networkState: MemberNetworkState;
    if (existing) {
      networkState = existing;
    } else {
      const inflight = pendingNetworkCreations.get(ownerSessionId);
      if (inflight) {
        networkState = await inflight;
      } else {
        const promise = (async () => {
          const networkName = buildMemberNetworkName(ownerEntry.session.runId, ownerSessionId);
          await runner.createInternalNetwork!(networkName, {
            'saturn.managed': 'true',
            'saturn.workspace': workspaceHash,
            'saturn.run': ownerEntry.session.runId,
            'saturn.run_id': ownerEntry.session.runId,
            'saturn.agent_session': ownerSessionId,
            'saturn.member': ownerEntry.session.memberId,
          });
          const created: MemberNetworkState = {
            runId: ownerEntry.session.runId,
            networkName,
            connectedContainers: new Set<string>(),
          };
          memberNetworks.set(ownerSessionId, created);
          return created;
        })().finally(() => {
          pendingNetworkCreations.delete(ownerSessionId);
        });
        pendingNetworkCreations.set(ownerSessionId, promise);
        networkState = await promise;
      }
    }

    const containerId = ownerEntry.session.containerId;
    if (!networkState.connectedContainers.has(containerId)) {
      if (ownerEntry.session.network === 'none') {
        await runner.disconnectNetwork?.('none', containerId).catch(() => {});
      }
      await runner.connectNetwork(networkState.networkName, containerId);
      networkState.connectedContainers.add(containerId);
    }
    return networkState;
  }

  async function writeSeedMounts(
    seedDir: string,
    seedFiles: Readonly<Record<string, string>> | undefined,
  ): Promise<readonly TargetSeedMount[]> {
    await rm(seedDir, { recursive: true, force: true });
    if (!seedFiles) return [];
    const entries = Object.entries(seedFiles);
    if (entries.length === 0) return [];
    if (entries.length > 16) {
      throw new RuntimeError(
        'SANDBOX_TARGET_SEED_PATH_INVALID',
        'At most 16 seedFiles are allowed per target',
      );
    }
    await mkdir(seedDir, { recursive: true });
    const seenContainerPaths = new Set<string>();
    const mounts: TargetSeedMount[] = [];
    let index = 0;
    for (const [rawContainerPath, content] of entries) {
      const containerPath = validateTargetSeedFilePath(rawContainerPath);
      if (seenContainerPaths.has(containerPath)) {
        throw new RuntimeError(
          'SANDBOX_TARGET_SEED_PATH_INVALID',
          `Duplicate normalized seedFiles path: "${containerPath}"`,
        );
      }
      if (typeof content !== 'string') {
        throw new RuntimeError(
          'SANDBOX_TARGET_SEED_PATH_INVALID',
          `Seed file content for "${containerPath}" must be a string`,
        );
      }
      if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) {
        throw new RuntimeError(
          'SANDBOX_TARGET_SEED_PATH_INVALID',
          `Seed file "${containerPath}" exceeds 1 MiB limit`,
        );
      }
      seenContainerPaths.add(containerPath);
      const pathHash = createHash('sha256').update(containerPath).digest('hex').slice(0, 12);
      const hostPath = path.join(seedDir, `${index}-${pathHash}`);
      index += 1;
      const handle = await open(hostPath, 'wx', 0o644);
      try {
        await handle.writeFile(content, 'utf8');
      } finally {
        await handle.close();
      }
      mounts.push({ hostPath, containerPath });
    }
    return mounts;
  }

  async function discardFailedAllocation(
    containerId?: string,
    work?: UnrecordedProjectWork,
  ): Promise<boolean> {
    if (containerId) {
      try {
        await runner.removeContainer(containerId);
      } catch {
        return false;
      }
    }
    if (work) {
      await removeSandboxWorkDir(workspaceRoot, dataDir, work.memberDir, work.record).catch(() => {});
    }
    return true;
  }

  async function removeSeedMounts(seedDir: string): Promise<void> {
    try {
      if (await sandboxDirectoryExists(dataDir, seedDir)) await rm(seedDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of target seed files.
    }
  }

  async function finalizeTargetEntry(entry: ActiveTargetEntry): Promise<void> {
    await runner.removeContainer(entry.containerId);
    confirmWorkspaceContainerStopped(entry.containerId);
    const targets = memberTargets.get(entry.ownerAgentSessionId);
    if (targets?.get(entry.name) === entry) targets.delete(entry.name);
    if (targets?.size === 0) memberTargets.delete(entry.ownerAgentSessionId);
    dispatchSlots();
    await removeSeedMounts(entry.seedDir);
    const updatedAt = new Date().toISOString();
    const updated: SandboxMetaRecord = {
      ...entry.meta,
      status: 'cleaned',
      updatedAt,
      ...retentionExpiry(updatedAt),
    };
    entry.meta = updated;
    await writeMetaAtomic(entry.metaPath, updated).catch(() => {});
  }

  async function teardownMemberTargetsAndNetwork(agentSessionId: AgentSessionId): Promise<void> {
    const targetsMap = memberTargets.get(agentSessionId);
    if (targetsMap && targetsMap.size > 0) {
      const entries = [...targetsMap.values()];
      await Promise.allSettled(entries.map((entry) => finalizeTargetEntry(entry)));
    }

    const networkState = memberNetworks.get(agentSessionId);
    if (networkState) {
      for (const containerId of networkState.connectedContainers) {
        await runner.disconnectNetwork?.(networkState.networkName, containerId).catch(() => {});
      }
      networkState.connectedContainers.clear();
      await runner.removeNetwork?.(networkState.networkName).catch(() => {});
      memberNetworks.delete(agentSessionId);
    }
  }

  async function teardownRunTargetsAndNetwork(runId: RunId): Promise<void> {
    const ownerIds = new Set<AgentSessionId>();
    for (const id of runMemberSessions.get(runId) ?? []) ownerIds.add(id);
    for (const [ownerId, net] of memberNetworks.entries()) {
      if (net.runId === runId) ownerIds.add(ownerId);
    }
    for (const [ownerId, targetsMap] of memberTargets.entries()) {
      for (const entry of targetsMap.values()) {
        if (entry.runId === runId) {
          ownerIds.add(ownerId);
          break;
        }
      }
    }
    await Promise.allSettled([...ownerIds].map((ownerId) => teardownMemberTargetsAndNetwork(ownerId)));
  }

  function finalizeEntry(agentSessionId: AgentSessionId, terminalStatus: SandboxMetaRecord['status']) {
    const current = pendingFinalizations.get(agentSessionId);
    if (current) return current;
    const work = finalizeContainer(agentSessionId, terminalStatus).finally(() => {
      pendingFinalizations.delete(agentSessionId);
    });
    pendingFinalizations.set(agentSessionId, work);
    return work;
  }

  async function persistOutputs(entry: ActiveEntry, status: SandboxMetaRecord['status']) {
    if (entry.meta.outputState !== 'pending') return;
    try {
      const work = await storedWorkDir(entry.memberDir, entry.meta);
      let baseline: Map<string, string> | undefined;
      if (entry.meta.baselineHash) {
        const file = path.join(entry.memberDir, 'inputs.json');
        if (!(await lstat(file)).isFile()) throw new Error('Invalid baseline');
        const encoded = await readFile(file, 'utf8');
        if (createHash('sha256').update(encoded).digest('hex') !== entry.meta.baselineHash)
          throw new Error('Corrupt baseline');
        baseline = new Map(JSON.parse(encoded) as [string, string][]);
      }
      const id = await saveDeliverables(
        dataDir,
        work,
        entry.meta,
        status,
        entry.meta.outputDirectories ?? ['deliverables'],
        baseline,
        entry.meta.outputLimit,
      );
      const updated: SandboxMetaRecord = {
        ...entry.meta,
        outputState: 'verified',
        ...(id ? { outputId: id } : {}),
      };
      await writeMetaAtomic(entry.metaPath, updated);
      entry.meta = updated;
      if (baseline) await unlink(path.join(entry.memberDir, 'inputs.json')).catch(() => {});
    } catch (error) {
      const outputFailure = (error as NodeJS.ErrnoException).code ?? 'ARTIFACT_SAVE_FAILED';
      if (entry.meta.status !== 'running')
        await writeMetaAtomic(entry.metaPath, { ...entry.meta, outputFailure }).catch(() => {});
      logger.error(
        { code: 'ARTIFACT_SAVE_FAILED', runId: entry.meta.runId },
        'Output verification failed. Keeping sandbox files.',
      );
      throw new RuntimeError('ARTIFACT_SAVE_FAILED', 'Output verification failed. Working copy retained.');
    }
  }

  async function finalizeContainer(
    agentSessionId: AgentSessionId,
    terminalStatus: SandboxMetaRecord['status'],
  ): Promise<void> {
    const quotaEntry = quotaExceededSessions.get(agentSessionId)?.entry;
    quotaExceededSessions.delete(agentSessionId);
    sandboxRequiredSessions.delete(agentSessionId);
    const entry = sessionsByAgentSession.get(agentSessionId);
    const entryRunId = (entry ?? quotaEntry)?.session.runId;
    if (entryRunId) tornDownSessions.set(agentSessionId, entryRunId);
    if (!entry) {
      await removeStrictEgress(agentSessionId);
      if (quotaEntry) await persistOutputs(quotaEntry, terminalStatus);
      if (quotaEntry && sandboxConfig.retention?.mode === 'on_success' && terminalStatus === 'completed') {
        await removeSandboxWorkDir(workspaceRoot, dataDir, quotaEntry.memberDir, quotaEntry.meta).catch(
          () => {},
        );
      }
      return;
    }
    const memberNetwork = memberNetworks.get(agentSessionId);
    if (memberNetwork?.connectedContainers.has(entry.session.containerId)) {
      await runner.disconnectNetwork?.(memberNetwork.networkName, entry.session.containerId).catch(() => {});
      memberNetwork.connectedContainers.delete(entry.session.containerId);
    }
    await runner.removeContainer(entry.session.containerId);
    confirmWorkspaceContainerStopped(entry.session.containerId);
    sessionsByAgentSession.delete(agentSessionId);
    dispatchSlots();
    await removeStrictEgress(agentSessionId);
    const nowIso = new Date().toISOString();
    const updated: SandboxMetaRecord = {
      ...entry.meta,
      status: terminalStatus,
      updatedAt: nowIso,
      ...retentionExpiry(nowIso),
    };
    entry.meta = updated;
    await writeMetaAtomic(entry.metaPath, updated).catch(() => {});
    await persistOutputs(entry, terminalStatus);
    if (sandboxConfig.retention?.mode === 'on_success' && terminalStatus === 'completed') {
      await removeSandboxWorkDir(workspaceRoot, dataDir, entry.memberDir, entry.meta).catch(() => {});
    }
  }

  async function teardownWorkerInternal(
    runId: RunId,
    agentSessionId: AgentSessionId,
    status: 'completed' | 'failed' | 'interrupted',
    visited: Set<AgentSessionId>,
  ): Promise<void> {
    if (visited.has(agentSessionId)) return;
    visited.add(agentSessionId);
    tornDownSessions.set(agentSessionId, runId);
    for (const waiter of [...slotWaiters]) {
      if (waiter.runId === runId && waiter.agentSessionId === agentSessionId)
        waiter.cancel(new RuntimeError('SANDBOX_UNAVAILABLE', 'The team member is closing'));
    }
    await pendingAllocations.get(agentSessionId)?.work.catch(() => {});
    await pendingRecoveries.get(agentSessionId)?.catch(() => {});

    const children = [...(childSessionsByParent.get(agentSessionId) ?? [])];
    await Promise.allSettled(
      children.map((childId) => teardownWorkerInternal(runId, childId, status, visited)),
    );
    childSessionsByParent.delete(agentSessionId);
    const parentId = parentBySession.get(agentSessionId);
    if (parentId) {
      childSessionsByParent.get(parentId)?.delete(agentSessionId);
      parentBySession.delete(agentSessionId);
    }

    await teardownMemberTargetsAndNetwork(agentSessionId);
    const mappedStatus: SandboxMetaRecord['status'] =
      status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'cancelled';
    await finalizeEntry(agentSessionId, mappedStatus);
    runMemberSessions.get(runId)?.delete(agentSessionId);
  }

  return {
    executionBackend,
    registerConfigProvider: native
      ? () => {
          throw new RuntimeError(
            'SANDBOX_CONFIG_INVALID',
            'Native provider cannot mount container launch resources',
          );
        }
      : launchConfig.register,
    resourceBindings: () => [...resources.bindings(), ...connections.bindings()],
    checkResources(runId, agentSessionId, signal) {
      const entry =
        sessionsByAgentSession.get(agentSessionId) ?? quotaExceededSessions.get(agentSessionId)?.entry;
      if (!entry?.grant) return;
      checkTargetRun(agentSessionId, runId);
      return entry.grant.check(signal, true);
    },
    registerRunResource(pluginId, version, provider) {
      if (
        backend === 'host' ||
        native ||
        scope === 'none' ||
        allowUnsafeFallback ||
        sandboxConfig.fallbackPolicy === 'allow_host_fallback'
      )
        throw new RuntimeError(
          'SANDBOX_CONFIG_INVALID',
          'Run datasets require fail-closed container isolation',
        );
      if (provider.kind === 'approved-connection') {
        if (!strict)
          throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Approved connections require strict_proxy');
        return connections.register(pluginId, version, provider);
      }
      return resources.register(pluginId, version, provider);
    },
    jobSandbox(runId, agentSessionId, sessionId) {
      const entry = resolveTargetOwner(runId, agentSessionId);
      if (
        entry.meta.sessionId !== sessionId ||
        entry.meta.role !== 'main' ||
        entry.session.network !== 'none' ||
        isTargetServicesEnabled() ||
        entry.session.readonly
      )
        throw new RuntimeError(
          'SANDBOX_UNAVAILABLE',
          'A sandbox job requires a writable offline main sandbox with target services disabled',
        );
      return { session: entry.session, runner };
    },

    async activate(signal) {
      if (backend === 'native') {
        await native!.activate(signal);
        state = 'ready';
        return;
      }
      if (backend === 'host' || scope === 'none') {
        state = 'disabled';
        fallbackActive = false;
        statusReason = undefined;
        return;
      }
      signal?.throwIfAborted();
      // Only metadata queries overlap. An unsuccessful runtime check cannot
      // claim the workspace cleanup or authorize removing any resources.
      const labels = { 'saturn.managed': 'true', 'saturn.workspace': workspaceHash };
      const inspectOrphans = !options.cleanupOrphans?.started;
      const [check, orphans, orphanNetworks, [image]] = await Promise.all([
        runner.checkRuntime(backend),
        inspectOrphans ? runner.listManagedContainers(labels).catch(() => []) : [],
        inspectOrphans ? runner.listManagedNetworks?.(labels).catch(() => []) : [],
        Promise.allSettled([resolvedImage ? runner.hasImage(resolvedImage) : false]),
      ]);
      if (!check.ok) {
        applyFallbackOrThrow(
          'SANDBOX_UNAVAILABLE',
          check.reason ?? `Sandbox runtime "${backend}" is unavailable`,
        );
        return;
      }
      signal?.throwIfAborted();

      const cleanup = async () => {
        for (const orphan of orphans) {
          await runner.removeContainer(orphan.id).catch(() => {});
        }
        for (const orphanNet of orphanNetworks ?? []) {
          await runner.removeNetwork?.(orphanNet.name).catch(() => {});
        }
      };
      await (options.cleanupOrphans ? options.cleanupOrphans.run(cleanup) : cleanup());
      signal?.throwIfAborted();

      if (image.status === 'rejected') throw image.reason;
      if (!resolvedImage || !image.value) {
        applyFallbackOrThrow(
          'SANDBOX_IMAGE_MISSING',
          `Sandbox image "${resolvedImage ?? '(unspecified)'}" is missing locally`,
        );
        return;
      }
      if (strict && (!runner.createInternalNetwork || !runner.startEgressProxy || !runner.removeNetwork))
        throw new RuntimeError(
          'SANDBOX_UNAVAILABLE',
          'Container runner does not support strict proxy isolation',
        );
      if (strict && egressImage !== resolvedImage && !(await runner.hasImage(egressImage)))
        throw new RuntimeError('SANDBOX_IMAGE_MISSING', 'Strict proxy image is missing locally');
      signal?.throwIfAborted();

      if (gpuDevice !== undefined) {
        const check = await runner.checkGpu?.(resolvedImage, gpuDevice, signal);
        signal?.throwIfAborted();
        if (!check?.ok) {
          state = 'unavailable';
          statusReason = `Docker GPU ${gpuDevice} preflight failed: ${check?.reason ?? 'Runner does not support GPU selection'}`;
          throw new RuntimeError('SANDBOX_GPU_UNAVAILABLE', statusReason);
        }
      }
      state = 'ready';
      fallbackActive = false;
      statusReason = undefined;
      scheduleCleanupDirectories();
      if (!workspaceRecoveryTimer && runner.inspectContainerState) {
        workspaceRecoveryTimer = setInterval(() => {
          for (const [agentSessionId, { session }] of sessionsByAgentSession) {
            if (
              pendingRecoveries.has(agentSessionId) ||
              !isWorkspaceContainerWriteQuarantined(session.containerId)
            )
              continue;
            void recoverContainerSession(agentSessionId).catch(() => {});
          }
        }, 2000);
        workspaceRecoveryTimer.unref();
      }
      if (!ttlCleanupTimer && sandboxConfig.retention?.mode === 'ttl') {
        ttlCleanupTimer = setInterval(() => {
          scheduleCleanupDirectories();
        }, 30 * 60_000);
        ttlCleanupTimer.unref?.();
      }
    },

    async ensureMainSandbox(runId, agentSessionId, sessionId, signal, options) {
      if (native)
        return native.ensure(
          { runId, agentSessionId, memberId: 'main', readonly: false, ...(sessionId ? { sessionId } : {}) },
          mode.team?.asyncCoordinator ? undefined : workspaceRoot,
          signal,
        );
      await allocateMemberSandbox({
        runId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        role: 'main',
        memberId: 'main',
        agentSessionId,
        sandboxProfile: 'main',
        ...(signal ? { signal } : {}),
        ...(options?.preserveJobOutputs ? { preserveJobOutputs: true } : {}),
      });
    },

    async syncMainWorkspaceSubpaths(runId, subpaths, sessionId) {
      if (disposed || state !== 'ready' || fallbackActive || !containerBackend) {
        return { synced: [], skipped: [], partial: false };
      }
      const mainEntry = findMainSessionForRun(runId);
      if (!mainEntry) {
        return { synced: [], skipped: [], partial: false };
      }
      const unique = [...new Set(subpaths)];
      if (unique.length === 0) {
        return { synced: [], skipped: [], partial: false };
      }
      const effectiveSessionId = mainEntry.meta.sessionId ?? sessionId;
      const resolvedTargets: { subpath: string; sourceDir: string; destDir: string }[] = [];
      const skipped: string[] = [];
      for (const rawSubpath of unique) {
        const { subpath, sourceDir } = await resolveWorkSubpathSource(root, rawSubpath, effectiveSessionId);
        if (subpath.split('/').some((segment) => snapshotExclusions.has(snapshotDirectoryName(segment)))) {
          skipped.push(subpath);
          continue;
        }
        const destDir = path.resolve(mainEntry.session.hostWorkDir, ...subpath.split('/'));
        if (!isContainedPath(mainEntry.session.hostWorkDir, destDir)) {
          throw new RuntimeError(
            'SANDBOX_CONFIG_INVALID',
            `Worker workSubpath escapes main sandbox workDir: ${rawSubpath}`,
          );
        }
        resolvedTargets.push({ subpath, sourceDir, destDir });
      }

      const budgetBytes = softLimitBytes !== undefined ? Math.floor(softLimitBytes * 0.85) : undefined;
      let usedBytes =
        budgetBytes !== undefined ? await computeDirectoryBytes(mainEntry.session.hostWorkDir) : 0;
      const synced: string[] = [];
      let partial = false;

      for (const { subpath, sourceDir, destDir } of resolvedTargets) {
        if (budgetBytes !== undefined && existsSync(destDir)) {
          const priorBytes = await computeDirectoryBytes(destDir);
          usedBytes = Math.max(0, usedBytes - priorBytes);
        }
        await rm(destDir, { recursive: true, force: true });
        await mkdir(destDir, { recursive: true });
        let subpathPartial = false;

        const walkSync = async (srcDir: string, targetDir: string): Promise<void> => {
          const entries = await readdir(srcDir, { withFileTypes: true });
          for (const entry of entries) {
            if (isProtectedSnapshotName(entry.name)) continue;
            const srcPath = path.join(srcDir, entry.name);
            const destPath = path.join(targetDir, entry.name);
            let info: Awaited<ReturnType<typeof lstat>>;
            try {
              info = await lstat(srcPath);
            } catch {
              continue;
            }
            if (info.isSymbolicLink()) continue;
            if (info.isDirectory()) {
              if (snapshotExclusions.has(snapshotDirectoryName(entry.name))) continue;
              await mkdir(destPath, { recursive: true });
              await walkSync(srcPath, destPath);
            } else if (info.isFile()) {
              if (budgetBytes !== undefined && usedBytes + info.size > budgetBytes) {
                const isSmallDescription = /\.(?:md|txt)$/iu.test(entry.name) && info.size <= 1_048_576;
                if (!isSmallDescription || usedBytes + info.size > softLimitBytes!) {
                  subpathPartial = true;
                  partial = true;
                  continue;
                }
              }
              await copyFile(srcPath, destPath);
              if (process.platform !== 'win32') {
                await chmod(destPath, info.mode & 0o777).catch(() => {});
              }
              usedBytes += info.size;
            }
          }
        };

        await walkSync(sourceDir, destDir);
        synced.push(subpath);
        if (subpathPartial) skipped.push(subpath);
      }

      return { synced, skipped, partial };
    },

    async ensureWorkerSandbox({
      runId,
      sessionId,
      memberId,
      agentSessionId,
      parentAgentSessionId,
      sandboxProfile = 'default',
      workSubpath,
      signal,
    }) {
      if (native) {
        const parent = parentAgentSessionId ? native.get(runId, parentAgentSessionId) : undefined;
        if (parentAgentSessionId && (!parent || (sessionId && sessionId !== parent.owner.sessionId)))
          throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Native worker parent is unavailable');
        const boundSession = sessionId ?? parent?.owner.sessionId;
        const subpath = workSubpath ?? parent?.owner.subpath;
        if (mode.team?.asyncCoordinator && !subpath)
          throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'An isolated worker requires workSubpath');
        if (parent?.owner.subpath && subpath !== parent.owner.subpath)
          throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Worker assignment cannot widen the parent scope');
        if (
          subpath
            ?.split('/')
            .some(
              (part) => snapshotExclusions.has(snapshotDirectoryName(part)) || part.toLowerCase() === '.git',
            )
        )
          throw new RuntimeError(
            'SANDBOX_CONFIG_INVALID',
            'Native worker path is excluded from the snapshot',
          );
        const source = subpath
          ? (await resolveWorkSubpathSource(workspaceRoot, subpath, boundSession, undefined, true, true))
              .sourceDir
          : workspaceRoot;
        return native.ensure(
          {
            runId,
            agentSessionId,
            memberId,
            readonly: sandboxProfile === 'readonly' || Boolean(parent?.view.readonly),
            ...(boundSession ? { sessionId: boundSession } : {}),
            ...(subpath ? { subpath } : {}),
          },
          source,
          signal,
        );
      }
      if (scopeHostWorkers) {
        await bindHostWorkerWorkspace({
          runId,
          agentSessionId,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(parentAgentSessionId !== undefined ? { parentAgentSessionId } : {}),
          ...(workSubpath !== undefined ? { workSubpath } : {}),
          ...(signal ? { signal } : {}),
        });
        return;
      }
      await allocateMemberSandbox({
        runId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        role: 'worker',
        memberId,
        agentSessionId,
        ...(parentAgentSessionId !== undefined ? { parentAgentSessionId } : {}),
        sandboxProfile,
        ...(workSubpath !== undefined ? { workSubpath } : {}),
        ...(signal ? { signal } : {}),
      });
    },

    isAgentIsolated(runId, agentSessionId) {
      if (native) return !disposed && !!native.get(runId, agentSessionId);
      if (
        disposed ||
        state !== 'ready' ||
        fallbackActive ||
        backend === 'host' ||
        scope === 'none' ||
        tornDownSessions.get(agentSessionId) === runId
      ) {
        return false;
      }
      const entry = sessionsByAgentSession.get(agentSessionId);
      if (entry) return entry.session.runId === runId;
      return scope === 'per_run_and_worker';
    },

    getHostWorkerWorkspace,

    async teardownWorker(runId, agentSessionId, status) {
      if (native) return native.finish(runId, agentSessionId, status ?? 'cancelled');
      await teardownWorkerInternal(runId, agentSessionId, status, new Set());
    },

    async teardownRun(runId, status) {
      if (native) return native.finishRun(runId, status ?? 'cancelled');
      const current = pendingRunTeardowns.get(runId);
      if (current) return current;
      resources.cancel(runId);
      connections.cancel(runId);
      for (const waiter of [...slotWaiters]) {
        if (waiter.runId === runId)
          waiter.cancel(new RuntimeError('SANDBOX_UNAVAILABLE', 'The Run is closing'));
      }
      const work = (async () => {
        await Promise.allSettled(
          [...pendingAllocations.values()]
            .filter((pending) => pending.runId === runId)
            .map(({ work }) => work),
        );
        hostWorkerWorkspaces.delete(runId);
        const sessionIds = new Set(runMemberSessions.get(runId));
        for (const [id, { entry }] of quotaExceededSessions) {
          if (entry.session.runId === runId) sessionIds.add(id);
        }
        for (const id of sessionIds) tornDownSessions.set(id, runId);
        await Promise.allSettled([...sessionIds].map((id) => pendingRecoveries.get(id)));
        await teardownRunTargetsAndNetwork(runId);
        const runSessionId = [...sessionIds]
          .map((id) => sessionsByAgentSession.get(id)?.meta.sessionId)
          .find((id) => typeof id === 'string' && id.length > 0);
        const mappedStatus: SandboxMetaRecord['status'] =
          status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'cancelled';
        const finalizations = await Promise.allSettled(
          [...sessionIds].map((id) => finalizeEntry(id, mappedStatus)),
        );
        for (const id of sessionIds) {
          childSessionsByParent.delete(id);
          const parentId = parentBySession.get(id);
          if (parentId) {
            childSessionsByParent.get(parentId)?.delete(id);
            parentBySession.delete(id);
          }
        }
        runMemberSessions.delete(runId);
        runProbeContext.delete(runId);
        runLaunchConfigs.delete(runId);
        scheduleCleanupDirectories(resolveSandboxesBase(runSessionId));
        const publishError = finalizations.find(
          (result) =>
            result.status === 'rejected' &&
            result.reason instanceof RuntimeError &&
            result.reason.code === 'ARTIFACT_SAVE_FAILED',
        );
        if (publishError?.status === 'rejected') throw publishError.reason;
      })().finally(async () => {
        resources.release(runId);
        await connections.release(runId);
        pendingRunTeardowns.delete(runId);
      });
      pendingRunTeardowns.set(runId, work);
      return work;
    },

    getProbeContext(runId, agentSessionId) {
      if (native) {
        const lease = runId && agentSessionId ? native.get(runId, agentSessionId) : undefined;
        return {
          backend: 'native',
          ...(lease ? { hostWorkspaceRoot: lease.view.root } : {}),
          ...(lease?.owner.subpath ? { workSubpath: lease.owner.subpath } : {}),
          network: 'none',
          ...(process.platform === 'linux' ? { containerWorkDir: '/workspace' } : {}),
        };
      }
      if (scopeHostWorkers && runId && agentSessionId) {
        const workspace = getHostWorkerWorkspace(runId, agentSessionId);
        if (workspace) {
          return { backend: 'host', hostWorkspaceRoot: workspace.sourceDir, workSubpath: workspace.subpath };
        }
      }
      if (backend === 'host' || scope === 'none') return undefined;
      const base =
        runId && runProbeContext.has(runId)
          ? runProbeContext.get(runId)!
          : {
              backend,
              ...(resolvedImage ? { image: resolvedImage } : {}),
              containerWorkDir: '/workspace',
              ...(sandboxConfig.network ? { network: sandboxConfig.network } : {}),
              fallbackActive,
              ...(sandboxConfig.capAdd?.length ? { capAdd: sandboxConfig.capAdd } : {}),
              tmpNoexec: true,
            };
      const sessionWorkSubpath = agentSessionId
        ? sessionsByAgentSession.get(agentSessionId)?.workSubpath
        : undefined;
      return sessionWorkSubpath ? { ...base, workSubpath: sessionWorkSubpath } : base;
    },

    isTargetServicesEnabled,
    isWorkerTargetServicesEnabled,

    async startTarget(input) {
      if (!isTargetServicesEnabled() || !containerBackend || !resolvedImage) {
        throw new RuntimeError(
          'SANDBOX_TARGET_DISABLED',
          'Target service containers are only available when container sandbox and allowTargetServices are enabled',
        );
      }
      if (!runner.startTargetContainer || !runner.inspectContainerState || !runner.getContainerLogs) {
        throw new RuntimeError(
          'SANDBOX_UNAVAILABLE',
          'Configured container runner does not support target service containers',
        );
      }
      const ownerEntry = resolveTargetOwner(input.runId, input.agentSessionId);
      if (ownerEntry.meta.role === 'worker' && !isWorkerTargetServicesEnabled()) {
        throw new RuntimeError(
          'SANDBOX_TARGET_DISABLED',
          'Target service containers are disabled for worker sandboxes (enable sandbox.worker_allow_target_services)',
        );
      }
      if (ownerEntry.session.readonly) {
        throw new RuntimeError(
          'SANDBOX_TARGET_DISABLED',
          'Read-only worker sandboxes cannot launch target service containers',
        );
      }

      const targetName = validateTargetName(input.name);
      if (typeof input.command !== 'string' || !input.command.trim() || input.command.length > 4096) {
        throw new RuntimeError(
          'INVALID_ARGUMENTS',
          'Target command must be a non-empty string (<= 4096 chars)',
        );
      }
      if (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) {
        throw new RuntimeError('INVALID_ARGUMENTS', 'Target port must be an integer between 1024 and 65535');
      }

      const ownerSessionId = ownerEntry.session.agentSessionId;
      const maxTargets = sandboxConfig.maxTargetsPerRun ?? 2;
      let targetsForMember = memberTargets.get(ownerSessionId);
      const pendingForMember = pendingTargets.get(ownerSessionId) ?? new Set<string>();
      if (targetsForMember?.has(targetName) || pendingForMember.has(targetName)) {
        throw new RuntimeError(
          'SANDBOX_TARGET_ALREADY_EXISTS',
          `Target container "${targetName}" is already running for member "${ownerEntry.session.memberId}"; call sandbox_target_down first`,
        );
      }
      if ((targetsForMember?.size ?? 0) + pendingForMember.size >= maxTargets) {
        throw new RuntimeError(
          'SANDBOX_TARGET_LIMIT_EXCEEDED',
          `Maximum of ${maxTargets} concurrent target containers per member exceeded`,
        );
      }
      const allowedCaps = sandboxConfig.allowedTargetCapabilities ?? DEFAULT_ALLOWED_TARGET_CAPABILITIES;
      const validatedCaps = validateTargetCapabilities(input.capabilities, allowedCaps);
      const readyTimeoutMs = Math.max(500, Math.min(60_000, Math.floor(input.readyTimeoutMs ?? 10_000)));

      const safeRun = sanitizeSandboxSegment(input.runId);
      const safeOwner = sanitizeSandboxSegment(ownerEntry.session.memberId);
      const runSandboxesRoot = resolveSandboxesBase(ownerEntry.meta.sessionId);
      const targetDir = path.join(runSandboxesRoot, safeRun, 'targets', safeOwner, targetName);
      const seedDir = path.join(targetDir, 'seeds');
      const metaPath = path.join(targetDir, 'meta.json');

      const signal = input.signal ? AbortSignal.any([input.signal, lifetime.signal]) : lifetime.signal;
      pendingForMember.add(targetName);
      pendingTargets.set(ownerSessionId, pendingForMember);
      let release: (() => void) | undefined;
      let startedContainerId: string | undefined;
      let unrecorded: UnrecordedProjectWork | undefined;
      try {
        release = await reserveContainer(input.runId, ownerSessionId, signal);
        signal.throwIfAborted();
        if (sessionsByAgentSession.get(ownerSessionId) !== ownerEntry || pendingRunTeardowns.has(input.runId))
          throw new RuntimeError('SANDBOX_UNAVAILABLE', 'The target owner sandbox is being closed');
        const previous = await readStoredSandbox(targetDir);
        await sandboxDirectoryExists(dataDir, seedDir);
        const seedMounts = await writeSeedMounts(seedDir, input.seedFiles);
        const posixUser =
          validatedCaps.length === 0 &&
          process.platform !== 'win32' &&
          containerBackend !== 'sysbox' &&
          typeof process.getuid === 'function' &&
          typeof process.getgid === 'function'
            ? `${process.getuid()}:${process.getgid()}`
            : undefined;
        const containerName = `saturn-target-${workspaceHash.slice(0, 8)}-${safeRun.slice(0, 8)}-${safeOwner.slice(0, 10)}-${targetName.slice(0, 14)}-${randomUUID().slice(0, 6)}`;
        const { workDir, workLocation, started } = await startWithSandboxWork(
          targetDir,
          previous,
          signal,
          async (workDir) => {
            await snapshotWorkspaceToWorkDir(
              ownerEntry.session.hostWorkDir,
              workDir,
              snapshotExclusions,
              softLimitBytes,
            );
            if (process.platform !== 'win32' && validatedCaps.length > 0) {
              await chmod(workDir, 0o777).catch(() => {});
            }
          },
          async (workDir) => {
            const { networkName } = await ensureMemberInternalNetwork(ownerEntry);
            signal.throwIfAborted();
            const result = await runner.startTargetContainer!({
              backend: containerBackend,
              name: containerName,
              image: resolvedImage,
              workDirHost: workDir,
              workDirContainer: '/workspace',
              networkName,
              networkAlias: targetName,
              command: input.command,
              capAdd: validatedCaps,
              allowedCapabilities: allowedCaps,
              seedMounts,
              ...(sandboxConfig.tmpfsSizeMb !== undefined ? { tmpfsSizeMb: sandboxConfig.tmpfsSizeMb } : {}),
              ...(sandboxConfig.resources ? { resources: sharedResourceLimits } : {}),
              ...(posixUser ? { user: posixUser } : {}),
              workspaceHash,
              runId: input.runId,
              targetName,
              extraLabels: {
                'saturn.agent_session': ownerSessionId,
                'saturn.owner_member': ownerEntry.session.memberId,
              },
            });
            return { ...result, networkName };
          },
        );
        startedContainerId = started.containerId;
        if (workLocation && !previous)
          unrecorded = { memberDir: targetDir, record: { workDir, workLocation } };

        const deadline = Date.now() + readyTimeoutMs;
        let running = false;
        while (true) {
          signal.throwIfAborted();
          const inspected = await runner.inspectContainerState(startedContainerId);
          if (inspected.running) {
            running = true;
            break;
          }
          if (
            inspected.exists &&
            inspected.status &&
            inspected.status !== 'created' &&
            inspected.status !== 'restarting'
          ) {
            const logResult = await runner
              .getContainerLogs(startedContainerId, { tailLines: 40, maxBytes: 8192 })
              .catch(() => ({ logs: '', truncated: false }));
            throw new RuntimeError(
              'SANDBOX_TARGET_EXITED',
              `Target container "${targetName}" exited prematurely (status=${inspected.status}, exitCode=${inspected.exitCode ?? 'unknown'})${logResult.logs ? `\n${logResult.logs}` : ''}`,
            );
          }
          if (Date.now() >= deadline) {
            break;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        }

        if (!running) {
          const logResult = await runner
            .getContainerLogs(startedContainerId, { tailLines: 40, maxBytes: 8192 })
            .catch(() => ({ logs: '', truncated: false }));
          throw new RuntimeError(
            'SANDBOX_TARGET_START_TIMEOUT',
            `Target container "${targetName}" did not become ready within ${readyTimeoutMs}ms${logResult.logs ? `\n${logResult.logs}` : ''}`,
          );
        }

        const initialLogResult = await runner
          .getContainerLogs(startedContainerId, { tailLines: 40, maxBytes: 8192 })
          .catch(() => ({ logs: '', truncated: false }));

        const nowIso = new Date().toISOString();
        const meta: SandboxMetaRecord = {
          version: 1,
          workspaceRoot: root,
          workspaceHash,
          modeRef: mode.ref,
          runId: input.runId,
          role: 'target',
          memberId: `target:${targetName}`,
          agentSessionId: ownerSessionId,
          sandboxProfile: 'target',
          backend,
          image: resolvedImage,
          containerId: startedContainerId,
          containerName,
          workDir,
          ...(workLocation ? { workLocation } : {}),
          readonly: false,
          network: 'internal',
          networkName: started.networkName,
          port: input.port,
          createdAt: nowIso,
          updatedAt: nowIso,
          ...retentionExpiry(nowIso),
          status: 'running',
        };
        await writeMetaAtomic(metaPath, meta);
        unrecorded = undefined;

        targetsForMember = memberTargets.get(ownerSessionId);
        if (!targetsForMember) {
          targetsForMember = new Map();
          memberTargets.set(ownerSessionId, targetsForMember);
        }
        targetsForMember.set(targetName, {
          name: targetName,
          runId: input.runId,
          ownerAgentSessionId: ownerSessionId,
          containerId: startedContainerId,
          containerName,
          networkName: started.networkName,
          port: input.port,
          targetDir,
          workDir,
          seedDir,
          metaPath,
          meta,
        });
        return {
          targetId: startedContainerId,
          name: targetName,
          host: targetName,
          port: input.port,
          network: started.networkName,
          status: 'running',
          initialLogs: initialLogResult.logs,
        };
      } catch (error) {
        if (await discardFailedAllocation(startedContainerId, unrecorded)) await removeSeedMounts(seedDir);
        throw error;
      } finally {
        release?.();
        pendingForMember.delete(targetName);
        if (!pendingForMember.size) pendingTargets.delete(ownerSessionId);
      }
    },

    async stopTarget(runId, name, agentSessionId) {
      if (!isTargetServicesEnabled()) {
        throw new RuntimeError(
          'SANDBOX_TARGET_DISABLED',
          'Target service containers are not enabled for this sandbox',
        );
      }
      const targetName = validateTargetName(name);
      const ownerId = agentSessionId ?? findMainSessionForRun(runId)?.session.agentSessionId;
      const targetsForOwner = ownerId ? memberTargets.get(ownerId) : undefined;
      const entry = targetsForOwner?.get(targetName);
      if (!entry || entry.runId !== runId) {
        throw new RuntimeError(
          'SANDBOX_TARGET_NOT_FOUND',
          `No active target container named "${targetName}" in run "${runId}"`,
        );
      }
      await finalizeTargetEntry(entry);
      return {
        targetId: entry.containerId,
        name: targetName,
        status: 'stopped',
      };
    },

    async getTargetLogs(runId, name, tailLines = 80, agentSessionId) {
      if (!isTargetServicesEnabled()) {
        throw new RuntimeError(
          'SANDBOX_TARGET_DISABLED',
          'Target service containers are not enabled for this sandbox',
        );
      }
      if (!runner.getContainerLogs) {
        throw new RuntimeError(
          'SANDBOX_UNAVAILABLE',
          'Configured container runner does not support target container logs',
        );
      }
      const targetName = validateTargetName(name);
      const ownerId = agentSessionId ?? findMainSessionForRun(runId)?.session.agentSessionId;
      const entry = ownerId ? memberTargets.get(ownerId)?.get(targetName) : undefined;
      if (!entry || entry.runId !== runId) {
        throw new RuntimeError(
          'SANDBOX_TARGET_NOT_FOUND',
          `No active target container named "${targetName}" in run "${runId}"`,
        );
      }
      const boundedTail = Math.max(1, Math.min(500, Math.floor(tailLines)));
      const result = await runner.getContainerLogs(entry.containerId, {
        tailLines: boundedTail,
        maxBytes: 16_384,
      });
      return {
        targetId: entry.containerId,
        name: targetName,
        logs: result.logs,
        truncated: result.truncated,
      };
    },

    get hasPendingWork() {
      return Boolean(
        activeCleanup ||
          pendingAllocations.size ||
          pendingRecoveries.size ||
          pendingRunTeardowns.size ||
          pendingFinalizations.size ||
          pendingTargets.size ||
          pendingNetworkCreations.size,
      );
    },
    status(): HostSandboxStatus {
      return {
        backend,
        scope,
        state,
        ...(resolvedImage ? { image: resolvedImage } : {}),
        activeContainers: sessionsByAgentSession.size + countActiveTargets(),
        fallbackActive,
        ...(statusReason
          ? { reason: statusReason }
          : native && !native.verified && state === 'ready'
            ? { reason: '首次使用前将验证系统隔离能力' }
            : {}),
      };
    },

    async dispose() {
      disposed = true;
      lifetime.abort();
      await native?.dispose();
      resources.dispose();
      cleanupRequested = false;
      clearInterval(workspaceRecoveryTimer);
      workspaceRecoveryTimer = undefined;
      if (ttlCleanupTimer) {
        clearInterval(ttlCleanupTimer);
        ttlCleanupTimer = undefined;
      }
      await activeCleanup?.catch(() => {});
      await Promise.allSettled([...pendingAllocations.values()].map(({ work }) => work));
      await Promise.allSettled(pendingRecoveries.values());
      await Promise.allSettled(pendingRunTeardowns.values());
      await Promise.allSettled(pendingFinalizations.values());
      const ownerIds = new Set<AgentSessionId>([
        ...memberTargets.keys(),
        ...memberNetworks.keys(),
        ...sessionsByAgentSession.keys(),
      ]);
      await Promise.allSettled([...ownerIds].map((ownerId) => teardownMemberTargetsAndNetwork(ownerId)));
      const activeIds = new Set<AgentSessionId>([
        ...sessionsByAgentSession.keys(),
        ...quotaExceededSessions.keys(),
        ...strictEgress.keys(),
      ]);
      await Promise.allSettled([...activeIds].map((id) => finalizeEntry(id, 'cancelled')));
      await connections.dispose();
      quotaExceededSessions.clear();
      hostWorkerWorkspaces.clear();
      sandboxRequiredSessions.clear();
      runMemberSessions.clear();
      childSessionsByParent.clear();
      parentBySession.clear();
      runProbeContext.clear();
      runLaunchConfigs.clear();
      memberTargets.clear();
      memberNetworks.clear();
      tornDownSessions.clear();
    },
  };
}
