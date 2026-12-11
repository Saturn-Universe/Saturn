import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { modelFixture, nativeResponse } from './fixtures/responses-fixtures.js';

const execute = promisify(execFile);

async function testWorkspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'saturn-web-cli-')));
  const home = path.join(root, 'home');
  const env = fixtureProcessEnvironment({ ...process.env, SATURN_HOME: home });
  const entry = env.SATURN_TEST_RELEASE
    ? path.join(env.SATURN_TEST_RELEASE, 'saturn.mjs')
    : path.resolve('apps/cli/dist/index.js');
  const state = path.join(home, 'web-gateway.json');

  async function cli(...args: string[]) {
    const { stdout } = await execute(process.execPath, [entry, '-C', root, ...args, '--json'], {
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

  return { home, root, env, cli, state, remove: () => rm(root, { recursive: true, force: true }) };
}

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
    expect((await cli('status')).webGateway).toMatchObject({ status: 'stopped', logPath: login.logPath });
    expect((await cli('shutdown', 'web')).webShutdown).toEqual({ stopped: true, alreadyStopped: true });
    expect(await readFile(login.logPath, 'utf8')).toContain('Web gateway stopped');
    await expect(cli('web', '--port', '65536')).rejects.toMatchObject({ code: 'USAGE' });
  } finally {
    await cli('shutdown', 'web').catch(() => {});
    await remove();
  }
}, 30_000);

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

it('leaves an in-flight Run and its Host alive when the web daemon stops', async () => {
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
  } finally {
    releaseProvider();
    await cli('shutdown', 'web').catch(() => {});
    await cli('shutdown').catch(() => {});
    await provider.close();
    await remove();
  }
}, 50_000);
