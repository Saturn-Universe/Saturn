import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { expect, it, vi } from 'vitest';
import { canonicalJson, isCompactToolSet } from '@saturn-universe/core';
import type { RunConfig, TeamConfig, ToolBinding } from '@saturn-universe/core';
import { Registry, openMcpServer } from '@saturn-universe/tools';
import { defaultCapabilities } from '../configuration.js';
import { parseProviderToml, resolveRunDefaults } from '../provider-catalog.js';
import { createToolResultReader } from '../tool-result.js';
import { createPluginContext, startRequiredPlugins } from './host-context.js';
import { createToolPlugins } from './tools/index.js';

vi.mock('@saturn-universe/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@saturn-universe/tools')>()),
  openMcpServer: vi.fn(),
}));

const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const bytes = (value: string) => createHash('sha256').update(value).digest('hex');
const root = path.resolve('.tmp');
const config = {
  workspaceTools: true,
  counter: { approval: 'allow' as const },
  mcpServers: {
    zeta: { transport: 'http' as const, url: 'http://127.0.0.1:7890/mcp' },
    alpha: { transport: 'stdio' as const, command: 'fixture-stdio' },
  },
};
const reader = createToolResultReader({ read: vi.fn(), pending: vi.fn(), approval: vi.fn() });
const team = { members: [{ id: 'worker', parent: 'main', task: 'Work' }] } satisfies TeamConfig;

it('freezes the TOML worker effort independently of the main and preserves inheritance', async () => {
  const toml = `
version = 1
default_profile = "fixture"
[run_defaults]
reasoning_effort = "max"
reasoning_summary = "concise"
model_timeout_ms = 120000
model_idle_timeout_ms = 90000
model_total_timeout_ms = 420000
[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "http://localhost/v1"
model_id = "fixed"
credential_ref = "env:FIXTURE_KEY"
`;
  const capabilities = {
    ...defaultCapabilities,
    responses: {
      ...defaultCapabilities.responses,
      reasoningModel: true,
      reasoningSummary: true,
      reasoningEfforts: ['max', 'medium'],
    },
  };
  const model = { providerId: 'fixture', modelId: 'fixed', profileRef: 'fixture@1' };
  const defaults = parseProviderToml(
    toml.replace('reasoning_effort = "max"', 'reasoning_effort = "max"\nworker_reasoning_effort = "medium"'),
  ).runDefaults;
  const main = resolveRunDefaults(model, defaults, { capabilities });
  const parentWithoutOverride = resolveRunDefaults(model, parseProviderToml(toml).runDefaults, {
    capabilities,
  });
  const host = await startRequiredPlugins(
    createPluginContext(),
    createToolPlugins(root, {
      config: {},
      trustedConfig: true,
      hash,
      resultReader: reader,
    }),
  );
  try {
    const tools = host.ctx.saturnTools;
    const freeze = (config: RunConfig, reasoningEfforts = capabilities.responses.reasoningEfforts) =>
      tools.freezeWorker(config, team, undefined, {
        ...capabilities,
        responses: { ...capabilities.responses, reasoningEfforts },
      });
    expect(main.responses.reasoning).toEqual({ effort: 'max', summary: 'concise' });
    expect(main.limits).toMatchObject({
      modelTimeoutMs: 120000,
      streamIdleTimeoutMs: 90000,
      requestTotalTimeoutMs: 420000,
    });
    expect((await freeze(main)).responses.reasoning).toEqual({ effort: 'medium', summary: 'concise' });
    expect((await freeze(main, [])).responses.reasoning?.effort).toBe('medium');
    expect((await freeze(main, ['max'])).responses.reasoning?.effort).toBe('max');
    expect((await freeze(parentWithoutOverride)).responses).toEqual(main.responses);
    expect(main.responses.reasoning?.effort).toBe('max');
  } finally {
    await host.dispose();
  }
});

function remote(serverId: string, remoteName: string): ToolBinding {
  return {
    definition: {
      name: `mcp_${serverId}_${remoteName}`,
      version: 'revision-1',
      description: `Look up ${remoteName}`,
      source: { kind: 'mcp', serverId, remoteName },
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 1000,
    },
    handler: { invoke: vi.fn() },
  };
}

const previousV6 = [
  '09cf3daf09ab9abb77bde672e969d676355d935209eca2c98df6e7737e1a8a52',
  '807fa22c3afd05f4332ac108ba85e0a5cc96fd93470e6bce62cbb6efb075718f',
  'd37bb25b3e48de25f031e5709dcc8332e722cd77d078a746b395e9eed7ca9f5a',
];
const oldProcessVersions = new Map([
  ['run_process', '2'],
  ['run_readonly_command', '2'],
  ['start_process', '1'],
]);

