import http from 'node:http';
import https from 'node:https';
import type { TlsOptions } from 'node:tls';
import { decodeReply, gatewayRoleAllows, validHostCommandResult } from '@saturn-universe/protocol';
import type { HostCommandInput } from '@saturn-universe/protocol';
import { CliError } from './cli-diagnostics.js';
import type { HostTransport } from './client.js';
import { sendHostCommand } from './host-command.js';
import type { AccessStore } from './access-store.js';
import type { Member } from './remote-http.js';
import { decodeRemoteCommand, GatewayError, isLoopback, remoteWrites } from './remote-policy.js';
import { SATURN_CLI_VERSION } from './version.js';

type Credentials = Pick<AccessStore, 'exchange' | 'identify' | 'appendAudit'>;
type Audit = Omit<Parameters<AccessStore['appendAudit']>[0], 'result'>;
function bearer(request: http.IncomingMessage) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
  if (!token) throw new GatewayError(401, 'UNAUTHORIZED');
  return token;
}

function commandTarget(command: ReturnType<typeof decodeRemoteCommand>['command']) {
  if (command.type === 'operator.respond')
    return JSON.stringify({ runId: command.runId, requestId: command.requestId });
  if (command.type === 'board.action') {
    const { runId, action } = command;
    const target =
      action.kind === 'approval'
        ? { approvalId: action.approvalId, toolCallId: action.toolCallId }
        : action.kind === 'stop_worker'
          ? { memberId: action.memberId }
          : action.kind === 'planner_hint'
            ? { agentSessionId: action.agentSessionId }
            : 'id' in action
              ? { id: action.id }
              : {};
    return JSON.stringify({ runId, kind: action.kind, ...target });
  }
  if (command.type === 'run.submit') return JSON.stringify({ sessionId: command.input.sessionId });
  if (command.type === 'tool.approval.resolve')
    return JSON.stringify({
      approvalId: command.decision.approvalId,
      toolCallId: command.decision.toolCallId,
    });
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(command).filter(([key]) =>
        ['workspaceId', 'sessionId', 'runId', 'memberId', 'agentSessionId'].includes(key),
      ),
    ),
  );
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
  onMemberActivity?: (member: Member) => void;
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
  async function route(req: http.IncomingMessage, signal: AbortSignal, audit: Audit) {
    // v1 has no browser credential flow. Add same-origin policy with cookie support.
    if (req.headers.origin !== undefined) throw new GatewayError(403, 'ORIGIN_FORBIDDEN');
    if (req.method === 'POST' && req.url === '/v1/access/exchange') {
      audit.action = 'invite.exchange';
      rateLimit('exchange:' + req.socket.remoteAddress);
      const invite = bearer(req);
      if (!/^\s*\{\s*\}\s*$/.test(await body(req))) throw new GatewayError(400, 'INVALID_EXCHANGE');
      return options.credentials.exchange(invite);
    }
    function authenticate() {
      const member = options.credentials.identify(bearer(req));
      if (member) {
        audit.memberId = member.memberId;
        audit.deviceId = member.deviceId;
      }
      if (!member || member.revoked !== null) throw new GatewayError(401, 'UNAUTHORIZED');
      return member;
    }
    let member;
    try {
      member = authenticate();
    } catch (error) {
      rateLimit('unauthenticated:' + req.socket.remoteAddress);
      throw error;
    }
    rateLimit('device:' + member.deviceId);
    options.onMemberActivity?.({ memberId: member.memberId, name: member.name, role: member.role });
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
        scope: member.memberScope,
        workspace: {
          workspaceId: workspaces[0].id,
          name: options.workspaceName,
          mode: status.activeMode.ref,
        },
        capabilities: [
          'commands.read',
          ...[...remoteWrites].filter(
            (type) =>
              gatewayRoleAllows(type, member.role) &&
              (type !== 'session.create' || member.memberScope.sessionIds === undefined) &&
              (type === 'session.btw' || status.activeMode.remoteWrite),
          ),
        ],
      };
    }
    if (req.method !== 'POST' || req.url !== '/v1/commands') throw new GatewayError(404, 'NOT_FOUND');
    const envelope = decodeRemoteCommand(await body(req));
    audit.action = envelope.command.type;
    audit.commandId = envelope.commandId;
    audit.target = commandTarget(envelope.command);
    // Recheck after receiving the body so a slow upload cannot retain revoked access.
    let command = envelope.command;
    if (command.type === 'run.submit') {
      const workspaces = await sendHostCommand(options.host, { type: 'workspace.query' }, { signal });
      if (workspaces.length !== 1) throw new GatewayError(503, 'WORKSPACE_UNAVAILABLE');
      command = { type: 'run.submit', input: { ...command.input, workspaceId: workspaces[0]!.id } };
    }
    const { memberScope, revoked: _revoked, ...verified } = authenticate();
    if (!gatewayRoleAllows(command.type, verified.role)) throw new GatewayError(403, 'REMOTE_FORBIDDEN');
    const raw = await options.host.exchange(
      {
        ...envelope,
        command,
        actor: { kind: 'user', id: verified.memberId, ...verified },
        memberScope,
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
    if (!reply.ok && reply.error.code === 'REMOTE_FORBIDDEN') throw new GatewayError(403, reply.error.code);
    if (remoteWrites.has(command.type) || (!reply.ok && reply.error.code === 'MODE_READ_ONLY')) {
      const result = reply.ok
        ? ((reply.result as { outcome?: string } | null)?.outcome ?? 'ok')
        : reply.error.code;
      options.credentials.appendAudit({ ...audit, result });
    }
    return reply;
  }
  const handler: http.RequestListener = (req, res) => {
    const stop = new AbortController();
    res.once('close', () => stop.abort());
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    const audit: Audit = { action: 'http.request', ...(req.url === '/v1/info' ? { target: 'info' } : {}) };
    void route(req, stop.signal, audit)
      .then((value) => res.end(JSON.stringify(value)))
      .catch((error: unknown) => {
        let status = error instanceof GatewayError ? error.status : error instanceof CliError ? 503 : 502;
        let code = error instanceof GatewayError ? error.code : 'HOST_UNAVAILABLE';
        if (status === 401 || status === 403 || remoteWrites.has(audit.action as HostCommandInput['type'])) {
          try {
            options.credentials.appendAudit({
              ...audit,
              action: status === 401 && audit.action === 'http.request' ? 'authenticate' : audit.action,
              result: error instanceof CliError ? error.code : code,
            });
          } catch {
            status = 503;
            code = 'AUDIT_UNAVAILABLE';
          }
        }
        if (res.destroyed) return;
        res.writeHead(status, {
          Connection: 'close',
          ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
        });
        res.end(JSON.stringify({ error: code }));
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
