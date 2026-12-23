import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import type { Stats } from 'node:fs';
import { access, link, lstat, mkdir, open, opendir, realpath, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import type {
  ArtifactStore,
  JsonValue,
  ReconciliationDecision,
  ToolBinding,
  ToolCallId,
  ToolContext,
  ToolHandler,
  ToolObservation,
} from '@saturn-universe/core';
import { assertSandboxPathContained, createHostExecutionBackend } from './execution-backend.js';
import type { ExecutionBackend, ExecutionTarget, ResolvedExecutionContext } from './execution-backend.js';
import { readFileWindow } from './file-window.js';
import { isContainedPath, relativePathWithin } from './path-containment.js';
import { isManagedBranchWorkspace } from './workspace-snapshot.js';
import { createProcessManager, processEnvironment } from './process-manager.js';
import type { ProcessManager, ProcessScope, ProcessSnapshot } from './process-manager.js';
import { applyTextPatch, parseTextPatch } from './text-patch.js';
import { isProcessOutputPath, ProcessOutput, maxProcessOutputBytes } from './process-output.js';
import {
  globWorkspace,
  grepText,
  grepWorkspace,
  isDiscoverablePath,
  maxContextLines,
  maxDiscoveryResults,
} from './workspace-discovery.js';
import { createWorkspaceImageTool, maxToolImageBytes } from './workspace-image.js';

const maxFileBytes = 256 * 1024;
const maxReadBytes = 8 * 1024;
const maxReadPageBytes = 32 * 1024;
export const processTimeoutMs = 30_000;
export const maxShellTimeoutMs = 300_000;
const maxManagedYieldMs = 30_000;
const defaultShellYieldMs = 10_000;
export const managedShellVersion = '3';
const defaultReadLines = 200;
const maxSearchBytes = 4 * 1024;
const maxMatches = 40;
const maxEntries = 2000;
const maxListedEntries = 100;
const maxListBytes = 4 * 1024;
const maxScannedBytes = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const pathSchema = { type: 'string', minLength: 1, maxLength: 1024 } as const;
export const outsideWorkspacePrefix = 'outside_workspace:';
export const containerReadonlyPrefix = 'container_ro:';

export const readonlyCommandAllowlist = new Set([
  'strings',
  'objdump',
  'readelf',
  'nm',
  'file',
  'size',
  'ldd',
  'checksec',
  'rg',
  'grep',
  'findstr',
  'wc',
  'head',
  'tail',
  'stat',
  'ls',
  'tree',
  'where',
  'which',
  'git',
]);

const readonlyGitSubcommands = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'describe',
  'tag',
]);

const gitSafePreFlags = new Set([
  '--no-pager',
  '-P',
  '--no-optional-locks',
  '--literal-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
]);

type FileInput = { path: string };
type ReadInput = FileInput & { byte_offset?: number };
type ReadPageInput = ReadInput & { offset?: number; limit?: number };
type WriteInput = FileInput & { content: string };
type SearchInput = { path: string; query: string };
type GlobInput = { path?: string; pattern: string; limit?: number };
type GrepInput = GlobInput & {
  include?: string;
  ignore_case?: boolean;
  context_lines?: number;
  literal?: boolean;
};
type EditInput = FileInput & { old_text: string; new_text: string; expected_sha256?: string };
type ProcessInput = { program: string; args: string[]; cwd: string };
type RunProcessInput = ProcessInput & { stdin?: string };
type ShellInput = {
  command: string;
  cwd?: string;
  timeout_ms?: number;
  description?: string;
  yield_ms?: number;
};
type StartProcessInput = ProcessInput & { timeout_ms?: number };
type ProcessHandleInput = { process_id: string };
type ReadProcessInput = ProcessHandleInput & {
  stdout_offset?: number;
  stderr_offset?: number;
  max_bytes?: number;
  wait_ms?: number;
};
type WriteProcessInput = ProcessHandleInput & { input?: string; eof?: boolean };

export interface WorkspaceToolsOptions {
  readonly artifactStore?: Pick<ArtifactStore, 'put'>;
  readonly processManager?: ProcessManager;
  readonly executionBackend?: ExecutionBackend;
  readonly patchTools?: boolean;
  /** Register the original frozen v1 process definitions for old Run snapshots. */
  readonly legacyProcessTools?: boolean;
  /** Register the expanded process definitions for tool set 6. */
  readonly expandedProcessArgs?: boolean;
  /** Disable new definitions when registering historical tool sets. */
  readonly phase1?: boolean;
  /** Register the current discovery and implicit revision definitions. */
  readonly phase2?: boolean;
  /** Register definitions for the streamlined default tool set. */
  readonly streamlined?: boolean;
  /** Register the compact workspace file bindings. */
  readonly compactFiles?: boolean;
  /** Use the previous shell definition for Runs with a frozen tool binding. */
  readonly legacyShell?: boolean;
}

export interface ToolLock {
  release(): void;
  quarantine(): void;
}

type LockHolder = { readonly keys: readonly string[]; quarantined: boolean };
type LockWaiter = {
  readonly keys: readonly string[];
  grant(lock: ToolLock): void;
  reject(error: unknown): void;
};

export class ToolLocks {
  private readonly holders = new Set<LockHolder>();
  private readonly queue: LockWaiter[] = [];

  constructor(private readonly overlaps = (first: string, second: string) => first === second) {}

  async acquire(keys: readonly string[], signal: AbortSignal, onWaiting?: () => void): Promise<ToolLock> {
    signal.throwIfAborted();
    if (this.conflicts(keys, this.holders) || this.conflicts(keys, this.queue)) onWaiting?.();
    return new Promise((resolve, reject) => {
      const removeListener = () => signal.removeEventListener('abort', abort);
      const waiter: LockWaiter = {
        keys,
        grant: (lock) => {
          removeListener();
          resolve(lock);
        },
        reject: (error) => {
          removeListener();
          reject(error);
        },
      };
      const abort = () => {
        const index = this.queue.indexOf(waiter);
        if (index < 0) return;
        this.queue.splice(index, 1);
        waiter.reject(signal.reason);
        this.drain();
      };
      this.queue.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      else this.drain();
    });
  }

  private conflicts(keys: readonly string[], entries: Iterable<{ readonly keys: readonly string[] }>) {
    for (const entry of entries)
      if (entry.keys.some((other) => keys.some((key) => this.overlaps(key, other)))) return true;
    return false;
  }

  private drain() {
    const quarantined = [...this.holders].filter((holder) => holder.quarantined);
    const waiting: LockWaiter[] = [];
    for (const waiter of this.queue.splice(0)) {
      if (this.conflicts(waiter.keys, quarantined)) {
        waiter.reject(new RuntimeError('WORKSPACE_WRITE_BUSY', 'A previous tool may still be writing'));
        continue;
      }
      // Reserve multi-path writes in one step. Later overlapping callers cannot jump the queue.
      if (this.conflicts(waiter.keys, this.holders) || this.conflicts(waiter.keys, waiting)) {
        waiting.push(waiter);
        continue;
      }
      const holder = { keys: waiter.keys, quarantined: false };
      this.holders.add(holder);
      waiter.grant({
        release: () => {
          if (this.holders.delete(holder)) this.drain();
        },
        quarantine: () => {
          if (!this.holders.has(holder) || holder.quarantined) return;
          holder.quarantined = true;
          this.drain();
        },
      });
    }
    this.queue.push(...waiting);
  }
}

// Commands and file changes use the same path-based lock, including across Runs.
const workspaceWriters = new ToolLocks((a, b) => isContainedPath(a, b) || isContainedPath(b, a));

type WorkspaceWriteOptions = {
  readonly files?: boolean;
  readonly containerId?: string;
  confirmProcessExit?(processId: string): Promise<boolean>;
};

type WorkspaceProcessFence = {
  containerId?: string;
  processId?: string;
  confirmTermination?: () => Promise<boolean>;
  confirmed: boolean;
  release?: () => void;
};

const workspaceProcessFences = new Set<WorkspaceProcessFence>();

function confirmWorkspaceProcessStopped(processId: string): void {
  for (const fence of workspaceProcessFences) {
    if (fence.processId !== processId) continue;
    fence.confirmed = true;
    fence.release?.();
  }
}

export function confirmWorkspaceContainerStopped(containerId: string): void {
  for (const fence of workspaceProcessFences) {
    if (fence.containerId !== containerId) continue;
    fence.confirmed = true;
    fence.release?.();
  }
}

export function isWorkspaceContainerWriteQuarantined(containerId: string): boolean {
  for (const fence of workspaceProcessFences) {
    if (fence.containerId === containerId && fence.release) return true;
  }
  return false;
}

function unconfirmedTermination(result: unknown): { readonly processId?: string } | undefined {
  const observation = result as ToolObservation | undefined;
  if (observation?.effect !== 'unknown') return;
  const payload = observation.outcome?.data;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const data = payload as Readonly<Record<string, JsonValue>>;
  if (data.termination_confirmed !== false && data.terminationConfirmed !== false) return;
  return typeof data.process_id === 'string' ? { processId: data.process_id } : {};
}

