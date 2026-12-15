import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { expect, it } from 'vitest';
import { copyFile, mkdir, mkdtemp, writeFile, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { modelFixture, nativeResponse, callItem, textItem } from './fixtures/responses-fixtures.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import {
  decodeCommand,
  encodeIpcFrame,
  IpcFrameReader,
  maxFrameBytes,
  resolveHostEndpoint,
  type HostCommandInput,
} from '@saturn-universe/protocol';
import { compactSqliteHistory, openSqliteStore } from '@saturn-universe/storage';
import { ensureHostWorkspace, retryRunSubmission, sendHostCommand } from '../apps/cli/src/host-command.js';
import { CliError } from '../apps/cli/src/cli-diagnostics.js';
import { hostStatusFixture } from '../apps/cli/test-fixtures/host-status.js';

const { invokeCli, followCli } = await import(
  pathToFileURL(path.resolve('tests/fixtures/cli-process-fixture.mjs')).href
);
const { startHost, until, facts, effects } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);

const submittedCommand = (text: string) => ['submit', '--text', text, '--command-id', randomUUID()];

async function setup(handler?: Parameters<typeof modelFixture>[0], modelMaxAttemptsPerCall?: number) {
  const fixture = await modelFixture(
    handler ??
      ((body) => ({
        response: nativeResponse(
          (body.input as { type: string }[]).some((part) => part.type === 'function_call_output')
            ? [textItem('DONE')]
            : [textItem('Working', 'commentary'), callItem('counter', '{"delta":1}')],
        ),
      })),
  );
  const root = await mkdtemp(path.resolve('.tmp/m5-cli-'));
  await mkdir(path.join(root, '.saturn'));
  const file = path.join(root, '.saturn/config.toml');
  await writeFile(
    file,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        ...(modelMaxAttemptsPerCall === undefined
          ? {}
          : { modes: { 'default@1': { retry: { model_max_attempts_per_call: modelMaxAttemptsPerCall } } } }),
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:M5_FIXTURE_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
        run_defaults: { permission_mode: 'default' },
        counter: { approval: 'ask', reconcile: true },
      }),
    ),
  );
  const env = { ...fixtureProcessEnvironment(), M5_FIXTURE_KEY: 'synthetic-m5-' + randomUUID() };
  const children = new Set();
  let host = startHost(root, file, env, children);
  await host.ready;
  const cli = (args: string[], json = true) => invokeCli(root, args, env, json);
  return {
    root,
    fixture,
    env,
    cli,
    get host() {
      return host;
    },
    async restart() {
      host.child.kill('SIGKILL');
      await host.exited;
      host = startHost(root, file, env, children);
      await host.ready;
    },
    async close() {
      if (host.child.exitCode === null && host.child.signalCode === null) {
        await cli(['shutdown']);
        await host.exited;
      }
      await fixture.close();
      expect(children.size).toBe(0);
    },
  };
}

