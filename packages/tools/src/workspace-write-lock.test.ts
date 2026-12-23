import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentId,
  AgentSessionId,
  AttemptId,
  JsonValue,
  RunId,
  SessionId,
  ToolContext,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostExecutionBackend, createWorkspaceTools } from './index.js';
import { createProcessManager } from './process-manager.js';
import type { ProcessManager, ProcessSnapshot } from './process-manager.js';
import { ToolLocks } from './workspace.js';

const tempDirs: string[] = [];
const fileLink = vi.hoisted(() => ({
  onPrepared: undefined as (() => void) | undefined,
  beforeLink: undefined as ((target: string) => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async lstat(file: string) {
      const info = await fs.lstat(file);
      if (fileLink.onPrepared && /^\.saturn-(write|edit)-/.test(path.basename(file))) fileLink.onPrepared();
      return info;
    },
    async link(source: string, target: string) {
      await fileLink.beforeLink?.(target);
      return fs.link(source, target);
    },
  };
});

afterEach(async () => {
  fileLink.onPrepared = undefined;
  fileLink.beforeLink = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it('removes cancelled multi-path waiters without releasing a quarantined holder', async () => {
  const writes = new ToolLocks();
  const lifetime = new AbortController();
  const first = await writes.acquire(['a'], lifetime.signal);
  const combined = new AbortController();
  const queued = writes.acquire(['a', 'b'], combined.signal);
  const next = writes.acquire(['a'], lifetime.signal);
  combined.abort();
  await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
  const independent = await writes.acquire(['b'], lifetime.signal);
  independent.release();
  first.quarantine();
  await expect(next).rejects.toMatchObject({ code: 'WORKSPACE_WRITE_BUSY' });
  await expect(writes.acquire(['a'], lifetime.signal)).rejects.toMatchObject({
    code: 'WORKSPACE_WRITE_BUSY',
  });
  first.release();
  const resumed = await writes.acquire(['a'], lifetime.signal);
  resumed.release();
});

it('releases the workspace after an untracked synchronous Host shell times out', async () => {
  const root = await makeTempDir('untracked-host-shell-');
  const backend = createHostExecutionBackend(() => root);
  backend.runCommand = async () => ({
    effect: 'unknown',
    outcome: {
      status: 'error',
      error: { code: 'TIMEOUT', message: 'Could not confirm Host process termination', retryable: false },
      data: { terminationConfirmed: false },
    },
  });
  const tools = createWorkspaceTools(root, false, { executionBackend: backend });
  const context = workerContext(root, 'worker');
  const invoke = async (name: string, input: JsonValue) => {
    const tool = tools.find(({ definition }) => definition.name === name)!;
    const resources = await tool.handler.resolveResources!(input, root, context);
    return tool.handler.invoke(input, { ...context, resources });
  };
  await expect(invoke('shell', { command: 'echo fixture' })).resolves.toMatchObject({
    effect: 'unknown',
    outcome: { error: { code: 'TIMEOUT' } },
  });
  await expect(invoke('write_file', { path: 'released.txt', content: 'released' })).resolves.toMatchObject({
    outcome: { status: 'success' },
  });
});

it.each(['background probe', 'explicit stop'] as const)(
  'unblocks the workspace after %s confirms a cancelled shell has stopped',
  async (confirmation) => {
    const root = await makeTempDir('cancelled-shell-lock-');
    const base = createProcessManager({ directory: path.join(root, '.test-processes') });
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const processId = 'f'.repeat(64);
    let confirmed = false;
    const snapshot = (
      scope: ProcessSnapshot['scope'],
      status: ProcessSnapshot['status'],
    ): ProcessSnapshot => ({
      processId,
      scope,
      status,
      exitCode: null,
      signal: null,
      terminationConfirmed: confirmed,
      stdout: '',
      stderr: '',
      stdoutOffset: 0,
      stderrOffset: 0,
      nextStdoutOffset: 0,
      nextStderrOffset: 0,
      truncated: false,
      deadlineAt: null,
    });
    let stops = 0;
    const processManager: ProcessManager = {
      ...base,
      async start(_input, scope) {
        return snapshot(scope, 'running');
      },
      async read(_id, scope, options, signal) {
        if (options?.waitForExit) {
          markReadStarted();
          return new Promise((_, reject) => {
            if (signal?.aborted) reject(signal.reason);
            else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return snapshot(scope, confirmed ? 'exited' : 'unknown');
      },
      async stop(_id, scope) {
        if (++stops === 2) confirmed = true;
        return snapshot(scope, confirmed ? 'exited' : 'unknown');
      },
    };
    const tools = createWorkspaceTools(root, false, { streamlined: true, processManager });
    const context = workerContext(root, 'same-worker');
    const invoke = async (name: string, input: JsonValue, signal = context.signal) => {
      const tool = tools.find(({ definition }) => definition.name === name)!;
      const resources = await tool.handler.resolveResources!(input, root, context);
      return tool.handler.invoke(input, { ...context, resources, signal });
    };
    const controller = new AbortController();
    const shell = invoke('shell', { command: 'echo fixture' }, controller.signal);
    try {
      await readStarted;
      controller.abort();
      expect(await shell).toMatchObject({ effect: 'unknown', outcome: { status: 'cancelled' } });
      const write = () => invoke('write_file', { path: 'released.txt', content: 'released' });
      expect(await write()).toMatchObject({ outcome: { error: { code: 'WORKSPACE_WRITE_BUSY' } } });
      if (confirmation === 'explicit stop') {
        expect(await invoke('stop_process', { process_id: processId })).toMatchObject({
          outcome: { status: 'success' },
        });
      } else {
        confirmed = true;
      }
      await expect.poll(async () => (await write()).outcome.status, { timeout: 3000 }).toBe('success');
    } finally {
      confirmed = true;
      controller.abort();
      await shell.catch(() => {});
    }
  },
);

it('holds every patch target during I/O and lets unrelated files be written', async () => {
  const root = await makeTempDir('patch-lock-');
  const tools = createWorkspaceTools(root, false, { patchTools: true, phase2: true });
  const patch = tools.find(({ definition }) => definition.name === 'apply_patch')!;
  const write = tools.find(({ definition }) => definition.name === 'write_file')!;
  const invoke = async (tool: typeof patch, input: JsonValue, member: string) => {
    const context = workerContext(root, member);
    const resources = await tool.handler.resolveResources!(input, root, context);
    return tool.handler.invoke(input, { ...context, resources });
  };
  let held = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  fileLink.beforeLink = async (target) => {
    if (path.basename(target) !== 'held.txt') return;
    held = true;
    await gate;
  };
  const patching = invoke(
    patch,
    {
      input:
        '*** Begin Patch\n*** Add File: held.txt\n+first\n*** Add File: reserved.txt\n+second\n*** End Patch',
    },
    'patcher',
  );
  const writes: Promise<unknown>[] = [];
  try {
    await expect.poll(() => held).toBe(true);
    const conflicting = invoke(write, { path: './reserved.txt', content: 'conflict' }, 'conflicting');
    const independent = invoke(write, { path: 'independent.txt', content: 'independent' }, 'independent');
    writes.push(conflicting, independent);
    await expect
      .poll(() => readFile(path.join(root, 'independent.txt'), 'utf8').catch(() => ''))
      .toBe('independent');
    await expect(readFile(path.join(root, 'reserved.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    release();
    await expect(patching).resolves.toMatchObject({ outcome: { status: 'success' } });
    await expect(conflicting).resolves.toMatchObject({
      outcome: { status: 'error', error: { code: 'FILE_READ_REQUIRED' } },
    });
    await expect(independent).resolves.toMatchObject({ outcome: { status: 'success' } });
    await expect(readFile(path.join(root, 'reserved.txt'), 'utf8')).resolves.toBe('second\n');
  } finally {
    release();
    await Promise.allSettled([patching, ...writes]);
  }
});

it.each(['project', 'assets'])('serializes overlapping %s assignments', async (location) => {
  const root = await makeTempDir('host-scoped-write-lock-');
  const base = location === 'project' ? root : await makeTempDir('external-assets-');
  const scope = new Map([
    ['sess-a', path.join(base, 'task-a')],
    ['sess-peer', path.join(base, 'task-a')],
    ['sess-child', path.join(base, 'task-a', 'child')],
    ['sess-b', path.join(base, 'task-b')],
  ]);
  await Promise.all([...scope.values()].map((directory) => mkdir(directory, { recursive: true })));
  const executionBackend = createHostExecutionBackend(
    (workingDirectory) => workingDirectory,
    (target) => {
      const effectiveRoot = scope.get(target?.agentSessionId ?? '');
      return effectiveRoot ? { effectiveRoot, hostWorkspaceRoot: root } : undefined;
    },
  );
  const tools = createWorkspaceTools(root, false, {
    executionBackend,
    streamlined: true,
    compactFiles: true,
  });
  const write = tools.find(({ definition }) => definition.name === 'write_file')!;
  const invoke = async (member: string, filename: string) => {
    const context = workerContext(root, member, scope.get(`sess-${member}`));
    const input = { path: filename, content: member };
    const resources = await write.handler.resolveResources!(input, root, context);
    return write.handler.invoke(input, { ...context, resources });
  };
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  fileLink.beforeLink = async (target) => {
    if (path.basename(target) !== 'hold.txt') return;
    held = true;
    await blocked;
  };
  const first = invoke('a', 'hold.txt');
  const writes: Promise<unknown>[] = [first];
  try {
    await expect.poll(() => held).toBe(true);
    const start = tools.find(({ definition }) => definition.name === 'start_process')!;
    const processInput = { program: process.execPath, args: [] };
    await expect(
      start.handler.resolveResources!(processInput, root, workerContext(root, 'child')),
    ).resolves.toEqual([await realpath(process.execPath), await realpath(scope.get('sess-child')!)]);
    const peer = invoke('peer', 'peer.txt');
    const child = invoke('child', 'child.txt');
    const sibling = invoke('b', 'sibling.txt');
    writes.push(peer, child, sibling);
    await expect(sibling).resolves.toMatchObject({ outcome: { status: 'success' } });
    await expect(readFile(path.join(scope.get('sess-b')!, 'sibling.txt'), 'utf8')).resolves.toBe('b');
    const peerFile = path.join(scope.get('sess-a')!, 'peer.txt');
    await expect(readFile(peerFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const childFile = path.join(scope.get('sess-child')!, 'child.txt');
    await expect(readFile(childFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    release();
    await expect(first).resolves.toMatchObject({ outcome: { status: 'success' } });
    await expect(peer).resolves.toMatchObject({ outcome: { status: 'success' } });
    await expect(readFile(peerFile, 'utf8')).resolves.toBe('peer');
    await expect(child).resolves.toMatchObject({ outcome: { status: 'success' } });
    await expect(readFile(childFile, 'utf8')).resolves.toBe('child');
  } finally {
    release();
    await Promise.allSettled(writes);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(path.resolve('.tmp'), { recursive: true });
  const dir = await mkdtemp(path.resolve('.tmp', prefix));
  tempDirs.push(dir);
  return dir;
}

function workerContext(root: string, member: string, assigned?: string): ToolContext {
  return {
    workspaceId: 'ws-1' as WorkspaceId,
    sessionId: 'sess-1' as SessionId,
    runId: 'run-1' as RunId,
    agentId: `agent-${member}` as AgentId,
    agentSessionId: `sess-${member}` as AgentSessionId,
    turnId: `turn-${member}` as TurnId,
    attemptId: `att-${member}` as AttemptId,
    executionKey: `exec-${member}`,
    workingDirectory: root,
    signal: new AbortController().signal,
    logger: { info: () => {}, error: () => {} },
    fileSnapshots: new Map(),
    ...(assigned ? { workspaceWriteDirectory: assigned } : {}),
  };
}

// Long enough that a queued write would visibly wait behind it.
const HOLD_MS = 1500;
const holdCommand =
  process.platform === 'win32' ? `Start-Sleep -Milliseconds ${HOLD_MS}` : `sleep ${HOLD_MS / 1000}`;

describe('workspace write queue for Host workers with assigned subpaths', () => {
  async function setup() {
    const root = await makeTempDir('write-lock-');
    await mkdir(path.join(root, 'tasks', 'a'), { recursive: true });
    await mkdir(path.join(root, 'tasks', 'b'), { recursive: true });
    const tools = new Map(
      createWorkspaceTools(root, false, { phase2: true }).map((t) => [t.definition.name, t]),
    );
    const invoke = async (name: string, input: Record<string, JsonValue>, context: ToolContext) => {
      const tool = tools.get(name)!;
      const resources = await tool.handler.resolveResources!(input, root, context);
      return tool.handler.invoke(input, { ...context, resources });
    };
    const a = workerContext(root, 'a', path.join(root, 'tasks', 'a'));
    const b = workerContext(root, 'b', path.join(root, 'tasks', 'b'));
    return { root, invoke, a, b };
  }

  async function timedWriteWhileShellRuns(shellInput: Record<string, JsonValue>) {
    const { root, invoke, a, b } = await setup();
    const shell = invoke('shell', shellInput, a);
    await new Promise((resolve) => setTimeout(resolve, 300)); // let the shell take its queue slot
    const started = Date.now();
    const write = await invoke('write_file', { path: 'tasks/b/notes.md', content: 'from b\n' }, b);
    const waitedMs = Date.now() - started;
    expect(await shell).toMatchObject({ outcome: { status: 'success' } });
    expect(write).toMatchObject({ effect: 'applied', outcome: { status: 'success' } });
    expect(await readFile(path.join(root, 'tasks', 'b', 'notes.md'), 'utf8')).toBe('from b\n');
    return waitedMs;
  }

  it('does not make another worker wait when a worker shell omits cwd', async () => {
    const waitedMs = await timedWriteWhileShellRuns({ command: holdCommand, timeout_ms: 30_000 });
    expect(waitedMs).toBeLessThan(HOLD_MS - 500);
  });

  it('still queues behind a shell whose explicit cwd covers the other worker', async () => {
    const waitedMs = await timedWriteWhileShellRuns({ command: holdCommand, cwd: '.', timeout_ms: 30_000 });
    expect(waitedMs).toBeGreaterThanOrEqual(HOLD_MS - 500);
  });

  it("keeps a worker's own writes queued behind its cwd-less shell", async () => {
    const { invoke, a } = await setup();
    const shell = invoke('shell', { command: holdCommand, timeout_ms: 30_000 }, a);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    await invoke('write_file', { path: 'tasks/a/notes.md', content: 'from a\n' }, a);
    expect(Date.now() - started).toBeGreaterThanOrEqual(HOLD_MS - 500);
    await shell;
  });
});

describe('single file cancellation evidence', () => {
  it.each(['write_file', 'edit_file'])(
    'keeps the original target when %s stops after preparing',
    async (name) => {
      const root = await makeTempDir('prepared-');
      const tools = createWorkspaceTools(root, false, { phase2: true });
      const controller = new AbortController();
      const context = { ...workerContext(root, 'main'), signal: controller.signal };
      const invoke = async (toolName: string, input: JsonValue) => {
        const tool = tools.find((t) => t.definition.name === toolName)!;
        const resources = await tool.handler.resolveResources!(input, root, context);
        return tool.handler.invoke(input, { ...context, resources });
      };
      const edit = name === 'edit_file';
      const target = edit ? 'text.txt' : 'new/text.txt';
      if (edit) await invoke('write_file', { path: target, content: 'old' });
      fileLink.onPrepared = () => controller.abort();
      const result = await invoke(
        name,
        edit ? { path: target, old_text: 'old', new_text: 'new' } : { path: target, content: 'new' },
      ).catch(() => 'threw');
      expect(await readFile(path.join(root, target), 'utf8').catch(() => null)).toBe(edit ? 'old' : null);
      expect(await readdir(path.dirname(path.join(root, target)))).toEqual(edit ? ['text.txt'] : []);
      expect(result).toMatchObject({
        effect: edit ? 'none' : 'applied',
        outcome: {
          status: 'cancelled',
          error: { message: expect.stringContaining(edit ? 'unchanged' : 'parent') },
        },
      });
    },
  );
  it('cancels a queued writer without releasing the in-flight file lock', async () => {
    const root = await makeTempDir('queued-');
    const tool = createWorkspaceTools(root, false, { phase2: true }).find(
      (t) => t.definition.name === 'write_file',
    )!;
    const input = { path: 'target.txt', content: 'first' };
    const run = async (member: string, signal: AbortSignal) => {
      const context = { ...workerContext(root, member), signal };
      const resources = await tool.handler.resolveResources!(input, root, context);
      return tool.handler.invoke(input, { ...context, resources });
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    fileLink.beforeLink = async () => {
      held = true;
      await gate;
    };
    const acquire = vi.spyOn(ToolLocks.prototype, 'acquire');
    const first = run('a', new AbortController().signal);
    try {
      await expect.poll(() => held).toBe(true);
      const controller = new AbortController();
      const queued = run('b', controller.signal);
      await expect.poll(() => acquire.mock.calls.length).toBe(2);
      controller.abort();
      expect(await queued).toMatchObject({ effect: 'none', outcome: { status: 'cancelled' } });
      await expect(readFile(path.join(root, input.path))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      acquire.mockRestore();
      release();
      await first;
    }
    expect(await readFile(path.join(root, input.path), 'utf8')).toBe('first');
  });
  it('keeps commit evidence when snapshot recording fails after link', async () => {
    const root = await makeTempDir('committed-');
    const tool = createWorkspaceTools(root, false, { phase2: true }).find(
      (t) => t.definition.name === 'write_file',
    )!;
    const controller = new AbortController();
    const context = { ...workerContext(root, 'main'), signal: controller.signal };
    const input = { path: 'target.txt', content: 'new' };
    const resources = await tool.handler.resolveResources!(input, root, context);
    fileLink.beforeLink = async () => controller.abort();
    vi.spyOn(context.fileSnapshots!, 'set').mockImplementation(() => {
      throw new Error('snapshot failed');
    });
    const result = await tool.handler.invoke(input, { ...context, resources }).catch(() => 'threw');
    expect(await readFile(path.join(root, input.path), 'utf8')).toBe('new');
    expect(result).toMatchObject({
      effect: 'applied',
      outcome: { status: 'success', data: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } },
    });
  });
});