export function normalizedWritePath(resource: string): string {
  const absolute = path.resolve(resolvedWorkspacePath(resource));
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

async function withWorkspaceWrite<T>(
  root: string,
  context: ToolContext,
  targets: readonly string[],
  run: (
    trackProcess: (processId: string) => void,
    trackContainer: (containerId: string, confirmTermination?: () => Promise<boolean>) => void,
  ) => Promise<T>,
  options: WorkspaceWriteOptions = {},
): Promise<T> {
  const assigned = context.workspaceWriteDirectory;
  const insideAssignment =
    assigned &&
    isContainedPath(root, assigned) &&
    targets.every((target) => isContainedPath(assigned, target));
  const keys = (options.files && !assigned ? targets : [insideAssignment ? assigned : root]).map(
    normalizedWritePath,
  );
  const lock = await workspaceWriters.acquire(keys, context.signal);
  let quarantineTimer: ReturnType<typeof setTimeout> | undefined;
  const fence: WorkspaceProcessFence | undefined =
    options.containerId || options.confirmProcessExit
      ? { ...(options.containerId ? { containerId: options.containerId } : {}), confirmed: false }
      : undefined;
  if (fence) workspaceProcessFences.add(fence);
  const quarantine = () => {
    quarantineTimer = setTimeout(() => lock.quarantine(), 5000);
    quarantineTimer.unref();
  };
  try {
    context.signal.throwIfAborted();
    context.signal.addEventListener('abort', quarantine, { once: true });
    const result = await run(
      (processId) => {
        if (fence) fence.processId = processId;
      },
      (containerId, confirmTermination) => {
        if (!fence) return;
        if (fence.containerId !== containerId) {
          fence.containerId = containerId;
          fence.confirmed = false;
        }
        if (confirmTermination) fence.confirmTermination = confirmTermination;
      },
    );
    const pending = fence && !fence.confirmed && unconfirmedTermination(result);
    const processId = pending ? (pending.processId ?? fence.processId) : undefined;
    if (pending && (processId || fence.containerId || fence.confirmTermination)) {
      if (processId) fence.processId = processId;
      let timer: ReturnType<typeof setTimeout> | undefined;
      fence.release = () => {
        clearTimeout(timer);
        workspaceProcessFences.delete(fence);
        lock.release();
      };
      lock.quarantine();
      const confirmProcessExit = options.confirmProcessExit;
      const confirmExit =
        fence.confirmTermination ??
        (processId && confirmProcessExit ? () => confirmProcessExit(processId) : undefined);
      if (confirmExit) {
        const probe = () => {
          timer = setTimeout(() => {
            void confirmExit()
              .catch(() => false)
              .then((confirmed) => {
                if (!workspaceProcessFences.has(fence)) return;
                if (!confirmed) probe();
                else if (processId) confirmWorkspaceProcessStopped(processId);
                else fence.release?.();
              });
          }, 1000);
          timer.unref();
        };
        probe();
      }
    }
    return result;
  } finally {
    context.signal.removeEventListener('abort', quarantine);
    clearTimeout(quarantineTimer);
    if (!fence?.release) {
      if (fence) workspaceProcessFences.delete(fence);
      lock.release();
    }
  }
}

function withFileWrite<T>(
  root: string,
  context: ToolContext,
  targets: readonly string[],
  run: () => Promise<T>,
): Promise<T> {
  return withWorkspaceWrite(root, context, targets, run, { files: true });
}

export function createWorkspaceTools(
  root: string,
  versionedFiles = false,
  options: WorkspaceToolsOptions = {},
): ToolBinding[] {
  const streamlined = options.streamlined === true || options.compactFiles === true;
  const managedShell = streamlined && options.legacyShell !== true;
  const phase2 = streamlined || options.phase2 === true;
  const phase1 = phase2 || (options.phase1 ?? (!options.legacyProcessTools && !options.expandedProcessArgs));
  let processManager = options.processManager;
  const processes = () =>
    (processManager ??= createProcessManager({ directory: path.join(root, '.saturn', 'processes') }));
  const hostRootFor = (workingDirectory: string): string =>
    isManagedBranchWorkspace(root, workingDirectory) ? path.resolve(workingDirectory) : root;
  const executionBackend = options.executionBackend ?? createHostExecutionBackend(hostRootFor);
  const executionContext = (workingDirectory: string, target?: ExecutionTarget): ResolvedExecutionContext =>
    executionBackend.resolveContext(workingDirectory, target);
  const sandboxRoot = (workingDirectory: string, target?: ExecutionTarget): string =>
    executionContext(workingDirectory, target).effectiveRoot;
  const enforceFileScope = (context: ResolvedExecutionContext): boolean =>
    context.kind === 'container' || context.hostWorkspaceRoot !== undefined;
  // Session assets can live outside the project under SATURN_HOME. Use the
  // canonical Host binding there so siblings don't all fall back to the same
  // project lock. This schedules cooperating writers, not OS-level isolation.
  const workspaceWriteRoot = ({ hostWorkspaceRoot, effectiveRoot }: ResolvedExecutionContext): string =>
    hostWorkspaceRoot && isContainedPath(hostWorkspaceRoot, effectiveRoot)
      ? hostWorkspaceRoot
      : effectiveRoot;
  const processFenceOptions = (
    context: ToolContext,
    target: ResolvedExecutionContext,
  ): WorkspaceWriteOptions => ({
    ...(target.kind === 'container' && target.containerId ? { containerId: target.containerId } : {}),
    async confirmProcessExit(processId) {
      const result = await processes().read(processId, processScope(context), { waitMs: 0 });
      return result.terminationConfirmed;
    },
  });
  const processOutputTarget = (context: ToolContext) => ({
    root: sandboxRoot(context.workingDirectory, targetFor(context)),
    key: [context.executionKey, context.attemptId],
  });
  const captureProcessOutput = (context: ToolContext) => {
    const { root, key } = processOutputTarget(context);
    return new ProcessOutput(root, key);
  };

  const resolveInputPath = (
    workingDirectory: string,
    supplied: string,
    ctx: ResolvedExecutionContext,
  ): string => {
    if (ctx.kind === 'native' && (supplied === '/workspace' || supplied.startsWith('/workspace/'))) {
      return path.resolve(ctx.effectiveRoot, ...supplied.slice('/workspace'.length).split('/'));
    }
    if (ctx.kind !== 'container') {
      return path.resolve(ctx.hostWorkspaceRoot ? ctx.effectiveRoot : workingDirectory, supplied);
    }
    const containerRoot = path.posix.normalize(ctx.containerWorkDir ?? '/workspace');
    if (supplied.startsWith('/')) {
      const normalized = path.posix.normalize(supplied);
      if (normalized === containerRoot) return ctx.effectiveRoot;
      if (normalized.startsWith(containerRoot + '/')) {
        const rel = normalized.slice(containerRoot.length + 1);
        return rel ? path.resolve(ctx.effectiveRoot, ...rel.split('/')) : ctx.effectiveRoot;
      }
      throw invalidPath('Path must stay inside the workspace');
    }
    return path.resolve(ctx.effectiveRoot, supplied);
  };

  const checkPath = (
    effectiveRoot: string,
    target: string,
    git = false,
    readSpill = false,
    strictContainment = false,
  ) => {
    const relative = relativePathWithin(effectiveRoot, target);
    if (!safePathSyntax(target)) throw invalidPath('Invalid path syntax');
    if (relative === undefined && (strictContainment || isManagedBranchWorkspace(root, effectiveRoot)))
      throw invalidPath('Path must stay inside the workspace');
    if (!readSpill && !unprotectedPath(relative ?? target, git))
      throw invalidPath('Argument references a protected path');
  };
  const pathResources = async (cwd: string, paths: readonly string[], target?: ExecutionTarget) => {
    const canonicalRoot = await realpath(sandboxRoot(cwd, target));
    return paths.map((entry) =>
      isContainedPath(canonicalRoot, entry) ? entry : outsideWorkspacePrefix + entry,
    );
  };
  const workspacePath = async (
    workingDirectory: string,
    supplied: string,
    kind: 'file' | 'directory' | 'either',
    git = false,
    readSpill = false,
    execTarget?: ExecutionTarget,
  ) => {
    const ctx = executionContext(workingDirectory, execTarget);
    const effectiveRoot = ctx.effectiveRoot;
    const scoped = enforceFileScope(ctx);
    let canonical: string;
    let info: Awaited<ReturnType<typeof lstat>>;
    let localTarget: string | undefined;
    try {
      const target = resolveInputPath(workingDirectory, supplied, ctx);
      if (!safePathSyntax(supplied)) throw invalidPath('Invalid path syntax');
      const canonicalRoot = await realpath(effectiveRoot);
      const lexicalRoot =
        readSpill && !isContainedPath(effectiveRoot, target) ? canonicalRoot : effectiveRoot;
      const relative = path.relative(lexicalRoot, target);
      const spill = readSpill && isProcessOutputPath(relative);
      checkPath(spill ? lexicalRoot : effectiveRoot, target, git, spill, scoped);
      if (scoped) {
        await assertSandboxPathContained(canonicalRoot, target);
      }
      if (isContainedPath(effectiveRoot, target)) localTarget = target;
      canonical = await realpath(target);
      if (spill && path.relative(path.join(canonicalRoot, relative), canonical)) throw invalidPath();
      checkPath(canonicalRoot, canonical, git, spill, scoped);
      info = await lstat(canonical);
    } catch (error) {
      if (
        error instanceof RuntimeError &&
        (error.code === 'SANDBOX_SYMLINK_ESCAPE' || error.code === 'WORKSPACE_PATH_INVALID')
      )
        throw error;
      // Never turn preflight into an existence probe for targets outside the workspace.
      if (localTarget && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        const verified = await assertSandboxPathContained(effectiveRoot, localTarget).catch(() => undefined);
        if (verified && unprotectedPath(path.relative(effectiveRoot, verified), git))
          throw invalidPath('Path not found in the current workspace');
      }
      throw invalidPath();
    }
    if (kind === 'file' && info.isDirectory())
      throw new RuntimeError('WORKSPACE_PATH_INVALID', 'Target is a directory. Specify a file path.');
    if (kind === 'directory' && info.isFile())
      throw new RuntimeError('WORKSPACE_PATH_INVALID', 'Target is a file. Specify a directory path.');
    if (
      !(kind !== 'file' && info.isDirectory()) &&
      !(kind !== 'directory' && info.isFile() && info.nlink === 1)
    )
      throw invalidPath();
    return canonical;
  };

  const resolveWritableFile = async (
    workingDirectory: string,
    supplied: string,
    execTarget?: ExecutionTarget,
  ): Promise<string> => {
    const ctx = executionContext(workingDirectory, execTarget);
    if (ctx.readonly) {
      throw new RuntimeError('SANDBOX_READONLY', 'Write operation denied in read-only sandbox');
    }
    const effectiveRoot = ctx.effectiveRoot;
    const scoped = enforceFileScope(ctx);
    if (!supplied || /[\\/]$/.test(supplied) || !safePathSyntax(supplied)) throw invalidPath();
    const target = resolveInputPath(workingDirectory, supplied, ctx);
    checkPath(effectiveRoot, target, false, false, scoped);
    const canonicalRoot = await realpath(effectiveRoot);
    if (scoped) {
      await assertSandboxPathContained(canonicalRoot, target);
    }
    const anchor = isContainedPath(effectiveRoot, target) ? effectiveRoot : path.parse(target).root;
    const parts = path.relative(anchor, target).split(path.sep).filter(Boolean);

    if (!parts.length) throw invalidPath();

    let canonicalParent = await realpath(anchor);
    let current = anchor;
    for (let i = 0; i < parts.length - 1; i++) {
      current = path.join(current, parts[i]!);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const remaining = parts.slice(i);
          return path.join(canonicalParent, ...remaining);
        }
        throw invalidPath();
      }
      let resolvedDir: string;
      try {
        resolvedDir = await realpath(current);
      } catch {
        throw scoped
          ? new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Symlink escapes sandbox work directory')
          : invalidPath();
      }
      checkPath(canonicalRoot, resolvedDir, false, false, scoped);
      const dirInfo = info.isSymbolicLink() ? await lstat(resolvedDir) : info;
      if (!dirInfo.isDirectory())
        throw new RuntimeError('WORKSPACE_PATH_INVALID', 'Parent path is not a directory.');
      canonicalParent = resolvedDir;
    }

    const finalTarget = path.join(canonicalParent, parts.at(-1)!);
    let fileInfo: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      fileInfo = await lstat(finalTarget);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw invalidPath();
    }
    if (!fileInfo) return finalTarget;
    if (fileInfo.isDirectory())
      throw new RuntimeError('WORKSPACE_PATH_INVALID', 'Target is a directory. Specify a file path.');
    if (fileInfo.isSymbolicLink()) {
      let realTarget: string;
      let realInfo: Awaited<ReturnType<typeof lstat>>;
      try {
        realTarget = await realpath(finalTarget);
        checkPath(canonicalRoot, realTarget, false, false, scoped);
        realInfo = await lstat(realTarget);
      } catch {
        throw scoped
          ? new RuntimeError('SANDBOX_SYMLINK_ESCAPE', 'Symlink escapes sandbox work directory')
          : invalidPath();
      }
      if (!realInfo.isFile() || realInfo.nlink !== 1) throw invalidPath();
      return realTarget;
    }
    if (!fileInfo.isFile() || fileInfo.nlink !== 1) throw invalidPath();
    return finalTarget;
  };

  const fileResources = async (input: FileInput, cwd: string, target?: ExecutionTarget) =>
    pathResources(cwd, [await workspacePath(cwd, input.path, 'file', false, false, target)], target);
  const readFileResources = async (input: FileInput, cwd: string, target?: ExecutionTarget) => {
    const ctx = executionContext(cwd, target);
    if (ctx.kind === 'container' && input.path.startsWith('/')) {
      const containerRoot = path.posix.normalize(ctx.containerWorkDir ?? '/workspace');
      const normalized = path.posix.normalize(input.path);
      if (normalized !== containerRoot && !normalized.startsWith(containerRoot + '/')) {
        if (!safePathSyntax(input.path)) throw invalidPath('Invalid path syntax');
        if (!unprotectedPath(normalized, false)) throw invalidPath('Argument references a protected path');
        return [containerReadonlyPrefix + normalized];
      }
    }
    const kind = options.compactFiles ? 'either' : 'file';
    return pathResources(cwd, [await workspacePath(cwd, input.path, kind, false, true, target)], target);
  };
  const writableFileResources = async (input: FileInput, cwd: string, target?: ExecutionTarget) =>
    pathResources(cwd, [await resolveWritableFile(cwd, input.path, target)], target);
  const directoryResources = async (input: FileInput, cwd: string, target?: ExecutionTarget) =>
    pathResources(cwd, [await workspacePath(cwd, input.path, 'directory', false, false, target)], target);
  const discoveryResources = async (
    supplied: string | undefined,
    cwd: string,
    kind: 'directory' | 'either',
    execTarget?: ExecutionTarget,
  ) => {
    const ctx = executionContext(cwd, execTarget);
    const effectiveRoot = ctx.effectiveRoot;
    const target = supplied === undefined ? effectiveRoot : resolveInputPath(cwd, supplied, ctx);
    const relative = relativePathWithin(effectiveRoot, target);
    if (supplied !== undefined && !safePathSyntax(supplied)) throw invalidPath('Invalid path syntax');
    if (relative === undefined) throw invalidPath('Path must stay inside the workspace');
    if (!unprotectedPath(relative)) throw invalidPath('Argument references a protected path');
    if (!isDiscoverablePath(relative)) throw invalidPath('Path excluded from workspace search');
    const canonical = await workspacePath(cwd, supplied ?? '.', kind, false, false, execTarget);
    const canonicalRoot = await realpath(effectiveRoot);
    const canonicalRelative = relativePathWithin(canonicalRoot, canonical);
    if (canonicalRelative === undefined || !isDiscoverablePath(canonicalRelative)) throw invalidPath();
    return [canonical];
  };
  const isValidWindowsExe = (canonical: string, info: Awaited<ReturnType<typeof stat>>) =>
    info.isFile() && path.extname(canonical).toLowerCase() === '.exe' && /^[a-z]:[\\/]/i.test(canonical);

  const resolveExecutableOnPath = async (program: string): Promise<string | undefined> => {
    let candidateName = program;
    if (process.platform === 'win32') {
      const ext = path.extname(program).toLowerCase();
      if (ext && ext !== '.exe') {
        throw new RuntimeError(
          'PROGRAM_INVALID',
          `Windows execution only supports .exe binaries directly (got "${program}").`,
        );
      }
      candidateName = ext === '.exe' ? program : `${program}.exe`;
    }

    const rawPath =
      process.platform === 'win32' ? (process.env.PATH ?? process.env.Path ?? '') : (process.env.PATH ?? '');
    const pathEntries = rawPath
      .split(path.delimiter)
      .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean);

    for (const dir of pathEntries) {
      const candidate = path.join(dir, candidateName);
      try {
        if (process.platform !== 'win32') await access(candidate, fsConstants.X_OK);
        const canonical = await realpath(candidate);
        const info = await stat(canonical);
        if (process.platform === 'win32') {
          if (!isValidWindowsExe(canonical, info) || info.size <= 0) continue;
          await access(canonical, fsConstants.R_OK);
        } else if (!info.isFile()) {
          continue;
        }
        return canonical;
      } catch {
        continue;
      }
    }
    return undefined;
  };

  const processResources = async (
    { program, args, cwd = '.' }: ProcessInput,
    workingDirectory: string,
    target?: ExecutionTarget,
  ) => {
    validateProcessArgs(args);
    const git = /^git(?:\.exe)?$/i.test(path.basename(program));
    const ctx = executionContext(workingDirectory, target);
    const directory = await workspacePath(workingDirectory, cwd, 'directory', git, false, target);
    const [directoryResource] = await pathResources(workingDirectory, [directory], target);
    if (!program || !safePathSyntax(program) || program === '.' || program === '..')
      throw new RuntimeError('PROGRAM_INVALID', 'Program path contains invalid characters');
    if (ctx.kind !== 'host') {
      return [program, directoryResource!, ...args];
    }

    if (path.isAbsolute(program)) {
      if (!unprotectedPath(program)) throw invalidPath();
      let canonical: string;
      try {
        canonical = await realpath(program);
      } catch {
        const hint =
          process.platform === 'win32' && program.startsWith('/') && !/^[a-z]:/i.test(program)
            ? ` Running on Windows (win32); Linux/POSIX paths such as "${program}" do not exist. Use a Windows .exe path or a command name on PATH.`
            : '';
        throw new RuntimeError('PROGRAM_NOT_FOUND', `Executable "${program}" was not found.${hint}`);
      }
      if (!unprotectedPath(canonical)) throw invalidPath();
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(canonical);
      } catch {
        throw new RuntimeError('PROGRAM_NOT_FOUND', `Executable "${program}" was not found.`);
      }
      if (process.platform === 'win32' ? !isValidWindowsExe(canonical, info) : !info.isFile()) {
        throw new RuntimeError(
          'PROGRAM_INVALID',
          process.platform === 'win32'
            ? `Windows run_process requires an existing local .exe file (got "${canonical}").`
            : `Program "${canonical}" is not a regular file.`,
        );
      }
      return [canonical, directoryResource!, ...args];
    }

    if (!program.includes('/') && !program.includes('\\')) {
      const fromPath = await resolveExecutableOnPath(program);
      if (fromPath) {
        if (!unprotectedPath(fromPath)) throw invalidPath();
        return [fromPath, directoryResource!, ...args];
      }

      const candidateName =
        process.platform === 'win32' && path.extname(program).toLowerCase() !== '.exe'
          ? `${program}.exe`
          : program;
      try {
        const canonical = await workspacePath(
          workingDirectory,
          path.join(directory, candidateName),
          'file',
          false,
          false,
          target,
        );
        const [programResource] = await pathResources(workingDirectory, [canonical], target);
        const info = await stat(canonical);
        if (process.platform === 'win32') {
          if (isValidWindowsExe(canonical, info)) {
            await access(canonical, fsConstants.R_OK);
            return [programResource!, directoryResource!, ...args];
          }
        } else if (info.isFile()) {
          await access(canonical, fsConstants.X_OK);
          return [programResource!, directoryResource!, ...args];
        }
      } catch {
        // Fall through to PROGRAM_NOT_FOUND
      }

      throw new RuntimeError(
        'PROGRAM_NOT_FOUND',
        `Executable "${program}" was not found on PATH or in workspace cwd (platform=${process.platform}). Use an available executable or built-in workspace tools (list_dir, read_file, search_files).`,
      );
    }

    const canonical = await workspacePath(
      workingDirectory,
      path.resolve(directory, program),
      'file',
      false,
      false,
      target,
    );
    const info = await stat(canonical);
    if (process.platform === 'win32' ? !isValidWindowsExe(canonical, info) : !info.isFile()) {
      throw new RuntimeError(
        'PROGRAM_INVALID',
        process.platform === 'win32'
          ? `Windows run_process requires an existing local .exe file (got "${canonical}").`
          : `Program "${canonical}" is not a regular file.`,
      );
    }
    const [programResource] = await pathResources(workingDirectory, [canonical], target);
    return [programResource!, directoryResource!, ...args];
  };

  const readonlyCommandResources = async (
    { program, args, cwd }: ProcessInput,
    workingDirectory: string,
    execTarget?: ExecutionTarget,
  ) => {
    validateProcessArgs(args);
    if (
      !program ||
      program.includes('/') ||
      program.includes('\\') ||
      path.isAbsolute(program) ||
      !/^[a-zA-Z0-9_-]+(?:\.exe)?$/i.test(program)
    ) {
      throw new RuntimeError(
        'READONLY_COMMAND_DENIED',
        `Read-only command must be a bare allowlisted command name (got "${program}")`,
      );
    }
    const base = program.toLowerCase().replace(/\.exe$/i, '');
    if (!readonlyCommandAllowlist.has(base)) {
      throw new RuntimeError(
        'READONLY_COMMAND_DENIED',
        `Command "${program}" is not in the read-only diagnostic allowlist`,
      );
    }
    const git = base === 'git';
    const ctx = executionContext(workingDirectory, execTarget);
    const directory = await workspacePath(workingDirectory, cwd, 'directory', git, false, execTarget);
    const effectiveRoot = ctx.effectiveRoot;
    const canonicalRoot = await realpath(effectiveRoot);
    if (ctx.kind !== 'host') {
      for (const operand of readonlyPathCandidates(base, args)) {
        if (!unprotectedPath(operand, git)) throw invalidPath();
      }
      const [directoryResource] = await pathResources(workingDirectory, [directory], execTarget);
      return [program, directoryResource!, ...args];
    }
    const paths = [];
    const scopedHost = ctx.hostWorkspaceRoot !== undefined;
    for (const operand of readonlyPathCandidates(base, args)) {
      if (!unprotectedPath(operand, git)) throw invalidPath();
      const target = path.resolve(directory, operand);
      const explicitPath = /[\\/]/.test(operand) || operand === '..';
      if (explicitPath) checkPath(canonicalRoot, target, git, false, scopedHost);
      if (scopedHost) await assertSandboxPathContained(canonicalRoot, target);
      const canonical = await realpath(target).catch(() => undefined);
      if (canonical !== undefined) checkPath(canonicalRoot, canonical, git, false, scopedHost);
      const candidate = canonical ?? (explicitPath ? target : undefined);
      if (candidate && !isContainedPath(canonicalRoot, candidate)) paths.push(candidate);
    }

    const resolved = await resolveExecutableOnPath(program);
    if (!resolved) {
      throw new RuntimeError(
        'PROGRAM_NOT_FOUND',
        `Allowlisted read-only command "${program}" was not found on PATH (platform=${process.platform}).`,
      );
    }
    if (!unprotectedPath(resolved)) throw invalidPath();
    const [directoryResource, ...externalOperands] = await pathResources(
      workingDirectory,
      [directory, ...new Set(paths)],
      execTarget,
    );
    return [resolved, directoryResource!, ...args, ...externalOperands];
  };

  const withProcessWrite = (
    input: ProcessInput,
    context: ToolContext,
    resources: readonly string[],
    run: (
      trackContainer: (containerId: string, confirmTermination?: () => Promise<boolean>) => void,
    ) => Promise<ToolObservation>,
  ) => {
    const target = executionContext(context.workingDirectory, targetFor(context));
    return withWorkspaceWrite(
      workspaceWriteRoot(target),
      context,
      [resources[1]!],
      async (_trackProcess, trackContainer) => {
        if (
          JSON.stringify(await processResources(input, context.workingDirectory, targetFor(context))) !==
          JSON.stringify(resources)
        )
          throw new RuntimeError('APPROVAL_SCOPE_CHANGED', 'Resolved process resources have changed');
        return run(trackContainer);
      },
      processFenceOptions(context, target),
    );
  };

  const shellResources = async (
    { command, cwd = '.', timeout_ms, yield_ms }: ShellInput,
    workingDirectory: string,
    target?: ExecutionTarget,
  ) => {
    if (!command.trim() || command.includes('\0'))
      throw new RuntimeError(
        'INVALID_ARGUMENTS',
        'command must contain text and cannot contain a NUL character',
      );
    if (
      timeout_ms !== undefined &&
      (!Number.isSafeInteger(timeout_ms) ||
        timeout_ms < 1 ||
        (!managedShell && timeout_ms > maxShellTimeoutMs))
    )
      throw new RuntimeError(
        'INVALID_ARGUMENTS',
        managedShell
          ? 'timeout_ms must be a positive integer'
          : `timeout_ms must be an integer between 1 and ${maxShellTimeoutMs}`,
      );
    if (
      streamlined &&
      yield_ms !== undefined &&
      (!Number.isSafeInteger(yield_ms) || yield_ms < 0 || (!managedShell && yield_ms > maxManagedYieldMs))
    )
      throw new RuntimeError(
        'INVALID_ARGUMENTS',
        managedShell
          ? 'yield_ms must be a nonnegative integer'
          : `yield_ms must be an integer between 0 and ${maxManagedYieldMs}`,
      );
    const ctx = executionContext(workingDirectory, target);
    const effectiveRoot = ctx.effectiveRoot;
    const resolvedInput = resolveInputPath(workingDirectory, cwd, ctx);
    if (!isContainedPath(effectiveRoot, resolvedInput))
      throw new RuntimeError('WORKSPACE_PATH_INVALID', 'cwd must stay inside the workspace');
    const directory = await workspacePath(workingDirectory, cwd, 'directory', false, false, target);
    if (!isContainedPath(await realpath(effectiveRoot), directory))
      throw new RuntimeError('WORKSPACE_PATH_INVALID', 'cwd must stay inside the workspace');
    return [directory];
  };

  const bindings = [
    binding<ReadInput>(
      'read_file',
      versionedFiles
        ? 'Read a UTF-8 workspace file and its SHA-256 revision for edit_file. Edit limit: 256 KiB.'
        : 'Read up to 8192 bytes of a UTF-8 workspace file. Use byte_offset to continue.',
      {
        path: pathSchema,
        byte_offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER - maxReadBytes },
      },
      ['path'],
      'read',
      readFileResources,
      async ({ byte_offset: offset = 0 }, context, [resource]) => {
        if (resource!.startsWith(containerReadonlyPrefix)) {
          return readContainerBytePage(
            executionBackend,
            resource!.slice(containerReadonlyPrefix.length),
            offset,
            maxReadBytes,
            context.signal,
            targetFor(context),
          );
        }
        return readBytePage(resolvedWorkspacePath(resource!), offset, versionedFiles);
      },
    ),
    binding<SearchInput>(
      'search_files',
      'Find case-sensitive literal text in UTF-8 files below a workspace directory. Results are bounded.',
      { path: pathSchema, query: { type: 'string', minLength: 1, maxLength: 256 } },
      ['path', 'query'],
      'read',
      directoryResources,
      async ({ query }, context, [resource]) => {
        const target = targetFor(context);
        const directory = resolvedWorkspacePath(resource!);
        const effectiveRoot = await realpath(sandboxRoot(context.workingDirectory, target));
        return search(
          isContainedPath(effectiveRoot, directory) ? effectiveRoot : directory,
          directory,
          query,
          context.signal,
          (_cwd, supplied, kind) =>
            workspacePath(context.workingDirectory, supplied, kind, false, false, target),
        );
      },
    ),
    binding<EditInput>(
      'edit_file',
      phase2
        ? 'Replace one exact, unique old_text in an existing UTF-8 file. Call read_file first. new_text is required; pass an empty string to delete the selected text.'
        : versionedFiles
          ? 'Replace one exact, unique old_text after approval. Include the SHA-256 from read_file.'
          : 'Replace one exact, unique old_text in an existing UTF-8 workspace file after approval.',
      {
        path: pathSchema,
        old_text: { type: 'string', minLength: 1, maxLength: maxReadBytes },
        new_text: { type: 'string', maxLength: maxReadBytes },
        ...(!phase2 && versionedFiles
          ? { expected_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }
          : {}),
      },
      ['path', 'old_text', 'new_text', ...(!phase2 && versionedFiles ? ['expected_sha256'] : [])],
      'non_idempotent_write',
      phase2 ? writableFileResources : fileResources,
      async (
        { path: supplied, old_text: before, new_text: after, expected_sha256: expected },
        context,
        [resource],
      ) => {
        const target = targetFor(context);
        const ctx = executionContext(context.workingDirectory, target);
        if (ctx.readonly) {
          throw new RuntimeError('SANDBOX_READONLY', 'Write operation denied in read-only sandbox');
        }
        const file = resolvedWorkspacePath(resource!);
        return withFileWrite(workspaceWriteRoot(ctx), context, [file], async () => {
          const currentResolved = phase2
            ? await resolveWritableFile(context.workingDirectory, supplied, target)
            : await workspacePath(context.workingDirectory, supplied, 'file', false, false, target);
          if (currentResolved !== file)
            return failure('APPROVAL_SCOPE_CHANGED', 'Resolved tool resources have changed');
          const snapshot = phase2
            ? requireFileSnapshot(context, file, await existingFileInfo(file))
            : undefined;
          const { bytes, more, info } = await readBytes(file, 0, maxFileBytes);
          if (
            snapshot !== undefined &&
            (snapshot.stat !== fileRevision(info) ||
              (snapshot.sha256 !== undefined && snapshot.sha256 !== sha256Hex(bytes)))
          )
            throw staleFile();
          if (more) return failure('FILE_TOO_LARGE', 'File exceeds the edit limit');
          if (!phase2 && versionedFiles && sha256Hex(bytes) !== expected)
            return failure(
              'FILE_VERSION_CONFLICT',
              'File revision changed; read the file again before editing',
            );
          const original = decoder.decode(bytes);
          const at = original.indexOf(before);
          if (at < 0)
            return failure(
              options.patchTools || phase2 ? 'EDIT_NOT_FOUND' : 'EDIT_MISMATCH',
              'old_text was not found; read the current file and copy the exact text',
            );
          if (original.indexOf(before, at + 1) >= 0)
            return failure(
              options.patchTools || phase2 ? 'EDIT_AMBIGUOUS' : 'EDIT_MISMATCH',
              'old_text matches more than once; include surrounding context',
            );
          const changed = original.slice(0, at) + after + original.slice(at + before.length);
          const changedBuffer = Buffer.from(changed, 'utf8');
          if (changedBuffer.byteLength > maxFileBytes)
            return failure('FILE_TOO_LARGE', 'Edit exceeds the file limit');
          if (changed === original) return success('File already has the requested content', 'none');
          const temporary = path.join(path.dirname(file!), '.saturn-edit-' + randomUUID());
          const handle = await open(temporary, 'wx', info.mode & 0o777);
          try {
            try {
              await handle.writeFile(changedBuffer);
            } finally {
              await handle.close();
            }
            const prepared = phase2 || context.fileSnapshots ? await lstat(temporary) : undefined;
            const current = phase2
              ? await resolveWritableFile(context.workingDirectory, supplied, target)
              : await workspacePath(context.workingDirectory, supplied, 'file', false, false, target);
            if (
              snapshot !== undefined &&
              (current !== file || snapshot.stat !== fileRevision(await existingFileInfo(file)))
            )
              throw staleFile();
            const check = await readBytes(current, 0, maxFileBytes);
            if (
              current !== file ||
              check.more ||
              !check.bytes.equals(bytes) ||
              (snapshot !== undefined && snapshot.stat !== fileRevision(await existingFileInfo(file)))
            ) {
              if (phase2) throw staleFile();
              return failure('EDIT_MISMATCH', 'File changed during the edit');
            }
            context.signal.throwIfAborted();
            const evidence = fileWrites.get(context)!;
            const sha256 = sha256Hex(changedBuffer);
            evidence.submitted = true;
            await rename(temporary, file!);
            evidence.committed = success('Replaced the requested text', 'applied', { sha256 });
            if (prepared) await recordReplacement(context, file, prepared, sha256);
            return evidence.committed;
          } finally {
            await unlink(temporary).catch(() => {});
          }
        });
      },
    ),
    binding<WriteInput>(
      'write_file',
      options.compactFiles
        ? 'Create a new UTF-8 file. Use edit_file for an existing file. Max size: 256 KiB.'
        : 'Create or overwrite a UTF-8 workspace file atomically after approval. Max size: 256 KiB. Missing parent directories inside the workspace are created safely.' +
            (phase2 ? ' Call read_file before overwriting an existing file.' : ''),
      {
        path: pathSchema,
        content: { type: 'string', maxLength: maxFileBytes },
      },
      ['path', 'content'],
      'non_idempotent_write',
      writableFileResources,
      async ({ path: suppliedPath, content }, context, [resource]) => {
        const target = targetFor(context);
        const file = resolvedWorkspacePath(resource!);
        const ctx = executionContext(context.workingDirectory, target);
        const effectiveRoot = ctx.effectiveRoot;
        return withFileWrite(workspaceWriteRoot(ctx), context, [file], async () => {
          const byteLength = Buffer.byteLength(content, 'utf8');
          if (byteLength > maxFileBytes)
            return failure('FILE_TOO_LARGE', 'Content exceeds the 256 KiB file limit');
          if ((await resolveWritableFile(context.workingDirectory, suppliedPath, target)) !== file)
            return failure('APPROVAL_SCOPE_CHANGED', 'Resolved tool resources have changed');

          const existing = await existingFileInfo(file);
          if (existing) {
            if (options.compactFiles)
              return failure('FILE_ALREADY_EXISTS', 'Use edit_file to change the existing file.');
            if (existing.isDirectory())
              return failure('WORKSPACE_PATH_INVALID', 'Target is a directory. Specify a file path.');
            if (!existing.isFile() || existing.nlink !== 1) throw invalidPath();
          }
          const snapshot = phase2 && existing ? requireFileSnapshot(context, file, existing) : undefined;
          if (snapshot?.sha256 !== undefined && existing && existing.size <= maxFileBytes) {
            const currentBytes = await readBytes(file, 0, maxFileBytes);
            if (currentBytes.more || sha256Hex(currentBytes.bytes) !== snapshot.sha256) throw staleFile();
          }
          const mode = existing ? existing.mode & 0o777 : 0o644;
          const evidence = fileWrites.get(context)!;
          await ensureSafeDirectories(path.dirname(file), context.signal, evidence);

          const temporary = path.join(path.dirname(file!), '.saturn-write-' + randomUUID());
          const handle = await open(temporary, 'wx', mode);
          try {
            const contentBuffer = Buffer.from(content, 'utf8');
            const contentSha256 = sha256Hex(contentBuffer);
            try {
              await handle.writeFile(contentBuffer);
            } finally {
              await handle.close();
            }
            const prepared = phase2 || context.fileSnapshots ? await lstat(temporary) : undefined;
            if ((await resolveWritableFile(context.workingDirectory, suppliedPath, target)) !== file)
              return failure('APPROVAL_SCOPE_CHANGED', 'Resolved tool resources have changed');
            if (snapshot !== undefined && snapshot.stat !== fileRevision(await existingFileInfo(file)))
              throw staleFile();
            context.signal.throwIfAborted();
            const committed = success(existing ? 'Overwrote file' : 'Created file', 'applied', {
              path: path.relative(effectiveRoot, file!),
              bytes: byteLength,
              created: !existing,
              sha256: contentSha256,
              ...(evidence.parents ? { createdParents: evidence.parents } : {}),
            });
            evidence.submitted = true;
            if (phase2 && !existing) {
              try {
                await link(temporary, file);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                  if (options.compactFiles)
                    return failure('FILE_ALREADY_EXISTS', 'Use edit_file to change the existing file.');
                  throw staleFile();
                }
                throw error;
              }
              evidence.committed = committed;
              await unlink(temporary).catch(() => {});
            } else {
              await rename(temporary, file);
              evidence.committed = committed;
            }
            if (prepared) await recordReplacement(context, file, prepared, contentSha256);
            return committed;
          } finally {
            await unlink(temporary).catch(() => {});
          }
        });
      },
    ),
    binding<RunProcessInput>(
      'run_process',
      'Run an approved program directly with an argv array and workspace cwd. Specify a command name on PATH, its full path, or a path relative to cwd. Output is bounded to 64 KiB.',
      {
        program: pathSchema,
        args: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 1024 } },
        cwd: pathSchema,
      },
      ['program', 'args', 'cwd'],
      'non_idempotent_write',
      processResources,
      async (input, context, resources) =>
        withProcessWrite(input, context, resources, (onContainer) => {
          const target = targetFor(context);
          return executionContext(context.workingDirectory, target).backend.runCommand(
            {
              program: resolvedWorkspacePath(resources[0]!),
              args: input.args,
              cwd: resolvedWorkspacePath(resources[1]!),
              ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
              timeoutMs: processTimeoutMs,
              signal: context.signal,
              output: captureProcessOutput(context),
              effect: 'applied',
              onContainer,
            },
            target,
          );
        }),
      processTimeoutMs,
    ),
    binding<ProcessInput>(
      'run_readonly_command',
      'Run a strictly allowlisted read-only diagnostic command (e.g. strings, objdump, readelf, nm, file, size, ldd, checksec, rg, grep, findstr, wc, head, tail, stat, ls, tree, where, which, or read-only git subcommands) with shell=false inside workspace cwd. Output is bounded to 64 KiB.',
      {
        program: pathSchema,
        args: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 1024 } },
        cwd: pathSchema,
      },
      ['program', 'args', 'cwd'],
      'read',
      readonlyCommandResources,
      async (input, context, [program, cwd]) => {
        const target = targetFor(context);
        return executionContext(context.workingDirectory, target).backend.runCommand(
          {
            program: program!,
            args: input.args,
            cwd: resolvedWorkspacePath(cwd!),
            timeoutMs: processTimeoutMs,
            signal: context.signal,
            output: captureProcessOutput(context),
            effect: 'none',
          },
          target,
        );
      },
      processTimeoutMs,
    ),
    binding<FileInput>(
      'list_dir',
      'List the immediate entries of a workspace directory with their types. Use path "." to inspect the current directory before reading a file. The listing is bounded.',
      { path: pathSchema },
      ['path'],
      'read',
      directoryResources,
      async (_input, context, [resource]) => listDirectory(resolvedWorkspacePath(resource!), context.signal),
    ),
  ];
  if (streamlined && !versionedFiles && options.artifactStore) {
    bindings.push(
      createWorkspaceImageTool({
        artifacts: options.artifactStore,
        async resolveResources(input, cwd, target) {
          const supplied = (input as FileInput).path;
          const ctx = executionContext(cwd, target);
          if (!isContainedPath(ctx.effectiveRoot, resolveInputPath(cwd, supplied, ctx))) throw invalidPath();
          const file = await workspacePath(cwd, supplied, 'file', false, false, target);
          if (!isContainedPath(await realpath(ctx.effectiveRoot), file)) throw invalidPath();
          return [file];
        },
        async readImage(file, signal) {
          signal.throwIfAborted();
          const image = await readBytes(file, 0, maxToolImageBytes, true);
          signal.throwIfAborted();
          return image;
        },
      }),
    );
  }
  if (phase1 && !versionedFiles) {
    const shell = binding<ShellInput>(
      'shell',
      managedShell
        ? 'Run a shell command in the workspace. On the Host, wait up to 10 seconds by default; set yield_ms to request another wait or 0 to return immediately. In a container, set yield_ms to use managed execution. The runtime may return sooner with a process_id for read_process, write_process or stop_process. For managed execution, timeout_ms optionally limits process lifetime in addition to the Run deadline.'
        : streamlined
          ? 'Run a command with PowerShell on Windows or sh on POSIX. cwd defaults to the workspace. Short commands finish synchronously and retain large output for read_file. Set yield_ms (0–30000) to return after a brief wait, with a process_id for read_process, write_process or stop_process if still running. timeout_ms sets the hard lifetime.'
          : 'Run a command string with PowerShell on Windows or sh on POSIX. cwd defaults to the current workspace directory. The timeout defaults to 30 seconds and can be set up to 300,000 ms with timeout_ms. Large output retains the first 8 KiB and last 56 KiB with a full output file for read_file.',
      {
        command: { type: 'string', minLength: 1 },
        cwd: pathSchema,
        timeout_ms: { type: 'integer', minimum: 1, ...(!managedShell ? { maximum: maxShellTimeoutMs } : {}) },
        description: { type: 'string' },
        ...(streamlined
          ? {
              yield_ms: {
                type: 'integer',
                minimum: 0,
                ...(!managedShell ? { maximum: maxManagedYieldMs } : {}),
              },
            }
          : {}),
      },
      ['command'],
      'non_idempotent_write',
      shellResources,
      async (input, context, [cwd]) => {
        const target = targetFor(context);
        const ctx = executionContext(context.workingDirectory, target);
        // Legacy Host workers also queue on their assigned subpath when cwd is omitted.
        const lockTargets =
          input.cwd === undefined && context.workspaceWriteDirectory
            ? [context.workspaceWriteDirectory]
            : [cwd!];
        const yieldMs =
          input.yield_ms ?? (managedShell && ctx.kind !== 'container' ? defaultShellYieldMs : undefined);
        if (streamlined && yieldMs !== undefined) {
          const scope = processScope(context);
          const waitStartedAt = Date.now();
          const start = async (onContainer: (containerId: string) => void) => {
            if ((await shellResources(input, context.workingDirectory, target))[0] !== cwd)
              throw new RuntimeError('APPROVAL_SCOPE_CHANGED', 'Resolved shell cwd has changed');
            const command = {
              ...ctx.backend.shellInvocation(input.command, target),
              cwd: cwd!,
              ...(managedShell || input.timeout_ms !== undefined
                ? { timeoutMs: input.timeout_ms ?? null }
                : {}),
            };
            const startInput = ctx.backend.wrapStartProcess
              ? await ctx.backend.wrapStartProcess(
                  command,
                  target,
                  context.executionKey,
                  context.signal,
                  onContainer,
                )
              : command;
            return processes().start(
              managedShell
                ? {
                    ...startInput,
                    outputCapture: {
                      root: sandboxRoot(context.workingDirectory, target),
                      key: [context.executionKey],
                    },
                  }
                : startInput,
              scope,
              context.executionKey,
              context.signal,
            );
          };
          const wait = async (started: ProcessSnapshot) => {
            const waitMs = yieldMs - (Date.now() - waitStartedAt);
            const value =
              started.status === 'running' && waitMs > 0
                ? await processes().read(
                    started.processId,
                    scope,
                    {
                      waitMs,
                      waitForExit: true,
                      ...(managedShell && context.invocationTimeoutSignal
                        ? { yieldSignal: context.invocationTimeoutSignal }
                        : {}),
                    },
                    context.signal,
                  )
                : started;
            return managedShell
              ? managedShellObservation(value)
              : processObservation(value, processStartEffect(value), true);
          };
          if (input.yield_ms !== undefined)
            return wait(
              await withWorkspaceWrite(
                workspaceWriteRoot(ctx),
                context,
                lockTargets,
                (_trackProcess, trackContainer) => start(trackContainer),
              ),
            );
          // Implicit foreground waits retain the workspace write permit until exit or handoff.
          return withWorkspaceWrite(
            workspaceWriteRoot(ctx),
            context,
            lockTargets,
            async (trackProcess, trackContainer) => {
              const started = await start(trackContainer);
              trackProcess(started.processId);
              try {
                return await wait(started);
              } catch (error) {
                if (!context.signal.aborted) throw error;
                const stopped = await processes().stop(started.processId, scope);
                return {
                  effect: stopped.terminationConfirmed ? 'applied' : 'unknown',
                  outcome: {
                    status: 'cancelled',
                    error: { code: 'CANCELLED', message: 'Shell command cancelled', retryable: false },
                    data: {
                      ...processData(stopped),
                      terminationConfirmed: stopped.terminationConfirmed,
                    },
                  },
                };
              }
            },
            processFenceOptions(context, ctx),
          );
        }
        return withWorkspaceWrite(
          workspaceWriteRoot(ctx),
          context,
          lockTargets,
          async (_trackProcess, onContainer) => {
            if ((await shellResources(input, context.workingDirectory, target))[0] !== cwd)
              return failure('APPROVAL_SCOPE_CHANGED', 'Resolved shell cwd has changed');
            const invocation = ctx.backend.shellInvocation(input.command, target);
            return ctx.backend.runCommand(
              {
                program: invocation.program,
                args: invocation.args,
                cwd: cwd!,
                timeoutMs: Math.min(input.timeout_ms ?? processTimeoutMs, maxShellTimeoutMs),
                signal: context.signal,
                output: captureProcessOutput(context),
                effect: 'applied',
                onContainer,
              },
              target,
            );
          },
          processFenceOptions(context, ctx),
        );
      },
      maxShellTimeoutMs,
    );
    if (streamlined) {
      shell.handler.reconcile = async (key, context) => {
        const value = await processes().reconcile(key, processScope(context));
        if (!value)
          throw new RuntimeError(
            'PROCESS_OUTCOME_UNKNOWN',
            'A synchronous shell outcome cannot be recovered',
          );
        return reconcileProcessStart(
          value,
          key,
          true,
          managedShell ? managedShellObservation(value) : undefined,
        );
      };
    }
    bindings.push({
      ...shell,
      definition: {
        ...shell.definition,
        ...(streamlined
          ? { version: managedShell ? managedShellVersion : '2', supportsReconcile: true }
          : {}),
        abortGraceMs: 5000,
      },
    });
  }
  if (phase1) {
    bindings[0] = binding<ReadPageInput>(
      'read_file',
      options.compactFiles
        ? 'Read numbered lines from a UTF-8 file, or list a directory one level deep. Read a file before editing it. Use offset and limit for line pages, or byte_offset when the result provides next_byte_offset.'
        : 'Read a UTF-8 workspace file with 1-based line numbers (offset defaults to 1, limit to 200). The text page is capped at 32 KiB. Continue from endLine + 1, or use next_byte_offset with byte_offset for a line longer than the page.' +
            (phase2
              ? ' Records the file revision for later edit_file and write_file calls in the same Run.'
              : versionedFiles
                ? ' Includes the SHA-256 revision for edit_file when the file is within the 256 KiB edit limit.'
                : ''),
      {
        path: pathSchema,
        offset: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        limit: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        byte_offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER - maxReadPageBytes },
      },
      ['path'],
      'read',
      readFileResources,
      async ({ byte_offset, offset, limit }, context, [resource]) => {
        if (resource!.startsWith(containerReadonlyPrefix)) {
          const containerPath = resource!.slice(containerReadonlyPrefix.length);
          const target = targetFor(context);
          if (byte_offset !== undefined) {
            if (offset !== undefined || limit !== undefined)
              return failure('INVALID_ARGUMENTS', 'Use byte_offset or line pagination (offset and limit)');
            return readContainerBytePage(
              executionBackend,
              containerPath,
              byte_offset,
              maxReadPageBytes,
              context.signal,
              target,
            );
          }
          return readContainerLinePage(
            executionBackend,
            containerPath,
            offset ?? 1,
            limit ?? defaultReadLines,
            context.signal,
            target,
          );
        }
        const file = resolvedWorkspacePath(resource!);
        if (options.compactFiles && (await lstat(file)).isDirectory()) {
          if (byte_offset !== undefined || offset !== undefined || limit !== undefined)
            return failure('INVALID_ARGUMENTS', 'Remove pagination options to list a directory.');
          return listDirectory(file, context.signal);
        }
        const record = phase2
          ? (info: Stats, sha256?: string) => {
              context.signal.throwIfAborted();
              context.fileSnapshots?.set(snapshotKey(file), formatFileSnapshot(info, sha256));
            }
          : undefined;
        if (byte_offset !== undefined) {
          if (offset !== undefined || limit !== undefined)
            return failure('INVALID_ARGUMENTS', 'Use byte_offset or line pagination (offset and limit)');
          return readBytePage(file, byte_offset, !phase2 && versionedFiles, maxReadPageBytes, record);
        }
        return readLinePage(
          file,
          offset ?? 1,
          limit ?? defaultReadLines,
          !phase2 && versionedFiles,
          context.signal,
          record,
        );
      },
    );
  }
  if (!options.legacyProcessTools) {
    for (const [index, tool] of bindings.entries()) {
      if (['run_process', 'run_readonly_command'].includes(tool.definition.name)) {
        const isRunProcess = tool.definition.name === 'run_process';
        const properties =
          isRunProcess &&
          tool.definition.inputSchema.properties &&
          typeof tool.definition.inputSchema.properties === 'object' &&
          !Array.isArray(tool.definition.inputSchema.properties)
            ? {
                ...tool.definition.inputSchema.properties,
                stdin: { type: 'string', maxLength: maxProcessOutputBytes },
              }
            : tool.definition.inputSchema.properties;
        bindings[index] = {
          ...tool,
          definition: {
            ...tool.definition,
            version: '2',
            abortGraceMs: 5000,
            inputSchema: {
              ...tool.definition.inputSchema,
              ...(properties ? { properties } : {}),
            },
            description: isRunProcess
              ? 'Run an approved short command directly with argv and workspace cwd (supports python3, bash/sh on Linux/WSL, gcc, gdb, node, docker, builds, or tests). Optional stdin (up to 64 KiB) is piped then closed; otherwise stdin is closed. Output is bounded to 64 KiB; a 30-second hard wait stops the process tree and returns TIMEOUT with partial output. Use start_process for servers, interactive input and long-running work.'
              : 'Run an allowlisted read-only diagnostic command (strings, objdump, readelf, nm, file, size, ldd, checksec, rg, grep, findstr, wc, head, tail, stat, ls, tree, where, which, or read-only git subcommands) with argv and workspace cwd, closed stdin and bounded 64 KiB output (30-second wait limit). For commands outside this allowlist (such as python, node, docker, wsl, builds, or tests), ' +
                (streamlined
                  ? 'use shell if available.'
                  : 'use run_process (<=30s) or start_process (>30s/interactive).'),
          },
        };
      }
    }
    const startBase = binding<StartProcessInput>(
      'start_process',
      options.compactFiles
        ? 'Start a long-running program with arguments and return its process_id. By default it starts in the current workspace directory.'
        : 'Start an approved long-running program and return its process_id without waiting for exit. Use read_process for output, write_process for input/EOF and stop_process for cleanup. Owned by this workspace, run and agent; default hard lifetime is 15 minutes, capped by the Run deadline.',
      {
        program: pathSchema,
        args: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 1024 } },
        cwd: pathSchema,
        timeout_ms: { type: 'integer', minimum: 1, maximum: 86400000 },
      },
      options.compactFiles ? ['program', 'args'] : ['program', 'args', 'cwd'],
      'non_idempotent_write',
      processResources,
      async (input, context, resources) =>
        withProcessWrite(input, context, resources, async (onContainer) => {
          const target = targetFor(context);
          const ctx = executionContext(context.workingDirectory, target);
          const rawStart = {
            program: resolvedWorkspacePath(resources[0]!),
            args: input.args,
            cwd: resolvedWorkspacePath(resources[1]!),
            ...(input.timeout_ms === undefined ? {} : { timeoutMs: input.timeout_ms }),
          };
          const startInput = ctx.backend.wrapStartProcess
            ? await ctx.backend.wrapStartProcess(
                rawStart,
                target,
                context.executionKey,
                context.signal,
                onContainer,
              )
            : rawStart;
          const value = await processes().start(
            startInput,
            processScope(context),
            context.executionKey,
            context.signal,
          );
          return processObservation(value, processStartEffect(value), streamlined);
        }),
    );
    const start = {
      ...startBase,
      definition: {
        ...startBase.definition,
        supportsIdempotencyKey: true,
        supportsReconcile: true,
        abortGraceMs: 2000,
      },
    };
    start.handler.reconcile = async (key, context) => {
      const value = await processes().reconcile(key, processScope(context));
      const evidenceRef = `process:${value?.processId ?? key}`;
      if (!value) return { kind: 'not_applied', evidenceRef };
      return reconcileProcessStart(value, key, streamlined);
    };
    const handleResources = async ({ process_id }: ProcessHandleInput) => [`process:${process_id}`];
    const handleSchema = { type: 'string', pattern: '^[a-f0-9]{64}$' } as const;
    bindings.push(
      start,
      binding<ReadProcessInput>(
        'read_process',
        'Read bounded stdout/stderr and process status. Byte offsets resume output; wait_ms only waits for output and never stops the process.',
        {
          process_id: handleSchema,
          stdout_offset: { type: 'integer', minimum: 0 },
          stderr_offset: { type: 'integer', minimum: 0 },
          max_bytes: { type: 'integer', minimum: 1, maximum: 65536 },
          wait_ms: { type: 'integer', minimum: 0, maximum: phase2 ? 30000 : 1000 },
        },
        ['process_id'],
        'read',
        handleResources,
        async (input, context) =>
          processObservation(
            await processes().read(
              input.process_id,
              processScope(context),
              {
                ...(input.stdout_offset === undefined ? {} : { stdoutOffset: input.stdout_offset }),
                ...(input.stderr_offset === undefined ? {} : { stderrOffset: input.stderr_offset }),
                ...(input.max_bytes === undefined ? {} : { maxBytes: input.max_bytes }),
                ...(input.wait_ms === undefined ? {} : { waitMs: input.wait_ms }),
              },
              context.signal,
            ),
            'none',
            streamlined,
          ),
        phase2 ? 35000 : 10000,
      ),
      writeProcessBinding(
        binding<WriteProcessInput>(
          'write_process',
          'Send up to 64 KiB of stdin to an owned process. Set eof:true explicitly to close stdin. A failed unconfirmed write must not be repeated with a new execution key.',
          { process_id: handleSchema, input: { type: 'string', maxLength: 65536 }, eof: { type: 'boolean' } },
          ['process_id'],
          'non_idempotent_write',
          handleResources,
          async (input, context) => {
            try {
              return processObservation(
                await processes().write(
                  input.process_id,
                  processScope(context),
                  {
                    ...(input.input === undefined ? {} : { input: input.input }),
                    ...(input.eof === undefined ? {} : { eof: input.eof }),
                  },
                  context.executionKey,
                ),
                'applied',
              );
            } catch (error) {
              if (error instanceof RuntimeError && error.code === 'PROCESS_INPUT_UNKNOWN')
                return {
                  outcome: {
                    status: 'error',
                    error: { code: error.code, message: error.message, retryable: false },
                    data: { process_id: input.process_id },
                  },
                  effect: 'unknown',
                  evidenceRef: `process:${input.process_id}:stdin`,
                };
              throw error;
            }
          },
        ),
        async (key, context, value) => {
          const { process_id } = value as unknown as WriteProcessInput;
          const process = await processes().reconcileWrite(process_id, processScope(context), key);
          if (!process) return;
          return {
            kind: 'completed',
            evidenceRef: `process:${process_id}:stdin`,
            result: {
              toolCallId: key.split(':').at(-1)! as ToolCallId,
              ...processObservation(process, 'applied'),
            },
          };
        },
      ),
      binding<ProcessHandleInput>(
        'stop_process',
        'Stop an owned process and its verifiable descendants. Returns unknown when termination cannot be confirmed, including unverified WSL descendants.',
        { process_id: handleSchema },
        ['process_id'],
        'non_idempotent_write',
        handleResources,
        async (input, context) => {
          const value = await processes().stop(input.process_id, processScope(context));
          if (value.terminationConfirmed) confirmWorkspaceProcessStopped(input.process_id);
          return value.terminationConfirmed || value.status === 'exited'
            ? processObservation(value, value.terminationConfirmed ? 'applied' : 'none')
            : {
                outcome: {
                  status: 'error',
                  error: {
                    code: 'PROCESS_STOP_UNCONFIRMED',
                    message: 'Process tree termination could not be confirmed',
                    retryable: false,
                  },
                  data: processData(value),
                },
                effect: 'unknown',
              };
        },
      ),
    );
  }
  if (options.patchTools && !versionedFiles) {
    const resources = async ({ input }: { input: string }, cwd: string, target?: ExecutionTarget) => {
      const files = await Promise.all(
        parseTextPatch(input).map((file) =>
          file.operation === 'add'
            ? resolveWritableFile(cwd, file.path, target)
            : workspacePath(cwd, file.path, 'file', false, false, target),
        ),
      );
      if (
        new Set(files.map((file) => (process.platform === 'win32' ? file.toLowerCase() : file))).size !==
        files.length
      )
        throw new RuntimeError('INVALID_PATCH', 'Each file may appear only once');
      return pathResources(cwd, files, target);
    };
    bindings.push(
      binding<{ input: string }>(
        'apply_patch',
        'Apply a UTF-8 workspace patch. Wrap it in *** Begin Patch and *** End Patch. Use *** Add File: path with + lines, or *** Update File: path with @@ hunks using space-prefixed context, + additions and - removals. Update hunks need unique original context. Read touched files before retrying a partial result.',
        { input: { type: 'string', minLength: 1, maxLength: maxFileBytes } },
        ['input'],
        'non_idempotent_write',
        resources,
        async (input, context, approvedTargets) => {
          const target = targetFor(context);
          const ctx = executionContext(context.workingDirectory, target);
          if (ctx.readonly) {
            throw new RuntimeError('SANDBOX_READONLY', 'Write operation denied in read-only sandbox');
          }
          const targets = approvedTargets.map(resolvedWorkspacePath);
          return withFileWrite(workspaceWriteRoot(ctx), context, targets, async () => {
            const cwd = context.workingDirectory;
            const patches = parseTextPatch(input.input);
            const verifyTargets = async () => {
              if (JSON.stringify(await resources(input, cwd, target)) !== JSON.stringify(approvedTargets))
                throw new RuntimeError('APPROVAL_SCOPE_CHANGED', 'Resolved patch resources have changed');
            };
            await verifyTargets();
            const changes = await Promise.all(
              patches.map(async (patch, index) => {
                const file = targets[index]!;
                const prior =
                  patch.operation === 'update' ? await readBytes(file, 0, maxFileBytes) : undefined;
                if (prior?.more) throw new RuntimeError('FILE_TOO_LARGE', 'File exceeds the patch limit');
                if (!prior) await assertPatchFileAbsent(file);
                const original = prior ? decoder.decode(prior.bytes) : undefined;
                const text =
                  original === undefined
                    ? patch.added.length
                      ? patch.added.join('\n') + '\n'
                      : ''
                    : applyTextPatch(patch, original);
                if (Buffer.byteLength(text) > maxFileBytes)
                  throw new RuntimeError('FILE_TOO_LARGE', 'Patched file exceeds the file limit');
                return { file, supplied: patch.path, prior, text, changed: original !== text };
              }),
            );
            const written: string[] = [];
            const unchanged: string[] = [];
            for (const [index, change] of changes.entries()) {
              if (!change.changed) {
                unchanged.push(change.supplied);
                continue;
              }
              const temporary = path.join(path.dirname(change.file), '.saturn-edit-' + randomUUID());
              try {
                context.signal.throwIfAborted();
                if (!change.prior) await ensureSafeDirectories(path.dirname(change.file), context.signal);
                const handle = await open(temporary, 'wx', change.prior ? change.prior.mode & 0o777 : 0o644);
                try {
                  await handle.writeFile(change.text, 'utf8');
                } finally {
                  await handle.close();
                }
                await verifyTargets();
                if (change.prior) {
                  const current = await readBytes(change.file, 0, maxFileBytes);
                  if (current.more || !current.bytes.equals(change.prior.bytes))
                    throw new RuntimeError('FILE_VERSION_CONFLICT', 'File changed while applying the patch');
                }
                const prepared = context.fileSnapshots ? await lstat(temporary) : undefined;
                context.signal.throwIfAborted();
                if (change.prior) await rename(temporary, change.file);
                else {
                  await link(temporary, change.file);
                  await unlink(temporary).catch(() => {});
                }
                if (prepared) {
                  await recordReplacement(
                    context,
                    change.file,
                    prepared,
                    sha256Hex(Buffer.from(change.text, 'utf8')),
                  );
                }
                written.push(change.supplied);
              } catch (error) {
                if (!written.length) throw error;
                return {
                  effect: 'applied',
                  outcome: {
                    status: 'error',
                    error: {
                      code: 'PATCH_PARTIAL',
                      message:
                        'Some files were written before the patch stopped. Re-read affected paths before retrying.',
                      retryable: false,
                    },
                    data: { written, unchanged, pending: changes.slice(index).map((item) => item.supplied) },
                  },
                };
              } finally {
                await unlink(temporary).catch(() => {});
              }
            }
            return success('Patch applied', written.length ? 'applied' : 'none', { written, unchanged });
          });
        },
      ),
    );
  }
  if (phase2) {
    const pattern = { type: 'string', minLength: 1, maxLength: 1024 };
    const limit = { type: 'integer', minimum: 1, maximum: maxDiscoveryResults };
    bindings.push(
      binding<GlobInput>(
        'glob',
        'Find files by a glob relative to path. Use ** to recurse. Returns workspace-relative paths, newest first. Path defaults to the workspace root; limit defaults to 200.',
        { pattern, path: pathSchema, limit },
        ['pattern'],
        'read',
        (input, cwd, target) => discoveryResources(input.path, cwd, 'directory', target),
        async ({ pattern, limit = 200 }, context, [target]) => {
          const ctx = executionContext(context.workingDirectory, targetFor(context));
          const root = await realpath(ctx.effectiveRoot);
          const result = await globWorkspace(
            { root, target: target!, strictSymlinks: enforceFileScope(ctx) },
            pattern,
            limit,
            context.signal,
          );
          return success(
            [
              ...(result.paths.length ? result.paths : ['No matching files']),
              ...(result.truncated
                ? [`Showing ${result.paths.length} of ${result.totalMatched} matches`]
                : []),
            ].join('\n'),
            'none',
            result,
          );
        },
      ),
      binding<GrepInput>(
        'grep',
        streamlined
          ? 'Search UTF-8 files by line. Use literal:true to match exact text or omit it for a regular expression. Path defaults to the workspace root. An include glob without a slash matches basenames at every depth. Case-sensitive by default, with 0 context lines and a limit of 100 matching lines.'
          : 'Search UTF-8 files by line using a regular expression. Path defaults to the workspace root. An include glob without a slash matches basenames at every depth. Case-sensitive by default, with 0 context lines and a limit of 100 matching lines.',
        {
          pattern,
          path: pathSchema,
          include: pattern,
          ignore_case: { type: 'boolean' },
          context_lines: { type: 'integer', minimum: 0, maximum: maxContextLines },
          limit,
          ...(streamlined ? { literal: { type: 'boolean' } } : {}),
        },
        ['pattern'],
        'read',
        (input, cwd, target) => discoveryResources(input.path, cwd, 'either', target),
        async (
          {
            pattern,
            include,
            ignore_case: ignoreCase = false,
            context_lines: contextLines = 0,
            limit = 100,
            literal,
          },
          context,
          [target],
        ) => {
          const execTarget = targetFor(context);
          const ctx = executionContext(context.workingDirectory, execTarget);
          const root = await realpath(ctx.effectiveRoot);
          let rgProgram: Parameters<typeof grepWorkspace>[2];
          if (ctx.kind === 'container' && ctx.backend.spawnRipgrep) {
            const containerWorkDir = path.posix.normalize(ctx.containerWorkDir ?? '/workspace');
            rgProgram = {
              filename: 'rg',
              env: processEnvironment(),
              spawn: (args, cwd, signal) => ctx.backend.spawnRipgrep!(args, cwd, signal, execTarget)!,
              mapPath: (file) => {
                const rel = path.relative(root, file).split(path.sep).join('/');
                return rel ? path.posix.join(containerWorkDir, rel) : containerWorkDir;
              },
              unmapPath: (filename) => {
                const norm = path.posix.normalize(filename);
                const rel = norm.startsWith(containerWorkDir + '/')
                  ? norm.slice(containerWorkDir.length + 1)
                  : norm;
                return path.resolve(root, ...rel.split('/'));
              },
            };
          } else {
            const program = await resolveExecutableOnPath('rg');
            if (program) rgProgram = { filename: program, env: processEnvironment() };
          }
          const result = await grepWorkspace(
            {
              root,
              target: target!,
              strictSymlinks: enforceFileScope(ctx),
              pattern,
              ...(streamlined && literal ? { literal } : {}),
              ...(include === undefined ? {} : { include }),
              ignoreCase,
              contextLines,
              limit,
            },
            context.signal,
            rgProgram,
          );
          return success(grepText(result), 'none', {
            ...result,
            lines: result.lines.map((row) => ({ ...row })),
          });
        },
      ),
    );
    const versions = new Map([
      ['read_file', options.compactFiles ? '6' : '5'],
      ['edit_file', '5'],
      ['write_file', options.compactFiles ? '3' : '2'],
      ['read_process', streamlined ? '3' : '2'],
    ]);
    if (streamlined) {
      versions.set('grep', '2');
      versions.set('run_readonly_command', '5');
      versions.set('start_process', options.compactFiles ? '5' : '4');
    }
    return bindings.map((item) => {
      const version = versions.get(item.definition.name);
      return version
        ? {
            ...item,
            definition: {
              ...item.definition,
              ...(streamlined && ['run_readonly_command', 'start_process'].includes(item.definition.name)
                ? { inputSchema: expandProcessArgs(item, true).definition.inputSchema }
                : {}),
              version,
            },
          }
        : expandProcessArgs(item, true);
    });
  }
  if (options.patchTools) {
    const index = bindings.findIndex(({ definition }) => definition.name === 'edit_file');
    const edit = bindings[index]!;
    bindings[index] = {
      ...edit,
      definition: {
        ...edit.definition,
        description:
          edit.definition.description +
          ' new_text is required; pass an empty string to delete the selected text.',
      },
    };
  }
  if (!versionedFiles) {
    return bindings.map((item) => {
      if (options.patchTools && item.definition.name === 'edit_file')
        return { ...item, definition: { ...item.definition, version: '3' } };
      if (phase1 && item.definition.name === 'read_file')
        return { ...item, definition: { ...item.definition, version: '3' } };
      if ((phase1 || options.expandedProcessArgs) && !options.legacyProcessTools)
        return expandProcessArgs(item, phase1);
      return item;
    });
  }
  return bindings
    .filter((b) => ['read_file', 'edit_file'].includes(b.definition.name))
    .map((b) => ({
      ...b,
      definition: {
        ...b.definition,
        version:
          (phase1 && b.definition.name === 'read_file') ||
          (options.patchTools && b.definition.name === 'edit_file')
            ? '4'
            : '2',
      },
    }));
}

