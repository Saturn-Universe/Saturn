import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { pathToFileURL } from 'node:url';
import { maxFrameBytes, parseHostStatusResult, providerIdSchema } from '@saturn-universe/protocol';
import { Authorizer } from './auth.js';
import { artifactRequest, withImages, type ArtifactSource } from './artifacts.js';
import type { AuthContext } from './auth.js';
import { orgRpc } from './org-rpc.js';
import { organizationRoutes, publicProviders } from './org-routes.js';
import { OrgError } from './org-store.js';
import type { OrgStore } from './org-store.js';
import type { TaskStore } from './task-store.js';
import type { WebSocket } from 'ws';
import { canonicalWorkspacePath, exchangeHostCommand, failure, workspacePath } from './ipc.js';
import { bundledAssets, decodePath, serveStatic } from './static.js';
import { gatewayUrl, newToken, normalizeGatewayHost, normalizePublicOrigin } from './state.js';
import type { GatewayState } from './state.js';
import { gatewayWebSockets } from './subscriptions.js';

export interface LocalProviders {
  activate?(root: string, remember: boolean): Promise<void>;
  pickFolder?(signal: AbortSignal): Promise<string | null>;
  savedRoots?(): Promise<string[]>;
  extensions?(body: Record<string, unknown>): Promise<unknown>;
  list(root: string): Promise<
    readonly {
      id: string;
      models: string[];
      baseURL: string;
      protocol: string;
      configured: boolean;
      defaultModel?: string;
    }[]
  >;
  save(root: string, id: string, body: Record<string, unknown>, edit: boolean): Promise<void>;
  remove(id: string, deactivate?: boolean): Promise<void>;
}
interface Options {
  tasks?: TaskStore;
  artifacts?: ArtifactSource;
  localProviders?: LocalProviders;
  host: string;
  port: number;
  publicOrigin?: string;
  workspaceRoots?: readonly string[];
  org?: OrgStore;
  defaultRoot: string;
  version: string;
  logPath: string;
  assets?: string | URL;
  log?: (message: string) => void;
}

// Non-privileged ports blocked by browsers and Node fetch.
// https://fetch.spec.whatwg.org/#port-blocking
const blockedPorts = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697,
  10080,
]);

function portNumber(address: ReturnType<http.Server['address']>): number {
  if (!address || typeof address === 'string') throw new Error('Missing gateway listen address');
  return address.port;
}

function addressKey(address: string | undefined): string | undefined {
  return address?.replace(/^::ffff:/, '').split('%')[0];
}

function localPeer(request: IncomingMessage): boolean {
  const peer = addressKey(request.socket.remoteAddress);
  return Boolean(peer && (peer === '::1' || peer.startsWith('127.')));
}

function requestAuthority(request: IncomingMessage, origin: URL): boolean {
  const headers = request.headersDistinct.host;
  return headers?.length === 1 && headers[0]!.toLowerCase() === origin.host;
}

function sameOrigin(request: IncomingMessage, origin: URL, required: boolean): boolean {
  const origins = request.headersDistinct.origin;
  if (!origins) return !required;
  return origins.length === 1 && origins[0] === origin.origin;
}

function proxyHeaders(request: IncomingMessage): boolean {
  return Object.keys(request.headersDistinct).some(
    (name) =>
      name === 'origin' ||
      name === 'sec-fetch-site' ||
      name === 'forwarded' ||
      name.startsWith('x-forwarded-'),
  );
}

export class FailedLogins {
  private readonly failures = new Map<string, number[]>();
  constructor(
    private readonly now = Date.now,
    private readonly windowMs = 60_000,
    private readonly limit = 8,
  ) {}

  retryAfter(key: string): number {
    const now = this.now();
    for (const [id, entries] of this.failures) {
      if (entries.at(-1)! <= now - this.windowMs) this.failures.delete(id);
    }
    const entries = this.failures.get(key)?.filter((time) => time > now - this.windowMs) ?? [];
    if (entries.length < this.limit) return 0;
    return Math.max(1, Math.ceil((entries[entries.length - this.limit]! + this.windowMs - now) / 1000));
  }

