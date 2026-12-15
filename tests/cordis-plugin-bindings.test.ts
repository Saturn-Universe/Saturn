import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { compactToolSetVersion, RuntimeError, slimModelRequest } from '@saturn-universe/core';
import type {
  AgentSessionId,
  CommandId,
  ContextProvider,
  EventPosition,
  HostCommand,
  ReconciliationDecision,
  RunId,
  RuntimeHooks,
  SessionId,
  ToolCallId,
  ToolContext,
  ToolDefinition,
  ToolExecution,
  ToolHandler,
  ToolPermissionRequest,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { ProviderRegistry } from '@saturn-universe/model';
import { defineSaturnPlugin } from '@saturn-universe/plugin-sdk';
import type { SaturnPluginRegistrarV1, SettledToolExecution } from '@saturn-universe/plugin-sdk';
import { createCommandHandler } from '@saturn-universe/runtime';
import * as runtime from '@saturn-universe/runtime';
import { openSqliteStore } from '@saturn-universe/storage';
import type { SqliteStore } from '@saturn-universe/storage';
import {
  createCounterTool,
  createSpawnTeamTool,
  createProcessManager,
  spawnTeamToolName,
  teamNotifyParentToolName,
  todoWriteToolName,
} from '@saturn-universe/tools';
import type { Registry } from '@saturn-universe/tools';
import type { RequiredHostPlugin } from '../apps/runtime-host/src/cordis/required-host-plugin.js';
import { hash } from './fixtures/event-fixtures.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import * as hostContext from '../apps/runtime-host/src/cordis/host-context.js';
import { adaptSaturnPlugin } from '../apps/runtime-host/src/cordis/plugin-sdk-adapter.js';
import * as envProbe from '../apps/runtime-host/src/env-probe.js';
import { resolveRunDefaults } from '../apps/runtime-host/src/provider-catalog.js';
import { createToolResultReader } from '../apps/runtime-host/src/tool-result.js';
import * as webFetch from '../apps/runtime-host/src/cordis/tools/web-fetch.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
vi.setConfig({ testTimeout: 20000 });

const counterCall = () => nativeResponse([callItem('counter', '{"delta":1}')]);
const counterVersion = createCounterTool('.', { reconcile: true }).definition;
const currentWorkspaceVersions = ['8', '9', compactToolSetVersion];
const reply = { status: 'success', content: [{ type: 'text', text: 'old version executed' }] } as const;
const oldHandler: ToolHandler = {
  async invoke() {
    return { outcome: reply, effect: 'applied' };
  },
};

function metadataHook(version: string): RuntimeHooks {
  return {
    async beforeModelRequest(request) {
      return { metadata: { ...request.responsesOptions.metadata, hookVersion: version } };
    },
  };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const scopedPluginId = 'agent-scope-fixture';
const forMain = { scope: { kind: 'role', roles: ['main'] } } as const;
const forWorker = { scope: { kind: 'role', roles: ['worker'] } } as const;
const forPlanner = { scope: { kind: 'role', roles: ['planner'] } } as const;
const forSearch = { scope: { kind: 'role', roles: ['search'] } } as const;

function scopeTool(name: string, version = '1'): ToolDefinition {
  return {
    ...counterVersion,
    name,
    version,
    description: `${name} v${version}`,
    source: { kind: 'plugin', sourceId: scopedPluginId },
    effects: 'read',
  };
}

function scopeProvider(id: string, text: string): ContextProvider {
  return {
    id,
    version: '1',
    phase: 'extensions',
    priority: 0,
    timeoutMs: 1000,
    required: true,
    async collect() {
      return {
        providerId: id,
        version: '1',
        background: [],
        tools: [],
        relevantTurnIds: [],
        prompt: [{ id, source: id, priority: 0, text, authority: 'configured_instruction', required: true }],
      };
    },
  };
}

async function mountScopedFixture(
  f: Awaited<ReturnType<typeof setup>>,
  register: (api: SaturnPluginRegistrarV1) => void,
) {
  const plugin = defineSaturnPlugin({ id: scopedPluginId, version: '1', setup: register });
  await f.services.plugin(adaptSaturnPlugin(plugin, undefined)).await();
}

const requestToolNames = (body: Record<string, unknown>) =>
  (body.tools as { name: string }[]).map(({ name }) => name);
const requestInput = (body: Record<string, unknown>) =>
  body.input as { type: string; call_id?: string; output?: string }[];

it('never sends another model request when storage rejected the in-flight response commit', async () => {
  const f = await setup(() => ({ response: nativeResponse() }));
  try {
    const append = f.store.appendJournal.bind(f.store);
    const respond = vi.spyOn(f.store, 'appendJournal').mockImplementation((request) => {
      if (request.events.some(({ type }) => type === 'model.responded'))
        return Promise.reject(new RuntimeError('STORAGE_BUSY', 'response commit queue pressure'));
      return append(request);
    });
    const { runId, turnId } = await f.submit();
    await f.status(runId, 'failed');
    expect(f.fixture.requests).toHaveLength(1);
    expect(
      respond.mock.calls.filter(([request]) => request.events.some(({ type }) => type === 'model.responded')),
    ).toHaveLength(1);
    expect(await f.store.stateReader.modelAttempts(turnId)).toEqual([
      expect.objectContaining({
        status: 'failed',
        error: expect.objectContaining({ code: 'response_not_committed', outcomeUnknown: true }),
      }),
    ]);
  } finally {
    await f.close();
  }
});

function captureTools(prepare?: (registry: Registry) => void) {
  const start = hostContext.startHostContext;
  let registry: Registry;
  vi.spyOn(hostContext, 'startHostContext').mockImplementation(async (...args) => {
    const host = await start(...args);
    registry = host.ctx.saturnTools.registry;
    prepare?.(registry);
    return host;
  });
  return () => registry;
}

async function setup(
  model: Parameters<typeof modelFixture>[0],
  {
    metadata = false,
    maxActiveDepth1,
    webTools = false,
    manualToolReview = false,
  }: { metadata?: boolean; maxActiveDepth1?: number; webTools?: boolean; manualToolReview?: boolean } = {},
) {
  const fixture = await modelFixture(model);
  const root = await mkdtemp(path.resolve('.tmp/cordis-bindings-'));
  vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
    platform: process.platform,
    arch: process.arch,
    pathSep: path.sep,
    workspaceRoot: root,
    availableReadonlyCommands: [],
    missingReadonlyCommands: [],
    availableRuntimes: [],
    isGitRepo: false,
  });
  vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValue({
    workspaceEntries: [],
    isGitRepo: false,
  });
  vi.stubEnv('SATURN_HOME', path.join(root, 'home'));
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  vi.stubEnv('SATURN_PROVIDER_API_KEY', 'test-only-key');
  if (webTools) vi.stubEnv('SATURN_TAVILY_API_KEY', 'fixture-web-search-key');
  const configFile = path.join(root, 'runtime.toml');
  const capabilities = fixture.profile.models.fixed!;
  function setProviderRevision(revision: string) {
    return writeFile(
      configFile,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          workspace_tools: true,
          ...(webTools ? { web_search: { provider: 'tavily' } } : {}),
          default_profile: 'fixture',
          ...(maxActiveDepth1 !== undefined
            ? {
                run_defaults: { mode_ref: 'async@1' },
                modes: {
                  'async@1': {
                    display_name: 'Async Team Mode',
                    sandbox: { backend: 'host', scope: 'none' },
                    team: { async_coordinator: true, max_active_depth1: maxActiveDepth1 },
                    ...(manualToolReview ? { retry: { tool_outcome_policy: 'manual_review' } } : {}),
                  },
                },
              }
            : manualToolReview
              ? { modes: { 'default@1': { retry: { tool_outcome_policy: 'manual_review' } } } }
              : {}),
          profiles: {
            fixture: {
              provider_id: 'fixture',
              revision,
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: 'fixed',
              credential_ref: 'env:SATURN_PROVIDER_API_KEY',
              capabilities: {
                ...capabilities,
                responses: { ...capabilities.responses, metadataParameter: metadata },
              },
            },
          },
          counter: { approval: 'ask', reconcile: true },
        }),
      ),
    );
  }
  let store: SqliteStore | undefined;
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
  let services: Parameters<RequiredHostPlugin['apply']>[0];
  const diagnostics: string[] = [];
  async function closeHost() {
    try {
      await host?.close();
    } finally {
      await store?.close();
    }
  }
  async function restart() {
    await closeHost();
    host = undefined;
    store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
    host = await composeRuntime(
      store,
      root,
      {
        configFile,
        hostPlugins: [
          {
            name: 'fixture-plugins',
            inject: ['saturnHooks', 'saturnTools', 'saturnContext'],
            apply(ctx) {
              services = ctx;
            },
          },
        ],
      },
      { write: (line) => diagnostics.push(line) },
    );
  }
  const send = (command: HostCommand) =>
    host!.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    });
  try {
    await setProviderRevision('1');
    await restart();
    const { workspaceId } = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    const session = async () =>
      (
        (await send({ type: 'session.create', workspaceId, title: 'Version tests' })) as {
          sessionId: SessionId;
        }
      ).sessionId;
    const sessionId = await session();
    return {
      root,
      workspaceId,
      sessionId,
      fixture,
      send,
      session,
      restart,
      setProviderRevision,
      diagnostics,
      get hooks() {
        return services.saturnHooks;
      },
      get services() {
        return services;
      },
      get store() {
        return store!;
      },
      recover: () => host!.recover(),
      submit: (id = sessionId, permissionMode?: 'full', toolSetVersion?: string) =>
        send({
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId: id,
            content: [{ type: 'text', text: 'Complete the fixture task' }],
            ...(permissionMode ? { permissionMode } : {}),
            ...(toolSetVersion ? { config: { toolSetVersion } } : {}),
          },
        }) as Promise<{ runId: RunId; turnId: TurnId }>,
      state: (runId: RunId) => store!.stateReader.run(runId),
      events: async (runId: RunId) =>
        store!.readRunPage(
          runId,
          '0' as EventPosition,
          (await store!.stateReader.run(runId)).throughPosition,
          200,
        ),
      status: (runId: RunId, status: string) =>
        expect.poll(async () => (await store!.stateReader.run(runId)).status, { timeout: 8000 }).toBe(status),
      approve: (call: ToolExecution, resume = true) =>
        send({
          type: 'tool.approval.resolve',
          resume,
          decision: {
            approvalId: call.approval!.request.approvalId,
            toolCallId: call.call.id,
            approved: true,
            decidedBy: 'test',
            decidedAt: new Date().toISOString(),
            reason: 'Approved',
          },
        }),
      async close() {
        try {
          await closeHost();
        } finally {
          await fixture.close();
        }
      },
    };
  } catch (error) {
    try {
      await closeHost();
    } finally {
      await fixture.close();
    }
    throw error;
  }
}

