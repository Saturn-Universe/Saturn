import { it, expect, vi } from 'vitest';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { spawn, execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { maxFrameBytes, parseHostStatusResult, resolveHostEndpoint } from '@saturn-universe/protocol';
import { request } from '../apps/cli/dist/client.js';
import { stopHost } from '../apps/cli/dist/host-launcher.js';
import { config } from './fixtures/event-fixtures.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

const execute = promisify(execFile);

function headlessEnvironment(root: string, baseURL: string): NodeJS.ProcessEnv {
  return {
    ...fixtureProcessEnvironment({ ...process.env, SATURN_HOME: path.join(root, 'user') }),
    SATURN_PROVIDER_BASE_URL: baseURL,
    SATURN_PROVIDER_PROTOCOL: 'openai-responses',
    SATURN_PROVIDER_MODEL: 'fixed',
    SATURN_PROVIDER_API_KEY: 'synthetic-headless-key',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
}

it('exec runs from environment-only configuration, streams progress, and keeps the shared Host online', async () => {
  const root = await mkdtemp(path.resolve('.tmp/host-headless-owned-'));
  const fixture = await modelFixture((body, index) => {
    if (!index)
      return {
        response: nativeResponse([
          callItem('shell', JSON.stringify({ command: 'echo headless-tool-ran' }), 'headless_shell'),
        ]),
      };
    expect(JSON.stringify(body.input)).toContain('headless-tool-ran');
    return { response: nativeResponse([textItem('Headless task completed.')], { id: 'response_done' }) };
  });
  const env = headlessEnvironment(root, fixture.baseURL);
  try {
    const { stdout, stderr } = await execute(
      process.execPath,
      [
        'apps/cli/dist/index.js',
        '-C',
        root,
        'exec',
        '--text',
        'Run a command.',
        '--permission-mode',
        'full',
        '--json',
      ],
      { env, windowsHide: true, timeout: 18000 },
    );
    const frames = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(frames[0]).toMatchObject({ ok: true, type: 'submitted', result: { runId: expect.any(String) } });
    expect(frames).toContainEqual(expect.objectContaining({ ok: true, type: 'progress' }));
    expect(frames.at(-1)).toMatchObject({ ok: true, type: 'result', result: { status: 'completed' } });
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests.every(({ url }) => url.endsWith('/responses'))).toBe(true);
    expect(JSON.stringify(fixture.requests[0]!.body.tools)).not.toContain('ask_operator');
    expect(stdout + stderr).not.toContain(env.SATURN_PROVIDER_API_KEY);
    await expect(ipc(root, { type: 'host.status' })).resolves.toMatchObject({ ok: true });
  } finally {
    await stopHost(root).catch(() => undefined);
    await fixture.close();
  }
}, 25000);

it.each([2, 8])(
  'lets %i simultaneous cold-start CLIs share one Host and submit once each',
  async (clients) => {
    const root = await realpath(await mkdtemp(path.resolve('.tmp/host-cold-start-race-')));
    const fixture = await modelFixture((body) => ({
      response: nativeResponse([textItem('Ready.')], { model: String(body.model) }),
    }));
    const entry = path.join(root, 'gated-host.mjs');
    const release = path.join(root, 'release');
    const contended = path.join(root, 'contended');
    const { endpoint } = resolveHostEndpoint(root);
    await mkdir(path.join(root, '.saturn'));
    await writeFile(
      path.join(root, '.saturn', 'config.toml'),
      `version = 1
default_profile = "local/fixed"

[providers.local]
protocol = "openai-responses"
base_url = ${JSON.stringify(fixture.baseURL)}
credential_ref = "none"
models = ["fixed", "alternate"]
`,
    );
    // Keep the real listener closed until every losing CLI's Host reports lock contention.
    await writeFile(
      entry,
      `import { appendFileSync, existsSync } from 'node:fs';
import { Server } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
const listen = Server.prototype.listen;
Server.prototype.listen = function (address, ...args) {
  if (address !== ${JSON.stringify(endpoint)}) return listen.call(this, address, ...args);
  void (async () => {
    while (!existsSync(${JSON.stringify(release)})) await delay(15);
    listen.call(this, address, ...args);
  })();
  return this;
};
const write = process.stderr.write;
process.stderr.write = function (chunk, ...args) {
  if (String(chunk).includes('"error":"WORKSPACE_OWNED"')) appendFileSync(${JSON.stringify(contended)}, process.ppid + '\\n');
  return write.call(this, chunk, ...args);
};
await import(${JSON.stringify(pathToFileURL(path.resolve('apps/runtime-host/dist/index.js')).href)});
`,
    );
    const env = fixtureProcessEnvironment({
      ...process.env,
      SATURN_HOME: path.join(root, 'user'),
      SATURN_HOST_ENTRY: entry,
      SATURN_HOST_READY_TIMEOUT_MS: '35000',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    });
    const models = Array.from({ length: clients }, (_, index) => (index % 2 === 0 ? 'fixed' : 'alternate'));
    const executions = Promise.allSettled(
      models.map((model, index) =>
        execute(
          process.execPath,
          [
            'apps/cli/dist/index.js',
            '-C',
            root,
            'exec',
            '--text',
            `Report readiness for client ${index + 1} with ${model}.`,
            '--profile',
            `local/${model}`,
            '--permission-mode',
            'strict',
            '--json',
          ],
          { env, windowsHide: true, timeout: 45000 },
        ),
      ),
    );
    try {
      await vi.waitFor(
        async () => {
          const contenders = (await readFile(contended, 'utf8')).trim().split('\n');
          expect(new Set(contenders).size).toBe(clients - 1);
        },
        { timeout: 20000 },
      );
      await writeFile(release, '');
      const runIds = [];
      for (const execution of await executions) {
        if (execution.status === 'rejected') throw execution.reason;
        const frame = JSON.parse(execution.value.stdout.trim().split('\n').at(-1)!);
        expect(frame).toMatchObject({ ok: true, type: 'result', result: { status: 'completed' } });
        runIds.push(frame.result.runId);
      }
      expect(new Set(runIds).size).toBe(clients);
      expect(fixture.requests.map(({ body }) => body.model).sort()).toEqual(models.sort());
      expect((await ipc(root, { type: 'host.status' })).result).toMatchObject({ epoch: 1 });
    } finally {
      await writeFile(release, '');
      await executions;
      await stopHost(root).catch(() => undefined);
      await fixture.close();
    }
  },
  60000,
);

it('submit rejects human approvals in a strict non-interactive Run without blocking', async () => {
  const root = await mkdtemp(path.resolve('.tmp/host-headless-permission-'));
  const fixture = await modelFixture((body, index) => {
    if (!index)
      return {
        response: nativeResponse([
          callItem('shell', JSON.stringify({ command: 'echo must-not-run' }), 'headless_denied'),
        ]),
      };
    expect(JSON.stringify(body.input)).toContain('requires an operator response');
    return { response: nativeResponse([textItem('Denied tool acknowledged.')], { id: 'response_denied' }) };
  });
  const owner = host(root, headlessEnvironment(root, fixture.baseURL));
  try {
    await owner.ready;
    const submitted = await cli(
      root,
      'submit',
      '--text',
      'Try a command.',
      '--permission-mode',
      'strict',
      '--non-interactive',
    );
    const { runId } = submitted.result;
    expect((await cli(root, 'wait', runId, '--timeout-ms', '5000')).result.status).toBe('completed');
    expect(JSON.stringify(fixture.requests[0]!.body.tools)).not.toContain('ask_operator');
    const result = (await cli(root, 'query', runId)).result;
    expect(result.tools).toContainEqual(
      expect.objectContaining({ result: expect.objectContaining({ effect: 'none' }) }),
    );
    await cli(root, 'shutdown');
    expect(await owner.exited).toBe(0);
  } finally {
    if (owner.child.exitCode === null) {
      owner.child.kill('SIGKILL');
      await owner.exited;
    }
    await fixture.close();
  }
}, 25000);

it('rejects exec without an explicit or configured policy before starting a Host', async () => {
  const root = await mkdtemp(path.resolve('.tmp/host-headless-policy-'));
  const fixture = await modelFixture();
  const env = headlessEnvironment(root, fixture.baseURL);
  try {
    const result = await execute(
      process.execPath,
      ['apps/cli/dist/index.js', '-C', root, 'exec', '--text', 'Do work', '--json'],
      { env, windowsHide: true, timeout: 12000 },
    ).catch((error: { code: number; stdout: string }) => error);
    expect(result).toHaveProperty('code', 2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { code: 'USAGE', detail: expect.stringContaining('--permission-mode') },
    });
    expect(fixture.requests).toHaveLength(0);
    await expect(ipc(root, { type: 'host.status' })).rejects.toBeDefined();
  } finally {
    await fixture.close();
  }
}, 20000);

