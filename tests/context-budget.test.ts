import { expect, it } from 'vitest';
import {
  createBuiltinProviders,
  createContextComposer,
  createHistoryBuilder,
  createTokenBudgetManager,
} from '../packages/context/src/index.js';
import type {
  ContextAssembly,
  ContextProvider,
  ContextRequest,
  ContextStateSnapshot,
  ModelCapabilities,
  PersistedModelRequest,
  TokenCounter,
} from '@saturn-universe/core';
import { BACKGROUND_CONTEXT_PREFIX, slimModelRequest, slimResponsesPlan } from '@saturn-universe/core';
import { binding, capabilities, codec, config, hash } from './fixtures/event-fixtures.js';

const request: ContextRequest = {
  workspaceId: 'w' as ContextRequest['workspaceId'],
  sessionId: 's' as ContextRequest['sessionId'],
  agentId: 'agent' as ContextRequest['agentId'],
  agentSessionId: 'agent-session' as ContextRequest['agentSessionId'],
  runId: 'run' as ContextRequest['runId'],
  turnId: 'turn' as ContextRequest['turnId'],
  config,
  signal: new AbortController().signal,
};

function snapshot(remaining = config.limits.maxTotalTokens - 40): ContextStateSnapshot {
  const throughPosition = '1' as ContextStateSnapshot['throughPosition'];
  return {
    generation: 1,
    throughPosition,
    surface: {
      agentSessionId: request.agentSessionId,
      generation: 1,
      projectionVersion: 2,
      lastStreamSeq: 1,
      throughPosition,
      groups: [],
      continuations: [],
      pendingRequestIds: [],
      items: [
        {
          sourceEventId: 'input' as import('@saturn-universe/core').EventId,
          orderSeq: 1,
          orderPart: 0,
          active: true,
          message: {
            id: 'input' as import('@saturn-universe/core').MessageId,
            role: 'user',
            agentSessionId: request.agentSessionId,
            runId: request.runId,
            turnId: request.turnId,
            content: [{ type: 'text', text: 'current input' }],
          },
        },
      ],
    },
    runState: {
      runId: request.runId,
      status: 'running',
      throughPosition,
      lastRunSeq: 1,
      activeTurnIds: [request.turnId],
      blockedTurnIds: [],
      unresolvedCallIds: [],
      modelAttempts: 0,
      toolCallsStarted: 0,
      stepsStarted: 0,
      reservedTokens: config.limits.maxTotalTokens - remaining - 40,
      chargedUsage: { inputTokens: 23, outputTokens: 17, accuracy: 'reported' },
    },
  };
}

const background: ContextProvider = {
  id: 'background',
  version: '1',
  phase: 'extensions',
  priority: 0,
  required: false,
  timeoutMs: 1000,
  async collect() {
    return {
      providerId: 'background',
      version: '1',
      prompt: [],
      tools: [],
      relevantTurnIds: [],
      background: [
        { id: 'kept', source: 'background', text: 'retained', priority: 10, required: true },
        { id: 'dropped', source: 'background', text: 'discarded', priority: 0, required: false },
      ],
    };
  },
};

const counter: TokenCounter = {
  async estimate(input) {
    return {
      inputTokens: JSON.stringify(input.responses.fullInput).includes('discarded') ? 40000 : 80,
      accuracy: 'conservative_estimate',
    };
  },
};

function composer(
  state: ContextStateSnapshot,
  modelCapabilities: ModelCapabilities = capabilities,
  providers: readonly ContextProvider[] = createBuiltinProviders([]),
  tokenCounter = counter,
) {
  return createContextComposer({
    reader: {
      async read() {
        return state;
      },
    },
    describe: {
      async describe() {
        return { binding, capabilities: modelCapabilities };
      },
    },
    builder: createHistoryBuilder({ hash, counter: tokenCounter, codecs: { get: () => codec } }),
    hash,
    providers,
  });
}

function freeze(assembly: ContextAssembly): PersistedModelRequest {
  return slimModelRequest({
    id: 'request' as PersistedModelRequest['id'],
    callGroupId: 'request',
    attempt: 1,
    agentSessionId: request.agentSessionId,
    runId: request.runId,
    turnId: request.turnId,
    model: config.model,
    binding,
    messages: assembly.messages,
    responses: assembly.responses,
    responsesOptions: config.responses,
    tools: assembly.tools,
    output: { kind: 'text' },
    maxOutputTokens: assembly.outputReserve,
    budget: {
      estimatedInputTokens: assembly.estimate.inputTokens,
      reservedTotalTokens: assembly.estimate.inputTokens + assembly.outputReserve,
      accuracy: assembly.estimate.accuracy,
    },
    context: {
      surfaceSeq: assembly.surfaceSeq,
      selectedMessageIds: assembly.selectedMessageIds,
      assemblyHash: assembly.assemblyHash,
      providerVersions: assembly.providerVersions,
    },
  });
}

