import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import path from 'node:path';
import { it, expect, describe } from 'vitest';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  modelFixture,
  nativeResponse,
  textItem,
  callItem,
  reasoningItem,
} from './fixtures/responses-fixtures.js';
import { config } from './fixtures/event-fixtures.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { openSqliteStore } from '@saturn-universe/storage';
import { resolveHostEndpoint, workspaceConfigPath } from '@saturn-universe/protocol';
import { request, terminalLease } from '../apps/cli/dist/client.js';
import type { CliOutput } from '../apps/cli/src/results.js';
import { parseProviderCatalog, formatProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';

const { followCli, invokeCli } = await import(
  pathToFileURL(path.resolve('tests/fixtures/cli-process-fixture.mjs')).href
);
const { hostCommand } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);
const { observeHost } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-observer.mjs')).href
);

it.each(['exception', 'rejection'])(
  'records late IPC errors and a fatal %s before the Host exits',
  async (kind) => {
    const root = await mkdtemp(path.resolve('.tmp/host-crash-'));
    const preload = path.join(root, 'crash.cjs');
    await writeFile(
      preload,
      `
      const { Server } = require('node:net');
      const listen = Server.prototype.listen;
      const servers = [];
      Server.prototype.listen = function (address, ...args) {
        if (typeof address === 'string') servers.push(this);
        return listen.call(this, address, ...args);
      };
      const write = process.stdout.write;
      process.stdout.write = function (chunk, ...args) {
        if (String(chunk).includes('"ready":true')) setImmediate(() => {
          for (const server of servers) server.emit('error', Object.assign(new Error('late IPC test'), {
            code: 'TEST_IPC_FAILURE',
          }));
          const error = Object.assign(new Error('fatal Host test'), { code: 'TEST_HOST_CRASH' });
          if (${JSON.stringify(kind)} === 'exception') throw error;
          Promise.reject(error);
        });
        return write.call(this, chunk, ...args);
      };
    `,
    );

    await expect(
      promisify(execFile)(process.execPath, ['--require', preload, 'apps/runtime-host/dist/index.js', root], {
        env: fixtureProcessEnvironment(),
        timeout: 15000,
        windowsHide: true,
      }),
    ).rejects.toMatchObject({ code: 1 });

    const log = await readFile(path.join(workspaceDataDir(root), 'host-diagnostics.jsonl'), 'utf8');
    const records = log
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const endpoints = [
      resolveHostEndpoint(root).endpoint,
      resolveHostEndpoint(root, { gateway: true }).endpoint,
    ];
    expect(records.filter(({ code }) => code === 'TEST_IPC_FAILURE')).toEqual(
      endpoints.map((endpoint) =>
        expect.objectContaining({ endpoint, stack: expect.stringContaining('late IPC test') }),
      ),
    );
    expect(records.filter(({ code }) => code === 'TEST_HOST_CRASH')).toEqual([
      expect.objectContaining({
        origin: kind === 'exception' ? 'uncaughtException' : 'unhandledRejection',
        stack: expect.stringContaining('fatal Host test'),
      }),
    ]);
    if (process.platform !== 'win32')
      for (const endpoint of endpoints)
        await expect(lstat(endpoint)).rejects.toMatchObject({ code: 'ENOENT' });
  },
  20000,
);

