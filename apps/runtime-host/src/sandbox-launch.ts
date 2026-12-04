import { RuntimeError, waitForOperation } from '@saturn-universe/core';
import type { RunId, SandboxLaunchConfig, SessionId } from '@saturn-universe/core';
import type { SandboxConfigProvider } from '@saturn-universe/plugin-sdk';
import { normalizeReadonlyContainerPath } from '@saturn-universe/tools';
import { z } from 'zod';
import { registerPluginContribution, trackPluginWork } from './cordis/plugin-contributions.js';

const contribution = z.strictObject({
  proxyUrl: z
    .url({ protocol: /^https?$/ })
    .max(1024)
    .optional(),
  env: z.record(z.string(), z.string()).optional(),
  readonlyMounts: z
    .array(z.strictObject({ hostPath: z.string(), containerPath: z.string() }))
    .max(32)
    .optional(),
  extraHosts: z.record(z.string(), z.string()).optional(),
});

type LaunchInput = { readonly runId: RunId; readonly sessionId?: SessionId; readonly signal: AbortSignal };
type ResolveConfig = (input: LaunchInput) => Promise<SandboxLaunchConfig | undefined>;

function checked(value: unknown): SandboxLaunchConfig | undefined {
  if (value === undefined) return undefined;
  const parsed = contribution.safeParse(value);
  if (!parsed.success)
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid plugin sandbox configuration');
  const { proxyUrl, env, readonlyMounts, extraHosts } = parsed.data;
  return {
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(readonlyMounts !== undefined ? { readonlyMounts } : {}),
    ...(extraHosts !== undefined ? { extraHosts } : {}),
  };
}

export function createSandboxLaunchConfig(base: SandboxLaunchConfig) {
  const active = { session: new Set<ResolveConfig>(), run: new Set<ResolveConfig>() };
  return {
    register(pluginId: string, version: string, provider: SandboxConfigProvider) {
      const { scope, id } = provider;
      if (
        !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
        (scope !== 'run' && scope !== 'session') ||
        typeof provider.resolve !== 'function'
      )
        throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid sandbox configuration provider');

      const sessions = new Map<SessionId, ReturnType<ResolveConfig>>();
      let resolve: ResolveConfig;
      if (provider.scope === 'run') {
        const run = provider.resolve.bind(provider);
        resolve = trackPluginWork(async (input: LaunchInput) =>
          checked(await waitForOperation(input.signal, () => run(input))),
        );
      } else {
        const session = provider.resolve.bind(provider);
        const load = trackPluginWork(async (input: { sessionId: SessionId; signal: AbortSignal }) =>
          checked(await waitForOperation(input.signal, () => session(input))),
        );
        resolve = async ({ sessionId, signal }) => {
          if (!sessionId) return;
          const pending = sessions.get(sessionId);
          if (pending) return waitForOperation(signal, () => pending);
          const value = load({ sessionId, signal }).catch((error: unknown) => {
            sessions.delete(sessionId);
            throw error;
          });
          sessions.set(sessionId, value);
          return value;
        };
      }
      return registerPluginContribution(
        { kind: 'sandbox', id: `plugin:${encodeURIComponent(pluginId)}:${id}`, version },
        (managed) => {
          const stop = () => {
            active[scope].delete(resolve);
          };
          const start = () => {
            active[scope].add(resolve);
          };
          if (!managed) start();
          return { deactivate: stop, activate: start, release: () => sessions.clear() };
        },
      );
    },
    async resolve(input: LaunchInput): Promise<SandboxLaunchConfig> {
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]);
      let proxyUrl = base.proxyUrl;
      const env = { ...base.env };
      const extraHosts = { ...base.extraHosts };
      const mounts = new Map(
        (base.readonlyMounts ?? []).map((mount) => [
          normalizeReadonlyContainerPath(mount.containerPath),
          mount,
        ]),
      );
      for (const resolve of [...active.session, ...active.run]) {
        const config = await resolve({ ...input, signal });
        if (!config) continue;
        proxyUrl = config.proxyUrl ?? proxyUrl;
        Object.assign(env, config.env);
        Object.assign(extraHosts, config.extraHosts);
        for (const mount of config.readonlyMounts ?? []) {
          mounts.set(normalizeReadonlyContainerPath(mount.containerPath), mount);
        }
      }
      signal.throwIfAborted();
      return {
        ...(proxyUrl !== undefined ? { proxyUrl } : {}),
        env,
        extraHosts,
        readonlyMounts: [...mounts.values()],
      };
    },
  };
}
