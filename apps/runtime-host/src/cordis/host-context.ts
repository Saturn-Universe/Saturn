import { Context } from '@deepseek-ai/cordis';
import type { Fiber } from '@deepseek-ai/cordis';
import { RuntimeError } from '@saturn-universe/core';
import type {
  EventPosition,
  LoggerPort,
  ModeDefinition,
  RunId,
  SettledToolExecutionPage,
  ToolExecutionQuery,
} from '@saturn-universe/core';
import type { SqliteStore } from '@saturn-universe/storage';
import type { PluginSessionPaths, SaturnPluginRegistrarV1 } from '@saturn-universe/plugin-sdk';
import { createHostLogger } from '../logger.js';
import { createContextCorePlugin } from './context-core-plugin.js';
import { createEnvProbePlugin } from './env-probe-plugin.js';
import type { EnvProbeDependencies } from './env-probe-plugin.js';
import { createModelResponsesPlugin } from './model-responses-plugin.js';
import type { ModelResponsesOptions } from './model-responses-plugin.js';
import type { LoadedHostPlugin } from './plugin-loader.js';
import type { PluginContributions } from './plugin-contributions.js';
import { PluginLifecycle } from './plugin-lifecycle.js';
import type { RequiredHostPlugin } from './required-host-plugin.js';
import {
  adaptCordisPlugin,
  adaptSaturnPlugin,
  HOST_PLUGIN_STARTUP_TIMEOUT_MS,
} from './plugin-sdk-adapter.js';
import { runtimeHooksPlugin } from './runtime-hooks-plugin.js';
import { createSandboxPlugin } from './sandbox-plugin.js';
import type { SandboxPluginOptions } from './sandbox-plugin.js';
import type { SkillRegistryService } from '../skills-runtime.js';
import { createToolPlugins } from './tools/index.js';
import type { HostToolOptions } from './tools/index.js';
import { createSandboxTargetToolsPlugin } from './tools/sandbox-target-tools-plugin.js';
import { createWebSearchToolsPlugin } from './tools/web-search-tools-plugin.js';
import type { WebSearchConfig } from '../user-config.js';

type PluginHostServices = Pick<
  SaturnPluginRegistrarV1,
  | 'registerSecret'
  | 'redactValue'
  | 'resolveWorkspaceAssignment'
  | 'syncWorkspaceSubpaths'
  | 'onWorkerLifecycle'
> & {
  createBoardActionGrant?: (
    pluginId: string,
    runId: Parameters<NonNullable<SaturnPluginRegistrarV1['createBoardActionGrant']>>[0],
    isActive: () => boolean,
  ) => ReturnType<NonNullable<SaturnPluginRegistrarV1['createBoardActionGrant']>>;
  queryToolExecutions?: (runId: RunId, query: ToolExecutionQuery) => Promise<SettledToolExecutionPage>;
  wakeCoordinator?: (pluginId: string, runId: import('@saturn-universe/core').RunId) => Promise<boolean>;
  defineSandboxJob?: (
    pluginId: string,
    ...args: Parameters<NonNullable<SaturnPluginRegistrarV1['defineSandboxJob']>>
  ) => ReturnType<NonNullable<SaturnPluginRegistrarV1['defineSandboxJob']>>;
  resolveSessionPaths?: (pluginId: string, sessionId: string) => PluginSessionPaths;
  reportPluginStatus?: (
    pluginId: string,
    status: Readonly<Record<string, import('@saturn-universe/core').JsonValue>> | undefined,
  ) => void;
};

declare module '@deepseek-ai/cordis' {
  interface Context {
    saturnStorage: { readonly store: SqliteStore };
    saturnPluginHost: PluginHostServices & { readonly workspaceRoot: string; readonly logger: LoggerPort };
  }

  interface Events {
    'saturn/storage-committed'(cursor: EventPosition): void;
  }
}

