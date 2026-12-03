import http from 'node:http';
import https from 'node:https';
import type { TlsOptions } from 'node:tls';
import { decodeReply, validHostCommandResult } from '@saturn-universe/protocol';
import { CliError } from './cli-diagnostics.js';
import type { HostTransport } from './client.js';
import { sendHostCommand } from './host-command.js';
import type { AccessStore } from './access-store.js';
import { decodeRemoteCommand, GatewayError, isLoopback, remoteWrites } from './remote-policy.js';
import { SATURN_CLI_VERSION } from './version.js';

type Credentials = Pick<AccessStore, 'exchange' | 'authenticate'>;
function bearer(request: http.IncomingMessage) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
  if (!token) throw new GatewayError(401, 'UNAUTHORIZED');
  return token;
}

export function authenticateRequest(request: http.IncomingMessage, credentials: Credentials) {
  const member = credentials.authenticate(bearer(request));
  if (!member) throw new GatewayError(401, 'UNAUTHORIZED');
  return member;
}

async function body(request: http.IncomingMessage) {
  const maxBytes = 16384;
  if (Number(request.headers['content-length']) > maxBytes) throw new GatewayError(413, 'BODY_TOO_LARGE');
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
    throw new GatewayError(415, 'EXPECTED_JSON');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new GatewayError(413, 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface GatewayOptions {
  credentials: Credentials;
  host: HostTransport;
  workspaceName: string;
  hostname?: string;
  port?: number;
  tls?: TlsOptions;
  unsafeHttp?: boolean;
}

export async function listenGateway(options: GatewayOptions) {
  const hostname = /^localhost\.?$/i.test(options.hostname ?? '')
    ? '127.0.0.1'
    : (options.hostname ?? '127.0.0.1');
  if (!isLoopback(hostname) && !options.tls && !options.unsafeHttp)
    throw new GatewayError(400, 'TLS_REQUIRED');
  const clients = new Map<string, { count: number; until: number }>();
  const period = 60_000;
  let nextSweep = 0;
  function rateLimit(address: string) {
    const now = Date.now();
    if (now >= nextSweep) {
      for (const [key, value] of clients) if (value.until <= now) clients.delete(key);
      nextSweep = now + period;
    }
    let bucket = clients.get(address);
    if (!bucket || bucket.until <= now) {
      if (!bucket && clients.size >= 4096) throw new GatewayError(429, 'RATE_LIMIT');
      bucket = { count: 0, until: now + period };
      clients.set(address, bucket);
    }
    if (++bucket.count > 1200) throw new GatewayError(429, 'RATE_LIMIT');
  }
  async function route(req: http.IncomingMessage, signal: AbortSignal) {
    // v1 has no browser credential flow. Add same-origin policy with cookie support.
    if (req.headers.origin !== undefined) throw new GatewayError(403, 'ORIGIN_FORBIDDEN');
    if (req.method === 'POST' && req.url === '/v1/access/exchange') {
      rateLimit('exchange:' + req.socket.remoteAddress);
      const invite = bearer(req);
      if (!/^\s*\{\s*\}\s*$/.test(await body(req))) throw new GatewayError(400, 'INVALID_EXCHANGE');
      return options.credentials.exchange(invite);
    }
    let member;
    try {
      member = authenticateRequest(req, options.credentials);
    } catch (error) {
      rateLimit('unauthenticated:' + req.socket.remoteAddress);
      throw error;
    }
    rateLimit('device:' + member.deviceId);
    if (req.method === 'GET' && req.url === '/v1/info') {
      const [status, workspaces] = await Promise.all([
        sendHostCommand(options.host, { type: 'host.status' }, { signal }),
        sendHostCommand(options.host, { type: 'workspace.query' }, { signal }),
      ]);
      if (!workspaces[0] || workspaces.length !== 1 || typeof status.hostVersion !== 'string')
        throw new GatewayError(503, 'WORKSPACE_UNAVAILABLE');
      return {
        serviceVersion: SATURN_CLI_VERSION,
        hostVersion: status.hostVersion,
        member: { memberId: member.memberId, name: member.name, role: member.role },
        workspace: {
          workspaceId: workspaces[0].id,
          name: options.workspaceName,
          mode: status.activeMode.ref,
        },
        capabilities: [
          'commands.read',
          ...(member.role === 'observer'
            ? []
            : [...remoteWrites].filter(
                (type) =>
                  type === 'session.btw' ||
                  status.availableModes.some((mode) => mode.remoteWrite) ||
                  status.activeMode.remoteWrite,
              )),
        ],
      };
    }
    if (req.method !== 'POST' || req.url !== '/v1/commands') throw new GatewayError(404, 'NOT_FOUND');
    const envelope = decodeRemoteCommand(await body(req), member.role);
    // Recheck after receiving the body so a slow upload cannot retain revoked access.
    const verified = authenticateRequest(req, options.credentials);
    let command = envelope.command;
    if (command.type === 'run.submit') {
      const workspaces = await sendHostCommand(options.host, { type: 'workspace.query' }, { signal });
      if (workspaces.length !== 1) throw new GatewayError(503, 'WORKSPACE_UNAVAILABLE');
      command = { type: 'run.submit', input: { ...command.input, workspaceId: workspaces[0]!.id } };
    }
    const raw = await options.host.exchange(
      {
        ...envelope,
        command,
        actor: { kind: 'user', id: verified.memberId, ...verified },
      },
      30000,
      signal,
    );
    const reply = decodeReply(raw);
    if (
      reply.requestId !== envelope.requestId ||
      (reply.ok && !validHostCommandResult(envelope.command, reply.result))
    )
      throw new GatewayError(502, 'INVALID_REPLY');
    return reply;
  }
  const handler: http.RequestListener = (req, res) => {
    const stop = new AbortController();
    res.once('close', () => stop.abort());
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    void route(req, stop.signal)
      .then((value) => res.end(JSON.stringify(value)))
      .catch((error: unknown) => {
        if (res.destroyed) return;
        const status = error instanceof GatewayError ? error.status : error instanceof CliError ? 503 : 502;
        res.writeHead(status, {
          Connection: 'close',
          ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
        });
        res.end(JSON.stringify({ error: error instanceof GatewayError ? error.code : 'HOST_UNAVAILABLE' }));
      });
  };
  const limits = {
    headersTimeout: 10000,
    requestTimeout: 15000,
    maxHeaderSize: 8192,
    connectionsCheckingInterval: 1000,
  };
  const server = options.tls
    ? https.createServer({ ...limits, ...options.tls }, handler)
    : http.createServer(limits, handler);
  server.maxConnections = 128;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4096, hostname, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}
