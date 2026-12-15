import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import type {
  AgentSessionId,
  RunId,
  SandboxBackendKind,
  SandboxLaunchConfig,
  SandboxNetworkMode,
  SandboxReadonlyMount,
  SandboxResourceLimits,
  ToolObservation,
} from '@saturn-universe/core';
import {
  egressDestinations,
  EGRESS_PROXY_HOST,
  EGRESS_PROXY_PORT,
  EGRESS_PROXY_PROGRAM,
  isContainerHostname,
} from './container-egress.js';
import { terminateProcessTree } from './execution-backend.js';
import { relativePathWithin } from './path-containment.js';
import type { ExecCommandInput, ExecutionBackend, ExecutionTarget } from './execution-backend.js';
import type { ProcessStartInput } from './process-manager.js';

export type ContainerBackendKind = Exclude<SandboxBackendKind, 'host' | 'native' | 'auto'>;

export interface ContainerStartSpec extends SandboxLaunchConfig {
  readonly backend: ContainerBackendKind;
  readonly name: string;
  readonly image: string;
  readonly workDirHost: string;
  readonly workDirContainer: string;
  readonly workDirReadOnly?: boolean;
  readonly network: SandboxNetworkMode;
  readonly networkName?: string;
  readonly capAdd?: readonly string[];
  readonly kvm?: boolean;
  readonly tmpfsSizeMb?: number;
  readonly resources?: SandboxResourceLimits;
  readonly user?: string;
  readonly workspaceHash: string;
  readonly runId: string;
  readonly memberId: string;
  readonly extraLabels?: Readonly<Record<string, string>>;
}

