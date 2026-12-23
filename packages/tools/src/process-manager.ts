import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import { isContainedPath } from './path-containment.js';
import type { ProcessOutput } from './process-output.js';
import { processWorkerSource } from './process-worker.js';

export interface ProcessScope {
  readonly workspaceId: string;
  readonly runId: string;
  readonly agentId: string;
}
export interface ProcessStopCommand {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}
export interface ProcessStartInput {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  /** null uses only the Run deadline; undefined keeps the managed-process default. */
  readonly timeoutMs?: number | null;
  readonly env?: NodeJS.ProcessEnv;
  /** Set only by the job / PID namespace launcher. Its own cwd is outside the view. */
  readonly nativeWorkspace?: string;
  readonly stopCommand?: ProcessStopCommand;
  readonly outputCapture?: { readonly root: string; readonly key: readonly string[] };
}
export interface ProcessReadOptions {
  readonly stdoutOffset?: number;
  readonly stderrOffset?: number;
  readonly maxBytes?: number;
  readonly waitMs?: number;
  readonly waitForExit?: boolean;
  readonly yieldSignal?: AbortSignal;
}
type CapturedOutput = Awaited<ReturnType<ProcessOutput['finish']>>;
interface SupervisorError {
  readonly phase: string;
  readonly name: string;
  readonly code?: string;
  readonly message: string;
}
export interface ProcessSnapshot {
  readonly processId: string;
  readonly scope: ProcessScope;
  readonly status: 'starting' | 'running' | 'exited' | 'unknown';
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly terminationConfirmed: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutOffset: number;
  readonly stderrOffset: number;
  readonly nextStdoutOffset: number;
  readonly nextStderrOffset: number;
  readonly truncated: boolean;
  readonly deadlineAt: number | null;
  readonly capturedOutput?: CapturedOutput;
  readonly stopReason?: string;
  readonly startError?: string;
  readonly exitedBeforeStop?: boolean;
  readonly outputComplete?: boolean;
}
export interface ProcessManagerOptions {
  readonly directory: string;
  readonly getRunDeadline?: (runId: string) => number | undefined | Promise<number | undefined>;
  readonly onRecordError?: (processId: string, message: string) => void;
  readonly onSupervisorError?: (
    processId: string,
    scope: ProcessScope,
    executionKey: string,
    error: SupervisorError,
  ) => void;
}
export interface ProcessManager {
  start(
    input: ProcessStartInput,
    scope: ProcessScope,
    executionKey: string,
    signal?: AbortSignal,
  ): Promise<ProcessSnapshot>;
  read(
    processId: string,
    scope: ProcessScope,
    options?: ProcessReadOptions,
    signal?: AbortSignal,
  ): Promise<ProcessSnapshot>;
  write(
    processId: string,
    scope: ProcessScope,
    input: { readonly input?: string; readonly eof?: boolean },
    executionKey: string,
  ): Promise<ProcessSnapshot>;
  stop(processId: string, scope: ProcessScope): Promise<ProcessSnapshot>;
  reconcileWrite(
    processId: string,
    scope: ProcessScope,
    executionKey: string,
  ): Promise<ProcessSnapshot | undefined>;
  reconcile(executionKey: string, scope: ProcessScope): Promise<ProcessSnapshot | undefined>;
  recover(scope?: Partial<ProcessScope>): Promise<ProcessSnapshot[]>;
  stopRun(runId: string): Promise<ProcessSnapshot[]>;
  stopWorkspace(workingDirectory: string, includeDescendants?: boolean): Promise<ProcessSnapshot[]>;
  close(): Promise<void>;
}

