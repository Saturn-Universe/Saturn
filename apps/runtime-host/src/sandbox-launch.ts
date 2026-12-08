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

function checked(value: unknown, contextLabel?: string): SandboxLaunchConfig | undefined {
  if (value === undefined) return undefined;
  const parsed = contribution.safeParse(value);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new RuntimeError(
      'SANDBOX_CONFIG_INVALID',
      `Invalid plugin sandbox configuration${contextLabel ? ` (${contextLabel})` : ''}: ${details}`,
    );
  }
  const { proxyUrl, env, readonlyMounts, extraHosts } = parsed.data;
  return {
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(readonlyMounts !== undefined ? { readonlyMounts } : {}),
    ...(extraHosts !== undefined ? { extraHosts } : {}),
  };
}

export function createSandboxLaunchConfig(base: SandboxLaunchConfig, timeoutMs = 10_000) {
  type RegisteredResolver = { readonly label: string; readonly resolve: ResolveConfig };
  const active = { session: new Set<RegisteredResolver>(), run: new Set<RegisteredResolver>() };
  return {
    register(pluginId: string, version: string, provider: SandboxConfigProvider) {
      const { scope, id } = provider;
      const label = `${pluginId}:${String(id)}`;
      if (
        !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
        (scope !== 'run' && scope !== 'session') ||
        typeof provider.resolve !== 'function'
      ) {
        const reasons: string[] = [];
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) reasons.push('id must match /^[A-Za-z0-9_-]{1,64}$/');
        if (scope !== 'run' && scope !== 'session') reasons.push('scope must be "run" or "session"');
        if (typeof provider.resolve !== 'function') reasons.push('resolve must be a function');
        throw new RuntimeError(
          'SANDBOX_CONFIG_INVALID',
          `Invalid sandbox configuration provider (${label}): ${reasons.join('; ')}`,
        );
      }

      const sessions = new Map<SessionId, ReturnType<ResolveConfig>>();
      let resolve: ResolveConfig;
      if (provider.scope === 'run') {
        const run = provider.resolve.bind(provider);
        resolve = trackPluginWork(async (input: LaunchInput) =>
          checked(await waitForOperation(input.signal, () => run(input)), label),
        );
      } else {
        const session = provider.resolve.bind(provider);
        const load = trackPluginWork(async (input: { sessionId: SessionId; signal: AbortSignal }) =>
          checked(await waitForOperation(input.signal, () => session(input)), label),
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
      const entry: RegisteredResolver = { label, resolve };
      return registerPluginContribution(
        { kind: 'sandbox', id: `plugin:${encodeURIComponent(pluginId)}:${id}`, version },
        (managed) => {
          const stop = () => {
            active[scope].delete(entry);
          };
          const start = () => {
            active[scope].add(entry);
          };
          if (!managed) start();
          return { deactivate: stop, activate: start, release: () => sessions.clear() };
        },
      );
    },
    async resolve(input: LaunchInput): Promise<SandboxLaunchConfig> {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([input.signal, timeoutSignal]);
      let proxyUrl = base.proxyUrl;
      const env = { ...base.env };
      const extraHosts = { ...base.extraHosts };
      const mounts = new Map(
        (base.readonlyMounts ?? []).map((mount) => [
          normalizeReadonlyContainerPath(mount.containerPath),
          mount,
        ]),
      );
      for (const entry of [...active.session, ...active.run]) {
        let config: SandboxLaunchConfig | undefined;
        try {
          config = await entry.resolve({ ...input, signal });
        } catch (error) {
          if (timeoutSignal.aborted && !input.signal.aborted) {
            throw new RuntimeError(
              'SANDBOX_CONFIG_TIMEOUT',
              `Sandbox configuration provider ${entry.label} timed out after ${timeoutMs}ms`,
            );
          }
          throw error;
        }
        if (!config) continue;
        proxyUrl = config.proxyUrl ?? proxyUrl;
        Object.assign(env, config.env);
        Object.assign(extraHosts, config.extraHosts);
        for (const mount of config.readonlyMounts ?? []) {
          mounts.set(normalizeReadonlyContainerPath(mount.containerPath), mount);
        }
      }
      if (timeoutSignal.aborted && !input.signal.aborted) {
        throw new RuntimeError(
          'SANDBOX_CONFIG_TIMEOUT',
          `Sandbox configuration resolution timed out after ${timeoutMs}ms`,
        );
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