const storageBridge: RequiredHostPlugin = {
  name: 'storage-bridge',
  inject: ['saturnStorage'],
  apply(ctx) {
    const { store } = ctx.saturnStorage;
    ctx.effect(() => store.subscribe((cursor) => ctx.emit('saturn/storage-committed', cursor)));
  },
};

function pluginReadiness() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ready, failed) => {
    resolve = ready;
    reject = failed;
  });
  return { promise, resolve, reject };
}

async function waitForPlugin(root: Context, fiber: Fiber, interrupted: Promise<never>) {
  const ready = pluginReadiness();
  const check = () => {
    void fiber.await().then((settled) => {
      // Pending fibers settle without activating until all injections are available.
      if (settled.committed) ready.resolve();
    }, ready.reject);
  };
  const stop = root.on('internal/status', (changed) => {
    if (changed === fiber.ctx.fiber) check();
  });
  try {
    check();
    await Promise.race([ready.promise, interrupted]);
  } finally {
    await stop();
  }
}

export function createPluginContext() {
  const root = new Context();
  let disposal: Promise<void> | undefined;
  return {
    root,
    dispose: () => (disposal ??= root.fiber.dispose()),
  };
}

export function createHostContext(store: SqliteStore) {
  const host = createPluginContext();
  host.root.provide('saturnStorage', { store });
  return host;
}

export async function startHostContext(
  store: SqliteStore,
  root: string,
  {
    envProbe,
    tools,
    model,
    activeMode,
    sandbox,
    skillService,
    webSearch,
    requiredPlugins = [],
    externalPlugins = [],
    timeoutMs = HOST_PLUGIN_STARTUP_TIMEOUT_MS,
    logger = createHostLogger([]),
    pluginHostServices,
  }: {
    envProbe?: Partial<EnvProbeDependencies>;
    tools?: HostToolOptions;
    model?: ModelResponsesOptions;
    activeMode?: ModeDefinition;
    sandbox?: SandboxPluginOptions;
    skillService?: SkillRegistryService;
    webSearch?: { config: WebSearchConfig; apiKey: string };
    requiredPlugins?: readonly RequiredHostPlugin[];
    externalPlugins?: readonly LoadedHostPlugin[];
    timeoutMs?: number;
    logger?: LoggerPort;
    pluginHostServices?: PluginHostServices;
  } = {},
) {
  const host = createHostContext(store);
  host.root.provide('saturnPluginHost', { workspaceRoot: root, logger, ...pluginHostServices });
  const effectiveMode: ModeDefinition = activeMode ?? {
    ref: 'default@1',
    displayName: 'default',
    description: 'Default host mode',
    sandbox: { backend: 'host', scope: 'none', fallbackPolicy: 'fail_closed' },
  };
  let startupDeadline: number | undefined = performance.now() + timeoutMs;
  const required = await startRequiredPlugins(
    host,
    [
      storageBridge,
      runtimeHooksPlugin,
      createEnvProbePlugin(root, envProbe),
      createSandboxPlugin(root, effectiveMode, sandbox),
      ...(tools
        ? createToolPlugins(
            root,
            skillService ? { ...tools, skillService } : tools,
            ['saturnEnvProbe', 'saturnSandbox'],
            model !== undefined,
          )
        : []),
      ...(tools && tools.config.workspaceTools ? [createSandboxTargetToolsPlugin()] : []),
      ...(tools && webSearch ? [createWebSearchToolsPlugin(webSearch.config, webSearch.apiKey)] : []),
      ...(model ? [createModelResponsesPlugin(model)] : []),
      ...(model && tools ? [createContextCorePlugin(tools.hash, activeMode, skillService)] : []),
      ...requiredPlugins,
    ],
    timeoutMs,
  );
  const lifecycle = new PluginLifecycle(store, logger, (plugin, contributions) =>
    mountExternalPlugin(
      required.ctx,
      plugin,
      contributions,
      startupDeadline === undefined ? timeoutMs : Math.max(0, Math.ceil(startupDeadline - performance.now())),
    ),
  );
  const unsubscribe = required.ctx.on('saturn/storage-committed', () => lifecycle.requestDrain());
  let disposal: Promise<void> | undefined;
  const dispose = () =>
    (disposal ??= (async () => {
      try {
        await lifecycle.close();
      } finally {
        await unsubscribe();
        await required.dispose();
      }
    })());
  try {
    const initStarted = performance.now();
    await lifecycle.replace(async () => externalPlugins);
    logger.info(
      {
        mode: effectiveMode.ref,
        count: externalPlugins.length,
        pluginInitMs: Math.round(performance.now() - initStarted),
      },
      'External plugins initialized',
    );
    return { ...required, dispose, lifecycle };
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    startupDeadline = undefined;
  }
}

