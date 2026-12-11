import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  decodeCommand,
  encodeIpcFrame,
  IpcFrameReader,
  maxFrameBytes,
  resolveHostEndpoint,
} from '@saturn-universe/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { gatewayAuth } from './auth.js';
import { rotatingLog } from './log.js';
import { startGateway } from './server.js';
import { gatewayUrl, newToken } from './state.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

async function temporary() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'saturn-gw-test-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function gateway(root: string, assets = path.join(root, 'dist')) {
  const gw = await startGateway({
    host: '127.0.0.1',
    port: 0,
    defaultRoot: root,
    logPath: path.join(root, 'gateway.log'),
    version: 'test',
    assets,
  });
  cleanup.push(gw.stop);
  const { origin } = gatewayUrl(gw.state);
  const control = (name: string, expectedEpoch = gw.state.epoch, token = gw.state.controlToken) =>
    fetch(origin + '/internal/' + name, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-saturn-control-token': token },
      body: JSON.stringify({ expectedEpoch }),
    });
  async function login() {
    const { token } = await (await control('bootstrap')).json();
    const link = origin + '/?token=' + token;
    const response = await fetch(link, { redirect: 'manual' });
    const setCookie = response.headers.get('set-cookie') ?? '';
    return { response, link, setCookie, cookie: setCookie.split(';')[0]! };
  }
  const rpc = (command: unknown, headers: Record<string, string> = {}, workspaceRoot?: string) =>
    fetch(origin + '/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ command, workspaceRoot }),
    });
  return { gw, origin, control, login, rpc };
}

function rawGet(origin: string, pathname: string, host?: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = http.get(
      new URL(origin),
      { path: pathname, ...(host ? { headers: { host } } : {}), agent: false },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.once('error', reject);
  });
}

it('expires unused bootstrap tokens and consumes valid tokens exactly once', () => {
  let time = 0;
  const auth = gatewayAuth('test', newToken(), () => time);
  const expired = auth.issueBootstrap();
  time = 300_000;
  expect(auth.redeem(expired)).toBeUndefined();
  const valid = auth.issueBootstrap();
  expect(auth.redeem(valid)).toMatch(/; HttpOnly; SameSite=Strict; Path=\/$/);
  expect(auth.redeem(valid)).toBeUndefined();
});

it('guards login, HTTP and WebSocket routes with control identity, Origin, Host and the session cookie', async () => {
  const g = await gateway(await temporary());
  expect(await (await fetch(g.origin + '/internal/health')).json()).toMatchObject({
    pid: process.pid,
    epoch: g.gw.state.epoch,
    version: 'test',
    host: '127.0.0.1',
    port: g.gw.state.port,
    uptimeMs: expect.any(Number),
  });
  expect((await g.control('bootstrap', 'old')).status).toBe(409);
  expect((await g.control('shutdown', 'old')).status).toBe(409);
  expect((await g.control('shutdown', g.gw.state.epoch, newToken())).status).toBe(403);
  const { response, link, setCookie, cookie } = await g.login();
  expect(response.status).toBe(302);
  expect(response.headers.get('Location')).toBe('/');
  expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
  expect(setCookie).toMatch(/; HttpOnly; SameSite=Strict; Path=\/$/);
  expect((await fetch(link, { redirect: 'manual' })).status).toBe(403);
  expect(await (await fetch(g.origin)).text()).toContain('Connecting');
  expect(await rawGet(g.origin, '/', 'rebound.invalid:' + g.gw.state.port)).toBe(403);
  for (const headers of [{}, { cookie }, { origin: g.origin }, { cookie, origin: 'http://evil.invalid' }]) {
    expect((await g.rpc({ type: 'host.status' }, headers as Record<string, string>)).status).toBe(403);
  }
  const wsUrl = g.origin.replace('http:', 'ws:') + '/api/ws';
  for (const options of [
    { headers: { cookie } },
    { origin: g.origin },
    { origin: 'http://evil.invalid', headers: { cookie } },
    {
      origin: 'http://rebound.invalid:' + g.gw.state.port,
      headers: { cookie, host: 'rebound.invalid:' + g.gw.state.port },
    },
  ]) {
    const ws = new WebSocket(wsUrl, options);
    await expect(once(ws, 'open')).rejects.toThrow('403');
  }
});

