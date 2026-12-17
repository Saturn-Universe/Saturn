import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { saveDeliverables } from '@saturn-universe/storage/deliverables';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { modelFixture, nativeResponse, sseResponse } from './fixtures/responses-fixtures.js';

const execute = promisify(execFile);

async function testWorkspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'saturn-web-cli-')));
  const home = path.join(root, 'home');
  const env = fixtureProcessEnvironment({ ...process.env, SATURN_HOME: home });
  const entry = env.SATURN_TEST_RELEASE
    ? path.join(env.SATURN_TEST_RELEASE, 'saturn.mjs')
    : path.resolve('apps/cli/dist/index.js');
  const state = path.join(home, 'web-gateway.json');

  const cli = (...args: string[]) => inWorkspace(root, ...args);
  async function inWorkspace(workspace: string, ...args: string[]) {
    const { stdout } = await execute(process.execPath, [entry, '-C', workspace, ...args, '--json'], {
      env,
      windowsHide: true,
      timeout: 35_000,
    }).catch((error: { stdout?: string; stderr?: string }) => {
      const message = JSON.parse(error.stdout?.trim() || '{}').error;
      if (message) throw Object.assign(new Error(message.detail ?? message.code), message);
      throw error;
    });
    const result = JSON.parse(stdout);
    expect(result.ok).toBe(true);
    return result.result;
  }

  return {
    home,
    root,
    env,
    cli,
    inWorkspace,
    state,
    // Shutdown acknowledges the request before Windows releases the SQLite handles.
    remove: () => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }),
  };
}

