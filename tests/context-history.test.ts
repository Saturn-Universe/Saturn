import { it, expect } from 'vitest';
import {
  buildCoreSystemPrompt,
  createBuiltinProviders,
  createContextComposer,
  createHistoryBuilder,
  createTokenBudgetManager,
} from '@saturn-universe/context';
import type {
  SessionSurface,
  AgentSessionId,
  TurnId,
  MessageId,
  RunId,
  EventId,
  EventPosition,
  ContextRequest,
  ContextProvider,
  HistoryBuildInput,
  ToolSpec,
  ContextStateSnapshot,
  HistoryBuildResult,
} from '@saturn-universe/core';
import {
  canonicalJson,
  compactToolSetVersion,
  estimateResponsesInputTokens,
  slimModelRequest,
  slimResponsesPlan,
} from '@saturn-universe/core';
import { binding, capabilities, config, hash, codec, modelPair } from './fixtures/event-fixtures.js';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LocalArtifactStore } from '@saturn-universe/storage';
import { responsesCodecs } from '@saturn-universe/model';
import type { BackgroundSection } from '@saturn-universe/plugin-sdk';

const agentSessionId = 'agent-session' as AgentSessionId;
const runId = 'run' as RunId;
const turnId = 'current' as TurnId;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
function surface(): Mutable<SessionSurface> {
  return {
    agentSessionId,
    generation: 1,
    projectionVersion: 2,
    lastStreamSeq: 1,
    throughPosition: '1' as EventPosition,
    groups: [],
    continuations: [],
    pendingRequestIds: [],
    items: [
      {
        sourceEventId: 'input' as EventId,
        orderSeq: 1,
        orderPart: 0,
        active: true,
        message: {
          id: 'user' as MessageId,
          role: 'user',
          agentSessionId,
          runId,
          turnId,
          content: [{ type: 'text', text: 'current input' }],
        },
      },
    ],
  };
}
const request: ContextRequest = {
  workspaceId: 'w' as ContextRequest['workspaceId'],
  sessionId: 's' as ContextRequest['sessionId'],
  agentId: 'agent' as ContextRequest['agentId'],
  agentSessionId,
  runId,
  turnId,
  config,
  signal: new AbortController().signal,
};
function state(value = surface()): Mutable<ContextStateSnapshot> {
  return {
    generation: 1,
    throughPosition: value.throughPosition,
    surface: value,
    runState: {
      runId,
      status: 'running',
      throughPosition: value.throughPosition,
      lastRunSeq: 1,
      activeTurnIds: [turnId],
      blockedTurnIds: [],
      unresolvedCallIds: [],
      modelAttempts: 0,
      toolCallsStarted: 0,
      stepsStarted: 0,
      reservedTokens: 0,
      chargedUsage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
    },
  };
}
function historyInput(value = surface()): Mutable<HistoryBuildInput> {
  return {
    surface: value,
    model: config.model,
    binding,
    capabilities,
    responsesPolicy: config.responses,
    systemPrompt: 'core instructions',
    tools: [],
    background: [],
    budget: { contextWindow: 32000, maxInputTokens: 30000, outputReserve: 100, safetyMargin: 64 },
    selection: { requiredTurnId: turnId, relevantTurnIds: [], keepRecentTurns: 8 },
  };
}
const counter = {
  async estimate(value: Parameters<import('@saturn-universe/core').TokenCounter['estimate']>[0]) {
    return {
      inputTokens: Math.ceil(
        JSON.stringify({
          input: value.responses.fullInput,
          instructions: value.responses.instructions,
          tools: value.tools,
        }).length / 4,
      ),
      accuracy: 'conservative_estimate' as const,
    };
  },
};
function builder(tokenCounter = counter) {
  return createHistoryBuilder({
    hash,
    counter: tokenCounter,
    codecs: {
      get(id, version) {
        if (id !== codec.id || version !== codec.version) throw new Error('unknown codec');
        return codec;
      },
    },
  });
}
function composer(
  providers: readonly ContextProvider[] = createBuiltinProviders([]),
  snapshot = state(),
  tokenCounter = counter,
  contextWindow: number = capabilities.contextWindow,
) {
  return createContextComposer({
    reader: {
      async read() {
        return snapshot;
      },
    },
    describe: {
      async describe() {
        return { binding, capabilities: { ...capabilities, contextWindow } };
      },
    },
    hash,
    builder: builder(tokenCounter),
    providers,
  });
}
function extra(id: string, required = false): ContextProvider {
  return {
    id,
    version: '1',
    phase: 'extensions',
    priority: 0,
    required,
    timeoutMs: 20,
    async collect() {
      return { providerId: id, version: '1', prompt: [], background: [], tools: [], relevantTurnIds: [] };
    },
  };
}

it('resumes with earlier constraints and saved summaries without replaying the interrupted task', async () => {
  const history = surface();
  const entry = (id: string, turn: string, seq: number) => ({
    ...history.items[0]!,
    orderSeq: seq,
    sourceEventId: id as EventId,
    message: {
      ...history.items[0]!.message,
      role: 'user' as const,
      id: id as MessageId,
      turnId: turn as TurnId,
      content: [{ type: 'text' as const, text: id }],
    },
  });
  history.items = [
    entry('earlier-constraint', 'older', 1),
    { ...entry('old-text', 'failed', 2), active: false, supersededBy: 'saved-summary' as EventId },
    entry('original-task', 'failed', 3),
    entry('saved-summary', 'failed', 4),
    entry('settled-output', 'failed', 5),
    entry('resumed-task', turnId, 6),
  ];
  const checkpoint = {
    sourceRunId: runId,
    originalInputId: 'original-task' as MessageId,
    summary: 'Two tools settled.',
  };
  const built = await composer(undefined, state(history)).assemble({
    ...request,
    config: { ...config, checkpoint },
  });
  expect(built.selectedMessageIds).toEqual(['earlier-constraint', 'saved-summary', 'resumed-task']);
  expect(built.omittedMessageIds).toEqual(['original-task', 'settled-output']);
});