  fail(key: string): void {
    const entries = this.failures.get(key) ?? [];
    entries.push(this.now());
    this.failures.set(key, entries.slice(-this.limit));
  }
}

// Behind a reverse proxy the socket peer is shared. Keep a separate, higher
// process-wide ceiling for the password verifier without trusting forwarded IPs.
export class OrganizationFailures {
  private readonly accounts: FailedLogins;
  private readonly global: FailedLogins;

  constructor(now = Date.now) {
    this.accounts = new FailedLogins(now);
    this.global = new FailedLogins(now, 60_000, 128);
  }

  key(peer: string | undefined, username: unknown): string {
    const account = typeof username === 'string' && username.length <= 64 ? username.toLowerCase() : '';
    return JSON.stringify([addressKey(peer), account]);
  }

  retryAfter(key: string): number {
    return Math.max(this.accounts.retryAfter(key), this.global.retryAfter('all'));
  }

  fail(key: string): void {
    this.accounts.fail(key);
    this.global.fail('all');
  }
}

function rateLimited(
  response: ServerResponse,
  limiter: Pick<FailedLogins, 'retryAfter'>,
  key: string,
): boolean {
  const retry = limiter.retryAfter(key);
  if (!retry) return false;
  response.setHeader('Retry-After', retry);
  json(response, 429, { error: 'LOGIN_RATE_LIMITED' });
  return true;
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
  const publicOrigin =
    options.publicOrigin === undefined ? undefined : normalizePublicOrigin(options.publicOrigin);
  const defaultRoot = await canonicalWorkspacePath(undefined, options.defaultRoot);
  const workspaceRoots = [
    defaultRoot,
    ...(await Promise.all(
      (options.workspaceRoots ?? []).map((root) => canonicalWorkspacePath(root, defaultRoot)),
    )),
  ];
  const org = options.org;
  org?.organization();
  const localWorkspaces = !org && !publicOrigin && !!options.localProviders?.activate;
  let adding = false;
  if (localWorkspaces && options.localProviders?.savedRoots) {
    for (const root of await options.localProviders.savedRoots()) {
      if (
        !workspaceRoots.includes(root) &&
        (await canonicalWorkspacePath(root, defaultRoot).catch(() => null)) === root
      )
        workspaceRoots.push(root);
    }
  }
  const state: GatewayState = {
    pid: process.pid,
    host: normalizeGatewayHost(options.host),
    ...(publicOrigin ? { publicOrigin } : {}),
    ...(org ? { mode: 'org' } : {}),
    workspaceRoots,
    port: options.port,
    epoch: randomUUID(),
    version: options.version,
    startedAt: new Date().toISOString(),
    controlToken: newToken(),
    logPath: options.logPath,
  };
  const started = performance.now();
  const auth = new Authorizer(state.epoch, state.controlToken, Boolean(publicOrigin), org);
  const rpc = org ? orgRpc(org) : undefined;
  const memberSockets = new Map<string, Set<WebSocket>>();
  function disconnectMember(id: string) {
    for (const socket of memberSockets.get(id) ?? []) socket.terminate();
    memberSockets.delete(id);
  }
  const manage = org ? organizationRoutes(org, defaultRoot, disconnectMember) : undefined;
  function rootFor(value: unknown, context: AuthContext) {
    if (context.mode === 'local') return workspacePath(value, defaultRoot, workspaceRoots);
    const roots = context.member.allowedWorkspaces;
    return workspacePath(value, roots[0] ?? defaultRoot, roots, true);
  }
  const limiter = new FailedLogins();
  const orgFailures = new OrganizationFailures();
  const ws = gatewayWebSockets(defaultRoot, workspaceRoots);
  const shutdown = new AbortController();
  const sockets = new Set<Socket>();
  const requests = new Set<Promise<void>>();
  let pendingRpc = 0;
  let pendingLogins = 0;
  let settlement: Promise<void> | undefined;
  const poll = rpc
    ? setInterval(() => {
        if (settlement) return;
        settlement = rpc
          .settle(shutdown.signal)
          .catch(() => {
            if (!shutdown.signal.aborted) options.log?.('Organization usage reconciliation failed');
          })
          .finally(() => {
            settlement = undefined;
          });
      }, 2_000)
    : undefined;
  poll?.unref();

  const server = http.createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 1000 },
    (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Frame-Options', 'DENY');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      const handling = route(request, response).catch((error: unknown) => {
        if (response.destroyed || response.writableEnded) return;
        if (response.headersSent) response.destroy();
        else if (error instanceof BodyError) {
          response.setHeader('Connection', 'close');
          json(response, error.status, { error: 'INVALID_BODY' });
        } else if (error instanceof OrgError) json(response, error.status, { error: error.code });
        else {
          options.log?.('HTTP request failed');
          json(response, 500, { error: 'INTERNAL' });
        }
      });
      requests.add(handling);
      void handling.finally(() => requests.delete(handling));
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
    const closeHttp = new Promise<void>((resolve) => server.close(() => resolve()));
    const closeWebSockets = new Promise<void>((resolve) => ws.server.close(() => resolve()));
    clearInterval(poll);
    shutdown.abort();
    for (const client of ws.server.clients) {
      if (client.readyState !== client.OPEN) continue;
      client.send('{"type":"gateway.shutting_down"}', () => {});
      client.close(1001, 'Gateway shutting down');
    }
    const force = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, 1500);
    void Promise.all([closeHttp, closeWebSockets]).then(async () => {
      clearTimeout(force);
      await Promise.allSettled([...requests, settlement]);
      resolveStopped();
    });
    return stopped;
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (shutdown.signal.aborted) {
      response.writeHead(503, { Connection: 'close' }).end();
      return;
    }
    let pathname: string;
    try {
      pathname = decodePath(request.url ?? '');
    } catch {
      response.writeHead(400).end();
      return;
    }
    const { method } = request;
    if (pathname === '/internal' || pathname.startsWith('/internal/')) {
      if (
        !localPeer(request) ||
        !requestAuthority(request, gatewayUrl(state)) ||
        proxyHeaders(request) ||
        !auth.local.control(request)
      ) {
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
        const { expectedEpoch } = await jsonBody(request, 4096);
        if (expectedEpoch !== state.epoch || shutdown.signal.aborted) {
          response.writeHead(409).end();
          return;
        }
        if (pathname === '/internal/bootstrap') {
          if (org) response.writeHead(404).end();
          else json(response, 200, { token: auth.local.issueBootstrap() });
        } else {
          response.setHeader('Connection', 'close');
          json(response, 200, { stopping: true });
          void stop();
        }
        return;
      }
      response.writeHead(404).end();
      return;
    }
    const origin = publicOrigin ? new URL(publicOrigin) : gatewayUrl(state);
    if (!requestAuthority(request, origin) || !sameOrigin(request, origin, false)) {
      json(response, 403, { error: 'FORBIDDEN' });
      return;
    }
    const url = new URL(request.url!, origin);
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      const context = auth.context(request);
      const write = method !== 'GET' && method !== 'HEAD';
      if (
        write &&
        (!sameOrigin(request, origin, true) || request.headersDistinct['x-saturn-csrf']?.join(',') !== '1')
      ) {
        json(response, 403, { error: 'FORBIDDEN' });
        return;
      }
      if (pathname === '/api/auth/me' && method === 'GET') {
        if (org) {
          if (context?.mode === 'org') {
            const { id, username, displayName, role, mustChangePassword } = context.member;
            json(response, 200, {
              mode: 'org',
              authenticated: true,
              member: {
                id,
                username,
                displayName,
                role,
                mustChangePassword,
                ...(mustChangePassword
                  ? {}
                  : {
                      allowedWorkspaces: context.member.allowedWorkspaces,
                      allowedModes: context.member.allowedModes,
                      providers: publicProviders(org, context.member),
                      allowCustomProvider: context.member.allowCustomProvider,
                    }),
              },
            });
          } else json(response, 200, { mode: 'org', authenticated: false });
        } else
          json(response, 200, {
            mode: 'local',
            authenticated: Boolean(context),
            role: 'owner',
            ...(context
              ? { workspaces: workspaceRoots, ...(localWorkspaces ? { localWorkspaces: true } : {}) }
              : {}),
          });
        return;
      }
      if (pathname === '/api/auth/login' && method === 'POST' && org) {
        if (pendingLogins >= 4) {
          response.setHeader('Retry-After', '1');
          json(response, 429, { error: 'LOGIN_RATE_LIMITED' });
          return;
        }
        pendingLogins++;
        try {
          const { username, password } = await jsonBody(request, 4096);
          const key = orgFailures.key(request.socket.remoteAddress, username);
          if (rateLimited(response, orgFailures, key)) return;
          const token = await org.login(username, password);
          if (!token) {
            orgFailures.fail(key);
            json(response, 401, { error: 'INVALID_CREDENTIALS' });
            return;
          }
          response.setHeader('Set-Cookie', auth.cookie(token));
          json(response, 200, { authenticated: true });
        } finally {
          pendingLogins--;
        }
        return;
      }
      if (pathname.startsWith('/api/org/') && !org) {
        response.writeHead(404).end();
        return;
      }
      if (!context) {
        json(response, org ? 401 : 403, { error: org ? 'AUTH_REQUIRED' : 'FORBIDDEN' });
        return;
      }
      if (pathname === '/api/local/workspaces/pick' && method === 'POST') {
        if (
          !localWorkspaces ||
          context.mode !== 'local' ||
          !options.localProviders?.pickFolder ||
          !auth.valid(context)
        )
          throw new OrgError(403, 'FORBIDDEN');
        if (adding) throw new OrgError(409, 'WORKSPACE_BUSY');
        adding = true;
        const closed = new AbortController();
        response.once('close', () => closed.abort());
        try {
          const directory = await options.localProviders
            .pickFolder(AbortSignal.any([closed.signal, shutdown.signal]))
            .catch(() => {
              throw new OrgError(409, 'PICKER_UNAVAILABLE');
            });
          if (!auth.valid(context)) throw new OrgError(403, 'FORBIDDEN');
          json(response, 200, { directory });
        } finally {
          adding = false;
        }
        return;
      }
      if (pathname === '/api/local/workspaces' && method === 'POST') {
        if (!localWorkspaces || context.mode !== 'local') throw new OrgError(403, 'FORBIDDEN');
        const { directory, add } = await jsonBody(request, 8192);
        if (typeof directory !== 'string' || !path.isAbsolute(directory) || !auth.valid(context))
          throw new OrgError(400, 'INVALID_DIRECTORY');
        const root = await canonicalWorkspacePath(directory, defaultRoot).catch(() => undefined);
        if (!root || !auth.valid(context)) throw new OrgError(400, 'INVALID_DIRECTORY');
        if (add !== true && !workspaceRoots.includes(root)) throw new OrgError(403, 'FORBIDDEN');
        if (adding) throw new OrgError(409, 'WORKSPACE_BUSY');
        adding = true;
        try {
          await options.localProviders!.activate!(root, add === true).catch(() => {
            throw new OrgError(409, 'HOST_UNAVAILABLE');
          });
          if (!workspaceRoots.includes(root)) workspaceRoots.push(root);
          json(response, 200, { root });
        } finally {
          adding = false;
        }
        return;
      }
      if (pathname === '/api/local/extensions' && method === 'POST') {
        if (org || context.mode !== 'local' || !options.localProviders?.extensions)
          throw new OrgError(403, 'FORBIDDEN');
        const input = await jsonBody(request, 6 * 1024 * 1024);
        if (input.kind === 'wiki') {
          const root = await rootFor(input.workspaceRoot, context).catch(() => undefined);
          if (!root || !workspaceRoots.includes(root)) throw new OrgError(403, 'WORKSPACE_UNAVAILABLE');
          input.workspaceRoot = root;
        }
        if (!auth.valid(context)) throw new OrgError(403, 'FORBIDDEN');
        const result = await options.localProviders.extensions(input).catch(() => {
          throw new OrgError(400, 'INVALID_EXTENSION');
        });
        if (!auth.valid(context)) throw new OrgError(403, 'FORBIDDEN');
        json(response, 200, result);
        return;
      }
      if (pathname === '/api/local/providers' || pathname.startsWith('/api/local/providers/')) {
        if (org || context.mode !== 'local' || !options.localProviders) throw new OrgError(403, 'FORBIDDEN');
        const provider = options.localProviders;
        const applied = async () => {
          const workspaces = await Promise.all(
            [...new Set(workspaceRoots)].map(async (root) => {
              try {
                await workspacePath(root, defaultRoot, workspaceRoots, true);
                const reply = await exchangeHostCommand(
                  root,
                  { type: 'host.status' },
                  shutdown.signal,
                  randomUUID(),
                  5000,
                );
                const status = reply.ok ? parseHostStatusResult(reply.result) : undefined;
                if (status?.providerReload) return { root, ...status.providerReload };
                return { root, state: status ? 'restart' : 'unavailable' };
              } catch {
                return { root, state: 'unavailable' };
              }
            }),
          );
          if (!auth.valid(context)) throw new OrgError(403, 'FORBIDDEN');
          return { workspaces, restartRequired: workspaces.some((w) => w.state === 'restart') };
        };
        const pathId =
          pathname === '/api/local/providers' ? undefined : pathname.slice('/api/local/providers/'.length);
        const input = method === 'POST' || method === 'PUT' ? await jsonBody(request, 64 * 1024) : {};
        if (!auth.valid(context)) throw new OrgError(403, 'FORBIDDEN');
        try {
          if (method === 'POST' && pathId === 'reload') {
            json(response, 200, await applied());
            return;
          }
          if (method === 'GET' && pathId === undefined) {
            const providers = await provider.list(defaultRoot);
            if (!auth.valid(context)) throw new OrgError(403, 'FORBIDDEN');
            json(response, 200, { providers });
            return;
          }
          const id = providerIdSchema.safeParse(pathId ?? input.id);
          if (!id.success) throw new OrgError(400, 'INVALID_PROVIDER');
          if (method === 'DELETE' && pathId)
            await provider.remove(id.data, url.searchParams.get('deactivate') === 'confirm');
          else if ((method === 'POST' && pathId === undefined) || (method === 'PUT' && pathId))
            await provider.save(defaultRoot, id.data, input, method === 'PUT');
          else throw new OrgError(404, 'NOT_FOUND');
          json(response, method === 'POST' ? 201 : 200, { saved: true, ...(await applied()) });
        } catch (error) {
          if (error instanceof OrgError) throw error;
          // Config and TOML diagnostics may contain local paths or credential material.
          throw new OrgError(409, 'PROVIDER_CONFIG_ERROR');
        }
        return;
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        response.setHeader('Set-Cookie', auth.logout(context));
        if (context.mode === 'org') disconnectMember(context.member.id);
        json(response, 200, { authenticated: false });
        return;
      }
      if (pathname === '/api/auth/change-password' && method === 'POST' && context.mode === 'org' && org) {
        const key = orgFailures.key(request.socket.remoteAddress, context.member.username);
        if (rateLimited(response, orgFailures, key)) return;
        if (pendingLogins >= 4) throw new OrgError(429, 'LOGIN_RATE_LIMITED');
        pendingLogins++;
        try {
          const { currentPassword, newPassword } = await jsonBody(request, 4096);
          const token = await org.changePassword(context.token, currentPassword, newPassword);
          disconnectMember(context.member.id);
          response.setHeader('Set-Cookie', auth.cookie(token));
          json(response, 200, { authenticated: true });
        } catch (error) {
          if (error instanceof OrgError && error.code === 'INVALID_CREDENTIALS') orgFailures.fail(key);
          throw error;
        } finally {
          pendingLogins--;
        }
        return;
      }
      if (context.mode === 'org' && context.member.mustChangePassword)
        throw new OrgError(403, 'PASSWORD_CHANGE_REQUIRED');
      if (pathname.startsWith('/api/org/') && context.mode === 'org' && manage) {
        const { status, data } = await manage(
          context.member,
          method,
          url,
          pathname,
          () => jsonBody(request, 64 * 1024),
          () => auth.valid(context),
        );
        json(response, status ?? 200, data);
        return;
      }
      const stream = pathname === '/api/artifacts/stream';
      const artifacts = stream || pathname === '/api/artifacts/list' || pathname === '/api/artifacts/read';
      const tasks = pathname === '/api/tasks' ? options.tasks : undefined;
      if ((!artifacts && !tasks && pathname !== '/api/rpc') || method !== 'POST') {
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
        const body = await jsonBody(request, artifacts || tasks ? 64 * 1024 : maxFrameBytes);
        const { workspaceRoot, command, providerId, modeRef } = body;
        const root = await rootFor(workspaceRoot, context).catch(() => undefined);
        if (!auth.valid(context)) throw new OrgError(401, 'AUTH_REQUIRED');
        if (!root && context.mode === 'org') throw new OrgError(403, 'WORKSPACE_UNAVAILABLE');
        if (tasks) {
          if (!root) throw new OrgError(403, 'WORKSPACE_UNAVAILABLE');
          const result = await tasks.request(
            root,
            context.mode === 'org' ? 'org:' + context.member.id : 'local',
            modeRef,
            body,
            signal,
            () => {
              if (!auth.valid(context)) throw new OrgError(401, 'AUTH_REQUIRED');
              if (context.mode === 'local') return { viewer: false, owns: () => true };
              const user = org?.session(context.token);
              if (!user || user.id !== context.member.id || user.mustChangePassword)
                throw new OrgError(401, 'AUTH_REQUIRED');
              if (!user.allowedWorkspaces.includes(root)) throw new OrgError(403, 'WORKSPACE_UNAVAILABLE');
              if (typeof modeRef !== 'string' || !user.allowedModes.includes(modeRef))
                throw new OrgError(403, 'MODE_FORBIDDEN');
              return {
                viewer: user.role === 'viewer',
                owns: (id: string) => org!.ownsSession(root, id, user.id),
                provider: (id: string) => org!.providers(user).some((p) => p.id === id),
              };
            },
          );
          json(response, 200, result);
          return;
        }
        if (artifacts) {
          if (!root) throw new OrgError(403, 'WORKSPACE_UNAVAILABLE');
          const check = () => {
            if (!auth.valid(context)) throw new OrgError(401, 'AUTH_REQUIRED');
            if (context.mode === 'org' && !org?.session(context.token)?.allowedWorkspaces.includes(root))
              throw new OrgError(403, 'WORKSPACE_UNAVAILABLE');
          };
          check();
          const result = await artifactRequest(
            stream || pathname === '/api/artifacts/read',
            body,
            options.artifacts,
            root,
            context.mode === 'org' ? { store: org!, memberId: context.member.id } : undefined,
            check,
            signal,
            stream
              ? async (chunk, total) => {
                  if (!response.headersSent)
                    response.writeHead(200, {
                      'Content-Type': 'application/octet-stream',
                      'Content-Length': total,
                      'Content-Disposition': 'attachment',
                    });
                  if (!response.write(chunk)) await once(response, 'drain', { signal });
                }
              : undefined,
          );
          check();
          if (stream) response.end();
          else json(response, 200, result);
          return;
        }
        let localCommand = command;
        if (body.images !== undefined) {
          if (context.mode !== 'local' || !root) throw new OrgError(403, 'IMAGES_FORBIDDEN');
          localCommand = await withImages(root, command, body.images, options.artifacts, signal, () => {
            if (!auth.valid(context)) throw new OrgError(401, 'AUTH_REQUIRED');
          });
        }
        const reply = !root
          ? failure(requestId, 'WORKSPACE_UNAVAILABLE', 'Workspace directory is unavailable')
          : context.mode === 'org' && rpc && org
            ? await rpc.execute(
                root,
                context.member,
                command,
                providerId,
                modeRef,
                signal,
                shutdown.signal,
                requestId,
                () => org.session(context.token),
              )
            : await exchangeHostCommand(
                root,
                command &&
                  typeof command === 'object' &&
                  'type' in command &&
                  command.type === 'workspace.create'
                  ? { type: 'workspace.create', rootUri: pathToFileURL(root).href }
                  : localCommand,
                signal,
                requestId,
              );
        if (!auth.valid(context)) throw new OrgError(401, 'AUTH_REQUIRED');
        if (
          context.mode === 'local' &&
          command &&
          typeof command === 'object' &&
          'type' in command &&
          command.type === 'host.status' &&
          reply.ok
        ) {
          // Use the protocol's normalized Mode declarations before projecting the local status.
          const status = parseHostStatusResult(reply.result);
          if (!status) throw new OrgError(502, 'INVALID_REPLY');
          const result = JSON.parse(
            JSON.stringify(status, (key, value) =>
              /url$|endpoint$|credential|api[_-]?key|authorization/i.test(key) ? undefined : value,
            ),
          );
          if (!signal.aborted) json(response, 200, { ...reply, result });
          else response.destroy();
        } else if (!signal.aborted) json(response, 200, reply);
        else response.destroy();
      } finally {
        pendingRpc--;
      }
      return;
    }
    if (!org && pathname === '/' && method === 'GET' && url.searchParams.has('token')) {
      const key = addressKey(request.socket.remoteAddress) ?? 'unknown';
      if (rateLimited(response, limiter, key)) return;
      const tokens = url.searchParams.getAll('token');
      const cookie = tokens.length === 1 ? auth.local.redeem(tokens[0]!) : undefined;
      if (!cookie) {
        limiter.fail(key);
        response.writeHead(403).end('Invalid or expired login link.');
        return;
      }
      response.writeHead(302, { Location: '/', 'Set-Cookie': cookie }).end();
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    else await serveStatic(response, pathname, origin, method === 'HEAD', options.assets ?? bundledAssets);
  }

  server.on('upgrade', (request, socket, head) => {
    const origin = publicOrigin ? new URL(publicOrigin) : gatewayUrl(state);
    const context = auth.context(request);
    if (
      shutdown.signal.aborted ||
      request.method !== 'GET' ||
      request.url !== '/api/ws' ||
      !requestAuthority(request, origin) ||
      !sameOrigin(request, origin, true) ||
      !context ||
      !auth.valid(context) ||
      ws.server.clients.size >= ws.maxClients
    ) {
      // Node removes its HTTP error listener when an upgrade takes ownership of the socket.
      socket.once('error', () => socket.destroy());
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nX-Frame-Options: DENY\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    ws.server.handleUpgrade(request, socket, head, (client) => {
      const valid = () => auth.valid(context);
      const scope =
        context.mode === 'org' && org
          ? {
              resolve: (value: unknown) => rootFor(value, context),
              allowsSession: (root: string, id: string) => org.ownsSession(root, id, context.member.id),
              allowsRun: (root: string, id: string) => Boolean(org.run(root, id, context.member.id)),
              valid,
            }
          : undefined;
      if (context.mode === 'org') {
        const { id } = context.member;
        const clients = memberSockets.get(id) ?? new Set<WebSocket>();
        clients.add(client);
        memberSockets.set(id, clients);
        client.once('close', () => {
          clients.delete(client);
          if (!clients.size && memberSockets.get(id) === clients) memberSockets.delete(id);
        });
      }
      ws.accept(client, valid, shutdown.signal, scope);
    });
  });

  await new Promise<void>((resolve, reject) => {
    function failListen(error: Error) {
      clearInterval(poll);
      reject(error);
    }
    let retries = 32;
    function listen() {
      server.once('error', failListen);
      server.listen(options.port, state.host, () => {
        server.off('error', failListen);
        const port = portNumber(server.address());
        if (options.port === 0 && (port < 1024 || blockedPorts.has(port))) {
          server.close(() => {
            if (retries-- > 0) listen();
            else failListen(new Error('Could not allocate a browser-compatible gateway port'));
          });
          return;
        }
        state.port = port;
        resolve();
      });
    }
    listen();
  });
  server.on('error', () => {
    options.log?.('HTTP listener failed');
    void stop();
  });
  return { state, stop, stopped };
}