it('exec honors a workspace permission default without a CLI flag', async () => {
  const root = await mkdtemp(path.resolve('.tmp/host-headless-configured-policy-'));
  const fixture = await modelFixture();
  const env = headlessEnvironment(root, fixture.baseURL);
  try {
    await mkdir(path.join(root, '.saturn'));
    await writeFile(
      path.join(root, '.saturn', 'config.toml'),
      'version = 1\n[providers]\n[run_defaults]\npermission_mode = "strict"\n',
    );
    const reply = await execute(
      process.execPath,
      ['apps/cli/dist/index.js', '-C', root, 'exec', '--text', 'Report readiness.', '--json'],
      { env, windowsHide: true, timeout: 12000 },
    );
    expect(JSON.parse(reply.stdout.trim().split('\n').at(-1)!)).toMatchObject({
      type: 'result',
      result: { status: 'completed' },
    });
    expect(fixture.requests).toHaveLength(1);
  } finally {
    await stopHost(root).catch(() => undefined);
    await fixture.close();
  }
}, 25000);

function invokeTaskCli(root: string, env: NodeJS.ProcessEnv, args: string[], stdin?: string | Buffer) {
  const child = execute(process.execPath, ['apps/cli/dist/index.js', '-C', root, ...args, '--json'], {
    env,
    windowsHide: true,
    timeout: 15000,
  });
  if (stdin !== undefined) {
    child.child.stdin?.on('error', () => {
      /* A CLI that rejects oversized input can close the pipe early. */
    });
    child.child.stdin?.end(stdin);
  }
  return child.then(
    ({ stdout }) => ({
      exitCode: 0,
      frames: stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    }),
    (error: { code: unknown; stdout: string }) => {
      if (typeof error.code !== 'number') throw error;
      return {
        exitCode: error.code,
        frames: error.stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      };
    },
  );
}