async function assertPatchFileAbsent(file: string): Promise<void> {
  try {
    await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new RuntimeError('FILE_VERSION_CONFLICT', 'Add File target already exists');
}

function resolvedWorkspacePath(resource: string): string {
  return resource.startsWith(outsideWorkspacePrefix)
    ? resource.slice(outsideWorkspacePrefix.length)
    : resource;
}

function expandProcessArgs(binding: ToolBinding, unlimitedLength: boolean): ToolBinding {
  const { definition } = binding;
  const version = { run_process: '3', run_readonly_command: '3', start_process: '2' }[
    definition.name as 'run_process' | 'run_readonly_command' | 'start_process'
  ];
  if (!version) return binding;
  const properties = definition.inputSchema.properties as Record<string, JsonValue>;
  return {
    ...binding,
    definition: {
      ...definition,
      version: unlimitedLength ? String(Number(version) + 1) : version,
      inputSchema: {
        ...definition.inputSchema,
        properties: {
          ...properties,
          args: {
            type: 'array',
            maxItems: 128,
            items: unlimitedLength ? { type: 'string' } : { type: 'string', maxLength: 1024 },
          },
        },
      },
    },
  };
}

function validateProcessArgs(args: readonly string[]): void {
  const index = args.findIndex((arg) => arg.includes('\0'));
  if (index !== -1)
    throw new RuntimeError('INVALID_ARGUMENTS', `args.${index} cannot contain a NUL character`);
}

function targetFor(context: ToolContext): ExecutionTarget {
  return { runId: context.runId, agentSessionId: context.agentSessionId };
}

// Per-invocation evidence stays outside the frozen definition, including legacy snapshots.
interface FileWriteEvidence {
  parents: number;
  submitted: boolean;
  committed?: ToolObservation;
}
const fileWrites = new WeakMap<ToolContext, FileWriteEvidence>();
export function fileWriteEvidence(context: ToolContext) {
  return fileWrites.get(context);
}

function binding<T>(
  name: string,
  description: string,
  properties: Record<string, JsonValue>,
  required: string[],
  effects: 'read' | 'non_idempotent_write',
  resources: (input: T, cwd: string, target?: ExecutionTarget) => Promise<readonly string[]>,
  invoke: (input: T, context: ToolContext, resolved: readonly string[]) => Promise<ToolObservation>,
  timeoutMs = 10000,
): ToolBinding {
  const handler: ToolHandler = {
    resolveResources: (input, cwd, target) => resources(input as T, cwd, target),
    async invoke(input, context) {
      const evidence: FileWriteEvidence = { parents: 0, submitted: false };
      const singleFile = name === 'write_file' || name === 'edit_file';
      if (singleFile) fileWrites.set(context, evidence);
      try {
        context.signal.throwIfAborted();
        const resolved = await resources(input as T, context.workingDirectory, targetFor(context));
        if (JSON.stringify(resolved) !== JSON.stringify(context.resources))
          return failure('APPROVAL_SCOPE_CHANGED', 'Resolved tool resources have changed');
        context.signal.throwIfAborted();
        return await invoke(input as T, context, resolved);
      } catch (error) {
        if (evidence.committed) return evidence.committed;
        if (context.signal.aborted) {
          if (singleFile && !evidence.submitted)
            return {
              effect: evidence.parents ? 'applied' : 'none',
              outcome: {
                status: 'cancelled',
                data: { targetChanged: false, createdParents: evidence.parents },
                error: {
                  code: 'CANCELLED',
                  retryable: false,
                  message:
                    'Cancelled before file commit. Target unchanged.' +
                    (evidence.parents ? ' Created parent directories: ' + evidence.parents + '.' : ''),
                },
              },
            };
          throw error;
        }
        return error instanceof RuntimeError
          ? failure(error.code, error.message)
          : failure('LOCAL_IO_ERROR', 'Local operation failed');
      }
    },
  };
  return {
    definition: {
      name,
      version: '1',
      description,
      source: { kind: 'builtin' },
      effects,
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: effects === 'read' ? 'parallel' : 'serial_per_run',
      timeoutMs,
    },
    handler,
  };
}

function writeProcessBinding(
  binding: ToolBinding,
  reconcile: NonNullable<ToolHandler['reconcile']>,
): ToolBinding {
  return {
    definition: { ...binding.definition, version: '2', supportsReconcile: true },
    handler: { ...binding.handler, reconcile },
  };
}

function readonlyPathCandidates(command: string, args: readonly string[]): string[] {
  const candidates: string[] = [];
  for (const arg of args) {
    if (arg.includes('\0') || arg.includes('\r') || arg.includes('\n')) {
      throw new RuntimeError('READONLY_COMMAND_DENIED', 'Arguments contain disallowed control characters');
    }
    const lower = arg.toLowerCase();
    const flagName = lower.includes('=') ? lower.slice(0, lower.indexOf('=')) : lower;
    if (
      flagName === '--output' ||
      flagName === '--exec' ||
      flagName === '--exec-path' ||
      flagName === '--in-place' ||
      flagName === '--pre' ||
      flagName === '--pre-glob' ||
      flagName === '--hostname-bin' ||
      flagName === '--write' ||
      flagName === '--delete' ||
      flagName === '--remove' ||
      flagName === '--edit' ||
      flagName === '--force' ||
      flagName === '--interactive' ||
      flagName === '--open-files-in-pager' ||
      flagName === '--pager'
    ) {
      throw new RuntimeError('READONLY_COMMAND_DENIED', `Flag "${arg}" is not allowed in read-only mode`);
    }
    const skipShortFlagScan = command === 'objdump' && arg.startsWith('-M');
    if (!skipShortFlagScan) {
      if (/^-[a-zA-Z]+$/.test(arg)) {
        const letters = arg.slice(1);
        if (letters.includes('o')) {
          throw new RuntimeError('READONLY_COMMAND_DENIED', `Flag "${arg}" is not allowed in read-only mode`);
        }
      } else if (/^-o/i.test(arg)) {
        throw new RuntimeError('READONLY_COMMAND_DENIED', `Flag "${arg}" is not allowed in read-only mode`);
      }
    }

    if (
      command === 'tail' &&
      (flagName === '-f' || flagName === '-F' || flagName === '--follow' || flagName === '--pid')
    ) {
      throw new RuntimeError('READONLY_COMMAND_DENIED', `Flag "${arg}" is not allowed for tail`);
    }

    const pathCandidate = arg.startsWith('--') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
    const isFlagToken = arg.startsWith('-') && !(arg.startsWith('--') && arg.includes('='));
    const isFindstrSwitch = command === 'findstr' && /^\/[A-Za-z](?::.*)?$/.test(arg);
    if (!isFlagToken && !isFindstrSwitch && pathCandidate) candidates.push(pathCandidate);
  }

  if (command === 'git') validateReadonlyGitArgs(args);
  return candidates;
}

function validateReadonlyGitArgs(args: readonly string[]): void {
  let subcommandIndex = -1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (arg.startsWith('-')) {
      if (!gitSafePreFlags.has(arg)) {
        throw new RuntimeError(
          'READONLY_COMMAND_DENIED',
          `Git global option "${arg}" is not allowed in read-only mode`,
        );
      }
      continue;
    }
    subcommandIndex = i;
    break;
  }

  if (subcommandIndex < 0) {
    throw new RuntimeError(
      'READONLY_COMMAND_DENIED',
      'git requires an explicit read-only subcommand (status, log, diff, show, branch, rev-parse, ls-files, ls-tree, describe, tag)',
    );
  }

  const subcommand = args[subcommandIndex]!;
  if (!readonlyGitSubcommands.has(subcommand)) {
    throw new RuntimeError(
      'READONLY_COMMAND_DENIED',
      `git subcommand "${subcommand}" is not allowed in read-only mode`,
    );
  }

  const subArgs = args.slice(subcommandIndex + 1);
  for (const arg of subArgs) {
    if (arg === '--') break;
    const lower = arg.toLowerCase();
    const flagName = lower.includes('=') ? lower.slice(0, lower.indexOf('=')) : lower;
    if (
      flagName === '-c' ||
      flagName === '--ext-diff' ||
      flagName === '--upload-pack' ||
      flagName === '--receive-pack' ||
      flagName === '--exec' ||
      flagName === '--output' ||
      flagName === '-o' ||
      flagName === '--git-dir' ||
      flagName === '--work-tree'
    ) {
      throw new RuntimeError(
        'READONLY_COMMAND_DENIED',
        `git ${subcommand} option "${arg}" is not allowed in read-only mode`,
      );
    }
    if (subcommand === 'branch') {
      if (
        [
          '-d',
          '-D',
          '--delete',
          '-m',
          '-M',
          '--move',
          '-c',
          '-C',
          '--copy',
          '-u',
          '--set-upstream-to',
          '--unset-upstream',
          '--edit-description',
          '--create-reflog',
          '-f',
          '--force',
        ].includes(flagName) ||
        (/^-[a-zA-Z]+$/.test(arg) && /[dDmMcCuf]/.test(arg.slice(1)))
      ) {
        throw new RuntimeError(
          'READONLY_COMMAND_DENIED',
          `git branch mutating option "${arg}" is not allowed in read-only mode`,
        );
      }
    }
    if (subcommand === 'tag') {
      if (
        [
          '-a',
          '--annotate',
          '-s',
          '--sign',
          '-u',
          '--local-user',
          '-f',
          '--force',
          '-d',
          '--delete',
          '-m',
          '--message',
          '-F',
          '--file',
          '--edit',
          '--create-reflog',
          '--cleanup',
        ].includes(flagName) ||
        (/^-[a-zA-Z]+$/.test(arg) && /[asufdmF]/.test(arg.slice(1)))
      ) {
        throw new RuntimeError(
          'READONLY_COMMAND_DENIED',
          `git tag mutating option "${arg}" is not allowed in read-only mode`,
        );
      }
    }
  }
}