it('recovers managed processes, executes a yielding shell, and drains terminal cleanup before Host shutdown', async () => {
  const start = vi.spyOn(hostContext, 'startHostContext');
  const args = ['-e', 'setInterval(() => {}, 1000)'];
  const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 60' : 'exec sleep 60';
  const f = await setup((_, index) => ({
    response:
      index === 0
        ? nativeResponse([callItem('shell', JSON.stringify({ command, yield_ms: 0 }))])
        : nativeResponse(),
  }));
  const previous = createProcessManager({ directory: path.join(workspaceDataDir(f.root), 'processes') });
  const releaseCleanup = gate();
  let shutdown: Promise<void> | undefined;
  try {
    const { ctx } = await start.mock.results[0]!.value;
    const manager = ctx.saturnProcessManager!;
    const recover = vi.spyOn(manager, 'recover');
    const managerClose = vi.spyOn(manager, 'close');
    const orphan = { workspaceId: f.workspaceId, runId: randomUUID(), agentId: 'main' };
    const earlier = await previous.start({ program: process.execPath, args, cwd: f.root }, orphan, 'orphan');
    expect(earlier.status).toBe('running');
    await f.recover();
    expect(recover).toHaveBeenCalledOnce();
    await expect(manager.read(earlier.processId, orphan)).resolves.toMatchObject({
      status: 'exited',
      terminationConfirmed: true,
    });

    const stopRun = manager.stopRun.bind(manager);
    const cleaned = vi.fn();
    const runCleanup = vi.spyOn(manager, 'stopRun').mockImplementationOnce(async (runId) => {
      await releaseCleanup.promise;
      const processes = await stopRun(runId);
      cleaned(processes);
      return processes;
    });
    const { runId } = await f.submit(undefined, 'full');
    await f.status(runId, 'completed');
    await expect.poll(() => runCleanup.mock.calls).toEqual([[runId]]);
    const [running] = await manager.recover({ runId });
    expect(running?.status).toBe('running');
    const { tools } = await f.store.runDetails(runId);
    expect(tools).toContainEqual(
      expect.objectContaining({
        call: expect.objectContaining({ toolName: 'shell' }),
        result: expect.objectContaining({ outcome: expect.objectContaining({ status: 'success' }) }),
      }),
    );
    shutdown = f.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(managerClose).not.toHaveBeenCalled();
    releaseCleanup.resolve();
    await shutdown;
    expect(cleaned).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        processId: running?.processId,
        status: 'exited',
        terminationConfirmed: true,
      }),
    ]);
    expect(managerClose).toHaveBeenCalledOnce();
    expect(managerClose).toHaveBeenCalledAfter(cleaned);
    expect(ctx.get('saturnProcessManager')).toBeUndefined();
  } finally {
    releaseCleanup.resolve();
    try {
      await (shutdown ?? f.close());
    } finally {
      await previous.close();
    }
  }
});

it('rejects a new Run after tool or model deactivation while the admitted Run keeps its versions', async () => {
  const registry = captureTools();
  const firstRequest = gate();
  const release = gate();
  const f = await setup(async (_, index) => {
    if (index !== 0) return { response: nativeResponse() };
    firstRequest.resolve();
    await release.promise;
    return { response: counterCall() };
  });
  try {
    const register = ProviderRegistry.prototype.register;
    let provider: ProviderRegistry | undefined;
    vi.spyOn(ProviderRegistry.prototype, 'register').mockImplementation(function (
      this: ProviderRegistry,
      profile,
    ) {
      provider = this;
      return register.call(this, profile);
    });
    await f.restart();
    const { runId, turnId } = await f.submit();
    await firstRequest.promise;
    const nextSession = await f.session();
    registry().deactivate('counter', '1');
    await expect(f.submit(nextSession)).rejects.toMatchObject({
      code: 'PLUGIN_INACTIVE',
      message: 'Tool counter is inactive',
    });
    provider!.deactivate('fixture@1');
    await expect(f.submit(nextSession)).rejects.toMatchObject({
      code: 'PLUGIN_INACTIVE',
      message: 'Model profile fixture@1 is inactive',
    });
    release.resolve();
    await f.status(runId, 'paused');
    const [call] = await f.store.toolReader.pending(turnId);
    await f.approve(call!);
    await f.status(runId, 'completed');
    expect(await f.store.toolReader.read(call!.call.id)).toMatchObject({
      status: 'settled',
      result: { effect: 'applied' },
    });
    expect(f.fixture.requests).toHaveLength(2);
  } finally {
    release.resolve();
    await f.close();
  }
});

it('derives dynamic worker bindings, hook versions and schema order from the admitted parent', async () => {
  const plugin = {
    ...counterVersion,
    name: 'fixture_plugin',
    source: { kind: 'plugin', sourceId: 'fixture' },
  } as const;
  const registry = captureTools((r) => r.register(plugin, oldHandler, currentWorkspaceVersions));
  const first = gate();
  const release = gate();
  const f = await setup(
    async (_, index) => {
      if (index !== 0) return { response: nativeResponse() };
      first.resolve();
      await release.promise;
      return {
        response: nativeResponse([
          callItem(
            spawnTeamToolName,
            JSON.stringify({
              reason: 'Test version inheritance',
              members: [{ id: 'helper', parent: 'main', task: 'Check the work' }],
            }),
          ),
        ]),
      };
    },
    { metadata: true },
  );
  try {
    const stopOld = f.hooks.register({ id: 'fixture', version: '1' }, metadataHook('1'));
    const { runId } = await f.submit();
    await first.promise;
    const { config: parent } = await f.store.environmentReader.load(runId);
    expect(parent.pluginBindings?.hooks).toEqual([{ id: 'fixture', version: '1' }]);
    stopOld();
    stopOld();
    f.hooks.register({ id: 'fixture', version: '2' }, metadataHook('2'));
    registry().deactivate(plugin.name, plugin.version);
    registry().register(
      { ...plugin, version: '2', description: 'Replacement' },
      oldHandler,
      currentWorkspaceVersions,
    );
    registry().register({ ...plugin, name: 'extra_plugin' }, oldHandler, currentWorkspaceVersions);
    const newRun = await f.submit(await f.session());
    await f.status(newRun.runId, 'completed');
    expect((await f.store.environmentReader.load(newRun.runId)).config.pluginBindings?.hooks).toEqual([
      { id: 'fixture', version: '2' },
    ]);
    expect(f.fixture.requests[1]?.body.metadata).toEqual({ hookVersion: '2' });
    release.resolve();
    await f.status(runId, 'completed');
    const [worker] = await f.store.stateReader.ownedAgentSessions(runId);
    const { config } = await f.store.environmentReader.load(runId, worker!.id);
    expect(config.pluginBindings?.modelProvider).toEqual(parent.pluginBindings?.modelProvider);
    expect(config.pluginBindings?.contextProviders).toEqual(
      parent.pluginBindings?.contextProviders.map((binding) =>
        binding.id === 'team-guidance' ? { ...binding, scopeKey: 'role:worker' } : binding,
      ),
    );
    expect(config.pluginBindings?.hooks).toEqual(parent.pluginBindings?.hooks);
    const requested = (await f.events(runId)).filter((event) => event.type === 'model.requested');
    expect(requested.some(({ payload }) => payload.request.agentSessionId === worker!.id)).toBe(true);
    expect(
      requested.every(({ payload }) => payload.request.responsesOptions.metadata?.hookVersion === '1'),
    ).toBe(true);
    expect(
      f.fixture.requests
        .slice(2)
        .every(({ body }) => (body.metadata as Record<string, unknown>).hookVersion === '1'),
    ).toBe(true);
    const workerDefinitions = config.toolSnapshot!.definitions;
    const parentNames = parent.toolSnapshot!.definitions.map(({ name }) => name);
    expect(parentNames).not.toContain(teamNotifyParentToolName);
    expect(parentNames).toContain('saturn_config');
    expect(parentNames).toContain('saturn_inspect');
    expect(workerDefinitions.map(({ name }) => name)).not.toContain('saturn_inspect');
    const sharedTool = (name: string) =>
      name !== spawnTeamToolName &&
      name !== todoWriteToolName &&
      name !== 'saturn_inspect' &&
      name !== 'saturn_config';
    const expectedNames = parentNames.filter(sharedTool);
    expect(config.pluginBindings?.tools.map(({ name }) => name)).toEqual(expectedNames);
    expect(workerDefinitions.map(({ name }) => name)).toEqual(expectedNames);
    expect(workerDefinitions.find(({ name }) => name === plugin.name)).toEqual(plugin);
    expect(workerDefinitions.find(({ name }) => name === 'read_file')).toEqual(
      parent.toolSnapshot!.definitions.find(({ name }) => name === 'read_file'),
    );
    const tools = f.fixture.requests.map(({ body }) => body.tools as { name: string }[]);
    const workerWire = tools.find((list) => !list.some(({ name }) => name === spawnTeamToolName))!;
    expect(workerWire.map(({ name }) => name)).toEqual(tools[0]!.map(({ name }) => name).filter(sharedTool));
    const shared = tools[0]!.findIndex(({ name }) => name === 'read_file');
    expect(workerWire.slice(0, shared)).toEqual(tools[0]!.slice(0, shared));
  } finally {
    release.resolve();
    await f.close();
  }
});