it.each([-1, 0, 1, 99, 100])(
  'signals the Run limit when %i tokens cannot cover output and input',
  (remainingRunTokens) => {
    expect(() =>
      createTokenBudgetManager().plan({
        capabilities,
        remainingRunTokens,
        desiredOutputTokens: 100,
        safetyMargin: 64,
      }),
    ).toThrowError(expect.objectContaining({ code: 'RUN_BUDGET_EXCEEDED' }));
  },
);

it('caps the output reserve at the model limit and leaves positive input space', () => {
  const plan = createTokenBudgetManager().plan({
    capabilities: { ...capabilities, maxOutputTokens: 100 },
    remainingRunTokens: 150,
    desiredOutputTokens: 200,
    safetyMargin: 64,
  });
  expect(plan).toMatchObject({ outputTokens: 100, history: { maxInputTokens: 50, outputReserve: 100 } });
});

it.each([8127, 8128, 8191, 8192])(
  'keeps room for a first request with an output ceiling of %i',
  async (maxOutputTokens) => {
    const result = await composer(snapshot(), {
      ...capabilities,
      contextWindow: 8192,
      maxOutputTokens,
    }).assemble(request);
    expect(freeze(result).maxOutputTokens).toBe(4064);
  },
);

it('assembles a request for a 1M shared window with room for input and a bounded output reserve', async () => {
  const contextWindow = 1_048_576;
  const model = { ...capabilities, contextWindow, maxOutputTokens: contextWindow };
  const result = await composer(snapshot(), model).assemble(request);
  expect(result.windowInputTokens).toBe(contextWindow - 131_072 - 64);
  const persisted = freeze(result);
  expect(persisted.maxOutputTokens).toBe(131_072);
  expect(persisted.budget.reservedTotalTokens).toBe(
    persisted.budget.estimatedInputTokens + persisted.maxOutputTokens,
  );
  expect(persisted.budget.reservedTotalTokens).toBeLessThanOrEqual(contextWindow);
});

it.each([
  { contextWindow: 2048, maxOutputTokens: 2048, desiredOutputTokens: 2048, expected: 992 },
  { contextWindow: 2048, maxOutputTokens: 2048, desiredOutputTokens: 512, expected: 512 },
  { contextWindow: 262_144, maxOutputTokens: 196_608, desiredOutputTokens: 196_608, expected: 131_072 },
])('reserves $expected output tokens in a $contextWindow-token window', (scenario) => {
  const plan = createTokenBudgetManager().plan({
    capabilities: { ...capabilities, ...scenario },
    remainingRunTokens: Infinity,
    desiredOutputTokens: scenario.desiredOutputTokens,
    safetyMargin: 64,
  });
  expect(plan.outputTokens).toBe(scenario.expected);
  expect(plan.history.maxInputTokens).toBe(scenario.contextWindow - scenario.expected - 64);
});

it.each([-1, 0, 1, 1024, 1025, 1103])(
  'accounts for charged usage and reservations with %i tokens left',
  async (remaining) => {
    await expect(composer(snapshot(remaining)).assemble(request)).rejects.toMatchObject({
      code: 'RUN_BUDGET_EXCEEDED',
    });
  },
);

it('accepts exact input plus output budget after charged usage and existing reservations', async () => {
  const result = await composer(snapshot(1104)).assemble(request);
  expect(result.estimate.inputTokens).toBe(80);
  expect(result.outputReserve).toBe(1024);
  expect(result.selectedMessageIds).toEqual(['input']);
});

it.each([192, 222])(
  'preserves context errors when a %i-token window cannot fit required context',
  async (contextWindow) => {
    await expect(
      composer(snapshot(), { ...capabilities, contextWindow }).assemble(request),
    ).rejects.toMatchObject({ code: 'CONTEXT_BUDGET_EXCEEDED' });
  },
);

it('preserves the window error when both the Run and the window are too small', async () => {
  await expect(
    composer(snapshot(100), { ...capabilities, contextWindow: 222 }).assemble(request),
  ).rejects.toMatchObject({ code: 'CONTEXT_BUDGET_EXCEEDED' });
});

it('uses optional trimming before declaring that the remaining Run budget is insufficient', async () => {
  const result = await composer(snapshot(1104), capabilities, [
    ...createBuiltinProviders([]),
    background,
  ]).assemble(request);
  expect(result.warnings).toContain('background: OPTIONAL_CONTEXT_DROPPED');
  expect(result.estimate.inputTokens + result.outputReserve).toBe(1104);
});

it('keeps frozen backgrounds identical in messages and fullInput during resume and overflow rebuild', async () => {
  const providers = [...createBuiltinProviders([]), background];
  const original = await composer(snapshot(), capabilities, providers).assemble(request);
  expect(original.warnings).toContain('background: OPTIONAL_CONTEXT_DROPPED');
  const frozen = freeze(original);
  const state = { ...snapshot(), activeRequest: frozen };
  const c = composer(state, capabilities, providers);
  const assemblies = [await c.assemble(request), await c.rebuildAfterOverflow(request, frozen)];
  for (const assembly of assemblies) {
    expect(assembly.messages).toEqual(original.messages);
    expect(assembly.responses.fullInput).toEqual(original.responses.fullInput);
    expect(assembly.responses.fullInputDigest).toBe(hash(assembly.responses.fullInput));
    expect(assembly.messages).toContainEqual({
      role: 'user',
      content: [{ type: 'text', text: `${BACKGROUND_CONTEXT_PREFIX}retained` }],
      sourceBackgroundId: 'background:0',
    });
    expect(JSON.stringify(assembly.responses.fullInput)).not.toContain('discarded');
    expect(JSON.stringify(assembly.messages)).not.toContain('discarded');
  }
});

