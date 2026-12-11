import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { maxFrameBytes } from '@saturn-universe/protocol';
import { gatewayAuth } from './auth.js';
import { exchangeHostCommand, failure, workspacePath } from './ipc.js';
import { bundledAssets, decodePath, serveStatic } from './static.js';
import { gatewayAuthority, gatewayUrl, newToken } from './state.js';
import type { GatewayState } from './state.js';
import { gatewayWebSockets } from './subscriptions.js';

interface Options {
  host: string;
  port: number;
  defaultRoot: string;
  version: string;
  logPath: string;
  assets?: string | URL;
  log?: (message: string) => void;
}

function portNumber(address: ReturnType<http.Server['address']>): number {
  if (!address || typeof address === 'string') throw new Error('Missing gateway listen address');
  return address.port;
}

function addressKey(address: string | undefined): string | undefined {
  return address?.replace(/^::ffff:/, '').split('%')[0];
}

function localPeer(request: IncomingMessage): boolean {
  const peer = addressKey(request.socket.remoteAddress);
  return Boolean(
    peer && (peer === '::1' || peer.startsWith('127.') || peer === addressKey(request.socket.localAddress)),
  );
}

function requestAuthority(request: IncomingMessage, state: GatewayState): string | undefined {
  const headers = request.headersDistinct.host;
  if (headers?.length !== 1) return;
  const authority = headers[0]!.toLowerCase();
  if (authority === gatewayUrl(state).host) return authority;
  if (state.host === '::' || state.host === '0.0.0.0') {
    const local = request.socket.localAddress?.split('%')[0];
    if (
      local &&
      (authority === gatewayAuthority(local, state.port) ||
        authority === gatewayAuthority(addressKey(local)!, state.port))
    )
      return authority;
  }
}

function sameOrigin(request: IncomingMessage, authority: string, required: boolean): boolean {
  const origins = request.headersDistinct.origin;
  if (!origins) return !required;
  return origins.length === 1 && origins[0] === 'http://' + authority;
}

function json(response: ServerResponse, code: number, value: unknown): void {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

class BodyError extends Error {
  constructor(readonly status: number) {
    super('Invalid JSON request');
  }
}

async function jsonBody(request: IncomingMessage, maximum: number): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new BodyError(415);
  if (Number(request.headers['content-length']) > maximum) throw new BodyError(413);
  const chunks: Buffer[] = [];
  let size = 0;
  // On overflow the caller can still finish writing the 413 before closing the connection.
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maximum) throw new BodyError(413);
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new BodyError(400);
  }
}