async function mountExternalPlugin(
  root: Context,
  { descriptor, config }: LoadedHostPlugin,
  contributions: PluginContributions,
  timeoutMs: number,
) {
  const startup = new AbortController();
  const interrupted = new Promise<never>((_, reject) => {
    startup.signal.addEventListener('abort', () => reject(startup.signal.reason), { once: true });
  });
  void interrupted.catch(() => undefined);
  const activation = { signal: startup.signal, interrupted, contributions, ready: false };
  const timer = setTimeout(() => {
    startup.abort(
      new RuntimeError(
        'HOST_PLUGIN_STARTUP_TIMEOUT',
        `Host plugin timed out after ${timeoutMs}ms: ${descriptor.kind === 'cordis' ? 'cordis' : 'saturn'}-plugin:${descriptor.id}`,
      ),
    );
  }, timeoutMs);
  let fiber: Fiber | undefined;
  try {
    fiber =
      descriptor.kind === 'cordis'
        ? adaptCordisPlugin(descriptor, config, root, activation)
        : root.plugin(adaptSaturnPlugin(descriptor, config, contributions), startup.signal);
    await waitForPlugin(root, fiber, interrupted);
    activation.ready = true;
    const mounted = fiber;
    return () => mounted.dispose();
  } catch (error) {
    startup.abort(error);
    await contributions.dispose(false);
    await fiber?.dispose().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function startRequiredPlugins(
  host: ReturnType<typeof createPluginContext>,
  plugins: readonly RequiredHostPlugin[],
  timeoutMs = HOST_PLUGIN_STARTUP_TIMEOUT_MS,
) {
  const startup = new AbortController();
  const interrupted = new Promise<never>((_, reject) => {
    startup.signal.addEventListener('abort', () => reject(startup.signal.reason), { once: true });
  });
  void interrupted.catch(() => undefined);
  const pending = new Set(plugins.map(({ name }) => name));
  const mounted: Fiber[] = [];
  let disposal: Promise<void> | undefined;
  const dispose = () =>
    (disposal ??= (async () => {
      const errors: unknown[] = [];
      for (const fiber of mounted.reverse()) {
        try {
          await fiber.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      await host.dispose();
      if (errors.length) throw new AggregateError(errors, 'Host plugin disposal failed');
    })());
  const timer = setTimeout(() => {
    startup.abort(
      new RuntimeError(
        'HOST_PLUGIN_STARTUP_TIMEOUT',
        `Host plugins timed out after ${timeoutMs}ms: ${[...pending].join(', ')}`,
      ),
    );
  }, timeoutMs);

  try {
    await Promise.all(
      plugins.map(async (plugin) => {
        const fiber = host.root.plugin({
          name: plugin.name,
          ...(plugin.inject ? { inject: plugin.inject } : {}),
          async apply(ctx) {
            startup.signal.throwIfAborted();
            // An injected provider starts before its consumers, so its disposal runs after theirs.
            mounted.push(ctx.fiber);
            await Promise.race([plugin.apply(ctx, startup.signal), interrupted]);
          },
        });
        await waitForPlugin(host.root, fiber, interrupted);
        pending.delete(plugin.name);
      }),
    );
    return { ctx: host.root, dispose };
  } catch (error) {
    startup.abort(error);
    try {
      await dispose();
    } finally {
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
}
