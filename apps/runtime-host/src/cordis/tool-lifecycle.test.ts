import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonicalJson } from '@saturn-universe/core';
import type { RunConfig, ToolContext, ToolDefinition, ToolPermissionRequest } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import type { SqliteStore } from '@saturn-universe/storage';
import { openMcpServer } from '@saturn-universe/tools';
import type { ProcessManager } from '@saturn-universe/tools';
import { defaultCapabilities } from '../configuration.js';
import { interactiveToolPolicies } from './tools/tools-core-plugin.js';
import { startHostContext } from './host-context.js';

const { openMcpServer: connect } =
  await vi.importActual<typeof import('@saturn-universe/tools')>('@saturn-universe/tools');
vi.mock('@saturn-universe/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@saturn-universe/tools')>()),
  openMcpServer: vi.fn(),
}));

const fixture = fileURLToPath(new URL('../../../../packages/tools/test/mcp-fixture.mjs', import.meta.url));
const scope = { workspaceId: 'fixture', runId: 'fixture', agentId: 'main' };
let root: string;
let store: SqliteStore;
let dispose: (() => Promise<void>) | undefined;

const envProbe = {
  probeHostEnvironment: async () => ({
    platform: process.platform,
    arch: process.arch,
    pathSep: path.sep,
    workspaceRoot: root,
    availableReadonlyCommands: [],
    missingReadonlyCommands: [],
    availableRuntimes: [],
    isGitRepo: false,
  }),
};

beforeEach(async () => {
  root = await mkdtemp(path.resolve('.tmp/cordis-tool-lifecycle-'));
  store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
  dispose = undefined;
  vi.mocked(openMcpServer).mockReset();
});

afterEach(async () => {
  try {
    await dispose?.();
  } finally {
    await store.close();
  }
});

function toolOptions() {
  return {
    config: {
      workspaceTools: true,
      mcpServers: {
        local: {
          transport: 'stdio' as const,
          command: process.execPath,
          args: [fixture, 'legacy', path.join(root, 'mcp.txt')],
          tools: ['echo'],
          read_only_tools: ['echo'],
        },
      },
    },
    trustedConfig: true,
    hash: (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex'),
  };
}

it('starts local tools and a responsive MCP server when another discovery times out', async () => {
  const aborted = vi.fn();
  vi.mocked(openMcpServer).mockImplementation(async (id, config, workspaceRoot, signal, artifacts) => {
    if (id === 'slow') {
      await new Promise<never>((_, reject) =>
        signal!.addEventListener(
          'abort',
          () => {
            aborted();
            reject(signal!.reason);
          },
          { once: true },
        ),
      );
    }
    return connect(id, config, workspaceRoot, signal, artifacts);
  });
  const tools = toolOptions();
  const host = await startHostContext(store, root, {
    envProbe,
    tools: {
      ...tools,
      config: {
        ...tools.config,
        mcpServers: {
          ...tools.config.mcpServers,
          slow: { transport: 'http', url: 'http://127.0.0.1:7890/mcp', timeout_ms: 60_000 },
        },
      },
    },
  });
  dispose = host.dispose;
  expect(aborted).toHaveBeenCalledOnce();
  const active = host.ctx.saturnTools;
  expect(active.mcpServers).toEqual([
    expect.objectContaining({ id: 'local', discovery: 'ready', toolCount: 1 }),
    expect.objectContaining({ id: 'slow', discovery: 'unavailable', toolCount: 0 }),
  ]);
  const config = {
    toolSetVersion: active.defaultVersion({ ...defaultCapabilities, tools: true }),
  } as RunConfig;
  const snapshot = await active.registry.snapshot(config);
  expect(snapshot.definitions.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['read_file', 'mcp_local_echo']),
  );
  const remote = snapshot.definitions.find(({ name }) => name === 'mcp_local_echo')!;
  const { handler } = await active.registry.resolveFrozen(remote);
  expect(
    await handler.invoke({ text: 'echo response' }, { signal: new AbortController().signal } as ToolContext),
  ).toMatchObject({
    effect: 'none',
    outcome: { status: 'success', content: [{ text: 'echo response' }] },
  });
}, 15_000);