it('assembles deterministically with real built-in providers and passes system/native input/tools to the token counter', async () => {
  const tool: ToolSpec = {
    canonicalName: 'read',
    wireName: 'read',
    version: '1',
    description: 'read a file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  };
  const seen: Parameters<typeof counter.estimate>[0][] = [];
  const actualCounter = {
    async estimate(value: Parameters<typeof counter.estimate>[0]) {
      seen.push(value);
      return counter.estimate(value);
    },
  };
  const c = composer(createBuiltinProviders([tool]), state(), actualCounter);
  const first = await c.assemble(request);
  const second = await c.assemble(request);
  expect(first.assemblyHash).toBe(second.assemblyHash);
  expect(first.responses.fullInputDigest).toBe(hash(first.responses.fullInput));
  expect(first.messages[0]!.role).toBe('system');
  expect(seen[0]!.responses.instructions).toBe(buildCoreSystemPrompt());
  expect(seen[0]!.tools).toEqual([tool]);
  expect(first.responses.fullInput).toHaveLength(1);
  expect(first.outputReserve).toBe(capabilities.maxOutputTokens);
  expect(first.selectedMessageIds).toEqual(['user']);
  expect(first.providerVersions).toEqual({ core: '1', tools: '1', session: '1' });
});

it('replays the exact background suffix on ordinary retry after workspace changes', async () => {
  const snapshot = state();
  const c = composer(createBuiltinProviders([]), snapshot);
  const input = { ...request, config: { ...config, toolSetVersion: compactToolSetVersion } };
  const empty = await c.assemble(input);
  snapshot.planSummary = 'First plan';
  const first = await c.assemble(input);
  expect(first.responses.appendedBackground).toHaveLength(1);
  snapshot.planSummary = 'Changed after restart';
  const retry = await c.assemble(input, first.responses.appendedBackground);
  expect(retry.responses).toEqual(first.responses);
  expect((await c.assemble(input, [])).responses).toEqual(empty.responses);
  expect((await c.assemble(input)).responses.fullInputDigest).not.toBe(first.responses.fullInputDigest);
});

it('keeps new context ahead of the task while honoring legacy and frozen background order', async () => {
  const snapshot = state();
  snapshot.planSummary = 'First plan';
  const input = { ...request, config: { ...config, toolSetVersion: compactToolSetVersion } };
  const legacy = await composer(createBuiltinProviders([]), snapshot).assemble(input);
  const c = composer(createBuiltinProviders([]), snapshot, counter, 1_050_000);
  const first = await c.assemble(input);
  expect(first.responses.fullInput.at(-1)).toMatchObject({
    role: 'user',
    content: [{ text: 'current input' }],
  });
  expect(first.responses.fullInput.at(-2)).toMatchObject({
    content: [{ text: expect.stringContaining('First plan') }],
  });
  expect(first.messages.at(-1)).toMatchObject({ sourceMessageId: 'user' });
  expect(first.responses.appendedBackground?.[0]?.beforeMessageId).toBe('user');
  snapshot.planSummary = 'Changed after restart';
  const retry = await c.assemble(input, first.responses.appendedBackground);
  expect(retry.responses.fullInput).toEqual(first.responses.fullInput);
  const oldRetry = await c.assemble(input, legacy.responses.appendedBackground);
  expect(oldRetry.responses.fullInput).toEqual(legacy.responses.fullInput);
  expect(oldRetry.responses.fullInputDigest).toBe(legacy.responses.fullInputDigest);
});

it.each([false, true])(
  'retains twelve Turns and replays any prior background order (large window %s)',
  async (large) => {
    const s = surface();
    const original = s.items[0]!;
    s.items = [];
    const snapshot = state(s);
    const c = composer(
      createBuiltinProviders([]),
      snapshot,
      counter,
      large ? 1_050_000 : capabilities.contextWindow,
    );
    let previous: Awaited<ReturnType<typeof c.assemble>> | undefined;
    for (let index = 0; index < 12; index++) {
      const id = `turn-${index}` as TurnId;
      s.items = [
        ...s.items,
        {
          ...original,
          sourceEventId: `user-event-${index}` as EventId,
          orderSeq: index * 2 + 1,
          message: { ...original.message, id: `user-${index}` as MessageId, turnId: id },
        },
      ];
      snapshot.planSummary = index === 4 ? 'Second plan' : 'First plan';
      const current = {
        ...request,
        turnId: id,
        config: { ...config, toolSetVersion: compactToolSetVersion },
      };
      const built = await c.assemble(current);
      if (previous) {
        expect(built.responses.decision.kind).toBe('append');
        expect(built.responses.fullInput.slice(0, previous.responses.fullInput.length)).toEqual(
          previous.responses.fullInput,
        );
      }
      if (large)
        expect(built.responses.fullInput.at(-1)).toMatchObject({ content: [{ text: 'current input' }] });
      expect(built.selectedMessageIds).toHaveLength(index * 2 + 1);
      expect(built.omittedMessageIds).toEqual([]);
      expect(built.responses.appendedBackground?.length ?? 0).toBe([0, 4, 5].includes(index) ? 1 : 0);
      const { assistant, response } = modelPair(
        { ...current, kind: 'agent_session' },
        id,
        built.responses,
        false,
      );
      const assistantMessageId = `assistant-${index}` as MessageId;
      s.items = [
        ...s.items,
        {
          ...original,
          sourceEventId: `assistant-event-${index}` as EventId,
          orderSeq: index * 2 + 2,
          message: { ...assistant, id: assistantMessageId },
        },
      ];
      s.continuations = [
        ...s.continuations,
        {
          requestEventId: `request-${index}` as EventId,
          responseEventId: `response-${index}` as EventId,
          assistantMessageId,
          requestPlan: slimResponsesPlan(built.responses, built.messages),
          selectedMessageIds: built.selectedMessageIds,
          state: response.continuation,
          active: true,
          callBindings: [],
        },
      ];
      previous = built;
    }
  },
);

it('appends and deduplicates plugin background across Turns and within a frozen continuation', async () => {
  const s = surface();
  const snapshot = state(s);
  const original = s.items[0]!;
  const plugin = extra('plugin');
  const section: BackgroundSection = {
    id: 'plugin:section',
    source: plugin.id,
    priority: 0,
    required: true,
    placement: 'suffix',
    text: 'First update',
  };
  let text = section.text;
  const c = composer(
    [
      ...createBuiltinProviders([]),
      {
        ...plugin,
        async collect(input) {
          return {
            ...(await plugin.collect(input)),
            background: [
              {
                id: 'plugin-reference',
                source: plugin.id,
                priority: 0,
                required: true,
                text: 'Static reference',
              },
              { ...section, text },
            ],
          };
        },
      },
    ],
    snapshot,
  );
  const legacy = await c.assemble(request);
  expect(legacy.responses.appendedBackground).toBeUndefined();
  expect(slimResponsesPlan(legacy.responses, legacy.messages).initialBackground).toHaveLength(2);

  const secondTurn = 'second-turn' as TurnId;
  const thirdTurn = 'third-turn' as TurnId;
  const steps = [
    { id: turnId, text: 'First update', deliver: true },
    { id: secondTurn, text: 'Second update', deliver: true },
    { id: thirdTurn, text: 'Second update', deliver: false },
    { id: thirdTurn, text: 'Third update', deliver: true },
  ];
  let previous: Awaited<ReturnType<typeof c.assemble>> | undefined;
  for (const [index, step] of steps.entries()) {
    if (previous && snapshot.activeRequest?.turnId !== step.id)
      s.items = [
        ...s.items,
        {
          ...original,
          sourceEventId: `user-event-${index}` as EventId,
          orderSeq: s.items.length + 1,
          message: { ...original.message, id: `user-${index}` as MessageId, turnId: step.id },
        },
      ];

    text = step.text;
    const current = {
      ...request,
      turnId: step.id,
      config: { ...config, toolSetVersion: compactToolSetVersion },
    };
    const built = await c.assemble(current);
    expect(built.responses.decision.kind).toBe(previous ? 'append' : 'new');
    expect(built.responses.backgroundDigest).toBeDefined();
    if (previous) {
      expect(built.responses.backgroundDigest).toBe(previous.responses.backgroundDigest);
      expect(built.responses.fullInput.slice(0, previous.responses.fullInput.length)).toEqual(
        previous.responses.fullInput,
      );
    }
    expect(built.warnings.includes('session: FROZEN_CONTEXT')).toBe(index === 3);
    if (step.deliver) {
      expect(built.responses.appendedBackground).toMatchObject([
        { sourceBackgroundId: `${runId}:plugin:section:${hash(step.text)}` },
      ]);
      expect(built.responses.fullInput.at(-1)).toMatchObject({
        role: 'user',
        content: [{ text: expect.stringContaining(step.text) }],
      });
    } else expect(built.responses.appendedBackground).toBeUndefined();

    const {
      assistant,
      response,
      request: modelRequest,
    } = modelPair({ ...current, kind: 'agent_session' }, step.id, built.responses, false);
    s.items = [
      ...s.items,
      {
        ...original,
        sourceEventId: `assistant-event-${index}` as EventId,
        orderSeq: s.items.length + 1,
        message: assistant,
      },
    ];
    snapshot.activeRequest = slimModelRequest({ ...modelRequest, messages: built.messages });
    s.continuations = [
      ...s.continuations,
      {
        requestEventId: `request-${index}` as EventId,
        responseEventId: `response-${index}` as EventId,
        assistantMessageId: assistant.id,
        requestPlan: snapshot.activeRequest.responses,
        selectedMessageIds: built.selectedMessageIds,
        state: response.continuation,
        active: true,
        callBindings: [],
      },
    ];
    previous = built;
  }
});

it('rejects an unsupported background placement returned by a plugin', async () => {
  const plugin = extra('plugin');
  const c = composer([
    ...createBuiltinProviders([]),
    {
      ...plugin,
      async collect(input) {
        return {
          ...(await plugin.collect(input)),
          background: [
            {
              id: 'plugin:section',
              source: plugin.id,
              priority: 0,
              required: true,
              placement: 'tail' as 'suffix',
              text: 'Plugin update',
            },
          ],
        };
      },
    },
  ]);
  await expect(c.assemble(request)).rejects.toMatchObject({
    code: 'CONTEXT_PROVIDER_FAILED',
    cause: { code: 'PROVIDER_CONFLICT', message: 'invalid background section placement' },
  });
});

it('records the versions of explicitly selected extensions and keeps skill resources in user background', async () => {
  const c = composer(createBuiltinProviders([]));
  const withExtensions = await c.assemble({
    ...request,
    config: {
      ...request.config,
      modeRef: 'editor@2',
      contextExtensions: {
        mode: { ref: 'editor@2', instructions: 'Use clear headings.' },
        skills: [
          {
            ref: 'review@1',
            instructions: 'Compare all labels.',
            resources: [{ path: 'labels.md', text: 'REFERENCE-LABEL' }],
          },
        ],
      },
    },
  });
  expect(withExtensions.providerVersions).toMatchObject({ 'mode:editor': '2', 'skill:review': '1' });
  expect(withExtensions.responses.instructions).toContain('Use clear headings.\n\nCompare all labels.');
  expect(withExtensions.responses.instructions).not.toContain('REFERENCE-LABEL');
  expect(withExtensions.responses.fullInput[0]).toMatchObject({
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: expect.stringContaining('review@1/labels.md\nREFERENCE-LABEL') }],
  });
  const plain = await c.assemble(request);
  expect(plain.providerVersions).toEqual({ core: '1', tools: '1', session: '1' });
  expect(JSON.stringify(plain)).not.toContain('REFERENCE-LABEL');
});

