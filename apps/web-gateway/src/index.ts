import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { saturnHomeDir } from '@saturn-universe/protocol';
import { OrgStore } from './org-store.js';
import { TaskStore } from './task-store.js';
import { rotatingLog } from './log.js';
import { startGateway, type LocalProviders } from './server.js';
import type { ArtifactSource } from './artifacts.js';
export type { ArtifactSource } from './artifacts.js';
export type { LocalProviders } from './server.js';
import {
  clearGatewayState,
  gatewayAlreadyOwned,
  gatewayBindFailed,
  gatewayPaths,
  gatewayUrl,
  normalizeGatewayHost,
  publishGatewayState,
  tryGatewayLock,
} from './state.js';

export async function main(localProviders?: LocalProviders, artifacts?: ArtifactSource, assets?: URL) {
  if (process.platform !== 'win32') process.umask(0o077);
  const home = saturnHomeDir();
  const unlock = tryGatewayLock(home);
  if (!unlock) {
    process.exitCode = gatewayAlreadyOwned;
    return;
  }
  const { log: logPath } = gatewayPaths(home);
  const appendLog = rotatingLog(logPath);
  // The detached process owns its output sinks, so rotation can close the file before renaming it on Windows.
  for (const stream of [process.stdout, process.stderr]) {
    stream.write = ((
      chunk: string | Uint8Array,
      encodingOrCallback?: BufferEncoding | ((error?: Error) => void),
      callback?: (error?: Error) => void,
    ) => {
      const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
      try {
        appendLog(
          typeof chunk === 'string'
            ? Buffer.from(chunk, typeof encodingOrCallback === 'string' ? encodingOrCallback : 'utf8')
            : chunk,
        );
        if (done) queueMicrotask(done);
        return true;
      } catch (error) {
        if (done) queueMicrotask(() => done(error as Error));
        return false;
      }
    }) as typeof stream.write;
  }
  const log = (message: string) => console.log(new Date().toISOString(), message);
  let closing = false;
  let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
  const stop = () => {
    closing = true;
    if (gateway) void gateway.stop();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let org: OrgStore | undefined;
  let tasks: TaskStore | undefined;
  try {
    await clearGatewayState(home);
    const { values, positionals } = parseArgs({
      options: {
        host: { type: 'string' },
        port: { type: 'string' },
        'public-origin': { type: 'string' },
        'org-mode': { type: 'boolean' },
        workspace: { type: 'string', multiple: true },
      },
      allowPositionals: true,
    });
    const host = normalizeGatewayHost(values.host ?? '');
    const port = Number(values.port);
    const [defaultRoot] = positionals;
    if (!defaultRoot || positionals.length !== 1 || !Number.isInteger(port) || port < 0 || port > 65535)
      throw new Error('Invalid gateway startup arguments');
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    if (values['org-mode']) org = await OrgStore.open(home);
    tasks = await TaskStore.open(path.join(home, 'web-tasks.sqlite'));
    if (closing) return;
    gateway = await startGateway({
      tasks,
      host,
      port,
      ...(org ? { org } : localProviders ? { localProviders } : {}),
      ...(artifacts ? { artifacts } : {}),
      ...(assets ? { assets } : {}),
      defaultRoot,
      version,
      logPath,
      log,
      workspaceRoots: (values.workspace ?? []).map((root) =>
        path.isAbsolute(root) ? root : path.resolve(defaultRoot, root),
      ),
      ...(values['public-origin'] !== undefined ? { publicOrigin: values['public-origin'] } : {}),
    });
    if (!closing) {
      await publishGatewayState(home, gateway.state);
      log('Web gateway listening on ' + gatewayUrl(gateway.state).origin);
    }
    if (closing) await gateway.stop();
    await gateway.stopped;
    log('Web gateway stopped');
  } catch (error) {
    console.error(new Date().toISOString(), 'Web gateway failed', error);
    process.exitCode = ['EADDRINUSE', 'EADDRNOTAVAIL', 'EACCES', 'ENOTFOUND'].includes(
      (error as NodeJS.ErrnoException).code ?? '',
    )
      ? gatewayBindFailed
      : 1;
    await gateway?.stop();
  } finally {
    tasks?.close();
    org?.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    try {
      await clearGatewayState(home);
    } finally {
      unlock();
    }
  }
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error('Web gateway failed', error);
    process.exitCode = 1;
  });
