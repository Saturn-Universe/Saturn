import { Context, isConstructor, symbols } from '@deepseek-ai/cordis';
import type { Disposable, Effect, Plugin } from '@deepseek-ai/cordis';
import { RuntimeError } from '@saturn-universe/core';
import type { RunId, RuntimeHooks, ToolHandler } from '@saturn-universe/core';
import { validatePluginCompatibility } from '@saturn-universe/plugin-sdk';
import type {
  PluginCompatibilityInput,
  SaturnCordisPluginV1,
  SaturnPluginRegistrarV1,
  SaturnPluginV1,
} from '@saturn-universe/plugin-sdk';
import { contributionScopeKey, globalScope, validateContributionScope } from './scoped-layers.js';
import type { PluginContributions } from './plugin-contributions.js';
import { createPluginRunScope } from './plugin-run-scope.js';
import { createIsolatedTool } from '../isolated-tool.js';
import { createArtifactExchange } from '../artifact-exchange.js';

// Allow for slow Windows PATH scans within the CLI's 15-second Host readiness budget.
export const HOST_PLUGIN_STARTUP_TIMEOUT_MS = 12_000;

type Cleanup = () => void | Promise<void>;
type PluginStartup = {
  signal: AbortSignal;
  interrupted: Promise<never>;
  readonly ready: boolean;
  contributions?: PluginContributions;
};
const reservedProviders = new Set(['core', 'tools', 'session']);
const hookNames = [
  'beforeModelRequest',
  'evaluateToolPermission',
  'formatToolResult',
  'guardCompletion',
] as const;

function requireCompatibility(plugin: PluginCompatibilityInput): void {
  const result = validatePluginCompatibility(plugin);
  if (!result.ok) throw new RuntimeError(result.error.code, result.error.message);
}