it('orders providers, reports optional failures/timeouts and rejects required failures and conflicts', async () => {
  const order: string[] = [];
  const a = extra('a');
  const z = extra('z');
  const providers = [...createBuiltinProviders([]), z, a].map((p) => ({
    ...p,
    async collect(input: Parameters<ContextProvider['collect']>[0]) {
      order.push(p.id);
      return p.collect(input);
    },
  }));
  await composer(providers).assemble(request);
  expect(order).toEqual(['core', 'tools', 'session', 'a', 'z']);
  const failed = {
    ...extra('optional'),
    async collect(): Promise<never> {
      throw new Error('sensitive internal diagnostic');
    },
  };
  const timeout = {
    ...extra('timeout'),
    async collect(): Promise<never> {
      return new Promise(() => {});
    },
  };
  const assembly = await composer([...createBuiltinProviders([]), failed, timeout]).assemble(request);
  expect(assembly.warnings).toEqual(['optional: PROVIDER_FAILED', 'timeout: PROVIDER_FAILED']);
  expect(JSON.stringify(assembly)).not.toContain('sensitive');
  await expect(
    composer([...createBuiltinProviders([]), { ...failed, required: true }]).assemble(request),
  ).rejects.toMatchObject({ code: 'CONTEXT_PROVIDER_FAILED' });
  expect(() => composer([...createBuiltinProviders([]), extra('core')])).toThrow('duplicate');
  const duplicate = {
    ...extra('duplicate'),
    async collect() {
      return {
        providerId: 'duplicate',
        version: '1',
        prompt: [
          {
            id: 'runtime',
            source: 'duplicate',
            priority: 0,
            authority: 'configured_instruction' as const,
            text: 'x',
            required: true,
          },
        ],
        background: [],
        tools: [],
        relevantTurnIds: [],
      };
    },
  };
  await expect(composer([...createBuiltinProviders([]), duplicate]).assemble(request)).rejects.toMatchObject({
    code: 'PROVIDER_CONFLICT',
  });
  const secondSurface = {
    ...extra('surface'),
    async collect() {
      return {
        providerId: 'surface',
        version: '1',
        prompt: [],
        background: [],
        tools: [],
        relevantTurnIds: [],
        surface: surface(),
      };
    },
  };
  await expect(
    composer([...createBuiltinProviders([]), secondSurface]).assemble(request),
  ).rejects.toMatchObject({ code: 'PROVIDER_CONFLICT' });
});

