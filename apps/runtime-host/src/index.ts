#!/usr/bin/env node
import { createRequire } from 'node:module';
import { grantGatewayAccess } from './gateway-ipc.js';
import { createServer } from 'node:net';
import { lstatSync, unlinkSync } from 'node:fs';
import { mkdir, realpath, lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  reportDiagnostic,
  RuntimeError,
  sameWorkspaceRootUri,
  waitForOperation,
} from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage/open';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import {
  privateIpcDirectoryState,
  resolveHostEndpoint,
  workspaceHashKey,
} from '@saturn-universe/protocol/host-bootstrap';
import type { HostStatusSnapshot } from '@saturn-universe/protocol';
import { acquireOwnership } from './ownership.js';
import type { ReplyWriter as HostReplyWriter } from './ipc.js';
import { parseHostArguments } from './host-arguments.js';
import { createHostLogger, openHostDiagnostics } from './logger.js';
import { authorizeMemberScope } from './remote-access.js';

function waitForStartupPermit(): Promise<void> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      process.off('disconnect', disconnected);
      process.off('message', receive);
    }
    function disconnected() {
      cleanup();
      reject(new Error('Launcher disconnected during Host startup'));
    }
    function receive(message: unknown) {
      if (message !== 'saturn:host-start') return;
      cleanup();
      resolve();
    }
    if (!process.connected || !process.send) return disconnected();
    process.once('disconnect', disconnected);
    process.on('message', receive);
    process.send('saturn:host-prepared', undefined, undefined, (error) => {
      if (error) disconnected();
    });
  });
}