async function ensureSafeDirectories(
  target: string,
  signal: AbortSignal,
  evidence?: FileWriteEvidence,
): Promise<void> {
  signal.throwIfAborted();
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) {
    const parent = path.dirname(target);
    if (parent === target) throw invalidPath();
    await ensureSafeDirectories(parent, signal, evidence);
    signal.throwIfAborted();
    try {
      await mkdir(target);
      if (evidence) evidence.parents++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (!(await lstat(target)).isDirectory() || path.relative(target, await realpath(target)))
    throw invalidPath();
}

function safePathSyntax(value: string): boolean {
  if (value.includes('\0')) return false;
  if (process.platform !== 'win32') return true;
  return value
    .replace(/^[a-z]:[\\/]/i, '')
    .split(/[\\/]/)
    .every(
      (part) =>
        !/[:<>"|?*]/.test(part) &&
        (!/[. ]$/.test(part) || part === '.' || part === '..') &&
        !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
    );
}

function unprotectedPath(target: string, git = false): boolean {
  return target
    .split(/[\\/]/)
    .every((part) => !/^(\.saturn|\.env)$/i.test(part) && (git || !/^\.git$/i.test(part)));
}

function invalidPath(message = 'Path is unavailable or outside the permitted workspace') {
  return new RuntimeError('WORKSPACE_PATH_INVALID', message);
}

async function listDirectory(directory: string, signal: AbortSignal) {
  const entries: { name: string; type: 'directory' | 'file' | 'symlink' | 'other' }[] = [];
  let scanned = 0;
  let bytes = 0;
  let truncated = false;
  for await (const entry of await opendir(directory)) {
    signal.throwIfAborted();
    if (++scanned > maxEntries) {
      truncated = true;
      break;
    }
    if (!unprotectedPath(entry.name)) continue;
    const type = entry.isDirectory()
      ? 'directory'
      : entry.isFile()
        ? 'file'
        : entry.isSymbolicLink()
          ? 'symlink'
          : 'other';
    const item = { name: entry.name, type } as const;
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (entries.length >= maxListedEntries || bytes > maxListBytes) {
      truncated = true;
      break;
    }
    entries.push(item);
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines = entries.map((entry) => JSON.stringify(entry));
  if (truncated) lines.push('Listing truncated');
  return success(lines.join('\n') || 'Directory is empty', 'none', { entries, truncated });
}

const snapshotKey = (file: string) => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function fileRevision(info?: Stats): string | undefined {
  return info && [info.dev, info.ino, info.size, info.mtimeMs, info.nlink].join(':');
}

function formatFileSnapshot(info: Stats, sha256?: string): string {
  const statRevision = fileRevision(info)!;
  return sha256 ? `${statRevision}:${sha256}` : statRevision;
}

function parseFileSnapshot(recorded: string): { readonly stat: string; readonly sha256?: string } {
  const parts = recorded.split(':');
  if (parts.length === 6 && /^[0-9a-f]{64}$/.test(parts[5]!)) {
    return { stat: parts.slice(0, 5).join(':'), sha256: parts[5]! };
  }
  return { stat: recorded };
}

async function existingFileInfo(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function staleFile() {
  return new RuntimeError(
    'FILE_VERSION_CONFLICT',
    'File changed since it was last read or written. Call read_file again before editing or overwriting it.',
  );
}

function requireFileSnapshot(
  context: ToolContext,
  file: string,
  current?: Stats,
): { readonly stat: string; readonly sha256?: string } {
  const recorded = context.fileSnapshots?.get(snapshotKey(file));
  if (recorded === undefined) {
    if (!current) throw invalidPath();
    throw new RuntimeError(
      'FILE_READ_REQUIRED',
      'Call read_file on this file before editing or overwriting it in this Run.',
    );
  }
  const parsed = parseFileSnapshot(recorded);
  if (parsed.stat !== fileRevision(current)) throw staleFile();
  return parsed;
}

async function recordReplacement(
  context: ToolContext,
  file: string,
  prepared: Stats,
  expectedSha256?: string,
) {
  const snapshots = context.fileSnapshots;
  if (!snapshots) return;
  const canonical = await realpath(file).catch(() => file);
  const key = snapshotKey(canonical);
  // A rename or link can change ctime (and virtual/FUSE/DrvFs mounts may alter
  // inode or mtime slightly). Verify identity before refreshing the snapshot.
  const current = await lstat(canonical).catch(() => undefined);
  if (!current || !current.isFile() || current.nlink !== 1) {
    snapshots.delete(key);
    return;
  }
  if (
    current.dev === prepared.dev &&
    current.ino === prepared.ino &&
    current.size === prepared.size &&
    current.mtimeMs === prepared.mtimeMs
  ) {
    snapshots.set(key, formatFileSnapshot(current, expectedSha256));
    return;
  }
  if (expectedSha256 !== undefined && current.size === prepared.size) {
    const verified = await readBytes(canonical, 0, maxFileBytes).catch(() => undefined);
    if (verified && !verified.more && sha256Hex(verified.bytes) === expectedSha256) {
      snapshots.set(key, formatFileSnapshot(verified.info, expectedSha256));
      return;
    }
  }
  snapshots.delete(key);
}

async function readBytes(file: string, offset: number, limit: number, verifyRevision = false) {
  const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw invalidPath();
    const buffer = await readFileWindow(handle, offset, limit + 1);
    if (verifyRevision && fileRevision(await handle.stat()) !== fileRevision(info)) throw staleFile();
    return {
      bytes: buffer.subarray(0, limit),
      more: buffer.length > limit,
      mode: info.mode,
      info,
      next: buffer[limit],
    };
  } finally {
    await handle.close();
  }
}

async function readBytePage(
  file: string,
  offset: number,
  versioned: boolean,
  pageBytes = maxReadBytes,
  record?: (info: Stats, sha256?: string) => void,
) {
  const snapshot = versioned ? await readBytes(file, 0, maxFileBytes) : undefined;
  const revision = snapshot && !snapshot.more ? sha256Hex(snapshot.bytes) : undefined;
  const { bytes, more, next, info } =
    revision && snapshot
      ? {
          bytes: snapshot.bytes.subarray(offset, offset + pageBytes),
          more: snapshot.bytes.length > offset + pageBytes,
          next: snapshot.bytes[offset + pageBytes],
          info: snapshot.info,
        }
      : await readBytes(file, offset, pageBytes, record !== undefined);
  let end = bytes.length;
  if (more && (next! & 0xc0) === 0x80) {
    // The extra byte identifies whether the next page would start inside a character.
    do end--;
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80);
  }
  if (bytes.includes(0)) throw binaryFile();
  const body = decoder.decode(bytes.subarray(0, end));
  const snapshotSha256 =
    revision ??
    (record !== undefined && offset === 0 && !more && info.size <= maxFileBytes
      ? sha256Hex(bytes)
      : undefined);
  record?.(info, snapshotSha256);
  return success(revision ? 'SHA-256: ' + revision + '\n' + body : body, 'none', {
    ...(revision ? { sha256: revision } : {}),
    truncated: more,
    ...(more ? { next_byte_offset: offset + end } : {}),
  });
}

function binaryFile() {
  return new RuntimeError('BINARY_FILE', 'File contains binary data or invalid UTF-8');
}

async function scanLinePage(chunks: AsyncIterable<Buffer>, offset: number, limit: number) {
  const validator = new TextDecoder('utf-8', { fatal: true });
  const line = Buffer.alloc(maxReadPageBytes + 1);
  const rows: string[] = [];
  let totalLines = 0;
  let pageBytes = 0;
  let lineBytes = 0;
  let lineStart = 0;
  let position = 0;
  let pageFull = false;
  let nextByteOffset: number | undefined;

  const validate = (bytes: Buffer, stream: boolean) => {
    if (bytes.includes(0)) throw binaryFile();
    try {
      validator.decode(bytes, { stream });
    } catch {
      throw binaryFile();
    }
  };
  const endLine = (terminated: boolean) => {
    const number = ++totalLines;
    if (number >= offset && rows.length < limit && !pageFull) {
      const prefix = number + ': ';
      const prefixBytes = prefix.length + (rows.length ? 1 : 0);
      const room = maxReadPageBytes - pageBytes - prefixBytes;
      const length =
        terminated && lineBytes <= line.length && line[lineBytes - 1] === 13 ? lineBytes - 1 : lineBytes;
      if (length <= room) {
        rows.push(prefix + decoder.decode(line.subarray(0, length)));
        pageBytes += prefixBytes + length;
      } else {
        pageFull = true;
        if (!rows.length) {
          // Keep a UTF-8 prefix and expose the byte position for continuing this same line.
          const partial = new TextDecoder('utf-8', { ignoreBOM: true }).decode(line.subarray(0, room), {
            stream: true,
          });
          rows.push(prefix + partial);
          nextByteOffset = lineStart + Buffer.byteLength(partial);
        }
      }
    }
    lineBytes = 0;
  };

  for await (const bytes of chunks) {
    const bytesRead = bytes.length;
    validate(bytes, true);
    let start = 0;
    while (start < bytesRead) {
      const newline = bytes.indexOf(10, start);
      const end = newline === -1 ? bytesRead : newline;
      if (totalLines + 1 >= offset && rows.length < limit && !pageFull && lineBytes < line.length)
        bytes.copy(line, lineBytes, start, Math.min(end, start + line.length - lineBytes));
      lineBytes += end - start;
      if (newline === -1) break;
      endLine(true);
      start = end + 1;
      lineStart = position + start;
    }
    position += bytesRead;
  }
  validate(Buffer.alloc(0), false);
  if (lineBytes) endLine(false);
  const last = rows.length ? offset + rows.length - 1 : null;
  const hasMore = nextByteOffset !== undefined || (last !== null && last < totalLines);
  return {
    text: rows.join('\n'),
    data: {
      totalLines,
      startLine: rows.length ? offset : null,
      endLine: last,
      truncated: hasMore,
      hasMore,
      ...(nextByteOffset === undefined ? {} : { next_byte_offset: nextByteOffset }),
    },
  };
}

async function readLinePage(
  file: string,
  offset: number,
  limit: number,
  versioned: boolean,
  signal: AbortSignal,
  record?: (info: Stats, sha256?: string) => void,
) {
  const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw invalidPath();
    const hash =
      (versioned || record !== undefined) && info.size <= maxFileBytes ? createHash('sha256') : undefined;
    async function* chunks() {
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      for (;;) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) return;
        position += bytesRead;
        const bytes = buffer.subarray(0, bytesRead);
        hash?.update(bytes);
        yield bytes;
      }
    }
    const page = await scanLinePage(chunks(), offset, limit);
    const digest = hash?.digest('hex');
    if (record) {
      if (fileRevision(await handle.stat()) !== fileRevision(info)) throw staleFile();
      signal.throwIfAborted();
      record(info, digest);
    }
    const revision = versioned ? digest : undefined;
    return success((revision ? 'SHA-256: ' + revision + '\n' : '') + page.text, 'none', {
      ...page.data,
      ...(revision ? { sha256: revision } : {}),
    });
  } finally {
    await handle.close();
  }
}