it('serves built assets and checks decoded paths and real paths before reading files', async () => {
  const root = await temporary();
  await mkdir(path.join(root, 'dist'));
  await mkdir(path.join(root, 'private'));
  await writeFile(path.join(root, 'dist/index.html'), '<h1>Built UI</h1>');
  await writeFile(path.join(root, 'dist/app.js'), 'console.log("asset")');
  await writeFile(path.join(root, 'private/secret.txt'), 'not an asset');
  await symlink(path.join(root, 'private'), path.join(root, 'dist/link'), 'junction');
  const { origin } = await gateway(root);
  expect(await (await fetch(origin)).text()).toContain('Built UI');
  const asset = await fetch(origin + '/app.js');
  expect(asset.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
  expect(await asset.text()).toContain('asset');
  expect((await fetch(origin + '/link/secret.txt')).status).toBe(404);
  for (const pathname of [
    '/../private/secret.txt',
    '/%2E%2E/private/secret.txt',
    '/%5cprivate',
    '/app.js%3Asecret',
    '//example.invalid',
  ]) {
    expect(await rawGet(origin, pathname)).toBe(400);
  }
});

it('rotates the daemon log at the byte limit and keeps one backup', async () => {
  const root = await temporary();
  const filename = path.join(root, 'logs', 'web-gateway.log');
  const log = rotatingLog(filename, 5);
  log('first');
  log('2nd');
  expect(await readFile(filename + '.1', 'utf8')).toBe('first');
  log('third');
  expect(await readFile(filename + '.1', 'utf8')).toBe('2nd');
  expect(await readFile(filename, 'utf8')).toBe('third');
});

async function mockHost(root: string, position: number, seen: string[]) {
  const endpoint = resolveHostEndpoint(root).endpoint;
  await mkdir(path.join(root, '.saturn'), { recursive: true });
  const sessions = [
    {
      id: 'session-1',
      workspaceId: 'workspace',
      title: 'Example',
      status: 'open',
      createdAt: 'today',
      updatedAt: 'now',
      runCount: 1,
    },
  ];
  const mode = { ref: 'default@1', displayName: 'Default', description: 'Default' };
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    const reader = new IpcFrameReader(maxFrameBytes);
    socket.on('data', (chunk: string) => {
      reader.append(chunk);
      const line = reader.take();
      if (!line) return;
      const { command, requestId } = decodeCommand(line);
      const cursor = String(position);
      let result: unknown;
      switch (command.type) {
        case 'host.status':
          result = {
            epoch: position,
            cursor,
            activeMode: mode,
            availableModes: [mode],
            extension: 'preserved',
          };
          break;
        case 'session.list':
          result = sessions;
          break;
        case 'run.progress':
          seen.push(command.after);
          result = {
            runId: command.runId,
            status: 'running',
            cursor,
            hasMore: false,
            events: Number(command.after) < position ? [{ type: 'run.event', position: cursor }] : [],
          };
          break;
        case 'session.export':
          result = {
            sessionId: command.sessionId,
            through: command.through,
            records: [
              {
                sessionId: command.sessionId,
                position: cursor,
                ts: 'now',
                runId: 'run-1',
                agentId: null,
                agentRole: 'main',
                kind: 'run.event',
                payload: { live: true },
              },
            ],
          };
          break;
        default:
          socket.end(
            encodeIpcFrame({
              ok: false,
              requestId,
              error: { code: 'NOT_FOUND', message: 'Original Host diagnostic', retryable: true },
            }),
          );
          return;
      }
      socket.end(encodeIpcFrame({ ok: true, requestId, result }));
    });
  });
  server.listen(endpoint);
  await once(server, 'listening');
  const stop = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanup.push(stop);
  return stop;
}

it('bridges framed RPC and batches Run and workspace events, resumes after Host restart and broadcasts shutdown', async () => {
  const root = await temporary();
  const selected = path.join(root, 'selected');
  await mkdir(selected);
  const g = await gateway(root);
  const { cookie } = await g.login();
  const headers = { cookie, origin: g.origin };
  const seen: string[] = [];
  const stopHost = await mockHost(selected, 1, seen);
  expect(await (await g.rpc({ type: 'host.status' }, headers)).json()).toMatchObject({
    ok: false,
    error: { code: 'HOST_UNAVAILABLE', retryable: true },
  });
  expect(await (await g.rpc({ type: 'host.status' }, headers, 'selected')).json()).toMatchObject({
    ok: true,
    result: { cursor: '1', extension: 'preserved' },
  });
  expect(
    await (await g.rpc({ type: 'run.query', runId: 'missing' }, headers, selected)).json(),
  ).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND', message: 'Original Host diagnostic', retryable: true },
  });
  expect(await (await g.rpc({ type: 'invalid' }, headers, selected)).json()).toMatchObject({
    ok: false,
    error: { code: 'INVALID_COMMAND' },
  });

  const client = new WebSocket(g.origin.replace('http:', 'ws:') + '/api/ws', {
    origin: g.origin,
    headers: { cookie },
  });
  cleanup.push(() => client.terminate());
  const messages: unknown[] = [];
  client.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await once(client, 'open');
  const subscribe = (subscriptionId: string, runId?: string) =>
    client.send(JSON.stringify({ type: 'subscribe', subscriptionId, workspaceRoot: selected, runId }));
  subscribe('run', 'run-1');
  subscribe('workspace');
  const run = (position: string) =>
    expect.objectContaining({
      type: 'run.progress',
      subscriptionId: 'run',
      result: expect.objectContaining({
        events: [{ type: 'run.event', position }],
      }),
    });
  await vi.waitFor(
    () => {
      expect(messages).toContainEqual({ type: 'subscribed', subscriptionId: 'run', workspaceRoot: selected });
      expect(messages).toContainEqual({
        type: 'events',
        events: expect.arrayContaining([
          run('1'),
          expect.objectContaining({ type: 'workspace.events', subscriptionId: 'workspace' }),
        ]),
      });
    },
    { timeout: 3000 },
  );
  client.send(JSON.stringify({ type: 'unsubscribe', subscriptionId: 'workspace' }));
  await vi.waitFor(() =>
    expect(messages).toContainEqual({ type: 'unsubscribed', subscriptionId: 'workspace' }),
  );

  await stopHost();
  await vi.waitFor(
    () =>
      expect(messages).toContainEqual({
        type: 'events',
        events: [{ type: 'subscription.error', subscriptionId: 'run', code: 'HOST_UNAVAILABLE' }],
      }),
    { timeout: 3000 },
  );
  await mockHost(selected, 2, seen);
  await vi.waitFor(() => expect(messages).toContainEqual({ type: 'events', events: [run('2')] }), {
    timeout: 3000,
  });
  expect(seen).toContain('1');
  const closed = once(client, 'close');
  expect((await g.control('shutdown')).ok).toBe(true);
  expect(await closed).toEqual([1001, Buffer.from('Gateway shutting down')]);
  expect(messages.at(-1)).toEqual({ type: 'gateway.shutting_down' });
  await g.gw.stopped;
}, 15_000);