it('accounts for output reserve and run reservations, drops optional context, and never truncates required input', async () => {
  expect(
    createTokenBudgetManager().plan({
      capabilities,
      remainingRunTokens: 1200,
      desiredOutputTokens: 1000,
      safetyMargin: 64,
    }).history.maxInputTokens,
  ).toBe(200);
  const low = state();
  low.runState = { ...low.runState, reservedTokens: config.limits.maxTotalTokens - 100 };
  await expect(composer(createBuiltinProviders([]), low).assemble(request)).rejects.toMatchObject({
    code: 'RUN_BUDGET_EXCEEDED',
  });
  const input = historyInput();
  input.budget = { ...input.budget, maxInputTokens: 1 };
  expect((await builder().build(input)).status).toBe('over_budget');
  const optional = {
    ...extra('background'),
    async collect() {
      return {
        providerId: 'background',
        version: '1',
        prompt: [],
        tools: [],
        relevantTurnIds: [],
        background: [
          { id: 'large', source: 'background', text: 'x'.repeat(200000), priority: 0, required: false },
        ],
      };
    },
  };
  const assembly = await composer([...createBuiltinProviders([]), optional]).assemble(request);
  expect(assembly.warnings).toContain('background: OPTIONAL_CONTEXT_DROPPED');
  expect(assembly.selectedMessageIds).toEqual(['user']);
});