// SHA-256 of the snapshot JSON bytes for single Agent, Team main and Team worker.
// The v4 hashes include the domain-neutral workSubpath description shipped in dev.17.
const historical = [
  [
    '1',
    'e4ae555b1db04f4905cd63c0f350214662f8641d2fef29c4bb968786c0575198',
    'e4ae555b1db04f4905cd63c0f350214662f8641d2fef29c4bb968786c0575198',
    'e4ae555b1db04f4905cd63c0f350214662f8641d2fef29c4bb968786c0575198',
  ],
  [
    '2',
    '4d9379c18b8247140b577fc82ba9ea24a1151556b17734e820ac83bc3b874dea',
    '9a4d222cd361156c320844bdb07bbb0150d9d03122a86d81cf50f6e44d3f8563',
    '9a4d222cd361156c320844bdb07bbb0150d9d03122a86d81cf50f6e44d3f8563',
  ],
  [
    '3',
    'bfb52c2e7a1fd77b95178bb5f4207a13ec755f0db1a70f177334bfef1b2083ba',
    'f7ff936819d722f3c7ff336c0a98b1f69c974472445ce9b18c2ea8fdcb0330e5',
    'f7ff936819d722f3c7ff336c0a98b1f69c974472445ce9b18c2ea8fdcb0330e5',
  ],
  [
    '4',
    'e95d0a0080b4c8a13467fd85a16520084fa87f38516e9d5865d625de5a5f365b',
    '865861aef2712493f6a07ecdbf2769eedc4cf12f8b4abea3db6ad1858dfcffc5',
    '4c5bd246b1e4d0dd3963e7490833758bf1212d65663be03362269c96c47cf13f',
  ],
  [
    '5',
    '3dd061f117d2585d6d4cd106237b09a783774b762122dbaebe2e66dff88557cf',
    'b7d817111a49ae9b9629d39190138bfd56b1e3d20bca7124301f72c0d4fd0845',
    '2b3331170b5c34fae196c78da3d28371b0a7e2890e031b135e515a58107024c5',
  ],
  [
    '6',
    'f8aac23080177796fe970877be679875868f80597155604fcf11382864197f14',
    'c17946f9ad3e82a773171eec3355bdd62a23bd9f4b70506330b44377eb78bde1',
    '3b453b3a4272f8d5cd98f17c4339bc3b7d2581512ed5cdc8c29b1c2b4225a18f',
  ],
  [
    'planner',
    '3039477cab7235db46901164f7a96bd052ae5c8adc3e152c2610afc81c8ff712',
    'ea2f41542779af512c45e28f075c1e7c78a185b0969311d112d9ddf5cf60949e',
    'ea2f41542779af512c45e28f075c1e7c78a185b0969311d112d9ddf5cf60949e',
  ],
  [
    'data-review',
    '81ad03698074a50284998332ff2fc4d14ed3fe114bd47670cc7e82fe777a3066',
    '81ad03698074a50284998332ff2fc4d14ed3fe114bd47670cc7e82fe777a3066',
    '15b345d31610becc6e85c708a21b9a3afe27662aac865184301a6e4d84b7b391',
  ],
  [
    'mcp-4b99349cd257273132aaeffae44f9d5acbb5b8201474821c189481521b943cda',
    'f64a1e84000601cbb265644ada33131a90ff84f2b3e11888478980b796086ec4',
    'f2cf9522ee89f1f2b3b55a8d866cb4649e2600377e9da9a852aed83fa8f5347d',
    'caee33b5147b5c230602bb3988881f7154647748b765a87613ac26a2142f6269',
  ],
  [
    'mcp-2a3e1e400d2e5678d8fd6536fed9f35fe9ef770fc591ea33176806e3dd996a69',
    '6171e6572c95933167f63afd4b4382fa59e16ebfd1ab1a5f8a18035cea495a82',
    'e1366c478568ce5af540cc23c06df151c6c6fd494986ba1dce2846334af5bfcb',
    '154f51768e3c99e467018323f804c924aade2b36498c9c6079860ae2b788bd54',
  ],
  [
    'mcp-a1d3319a4fab042ef890080e4d495c6bc316f03e93fa7b1d3ebe095f732cc050',
    'c1eabc76a3fe84d6a34d7ec9fddbedad73f5815fdf1d6eaab100237bb89959f2',
    'e968e2ea686d5158901b7a18a9c2651d75fb911eb1fbcd7b55c35f7f404f2157',
    '972b63086822caeb610ad8ba32e450d8db338b737f87719f308d4d99abf0dad3',
  ],
] as const;