interface ProcessRecord {
  version: 1;
  processId: string;
  scope: ProcessScope;
  executionKey: string;
  fingerprint: string;
  token: string;
  program: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  nativeWorkspace?: string;
  stopCommand?: ProcessStopCommand;
  status: ProcessSnapshot['status'];
  port?: number;
  pid?: number;
  exitCode: number | null;
  signal: string | null;
  terminationConfirmed: boolean;
  stdout: string;
  stderr: string;
  stdoutOffset: number;
  stderrOffset: number;
  deadlineAt: number | null;
  outputCapture?: ProcessStartInput['outputCapture'];
  capturedOutput?: CapturedOutput;
  stopReason?: string;
  startError?: string;
  exitedBeforeStop?: boolean;
  outputComplete?: boolean;
  supervisorError?: SupervisorError;
  stdinApplied?: string[];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const processOutputModule = new URL(
  import.meta.url.endsWith('.ts') ? './process-output.ts' : './process-output.js',
  import.meta.url,
).href;
const matchesScope = (record: ProcessRecord, scope: Partial<ProcessScope>) =>
  Object.entries(scope).every(([key, value]) => record.scope[key as keyof ProcessScope] === value);
const sameReservation = (record: ProcessRecord, other: ProcessRecord) =>
  record.processId === other.processId &&
  record.fingerprint === other.fingerprint &&
  record.executionKey === other.executionKey &&
  record.token === other.token &&
  matchesScope(other, record.scope);

const processEnvironmentKeys = [
  'SystemRoot',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'PATHEXT',
  'ComSpec',
];
const windowsProcessEnvironmentKeys = new Map(
  [
    ...processEnvironmentKeys,
    'PATH',
    'ProgramData',
    'SystemDrive',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
  ].map((key) => [key.toUpperCase(), key]),
);

export function processEnvironment(inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (process.platform === 'win32') {
    for (const name of Object.keys(inherited)) {
      const key = windowsProcessEnvironmentKeys.get(name.toUpperCase());
      if (key === undefined) continue;
      const value = inherited[key] ?? inherited[name];
      if (value !== undefined) env[key] = value;
    }
    return env;
  }
  for (const key of processEnvironmentKeys) {
    const value = inherited[key];
    if (value !== undefined) env[key] = value;
  }
  const value = inherited.PATH ?? inherited.Path;
  if (value !== undefined) env.PATH = value;
  return env;
}

/** Persisted supervisor instances, rather than PIDs, are the unit of ownership. */
export function createProcessManager(options: ProcessManagerOptions): ProcessManager {
  const directory = path.resolve(options.directory);
  const starts = new Map<string, Promise<ProcessSnapshot>>();
  const startFingerprints = new Map<string, string>();
  const stoppedRuns = new Set<string>();
  const reportedErrors = new Map<string, string>();
  let closed = false;
  const idFor = (scope: ProcessScope, executionKey: string) =>
    createHash('sha256')
      .update(JSON.stringify([scope.workspaceId, scope.runId, scope.agentId, executionKey]))
      .digest('hex');
  const filename = (id: string) => {
    if (!/^[a-f0-9]{64}$/.test(id))
      throw new RuntimeError('PROCESS_NOT_FOUND', 'Process handle is unavailable');
    return path.join(directory, id + '.json');
  };
  const readRecord = async (id: string, suffix = ''): Promise<ProcessRecord | undefined> => {
    try {
      const value = JSON.parse(await readFile(filename(id) + suffix, 'utf8')) as ProcessRecord;
      if (value.version !== 1 || value.processId !== id) throw new Error('Invalid process record');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new RuntimeError('PROCESS_RECORD_INVALID', 'Process record cannot be read safely');
    }
  };
  const report = (record: ProcessRecord): ProcessRecord => {
    if (record.supervisorError && options.onSupervisorError) {
      const signature = JSON.stringify(record.supervisorError);
      if (reportedErrors.get(record.processId) !== signature) {
        reportedErrors.set(record.processId, signature);
        options.onSupervisorError(
          record.processId,
          record.scope,
          record.executionKey,
          record.supervisorError,
        );
      }
    }
    return record;
  };
  // Terminal supervisor records are immutable. Bind a successful external cleanup
  // to that exact record, including its reservation token and stop command.
  const confirmation = (record: ProcessRecord) =>
    filename(record.processId) +
    '.cleaned-' +
    createHash('sha256').update(JSON.stringify(record)).digest('hex');
  const terminal = async (record: ProcessRecord) => {
    if (record.status === 'exited' && !record.terminationConfirmed && record.stopCommand) {
      const saved = await readFile(confirmation(record), 'utf8').catch(() => undefined);
      if (saved === 'ok') return report({ ...record, terminationConfirmed: true });
    }
    return report(record);
  };
  const load = async (id: string): Promise<ProcessRecord | undefined> => {
    const record = await readRecord(id);
    if (!record) return;
    if (record.status === 'exited' || record.status === 'unknown') return terminal(record);
    const result = await readRecord(id, '.result');
    if (!result) return report(record);
    if (!sameReservation(record, result) || (result.status !== 'exited' && result.status !== 'unknown'))
      throw new RuntimeError('PROCESS_RECORD_INVALID', 'Process result does not match its reservation');
    return terminal(result);
  };
  const scoped = async (id: string, scope: ProcessScope) => {
    validateScope(scope, 'handle');
    const record = await load(id);
    if (!record || !matchesScope(record, scope))
      throw new RuntimeError(
        'PROCESS_NOT_FOUND',
        'Process handle is unavailable in this workspace, run and agent',
      );
    return record;
  };
  const refresh = async (record: ProcessRecord): Promise<ProcessRecord> => {
    let latest = record;
    for (const [index, delay] of [25, 75, 150, 0].entries()) {
      if (latest.status === 'exited' || latest.status === 'unknown') return latest;
      try {
        return report(await request(latest, 'read', {}, index === 0 ? 2000 : 250));
      } catch (error) {
        const stored = await load(record.processId);
        if (stored && sameReservation(record, stored)) latest = stored;
        if (error instanceof RuntimeError && error.code === 'PROCESS_SUPERVISOR_MISMATCH') break;
        if (delay && latest.status !== 'exited' && latest.status !== 'unknown') await sleep(delay);
      }
    }
    // The supervisor can finish during the last reconnect attempt.
    const final = await load(record.processId);
    if (final && sameReservation(record, final)) latest = final;
    return latest.status === 'exited' || latest.status === 'unknown'
      ? latest
      : { ...latest, status: 'unknown', terminationConfirmed: false };
  };
  const list = async (scope: Partial<ProcessScope> = {}) => {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records: ProcessRecord[] = [];
    for (const entry of entries) {
      if (!/^[a-f0-9]{64}\.json$/.test(entry)) continue;
      try {
        const record = await load(entry.slice(0, -5));
        if (record && matchesScope(record, scope)) records.push(record);
      } catch {
        options.onRecordError?.(
          entry.slice(0, -5),
          'Invalid process record was retained; inspect it before retrying',
        );
      }
    }
    return records;
  };
  const stopRecordNow = async (record: ProcessRecord) => {
    if (record.status === 'exited') {
      if (!record.terminationConfirmed && record.stopCommand) {
        const cleaned = await runStopCommand(record.stopCommand, record.env);
        if (cleaned) {
          await writeFile(confirmation(record), 'ok', { flag: 'wx', mode: 0o600 }).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code !== 'EEXIST')
                options.onRecordError?.(record.processId, 'Could not persist cleanup confirmation');
            },
          );
          return snapshot({ ...record, terminationConfirmed: true });
        }
      }
      return snapshot(record);
    }
    if (record.status === 'unknown') {
      if (record.stopCommand) await runStopCommand(record.stopCommand, record.env);
      return snapshot(record);
    }
    try {
      // The stop request authenticates the supervisor itself. A preceding read
      // adds latency and could suppress cleanup after a transient read timeout.
      // Leave room for tree termination, child exit and a durable supervisor reply.
      const stopTimeoutMs =
        process.platform === 'win32'
          ? 11000 + (record.stopCommand ? (record.stopCommand.timeoutMs ?? 6000) : 0)
          : record.stopCommand
            ? Math.max(4000, (record.stopCommand.timeoutMs ?? 5000) + 2000)
            : 4000;
      return snapshot(await request(record, 'stop', {}, stopTimeoutMs));
    } catch {
      if (record.stopCommand) await runStopCommand(record.stopCommand, record.env);
      return snapshot(await refresh(record));
    }
  };
  // Each taskkill /T enumerates the system process tree. Bound those scans even
  // when callers stop individual handles concurrently instead of using stopRun.
  const waitingStops: Array<() => void> = [];
  let activeStops = 0;
  const stopRecord = async (record: ProcessRecord) => {
    if (process.platform !== 'win32' || record.status === 'exited' || record.status === 'unknown')
      return stopRecordNow(record);
    if (activeStops < 8) activeStops++;
    else await new Promise<void>((resolve) => waitingStops.push(resolve));
    try {
      return await stopRecordNow(record);
    } finally {
      const next = waitingStops.shift();
      if (next) next();
      else activeStops--;
    }
  };
  return {
    start(input, scope, executionKey, signal) {
      if (closed || stoppedRuns.has(scope.runId))
        return Promise.reject(new RuntimeError('PROCESS_MANAGER_CLOSED', 'Process manager is closed'));
      validateScope(scope, executionKey);
      const id = idFor(scope, executionKey);
      const timeoutMs = input.timeoutMs === undefined ? 900_000 : input.timeoutMs;
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            input.program,
            input.args,
            input.cwd,
            timeoutMs,
            ...(input.outputCapture ? [input.outputCapture] : []),
          ]),
        )
        .digest('hex');
      const pending = starts.get(id);
      if (pending)
        return startFingerprints.get(id) === fingerprint
          ? pending
          : Promise.reject(new RuntimeError('PROCESS_KEY_CONFLICT', 'Execution key input changed'));
      const start = async () => {
        signal?.throwIfAborted();
        if (timeoutMs !== null && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
          throw new RuntimeError('INVALID_ARGUMENTS', 'Process timeout must be a positive integer');
        const existing = await load(id);
        if (existing) {
          if (existing.fingerprint !== fingerprint)
            throw new RuntimeError(
              'PROCESS_KEY_CONFLICT',
              'Execution key was already used for another process',
            );
          return snapshot(await refresh(existing));
        }
        const runDeadline = await options.getRunDeadline?.(scope.runId);
        const deadlineAt =
          timeoutMs === null
            ? (runDeadline ?? null)
            : Math.min(Date.now() + timeoutMs, runDeadline ?? Infinity);
        if (deadlineAt !== null && deadlineAt <= Date.now())
          throw new RuntimeError('TIMEOUT', 'Run deadline has already elapsed');
        const record: ProcessRecord = {
          version: 1,
          processId: id,
          scope,
          executionKey,
          fingerprint,
          token: randomUUID(),
          program: input.program,
          args: input.args,
          cwd: input.cwd,
          env: input.env ?? processEnvironment(),
          ...(input.nativeWorkspace ? { nativeWorkspace: input.nativeWorkspace } : {}),
          ...(input.stopCommand ? { stopCommand: input.stopCommand } : {}),
          ...(input.outputCapture ? { outputCapture: input.outputCapture } : {}),
          status: 'starting',
          exitCode: null,
          signal: null,
          terminationConfirmed: false,
          stdout: '',
          stderr: '',
          stdoutOffset: 0,
          stderrOffset: 0,
          deadlineAt,
        };
        await mkdir(directory, { recursive: true, mode: 0o700 });
        signal?.throwIfAborted();
        if (closed || stoppedRuns.has(scope.runId))
          throw new RuntimeError('PROCESS_MANAGER_CLOSED', 'Process scope has ended');
        const temporary = path.join(directory, `.reservation-${randomUUID()}.tmp`);
        const handle = await open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(JSON.stringify(record));
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          // Atomic exclusive publication prevents partial reservations and double launch.
          await link(temporary, filename(id));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          // A crash between reservation and launch is ambiguous; never repeat it.
          const prior = await scoped(id, scope);
          if (prior.fingerprint !== fingerprint)
            throw new RuntimeError('PROCESS_KEY_CONFLICT', 'Execution key input changed');
          return snapshot(await refresh(prior));
        } finally {
          await unlink(temporary).catch(() => {});
        }
        // The durable reservation now exists. Cancellation must not erase it.
        try {
          const worker = spawn(
            process.execPath,
            ['-e', processWorkerSource, filename(id), processOutputModule],
            {
              cwd: process.cwd(),
              env: processEnvironment(),
              detached: true,
              windowsHide: true,
              stdio: 'ignore',
            },
          );
          let launchError = false;
          worker.once('error', () => {
            launchError = true;
          });
          worker.unref();
          for (let i = 0; i < 100 && !launchError; i++) {
            const latest = (await load(id))!;
            if (latest.status !== 'starting') return snapshot(await refresh(latest));
            await sleep(20);
          }
          return snapshot(await refresh((await load(id))!));
        } catch {
          // Once published, local I/O failure cannot establish that launch had
          // no effect. Leave the reservation for later identity reconciliation.
          return snapshot({ ...record, status: 'unknown' });
        }
      };
      const result = start().finally(() => {
        starts.delete(id);
        startFingerprints.delete(id);
      });
      starts.set(id, result);
      startFingerprints.set(id, fingerprint);
      return result;
    },
    async read(id, scope, input = {}, signal) {
      const waitMs = input.waitMs ?? 0;
      if (!Number.isSafeInteger(waitMs) || waitMs < 0)
        throw new RuntimeError('INVALID_ARGUMENTS', 'waitMs must be a nonnegative integer');
      const startedAt = Date.now();
      const checkCancellation = () => {
        if (!input.yieldSignal?.aborted || signal?.reason !== input.yieldSignal.reason)
          signal?.throwIfAborted();
      };
      for (;;) {
        checkCancellation();
        const value = snapshot(await refresh(await scoped(id, scope)), input);
        checkCancellation();
        const remaining = waitMs - (Date.now() - startedAt);
        if (
          signal?.aborted ||
          value.status !== 'running' ||
          (!input.waitForExit && (value.stdout || value.stderr)) ||
          remaining <= 0
        )
          return value;
        await sleep(Math.min(25, remaining));
      }
    },
    async write(id, scope, input, executionKey) {
      validateScope(scope, executionKey);
      if (Buffer.byteLength(input.input ?? '') > 65536 || (input.input === undefined && !input.eof))
        throw new RuntimeError('INVALID_ARGUMENTS', 'Write requires input up to 64 KiB or explicit EOF');
      const record = await scoped(id, scope);
      try {
        return snapshot(await request(record, 'write', { ...input, executionKey }));
      } catch {
        throw new RuntimeError(
          'PROCESS_INPUT_UNKNOWN',
          'Input could not be confirmed; check the existing write outcome before sending more input',
        );
      }
    },
    async stop(id, scope) {
      return stopRecord(await scoped(id, scope));
    },
    async reconcileWrite(id, scope, executionKey) {
      validateScope(scope, executionKey);
      const record = await scoped(id, scope);
      const key = createHash('sha256').update(executionKey).digest('hex');
      return record.stdinApplied?.includes(key) ? snapshot(record) : undefined;
    },
    async reconcile(key, scope) {
      validateScope(scope, key);
      const record = await load(idFor(scope, key));
      return record ? snapshot(await refresh(record)) : undefined;
    },
    async recover(scope = {}) {
      return Promise.all((await list(scope)).map(async (record) => snapshot(await refresh(record))));
    },
    async stopRun(runId) {
      stoppedRuns.add(runId);
      await Promise.allSettled([...starts.values()]);
      return Promise.all((await list({ runId })).map(stopRecord));
    },
    async stopWorkspace(workingDirectory, includeDescendants = false) {
      await Promise.allSettled([...starts.values()]);
      const normalize = (directory: string) => {
        const resolved = path.resolve(directory);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      const target = normalize(workingDirectory);
      return Promise.all(
        (await list())
          .filter((record) => {
            const candidate = normalize(record.nativeWorkspace ?? record.cwd);
            return candidate === target || (includeDescendants && isContainedPath(target, candidate));
          })
          .map(stopRecord),
      );
    },
    async close() {
      closed = true;
      await Promise.allSettled([...starts.values()]);
      await Promise.all((await list()).map(stopRecord));
    },
  };
}