export interface EgressProxyStartSpec {
  readonly approvedNetwork?: string;
  readonly name: string;
  readonly image: string;
  readonly networkName: string;
  readonly allowedDestinations: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface ContainerExecStreamOptions {
  readonly containerId: string;
  readonly command: readonly string[];
  readonly workdir: string;
  readonly stdin?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onStdout: (chunk: Buffer) => Promise<void> | void;
  readonly onStderr: (chunk: Buffer) => Promise<void> | void;
  readonly shouldStop?: () => boolean;
}

export interface ContainerExecStreamResult {
  readonly launched: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut?: boolean;
  readonly cancelled?: boolean;
  readonly disconnected?: boolean;
  readonly terminationConfirmed?: boolean;
  confirmTermination?(): Promise<boolean>;
  readonly startError?: string;
}

export interface ContainerCaptureResult {
  readonly exitCode: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly truncated: boolean;
}

export interface ManagedContainerInfo {
  readonly id: string;
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface ManagedNetworkInfo {
  readonly id: string;
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface TargetSeedMount {
  readonly hostPath: string;
  readonly containerPath: string;
}

export interface TargetContainerStartSpec {
  readonly backend: ContainerBackendKind;
  readonly name: string;
  readonly image: string;
  readonly workDirHost: string;
  readonly workDirContainer: string;
  readonly networkName: string;
  readonly networkAlias: string;
  readonly command: string;
  readonly capAdd?: readonly string[];
  readonly allowedCapabilities?: readonly string[];
  readonly seedMounts?: readonly TargetSeedMount[];
  readonly tmpfsSizeMb?: number;
  readonly resources?: SandboxResourceLimits;
  readonly user?: string;
  readonly workspaceHash: string;
  readonly runId: string;
  readonly targetName: string;
  readonly extraLabels?: Readonly<Record<string, string>>;
}

export interface ContainerInspectState {
  readonly exists: boolean;
  readonly running: boolean;
  readonly status?: string;
  readonly exitCode?: number;
  readonly error?: string;
}

export interface ContainerLogsResult {
  readonly logs: string;
  readonly truncated: boolean;
}

export interface ContainerRunner {
  checkRuntime(backend: ContainerBackendKind): Promise<{ readonly ok: boolean; readonly reason?: string }>;
  hasImage(image: string): Promise<boolean>;
  checkGpu?(image: string, device: number, signal?: AbortSignal): Promise<{ ok: boolean; reason?: string }>;
  listManagedContainers(labels: Readonly<Record<string, string>>): Promise<readonly ManagedContainerInfo[]>;
  startContainer(spec: ContainerStartSpec): Promise<{ readonly containerId: string }>;
  execInContainer(options: ContainerExecStreamOptions): Promise<ContainerExecStreamResult>;
  execCaptureBuffer(
    containerId: string,
    command: readonly string[],
    options?: {
      readonly workdir?: string;
      readonly maxBytes?: number;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<ContainerCaptureResult>;
  spawnExec(
    containerId: string,
    command: readonly string[],
    workdir: string,
    signal: AbortSignal,
  ): ChildProcess;
  removeContainer(containerId: string): Promise<void>;
  buildExecProcessInput(
    containerId: string,
    workdir: string,
    input: ProcessStartInput,
    executionKey?: string,
  ): ProcessStartInput;
  createInternalNetwork?(
    name: string,
    labels: Readonly<Record<string, string>>,
    options?: { readonly isolated?: boolean },
  ): Promise<void>;
  startEgressProxy?(spec: EgressProxyStartSpec): Promise<{ readonly containerId: string }>;
  connectNetwork?(networkName: string, containerId: string, aliases?: readonly string[]): Promise<void>;
  disconnectNetwork?(networkName: string, containerId: string): Promise<void>;
  removeNetwork?(networkName: string): Promise<void>;
  listManagedNetworks?(labels: Readonly<Record<string, string>>): Promise<readonly ManagedNetworkInfo[]>;
  startTargetContainer?(spec: TargetContainerStartSpec): Promise<{ readonly containerId: string }>;
  inspectContainerState?(containerId: string): Promise<ContainerInspectState>;
  getContainerLogs?(
    containerId: string,
    options?: { readonly tailLines?: number; readonly maxBytes?: number },
  ): Promise<ContainerLogsResult>;
}

export interface ContainerSandboxSession {
  readonly runId: RunId;
  readonly agentSessionId: AgentSessionId;
  readonly memberId: string;
  readonly containerId: string;
  readonly hostWorkDir: string;
  readonly containerWorkDir: string;
  readonly readonly: boolean;
  readonly readonlyMounts: readonly SandboxReadonlyMount[];
  readonly backend: ContainerBackendKind;
  readonly image: string;
  readonly network: SandboxNetworkMode;
}

export interface ContainerSandboxBackendOptions {
  readonly runner: ContainerRunner;
  readonly hostFallback: ExecutionBackend;
  readonly resolveSession: (target?: ExecutionTarget) => ContainerSandboxSession | undefined;
  readonly failClosed?: boolean | ((target?: ExecutionTarget) => boolean);
  readonly resolveRecoveryContext?: (
    target?: ExecutionTarget,
  ) =>
    | Pick<ContainerSandboxSession, 'hostWorkDir' | 'containerWorkDir' | 'readonly' | 'readonlyMounts'>
    | undefined;
  readonly recoverSession?: (
    target?: ExecutionTarget,
    signal?: AbortSignal,
  ) => Promise<ContainerSandboxSession | undefined>;
  readonly onAfterCommand?: (session: ContainerSandboxSession) => Promise<string | void>;
}

const DOCKER_SOCK_PATTERN = /docker\.sock(?:$|[\\/])/i;

export const DEFAULT_ALLOWED_TARGET_CAPABILITIES = ['SYS_CHROOT'] as const;

const DENIED_TARGET_CAPABILITIES = new Set([
  'ALL',
  'SYS_ADMIN',
  'NET_ADMIN',
  'SYS_MODULE',
  'SYS_RAWIO',
  'SYS_BOOT',
  'MAC_ADMIN',
  'MAC_OVERRIDE',
  'BPF',
  'PERFMON',
  'DAC_OVERRIDE',
  'DAC_READ_SEARCH',
  'SETUID',
  'SETGID',
  'MKNOD',
  'NET_RAW',
  'SYS_PTRACE',
]);

const FORBIDDEN_TARGET_SEED_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/etc',
  '/bin',
  '/sbin',
  '/usr',
  '/lib',
  '/lib64',
  '/boot',
  '/run',
  '/var/run',
  '/workspace',
] as const;

export const CONTAINER_PROCESS_LAUNCH_SCRIPT = [
  'pidfile="$1"',
  'shift',
  'printf \'%s\\n\' "$$" > "$pidfile"',
  'if command -v setsid >/dev/null 2>&1 && ! kill -0 "-$$" 2>/dev/null; then',
  '  exec setsid "$@"',
  'fi',
  'exec "$@"',
].join('\n');

const containerGroupAlive = [
  'pgrp_alive() {',
  '  [ -n "$pgid" ] && [ "$pgid" -gt 1 ] 2>/dev/null || return 1',
  '  if [ -r /proc/self/stat ]; then',
  '    for stat in /proc/[0-9]*/stat; do',
  '      [ "$stat" != "/proc/$$/stat" ] && [ -r "$stat" ] || continue',
  '      IFS= read -r line 2>/dev/null < "$stat" || continue',
  '      fields=${line##*) }',
  '      set -- $fields',
  '      [ "$1" != Z ] && [ "$1" != X ] && [ "$3" = "$pgid" ] && return 0',
  '    done',
  '    return 1',
  '  fi',
  '  if [ "$pgid" != "$$" ] && kill -0 "-$pgid" 2>/dev/null; then return 0; fi',
  '  return 1',
  '}',
].join('\n');

const synchronousContainerCommand = [
  containerGroupAlive,
  'pidfile="$1"',
  'shift',
  'pgid="$$"',
  'if [ -e "$pidfile.stop" ]; then exit 125; fi',
  // Publish the PGID before the second stop check, so the stop marker also fences a late exec.
  'printf \'%s\\n\' "$pgid" > "$pidfile.tmp" && mv -f "$pidfile.tmp" "$pidfile" || exit 125',
  // A descendant may outlive the wrapper, so keep its PGID available for recovery.
  'trap \'if ! pgrp_alive; then rm -f "$pidfile"; fi\' EXIT',
  'if [ -e "$pidfile.stop" ]; then exit 125; fi',
  '"$@"',
].join('\n');

const synchronousContainerLaunch = [
  // Docker may already have given its command a separate process group.
  'if kill -0 "-$$" 2>/dev/null; then exec "$@"; fi',
  'exec setsid "$@"',
].join('\n');

export const CONTAINER_PROCESS_STOP_SCRIPT = [
  containerGroupAlive,
  'pidfile="$1"',
  'token="$2"',
  'mode="${3:-}"',
  'case "$mode" in sync|probe) : > "$pidfile.stop" || exit 1 ;; esac',
  'pgid=""',
  'if [ -e "$pidfile" ]; then',
  '  IFS= read -r pgid 2>/dev/null < "$pidfile" || pgid=""',
  'fi',
  'case "$pgid" in',
  '  \'\'|*[!0-9]*) pgid="" ;;',
  'esac',
  'is_pid_alive() {',
  '  p="$1"',
  '  [ -n "$p" ] && kill -0 "$p" 2>/dev/null || return 1',
  '  if [ -r "/proc/$p/stat" ]; then',
  '    st=$(cat "/proc/$p/stat" 2>/dev/null || true)',
  '    case "$st" in',
  "      *') Z '*|*') X '*) return 1 ;;",
  '    esac',
  '  fi',
  '  return 0',
  '}',
  'list_token_pids() {',
  '  [ -n "$token" ] || return 0',
  '  for envf in /proc/[0-9]*/environ; do',
  '    [ -r "$envf" ] || continue',
  '    p=${envf#/proc/}',
  '    p=${p%/environ}',
  '    [ "$p" = "$$" ] || [ "$p" = "1" ] && continue',
  '    if tr \'\\0\' \'\\n\' < "$envf" 2>/dev/null | grep -Fx "SATURN_PROCESS_TOKEN=$token" >/dev/null 2>&1; then',
  '      if is_pid_alive "$p"; then',
  '        printf \'%s\\n\' "$p"',
  '      fi',
  '    fi',
  '  done',
  '}',
  'alive() {',
  '  if pgrp_alive; then',
  '    return 0',
  '  fi',
  '  [ -n "$(list_token_pids)" ]',
  '}',
  'signal_all() {',
  '  sig="$1"',
  '  if [ -n "$pgid" ] && [ "$pgid" -gt 1 ] 2>/dev/null; then',
  '    kill "-$sig" "-$pgid" 2>/dev/null || true',
  '    kill "-$sig" "$pgid" 2>/dev/null || true',
  '  fi',
  '  for p in $(list_token_pids); do',
  '    kill "-$sig" "$p" 2>/dev/null || true',
  '  done',
  '}',
  'wait_for_exit() {',
  '  if ! sleep 0.05 2>/dev/null; then',
  '    sleep 1',
  '    return',
  '  fi',
  '  i=0',
  '  while [ "$i" -lt "$1" ] && alive; do',
  '    sleep 0.05',
  '    i=$((i + 1))',
  '  done',
  '}',
  'if [ "$mode" != probe ] && alive; then',
  '  signal_all TERM',
  '  wait_for_exit 9',
  '  if alive; then',
  '    signal_all KILL',
  '    wait_for_exit 19',
  '  fi',
  'fi',
  'if alive; then',
  '  exit 1',
  'fi',
  'rm -f "$pidfile" 2>/dev/null || true',
  'exit 0',
].join('\n');

function assertValidImageName(image: string): void {
  const trimmed = image.trim();
  if (!trimmed || /[\0\r\n\s]/.test(trimmed)) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', `Invalid sandbox image name: "${image}"`);
  }
}

function assertNoDockerSock(hostPath: string, containerPath: string): void {
  if (DOCKER_SOCK_PATTERN.test(hostPath) || DOCKER_SOCK_PATTERN.test(containerPath)) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Mounting docker.sock inside a sandbox is forbidden');
  }
}

const FORBIDDEN_HOST_MOUNT_PREFIXES = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/var/run',
  '/run',
  '/boot',
  '/root',
  '/workspace',
] as const;

export function normalizeReadonlyContainerPath(containerPath: string): string {
  if (!containerPath || /[\0\r\n\\]/.test(containerPath)) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid readonly mount container path');
  }
  if (containerPath.split('/').includes('..')) {
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      `Readonly mount containerPath cannot contain "..": "${containerPath}"`,
    );
  }
  const normalized = path.posix.normalize(containerPath);
  if (!normalized.startsWith('/readonly/') || normalized === '/readonly/' || normalized.includes('/../')) {
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      `Readonly mount containerPath must reside under /readonly/: "${containerPath}"`,
    );
  }
  return normalized;
}

export function validateReadonlyMount(mount: SandboxReadonlyMount): SandboxReadonlyMount {
  const hostRaw = typeof mount.hostPath === 'string' ? mount.hostPath.trim() : '';
  const containerRaw = typeof mount.containerPath === 'string' ? mount.containerPath.trim() : '';
  if (!hostRaw || /[\0\r\n]/.test(hostRaw)) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid readonly mount host path');
  }
  if (hostRaw.split(/[\\/]/).includes('..')) {
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      `Readonly mount hostPath cannot contain "..": "${mount.hostPath}"`,
    );
  }
  assertNoDockerSock(hostRaw, containerRaw);

  const normalizedPosixHost = path.posix.normalize(hostRaw.replaceAll('\\', '/'));
  const normalizedLower = normalizedPosixHost.replace(/\/+$/, '').toLowerCase() || '/';
  if (normalizedLower === '/' || /^[a-z]:$/.test(normalizedLower)) {
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      `Readonly mount cannot expose filesystem root: "${mount.hostPath}"`,
    );
  }
  for (const prefix of FORBIDDEN_HOST_MOUNT_PREFIXES) {
    if (normalizedLower === prefix || normalizedLower.startsWith(`${prefix}/`)) {
      throw new RuntimeError(
        'SANDBOX_CONFIG_INVALID',
        `Readonly mount cannot expose protected host path "${prefix}": "${mount.hostPath}"`,
      );
    }
  }
  const segments = normalizedLower.split('/').filter(Boolean);
  if (segments.some((part) => part === '.saturn' || part === '.env' || part.startsWith('.env.'))) {
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      `Readonly mount cannot expose protected host paths: "${mount.hostPath}"`,
    );
  }

  return {
    hostPath: mount.hostPath,
    containerPath: normalizeReadonlyContainerPath(containerRaw),
  };
}

