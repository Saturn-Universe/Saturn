import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as context from '@saturn-universe/context';
import { canonicalJson, compactToolSetVersion } from '@saturn-universe/core';
import type {
  CommandId,
  ContextProviderInput,
  EventPosition,
  HostCommand,
  RunConfig,
  WorkspaceId,
} from '@saturn-universe/core';
import { createCommandHandler } from '@saturn-universe/runtime';
import { openSqliteStore } from '@saturn-universe/storage';
import type { SqliteStore } from '@saturn-universe/storage';
import { dataReviewToolSet } from '@saturn-universe/tools';
import type { ProcessManager, ProcessSnapshot } from '@saturn-universe/tools';
import { composeRuntime } from '../composition.js';
import * as envProbe from '../env-probe.js';
import { parseProviderCatalog } from '../provider-catalog.js';
import * as hostContext from './host-context.js';

const { startHostContext } = hostContext;
const fixtureCatalog = parseProviderCatalog({
  version: 1,
  default_profile: 'fixture',
  profiles: {
    fixture: {
      provider_id: 'fixture',
      revision: '1',
      codec_version: 1,
      base_url: 'http://127.0.0.1:8999/v1',
      model_id: 'fixed',
      credential_ref: 'env:FIXTURE_KEY',
    },
  },
});

let root: string;
let store: SqliteStore;
let closeHost: (() => Promise<void>) | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.resolve('.tmp/cordis-host-'));
  store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
  vi.stubEnv('SATURN_HOME', path.join(root, '.saturn-home'));
  closeHost = undefined;
});