function validateScope(scope: ProcessScope, executionKey: string): void {
  if (
    ![scope.workspaceId, scope.runId, scope.agentId, executionKey].every(
      (value) => typeof value === 'string' && value.length > 0,
    )
  )
    throw new RuntimeError(
      'PROCESS_SCOPE_INVALID',
      'Process ownership requires workspace, run, agent and execution key',
    );
}

function snapshot(record: ProcessRecord, options: ProcessReadOptions = {}): ProcessSnapshot {
  const maxBytes = options.maxBytes ?? 8192;
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 65536 ||
    [options.stdoutOffset, options.stderrOffset].some(
      (value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0),
    )
  )
    throw new RuntimeError(
      'INVALID_ARGUMENTS',
      'Output offsets must be nonnegative integers; maxBytes must be 1..65536',
    );
  const stdout = Buffer.from(record.stdout, 'base64'),
    stderr = Buffer.from(record.stderr, 'base64');
  const outStart = Math.max(
    record.stdoutOffset,
    Math.min(options.stdoutOffset ?? record.stdoutOffset, record.stdoutOffset + stdout.length),
  );
  const errStart = Math.max(
    record.stderrOffset,
    Math.min(options.stderrOffset ?? record.stderrOffset, record.stderrOffset + stderr.length),
  );
  const out = stdout.subarray(outStart - record.stdoutOffset, outStart - record.stdoutOffset + maxBytes);
  const err = stderr.subarray(
    errStart - record.stderrOffset,
    errStart - record.stderrOffset + Math.max(0, maxBytes - out.length),
  );
  return {
    processId: record.processId,
    scope: record.scope,
    status: record.status,
    ...(record.pid === undefined ? {} : { pid: record.pid }),
    exitCode: record.exitCode,
    signal: record.signal,
    terminationConfirmed: record.terminationConfirmed,
    stdout: out.toString('utf8'),
    stderr: err.toString('utf8'),
    stdoutOffset: outStart,
    stderrOffset: errStart,
    nextStdoutOffset: outStart + out.length,
    nextStderrOffset: errStart + err.length,
    truncated:
      (options.stdoutOffset ?? 0) < record.stdoutOffset ||
      (options.stderrOffset ?? 0) < record.stderrOffset ||
      outStart + out.length < record.stdoutOffset + stdout.length ||
      errStart + err.length < record.stderrOffset + stderr.length,
    deadlineAt: record.deadlineAt,
    ...(record.capturedOutput ? { capturedOutput: record.capturedOutput } : {}),
    ...(record.stopReason ? { stopReason: record.stopReason } : {}),
    ...(record.startError ? { startError: record.startError } : {}),
    ...(record.exitedBeforeStop === undefined ? {} : { exitedBeforeStop: record.exitedBeforeStop }),
    ...(record.outputComplete === undefined ? {} : { outputComplete: record.outputComplete }),
  };
}