export function validateTargetName(rawName?: string): string {
  const trimmed = (rawName ?? 'target').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(trimmed)) {
    throw new RuntimeError(
      'SANDBOX_TARGET_NAME_INVALID',
      `Invalid target name "${rawName ?? ''}": must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$`,
    );
  }
  return trimmed.toLowerCase();
}

export function validateTargetCapabilities(
  requested?: readonly string[],
  allowed: readonly string[] = DEFAULT_ALLOWED_TARGET_CAPABILITIES,
): readonly string[] {
  if (!requested || requested.length === 0) return [];
  const allowedSet = new Set(allowed.map((cap) => cap.trim().toUpperCase()));
  const validated: string[] = [];
  const seen = new Set<string>();
  for (const rawCap of requested) {
    const cap = rawCap.trim().toUpperCase();
    if (!/^[A-Z0-9_]+$/.test(cap)) {
      throw new RuntimeError('SANDBOX_TARGET_CAPABILITY_DENIED', `Invalid Linux capability: "${rawCap}"`);
    }
    if (DENIED_TARGET_CAPABILITIES.has(cap) || !allowedSet.has(cap)) {
      throw new RuntimeError(
        'SANDBOX_TARGET_CAPABILITY_DENIED',
        `Capability "${cap}" is not permitted for target containers (allowed: ${[...allowedSet].join(', ') || 'none'})`,
      );
    }
    if (!seen.has(cap)) {
      seen.add(cap);
      validated.push(cap);
    }
  }
  return validated;
}

export function validateTargetSeedFilePath(containerPath: string): string {
  if (
    typeof containerPath !== 'string' ||
    !containerPath ||
    /[\0\r\n\\]/.test(containerPath) ||
    !containerPath.startsWith('/')
  ) {
    throw new RuntimeError(
      'SANDBOX_TARGET_SEED_PATH_INVALID',
      `Seed file container path must be an absolute POSIX path: "${String(containerPath)}"`,
    );
  }
  const rawSegments = containerPath.split('/');
  if (rawSegments.includes('..')) {
    throw new RuntimeError(
      'SANDBOX_TARGET_SEED_PATH_INVALID',
      `Seed file container path cannot contain "..": "${containerPath}"`,
    );
  }
  if (containerPath.endsWith('/')) {
    throw new RuntimeError(
      'SANDBOX_TARGET_SEED_PATH_INVALID',
      `Seed file container path must point to a file, not a directory: "${containerPath}"`,
    );
  }
  const normalized = path.posix.normalize(containerPath);
  if (normalized === '/' || normalized.endsWith('/')) {
    throw new RuntimeError(
      'SANDBOX_TARGET_SEED_PATH_INVALID',
      `Seed file container path cannot target "/": "${containerPath}"`,
    );
  }
  assertNoDockerSock(normalized, normalized);
  for (const prefix of FORBIDDEN_TARGET_SEED_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      throw new RuntimeError(
        'SANDBOX_TARGET_SEED_PATH_INVALID',
        `Seed file container path cannot target protected directory "${prefix}": "${containerPath}"`,
      );
    }
  }
  return normalized;
}

export function buildTargetDockerRunArgs(spec: TargetContainerStartSpec): string[] {
  assertValidImageName(spec.image);
  if (!spec.workDirHost || spec.workDirHost.includes('\0')) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid target host work directory');
  }
  const workDirContainer = path.posix.normalize(spec.workDirContainer || '/workspace');
  if (!workDirContainer.startsWith('/') || workDirContainer.includes('\0')) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid target container work directory');
  }
  assertNoDockerSock(spec.workDirHost, workDirContainer);

  const networkName = spec.networkName?.trim();
  if (
    !networkName ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(networkName) ||
    networkName === 'host' ||
    networkName === 'bridge' ||
    networkName === 'none'
  ) {
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      `Target container requires an isolated internal network name, got: "${spec.networkName}"`,
    );
  }
  const alias = validateTargetName(spec.networkAlias);
  const targetName = validateTargetName(spec.targetName);
  if (typeof spec.command !== 'string' || !spec.command.trim() || spec.command.includes('\0')) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid target container startup command');
  }

  const validatedCaps = validateTargetCapabilities(
    spec.capAdd,
    spec.allowedCapabilities ?? DEFAULT_ALLOWED_TARGET_CAPABILITIES,
  );

  const args: string[] = ['run', '-d', '--init', '--name', spec.name];
  if (spec.backend === 'gvisor') args.push('--runtime=runsc');
  else if (spec.backend === 'sysbox') args.push('--runtime=sysbox-runc');

  args.push('--cap-drop=ALL', '--security-opt=no-new-privileges');
  for (const cap of validatedCaps) {
    args.push(`--cap-add=${cap}`);
  }
  if (spec.backend !== 'sysbox') {
    if (validatedCaps.length > 0) {
      // Run as uid 0:0 when allowlisted capabilities are granted so non-root image defaults keep CapEff.
      args.push('--user', '0:0');
    } else if (spec.user) {
      args.push('--user', spec.user);
    }
  }

  args.push(`--network=${networkName}`, `--network-alias=${alias}`);

  if (spec.resources?.cpus !== undefined) args.push(`--cpus=${spec.resources.cpus}`);
  if (spec.resources?.memoryMb !== undefined) args.push(`--memory=${spec.resources.memoryMb}m`);
  if (spec.resources?.pidsLimit !== undefined) args.push(`--pids-limit=${spec.resources.pidsLimit}`);

  const tmpfsMb = spec.tmpfsSizeMb ?? 512;
  args.push('--tmpfs', `/tmp:rw,noexec,nosuid,size=${tmpfsMb}m`);

  args.push(
    '--label',
    'saturn.managed=true',
    '--label',
    'saturn.role=target',
    '--label',
    `saturn.workspace=${spec.workspaceHash}`,
    '--label',
    `saturn.run=${spec.runId}`,
    '--label',
    `saturn.run_id=${spec.runId}`,
    '--label',
    `saturn.target=${targetName}`,
  );
  for (const [k, v] of Object.entries(spec.extraLabels ?? {})) {
    args.push('--label', `${k}=${v}`);
  }

  args.push('-v', `${spec.workDirHost}:${workDirContainer}:rw`);
  for (const mount of spec.seedMounts ?? []) {
    assertNoDockerSock(mount.hostPath, mount.containerPath);
    const safePath = validateTargetSeedFilePath(mount.containerPath);
    args.push('-v', `${mount.hostPath}:${safePath}:ro`);
  }

  args.push('-w', workDirContainer);
  args.push('-e', 'HOME=/tmp', '-e', 'TERM=xterm-256color', '-e', 'SATURN_SANDBOX_TARGET=1');
  args.push(spec.image, '/bin/sh', '-c', spec.command);
  if (args.includes('--privileged')) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Privileged target containers are forbidden');
  }
  return args;
}

