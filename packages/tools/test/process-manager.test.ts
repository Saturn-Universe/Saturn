import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import type { ToolContext } from '@saturn-universe/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { terminalManagedShellObservation } from './managed-shell-fixture.js';
import { CONTAINER_PROCESS_LAUNCH_SCRIPT, CONTAINER_PROCESS_STOP_SCRIPT } from '../src/container-sandbox.js';
import { createHostExecutionBackend } from '../src/execution-backend.js';
import { createProcessManager, processEnvironment } from '../src/process-manager.js';
import type { ProcessManager, ProcessScope, ProcessSnapshot } from '../src/process-manager.js';
import { ProcessOutput } from '../src/process-output.js';
import { createWorkspaceTools } from '../src/workspace.js';

vi.mock('../src/process-worker.js', async (importOriginal) => {
  const { processWorkerSource } = await importOriginal<typeof import('../src/process-worker.js')>();
  return {
    processWorkerSource:
      String.raw`
{
  const fs = require('node:fs');
  const filename = process.argv[1];
  const { executionKey } = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (executionKey === 'fault-terminal-rename') {
    const rename = fs.promises.rename.bind(fs.promises);
    fs.promises.rename = async (source, target) => {
      if (target === filename && JSON.parse(await fs.promises.readFile(source, 'utf8')).status === 'exited')
        throw Object.assign(new Error('fixture: journal destination is locked'), { code: 'EPERM' });
      return rename(source, target);
    };
  }
  if (executionKey === 'fault-first-read') {
    const socket = require('node:net').Socket.prototype;
    const end = socket.end;
    socket.end = function (chunk, ...args) {
      if (typeof chunk === 'string' && chunk.includes('"record":')) {
        socket.end = end;
        this.destroy(Object.assign(new Error('fixture: Host connection reset'), { code: 'ECONNRESET' }));
        return this;
      }
      return end.call(this, chunk, ...args);
    };
  }
  if (executionKey === 'fault-write-ack') {
    const socket = require('node:net').Socket.prototype;
    const end = socket.end;
    socket.end = function (chunk, ...args) {
      if (typeof chunk === 'string' && chunk.includes('"stdinApplied":')) {
        socket.end = end;
        this.destroy();
        return this;
      }
      return end.call(this, chunk, ...args);
    };
  }
  if (executionKey === 'fault-supervisor-close') {
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    cp.spawn = (...args) => {
      const child = spawn(...args);
      child.prependOnceListener('close', () => {
        throw Object.assign(new Error('fixture: unhandled close exception'), { code: 'EIO' });
      });
      return child;
    };
  }
  if (executionKey === 'slow-windows-taskkill') {
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    cp.spawn = (program, args, options) =>
      require('node:path').basename(program).toLowerCase() === 'taskkill.exe'
        ? spawn(process.execPath, ['-e', 'setTimeout(() => {process.kill(Number(process.argv[1]));}, 3300)', args[1]], options)
        : spawn(program, args, options);
  }
  if (executionKey === 'transient-windows-taskkill' || executionKey === 'uncertain-windows-taskkill') {
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    let calls = 0;
    cp.spawn = (program, args, options) => {
      if (require('node:path').basename(program).toLowerCase() !== 'taskkill.exe')
        return spawn(program, args, options);
      const kill = 'process.kill(Number(process.argv[1]));';
      const script = calls++ ? kill : (executionKey === 'uncertain-windows-taskkill' ? kill : '') + 'process.exit(1)';
      return spawn(process.execPath, ['-e', script, args[1]], options);
    };
  }
  if (executionKey === 'fault-windows-taskkill') {
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    cp.spawn = (program, args, options) =>
      ['taskkill.exe','pwsh.exe'].includes(require('node:path').basename(program).toLowerCase())
        ? spawn(process.execPath, ['-e', 'process.exit(1)'], options)
        : spawn(program, args, options);
  }
}
` + processWorkerSource,
  };
});