function request(
  record: ProcessRecord,
  action: string,
  input: Record<string, unknown> = {},
  timeoutMs = 2000,
): Promise<ProcessRecord> {
  if (!record.port) return Promise.reject(new Error('Supervisor endpoint unavailable'));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: record.port! });
    socket.setEncoding('utf8');
    const timer = setTimeout(() => socket.destroy(new Error('Supervisor timeout')), timeoutMs);
    let text = '';
    socket.once('error', reject);
    socket.once('connect', () =>
      socket.write(
        JSON.stringify({ processId: record.processId, token: record.token, action, ...input }) + '\n',
      ),
    );
    socket.on('data', (chunk) => {
      text += chunk.toString('utf8');
      if (Buffer.byteLength(text) > 1024 * 1024) {
        socket.destroy(new Error('Supervisor response too large'));
        return;
      }
      if (!text.includes('\n')) return;
      try {
        const response = JSON.parse(text.slice(0, text.indexOf('\n'))) as {
          token: string;
          record?: ProcessRecord;
          error?: string;
        };
        if (response.token !== record.token || (response.record && !sameReservation(record, response.record)))
          throw new RuntimeError('PROCESS_SUPERVISOR_MISMATCH', 'Supervisor identity mismatch');
        if (!response.record) throw new Error(response.error ?? 'Supervisor response is missing a record');
        resolve(response.record);
      } catch (error) {
        reject(error);
      }
      socket.destroy();
    });
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('Supervisor disconnected'));
    });
  });
}

async function runStopCommand(command: ProcessStopCommand, fallbackEnv: NodeJS.ProcessEnv): Promise<boolean> {
  const timeoutMs = command.timeoutMs ?? 6000;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command.program, [...command.args], {
        cwd: command.cwd ?? process.cwd(),
        env: command.env ?? fallbackEnv,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch {
      resolve(false);
      return;
    }
    const errChunks: Buffer[] = [];
    let errBytes = 0;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error on already exited child
      }
      finish(false);
    }, timeoutMs);
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < 4096) {
        const slice = chunk.subarray(0, 4096 - errBytes);
        errChunks.push(slice);
        errBytes += slice.length;
      }
    });
    child.once('error', () => finish(false));
    child.once('close', (code) => {
      const stderr = Buffer.concat(errChunks).toString('utf8');
      finish(code === 0 || /no such container|is not running/i.test(stderr));
    });
  });
}