it('exec and submit preserve UTF-8 file or stdin text and select the exact explicit Host config', async () => {
  const root = await realpath(await mkdtemp(path.resolve('.tmp/host-headless-explicit-')));
  const fixture = await modelFixture((body) => ({
    response: nativeResponse([textItem('Done')], { model: String(body.model) }),
  }));
  const env = fixtureProcessEnvironment({ ...process.env, SATURN_HOME: path.join(root, 'user') });
  const config = path.join(root, 'explicit config.toml');
  const otherConfig = path.join(root, 'another config.toml');
  const configText = `version = 1
default_profile = "fixture/explicit-model"
[providers.fixture]
protocol = "openai-responses"
base_url = ${JSON.stringify(fixture.baseURL)}
credential_ref = "none"
models = ["explicit-model"]
[run_defaults]
permission_mode = "strict"
`;
  const filename = path.join(root, 'task prompt.md');
  const filePrompt =
    '\ufeff  请保留原始格式\r\n```ts\r\nconst text = "原文";\r\n```\r\n' + 'source line\r\n'.repeat(3000);
  const stdinPrompt = '说明 "你好"\n\n```sh\necho 🪐\n```\n  \n';
  try {
    await Promise.all([
      writeFile(config, configText),
      writeFile(otherConfig, configText),
      writeFile(filename, filePrompt),
    ]);
    const run = (args: string[], input?: string) => invokeTaskCli(root, env, args, input);
    const relativeConfig = path.relative(process.cwd(), config);
    const relativePrompt = path.relative(process.cwd(), filename);
    const exec = await run(['exec', '--config', relativeConfig, '--text-file', relativePrompt]);
    expect(exec.exitCode).toBe(0);
    expect(exec.frames.at(-1)).toMatchObject({ type: 'result', result: { status: 'completed' } });
    const before = (await ipc(root, { type: 'host.status' })).result;

    const submit = await run(['--config', relativeConfig, 'submit', '--stdin'], stdinPrompt);
    expect(submit).toMatchObject({
      exitCode: 0,
      frames: [{ ok: true, result: { runId: expect.any(String) } }],
    });
    await expect(run(['wait', submit.frames[0].result.runId])).resolves.toMatchObject({ exitCode: 0 });
    expect((await ipc(root, { type: 'host.status' })).result).toMatchObject({ epoch: before.epoch });
    expect(fixture.requests).toHaveLength(2);
    for (const [index, prompt] of [filePrompt, stdinPrompt].entries()) {
      expect(fixture.requests[index]!.body.model).toBe('explicit-model');
      expect(JSON.stringify(fixture.requests[index]!.body.input)).toContain(JSON.stringify(prompt));
    }

    for (const args of [
      ['--config', otherConfig, 'exec', '--text', 'Do not submit'],
      ['submit', '--start-host', '--config', otherConfig, '--text', 'Do not submit'],
      ['submit', '--config', otherConfig, '--text', 'Do not submit'],
    ]) {
      await expect(run(args)).resolves.toMatchObject({
        exitCode: 3,
        frames: [
          { ok: false, error: { code: 'HOST_CONFIG_MISMATCH', detail: expect.stringContaining('TOML') } },
        ],
      });
    }
    expect((await ipc(root, { type: 'host.status' })).result).toMatchObject({ epoch: before.epoch });
    expect(fixture.requests).toHaveLength(2);
  } finally {
    await stopHost(root).catch(() => undefined);
    await fixture.close();
  }
}, 35000);