it('commits the rewritten request and sends the same metadata, input and model', async () => {
  const f = await setup(() => ({ response: nativeResponse() }), { metadata: true });
  try {
    const observed = vi.fn<NonNullable<RuntimeHooks['beforeModelRequest']>>(async (request) => {
      expect((await f.events(request.runId)).some(({ type }) => type === 'model.requested')).toBe(false);
      return { metadata: { fixture: 'rewritten' } };
    });
    f.hooks.register({ id: 'requests', version: '1' }, { beforeModelRequest: observed });
    const { runId } = await f.submit();
    await f.status(runId, 'completed');
    expect(observed).toHaveBeenCalledOnce();
    const { request } = (await f.events(runId)).find((event) => event.type === 'model.requested')!.payload;
    const { body } = f.fixture.requests[0]!;
    const observedRequest = observed.mock.calls[0]![0];
    expect(body).toMatchObject({
      metadata: { fixture: 'rewritten' },
      model: request.model.modelId,
      input: observedRequest.responses.fullInput,
      max_output_tokens: request.maxOutputTokens,
    });
    expect(request).toEqual({
      ...slimModelRequest(observedRequest),
      responsesOptions: { ...observedRequest.responsesOptions, metadata: body.metadata },
    });
  } finally {
    await f.close();
  }
});

