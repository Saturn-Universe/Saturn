#!/usr/bin/env node
import { createRequire } from 'node:module';
import { grantGatewayAccess } from './gateway-ipc.js';
import { createServer } from 'node:net';
import { lstatSync, unlinkSync } from 'node:fs';
import { mkdir, realpath, lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { RuntimeError, sameWorkspaceRootUri, waitForOperation } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import {
  decodeCommand,
  decodeGatewayCommand,
  formatCommandErrorDetail,
  parseCommandErrorDetail,
  resolveHostEndpoint,
} from '@saturn-universe/protocol';
import type { HostStatusSnapshot, ProtocolReply } from '@saturn-universe/protocol';
import { acquireOwnership } from './ownership.js';
import { ReplyWriter, receiveCommands } from './ipc.js';
import { createCommandDispatch } from './command-dispatch.js';
import { loadHostConfiguration, parseHostArguments } from './host-configuration.js';
import { createHostLogger, openHostDiagnostics } from './logger.js';
import { resolveActiveMode } from './modes.js';
import { authorizeMemberScope } from './remote-access.js';

async function main(): Promise<void> {
  const startup = performance.now();
  const args = parseHostArguments(process.argv.slice(2));
  const root = await realpath(path.resolve(args.root));
  if (args.inspectModes) {
    const { catalog } = await loadHostConfiguration(root, args.configFile);
    const { availableModes } = resolveActiveMode(catalog, args.mode);
    process.stdout.write(
      JSON.stringify(
        availableModes.map(({ ref, displayName, description }) => ({ ref, displayName, description })),
      ) + '\n',
    );
    return;
  }
  const dataDir = path.join(root, '.saturn');
  await mkdir(dataDir, { recursive: true });
  const { key, endpoint } = resolveHostEndpoint(root);
  const ownership = await acquireOwnership(key, dataDir);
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
  try {
    const opening = performance.now();
    const storage = openSqliteStore({
      filename: path.join(dataDir, 'runtime.sqlite'),
      artifactRoot: path.join(dataDir, 'artifacts'),
      instanceId: randomUUID(),
      stallTimeoutMs: 30_000,
    }).then((store) => ({ store, storageMs: Math.round(performance.now() - opening) }));
    // Both must settle so that a successful store open is always paired with close on failure.
    const [opened, composition] = await Promise.allSettled([storage, import('./composition.js')]);
    if (opened.status === 'rejected') throw opened.reason;
    store = opened.value.store;
    const { storageMs } = opened.value;
    if (composition.status === 'rejected') throw composition.reason;
    const rootUri = pathToFileURL(root).href;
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
    const statusSnapshot = () =>
      ({
        hostVersion,
        epoch: store!.epoch,
        cursor: latestCursor,
        ...runtime.status,
      }) satisfies HostStatusSnapshot;
    const sockets = new Set<import('node:net').Socket>();
    const commands = createCommandDispatch({
      async execute(request, signal) {
        await authorizeMemberScope(store!, request);
        return runtime.handle(request, signal);
      },
      status() {
        if (store!.failure) throw store!.failure;
        return statusSnapshot();
      },
      shutdown: requestShutdown,
    });
    const writers = new Map<import('node:net').Socket, ReplyWriter>();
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
        receiveCommands(
          socket,
          writer,
          commands.submit,
          (requestId, error) => {
            const diagnosticId = randomUUID();
            const reply = failure(requestId, error, diagnosticId);
            startupLogger.error(
              { requestId, diagnosticId, code: reply.error.code, epoch: store!.epoch },
              'Host command failed',
            );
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
      await grantGatewayAccess(endpoint, gateway, args.gatewayIdentity);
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
    process.stdout.write(
      JSON.stringify({
        ready: true,
        endpoint,
        epoch: store.epoch,
        status: statusSnapshot(),
      }) + '\n',
    );
    function requestShutdown() {
      void shutdown().catch((error: unknown) => {
        startupLogger.error(errorFields(error, { stage: 'shutdown' }), 'Host shutdown failed');
        cleanupSockets();
        process.exit(1);
      });
    }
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
        }
        return !deadline.aborted;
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
      await stage('runtime', 3000, () => runtime.close());
      const storageClosed = await stage('storage', 1500, () => store!.close());
      cleanupSockets();
      // Keep the lease until process exit when a still-running worker could hold a transaction.
      if (storageClosed) await stage('ownership', 5000, () => ownership.release());
      if (timedOut) process.exit(1);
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
function failure(
  requestId: string,
  error: unknown,
  diagnosticId: string,
): Extract<ProtocolReply, { ok: false }> {
  const runtimeError = error instanceof RuntimeError ? error : undefined;
  const code = runtimeError?.code ?? 'INTERNAL';
  const detail = runtimeError && parseCommandErrorDetail(code, runtimeError.message);
  return {
    requestId,
    ok: false,
    error: {
      code,
      message:
        (detail ? formatCommandErrorDetail(detail) : 'Command failed') +
        ' [diagnosticId: ' +
        diagnosticId +
        ']',
      retryable: ['VERSION_CONFLICT', 'STORAGE_BUSY', 'HOST_BUSY', 'SESSION_BUSY'].includes(code),
    },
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