it('selects complete Turns, resets public historical quotations safely and rejects foreign histories', async () => {
  const s = surface();
  const current = s.items[0]!;
  s.items = [];
  for (let index = 0; index < 2; index++) {
    const oldTurnId = `old${index}` as TurnId;
    s.items = [
      ...s.items,
      {
        ...current,
        sourceEventId: `e${index}-user` as EventId,
        orderSeq: index * 2 + 1,
        message: {
          ...current.message,
          id: `${index}-user` as MessageId,
          turnId: oldTurnId,
        },
      },
    ];
    const input = historyInput(s);
    input.selection = { ...input.selection, requiredTurnId: oldTurnId };
    const built = await builder().build(input);
    if (built.status !== 'ready') throw new Error('fixture failed');
    const { assistant, response } = modelPair(
      { ...request, kind: 'agent_session' },
      oldTurnId,
      built.responses,
      false,
    );
    const assistantMessageId = `${index}-assistant` as MessageId;
    const responseEventId = `e${index}-response` as EventId;
    s.items = [
      ...s.items,
      {
        ...current,
        sourceEventId: `e${index}-assistant` as EventId,
        orderSeq: index * 2 + 2,
        message: { ...assistant, id: assistantMessageId },
      },
    ];
    s.continuations = [
      ...s.continuations,
      {
        requestEventId: `e${index}-request` as EventId,
        responseEventId,
        assistantMessageId,
        requestPlan: slimResponsesPlan(built.responses, built.messages),
        selectedMessageIds: built.selectedMessageIds,
        state: response.continuation,
        active: true,
        callBindings: [],
      },
    ];
  }
  s.items = [...s.items, { ...current, orderSeq: 5 }];
  const count = {
    async estimate(value: Parameters<typeof counter.estimate>[0]) {
      return { inputTokens: value.messages.length, accuracy: 'conservative_estimate' as const };
    },
  };
  const input = historyInput(s);
  input.budget = { ...input.budget, maxInputTokens: 4 };
  const result = await builder(count).build(input);
  expect(result.status).toBe('ready');
  if (result.status !== 'ready') return;
  expect(result.selectedMessageIds).toEqual(['1-user', '1-assistant', 'user']);
  expect(result.omittedMessageIds).toEqual(['0-user', '0-assistant']);
  expect(result.responses.decision).toMatchObject({ kind: 'reset', reason: 'history_trimmed' });
  expect(result.responses.fullInput[0]!.content).toEqual(
    expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('背景数据') })]),
  );
  expect(JSON.stringify(result.responses.fullInput)).not.toContain('opaque-ciphertext');
  const updated = await builder(count).build({
    ...input,
    budget: { ...input.budget, maxInputTokens: 6 },
    appendedBackground: ['workspace', 'plan'].map((text) => ({
      role: 'user' as const,
      sourceBackgroundId: text + ':revision',
      beforeMessageId: current.message.id,
      content: [{ type: 'text' as const, text }],
    })),
  });
  if (updated.status !== 'ready') throw new Error('fixture failed');
  expect(updated.responses.decision).toMatchObject({ kind: 'reset', reason: 'history_trimmed' });
  expect(updated.responses.fullInput.slice(-3)).toMatchObject([
    { content: [{ text: 'workspace' }] },
    { content: [{ text: 'plan' }] },
    { content: [{ text: 'current input' }] },
  ]);
  expect(updated.messages.at(-1)).toMatchObject({ sourceMessageId: current.message.id });
  const foreign = surface();
  foreign.items = [
    {
      ...foreign.items[0]!,
      message: { ...foreign.items[0]!.message, agentSessionId: 'other' as AgentSessionId },
    },
  ];
  await expect(builder().build(historyInput(foreign))).rejects.toMatchObject({ code: 'HISTORY_ISOLATION' });
});

it('blocks pending groups, preserves native ordering, freezes active prefix and fails when active closure cannot fit', async () => {
  const input = historyInput();
  const initial = await builder().build(input);
  if (initial.status !== 'ready') throw new Error('fixture failed');
  const s = surface();
  const assistantId = 'assistant' as MessageId;
  s.items = [
    ...s.items,
    {
      sourceEventId: 'response' as EventId,
      orderSeq: 2,
      orderPart: 0,
      active: true,
      message: {
        id: assistantId,
        agentSessionId,
        runId,
        turnId,
        role: 'assistant',
        content: [],
        toolCalls: [],
      },
    },
  ];
  const native = [
    {
      kind: 'reasoning' as const,
      value: { type: 'reasoning' as const, id: 'r', summary: [], encrypted_content: 'opaque' },
    },
    {
      kind: 'message' as const,
      value: {
        type: 'message' as const,
        id: 'm',
        role: 'assistant' as const,
        phase: 'commentary',
        content: [],
      },
    },
  ];
  s.continuations = [
    {
      requestEventId: 'req' as EventId,
      responseEventId: 'response' as EventId,
      assistantMessageId: assistantId,
      active: true,
      callBindings: [],
      selectedMessageIds: initial.selectedMessageIds,
      usage: { inputTokens: 860238, outputTokens: 369, accuracy: 'reported' },
      requestPlan: slimResponsesPlan(initial.responses, initial.messages),
      state: {
        version: 1,
        protocol: 'openai-responses',
        binding,
        epochId: initial.responses.epochId,
        responseId: 'resp',
        sourceRequestId: 'request' as import('@saturn-universe/core').RequestId,
        requestInputDigest: initial.responses.fullInputDigest,
        configurationDigest: initial.responses.configurationDigest,
        outputItems: native,
        outputDigest: hash(native.map((item) => item.value)),
        providerMetadata: {},
        capture: { source: 'wire_json', complete: true },
      },
    },
  ];
  const measured = builder({
    async estimate(value) {
      expect(value.replay?.unchangedConfiguration).toBe(true);
      return { inputTokens: estimateResponsesInputTokens(value), accuracy: 'conservative_estimate' };
    },
  });
  const large = {
    ...historyInput(s),
    budget: {
      contextWindow: 1_000_000,
      maxInputTokens: 934400,
      outputReserve: 64_000,
      safetyMargin: 1600,
    },
  };
  const fitted = await measured.build(large);
  expect(fitted.status === 'ready' && fitted.estimate.inputTokens).toBe(877043);
  await expect(
    measured.build({
      ...large,
      budget: { ...large.budget, maxInputTokens: 877042 },
    }),
  ).rejects.toMatchObject({ code: 'CONTINUATION_BUDGET_EXCEEDED' });
  const next = await builder().build(historyInput(s));
  expect(next.status).toBe('ready');
  if (next.status !== 'ready') return;
  expect(next.responses.fullInput.map((item) => item.type)).toEqual(['message', 'reasoning', 'message']);
  expect(next.responses.epochId).toBe(initial.responses.epochId);
  const trimmed = surface();
  trimmed.items = [
    {
      ...trimmed.items[0]!,
      message: { ...trimmed.items[0]!.message, id: 'omitted-old' as MessageId, turnId: 'old' as TurnId },
    },
    ...s.items,
  ];
  trimmed.continuations = s.continuations;
  const continued = await builder().build(historyInput(trimmed));
  expect(continued.status === 'ready' && continued.responses.decision.kind).toBe('append');
  expect(continued.status === 'ready' && continued.omittedMessageIds).toEqual(['omitted-old']);
  const changed = historyInput(s);
  changed.systemPrompt = 'different';
  await expect(builder().build(changed)).rejects.toMatchObject({ code: 'CONTINUATION_PREFIX_CHANGED' });
  const currentBackground = { ...historyInput(s), background: ['Updated skill reference'] };
  await expect(builder().build(currentBackground)).rejects.toMatchObject({
    code: 'CONTINUATION_PREFIX_CHANGED',
  });
  const later = surface();
  const nextTurn = 'next-turn' as TurnId;
  const nextMessage = later.items[0]!;
  later.items = [
    ...s.items,
    {
      ...nextMessage,
      orderSeq: 3,
      message: { ...nextMessage.message, id: 'next-message' as MessageId, turnId: nextTurn },
    },
  ];
  later.continuations = s.continuations;
  const after = await builder().build({
    ...currentBackground,
    surface: later,
    selection: { requiredTurnId: nextTurn, relevantTurnIds: [turnId], keepRecentTurns: 2 },
  });
  if (after.status !== 'ready') throw new Error('new Turn unavailable');
  expect(after.responses.decision).toMatchObject({ kind: 'reset', reason: 'prefix_changed' });
  expect(after.responses.transport.kind).toBe('local_replay');
  expect(JSON.stringify(after.responses.fullInput)).toContain('Updated skill reference');
  expect(JSON.stringify(after.responses.fullInput)).not.toContain('opaque');
  const low = historyInput(s);
  low.budget = { ...low.budget, maxInputTokens: 1 };
  await expect(builder().build(low)).rejects.toMatchObject({ code: 'CONTINUATION_BUDGET_EXCEEDED' });
});