it.each([
  ['model', () => ({ model: { modelId: 'unbound' } }), 'INVALID_MODEL_REQUEST_PATCH'],
  [
    'model mutation',
    (request: Parameters<NonNullable<RuntimeHooks['beforeModelRequest']>>[0]) => {
      Object.assign(request.model, { modelId: 'unbound' });
    },
    'CONTEXT_FAILED',
  ],
  ['binding', () => ({ binding: { profileId: 'unbound' } }), 'INVALID_MODEL_REQUEST_PATCH'],
  ['budget', () => ({ budget: { reservedTotalTokens: 0 } }), 'INVALID_MODEL_REQUEST_PATCH'],
  ['metadata capability', () => ({ metadata: { unsupported: 'value' } }), 'unsupported_capability'],
] as const)('rejects a hook attempting to bypass %s checks before commit', async (_, patch, code) => {
  const f = await setup(() => ({ response: nativeResponse() }));
  try {
    f.hooks.register(
      { id: 'invalid-request', version: '1' },
      {
        beforeModelRequest: patch as NonNullable<RuntimeHooks['beforeModelRequest']>,
      },
    );
    const { runId } = await f.submit();
    await f.status(runId, 'failed');
    const events = await f.events(runId);
    expect(events.find((event) => event.type === 'run.failed')?.payload.error.code).toBe(code);
    expect(events.some(({ type }) => type === 'model.requested')).toBe(false);
    expect(f.fixture.requests).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it.each([
  ['allow then deny', 'full', 'counter', 'deny'],
  ['mode input validation', 'full', 'counter', 'invalid'],
  ['policy denial before validation', 'full', 'fixture_plugin', 'invalid'],
  ['policy denial after validation', 'full', 'counter', 'both'],
  ['allow after ask', undefined, 'counter', 'ask'],
  ['allow after deny', 'full', 'fixture_plugin', 'deny'],
  ['exception after allow', 'full', 'counter', 'error'],
] as const)('uses the strictest permission for %s', async (_, mode, name, expected) => {
  const invoke = vi.fn(oldHandler.invoke);
  captureTools((registry) => {
    registry.release('counter', '1');
    registry.register(counterVersion, { invoke }, currentWorkspaceVersions);
    registry.register(
      { ...counterVersion, name: 'fixture_plugin', source: { kind: 'plugin', sourceId: 'fixture' } },
      { invoke },
      currentWorkspaceVersions,
    );
  });
  const f = await setup((_, index) => ({
    response: index === 0 ? nativeResponse([callItem(name, '{"delta":1}')]) : nativeResponse(),
  }));
  try {
    const seen: string[] = [];
    f.hooks.register(
      { id: 'first', version: '1' },
      {
        async evaluateToolPermission(_, permission) {
          await Promise.resolve();
          seen.push(permission.decision);
          return { decision: 'allow' };
        },
      },
    );
    if (expected === 'invalid' || expected === 'both') {
      f.hooks.register(
        // Hook IDs determine evaluation order. This must run between first and second.
        { id: 'middle-validation', version: '1' },
        {
          evaluateToolPermission() {
            return { decision: 'deny', code: 'INVALID_ARGUMENTS', reason: 'Unknown registered directory' };
          },
        },
      );
    }
    if (name === 'counter' && (expected === 'deny' || expected === 'error' || expected === 'both')) {
      f.hooks.register(
        { id: 'second', version: '1' },
        {
          async evaluateToolPermission(_, permission) {
            await Promise.resolve();
            seen.push(permission.decision);
            if (expected === 'error') throw new Error('Permission hook failed');
            return { decision: 'deny', reason: 'Second hook denied the call' };
          },
        },
      );
    }
    const { runId, turnId } = await f.submit(f.sessionId, mode);
    await f.status(runId, expected === 'ask' ? 'paused' : 'completed');
    expect(invoke).not.toHaveBeenCalled();
    if (expected === 'ask') {
      expect(seen).toEqual(['ask']);
      expect((await f.store.toolReader.pending(turnId))[0]?.approval?.status).toBe('pending');
    } else {
      const outcome = (await f.events(runId)).find((event) => event.type === 'tool.call.settled')?.payload
        .message.result.outcome;
      const code = expected === 'invalid' && name === 'counter' ? 'INVALID_ARGUMENTS' : 'PERMISSION_DENIED';
      expect(outcome).toMatchObject({ status: 'denied', error: { code } });
      expect(seen).toEqual(
        name !== 'counter'
          ? ['deny']
          : expected === 'invalid'
            ? ['allow']
            : ['allow', expected === 'both' ? 'deny' : 'allow'],
      );
      if (expected === 'error') expect(f.diagnostics.join('')).toContain('TOOL_PERMISSION_HOOK_FAILED');
    }
  } finally {
    await f.close();
  }
});

it('lets registrar hooks restrict shell and fetch using validated arguments and caller identity', async () => {
  const fetchPage = vi.spyOn(webFetch, 'fetchPublicPage').mockResolvedValue('allowed fetch result');
  const mainCommand = 'echo main-approved-prefix';
  const workerCommand = 'echo requires-worker-review';
  const teamRootCommand = 'echo dynamic-team-root';
  let mainStarted = false;
  let spawned = false;
  let teamRootStarted = false;
  const f = await setup(
    (body) => {
      const input = requestInput(body);
      const output = (id: string) =>
        input.some(({ type, call_id }) => type === 'function_call_output' && call_id === id);
      const worker = Array.isArray(body.tools) && requestToolNames(body).includes('scoped_worker');
      if (worker && !output('worker-shell') && !output('worker-fetch'))
        return {
          response: nativeResponse([
            callItem('shell', JSON.stringify({ command: workerCommand }), 'worker-shell'),
            callItem('web_fetch', '{"url":"https://blocked.example/"}', 'worker-fetch'),
          ]),
        };
      if (!worker && !mainStarted) {
        mainStarted = true;
        return {
          response: nativeResponse([
            callItem('shell', JSON.stringify({ command: mainCommand }), 'main-shell'),
            callItem('web_fetch', '{"url":"https://allowed.example/"}', 'main-fetch'),
            callItem('shell', '{"timeout_ms":500}', 'invalid-shell'),
          ]),
        };
      }
      if (!worker && !spawned && output('main-shell') && !output('spawn-permission')) {
        spawned = true;
        return {
          response: nativeResponse([
            callItem(
              'spawn_team',
              JSON.stringify({
                reason: 'Check caller identity',
                members: [{ id: 'permission-worker', parent: 'main', task: 'Check permissions' }],
              }),
              'spawn-permission',
            ),
          ]),
        };
      }
      if (!worker && !teamRootStarted && JSON.stringify(input).includes('All team workers have completed')) {
        teamRootStarted = true;
        return {
          response: nativeResponse([
            callItem('shell', JSON.stringify({ command: teamRootCommand }), 'team-root-shell'),
          ]),
        };
      }
      return { response: nativeResponse() };
    },
    { webTools: true },
  );
  try {
    const requests: ToolPermissionRequest[] = [];
    await mountScopedFixture(f, (api) => {
      api.registerTool(scopeTool('scoped_worker'), oldHandler, forWorker);
      api.registerHook({
        id: 'a-try-mutation',
        evaluateToolPermission(request) {
          if (request.definition.name !== 'shell') return;
          expect(Object.isFrozen(request.arguments)).toBe(true);
          expect(Reflect.set(request.arguments as object, 'command', 'echo changed')).toBe(false);
          expect(Reflect.set(request, 'arguments', { command: 'echo replaced' })).toBe(false);
        },
      });
      api.registerHook({
        id: 'b-restrict',
        evaluateToolPermission(request) {
          if (request.definition.name !== 'shell' && request.definition.name !== 'web_fetch') return;
          requests.push(request);
          if (request.role !== 'worker') return { decision: 'allow' };
          const args = request.arguments as { command?: string; url?: string };
          if (args.command?.startsWith('echo requires-worker-'))
            return { decision: 'ask', reason: 'Review Worker command' };
          if (args.url && new URL(args.url).hostname !== 'allowed.example')
            return { decision: 'deny', reason: 'Blocked Worker URL' };
        },
      });
    });
    const { runId } = await f.submit(f.sessionId, 'full');
    await expect.poll(async () => (await f.store.pendingApprovals(runId)).length, { timeout: 8000 }).toBe(1);
    const [pending] = await f.store.pendingApprovals(runId);
    expect(pending!.approval?.request).toMatchObject({
      reason: 'Review Worker command',
      argumentsHash: hash(pending!.call.arguments),
    });
    await f.approve(pending!);
    await f.status(runId, 'completed');
    const main = (await f.store.environmentReader.load(runId)).route.agentSessionId;
    const shell = requests.filter(({ definition }) => definition.name === 'shell');
    expect(shell).toHaveLength(3);
    expect(shell[0]).toMatchObject({
      runId,
      agentSessionId: main,
      role: 'main',
      arguments: { command: mainCommand },
    });
    expect(shell[0]).not.toHaveProperty('memberId');
    expect(shell[1]).toMatchObject({
      runId,
      agentSessionId: pending!.agentSessionId,
      memberId: 'permission-worker',
      role: 'worker',
      arguments: { command: workerCommand },
      argumentsHash: pending!.approval!.request.argumentsHash,
    });
    expect(shell[2]).toMatchObject({
      runId,
      agentSessionId: main,
      memberId: 'main',
      role: 'main',
      arguments: { command: teamRootCommand },
    });
    expect(fetchPage).toHaveBeenCalledExactlyOnceWith(
      'https://allowed.example/',
      expect.any(Number),
      expect.any(AbortSignal),
      expect.any(Function),
      expect.any(Object),
    );
    const outcomes = await f.store.toolReader.readMany(requests.map(({ toolCallId }) => toolCallId));
    expect(outcomes.find(({ call }) => call.providerCallId === 'main-shell')?.result?.outcome).toMatchObject({
      status: 'success',
      content: [expect.objectContaining({ text: expect.stringContaining('main-approved-prefix') })],
    });
    expect(
      outcomes.find(({ call }) => call.providerCallId === 'worker-shell')?.result?.outcome,
    ).toMatchObject({
      status: 'success',
      content: [expect.objectContaining({ text: expect.stringContaining('requires-worker-review') })],
    });
    expect(
      outcomes.find(({ call }) => call.providerCallId === 'worker-fetch')?.result?.outcome,
    ).toMatchObject({
      status: 'denied',
      error: { code: 'PERMISSION_DENIED', message: 'Blocked Worker URL' },
    });
  } finally {
    await f.close();
  }
});

it('queries redacted settled records across Worker sessions within the current Run', async () => {
  const password = 'fixture-auth-password';
  const secret = 'fixture-host-secret';
  const largeOutput = '大'.repeat(90_000);
  const output = (delta: number) =>
    `${delta === 1 ? largeOutput : 'worker output'} ${delta} ${password} ${secret}`;
  captureTools((registry) => {
    registry.release('counter', '1');
    registry.register(
      {
        ...counterVersion,
        inputSchema: {
          type: 'object',
          properties: {
            delta: { type: 'integer' },
            auth: { type: 'object', properties: { password: { type: 'string' } } },
            labels: { type: 'array', items: { type: 'integer' } },
          },
          required: ['delta'],
          additionalProperties: false,
        },
      },
      {
        async invoke(input) {
          const { delta } = input as { delta: number };
          return {
            effect: 'none',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: output(delta) }],
              data: { token: 'fixture-result-token', value: delta },
            },
          };
        },
      },
      currentWorkspaceVersions,
    );
  });
  let spawned = false;
  const f = await setup((body) => {
    const input = requestInput(body);
    const messages = JSON.stringify(input);
    if (input.some(({ type }) => type === 'function_call_output')) return { response: nativeResponse() };
    const delta = messages.includes('TOOL RECORD ALPHA')
      ? 1
      : messages.includes('TOOL RECORD BETA')
        ? 2
        : undefined;
    if (delta !== undefined)
      return {
        response: nativeResponse([
          callItem(
            'counter',
            JSON.stringify({ delta, auth: { password }, labels: [delta] }),
            `record-worker-${delta}`,
          ),
        ]),
      };
    if (!spawned && messages.includes('Read both Worker records')) {
      spawned = true;
      return {
        response: nativeResponse([
          callItem(
            'spawn_team',
            JSON.stringify({
              reason: 'Collect independently produced tool inputs and outputs',
              members: [
                { id: 'alpha', parent: 'main', task: 'TOOL RECORD ALPHA' },
                { id: 'beta', parent: 'main', task: 'TOOL RECORD BETA' },
              ],
            }),
            'spawn-records',
          ),
        ]),
      };
    }
    return { response: nativeResponse() };
  });
  try {
    let query!: NonNullable<SaturnPluginRegistrarV1['queryToolExecutions']>;
    let otherRunId: RunId;
    const observed = new Map<string, SettledToolExecution>();
    const scoped = new Map<string, readonly SettledToolExecution[]>();
    const attemptQuery = vi.fn(async () => {
      await expect(query({ runId: otherRunId })).rejects.toMatchObject({ code: 'PLUGIN_RUN_SCOPE_REQUIRED' });
      let after: EventPosition | undefined;
      do {
        const page = await query({ limit: 1, ...(after ? { after } : {}) });
        expect(page.records).toHaveLength(1);
        after = page.nextAfter;
        for (const record of page.records.filter(({ toolName }) => toolName === 'counter')) {
          const { agentSessionId, memberId, toolCallId } = record;
          observed.set(memberId!, record);
          const bySession = await query({ agentSessionId });
          expect(bySession.records.every((item) => item.agentSessionId === agentSessionId)).toBe(true);
          scoped.set(memberId!, bySession.records);
          expect((await query({ toolCallId })).records).toEqual([record]);
        }
      } while (after);
    });
    await mountScopedFixture(f, (api) => {
      query = api.queryToolExecutions!;
      api.registerSecret!(secret);
      api.registerHook({
        id: 'a-probe-before-settlement',
        async evaluateToolPermission(request) {
          if (request.definition.name !== 'counter') return;
          expect(await query({ toolCallId: request.toolCallId })).toEqual({ records: [] });
          const { auth, labels } = request.arguments as { auth: { password: string }; labels: number[] };
          expect(Object.isFrozen(auth)).toBe(true);
          expect(Object.isFrozen(labels)).toBe(true);
          expect(Reflect.set(auth, 'password', 'mutation')).toBe(false);
          expect(Reflect.set(labels, '0', 999)).toBe(false);
        },
      });
      api.registerHook({
        id: 'b-verify-snapshot',
        evaluateToolPermission(request) {
          if (request.definition.name !== 'counter') return;
          const { auth, delta, labels } = request.arguments as {
            auth: { password: string };
            delta: number;
            labels: number[];
          };
          expect(auth.password).toBe(password);
          expect(labels).toEqual([delta]);
        },
      });
      api.onWorkerLifecycle!((event) => {
        if (event.phase === 'completed') Object.assign(event, { runId: otherRunId });
      });
      api.onWorkerLifecycle!(async (event) => {
        if (event.phase === 'completed') await attemptQuery();
      });
    });
    await expect(query()).rejects.toMatchObject({ code: 'PLUGIN_RUN_SCOPE_REQUIRED' });
    ({ runId: otherRunId } = await f.submit(await f.session(), 'full'));
    await f.status(otherRunId, 'completed');
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        permissionMode: 'full',
        content: [{ type: 'text', text: 'Read both Worker records' }],
      },
    })) as { runId: RunId };
    await f.status(runId, 'completed');
    expect(attemptQuery).toHaveBeenCalledTimes(2);
    expect([...observed.keys()].sort()).toEqual(['alpha', 'beta']);
    for (const [memberId, delta] of [
      ['alpha', 1],
      ['beta', 2],
    ] as const) {
      const record = observed.get(memberId)!;
      expect(scoped.get(memberId)).toEqual([record]);
      expect(record).toMatchObject({
        runId,
        memberId,
        role: 'worker',
        toolName: 'counter',
        status: 'settled',
        arguments: { kind: 'json', value: { delta, auth: { password: '[REDACTED]' }, labels: [delta] } },
        result: {
          toolCallId: record.toolCallId,
          outcome: {
            status: 'success',
            content: [
              {
                type: 'text',
                text: output(delta).replace(password, '[REDACTED]').replace(secret, '[REDACTED]'),
              },
            ],
            data: { token: '[REDACTED]', value: delta },
          },
        },
      });
      expect(Object.isFrozen(record)).toBe(true);
      expect(Object.isFrozen(record.arguments)).toBe(true);
    }
    const alpha = observed.get('alpha')!;
    const beta = observed.get('beta')!;
    expect(alpha.agentSessionId).not.toBe(beta.agentSessionId);
    const verifyReadToolResult = (agentSessionId: AgentSessionId) =>
      createToolResultReader(f.store.toolReader).handler.invoke(
        { tool_call_id: alpha.toolCallId, byte_offset: Buffer.byteLength(largeOutput) },
        { runId, agentSessionId, signal: new AbortController().signal } as ToolContext,
      );
    expect((await verifyReadToolResult(alpha.agentSessionId)).outcome).toMatchObject({
      status: 'success',
      content: [{ type: 'text', text: ` 1 ${password} ${secret}` }],
    });
    expect((await verifyReadToolResult(beta.agentSessionId)).outcome).toMatchObject({
      status: 'error',
      error: { code: 'NOT_FOUND' },
    });
    expect(f.diagnostics.join('')).not.toContain('PLUGIN_WORKER_LIFECYCLE_FAILED');
  } finally {
    await f.close();
  }
});

