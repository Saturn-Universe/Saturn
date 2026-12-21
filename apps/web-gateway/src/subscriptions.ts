import { setTimeout as delay } from 'node:timers/promises';
import {
  contextExtensionRefPattern,
  isEventPosition,
  parseHostStatusResult,
  parseRunProgressResult,
  parseSessionExportResult,
  parseSessionListResult,
} from '@saturn-universe/protocol';
import type { HostCommandInput, RunProgressPage } from '@saturn-universe/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import { exchangeHostCommand, streamProgress, workspacePath } from './ipc.js';

const batchMs = 32;
const batchTargetBytes = 1024 * 1024;
const maxBufferedBytes = 16 * 1024 * 1024;
const maxSubscriptions = 16;
const maxClients = 32;

const workspacePollMs = 750;

type SubMessage = { type: string; subscriptionId: string; [key: string]: unknown };
interface SubscriptionScope {
  resolve(value: unknown): Promise<string>;
  allowsRun(root: string, runId: string): boolean;
  allowsSession(root: string, sessionId: string): boolean;
  valid(): boolean;
}

type Emit = (message: SubMessage) => void;

class SubscriptionError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function poll(
  subscriptionId: string,
  root: string,
  runId: string | undefined,
  after: RunProgressPage['cursor'],
  signal: AbortSignal,
  emit: Emit,
  modeRef: string | undefined,
  scope?: SubscriptionScope,
) {
  let lastError: string | undefined;
  const request = async (command: HostCommandInput) => {
    const reply = await exchangeHostCommand(root, command, signal, undefined, 3000);
    signal.throwIfAborted();
    if (!reply.ok) throw new SubscriptionError(reply.error.code);
    return reply.result;
  };
  const send = (type: string, fields: Record<string, unknown>) => {
    if (!signal.aborted && (!scope || scope.valid())) emit({ type, subscriptionId, ...fields });
  };
  let cursor = after;
  let lastProgress: string | undefined;
  const titles = new Map<string, string>();
  let lastScan = 0;
  let lastWorkspaceCursor: string | undefined;
  const sessionCursors = new Map<string, RunProgressPage['cursor']>();
  while (!signal.aborted && (!scope || scope.valid())) {
    let wait = workspacePollMs;
    try {
      if (runId) {
        const command = {
          type: 'run.progress',
          runId,
          after: cursor,
          limit: 32,
          interactive: true,
          subscribe: true,
        } as const;
        for await (const reply of streamProgress(root, command, signal)) {
          if (signal.aborted || (scope && !scope.valid())) return;
          if (!reply.ok) throw new SubscriptionError(reply.error.code);
          const result = reply.result;
          const page = parseRunProgressResult(result);
          if (
            !page ||
            page.runId !== runId ||
            BigInt(page.cursor) < BigInt(cursor) ||
            (page.hasMore && page.cursor === cursor)
          )
            throw new SubscriptionError('INVALID_REPLY');
          const snapshot = page.events.length ? undefined : JSON.stringify(result);
          if (page.events.length || snapshot !== lastProgress || lastError)
            send('run.progress', { workspaceRoot: root, runId, result });
          lastProgress = snapshot;
          cursor = page.cursor;
          lastError = undefined;
          if (!page.hasMore && ['completed', 'cancelled', 'failed', 'interrupted'].includes(page.status))
            return;
        }
      } else {
        // The Host exposes its journal through per-session export pages. Keep each session's
        // cursor independently because session.list sorts on mutable activity timestamps.
        const status = parseHostStatusResult(await request({ type: 'host.status' }));
        if (!status || !isEventPosition(status.cursor)) throw new SubscriptionError('INVALID_REPLY');
        if (lastError || lastWorkspaceCursor !== status.cursor || Date.now() - lastScan >= 5000) {
          const limit = 32;
          const scanned = new Set<string>();
          let pending = false;
          for (let offset = 0; ; offset += limit) {
            const sessions = parseSessionListResult(
              await request({ type: 'session.list', limit, offset, ...(modeRef ? { modeRef } : {}) }),
              undefined,
              limit,
            );
            if (!sessions) throw new SubscriptionError('INVALID_REPLY');
            for (const { id, title } of sessions) {
              if (scanned.has(id)) continue;
              scanned.add(id);
              if (scope && !scope.allowsSession(root, id)) continue;
              if (titles.has(id) && titles.get(id) !== title)
                send('subscription.ready', { workspaceRoot: root });
              titles.set(id, title);
              const start = sessionCursors.get(id) ?? after;
              if (BigInt(start) >= BigInt(status.cursor)) continue;
              const command = {
                type: 'session.export',
                sessionId: id,
                after: start,
                through: status.cursor,
                limit,
              } as const;
              const page = parseSessionExportResult(await request(command), command);
              if (!page || page.sessionId !== id) throw new SubscriptionError('INVALID_REPLY');
              if (page.records.length) send('workspace.events', { workspaceRoot: root, result: page });
              sessionCursors.set(id, isEventPosition(page.nextAfter) ? page.nextAfter : page.through);
              pending ||= page.nextAfter !== undefined;
            }
            if (sessions.length < limit) break;
          }
          lastScan = Date.now();
          if (pending) wait = batchMs;
          else lastWorkspaceCursor = status.cursor;
        }
      }
      if (lastError && !runId) send('subscription.ready', { workspaceRoot: root });
      lastError = undefined;
    } catch (error) {
      if (signal.aborted) break;
      const code =
        error instanceof SubscriptionError
          ? error.code
          : ['ECONNREFUSED', 'ENOENT'].includes((error as NodeJS.ErrnoException)?.code ?? '')
            ? 'HOST_UNAVAILABLE'
            : 'HOST_DISCONNECTED';
      if (code !== lastError) send('subscription.error', { code });
      lastError = code;
      wait = workspacePollMs;
    }
    await delay(wait, undefined, { signal }).catch(() => {});
  }
}

