import { expect, it, vi } from 'vitest';
import { canonicalJson, COMPACTION_SUMMARY_MARKER } from '@saturn-universe/core';
import type {
  AgentId,
  AgentSessionId,
  ContextProvider,
  ContextRequest,
  ContextStateReader,
  EventId,
  EventPosition,
  HistorySelection,
  MessageId,
  ModelCapabilities,
  ProviderBinding,
  RunConfig,
  RunId,
  SessionId,
  SurfaceItem,
  TokenCounter,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import {
  buildCoreSystemPrompt,
  buildExecutionPolicyPrompt,
  buildPlannerModeInstructions,
  createContextComposer,
  createContextProviderRegistry,
  createHistoryBuilder,
  createPromptComposer,
  createTokenBudgetManager,
  createBuiltinProviders,
} from './index.js';
import { extensionProviders } from './extensions.js';

it('keeps core authority first and deterministically orders equally prioritized prompt sections', () => {
  const compose = createPromptComposer(canonicalJson);
  const sections = [
    {
      id: 'z',
      source: 'notes',
      authority: 'configured_instruction' as const,
      priority: 10,
      required: false,
      text: ' Z\r\n',
    },
    { id: 'core', source: 'core', authority: 'core' as const, priority: -10, required: true, text: 'Core' },
    {
      id: 'env',
      source: 'env-probe',
      authority: 'background' as const,
      priority: 1000,
      required: true,
      text: '<environment_context>Env</environment_context>',
    },
    {
      id: 'a',
      source: 'notes',
      authority: 'configured_instruction' as const,
      priority: 10,
      required: false,
      text: 'A',
    },
  ];
  expect(compose.compose(sections)).toEqual(compose.compose([...sections].reverse()));
  expect(compose.compose(sections).systemPrompt).toBe(
    'Core\n\nA\n\nZ\n\n<environment_context>Env</environment_context>',
  );
  expect(() => compose.compose([sections[0]!, sections[0]!])).toThrowError(
    expect.objectContaining({ code: 'PROVIDER_CONFLICT' }),
  );
});

it('reserves output and safety margin before calculating an available input budget', () => {
  const manager = createTokenBudgetManager();
  const capabilities: ModelCapabilities = {
    contextWindow: 1000,
    maxOutputTokens: 100,
    tools: false,
    parallelToolCalls: false,
    structuredOutput: false,
    streaming: false,
    images: false,
    files: false,
    responses: {
      store: 'supported',
      encryptedReasoning: 'not_emitted',
      encryptedContentInclude: 'not_needed',
      assistantPhase: 'not_emitted',
      reasoningModel: false,
      reasoningEfforts: [],
      reasoningSummary: false,
      reasoningContexts: [],
      instructionPlacement: 'instructions',
      parallelToolCallsParameter: false,
      truncation: 'explicit_disabled',
      metadataParameter: false,
    },
  };
  expect(
    manager.plan({ capabilities, remainingRunTokens: 400, desiredOutputTokens: 200, safetyMargin: 10 }),
  ).toMatchObject({
    outputTokens: 100,
    history: { maxInputTokens: 300, outputReserve: 100, safetyMargin: 10 },
  });
  expect(() =>
    manager.plan({ capabilities, remainingRunTokens: 0, desiredOutputTokens: 10, safetyMargin: 10 }),
  ).toThrowError(expect.objectContaining({ code: 'RUN_BUDGET_EXCEEDED' }));
});

it.each([
  [1_000_000, 384_000, 384_000, 131_072, 868_864],
  [1_000_000, 128_000, 128_000, 128_000, 871_936],
  [1_000_000, 384_000, 512, 512, 999_424],
  [4_096, 4_096, 4_096, 2_016, 2_016],
  [8192, 8127, 8127, 4064, 4064],
  [8192, 8128, 8128, 4064, 4064],
  [8192, 8191, 8191, 4064, 4064],
  [8192, 8192, 8192, 4064, 4064],
  [8192, 8191, 512, 512, 7616],
])(
  'plans shared-window output for context %i, model maximum %i, and requested output %i',
  (contextWindow, maxOutputTokens, desiredOutputTokens, outputTokens, maxInputTokens) => {
    expect(
      createTokenBudgetManager().plan({
        capabilities: { ...contextFixture().capabilities, contextWindow, maxOutputTokens },
        remainingRunTokens: Infinity,
        desiredOutputTokens,
        safetyMargin: 64,
      }),
    ).toMatchObject({
      outputTokens,
      history: { contextWindow, maxInputTokens, outputReserve: outputTokens },
    });
  },
);

function contextFixture(counter?: TokenCounter) {
  const agentSessionId = 'as-1' as AgentSessionId;
  const runId = 'r-1' as RunId;
  const turnId = 't-1' as TurnId;
  const capabilities: ModelCapabilities = {
    contextWindow: 4096,
    maxOutputTokens: 256,
    tools: true,
    parallelToolCalls: true,
    structuredOutput: false,
    streaming: false,
    images: false,
    files: false,
    responses: {
      store: 'supported',
      encryptedReasoning: 'not_emitted',
      encryptedContentInclude: 'not_needed',
      assistantPhase: 'not_emitted',
      reasoningModel: false,
      reasoningEfforts: [],
      reasoningSummary: false,
      reasoningContexts: [],
      instructionPlacement: 'instructions',
      parallelToolCallsParameter: false,
      truncation: 'explicit_disabled',
      metadataParameter: false,
    },
  };
  const binding: ProviderBinding = {
    profileId: 'p',
    profileRevision: '1',
    endpointFingerprint: 'ep',
    credentialScopeRef: 'cred',
    modelId: 'm',
    codecId: 'openai-responses',
    codecVersion: 1,
    compatibilityKey: 'compat',
    capabilityDigest: 'cap',
  };
  const config: RunConfig = {
    modeRef: 'm1',
    model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
    policyVersion: '1',
    toolSetVersion: '1',
    limits: {
      maxModelAttempts: 10,
      maxToolCalls: 10,
      maxSteps: 10,
      maxTotalTokens: 10000,
      wallTimeMs: 60000,
      modelTimeoutMs: 10000,
      toolTimeoutMs: 10000,
      maxParallelTools: 2,
    },
    retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
    responses: { storage: 'local_stateless' },
  };
  const builder = createHistoryBuilder({
    hash: canonicalJson,
    counter: counter ?? {
      async estimate() {
        return { inputTokens: 20, accuracy: 'conservative_estimate' as const };
      },
    },
    codecs: {
      get() {
        return {
          id: 'openai-responses',
          version: 1,
          decodeOutput: () => [],
          replayItem: () => ({ input: { type: 'message' }, removedOutputOnlyPaths: [] }),
        };
      },
    },
  });
  const reader: ContextStateReader = {
    async read() {
      return {
        generation: 1,
        throughPosition: '1' as EventPosition,
        planSummary: 'Step 1: read file. Step 2: patch.',
        surface: {
          agentSessionId,
          projectionVersion: 2,
          lastStreamSeq: 1,
          throughPosition: '1' as EventPosition,
          generation: 1,
          items: [
            {
              sourceEventId: 'ev-1' as import('@saturn-universe/core').EventId,
              orderSeq: 1,
              orderPart: 0,
              active: true,
              message: {
                id: 'msg-1' as import('@saturn-universe/core').MessageId,
                agentSessionId,
                runId,
                turnId,
                role: 'user',
                content: [{ type: 'text', text: 'Go' }],
              },
            },
          ],
          groups: [],
          continuations: [],
          pendingRequestIds: [],
        },
        runState: {
          runId,
          status: 'running',
          lastRunSeq: 1,
          throughPosition: '1' as EventPosition,
          activeTurnIds: [turnId],
          blockedTurnIds: [],
          unresolvedCallIds: [],
          modelAttempts: 0,
          toolCallsStarted: 0,
          stepsStarted: 0,
          chargedUsage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
          reservedTokens: 0,
        },
      };
    },
  };
  const dependencies = {
    reader,
    describe: {
      async describe() {
        return { binding, capabilities };
      },
    },
    builder,
    hash: canonicalJson,
  };
  const request: ContextRequest = {
    workspaceId: 'w-1' as WorkspaceId,
    sessionId: 's-1' as SessionId,
    runId,
    agentId: 'a-1' as AgentId,
    agentSessionId,
    turnId,
    config,
    signal: new AbortController().signal,
  };
  return { dependencies, request, capabilities };
}

async function compactedHistory(summaryCost = 1) {
  const { dependencies, request, capabilities } = contextFixture({
    async estimate({ messages }) {
      const inputTokens = messages.reduce(
        (total, message) =>
          total +
          ('sourceMessageId' in message ? (message.sourceMessageId === 'summary' ? summaryCost : 1) : 0),
        0,
      );
      return { inputTokens, accuracy: 'conservative_estimate' };
    },
  });
  const state = await dependencies.reader.read(request.agentSessionId, request.runId);
  const item = (id: string, orderSeq: number, turnId = id): SurfaceItem => ({
    sourceEventId: id as EventId,
    orderSeq,
    orderPart: 0,
    active: true,
    message: {
      id: id as MessageId,
      turnId: turnId as TurnId,
      runId: request.runId,
      agentSessionId: request.agentSessionId,
      role: 'user',
      content: [{ type: 'text', text: COMPACTION_SUMMARY_MARKER + id }],
    },
  });
  // Raw user text can also quote the marker. Only the projection establishes provenance.
  const items = [
    { ...item('original', 1), active: false, supersededBy: 'old-summary' as EventId },
    { ...item('old-summary', 1), active: false, supersededBy: 'summary' as EventId },
    item('summary', 1),
    item('older', 2),
    item('recent', 3),
    item('current', 4, request.turnId),
  ];
  const surface = { ...state.surface, items, lastCompactionSeq: 3, lastStreamSeq: 5 };
  const { binding } = await dependencies.describe.describe();
  return (
    maxInputTokens: number,
    selection: Partial<HistorySelection> = {},
    preferredInputTokens = maxInputTokens,
  ) =>
    dependencies.builder.build({
      model: request.config.model,
      responsesPolicy: request.config.responses,
      capabilities,
      binding,
      surface,
      systemPrompt: '',
      tools: [],
      background: [],
      budget: {
        contextWindow: 4096,
        maxInputTokens,
        preferredInputTokens,
        safetyMargin: 0,
        outputReserve: 256,
      },
      selection: {
        requiredTurnId: request.turnId,
        keepRecentTurns: 'budget',
        relevantTurnIds: [],
        ...selection,
      },
    });
}

it('keeps the active summary ahead of optional raw turns on both transports', async () => {
  const build = await compactedHistory();
  const result = await build(3);
  expect(result).toMatchObject({
    status: 'ready',
    selectedMessageIds: ['summary', 'recent', 'current'],
    omittedMessageIds: ['older'],
    messages: [{ sourceMessageId: 'summary' }, { sourceMessageId: 'recent' }, { sourceMessageId: 'current' }],
  });
  if (result.status !== 'ready') throw new Error('expected ready history');
  expect(JSON.stringify(result.responses.fullInput)).toContain(COMPACTION_SUMMARY_MARKER + 'summary');
  expect(await build(2, { keepSummaries: true })).toMatchObject({
    selectedMessageIds: ['summary', 'current'],
  });
  expect(await build(3, { keepSummaries: false })).toMatchObject({
    selectedMessageIds: ['older', 'recent', 'current'],
  });
});

it('applies the learned provider target only to optional history', async () => {
  const build = await compactedHistory();
  expect(await build(4, {}, 3)).toMatchObject({ selectedMessageIds: ['summary', 'recent', 'current'] });
  expect(await build(4, {}, 1)).toMatchObject({ selectedMessageIds: ['summary', 'current'] });
  expect(await build(1, {}, 4)).toMatchObject({ selectedMessageIds: ['current'] });
});

it('keeps summary selection independent of the zero recent turns used for overflow recovery', async () => {
  const build = await compactedHistory();
  expect(await build(4, { keepRecentTurns: 0 })).toMatchObject({
    selectedMessageIds: ['summary', 'current'],
  });
  expect(await build(4, { keepRecentTurns: 0, keepSummaries: false })).toMatchObject({
    selectedMessageIds: ['current'],
  });
});

it('falls back to recent turns when even summary plus required input cannot fit', async () => {
  const build = await compactedHistory(4);
  expect(await build(2)).toMatchObject({ selectedMessageIds: ['recent', 'current'] });
  expect(await build(1)).toMatchObject({ selectedMessageIds: ['current'] });
  expect(await build(0)).toMatchObject({ status: 'over_budget', requiredTokens: 1 });
  expect(await build(2, { keepSummaries: false, requiredTurnId: 'summary' as TurnId })).toMatchObject({
    status: 'over_budget',
    requiredTokens: 4,
  });
});

it('injects planner-summary background section when state.planSummary is present', async () => {
  const { dependencies, request } = contextFixture();
  const composer = createContextComposer({ ...dependencies, providers: createBuiltinProviders([]) });
  const assembly = await composer.assemble(request);
  const bgMessages = assembly.messages.filter((m) => m.role === 'user' && 'sourceBackgroundId' in m);
  expect(
    bgMessages.some((m) =>
      m.content.some(
        (part) =>
          part.type === 'text' &&
          part.text.includes('Planner execution plan (background data)\nStep 1: read file. Step 2: patch.'),
      ),
    ),
  ).toBe(true);
});

function contextProvider(id: string, phase: ContextProvider['phase'], priority: number, version = '1') {
  return {
    id,
    version,
    phase,
    priority,
    required: false,
    timeoutMs: 1000,
    async collect() {
      return {
        providerId: id,
        version,
        prompt: [
          {
            id,
            source: id,
            priority,
            authority: 'configured_instruction' as const,
            required: false,
            text: id,
          },
        ],
        background: [],
        tools: [],
        relevantTurnIds: [],
      };
    },
  } satisfies ContextProvider;
}

it('assembles dynamic providers in the same order as static providers and frozen extensions', async () => {
  const { dependencies, request } = contextFixture();
  const input: ContextRequest = {
    ...request,
    config: {
      ...request.config,
      contextExtensions: {
        mode: { ref: 'review@1', instructions: 'Review mode' },
        skills: [{ ref: 'check@2', instructions: 'Check input', resources: [] }],
      },
    },
  };
  const providerRegistry = createContextProviderRegistry();
  const builtin = createBuiltinProviders([]);
  for (const provider of [...builtin].reverse()) providerRegistry.register(provider);
  const dynamic = createContextComposer({ ...dependencies, providerRegistry });
  expect(Object.keys((await dynamic.assemble(input)).providerVersions)).toEqual([
    'core',
    'mode:review',
    'tools',
    'session',
    'skill:check',
  ]);

  const mode = contextProvider('local-mode', 'mode', 100);
  const first = contextProvider('a-extension', 'extensions', 10);
  const last = contextProvider('z-extension', 'extensions', 10);
  const high = contextProvider('high-extension', 'extensions', 30);
  const unregister = providerRegistry.register(last);
  for (const provider of [first, high, mode]) providerRegistry.register(provider);
  expect(providerRegistry.list().map(({ id }) => id)).toEqual([
    'core',
    'local-mode',
    'tools',
    'session',
    'high-extension',
    'a-extension',
    'z-extension',
  ]);
  expect(() => providerRegistry.register(last)).toThrowError(
    expect.objectContaining({ code: 'PROVIDER_CONFLICT' }),
  );

  const staticComposer = createContextComposer({
    ...dependencies,
    providers: [...builtin, mode, high, first, last],
  });
  const assembled = await dynamic.assemble(input);
  expect(assembled).toEqual(await staticComposer.assemble(input));
  expect(Object.keys(assembled.providerVersions)).toEqual([
    'core',
    'local-mode',
    'mode:review',
    'tools',
    'session',
    'high-extension',
    'skill:check',
    'a-extension',
    'z-extension',
  ]);

  const inFlight = dynamic.assemble(input);
  unregister();
  unregister();
  expect(await inFlight).toEqual(assembled);
  expect((await dynamic.assemble(input)).providerVersions).not.toHaveProperty(last.id);

  providerRegistry.register(contextProvider(last.id, last.phase, last.priority, '2'));
  unregister();
  expect((await dynamic.assemble(input)).providerVersions[last.id]).toBe('2');
});

it.each(['core', 'tools', 'session'])('rejects a missing required %s provider', async (missing) => {
  const { dependencies, request } = contextFixture();
  const providerRegistry = createContextProviderRegistry();
  for (const provider of createBuiltinProviders([]).filter(({ id }) => id !== missing))
    providerRegistry.register(provider);

  const composer = createContextComposer({ ...dependencies, providerRegistry });
  const error = expect.objectContaining({
    code: 'PROVIDER_CONFIG',
    message: `${missing} must be registered as required`,
  });
  expect(() => providerRegistry.list()).toThrowError(error);
  await expect(composer.assemble(request)).rejects.toMatchObject(error);
});

it('resolves the bound provider revision and reports its absence instead of collecting replacements', async () => {
  const { dependencies, request } = contextFixture();
  const builtins = createBuiltinProviders([]);
  const old = { ...contextProvider('workspace-context', 'extensions', 1, '1'), required: true };
  const newer = contextProvider(old.id, old.phase, old.priority, '2');
  const collectNewer = vi.spyOn(newer, 'collect');
  const providerRegistry = createContextProviderRegistry();
  for (const provider of builtins) providerRegistry.register(provider);
  const stop = providerRegistry.register(old);
  stop();
  providerRegistry.register(newer);
  providerRegistry.register(contextProvider('new-context', 'extensions', 1));
  const input = {
    ...request,
    config: {
      ...request.config,
      pluginBindings: {
        tools: [],
        contextProviders: [...builtins, old].map(({ id, version }) => ({ id, version })),
        hooks: [],
      },
    },
  };
  const composer = createContextComposer({ ...dependencies, providerRegistry });
  expect((await composer.assemble(input)).providerVersions).toEqual({
    core: '1',
    tools: '1',
    session: '1',
    [old.id]: '1',
  });
  expect(providerRegistry.release(old.id, old.version)).toBe(true);
  const error = {
    code: 'PLUGIN_VERSION_UNAVAILABLE',
    message: `Context provider ${old.id}@1 is unavailable`,
  };
  await expect(composer.assemble(input)).rejects.toMatchObject(error);
  const restarted = createContextComposer({ ...dependencies, providers: [...builtins, newer] });
  await expect(restarted.assemble(input)).rejects.toMatchObject(error);
  expect(collectNewer).not.toHaveBeenCalled();
});

it('builds layered system prompts and wires optional execution policy in createBuiltinProviders', async () => {
  const plannerWithWs = buildPlannerModeInstructions(true);
  expect(plannerWithWs).toContain('Saturn Planner');
  expect(plannerWithWs).toContain('run_readonly_command');
  expect(plannerWithWs).toContain('read_tool_result');

  const plannerNoWs = buildPlannerModeInstructions(false);
  expect(plannerNoWs).toContain('Saturn Planner');
  expect(plannerNoWs).toContain('submit_plan');

  const execPolicy = buildExecutionPolicyPrompt();
  const providers = createBuiltinProviders([], undefined, { executionPolicyPrompt: execPolicy });
  const coreProvider = providers.find((p) => p.id === 'core')!;
  const collected = await coreProvider.collect({
    workspaceId: 'w-1' as WorkspaceId,
    sessionId: 's-1' as SessionId,
    runId: 'r-1' as RunId,
    agentId: 'a-1' as AgentId,
    agentSessionId: 'as-1' as AgentSessionId,
    turnId: 't-1' as TurnId,
    config: {} as RunConfig,
    signal: new AbortController().signal,
    state: {} as never,
  });
  expect(collected.prompt.map((s) => s.id)).toEqual(['runtime', 'execution-policy']);
  expect(collected.prompt.map((s) => s.text)).toEqual([buildCoreSystemPrompt(), execPolicy]);
});

it('handles unlimited run token budget (Infinity / maxTotalTokens: 0) using only model window bounds', async () => {
  const manager = createTokenBudgetManager();
  const { dependencies, request } = contextFixture();
  const { capabilities } = await dependencies.describe.describe();
  const unlimitedPlan = manager.plan({
    capabilities,
    remainingRunTokens: Infinity,
    desiredOutputTokens: 200,
    safetyMargin: 64,
  });
  expect(unlimitedPlan).toMatchObject({
    outputTokens: 200,
    remainingRunTokens: Infinity,
    history: {
      contextWindow: capabilities.contextWindow,
      maxInputTokens: capabilities.contextWindow - 200 - 64,
      outputReserve: 200,
      safetyMargin: 64,
    },
  });

  const baseSnapshot = await dependencies.reader.read(request.agentSessionId, request.runId);
  const heavyUsageSnapshot = {
    ...baseSnapshot,
    runState: {
      ...baseSnapshot.runState,
      chargedUsage: { inputTokens: 5_000_000, outputTokens: 1_000_000, accuracy: 'reported' as const },
    },
  };
  const composer = createContextComposer({
    ...dependencies,
    reader: {
      async read() {
        return heavyUsageSnapshot;
      },
    },
    providers: createBuiltinProviders([]),
  });
  const assembly = await composer.assemble({
    ...request,
    config: {
      ...request.config,
      limits: {
        ...request.config.limits,
        maxModelAttempts: 0,
        maxToolCalls: 0,
        maxSteps: 0,
        maxTotalTokens: 0,
      },
    },
  });
  expect(assembly.outputReserve).toBe(capabilities.maxOutputTokens);
  expect(assembly.windowInputTokens).toBe(capabilities.contextWindow - capabilities.maxOutputTokens - 64);
});

it('configures generous 15s timeouts on builtin context and extension providers', () => {
  const builtins = createBuiltinProviders([]);
  for (const id of ['core', 'tools', 'session']) {
    const provider = builtins.find((entry) => entry.id === id);
    expect(provider?.timeoutMs).toBeGreaterThanOrEqual(15_000);
  }
  const { request } = contextFixture();
  const extensions = extensionProviders({
    ...request.config,
    contextExtensions: {
      mode: { ref: 'ctf@1', instructions: 'CTF policy' },
      skills: [{ ref: 'pwn@1', instructions: 'Pwn guide', resources: [] }],
    },
  });
  expect(extensions.length).toBeGreaterThanOrEqual(2);
  for (const provider of extensions) {
    expect(provider.timeoutMs).toBeGreaterThanOrEqual(15_000);
  }
});

it('preserves the tool order supplied by context providers', async () => {
  const { dependencies, request } = contextFixture();
  const makeTool = (name: string) => ({
    canonicalName: name,
    wireName: name,
    version: '1',
    description: `Tool ${name}`,
    inputSchema: { type: 'object', properties: {} },
  });
  const composer = createContextComposer({
    ...dependencies,
    providers: createBuiltinProviders([makeTool('zeta_tool'), makeTool('alpha_tool'), makeTool('mid_tool')]),
  });
  const assembly = await composer.assemble(request);
  expect(assembly.tools.map((tool) => tool.wireName)).toEqual(['zeta_tool', 'alpha_tool', 'mid_tool']);
});