async function search(
  root: string,
  directory: string,
  query: string,
  signal: AbortSignal,
  resolve: (cwd: string, supplied: string, kind: 'file' | 'directory') => Promise<string>,
) {
  const pending = [directory];
  const matches: string[] = [];
  let entries = 0;
  let scanned = 0;
  let outputBytes = 0;
  let skipped = 0;
  let truncated = false;
  scan: while (pending.length) {
    signal.throwIfAborted();
    for await (const entry of await opendir(pending.pop()!)) {
      signal.throwIfAborted();
      if (++entries > maxEntries) {
        truncated = true;
        break scan;
      }
      const candidate = path.join(entry.parentPath, entry.name);
      const relative = relativePathWithin(root, candidate);
      if (relative === undefined || !unprotectedPath(relative)) continue;
      if (entry.isDirectory()) {
        const checked = await resolve(root, candidate, 'directory').catch(() => undefined);
        if (checked === candidate) pending.push(checked);
      }
      if (!entry.isFile()) continue;
      let text: string;
      try {
        const file = await resolve(root, candidate, 'file');
        if (file !== candidate) continue;
        const { bytes, more } = await readBytes(file, 0, maxFileBytes);
        scanned += bytes.length;
        if (scanned > maxScannedBytes) {
          truncated = true;
          break scan;
        }
        if (more) {
          skipped++;
          continue;
        }
        text = decoder.decode(bytes);
      } catch {
        skipped++;
        continue;
      }
      for (const [line, value] of text.split(/\r?\n/).entries()) {
        const match = value.indexOf(query);
        if (match < 0) continue;
        const result = JSON.stringify({
          path: relative,
          line: line + 1,
          text: value.slice(Math.max(0, match - 40), match + 256),
        });
        outputBytes += Buffer.byteLength(result) + 1;
        if (matches.length >= maxMatches || outputBytes > maxSearchBytes) {
          truncated = true;
          break scan;
        }
        matches.push(result);
      }
    }
  }
  return success(matches.join('\n') || 'No matching lines', 'none', {
    matches: matches.length,
    skipped,
    truncated,
  });
}