it('blocks an incomplete tool group and rejects an in-flight request before assembling history', async () => {
  const pending = surface();
  const first = 'first' as import('@saturn-universe/core').ToolCallId;
  const second = 'second' as import('@saturn-universe/core').ToolCallId;
  pending.groups = [
    {
      assistantMessageId: 'assistant' as MessageId,
      callIds: [first, second],
      settledCallIds: [first],
      complete: false,
    },
  ];
  const before = hash(pending);
  expect(await builder().build(historyInput(pending))).toEqual({ status: 'blocked', callIds: [second] });
  expect(hash(pending)).toBe(before);
  const inFlight = surface();
  inFlight.pendingRequestIds = ['request' as import('@saturn-universe/core').RequestId];
  await expect(builder().build(historyInput(inFlight))).rejects.toMatchObject({ code: 'MODEL_IN_FLIGHT' });
});

it('accepts the exact required history budget and rejects one token less without truncation', async () => {
  const counter = {
    async estimate() {
      return { inputTokens: 3, accuracy: 'conservative_estimate' as const };
    },
  };
  const input = historyInput();
  input.budget = { ...input.budget, maxInputTokens: 3 };
  const exact = await builder(counter).build(input);
  expect(exact.status).toBe('ready');
  if (exact.status === 'ready') expect(exact.selectedMessageIds).toEqual(['user']);
  const below = await builder(counter).build({ ...input, budget: { ...input.budget, maxInputTokens: 2 } });
  expect(below.status).toBe('over_budget');
  expect(input.surface.items[0]!.message).toMatchObject({
    content: [{ type: 'text', text: 'current input' }],
  });
});

it('propagates artifact capability and real reader failures through History', async () => {
  const root = await mkdtemp(path.resolve('.tmp/m3-a2-history-artifacts-'));
  const store = new LocalArtifactStore(root);
  const ref = await store.put(new TextEncoder().encode('image'), 'image/png');
  const input = historyInput();
  input.binding = { ...input.binding, codecId: 'saturn-responses' };
  const current = surface();
  const history = createHistoryBuilder({ hash, codecs: responsesCodecs, artifactReader: store, counter });
  for (const part of [
    { type: 'image' as const, artifact: ref },
    { type: 'file' as const, artifact: ref, name: 'file.bin' },
  ]) {
    current.items = [
      { ...current.items[0]!, message: { ...current.items[0]!.message, role: 'user', content: [part] } },
    ];
    input.surface = current;
    await expect(history.build(input)).rejects.toMatchObject({ error: { code: 'unsupported_capability' } });
  }
  const missingReader = createHistoryBuilder({ hash, codecs: responsesCodecs, counter });
  await expect(missingReader.build(input)).rejects.toMatchObject({ code: 'UNSUPPORTED_ARTIFACT' });
  input.capabilities = { ...input.capabilities, images: true, files: true };
  await writeFile(store.pathFor(ref), 'tampered');
  await expect(history.build(input)).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' });
});