it.each([false, true])(
  'keeps raw tool facts across replay with a formatter enabled = %s',
  async (withFormatter) => {
    const observation = { effect: 'applied', evidenceRef: 'fixture-evidence', outcome: reply } as const;
    captureTools((registry) => {
      registry.release('counter', '1');
      registry.register(counterVersion, { invoke: async () => observation }, currentWorkspaceVersions);
    });
    const f = await setup((_, index) => ({ response: index === 0 ? counterCall() : nativeResponse() }));
    try {
      if (withFormatter)
        f.hooks.register(
          { id: 'summary', version: '1' },
          {
            async formatToolResult(result, text) {
              expect(text).toBe('old version executed');
              expect(result).toMatchObject(observation);
              Object.assign(result, { effect: 'unknown', evidenceRef: 'changed' });
              Object.assign(result.outcome, { status: 'error' });
              return 'fixture model summary';
            },
          },
        );
      const { runId, turnId } = await f.submit();
      await f.status(runId, 'paused');
      const [call] = await f.store.toolReader.pending(turnId);
      await f.approve(call!);
      await f.status(runId, 'completed');
      const events = await f.events(runId);
      const settled = events.find((event) => event.type === 'tool.call.settled')!;
      const expectedResult = { ...observation, toolCallId: call!.call.id };
      expect(settled.payload.message.result).toEqual(expectedResult);
      expect(events.find((event) => event.type === 'tool.call.completed')?.payload.result).toEqual(
        expectedResult,
      );
      expect((await f.store.toolReader.read(call!.call.id)).result).toEqual(expectedResult);
      const requests = events.filter((event) => event.type === 'model.requested');
      expect(requests).toHaveLength(2);
      const second = requests[1]!.payload.request;
      const presented = {
        status: 'success',
        content: [{ type: 'text', text: withFormatter ? 'fixture model summary' : 'old version executed' }],
      };
      const wireInput = requestInput(f.fixture.requests[1]!.body);
      const wire = wireInput.find(({ type }) => type === 'function_call_output');
      expect(JSON.parse(String(wire?.output))).toEqual(presented);
      expect(second).not.toHaveProperty('messages');
      expect(second).not.toHaveProperty('tools');
      expect(second.responses).not.toHaveProperty('fullInput');
      expect(second.responses.configurationDigest).toBe(
        requests[0]!.payload.request.responses.configurationDigest,
      );
      expect(second.responsesOptions.metadata).toBeUndefined();
      await f.restart();
      await f.store.rebuild();
      expect((await f.store.toolReader.read(call!.call.id)).result).toEqual(expectedResult);
    } finally {
      await f.close();
    }
  },
);

it.each(['tool_outcome_unknown', 'approval'] as const)(
  'stops an async worker paused for %s and immediately backfills its Depth-1 slot',
  async (pauseReason) => {
    const unknown = pauseReason === 'tool_outcome_unknown';
    const pauseObserved = gate();
    const finishReplacement = gate();
    const stopReason = 'Replace the blocked worker';
    const workerReady = 'Paused worker is starting its tool';
    const invoke = vi.fn<ToolHandler['invoke']>(async () => ({
      effect: 'unknown',
      outcome: { status: 'error', error: { code: 'UNKNOWN', message: 'No receipt', retryable: false } },
    }));
    captureTools((registry) => {
      registry.release('counter', '1');
      registry.register(counterVersion, { invoke }, currentWorkspaceVersions);
    });

    const tool = (name: string, args: object, id: string) => ({
      response: nativeResponse([callItem(name, JSON.stringify(args), id)]),
    });
    const spawn = (id: string, task: string, callId: string) =>
      tool('spawn_team', { reason: 'Delegate work', members: [{ id, parent: 'main', task }] }, callId);
    const f = await setup(
      async (body, index) => {
        const input = requestInput(body);
        const task = JSON.stringify(input[0]);
        const context = JSON.stringify(input);
        const returned = (id: string) =>
          input.some(({ type, call_id }) => type === 'function_call_output' && call_id === id);
        if (task.includes('PAUSE_AND_STOP_WORKER')) {
          if (returned('worker_notice')) return { response: counterCall() };
          return tool('team_notify_parent', { message: workerReady }, 'worker_notice');
        }
        if (task.includes('REPLACEMENT_WORKER')) {
          await finishReplacement.promise;
          return {
            response: nativeResponse([textItem('Replacement finished.', 'final_answer', 'msg_replacement')]),
          };
        }
        if (index === 0) return spawn('blocked', 'PAUSE_AND_STOP_WORKER', 'initial_spawn');
        if (context.includes('Replacement finished.') || returned('backfill_spawn'))
          return {
            response: nativeResponse([textItem('Acknowledged.', 'final_answer', `msg_ack_${index}`)]),
          };
        if (context.includes('requestedBy') && context.includes(stopReason))
          return spawn('replacement', 'REPLACEMENT_WORKER', 'backfill_spawn');
        if (returned('stop_blocked'))
          return {
            response: nativeResponse([textItem('Stop requested.', 'final_answer', `msg_stop_${index}`)]),
          };
        if (returned('probe_cap'))
          return tool('team_stop_member', { memberId: 'blocked', reason: stopReason }, 'stop_blocked');
        if (context.includes(workerReady)) {
          await pauseObserved.promise;
          return spawn('replacement', 'REPLACEMENT_WORKER', 'probe_cap');
        }
        return { response: nativeResponse([textItem('Waiting.', 'final_answer', `msg_wait_${index}`)]) };
      },
      { maxActiveDepth1: 1, manualToolReview: unknown },
    );

    try {
      const { runId } = await f.submit(f.sessionId, unknown ? 'full' : undefined);
      const team = () => f.store.stateReader.team!(runId);
      const member = async (id: string) => (await team())?.members.find((entry) => entry.id === id);
      await expect.poll(async () => (await member('blocked'))?.status, { timeout: 8000 }).toBe('paused');
      const blockedTurnId = (await member('blocked'))!.turnId!;
      expect(await f.store.stateReader.turnResult(blockedTurnId)).toMatchObject({
        status: 'paused',
        reason: pauseReason,
      });
      const [pending] = await f.store.toolReader.pending(blockedTurnId);
      expect(pending?.status).toBe(unknown ? 'outcome_unknown' : 'waiting_approval');
      expect((await f.state(runId)).status).toBe('running');
      pauseObserved.resolve();

      const main = (await member('main'))!;
      const outcomes = async () =>
        (await f.store.surfaceReader.read(main.agentSessionId)).items.flatMap(({ message }) =>
          message.role === 'tool' ? [message.result.outcome] : [],
        );
      await expect.poll(outcomes, { timeout: 8000 }).toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            kind: 'team_stop_member',
            memberId: 'blocked',
            status: 'accepted',
          }),
        }),
      );
      expect(await outcomes()).toContainEqual(
        expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining('max_active_depth1 is 1, currently 1 active'),
          }),
        }),
      );
      await expect.poll(async () => (await member('replacement'))?.status, { timeout: 8000 }).toBe('running');
      expect(await member('blocked')).toMatchObject({
        status: 'stopped',
        stopRequest: { requestedBy: 'main', reason: stopReason },
      });
      expect((await f.state(runId)).status).toBe('running');
      expect((await f.state(runId)).blockedTurnIds).not.toContain(blockedTurnId);
      const report = (await team())?.inbox.find(
        ({ messageId }) => messageId === `${blockedTurnId}:stop-report:main`,
      );
      expect(report).toMatchObject({ from: 'blocked', to: 'main', readAt: expect.any(String) });
      expect(JSON.parse(report!.text)).toEqual({
        status: 'stopped',
        memberId: 'blocked',
        requestedBy: 'main',
        reason: stopReason,
        cleanup: unknown ? 'tool_outcome_unconfirmed' : 'complete',
        ...(unknown
          ? {
              unresolvedToolCallIds: [pending!.call.id],
              unconfirmedTools: [
                expect.objectContaining({
                  toolCallId: pending!.call.id,
                  toolName: 'counter',
                  effect: 'unknown',
                  evidence: expect.stringContaining('No receipt'),
                }),
              ],
            }
          : {}),
      });
      expect(await f.events(runId)).toContainEqual(
        expect.objectContaining({
          type: 'turn.interrupted',
          payload: expect.objectContaining({
            turnId: blockedTurnId,
            reason: 'cancelled',
            stoppedByMain: true,
          }),
        }),
      );
      expect(invoke).toHaveBeenCalledTimes(unknown ? 1 : 0);
      if (unknown) {
        expect(await f.store.toolReader.read(pending!.call.id)).toMatchObject({
          status: 'settled',
          result: { effect: 'unknown', outcome: { status: 'error' } },
          unknownEvidence: expect.objectContaining({ attemptId: pending!.attempts[0]!.id }),
        });
        expect((await f.state(runId)).unresolvedCallIds).toEqual([]);
      } else {
        expect(await f.store.toolReader.read(pending!.call.id)).toMatchObject({
          status: 'settled',
          approval: { status: 'denied' },
          result: { outcome: { status: 'cancelled' } },
        });
      }

      finishReplacement.resolve();
      await f.status(runId, 'completed');
      expect((await member('replacement'))?.status).toBe('completed');
      const [beforeTeam, beforeRun] = await Promise.all([team(), f.state(runId)]);
      await f.store.rebuild();
      expect(await team()).toEqual(beforeTeam);
      expect(await f.state(runId)).toEqual(beforeRun);
    } finally {
      pauseObserved.resolve();
      finishReplacement.resolve();
      await f.close();
    }
  },
);