describe('Host restart and recovery', () => {
  const execute = promisify(execFile);
  // Leave time to observe the recovered Run before its real deadline on slower Windows hosts.
  const restartTimeScale = process.platform === 'win32' ? 3 : 1;
  function startHost(root: string, configPath: string) {
    const child = spawn(process.execPath, ['apps/runtime-host/dist/index.js', root, '--config', configPath], {
      cwd: path.resolve('.'),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...fixtureProcessEnvironment(),
        SATURN_FIXTURE_KEY: 'fixture-test-key',
      },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const ready = new Promise<{ epoch: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Host timeout: ' + stderr));
      }, 15000);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error(stderr));
      });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += String(chunk);
        if (output.includes('\n')) {
          clearTimeout(timer);
          resolve(JSON.parse(output.split('\n')[0]!));
        }
      });
    });
    return {
      child,
      ready,
      exited,
      get stderr() {
        return stderr;
      },
    };
  }
  async function ipc(root: string, command: unknown, commandId = randomUUID()) {
    const reply = await request(root, command, commandId, 15000);
    if (!reply.ok) throw reply.error;
    return { ...reply, result: reply.result as Record<string, unknown> };
  }
  async function until<T>(read: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
    const end = Date.now() + 15000;
    let value: T;
    do {
      value = await read();
      if (predicate(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 15));
    } while (Date.now() < end);
    throw new Error('Timed out: ' + JSON.stringify(value));
  }
  async function untilWithin<T>(
    read: () => Promise<T>,
    predicate: (value: T) => boolean,
    timeoutMs: number,
  ): Promise<T> {
    const end = Date.now() + timeoutMs;
    let value: T;
    do {
      value = await read();
      if (predicate(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 15));
    } while (Date.now() < end);
    throw new Error('Timed out after ' + timeoutMs + 'ms: ' + JSON.stringify(value));
  }
  async function harness(
    model?: Parameters<typeof modelFixture>[0],
    counter: { approval: 'ask' | 'allow' | 'deny'; holdAfterApply?: boolean } = { approval: 'ask' },
    {
      manualToolReview = false,
      idleTimeoutMs,
      ...limits
    }: { wallTimeMs?: number; manualToolReview?: boolean; idleTimeoutMs?: number } = {},
  ) {
    const root = await mkdtemp(path.resolve('.tmp/m2-host-'));
    const fixture = await modelFixture(model);
    const configPath = path.join(root, 'runtime-config.toml');
    await writeFile(
      configPath,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'fixture',
          ...(idleTimeoutMs && { host: { idle_timeout_ms: idleTimeoutMs } }),
          profiles: {
            fixture: {
              provider_id: 'fixture',
              revision: '1',
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: 'fixed',
              credential_ref: 'env:SATURN_FIXTURE_KEY',
              capabilities: fixture.profile.models.fixed,
            },
          },
          counter,
        }),
      ),
      'utf8',
    );
    let owner = startHost(root, configPath);
    await owner.ready;
    const w = await ipc(root, { type: 'workspace.create', rootUri: pathToFileURL(root).href });
    const s = await ipc(root, {
      type: 'session.create',
      workspaceId: w.result.workspaceId,
      title: 'M2 subprocess',
    });
    const submit = () =>
      ipc(root, {
        type: 'run.submit',
        input: {
          workspaceId: w.result.workspaceId,
          sessionId: s.result.sessionId,
          content: [{ type: 'text', text: 'task' }],
          config: {
            ...config,
            limits: { ...config.limits, maxTotalTokens: 1000000, modelTimeoutMs: 5000, ...limits },
            retry: {
              ...config.retry,
              baseDelayMs: 1,
              maxDelayMs: 2,
              ...(manualToolReview ? { toolOutcomePolicy: 'manual_review' } : {}),
            },
          },
        },
      });
    return {
      root,
      configPath,
      fixture,
      submit,
      sessionId: String(s.result.sessionId),
      get owner() {
        return owner;
      },
      query: (runId: unknown) => ipc(root, { type: 'run.query', runId }),
      async crash() {
        owner.child.kill('SIGKILL');
        await owner.exited;
      },
      async restart() {
        owner = startHost(root, configPath);
        return owner.ready;
      },
      async shutdown() {
        const status = await ipc(root, { type: 'host.status' });
        expect(status.result.driverFailures).toEqual([]);
        await ipc(root, { type: 'host.shutdown' });
        expect(await owner.exited).toBe(0);
        expect(owner.stderr).toBe('');
      },
      async close() {
        if (owner.child.exitCode === null && owner.child.signalCode === null) {
          owner.child.kill('SIGKILL');
          await owner.exited;
        }
        await fixture.close();
      },
    };
  }

  it('checkpoints on idle, ignores status probes and exits after the opt-in timeout', async () => {
    const root = await mkdtemp(path.resolve('.tmp/idle-host-'));
    const file = path.join(root, 'host.toml');
    await writeFile(file, 'version = 1\n[host]\nidle_timeout_ms = 700\n');
    const owner = startHost(root, file);
    try {
      await owner.ready;
      const probe = async () => (await ipc(root, { type: 'host.status' })).result;
      const first = await probe();
      expect(first.idleTimeoutMs).toBe(700);
      const later = await until(probe, (s) => !!s.idleWal);
      expect(later.lastActivityAt).toEqual(first.lastActivityAt);
      expect(later.idleWal).toMatchObject({
        busy: 0,
        log: expect.any(Number),
        checkpointed: expect.any(Number),
      });
      expect(await owner.exited).toBe(0);
    } finally {
      if (owner.child.exitCode === null) owner.child.kill();
    }
  }, 20000);

  it('protects pending approvals across idle timeout and recovery', async () => {
    const f = await harness(
      () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }),
      { approval: 'ask' },
      { idleTimeoutMs: 500 },
    );
    try {
      const task = await f.submit();
      await until(
        () => f.query(task.result.runId),
        (r) => r.result.status === 'paused',
      );
      for (const epoch of [1, 2]) {
        if (epoch === 2) {
          await f.crash();
          await f.restart();
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect((await ipc(f.root, { type: 'host.status' })).result).toMatchObject({
          epoch,
          idleBlocker: 'approval',
        });
      }
      expect(f.fixture.requests).toHaveLength(1);
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 30000);

  it('keeps a shared Host until the last local terminal explicitly exits', async () => {
    const root = await mkdtemp(path.resolve('.tmp/exit-policy-'));
    const configPath = path.join(root, 'host.toml');
    await writeFile(configPath, 'version = 1\n[host]\nexit_policy = "if_idle"\n');
    const owner = startHost(root, configPath);
    const first = terminalLease(root),
      second = terminalLease(root);
    try {
      await owner.ready;
      const snapshot = (await ipc(root, { type: 'host.status' })).result;
      expect(snapshot.exitPolicy).toBe('if_idle');
      const status = snapshot as unknown as import('@saturn-universe/protocol').HostStatusSnapshot;
      await first.attach(status);
      await second.attach(status);
      expect((await ipc(root, { type: 'host.status' })).result.terminalCount).toBe(2);
      first.close(true);
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect((await ipc(root, { type: 'host.status' })).result.epoch).toBe(status.epoch);
      second.close(true);
      expect(await owner.exited).toBe(0);
    } finally {
      first.close(false);
      second.close(false);
      if (owner.child.exitCode === null) owner.child.kill();
    }
  }, 20000);

  it('executes final model output in the built Host and exposes run/surface/context queries', async () => {
    const f = await harness();
    try {
      const task = await f.submit();
      const state = await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'completed',
      );
      expect(state.result).toMatchObject({ status: 'completed', modelAttempts: 1 });
      expect(f.fixture.requests).toHaveLength(1);
      expect(f.fixture.requests[0]!.headers.authorization).toBe('Bearer fixture-test-key');
      const turn = (state.result.turns as { agentSessionId: string }[])[0]!;
      const surface = await ipc(f.root, { type: 'surface.query', agentSessionId: turn.agentSessionId });
      expect(surface).toMatchObject({
        ok: true,
        result: {
          agentSessionId: turn.agentSessionId,
          items: [
            { message: { role: 'user', agentSessionId: turn.agentSessionId, runId: task.result.runId } },
            { message: { role: 'assistant', agentSessionId: turn.agentSessionId, runId: task.result.runId } },
          ],
          groups: [],
        },
      });
      const context = await ipc(f.root, { type: 'context.query', runId: task.result.runId });
      expect(context).toMatchObject({
        ok: true,
        result: {
          surfaceSeq: surface.result.lastStreamSeq,
          pendingRequestIds: [],
          runState: { runId: task.result.runId, status: 'completed', modelAttempts: 1 },
        },
      });

      const piped = execute(process.execPath, ['apps/cli/dist/index.js', '--workspace', f.root], {
        cwd: path.resolve('.'),
        env: fixtureProcessEnvironment(),
        windowsHide: true,
        timeout: 15000,
      });
      piped.child.stdin!.end('Summarize the saved note\n/exit\n');
      const pipedResult = await piped;
      expect(pipedResult.stderr).toBe('');
      // EOF detaches the REPL while the submitted run remains scheduled on the Host.
      await until(
        async () => f.fixture.requests.length,
        (count) => count === 2,
      );
      expect(JSON.stringify(f.fixture.requests[1]!.body.input)).toContain('Summarize the saved note');
      await f.shutdown();
      const bytes = await readFile(path.join(workspaceDataDir(f.root), 'runtime.sqlite'));
      expect(bytes.includes(Buffer.from('fixture-test-key'))).toBe(false);
      await writeFile(
        path.join(f.root, 'fixture-evidence.json'),
        JSON.stringify(
          {
            requests: f.fixture.requests.map((r) => ({ method: r.method, url: r.url, body: r.body })),
            state: state.result,
          },
          null,
          2,
        ),
        'utf8',
      );
    } finally {
      await f.close();
    }
  }, 30000);

  it('persists approval through graceful restart, rejects changed duplicate decisions and performs a multi-model tool Run', async () => {
    const f = await harness((body) => ({
      response: nativeResponse(
        (body.input as { type: string }[]).some((item) => item.type === 'function_call_output')
          ? [textItem()]
          : [reasoningItem(), callItem('counter', '{"delta":1}')],
      ),
    }));
    try {
      const task = await f.submit();
      let state = await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'paused',
      );
      const call = (
        state.result.tools as { call: { id: string }; approval: { request: { approvalId: string } } }[]
      )[0]!;
      expect(f.fixture.requests).toHaveLength(1);
      await f.shutdown();
      expect((await f.restart()).epoch).toBe(2);
      state = await f.query(task.result.runId);
      expect((state.result.tools as { approval: unknown }[])[0]!.approval).toEqual(call.approval);
      const commandId = randomUUID();
      const decision = {
        approvalId: call.approval.request.approvalId,
        toolCallId: call.call.id,
        approved: true,
        decidedBy: 'test',
        decidedAt: new Date().toISOString(),
        reason: 'Approve controlled local write',
      };
      expect((await ipc(f.root, { type: 'tool.approval.resolve', decision }, commandId)).ok).toBe(true);
      const completed = await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'completed',
      );
      expect(completed.result).toMatchObject({ modelAttempts: 2, toolCallsStarted: 1 });
      expect(f.fixture.requests).toHaveLength(2);
      expect((await ipc(f.root, { type: 'tool.approval.resolve', decision }, commandId)).ok).toBe(true);
      expect(
        await request(
          f.root,
          { type: 'tool.approval.resolve', decision: { ...decision, approved: false } },
          commandId,
        ),
      ).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect(
        (await readFile(path.join(f.root, '.saturn/counter/effects.jsonl'), 'utf8')).trim().split('\n'),
      ).toHaveLength(1);
      expect((f.fixture.requests[1]!.body.input as { type: string }[]).map((item) => item.type)).toEqual([
        'message',
        'reasoning',
        'function_call',
        'function_call_output',
      ]);
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 30000);

  it('rebuilds the paused deadline timer after restart and expires approval without new work', async () => {
    const f = await harness(
      () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }),
      { approval: 'ask' },
      { wallTimeMs: 10_000 * restartTimeScale },
    );
    try {
      const task = await f.submit();
      const paused = await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'paused',
      );
      const deadline = Date.parse(String(paused.result.deadlineAt));
      expect(deadline - Date.now()).toBeGreaterThan(3000);
      expect(f.fixture.requests).toHaveLength(1);
      await f.shutdown();
      expect((await f.restart()).epoch).toBe(2);
      const restarted = await f.query(task.result.runId);
      expect(restarted.result.status).toBe('paused');
      const expired = await untilWithin(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'failed',
        Math.max(0, deadline - Date.now()) + 10_000,
      );
      expect(expired.result).toMatchObject({ status: 'failed', toolCallsStarted: 0 });
      expect(f.fixture.requests).toHaveLength(1);
      const call = (
        expired.result.tools as {
          status: string;
          approval: { status: string };
          result: { outcome: { status: string; error: { code: string } } };
        }[]
      )[0]!;
      expect(call).toMatchObject({
        status: 'settled',
        approval: { status: 'denied' },
        result: { outcome: { status: 'error', error: { code: 'APPROVAL_EXPIRED' } } },
      });
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 80_000);

  it('keeps the persisted deadline across multiple crashes and expires an already overdue Run on startup', async () => {
    const f = await harness(
      () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }),
      { approval: 'ask' },
      { wallTimeMs: 12_000 * restartTimeScale },
    );
    try {
      const task = await f.submit();
      const paused = await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'paused',
      );
      const deadline = String(paused.result.deadlineAt);
      expect(Date.parse(deadline) - Date.now()).toBeGreaterThan(5000);
      await f.crash();
      expect((await f.restart()).epoch).toBe(2);
      expect((await f.query(task.result.runId)).result.deadlineAt).toBe(deadline);
      expect(Date.parse(deadline) - Date.now()).toBeGreaterThan(2500);
      await f.crash();
      expect((await f.restart()).epoch).toBe(3);
      expect((await f.query(task.result.runId)).result.deadlineAt).toBe(deadline);
      await f.crash();
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, Date.parse(deadline) - Date.now() + 300)),
      );
      expect((await f.restart()).epoch).toBe(4);
      await untilWithin(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'failed',
        5000,
      );
      expect(f.fixture.requests).toHaveLength(1);
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 80_000);

  it('preserves an unknown counter outcome through the deadline without repeating the side effect', async () => {
    const f = await harness(
      (body) => ({
        response: nativeResponse(
          (body.input as { type: string }[]).some((item) => item.type === 'function_call_output')
            ? [textItem()]
            : [callItem('counter', '{"delta":1}')],
        ),
      }),
      { approval: 'allow', holdAfterApply: true },
      { wallTimeMs: 7_000 * restartTimeScale, manualToolReview: true },
    );
    try {
      const task = await f.submit();
      const ledger = path.join(f.root, '.saturn/counter/effects.jsonl');
      await until(
        () => readFile(ledger, 'utf8').catch(() => ''),
        (text) => text.includes('executionKey'),
      );
      await f.crash();
      expect((await f.restart()).epoch).toBe(2);
      const unknown = await until(
        () => f.query(task.result.runId),
        (reply) =>
          reply.result.status === 'paused' &&
          (reply.result.tools as { status: string }[])[0]?.status === 'outcome_unknown',
      );
      const call = (unknown.result.tools as { call: { id: string }; attempts: { id: string }[] }[])[0]!;
      expect(call.attempts).toHaveLength(1);
      expect(f.fixture.requests).toHaveLength(1);
      expect((await readFile(ledger, 'utf8')).trim().split('\n')).toHaveLength(1);
      const failed = await untilWithin(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'failed',
        Math.max(0, Date.parse(String(unknown.result.deadlineAt)) - Date.now()) + 10_000,
      );
      expect(failed.result.unresolvedCallIds).toContain(call.call.id);
      expect((failed.result.tools as { status: string }[])[0]!.status).toBe('outcome_unknown');
      expect(f.fixture.requests).toHaveLength(1);
      expect((await readFile(ledger, 'utf8')).trim().split('\n')).toHaveLength(1);
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 80_000);

  it('survives a real Host crash after a non-idempotent side effect, pauses unknown, and reconciles without repeating it', async () => {
    const f = await harness(
      (body) => ({
        response: nativeResponse(
          (body.input as { type: string }[]).some((item) => item.type === 'function_call_output')
            ? [textItem()]
            : [callItem('counter', '{"delta":1}')],
        ),
      }),
      { approval: 'allow', holdAfterApply: true },
      { manualToolReview: true },
    );
    try {
      const task = await f.submit();
      const ledger = path.join(f.root, '.saturn/counter/effects.jsonl');
      await until(
        () => readFile(ledger, 'utf8').catch(() => ''),
        (text) => text.includes('executionKey'),
      );
      await f.crash();
      expect((await f.restart()).epoch).toBe(2);
      const state = await until(
        () => f.query(task.result.runId),
        (reply) =>
          reply.result.status === 'paused' &&
          (reply.result.tools as { status: string }[])[0]?.status === 'outcome_unknown',
      );
      const call = (state.result.tools as { call: { id: string }; attempts: { id: string }[] }[])[0]!;
      expect(call.attempts).toHaveLength(1);
      expect(f.fixture.requests).toHaveLength(1);
      await ipc(f.root, {
        type: 'tool.reconcile',
        toolCallId: call.call.id,
        decision: {
          kind: 'completed',
          evidenceRef: ledger,
          result: {
            toolCallId: call.call.id,
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: 'Incremented by 1' }],
              data: { delta: 1 },
            },
            effect: 'applied',
            evidenceRef: ledger,
          },
        },
      });
      const complete = await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'completed',
      );
      expect(complete.result.toolCallsStarted).toBe(1);
      expect((await readFile(ledger, 'utf8')).trim().split('\n')).toHaveLength(1);
      expect(f.fixture.requests).toHaveLength(2);
      await f.shutdown();
      await writeFile(
        path.join(f.root, 'crash-evidence.json'),
        JSON.stringify(
          {
            unknown: state.result,
            completed: complete.result,
            ledgerBytes: (await readFile(ledger)).byteLength,
            modelPosts: f.fixture.requests.length,
          },
          null,
          2,
        ),
        'utf8',
      );
    } finally {
      await f.close();
    }
  }, 30000);

  it('admits one concurrent submission and reports its Run ID to the other client', async () => {
    const f = await harness(() => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }));
    try {
      const submissions = await Promise.allSettled([f.submit(), f.submit()]);
      const admitted = submissions.flatMap((submission) =>
        submission.status === 'fulfilled' ? [submission.value.result.runId] : [],
      );
      expect(admitted).toHaveLength(1);
      expect(submissions).toContainEqual({
        status: 'rejected',
        reason: expect.objectContaining({
          code: 'SESSION_BUSY',
          commandDetail: { kind: 'session_busy', activeRunId: admitted[0] },
        }),
      });
      const session = await ipc(f.root, { type: 'session.query', sessionId: f.sessionId });
      expect(session.result).toMatchObject({ runCount: 1, latestRun: { id: admitted[0] } });
    } finally {
      await f.close();
    }
  }, 30000);

  it('recovers a Host crash in agent-first mode without replaying a write', async () => {
    const f = await harness(
      (_body, index) => ({
        response: nativeResponse([index === 0 ? callItem('counter', '{"delta":1}') : textItem('Recovered')]),
      }),
      { approval: 'allow', holdAfterApply: true },
    );
    try {
      const {
        result: { runId },
      } = await f.submit();
      const ledger = path.join(f.root, '.saturn/counter/effects.jsonl');
      await until(
        () => readFile(ledger, 'utf8').catch(() => ''),
        (text) => text.includes('executionKey'),
      );
      await f.crash();
      expect((await f.restart()).epoch).toBe(2);
      const { result } = await until(
        () => f.query(runId),
        ({ result }) => result.status === 'completed',
      );
      expect(result).toMatchObject({
        unresolvedCallIds: [],
        tools: [{ status: 'settled', attempts: [{ number: 1 }], result: { effect: 'unknown' } }],
      });
      expect(f.fixture.requests).toHaveLength(2);
      const wireInput = f.fixture.requests[1]!.body.input as { type: string; output?: string }[];
      const output = wireInput.find((item) => item.type === 'function_call_output')?.output;
      expect(output && JSON.parse(output)).toMatchObject({
        status: 'error',
        effect: 'unknown',
        evidence_ref: expect.stringMatching(/^tool-call:/),
      });
      expect((await readFile(ledger, 'utf8')).trim().split('\n')).toHaveLength(1);
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 30000);

  it('identifies the unknown call blocking a new turn after cancelling and restarting the Host', async () => {
    const f = await harness(
      (_body, index) => ({
        response: index === 0 ? nativeResponse([callItem('counter', '{"delta":1}')]) : nativeResponse(),
      }),
      { approval: 'allow', holdAfterApply: true },
      { manualToolReview: true },
    );
    try {
      const {
        result: { runId },
      } = await f.submit();
      const ledger = path.join(f.root, '.saturn/counter/effects.jsonl');
      await until(
        () => readFile(ledger, 'utf8').catch(() => ''),
        (text) => text.includes('executionKey'),
      );
      await f.crash();
      await f.restart();
      const paused = await until(
        () => f.query(runId),
        ({ result }) =>
          result.status === 'paused' &&
          (result.tools as { status: string }[])[0]?.status === 'outcome_unknown',
      );
      const toolCallId = (paused.result.tools as { call: { id: string } }[])[0]!.call.id;
      const blocked = {
        code: 'SESSION_UNRESOLVED_TOOL_CALLS',
        commandDetail: { kind: 'unresolved_tool_calls', calls: [{ runId, toolCallId }] },
      };
      await expect(f.submit()).rejects.toMatchObject(blocked);
      await ipc(f.root, { type: 'run.cancel', runId, reason: 'Cancel the interrupted Run' });
      const cancelled = await until(
        () => f.query(runId),
        ({ result }) => result.status === 'cancelled',
      );
      expect(cancelled.result.unresolvedCallIds).toContain(toolCallId);
      await f.crash();
      await f.restart();
      await expect(f.submit()).rejects.toMatchObject(blocked);

      const env = fixtureProcessEnvironment();
      const submit = await invokeCli(
        f.root,
        ['submit', '--session', f.sessionId, '--text', 'new turn'],
        env,
        false,
      );
      expect(submit.exitCode).toBe(1);
      expect(submit.stderr).toMatch(/SESSION_UNRESOLVED_TOOL_CALLS diagnosticId=/);
      expect(submit.stderr).toContain(
        `saturn reconcile ${runId} --tool-call ${toolCallId} --abandon-unknown`,
      );
      const reconcile = await invokeCli(
        f.root,
        [
          'reconcile',
          runId,
          '--tool-call',
          toolCallId,
          '--abandon-unknown',
          '--reason',
          'Unknown in fixture',
        ],
        env,
      );
      expect(reconcile.exitCode).toBe(0);
      const next = await f.submit();
      await until(
        () => f.query(next.result.runId),
        ({ result }) => result.status === 'completed',
      );
      expect((await readFile(ledger, 'utf8')).trim().split('\n')).toHaveLength(1);
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 45000);

  it('recovers a pending model POST after a real Host crash as a new accounted attempt', async () => {
    const f = await harness((_body, index) => ({
      response: nativeResponse(),
      delayMs: index === 0 ? 1000 : 0,
    }));
    try {
      const task = await f.submit();
      await until(
        async () => f.fixture.requests.length,
        (count) => count === 1,
      );
      await f.crash();
      await f.restart();
      const state = await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'completed',
      );
      expect(state.result).toMatchObject({
        modelAttempts: 2,
        stepsStarted: 2,
        chargedUsage: { inputTokens: 20, outputTokens: 10, accuracy: 'reported' },
        reservedTokens: 0,
        unknownUsageRequests: 1,
      });
      expect(f.fixture.requests).toHaveLength(2);
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 30000);

  it('reattaches from the same cursor through a real Host crash when the CLI manages the Host', async () => {
    let releaseFirstRequest!: () => void;
    const firstRequest = new Promise<void>((resolve) => (releaseFirstRequest = resolve));
    const f = await harness(async (_body, index) => {
      if (index === 0) await firstRequest;
      return { response: nativeResponse() };
    });
    const { epoch } = await f.owner.ready;
    let observer: ReturnType<typeof followCli> | undefined;
    try {
      await writeFile(workspaceConfigPath(f.root), await readFile(f.configPath));
      const runId = String((await f.submit()).result.runId);
      observer = followCli(
        f.root,
        ['attach', runId, '--start-host', '--reconnect', '--poll-ms', '15', '--timeout-ms', '18000'],
        { ...fixtureProcessEnvironment(), SATURN_FIXTURE_KEY: 'fixture-test-key' },
      );
      const frames: CliOutput[] = observer.frames;
      await until(
        async () =>
          frames.some((frame) => frame.ok && frame.type === 'progress' && frame.result.events?.length),
        (hasProgress) => hasProgress && f.fixture.requests.length === 1,
      );
      await f.crash();
      const outcome = await observer.exited;
      expect(outcome.exitCode, JSON.stringify(frames.filter((frame) => !frame.ok))).toBe(0);
      const reconnect = frames.findIndex((frame) => frame.type === 'reconnecting');
      expect(reconnect).toBeGreaterThan(0);
      const lastPage = frames
        .slice(0, reconnect)
        .reverse()
        .find((frame) => frame.ok && frame.type === 'progress');
      const cursor = lastPage?.ok ? lastPage.result.cursor : undefined;
      if (!cursor) throw new Error('Progress page before the Host crash had no cursor');
      expect(frames[reconnect]).toMatchObject({ cursor });
      const positions = frames
        .slice(reconnect + 1)
        .flatMap((frame) => (frame.ok && frame.type === 'progress' ? (frame.result.events ?? []) : []))
        .map((event) => event.position);
      expect(positions.length).toBeGreaterThan(0);
      expect(new Set(positions).size).toBe(positions.length);
      expect(positions.every((position) => BigInt(position) > BigInt(cursor))).toBe(true);
      const replay = await ipc(f.root, { type: 'run.progress', runId, after: cursor, limit: 100 });
      expect(positions).toEqual(
        (replay.result.events as { position: string }[]).map((event) => event.position),
      );
      expect(await f.query(runId)).toMatchObject({ result: { runId, status: 'completed' } });
      const replacementEpoch = Number((await ipc(f.root, { type: 'host.status' })).result.epoch);
      expect(replacementEpoch).toBeGreaterThan(epoch);
      await expect(
        request(f.root, { type: 'host.shutdown', expectedEpoch: epoch }, randomUUID(), 2000),
      ).resolves.toMatchObject({ ok: false, error: { code: 'HOST_EPOCH_MISMATCH' } });
      expect(await ipc(f.root, { type: 'host.status' })).toMatchObject({
        result: { epoch: replacementEpoch },
      });
    } finally {
      releaseFirstRequest();
      if (observer) {
        if (observer.child.exitCode === null && observer.child.signalCode === null) observer.child.kill();
        await observer.exited;
      }
      try {
        const status = await request(f.root, { type: 'host.status' }, randomUUID(), 2000).catch(
          () => undefined,
        );
        if (status?.ok && (status.result as { epoch: number }).epoch !== epoch) {
          await request(f.root, { type: 'host.shutdown' }, randomUUID(), 2000);
        }
      } finally {
        await f.close();
      }
    }
  }, 30000);

  it('cancels a paused Run through protocol without executing the unstarted tool', async () => {
    const f = await harness(() => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }));
    try {
      const task = await f.submit();
      await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'paused',
      );
      const commandId = randomUUID();
      await ipc(f.root, { type: 'run.cancel', runId: task.result.runId, reason: 'test' }, commandId);
      const state = await until(
        () => f.query(task.result.runId),
        ({ result }) => result.status === 'cancelled',
      );
      expect(state.result).toMatchObject({ status: 'cancelled', toolCallsStarted: 0 });
      const resume = await invokeCli(
        f.root,
        ['resume', task.result.runId],
        fixtureProcessEnvironment(),
        false,
      );
      expect(resume.exitCode).toBe(1);
      expect(resume.stderr).toContain('INVALID_TRANSITION diagnosticId=');
      expect(resume.stderr).toContain('invalid run transition: cancelled -> run.resumed');
      await ipc(f.root, { type: 'run.cancel', runId: task.result.runId, reason: 'test' }, commandId);
      expect(
        (state.result.tools as { result: { outcome: { status: string } } }[])[0]!.result.outcome.status,
      ).toBe('cancelled');
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 30000);

  it('expires approval at the persisted Run deadline while the Host stays alive', async () => {
    const f = await harness(
      () => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }),
      { approval: 'ask' },
      { wallTimeMs: 5000 },
    );
    try {
      const task = await f.submit();
      await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'paused',
      );
      const state = await until(
        () => f.query(task.result.runId),
        (reply) => reply.result.status === 'failed',
      );
      expect(state.result.toolCallsStarted).toBe(0);
      const call = (
        state.result.tools as {
          approval: { status: string };
          result: { outcome: { status: string; error: { code: string } } };
        }[]
      )[0]!;
      expect(call).toMatchObject({
        approval: { status: 'denied' },
        result: { outcome: { status: 'error', error: { code: 'APPROVAL_EXPIRED' } } },
      });
      await f.shutdown();
    } finally {
      await f.close();
    }
  }, 30000);
});