it('rejects a file that only exceeds the limit in the full request without adding an empty session', async () => {
  const root = await realpath(await mkdtemp(path.resolve('.tmp/host-prompt-frame-budget-')));
  const fixture = await modelFixture();
  const env = headlessEnvironment(root, fixture.baseURL);
  const run = (...args: string[]) => invokeTaskCli(root, env, args);
  const file = path.join(root, 'near-limit.txt');
  try {
    const control = await run('exec', '--text', 'Report readiness.', '--permission-mode', 'strict');
    expect(control.exitCode).toBe(0);
    const sessions = () => ipc(root, { type: 'session.list' }).then((reply) => reply.result);
    const before = await sessions();
    expect(before).toHaveLength(1);

    for (const [command, character] of [
      ['exec', 'x'],
      ['submit', '"'],
      ['exec', '界'],
    ] as const) {
      const encodedBytes = Buffer.byteLength(JSON.stringify(character)) - 2;
      const text = character.repeat(Math.floor((maxFrameBytes - 8) / encodedBytes));
      await writeFile(file, text);
      const result = await run(command, '--text-file', file, '--permission-mode', 'strict');
      expect(result).toMatchObject({
        exitCode: 2,
        frames: [{ ok: false, error: { code: 'USAGE', detail: expect.stringContaining('8 MiB') } }],
      });
      expect(await sessions()).toEqual(before);
    }
    expect(fixture.requests).toHaveLength(1);
  } finally {
    await stopHost(root).catch(() => undefined);
    await fixture.close();
  }
}, 30000);