export function buildDockerRunArgs(spec: ContainerStartSpec): string[] {
  const gpu = spec.resources?.gpuDevice;
  if (gpu !== undefined && (spec.backend !== 'docker' || !Number.isSafeInteger(gpu) || gpu < 0))
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      'GPU selection requires Docker and a nonnegative device index',
    );
  assertValidImageName(spec.image);
  if (!spec.workDirHost || spec.workDirHost.includes('\0')) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid sandbox host work directory');
  }
  const workDirContainer = path.posix.normalize(spec.workDirContainer || '/workspace');
  if (!workDirContainer.startsWith('/') || workDirContainer.includes('\0')) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid sandbox container work directory');
  }
  assertNoDockerSock(spec.workDirHost, workDirContainer);

  const args: string[] = ['run', '-d', '--init', '--name', spec.name];
  if (spec.backend === 'gvisor') args.push('--runtime=runsc');
  else if (spec.backend === 'sysbox') args.push('--runtime=sysbox-runc');

  args.push('--cap-drop=ALL', '--security-opt=no-new-privileges');
  for (const cap of spec.capAdd ?? []) {
    if (!/^[A-Z0-9_]+$/.test(cap)) {
      throw new RuntimeError('SANDBOX_CONFIG_INVALID', `Invalid Linux capability: "${cap}"`);
    }
    if (
      spec.network === 'strict_proxy' &&
      ['ALL', 'CAP_NET_ADMIN', 'CAP_NET_RAW', 'CAP_SYS_ADMIN', 'NET_ADMIN', 'NET_RAW', 'SYS_ADMIN'].includes(
        cap,
      )
    )
      throw new RuntimeError(
        'SANDBOX_CONFIG_INVALID',
        `Capability ${cap} is incompatible with strict proxy isolation`,
      );
    args.push(`--cap-add=${cap}`);
  }
  if (spec.user && spec.backend !== 'sysbox') {
    args.push('--user', spec.user);
  }

  if (spec.network === 'none') {
    args.push('--network=none');
  } else if (spec.network === 'bridge') {
    args.push('--network=bridge');
  } else if (spec.network === 'internal') {
    args.push(`--network=${spec.networkName?.trim() || 'bridge'}`);
  } else if (spec.network === 'proxy') {
    args.push(`--network=${spec.networkName?.trim() || 'bridge'}`);
  } else if (spec.network === 'strict_proxy') {
    if (
      spec.backend !== 'docker' ||
      !spec.networkName ||
      !/^saturn-egress-[a-z0-9-]+$/.test(spec.networkName) ||
      spec.proxyUrl !== undefined ||
      Object.keys(spec.extraHosts ?? {}).length
    )
      throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Strict proxy requires a Host-owned Docker network');
    args.push(`--network=${spec.networkName}`, '--dns=127.0.0.1');
  }
  for (const [host, address] of Object.entries(spec.extraHosts ?? {})) {
    if (
      !isContainerHostname(host) ||
      (!isIP(address) &&
        (address !== 'host-gateway' || (spec.network !== 'proxy' && spec.network !== 'bridge')))
    )
      throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid sandbox extra host mapping');
    args.push('--add-host', `${host}:${address}`);
  }

  if (spec.kvm === true) {
    args.push('--device', '/dev/kvm');
  }

  if (spec.resources?.cpus !== undefined) args.push(`--cpus=${spec.resources.cpus}`);
  if (spec.resources?.memoryMb !== undefined) args.push(`--memory=${spec.resources.memoryMb}m`);
  if (spec.resources?.pidsLimit !== undefined) args.push(`--pids-limit=${spec.resources.pidsLimit}`);

  const tmpfsMb = spec.tmpfsSizeMb ?? 512;
  args.push('--tmpfs', `/tmp:rw,noexec,nosuid,size=${tmpfsMb}m`);

  args.push(
    '--label',
    'saturn.managed=true',
    '--label',
    `saturn.workspace=${spec.workspaceHash}`,
    '--label',
    `saturn.run=${spec.runId}`,
    '--label',
    `saturn.member=${spec.memberId}`,
  );
  for (const [k, v] of Object.entries(spec.extraLabels ?? {})) {
    args.push('--label', `${k}=${v}`);
  }

  args.push('-v', `${spec.workDirHost}:${workDirContainer}:${spec.workDirReadOnly ? 'ro' : 'rw'}`);
  for (const rawMount of spec.readonlyMounts ?? []) {
    const mount = validateReadonlyMount(rawMount);
    args.push('-v', `${mount.hostPath}:${mount.containerPath}:ro`);
  }

  if (gpu !== undefined) args.push('--gpus', `device=${gpu}`);
  args.push('-w', workDirContainer);
  args.push('-e', 'HOME=/tmp', '-e', 'TERM=xterm-256color', '-e', 'SATURN_SANDBOX=1');
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0'))
      throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid sandbox environment variable');
    if (spec.network === 'strict_proxy' && /^(?:https?|all)_proxy$/i.test(key))
      throw new RuntimeError(
        'SANDBOX_CONFIG_INVALID',
        'Strict proxy environment must use the Host-owned proxy',
      );
    args.push('-e', `${key}=${value}`);
  }
  const proxy =
    spec.network === 'strict_proxy'
      ? `http://${EGRESS_PROXY_HOST}:${EGRESS_PROXY_PORT}`
      : spec.network === 'proxy'
        ? spec.proxyUrl?.trim()
        : undefined;
  if (proxy) {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'])
      args.push('-e', `${key}=${proxy}`);
    if (spec.network === 'strict_proxy') args.push('-e', `ALL_PROXY=${proxy}`, '-e', `all_proxy=${proxy}`);
  }
  args.push(spec.image, '/bin/sh', '-c', 'trap "exit 0" TERM INT; while :; do sleep 3600; done');
  if (args.includes('--privileged')) {
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Privileged sandbox containers are forbidden');
  }
  return args;
}

export function dockerClientEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
    'HOME',
    'USERPROFILE',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
    'LANG',
    'ComSpec',
  ]) {
    if (base[key] !== undefined) env[key] = base[key];
  }
  const pathVal = base.PATH ?? base.Path;
  if (pathVal !== undefined) env.PATH = pathVal;
  return env;
}

async function runSimpleCli(
  binary: string,
  args: readonly string[],
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<{
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(binary, [...args], {
        env: dockerClientEnvironment(),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const finish = (result: { exitCode: number | null; error?: Error }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: result.exitCode,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        ...(result.error ? { error: result.error } : {}),
      });
    };
    const onAbort = () => {
      child.kill('SIGKILL');
      finish({ exitCode: null, error: new Error('Aborted') });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ exitCode: null, error: new Error('Command timed out') });
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('error', (error) => finish({ exitCode: null, error }));
    child.once('close', (code) => finish({ exitCode: code }));
  });
}

async function captureCombinedCli(
  binary: string,
  args: readonly string[],
  maxBytes = 16_384,
  timeoutMs = 10_000,
): Promise<{
  readonly exitCode: number | null;
  readonly combined: string;
  readonly truncated: boolean;
  readonly error?: Error;
}> {
  return new Promise((resolve) => {
    let settled = false;
    let truncated = false;
    let total = 0;
    const chunks: Buffer[] = [];
    let child: ChildProcess;
    try {
      child = spawn(binary, [...args], {
        env: dockerClientEnvironment(),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        combined: '',
        truncated: false,
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }
    const finish = (exitCode: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      resolve({
        exitCode,
        combined: (buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf).toString('utf8'),
        truncated: truncated || buf.length > maxBytes,
        ...(error ? { error } : {}),
      });
    };
    const appendChunk = (chunk: Buffer) => {
      if (total >= maxBytes) {
        truncated = true;
        child.kill('SIGKILL');
        return;
      }
      const remaining = maxBytes - total;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        total += remaining;
        truncated = true;
        child.kill('SIGKILL');
      } else {
        chunks.push(chunk);
        total += chunk.length;
      }
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null, new Error('Command timed out'));
    }, timeoutMs);
    child.stdout?.on('data', appendChunk);
    child.stderr?.on('data', appendChunk);
    child.once('error', (error) => finish(null, error));
    child.once('close', (code) => finish(code));
  });
}