it('applies local Provider revisions independently across two live Hosts and retries a failed workspace', async () => {
  const { root, cli, inWorkspace, remove } = await testWorkspace();
  const secondary = path.join(root, 'second');
  const config = path.join(secondary, '.saturn', 'config.toml');
  await mkdir(path.dirname(config), { recursive: true });
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }
  const gate = deferred();
  const cancelGate = deferred();
  const fixture = await modelFixture(async (_body, index) => {
    const text = sseResponse(nativeResponse());
    if (index !== 0 && index !== 2)
      return _body.stream ? { sse: true, text } : { response: nativeResponse() };
    if (!_body.stream) {
      await (index === 0 ? gate : cancelGate).promise;
      return { response: nativeResponse() };
    }
    const split = text.indexOf('\n\n') + 2;
    async function* chunks() {
      yield text.slice(0, split);
      await (index === 0 ? gate : cancelGate).promise;
      yield text.slice(split);
    }
    return { sse: true, chunks: chunks(), text: '' };
  });
  try {
    const [{ workspaceId }] = await Promise.all([
      cli('init', '--start-host'),
      inWorkspace(secondary, 'init', '--start-host'),
    ]);
    const { webLogin } = await cli('web', '--workspace', secondary);
    const { origin } = new URL(webLogin.url);
    const cookie = (await fetch(webLogin.url, { redirect: 'manual' })).headers
      .get('set-cookie')!
      .split(';')[0]!;
    async function send(path: string, body: object, method = 'POST') {
      const response = await fetch(origin + '/api/' + path, {
        method,
        headers: { cookie, origin, 'X-Saturn-CSRF': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const raw = await response.text();
      expect(raw).not.toContain('temporary-api-');
      expect(response.status).toBeLessThan(300);
      return JSON.parse(raw);
    }
    const status = async (workspaceRoot: string) =>
      (await send('rpc', { workspaceRoot, command: { type: 'host.status' } })).result;
    const firstEpoch = (await status(root)).epoch;
    const api = 'local/providers';
    const service = {
      id: 'fixture',
      models: ['fixed'],
      protocol: 'openai-responses',
      baseURL: fixture.baseURL,
      apiKey: 'temporary-api-first',
    };
    expect((await send(api, service)).workspaces).toMatchObject([{ state: 'applied' }, { state: 'applied' }]);
    async function stream(title: string) {
      const { sessionId } = (await send('rpc', { command: { type: 'session.create', workspaceId, title } }))
        .result;
      return (
        await send('rpc', {
          command: {
            type: 'run.submit',
            input: {
              workspaceId,
              sessionId,
              config: { streamText: true },
              content: [{ type: 'text', text: title }],
            },
          },
        })
      ).result;
    }
    const { runId } = await stream('First');
    await vi.waitFor(() => expect(fixture.requests).toHaveLength(1), { timeout: 10000 });
    await writeFile(config, 'invalid TOML');
    const rotated = { ...service, models: ['fixed', 'extra'], apiKey: 'temporary-api-rotated' };
    expect(await send(api + '/fixture', rotated, 'PUT')).toMatchObject({
      saved: true,
      workspaces: [{ state: 'applied' }, { state: 'failed' }],
    });
    expect((await status(secondary)).profiles).toHaveLength(1);
    const current = await status(root);
    expect(current.profiles).toHaveLength(2);
    expect(current.epoch).toBe(firstEpoch);
    await rm(config);
    const retry = await send(api + '/reload', {});
    expect(retry.workspaces).toMatchObject([
      { state: 'applied', generation: current.providerReload.generation },
      { state: 'applied' },
    ]);
    const next = await inWorkspace(secondary, 'submit', '--text', 'Second');
    await vi.waitFor(
      async () => expect((await inWorkspace(secondary, 'query', next.runId)).status).toBe('completed'),
      { timeout: 4000 },
    );
    expect(fixture.requests[0]?.body.stream).toBe(true);
    expect(fixture.requests.map((r) => r.headers.authorization)).toEqual([
      'Bearer temporary-api-first',
      'Bearer temporary-api-rotated',
    ]);
    await send(api + '/fixture', {}, 'DELETE');
    expect((await status(root)).profiles ?? []).toEqual([]);
    gate.resolve();
    expect((await cli('wait', runId, '--timeout-ms', '12000')).status).toBe('completed');
    await send(api, rotated);
    const active = await stream('Third');
    await vi.waitFor(() => expect(fixture.requests).toHaveLength(3), { timeout: 10000 });
    await send(api + '/fixture?deactivate=confirm', {}, 'DELETE');
    await vi.waitFor(
      async () =>
        expect(
          (await send('rpc', { command: { type: 'run.query', runId: active.runId } })).result.status,
        ).toBe('cancelled'),
      { timeout: 10000 },
    );
    expect((await status(root)).profiles ?? []).toEqual([]);
  } finally {
    gate.resolve();
    cancelGate.resolve();
    await cli('shutdown', 'web').catch(() => {});
    await Promise.all([cli('shutdown').catch(() => {}), inWorkspace(secondary, 'shutdown').catch(() => {})]);
    await fixture.close();
    await remove();
  }
}, 65000);

it('shares one detached daemon across simultaneous starts, issues fresh links, and recovers from stale state', async () => {
  const { cli, state, home, remove } = await testWorkspace();
  try {
    expect((await cli('shutdown', 'web', '--start-host')).webShutdown).toEqual({
      stopped: true,
      alreadyStopped: true,
    });
    await expect(stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
    const staggered = await Promise.all(Array.from({ length: 4 }, () => cli('web', '--port', '0')));
    const logins = staggered.map((result) => result.webLogin);
    const [first] = logins;
    expect(new Set(logins.map(({ pid }) => pid))).toEqual(new Set([first.pid]));
    expect(new Set(logins.map(({ url }) => url)).size).toBe(4);
    expect(logins.filter(({ reused }) => !reused)).toHaveLength(1);
    const login = (await cli('web')).webLogin;
    expect(login).toMatchObject({ pid: first.pid, reused: true, logPath: first.logPath });
    expect((await fetch(login.url, { redirect: 'manual' })).status).toBe(302);
    const url = new URL(login.url);
    const port = Number(url.port);
    await expect(cli('web', '--port', String(port === 65535 ? port - 1 : port + 1))).rejects.toMatchObject({
      code: 'WEB_LISTEN_CONFLICT',
      message: expect.stringContaining('saturn shutdown web'),
    });
    await expect(cli('web', '--host', '0.0.0.0')).rejects.toMatchObject({ code: 'USAGE' });
    expect(await cli('status')).toMatchObject({
      host: { status: 'stopped' },
      webGateway: { status: 'running', url: url.origin + '/', pid: login.pid, logPath: login.logPath },
    });
    if (process.platform !== 'win32') {
      expect((await stat(state)).mode & 0o777).toBe(0o600);
    } else {
      const script = `
$acl = (Get-Item -LiteralPath $env:CHECK_WEB_STATE).GetAccessControl()
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me) { exit 1 }
`;
      const powershell = path.join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: { ...process.env, CHECK_WEB_STATE: state },
        windowsHide: true,
        timeout: 5000,
      });
    }
    const stale = JSON.parse(await readFile(state, 'utf8'));
    process.kill(login.pid, 'SIGKILL');
    await vi.waitFor(async () => await expect(fetch(url.origin)).rejects.toThrow(), { timeout: 5000 });
    // A stale PID can have been reassigned to an unrelated process.
    await writeFile(state, JSON.stringify({ ...stale, pid: process.pid }));
    const replacement = (await cli('web')).webLogin;
    const active = JSON.parse(await readFile(state, 'utf8'));
    expect(replacement.reused).toBe(false);
    expect(active.epoch).not.toBe(stale.epoch);
    expect(replacement.pid).not.toBe(login.pid);
    expect((await cli('shutdown', 'web')).webShutdown).toEqual({ stopped: true, alreadyStopped: false });
    await expect(stat(state)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(cli('status')).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE' });
    expect((await cli('shutdown', 'web')).webShutdown).toEqual({ stopped: true, alreadyStopped: true });
    expect(await readFile(login.logPath, 'utf8')).toContain('Web gateway stopped');
    await expect(cli('web', '--port', '65536')).rejects.toMatchObject({ code: 'USAGE' });
  } finally {
    await cli('shutdown', 'web').catch(() => {});
    await remove();
  }
}, 30_000);

it('manages local providers through the CLI configuration writer without returning credentials', async () => {
  const { cli, home, remove } = await testWorkspace();
  try {
    const login = (await cli('web')).webLogin;
    const { origin } = new URL(login.url);
    const cookie = (await fetch(login.url, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const endpoint = origin + '/api/local/providers';
    const headers = { origin, cookie, 'X-Saturn-CSRF': '1', 'Content-Type': 'application/json' };
    const key = 'test-secret-for-provider';
    async function call(method = 'GET', body?: object, suffix = '') {
      const response = await fetch(endpoint + suffix, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const raw = await response.text();
      expect(raw).not.toContain(key);
      expect(raw).not.toContain('credential_ref');
      return { status: response.status, data: JSON.parse(raw) };
    }
    expect((await fetch(endpoint)).status).toBe(403);
    expect((await fetch(endpoint, { method: 'POST', headers: { cookie, origin } })).status).toBe(403);
    expect((await call()).data.providers).toEqual([]);
    const service = {
      id: 'my-service',
      models: ['one', 'two'],
      baseURL: 'https://example.org/v1',
      protocol: 'openai-chat',
      apiKey: key,
      defaultModel: 'two',
    };
    for (const baseURL of [
      'https://a:p@example.org',
      'https://example.org?q=1',
      'https://example.org/#fragment',
      'http://example.org',
      'https://example.org/' + key,
    ]) {
      expect((await call('POST', { ...service, baseURL })).status).toBe(400);
    }
    expect((await call('POST', { ...service, apiKey: '' })).status).toBe(400);
    expect(await call('POST', service)).toMatchObject({
      status: 201,
      data: { saved: true, restartRequired: false, workspaces: [{ state: 'unavailable' }] },
    });
    expect((await call('POST', service)).status).toBe(409);
    expect((await call()).data.providers).toEqual([
      {
        id: service.id,
        models: service.models,
        protocol: service.protocol,
        configured: true,
        baseURL: service.baseURL,
        defaultModel: 'two',
      },
    ]);
    expect(await readFile(path.join(home, 'config.toml'), 'utf8')).not.toContain(key);
    expect(await readFile(path.join(home, 'credentials.env'), 'utf8')).toContain(key);
    expect(
      (await call('PUT', { ...service, apiKey: key + '-rotated', models: ['two'] }, '/my-service')).status,
    ).toBe(200);
    expect(await readFile(path.join(home, 'credentials.env'), 'utf8')).toContain(key + '-rotated');
    expect((await call()).data.providers[0].models).toEqual(['two']);
    expect((await call('DELETE', undefined, '/my-service')).status).toBe(200);
    expect(await readFile(path.join(home, 'credentials.env'), 'utf8')).not.toContain(key);
    expect((await call('POST', { ...service, apiKey: '', baseURL: 'http://127.0.0.1:1234/v1' })).status).toBe(
      201,
    );
    expect(await readFile(login.logPath, 'utf8')).not.toContain(key);
  } finally {
    await cli('shutdown', 'web').catch(() => {});
    await remove();
  }
}, 30000);

it('reports an occupied TCP port and leaves no daemon state', async () => {
  const { cli, state, remove } = await testWorkspace();
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test port');
    await expect(cli('web', '--port', String(address.port))).rejects.toMatchObject({
      code: 'WEB_BIND_FAILED',
    });
    await expect(stat(state)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(state + '.tmp')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cli('shutdown', 'web').catch(() => {});
    await remove();
  }
}, 15_000);

it('reaps an unresponsive gateway after its authenticated shutdown acknowledgment', async () => {
  const { env, cli, state, remove } = await testWorkspace();
  const modulePath = env.SATURN_TEST_RELEASE
    ? path.join(env.SATURN_TEST_RELEASE, 'node_modules/@saturn-universe/web-gateway/dist/state.js')
    : path.resolve('apps/web-gateway/dist/state.js');
  const script = `
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { gatewayPaths, newToken, publishGatewayState, tryGatewayLock } from ${JSON.stringify(pathToFileURL(modulePath).href)};
const home = process.env.SATURN_HOME;
const unlock = tryGatewayLock(home);
if (!unlock) throw new Error('Fixture lock is already owned');
process.once('exit', unlock);
const state = { pid: process.pid, host: '127.0.0.1', port: 0, epoch: randomUUID(), version: 'test',
  startedAt: new Date().toISOString(), controlToken: newToken(), logPath: gatewayPaths(home).log };
const server = createServer(async (request, response) => {
  if (request.url === '/internal/health') {
    const { pid, epoch, version, host, port } = state;
    response.end(JSON.stringify({ pid, epoch, version, host, port, uptimeMs: 0 }));
    return;
  }
  let body = '';
  for await (const chunk of request) body += chunk;
  if (request.url !== '/internal/shutdown' || request.headers['x-saturn-control-token'] !== state.controlToken ||
    JSON.parse(body).expectedEpoch !== state.epoch) {
    response.writeHead(403).end();
    return;
  }
  response.end(JSON.stringify({ stopping: true }));
});
server.listen(0, state.host);
await once(server, 'listening');
state.port = server.address().port;
await publishGatewayState(home, state);
console.log('ready');
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      exited.then(() => {
        throw new Error('Fixture exited before readiness');
      }),
    ]);
    const started = performance.now();
    expect((await cli('shutdown', 'web')).webShutdown).toEqual({ stopped: true, alreadyStopped: false });
    expect(performance.now() - started).toBeGreaterThanOrEqual(4900);
    await exited;
    await expect(stat(state)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await cli('shutdown', 'web')).webShutdown.alreadyStopped).toBe(true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited.catch(() => undefined);
    await remove();
  }
}, 20_000);

it.runIf(process.platform !== 'win32')(
  'handles a SIGTERM with the same graceful cleanup as an HTTP shutdown',
  async () => {
    const { cli, state, remove } = await testWorkspace();
    try {
      const { webLogin } = await cli('web');
      process.kill(webLogin.pid, 'SIGTERM');
      await vi.waitFor(async () => await expect(stat(state)).rejects.toMatchObject({ code: 'ENOENT' }), {
        timeout: 5000,
      });
      expect(await readFile(webLogin.logPath, 'utf8')).toContain('Web gateway stopped');
    } finally {
      await cli('shutdown', 'web').catch(() => {});
      await remove();
    }
  },
  15_000,
);

it('keeps a Run alive across gateway shutdown and replays the same history after Host restart', async () => {
  const { home, cli, remove } = await testWorkspace();
  let releaseProvider!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseProvider = resolve;
  });
  const provider = await modelFixture(async () => {
    await gate;
    return { response: nativeResponse() };
  });
  try {
    await mkdir(home);
    await writeFile(
      path.join(home, 'config.toml'),
      `version = 1
default_profile = "local/fixed"

[providers.local]
protocol = "openai-responses"
base_url = "${provider.baseURL}"
credential_ref = "none"
models = ["fixed"]
`,
    );
    const { webLogin } = await cli('web');
    const response = await fetch(webLogin.url, { redirect: 'manual' });
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
    const { origin } = new URL(webLogin.url);
    const statusRpc = async () => {
      const response = await fetch(origin + '/api/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Saturn-CSRF': '1' },
        body: JSON.stringify({ command: { type: 'host.status' } }),
      });
      return response.json();
    };
    expect(await statusRpc()).toMatchObject({ ok: false, error: { code: 'HOST_UNAVAILABLE' } });
    const { runId } = await cli('submit', '--text', 'Show the connection works.', '--start-host');
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1), { timeout: 10_000 });
    const status = await cli('status');
    expect(await statusRpc()).toMatchObject({ ok: true, result: { epoch: status.epoch } });
    await cli('shutdown', 'web');
    expect(await cli('status')).toMatchObject({ epoch: status.epoch, webGateway: { status: 'stopped' } });
    expect((await cli('query', runId)).status).toBe('running');
    releaseProvider();
    expect((await cli('wait', runId, '--timeout-ms', '15000')).status).toBe('completed');
    const calls = provider.requests.length;
    const restarted = (await cli('web')).webLogin;
    const resumed = await fetch(restarted.url, { redirect: 'manual' });
    const renewed = resumed.headers.get('set-cookie')!.split(';')[0]!;
    const endpoint = new URL(restarted.url).origin;
    const rpc = async (command: object) => {
      const result = await fetch(endpoint + '/api/rpc', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: endpoint,
          Cookie: renewed,
          'X-Saturn-CSRF': '1',
        },
        body: JSON.stringify({ command }),
      });
      return result.json();
    };
    const listed = await rpc({ type: 'session.list', limit: 1 });
    const sessionId = listed.result[0].id;
    const history = { type: 'session.history', sessionId, limit: 24 };
    const before = await rpc(history);
    expect(before.result.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', text: 'Show the connection works.' }),
        expect.objectContaining({ role: 'assistant' }),
      ]),
    );
    await cli('shutdown');
    await vi.waitFor(
      async () => {
        expect(await rpc({ type: 'host.status' })).toMatchObject({
          ok: false,
          error: { code: 'HOST_UNAVAILABLE' },
        });
      },
      { timeout: 5000 },
    );
    await cli('init', '--start-host');
    const after = await rpc({ type: 'host.status' });
    expect(after.ok).toBe(true);
    expect(after.result.epoch).not.toBe(status.epoch);
    expect((await rpc(history)).result.messages).toEqual(before.result.messages);
    expect((await rpc({ type: 'session.query', sessionId })).result.latestRun).toMatchObject({
      id: runId,
      status: 'completed',
    });
    expect(provider.requests).toHaveLength(calls);
  } finally {
    releaseProvider();
    await cli('shutdown', 'web').catch(() => {});
    await cli('shutdown').catch(() => {});
    await provider.close();
    await remove();
  }
}, 50_000);
it('hosts the Web build and isolates concurrent organization Runs across session Modes', async () => {
  const { cli, root, home, remove } = await testWorkspace();
  let releaseFirst!: () => void;
  const hold = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const provider = await modelFixture(async (_body, index) => {
    if (index === 0) await hold;
    return { sse: true, text: sseResponse(nativeResponse()) };
  });
  try {
    const { webOrgInit } = await cli('web', 'org', 'init', '--org', 'Engineering', '--admin', 'admin');
    expect(webOrgInit).toMatchObject({ username: 'admin', password: expect.stringMatching(/^[\w-]{32}$/) });
    await expect(cli('web', 'org', 'init', '--org', 'Again', '--admin', 'other')).rejects.toMatchObject({
      code: 'ORG_ALREADY_INITIALIZED',
    });
    await writeFile(
      path.join(home, 'config.toml'),
      `version = 1

[modes."review@1"]
instructions = "ORG_REVIEW_MARKER"
allowed_tools = []
`,
    );
    const { workspaceId } = await cli('init', '--start-host');
    const { webLogin } = await cli('web', '--org-mode', '--port', '0');
    const origin = new URL(webLogin.url).origin;
    expect(webLogin.url).toBe(origin + '/');
    await expect(cli('web')).rejects.toMatchObject({ code: 'WEB_LISTEN_CONFLICT' });
    const page = await (await fetch(origin)).text();
    expect(page).toContain('Saturn Workspace');
    const script = /src="([^"]+\.js)"/.exec(page)?.[1];
    expect(script).toBeDefined();
    expect((await fetch(origin + script)).headers.get('Content-Type')).toContain('javascript');

    async function api(endpoint: string, body?: object, cookie?: string, method = body ? 'POST' : 'GET') {
      const response = await fetch(origin + '/api/' + endpoint, {
        method,
        headers: {
          Origin: origin,
          'X-Saturn-CSRF': '1',
          ...(cookie ? { Cookie: cookie } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const responseCookie = response.headers.get('set-cookie')?.split(';')[0];
      return { body: await response.json(), status: response.status, cookie: responseCookie };
    }
    async function authenticate(username: string, password: string) {
      const login = await api('auth/login', { username, password });
      expect(login.status).toBe(200);
      const change = await api(
        'auth/change-password',
        { currentPassword: password, newPassword: 'replacement-password-' + username },
        login.cookie,
      );
      expect(change.status).toBe(200);
      return change.cookie!;
    }
    const admin = await authenticate('admin', webOrgInit.password);
    expect((await api('local/providers', undefined, admin)).status).toBe(403);
    expect((await api('local/providers', {}, admin)).status).toBe(403);
    const registered = await api(
      'org/providers',
      {
        label: 'Test',
        modelId: 'fixed',
        baseURL: provider.baseURL,
        apiKey: 'org-e2e-test-key',
        protocol: 'openai-responses',
        contextWindow: 128000,
        maxOutputTokens: 4096,
        inputPerMillion: 5,
        outputPerMillion: 10,
      },
      admin,
    );
    expect(registered.status).toBe(201);
    const providerId = registered.body.id;
    async function member(
      username: string,
      allowedModes: string[],
      budgetPolicy: 'alert' | 'block' = 'block',
    ) {
      const result = await api(
        'org/members',
        {
          username,
          allowedWorkspaces: [root],
          allowedModes,
          allowedProviders: [providerId],
          perTaskBudgetCapUsd: 0.25,
          budgetPolicy,
          ...(budgetPolicy === 'alert' ? { dailyTokenLimit: 1 } : {}),
        },
        admin,
      );
      expect(result.status).toBe(201);
      return { id: result.body.member.id, cookie: await authenticate(username, result.body.password) };
    }
    const [first, second] = await Promise.all([
      member('alice', ['default@1']),
      member('bob', ['default@1', 'review@1'], 'alert'),
    ]);
    const rpc = (cookie: string, command: object, extras = {}) => api('rpc', { command, ...extras }, cookie);
    const create = (cookie: string) =>
      rpc(cookie, { type: 'session.create', workspaceId, title: 'New task' });
    const forbidden = await rpc(
      first.cookie,
      { type: 'session.create', workspaceId, title: 'Denied' },
      { modeRef: 'review@1' },
    );
    expect(forbidden).toMatchObject({ status: 403, body: { error: 'MODE_FORBIDDEN' } });
    const one = (await create(first.cookie)).body.result.sessionId;
    const two = (await create(second.cookie)).body.result.sessionId;
    expect(one).not.toBe(two);
    const update = { type: 'session.update', sessionId: one, title: 'Planned work', folder: 'archived' };
    const queue = { type: 'session.queue', sessionId: one };
    const replace = {
      revision: 'empty',
      items: [{ id: 'bf115f8a-b73a-4a72-be9f-80881524c933', text: 'Follow up' }],
    };
    for (const command of [update, queue, { ...queue, replace }]) {
      expect(await rpc(second.cookie, command)).toMatchObject({
        status: 403,
        body: { error: 'SESSION_FORBIDDEN' },
      });
    }
    expect((await rpc(first.cookie, update)).body.result).toMatchObject({
      sessionId: one,
      folder: 'archived',
      title: update.title,
    });
    const archived = { type: 'session.list', folder: 'archived', search: 'planned' };
    expect((await rpc(second.cookie, archived)).body.result).toEqual([]);
    expect((await rpc(first.cookie, archived)).body.result).toMatchObject([{ id: one, title: update.title }]);
    expect((await rpc(first.cookie, { ...update, folder: 'active' })).body.result.folder).toBe('active');
    expect((await rpc(first.cookie, { ...queue, replace })).body.result.applied).toBe(true);
    expect((await rpc(first.cookie, queue)).body.result.items).toEqual(replace.items);
    expect(
      (await rpc(first.cookie, { type: 'session.list' })).body.result.map((row: { id: string }) => row.id),
    ).toEqual([one]);
    expect(await rpc(first.cookie, { type: 'session.query', sessionId: two })).toMatchObject({
      status: 403,
      body: { error: 'SESSION_FORBIDDEN' },
    });
    expect(
      await rpc(first.cookie, { type: 'session.mode.select', sessionId: one, modeRef: 'review@1' }),
    ).toMatchObject({
      status: 403,
      body: { error: 'MODE_FORBIDDEN' },
    });
    const submit = (cookie: string, sessionId: string, selector?: string, workerProfile?: string) =>
      rpc(
        cookie,
        {
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            content: [{ type: 'text', text: 'Summarize the task.' }],
            ...(selector ? { config: { modeRef: selector } } : {}),
            ...(workerProfile ? { workerProfile } : {}),
          },
        },
        { providerId },
      );
    expect(await submit(first.cookie, one, 'review@1')).toMatchObject({
      status: 403,
      body: { error: 'MODE_FORBIDDEN' },
    });
    expect(await submit(first.cookie, one, undefined, 'local')).toMatchObject({
      status: 403,
      body: { error: 'PROVIDER_FORBIDDEN' },
    });
    const run1 = await submit(first.cookie, one);
    expect(run1.body).toMatchObject({ ok: true, result: { runId: expect.any(String) } });
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1), { timeout: 10_000 });
    expect(
      await rpc(second.cookie, { type: 'session.mode.select', sessionId: two, modeRef: 'review@1' }),
    ).toMatchObject({
      status: 200,
      body: { ok: true },
    });
    const run2 = await submit(second.cookie, two);
    expect(run2.body).toMatchObject({
      ok: true,
      result: { runId: expect.any(String) },
      warnings: ['member'],
    });
    await vi.waitFor(() => expect(provider.requests).toHaveLength(2), { timeout: 10_000 });
    expect(provider.requests.map((r) => r.body.stream)).toEqual([true, true]);
    expect(provider.requests[0]?.body.instructions).not.toContain('ORG_REVIEW_MARKER');
    expect(provider.requests[1]?.body.instructions).toContain('ORG_REVIEW_MARKER');
    expect(await rpc(first.cookie, { type: 'run.query', runId: run2.body.result.runId })).toMatchObject({
      status: 403,
      body: { error: 'RUN_FORBIDDEN' },
    });
    releaseFirst();
    await cli('wait', run1.body.result.runId, '--timeout-ms', '15000');
    await cli('wait', run2.body.result.runId, '--timeout-ms', '15000');
    const binding = { sessionId: one, runId: run1.body.result.runId };
    const data = workspaceDataDir(root, { SATURN_HOME: home });
    const bytes = Buffer.from('Document · 一');
    await writeFile(path.join(root, 'report.md'), bytes);
    await writeFile(path.join(root, 'sample.bin'), Buffer.from([0, 255, 2]));
    const delivery = await saveDeliverables(
      data,
      root,
      { ...binding, agentSessionId: 'writer', memberId: 'writer' },
      'completed',
      ['report.md', 'sample.bin'],
    );
    const list = 'artifacts/list',
      read = 'artifacts/read';
    const filter = { sessionIds: [one], runId: binding.runId, author: 'writer', limit: 1 };
    const artifactPage = await api(list, filter, first.cookie);
    expect(artifactPage).toMatchObject({
      status: 200,
      body: {
        items: [
          {
            ...binding,
            position: 'd:' + delivery,
            part: 0,
            name: 'report.md',
            mediaType: 'text/markdown',
            readable: true,
            author: 'writer',
          },
        ],
        nextCursor: expect.any(String),
      },
    });
    const next = await api(list, { ...filter, cursor: artifactPage.body.nextCursor }, first.cookie);
    expect(next.body.items).toMatchObject([{ name: 'sample.bin', part: 1 }]);
    const address = { ...binding, position: 'd:' + delivery, part: 0 };
    expect((await api(read, address, first.cookie)).body).toEqual({ base64: bytes.toString('base64') });
    expect((await api(read, { ...address, part: 1 }, first.cookie)).body).toEqual({ base64: 'AP8C' });
    expect((await api(list, { author: 'writer' }, second.cookie)).body.items).toEqual([]);
    expect((await api(list, filter, second.cookie)).status).toBe(403);
    expect((await api(read, address, second.cookie)).status).toBe(403);
    expect(
      (await api(read, { ...address, sessionId: two, runId: run2.body.result.runId }, second.cookie)).status,
    ).toBe(404);
    expect(
      (await api(read, { ...address, sha256: artifactPage.body.items[0].sha256 }, first.cookie)).status,
    ).toBe(400);
    expect((await api(read, { ...address, path: 'report.md' }, first.cookie)).status).toBe(400);
    expect((await api(read, address)).status).toBe(401);
    await writeFile(
      path.join(data, 'artifacts', 'sha256', artifactPage.body.items[0].sha256),
      Buffer.alloc(bytes.length),
    );
    expect((await api(read, address, first.cookie)).status).toBe(404);
    await vi.waitFor(
      async () => {
        const result = await api('org/audit/sessions?action=run.finish', undefined, admin);
        expect(result.body.entries).toHaveLength(2);
      },
      { timeout: 10_000 },
    );
    const patched = await api('org/members/' + first.id, { dailyCostLimitUsd: 0 }, admin, 'PATCH');
    expect(patched.status).toBe(200);
    expect(await submit(first.cookie, one)).toMatchObject({
      status: 429,
      body: { error: 'BUDGET_EXCEEDED' },
    });
    expect((await api('org/members/' + first.id, { role: 'viewer' }, admin, 'PATCH')).status).toBe(200);
    expect((await rpc(first.cookie, queue)).body.result.items).toEqual(replace.items);
    for (const command of [update, { ...queue, replace }]) {
      expect(await rpc(first.cookie, command)).toMatchObject({ status: 403, body: { error: 'FORBIDDEN' } });
    }
  } finally {
    releaseFirst();
    await cli('shutdown', 'web').catch(() => {});
    await cli('shutdown').catch(() => {});
    await provider.close();
    await remove();
  }
}, 50_000);