it.each(['exit', 'stall'] as const)(
  'handles storage worker %s and bounds Host shutdown',
  async (fault) => {
    const root = await mkdtemp(path.resolve('.tmp/host-storage-fault-'));
    const preload = path.join(root, 'worker-fault.cjs');
    await writeFile(
      preload,
      `
    const { Worker } = require('node:worker_threads');
    const post = Worker.prototype.postMessage;
    let faultInjected = false;
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.method === ${JSON.stringify(fault === 'exit' ? 'sessionList' : 'commit')}) {
        if (${fault === 'exit'}) {
          if (!faultInjected) {
            faultInjected = true;
            return void this.terminate();
          }
          return post.call(this, message, ...args);
        }
        process.stderr.write('injected storage stall\\n');
        return;
      }
      return post.call(this, message, ...args);
    };
  `,
    );
    const child = spawn(process.execPath, ['--require', preload, 'apps/runtime-host/dist/index.js', root], {
      env: fixtureProcessEnvironment(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const host = observeHost(child, new Set());
    try {
      await host.ready;
      if (fault === 'exit') {
        const query = await request(root, { type: 'session.list' }, randomUUID(), 6000);
        expect(query).toMatchObject({ ok: true });
        const status = await request(root, { type: 'host.status' }, randomUUID(), 3000);
        expect(status).toMatchObject({ ok: true });
      } else {
        await expect(
          request(root, { type: 'workspace.create', rootUri: pathToFileURL(root).href }, randomUUID(), 500),
        ).rejects.toMatchObject({ code: 'HOST_TIMEOUT' });
        expect(host.stderr).toContain('injected storage stall');
      }
      expect(await request(root, { type: 'host.shutdown' }, randomUUID(), 3000)).toMatchObject({ ok: true });
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        await expect(
          Promise.race([
            host.exited,
            new Promise((resolve) => {
              watchdog = setTimeout(() => resolve('still running'), 22_000);
            }),
          ]),
        ).resolves.toBe(fault === 'exit' ? 0 : 1);
      } finally {
        clearTimeout(watchdog);
      }
      const log = await readFile(path.join(workspaceDataDir(root), 'host-diagnostics.jsonl'), 'utf8');
      if (fault === 'stall') expect(log).toContain('Host shutdown stage failed');
      expect(log).not.toContain('Unhandled Host rejection');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await host.exited;
    }
  },
  30000,
);

describe('Frozen Provider profiles across restart', () => {
  const env = { ...fixtureProcessEnvironment(), M4C_PROCESS_KEY: 'process-fixture-only' };
  function start(root: string, args: string[] = []) {
    const child = spawn(process.execPath, ['apps/runtime-host/dist/index.js', root, ...args], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (v) => {
      stderr += String(v);
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const ready = new Promise<{ endpoint: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Host startup timed out'));
      }, 15000);
      child.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error(stderr));
      });
      child.stdout.once('data', (v) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(v)));
      });
    });
    return { child, exited, ready, stderr: () => stderr };
  }
  async function cli(root: string, ...args: string[]) {
    const { frames } = await invokeCli(root, args, env);
    expect(frames[0]).toMatchObject({ ok: true });
    return frames[0].result;
  }
  async function until(read: () => Promise<Record<string, unknown>>, status: string) {
    for (let i = 0; i < 200; i++) {
      const value = await read();
      if (value.status === status) return value;
      if (value.status === 'failed' && status !== 'failed') throw new Error(JSON.stringify(value));
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error('Run status timed out');
  }

  it('uses built Host/CLI profiles, freezes a paused Run across default changes and restart, and rejects binding drift', async () => {
    const f = await modelFixture((body) => ({
      response: nativeResponse(
        (body.input as { type: string }[]).some((p) => p.type === 'function_call_output')
          ? [textItem()]
          : [callItem('counter', '{"delta":1}', 'profile-call')],
      ),
    }));
    const root = await mkdtemp(path.resolve('.tmp/m4c-ipc-'));
    await mkdir(path.join(root, '.saturn'));
    const file = path.join(root, '.saturn/config.toml');
    const p = {
      provider_id: 'fixture',
      revision: '1',
      codec_version: 1,
      base_url: f.baseURL,
      model_id: 'fixed',
      credential_ref: 'env:M4C_PROCESS_KEY',
      capabilities: f.profile.models.fixed,
    };
    const catalog = parseProviderCatalog({
      version: 1,
      default_profile: 'one',
      profiles: { one: p, two: { ...p, provider_id: 'second' } },
      task_profiles: { test: 'two' },
      counter: { approval: 'ask' },
    });
    await writeFile(file, formatProviderCatalog(catalog));
    let host = start(root);
    const shutdown = async () => {
      await cli(root, 'shutdown');
      expect(await host.exited).toBe(0);
    };
    try {
      const ready = await host.ready;
      expect(ready.endpoint).toContain(
        process.platform === 'win32' ? '\\pipe\\saturn-' : '/.saturn/runtime.sock',
      );
      expect(await cli(root, 'status')).toMatchObject({
        configuredProfiles: 2,
        defaultProfile: 'one',
        profiles: [
          { name: 'one', codecVersion: 1 },
          { name: 'two', codecVersion: 1 },
        ],
      });
      const submit = async (args: string[] = []) => {
        const s = await cli(root, 'session', '--title', 'freeze');
        const r = await cli(root, 'submit', '--session', s.sessionId, '--text', 'counter once', ...args);
        const query = () => cli(root, 'query', r.runId);
        const state = await until(query, 'paused');
        return { r, query, state };
      };
      const first = await submit();
      await shutdown();
      await writeFile(file, formatProviderCatalog({ ...catalog, defaultProfile: 'two' }));
      host = start(root);
      await host.ready;
      const state = await first.query();
      const call = state.tools[0];
      await hostCommand(root, {
        type: 'tool.approval.resolve',
        decision: {
          approvalId: call.approval.request.approvalId,
          toolCallId: call.call.id,
          approved: true,
          decidedBy: 'fixture',
          decidedAt: new Date().toISOString(),
          reason: 'controlled fixture',
        },
      });
      await until(first.query, 'completed');
      const second = await submit(['--profile', 'one']);
      await shutdown();
      const changed = {
        ...catalog,
        profiles: catalog.profiles.map((v) =>
          v.name === 'one'
            ? {
                ...v,
                capabilities: { ...v.capabilities!, maxOutputTokens: v.capabilities!.maxOutputTokens - 1 },
              }
            : v,
        ),
      };
      await writeFile(file, formatProviderCatalog(changed));
      host = start(root);
      await host.ready;
      const current = await second.query();
      const pending = current.tools[0];
      const before = f.requests.length;
      await hostCommand(root, {
        type: 'tool.approval.resolve',
        decision: {
          approvalId: pending.approval.request.approvalId,
          toolCallId: pending.call.id,
          approved: true,
          decidedBy: 'fixture',
          decidedAt: new Date().toISOString(),
          reason: 'controlled drift fixture',
        },
      });
      await expect.poll(second.query, { timeout: 5000 }).toMatchObject({
        status: 'paused',
        toolCallsStarted: 0,
        pluginBlock: { code: 'PLUGIN_VERSION_UNAVAILABLE' },
      });
      expect(await invokeCli(root, ['resume', second.r.runId], env)).toMatchObject({
        exitCode: 1,
        frames: [{ ok: false, error: { code: 'PLUGIN_VERSION_UNAVAILABLE' } }],
      });
      expect(f.requests.length).toBe(before);
      expect((await cli(root, 'status')).driverFailures).toEqual([]);
      await shutdown();
      await writeFile(file, formatProviderCatalog(catalog));
      host = start(root);
      await host.ready;
      await until(second.query, 'completed');
      await shutdown();
      const store = await openSqliteStore({
        filename: path.join(workspaceDataDir(root), 'runtime.sqlite'),
        instanceId: 'm4c-audit',
      });
      try {
        const original = await store.environmentReader.load(first.r.runId);
        expect(original.config.model.providerId).toBe('fixture');
        expect(original.config.providerBinding?.codecVersion).toBe(1);
        const snapshot = await store.snapshot();
        await store.rebuild();
        expect((await store.snapshot()).state).toEqual(snapshot.state);
      } finally {
        await store.close();
      }
      expect(
        (await readFile(path.join(root, '.saturn/counter/effects.jsonl'), 'utf8')).trim().split('\n'),
      ).toHaveLength(2);
      expect(host.stderr()).not.toContain(env.M4C_PROCESS_KEY);
    } finally {
      if (host.child.exitCode === null) {
        host.child.kill('SIGKILL');
        await host.exited;
      }
      await f.close();
    }
  }, 60000);
});