const dockerConnectionError =
  /cannot connect to the docker daemon|error during connect|unexpected eof|connection reset|broken pipe|connection refused/i;

async function inspectDockerContainer(
  dockerBinary: string,
  containerId: string,
  timeoutMs: number,
): Promise<ContainerInspectState> {
  const res = await runSimpleCli(
    dockerBinary,
    ['inspect', '--format', '{{json .State}}', containerId],
    timeoutMs,
  );
  if (res.error || res.exitCode !== 0) {
    return {
      exists: false,
      running: false,
      ...(!/no such (container|object)/i.test(res.stderr)
        ? { error: res.stderr.trim() || res.error?.message || `docker inspect exited ${res.exitCode}` }
        : {}),
    };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim()) as {
      Running?: boolean;
      Status?: string;
      ExitCode?: number;
      Error?: string;
    };
    if (typeof parsed.Running !== 'boolean') throw new Error('Missing running state');
    return {
      exists: true,
      running: parsed.Running,
      ...(parsed.Status !== undefined ? { status: parsed.Status } : {}),
      ...(parsed.ExitCode !== undefined ? { exitCode: parsed.ExitCode } : {}),
      ...(parsed.Error ? { error: parsed.Error } : {}),
    };
  } catch {
    return { exists: false, running: false, error: 'Malformed docker inspect output' };
  }
}