export function adaptSaturnPlugin<Config>(
  plugin: SaturnPluginV1<Config>,
  config: Config,
  contributions?: PluginContributions,
) {
  requireCompatibility(plugin);
  const { id, version, setup } = plugin;
  if (!id.trim() || id !== id.trim() || !version.trim() || version !== version.trim())
    throw new RuntimeError('INVALID_PLUGIN_IDENTITY', 'Plugin ID and version must be nonempty and trimmed');

  return {
    name: `saturn-plugin:${id}`,
    inject: [
      'saturnPluginHost',
      'saturnTools',
      'saturnModel',
      'saturnContext',
      'saturnHooks',
      'saturnSandbox',
    ],
    async apply(ctx: Context, hostStartupSignal?: AbortSignal) {
      const standaloneStartup = new AbortController();
      const startupSignal = hostStartupSignal ?? standaloneStartup.signal;
      const { saturnPluginHost, saturnTools, saturnModel, saturnContext, saturnHooks } = ctx;
      const { workspaceRoot, logger } = saturnPluginHost;
      const runScope = createPluginRunScope();
      const cleanups: { stop: Cleanup; release?: () => void }[] = [];
      let ready = false;
      let disposal: Promise<void> | undefined;
      const isActive = () => ready && !disposal;

      function dispose(rollback: boolean): Promise<void> {
        // Cordis may dispose the fiber while apply() is unwinding from a startup timeout.
        return (disposal ??= Promise.resolve().then(async () => {
          for (const { stop, release } of cleanups.splice(0).reverse()) {
            try {
              await stop();
            } catch (error) {
              logger.error(
                {
                  pluginId: id,
                  code: 'PLUGIN_CLEANUP_FAILED',
                  error: error instanceof Error ? error.message : String(error),
                },
                'Plugin cleanup failed',
              );
            } finally {
              if (rollback) release?.();
            }
          }
        }));
      }

      // A single effect owns the stack so async cleanup finishes in reverse registration order.
      ctx.effect(() => () => dispose(!ready || startupSignal.aborted), `saturn-plugin:${id}`);
      function requireSetup(): void {
        if (ready || disposal || startupSignal.aborted)
          throw new RuntimeError('PLUGIN_REGISTRAR_CLOSED', `Plugin ${id} setup has ended`);
      }

      function track(stop: () => void, release: () => void): () => void {
        if (contributions) return stop;
        let active = true;
        const deactivate = () => {
          if (!active) return;
          active = false;
          stop();
        };
        cleanups.push({ stop: deactivate, release });
        return deactivate;
      }

      const timer = hostStartupSignal
        ? undefined
        : setTimeout(() => {
            standaloneStartup.abort(new RuntimeError('PLUGIN_SETUP_TIMEOUT', `Plugin ${id} setup timed out`));
          }, HOST_PLUGIN_STARTUP_TIMEOUT_MS);
      let abort!: () => void;
      const interrupted = new Promise<never>((_, reject) => {
        abort = () => reject(startupSignal.reason);
        startupSignal.addEventListener('abort', abort, { once: true });
      });
      try {
        startupSignal.throwIfAborted();
        const versions = await Promise.race([saturnTools.pluginToolVersions(), interrupted]);
        startupSignal.throwIfAborted();
        const registrar: SaturnPluginRegistrarV1 = {
          pluginId: id,
          pluginVersion: version,
          workspaceRoot,
          logger: Object.freeze({
            info: logger.info.bind(logger),
            error: logger.error.bind(logger),
          }),
          registerTool(definition, handler, { scope = globalScope, ...options } = {}) {
            requireSetup();
            const cloned = structuredClone(definition);
            const snapshot = {
              ...cloned,
              version: cloned.version ?? '1.0.0',
              source: cloned.source ?? { kind: 'plugin' as const, sourceId: id },
              supportsIdempotencyKey: cloned.supportsIdempotencyKey ?? false,
              supportsReconcile: cloned.supportsReconcile ?? Boolean(handler.reconcile),
            };
            if (snapshot.source.kind !== 'plugin' || snapshot.source.sourceId !== id)
              throw new RuntimeError('INVALID_PLUGIN_TOOL_SOURCE', `Tool source must be plugin ${id}`);
            const validated = validateContributionScope(scope);
            const scopedHandler: ToolHandler = {
              ...(handler.resolveResources && { resolveResources: handler.resolveResources.bind(handler) }),
              invoke: (input, context) =>
                runScope.run(context.runId, () => handler.invoke(input, context), context.signal),
              ...(handler.reconcile && {
                reconcile: (key, context, input) =>
                  runScope.run(context.runId, () => handler.reconcile!(key, context, input), context.signal),
              }),
            };
            return track(
              saturnTools.registerTool(snapshot, scopedHandler, versions, { ...options, scope: validated }),
              () => {
                saturnTools.registry.release(
                  snapshot.name,
                  snapshot.version,
                  contributionScopeKey(validated),
                );
              },
            );
          },
          registerModelProfile(profile) {
            requireSetup();
            const snapshot = structuredClone(profile);
            const ref = `${snapshot.id}@${snapshot.revision}`;
            return track(saturnModel.registerProfile(snapshot), () => saturnModel.releaseProfile(ref));
          },
          registerContextProvider(provider, { scope = globalScope } = {}) {
            requireSetup();
            const { id, version, phase, priority, required, timeoutMs, collect } = provider;
            if (reservedProviders.has(id))
              throw new RuntimeError('RESERVED_CONTEXT_PROVIDER', `Context provider ${id} is reserved`);
            const validated = validateContributionScope(scope);
            return track(
              saturnContext.registerProvider(
                {
                  id,
                  version,
                  phase,
                  priority,
                  required,
                  timeoutMs,
                  collect: (input) =>
                    runScope.run(input.runId, () => collect.call(provider, input), input.signal),
                },
                { scope: validated },
              ),
              () => {
                saturnContext.releaseProvider(id, version, contributionScopeKey(validated));
              },
            );
          },
          registerHook(hook, { scope = globalScope } = {}) {
            requireSetup();
            const { id: localId, ...callbacks } = hook;
            if (
              typeof localId !== 'string' ||
              !/^[a-zA-Z0-9_-]{1,64}$/.test(localId) ||
              !Reflect.ownKeys(callbacks).every((name) =>
                hookNames.some((allowed) => name === allowed && typeof callbacks[allowed] === 'function'),
              )
            )
              throw new RuntimeError(
                'INVALID_PLUGIN_HOOK',
                'A plugin hook requires a local ID and supported callbacks',
              );
            const validated = validateContributionScope(scope);
            const scopeKey = contributionScopeKey(validated);
            const binding = { id: `plugin:${encodeURIComponent(id)}:${localId}`, version };
            const { beforeModelRequest, evaluateToolPermission, formatToolResult, guardCompletion } =
              callbacks;
            const scoped: RuntimeHooks = {
              ...(beforeModelRequest && {
                beforeModelRequest: (request) =>
                  runScope.run(request.runId, () => beforeModelRequest(request)),
              }),
              ...(evaluateToolPermission && {
                evaluateToolPermission: (request, permission) =>
                  runScope.run(request.runId, () => evaluateToolPermission(request, permission)),
              }),
              ...(formatToolResult && {
                formatToolResult: (result, text, context) =>
                  context
                    ? runScope.run(
                        context.runId,
                        () => formatToolResult(result, text, context),
                        context.signal,
                      )
                    : formatToolResult(result, text),
              }),
              ...(guardCompletion && {
                guardCompletion: (input) =>
                  runScope.run(input.runId, () => guardCompletion(input), input.signal),
              }),
            };
            return track(saturnHooks.register(binding, scoped, { scope: validated }), () => {
              saturnHooks.release({ ...binding, ...(scopeKey === undefined ? {} : { scopeKey }) });
            });
          },
          onDispose(cleanup) {
            requireSetup();
            if (contributions) contributions.onDispose(cleanup);
            else cleanups.push({ stop: cleanup });
          },
        };
        // Keep the original enumerable registrar shape for plugins that inspect it.
        Object.defineProperty(registrar, 'defineArtifactExchange', {
          value: ((options) => {
            requireSetup();
            return createArtifactExchange(id, () => runScope.requireRun(), options.accept ?? []);
          }) satisfies NonNullable<SaturnPluginRegistrarV1['defineArtifactExchange']>,
        });
        Object.defineProperty(registrar, 'defineIsolatedTool', {
          value: ((options) => {
            requireSetup();
            const tool = createIsolatedTool(options);
            registrar.onDispose(tool.dispose);
            return tool.handler;
          }) satisfies NonNullable<SaturnPluginRegistrarV1['defineIsolatedTool']>,
        });
        for (const name of [
          'registerSecret',
          'redactValue',
          'resolveWorkspaceAssignment',
          'syncWorkspaceSubpaths',
        ] as const) {
          if (saturnPluginHost[name])
            Object.defineProperty(registrar, name, { value: saturnPluginHost[name] });
        }
        if (saturnPluginHost.defineSandboxJob) {
          const define = saturnPluginHost.defineSandboxJob;
          const jobs = new Set<string>();
          Object.defineProperty(registrar, 'defineSandboxJob', {
            value: (definition: Parameters<typeof define>[1]) => {
              requireSetup();
              if (jobs.has(definition.id))
                throw new RuntimeError('INVALID_PLUGIN_JOB', 'Duplicate sandbox job ID');
              const job = define(id, definition);
              jobs.add(definition.id);
              return job;
            },
          });
        }
        const sandbox = ctx.saturnSandbox;
        if (sandbox) {
          Object.defineProperty(registrar, 'registerRunResource', {
            value: ((provider) => {
              requireSetup();
              return track(sandbox.registerRunResource(id, version, provider), () => {});
            }) satisfies NonNullable<SaturnPluginRegistrarV1['registerRunResource']>,
          });
          Object.defineProperty(registrar, 'registerSandboxConfigProvider', {
            value: ((provider) => {
              requireSetup();
              return track(sandbox.registerConfigProvider(id, version, provider), () => {});
            }) satisfies NonNullable<SaturnPluginRegistrarV1['registerSandboxConfigProvider']>,
          });
        }
        if (saturnPluginHost.resolveSessionPaths) {
          const resolvePaths = saturnPluginHost.resolveSessionPaths;
          Object.defineProperty(registrar, 'resolveSessionPaths', {
            value: (sessionId: string) => resolvePaths(id, sessionId),
          });
        }
        if (saturnPluginHost.queryToolExecutions) {
          const queryExecutions = saturnPluginHost.queryToolExecutions;
          Object.defineProperty(registrar, 'queryToolExecutions', {
            value: (async ({ runId: requestedRunId, ...query } = {}) => {
              const runId = runScope.requireRun(requestedRunId);
              const page = await queryExecutions(runId, query);
              runScope.requireRun(runId);
              return page;
            }) satisfies NonNullable<SaturnPluginRegistrarV1['queryToolExecutions']>,
          });
        }
        if (saturnPluginHost.onWorkerLifecycle) {
          const subscribe = saturnPluginHost.onWorkerLifecycle;
          Object.defineProperty(registrar, 'onWorkerLifecycle', {
            value: (listener: Parameters<typeof subscribe>[0]) => {
              requireSetup();
              const stop = subscribe((event) => runScope.run(event.runId as RunId, () => listener(event)));
              if (contributions) contributions.onDispose(stop);
              return track(stop, () => {});
            },
          });
        }
        Object.defineProperty(registrar, 'registerCompletionGuard', {
          value: (localId: string, guard: NonNullable<RuntimeHooks['guardCompletion']>) =>
            registrar.registerHook(
              { id: localId, guardCompletion: guard },
              { scope: { kind: 'role', roles: ['main', 'planner'] } },
            ),
        });
        if (saturnPluginHost.wakeCoordinator) {
          const wake = saturnPluginHost.wakeCoordinator;
          Object.defineProperty(registrar, 'bindCoordinatorWake', {
            value: (requestedRunId?: RunId) => {
              const runId = runScope.requireRun(requestedRunId);
              return () => (isActive() ? wake(id, runId) : Promise.resolve(false));
            },
          });
        }
        if (saturnPluginHost.createBoardActionGrant) {
          const issueGrant = saturnPluginHost.createBoardActionGrant;
          Object.defineProperty(registrar, 'createBoardActionGrant', {
            value: (runId: Parameters<typeof issueGrant>[1]) => {
              if (!isActive())
                throw new RuntimeError('PLUGIN_REGISTRAR_CLOSED', `Plugin ${id} is not active`);
              return issueGrant(id, runScope.requireRun(runId), isActive);
            },
          });
        }
        if (saturnPluginHost.reportPluginStatus) {
          const report = saturnPluginHost.reportPluginStatus;
          Object.defineProperty(registrar, 'reportStatus', {
            value: (
              status: Readonly<Record<string, import('@saturn-universe/core').JsonValue>> | undefined,
            ) => report(id, status),
          });
          if (contributions) contributions.onDispose(() => report(id, undefined));
          else cleanups.push({ stop: () => report(id, undefined) });
        }
        const setupTask = Promise.resolve().then(() => {
          startupSignal.throwIfAborted();
          const apply = () => setup(Object.freeze(registrar), config);
          return contributions ? contributions.setup(apply) : apply();
        });
        await Promise.race([setupTask, interrupted]);
        startupSignal.throwIfAborted();
        ready = true;
      } catch (error) {
        await dispose(true);
        throw error;
      } finally {
        clearTimeout(timer);
        startupSignal.removeEventListener('abort', abort);
      }
    },
  } satisfies Plugin.Object<AbortSignal | undefined>;
}

