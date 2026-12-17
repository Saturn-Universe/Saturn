import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import {
  buildCoreSystemPrompt,
  buildEnvironmentContext,
  buildExecutionPolicyPrompt,
  buildPlannerModeInstructions,
} from '@saturn-universe/context';
import type {
  CommandId,
  ContextProvider,
  EventPosition,
  HostCommand,
  ModelRef,
  ProviderProfile,
  RunId,
  SessionId,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { askOperatorToolName, teamNotifyParentToolName } from '@saturn-universe/tools';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import * as envProbe from '../apps/runtime-host/src/env-probe.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const bytes = (text: string) => createHash('sha256').update(text).digest('hex');
const content = [{ type: 'text', text: 'Say hello.' }] as const;
type SubmitInput = Extract<HostCommand, { type: 'run.submit' }>['input'];
type RuntimeOptions = NonNullable<Parameters<typeof composeRuntime>[2]>;
type HostPlugin = NonNullable<RuntimeOptions['hostPlugins']>[number];
const fixtureEnvironment = {
  platform: 'linux',
  arch: 'x64',
  pathSep: '/',
  workspaceRoot: '/stage2-fixture',
  availableReadonlyCommands: ['git'],
  missingReadonlyCommands: ['tree'],
  availableRuntimes: ['node'],
} as const;
const fixtureSnapshot = { isGitRepo: false, workspaceEntries: ['fixture.md'] };
const staticCore = [buildCoreSystemPrompt(), buildExecutionPolicyPrompt()];
const environmentContext = buildEnvironmentContext({ ...fixtureEnvironment, ...fixtureSnapshot });
const mcpEnvironmentContext = buildEnvironmentContext({
  ...fixtureEnvironment,
  ...fixtureSnapshot,
  mcpServers: [{ id: 'ledger', discovery: 'ready', toolCount: 1 }],
});
const guidanceProviders = ['workspace-tool-guidance', 'process-tool-guidance', 'agent-tool-guidance'];
const builtinProviders = ['core', 'tools', ...guidanceProviders, 'team-guidance', 'session', 'skills-index'];

async function setup(
  respond: Parameters<typeof modelFixture>[0],
  {
    mcp = false,
    hostPlugins,
    counterApproval = 'allow',
    platform = 'linux',
    mode,
    webSearch,
  }: {
    mcp?: boolean;
    hostPlugins?: RuntimeOptions['hostPlugins'];
    counterApproval?: 'allow' | 'ask';
    platform?: NodeJS.Platform;
    mode?: string;
    webSearch?: { enabled?: boolean; fetch_enabled?: boolean };
  } = {},
) {
  const root = await mkdtemp(path.resolve('.tmp/cordis-stage2-'));
  const rootUri = pathToFileURL(root).href;
  const ledger = path.join(root, 'ledger.txt');
  const fixture = await modelFixture(respond);
  const snapshot = vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValue(fixtureSnapshot);
  vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
    ...fixtureEnvironment,
    platform,
  });
  vi.stubEnv('SATURN_HOME', path.join(root, 'home'));
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  vi.stubEnv('STAGE2_FIXTURE_KEY', 'stage2-test-only-key');
  vi.stubEnv('STAGE2_EXTENSION_KEY', 'stage2-extension-test-key');
  const configFile = path.join(root, 'config.toml');
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'fixture',
    workspace_tools: true,
    ...(webSearch && {
      web_search: {
        provider: 'custom',
        base_url: 'https://search-fixture.example.test/query',
        api_key_env: 'STAGE2_WEB_KEY',
        ...webSearch,
      },
    }),
    modes: {
      'planner@1': { instructions: buildPlannerModeInstructions(true) },
      'read-file-only@1': { instructions: 'Inspect the file.', allowed_tools: ['read_file'] },
      'readonly-command-only@1': {
        instructions: 'Inspect the workspace.',
        allowed_tools: ['run_readonly_command'],
      },
      'short-process-only@1': { instructions: 'Verify the result.', allowed_tools: ['run_process'] },
    },
    run_defaults: { mode_ref: 'default@1' },
    counter: { approval: counterApproval, reconcile: true },
    profiles: {
      fixture: {
        provider_id: 'fixture',
        revision: '1',
        codec_version: 1,
        base_url: fixture.baseURL,
        model_id: 'fixed',
        credential_ref: 'env:STAGE2_FIXTURE_KEY',
        capabilities: fixture.profile.models.fixed,
      },
    },
    ...(mcp && {
      mcp_servers: {
        ledger: {
          transport: 'stdio',
          command: process.execPath,
          args: [path.resolve('tests/fixtures/mcp-ledger.mjs'), ledger],
        },
      },
    }),
  });
  let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
  async function closeHost() {
    try {
      await host?.close();
    } finally {
      await store?.close();
      host = undefined;
      store = undefined;
    }
  }
  async function restart() {
    await closeHost();
    store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
    host = await composeRuntime(store, root, {
      configFile,
      ...(hostPlugins && { hostPlugins }),
      ...(mode && { mode }),
    });
  }
  async function close() {
    try {
      await closeHost();
    } finally {
      await fixture.close();
    }
  }
  const send = (command: HostCommand) =>
    host!.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    });
  try {
    await writeFile(configFile, formatProviderCatalog(catalog));
    await restart();
    const { workspaceId } = (await send({ type: 'workspace.create', rootUri })) as {
      workspaceId: WorkspaceId;
    };
    return {
      fixture,
      ledger,
      snapshot,
      send,
      restart,
      close,
      recover: () => host!.recover(),
      get store() {
        return store!;
      },
      async session() {
        return (
          (await send({ type: 'session.create', workspaceId, title: 'Stage 2' })) as { sessionId: SessionId }
        ).sessionId;
      },
      submit(sessionId: SessionId, input?: Partial<SubmitInput>) {
        return send({
          type: 'run.submit',
          input: { workspaceId, sessionId, content: [...content], ...input },
        }) as Promise<{ runId: RunId; turnId: TurnId }>;
      },
      waitFor: (runId: RunId, status: string) =>
        expect.poll(async () => (await store!.stateReader.run(runId)).status, { timeout: 8000 }).toBe(status),
      async approve(turnId: TurnId, resume = true) {
        const [call] = await store!.toolReader.pending(turnId);
        await send({
          type: 'tool.approval.resolve',
          resume,
          decision: {
            approvalId: call!.approval!.request.approvalId,
            toolCallId: call!.call.id,
            approved: true,
            decidedBy: 'fixture',
            decidedAt: new Date().toISOString(),
            reason: 'Approved in fixture',
          },
        });
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

const extensionModel: ModelRef = {
  modelId: 'extension-fixed',
  providerId: 'stage2-extra',
  profileRef: 'stage2-extra@1',
};
const extensionPrompt = 'Extension context retained by this Run.';

function extensionProvider(
  id: string,
  phase: ContextProvider['phase'],
  priority: number,
  prompt: string,
  onCollect?: (id: string) => void,
): ContextProvider {
  return {
    id,
    phase,
    priority,
    version: '1',
    required: true,
    timeoutMs: 1000,
    async collect() {
      onCollect?.(id);
      return {
        providerId: id,
        version: '1',
        background: [],
        tools: [],
        relevantTurnIds: [],
        prompt: [
          { id, text: prompt, source: id, priority, authority: 'configured_instruction', required: true },
        ],
      };
    },
  };
}

async function setupExtensions() {
  const capture = vi.fn<HostPlugin['apply']>();
  const f = await setup(
    (body, index) => ({
      response: nativeResponse(index === 0 ? [callItem('counter', '{"delta":1}', 'count')] : undefined, {
        model: String(body.model),
        id: `resp_${index}`,
      }),
    }),
    {
      counterApproval: 'ask',
      hostPlugins: [
        { name: 'capture-stage2-services', inject: ['saturnModel', 'saturnContext'], apply: capture },
      ],
    },
  );
  const profile: ProviderProfile = {
    ...f.fixture.profile,
    id: extensionModel.providerId,
    apiKeyRef: 'env:STAGE2_EXTENSION_KEY',
    credentialScopeRef: 'env:STAGE2_EXTENSION_KEY',
    headers: { 'x-extension-key': { kind: 'secret_ref', ref: 'env:STAGE2_EXTENSION_KEY' } },
    models: { [extensionModel.modelId]: f.fixture.profile.models.fixed! },
  };
  return {
    ...f,
    get store() {
      return f.store;
    },
    get services() {
      return capture.mock.calls.at(-1)![0];
    },
    profile,
  };
}

it('pins dynamic model and context contributions, orders context, and keeps a paused Run on its frozen versions', async () => {
  const f = await setupExtensions();
  const collectOrder: string[] = [];
  const collect = (id: string) => collectOrder.push(id);
  try {
    const { saturnModel, saturnContext } = f.services;
    const stopProfile = saturnModel.registerProfile(f.profile);
    const stops = [
      extensionProvider('z-extension', 'extensions', 90, extensionPrompt, collect),
      extensionProvider('b-mode', 'mode', 5, 'Mode B', collect),
      extensionProvider('a-mode', 'mode', 5, 'Mode A', collect),
      extensionProvider('priority-mode', 'mode', 10, 'Higher priority mode', collect),
    ].map(saturnContext.registerProvider);
    const { runId, turnId } = await f.submit(await f.session(), { model: extensionModel });
    await f.waitFor(runId, 'paused');
    const { config } = await f.store.environmentReader.load(runId);
    expect(config.pluginBindings?.modelProvider).toEqual({
      profileRef: extensionModel.profileRef,
      providerId: extensionModel.providerId,
      revision: '1',
      compatibilityKey: config.providerBinding?.compatibilityKey,
    });
    const providerOrder = ['priority-mode', 'a-mode', 'b-mode', 'z-extension'];
    expect(config.pluginBindings?.contextProviders).toEqual(
      [
        'core',
        'priority-mode',
        'a-mode',
        'b-mode',
        ...builtinProviders.slice(1, -1),
        'z-extension',
        'skills-index',
      ].map((id) => ({
        id,
        version: '1',
        ...(id === 'team-guidance' ? { scopeKey: 'role:main' } : {}),
      })),
    );
    expect(collectOrder).toEqual(providerOrder);
    const [first] = f.fixture.requests;
    expect(first!.body.model).toBe(extensionModel.modelId);
    expect(first!.headers.authorization).toBe('Bearer stage2-extension-test-key');
    expect(first!.headers['x-extension-key']).toBe('stage2-extension-test-key');
    expect(String(first!.body.instructions).split('\n\n').slice(2, 7)).toEqual([
      extensionPrompt,
      expect.stringContaining('saturn-guide [builtin]'),
      'Higher priority mode',
      'Mode A',
      'Mode B',
    ]);

    stopProfile();
    stopProfile();
    for (const stop of stops) stop();
    expect(saturnContext.listProviders().map(({ id }) => id)).toEqual(builtinProviders);
    const sessionId = await f.session();
    await expect(f.submit(sessionId, { model: extensionModel })).rejects.toMatchObject({
      code: 'PLUGIN_INACTIVE',
    });
    const next = await f.submit(sessionId);
    await f.waitFor(next.runId, 'completed');
    expect(
      (await f.store.environmentReader.load(next.runId)).config.pluginBindings?.contextProviders,
    ).toEqual(
      builtinProviders.map((id) => ({
        id,
        version: '1',
        ...(id === 'team-guidance' ? { scopeKey: 'role:main' } : {}),
      })),
    );
    expect(f.fixture.requests[1]!.body.model).toBe('fixed');
    expect(f.fixture.requests[1]!.body.instructions).not.toContain(extensionPrompt);

    await f.approve(turnId);
    await f.waitFor(runId, 'completed');
    const resumed = f.fixture.requests[2]!;
    expect(f.fixture.requests).toHaveLength(3);
    expect(resumed.body.model).toBe(extensionModel.modelId);
    expect(resumed.body.instructions).toBe(first!.body.instructions);
    expect(hasOutput(resumed.body, 'count')).toBe(true);
    expect(collectOrder).toEqual([...providerOrder, ...providerOrder]);
  } finally {
    await f.close();
  }
});

it.each(['model', 'context'] as const)(
  'blocks a restart with missing %s bindings and preserves approval evidence',
  async (missing) => {
    const f = await setupExtensions();
    const provider = extensionProvider('restart-context', 'extensions', 1, extensionPrompt);
    try {
      f.services.saturnModel.registerProfile(f.profile);
      f.services.saturnContext.registerProvider(provider);
      const { runId, turnId } = await f.submit(await f.session(), { model: extensionModel });
      await f.waitFor(runId, 'paused');
      const [tool] = await f.store.toolReader.pending(turnId);
      const callId = tool!.call.id;
      await f.approve(turnId, false);
      const beforeTool = await f.store.toolReader.read(callId);
      expect(beforeTool.approval?.status).toBe('approved');
      const beforePosition = (await f.store.stateReader.run(runId)).throughPosition;
      const evidence = () => f.store.readRunPage(runId, '0' as EventPosition, beforePosition, 100);
      const beforeEvents = await evidence();
      const { config } = await f.store.environmentReader.load(runId);

      await f.restart();
      const { saturnModel, saturnContext } = f.services;
      if (missing === 'model') saturnContext.registerProvider(provider);
      else saturnModel.registerProfile(f.profile);
      await f.recover();
      const unavailable = {
        code: 'PLUGIN_VERSION_UNAVAILABLE',
        message: expect.stringContaining(
          missing === 'model' ? extensionModel.profileRef : 'restart-context@1',
        ),
      };
      await expect
        .poll(() => f.store.stateReader.run(runId))
        .toMatchObject({ status: 'paused', pluginBlock: unavailable });
      const resume = () => f.send({ type: 'run.resume', runId });
      await expect(resume()).rejects.toMatchObject(unavailable);
      expect(await f.store.toolReader.read(callId)).toEqual(beforeTool);
      expect(await evidence()).toEqual(beforeEvents);
      expect((await f.store.environmentReader.load(runId)).config).toEqual(config);
      expect(f.fixture.requests).toHaveLength(1);

      if (missing === 'model') saturnModel.registerProfile(f.profile)();
      else saturnContext.registerProvider(provider)();
      await resume();
      await f.waitFor(runId, 'completed');
      expect((await f.store.stateReader.run(runId)).pluginBlock).toBeUndefined();
      expect((await f.store.toolReader.read(callId)).approval).toEqual(beforeTool.approval);
      expect(f.fixture.requests).toHaveLength(2);
      expect(f.fixture.requests[1]!.body.instructions).toBe(f.fixture.requests[0]!.body.instructions);
    } finally {
      await f.close();
    }
  },
  20000,
);

type WireTools = {
  name: string;
  parameters?: {
    required?: string[];
    properties?: {
      args?: { maxItems: number };
      wait_ms?: { maximum: number };
      yield_ms?: { type: string; minimum: number; maximum?: number };
      literal?: { type: string };
      concurrency?: { maximum?: number };
      members?: {
        maxItems?: number;
        items?: {
          required?: string[];
          properties?: {
            task?: { maxLength?: number; description?: string };
            providerId?: unknown;
            modelId?: unknown;
            limits?: unknown;
          };
        };
      };
    };
  };
}[];
const toolsOf = (body: Record<string, unknown>) => body.tools as WireTools;

it('registers Host web tools for opted-in runs and preserves tool bytes without a key or configuration', async () => {
  const settings: {
    config?: { enabled?: boolean; fetch_enabled?: boolean };
    key: string | undefined;
    names: string[];
  }[] = [
    { key: 'fixture-web-key', names: [] },
    { config: {}, key: undefined, names: [] },
    { config: { enabled: false }, key: 'fixture-web-key', names: [] },
    { config: { fetch_enabled: false }, key: 'fixture-web-key', names: ['web_search'] },
    { config: {}, key: 'fixture-web-key', names: ['web_search', 'web_fetch'] },
  ];
  const nativeFetch = globalThis.fetch;
  const mockSearch = vi.fn(async () =>
    Response.json([{ title: 'Fixture', url: 'https://example.test', snippet: 'Public summary' }]),
  );
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    if (String(input) === 'https://search-fixture.example.test/query') {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-web-key');
      return mockSearch();
    }
    return nativeFetch(input, init);
  });
  let baseline: string | undefined;
  for (const { config, key, names } of settings) {
    vi.stubEnv('STAGE2_WEB_KEY', key);
    const f = await setup(
      (body) => ({
        response:
          names.length && !hasOutput(body, 'fixture-search')
            ? nativeResponse([callItem('web_search', '{"query":"documentation"}', 'fixture-search')])
            : nativeResponse([textItem('Done', 'final_answer', 'done')]),
      }),
      config ? { webSearch: config } : {},
    );
    try {
      const { runId } = await f.submit(await f.session(), { permissionMode: 'strict' });
      await f.waitFor(runId, 'completed');
      const definitions = toolsOf(f.fixture.requests[0]!.body);
      expect(definitions.map(({ name }) => name).filter((name) => name.startsWith('web_'))).toEqual(names);
      const toolBytes = bytes(JSON.stringify(definitions.filter(({ name }) => !names.includes(name))));
      baseline ??= toolBytes;
      expect(toolBytes).toBe(baseline);
      if (names.length) {
        expect(hasOutput(f.fixture.requests[1]!.body, 'fixture-search')).toBe(true);
        expect(JSON.stringify(f.fixture.requests[1]!.body)).toContain('Public summary');
      }
      expect(JSON.stringify(f.fixture.requests)).not.toContain('fixture-web-key');
    } finally {
      await f.close();
    }
  }
  expect(mockSearch).toHaveBeenCalledTimes(2);
}, 30_000);
const inputOf = (body: Record<string, unknown>) =>
  body.input as { type?: string; role?: string; call_id?: string }[];
const hasTool = (body: Record<string, unknown>, name: string) =>
  toolsOf(body).some((tool) => tool.name === name);
const hasOutput = (body: Record<string, unknown>, id: string) =>
  inputOf(body).some(({ type, call_id }) => type === 'function_call_output' && call_id === id);

// SHA-256 of the instructions and tools JSON values captured over HTTP.
const coreInstructions = '523e365918bc3a9e312a0607a0ef26574952ed5cd6d0f3a760ff2717b8a5c8f9';
const workerInstructions = '41b18b8b79c3334e675fb4f1971c060a43259a50e8e1fb87bf1b317ca897b250';
// The workspace tool set includes the current spawn_team schema at admission.
const workspaceTools = '6e7fb65d65bed5c429e332e2ae5530ac7f346a5089784e74919f8e2ec506d891';
const workerTools = '80a6568cc5c4dddc1bbfddf5403e69e87a07511f5cd9ed24ceee9a02b5121abd';
const normalizedV6Tools = {
  main: '3e172f64f473c882e09bb986701be62865de85fe40024a3eaa1e2cf74d78c7f9',
  worker: 'f5537fa19e501585309fea62ce5c721bc32f7bd2495d5b8a8d0bd7eb37a0cc12',
};
const plannerInstructions = 'e11e264d2e707b9923b1f21264622e4b9e2eea4f64c889882c653eca6be1634d';
const plannerTools = '97a5a786181788ff54484a3520178a4ee9e240290febcc4863524ec8bba9e817';
const legacyPlannerTools = 'd4caea34281002ccc57a8a2aab4aac35a010d5a8ae344e2c71aa625783662172';
const toolTurn = [
  'user',
  'user function_call function_call_output',
  'user function_call function_call_output assistant user',
];

function restoreLegacyTeamSchema(tools: WireTools, name: 'spawn_team' | 'submit_plan') {
  const parameters = tools.find((tool) => tool.name === name)!.parameters!;
  const properties = parameters.properties!;
  const { concurrency, members } = properties;
  expect(concurrency).toBeDefined();
  expect(members).toBeDefined();
  expect(concurrency).not.toHaveProperty('maximum');
  expect(members).not.toHaveProperty('maxItems');
  if (name === 'spawn_team') {
    const member = members!.items!;
    expect(parameters.required).toEqual(['members']);
    parameters.required = ['reason', 'members'];
    const task = member.properties!.task!;
    expect(task).not.toHaveProperty('maxLength');
    delete task.description;
    task.maxLength = 8000;
    const { providerId, modelId, limits } = member.properties!;
    expect(providerId).toMatchObject({ type: 'string', minLength: 1, maxLength: 200 });
    expect(modelId).toMatchObject({ type: 'string', minLength: 1, maxLength: 200 });
    expect(limits).toMatchObject({
      type: 'object',
      properties: {
        maxTotalTokens: { type: 'integer', minimum: 0 },
        maxTurns: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    });
    expect(limits).not.toHaveProperty('required');
    expect(member.required).toEqual(['id', 'task']);
    delete member.properties!.providerId;
    delete member.properties!.modelId;
    delete member.properties!.limits;
  }
  concurrency!.maximum = 16;
  // The historical wire hash includes the position of maxItems before items.
  const { items, ...schema } = members!;
  properties.members = { ...schema, maxItems: 15, items: items! };
}

it.each([
  {
    mode: 'read-file-only@1',
    tool: 'read_file',
    guide: 'Workspace files: Prefer structured tools (read_file)',
    windows: false,
  },
  {
    mode: 'readonly-command-only@1',
    tool: 'run_readonly_command',
    guide: 'Use run_readonly_command only for allowlisted commands',
    windows: true,
  },
  {
    mode: 'short-process-only@1',
    tool: 'run_process',
    guide: 'Process lifecycle: Use run_process only for synchronous commands of 30 seconds or less.',
    windows: false,
  },
])('limits a 6 request and its guidance to $tool in $mode', async ({ mode, tool, guide, windows }) => {
  const f = await setup(() => ({ response: nativeResponse() }), { platform: 'win32', mode });
  try {
    const { runId } = await f.submit(await f.session(), {
      config: { toolSetVersion: '6', modeRef: mode },
      teamHint: { force: true },
    });
    await f.waitFor(runId, 'completed');
    const { body } = f.fixture.requests[0]!;
    expect(toolsOf(body).map(({ name }) => name)).toEqual([tool]);
    const sections = String(body.instructions).split('\n\n');
    expect(body.instructions).not.toContain('<available_skills>');
    expect(sections).toHaveLength(5);
    expect(sections.slice(0, 2)).toEqual(staticCore);
    expect(sections[3]).toContain(guide);
    expect(sections[3]?.includes('Never invoke Linux ELF binaries or /usr/bin/* paths directly.')).toBe(
      windows,
    );
    for (const hidden of [
      'list_dir',
      'read_file',
      'search_files',
      'write_file',
      'edit_file',
      'apply_patch',
      'run_readonly_command',
      'run_process',
      'start_process',
      'read_process',
      'write_process',
      'stop_process',
      'spawn_team',
      'todo_write',
      'read_tool_result',
    ].filter((name) => name !== tool))
      expect(body.instructions).not.toContain(hidden);
  } finally {
    await f.close();
  }
});

it.each(['single', 'team', 'planner', 'mcp'] as const)(
  'preserves the %s Responses request sequence and prefix bytes',
  async (mode) => {
    const calls = new Map<unknown, number>();
    let previousMcpToolSet: string | undefined;
    const readHistoricalMcpToolSet: HostPlugin = {
      name: 'read-historical-mcp-tool-set',
      inject: ['saturnTools'],
      async apply(ctx) {
        const versions = await ctx.saturnTools.pluginToolVersions();
        previousMcpToolSet = versions.filter((version) => /^mcp-[0-9a-f]+$/.test(version)).at(-1);
        expect(previousMcpToolSet).toBeDefined();
      },
    };
    const f = await setup(
      (body) => {
        const key = body.prompt_cache_key;
        const attempt = (calls.get(key) ?? 0) + 1;
        calls.set(key, attempt);
        const role = hasTool(body, 'submit_plan')
          ? 'planner'
          : !hasTool(body, 'spawn_team')
            ? 'worker'
            : 'main';
        const call =
          role === 'planner' && !hasOutput(body, 'plan')
            ? callItem(
                'submit_plan',
                '{"decision":"single","reason":"Simple greeting","plan_summary":"Say hello"}',
                'plan',
              )
            : mode === 'team' && role === 'main' && attempt === 1
              ? callItem(
                  'spawn_team',
                  '{"reason":"Check the greeting","members":[{"id":"helper","parent":"main","task":"Check hello"}]}',
                  'spawn',
                )
              : mode === 'mcp' && attempt === 1
                ? callItem('mcp_ledger_record', '{"message":"stage2"}', 'ledger')
                : mode === 'single' && attempt === 1
                  ? callItem('counter', '{"delta":1}', 'count')
                  : undefined;
        return {
          response: nativeResponse([call ?? textItem('Hello', 'final_answer', `text_${attempt}`)], {
            id: `resp_${role}_${attempt}`,
          }),
        };
      },
      {
        ...(mode === 'mcp' ? { mcp: true, hostPlugins: [readHistoricalMcpToolSet] } : {}),
        ...(mode === 'planner' ? { mode: 'planner@1' } : {}),
      },
    );
    try {
      const session = await f.session();
      for (let turn = 0; turn < 2; turn++) {
        // Exercise the existing Planner tool set and prompt through Host admission.
        const run = await f.submit(
          session,
          mode === 'planner'
            ? {
                config: { toolSetVersion: 'planner', modeRef: 'planner@1' },
                permissionMode: 'default',
              }
            : mode === 'mcp'
              ? { config: { toolSetVersion: previousMcpToolSet! }, permissionMode: 'default' }
              : { config: { toolSetVersion: '6' } },
        );
        if (mode === 'mcp' && turn === 0) {
          await f.waitFor(run.runId, 'paused');
          await f.approve(run.turnId);
          await f.waitFor(run.runId, 'completed');
        } else {
          await f.waitFor(run.runId, 'completed');
        }
        f.snapshot.mockResolvedValue({
          isGitRepo: true,
          gitBranch: 'changed',
          workspaceEntries: ['changed.md'],
        });
      }
      expect(f.snapshot).toHaveBeenCalledOnce();
      if (mode === 'mcp') {
        expect(await readFile(f.ledger, 'utf8')).toBe('stage2\n');
        expect(toolsOf(f.fixture.requests[0]!.body).map(({ name }) => name)).toEqual(
          expect.arrayContaining(['glob', 'grep', 'mcp_ledger_record']),
        );
      }
      const signatures = f.fixture.requests.map(({ raw, body, method, url }) => {
        expect(method).toBe('POST');
        expect(url).toBe('/custom/v1/responses');
        const instructions = JSON.stringify(body.instructions);
        const tools = JSON.stringify(body.tools);
        expect(raw).toContain(`"instructions":${instructions}`);
        expect(raw).toContain(`"tools":${tools}`);
        const role = hasTool(body, 'submit_plan')
          ? 'planner'
          : hasTool(body, 'spawn_team')
            ? 'main'
            : 'worker';
        const currentTools = toolsOf(body);
        if (role !== 'main') expect(hasTool(body, 'saturn_inspect')).toBe(false);
        // A restricted Mode must never advertise a skill it cannot load.
        expect(String(body.instructions).includes('saturn-guide [builtin]')).toBe(hasTool(body, 'skill'));
        const operator = currentTools.find(({ name }) => name === askOperatorToolName);
        if (mode === 'planner' || mode === 'mcp') {
          expect(operator?.parameters).toMatchObject({
            type: 'object',
            required: ['kind', 'prompt'],
            additionalProperties: false,
            properties: {
              kind: { enum: ['text', 'external', 'choice'] },
              prompt: { type: 'string', minLength: 1, maxLength: 4000 },
              options: { type: 'array', minItems: 2, maxItems: 12 },
            },
          });
        } else {
          expect(operator).toBeUndefined();
        }
        if ((mode === 'single' || mode === 'team') && role !== 'planner') {
          // The old prefix predates the notification tool and the bundled guide.
          expect(hasTool(body, teamNotifyParentToolName)).toBe(role === 'worker');
          const restored = structuredClone(
            currentTools.filter(({ name }) => name !== teamNotifyParentToolName && name !== 'skill'),
          );
          for (const { name, parameters } of restored) {
            if (!['run_process', 'run_readonly_command', 'start_process'].includes(name)) continue;
            const args = parameters!.properties!.args!;
            expect(args.maxItems).toBe(128);
            args.maxItems = 32;
          }
          if (role === 'main') restoreLegacyTeamSchema(restored, 'spawn_team');
          expect(bytes(JSON.stringify(restored))).toBe(normalizedV6Tools[role]);
        }
        if (mode === 'mcp') {
          expect(
            currentTools.filter(({ name }) =>
              ['search_files', 'run_process', 'start_process'].includes(name),
            ),
          ).toEqual([]);
          const wait = currentTools.find(({ name }) => name === 'read_process')!.parameters!.properties!
            .wait_ms!;
          const task = currentTools.find(({ name }) => name === 'spawn_team')!.parameters!.properties!
            .members!.items!.properties!.task!;
          expect(wait.maximum).toBe(30000);
          expect(task).not.toHaveProperty('maxLength');
          expect(currentTools.find(({ name }) => name === 'shell')?.parameters?.properties?.yield_ms).toEqual(
            { type: 'integer', minimum: 0 },
          );
          expect(currentTools.find(({ name }) => name === 'grep')?.parameters?.properties?.literal).toEqual({
            type: 'boolean',
          });
        }
        if (mode === 'planner') {
          const restored = structuredClone(currentTools.filter(({ name }) => name !== askOperatorToolName));
          restoreLegacyTeamSchema(restored, 'submit_plan');
          expect(bytes(JSON.stringify(restored))).toBe(legacyPlannerTools);
        }
        const sections = String(body.instructions).split('\n\n');
        expect(sections.slice(0, 2)).toEqual(
          mode === 'planner' ? staticCore : [buildCoreSystemPrompt(), buildExecutionPolicyPrompt('standard')],
        );
        expect(sections.at(-1)).toBe(mode === 'mcp' ? mcpEnvironmentContext : environmentContext);
        expect(
          sections
            .filter((section) =>
              /^(Workspace files|Process lifecycle|Truncated results|Team delegation|Worker scope):/.test(
                section,
              ),
            )
            .map((section) => section.slice(0, section.indexOf(':'))),
        ).toEqual(
          role === 'planner'
            ? ['Workspace files', 'Truncated results']
            : [
                'Workspace files',
                'Process lifecycle',
                'Truncated results',
                role === 'main' ? 'Team delegation' : 'Worker scope',
              ],
        );
        expect(String(body.instructions).includes('Worker scope:')).toBe(role === 'worker');
        expect(String(body.instructions).includes('Team delegation:')).toBe(role === 'main');
        if (role === 'worker') {
          expect(body.instructions).not.toContain('spawn_team');
          expect(body.instructions).toContain('Incremental parent updates:');
        }
        return [
          role,
          inputOf(body)
            .map((item) => item.role ?? item.type)
            .join(' '),
          bytes(instructions),
          bytes(tools),
        ];
      });
      const [role, instructions, tools] =
        mode === 'planner'
          ? ['planner', plannerInstructions, plannerTools]
          : mode === 'mcp'
            ? ['main', signatures[0]![2], signatures[0]![3]]
            : ['main', coreInstructions, workspaceTools];
      const expected = toolTurn.map((input) => [role, input, instructions, tools]);
      if (mode === 'team') {
        // Spawning ends the main turn. The worker report is the next main input.
        expect(signatures).toEqual([
          expected[0],
          ['worker', 'user', workerInstructions, workerTools],
          ['main', 'user function_call function_call_output user', coreInstructions, workspaceTools],
          [
            'main',
            'user function_call function_call_output user assistant user',
            coreInstructions,
            workspaceTools,
          ],
        ]);
        const main = toolsOf(f.fixture.requests[0]!.body);
        const worker = toolsOf(f.fixture.requests.find(({ body }) => !hasTool(body, 'spawn_team'))!.body);
        const prefix = main.findIndex(
          (tool, index) => JSON.stringify(tool) !== JSON.stringify(worker[index]),
        );
        expect(prefix).toBe(12);
      } else {
        expect(signatures).toEqual(expected);
      }
    } finally {
      await f.close();
    }
  },
  30000,
);