it('soft-deactivates all registered tools and finishes MCP disposal before closing the process manager', async () => {
  const order: string[] = [];
  vi.mocked(openMcpServer).mockImplementationOnce(async (...args) => {
    const connection = await connect(...args);
    return {
      ...connection,
      async close() {
        await connection.close();
        order.push('mcp');
      },
    };
  });
  const host = await startHostContext(store, root, { envProbe, tools: toolOptions() });
  dispose = host.dispose;
  const manager = host.ctx.saturnProcessManager!;
  const close = manager.close.bind(manager);
  vi.spyOn(manager, 'close').mockImplementation(async () => {
    order.push('process-manager');
    await close();
  });
  const tools = host.ctx.saturnTools;
  const base = { toolSetVersion: tools.defaultVersion({ ...defaultCapabilities, tools: true }) } as RunConfig;
  const frozen = tools.freeze(base);
  const remote = frozen.toolSnapshot!.definitions.find(({ source }) => source.kind === 'mcp')!;
  expect(frozen.toolSnapshot?.definitions.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['shell', 'read_process']),
  );
  expect(remote.name).toBe('mcp_local_echo');
  await host.dispose();
  expect(order).toEqual(['mcp', 'process-manager']);
  expect(host.ctx.get('saturnTools')).toBeUndefined();
  expect(host.ctx.get('saturnProcessManager')).toBeUndefined();
  expect((await tools.registry.snapshot(base)).definitions).toEqual([]);
  await tools.registry.verifyBound({ ...base, ...frozen });
  expect((await tools.registry.snapshot({ ...base, ...frozen })).definitions).toEqual(
    frozen.toolSnapshot?.definitions,
  );
  const { handler } = await tools.registry.resolveFrozen(remote);
  await expect(
    handler.invoke({}, { signal: new AbortController().signal } as ToolContext),
  ).resolves.toMatchObject({
    outcome: { error: { code: 'MCP_TOOL_UNAVAILABLE' } },
  });
});

it('rolls back a later startup failure with a live MCP connection, pending discovery and a running process', async () => {
  const failure = new Error('later required plugin failed');
  const closed = vi.fn();
  const abandonedDiscovery = vi.fn();
  let notifyOpened!: () => void;
  const opened = new Promise<void>((resolve) => {
    notifyOpened = resolve;
  });
  vi.mocked(openMcpServer).mockImplementation(async (id, config, root, signal) => {
    if (id === 'pending')
      return new Promise((_, reject) => {
        signal!.addEventListener(
          'abort',
          () => {
            abandonedDiscovery();
            reject(signal!.reason);
          },
          { once: true },
        );
      });
    const connection = await connect(id, config, root, signal);
    notifyOpened();
    return {
      ...connection,
      async close() {
        await connection.close();
        closed();
      },
    };
  });
  const options = toolOptions();
  const input = { program: process.execPath, cwd: root, args: ['-e', 'setInterval(() => {}, 1000)'] };
  let manager!: ProcessManager;
  let processId!: string;
  await expect(
    startHostContext(store, root, {
      envProbe,
      tools: {
        ...options,
        config: {
          ...options.config,
          mcpServers: {
            ...options.config.mcpServers,
            pending: { transport: 'http', url: 'http://127.0.0.1:7890/mcp' },
          },
        },
      },
      requiredPlugins: [
        {
          name: 'late-failure',
          inject: ['saturnProcessManager'],
          async apply(ctx) {
            manager = ctx.saturnProcessManager!;
            await opened;
            const started = await manager.start(input, scope, 'started');
            processId = started.processId;
            expect(started.status).toBe('running');
            throw failure;
          },
        },
      ],
    }),
  ).rejects.toBe(failure);
  expect(abandonedDiscovery).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
  expect(await readFile(path.join(root, 'mcp.txt'), 'utf8')).toContain('tools/list');
  await expect(manager.read(processId, scope)).resolves.toMatchObject({
    status: 'exited',
    terminationConfirmed: true,
  });
  await expect(manager.start(input, scope, 'later')).rejects.toMatchObject({
    code: 'PROCESS_MANAGER_CLOSED',
  });
}, 20_000);