export function adaptCordisPlugin<Config>(
  descriptor: SaturnCordisPluginV1<Config>,
  config: Config,
  hostCordisContext: Context,
  startup?: PluginStartup,
) {
  requireCompatibility({
    ...descriptor,
    hostCordisContextClass: hostCordisContext.root instanceof Context ? Context : undefined,
  });
  // The SDK's structural entrypoint accepts a Cordis Context only after the identity check above.
  const plugin = descriptor.plugin as Plugin<Config>;
  if (!startup) return hostCordisContext.registry.plugin(plugin, config);

  const callback = typeof plugin === 'function' ? plugin : plugin.apply;
  return hostCordisContext.registry.plugin(
    {
      name: `cordis-plugin:${descriptor.id}`,
      ...(plugin.inject ? { inject: plugin.inject } : {}),
      ...(plugin.Config ? { Config: plugin.Config } : {}),
      apply(ctx: Context, config: Config) {
        startup.signal.throwIfAborted();
        const inSetup = <T>(execute: () => T): T =>
          startup.contributions ? startup.contributions.setup(execute) : execute();
        // Cordis also waits for ctx.effect() initialization when disposing its owner.
        const contextEffect = ctx.fiber.effect.bind(ctx.fiber);
        Object.defineProperty(ctx, 'effect', {
          configurable: true,
          value: (execute: () => Effect, label?: string) =>
            contextEffect(
              () => interruptibleEffect(inSetup(execute), ctx, startup, inSetup) as Effect,
              label,
            ),
        });
        // Preserve Cordis class initialization hooks while bounding asynchronous activation.
        const apply = () => {
          if (!isConstructor(callback)) return callback(ctx, config);
          const instance = new callback(ctx, config);
          for (const hook of instance?.[symbols.initHooks] ?? []) hook();
          return instance?.[symbols.init]?.();
        };
        return interruptibleEffect(inSetup(apply), ctx, startup, inSetup);
      },
    },
    config,
  );
}

