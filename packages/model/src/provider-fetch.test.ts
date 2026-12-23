import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { Agent, EnvHttpProxyAgent } from 'undici';
import { afterEach, expect, it, vi } from 'vitest';
import { createProviderFetch } from './provider-fetch.js';

afterEach(() => vi.unstubAllGlobals());

const endpoint = 'https://provider.invalid/v1';
const proxy = 'http://127.0.0.1:7890';

it('matches the Host proxy default and keeps local and remote connections in separate pools', async () => {
  const seen: unknown[] = [];
  vi.stubGlobal('fetch', async (_input: unknown, init: { dispatcher: unknown }) => {
    seen.push(init.dispatcher);
    return new Response('OK');
  });
  for (const env of [
    { HTTPS_PROXY: proxy },
    { https_proxy: proxy },
    { HTTP_PROXY: proxy },
    { http_proxy: proxy },
  ]) {
    const transport = createProviderFetch(env, []);
    seen.length = 0;
    for (const [url, ms] of [
      [endpoint, 1000],
      ['http://127.0.0.2', 1000],
      ['http://[::1]', 1000],
      ['http://localhost.', 1000],
      [endpoint, 1000],
      [endpoint, 2000],
    ] as const)
      await transport(url, ms)(url);
    expect(seen[0]).toBeInstanceOf(EnvHttpProxyAgent);
    expect(seen[1]).toBeInstanceOf(Agent);
    expect(seen[2]).toBe(seen[1]);
    expect(seen[3]).toBe(seen[1]);
    expect(seen[4]).toBe(seen[0]);
    expect(seen[5]).not.toBe(seen[0]);
  }
});

it('respects explicit opt-out, wildcard bypass and CLI flags without requiring environment mutation', async () => {
  const mock = vi.fn(async (_url: string, options: { dispatcher: unknown }) => options.dispatcher);
  vi.stubGlobal('fetch', mock);
  const check = (env: NodeJS.ProcessEnv, argv: string[] = []) =>
    createProviderFetch(env, argv)(endpoint)(endpoint);
  await expect(check({})).resolves.toBeInstanceOf(Agent);
  await expect(check({ HTTPS_PROXY: proxy, NODE_OPTIONS: '--no-use-env-proxy' })).resolves.toBeInstanceOf(
    Agent,
  );
  await expect(check({ HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: '0' })).resolves.toBeInstanceOf(Agent);
  await expect(check({ HTTPS_PROXY: proxy, NO_PROXY: 'localhost,*' })).resolves.toBeInstanceOf(Agent);
  await expect(
    check({ HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: '1' }, ['--no-use-env-proxy']),
  ).resolves.toBeInstanceOf(Agent);
  await expect(
    check({ HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: '0' }, ['--use-env-proxy']),
  ).resolves.toBeInstanceOf(EnvHttpProxyAgent);
});

it('rejects invalid proxy configuration without echoing credentials or silently going direct', () => {
  const f = createProviderFetch({ HTTPS_PROXY: 'http://user:private-value@bad host' }, []);
  expect(() => f(endpoint)).toThrowError(/^Invalid model proxy configuration$/);
  expect(() => f('http://localhost:8080')).not.toThrow();
});

it('tunnels a POST once through the configured proxy and honors NO_PROXY by host and port', async () => {
  const tunnels: string[] = [];
  const requests: string[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer((req, res) => {
    req.resume();
    res.end('direct');
  });
  server.on('connect', (req, socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    tunnels.push(req.url!);
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    let payload = '';
    socket.on('data', (chunk) => {
      payload += chunk;
      if (!payload.endsWith('test-payload')) return;
      requests.push(payload);
      socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nOK');
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('expected TCP listener');
    const url = 'http://provider.invalid:8080/complete';
    const target = 'http://127.0.0.1:' + address.port + '/complete';
    const send = (noProxy: string) => {
      const transport = createProviderFetch(
        { http_proxy: 'http://127.0.0.1:' + address.port, no_proxy: noProxy },
        [],
      );
      // Exercise the same remote provider dispatcher against a local listener,
      // so even a broken bypass rule cannot contact an external host.
      return transport(url, 1000)(target, {
        method: 'POST',
        body: 'test-payload',
        signal: AbortSignal.timeout(3000),
      });
    };
    expect(await (await send('127.0.0.1:1')).text()).toBe('OK');
    expect(await (await send('127.0.0.1:' + address.port)).text()).toBe('direct');
    expect(tunnels).toEqual(['127.0.0.1:' + address.port]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain('POST /complete HTTP/1.1');
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});