async function readContainerBytePage(
  backend: ExecutionBackend,
  containerPath: string,
  offset: number,
  pageBytes: number,
  signal: AbortSignal,
  target: ExecutionTarget,
): Promise<ToolObservation> {
  if (!backend.readContainerFile) {
    throw new RuntimeError('SANDBOX_UNAVAILABLE', 'Container file reading is unavailable');
  }
  const { bytes, more } = await backend.readContainerFile(containerPath, offset, pageBytes, signal, target);
  if (bytes.includes(0)) throw binaryFile();
  // Streaming decode withholds only an incomplete trailing sequence. Keep byte offsets exact, including BOM.
  let body: string;
  try {
    body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: more });
  } catch {
    throw binaryFile();
  }
  const end = Buffer.byteLength(body);
  if (more && !end) throw binaryFile();
  return success(body, 'none', {
    truncated: more,
    ...(more ? { next_byte_offset: offset + end } : {}),
  });
}

async function readContainerLinePage(
  backend: ExecutionBackend,
  containerPath: string,
  offset: number,
  limit: number,
  signal: AbortSignal,
  target: ExecutionTarget,
): Promise<ToolObservation> {
  const read = backend.readContainerFile?.bind(backend);
  if (!read) throw new RuntimeError('SANDBOX_UNAVAILABLE', 'Container file reading is unavailable');
  async function* chunks() {
    let position = 0;
    for (;;) {
      signal.throwIfAborted();
      const { bytes, more } = await read!(containerPath, position, maxReadPageBytes * 8, signal, target);
      if (bytes.length) yield bytes;
      if (!more) return;
      if (!bytes.length) throw new RuntimeError('LOCAL_IO_ERROR', 'Container read returned no data');
      position += bytes.length;
    }
  }
  const page = await scanLinePage(chunks(), offset, limit);
  return success(page.text, 'none', page.data);
}