const managers: ProcessManager[] = [];
const directories: string[] = [];
const scope: ProcessScope = { workspaceId: 'workspace', runId: 'run', agentId: 'main' };
const windowsRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
const windowsSsh =
  process.platform === 'win32' && windowsRoot
    ? path.join(windowsRoot, 'System32', 'OpenSSH', 'ssh.exe')
    : undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  while (managers.length) await managers.pop()!.close();
  while (directories.length) {
    const directory = directories.pop()!;
    const relative = path.relative(path.resolve('.tmp'), path.resolve(directory));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('Unsafe fixture cleanup');
    // A detached supervisor can finish its final journal rename after close() observes exit.
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function fixture() {
  await mkdir(path.resolve('.tmp'), { recursive: true });
  const root = await mkdtemp(path.resolve('.tmp/process-manager-'));
  directories.push(root);
  const directory = path.join(root, 'processes');
  const manager = createProcessManager({ directory });
  managers.push(manager);
  return { root, directory, manager };
}

async function poll(
  manager: ProcessManager,
  id: string,
  predicate: (snapshot: ProcessSnapshot) => boolean,
  owner = scope,
  timeoutMs = 4000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await manager.read(id, owner, { maxBytes: 65536 });
    if (predicate(value)) return value;
    if (Date.now() >= deadline)
      throw new Error(
        `Process did not reach expected state: ${value.status}, stdoutOffset=${value.stdoutOffset}, stderr=${value.stderr}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

it('recovers a completed process and its output when Windows-style rename contention prevents replacing the journal', async () => {
  const { root, directory, manager } = await fixture();
  const key = 'fault-terminal-rename';
  const started = await manager.start(
    {
      program: process.execPath,
      args: ['-e', "console.log('DURABLE_OUTPUT'); process.exitCode = 7"],
      cwd: root,
    },
    scope,
    key,
  );
  const signalError = vi.fn();
  const replacement = createProcessManager({ directory, onSupervisorError: signalError });
  managers.push(replacement);
  expect(await poll(replacement, started.processId, (p) => p.status === 'exited')).toMatchObject({
    status: 'exited',
    exitCode: 7,
    stdout: 'DURABLE_OUTPUT\n',
    outputComplete: true,
  });
  const filename = path.join(directory, started.processId + '.json');
  expect(JSON.parse(await readFile(filename, 'utf8')).status).toBe('running');
  expect(JSON.parse(await readFile(filename + '.result', 'utf8'))).toMatchObject({
    status: 'exited',
    exitCode: 7,
  });
  expect(await replacement.reconcile(key, scope)).toMatchObject({ status: 'exited', exitCode: 7 });
  expect(signalError).toHaveBeenCalledExactlyOnceWith(
    started.processId,
    scope,
    key,
    expect.objectContaining({
      phase: 'publish-record',
      code: 'EPERM',
    }),
  );
}, 10_000);

it('rechecks the same supervisor after it drops a status response', async () => {
  const { root, manager } = await fixture();
  const started = await manager.start(
    {
      program: process.execPath,
      args: ['-e', "console.log('READY'); setInterval(() => {}, 1000)"],
      cwd: root,
    },
    scope,
    'fault-first-read',
  );
  expect(started.status).toBe('running');
  expect(await poll(manager, started.processId, (p) => p.stdout.includes('READY'))).toMatchObject({
    status: 'running',
    pid: started.pid,
  });
});

it('checks a lost stdin acknowledgement after restart without sending stdin again', async () => {
  const { root, directory, manager } = await fixture();
  const started = await manager.start(
    { program: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'], cwd: root },
    scope,
    'fault-write-ack',
  );
  const key = 'saturn:workspace:input-attempt';
  await expect(
    manager.write(started.processId, scope, { input: 'RETAINED\n', eof: true }, key),
  ).rejects.toMatchObject({ code: 'PROCESS_INPUT_UNKNOWN' });
  const replacement = createProcessManager({ directory });
  managers.push(replacement);
  const binding = createWorkspaceTools(root, false, { processManager: replacement }).find(
    ({ definition }) => definition.name === 'write_process',
  )!;
  const context = { ...scope, signal: new AbortController().signal } as ToolContext;
  const input = { process_id: started.processId };
  expect(binding.definition.supportsReconcile).toBe(true);
  await expect(binding.handler.reconcile!(key, context, input)).resolves.toMatchObject({
    kind: 'completed',
    result: { toolCallId: 'input-attempt', effect: 'applied' },
  });
  await expect(
    binding.handler.reconcile!('saturn:workspace:missing', context, input),
  ).resolves.toBeUndefined();
  await expect(
    binding.handler.reconcile!(key, { ...context, agentId: 'elsewhere' as ToolContext['agentId'] }, input),
  ).rejects.toMatchObject({ code: 'PROCESS_NOT_FOUND' });
  expect(await poll(replacement, started.processId, ({ status }) => status === 'exited')).toMatchObject({
    stdout: 'RETAINED\n',
  });
});

it('retains an observed exit and the original supervisor exception if output finalization is interrupted', async () => {
  const { root, directory, manager } = await fixture();
  const key = 'fault-supervisor-close';
  const bindings = createWorkspaceTools(root, false, { processManager: manager, streamlined: true });
  const invoke = async (name: string, input: Record<string, string | number>, executionKey: string) => {
    const { handler } = bindings.find(({ definition }) => definition.name === name)!;
    return handler.invoke(input, {
      ...scope,
      executionKey,
      workingDirectory: root,
      signal: new AbortController().signal,
      resources: await handler.resolveResources!(input, root),
    } as unknown as ToolContext);
  };
  const started = await invoke('shell', { command: 'echo PARTIAL_OUTPUT' }, key);
  expect(started.effect).toBe('applied');
  const observation = await terminalManagedShellObservation(started, (id) =>
    invoke('read_process', { process_id: id, wait_ms: 1000 }, 'read-partial-output'),
  );
  expect(observation.outcome).toMatchObject({
    status: 'error',
    error: { code: 'PROCESS_OUTPUT_INCOMPLETE', retryable: false },
    data: { exit_code: 0, output_complete: false, stdout: expect.stringContaining('PARTIAL_OUTPUT') },
  });
  const restarted = createProcessManager({ directory, onSupervisorError: vi.fn() });
  managers.push(restarted);
  const recovered = await restarted.reconcile(key, scope);
  expect(recovered).toMatchObject({ exitCode: 0, exitedBeforeStop: true, stopReason: 'supervisor-shutdown' });
  expect(
    JSON.parse(await readFile(path.join(directory, recovered!.processId + '.json'), 'utf8')),
  ).toMatchObject({
    supervisorError: {
      code: 'EIO',
      phase: 'supervisor-exception',
      message: 'fixture: unhandled close exception',
    },
  });
});

describe('host process environment', () => {
  it('canonicalizes PATH and excludes credentials and arbitrary variables', () => {
    expect(
      processEnvironment({ Path: 'fallback-path', OPENAI_API_KEY: 'fixture', CUSTOM_VARIABLE: 'fixture' }),
    ).toEqual({ PATH: 'fallback-path' });
    expect(processEnvironment({ PATH: 'canonical-path', Path: 'fallback-path' })).toEqual({
      PATH: 'canonical-path',
    });
  });

  it.runIf(process.platform === 'win32')('retains Windows startup variables regardless of key casing', () => {
    expect(
      processEnvironment({
        pAtH: 'bin',
        sYsTeMrOoT: 'windows',
        PROGRAMDATA: 'program-data',
        systemdrive: 'drive',
        UserProfile: 'profile',
        HomeDrive: 'home-drive',
        HomePath: 'home-path',
        AppData: 'app-data',
        LocalAppData: 'local-app-data',
        OpenAI_Api_Key: 'fixture',
        SATURN_TEST_PROVIDER_API_KEY: 'fixture',
      }),
    ).toEqual({
      PATH: 'bin',
      SystemRoot: 'windows',
      ProgramData: 'program-data',
      SystemDrive: 'drive',
      USERPROFILE: 'profile',
      HOMEDRIVE: 'home-drive',
      HOMEPATH: 'home-path',
      APPDATA: 'app-data',
      LOCALAPPDATA: 'local-app-data',
    });
  });

  it.skipIf(!windowsSsh || !existsSync(windowsSsh))(
    'starts Windows OpenSSH through the Host shell and managed process with filtered environments',
    async () => {
      const { root, directory, manager } = await fixture();
      const program = windowsSsh!;
      const credential = 'SATURN_TEST_PROVIDER_API_KEY';
      vi.stubEnv(credential, 'fixture');
      const host = createHostExecutionBackend((workingDirectory) => workingDirectory);
      // Use a direct local version query as a control for the shell path. No connection is made.
      const nativeStart = Date.now();
      const started = await manager.start({ program, args: ['-V'], cwd: root }, scope, 'ssh-managed');
      const result = await poll(manager, started.processId, ({ status }) => status === 'exited');
      const nativeMs = Date.now() - nativeStart;
      const shellStart = Date.now();
      const shell = await host.runCommand({
        ...host.shellInvocation(
          `if (Test-Path Env:${credential}) { exit 77 }; & '${program.replaceAll("'", "''")}' -V`,
        ),
        cwd: root,
        timeoutMs: 5000,
        signal: new AbortController().signal,
        output: new ProcessOutput(root, ['ssh-shell']),
        effect: 'none',
      });
      if (process.env.CI === 'true') {
        console.info('Windows local OpenSSH version probe', {
          nativeMs,
          nativeExitCode: result.exitCode,
          nativeVersionSeen: result.stderr.includes('OpenSSH_for_Windows'),
          shellMs: Date.now() - shellStart,
          shellOutcome: shell.outcome.status,
          shellError: shell.outcome.status === 'error' ? shell.outcome.error.code : null,
          shellExitCode: (shell.outcome.data as { exitCode?: number } | undefined)?.exitCode,
        });
      }
      expect(shell.outcome).toMatchObject({
        status: 'success',
        data: { exitCode: 0 },
        content: [{ type: 'text', text: expect.stringContaining('OpenSSH_for_Windows') }],
      });
      expect(result).toMatchObject({ exitCode: 0, stderr: expect.stringContaining('OpenSSH_for_Windows') });
      const { env } = JSON.parse(await readFile(path.join(directory, `${started.processId}.json`), 'utf8'));
      expect(env).not.toHaveProperty(credential);
    },
    12000,
  );
});