export function createDockerContainerRunner(dockerBinary = 'docker'): ContainerRunner {
  return {
    async checkRuntime(backend) {
      // Plain Docker only needs a response from the daemon. Request its server version;
      // enumerating client plugins and all daemon info is only needed for named runtimes.
      const args =
        backend === 'docker'
          ? ['version', '--format', '{{.Server.Version}}']
          : ['info', '--format', '{{json .}}'];
      const info = await runSimpleCli(dockerBinary, args, 10_000);
      if (info.error || info.exitCode !== 0 || !info.stdout.trim()) {
        const detail = info.stderr.trim() || info.error?.message || `exit ${info.exitCode}`;
        return { ok: false, reason: `Docker daemon unavailable: ${detail}` };
      }
      if (backend === 'gvisor' || backend === 'sysbox') {
        const expectedRuntime = backend === 'gvisor' ? 'runsc' : 'sysbox-runc';
        try {
          const parsed = JSON.parse(info.stdout) as { Runtimes?: Record<string, unknown> };
          if (!parsed.Runtimes || !Object.hasOwn(parsed.Runtimes, expectedRuntime)) {
            return {
              ok: false,
              reason: `Required runtime "${expectedRuntime}" is not registered in Docker info`,
            };
          }
        } catch {
          return {
            ok: false,
            reason: `Could not verify Docker runtime "${expectedRuntime}" from docker info`,
          };
        }
      }
      return { ok: true };
    },

    async checkGpu(image, device, signal) {
      assertValidImageName(image);
      const name = `saturn-gpu-probe-${randomUUID()}`;
      const probe = await runSimpleCli(
        dockerBinary,
        [
          'run',
          '--rm',
          '--pull=never',
          '--name',
          name,
          '--network=none',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges',
          '--gpus',
          `device=${device}`,
          '--entrypoint',
          'nvidia-smi',
          image,
          '--query-gpu=uuid',
          '--format=csv,noheader',
        ],
        10_000,
        signal,
      );
      if (!probe.error && probe.exitCode === 0 && /^GPU-[a-f0-9-]+$/iu.test(probe.stdout.trim()))
        return { ok: true };
      // A timeout can terminate the client while the probe is still running.
      if (probe.error || probe.exitCode === null) await runSimpleCli(dockerBinary, ['rm', '-f', name]);
      return {
        ok: false,
        reason: probe.stderr.trim() || probe.error?.message || 'Expected exactly one visible NVIDIA GPU',
      };
    },
    async hasImage(image) {
      const inspect = await runSimpleCli(dockerBinary, ['image', 'inspect', image], 10_000);
      return !inspect.error && inspect.exitCode === 0;
    },

    async listManagedContainers(labels) {
      const args = ['ps', '-a'];
      for (const [key, value] of Object.entries(labels)) {
        args.push('--filter', `label=${key}=${value}`);
      }
      args.push('--format', '{{json .}}');
      const res = await runSimpleCli(dockerBinary, args, 10_000);
      if (res.error || res.exitCode !== 0) return [];
      const containers: ManagedContainerInfo[] = [];
      for (const line of res.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as { ID?: string; Names?: string; Labels?: string };
          const labelMap: Record<string, string> = {};
          for (const pair of (parsed.Labels ?? '').split(',')) {
            const eq = pair.indexOf('=');
            if (eq > 0) labelMap[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
          if (parsed.ID) {
            containers.push({
              id: parsed.ID,
              name: parsed.Names ?? parsed.ID,
              labels: labelMap,
            });
          }
        } catch {
          // Ignore malformed output line
        }
      }
      return containers;
    },

    async startContainer(spec) {
      const args = buildDockerRunArgs(spec);
      const res = await runSimpleCli(dockerBinary, args, 30_000);
      if (res.error || res.exitCode !== 0) {
        const msg = res.stderr.trim() || res.error?.message || `docker run exited ${res.exitCode}`;
        if (!/already in use/i.test(msg)) await runSimpleCli(dockerBinary, ['rm', '-f', spec.name]);
        throw new RuntimeError('SANDBOX_START_FAILED', `Failed to start sandbox container: ${msg}`);
      }
      const containerId = res.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (!containerId) {
        await runSimpleCli(dockerBinary, ['rm', '-f', spec.name]);
        throw new RuntimeError('SANDBOX_START_FAILED', 'docker run returned no container ID');
      }
      return { containerId };
    },

    async execInContainer(options) {
      options.signal.throwIfAborted();
      const token = randomUUID().replace(/-/g, '');
      const containerId = options.containerId;
      const pidFile = `/tmp/.saturn-proc-${token}.pid`;
      const execArgs = [
        'exec',
        ...(options.stdin !== undefined ? ['-i'] : []),
        '-w',
        options.workdir,
        '-e',
        `SATURN_PROCESS_TOKEN=${token}`,
        containerId,
        '/bin/sh',
        '-c',
        synchronousContainerLaunch,
        '--',
        '/bin/sh',
        '-c',
        synchronousContainerCommand,
        '--',
        pidFile,
        ...options.command,
      ];
      const checkExit = async (mode: 'sync' | 'probe') => {
        const result = await runSimpleCli(
          dockerBinary,
          ['exec', containerId, '/bin/sh', '-c', CONTAINER_PROCESS_STOP_SCRIPT, '--', pidFile, token, mode],
          5000,
        );
        return !result.error && result.exitCode === 0;
      };
      const confirmTermination = () => checkExit('probe');
      let child: ChildProcess;
      try {
        child = spawn(dockerBinary, execArgs, {
          env: dockerClientEnvironment(),
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: options.stdin !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        return {
          launched: false,
          exitCode: null,
          signal: null,
          startError: error instanceof Error ? error.message : String(error),
        };
      }
      return new Promise<ContainerExecStreamResult>((resolve) => {
        let launched = false;
        let settled = false;
        let stopping = false;
        let closed = false;
        let stderrTail = '';
        let pendingWrite: Promise<void> = Promise.resolve();
        const finish = async (result: ContainerExecStreamResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal.removeEventListener('abort', stop);
          await pendingWrite;
          resolve(result);
        };
        const collect = (fn: (chunk: Buffer) => Promise<void> | void) => (chunk: Buffer) => {
          child.stdout?.pause();
          child.stderr?.pause();
          const write = pendingWrite.then(async () => {
            await fn(chunk);
            if (options.shouldStop?.()) stop();
            if (pendingWrite === write) {
              child.stdout?.resume();
              child.stderr?.resume();
            }
          });
          pendingWrite = write;
        };
        const stop = () => {
          if (stopping || settled) return;
          stopping = true;
          void (async () => {
            // Signal the actual process group inside the container, even if the original Docker
            // client has already disconnected. A stopped client is not evidence of remote exit.
            const confirmed = await checkExit('sync');
            if (child.exitCode === null && child.signalCode === null)
              await terminateProcessTree(child.pid, dockerBinary);
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            for (let i = 0; i < 30 && !closed; i++) await new Promise<void>((done) => setTimeout(done, 10));
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
            const cancelled =
              options.signal.aborted &&
              (options.signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError';
            void finish({
              launched,
              exitCode: child.exitCode,
              signal: child.signalCode,
              timedOut: !cancelled,
              cancelled,
              terminationConfirmed: confirmed,
              ...(!confirmed && launched ? { confirmTermination } : {}),
            });
          })();
        };
        const timer = setTimeout(stop, options.timeoutMs);
        options.signal.addEventListener('abort', stop, { once: true });
        child.stdin?.on('error', () => {});
        child.stdout?.on('data', collect(options.onStdout));
        child.stderr?.on(
          'data',
          collect((chunk) => {
            stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
            return options.onStderr(chunk);
          }),
        );
        child.once('spawn', () => {
          launched = true;
          if (options.stdin !== undefined && child.stdin && !child.stdin.destroyed) {
            child.stdin.end(options.stdin, 'utf8');
          }
        });
        child.on('error', (error) => {
          if (!launched) {
            void finish({
              launched: false,
              exitCode: null,
              signal: null,
              startError: error.message,
            });
          }
        });
        child.once('close', (code, exitSignal) => {
          closed = true;
          if (!launched || stopping) return;
          clearTimeout(timer);
          void pendingWrite.then(async () => {
            if (stopping) return;
            // Exec mixes Docker diagnostics with command stderr. Inspect through a separate client
            // before treating an ordinary command failure as a transport failure.
            const inspect =
              exitSignal !== null ||
              (code !== 0 &&
                (dockerConnectionError.test(stderrTail) ||
                  /container .* is not running|no such container/i.test(stderrTail)))
                ? await inspectDockerContainer(dockerBinary, containerId, 3_000)
                : undefined;
            const stopped = inspect !== undefined && !inspect.running && (inspect.exists || !inspect.error);
            const daemonUnavailable = !inspect?.exists && dockerConnectionError.test(inspect?.error ?? '');
            const disconnected = exitSignal !== null || stopped || daemonUnavailable;
            const terminationConfirmed = disconnected && (stopped || (await confirmTermination()));
            if (stopping) return;
            void finish({
              launched: true,
              exitCode: code,
              signal: exitSignal,
              ...(disconnected
                ? {
                    disconnected,
                    terminationConfirmed,
                    ...(!terminationConfirmed ? { confirmTermination } : {}),
                  }
                : {}),
            });
          });
        });
      });
    },

    async execCaptureBuffer(containerId, command, options = {}) {
      const maxBytes = options.maxBytes ?? 64 * 1024;
      const timeoutMs = options.timeoutMs ?? 10_000;
      const args = ['exec', ...(options.workdir ? ['-w', options.workdir] : []), containerId, ...command];
      return new Promise<ContainerCaptureResult>((resolve, reject) => {
        let settled = false;
        let truncated = false;
        let total = 0;
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        const child = spawn(dockerBinary, args, {
          env: dockerClientEnvironment(),
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          const buf = Buffer.concat(out);
          resolve({
            exitCode: code,
            stdout: buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf,
            stderr: Buffer.concat(err),
            truncated: truncated || buf.length > maxBytes,
          });
        };
        const onAbort = () => {
          child.kill('SIGKILL');
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(options.signal?.reason ?? new Error('Aborted'));
          }
        };
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          finish(null);
        }, timeoutMs);
        options.signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout?.on('data', (chunk: Buffer) => {
          if (total >= maxBytes) {
            truncated = true;
            child.kill('SIGKILL');
            return;
          }
          const remaining = maxBytes - total;
          if (chunk.length > remaining) {
            out.push(chunk.subarray(0, remaining));
            total += remaining;
            truncated = true;
            child.kill('SIGKILL');
          } else {
            out.push(chunk);
            total += chunk.length;
          }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (err.reduce((s, b) => s + b.length, 0) < 8192) err.push(chunk);
        });
        child.once('error', (error) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            reject(error);
          }
        });
        child.once('close', (code) => finish(code));
      });
    },

    spawnExec(containerId, command, workdir, signal) {
      return spawn(dockerBinary, ['exec', '-w', workdir, containerId, ...command], {
        env: dockerClientEnvironment(),
        shell: false,
        windowsHide: true,
        signal,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },

    async removeContainer(containerId) {
      const result = await runSimpleCli(dockerBinary, ['rm', '-f', containerId], 15_000);
      if ((result.error || result.exitCode !== 0) && !/no such (container|object)/i.test(result.stderr))
        throw new RuntimeError('SANDBOX_UNAVAILABLE', 'Could not confirm that a sandbox container stopped');
    },

    async createInternalNetwork(name, labels, options) {
      const args = ['network', 'create', '--internal'];
      if (options?.isolated) {
        args.push(
          '--driver=bridge',
          '--ipv6=false',
          '--opt',
          'com.docker.network.bridge.gateway_mode_ipv4=isolated',
        );
      }
      for (const [key, value] of Object.entries(labels)) {
        args.push('--label', `${key}=${value}`);
      }
      args.push(name);
      const res = await runSimpleCli(dockerBinary, args, 15_000);
      if (res.error || res.exitCode !== 0) {
        const msg = res.stderr.trim() || res.error?.message || `docker network create exited ${res.exitCode}`;
        if (/already exists/i.test(msg)) {
          if (!options?.isolated) return;
        } else if (res.error && options?.isolated) {
          await runSimpleCli(dockerBinary, ['network', 'rm', name]);
        }
        throw new RuntimeError(
          'SANDBOX_NETWORK_FAILED',
          `Failed to create internal network "${name}": ${msg}`,
        );
      }
    },

    async startEgressProxy(spec) {
      spec.signal?.throwIfAborted();
      assertValidImageName(spec.image);
      const allowed = egressDestinations(spec.allowedDestinations);
      const args = [
        'run',
        '-d',
        '--init',
        '--name',
        spec.name,
        '--network',
        spec.networkName,
        '--network-alias',
        EGRESS_PROXY_HOST,
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit=64',
        '--memory=64m',
        '--user=65534:65534',
        '--entrypoint=python3',
        '--pull=never',
      ];
      for (const [key, value] of Object.entries(spec.labels)) args.push('--label', `${key}=${value}`);
      args.push(
        spec.image,
        '-I',
        '-S',
        '-c',
        EGRESS_PROXY_PROGRAM,
        JSON.stringify(allowed),
        String(EGRESS_PROXY_PORT),
      );
      let remove = true;
      try {
        const started = await runSimpleCli(dockerBinary, args, 30_000);
        if (started.exitCode !== 0 || !started.stdout.trim()) {
          if (/already in use/i.test(started.stderr)) remove = false;
          throw new RuntimeError('SANDBOX_START_FAILED', 'Could not start the strict egress proxy container');
        }
        const containerId = started.stdout.trim();
        const readyBy = performance.now() + 8000;
        while (performance.now() < readyBy) {
          spec.signal?.throwIfAborted();
          const ready = await runSimpleCli(
            dockerBinary,
            [
              'exec',
              containerId,
              'python3',
              '-I',
              '-c',
              'import socket,sys; socket.create_connection((socket.gethostbyname(socket.gethostname()), int(sys.argv[1])), 0.5).close()',
              String(EGRESS_PROXY_PORT),
            ],
            1500,
            spec.signal,
          );
          if (ready.exitCode === 0) {
            // Connect only after the listener has bound the isolated address, so the outbound bridge exposes no listener.
            const connected = await runSimpleCli(dockerBinary, [
              'network',
              'connect',
              spec.approvedNetwork ?? 'bridge',
              containerId,
            ]);
            spec.signal?.throwIfAborted();
            if (connected.exitCode !== 0)
              throw new RuntimeError(
                'SANDBOX_NETWORK_FAILED',
                'Could not attach the strict egress proxy to the outbound bridge',
              );
            return { containerId };
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new RuntimeError('SANDBOX_START_FAILED', 'Strict egress proxy did not become ready');
      } catch (error) {
        if (remove) await runSimpleCli(dockerBinary, ['rm', '-f', spec.name]);
        throw error;
      }
    },

    async connectNetwork(networkName, containerId, aliases) {
      const args = ['network', 'connect'];
      for (const alias of aliases ?? []) {
        args.push('--alias', alias);
      }
      args.push(networkName, containerId);
      let res = await runSimpleCli(dockerBinary, args, 15_000);
      if (res.error || res.exitCode !== 0) {
        const msg =
          res.stderr.trim() || res.error?.message || `docker network connect exited ${res.exitCode}`;
        if (/already exists in network|already connected/i.test(msg)) return;
        if (/private \(none\) mode|cannot be connected to multiple networks/i.test(msg)) {
          await runSimpleCli(dockerBinary, ['network', 'disconnect', 'none', containerId], 10_000);
          res = await runSimpleCli(dockerBinary, args, 15_000);
          if (!res.error && res.exitCode === 0) return;
          const retryMsg =
            res.stderr.trim() || res.error?.message || `docker network connect exited ${res.exitCode}`;
          if (/already exists in network|already connected/i.test(retryMsg)) return;
          throw new RuntimeError(
            'SANDBOX_NETWORK_FAILED',
            `Failed to connect container "${containerId}" to network "${networkName}": ${retryMsg}`,
          );
        }
        throw new RuntimeError(
          'SANDBOX_NETWORK_FAILED',
          `Failed to connect container "${containerId}" to network "${networkName}": ${msg}`,
        );
      }
    },

    async disconnectNetwork(networkName, containerId) {
      await runSimpleCli(dockerBinary, ['network', 'disconnect', '-f', networkName, containerId], 10_000);
    },

    async removeNetwork(networkName) {
      await runSimpleCli(dockerBinary, ['network', 'rm', networkName], 10_000);
    },

    async listManagedNetworks(labels) {
      const args = ['network', 'ls'];
      for (const [key, value] of Object.entries(labels)) {
        args.push('--filter', `label=${key}=${value}`);
      }
      args.push('--format', '{{json .}}');
      const res = await runSimpleCli(dockerBinary, args, 10_000);
      if (res.error || res.exitCode !== 0) return [];
      const networks: ManagedNetworkInfo[] = [];
      for (const line of res.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as { ID?: string; Name?: string; Labels?: string };
          const labelMap: Record<string, string> = {};
          for (const pair of (parsed.Labels ?? '').split(',')) {
            const eq = pair.indexOf('=');
            if (eq > 0) labelMap[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
          if (parsed.ID && parsed.Name) {
            networks.push({
              id: parsed.ID,
              name: parsed.Name,
              labels: labelMap,
            });
          }
        } catch {
          // Ignore malformed output line
        }
      }
      return networks;
    },

    async startTargetContainer(spec) {
      const args = buildTargetDockerRunArgs(spec);
      const res = await runSimpleCli(dockerBinary, args, 30_000);
      if (res.error || res.exitCode !== 0) {
        const msg = res.stderr.trim() || res.error?.message || `docker run exited ${res.exitCode}`;
        if (!/already in use/i.test(msg)) await runSimpleCli(dockerBinary, ['rm', '-f', spec.name]);
        throw new RuntimeError('SANDBOX_TARGET_START_FAILED', `Failed to start target container: ${msg}`);
      }
      const containerId = res.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (!containerId) {
        await runSimpleCli(dockerBinary, ['rm', '-f', spec.name]);
        throw new RuntimeError('SANDBOX_TARGET_START_FAILED', 'docker run returned no target container ID');
      }
      return { containerId };
    },

    async inspectContainerState(containerId) {
      return inspectDockerContainer(dockerBinary, containerId, 10_000);
    },

    async getContainerLogs(containerId, options = {}) {
      const tailLines = Math.max(1, Math.min(500, Math.floor(options.tailLines ?? 80)));
      const maxBytes = Math.max(256, Math.min(65_536, Math.floor(options.maxBytes ?? 16_384)));
      const res = await captureCombinedCli(
        dockerBinary,
        ['logs', '--tail', String(tailLines), containerId],
        maxBytes,
        10_000,
      );
      if (res.error && !res.combined) {
        throw new RuntimeError(
          'SANDBOX_TARGET_LOGS_FAILED',
          `Failed to read target container logs: ${res.error.message}`,
        );
      }
      return {
        logs: res.combined,
        truncated: res.truncated,
      };
    },

    buildExecProcessInput(containerId, workdir, input, executionKey) {
      const token = executionKey
        ? createHash('sha256').update(`${containerId}:${executionKey}`).digest('hex').slice(0, 24)
        : randomUUID().replace(/-/g, '').slice(0, 24);
      const pidFile = `/tmp/.saturn-proc-${token}.pid`;
      const clientEnv = dockerClientEnvironment();
      return {
        program: dockerBinary,
        args: [
          'exec',
          '-i',
          '-w',
          workdir,
          '-e',
          `SATURN_PROCESS_TOKEN=${token}`,
          containerId,
          '/bin/sh',
          '-c',
          CONTAINER_PROCESS_LAUNCH_SCRIPT,
          '--',
          pidFile,
          input.program,
          ...input.args,
        ],
        cwd: process.cwd(),
        env: clientEnv,
        stopCommand: {
          program: dockerBinary,
          args: ['exec', containerId, '/bin/sh', '-c', CONTAINER_PROCESS_STOP_SCRIPT, '--', pidFile, token],
          cwd: process.cwd(),
          env: clientEnv,
          timeoutMs: 5000,
        },
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      };
    },
  };
}

export function hostPathToContainerPath(
  session: ContainerSandboxSession,
  hostOrContainerPath: string,
): string {
  if (hostOrContainerPath.startsWith('/')) {
    const normalized = path.posix.normalize(hostOrContainerPath);
    if (
      normalized === session.containerWorkDir ||
      normalized.startsWith(session.containerWorkDir + '/') ||
      normalized.startsWith('/readonly/')
    ) {
      return normalized;
    }
  }
  const rel = relativePathWithin(session.hostWorkDir, hostOrContainerPath);
  if (!rel) return session.containerWorkDir;
  const posixRel = rel.split(path.sep).join('/');
  return path.posix.join(session.containerWorkDir, posixRel);
}

export function containerPathToHostPath(
  session: ContainerSandboxSession,
  suppliedPath: string,
): string | undefined {
  if (!suppliedPath.startsWith('/')) return undefined;
  const normalized = path.posix.normalize(suppliedPath);
  if (normalized === session.containerWorkDir) return session.hostWorkDir;
  if (normalized.startsWith(session.containerWorkDir + '/')) {
    const rel = normalized.slice(session.containerWorkDir.length + 1);
    return rel ? path.join(session.hostWorkDir, ...rel.split('/')) : session.hostWorkDir;
  }
  return undefined;
}

export function createContainerSandboxBackend({
  runner,
  hostFallback,
  resolveSession,
  failClosed,
  resolveRecoveryContext,
  recoverSession,
  onAfterCommand,
}: ContainerSandboxBackendOptions): ExecutionBackend {
  const isFailClosed = (target?: ExecutionTarget) =>
    typeof failClosed === 'function' ? failClosed(target) : Boolean(failClosed);
  const denyHostFallback = (target?: ExecutionTarget): never => {
    throw new RuntimeError(
      'SANDBOX_UNAVAILABLE',
      target?.agentSessionId
        ? 'No active sandbox container for this session; refusing unsafe host fallback under fail_closed policy.'
        : 'Sandbox container unavailable; refusing unsafe host fallback under fail_closed policy.',
    );
  };
  const readySession = (target?: ExecutionTarget, signal?: AbortSignal) =>
    recoverSession && target?.agentSessionId ? recoverSession(target, signal) : resolveSession(target);
  const backend: ExecutionBackend = {
    kind: 'container',
    resolveContext(workingDirectory, target) {
      const session = resolveSession(target);
      if (session) {
        return {
          kind: 'container',
          effectiveRoot: session.hostWorkDir,
          containerWorkDir: session.containerWorkDir,
          readonly: session.readonly,
          readonlyMounts: session.readonlyMounts,
          containerId: session.containerId,
          backend,
        };
      }
      const recovery = resolveRecoveryContext?.(target);
      if (recovery) {
        return {
          kind: 'container',
          effectiveRoot: recovery.hostWorkDir,
          containerWorkDir: recovery.containerWorkDir,
          readonly: recovery.readonly,
          readonlyMounts: recovery.readonlyMounts,
          containerId: 'pending-recovery',
          backend,
        };
      }
      if (isFailClosed(target) && target?.agentSessionId) denyHostFallback(target);
      return hostFallback.resolveContext(workingDirectory, target);
    },
    shellInvocation(command, target) {
      const session = resolveSession(target);
      if (session || resolveRecoveryContext?.(target)) {
        return { program: '/bin/sh', args: ['-c', command] };
      }
      if (isFailClosed(target) && target?.agentSessionId) denyHostFallback(target);
      return hostFallback.shellInvocation(command, target);
    },
    async runCommand(input: ExecCommandInput, target): Promise<ToolObservation> {
      const session = await readySession(target, input.signal);
      if (!session) {
        if (isFailClosed(target) && target?.agentSessionId) denyHostFallback(target);
        return hostFallback.runCommand(input, target);
      }
      const containerCwd = hostPathToContainerPath(session, input.cwd);
      let spillWrite: Promise<void> | undefined;
      input.onContainer?.(session.containerId);
      const result = await runner.execInContainer({
        containerId: session.containerId,
        command: [input.program, ...input.args],
        workdir: containerCwd,
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        async onStdout(chunk) {
          const write = input.output.append(chunk, 0);
          if (write) {
            spillWrite = write;
            await write;
          }
        },
        async onStderr(chunk) {
          const write = input.output.append(chunk, 1);
          if (write) {
            spillWrite = write;
            await write;
          }
        },
      });
      await spillWrite;
      const capture = await input.output.finish();
      if (!result.launched && result.startError) {
        return {
          effect: 'none',
          outcome: {
            status: 'error',
            error: { code: 'PROCESS_START_FAILED', message: result.startError, retryable: false },
          },
        };
      }
      if (result.timedOut || result.cancelled || result.disconnected) {
        const confirmed = Boolean(result.terminationConfirmed);
        if (!confirmed && result.confirmTermination)
          input.onContainer?.(session.containerId, result.confirmTermination);
        const interrupted = result.disconnected
          ? 'Docker exec disconnected'
          : 'Process ' + (result.cancelled ? 'cancelled' : 'timed out');
        return {
          effect: !result.launched ? 'none' : confirmed ? input.effect : 'unknown',
          outcome: {
            status: result.cancelled ? 'cancelled' : 'error',
            error: {
              code: result.disconnected ? 'SANDBOX_DISCONNECTED' : result.cancelled ? 'CANCELLED' : 'TIMEOUT',
              message:
                interrupted +
                (confirmed ? '; process group has exited' : '; tree termination could not be confirmed'),
              retryable: false,
            },
            data: {
              ...capture,
              exitCode: result.exitCode,
              signal: result.signal,
              terminationConfirmed: confirmed,
            },
          },
        };
      }
      const postWarning = onAfterCommand ? await onAfterCommand(session) : undefined;
      const data = { exitCode: result.exitCode, signal: result.signal, ...capture };
      if (capture.spillError) {
        return {
          effect: input.effect,
          outcome: {
            status: 'error',
            error: { code: 'PROCESS_OUTPUT_SPILL_FAILED', message: capture.spillError, retryable: false },
            data: { ...data, stdout: capture.stdout, stderr: capture.stderr },
          },
        };
      }
      const spill = capture.spillPath
        ? `\nOutput truncated (${capture.totalBytes} bytes, ${capture.totalLines} lines). Use read_file at ${capture.spillPath} for the bounded spill output.`
        : '';
      const warningText =
        typeof postWarning === 'string' && postWarning.trim() ? `\n${postWarning.trim()}` : '';
      return {
        effect: input.effect,
        outcome: {
          status: 'success',
          content: [
            {
              type: 'text',
              text: `Process exit: ${result.exitCode ?? result.signal}${spill}${warningText}\nstdout:\n${capture.stdout}\nstderr:\n${capture.stderr}`,
            },
          ],
          data,
        },
      };
    },
    async readContainerFile(containerPath, offset, limit, signal, target) {
      const session = await readySession(target, signal);
      if (!session) {
        throw new RuntimeError('SANDBOX_UNAVAILABLE', 'No active sandbox session for container read');
      }
      const normalized = path.posix.normalize(containerPath);
      if (!normalized.startsWith('/') || normalized.includes('\0')) {
        throw new RuntimeError('WORKSPACE_PATH_INVALID', 'Invalid container path');
      }
      const command =
        offset > 0
          ? ['/bin/sh', '-c', 'exec tail -c +"$1" -- "$2"', '--', String(offset + 1), normalized]
          : ['cat', '--', normalized];
      const res = await runner.execCaptureBuffer(session.containerId, command, {
        workdir: session.containerWorkDir,
        maxBytes: limit + 1,
        signal,
      });
      if (res.exitCode !== 0 && !res.truncated) {
        const errText = res.stderr.toString('utf8').trim();
        // The container namespace is independent of the host. Do not forward raw runner diagnostics.
        const message = /(?:^|: )No such file(?: or directory)?$/i.test(errText)
          ? 'Path not found inside the container. Host paths are not mounted automatically.'
          : /(?:^|: )Permission denied$/i.test(errText)
            ? 'Container denied access to this path'
            : /(?:^|: )Is a directory$/i.test(errText)
              ? 'Target is a directory. Specify a file path.'
              : 'Container path unavailable';
        throw new RuntimeError('WORKSPACE_PATH_INVALID', message);
      }
      const more = res.stdout.length > limit || res.truncated;
      return {
        bytes: res.stdout.subarray(0, Math.min(res.stdout.length, limit)),
        more,
      };
    },
    spawnRipgrep(args, cwd, signal, target) {
      const session = resolveSession(target);
      if (!session) {
        if (isFailClosed(target) && target?.agentSessionId) denyHostFallback(target);
        return undefined;
      }
      const containerCwd = hostPathToContainerPath(session, cwd);
      return runner.spawnExec(session.containerId, ['rg', ...args], containerCwd, signal);
    },
    async wrapStartProcess(input, target, executionKey, signal, onContainer) {
      const session = await readySession(target, signal);
      if (!session) {
        if (resolveRecoveryContext?.(target)) denyHostFallback(target);
        if (isFailClosed(target) && target?.agentSessionId) denyHostFallback(target);
        return input;
      }
      const containerCwd = hostPathToContainerPath(session, input.cwd);
      onContainer?.(session.containerId);
      return runner.buildExecProcessInput(session.containerId, containerCwd, input, executionKey);
    },
  };
  return backend;
}