function processScope(context: ToolContext): ProcessScope {
  return { workspaceId: context.workspaceId, runId: context.runId, agentId: context.agentId };
}

function processStartEffect(value: ProcessSnapshot): ToolObservation['effect'] {
  if (value.status === 'unknown' && incompleteProcessResult(value)) return 'applied';
  if (value.status === 'unknown' || value.status === 'starting') return 'unknown';
  return value.startError ? 'none' : 'applied';
}

function incompleteProcessResult(value: ProcessSnapshot): boolean {
  return Boolean(
    value.exitedBeforeStop &&
      value.outputComplete === false &&
      (value.stopReason === undefined || value.stopReason === 'supervisor-shutdown'),
  );
}

function reconcileProcessStart(
  value: ProcessSnapshot,
  key: string,
  actionable = false,
  observation?: ToolObservation,
): ReconciliationDecision {
  const effect = processStartEffect(value);
  if (effect === 'unknown')
    throw new RuntimeError(
      'PROCESS_OUTCOME_UNKNOWN',
      'Supervisor identity could not be verified; process will not be restarted',
    );
  return {
    kind: 'completed',
    evidenceRef: `process:${value.processId}`,
    result: {
      toolCallId: key.split(':').at(-1)! as ToolCallId,
      ...(observation ?? processObservation(value, effect, actionable)),
    },
  };
}