describe('durable process manager', () => {
  it('tolerates a delayed authenticated read without rewriting the journal, then stops without a read preflight', async () => {
    const { root, directory, manager } = await fixture();
    const started = await manager.start(
      {
        program: process.execPath,
        args: ['-e', "console.log('READY'); setInterval(() => {}, 1000)"],
        cwd: root,
      },
      scope,
      'delayed-control',
    );
    await poll(manager, started.processId, (value) => value.stdout.includes('READY'));
    const filename = path.join(directory, started.processId + '.json');
    const record = JSON.parse(await readFile(filename, 'utf8')) as { port: number };
    const actions: string[] = [];
    const sockets = new Set<net.Socket>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let input = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        input += chunk;
        if (!input.includes('\n')) return;
        socket.pause();
        const action = (JSON.parse(input.slice(0, input.indexOf('\n'))) as { action: string }).action;
        actions.push(action);
        const timer = setTimeout(
          () => {
            timers.delete(timer);
            const upstream = net.createConnection({ host: '127.0.0.1', port: record.port });
            sockets.add(upstream);
            upstream.on('close', () => sockets.delete(upstream));
            upstream.on('error', () => socket.destroy());
            socket.on('error', () => upstream.destroy());
            upstream.on('connect', () => upstream.write(input));
            upstream.pipe(socket);
          },
          action === 'read' ? 1000 : 0,
        );
        timers.add(timer);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await writeFile(
        filename,
        JSON.stringify({ ...record, port: (server.address() as net.AddressInfo).port }),
      );
      const journal = await readFile(filename, 'utf8');
      expect(await manager.read(started.processId, scope)).toMatchObject({ status: 'running' });
      expect(await readFile(filename, 'utf8')).toBe(journal);
      expect(await manager.stop(started.processId, scope)).toMatchObject({
        status: 'exited',
        terminationConfirmed: true,
      });
      expect(actions).toEqual(['read', 'stop']);
    } finally {
      for (const timer of timers) clearTimeout(timer);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15000);

  it('returns a live handle, survives caller cancellation and a new manager, and deduplicates start/input', async () => {
    const { root, directory, manager } = await fixture();
    const controller = new AbortController();
    const input = {
      program: process.execPath,
      args: [
        '-e',
        "console.log('READY'); process.stdin.on('data', data => process.stdout.write(data)); setInterval(() => {}, 1000)",
      ],
      cwd: root,
    };
    const [started, retried] = await Promise.all([
      manager.start(input, scope, 'start', controller.signal),
      manager.start(input, scope, 'start'),
    ]);
    expect(started.status).toBe('running');
    expect(retried.processId).toBe(started.processId);
    controller.abort();
    const before = await poll(manager, started.processId, (value) => value.stdout.includes('READY'));
    const restarted = createProcessManager({ directory });
    managers.push(restarted);
    expect(await restarted.recover(scope)).toMatchObject([
      { processId: started.processId, status: 'running' },
    ]);
    await Promise.all([
      restarted.write(started.processId, scope, { input: '你好_INPUT\n' }, 'input-1'),
      restarted.write(started.processId, scope, { input: '你好_INPUT\n' }, 'input-1'),
    ]);
    const output = await poll(restarted, started.processId, (value) => value.stdout.includes('你好_INPUT'));
    expect(output.stdout.match(/你好_INPUT/g)).toHaveLength(1);
    const page = await restarted.read(started.processId, scope, {
      stdoutOffset: before.nextStdoutOffset,
      stderrOffset: before.nextStderrOffset,
      waitMs: 100,
      maxBytes: 65536,
    });
    expect(page.stdout).toBe('你好_INPUT\n');
    expect(await restarted.reconcile('start', scope)).toMatchObject({
      processId: started.processId,
      status: 'running',
    });
    const stopped = await restarted.stop(started.processId, scope);
    expect(stopped).toMatchObject({ status: 'exited', terminationConfirmed: true, stopReason: 'requested' });
    expect(await manager.start(input, scope, 'start')).toMatchObject({
      processId: started.processId,
      status: 'exited',
    });
  });

  it('sends explicit EOF and captures final stdout/stderr without assuming descendant termination', async () => {
    const { root, manager } = await fixture();
    const started = await manager.start(
      {
        program: process.execPath,
        args: [
          '-e',
          "let text = ''; process.stdin.on('data', data => text += data); process.stdin.on('end', () => { console.log(text); console.error('ERR_END'); });",
        ],
        cwd: root,
      },
      scope,
      'eof-start',
    );
    await manager.write(started.processId, scope, { input: 'FINAL', eof: true }, 'eof-write');
    expect(await poll(manager, started.processId, (value) => value.status === 'exited')).toMatchObject({
      stdout: 'FINAL\n',
      stderr: 'ERR_END\n',
      exitCode: 0,
    });
  });

  it('rejects cross-workspace/run/agent handles and key conflicts, including concurrent starts', async () => {
    const { root, manager } = await fixture();
    const input = { program: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: root };
    const pending = manager.start(input, scope, 'unique-key');
    await expect(
      manager.start({ ...input, args: ['-e', 'process.exit(0)'] }, scope, 'unique-key'),
    ).rejects.toMatchObject({ code: 'PROCESS_KEY_CONFLICT' });
    const started = await pending;
    await expect(manager.read(started.processId, {} as ProcessScope)).rejects.toMatchObject({
      code: 'PROCESS_SCOPE_INVALID',
    });
    await expect(manager.stop(started.processId, {} as ProcessScope)).rejects.toMatchObject({
      code: 'PROCESS_SCOPE_INVALID',
    });
    for (const denied of [
      { ...scope, workspaceId: 'elsewhere' },
      { ...scope, runId: 'elsewhere' },
      { ...scope, agentId: 'elsewhere' },
    ]) {
      await expect(manager.read(started.processId, denied)).rejects.toMatchObject({
        code: 'PROCESS_NOT_FOUND',
      });
      await expect(manager.stop(started.processId, denied)).rejects.toMatchObject({
        code: 'PROCESS_NOT_FOUND',
      });
      await expect(manager.write(started.processId, denied, { input: 'x' }, 'denied')).rejects.toMatchObject({
        code: 'PROCESS_NOT_FOUND',
      });
    }
    await expect(manager.start({ ...input, args: [] }, scope, 'unique-key')).rejects.toMatchObject({
      code: 'PROCESS_KEY_CONFLICT',
    });
  });

  it('bounds retained output and paginates using byte offsets', async () => {
    const { root, manager } = await fixture();
    const started = await manager.start(
      {
        program: process.execPath,
        args: [
          '-e',
          "process.stdout.write('x'.repeat(300000)); process.stderr.write('ERR'); setInterval(() => {}, 1000)",
        ],
        cwd: root,
      },
      scope,
      'output',
    );
    await expect
      .poll(() => manager.read(started.processId, scope, { stdoutOffset: 299996, maxBytes: 6 }), {
        interval: 25,
        timeout: 4000,
      })
      .toMatchObject({ stdout: 'xxxx', stderr: 'ER', nextStdoutOffset: 300000, nextStderrOffset: 2 });
    const output = await manager.read(started.processId, scope);
    expect(output.truncated).toBe(true);
    expect(output.stdoutOffset).toBe(300000 - 256 * 1024);
  });

  it('does not trust a reused PID or restart an unverifiable durable reservation', async () => {
    const { root, directory, manager } = await fixture();
    const marker = path.join(root, 'starts.txt');
    const input = {
      program: process.execPath,
      args: [
        '-e',
        `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'started\\n'); console.log('READY'); setInterval(() => {}, 1000)`,
      ],
      cwd: root,
    };
    const started = await manager.start(input, scope, 'reserved');
    await poll(manager, started.processId, (value) => value.stdout.includes('READY'));
    await manager.stop(started.processId, scope);
    const filename = path.join(directory, started.processId + '.json');
    const record = JSON.parse(await readFile(filename, 'utf8'));
    await writeFile(
      filename,
      JSON.stringify({
        ...record,
        status: 'running',
        pid: process.pid,
        token: 'stale-token',
        terminationConfirmed: false,
      }),
    );
    const restarted = createProcessManager({ directory });
    managers.push(restarted);
    expect(await restarted.start(input, scope, 'reserved')).toMatchObject({
      status: 'unknown',
      terminationConfirmed: false,
    });
    expect(await restarted.stop(started.processId, scope)).toMatchObject({
      status: 'unknown',
      terminationConfirmed: false,
    });
    expect((await readFile(marker, 'utf8')).match(/started/g)).toHaveLength(1);
    expect(process.kill(process.pid, 0)).toBe(true);
  });

  it.each([10_000, null])(
    'enforces the Run deadline across manager replacement with timeout %s',
    async (timeoutMs) => {
      const { root, directory } = await fixture();
      // The deadline includes supervisor/target startup. Leave enough time for
      // those OS operations under concurrent Host tests, then allow the bounded
      // 3-second tree cleanup to finish before asserting its confirmed result.
      const runDeadline = Date.now() + 2500;
      const limited = createProcessManager({ directory, getRunDeadline: async () => runDeadline });
      managers.push(limited);
      const started = await limited.start(
        {
          program: process.execPath,
          args: ['-e', "console.log('DEADLINE_OUTPUT'); setInterval(() => {}, 1000)"],
          cwd: root,
          timeoutMs,
        },
        scope,
        'deadline',
      );
      expect(started.deadlineAt).toBe(runDeadline);
      const restarted = createProcessManager({ directory });
      managers.push(restarted);
      expect(
        await poll(restarted, started.processId, (value) => value.status === 'exited', scope, 8000),
      ).toMatchObject({
        terminationConfirmed: true,
        stopReason: 'deadline',
        stdout: 'DEADLINE_OUTPUT\n',
      });
    },
    15000,
  );

  it('stops descendants and restricts lifecycle cleanup to the requested Run', async () => {
    const { root, manager } = await fixture();
    const tree = await manager.start(
      {
        program: process.execPath,
        args: [
          '-e',
          "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' }); console.log('CHILD=' + child.pid); setInterval(() => {}, 1000);",
        ],
        cwd: root,
      },
      scope,
      'tree',
    );
    const otherScope = { ...scope, runId: 'other-run' };
    const other = await manager.start(
      { program: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: root },
      otherScope,
      'other',
    );
    const output = await poll(manager, tree.processId, (value) => value.stdout.includes('CHILD='));
    const childPid = Number(/CHILD=(\d+)/.exec(output.stdout)?.[1]);
    expect(await manager.stopRun(scope.runId)).toMatchObject([
      { processId: tree.processId, terminationConfirmed: true },
    ]);
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(await manager.read(other.processId, otherScope)).toMatchObject({ status: 'running' });
    await expect(
      manager.start({ program: process.execPath, args: [], cwd: root }, scope, 'after-end'),
    ).rejects.toMatchObject({ code: 'PROCESS_MANAGER_CLOSED' });
  });

  it('isolates damaged reservations during recovery and cleanup, and never relaunches their execution key', async () => {
    const { root, directory, manager } = await fixture();
    const input = { program: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: root };
    const started = await manager.start(input, scope, 'healthy');
    const corruptedId = createHash('sha256')
      .update(JSON.stringify([scope.workspaceId, scope.runId, scope.agentId, 'corrupted']))
      .digest('hex');
    await writeFile(path.join(directory, corruptedId + '.json'), '');
    const diagnostics: string[] = [];
    const restarted = createProcessManager({ directory, onRecordError: (id) => diagnostics.push(id) });
    managers.push(restarted);
    expect(await restarted.recover(scope)).toMatchObject([
      { processId: started.processId, status: 'running' },
    ]);
    expect(diagnostics).toContain(corruptedId);
    await expect(restarted.start(input, scope, 'corrupted')).rejects.toMatchObject({
      code: 'PROCESS_RECORD_INVALID',
    });
    expect(await restarted.stopRun(scope.runId)).toMatchObject([
      { processId: started.processId, terminationConfirmed: true },
    ]);
    expect(await readFile(path.join(directory, corruptedId + '.json'), 'utf8')).toBe('');
  });

  it('stops only the exact normalized workspace directory while preserving other services in the same Run', async () => {
    const { root, manager } = await fixture();
    const branch = path.join(root, 'branch');
    const nested = path.join(branch, 'nested');
    const sibling = path.join(root, 'branch-other');
    await mkdir(nested, { recursive: true });
    await mkdir(sibling);
    const input = { program: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] };
    const target = await manager.start({ ...input, cwd: branch }, scope, 'branch-service');
    const other = await manager.start({ ...input, cwd: nested }, scope, 'nested-service');
    const siblingService = await manager.start({ ...input, cwd: sibling }, scope, 'sibling-service');
    const supplied = path.join(branch, 'child', '..');
    const normalized = process.platform === 'win32' ? supplied.toUpperCase() : supplied;
    expect(await manager.stopWorkspace(normalized)).toMatchObject([
      { processId: target.processId, terminationConfirmed: true },
    ]);
    expect(await manager.read(other.processId, scope)).toMatchObject({ status: 'running' });
    const stoppedBranch = await manager.stopWorkspace(normalized, true);
    expect(stoppedBranch.find((value) => value.processId === other.processId)).toMatchObject({
      status: 'exited',
      terminationConfirmed: true,
    });
    expect(await manager.read(siblingService.processId, scope)).toMatchObject({ status: 'running' });
    const additional = await manager.start({ ...input, cwd: root }, scope, 'same-run-continues');
    expect(additional.status).toBe('running');
  });

  it.skipIf(process.platform !== 'win32')(
    'waits for a delayed Windows termination acknowledgement',
    { timeout: 15000 },
    async () => {
      const { root, manager } = await fixture();
      const started = await manager.start(
        { program: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: root },
        scope,
        'slow-windows-taskkill',
      );
      await expect(manager.stop(started.processId, scope)).resolves.toMatchObject({
        status: 'exited',
        terminationConfirmed: true,
      });
      expect(() => process.kill(started.pid!, 0)).toThrow();
    },
  );

  it.skipIf(process.platform !== 'win32').each([
    ['transient-windows-taskkill', true],
    ['uncertain-windows-taskkill', false],
  ] as const)('only retries while the original child is running (%s)', async (key, confirmed) => {
    const { root, manager } = await fixture();
    const started = await manager.start(
      { program: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: root },
      scope,
      key,
    );
    await expect(manager.stop(started.processId, scope)).resolves.toMatchObject({
      status: confirmed ? 'exited' : 'unknown',
      terminationConfirmed: confirmed,
    });
    expect(() => process.kill(started.pid!, 0)).toThrow();
  });

  it.skipIf(
    process.platform !== 'win32' ||
      !process.env.PATH?.split(path.delimiter).some(
        (dir) => path.isAbsolute(dir) && existsSync(path.join(dir, 'pwsh.exe')),
      ),
  )('stops a real Windows grandchild after a failed tree query', { timeout: 15000 }, async () => {
    const { root, manager } = await fixture();
    const pidFile = path.join(root, 'grandchild.pid');
    const script =
      "const sub=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{windowsHide:true,stdio:'ignore'});require('node:fs').writeFileSync('grandchild.pid',String(sub.pid));";
    const started = await manager.start(
      { program: process.execPath, args: ['-e', script], cwd: root },
      scope,
      'transient-windows-taskkill',
    );
    await expect.poll(() => readFile(pidFile, 'utf8').catch(() => ''), { timeout: 5000 }).toMatch(/^\d+$/);
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).not.toThrow();
    await expect(manager.stop(started.processId, scope)).resolves.toMatchObject({
      status: 'exited',
      terminationConfirmed: true,
    });
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
  });

  it.skipIf(process.platform !== 'win32' || !process.env.SATURN_WINDOWS_STOP_BENCH)(
    'stops two waves of sixteen managed Windows children',
    { timeout: 120000 },
    async () => {
      const times: number[] = [];
      let confirmed = 0;
      for (let wave = 0; wave < 2; wave++) {
        const { root, manager } = await fixture();
        const jobs = await Promise.all(
          Array.from({ length: 16 }, (_, i) =>
            manager.start(
              {
                program: process.execPath,
                args: ['-e', 'setInterval(()=>{},1000)'],
                cwd: root,
                timeoutMs: 30000,
              },
              scope,
              'batch-' + i,
            ),
          ),
        );
        await Promise.all(
          jobs.map(async (job) => {
            const start = performance.now();
            const ended = await manager.stop(job.processId, scope);
            times.push(performance.now() - start);
            if (ended.terminationConfirmed) confirmed++;
            expect(() => process.kill(job.pid!, 0)).toThrow();
          }),
        );
      }
      times.sort((a, b) => a - b);
      console.log(JSON.stringify({ confirmed, total: times.length, p50: times[15], p95: times[30] }));
      expect(confirmed).toBe(32);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'kills the direct child but preserves unknown tree status when Windows tree termination is unavailable',
    async () => {
      const { root, manager } = await fixture();
      const started = await manager.start(
        {
          program: process.execPath,
          args: ['-e', "console.log('FALLBACK'); setInterval(() => {}, 1000)"],
          cwd: root,
        },
        scope,
        'fault-windows-taskkill',
      );
      const stopped = await manager.stop(started.processId, scope);
      expect(stopped).toMatchObject({ status: 'unknown', terminationConfirmed: false });
      expect(() => process.kill(started.pid!, 0)).toThrow();
    },
  );

  it.skipIf(process.platform === 'win32')(
    'retains group ownership when the direct Unix process leaves descendants with closed pipes',
    async () => {
      const { root, manager } = await fixture();
      const started = await manager.start(
        {
          program: process.execPath,
          args: [
            '-e',
            "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); process.stdout.write('CHILD=' + child.pid + '\\n', () => process.exit(0));",
          ],
          cwd: root,
        },
        scope,
        'unix-orphan',
      );
      await poll(manager, started.processId, (value) => value.stdout.includes('CHILD='));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await manager.read(started.processId, scope)).toMatchObject({ status: 'running', exitCode: 0 });
      expect(await manager.stop(started.processId, scope)).toMatchObject({
        status: 'exited',
        terminationConfirmed: true,
      });
    },
  );

  it('remembers successful cleanup across restarts only for the same exited reservation', async () => {
    const { root, directory, manager } = await fixture();
    await mkdir(directory, { recursive: true });
    const processId = 'a'.repeat(64);
    const counter = path.join(root, 'count');
    const record = {
      version: 1,
      processId,
      scope,
      status: 'exited',
      token: 'first',
      terminationConfirmed: false,
      stdout: '',
      stderr: '',
      stdoutOffset: 0,
      stderrOffset: 0,
      cwd: root,
      env: processEnvironment(),
      stopCommand: {
        program: process.execPath,
        args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(counter)},'x')`],
      },
    };
    const save = () => writeFile(path.join(directory, processId + '.json'), JSON.stringify(record));
    await save();
    await manager.stopRun(scope.runId);
    await manager.close();
    const next = createProcessManager({ directory });
    expect((await next.recover())[0]?.terminationConfirmed).toBe(true);
    await next.stopRun(scope.runId);
    expect(await readFile(counter, 'utf8')).toBe('x');
    record.token = 'new';
    await save();
    expect((await next.recover())[0]?.terminationConfirmed).toBe(false);
    await next.close();
    expect(await readFile(counter, 'utf8')).toBe('xx');
  });

  it('executes stopCommand to terminate detached listener processes that survive wrapper exit', async () => {
    const { root, manager } = await fixture();
    const pidFile = path.join(root, 'detached-server.pid');
    const wrapperScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(
        "const net = require('node:net'); const fs = require('node:fs'); const s = net.createServer().listen(0, '127.0.0.1', () => { fs.writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, port: s.address().port })); });",
      )}, ${JSON.stringify(pidFile)}], { detached: true, windowsHide: true, stdio: 'ignore' });
      child.unref();
      console.log('WRAPPER_READY');
      setInterval(() => {}, 1000);
    `;
    const stopScript = `
      const fs = require('node:fs');
      const info = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
      try { process.kill(info.pid, 'SIGKILL'); } catch {}
      for (let i = 0; i < 40; i++) {
        try { process.kill(info.pid, 0); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
        catch { break; }
      }
    `;

    const started = await manager.start(
      {
        program: process.execPath,
        args: ['-e', wrapperScript],
        cwd: root,
        stopCommand: {
          program: process.execPath,
          args: ['-e', stopScript, pidFile],
          cwd: root,
          timeoutMs: 5000,
        },
      },
      scope,
      'detached-wrapper',
    );
    await poll(manager, started.processId, (value) => value.stdout.includes('WRAPPER_READY'));
    await expect
      .poll(async () => {
        try {
          JSON.parse(await readFile(pidFile, 'utf8'));
          return true;
        } catch {
          return false;
        }
      })
      .toBe(true);
    const info = JSON.parse(await readFile(pidFile, 'utf8')) as { pid: number; port: number };

    // Confirm the detached TCP listener is alive before stopping.
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: info.port }, () => {
        sock.destroy();
        resolve();
      });
      sock.once('error', reject);
    });

    const stopped = await manager.stop(started.processId, scope);
    expect(stopped).toMatchObject({ status: 'exited', terminationConfirmed: true });
    expect(() => process.kill(info.pid, 0)).toThrow();
    await expect(
      new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: info.port }, () => {
          sock.destroy();
          resolve();
        });
        sock.once('error', reject);
      }),
    ).rejects.toThrow();
  }, 15000);

  it.skipIf(process.platform === 'win32')(
    'cleans up container-style SIGTERM-ignoring process groups via CONTAINER_PROCESS_STOP_SCRIPT',
    async () => {
      const { root } = await fixture();
      const pidFile = path.join(root, 'container-proc.pid');
      const readyFile = path.join(root, 'server-ready.json');
      const token = 'testtoken0123456789abcd';
      const serverCode = `
        const net = require('node:net');
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        process.on('SIGTERM', () => {});
        const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
        const s = net.createServer().listen(0, '127.0.0.1', () => {
          fs.writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, childPid: child.pid, port: s.address().port }));
        });
      `;
      const launcher = spawn(
        '/bin/sh',
        ['-c', CONTAINER_PROCESS_LAUNCH_SCRIPT, '--', pidFile, process.execPath, '-e', serverCode, readyFile],
        {
          cwd: root,
          env: { ...process.env, SATURN_PROCESS_TOKEN: token },
          stdio: 'ignore',
        },
      );

      await expect
        .poll(async () => {
          try {
            JSON.parse(await readFile(readyFile, 'utf8'));
            return true;
          } catch {
            return false;
          }
        })
        .toBe(true);
      const info = JSON.parse(await readFile(readyFile, 'utf8')) as {
        pid: number;
        childPid: number;
        port: number;
      };

      const stopExit = await new Promise<number | null>((resolve, reject) => {
        const stopper = spawn('/bin/sh', ['-c', CONTAINER_PROCESS_STOP_SCRIPT, '--', pidFile, token], {
          cwd: root,
          stdio: 'ignore',
        });
        stopper.once('error', reject);
        stopper.once('close', resolve);
      });
      expect(stopExit).toBe(0);
      await new Promise<void>((resolve) => {
        if (launcher.exitCode !== null || launcher.signalCode !== null) resolve();
        else launcher.once('close', () => resolve());
      });
      expect(() => process.kill(info.pid, 0)).toThrow();
      expect(() => process.kill(info.childPid, 0)).toThrow();
    },
    15000,
  );
});