it.each(['vision', 'text-only', 'legacy', 'capped', 'pruned', 'durable'] as const)(
  'assembles and reconstructs %s tool image history',
  async (mode) => {
    const s = surface();
    const input = historyInput(s);
    input.binding = { ...input.binding, codecId: 'saturn-responses' };
    input.capabilities = { ...input.capabilities, images: mode !== 'text-only' };
    let reads = 0;
    const history = createHistoryBuilder({
      hash,
      codecs: responsesCodecs,
      artifactReader: {
        async read() {
          reads++;
          return Buffer.from('image bytes');
        },
      },
      counter,
    });
    const scope = { ...request, kind: 'agent_session' as const };
    function record(built: Extract<HistoryBuildResult, { status: 'ready' }>, calls: boolean) {
      const pair = modelPair(scope, turnId, built.responses, calls);
      const sourceEventId = `resp-${s.items.length}` as EventId;
      s.items = [
        ...s.items,
        { sourceEventId, orderSeq: s.items.length + 1, orderPart: 0, active: true, message: pair.assistant },
      ];
      s.continuations = [
        ...s.continuations,
        {
          requestEventId: `req-${s.items.length}` as EventId,
          responseEventId: sourceEventId,
          assistantMessageId: pair.assistant.id,
          requestPlan: slimResponsesPlan(built.responses, built.messages),
          selectedMessageIds: built.selectedMessageIds,
          state: { ...pair.response.continuation, binding: input.binding },
          active: true,
          callBindings: [],
        },
      ];
      return pair;
    }
    const initial = await history.build(input);
    if (initial.status !== 'ready') throw new Error('fixture failed');
    if (mode === 'legacy') delete (initial.responses as { compactToolData?: true }).compactToolData;
    const first = record(initial, true);
    const imageOutcome = {
      status: 'success',
      content: [
        { type: 'text', text: 'Screenshot' },
        {
          type: 'image',
          artifact: { artifactId: 'test-image', mediaType: 'image/png', sha256: 'hash', byteLength: 11 },
          alt: 'screenshot.png',
        },
      ],
    } as const;
    const cappedImageOutcome = {
      ...imageOutcome,
      content: ['first', 'second'].map((alt) => ({
        ...imageOutcome.content[1],
        alt,
        artifact: { ...imageOutcome.content[1].artifact, byteLength: 4 * 1024 * 1024 },
      })),
    };
    s.items = [
      ...s.items,
      ...first.assistant.toolCalls.map((call, index) => ({
        sourceEventId: `tool-result-${index}` as EventId,
        orderSeq: s.items.length + index + 1,
        orderPart: 0,
        active: true,
        message: {
          id: `tool-${index}` as MessageId,
          agentSessionId,
          runId,
          turnId,
          role: 'tool' as const,
          result: {
            toolCallId: call.id,
            effect: 'none' as const,
            outcome:
              mode === 'capped'
                ? cappedImageOutcome
                : index === 0
                  ? imageOutcome
                  : {
                      status: 'success' as const,
                      content: [{ type: 'text' as const, text: '{"note":"Text result in the same batch"}' }],
                      data: { note: 'Text result in the same batch' },
                    },
          },
        },
      })),
    ];
    const frozen = { ...input, frozenRequest: slimModelRequest(first.request) };
    const current = await history.build(frozen);
    if (current.status !== 'ready') throw new Error('fixture failed');
    let withResults = current;
    if (mode === 'legacy') {
      const { toolImageOutputs: _multimodal, ...responses } = current.responses;
      const fullInput = responses.fullInput.map((item) =>
        item.type === 'function_call_output' && item.call_id === 'call_0'
          ? { ...item, output: canonicalJson(imageOutcome) }
          : item,
      );
      withResults = { ...current, responses: { ...responses, fullInput, fullInputDigest: hash(fullInput) } };
    }
    if (withResults.status !== 'ready') throw new Error('fixture failed');
    const output = withResults.responses.fullInput.find(
      (item) => item.call_id === 'call_0' && item.type === 'function_call_output',
    )?.output;
    const textOutput = withResults.responses.fullInput.at(-1)?.output;
    if (mode !== 'capped') {
      expect((textOutput as string).match(/Text result in the same batch/g)).toHaveLength(
        mode === 'legacy' ? 2 : 1,
      );
    }
    expect(textOutput).toContain(
      mode === 'capped' ? 'reached its maximum tool image size' : 'Text result in the same batch',
    );
    if (mode === 'vision' || mode === 'pruned' || mode === 'durable') {
      expect(output).toEqual([
        { type: 'input_text', text: expect.stringContaining('screenshot.png') },
        {
          type: 'input_image',
          image_url: `data:image/png;base64,${Buffer.from('image bytes').toString('base64')}`,
        },
      ]);
      expect(reads).toBe(1);
    } else if (mode === 'text-only') {
      expect(output).toContain('selected model does not support image input');
      expect(reads).toBe(0);
    } else if (mode === 'legacy') {
      expect(output).toBe(canonicalJson(imageOutcome));
      expect(withResults.responses.toolImageOutputs).toBeUndefined();
    } else {
      expect(output).toHaveLength(3);
      expect(reads).toBe(2);
    }
    record(withResults, false);
    const previousReads = reads;
    const replay = await history.build(frozen);
    if (replay.status !== 'ready') throw new Error('fixture failed');
    expect(replay.responses.fullInput.slice(0, withResults.responses.fullInput.length)).toEqual(
      withResults.responses.fullInput,
    );
    if (mode === 'legacy') expect(reads).toBe(previousReads);
    if (mode === 'pruned' || mode === 'durable') {
      record(replay, false);
      const beforePruning = reads;
      if (mode === 'durable') s.prunedToolImageCallIds = [first.assistant.toolCalls[0]!.id];
      const pruningInput = { ...frozen, pruneToolResults: mode === 'pruned' };
      const pruned = await history.build(pruningInput);
      if (pruned.status !== 'ready') throw new Error('fixture failed');
      expect(pruned.responses.decision).toMatchObject({ kind: 'reset', reason: 'history_trimmed' });
      expect(
        pruned.responses.fullInput.find((item) => item.type === 'function_call_output')?.output,
      ).toContain('Older images omitted to fit the context window');
      record(pruned, false);
      const prunedReplay = await history.build(pruningInput);
      if (prunedReplay.status !== 'ready') throw new Error('fixture failed');
      expect(prunedReplay.responses.decision.kind).toBe('append');
      expect(prunedReplay.responses.prunedToolImageCallIds).toEqual(pruned.responses.prunedToolImageCallIds);
      expect(prunedReplay.responses.fullInput.slice(0, pruned.responses.fullInput.length)).toEqual(
        pruned.responses.fullInput,
      );
      expect(reads).toBe(beforePruning);
    }
  },
);

it('bounds only measured prefix drift and charges every new item', () => {
  const cost = (inputTokens: number, unchanged: boolean, estimated = false, text = '') =>
    estimateResponsesInputTokens({
      tools: [],
      responses: {
        fullInput: text ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }] : [],
      },
      replay: {
        inputCount: 0,
        outputStart: 0,
        ...(unchanged ? { unchangedConfiguration: true as const } : {}),
        usage: { inputTokens, outputTokens: 1, accuracy: estimated ? 'estimated' : 'reported' },
      },
    });
  expect(cost(50_000, true)).toBe(cost(50_000, false));
  expect(cost(860_238, true, true)).toBe(cost(860_238, false));
  expect(cost(860_238, false)).toBe(946_295);
  expect(cost(860_238, true)).toBe(876_655);
  expect(cost(860_238, true, false, 'extra output '.repeat(500))).toBeGreaterThan(cost(860_238, true));
});