function processObservation(
  value: ProcessSnapshot,
  effect: ToolObservation['effect'],
  actionable = false,
): ToolObservation {
  if (value.startError)
    return {
      outcome: {
        status: 'error',
        error: { code: 'PROCESS_START_FAILED', message: value.startError, retryable: false },
        data: processData(value),
      },
      effect,
    };
  if (incompleteProcessResult(value))
    return {
      outcome: {
        status: 'error',
        error: {
          code: 'PROCESS_OUTPUT_INCOMPLETE',
          message: 'Command exited, but the process supervisor could not finish collecting its output',
          retryable: false,
        },
        data: processData(value),
      },
      effect,
    };
  const status = `Process ${value.processId}: ${value.status}`;
  const details = actionable
    ? [
        value.exitCode === null ? '' : `exit code ${value.exitCode}`,
        value.signal ? `signal ${value.signal}` : '',
        value.stopReason ? `stop reason: ${value.stopReason}` : '',
      ]
        .filter(Boolean)
        .join(', ')
    : '';
  const spillPath = value.capturedOutput?.spillPath;
  const truncation =
    actionable && value.truncated
      ? spillPath
        ? `\nOutput truncated. Use read_file at ${spillPath} for the bounded spill output.`
        : '\nOutput truncated.'
      : '';
  const continuation =
    actionable && (value.status === 'running' || value.truncated)
      ? `\nRead more with read_process (process_id=${value.processId}, stdout_offset=${value.nextStdoutOffset}, stderr_offset=${value.nextStderrOffset}).`
      : '';
  return {
    outcome: {
      status: 'success',
      content: [
        {
          type: 'text',
          text: `${status}${details ? ` (${details})` : ''}\nstdout:\n${value.stdout}\nstderr:\n${value.stderr}${truncation}${continuation}`,
        },
      ],
      data: processData(value),
    },
    effect,
  };
}

function managedShellObservation(value: ProcessSnapshot): ToolObservation {
  const effect = processStartEffect(value);
  if (
    value.status !== 'exited' ||
    value.startError ||
    !value.capturedOutput ||
    incompleteProcessResult(value)
  )
    return processObservation(value, effect, true);

  const { stdout, stderr, ...capture } = value.capturedOutput;
  const data = {
    ...processData(value),
    ...capture,
    exitCode: value.exitCode,
    terminationConfirmed: value.terminationConfirmed,
  };
  const error = capture.spillLimitExceeded
    ? { code: 'PROCESS_OUTPUT_LIMIT_EXCEEDED', message: 'Process output spill limit exceeded' }
    : value.stopReason === 'deadline'
      ? { code: 'TIMEOUT', message: 'Process timed out and was terminated' }
      : capture.spillError
        ? { code: 'PROCESS_OUTPUT_SPILL_FAILED', message: capture.spillError }
        : undefined;
  if (error)
    return {
      effect,
      outcome: { status: 'error', error: { ...error, retryable: false }, data: { ...data, stdout, stderr } },
    };
  const spill = capture.spillPath
    ? `\nOutput truncated (${capture.totalBytes} bytes, ${capture.totalLines} lines). Use read_file at ${capture.spillPath} for the bounded spill output.`
    : '';
  return success(
    `Process exit: ${value.exitCode ?? value.signal}${spill}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    'applied',
    data,
  );
}

function processData(value: ProcessSnapshot) {
  return {
    process_id: value.processId,
    scope: { ...value.scope },
    status: value.status,
    ...(value.pid === undefined ? {} : { pid: value.pid }),
    exit_code: value.exitCode,
    signal: value.signal,
    termination_confirmed: value.terminationConfirmed,
    stdout: value.stdout,
    stderr: value.stderr,
    stdout_offset: value.stdoutOffset,
    stderr_offset: value.stderrOffset,
    next_stdout_offset: value.nextStdoutOffset,
    next_stderr_offset: value.nextStderrOffset,
    truncated: value.truncated,
    deadline_at: value.deadlineAt,
    ...(value.stopReason ? { stop_reason: value.stopReason } : {}),
    ...(value.startError ? { start_error: value.startError } : {}),
    ...(value.outputComplete === undefined ? {} : { output_complete: value.outputComplete }),
    ...(value.exitedBeforeStop === undefined ? {} : { exited_before_stop: value.exitedBeforeStop }),
    ...(value.capturedOutput?.spillPath ? { spill_path: value.capturedOutput.spillPath } : {}),
  };
}

function success(text: string, effect: 'none' | 'applied', data?: JsonValue): ToolObservation {
  return {
    outcome: {
      status: 'success',
      content: [{ type: 'text', text }],
      ...(data === undefined ? {} : { data }),
    },
    effect,
  };
}

function failure(code: string, message: string): ToolObservation {
  return { outcome: { status: 'error', error: { code, message, retryable: false } }, effect: 'none' };
}
