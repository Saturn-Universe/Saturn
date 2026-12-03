#!/usr/bin/env node
import { createRequire } from 'node:module';
import { grantGatewayAccess } from './gateway-ipc.js';
import { createServer } from 'node:net';
import { mkdir, realpath, lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { RuntimeError, sameWorkspaceRootUri } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { decodeCommand, decodeGatewayCommand, resolveHostEndpoint } from '@saturn-universe/protocol';
import type { HostStatusSnapshot, ProtocolReply } from '@saturn-universe/protocol';
import { acquireOwnership } from './ownership.js';
import { composeRuntime } from './composition.js';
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
  let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
  let closeRuntime: (() => Promise<void>) | undefined;
  try {
    const opening = performance.now();
    store = await openSqliteStore({
      filename: path.join(dataDir, 'runtime.sqlite'),
      artifactRoot: path.join(dataDir, 'artifacts'),
      instanceId: randomUUID(),
    });
    const storageMs = Math.round(performance.now() - opening);
    const rootUri = pathToFileURL(root).href;
    if ((await store.workspaceRoots()).some((uri) => !sameWorkspaceRootUri(uri, rootUri)))
      throw new RuntimeError('WORKSPACE_MISMATCH', 'database belongs to another root');
    const runtime = await composeRuntime(store, root, args, diagnostics.destination);
    closeRuntime = runtime.close;
    await runtime.recover();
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
      status: statusSnapshot,
      shutdown,
    });
    const writers = new Map<import('node:net').Socket, ReplyWriter>();
    let closing = false;
    let accepting = false;
    const servers: ReturnType<typeof createServer>[] = [];
    async function listen(address: string, gateway: boolean) {
      const server = createServer((socket) => {
        if (!accepting) {
          // The Windows ACL helper opens a handle during startup. No command is accepted yet.
          socket.on('error', () => {});
          socket.setTimeout(5000, () => socket.destroy());
          socket.resume();
          return;
        }
        if (closing) {
          socket.end();
          return;
        }
        sockets.add(socket);
        const writer = new ReplyWriter(socket);
        writers.set(socket, writer);
        socket.on('error', () => {});
        socket.on('close', () => {
          sockets.delete(socket);
          writers.delete(socket);
        });
        receiveCommands(
          socket,
          writer,
          commands.submit,
          failure,
          gateway ? decodeGatewayCommand : decodeCommand,
        );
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
          server.listen(address, () => resolve());
        } finally {
          if (previous !== undefined) process.umask(previous);
        }
      });
      servers.push(server);
      await grantGatewayAccess(address, gateway ? args.gatewayIdentity : undefined);
    }
    try {
      await listen(endpoint, false);
      await listen(resolveHostEndpoint(root, { gateway: true }).endpoint, true);
      accepting = true;
    } catch (error) {
      for (const server of servers) server.close();
      for (const socket of sockets) socket.destroy();
      throw error;
    }
    // Composition awaits external module imports and Cordis startup before IPC opens.
    startupLogger.info(
      { storageMs, ...store.startupTimings, hostReadyMs: Math.round(performance.now() - startup) },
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
    void ownership.lost.then(() => shutdown());
    async function shutdown() {
      if (closing) return;
      closing = true;
      unsubscribeCursor();
      for (const server of servers) server.close();
      await commands.close();
      await Promise.all([...writers.values()].map((writer) => writer.drain()));
      for (const socket of sockets) socket.end();
      await runtime.close();
      await store!.close();
      diagnostics.close();
      await ownership.release();
    }
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
  } catch (error) {
    try {
      await closeRuntime?.();
    } finally {
      await store?.close();
      await ownership.release();
    }
    diagnostics.close();
    throw error;
  }
}
function failure(requestId: string, error: unknown): ProtocolReply {
  return {
    requestId,
    ok: false,
    error: {
      code: error instanceof RuntimeError ? error.code : 'INTERNAL',
      message: `Command failed [diagnosticId: ${randomUUID()}]`,
      retryable:
        error instanceof RuntimeError &&
        ['VERSION_CONFLICT', 'STORAGE_BUSY', 'HOST_BUSY', 'SESSION_BUSY'].includes(error.code),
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