it('blocks recovery on an unavailable hook and resumes with the retained version and approval', async () => {
  const old = { id: 'restartable', version: '1' };
  const current = { id: 'restartable', version: '2' };
  const f = await setup((_, index) => ({ response: index === 0 ? counterCall() : nativeResponse() }), {
    metadata: true,
  });
  try {
    f.hooks.register(old, metadataHook('1'));
    const { runId, turnId } = await f.submit();
    await f.status(runId, 'paused');
    const [call] = await f.store.toolReader.pending(turnId);
    const callId = call!.call.id;
    await f.approve(call!, false);
    const before = await f.store.toolReader.read(callId);
    expect(before.approval?.status).toBe('approved');
    await f.restart();
    f.hooks.register(current, metadataHook('2'));
    await f.recover();
    await expect
      .poll(async () => (await f.state(runId)).pluginBlock)
      .toMatchObject({
        code: 'PLUGIN_VERSION_UNAVAILABLE',
        message: 'Hook restartable@1 is unavailable',
      });
    expect(await f.store.toolReader.read(callId)).toEqual(before);
    expect(f.fixture.requests).toHaveLength(1);
    await expect(f.send({ type: 'run.resume', runId })).rejects.toMatchObject({
      code: 'PLUGIN_VERSION_UNAVAILABLE',
    });
    f.hooks.register(old, metadataHook('1'), { active: false });
    expect(f.hooks.list()).toEqual([current]);
    await f.send({ type: 'run.resume', runId });
    await f.status(runId, 'completed');
    expect(f.fixture.requests[1]?.body.metadata).toEqual({ hookVersion: '1' });
    expect(
      (await f.events(runId))
        .filter((event) => event.type === 'run.plugin.availability')
        .map(({ payload }) => payload.block),
    ).toEqual([expect.objectContaining({ code: 'PLUGIN_VERSION_UNAVAILABLE' }), null]);
    expect((await f.store.toolReader.read(callId)).approval).toEqual(before.approval);
  } finally {
    await f.close();
  }
});

it.each(['pending', 'approved', 'outcome_unknown', 'manual_reconcile', 'soft_unknown'] as const)(
  'preserves %s evidence through restart and resumes only with the original version',
  async (phase) => {
    const unknown = phase === 'outcome_unknown' || phase === 'manual_reconcile' || phase === 'soft_unknown';
    const finishFirstDrive = gate();
    if (phase === 'soft_unknown') {
      const createRunLoop = runtime.createRunLoop;
      vi.spyOn(runtime, 'createRunLoop').mockImplementation((dependencies) => {
        const loop = createRunLoop(dependencies);
        let first = true;
        return {
          ...loop,
          async drive(...args: Parameters<typeof loop.drive>) {
            const waitForTest = first;
            first = false;
            await loop.drive(...args);
            if (waitForTest) await finishFirstDrive.promise;
          },
        };
      });
    }
    let missing = false;
    let canReconcile = false;
    const decision = (callId: ToolCallId): ReconciliationDecision => ({
      kind: 'completed',
      evidenceRef: 'original-write-receipt',
      result: {
        toolCallId: callId,
        effect: 'applied',
        outcome: reply,
        evidenceRef: 'original-write-receipt',
      },
    });
    const invoke = vi.fn<ToolHandler['invoke']>(async () =>
      unknown
        ? {
            effect: 'unknown',
            outcome: {
              status: 'error',
              error: { code: 'UNKNOWN', message: 'No response', retryable: false },
            },
          }
        : { effect: 'applied', outcome: reply },
    );
    const reconcile = vi.fn<NonNullable<ToolHandler['reconcile']>>(async (key) => {
      if (!canReconcile) throw new Error('Receipt is not available yet');
      return decision(key.split(':').at(-1)! as ToolCallId);
    });
    const handler = { invoke, reconcile };
    const registry = captureTools((r) => {
      r.release('counter', '1');
      if (missing && phase === 'approved')
        r.register(
          { ...counterVersion, description: 'Changed without a revision bump' },
          oldHandler,
          currentWorkspaceVersions,
        );
      if (!missing) r.register(counterVersion, handler, currentWorkspaceVersions);
    });
    const f = await setup((_, index) => ({ response: index === 0 ? counterCall() : nativeResponse() }), {
      manualToolReview: unknown,
    });
    try {
      const { runId, turnId } = await f.submit(f.sessionId, unknown ? 'full' : undefined);
      await f.status(runId, 'paused');
      const [call] = await f.store.toolReader.pending(turnId);
      const callId = call!.call.id;
      if (phase === 'approved') await f.approve(call!, false);
      const before = await f.store.toolReader.read(callId);
      expect(unknown ? before.status : before.approval?.status).toBe(unknown ? 'outcome_unknown' : phase);
      if (phase === 'soft_unknown') {
        registry().deactivate('counter', '1');
        canReconcile = true;
        await f.recover();
        finishFirstDrive.resolve();
        await f.status(runId, 'completed');
        expect(reconcile.mock.calls.at(-1)?.[0]).toBe(before.executionKey);
        expect(invoke).toHaveBeenCalledOnce();
        expect((await f.state(runId)).pluginBlock).toBeUndefined();
        return;
      }
      const history = async () =>
        f.store.readRunPage(runId, '0' as EventPosition, (await f.state(runId)).throughPosition, 200);
      const beforeEvents = await history();
      const previousInvocations = invoke.mock.calls.length;
      const previousReconciles = reconcile.mock.calls.length;
      missing = true;
      await f.restart();
      await f.recover();
      await expect
        .poll(async () => (await f.state(runId)).pluginBlock?.code, { timeout: 8000 })
        .toBe('PLUGIN_VERSION_UNAVAILABLE');
      expect(await f.send({ type: 'run.query', runId })).toMatchObject({
        status: 'paused',
        pauseReason: unknown ? 'tool_outcome_unknown' : 'approval',
        pluginBlock: { message: 'Tool counter@1 is unavailable or changed' },
      });
      expect(await f.store.toolReader.read(callId)).toEqual(before);
      expect((await history()).slice(beforeEvents.length).map(({ type }) => type)).toEqual([
        'run.plugin.availability',
      ]);
      expect(f.fixture.requests).toHaveLength(1);
      expect(invoke).toHaveBeenCalledTimes(previousInvocations);
      expect(reconcile).toHaveBeenCalledTimes(previousReconciles);
      await expect(f.send({ type: 'run.resume', runId })).rejects.toMatchObject({
        code: 'PLUGIN_VERSION_UNAVAILABLE',
      });
      await f.restart();
      expect((await f.state(runId)).pluginBlock?.code).toBe('PLUGIN_VERSION_UNAVAILABLE');
      await f.store.rebuild();
      expect((await f.state(runId)).pluginBlock?.code).toBe('PLUGIN_VERSION_UNAVAILABLE');
      expect(await f.store.toolReader.read(callId)).toEqual(before);

      if (phase === 'manual_reconcile') {
        await f.send({ type: 'tool.reconcile', toolCallId: callId, decision: decision(callId) });
        expect(await f.store.toolReader.read(callId)).toMatchObject({
          status: 'settled',
          result: { evidenceRef: 'original-write-receipt' },
        });
        await f.status(runId, 'completed');
        expect(invoke).toHaveBeenCalledOnce();
        expect((await f.state(runId)).pluginBlock).toBeUndefined();
        return;
      }
      registry().release('counter', '1');
      registry().register(counterVersion, handler, currentWorkspaceVersions);
      registry().deactivate('counter', '1');
      canReconcile = true;
      if (phase === 'pending') await f.approve(call!);
      else await f.send({ type: 'run.resume', runId });
      await f.status(runId, 'completed');
      expect((await f.state(runId)).pluginBlock).toBeUndefined();
      expect(invoke).toHaveBeenCalledTimes(1);
      if (unknown) expect(reconcile.mock.calls.at(-1)?.[0]).toBe(before.executionKey);
      expect(await f.store.toolReader.read(callId)).toMatchObject({
        status: 'settled',
        result: { effect: 'applied', outcome: reply },
      });
      expect((await history()).slice(0, beforeEvents.length)).toEqual(beforeEvents);
    } finally {
      finishFirstDrive.resolve();
      await f.close();
    }
  },
);