it('rejects invalid submission sources before starting a Host and reports structured errors', async () => {
  const root = await realpath(await mkdtemp(path.resolve('.tmp/host-headless-prompt-errors-')));
  const env = fixtureProcessEnvironment({ ...process.env, SATURN_HOME: path.join(root, 'user') });
  const invalidUtf8 = path.join(root, 'invalid.md');
  const oversized = path.join(root, 'oversized.md');
  await Promise.all([
    writeFile(invalidUtf8, Buffer.from([0xc0, 0xaf])),
    // JSON escaping can exceed the Host frame limit even when the source file fits.
    writeFile(oversized, '\0'.repeat(Math.ceil(maxFrameBytes / 6))),
  ]);
  const cases: [args: string[], message: string, stdin?: string | Buffer][] = [
    [['exec'], '选择一种'],
    [['exec', '--text', 'task', '--stdin'], '选择一种'],
    [['submit', '--text-file', oversized, '--stdin'], '选择一种'],
    [['submit', '--text-file', path.join(root, 'missing.md')], '无法读取 --text-file'],
    [['exec', '--text-file', root], '普通文件'],
    [['submit', '--text-file', invalidUtf8], 'UTF-8'],
    [['submit', '--text-file', oversized], '8 MiB'],
    [['exec', '--stdin'], '内容为空', ' \r\n  '],
    [['submit', '--stdin'], '8 MiB', Buffer.alloc(maxFrameBytes + 1, 'x')],
  ];
  await Promise.all(
    cases.map(async ([flags, message, stdin]) => {
      await expect(invokeTaskCli(root, env, [...flags, '--start-host'], stdin)).resolves.toMatchObject({
        exitCode: 2,
        frames: [
          { ok: false, error: { code: 'USAGE', detail: expect.stringContaining(message), retryable: false } },
        ],
      });
    }),
  );
  await expect(ipc(root, { type: 'host.status' })).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' });
}, 20000);

it.each(['workspace', 'environment'])(
  'exec sends no Authorization for a local keyless provider from %s',
  async (source) => {
    const root = await mkdtemp(path.resolve('.tmp/host-local-keyless-provider-'));
    const fixture = await modelFixture(() => ({
      response: {
        id: 'local-keyless-chat',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Ready.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
      },
    }));
    const env = fixtureProcessEnvironment({ ...process.env, SATURN_HOME: path.join(root, 'user') });
    env.NO_PROXY = env.no_proxy = '127.0.0.1,localhost';
    try {
      if (source === 'workspace') {
        await mkdir(path.join(root, '.saturn'));
        await writeFile(
          path.join(root, '.saturn', 'config.toml'),
          `
version = 1
default_profile = "ollama/fixed"

[providers.ollama]
protocol = "openai-chat"
base_url = ${JSON.stringify(fixture.baseURL)}
credential_ref = "none"
models = ["fixed"]
`,
        );
      } else {
        env.SATURN_PROVIDER_BASE_URL = fixture.baseURL;
        env.SATURN_PROVIDER_PROTOCOL = 'openai-chat';
        env.SATURN_PROVIDER_MODEL = 'fixed';
        env.SATURN_PROVIDER_CREDENTIAL_REF = 'none';
      }
      const { stdout } = await execute(
        process.execPath,
        [
          'apps/cli/dist/index.js',
          '-C',
          root,
          'exec',
          '--text',
          'Are you ready?',
          '--permission-mode',
          'strict',
          '--json',
        ],
        { env, windowsHide: true, timeout: 18000 },
      );
      expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toMatchObject({
        ok: true,
        type: 'result',
        result: { status: 'completed' },
      });
      expect(
        fixture.requests.map(({ url, headers }) => ({ url, authorization: headers.authorization })),
      ).toEqual([{ url: '/custom/v1/chat/completions', authorization: undefined }]);
    } finally {
      await stopHost(root).catch(() => undefined);
      await fixture.close();
    }
  },
  25000,
);