it('preserves historical snapshot bytes across all six tool plugin mount orders', async () => {
  vi.mocked(openMcpServer).mockImplementation(async (server) => ({
    bindings: [remote(server, 'z'), remote(server, 'a')],
    close: async () => {},
  }));
  const mountOrders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  const registration = vi.spyOn(Registry.prototype, 'register');
  const representativeTools = ['search_files', 'read_tool_result', 'mcp_alpha_a'];
  let first: string[][] | undefined;
  for (const order of mountOrders) {
    registration.mockClear();
    const [core, manager, ...contributors] = createToolPlugins(root, {
      config,
      trustedConfig: true,
      hash,
      resultReader: reader,
    });
    const host = await startRequiredPlugins(createPluginContext(), [
      core!,
      manager!,
      ...order.map((i, turns) => ({
        ...contributors[i]!,
        async apply(ctx: Context, signal: AbortSignal) {
          // Let each plugin publish its discovery before starting the next contributor.
          for (let turn = 0; turn < turns; turn++) await new Promise<void>((done) => setImmediate(done));
          await contributors[i]!.apply(ctx, signal);
        },
      })),
    ]);
    try {
      expect(
        registration.mock.calls
          .map(([{ name }]) => name)
          .filter((name) => representativeTools.includes(name)),
      ).toEqual(order.map((i) => representativeTools[i]));
      const tools = host.ctx.saturnTools;
      const current = tools.defaultVersion({ ...defaultCapabilities, tools: true });
      expect(current).toMatch(/^mcp-/);
      expect(current).not.toBe(historical.at(-1)![0]);
      const currentSnapshot = await tools.registry.snapshot({ toolSetVersion: current } as RunConfig);
      expect(currentSnapshot.definitions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'shell', version: '3' }),
          expect.objectContaining({ name: 'read_file', version: '6' }),
          expect.objectContaining({ name: 'write_file', version: '3' }),
          expect.objectContaining({ name: 'edit_file', version: '5' }),
          expect.objectContaining({ name: 'glob', version: '1' }),
          expect.objectContaining({ name: 'grep', version: '2' }),
          expect.objectContaining({ name: 'apply_patch', version: '1' }),
        ]),
      );
      const mcpVersions = (await tools.pluginToolVersions()).filter(
        (version) => version.startsWith('mcp-') && !isCompactToolSet(version),
      );
      const phaseTwo = await tools.registry.snapshot({ toolSetVersion: mcpVersions.at(-2)! } as RunConfig);
      expect(phaseTwo.definitions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'shell', version: '1' }),
          expect.objectContaining({ name: 'grep', version: '1' }),
          expect.objectContaining({ name: 'start_process', version: '3' }),
        ]),
      );
      const currentConfig = { modeRef: 'default@1', toolSetVersion: current } as RunConfig;
      const admitted = tools.freeze(currentConfig, undefined, false, { admission: true });
      expect(currentSnapshot.definitions).toContainEqual(
        expect.objectContaining({ name: 'write_process', version: '1', supportsReconcile: false }),
      );
      const writeProcess = admitted.toolSnapshot?.definitions.find(({ name }) => name === 'write_process');
      expect(writeProcess).toMatchObject({ version: '2', supportsReconcile: true });
      expect(admitted.pluginBindings.tools).toContainEqual(
        expect.objectContaining({ name: 'write_process', version: '2' }),
      );
      await expect(tools.registry.resolveFrozen(writeProcess!)).resolves.toMatchObject({
        handler: { reconcile: expect.any(Function) },
      });
      expect(currentSnapshot.definitions).not.toContainEqual(
        expect.objectContaining({ name: 'ask_operator' }),
      );
      expect(tools.freeze(currentConfig).pluginBindings.tools).not.toContainEqual(
        expect.objectContaining({ name: 'ask_operator' }),
      );
      expect(admitted.toolSnapshot?.definitions).toContainEqual(
        expect.objectContaining({ name: 'ask_operator', version: '1' }),
      );
      expect(admitted.toolSnapshot?.definitions.map(({ name }) => name)).not.toEqual(
        expect.arrayContaining(['apply_patch', 'edit_file']),
      );
      const spawn = admitted.toolSnapshot?.definitions.find(({ name }) => name === 'spawn_team');
      expect(spawn).toMatchObject({ version: '9', inputSchema: { required: ['members'] } });
      expect(spawn?.inputSchema).not.toHaveProperty('properties.members.items.properties.task.maxLength');
      const old = await tools.registry.resolve('spawn_team', '5');
      expect(old.definition.inputSchema).toHaveProperty(
        'properties.members.items.properties.task.maxLength',
        8000,
      );
      await expect(tools.registry.resolveFrozen(old.definition)).resolves.toHaveProperty(
        'definition',
        old.definition,
      );
      expect(spawn?.inputSchema).not.toHaveProperty('properties.members.maxItems');
      expect(spawn?.inputSchema).not.toHaveProperty('properties.concurrency.maximum');
      await expect(tools.registry.resolveFrozen(spawn!)).resolves.toHaveProperty('definition', spawn);
      expect(tools.mcpServers).toEqual([
        { id: 'alpha', discovery: 'ready', toolCount: 2 },
        { id: 'zeta', discovery: 'ready', toolCount: 2 },
      ]);
      const serialized: string[][] = [[JSON.stringify(currentSnapshot)]];
      for (const [toolSetVersion, ...expected] of historical) {
        const base = { modeRef: 'default@1', toolSetVersion } as RunConfig;
        const parent = { ...base, team, ...tools.freeze({ ...base, team }, undefined, true) };
        const worker = (await tools.freezeWorker(parent, team)).toolSnapshot;
        const historicalWorker = (await tools.freezeWorker(base, team)).toolSnapshot;
        expect(JSON.stringify(historicalWorker)).toBe(JSON.stringify(worker));
        const models = [await tools.registry.snapshot(base), parent.toolSnapshot, worker];
        if (toolSetVersion !== 'data-review')
          expect(parent.toolSnapshot?.definitions.slice(0, worker?.definitions.length)).toEqual(
            worker?.definitions,
          );
        const actual = models.map((snapshot) => JSON.stringify(snapshot));
        expect(actual.map(bytes), toolSetVersion).toEqual(expected);
        if (toolSetVersion === '6') {
          const oldSnapshots = await Promise.all(
            models.map(async (snapshot) => ({
              ...snapshot,
              definitions: await Promise.all(
                snapshot!.definitions.map(async (definition) => {
                  const version = oldProcessVersions.get(definition.name);
                  if (!version) return definition;
                  const { definition: old } = await tools.registry.resolve(definition.name, version);
                  const restored = structuredClone(definition.inputSchema);
                  const args = (restored.properties as { args: { maxItems: number } }).args;
                  expect(args.maxItems).toBe(128);
                  args.maxItems = 32;
                  expect({ ...definition, version, inputSchema: restored }).toEqual(old);
                  return old;
                }),
              ),
            })),
          );
          expect(oldSnapshots.map((snapshot) => bytes(JSON.stringify(snapshot)))).toEqual(previousV6);
        }
        serialized.push(actual);
      }
      if (first) expect(serialized).toEqual(first);
      first ??= serialized;
    } finally {
      await host.dispose();
    }
  }
  registration.mockRestore();
});