function interruptibleEffect(
  effect: Effect | void,
  ctx: Context,
  startup: PluginStartup,
  inSetup: <T>(execute: () => T) => T,
) {
  if (!effect || typeof effect === 'function') return effect;

  const cleanupLate = (cleanup: Disposable | void) => {
    if (!startup.signal.aborted || typeof cleanup !== 'function') return cleanup;
    void Promise.resolve()
      .then(cleanup)
      .catch((error) => ctx.logger.error(error));
  };
  if ('then' in effect) {
    return startup.ready
      ? effect
      : Promise.race([Promise.resolve(effect).then(cleanupLate), startup.interrupted]);
  }
  if (Symbol.iterator in effect) {
    return {
      [Symbol.iterator]() {
        const iterator = inSetup(() => effect[Symbol.iterator]());
        return { next: () => inSetup(() => iterator.next()) };
      },
    };
  }
  if (Symbol.asyncIterator in effect) {
    const iterator = inSetup(() => effect[Symbol.asyncIterator]());
    return (async function* () {
      try {
        for (;;) {
          const next = inSetup(() => iterator.next()).then(({ done, value }) => ({
            done,
            value: cleanupLate(value),
          }));
          const { done, value } = await (startup.ready ? next : Promise.race([next, startup.interrupted]));
          if (done) return value;
          yield value;
        }
      } finally {
        if (startup.signal.aborted) void iterator.return?.().catch((error) => ctx.logger.error(error));
      }
    })();
  }
  return effect;
}