it('exec times out and cancels its Run while leaving a pre-existing Host online', async () => {
  const root = await mkdtemp(path.resolve('.tmp/host-headless-existing-'));
  const fixture = await modelFixture(() => ({ response: nativeResponse(), delayMs: 3500 }));
  const env = headlessEnvironment(root, fixture.baseURL);
  const owner = host(root, env);
  try {
    const ready = await owner.ready;
    const result = await execute(
      process.execPath,
      [
        'apps/cli/dist/index.js',
        '-C',
        root,
        'exec',
        '--text',
        'Slow task.',
        '--permission-mode',
        'strict',
        '--timeout-ms',
        '1500',
        '--json',
      ],
      { env, windowsHide: true, timeout: 12000 },
    ).catch((error: { code: number; stdout: string }) => error);
    expect(result).toHaveProperty('code', 124);
    const frames = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(frames.at(-1)).toMatchObject({ ok: false, type: 'timeout', error: { code: 'EXEC_TIMEOUT' } });
    const runId = frames.find((frame) => frame.type === 'submitted')?.result.runId;
    expect(runId).toEqual(expect.any(String));
    const status = await ipc(root, { type: 'host.status' });
    expect(status.result.epoch).toBe(ready.epoch);
    await expect
      .poll(async () => (await ipc(root, { type: 'run.query', runId })).result.status)
      .toBe('cancelled');
    await cli(root, 'shutdown');
    expect(await owner.exited).toBe(0);
  } finally {
    if (owner.child.exitCode === null) {
      owner.child.kill('SIGKILL');
      await owner.exited;
    }
    await fixture.close();
  }
}, 25000);

it('checks discovered Modes offline, selects a short name, and switches to a discovered Mode in the REPL', async () => {
  const root = await mkdtemp(path.resolve('.tmp/host-discovered-mode-'));
  const home = path.join(root, 'user');
  const modeDir = path.join(home, 'modes', 'example');
  await mkdir(modeDir, { recursive: true });
  await writeFile(path.join(modeDir, 'mode.toml'), '[modes."example@1"]\ndisplay_name = "Example"\n');
  const env = fixtureProcessEnvironment({ ...process.env, SATURN_HOME: home });
  const run = (...args: string[]) =>
    execute(process.execPath, ['apps/cli/dist/index.js', '-C', root, ...args], {
      env,
      windowsHide: true,
      timeout: 15000,
    });
  const check = await run('config', 'check', '--json');
  expect(JSON.parse(check.stdout).result.availableModes).toContainEqual(
    expect.objectContaining({ ref: 'example@1' }),
  );
  const runtimeFile = path.join(workspaceDataDir(root, env), 'runtime.sqlite');
  await expect(readFile(runtimeFile)).rejects.toMatchObject({
    code: 'ENOENT',
  });

  try {
    const selected = run('--mode', 'example');
    selected.child.stdin!.end('/mode\n/exit\n');
    expect((await selected).stdout).toContain('Active mode: Example (example@1)');
    expect(JSON.parse((await run('status', '--json')).stdout).result.activeMode.ref).toBe('example@1');
    await stopHost(root);

    const switched = run('--mode', 'default');
    switched.child.stdin!.end('/mode example\n/mode\n/exit\n');
    expect((await switched).stdout).toContain('已切换至模式: Example (example@1)');

    expect((await readFile(runtimeFile)).subarray(0, 15).toString()).toBe('SQLite format 3');
    await expect(readFile(path.join(root, '.saturn', 'runtime.sqlite'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const status = JSON.parse((await run('status', '--json')).stdout).result;
    expect(status.activeMode.ref).toBe('example@1');
    expect(status.availableModes).toContainEqual(status.activeMode);
  } finally {
    await stopHost(root).catch(() => undefined);
  }
}, 45000);

it('confirms a local Host stop when the listener closes without an acknowledgement', async () => {
  const root = await mkdtemp(path.resolve('.tmp/host-stop-'));
  const { endpoint } = resolveHostEndpoint(root);
  if (process.platform !== 'win32') await mkdir(path.dirname(endpoint), { recursive: true });
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
      server.close();
      socket.end();
    });
  });
  await once(server.listen(endpoint), 'listening');
  const closed = once(server, 'close');
  try {
    await expect(stopHost(root)).resolves.toBeUndefined();
  } finally {
    if (server.listening) server.close();
    await closed;
  }
});