it('pins compact role and edit choices while retaining old workspace bindings', async () => {
  const host = await startRequiredPlugins(
    createPluginContext(),
    createToolPlugins(root, {
      config: { workspaceTools: true },
      trustedConfig: true,
      hash,
      resultReader: reader,
    }),
  );
  try {
    const tools = host.ctx.saturnTools;
    const config = {
      modeRef: 'default@1',
      toolSetVersion: tools.defaultVersion(defaultCapabilities),
    } as RunConfig;
    const names = (selection: ReturnType<typeof tools.freeze>) =>
      selection.pluginBindings.tools.map(({ name }) => name);
    const main = tools.freeze(config, { role: 'main' }, false, { admission: true, operatorRequests: false });
    expect(names(main)).toEqual(
      expect.arrayContaining(['read_file', 'glob', 'grep', 'edit_file', 'write_file', 'shell', 'spawn_team']),
    );
    for (const name of [
      'apply_patch',
      'list_dir',
      'run_process',
      'start_process',
      'run_readonly_command',
      'todo_write',
    ])
      expect(names(main)).not.toContain(name);
    await expect(tools.registry.verifyBound({ ...config, ...main })).resolves.toBeUndefined();

    const patchConfig: RunConfig = {
      ...config,
      contextExtensions: {
        skills: [],
        mode: {
          ref: config.modeRef,
          instructions: '',
          editStrategy: 'patch',
          toolRoles: { worker: { allowedTools: ['read_file', 'glob', 'grep'] } },
        },
      },
    };
    const patch = names(tools.freeze(patchConfig));
    expect(patch).toContain('apply_patch');
    expect(patch).not.toContain('edit_file');
    expect(patch).not.toContain('write_file');
    expect(names(tools.freeze(patchConfig, { role: 'worker' })).sort()).toEqual([
      'glob',
      'grep',
      'read_file',
    ]);

    expect((await tools.registry.snapshot({ ...config, toolSetVersion: '9' })).definitions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'read_file', version: '5' }),
        expect.objectContaining({ name: 'write_file', version: '2' }),
        expect.objectContaining({ name: 'list_dir', version: '1' }),
        expect.objectContaining({ name: 'apply_patch', version: '1' }),
      ]),
    );
  } finally {
    await host.dispose();
  }
});