afterEach(async () => {
  try {
    await closeHost?.();
  } finally {
    await store.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

function observeSubscription() {
  const subscribe = store.subscribe.bind(store);
  const unsubscribe = vi.fn();
  const listener = vi.fn<(cursor: EventPosition) => void>();
  const registration = vi.spyOn(store, 'subscribe').mockImplementation((forward) => {
    const release = subscribe((cursor) => {
      listener(cursor);
      forward(cursor);
    });
    return () => {
      release();
      unsubscribe();
    };
  });
  return { registration, unsubscribe, listener };
}

const baseTools = { toolSetVersion: '4' } as RunConfig;

function admission() {
  return createCommandHandler({
    commit: store,
    reader: store,
    receipt: (id, digest) => store.receipt(id, digest),
    hash: (value) => createHash('sha256').update(canonicalJson(value)).digest('hex'),
    id: randomUUID,
    now: () => new Date().toISOString(),
    epoch: store.epoch,
    rootUri: pathToFileURL(root).href,
  });
}

function openWorkspace() {
  return admission().handle(randomUUID() as CommandId, {
    type: 'workspace.create',
    rootUri: pathToFileURL(root).href,
  }) as Promise<{ workspaceId: WorkspaceId; cursor: EventPosition }>;
}

async function configFile() {
  const filename = path.join(root, 'runtime.toml');
  await writeFile(filename, 'version = 1\nworkspace_tools = false\n[providers]\n');
  return filename;
}

function staticEnvironment() {
  return {
    platform: process.platform,
    arch: process.arch,
    pathSep: path.sep,
    workspaceRoot: root,
    availableReadonlyCommands: ['git'],
    missingReadonlyCommands: ['tree'],
    availableRuntimes: ['node'],
    isGitRepo: true,
  } satisfies context.HostEnvironmentInfo;
}

it('waits for required plugins and forwards committed SQLite cursors until disposal', async () => {
  const { registration, unsubscribe, listener } = observeSubscription();
  const received = vi.fn<(cursor: EventPosition) => void>();
  const cleanup = vi.fn();
  const host = await startHostContext(store, root, {
    requiredPlugins: [
      {
        name: 'commit-observer',
        inject: ['saturnStorage'],
        async apply(ctx) {
          await Promise.resolve();
          expect(ctx.saturnStorage.store).toBe(store);
          ctx.on('saturn/storage-committed', received);
          ctx.effect(() => async () => {
            await Promise.resolve();
            cleanup();
          });
        },
      },
    ],
  });
  closeHost = host.dispose;
  expect(host.ctx.saturnStorage.store).toBe(store);
  expect(registration).toHaveBeenCalledOnce();

  const { workspaceId, cursor } = await openWorkspace();
  expect(received).toHaveBeenCalledExactlyOnceWith(cursor);
  expect(cursor).toBe(await store.head());

  const disposal = host.dispose();
  expect(host.dispose()).toBe(disposal);
  await disposal;
  expect(cleanup).toHaveBeenCalledOnce();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(host.ctx.get('saturnStorage')).toBeUndefined();

  await admission().handle(randomUUID() as CommandId, {
    type: 'session.create',
    workspaceId,
    title: 'Closed',
  });
  expect(await store.head()).not.toBe(cursor);
  expect(received).toHaveBeenCalledOnce();
  expect(listener).toHaveBeenCalledOnce();
});

it('makes env-probe ready for its dependents and freezes one byte-identical environment block per session until FIFO eviction', async () => {
  const staticEnv = staticEnvironment();
  const firstSnapshot = { workspaceEntries: ['src/', '说明.md'], isGitRepo: false };
  const secondSnapshot = { workspaceEntries: ['new.ts'], isGitRepo: true, gitBranch: 'next' };
  const probe = vi.fn(async () => ({ ...staticEnv, workspaceEntries: ['initial'], gitBranch: 'initial' }));
  const collect = vi
    .fn<typeof envProbe.collectWorkspaceSnapshot>()
    .mockResolvedValue(secondSnapshot)
    .mockResolvedValueOnce(firstSnapshot);
  const dependent = vi.fn((ctx: Context) => {
    expect(ctx.saturnEnvProbe.staticEnvInfo).toEqual(staticEnv);
  });
  const host = await startHostContext(store, root, {
    envProbe: { probeHostEnvironment: probe, collectWorkspaceSnapshot: collect },
    requiredPlugins: [{ name: 'probe-consumer', inject: ['saturnEnvProbe'], apply: dependent }],
  });
  closeHost = host.dispose;
  expect(dependent).toHaveBeenCalledOnce();
  expect(probe).toHaveBeenCalledExactlyOnceWith(root);
  expect(collect).not.toHaveBeenCalled();

  const service = host.ctx.saturnEnvProbe;
  const [first, concurrent] = await Promise.all([
    service.getSessionEnvironmentContext('first'),
    service.getSessionEnvironmentContext('first'),
  ]);
  const expected = context.buildEnvironmentContext({
    ...staticEnv,
    ...firstSnapshot,
  });
  expect(Buffer.from(first).equals(Buffer.from(expected))).toBe(true);
  expect(concurrent).toBe(first);
  expect(collect).toHaveBeenCalledExactlyOnceWith(root);

  const second = await service.getSessionEnvironmentContext('second');
  expect(second).toContain('branch: next');
  expect(second).not.toBe(first);
  expect(collect).toHaveBeenCalledTimes(2);
  for (let index = 0; index < 126; index++) {
    await service.getSessionEnvironmentContext(`session-${index}`);
  }
  expect(await service.getSessionEnvironmentContext('first')).toBe(first);
  expect(collect).toHaveBeenCalledTimes(128);
  await service.getSessionEnvironmentContext('overflow');
  expect(await service.getSessionEnvironmentContext('second')).toBe(second);
  expect(collect).toHaveBeenCalledTimes(129);
  expect(await service.getSessionEnvironmentContext('first')).toBe(second);
  expect(collect).toHaveBeenCalledTimes(130);

  await host.dispose();
  expect(host.ctx.get('saturnEnvProbe')).toBeUndefined();
  await expect(service.getSessionEnvironmentContext('first')).rejects.toThrow('env-probe is disposed');
  expect(collect).toHaveBeenCalledTimes(130);
});

it('retries a failed session snapshot and discards an in-flight snapshot on disposal', async () => {
  const failure = new Error('workspace snapshot failed');
  const snapshot = { workspaceEntries: ['file.ts'], isGitRepo: false };
  let finishSnapshot!: (value: typeof snapshot) => void;
  const pending = new Promise<typeof snapshot>((resolve) => {
    finishSnapshot = resolve;
  });
  const collect = vi
    .fn(async () => snapshot)
    .mockRejectedValueOnce(failure)
    .mockReturnValueOnce(pending);
  const host = await startHostContext(store, root, {
    envProbe: { probeHostEnvironment: async () => staticEnvironment(), collectWorkspaceSnapshot: collect },
  });
  closeHost = host.dispose;
  const service = host.ctx.saturnEnvProbe;
  await expect(service.getSessionEnvironmentContext('session')).rejects.toBe(failure);
  const retry = expect(service.getSessionEnvironmentContext('session')).rejects.toThrow(
    'env-probe is disposed',
  );
  expect(collect).toHaveBeenCalledTimes(2);
  await host.dispose();
  finishSnapshot(snapshot);
  await retry;
});

it('disposes mounted effects and preserves the original error when a required plugin fails', async () => {
  const { unsubscribe } = observeSubscription();
  const cleanup = vi.fn();
  let markMounted!: () => void;
  const mounted = new Promise<void>((resolve) => {
    markMounted = resolve;
  });
  const failure = new Error('plugin startup failed');
  await expect(
    startHostContext(store, root, {
      envProbe: { probeHostEnvironment: async () => staticEnvironment() },
      requiredPlugins: [
        {
          name: 'mounted',
          apply(ctx) {
            ctx.effect(() => cleanup);
            markMounted();
          },
        },
        {
          name: 'broken',
          async apply() {
            await mounted;
            throw failure;
          },
        },
      ],
    }),
  ).rejects.toBe(failure);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('times out both pending injections and stalled initialization, then disposes mounted effects', async () => {
  const { unsubscribe } = observeSubscription();
  const blockedApply = vi.fn();
  const cleanup = vi.fn();
  await expect(
    startHostContext(store, root, {
      envProbe: { probeHostEnvironment: async () => new Promise(() => {}) },
      timeoutMs: 50,
      requiredPlugins: [
        { name: 'missing-dependency', inject: ['missing'], apply: blockedApply },
        {
          name: 'stalled',
          apply(ctx) {
            ctx.effect(() => cleanup);
            return new Promise<void>(() => {});
          },
        },
      ],
    }),
  ).rejects.toThrow('Host plugins timed out after 50ms: env-probe, missing-dependency, stalled');
  expect(blockedApply).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('composes, recovers and handles Host commands, then unsubscribes and deactivates tools', async () => {
  const { registration, unsubscribe, listener } = observeSubscription();
  const start = vi.spyOn(hostContext, 'startHostContext');
  const composer = vi.spyOn(context, 'createContextComposer');
  const staticEnv = staticEnvironment();
  const snapshot = { workspaceEntries: ['src/'], isGitRepo: true, gitBranch: 'main' };
  vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValueOnce(staticEnv);
  const collect = vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValueOnce(snapshot);
  const { workspaceId } = await openWorkspace();
  const runtime = await composeRuntime(store, root, { configFile: await configFile() });
  closeHost = runtime.close;
  expect(registration).toHaveBeenCalledOnce();
  await runtime.recover();
  expect(runtime.status).toMatchObject({
    configSource: 'explicit',
    workspaceTools: false,
    driverFailures: [],
  });
  const send = (command: HostCommand) =>
    runtime.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    });
  expect(await send({ type: 'workspace.query' })).toEqual([expect.objectContaining({ id: workspaceId })]);
  const created = await send({ type: 'session.create', workspaceId, title: 'Recovered' });
  expect(created).toMatchObject({
    sessionId: expect.any(String),
    cursor: await store.head(),
  });
  const { sessionId } = created as { sessionId: ContextProviderInput['sessionId'] };
  const providers = composer.mock.calls[0]![0].providerRegistry!;
  const core = providers.resolve('core', '1');
  const tools = providers.resolve('tools', '1');
  const normal = {
    sessionId,
    config: { toolSetVersion: '4', teamHint: { force: true } },
  } as ContextProviderInput;
  const review = { ...normal, config: { ...normal.config, toolSetVersion: dataReviewToolSet } };
  const reviewPrompt = (await core.collect(review)).prompt;
  expect(reviewPrompt.map(({ id }) => id)).toEqual(['runtime']);
  expect(reviewPrompt[0]?.text).toContain('Review only inline numeric datasets.');
  expect(collect).not.toHaveBeenCalled();

  const defaultPromptText = context.buildEnvironmentContext({
    ...staticEnv,
    ...snapshot,
  });
  const { availableReadonlyCommands: _avail, missingReadonlyCommands: _miss, ...withoutReadonly } = staticEnv;
  const promptText = context.buildEnvironmentContext({
    ...withoutReadonly,
    ...snapshot,
  });
  expect((await core.collect(normal)).prompt.map(({ id, authority, text }) => [id, authority, text])).toEqual(
    [
      ['runtime', 'core', context.buildCoreSystemPrompt()],
      ['execution-policy', 'core', context.buildExecutionPolicyPrompt()],
      ['environment-context', 'background', promptText],
    ],
  );
  expect((await tools.collect(normal)).prompt.map(({ id, text }) => [id, text])).toEqual([
    ['team-hint', context.buildTeamHintPrompt({ force: true })],
  ]);
  const noTools = { ...normal, config: { ...normal.config, toolSetVersion: '1' } };
  expect((await tools.collect(noTools)).prompt).toEqual([]);
  const { ctx } = await start.mock.results[0]!.value;
  const service = ctx.saturnEnvProbe;
  const registry = ctx.saturnTools.registry;
  expect((await registry.snapshot(baseTools)).definitions.length).toBeGreaterThan(0);
  expect(await service.getSessionEnvironmentContext(sessionId)).toBe(defaultPromptText);
  const sandboxPrompt = await service.getSessionEnvironmentContext(sessionId, {
    includeReadonlyCommands: false,
    sandbox: {
      backend: 'docker',
      image: 'saturn-sandbox:latest',
      containerWorkDir: '/workspace',
      network: 'none',
      fallbackActive: false,
      tmpNoexec: true,
    },
  });
  expect(sandboxPrompt).toContain('Workspace root: /workspace');
  expect(sandboxPrompt).not.toContain(`Workspace root: ${root}`);
  expect(sandboxPrompt).not.toContain('Available read-only commands:');
  expect(sandboxPrompt).toContain('Sandbox boundaries:');
  expect(collect).toHaveBeenCalledExactlyOnceWith(root);
  expect(listener).toHaveBeenCalledOnce();

  await Promise.all([runtime.close(), runtime.close()]);
  expect(ctx.get('saturnEnvProbe')).toBeUndefined();
  await expect(service.getSessionEnvironmentContext(sessionId)).rejects.toThrow('env-probe is disposed');
  expect(collect).toHaveBeenCalledOnce();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect((await registry.snapshot(baseTools)).definitions).toEqual([]);
  await admission().handle(randomUUID() as CommandId, {
    type: 'session.create',
    workspaceId,
    title: 'Closed',
  });
  expect(listener).toHaveBeenCalledOnce();
});

it('sorts the Anthropic-compatible compact tool prefix before appending discovered MCP tools', async () => {
  const baseUrl = 'http://127.0.0.1:8999/v1';
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'fixture/fixed',
    providers: {
      fixture: {
        base_url: baseUrl,
        protocol: 'anthropic',
        credential_ref: 'env:FIXTURE_KEY',
        models: {
          fixed: {
            prompt_cache_auto: { base_url: baseUrl, protocol: 'anthropic', mode: 'anthropic-messages' },
          },
        },
      },
    },
  });
  const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
  const { ctx, dispose } = await startHostContext(store, root, {
    envProbe: { probeHostEnvironment: async () => staticEnvironment() },
    tools: { config: { workspaceTools: true }, trustedConfig: true, hash },
    model: {
      catalog,
      entryProfile: undefined,
      profile: undefined,
      taskProfile: undefined,
      credential: () => 'fixture',
      hash,
    },
  });
  closeHost = dispose;
  const discovered = ['mcp_zeta', 'mcp_alpha'];
  vi.spyOn(ctx.saturnTools.registry, 'specs').mockResolvedValue(
    ['zeta', 'mcp_alpha', 'tool_search', 'alpha', 'mcp_zeta'].map((name) => ({
      canonicalName: name,
      wireName: name,
      version: '1',
      description: name,
      inputSchema: { type: 'object', properties: {} },
    })),
  );
  const { tools } = await ctx.saturnContext.resolveProvider('tools', '1').collect({
    config: {
      model: ctx.saturnModel.defaultModel!,
      toolSetVersion: compactToolSetVersion,
      pluginBindings: {
        tools: discovered.map((name) => ({
          name,
          source: { kind: 'mcp', serverId: 'fixture', remoteName: name },
        })),
      },
    },
    state: {
      surface: {
        items: [
          { message: { role: 'assistant', toolCalls: [{ id: 'search', toolName: 'tool_search' }] } },
          {
            message: {
              role: 'tool',
              result: { toolCallId: 'search', outcome: { status: 'success', data: discovered } },
            },
          },
        ],
      },
    },
  } as unknown as ContextProviderInput);
  expect(tools.map(({ wireName }) => wireName)).toEqual(['alpha', 'tool_search', 'zeta', ...discovered]);
});

it('propagates the env-probe startup error before tools start and removes the storage listener', async () => {
  const { registration, unsubscribe, listener } = observeSubscription();
  const failure = new Error('host probe failed');
  const probe = vi.spyOn(envProbe, 'probeHostEnvironment').mockRejectedValue(failure);
  const observeTools = vi.fn();

  await expect(startHostContext(store, root)).rejects.toBe(failure);
  await expect(
    composeRuntime(store, root, {
      configFile: await configFile(),
      hostPlugins: [{ name: 'observe-tools', inject: ['saturnTools'], apply: observeTools }],
    }),
  ).rejects.toBe(failure);
  expect(probe.mock.calls).toEqual([[root], [root]]);
  expect(registration).toHaveBeenCalledTimes(2);
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  expect(observeTools).not.toHaveBeenCalled();
  await openWorkspace();
  expect(listener).not.toHaveBeenCalled();
});

it('unsubscribes when a required tool plugin fails during composition', async () => {
  const { unsubscribe } = observeSubscription();
  const failure = new Error('tools could not open');
  await expect(
    composeRuntime(store, root, {
      configFile: await configFile(),
      hostPlugins: [
        {
          name: 'broken-tool',
          inject: ['saturnTools'],
          apply() {
            throw failure;
          },
        },
      ],
    }),
  ).rejects.toBe(failure);
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('unsubscribes and deactivates built-in context providers when composer construction fails', async () => {
  const { unsubscribe } = observeSubscription();
  const failure = new Error('context composer failed');
  const composer = vi.spyOn(context, 'createContextComposer').mockImplementationOnce(() => {
    throw failure;
  });
  await expect(composeRuntime(store, root, { configFile: await configFile() })).rejects.toBe(failure);
  expect(unsubscribe).toHaveBeenCalledOnce();
  const registry = composer.mock.calls[0]![0].providerRegistry!;
  expect(() => registry.list()).toThrow('core must be registered as required');
});

it.each(['startup failure', 'shutdown'])(
  'drains the full plugin tree and managed process on %s',
  async (mode) => {
    const { unsubscribe } = observeSubscription();
    const failure = new Error('required plugin failed after context startup');
    const cleanup = vi.fn();
    const stops: { id: string; stop: ReturnType<typeof vi.fn<() => void>> }[] = [];
    const createRegistry = context.createContextProviderRegistry;
    vi.spyOn(context, 'createContextProviderRegistry').mockImplementation(() => {
      const registry = createRegistry();
      const register = registry.register;
      registry.register = (provider) => {
        const stop = vi.fn(register(provider));
        stops.push({ id: provider.id, stop });
        return stop;
      };
      return registry;
    });
    const scope = { workspaceId: 'fixture', agentId: 'fixture', runId: randomUUID() };
    let captured!: Pick<Context, 'root' | 'saturnModel' | 'saturnTools' | 'saturnEnvProbe' | 'saturnContext'>;
    let manager: ProcessManager | undefined;
    let child: ProcessSnapshot | undefined;
    const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
    const startup = startHostContext(store, root, {
      envProbe: { probeHostEnvironment: async () => staticEnvironment() },
      tools: { config: { workspaceTools: true }, trustedConfig: true, hash },
      model: {
        catalog: fixtureCatalog,
        entryProfile: undefined,
        profile: undefined,
        taskProfile: undefined,
        credential: () => 'fixture',
        hash,
      },
      requiredPlugins: [
        {
          name: 'late-required-plugin',
          inject: ['saturnContext', 'saturnModel', 'saturnTools', 'saturnEnvProbe', 'saturnProcessManager'],
          async apply(ctx) {
            const { saturnModel, saturnTools, saturnEnvProbe, saturnContext } = ctx;
            captured = { root: ctx.root, saturnModel, saturnTools, saturnEnvProbe, saturnContext };
            manager = ctx.saturnProcessManager!;
            ctx.effect(() => async () => {
              await new Promise<void>((resolve) => setImmediate(resolve));
              cleanup();
            });
            const { profile } = saturnModel.providers.resolve(saturnModel.defaultModel!);
            saturnModel.registerProfile({ ...profile, revision: '2' });
            saturnContext.registerProvider({
              id: 'late-extension',
              version: '1',
              phase: 'extensions',
              priority: 0,
              required: true,
              timeoutMs: 1000,
              async collect() {
                throw new Error('This fixture never assembles a Run');
              },
            });
            child = await manager.start(
              { program: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: root },
              scope,
              'fixture',
            );
            expect(child.status).toBe('running');
            if (mode === 'startup failure') throw failure;
          },
        },
      ],
    });
    try {
      if (mode === 'startup failure') await expect(startup).rejects.toBe(failure);
      else {
        const host = await startup;
        expect(host.ctx.saturnModel.providers.listActive()).toHaveLength(2);
        const dispose = host.dispose();
        expect(host.dispose()).toBe(dispose);
        await dispose;
      }
      const { root: ctx, saturnModel, saturnTools, saturnEnvProbe, saturnContext } = captured;
      for (const name of [
        'saturnStorage',
        'saturnHooks',
        'saturnEnvProbe',
        'saturnTools',
        'saturnProcessManager',
        'saturnModel',
        'saturnContext',
      ])
        expect(ctx.get(name)).toBeUndefined();
      expect(ctx.fiber.getEffects()).toEqual([]);
      expect(stops.map(({ id }) => id).sort()).toEqual([
        'agent-tool-guidance',
        'core',
        'late-extension',
        'process-tool-guidance',
        'session',
        'tools',
        'workspace-tool-guidance',
      ]);
      for (const { stop } of stops) expect(stop).toHaveBeenCalledOnce();
      for (const role of ['main', 'worker'])
        expect(() => saturnContext.resolveProvider('team-guidance', '1', `role:${role}`)).toThrow(
          'Context provider team-guidance@1 is unavailable',
        );
      expect(saturnModel.providers.listActive()).toEqual([]);
      expect((await saturnTools.registry.snapshot(baseTools)).definitions).toEqual([]);
      await expect(saturnEnvProbe.getSessionEnvironmentContext('disposed')).rejects.toThrow(
        'env-probe is disposed',
      );
      expect(cleanup).toHaveBeenCalledOnce();
      expect(unsubscribe).toHaveBeenCalledOnce();
      await expect(manager!.read(child!.processId, scope)).resolves.toMatchObject({
        status: 'exited',
        terminationConfirmed: true,
      });
    } finally {
      if (child?.pid && (await manager!.read(child.processId, scope)).status === 'running')
        await manager!.close();
    }
  },
  20000,
);

it('memoizes resolveWorkspaceAssignment per (runId, agentSessionId) inside core.collect()', async () => {
  const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
  const resolveWorkspaceAssignment = vi.fn(
    async ({ agentSessionId }: { runId: string; agentSessionId: string }) =>
      agentSessionId === 'as-worker'
        ? ({ role: 'worker', workSubpath: 'chal-1' } as const)
        : ({ role: 'main' } as const),
  );
  const host = await startHostContext(store, root, {
    envProbe: { probeHostEnvironment: async () => staticEnvironment() },
    tools: { config: { workspaceTools: true }, trustedConfig: true, hash },
    model: {
      catalog: fixtureCatalog,
      entryProfile: undefined,
      profile: undefined,
      taskProfile: undefined,
      credential: () => 'fixture',
      hash,
    },
    pluginHostServices: { resolveWorkspaceAssignment },
  });
  closeHost = () => host.dispose();

  const core = host.ctx.saturnContext.resolveProvider('core', '1');
  expect(core.timeoutMs).toBeGreaterThanOrEqual(15_000);
  const baseInput = {
    workspaceId: 'w-1' as WorkspaceId,
    sessionId: 's-1' as import('@saturn-universe/core').SessionId,
    runId: 'r-1' as import('@saturn-universe/core').RunId,
    agentId: 'a-1' as import('@saturn-universe/core').AgentId,
    turnId: 't-1' as import('@saturn-universe/core').TurnId,
    config: baseTools,
    signal: new AbortController().signal,
    state: {} as never,
  };

  await core.collect({
    ...baseInput,
    agentSessionId: 'as-main' as import('@saturn-universe/core').AgentSessionId,
  });
  await core.collect({
    ...baseInput,
    agentSessionId: 'as-main' as import('@saturn-universe/core').AgentSessionId,
  });
  const workerFirst = await core.collect({
    ...baseInput,
    agentSessionId: 'as-worker' as import('@saturn-universe/core').AgentSessionId,
  });
  await core.collect({
    ...baseInput,
    agentSessionId: 'as-worker' as import('@saturn-universe/core').AgentSessionId,
  });

  expect(resolveWorkspaceAssignment).toHaveBeenCalledTimes(2);
  expect(workerFirst.prompt.find((s) => s.id === 'environment-context')?.text).toContain('chal-1');
});