it('requires trust for MCP discovery and lets bound hooks further restrict plugin grants', async () => {
  const { config, hash } = toolOptions();
  const grants = { fixture: { allowedTools: ['lookup'], readOnlyTools: ['lookup'] } };
  const host = await startHostContext(store, root, {
    envProbe,
    tools: {
      config: { mcpServers: config.mcpServers, pluginTools: grants },
      trustedConfig: false,
      hash,
    },
  });
  dispose = host.dispose;
  const definition = {
    name: 'lookup',
    effects: 'read',
    source: { kind: 'plugin', sourceId: 'fixture' },
  } as ToolDefinition;
  const request = { definition, policyVersion: '1', resources: [] } as unknown as ToolPermissionRequest;
  expect(openMcpServer).not.toHaveBeenCalled();
  expect(host.ctx.saturnTools.mcpServers).toEqual([
    { id: 'local', discovery: 'trust_required', toolCount: 0 },
  ]);
  await expect(host.ctx.saturnTools.policy.evaluate(request)).resolves.toMatchObject({ decision: 'deny' });
  await host.dispose();

  const trusted = await startHostContext(store, root, {
    envProbe,
    tools: {
      config: { pluginTools: grants },
      trustedConfig: true,
      hash,
    },
  });
  dispose = trusted.dispose;
  const { saturnTools, saturnHooks } = trusted.ctx;
  const restrict = { id: 'restrict', version: '1' };
  const widen = { id: 'widen', version: '1' };
  saturnHooks.register(restrict, {
    evaluateToolPermission: async () => ({ decision: 'ask', reason: 'Review lookup' }),
  });
  saturnHooks.register(widen, { evaluateToolPermission: async () => ({ decision: 'allow' }) });
  const hook = saturnHooks.forBindings(saturnHooks.list()).evaluateToolPermission!;
  const allowed = await saturnTools.policy.evaluate(request);
  expect(allowed).toEqual({ decision: 'allow' });
  await expect(hook(request, allowed)).resolves.toEqual({ decision: 'ask', reason: 'Review lookup' });
  const foreign = {
    ...request,
    definition: { ...definition, source: { kind: 'plugin', sourceId: 'foreign' } },
  } as const;
  const denied = await saturnTools.policy.evaluate(foreign);
  expect(denied.decision).toBe('deny');
  await expect(hook(foreign, denied)).resolves.toEqual(denied);

  // Hooks can still monotonically tighten interactive-full-v2 from allow to deny
  const denyHook = { id: 'deny-full', version: '1' };
  saturnHooks.register(denyHook, {
    evaluateToolPermission: async () => ({ decision: 'deny', reason: 'Hard hook block' }),
  });
  const fullHook = saturnHooks.forBindings([denyHook]).evaluateToolPermission!;
  const fullRequest = {
    ...request,
    policyVersion: interactiveToolPolicies.full,
    resources: ['outside_workspace:/tmp/external.txt'],
  };
  const fullAllowed = await saturnTools.policy.evaluate(fullRequest);
  expect(fullAllowed).toEqual({ decision: 'allow' });
  await expect(fullHook(fullRequest, fullAllowed)).resolves.toEqual({
    decision: 'deny',
    reason: 'Hard hook block',
  });
});

it('applies strict, default, and full policies to trusted MCP read and write tools', async () => {
  const { config, hash } = toolOptions();
  vi.mocked(openMcpServer).mockImplementation(connect);
  const host = await startHostContext(store, root, {
    envProbe,
    tools: {
      config: {
        mcpServers: {
          local: {
            ...config.mcpServers.local,
            tools: ['echo', 'write'],
            read_only_tools: ['echo'],
          },
        },
      },
      trustedConfig: true,
      hash,
    },
  });
  dispose = host.dispose;
  const mcpRead: ToolDefinition = {
    name: 'mcp_local_echo',
    effects: 'read',
    source: { kind: 'mcp', serverId: 'local', remoteName: 'echo' },
    version: '1',
    description: 'echo',
    inputSchema: { type: 'object' },
    supportsIdempotencyKey: false,
    supportsReconcile: false,
    concurrency: 'parallel',
    timeoutMs: 1000,
  };
  const mcpWrite: ToolDefinition = {
    ...mcpRead,
    name: 'mcp_local_write',
    effects: 'non_idempotent_write',
    source: { kind: 'mcp', serverId: 'local', remoteName: 'write' },
  };
  const evalMcp = (definition: ToolDefinition, policyVersion: string) =>
    host.ctx.saturnTools.policy.evaluate({
      definition,
      policyVersion,
      resources: [],
    } as unknown as ToolPermissionRequest);

  expect((await evalMcp(mcpRead, interactiveToolPolicies.strict)).decision).toBe('ask');
  expect((await evalMcp(mcpWrite, interactiveToolPolicies.strict)).decision).toBe('ask');
  expect((await evalMcp(mcpRead, interactiveToolPolicies.default)).decision).toBe('allow');
  expect((await evalMcp(mcpWrite, interactiveToolPolicies.default)).decision).toBe('ask');
  expect((await evalMcp(mcpRead, interactiveToolPolicies.full)).decision).toBe('allow');
  expect((await evalMcp(mcpWrite, interactiveToolPolicies.full)).decision).toBe('allow');
});