it('does not restore provider background that was entirely trimmed from a frozen request', async () => {
  const onlyOptional = {
    ...background,
    async collect() {
      const value = await background.collect({ ...request, state: snapshot() });
      return { ...value, background: value.background.filter((section) => !section.required) };
    },
  };
  const providers = [...createBuiltinProviders([]), onlyOptional];
  const original = await composer(snapshot(), capabilities, providers).assemble(request);
  const frozen = freeze(original);
  const c = composer({ ...snapshot(), activeRequest: frozen }, capabilities, providers);
  const rebuilt = await c.rebuildAfterOverflow(request, frozen);
  expect(rebuilt.messages).toEqual(original.messages);
  expect(rebuilt.responses.fullInput).toEqual(original.responses.fullInput);
  expect(rebuilt.messages.filter((message) => 'sourceBackgroundId' in message)).toEqual([]);
});

it.each([
  { remaining: 1103, contextWindow: capabilities.contextWindow, error: 'RUN_BUDGET_EXCEEDED' },
  { remaining: 1103, contextWindow: 222, error: 'CONTINUATION_BUDGET_EXCEEDED' },
  { remaining: 1104, contextWindow: capabilities.contextWindow, error: undefined },
])(
  'distinguishes Run and window limits for an active frozen native chain: $error',
  async ({ remaining, contextWindow, error }) => {
    const providers = [...createBuiltinProviders([]), background];
    const initial = await composer(snapshot(), capabilities, providers).assemble(request);
    const previous = freeze(initial);
    const state = snapshot(remaining);
    const assistantMessageId = 'assistant' as import('@saturn-universe/core').MessageId;
    const responseEventId = 'response' as import('@saturn-universe/core').EventId;
    const outputItems = [
      {
        kind: 'message' as const,
        value: { type: 'message' as const, id: 'native-assistant', role: 'assistant' as const, content: [] },
      },
    ];
    const continued: ContextStateSnapshot = {
      ...state,
      activeRequest: previous,
      surface: {
        ...state.surface,
        items: [
          ...state.surface.items,
          {
            sourceEventId: responseEventId,
            orderSeq: 2,
            orderPart: 0,
            active: true,
            message: {
              id: assistantMessageId,
              agentSessionId: request.agentSessionId,
              runId: request.runId,
              turnId: request.turnId,
              role: 'assistant',
              content: [],
              toolCalls: [],
            },
          },
        ],
        continuations: [
          {
            requestEventId: 'requested' as import('@saturn-universe/core').EventId,
            responseEventId,
            assistantMessageId,
            active: true,
            callBindings: [],
            selectedMessageIds: initial.selectedMessageIds,
            requestPlan: slimResponsesPlan(initial.responses, initial.messages),
            state: {
              version: 1,
              protocol: 'openai-responses',
              binding,
              epochId: initial.responses.epochId,
              responseId: 'provider-response',
              sourceRequestId: previous.id,
              requestInputDigest: initial.responses.fullInputDigest,
              configurationDigest: initial.responses.configurationDigest,
              outputItems,
              outputDigest: hash(outputItems.map((item) => item.value)),
              providerMetadata: {},
              capture: { source: 'wire_json', complete: true },
            },
          },
        ],
      },
    };
    const assembly = composer(continued, { ...capabilities, contextWindow }, providers).assemble(request);
    if (error) {
      await expect(assembly).rejects.toMatchObject({ code: error });
    } else {
      const result = await assembly;
      expect(result.responses.decision.kind).toBe('append');
      expect(result.responses.fullInput.slice(0, initial.responses.fullInput.length)).toEqual(
        initial.responses.fullInput,
      );
      expect(result.messages.filter((message) => 'sourceBackgroundId' in message)).toEqual(
        initial.messages.filter((message) => 'sourceBackgroundId' in message),
      );
    }
  },
);

it.each([false, true])(
  'preserves the actual result access policy on budget errors (%s)',
  async (canReadToolResults) => {
    const providers = createBuiltinProviders(
      canReadToolResults
        ? [
            {
              canonicalName: 'read_tool_result',
              wireName: 'read_tool_result',
              description: 'Read retained result',
              version: '1',
              inputSchema: { type: 'object' },
            },
          ]
        : [],
    );
    await expect(
      composer(snapshot(), capabilities, providers, {
        async estimate() {
          return { inputTokens: 1000000, accuracy: 'conservative_estimate' };
        },
      }).assemble(request),
    ).rejects.toMatchObject({ code: 'CONTEXT_BUDGET_EXCEEDED', canReadToolResults });
  },
);