it('routes SDK tools, providers, and hooks to Team roles and retains a dynamic worker’s frozen versions', async () => {
  const release = gate();
  const team = { members: [{ id: 'helper', parent: 'main', task: 'Check the work' }] };
  const f = await setup(
    async (body, index) => {
      const worker = requestToolNames(body).includes('scoped_worker');
      const input = requestInput(body);
      const output = (id: string) =>
        input.some(({ type, call_id }) => type === 'function_call_output' && call_id === id);
      if (worker && !output('worker-count'))
        return { response: nativeResponse([callItem('counter', '{"delta":1}', 'worker-count')]) };
      if (index === 0) {
        await release.promise;
        return { response: nativeResponse([callItem('counter', '{"delta":1}', 'main-count')]) };
      }
      if (!worker && output('main-count') && !output('spawn'))
        return {
          response: nativeResponse([
            callItem('spawn_team', JSON.stringify({ reason: 'Test scopes', ...team }), 'spawn'),
          ]),
        };
      return { response: nativeResponse() };
    },
    { metadata: true },
  );
  try {
    const stop = new Map<string, () => void>();
    await mountScopedFixture(f, (api) => {
      api.registerTool(scopeTool('scoped_main'), oldHandler, forMain);
      api.registerTool(scopeTool('scoped_worker'), oldHandler, forWorker);
      stop.set('oldGlobal', api.registerTool(scopeTool('scoped_global'), oldHandler));
      api.registerTool(scopeTool('scoped_shadow'), oldHandler);
      stop.set(
        'toolShadow',
        api.registerTool(
          { ...scopeTool('scoped_shadow'), description: 'worker shadow' },
          oldHandler,
          forWorker,
        ),
      );
      api.registerContextProvider(scopeProvider('main-context', 'MAIN_SCOPE_PROMPT'), forMain);
      api.registerContextProvider(scopeProvider('worker-context', 'WORKER_SCOPE_PROMPT'), forWorker);
      api.registerContextProvider(scopeProvider('scoped-shadow', 'GLOBAL_SCOPE_PROMPT'));
      stop.set(
        'providerShadow',
        api.registerContextProvider(scopeProvider('scoped-shadow', 'WORKER_SHADOW_PROMPT'), forWorker),
      );
      api.registerHook({ id: 'scope-metadata', ...metadataHook('global') });
      stop.set(
        'hookShadow',
        api.registerHook({ id: 'scope-metadata', ...metadataHook('worker') }, forWorker),
      );
      api.registerHook(
        {
          id: 'deny-worker',
          async evaluateToolPermission(request) {
            if (request.definition.name === 'counter')
              return { decision: 'deny', reason: 'Worker-only deny' };
          },
        },
        forWorker,
      );
    });
    const { runId } = await f.submit(f.sessionId, 'full');
    await expect.poll(() => f.fixture.requests.length).toBe(1);
    const first = f.fixture.requests[0]!.body;
    expect(requestToolNames(first)).toEqual(
      expect.arrayContaining(['scoped_main', 'scoped_global', 'scoped_shadow']),
    );
    expect(requestToolNames(first)).not.toContain('scoped_worker');
    for (const unregister of stop.values()) unregister();
    const { saturnTools } = f.services;
    saturnTools.registerTool(
      scopeTool('scoped_global', '2'),
      oldHandler,
      await saturnTools.pluginToolVersions(),
    );
    release.resolve();
    await f.status(runId, 'completed');

    const assertTeam = async (id: RunId, shadow: 'global' | 'worker', globalVersion: string) => {
      const { route, config: main } = await f.store.environmentReader.load(id);
      const [worker] = await f.store.stateReader.ownedAgentSessions(id);
      const { config } = await f.store.environmentReader.load(id, worker!.id);
      const version = (run: typeof config, name: string) =>
        run.pluginBindings?.tools.find((tool) => tool.name === name)?.version;
      expect(version(main, 'scoped_worker')).toBeUndefined();
      expect(version(config, 'scoped_main')).toBeUndefined();
      expect(version(config, 'scoped_worker')).toBe('1');
      expect(version(config, 'scoped_global')).toBe(globalVersion);
      expect(version(config, 'scoped_shadow')).toBe('1');
      expect(config.toolSnapshot?.definitions.find(({ name }) => name === 'scoped_shadow')?.description).toBe(
        shadow === 'worker' ? 'worker shadow' : 'scoped_shadow v1',
      );
      expect(main.pluginBindings?.contextProviders.map(({ id }) => id)).toContain('main-context');
      expect(config.pluginBindings?.contextProviders.map(({ id }) => id)).not.toContain('main-context');
      expect(config.pluginBindings?.contextProviders.map(({ id }) => id)).toContain('worker-context');
      const events = await f.events(id);
      const models = events
        .filter((event) => event.type === 'model.requested')
        .map(({ payload }) => payload.request);
      const mainModels = models.filter((request) => request.agentSessionId === route.agentSessionId);
      const workerModels = models.filter((request) => request.agentSessionId === worker!.id);
      expect(mainModels.length).toBeGreaterThan(0);
      expect(workerModels.length).toBeGreaterThan(0);
      const workerPrompt = shadow === 'worker' ? 'WORKER_SHADOW_PROMPT' : 'GLOBAL_SCOPE_PROMPT';
      const mainPrompt = mainModels[0]!.responses.initialSystemPrompt ?? '';
      expect(mainPrompt).toContain('MAIN_SCOPE_PROMPT');
      expect(mainPrompt).toContain('GLOBAL_SCOPE_PROMPT');
      expect(mainPrompt).not.toMatch(/WORKER_(SCOPE|SHADOW)_PROMPT/);
      for (const request of mainModels) {
        expect(request.responses.configurationDigest).toBe(mainModels[0]!.responses.configurationDigest);
        expect(request.responsesOptions.metadata).toEqual({ hookVersion: 'global' });
      }
      const workerInstructions = workerModels[0]!.responses.initialSystemPrompt ?? '';
      expect(workerInstructions).toContain('WORKER_SCOPE_PROMPT');
      expect(workerInstructions).toContain(workerPrompt);
      expect(workerInstructions).not.toContain('MAIN_SCOPE_PROMPT');
      for (const request of workerModels) {
        expect(request.responses.configurationDigest).toBe(workerModels[0]!.responses.configurationDigest);
        expect(request.responsesOptions.metadata).toEqual({ hookVersion: shadow });
      }
      return { events, main: route.agentSessionId, worker: worker!.id };
    };
    const frozen = await assertTeam(runId, 'worker', '1');
    const results = frozen.events.filter((event) => event.type === 'tool.call.settled');
    expect(
      results.some(
        ({ scope, payload }) =>
          scope.agentSessionId === frozen.main && payload.message.result.outcome.status === 'success',
      ),
    ).toBe(true);
    expect(
      results.find(({ scope }) => scope.agentSessionId === frozen.worker)?.payload.message.result.outcome,
    ).toMatchObject({ status: 'denied', error: { code: 'PERMISSION_DENIED', message: 'Worker-only deny' } });

    const explicit = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: await f.session(),
        permissionMode: 'full',
        config: { team },
        content: [{ type: 'text', text: 'Use the admitted team' }],
      },
    })) as { runId: RunId };
    await f.status(explicit.runId, 'completed');
    await assertTeam(explicit.runId, 'global', '2');
    const wirePrompts = f.fixture.requests.map(({ body }) => String(body.instructions));
    expect(wirePrompts).toEqual(
      expect.arrayContaining([
        expect.stringContaining('MAIN_SCOPE_PROMPT'),
        expect.stringContaining('WORKER_SCOPE_PROMPT'),
      ]),
    );
    expect(
      wirePrompts.some(
        (prompt) => prompt.includes('MAIN_SCOPE_PROMPT') && prompt.includes('WORKER_SCOPE_PROMPT'),
      ),
    ).toBe(false);
  } finally {
    release.resolve();
    await f.close();
  }
});

it('presents rewritten tool results only to the registered Agent session and preserves raw SQLite facts', async () => {
  const observation = { effect: 'applied', evidenceRef: 'scoped-tool-fact', outcome: reply } as const;
  captureTools((registry) => {
    registry.release('counter', '1');
    registry.register(counterVersion, { invoke: async () => observation }, currentWorkspaceVersions);
  });
  const f = await setup((body) => ({
    response: requestInput(body).some(({ type }) => type === 'function_call_output')
      ? nativeResponse()
      : counterCall(),
  }));
  try {
    const { state } = await f.store.snapshot();
    const { agentSessionId } = Object.values(state.bindings).find(
      ({ sessionId }) => sessionId === f.sessionId,
    )!;
    const format = vi.fn<NonNullable<RuntimeHooks['formatToolResult']>>(async (result) => {
      Object.assign(result, { evidenceRef: 'changed', effect: 'unknown' });
      return 'session-only presentation';
    });
    await mountScopedFixture(f, (api) => {
      const options = { scope: { kind: 'agentSession', agentSessionId } } as const;
      api.registerHook({ id: 'session-format', formatToolResult: format }, options);
      api.registerTool(scopeTool('scoped_session'), oldHandler, options);
      api.registerContextProvider(scopeProvider('session-context', 'SESSION_SCOPE_PROMPT'), options);
    });
    const other = await f.session();
    const expectedFacts = [];
    for (const [session, text] of [
      [f.sessionId, 'session-only presentation'],
      [other, 'old version executed'],
    ] as const) {
      const { runId } = await f.submit(session, 'full');
      await f.status(runId, 'completed');
      const events = await f.events(runId);
      const {
        payload: {
          message: { result },
        },
      } = events.find((event) => event.type === 'tool.call.settled')!;
      expect(result).toMatchObject(observation);
      const models = events.filter((event) => event.type === 'model.requested');
      const first = models[0]!.payload.request;
      const firstWire = f.fixture.requests.at(-2)!.body;
      const wireTools = (firstWire.tools as { name: string }[] | undefined) ?? [];
      expect(wireTools.some(({ name }) => name === 'scoped_session')).toBe(session === f.sessionId);
      expect(String(firstWire.instructions ?? '').includes('SESSION_SCOPE_PROMPT')).toBe(
        session === f.sessionId,
      );
      expect(Boolean(first.responses.initialSystemPrompt?.includes('SESSION_SCOPE_PROMPT'))).toBe(
        session === f.sessionId,
      );
      const wire = requestInput(f.fixture.requests.at(-1)!.body).find(
        ({ type }) => type === 'function_call_output',
      );
      expect(wire?.output).toContain(text);
      expect((await f.store.toolReader.read(result.toolCallId)).result).toEqual(result);
      expectedFacts.push(result);
    }
    expect(format).toHaveBeenCalledTimes(1);
    await f.store.rebuild();
    for (const result of expectedFacts)
      expect((await f.store.toolReader.read(result.toolCallId)).result).toEqual(result);
  } finally {
    await f.close();
  }
});