export function gatewayWebSockets(defaultRoot: string, workspaceRoots?: readonly string[]) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });

  server.on('headers', (headers) => headers.push('X-Frame-Options: DENY'));

  function accept(
    ws: WebSocket,
    validSession: () => boolean,
    shutdown: AbortSignal,
    scope?: SubscriptionScope,
  ) {
    const subscriptions = new Map<string, AbortController>();
    let batch = new Map<string, string[]>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let size = 0;
    let alive = true;
    function send(text: string) {
      if (ws.readyState !== WebSocket.OPEN || !validSession()) return;
      if (ws.bufferedAmount + Buffer.byteLength(text) > maxBufferedBytes) ws.terminate();
      else ws.send(text);
    }
    function flush() {
      clearTimeout(timer);
      timer = undefined;
      if (batch.size) send('{"type":"events","events":[' + [...batch.values()].flat().join(',') + ']}');
      batch = new Map();
      size = 0;
    }
    const enqueue: Emit = (message) => {
      const text = JSON.stringify(message);
      const bytes = Buffer.byteLength(text) + 1;
      if (size + bytes > batchTargetBytes && size) flush();
      const items = batch.get(message.subscriptionId) ?? [];
      items.push(text);
      batch.set(message.subscriptionId, items);
      size += bytes;
      if (message.type === 'run.progress') flush();
      else timer ??= setTimeout(flush, batchMs);
    };
    const heartbeat = setInterval(() => {
      if (!alive || !validSession()) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) {
        alive = false;
        ws.ping();
      }
    }, 30_000);
    ws.on('pong', () => {
      alive = true;
    });
    ws.on('error', () => ws.terminate());
    ws.once('close', () => {
      clearTimeout(timer);
      clearInterval(heartbeat);
      for (const sub of subscriptions.values()) sub.abort();
      subscriptions.clear();
    });
    ws.on('message', (data, binary) => {
      if (!validSession()) return ws.close(1008, 'Session expired');
      let message: Record<string, unknown>;
      try {
        const parsed: unknown = binary ? undefined : JSON.parse(data.toString());
        if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error();
        message = parsed as Record<string, unknown>;
      } catch {
        return send('{"type":"error","code":"INVALID_SUBSCRIPTION"}');
      }
      const { type, subscriptionId: id, workspaceRoot, runId, modeRef, after = '0' } = message;
      if (typeof id !== 'string' || !id.length || id.length > 128)
        return send('{"type":"error","code":"INVALID_SUBSCRIPTION"}');
      if (type === 'unsubscribe') {
        subscriptions.get(id)?.abort();
        subscriptions.delete(id);
        for (const text of batch.get(id) ?? []) size -= Buffer.byteLength(text) + 1;
        batch.delete(id);
        return send(JSON.stringify({ type: 'unsubscribed', subscriptionId: id }));
      }
      if (
        type !== 'subscribe' ||
        !isEventPosition(after) ||
        (modeRef !== undefined &&
          (typeof modeRef !== 'string' || !contextExtensionRefPattern.test(modeRef))) ||
        (runId !== undefined && (typeof runId !== 'string' || !runId.length || runId.length > 200)) ||
        subscriptions.has(id) ||
        subscriptions.size >= maxSubscriptions
      )
        return send(JSON.stringify({ type: 'error', subscriptionId: id, code: 'INVALID_SUBSCRIPTION' }));
      const controller = new AbortController();
      subscriptions.set(id, controller);
      const resolveRoot = scope
        ? scope.resolve(workspaceRoot)
        : workspacePath(workspaceRoot, defaultRoot, workspaceRoots);
      void resolveRoot.then(
        (root) => {
          if (controller.signal.aborted) return;
          if (runId && scope && !scope.allowsRun(root, runId)) {
            subscriptions.delete(id);
            send(JSON.stringify({ type: 'error', subscriptionId: id, code: 'RUN_FORBIDDEN' }));
            return;
          }
          send(JSON.stringify({ type: 'subscribed', subscriptionId: id, workspaceRoot: root }));
          return poll(
            id,
            root,
            runId,
            after,
            AbortSignal.any([controller.signal, shutdown]),
            enqueue,
            modeRef,
            scope,
          );
        },
        () => {
          if (controller.signal.aborted) return;
          subscriptions.delete(id);
          send(JSON.stringify({ type: 'error', subscriptionId: id, code: 'WORKSPACE_UNAVAILABLE' }));
        },
      );
    });
  }

  return { server, accept, maxClients };
}