async function main(): Promise<void> {
  // Keep launcher defaults local to this Host. Tools inherit the original environment.
  if (process.env.SATURN_HOST_ALLOCATOR_DEFAULTS === '1') {
    delete process.env.SATURN_HOST_ALLOCATOR_DEFAULTS;
    delete process.env.MALLOC_ARENA_MAX;
    delete process.env.MALLOC_TRIM_THRESHOLD_;
  }
  const startup = performance.now();
  const usesStartupHandoff = process.env.SATURN_HOST_STARTUP_HANDOFF === '1' && Boolean(process.send);
  const args = parseHostArguments(process.argv.slice(2));
  const root = await realpath(path.resolve(args.root));
  if (args.inspectModes || args.inspectPermission) {
    const [{ loadHostConfiguration }, { resolveActiveMode, resolveModeToolLayers }] = await Promise.all([
      import('./host-configuration.js'),
      import('./modes.js'),
    ]);
    const { catalog } = await loadHostConfiguration(root, args.configFile);
    const { activeMode, availableModes } = resolveActiveMode(catalog, args.mode);
    if (args.inspectPermission) {
      const permissionMode =
        resolveModeToolLayers(activeMode, catalog?.workspaceTools).permissionMode ??
        catalog?.runDefaults?.permission_mode;
      process.stdout.write(JSON.stringify({ permissionMode }) + '\n');
      return;
    }
    process.stdout.write(
      JSON.stringify(
        availableModes.map(({ ref, displayName, description }) => ({ ref, displayName, description })),
      ) + '\n',
    );
    return;
  }
  const lockDir = path.join(root, '.saturn');
  await mkdir(lockDir, { recursive: true });
  const { key, endpoint, privateFallback } = resolveHostEndpoint(root);
  if (privateFallback) {
    const { directory, unavailableMessage } = privateFallback;
    // Shared by this user's workspaces; concurrent starts may both attempt mkdir.
    // Never chmod or follow existing paths in the system temp directory.
    const unavailable = () => new RuntimeError('IPC_DIRECTORY_UNAVAILABLE', unavailableMessage);
    if (args.gatewayIdentity)
      throw new RuntimeError(
        'IPC_DIRECTORY_UNAVAILABLE',
        `${unavailableMessage} A separate gateway account needs a trusted socket directory it can traverse.`,
      );
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw unavailable();
    }
    if ((await privateIpcDirectoryState(directory)) !== 'ready') throw unavailable();
  }
  const dataDir = workspaceDataDir(root);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const ownership = await acquireOwnership(key, lockDir);
  const diagnostics = openHostDiagnostics(dataDir);
  const startupLogger = createHostLogger([], diagnostics.destination);
  const ownedSockets = new Map<string, { dev: bigint; ino: bigint }>();
  function cleanupSockets() {
    for (const [address, identity] of ownedSockets) {
      if (!ownership.isHeld()) break;
      try {
        const stat = lstatSync(address, { bigint: true });
        if (stat.isSocket() && stat.dev === identity.dev && stat.ino === identity.ino) unlinkSync(address);
      } catch {
        // An absent or inaccessible path does not change the original exit status.
      }
    }
  }
  const stopCrashDiagnostics = installCrashDiagnostics(startupLogger, cleanupSockets);
  let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
  let closeRuntime: (() => Promise<void>) | undefined;
  let storageFailureShutdown: (() => void) | undefined;
  try {
    const rootUri = pathToFileURL(root).href;
    const opening = performance.now();
    const storage = openSqliteStore({
      filename: path.join(dataDir, 'runtime.sqlite'),
      artifactRoot: path.join(dataDir, 'artifacts'),
      instanceId: randomUUID(),
      stallTimeoutMs: 30_000,
      autoCompact: true,
      ...(usesStartupHandoff && process.env.SATURN_HOST_PREVIEW === '1'
        ? {
            startupPreview: {
              rootUri,
              send(pages) {
                if (process.connected)
                  process.send?.({ saturnStartupPreview: pages }, undefined, undefined, () => {});
              },
            },
          }
        : {}),
      onFailure: (error) => {
        startupLogger.error({ code: error.code, message: error.message }, 'Storage recovery failed');
        process.exitCode = 1;
        storageFailureShutdown?.();
      },
    }).then((store) => ({ store, storageMs: Math.round(performance.now() - opening) }));
    // Both must settle so that a successful store open is always paired with close on failure.
    const [opened, composition] = await Promise.allSettled([storage, import('./composition.js')]);
    if (opened.status === 'rejected') throw opened.reason;
    store = opened.value.store;
    const { storageMs } = opened.value;
    if (composition.status === 'rejected') throw composition.reason;
    if ((await store.workspaceRoots()).some((uri) => !sameWorkspaceRootUri(uri, rootUri)))
      throw new RuntimeError('WORKSPACE_MISMATCH', 'database belongs to another root');
    const runtime = await composition.value.composeRuntime(store, root, args, diagnostics.destination);
    closeRuntime = runtime.close;
    const recoveryStarted = performance.now();
    await runtime.recover();
    const recoveryMs = Math.round(performance.now() - recoveryStarted);
    let latestCursor = await store.head();
    const unsubscribeCursor = store.subscribe((cursor) => {
      latestCursor = cursor;
    });
    const { version: hostVersion } = createRequire(import.meta.url)('../package.json') as { version: string };
    const launch = {
      ...(args.configFile ? { configPathKey: workspaceHashKey(path.resolve(args.configFile)) } : {}),
      allowUnsafeSandboxFallback: Boolean(args.allowUnsafeSandboxFallback),
    };
    const statusSnapshot = () =>
      ({
        hostVersion,
        hostPid: process.pid,
        activeWork: runtime.hasActiveWork,
        epoch: store!.epoch,
        cursor: latestCursor,
        ...runtime.status,
        launch,
      }) satisfies HostStatusSnapshot;
    const [
      { ReplyWriter, receiveCommands, commandFailure },
      { createCommandDispatch },
      { decodeCommand, decodeGatewayCommand },
    ] = await Promise.all([
      import('./ipc.js'),
      import('./command-dispatch.js'),
      import('@saturn-universe/protocol'),
    ]);
    const sockets = new Set<import('node:net').Socket>();
    const commands = createCommandDispatch({
      epoch: store.epoch,
      async execute(request, signal) {
        await authorizeMemberScope(store!, request);
        const result = await runtime.handle(request, signal);
        const { command } = request;
        if (
          command.type === 'run.submit' &&
          command.autoTitle &&
          !request.actor &&
          !request.memberScope &&
          !request.webProvider
        ) {
          const sessionId = command.input.sessionId;
          const expectedTitle = command.autoTitle;
          const { runId } = result as { runId: string };
          watchFirstReply(store!, sessionId, runId, expectedTitle, async () => {
            const reply = await commands.submit(
              {
                ...request,
                requestId: randomUUID(),
                command: {
                  type: 'session.btw',
                  sessionId,
                  question:
                    'Generate a conversation title in the user’s language. Return just one short title under 50 characters. Omit quotes, formatting, identifiers and secrets.',
                },
              },
              AbortSignal.timeout(30000),
            );
            return reply.ok ? (reply.result as { answer: string }).answer : '';
          });
        }
        return result;
      },
      async status() {
        if (store!.failure) throw store!.failure;
        await runtime.refreshProviders();
        return statusSnapshot();
      },
      prepareIdleShutdown: runtime.prepareIdleShutdown,
      shutdown: requestShutdown,
    });
    const writers = new Map<import('node:net').Socket, HostReplyWriter>();
    let closing = false;
    let accepting = false;
    const servers: ReturnType<typeof createServer>[] = [];
    function stopListening() {
      for (const server of servers) {
        // Closing a Unix listener can unlink its pathname. An owner that just
        // acquired the lock may already have bound that pathname again.
        if (process.platform === 'win32' || ownership.isHeld()) server.close();
        else server.unref();
      }
    }
    async function listen(address: string, gateway: boolean) {
      const server = createServer((socket) => {
        socket.on('error', () => {});
        if (closing) {
          socket.end();
          return;
        }
        if (!accepting) {
          // The Windows ACL helper opens a handle during startup. No command is accepted yet.
          socket.setTimeout(5000, () => socket.destroy());
          socket.resume();
          return;
        }
        sockets.add(socket);
        const writer = new ReplyWriter(socket);
        writers.set(socket, writer);
        socket.on('close', () => {
          sockets.delete(socket);
          writers.delete(socket);
        });
        let subscribed = false;
        receiveCommands(
          socket,
          writer,
          async (request, signal) => {
            const command = request.command;
            if (gateway || command.type !== 'run.progress' || !command.subscribe)
              return commands.submit(request, signal);
            if (subscribed) throw new RuntimeError('INVALID_COMMAND', 'One stream per connection');
            subscribed = true;
            let after = command.after;
            let dirty = true;
            let wake: (() => void) | undefined;
            const changed = () => {
              dirty = true;
              wake?.();
            };
            const off = store!.subscribe(changed);
            const offLive = runtime.subscribeLive((id) => {
              if (id === command.runId) changed();
            });
            signal.addEventListener('abort', changed, { once: true });
            try {
              while (!signal.aborted) {
                if (!dirty)
                  await new Promise<void>((resolve) => {
                    wake = resolve;
                  });
                wake = undefined;
                signal.throwIfAborted();
                dirty = false;
                const reply = await commands.submit({ ...request, command: { ...command, after } }, signal);
                if (!reply.ok) return reply;
                const page = reply.result as unknown as import('@saturn-universe/core').RunProgressPage;
                if (
                  !page.hasMore &&
                  ['completed', 'cancelled', 'failed', 'interrupted'].includes(page.status)
                )
                  return reply;
                if (!writer.write(reply)) break;
                after = page.cursor;
                if (page.hasMore) dirty = true;
                else await new Promise((resolve) => setTimeout(resolve, 16));
              }
              throw new RuntimeError('HOST_CLOSING', 'Stream closed');
            } finally {
              off();
              offLive();
              signal.removeEventListener('abort', changed);
            }
          },
          (requestId, error, commandType) => {
            const diagnosticId = randomUUID();
            const reply = commandFailure(requestId, error, diagnosticId);
            const { code } = reply.error;
            const fields = { requestId, epoch: store!.epoch, ...(commandType ? { commandType } : {}) };
            if (code === 'INTERNAL') {
              reportDiagnostic(runtime.logger, error, diagnosticId, code, fields, 'Host command failed');
            } else {
              runtime.logger.error({ ...fields, diagnosticId, code }, 'Host command failed');
            }
            return reply;
          },
          gateway ? decodeGatewayCommand : decodeCommand,
        );
      });
      server.on('error', (error) => {
        startupLogger.error(errorFields(error, { endpoint: address }), 'Host IPC server error');
      });
      if (process.platform !== 'win32') {
        const stale = await lstat(address).catch(() => undefined);
        if (stale) {
          if (!stale.isSocket())
            throw new RuntimeError('IPC_PATH_EXISTS', 'IPC endpoint is not a stale socket');
          await unlink(address).catch(() => {
            throw new RuntimeError('IPC_PATH_EXISTS', 'Stale IPC socket could not be removed');
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        // Bind with owner-only permissions even if the caller uses a permissive umask.
        const previous = process.platform === 'win32' ? undefined : process.umask(0o177);
        try {
          server.listen(address, () => {
            server.off('error', reject);
            servers.push(server);
            try {
              if (process.platform !== 'win32') {
                const { dev, ino } = lstatSync(address, { bigint: true });
                ownedSockets.set(address, { dev, ino });
              }
              resolve();
            } catch (error) {
              reject(error);
            }
          });
        } finally {
          if (previous !== undefined) process.umask(previous);
        }
      });
    }
    const ipcStarted = performance.now();
    try {
      await listen(endpoint, false);
      const gateway = resolveHostEndpoint(root, { gateway: true }).endpoint;
      await listen(gateway, true);
      await grantGatewayAccess(endpoint, gateway, args.gatewayIdentity, ownership.applyWindowsGrant);
      if (usesStartupHandoff) await waitForStartupPermit();
      accepting = true;
    } catch (error) {
      stopListening();
      for (const socket of sockets) socket.destroy();
      throw error;
    }
    // Composition awaits external module imports and Cordis startup before IPC opens.
    startupLogger.info(
      {
        storageMs,
        ...store.startupTimings,
        recoveryMs,
        ipcMs: Math.round(performance.now() - ipcStarted),
        hostReadyMs: Math.round(performance.now() - startup),
      },
      'Host ready',
    );
    if (usesStartupHandoff) {
      if (process.connected)
        process.send?.({ saturnHostReady: statusSnapshot() }, undefined, undefined, () => {});
    } else {
      process.stdout.write(
        JSON.stringify({
          ready: true,
          endpoint,
          epoch: store.epoch,
          status: statusSnapshot(),
        }) + '\n',
      );
    }
    function requestShutdown() {
      void shutdown().catch((error: unknown) => {
        startupLogger.error(errorFields(error, { stage: 'shutdown' }), 'Host shutdown failed');
        cleanupSockets();
        process.exit(1);
      });
    }
    storageFailureShutdown = requestShutdown;
    if (store.failure) requestShutdown();
    void ownership.lost.then(requestShutdown);
    async function shutdown() {
      if (closing) return;
      closing = true;
      let timedOut = false;
      async function stage(name: string, timeoutMs: number, operation: () => Promise<unknown>) {
        const deadline = AbortSignal.timeout(timeoutMs);
        try {
          await waitForOperation(deadline, operation);
        } catch (error) {
          timedOut ||= deadline.aborted;
          process.exitCode = 1;
          startupLogger.error(errorFields(error, { stage: name }), 'Host shutdown stage failed');
          return false;
        }
        return true;
      }
      unsubscribeCursor();
      stopListening();
      await stage('commands', 2500, () => commands.close());
      const repliesDrained = await stage('replies', 1000, () =>
        Promise.all([...writers.values()].map((writer) => writer.drain())),
      );
      for (const socket of sockets) {
        if (repliesDrained) socket.destroySoon();
        else socket.destroy();
      }
      await stage('runtime', 12_000, () => runtime.close());
      const storageClosed = await stage('storage', 1500, () => store!.close());
      cleanupSockets();
      // Keep the lease until process exit when a still-running worker could hold a transaction.
      if (storageClosed) await stage('ownership', 5000, () => ownership.release());
      if (timedOut || store!.failure) process.exit(1);
      process.off('SIGINT', requestShutdown);
      process.off('SIGTERM', requestShutdown);
      stopCrashDiagnostics();
      diagnostics.close();
    }
    process.once('SIGINT', requestShutdown);
    process.once('SIGTERM', requestShutdown);
  } catch (error) {
    try {
      try {
        await closeRuntime?.();
      } finally {
        await store?.close();
      }
    } finally {
      cleanupSockets();
      stopCrashDiagnostics();
      diagnostics.close();
      await ownership.release();
    }
    throw error;
  }
}

function errorFields(error: unknown, fields: Record<string, string>) {
  const exception = error instanceof Error ? (error as NodeJS.ErrnoException) : undefined;
  return {
    ...fields,
    code: exception?.code ?? exception?.name ?? 'ERR_UNHANDLED_REJECTION',
    stack: exception?.stack ?? new Error('Unhandled rejection with a non-Error reason').stack ?? '',
  };
}

function installCrashDiagnostics(logger: ReturnType<typeof createHostLogger>, cleanup: () => void) {
  const nodeOptions = `${process.env.NODE_OPTIONS ?? ''} ${process.execArgv.join(' ')}`;
  const mode = [...nodeOptions.matchAll(/--unhandled[-_]rejections[=\s]+(?:["'])?([\w-]+)/g)].at(-1)?.[1];
  let escalatedRejection: unknown;
  const monitor = (error: Error, origin: string) => {
    if (error !== escalatedRejection) logger.error(errorFields(error, { origin }), 'Uncaught Host exception');
    escalatedRejection = undefined;
  };
  const rejection = (reason: unknown) => {
    logger.error(errorFields(reason, { origin: 'unhandledRejection' }), 'Unhandled Host rejection');
    if (process.listenerCount('unhandledRejection') > 1) return;
    if (mode === 'warn-with-error-code') {
      process.emitWarning('Unhandled Host rejection', { code: 'ERR_UNHANDLED_REJECTION' });
      process.exitCode = 1;
    } else if (mode === undefined || mode === 'throw') {
      escalatedRejection =
        reason instanceof Error
          ? reason
          : Object.assign(new Error('Unhandled rejection with a non-Error reason'), {
              code: 'ERR_UNHANDLED_REJECTION',
            });
      throw escalatedRejection;
    }
  };
  process.on('uncaughtExceptionMonitor', monitor);
  process.on('unhandledRejection', rejection);
  process.once('exit', cleanup);
  return () => {
    process.off('uncaughtExceptionMonitor', monitor);
    process.off('unhandledRejection', rejection);
    process.off('exit', cleanup);
  };
}

main().catch((error) => {
  process.stderr.write(
    JSON.stringify({
      error: error instanceof RuntimeError ? error.code : 'HOST_START_FAILED',
      message: error instanceof RuntimeError ? error.message : 'Host failed',
      diagnosticId: randomUUID(),
    }) + '\n',
  );
  process.exitCode = 1;
});

function watchFirstReply(
  store: import('@saturn-universe/storage').SqliteStore,
  sessionId: import('@saturn-universe/core').SessionId,
  runId: string,
  expectedTitle: string,
  generate: () => Promise<string>,
) {
  let busy = false;
  let pending = false;
  const off = store.subscribe(check);
  function check() {
    pending = true;
    if (busy) return;
    busy = true;
    void (async () => {
      while (pending) {
        pending = false;
        const details = await store.sessionDetails(sessionId);
        if (details.runCount !== 1 || details.latestRun?.id !== runId || details.title !== expectedTitle) {
          off();
          return;
        }
        const status = details.latestRun.status;
        if (['failed', 'cancelled', 'interrupted'].includes(status)) {
          off();
          return;
        }
        if (status !== 'completed') continue;
        off();
        const title = (await generate())
          .trim()
          .split('\n')[0]
          ?.replace(/^["“]|["”]$/g, '')
          .trim()
          .slice(0, 80);
        if (title && !/[\p{Cc}\p{Cf}]/u.test(title))
          await store.sessionUpdate({ type: 'session.update', sessionId, expectedTitle, title });
        return;
      }
      busy = false;
    })().catch(() => off());
  }
  check();
}