export async function startGateway(options: Options) {
  const state: GatewayState = {
    pid: process.pid,
    host: options.host,
    port: options.port,
    epoch: randomUUID(),
    version: options.version,
    startedAt: new Date().toISOString(),
    controlToken: newToken(),
    logPath: options.logPath,
  };
  const started = performance.now();
  const auth = gatewayAuth(state.epoch, state.controlToken);
  const ws = gatewayWebSockets(options.defaultRoot);
  const shutdown = new AbortController();
  const sockets = new Set<Socket>();
  let pendingRpc = 0;

  const server = http.createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 1000 },
    (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      void route(request, response).catch((error: unknown) => {
        if (response.destroyed || response.writableEnded) return;
        if (response.headersSent) response.destroy();
        else if (error instanceof BodyError) {
          response.setHeader('Connection', 'close');
          json(response, error.status, { error: 'INVALID_BODY' });
        } else {
          options.log?.('HTTP request failed');
          json(response, 500, { error: 'INTERNAL' });
        }
      });
    },
  );
  server.maxConnections = 128;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  let resolveStopped!: () => void;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  function stop(): Promise<void> {
    if (shutdown.signal.aborted) return stopped;
    server.close(() => {
      clearTimeout(force);
      resolveStopped();
    });
    shutdown.abort();
    for (const client of ws.server.clients) {
      if (client.readyState !== client.OPEN) continue;
      client.send('{"type":"gateway.shutting_down"}', () => {});
      client.close(1001, 'Gateway shutting down');
    }
    ws.server.close();
    const force = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, 1500);
    return stopped;
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (shutdown.signal.aborted) {
      response.writeHead(503, { Connection: 'close' }).end();
      return;
    }
    const authority = requestAuthority(request, state);
    if (!authority || !sameOrigin(request, authority, false)) {
      json(response, 403, { error: 'FORBIDDEN' });
      return;
    }
    let pathname: string;
    let url: URL;
    try {
      pathname = decodePath(request.url ?? '');
      url = new URL(request.url!, 'http://' + authority);
      if (url.host !== authority) throw new Error();
    } catch {
      response.writeHead(400).end();
      return;
    }
    const { method } = request;
    if (pathname === '/internal' || pathname.startsWith('/internal/')) {
      if (!localPeer(request)) {
        response.writeHead(403).end();
        return;
      }
      if (pathname === '/internal/health' && method === 'GET') {
        const { pid, epoch, version, host, port } = state;
        json(response, 200, {
          pid,
          epoch,
          version,
          host,
          port,
          uptimeMs: Math.round(performance.now() - started),
        });
        return;
      }
      if ((pathname === '/internal/shutdown' || pathname === '/internal/bootstrap') && method === 'POST') {
        if (!auth.control(request)) {
          response.writeHead(403).end();
          return;
        }
        const { expectedEpoch } = await jsonBody(request, 4096);
        if (expectedEpoch !== state.epoch || shutdown.signal.aborted) {
          response.writeHead(409).end();
          return;
        }
        if (pathname === '/internal/bootstrap') json(response, 200, { token: auth.issueBootstrap() });
        else {
          response.setHeader('Connection', 'close');
          json(response, 200, { stopping: true });
          void stop();
        }
        return;
      }
      response.writeHead(404).end();
      return;
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      if (!sameOrigin(request, authority, true) || !auth.session(request)) {
        json(response, 403, { error: 'FORBIDDEN' });
        return;
      }
      if (pathname !== '/api/rpc' || method !== 'POST') {
        response.writeHead(pathname === '/api/ws' ? 426 : 404).end();
        return;
      }
      if (pendingRpc >= 32) {
        response.setHeader('Connection', 'close');
        json(
          response,
          503,
          failure(randomUUID(), 'GATEWAY_BUSY', 'Gateway has too many in-flight commands', true),
        );
        return;
      }
      const disconnected = new AbortController();
      response.once('close', () => disconnected.abort());
      const signal = AbortSignal.any([shutdown.signal, disconnected.signal]);
      pendingRpc++;
      try {
        const requestId = randomUUID();
        const { workspaceRoot, command } = await jsonBody(request, maxFrameBytes);
        const root = await workspacePath(workspaceRoot, options.defaultRoot).catch(() => undefined);
        const reply = root
          ? await exchangeHostCommand(root, command, signal, requestId)
          : failure(requestId, 'WORKSPACE_UNAVAILABLE', 'Workspace directory is unavailable');
        if (!signal.aborted) json(response, 200, reply);
        else response.destroy();
      } finally {
        pendingRpc--;
      }
      return;
    }
    if (pathname === '/' && method === 'GET' && url.searchParams.has('token')) {
      const tokens = url.searchParams.getAll('token');
      const cookie = tokens.length === 1 ? auth.redeem(tokens[0]!) : undefined;
      if (!cookie) {
        response.writeHead(403).end('Invalid or expired login link.');
        return;
      }
      response.writeHead(302, { Location: '/', 'Set-Cookie': cookie }).end();
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    else await serveStatic(response, pathname, authority, method === 'HEAD', options.assets ?? bundledAssets);
  }

  server.on('upgrade', (request, socket, head) => {
    const authority = requestAuthority(request, state);
    const token = auth.session(request);
    if (
      shutdown.signal.aborted ||
      request.method !== 'GET' ||
      request.url !== '/api/ws' ||
      !authority ||
      !sameOrigin(request, authority, true) ||
      !token ||
      ws.server.clients.size >= ws.maxClients
    ) {
      // Node removes its HTTP error listener when an upgrade takes ownership of the socket.
      socket.once('error', () => socket.destroy());
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    ws.server.handleUpgrade(request, socket, head, (client) =>
      ws.accept(client, () => auth.validSession(token), shutdown.signal),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      state.port = portNumber(server.address());
      resolve();
    });
  });
  server.on('error', () => {
    options.log?.('HTTP listener failed');
    void stop();
  });
  return { state, stop, stopped };
}