it('blocks a restart if a bound scoped hook is only available at global scope', async () => {
  const createLoop = vi.spyOn(runtime, 'createRunLoop');
  const f = await setup((_, index) => ({ response: index === 0 ? counterCall() : nativeResponse() }));
  try {
    const { state } = await f.store.snapshot();
    const { agentSessionId } = Object.values(state.bindings).find(
      ({ sessionId }) => sessionId === f.sessionId,
    )!;
    const scope = { kind: 'agentSession', agentSessionId } as const;
    const formatter = vi.fn(() => 'still scoped');
    const hook = { formatToolResult: formatter };
    const binding = { id: `plugin:${scopedPluginId}:restart-format`, version: '1' };
    await mountScopedFixture(f, (api) => api.registerHook({ id: 'restart-format', ...hook }, { scope }));
    const { runId, turnId } = await f.submit();
    await f.status(runId, 'paused');
    const [call] = await f.store.toolReader.pending(turnId);
    // A persisted pause can be observed before the active driver has returned.
    await createLoop.mock.results[0]!.value.drain();
    await f.restart();
    const global = vi.fn(() => 'global replacement');
    f.hooks.register(binding, { formatToolResult: global });
    await f.recover();
    await expect
      .poll(() => f.state(runId))
      .toMatchObject({
        pluginBlock: {
          code: 'PLUGIN_VERSION_UNAVAILABLE',
          message: expect.stringContaining(binding.id),
        },
      });
    expect((await f.store.toolReader.read(call!.call.id)).approval?.status).toBe('pending');
    f.hooks.register(binding, hook, { scope });
    await f.approve(call!);
    await f.status(runId, 'completed');
    expect(formatter).toHaveBeenCalledOnce();
    expect(global).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('selects planner contributions and freezes an independent search view', async () => {
  const f = await setup(() => ({ response: nativeResponse() }), { metadata: true });
  try {
    await mountScopedFixture(f, (api) => {
      api.registerTool(scopeTool('scoped_main'), oldHandler, forMain);
      api.registerTool(scopeTool('scoped_planner'), oldHandler, forPlanner);
      api.registerTool(scopeTool('scoped_search'), oldHandler, forSearch);
      api.registerContextProvider(scopeProvider('planner-context', 'PLANNER_SCOPE_PROMPT'), forPlanner);
      api.registerContextProvider(scopeProvider('search-context', 'SEARCH_SCOPE_PROMPT'), forSearch);
      api.registerHook({ id: 'planner-metadata', ...metadataHook('planner') }, forPlanner);
      api.registerHook({ id: 'search-metadata', ...metadataHook('search') }, forSearch);
    });
    const { runId } = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        config: { toolSetVersion: 'planner' },
        content: [{ type: 'text', text: 'Plan the fixture task' }],
      },
    })) as { runId: RunId };
    await f.status(runId, 'completed');
    const body = f.fixture.requests[0]!.body;
    expect(requestToolNames(body)).toContain('scoped_planner');
    expect(requestToolNames(body)).not.toContain('scoped_main');
    expect(requestToolNames(body)).not.toContain('scoped_search');
    expect(body.instructions).toContain('PLANNER_SCOPE_PROMPT');
    expect(body.instructions).not.toContain('SEARCH_SCOPE_PROMPT');
    expect(body.metadata).toEqual({ hookVersion: 'planner' });
    const { config } = await f.store.environmentReader.load(runId);
    const search = config.pluginBindings?.derived?.find(({ role }) => role === 'search')?.bindings;
    expect(search?.tools.map(({ name }) => name)).toContain('scoped_search');
    expect(search?.tools.map(({ name }) => name)).not.toContain('scoped_planner');
    expect(search?.contextProviders.map(({ id }) => id)).toContain('search-context');
    expect(search?.hooks.map(({ id }) => id)).toEqual([`plugin:${scopedPluginId}:search-metadata`]);
  } finally {
    await f.close();
  }
});

it('checks a checkpoint’s bound model and tools before admitting its continuation Run', async () => {
  const registry = captureTools();
  const f = await setup((_, index) => ({ response: index === 0 ? counterCall() : nativeResponse() }));
  try {
    const { limits } = resolveRunDefaults(f.fixture.request.model);
    const failed = (await f.send({
      type: 'run.submit',
      input: {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
        permissionMode: 'full',
        content: [{ type: 'text', text: 'Record one increment under a model budget' }],
        config: { limits: { ...limits, maxModelAttempts: 1 } },
      },
    })) as { runId: RunId };
    await f.status(failed.runId, 'failed');
    const resume = () => f.send({ type: 'run.resume', runId: failed.runId });
    const counter = await registry().resolve('counter', '1');
    registry().release('counter', '1');
    await expect(resume()).rejects.toMatchObject({
      code: 'PLUGIN_VERSION_UNAVAILABLE',
      message: expect.stringContaining('counter@1'),
    });
    registry().register(counter.definition, counter.handler, currentWorkspaceVersions);
    await f.setProviderRevision('2');
    await f.restart();
    await expect(resume()).rejects.toMatchObject({
      code: 'PLUGIN_VERSION_UNAVAILABLE',
      message: expect.stringContaining('fixture@1'),
    });
    await f.setProviderRevision('1');
    await f.restart();
    registry().deactivate('counter', '1');
    const continued = (await resume()) as { runId: RunId };
    await f.status(continued.runId, 'completed');
    expect((await f.store.environmentReader.load(continued.runId)).config.checkpoint?.sourceRunId).toBe(
      failed.runId,
    );
  } finally {
    await f.close();
  }
});

it.each(['unbound', 'pre-guidance'] as const)(
  'replays and recovers a %s Run with the same version 6 request tools',
  async (kind) => {
    const f = await setup(() => ({ response: nativeResponse() }));
    try {
      const { runId } = await f.submit(undefined, undefined, '6');
      await f.status(runId, 'completed');
      const { config } = await f.store.environmentReader.load(runId);
      expect(config.toolSetVersion).toBe('6');
      expect(config.toolSnapshot).toBeUndefined();
      const { pluginBindings, executionPolicy, ...base } = config;
      expect(executionPolicy).toBe('standard');
      const { derived: _derived, ...bindings } = pluginBindings!;
      const legacy =
        kind === 'unbound'
          ? base
          : {
              ...base,
              pluginBindings: {
                ...bindings,
                contextProviders: ['core', 'tools', 'session'].map((id) => ({ id, version: '1' })),
              },
            };
      const admission = createCommandHandler({
        commit: f.store,
        reader: f.store,
        receipt: (id, digest) => f.store.receipt(id, digest),
        hash,
        id: randomUUID,
        now: () => new Date().toISOString(),
        epoch: f.store.epoch,
        rootUri: pathToFileURL(f.root).href,
      });
      const { runId: legacyRunId } = (await admission.handle(randomUUID() as CommandId, {
        type: 'run.submit',
        input: {
          workspaceId: f.workspaceId,
          sessionId: await f.session(),
          config: legacy,
          content: [{ type: 'text', text: 'Replay the legacy fixture' }],
        },
      })) as { runId: RunId };
      await f.store.rebuild();
      await f.restart();
      expect((await f.store.environmentReader.load(legacyRunId)).config).toEqual(legacy);
      await f.recover();
      await f.status(legacyRunId, 'completed');
      const initial = f.fixture.requests[0]!.body.tools as {
        name: string;
        description: string;
        parameters: unknown;
      }[];
      // Unbound v6 resolves its historical spawn schema; bound runs use their recorded definition.
      const legacySpawn = createSpawnTeamTool({ legacyLimits: true }).definition;
      const expected = initial.map((tool) =>
        kind === 'unbound' && tool.name === spawnTeamToolName
          ? { ...tool, description: legacySpawn.description, parameters: legacySpawn.inputSchema }
          : tool,
      );
      expect(f.fixture.requests[1]?.body.tools).toEqual(expected);
      const instructions = String(f.fixture.requests[1]?.body.instructions);
      expect(f.fixture.requests[0]?.body.instructions).toContain('Default execution');
      expect(instructions).toContain('Execution discipline:');
      expect(instructions).not.toContain('Default execution');
      expect(instructions).toContain('<environment_context>');
      expect(instructions.includes('Workspace files:')).toBe(kind === 'unbound');
    } finally {
      await f.close();
    }
  },
);