function host(root: string, env = fixtureProcessEnvironment(), args: string[] = []) {
  const child = spawn(process.execPath, ['apps/runtime-host/dist/index.js', root, ...args], {
    cwd: path.resolve('.'),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  let stderr = '';
  child.stderr.on('data', (data) => {
    stderr += String(data);
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const ready = new Promise<{ epoch: number; status?: unknown }>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Host startup timeout: ' + stderr));
    }, 15000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error(stderr));
    });
    child.stdout.on('data', (data) => {
      output += String(data);
      if (output.includes('\n')) {
        clearTimeout(timer);
        resolve(JSON.parse(output.split('\n')[0]!));
      }
    });
  });
  return { child, ready, exited, stderr: () => stderr };
}
async function ipc(root: string, command: unknown) {
  const reply = await request(root, command, randomUUID(), 15000);
  if (!reply.ok) throw reply.error;
  return { ...reply, result: reply.result as Record<string, unknown> };
}

async function cli(root: string, ...args: string[]) {
  const { stdout } = await execute(process.execPath, ['apps/cli/dist/index.js', root, ...args, '--json'], {
    windowsHide: true,
    timeout: 15000,
  });
  return JSON.parse(stdout);
}

async function repl(root: string, line: string, ...args: string[]) {
  const execution = execute(process.execPath, ['apps/cli/dist/index.js', '--workspace', root, ...args], {
    cwd: path.resolve('.'),
    env: fixtureProcessEnvironment(),
    windowsHide: true,
    timeout: 15000,
  });
  execution.child.stdin!.end(line + '\n');
  return execution;
}

