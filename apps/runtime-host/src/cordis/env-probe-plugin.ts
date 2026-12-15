import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { buildEnvironmentContext } from '@saturn-universe/context';
import type { HostEnvironmentInfo } from '@saturn-universe/context';
import { validateWorkSubpath } from '@saturn-universe/core';
import { relativePathWithin } from '@saturn-universe/tools';
import { collectWorkspaceSnapshot, probeHostEnvironment } from '../env-probe.js';

export interface SessionEnvironmentContextOptions {
  readonly includeReadonlyCommands?: boolean;
  readonly sandbox?: HostEnvironmentInfo['sandbox'];
  readonly mcpServers?: HostEnvironmentInfo['mcpServers'];
  readonly workSubpath?: string;
  readonly hostWorkspaceRoot?: string;
}

interface EnvProbeService {
  readonly staticEnvInfo: Omit<HostEnvironmentInfo, 'workspaceEntries' | 'gitBranch'>;
  getSessionEnvironmentContext(
    sessionId: string,
    options?: SessionEnvironmentContextOptions,
  ): Promise<string>;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    saturnEnvProbe: EnvProbeService;
  }
}

export interface EnvProbeDependencies {
  probeHostEnvironment: typeof probeHostEnvironment;
  collectWorkspaceSnapshot: typeof collectWorkspaceSnapshot;
}

const maxSessionSnapshots = 128;

export function createEnvProbePlugin(
  root: string,
  {
    probeHostEnvironment: probe = probeHostEnvironment,
    collectWorkspaceSnapshot: collect = collectWorkspaceSnapshot,
  }: Partial<EnvProbeDependencies> = {},
) {
  return {
    name: 'env-probe',
    async apply(ctx: Context, startupSignal: AbortSignal) {
      const { workspaceEntries: _entries, gitBranch: _branch, ...staticEnvInfo } = await probe(root);
      startupSignal.throwIfAborted();

      // Freeze the workspace snapshot per session to preserve the prompt prefix across turns and workers.
      type WorkspaceSnapshot = Awaited<ReturnType<typeof collect>>;
      interface CachedSessionEnvironment {
        readonly snapshot: WorkspaceSnapshot;
        readonly defaultText: string;
      }
      const sessionSnapshots = new Map<string, CachedSessionEnvironment>();
      const pendingSnapshots = new Map<string, Promise<CachedSessionEnvironment>>();
      let disposed = false;
      ctx.effect(() => () => {
        disposed = true;
        sessionSnapshots.clear();
        pendingSnapshots.clear();
      });
      const renderSessionEnvironment = (
        cached: CachedSessionEnvironment,
        options?: SessionEnvironmentContextOptions,
      ): string => {
        const includeReadonlyCommands = options?.includeReadonlyCommands ?? true;
        const workSubpath = options?.workSubpath;
        const hostWorkspaceRoot = options?.hostWorkspaceRoot;
        if (
          includeReadonlyCommands &&
          !options?.sandbox &&
          !workSubpath &&
          !options?.mcpServers?.length &&
          !hostWorkspaceRoot
        ) {
          return cached.defaultText;
        }
        const { availableReadonlyCommands, missingReadonlyCommands, ...baseStaticInfo } = staticEnvInfo;
        return buildEnvironmentContext({
          ...baseStaticInfo,
          ...(includeReadonlyCommands
            ? {
                ...(availableReadonlyCommands !== undefined ? { availableReadonlyCommands } : {}),
                ...(missingReadonlyCommands !== undefined ? { missingReadonlyCommands } : {}),
              }
            : {}),
          ...cached.snapshot,
          ...(hostWorkspaceRoot && options?.sandbox?.backend !== 'native'
            ? { workspaceRoot: hostWorkspaceRoot, hostWorkspaceScoped: true }
            : {}),
          ...(workSubpath ? { workSubpath } : {}),
          ...(options?.sandbox ? { sandbox: options.sandbox } : {}),
          ...(options?.mcpServers?.length ? { mcpServers: options.mcpServers } : {}),
        });
      };
      const resolveSnapshotRoot = async (workSubpath?: string): Promise<string> => {
        if (!workSubpath) return root;
        try {
          const normalized = validateWorkSubpath(workSubpath);
          const realRoot = await realpath(root);
          const candidate = path.resolve(realRoot, ...normalized.split('/'));
          const realCandidate = await realpath(candidate);
          if (relativePathWithin(realRoot, realCandidate)) {
            return realCandidate;
          }
        } catch {
          // Fall back to workspace root if subpath is not created or outside root.
        }
        return root;
      };
      const service: EnvProbeService = {
        staticEnvInfo: Object.freeze(staticEnvInfo),
        async getSessionEnvironmentContext(sessionId, options) {
          if (disposed) throw new Error('Host env-probe is disposed');
          let normalizedSubpath: string | undefined;
          if (options?.workSubpath) {
            try {
              normalizedSubpath = validateWorkSubpath(options.workSubpath);
            } catch {
              normalizedSubpath =
                options.workSubpath.trim().replaceAll('\\', '/').replace(/\/+$/, '') || undefined;
            }
          }
          const hostWorkspaceRoot = options?.hostWorkspaceRoot;
          const cacheKey = hostWorkspaceRoot
            ? JSON.stringify([sessionId, normalizedSubpath, hostWorkspaceRoot])
            : normalizedSubpath
              ? `${sessionId}::${normalizedSubpath}`
              : sessionId;
          const renderOptions = normalizedSubpath ? { ...options, workSubpath: normalizedSubpath } : options;
          const cached = sessionSnapshots.get(cacheKey);
          if (cached !== undefined) return renderSessionEnvironment(cached, renderOptions);
          const pending = pendingSnapshots.get(cacheKey);
          if (pending) return renderSessionEnvironment(await pending, renderOptions);

          const snapshotPromise = hostWorkspaceRoot
            ? collect(hostWorkspaceRoot)
            : normalizedSubpath
              ? resolveSnapshotRoot(normalizedSubpath).then((snapshotRoot) => collect(snapshotRoot))
              : collect(root);
          const entryPromise = snapshotPromise
            .then((snapshot) => {
              if (disposed) throw new Error('Host env-probe is disposed');
              const entry: CachedSessionEnvironment = {
                snapshot,
                defaultText: buildEnvironmentContext({
                  ...staticEnvInfo,
                  ...snapshot,
                  ...(normalizedSubpath ? { workSubpath: normalizedSubpath } : {}),
                }),
              };
              if (sessionSnapshots.size >= maxSessionSnapshots) {
                const oldest = sessionSnapshots.keys().next().value;
                if (oldest !== undefined) sessionSnapshots.delete(oldest);
              }
              sessionSnapshots.set(cacheKey, entry);
              return entry;
            })
            .finally(() => pendingSnapshots.delete(cacheKey));
          pendingSnapshots.set(cacheKey, entryPromise);
          return renderSessionEnvironment(await entryPromise, renderOptions);
        },
      };
      ctx.provide('saturnEnvProbe', service);
    },
  };
}