it('quotes displaced turns within spare budget, persisting exactly one copy through native replay', async () => {
  const s = surface();
  const original = s.items[0]!;
  if (original.message.role !== 'user') throw new Error('fixture');
  s.lastCompactionSeq = 1;
  const old = 'earlier' as TurnId;
  const rows = Array.from({ length: 500 }, (_, i) => 'record=' + i + ' status=ok').join('\n');
  const text = [rows, 'Revised target = staging-44', rows].join('\n');
  const oldAssistant = {
    ...original.message,
    role: 'assistant' as const,
    toolCalls: [],
    turnId: old,
    id: 'ended' as MessageId,
  };
  s.items = [
    {
      ...original,
      message: {
        ...original.message,
        turnId: old,
        id: 'paste' as MessageId,
        content: [{ type: 'text', text }],
      },
    },
    { ...original, orderSeq: 2, message: oldAssistant },
    { ...original, orderSeq: 3 },
  ];
  const input = historyInput(s);
  input.budget = { ...input.budget, contextWindow: 1_000_000, maxInputTokens: 934400 };
  input.selection = { ...input.selection, keepRecentTurns: 'budget' };
  const limited = (spare: number) =>
    builder({
      async estimate(value) {
        const cost = await counter.estimate(value);
        return { ...cost, inputTokens: cost.inputTokens + 934400 - spare };
      },
    });
  const result = await limited(1000).build(input);
  if (result.status !== 'ready') throw new Error('fixture');
  expect(result.selectedMessageIds).toEqual(['user']);
  expect(result.omittedMessageIds).toEqual(['paste', 'ended']);
  const plan = slimResponsesPlan(result.responses, result.messages);
  expect(JSON.stringify(plan.initialBackground)).toContain('staging-44');
  expect(JSON.stringify(plan.initialBackground)).not.toContain('record=100');
  const bare = await limited(65).build(input);
  expect(bare.status === 'ready' && bare.responses.backgroundDigest).toBeUndefined();
  const noHistory = await limited(1000).build({
    ...input,
    selection: { ...input.selection, keepRecentTurns: 0 },
  });
  expect(noHistory.status === 'ready' && noHistory.responses.backgroundDigest).toBeUndefined();

  const { assistant, response } = modelPair(
    { ...request, kind: 'agent_session' },
    turnId,
    result.responses,
    false,
  );
  s.items = [...s.items, { ...original, orderSeq: 4, message: assistant }];
  s.continuations = [
    {
      requestEventId: 'req' as EventId,
      responseEventId: 'res' as EventId,
      assistantMessageId: assistant.id,
      requestPlan: plan,
      selectedMessageIds: result.selectedMessageIds,
      state: response.continuation,
      active: true,
      callBindings: [],
    },
  ];
  const next = await limited(1000).build(input);
  if (next.status !== 'ready') throw new Error('fixture');
  expect(next.responses.decision.kind).toBe('append');
  expect(JSON.stringify(next.responses.fullInput).match(/staging-44/g)).toHaveLength(1);
  expect(next.responses.fullInput.slice(0, result.responses.fullInput.length)).toEqual(
    result.responses.fullInput,
  );
});

it('only quotes visible, unpruned evidence from completed turns with result access', async () => {
  const s = surface();
  const original = s.items[0]!;
  if (original.message.role !== 'user') throw new Error('fixture');
  const old = 'past' as TurnId;
  const callId = 'verified-shell' as import('@saturn-universe/core').ToolCallId;
  const id = 'call' as MessageId;
  const turn = { ...original.message, turnId: old };
  s.lastCompactionSeq = 1;
  s.items = [
    {
      ...original,
      message: {
        ...turn,
        id: 'old-input' as MessageId,
        content: [{ type: 'text', text: 'z'.repeat(20000) }],
      },
    },
    {
      ...original,
      orderSeq: 2,
      message: {
        ...turn,
        id,
        role: 'assistant',
        toolCalls: [
          {
            id: callId,
            assistantMessageId: id,
            providerCallId: 'wire',
            callIndex: 0,
            toolName: 'shell',
            toolVersion: '1',
            arguments: { kind: 'json', value: { command: 'hidden argument' } },
          },
        ],
      },
    },
    {
      ...original,
      orderSeq: 3,
      message: {
        ...turn,
        id: 'result' as MessageId,
        role: 'tool',
        result: {
          toolCallId: callId,
          effect: 'none',
          outcome: {
            status: 'success',
            content: [{ type: 'text', text: 'PASS receipt-101' }],
            data: { secret: 'hidden metadata' },
          },
        },
      },
    },
    {
      ...original,
      orderSeq: 4,
      message: { ...turn, role: 'assistant', toolCalls: [], id: 'old-end' as MessageId },
    },
    { ...original, orderSeq: 5 },
  ];
  const input = historyInput(s);
  input.budget = {
    ...input.budget,
    contextWindow: 1_000_000,
    maxInputTokens: 934400,
    preferredInputTokens: 2000,
  };
  input.selection = { ...input.selection, keepRecentTurns: 'budget' };
  const view = async () => {
    const built = await builder().build(input);
    if (built.status !== 'ready') throw new Error('fixture');
    return JSON.stringify(built.responses.fullInput);
  };
  expect(await view()).not.toContain('receipt-101');
  input.tools = [
    {
      canonicalName: 'read_tool_result',
      wireName: 'read_tool_result',
      version: '1',
      description: 'Read tool result',
      inputSchema: { type: 'object' },
    },
  ];
  const visible = await view();
  expect(visible).toContain('receipt-101');
  expect(visible).not.toContain('hidden');
  s.prunedToolCallIds = [callId];
  expect(await view()).not.toContain('receipt-101');
});