it('drains queued pipe commands after EOF and stops at /exit', async () => {
  const root = await mkdtemp(path.resolve('.tmp/host-pipe-'));
  const owner = host(root);
  try {
    await owner.ready;
    const session = await cli(root, 'session', '--title', 'Piped session');

    const { stdout } = await repl(
      root,
      [
        `/resume ${session.result.sessionId}`,
        '',
        '/export output.jsonl',
        '/exit',
        '/export ignored.jsonl',
      ].join('\r\n'),
    );
    expect(stdout).toContain('3 条记录');
    expect(await readFile(path.join(root, 'output.jsonl'), 'utf8')).toContain('"kind":"session.created"');
    await expect(readFile(path.join(root, 'ignored.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });

    const untilEmpty = await repl(root, `/resume ${session.result.sessionId}\n/export final.jsonl`);
    expect(untilEmpty.stdout).toContain('3 条记录');
    expect(await readFile(path.join(root, 'final.jsonl'), 'utf8')).toContain('"kind":"session.created"');

    await cli(root, 'shutdown');
    expect(await owner.exited).toBe(0);
  } finally {
    if (owner.child.exitCode === null) {
      owner.child.kill('SIGKILL');
      await owner.exited;
    }
  }
}, 45000);

it('runs independent built Host and CLI, excludes a second process, survives crash, fences epochs and closes gracefully', async () => {
  const root = await mkdtemp(path.resolve('.tmp/host-'));
  let owner = host(root);
  let ready = await owner.ready;
  try {
    expect(ready.epoch).toBe(1);
    const second = host(root);
    await expect(second.ready).rejects.toThrow('WORKSPACE_OWNED');
    expect(await second.exited).toBe(1);
    const readinessStatus = parseHostStatusResult(ready.status);
    expect(readinessStatus).toMatchObject({ epoch: 1, cursor: '0', activeMode: expect.any(Object) });
    expect(readinessStatus?.availableModes).toContainEqual(readinessStatus?.activeMode);
    expect((await cli(root, 'status')).result).toMatchObject({
      epoch: 1,
      cursor: readinessStatus?.cursor,
      activeMode: readinessStatus?.activeMode,
    });
    expect(await ipc(root, { type: 'workspace.query' })).toMatchObject({ ok: true, result: [] });
    const w = await cli(root, 'init');
    expect(w).toMatchObject({
      ok: true,
      result: { workspaceId: expect.any(String), cursor: '1' },
    });
    expect(await ipc(root, { type: 'workspace.query' })).toMatchObject({
      ok: true,
      result: [{ id: w.result.workspaceId, status: 'open', rootUri: pathToFileURL(root).href }],
    });
    const s = await cli(root, 'session', '--title', 'Persistent session');
    const listed = await ipc(root, { type: 'session.list', workspaceId: w.result.workspaceId });
    expect(listed).toMatchObject({
      ok: true,
      result: [
        {
          id: s.result.sessionId,
          workspaceId: w.result.workspaceId,
          title: 'Persistent session',
          runCount: 0,
        },
      ],
    });
    expect(await ipc(root, { type: 'session.list', workspaceId: 'missing-workspace' })).toMatchObject({
      ok: true,
      result: [],
    });
    expect((await ipc(root, { type: 'session.list' })).result).toEqual(listed.result);
    expect(s).toMatchObject({
      ok: true,
      result: { sessionId: expect.any(String), cursor: expect.any(String) },
    });
    const emptyUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      requests: 0,
    };
    expect(await ipc(root, { type: 'session.usage', sessionId: s.result.sessionId })).toMatchObject({
      ok: true,
      result: { sessionId: s.result.sessionId, main: emptyUsage, subagent: emptyUsage, total: emptyUsage },
    });
    const commandId = randomUUID();
    const submit = {
      type: 'run.submit',
      input: {
        workspaceId: w.result.workspaceId,
        sessionId: s.result.sessionId,
        content: [{ type: 'text', text: 'admit only' }],
        config,
      },
    };
    expect(await request(root, submit, commandId)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_CONFIG' },
    });
    expect(await request(root, submit, commandId)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_CONFIG' },
    });
    const query = { type: 'run.query', runId: 'not-admitted' };
    expect(await request(root, query, randomUUID())).toMatchObject({
      requestId: expect.any(String),
      ok: false,
      error: {
        code: 'NOT_FOUND',
        diagnosticId: expect.stringMatching(/^[a-f0-9-]{36}$/),
        retryable: false,
      },
    });
    owner.child.kill('SIGKILL');
    await owner.exited;
    owner = host(root);
    ready = await owner.ready;
    expect(ready.epoch).toBe(2);
    expect(await request(root, query, randomUUID())).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    expect((await repl(root, '/shutdown')).stdout).toContain('Host stopped.');
    expect(await owner.exited).toBe(0);
    owner = host(root);
    ready = await owner.ready;
    expect(ready.epoch).toBe(3);
    expect((await ipc(root, { type: 'session.query', sessionId: s.result.sessionId })).result.title).toBe(
      'Persistent session',
    );
    expect((await repl(root, `/resume ${s.result.sessionId}`)).stdout).toContain(
      `--session ${s.result.sessionId}`,
    );
    const exported = await repl(root, '/export out/session.jsonl', '--session', String(s.result.sessionId));
    expect(exported.stdout).toContain('3 条记录');
    const jsonl = await readFile(path.join(root, 'out', 'session.jsonl'), 'utf8');
    const records = jsonl
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string });
    expect(records.map(({ kind }) => kind)).toEqual([
      'session.created',
      'agent_session.created',
      'session.agent.bound',
    ]);
    const exportCommand = { type: 'session.export', sessionId: s.result.sessionId };
    const firstPage = await ipc(root, { ...exportCommand, limit: 1 });
    expect(firstPage).toMatchObject({
      ok: true,
      result: { through: expect.any(String), nextAfter: expect.any(String) },
    });
    const continuation = await ipc(root, {
      ...exportCommand,
      after: firstPage.result.nextAfter,
      through: firstPage.result.through,
    });
    expect(continuation).toMatchObject({
      ok: true,
      result: {
        sessionId: s.result.sessionId,
        through: firstPage.result.through,
        records: [{ kind: 'agent_session.created' }, { kind: 'session.agent.bound' }],
      },
    });
    await cli(root, 'shutdown');
    expect(await owner.exited).toBe(0);
  } finally {
    if (owner.child.exitCode === null) {
      owner.child.kill('SIGKILL');
      await owner.exited;
    }
  }
}, 45000);