it('recovers the original completed submission after losing its receipt and admits independent identical input', async () => {
  const f = await setup(() => ({ response: nativeResponse([textItem('Completed')]) }));
  try {
    const { workspaceId } = await ensureHostWorkspace(f.root);
    const { sessionId } = await sendHostCommand(f.root, {
      type: 'session.create',
      workspaceId,
      title: 'Retry',
    });
    const command = {
      type: 'run.submit',
      input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Same task' }] },
    } satisfies Extract<HostCommandInput, { type: 'run.submit' }>;
    const commandId = randomUUID();
    const waitForCompletion = (runId: string) =>
      expect
        .poll(async () => (await sendHostCommand(f.root, { type: 'run.query', runId })).status, {
          timeout: 8000,
        })
        .toBe('completed');
    let lost: Awaited<ReturnType<typeof sendHostCommand<'run.submit'>>> | undefined;
    const received = await retryRunSubmission(commandId, async () => {
      const receipt = await sendHostCommand(f.root, command, { commandId });
      if (lost) return receipt;
      lost = receipt;
      await waitForCompletion(receipt.runId);
      throw new CliError('HOST_DISCONNECTED');
    });
    expect(received).toEqual(lost);
    expect(f.fixture.requests).toHaveLength(1);

    const independent = await sendHostCommand(f.root, command);
    expect(independent.runId).not.toBe(received.runId);
    await waitForCompletion(independent.runId);
    expect(f.fixture.requests).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 20_000);

it('lists older sessions through the Host after the first page', async () => {
  const f = await setup();
  try {
    const { workspaceId } = await ensureHostWorkspace(f.root);
    const sessionIds: string[] = [];
    for (let i = 0; i < 11; i++) {
      const { sessionId } = await sendHostCommand(f.root, {
        type: 'session.create',
        workspaceId,
        title: `Session ${i + 1}`,
      });
      sessionIds.push(sessionId);
    }
    const latest = await sendHostCommand(f.root, { type: 'session.list', workspaceId, limit: 10 });
    const earlier = await sendHostCommand(f.root, {
      type: 'session.list',
      workspaceId,
      limit: 10,
      offset: 10,
    });
    expect([...latest, ...earlier].map(({ id }) => id)).toEqual(sessionIds.reverse());
    expect(earlier).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 20_000);

it('lists the same 50 recent sessions and latest runs online and from ordinary and compacted storage', async () => {
  const f = await setup(() => ({ response: nativeResponse([textItem('Done')]) }));
  try {
    const { workspaceId } = await ensureHostWorkspace(f.root);
    const sessionIds: string[] = [];
    for (let i = 0; i < 51; i++) {
      const { sessionId } = await sendHostCommand(f.root, {
        type: 'session.create',
        workspaceId,
        title: `Session ${i + 1}`,
      });
      sessionIds.push(sessionId);
    }
    const { runId } = await sendHostCommand(f.root, {
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId: sessionIds.at(-1)!,
        content: [{ type: 'text', text: 'Session list fixture' }],
      },
    });
    await expect(f.cli(['wait', runId])).resolves.toMatchObject({ exitCode: 0 });

    const onlineSessions = await f.cli(['session', 'list']);
    expect(onlineSessions.exitCode).toBe(0);
    expect(onlineSessions.frames[0].result.map(({ id }: { id: string }) => id)).toEqual(
      sessionIds.slice(1).reverse(),
    );
    const onlineRuns = await f.cli(['run', 'list']);
    expect(onlineRuns).toMatchObject({
      exitCode: 0,
      frames: [{ ok: true, result: [{ id: runId, title: 'Session 51', status: 'completed' }] }],
    });

    await expect(f.cli(['shutdown'])).resolves.toMatchObject({ exitCode: 0 });
    await f.host.exited;
    await expect(f.cli(['session', 'list'])).resolves.toEqual(onlineSessions);
    await expect(f.cli(['run', 'list'])).resolves.toEqual(onlineRuns);

    await compactSqliteHistory(path.join(workspaceDataDir(f.root, f.env), 'runtime.sqlite'));
    await expect(f.cli(['session', 'list'])).resolves.toEqual(onlineSessions);
    await expect(f.cli(['run', 'list'])).resolves.toEqual(onlineRuns);
    await expect(sendHostCommand(f.root, { type: 'host.status' })).rejects.toMatchObject({
      code: 'HOST_UNAVAILABLE',
    });
  } finally {
    await f.close();
  }
}, 30_000);

it('distinguishes an empty offline workspace from a corrupt database in both output modes', async () => {
  const root = await mkdtemp(path.resolve('.tmp/cli-session-offline-'));
  const env = fixtureProcessEnvironment();
  await expect(invokeCli(root, ['session', 'list'], env)).resolves.toMatchObject({
    exitCode: 0,
    stderr: '',
    frames: [{ ok: true, result: [] }],
  });
  await expect(invokeCli(root, ['session', 'list'], env, false)).resolves.toMatchObject({
    exitCode: 0,
    stdout: '当前工作区还没有记录。\n',
  });
  const data = path.join(root, '.saturn');
  await mkdir(data);
  await writeFile(path.join(data, 'runtime.sqlite'), 'not a SQLite database');
  await expect(invokeCli(root, ['session', 'list'], env)).resolves.toMatchObject({
    exitCode: 1,
    frames: [{ ok: false, error: { code: 'SESSION_PREVIEW_CORRUPT', detail: expect.any(String) } }],
  });
  await expect(invokeCli(root, ['session', 'list'], env, false)).resolves.toMatchObject({
    exitCode: 1,
    stdout: '',
    stderr: expect.stringContaining('已损坏'),
  });
});

it('reports the data directory and SQLite error when the WAL sidecar cannot be opened offline', async () => {
  const root = await realpath(await mkdtemp(path.resolve('.tmp/cli-session-wal-')));
  const data = path.join(root, '.saturn');
  const filename = path.join(data, 'runtime.sqlite');
  await mkdir(data);
  const source = path.join(root, 'source.sqlite');
  const db = new DatabaseSync(source);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE fixture (id INTEGER)');
    await copyFile(source, filename);
  } finally {
    db.close();
  }
  await mkdir(filename + '-wal');
  const result = await invokeCli(root, ['session', 'list'], fixtureProcessEnvironment());
  expect(result).toMatchObject({
    exitCode: 1,
    frames: [{ ok: false, error: { code: 'SESSION_PREVIEW_UNREADABLE' } }],
  });
  expect(result.frames[0].error.detail).toContain(data);
  expect(result.frames[0].error.detail).toMatch(/ERR_SQLITE_ERROR \(SQLite \d+/);
});

it.each(['HOST_DISCONNECTED', 'HOST_UNAVAILABLE'] as const)(
  'keeps %s from a reachable Host on the online path',
  async (code) => {
    const root = await realpath(await mkdtemp(path.resolve('.tmp/cli-session-online-')));
    const { endpoint } = resolveHostEndpoint(root);
    if (process.platform !== 'win32') await mkdir(path.dirname(endpoint), { recursive: true });
    const server = createServer((socket) => {
      const frames = new IpcFrameReader(maxFrameBytes);
      socket.on('data', (chunk) => {
        frames.append(String(chunk));
        const frame = frames.take();
        if (!frame) return;
        if (code === 'HOST_DISCONNECTED') {
          socket.destroy();
          return;
        }
        const { requestId } = decodeCommand(frame);
        socket.end(encodeIpcFrame({ requestId, ok: false, error: { code, retryable: true, message: code } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(endpoint, resolve));
    try {
      await expect(invokeCli(root, ['session', 'list'], fixtureProcessEnvironment())).resolves.toMatchObject({
        exitCode: 3,
        frames: [{ ok: false, error: { code } }],
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

it('follows the admitted exec run to completion after repeated progress disconnections', async () => {
  const root = await realpath(await mkdtemp(path.resolve('.tmp/m5-exec-reconnect-')));
  await mkdir(path.join(root, '.saturn'));
  const { endpoint } = resolveHostEndpoint(root);
  const commands: string[] = [];
  let progressReads = 0;
  const replies = {
    'host.status': hostStatusFixture({}),
    'workspace.query': [{ id: 'workspace' }],
    'session.create': { sessionId: 'session' },
    'run.submit': { runId: 'exec-run', turnId: 'turn' },
  };
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    const frames = new IpcFrameReader(maxFrameBytes);
    socket.on('data', (chunk) => {
      frames.append(String(chunk));
      const frame = frames.take();
      if (!frame) return;
      const { requestId, command } = decodeCommand(frame);
      commands.push(command.type);
      if (command.type === 'run.progress' && ++progressReads === 8) {
        socket.end(
          encodeIpcFrame({
            requestId,
            ok: true,
            result: { runId: 'exec-run', status: 'completed', cursor: '8', hasMore: false, events: [] },
          }),
        );
        return;
      }
      const result = replies[command.type as keyof typeof replies];
      if (result === undefined) socket.destroy();
      else socket.end(encodeIpcFrame({ requestId, ok: true, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  try {
    const result = await invokeCli(
      root,
      ['exec', '--text', 'task', '--poll-ms', '10', '--permission-mode', 'strict'],
      fixtureProcessEnvironment(),
    );
    expect(result).toMatchObject({
      exitCode: 0,
      frames: [
        { type: 'submitted', result: { runId: 'exec-run' } },
        { type: 'reconnecting', error: { code: 'HOST_DISCONNECTED' } },
        { type: 'progress', result: { status: 'completed', cursor: '8' } },
        { type: 'result', result: { runId: 'exec-run', status: 'completed', cursor: '8' } },
      ],
    });
    expect(progressReads).toBe(8);
    expect(commands.filter((type) => type === 'run.submit')).toHaveLength(1);
    expect(commands).not.toContain('run.cancel');
    expect(commands).not.toContain('host.shutdown');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 20_000);

it('submits from an empty workspace, retries without extra session/model/effect, and reconnects approval after Host restart', async () => {
  const f = await setup();
  try {
    const args = submittedCommand('Increment counter once, then DONE.');
    const first = await f.cli(args);
    expect(first).toMatchObject({ exitCode: 0, stderr: '' });
    const run = first.frames[0].result;
    expect((await f.cli(args)).frames[0].result).toEqual(run);
    const paused = await f.cli(['attach', run.runId, '--limit', '2', '--poll-ms', '10']);
    expect(paused.frames.at(-1).result).toMatchObject({ status: 'paused', hasMore: false });
    const events = paused.frames.flatMap((frame: any) => frame.result.events);
    expect(
      events.some((event: any) => event.type === 'message.assistant.added' && event.text === 'Working'),
    ).toBe(true);
    expect(events.some((event: any) => event.type === 'tool.approval.requested')).toBe(true);
    expect(events.every((event: any) => !('payload' in event) && !('response' in event))).toBe(true);
    const before = (await f.cli(['query', run.runId])).frames[0].result;
    expect(before.steps).toContainEqual(expect.objectContaining({ kind: 'model', status: 'completed' }));
    const blocked = await f.cli(['resume', run.runId]);
    expect(blocked).toMatchObject({
      exitCode: 1,
      frames: [{ ok: false, error: { code: 'RUN_BLOCKED', diagnosticId: expect.any(String) } }],
    });
    await f.restart();
    const cursor = paused.frames.at(-1).result.cursor;
    const reconnected = await f.cli(['attach', run.runId, '--after', cursor]);
    expect(reconnected.frames.flatMap((frame: any) => frame.result.events)).toEqual([]);
    const tool = before.tools[0];
    const approval = [
      'approval',
      run.runId,
      '--approval',
      tool.approval.request.approvalId,
      '--tool-call',
      tool.call.id,
      '--approve',
      '--defer-resume',
      '--command-id',
      'approval-once',
    ];
    expect((await f.cli(approval)).exitCode).toBe(0);
    expect((await f.cli(approval)).exitCode).toBe(0);
    expect((await f.cli(['query', run.runId])).frames[0].result.status).toBe('paused');
    expect(await effects(f.root)).toHaveLength(0);
    expect((await f.cli(['resume', run.runId, '--command-id', 'resume-once'])).exitCode).toBe(0);
    expect((await f.cli(['resume', run.runId, '--command-id', 'resume-once'])).exitCode).toBe(0);
    const final = await f.cli(['attach', run.runId, '--after', cursor]);
    expect(final.frames.at(-1).result.status).toBe('completed');
    expect(
      final.frames
        .flatMap((frame: any) => frame.result.events)
        .every((event: any) => BigInt(event.position) > BigInt(cursor)),
    ).toBe(true);
    const requests = f.fixture.requests.length;
    const factsBefore = facts(f.root).length;
    expect((await f.cli(args)).frames[0].result).toEqual(run);
    expect(f.fixture.requests.length).toBe(requests);
    expect(facts(f.root)).toHaveLength(factsBefore);
    expect(await effects(f.root)).toHaveLength(1);
    const history = facts(f.root);
    expect(history.filter((event: any) => event.event_type === 'session.created')).toHaveLength(1);
    expect(history.filter((event: any) => event.event_type === 'run.created')).toHaveLength(1);
    const binding = history.find((event: any) => event.event_type === 'run.agent.attached').payload.membership
      .config;
    expect(binding.providerBinding).toMatchObject({ profileId: 'fixture', codecVersion: 1 });
    const human = await f.cli(['refresh', run.runId], false);
    expect(human.stdout).toContain('Step ');
    expect(human.stdout).toContain('Tool ');
    expect(human.stdout).not.toContain('"ok"');
    expect(JSON.stringify([first, paused, final, human, f.host.stderr])).not.toContain(f.env.M5_FIXTURE_KEY);
    await f.cli(['shutdown']);
    await f.host.exited;
    const store = await openSqliteStore({
      filename: path.join(workspaceDataDir(f.root), 'runtime.sqlite'),
      instanceId: randomUUID(),
    });
    try {
      const beforeRebuild = await store.runDetails(run.runId);
      await store.rebuild();
      expect(await store.runDetails(run.runId)).toEqual(beforeRebuild);
    } finally {
      await store.close();
    }
  } finally {
    await f.close();
  }
}, 45000);

it('keeps side questions out of the mutation queue and cancels their work on disconnect or shutdown', async () => {
  const stalledQuestion = 'hold the side answer';
  const shutdownQuestion = 'hold the answer during shutdown';
  const started = new Set<string>();
  let releaseAnswer!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releaseAnswer = resolve;
  });
  const f = await setup(async (body) => {
    const input = JSON.stringify(body.input);
    for (const question of [stalledQuestion, shutdownQuestion]) {
      if (!input.includes(question)) continue;
      started.add(question);
      await blocked;
    }
    return { response: nativeResponse([textItem('A plain text answer')]) };
  });
  const disconnected = new AbortController();
  try {
    const { runId, sessionId } = (await f.cli(submittedCommand('Write a short description'))).frames[0]
      .result;
    expect((await f.cli(['wait', runId])).frames[0].result.status).toBe('completed');
    const { workspaceId } = await sendHostCommand(f.root, { type: 'session.query', sessionId });
    if (workspaceId === undefined) throw new Error('Session is missing its workspace ID');
    const ask = (question: string, signal?: AbortSignal) =>
      sendHostCommand(f.root, { type: 'session.btw', sessionId, question }, { signal, timeoutMs: 6000 });

    const first = ask(stalledQuestion, disconnected.signal).catch((error: unknown) => error);
    await expect.poll(() => started.has(stalledQuestion), { timeout: 5000 }).toBe(true);
    await expect(
      sendHostCommand(
        f.root,
        { type: 'session.create', workspaceId, title: 'Another session' },
        { timeoutMs: 2500 },
      ),
    ).resolves.toMatchObject({ sessionId: expect.any(String) });

    disconnected.abort();
    await expect(first).resolves.toMatchObject({ code: 'HOST_DISCONNECTED' });
    await expect(ask('How did the description end?')).resolves.toEqual({ answer: 'A plain text answer' });

    const duringShutdown = ask(shutdownQuestion).catch((error: unknown) => error);
    await expect.poll(() => started.has(shutdownQuestion), { timeout: 5000 }).toBe(true);
    await expect(sendHostCommand(f.root, { type: 'host.shutdown' })).resolves.toEqual({ stopping: true });
    await expect.poll(() => f.host.child.exitCode, { timeout: 5000 }).toBe(0);
    await f.host.exited;
    await expect(duringShutdown).resolves.toBeInstanceOf(Error);
  } finally {
    disconnected.abort();
    releaseAnswer();
    await f.close();
  }
}, 30000);

it('denies approval without applying a tool and cancels a paused Run idempotently', async () => {
  const f = await setup((body) => ({
    response: nativeResponse(
      (body.input as { type: string }[]).some((part) => part.type === 'function_call_output')
        ? [textItem('I cannot complete the requested increment because approval was denied.')]
        : [callItem('counter', '{"delta":1}')],
    ),
  }));
  try {
    const first = (await f.cli(submittedCommand('counter once'))).frames[0].result;
    const paused = await f.cli(['attach', first.runId]);
    expect(paused.frames.at(-1)?.result.deliveryOutcome).toBe('needs_input');
    const tool = (await f.cli(['query', first.runId])).frames[0].result.tools[0];
    const deny = [
      'approval',
      first.runId,
      '--approval',
      tool.approval.request.approvalId,
      '--tool-call',
      tool.call.id,
      '--deny',
      '--command-id',
      'deny-once',
    ];
    expect((await f.cli(deny)).exitCode).toBe(0);
    expect((await f.cli(deny)).exitCode).toBe(0);
    expect((await f.cli(['attach', first.runId])).exitCode).toBe(4);
    expect((await f.cli(['query', first.runId])).frames[0].result).toMatchObject({
      status: 'failed',
      deliveryOutcome: 'blocked',
      error: { code: 'COMPLETION_BLOCKED' },
    });
    expect(await effects(f.root)).toHaveLength(0);
    const second = (await f.cli(submittedCommand('counter once'))).frames[0].result;
    await f.cli(['attach', second.runId]);
    expect((await f.cli(['cancel', second.runId, '--command-id', 'cancel-once'])).exitCode).toBe(0);
    expect((await f.cli(['cancel', second.runId, '--command-id', 'cancel-once'])).exitCode).toBe(0);
    const cancelled = await f.cli(['query', second.runId]);
    expect(cancelled.exitCode).toBe(5);
    expect(cancelled.frames[0].result.deliveryOutcome).toBeUndefined();
    expect(await effects(f.root)).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 30000);

it('keeps a running task alive when the observer disconnects, catches up once, and cancels during an in-flight model call', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await setup(async () => {
    await gate;
    return { response: nativeResponse([textItem('OK')]) };
  });
  try {
    const run = (await f.cli(submittedCommand('OK'))).frames[0].result;
    const observer = followCli(f.root, ['attach', run.runId, '--poll-ms', '10'], f.env);
    await until(
      () => observer.frames,
      (frames: any[]) => frames.length > 0,
    );
    const cursor = observer.frames.at(-1).result.cursor;
    observer.child.kill('SIGKILL');
    await observer.exited;
    expect((await f.cli(['query', run.runId])).frames[0].result.status).toBe('running');
    const cancel = await f.cli(['cancel', run.runId]);
    expect(cancel.exitCode).toBe(0);
    const final = await f.cli(['attach', run.runId, '--after', cursor]);
    expect(final.exitCode).toBe(5);
    expect(
      final.frames
        .flatMap((frame: any) => frame.result.events)
        .every((event: any) => BigInt(event.position) > BigInt(cursor)),
    ).toBe(true);
    expect(f.fixture.requests).toHaveLength(1);
  } finally {
    release();
    await f.close();
  }
}, 30000);

it('reports safe usage, unavailable Host, invalid cursor and failed Run diagnostics in JSON and text', async () => {
  const f = await setup(() => ({ status: 500, text: 'synthetic-private-response' }), 1);
  try {
    const usage = await f.cli(['submit', '--text', 'secret-input', '--unknown']);
    expect(usage).toMatchObject({
      exitCode: 2,
      stderr: '',
      frames: [{ error: { code: 'USAGE', diagnosticId: expect.any(String) } }],
    });
    expect(JSON.stringify(usage)).not.toContain('secret-input');
    const run = (await f.cli(submittedCommand('OK'))).frames[0].result;
    const invalid = await f.cli(['progress', run.runId, '--after', '9223372036854775807']);
    expect(invalid).toMatchObject({ exitCode: 2, frames: [{ error: { code: 'INVALID_CURSOR' } }] });
    const final = await f.cli(['attach', run.runId, '--poll-ms', '10']);
    expect(final.exitCode).toBe(4);
    const query = await f.cli(['query', run.runId]);
    expect(query).toMatchObject({
      exitCode: 4,
      frames: [{ result: { error: { code: expect.any(String), diagnosticId: expect.any(String) } } }],
    });
    expect(JSON.stringify([final, query, f.host.stderr])).not.toContain('synthetic-private-response');
    expect((await f.cli(['query', run.runId], false)).stderr).toMatch(/diagnosticId=/);
    const second = startHost(f.root, path.join(f.root, '.saturn/config.toml'), f.env, new Set());
    await expect(second.ready).rejects.toBeDefined();
    await second.exited;
    expect(second.stderr).toContain('WORKSPACE_OWNED');
    expect(second.stderr).toContain('diagnosticId');
    await f.cli(['shutdown']);
    await f.host.exited;
    expect(await f.cli(['status'])).toMatchObject({
      exitCode: 3,
      stderr: '',
      frames: [{ error: { code: 'HOST_UNAVAILABLE', diagnosticId: expect.any(String) } }],
    });
    const human = await f.cli(['status'], false);
    expect(human.exitCode).toBe(3);
    expect(human.stdout).toBe('');
    expect(human.stderr).toContain('运行 saturn 打开工作台');
  } finally {
    await f.close();
  }
}, 30000);

it('rejects malformed progress protocol fields and preserves the old envelope', () => {
  const envelope = { protocolVersion: 1, commandId: 'c', requestId: 'r' };
  for (const after of ['-1', '01', '1.1', '9223372036854775808'])
    expect(() =>
      decodeCommand(
        JSON.stringify({ ...envelope, command: { type: 'run.progress', runId: 'r', after, limit: 10 } }),
      ),
    ).toThrow();
  expect(
    decodeCommand(
      JSON.stringify({ ...envelope, command: { type: 'run.progress', runId: 'r', after: '0', limit: 1 } }),
    ).protocolVersion,
  ).toBe(1);
});

it('rejects malformed or mismatched Host replies without echoing raw data', async () => {
  const root = await mkdtemp(path.resolve('.tmp/m5-wire-'));
  await mkdir(path.join(root, '.saturn'));
  const key = createHash('sha256')
    .update(process.platform === 'win32' ? root.toLowerCase() : root)
    .digest('hex');
  const endpoint =
    process.platform === 'win32' ? `\\\\.\\pipe\\saturn-${key}` : path.join(root, '.saturn/runtime.sock');
  for (const wire of ['private-provider-body\n', '{"requestId":"wrong","ok":true,"result":{}}\n']) {
    const server = createServer((socket) => {
      socket.once('data', () => socket.end(wire));
    });
    await new Promise<void>((resolve) => server.listen(endpoint, resolve));
    try {
      const result = await invokeCli(root, ['status'], fixtureProcessEnvironment());
      expect(result).toMatchObject({
        exitCode: 2,
        stderr: '',
        frames: [{ error: { code: 'INVALID_REPLY', diagnosticId: expect.any(String) } }],
      });
      expect(result.stdout).not.toContain('private-provider-body');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  expect(await readFile('apps/cli/package.json', 'utf8')).toContain('"saturn"');
});
