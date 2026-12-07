import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  canonicalJson,
  COMPACTION_SUMMARY_MARKER,
  contextCompactionThreshold,
  estimateResponsesInputTokens,
  groupSurfaceUnits,
  pruneToolOutcome,
  selectPrunableToolCallIds,
  selectSafeCompactionPrefix,
  shouldTriggerCompaction,
  slimModelRequest,
} from '@saturn-universe/core';
import type {
  AgentExecutionScope,
  AgentId,
  AgentSessionId,
  AssistantMessage,
  CommandId,
  CommitReceipt,
  EventId,
  EventPosition,
  EventIntent,
  MessageId,
  ModelCapabilities,
  ModelGateway,
  ModelRequest,
  ModelResponse,
  ProviderBinding,
  RequestId,
  RunConfig,
  RunId,
  RuntimeEvent,
  SessionId,
  SessionSurface,
  StepId,
  SurfaceItem,
  ToolCallId,
  ToolMessage,
  TurnId,
  UserMessage,
  WorkspaceId,
} from '@saturn-universe/core';
import {
  createBuiltinProviders,
  createContextComposer,
  createHistoryBuilder,
} from '@saturn-universe/context';
import { initialProjection, projectBatch, type ProjectionState } from '@saturn-universe/projections';
import {
  autoCompactSurface,
  compactSurface,
  createAgentLoop,
  preparePreflightSummaryPlan,
} from '@saturn-universe/runtime';

const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

const testCapabilities: ModelCapabilities = {
  contextWindow: 10000,
  maxOutputTokens: 1024,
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
    assistantPhase: 'supported',
    reasoningModel: false,
    reasoningEfforts: [],
    reasoningSummary: false,
    reasoningContexts: [],
    instructionPlacement: 'instructions',
    parallelToolCallsParameter: true,
    truncation: 'explicit_disabled',
    metadataParameter: false,
  },
};

const testBinding: ProviderBinding = {
  profileId: 'fixture',
  profileRevision: '1',
  endpointFingerprint: 'ep',
  credentialScopeRef: 'env:KEY',
  modelId: 'test-model',
  codecId: 'saturn-responses',
  codecVersion: 1,
  compatibilityKey: 'compat',
  capabilityDigest: 'cap',
};

const testConfig: RunConfig = {
  modeRef: 'default@1',
  model: { providerId: 'fixture', modelId: 'test-model', profileRef: 'fixture@1' },
  policyVersion: '1',
  toolSetVersion: '1',
  limits: {
    maxModelAttempts: 0,
    maxToolCalls: 0,
    maxSteps: 0,
    maxTotalTokens: 0,
    modelTimeoutMs: 30000,
    toolTimeoutMs: 30000,
    maxParallelTools: 4,
  },
  retry: { modelMaxAttemptsPerCall: 2, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 50 },
  responses: { storage: 'local_stateless' },
};

const testToolDef = {
  name: 'read_file',
  version: '1',
  description: 'Read a file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  effect: 'none' as const,
  idempotency: 'idempotent' as const,
  approval: 'none' as const,
  timeoutMs: 10000,
  concurrency: 'parallel' as const,
};

const testCodec = {
  id: 'saturn-responses',
  version: 1,
  decodeOutput: () => [],
  replayItem: (item: { kind: string; value: Record<string, unknown> }) => ({
    input: item.value as never,
    removedOutputOnlyPaths: [],
  }),
};

function makeSurfaceWithSteps(
  stepCount: number,
  toolPayloadSize: number,
): {
  surface: SessionSurface;
  route: AgentExecutionScope;
  turnId: TurnId;
  runId: RunId;
} {
  const workspaceId = 'ws-1' as WorkspaceId;
  const sessionId = 'sess-1' as SessionId;
  const runId = 'run-1' as RunId;
  const agentId = 'agent-1' as AgentId;
  const agentSessionId = 'as-1' as AgentSessionId;
  const turnId = 'turn-1' as TurnId;
  const route: AgentExecutionScope = {
    kind: 'agent_session',
    workspaceId,
    sessionId,
    runId,
    agentId,
    agentSessionId,
  };

  const items: SurfaceItem[] = [];
  const groups: SessionSurface['groups'][number][] = [];
  let seq = 1;

  const userMsg: UserMessage = {
    id: 'msg-user-0' as MessageId,
    agentSessionId,
    runId,
    turnId,
    role: 'user',
    content: [{ type: 'text', text: 'Investigate the large workspace log and fix the failing module.' }],
  };
  items.push({
    message: userMsg,
    sourceEventId: `ev-${seq}` as EventId,
    orderSeq: seq++,
    orderPart: 0,
    active: true,
  });

  for (let s = 1; s <= stepCount; s++) {
    const asstId = `msg-asst-${s}` as MessageId;
    const callId = `call-${s}` as ToolCallId;
    const asstMsg: AssistantMessage = {
      id: asstId,
      agentSessionId,
      runId,
      turnId,
      role: 'assistant',
      content: [{ type: 'text', text: `Step ${s}: inspecting file_${s}.log` }],
      toolCalls: [
        {
          id: callId,
          assistantMessageId: asstId,
          providerCallId: `pcall_${s}`,
          callIndex: 0,
          toolName: 'read_file',
          toolVersion: '1',
          arguments: { kind: 'json', value: { path: `file_${s}.log` } },
        },
      ],
    };
    const asstSeq = seq++;
    items.push({
      message: asstMsg,
      sourceEventId: `ev-asst-${s}` as EventId,
      orderSeq: asstSeq,
      orderPart: 0,
      active: true,
    });
    const payload = `HEADER_${s}:` + 'X'.repeat(toolPayloadSize) + `:FOOTER_${s}`;
    const toolMsg: ToolMessage = {
      id: `msg-tool-${s}` as MessageId,
      agentSessionId,
      runId,
      turnId,
      role: 'tool',
      result: {
        toolCallId: callId,
        effect: 'none',
        outcome: { status: 'success', content: [{ type: 'text', text: payload }] },
      },
    };
    items.push({
      message: toolMsg,
      sourceEventId: `ev-tool-${s}` as EventId,
      orderSeq: asstSeq,
      orderPart: 1,
      active: true,
    });
    groups.push({
      assistantMessageId: asstId,
      callIds: [callId],
      settledCallIds: [callId],
      complete: true,
    });
  }

  return {
    route,
    turnId,
    runId,
    surface: {
      agentSessionId,
      projectionVersion: 2,
      lastStreamSeq: seq,
      throughPosition: String(seq) as EventPosition,
      generation: 1,
      items,
      groups,
      continuations: [],
      pendingRequestIds: [],
    },
  };
}

describe('Module A: Two-stage auto-compaction', () => {
  it('Stage 1 Pruner deterministically middle-truncates old large tool outputs while preserving recent 2 steps and immutable originals', () => {
    const { surface } = makeSurfaceWithSteps(5, 12000);
    const active = surface.items.filter((item) => item.active);
    const prunable = selectPrunableToolCallIds(active, {
      contextWindow: 10000,
      minRecentSteps: 2,
      tailWindowRatio: 0.16,
    });

    // Steps 4 and 5 must be protected (recent 2 steps); steps 1..3 are eligible for pruning.
    expect(prunable.has('call-1' as ToolCallId)).toBe(true);
    expect(prunable.has('call-2' as ToolCallId)).toBe(true);
    expect(prunable.has('call-3' as ToolCallId)).toBe(true);
    expect(prunable.has('call-4' as ToolCallId)).toBe(false);
    expect(prunable.has('call-5' as ToolCallId)).toBe(false);

    const oldTool = active.find(
      (item) => item.message.role === 'tool' && item.message.result.toolCallId === ('call-1' as ToolCallId),
    )!.message as ToolMessage;
    const originalSnapshot = structuredClone(oldTool.result.outcome);

    const pruned = pruneToolOutcome(oldTool.result.outcome);
    expect(pruned.prunedChars).toBeGreaterThan(8000);
    expect(pruned.outcome.status).toBe('success');
    if (pruned.outcome.status === 'success') {
      const text = (pruned.outcome.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('HEADER_1:');
      expect(text).toContain(':FOOTER_1');
      expect(text).toMatch(/\.\.\.\[pruned \d+ chars; full output stored locally\]\.\.\./);
      expect(text.length).toBeLessThan(4000);
    }
    // Immutable original event outcome must remain completely untouched.
    expect(oldTool.result.outcome).toEqual(originalSnapshot);
  });

  it('triggers compaction pressure accurately via thresholdRatio (0.78) and min headroom guard', () => {
    expect(shouldTriggerCompaction(7799, 10000)).toBe(false);
    expect(shouldTriggerCompaction(7800, 10000)).toBe(true);
    expect(shouldTriggerCompaction(934465, 1_000_000)).toBe(true);
    expect(shouldTriggerCompaction(780_000, 1_000_000)).toBe(true);
    expect(shouldTriggerCompaction(700_000, 1_000_000)).toBe(false);
    const inputBudget = 1_000_000 - 384_000 - 64;
    expect(contextCompactionThreshold(1_000_000, inputBudget)).toBe(550_400);
    expect(shouldTriggerCompaction(550_399, 1_000_000, { thresholdRatio: 0.72 }, inputBudget)).toBe(false);
    expect(shouldTriggerCompaction(550_400, 1_000_000, { thresholdRatio: 0.72 }, inputBudget)).toBe(true);
    expect(contextCompactionThreshold(1_000_000, inputBudget, { thresholdRatio: 0.45 })).toBe(450_000);
    expect(contextCompactionThreshold(1_000_000, 30_000)).toBe(23_400);
  });

  it('Pre-flight window guard halves prefix on atomic unit boundaries (up to 3 times) without splitting tool pairs', () => {
    const { surface } = makeSurfaceWithSteps(8, 9000);
    const selected = selectSafeCompactionPrefix(surface, {
      contextWindow: 10000,
      minRecentSteps: 2,
      tailWindowRatio: 0.16,
    });
    expect(selected).toBeDefined();
    expect(selected!.units.length).toBe(7); // user + 6 steps

    // Tight summary model window forces pre-flight halving (0.75 * 4000 = 3000 tokens).
    const plan = preparePreflightSummaryPlan(selected!.units, 4000, {
      preflightWindowRatio: 0.75,
      maxHalvings: 3,
    });
    expect(plan).toBeDefined();
    expect(plan!.halvings).toBeGreaterThanOrEqual(1);
    expect(plan!.halvings).toBeLessThanOrEqual(3);
    expect(plan!.estimatedTokens).toBeLessThanOrEqual(Math.floor(4000 * 0.75));
    expect(plan!.units.length).toBeLessThan(selected!.units.length);

    // Verify no assistant/tool pair is ever split in plan.items.
    const ids = new Set(plan!.items.map((item) => item.message.id));
    for (const item of plan!.items) {
      if (item.message.role === 'assistant') {
        for (const call of item.message.toolCalls) {
          expect(
            plan!.items.some(
              (candidate) =>
                candidate.message.role === 'tool' && candidate.message.result.toolCallId === call.id,
            ),
          ).toBe(true);
        }
      }
      if (item.message.role === 'tool') {
        const toolCallId = item.message.result.toolCallId;
        expect(
          plan!.items.some(
            (candidate) =>
              candidate.message.role === 'assistant' &&
              ids.has(candidate.message.id) &&
              candidate.message.toolCalls.some((c) => c.id === toolCallId),
          ),
        ).toBe(true);
      }
    }
  });

  it('uses normal Host token accounting for Chinese and leaves an oversized user unit intact', async () => {
    const { surface } = makeSurfaceWithSteps(5, 0);
    const user = surface.items[0]!;
    if (user.message.role !== 'user') throw new Error('Expected a user message');
    const chinese = '写作约束：保留中文标题，按时间排序，保留关键引文。'.repeat(100);
    const units = groupSurfaceUnits([
      { ...user, message: { ...user.message, content: [{ type: 'text', text: chinese }] } },
      ...surface.items.slice(1),
    ]);
    expect(preparePreflightSummaryPlan(units, 4000)).toBeUndefined();
    const larger = preparePreflightSummaryPlan(units, 12000);
    expect(larger?.transcript).toContain(chinese);
    expect(larger?.estimatedTokens).toBeGreaterThan(chinese.length);
  });

  it('leaves history intact when the summary call fails, is truncated or produces longer text', async () => {
    const { surface, route, turnId } = makeSurfaceWithSteps(5, 4000);
    const append = vi.fn();
    const logger = { info: vi.fn(), error: vi.fn() };

    const makeDeps = (generateImpl: ModelGateway['generate']) => ({
      surface: { read: async () => surface },
      state: {
        turn: async () => ({
          id: turnId,
          runId: route.runId,
          agentSessionId: route.agentSessionId,
          inputMessageId: 'msg-user-0' as MessageId,
          ordinal: 1,
          status: 'running' as const,
        }),
      } as never,
      journal: {
        event: (type: string, scope: unknown, payload: unknown) => ({
          id: randomUUID() as EventId,
          type,
          eventVersion: 1,
          scope,
          payload,
          occurredAt: new Date().toISOString(),
          causationId: null,
        }),
        append,
      } as never,
      gateway: {
        describe: async () => ({ binding: testBinding, capabilities: testCapabilities }),
        generate: generateImpl,
        execute: generateImpl,
        stream: async function* () {},
      } as ModelGateway,
      hash,
      id: randomUUID,
      logger,
    });

    // Case 1: summary LLM fails -> degrades safely, never throws, never commits.
    const failedOutcome = await autoCompactSurface(
      makeDeps(async () => {
        throw new Error('rate limit 429');
      }),
      {
        route,
        turnId,
        config: testConfig,
        contextWindow: 10000,
        signal: new AbortController().signal,
      },
    );
    expect(failedOutcome).toEqual({ compacted: false, reason: 'summary_call_failed' });
    expect(append).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();

    const respond = (text: string, finishReason: ModelResponse['finishReason']) =>
      makeDeps(async (req): Promise<ModelResponse> => {
        expect(req.budget.estimatedInputTokens).toBe(estimateResponsesInputTokens(req));
        expect(req.budget.reservedTotalTokens).toBeLessThanOrEqual(testCapabilities.contextWindow);
        return {
          requestId: req.id,
          providerResponseId: 'resp-summary',
          content: [{ type: 'text', text }],
          toolCalls: [],
          continuation: {
            version: 1,
            protocol: 'openai-responses',
            binding: testBinding,
            epochId: req.responses.epochId,
            responseId: 'resp-summary',
            sourceRequestId: req.id,
            requestInputDigest: req.responses.fullInputDigest,
            configurationDigest: req.responses.configurationDigest,
            outputItems: [],
            outputDigest: hash([]),
            providerMetadata: {},
            capture: { source: 'wire_json', complete: true },
          },
          turnDisposition: 'final',
          finishReason,
          usage: { inputTokens: 100, outputTokens: 200, accuracy: 'reported' },
        };
      });
    const compactOptions = {
      route,
      turnId,
      config: testConfig,
      contextWindow: 10000,
      signal: new AbortController().signal,
    };
    const truncatedOutcome = await autoCompactSurface(
      respond('Incomplete summary', 'length'),
      compactOptions,
    );
    expect(truncatedOutcome).toEqual({ compacted: false, reason: 'incomplete_summary' });
    expect(append).not.toHaveBeenCalled();
    const bloatedOutcome = await autoCompactSurface(respond('B'.repeat(30000), 'stop'), compactOptions);
    expect(bloatedOutcome).toEqual({ compacted: false, reason: 'summary_not_shorter' });
    expect(append).not.toHaveBeenCalled();
  });

  it('compacts early closed step prefix inside a running Turn, resets epoch cleanly, and replays deterministically', async () => {
    const workspaceId = 'ws-live' as WorkspaceId;
    const sessionId = 'sess-live' as SessionId;
    const runId = 'run-live' as RunId;
    const agentId = 'agent-live' as AgentId;
    const agentSessionId = 'as-live' as AgentSessionId;
    const turnId = 'turn-live' as TurnId;
    const inputMsgId = 'msg-in-0' as MessageId;
    const now = '2026-11-24T00:00:00.000Z';

    let position = 0n;
    const streamSeqs = new Map<string, number>();
    const allEvents: RuntimeEvent[] = [];
    let projection: ProjectionState = initialProjection();

    const commitEvents = (
      events: { type: RuntimeEvent['type']; scope: RuntimeEvent['scope']; payload: unknown }[],
    ) => {
      const built: RuntimeEvent[] = events.map((ev, idx) => {
        position += 1n;
        const streamKind = ev.scope.kind;
        const streamId =
          ev.scope.kind === 'workspace'
            ? ev.scope.workspaceId
            : ev.scope.kind === 'session'
              ? ev.scope.sessionId
              : ev.scope.kind === 'run'
                ? ev.scope.runId
                : ev.scope.agentSessionId;
        const key = `${streamKind}:${streamId}`;
        const nextSeq = (streamSeqs.get(key) ?? 0) + 1;
        streamSeqs.set(key, nextSeq);
        return {
          id: randomUUID() as EventId,
          type: ev.type,
          envelopeVersion: 1,
          eventVersion: 1,
          scope: ev.scope,
          stream: { kind: streamKind, id: streamId },
          streamSeq: nextSeq,
          position: position.toString() as EventPosition,
          occurredAt: now,
          recordedAt: now,
          metadata: {
            actor: { kind: 'runtime', id: 'saturn' },
            correlationId: 'corr',
            causationId: null,
            commandId: randomUUID() as CommandId,
            commandHash: 'h',
            commandEventIndex: idx,
            commandEventCount: events.length,
          },
          payload: ev.payload,
        } as RuntimeEvent;
      });
      projection = projectBatch(projection, built, hash);
      allEvents.push(...built);
    };

    const wsScope = { kind: 'workspace' as const, workspaceId };
    const sessScope = { kind: 'session' as const, workspaceId, sessionId };
    const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
    const agScope: AgentExecutionScope = {
      kind: 'agent_session',
      workspaceId,
      sessionId,
      runId,
      agentId,
      agentSessionId,
    };

    commitEvents([
      {
        type: 'workspace.created',
        scope: wsScope,
        payload: { workspace: { id: workspaceId, rootUri: 'file:///ws', status: 'open', createdAt: now } },
      },
      {
        type: 'agent.created',
        scope: wsScope,
        payload: {
          agent: {
            id: agentId,
            workspaceId,
            role: 'main',
            defaultScope: 'session',
            modeRef: 'default@1',
            createdAt: now,
          },
        },
      },
      {
        type: 'session.created',
        scope: sessScope,
        payload: { session: { id: sessionId, workspaceId, title: 'live', status: 'open', createdAt: now } },
      },
      {
        type: 'agent_session.created',
        scope: { kind: 'agent_session', workspaceId, sessionId, agentId, agentSessionId },
        payload: {
          agentSession: {
            id: agentSessionId,
            workspaceId,
            agentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: now,
          },
        },
      },
      {
        type: 'session.agent.bound',
        scope: sessScope,
        payload: { binding: { sessionId, agentId, agentSessionId, role: 'main' } },
      },
    ]);

    commitEvents([
      {
        type: 'run.created',
        scope: runScope,
        payload: { runId, inputMessageId: inputMsgId, workingDirectoryUri: 'file:///ws' },
      },
      {
        type: 'run.agent.attached',
        scope: runScope,
        payload: { membership: { runId, agentId, agentSessionId, role: 'main', config: testConfig } },
      },
      { type: 'turn.queued', scope: agScope, payload: { turnId, ordinal: 1, inputMessageId: inputMsgId } },
      {
        type: 'message.user.added',
        scope: agScope,
        payload: {
          message: {
            id: inputMsgId,
            agentSessionId,
            runId,
            turnId,
            role: 'user',
            content: [{ type: 'text', text: 'Inspect 4 modules in one turn.' }],
          },
        },
      },
      { type: 'run.started', scope: runScope, payload: { startedAt: now } },
      { type: 'turn.started', scope: agScope, payload: { turnId, startedAt: now } },
    ]);

    // Simulate 4 completed tool steps inside the SAME active running turn.
    for (let s = 1; s <= 4; s++) {
      const stepId = `step-${s}` as StepId;
      const reqId = `req-${s}` as RequestId;
      const asstId = `asst-${s}` as MessageId;
      const callId = `tc-${s}` as ToolCallId;
      const toolMsgId = `tm-${s}` as MessageId;
      const planInput = [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: `step ${s}` }] },
      ];
      const req: ModelRequest = {
        id: reqId,
        callGroupId: reqId,
        attempt: 1,
        agentSessionId,
        runId,
        turnId,
        model: testConfig.model,
        binding: testBinding,
        messages: [],
        responses: {
          version: 1,
          binding: testBinding,
          epochId: 'epoch-initial',
          decision: { kind: 'new' },
          fullInput: planInput,
          fullInputDigest: hash(planInput),
          configurationDigest: 'cfg',
          replaySources: [],
          transport: { kind: 'local_replay' },
        },
        responsesOptions: testConfig.responses,
        tools: [],
        output: { kind: 'text' },
        maxOutputTokens: 256,
        budget: { estimatedInputTokens: 500, reservedTotalTokens: 756, accuracy: 'conservative_estimate' },
        context: {
          surfaceSeq: projection.surfaces[agentSessionId]!.lastStreamSeq,
          selectedMessageIds: projection.surfaces[agentSessionId]!.items.filter((i) => i.active).map(
            (i) => i.message.id,
          ),
          assemblyHash: 'ah',
          providerVersions: {},
        },
      };
      commitEvents([
        {
          type: 'step.started',
          scope: agScope,
          payload: { step: { id: stepId, turnId, ordinal: s * 2 - 1, kind: 'model', status: 'running' } },
        },
        { type: 'model.requested', scope: agScope, payload: { stepId, request: slimModelRequest(req) } },
      ]);
      const outputItems = [
        {
          kind: 'function_call' as const,
          value: {
            type: 'function_call' as const,
            id: `fc_${s}`,
            call_id: `pc_${s}`,
            name: 'read_file',
            arguments: `{"path":"m${s}.ts"}`,
          },
        },
      ];
      const resp: ModelResponse = {
        requestId: reqId,
        providerResponseId: `resp-${s}`,
        content: [{ type: 'text', text: `Running step ${s}` }],
        toolCalls: [
          {
            outputIndex: 0,
            providerCallId: `pc_${s}`,
            toolName: 'read_file',
            arguments: { kind: 'json', value: { path: `m${s}.ts` } },
          },
        ],
        continuation: {
          version: 1,
          protocol: 'openai-responses',
          binding: testBinding,
          epochId: 'epoch-initial',
          responseId: `resp-${s}`,
          sourceRequestId: reqId,
          requestInputDigest: req.responses.fullInputDigest,
          configurationDigest: 'cfg',
          outputItems,
          outputDigest: hash(outputItems.map((i) => i.value)),
          providerMetadata: {},
          capture: { source: 'wire_json', complete: true },
        },
        turnDisposition: 'tool_calls',
        finishReason: 'tool_calls',
        usage: { inputTokens: 1000 * s, outputTokens: 100, accuracy: 'reported' },
      };
      const callObj = {
        id: callId,
        assistantMessageId: asstId,
        providerCallId: `pc_${s}`,
        callIndex: 0,
        toolName: 'read_file',
        toolVersion: '1',
        arguments: { kind: 'json' as const, value: { path: `m${s}.ts` } },
      };
      commitEvents([
        { type: 'model.responded', scope: agScope, payload: { stepId, response: resp } },
        {
          type: 'message.assistant.added',
          scope: agScope,
          payload: {
            requestId: reqId,
            message: {
              id: asstId,
              agentSessionId,
              runId,
              turnId,
              role: 'assistant',
              content: resp.content,
              toolCalls: [callObj],
            },
          },
        },
        {
          type: 'tool.call.requested',
          scope: agScope,
          payload: {
            turnId,
            call: callObj,
            executionKey: `k:${callId}`,
            policyVersion: '1',
            definition: testToolDef,
          },
        },
        { type: 'step.completed', scope: agScope, payload: { stepId } },
      ]);
      const toolStepId = `tstep-${s}` as StepId;
      const attemptId = `att-${s}` as never;
      const toolResult = {
        toolCallId: callId,
        effect: 'none' as const,
        outcome: {
          status: 'success' as const,
          content: [{ type: 'text' as const, text: `CONTENTS_${s}:` + 'Z'.repeat(3000) }],
        },
      };
      commitEvents([
        {
          type: 'step.started',
          scope: agScope,
          payload: { step: { id: toolStepId, turnId, ordinal: s * 2, kind: 'tool', status: 'running' } },
        },
        {
          type: 'tool.call.started',
          scope: agScope,
          payload: {
            attempt: {
              id: attemptId,
              toolCallId: callId,
              stepId: toolStepId,
              number: 1,
              executionKey: `k:${callId}`,
              executorInstanceId: 'inst',
              hostEpoch: 1,
              startedAt: now,
            },
          },
        },
      ]);
      commitEvents([
        { type: 'tool.call.completed', scope: agScope, payload: { attemptId, result: toolResult } },
        { type: 'step.completed', scope: agScope, payload: { stepId: toolStepId } },
        {
          type: 'tool.call.settled',
          scope: agScope,
          payload: {
            message: { id: toolMsgId, agentSessionId, runId, turnId, role: 'tool', result: toolResult },
          },
        },
      ]);
    }

    // Both attempts read the same running Turn before either compaction commits.
    const beforeCompaction = projection.surfaces[agentSessionId]!;
    const receipts = new Map<string, CommitReceipt>();
    const compact = () =>
      autoCompactSurface(
        {
          surface: { read: async () => beforeCompaction },
          state: { turn: async (id: TurnId) => projection.turns[id]! } as never,
          journal: {
            event: (type: RuntimeEvent['type'], scope: RuntimeEvent['scope'], payload: unknown) => ({
              id: randomUUID() as EventId,
              type,
              eventVersion: 1,
              scope,
              payload,
              occurredAt: now,
              causationId: null,
            }),
            append: async (key: string, events: readonly RuntimeEvent[]) => {
              const previous = receipts.get(key);
              if (previous) return { ...previous, deduplicated: true };
              const start = allEvents.length;
              commitEvents(events.map((e) => ({ type: e.type, scope: e.scope, payload: e.payload })));
              const receipt = {
                commandId: key as CommandId,
                events: allEvents.slice(start),
                lastPosition: position.toString() as EventPosition,
                deduplicated: false,
              };
              receipts.set(key, receipt);
              return receipt;
            },
          } as never,
          gateway: {
            describe: async () => ({ binding: testBinding, capabilities: testCapabilities }),
            generate: async (req) => ({
              requestId: req.id,
              providerResponseId: 'resp-sum',
              content: [{ type: 'text', text: 'Compacted steps 1-2: read m1.ts and m2.ts.' }],
              toolCalls: [],
              continuation: {
                version: 1,
                protocol: 'openai-responses',
                binding: testBinding,
                epochId: req.responses.epochId,
                responseId: 'resp-sum',
                sourceRequestId: req.id,
                requestInputDigest: req.responses.fullInputDigest,
                configurationDigest: req.responses.configurationDigest,
                outputItems: [],
                outputDigest: hash([]),
                providerMetadata: {},
                capture: { source: 'wire_json', complete: true },
              },
              turnDisposition: 'final',
              finishReason: 'stop',
              usage: { inputTokens: 300, outputTokens: 30, accuracy: 'reported' },
            }),
            execute: async () => {
              throw new Error('unused');
            },
            stream: async function* () {},
          },
          hash,
          id: randomUUID,
        },
        {
          route: agScope,
          turnId,
          config: testConfig,
          contextWindow: 10000,
          signal: new AbortController().signal,
        },
      );

    const outcomes = await Promise.all([compact(), compact()]);
    const facts = allEvents.filter((event) => event.type === 'surface.compacted');
    expect(facts).toHaveLength(1);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({
        compacted: true,
        compactionId: facts[0]!.payload.compaction.id,
        boundary: 'step_prefix',
        replacedCount: 5,
      });
    }
    const compactedSurface = projection.surfaces[agentSessionId]!;
    // All old continuations must be inactive.
    expect(compactedSurface.continuations.every((block) => !block.active)).toBe(true);
    // Active items = [summaryUser, asst3, tool3, asst4, tool4]
    const active = compactedSurface.items.filter((i) => i.active);
    expect(active).toHaveLength(5);
    expect(active[0]!.message.role).toBe('user');
    if (active[0]!.message.role === 'user') {
      expect((active[0]!.message.content[0] as { type: 'text'; text: string }).text).toContain(
        COMPACTION_SUMMARY_MARKER,
      );
      expect((active[0]!.message.content[0] as { type: 'text'; text: string }).text).toContain(
        'Compacted steps 1-2',
      );
    }

    // Event replay from scratch must be 100% deterministic!
    const replayed = projectBatch(initialProjection(), allEvents, hash);
    expect(replayed.surfaces[agentSessionId]).toEqual(compactedSurface);

    // Building the next history request inside the SAME active Turn must reset cleanly with reason='compacted'
    // and preserve steps 3..4 in native function_call / function_call_output format!
    const builder = createHistoryBuilder({
      hash,
      counter: {
        estimate: async ({ responses }) => ({
          inputTokens: Math.ceil(JSON.stringify(responses.fullInput).length / 4),
          accuracy: 'conservative_estimate',
        }),
      },
      codecs: { get: () => testCodec },
    });
    const built = await builder.build({
      surface: compactedSurface,
      model: testConfig.model,
      binding: testBinding,
      capabilities: testCapabilities,
      responsesPolicy: testConfig.responses,
      systemPrompt: 'core prompt',
      tools: [],
      background: [],
      budget: { contextWindow: 10000, maxInputTokens: 8900, outputReserve: 1024, safetyMargin: 64 },
      selection: { requiredTurnId: turnId, relevantTurnIds: [], keepRecentTurns: 8 },
    });
    expect(built.status).toBe('ready');
    if (built.status === 'ready') {
      expect(built.responses.decision).toEqual({ kind: 'reset', atTurnId: turnId, reason: 'compacted' });
      const wire = JSON.stringify(built.responses.fullInput);
      expect(wire).toContain('Compacted steps 1-2');
      expect(wire).toContain('pc_3');
      expect(wire).toContain('pc_4');
      expect(wire).not.toContain('pc_1');
      expect(wire).not.toContain('pc_2');
    }
  });

  it('HistoryBuilder applies Stage 1 Pruner cleanly and persists prunedToolResults for deterministic replay', async () => {
    const workspaceId = 'ws-prune' as WorkspaceId;
    const sessionId = 'sess-prune' as SessionId;
    const runId = 'run-prune' as RunId;
    const agentId = 'agent-prune' as AgentId;
    const agentSessionId = 'as-prune' as AgentSessionId;
    const turnId = 'turn-prune' as TurnId;
    const inputMsgId = 'msg-prune-0' as MessageId;
    const now = '2026-11-24T00:00:00.000Z';

    let position = 0n;
    const streamSeqs = new Map<string, number>();
    let projection: ProjectionState = initialProjection();
    const commitEvents = (
      events: { type: RuntimeEvent['type']; scope: RuntimeEvent['scope']; payload: unknown }[],
    ) => {
      const built: RuntimeEvent[] = events.map((ev, idx) => {
        position += 1n;
        const streamKind = ev.scope.kind;
        const streamId =
          ev.scope.kind === 'workspace'
            ? ev.scope.workspaceId
            : ev.scope.kind === 'session'
              ? ev.scope.sessionId
              : ev.scope.kind === 'run'
                ? ev.scope.runId
                : ev.scope.agentSessionId;
        const key = `${streamKind}:${streamId}`;
        const nextSeq = (streamSeqs.get(key) ?? 0) + 1;
        streamSeqs.set(key, nextSeq);
        return {
          id: randomUUID() as EventId,
          type: ev.type,
          envelopeVersion: 1,
          eventVersion: 1,
          scope: ev.scope,
          stream: { kind: streamKind, id: streamId },
          streamSeq: nextSeq,
          position: position.toString() as EventPosition,
          occurredAt: now,
          recordedAt: now,
          metadata: {
            actor: { kind: 'runtime', id: 'saturn' },
            correlationId: 'corr',
            causationId: null,
            commandId: randomUUID() as CommandId,
            commandHash: 'h',
            commandEventIndex: idx,
            commandEventCount: events.length,
          },
          payload: ev.payload,
        } as RuntimeEvent;
      });
      projection = projectBatch(projection, built, hash);
    };

    const wsScope = { kind: 'workspace' as const, workspaceId };
    const sessScope = { kind: 'session' as const, workspaceId, sessionId };
    const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
    const agScope: AgentExecutionScope = {
      kind: 'agent_session',
      workspaceId,
      sessionId,
      runId,
      agentId,
      agentSessionId,
    };

    commitEvents([
      {
        type: 'workspace.created',
        scope: wsScope,
        payload: { workspace: { id: workspaceId, rootUri: 'file:///ws', status: 'open', createdAt: now } },
      },
      {
        type: 'agent.created',
        scope: wsScope,
        payload: {
          agent: {
            id: agentId,
            workspaceId,
            role: 'main',
            defaultScope: 'session',
            modeRef: 'default@1',
            createdAt: now,
          },
        },
      },
      {
        type: 'session.created',
        scope: sessScope,
        payload: { session: { id: sessionId, workspaceId, title: 'prune', status: 'open', createdAt: now } },
      },
      {
        type: 'agent_session.created',
        scope: { kind: 'agent_session', workspaceId, sessionId, agentId, agentSessionId },
        payload: {
          agentSession: {
            id: agentSessionId,
            workspaceId,
            agentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: now,
          },
        },
      },
      {
        type: 'session.agent.bound',
        scope: sessScope,
        payload: { binding: { sessionId, agentId, agentSessionId, role: 'main' } },
      },
      {
        type: 'run.created',
        scope: runScope,
        payload: { runId, inputMessageId: inputMsgId, workingDirectoryUri: 'file:///ws' },
      },
      {
        type: 'run.agent.attached',
        scope: runScope,
        payload: { membership: { runId, agentId, agentSessionId, role: 'main', config: testConfig } },
      },
      { type: 'turn.queued', scope: agScope, payload: { turnId, ordinal: 1, inputMessageId: inputMsgId } },
      {
        type: 'message.user.added',
        scope: agScope,
        payload: {
          message: {
            id: inputMsgId,
            agentSessionId,
            runId,
            turnId,
            role: 'user',
            content: [{ type: 'text', text: 'Read 5 big logs.' }],
          },
        },
      },
      { type: 'run.started', scope: runScope, payload: { startedAt: now } },
      { type: 'turn.started', scope: agScope, payload: { turnId, startedAt: now } },
    ]);

    const builder = createHistoryBuilder({
      hash,
      counter: {
        estimate: async ({ responses }) => ({
          inputTokens: Math.ceil(JSON.stringify(responses.fullInput).length / 4),
          accuracy: 'conservative_estimate',
        }),
      },
      codecs: { get: () => testCodec },
    });

    for (let s = 1; s <= 5; s++) {
      const surfaceNow = projection.surfaces[agentSessionId]!;
      const builtStep = await builder.build({
        surface: surfaceNow,
        model: testConfig.model,
        binding: testBinding,
        capabilities: testCapabilities,
        responsesPolicy: testConfig.responses,
        systemPrompt: 'core prompt',
        tools: [],
        background: [],
        budget: { contextWindow: 100000, maxInputTokens: 90000, outputReserve: 1024, safetyMargin: 64 },
        selection: { requiredTurnId: turnId, relevantTurnIds: [], keepRecentTurns: 8 },
      });
      expect(builtStep.status).toBe('ready');
      if (builtStep.status !== 'ready') throw new Error('expected ready');

      const stepId = `pstep-${s}` as StepId;
      const reqId = `preq-${s}` as RequestId;
      const asstId = `pas-${s}` as MessageId;
      const callId = `ptc-${s}` as ToolCallId;
      const toolMsgId = `ptm-${s}` as MessageId;
      const req: ModelRequest = {
        id: reqId,
        callGroupId: reqId,
        attempt: 1,
        agentSessionId,
        runId,
        turnId,
        model: testConfig.model,
        binding: testBinding,
        messages: builtStep.messages,
        responses: builtStep.responses,
        responsesOptions: testConfig.responses,
        tools: [],
        output: { kind: 'text' },
        maxOutputTokens: 256,
        budget: {
          estimatedInputTokens: builtStep.estimate.inputTokens,
          reservedTotalTokens: builtStep.estimate.inputTokens + 256,
          accuracy: 'conservative_estimate',
        },
        context: {
          surfaceSeq: surfaceNow.lastStreamSeq,
          selectedMessageIds: builtStep.selectedMessageIds,
          assemblyHash: 'ah',
          providerVersions: {},
        },
      };
      const outputItems = [
        {
          kind: 'function_call' as const,
          value: {
            type: 'function_call' as const,
            id: `pfc_${s}`,
            call_id: `ppc_${s}`,
            name: 'read_file',
            arguments: `{"path":"big_${s}.log"}`,
          },
        },
      ];
      const resp: ModelResponse = {
        requestId: reqId,
        providerResponseId: `presp-${s}`,
        content: [{ type: 'text', text: `Reading big_${s}.log` }],
        toolCalls: [
          {
            outputIndex: 0,
            providerCallId: `ppc_${s}`,
            toolName: 'read_file',
            arguments: { kind: 'json', value: { path: `big_${s}.log` } },
          },
        ],
        continuation: {
          version: 1,
          protocol: 'openai-responses',
          binding: testBinding,
          epochId: builtStep.responses.epochId,
          responseId: `presp-${s}`,
          sourceRequestId: reqId,
          requestInputDigest: builtStep.responses.fullInputDigest,
          configurationDigest: builtStep.responses.configurationDigest,
          outputItems,
          outputDigest: hash(outputItems.map((i) => i.value)),
          providerMetadata: {},
          capture: { source: 'wire_json', complete: true },
        },
        turnDisposition: 'tool_calls',
        finishReason: 'tool_calls',
        usage: { inputTokens: builtStep.estimate.inputTokens, outputTokens: 80, accuracy: 'reported' },
      };
      const callObj = {
        id: callId,
        assistantMessageId: asstId,
        providerCallId: `ppc_${s}`,
        callIndex: 0,
        toolName: 'read_file',
        toolVersion: '1',
        arguments: { kind: 'json' as const, value: { path: `big_${s}.log` } },
      };
      const toolStepId = `ptstep-${s}` as StepId;
      const attemptId = `patt-${s}` as never;
      const toolResult = {
        toolCallId: callId,
        effect: 'none' as const,
        outcome: {
          status: 'success' as const,
          content: [{ type: 'text' as const, text: `HEADER_${s}:` + 'X'.repeat(12000) + `:FOOTER_${s}` }],
        },
      };
      commitEvents([
        {
          type: 'step.started',
          scope: agScope,
          payload: { step: { id: stepId, turnId, ordinal: s * 2 - 1, kind: 'model', status: 'running' } },
        },
        { type: 'model.requested', scope: agScope, payload: { stepId, request: slimModelRequest(req) } },
        { type: 'model.responded', scope: agScope, payload: { stepId, response: resp } },
        {
          type: 'message.assistant.added',
          scope: agScope,
          payload: {
            requestId: reqId,
            message: {
              id: asstId,
              agentSessionId,
              runId,
              turnId,
              role: 'assistant',
              content: resp.content,
              toolCalls: [callObj],
            },
          },
        },
        {
          type: 'tool.call.requested',
          scope: agScope,
          payload: {
            turnId,
            call: callObj,
            executionKey: `k:${callId}`,
            policyVersion: '1',
            definition: testToolDef,
          },
        },
        { type: 'step.completed', scope: agScope, payload: { stepId } },
        {
          type: 'step.started',
          scope: agScope,
          payload: { step: { id: toolStepId, turnId, ordinal: s * 2, kind: 'tool', status: 'running' } },
        },
        {
          type: 'tool.call.started',
          scope: agScope,
          payload: {
            attempt: {
              id: attemptId,
              toolCallId: callId,
              stepId: toolStepId,
              number: 1,
              executionKey: `k:${callId}`,
              executorInstanceId: 'inst',
              hostEpoch: 1,
              startedAt: now,
            },
          },
        },
        { type: 'tool.call.completed', scope: agScope, payload: { attemptId, result: toolResult } },
        { type: 'step.completed', scope: agScope, payload: { stepId: toolStepId } },
        {
          type: 'tool.call.settled',
          scope: agScope,
          payload: {
            message: { id: toolMsgId, agentSessionId, runId, turnId, role: 'tool', result: toolResult },
          },
        },
      ]);
    }

    const finalSurface = projection.surfaces[agentSessionId]!;
    const unpruned = await builder.build({
      surface: finalSurface,
      model: testConfig.model,
      binding: testBinding,
      capabilities: testCapabilities,
      responsesPolicy: testConfig.responses,
      systemPrompt: 'core prompt',
      tools: [],
      background: [],
      budget: { contextWindow: 100000, maxInputTokens: 90000, outputReserve: 1024, safetyMargin: 64 },
      selection: { requiredTurnId: turnId, relevantTurnIds: [], keepRecentTurns: 8 },
      pruneToolResults: false,
    });
    const pruned = await builder.build({
      surface: finalSurface,
      model: testConfig.model,
      binding: testBinding,
      capabilities: testCapabilities,
      responsesPolicy: testConfig.responses,
      systemPrompt: 'core prompt',
      tools: [],
      background: [],
      budget: { contextWindow: 100000, maxInputTokens: 90000, outputReserve: 1024, safetyMargin: 64 },
      selection: { requiredTurnId: turnId, relevantTurnIds: [], keepRecentTurns: 8 },
      pruneToolResults: true,
    });
    expect(unpruned.status).toBe('ready');
    expect(pruned.status).toBe('ready');
    if (unpruned.status === 'ready' && pruned.status === 'ready') {
      expect(pruned.responses.prunedToolResults).toBe(true);
      expect(pruned.responses.decision).toEqual({
        kind: 'reset',
        atTurnId: turnId,
        reason: 'history_trimmed',
      });
      expect(pruned.estimate.inputTokens).toBeLessThan(unpruned.estimate.inputTokens);
      const wire = JSON.stringify(pruned.responses.fullInput);
      // Old steps 1..3 pruned, recent steps 4..5 preserved verbatim.
      expect(wire).toContain('pruned ');
      expect(wire).toContain('HEADER_4:' + 'X'.repeat(12000) + ':FOOTER_4');
      expect(wire).toContain('HEADER_5:' + 'X'.repeat(12000) + ':FOOTER_5');
    }
  });

  it('supports all four manual compaction modes using the recorded prefix and summary', async () => {
    const { surface, route, turnId } = makeSurfaceWithSteps(5, 4000);
    const committed: unknown[] = [];
    const deps = {
      commit: {
        commit: async (input: { events: readonly unknown[] }) => {
          committed.push(...input.events);
          return { events: input.events } as never;
        },
      } as never,
      receipt: async () => null,
      hash,
      id: randomUUID,
      now: () => '2026-11-24T00:00:00.000Z',
      epoch: 1,
      environment: {
        load: async () => ({ route, config: testConfig }),
      } as never,
      surfaceReader: { read: async () => surface },
      stateReader: {
        turn: async () => ({
          id: turnId,
          runId: route.runId,
          agentSessionId: route.agentSessionId,
          inputMessageId: 'msg-user-0' as MessageId,
          ordinal: 1,
          status: 'completed' as const,
        }),
      } as never,
      gateway: {
        describe: async () => ({ binding: testBinding, capabilities: testCapabilities }),
        generate: async (req: ModelRequest): Promise<ModelResponse> => ({
          requestId: req.id,
          providerResponseId: 'resp-manual-auto',
          content: [{ type: 'text', text: 'Manual auto summary of steps 1-3.' }],
          toolCalls: [],
          continuation: {
            version: 1,
            protocol: 'openai-responses',
            binding: testBinding,
            epochId: req.responses.epochId,
            responseId: 'resp-manual-auto',
            sourceRequestId: req.id,
            requestInputDigest: req.responses.fullInputDigest,
            configurationDigest: req.responses.configurationDigest,
            outputItems: [],
            outputDigest: hash([]),
            providerMetadata: {},
            capture: { source: 'wire_json', complete: true },
          },
          turnDisposition: 'final',
          finishReason: 'stop',
          usage: { inputTokens: 200, outputTokens: 25, accuracy: 'reported' },
        }),
        execute: async () => {
          throw new Error('unused');
        },
        stream: async function* () {},
      } as ModelGateway,
    };

    // Bare /compact without throughTurnId or summary.
    const autoResult = await compactSurface(deps, 'cmd-auto-1' as CommandId, {
      type: 'surface.compact',
      runId: route.runId,
    });
    expect(autoResult).toMatchObject({
      runId: route.runId,
      replacedCount: 7,
    });
    expect(committed.length).toBe(1);
    expect(committed[0]).toMatchObject({
      type: 'surface.compacted',
      payload: {
        compaction: {
          boundary: 'step_prefix',
        },
      },
    });

    // Explicit legacy /compact <throughTurnId> <summary>.
    const explicitResult = await compactSurface(deps, 'cmd-explicit-1' as CommandId, {
      type: 'surface.compact',
      runId: route.runId,
      throughTurnId: turnId,
      summary: 'Explicit user-provided summary.',
    });
    expect(explicitResult).toMatchObject({
      runId: route.runId,
      replacedCount: 11,
    });
    expect(committed.length).toBe(2);
    expect(committed[1]).toMatchObject({
      type: 'surface.compacted',
      payload: {
        compaction: {
          replacement: {
            turnId,
            content: [{ type: 'text', text: expect.stringContaining('Explicit user-provided summary.') }],
          },
        },
      },
    });

    const throughTurnResult = await compactSurface(deps, 'cmd-through-turn' as CommandId, {
      type: 'surface.compact',
      runId: route.runId,
      throughTurnId: turnId,
    });
    expect(throughTurnResult).toMatchObject({ replacedCount: 11 });
    expect(committed[2]).toMatchObject({
      type: 'surface.compacted',
      payload: {
        compaction: {
          replacement: {
            turnId,
            content: [{ type: 'text', text: expect.stringContaining('Manual auto summary of steps 1-3.') }],
          },
        },
      },
    });

    const customSummaryResult = await compactSurface(deps, 'cmd-custom-summary' as CommandId, {
      type: 'surface.compact',
      runId: route.runId,
      summary: 'Custom summary of the selected prefix.',
    });
    expect(customSummaryResult).toMatchObject({ replacedCount: 7 });
    expect(committed[3]).toMatchObject({
      type: 'surface.compacted',
      payload: {
        compaction: {
          boundary: 'step_prefix',
          replacement: {
            content: [
              { type: 'text', text: expect.stringContaining('Custom summary of the selected prefix.') },
            ],
          },
        },
      },
    });
    expect(committed).toHaveLength(4);
  });

  it.each([
    { label: 'the runtime defaults', compaction: undefined, summaryTimeouts: [90_000] },
    {
      label: 'a Run threshold of 0.7',
      compaction: { thresholdRatio: 0.7, summaryTimeoutMs: 12_000 },
      summaryTimeouts: [12_000],
    },
    {
      label: 'a Run threshold of 0.95',
      compaction: { thresholdRatio: 0.95, headroomRatio: 0 },
      summaryTimeouts: [],
      allowWarmup: true,
    },
    {
      label: 'automatic compaction disabled',
      compaction: { enabled: false, thresholdRatio: 0.7 },
      summaryTimeouts: [],
    },
    {
      label: 'a 1M window with a 384k output reserve and threshold of 0.72',
      compaction: { thresholdRatio: 0.72, tailWindowRatio: 0 },
      summaryTimeouts: [90_000],
      largeWindow: true,
    },
    {
      label: 'a continuation that exceeds its local input budget after a tool settles',
      compaction: undefined,
      summaryTimeouts: [90_000],
      hardLocalOverflow: true,
    },
  ])('checks pressure against $label', async (sample) => {
    const {
      compaction,
      summaryTimeouts: expectedTimeouts,
      largeWindow,
      hardLocalOverflow,
      allowWarmup,
    } = sample;
    const workspaceId = 'ws-s2-recheck' as WorkspaceId;
    const sessionId = 'sess-s2-recheck' as SessionId;
    const runId = 'run-s2-recheck' as RunId;
    const agentId = 'agent-s2-recheck' as AgentId;
    const agentSessionId = 'as-s2-recheck' as AgentSessionId;
    const turnId = 'turn-s2-recheck' as TurnId;
    const inputMsgId = 'msg-s2-in' as MessageId;
    const now = '2026-11-24T00:00:00.000Z';

    const loopConfig: RunConfig = {
      ...testConfig,
      limits: {
        ...testConfig.limits,
        modelTimeoutMs: 120_000,
      },
      retry: { ...testConfig.retry, modelMaxAttemptsPerCall: 3 },
      ...(compaction ? { compaction } : {}),
    };

    let position = 0n;
    const streamSeqs = new Map<string, number>();
    const allEvents: RuntimeEvent[] = [];
    let projection: ProjectionState = initialProjection();

    const commitEvents = (
      events: readonly { type: RuntimeEvent['type']; scope: RuntimeEvent['scope']; payload: unknown }[],
    ): RuntimeEvent[] => {
      const built: RuntimeEvent[] = events.map((ev, idx) => {
        position += 1n;
        const streamKind = ev.scope.kind;
        const streamId =
          ev.scope.kind === 'workspace'
            ? ev.scope.workspaceId
            : ev.scope.kind === 'session'
              ? ev.scope.sessionId
              : ev.scope.kind === 'run'
                ? ev.scope.runId
                : ev.scope.agentSessionId;
        const key = `${streamKind}:${streamId}`;
        const nextSeq = (streamSeqs.get(key) ?? 0) + 1;
        streamSeqs.set(key, nextSeq);
        return {
          id: randomUUID() as EventId,
          type: ev.type,
          envelopeVersion: 1,
          eventVersion: 1,
          scope: ev.scope,
          stream: { kind: streamKind, id: streamId },
          streamSeq: nextSeq,
          position: position.toString() as EventPosition,
          occurredAt: now,
          recordedAt: now,
          metadata: {
            actor: { kind: 'runtime', id: 'saturn' },
            correlationId: 'corr',
            causationId: null,
            commandId: randomUUID() as CommandId,
            commandHash: 'h',
            commandEventIndex: idx,
            commandEventCount: events.length,
          },
          payload: ev.payload,
        } as RuntimeEvent;
      });
      projection = projectBatch(projection, built, hash);
      allEvents.push(...built);
      return built;
    };

    const wsScope = { kind: 'workspace' as const, workspaceId };
    const sessScope = { kind: 'session' as const, workspaceId, sessionId };
    const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
    const agScope: AgentExecutionScope = {
      kind: 'agent_session',
      workspaceId,
      sessionId,
      runId,
      agentId,
      agentSessionId,
    };

    commitEvents([
      {
        type: 'workspace.created',
        scope: wsScope,
        payload: { workspace: { id: workspaceId, rootUri: 'file:///ws', status: 'open', createdAt: now } },
      },
      {
        type: 'agent.created',
        scope: wsScope,
        payload: {
          agent: {
            id: agentId,
            workspaceId,
            role: 'main',
            defaultScope: 'session',
            modeRef: 'default@1',
            createdAt: now,
          },
        },
      },
      {
        type: 'session.created',
        scope: sessScope,
        payload: {
          session: { id: sessionId, workspaceId, title: 's2-recheck', status: 'open', createdAt: now },
        },
      },
      {
        type: 'agent_session.created',
        scope: { kind: 'agent_session', workspaceId, sessionId, agentId, agentSessionId },
        payload: {
          agentSession: {
            id: agentSessionId,
            workspaceId,
            agentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: now,
          },
        },
      },
      {
        type: 'session.agent.bound',
        scope: sessScope,
        payload: { binding: { sessionId, agentId, agentSessionId, role: 'main' } },
      },
      {
        type: 'run.created',
        scope: runScope,
        payload: { runId, inputMessageId: inputMsgId, workingDirectoryUri: 'file:///ws' },
      },
      {
        type: 'run.agent.attached',
        scope: runScope,
        payload: { membership: { runId, agentId, agentSessionId, role: 'main', config: loopConfig } },
      },
      { type: 'turn.queued', scope: agScope, payload: { turnId, ordinal: 1, inputMessageId: inputMsgId } },
      {
        type: 'message.user.added',
        scope: agScope,
        payload: {
          message: {
            id: inputMsgId,
            agentSessionId,
            runId,
            turnId,
            role: 'user',
            content: [{ type: 'text', text: 'Inspect modules even when local token estimate undercounts.' }],
          },
        },
      },
      { type: 'run.started', scope: runScope, payload: { startedAt: now } },
    ]);

    let mainCalls = 0;
    const summaryTimeouts: number[] = [];
    const seenDecisions: string[] = [];
    const capabilities = largeWindow
      ? { ...testCapabilities, contextWindow: 1_000_000, maxOutputTokens: 384_000 }
      : testCapabilities;

    const generateOrExecute: ModelGateway['generate'] = async (req, opts): Promise<ModelResponse> => {
      // Distinguish compaction summary requests from main turn requests.
      if (String(req.agentSessionId).startsWith('compaction-')) {
        summaryTimeouts.push(opts.timeoutMs);
        return {
          requestId: req.id,
          providerResponseId: 'resp-summary-s2',
          content: [{ type: 'text', text: 'Summary of earlier read_file steps.' }],
          toolCalls: [],
          continuation: {
            version: 1,
            protocol: 'openai-responses',
            binding: testBinding,
            epochId: req.responses.epochId,
            responseId: 'resp-summary-s2',
            sourceRequestId: req.id,
            requestInputDigest: req.responses.fullInputDigest,
            configurationDigest: req.responses.configurationDigest,
            outputItems: [],
            outputDigest: hash([]),
            providerMetadata: {},
            capture: { source: 'wire_json', complete: true },
          },
          turnDisposition: 'final',
          finishReason: 'stop',
          usage: { inputTokens: 400, outputTokens: 20, accuracy: 'reported' },
        };
      }

      mainCalls += 1;
      expect(req.maxOutputTokens).toBe(capabilities.maxOutputTokens);
      expect(req.budget.windowInputTokens).toBe(
        capabilities.contextWindow - capabilities.maxOutputTokens - 64,
      );
      seenDecisions.push(
        req.responses.decision.kind === 'reset'
          ? `reset:${req.responses.decision.reason}`
          : req.responses.decision.kind,
      );
      if (mainCalls <= 4) {
        const callId = `s2_pc_${mainCalls}`;
        const outputItems = [
          {
            kind: 'function_call' as const,
            value: {
              type: 'function_call' as const,
              id: `s2_fc_${mainCalls}`,
              call_id: callId,
              name: 'read_file',
              arguments: JSON.stringify({ path: `short_${mainCalls}.ts` }),
            },
          },
        ];
        return {
          requestId: req.id,
          providerResponseId: `resp-main-${mainCalls}`,
          content: [{ type: 'text', text: `Step ${mainCalls}` }],
          toolCalls: [
            {
              outputIndex: 0,
              providerCallId: callId,
              toolName: 'read_file',
              arguments: { kind: 'json', value: { path: `short_${mainCalls}.ts` } },
            },
          ],
          continuation: {
            version: 1,
            protocol: 'openai-responses',
            binding: testBinding,
            epochId: req.responses.epochId,
            responseId: `resp-main-${mainCalls}`,
            sourceRequestId: req.id,
            requestInputDigest: req.responses.fullInputDigest,
            configurationDigest: req.responses.configurationDigest,
            outputItems,
            outputDigest: hash(outputItems.map((i) => i.value)),
            providerMetadata: {},
            capture: { source: 'wire_json', complete: true },
          },
          turnDisposition: 'tool_calls',
          finishReason: 'tool_calls',
          usage: {
            inputTokens: mainCalls === 4 ? (largeWindow ? 550_400 : 8500) : largeWindow ? 500_000 : 3000,
            outputTokens: 100,
            accuracy: 'reported',
          },
        };
      }

      const msgItem = {
        kind: 'message' as const,
        value: {
          type: 'message' as const,
          id: 's2_final_msg',
          role: 'assistant' as const,
          status: 'completed' as const,
          content: [{ type: 'output_text' as const, text: 'Completed after Stage 2 compaction.' }],
        },
      };
      return {
        requestId: req.id,
        providerResponseId: 'resp-main-final',
        content: [{ type: 'text', text: 'Completed after Stage 2 compaction.' }],
        toolCalls: [],
        continuation: {
          version: 1,
          protocol: 'openai-responses',
          binding: testBinding,
          epochId: req.responses.epochId,
          responseId: 'resp-main-final',
          sourceRequestId: req.id,
          requestInputDigest: req.responses.fullInputDigest,
          configurationDigest: req.responses.configurationDigest,
          outputItems: [msgItem],
          outputDigest: hash([msgItem.value]),
          providerMetadata: {},
          capture: { source: 'wire_json', complete: true },
        },
        turnDisposition: 'final',
        finishReason: 'stop',
        usage: { inputTokens: 2500, outputTokens: 40, accuracy: 'reported' },
      };
    };

    const gateway: ModelGateway = {
      describe: async () => ({ binding: testBinding, capabilities }),
      generate: generateOrExecute,
      execute: generateOrExecute,
      stream: async function* () {},
    };

    const historyBuilder = createHistoryBuilder({
      hash,
      counter: {
        // Before compaction the local estimator undercounts the fourth response's reported input size.
        estimate: async ({ responses }) => {
          const hasSummary = JSON.stringify(responses.fullInput).includes(COMPACTION_SUMMARY_MARKER);
          const estimate = hardLocalOverflow && mainCalls === 4 ? 9000 : largeWindow ? 500_000 : 6500;
          return {
            inputTokens: hasSummary ? 2500 : estimate,
            accuracy: 'conservative_estimate',
          };
        },
      },
      codecs: { get: () => testCodec },
    });
    const stateReader = {
      workspace: async (id: WorkspaceId) => projection.workspaces[id]!,
      session: async (id: SessionId) => projection.sessions[id]!,
      agentSession: async (id: AgentSessionId) => projection.agentSessions[id]!,
      run: async (id: RunId) => projection.runStates[id]!,
      turn: async (id: TurnId) => projection.turns[id]!,
      turns: async (id: RunId) => Object.values(projection.turns).filter((t) => t.runId === id),
      ownedAgentSessions: async () => [],
      steps: async (id: TurnId) =>
        Object.values(projection.steps)
          .filter((s) => s.turnId === id)
          .sort((a, b) => a.ordinal - b.ordinal),
      modelAttempts: async (id: TurnId) =>
        Object.values(projection.models)
          .filter((m) => m.request.turnId === id)
          .map((m) =>
            m.status === 'requested'
              ? { status: 'requested' as const, request: m.request, stepId: m.stepId }
              : m.status === 'responded'
                ? {
                    status: 'responded' as const,
                    request: m.request,
                    stepId: m.stepId,
                    response: m.response!,
                    assistant: projection.surfaces[agentSessionId]!.items.find(
                      (i) => i.message.id === m.assistantMessageId,
                    )!.message as AssistantMessage,
                  }
                : {
                    status: 'failed' as const,
                    request: m.request,
                    stepId: m.stepId,
                    error: m.failure!,
                    ...(m.chargedUsage ? { chargedUsage: m.chargedUsage } : {}),
                    ...(m.retryAt ? { retryAt: m.retryAt } : {}),
                  },
          ),
      turnResult: async (id: TurnId) => projection.terminal[id] ?? null,
      pendingTools: async (id: TurnId) =>
        Object.values(projection.calls).filter((c) => c.turnId === id && c.status !== 'settled'),
      calls: async (id: TurnId) => Object.values(projection.calls).filter((c) => c.turnId === id),
      surface: async (id: AgentSessionId) => projection.surfaces[id]!,
    };
    const testModelTools = [
      {
        canonicalName: 'read_file',
        wireName: 'read_file',
        version: '1',
        description: 'Read a file',
        inputSchema: testToolDef.inputSchema,
      },
    ];
    const composer = createContextComposer({
      reader: {
        read: async (id, rId) => ({
          generation: projection.surfaces[id]!.generation,
          throughPosition: projection.surfaces[id]!.throughPosition,
          workspace: projection.workspaces[workspaceId]!,
          session: projection.sessions[sessionId]!,
          agent: projection.agents[agentId]!,
          agentSession: projection.agentSessions[id]!,
          run: projection.runs[rId]!,
          runState: projection.runStates[rId]!,
          surface: projection.surfaces[id]!,
        }),
      },
      describe: gateway,
      builder: historyBuilder,
      providers: createBuiltinProviders(testModelTools),
      hash,
    });
    const update = vi.fn();
    const loop = createAgentLoop({
      liveAgents: { update, clearAgent() {} },
      logger: { info: () => {}, error: () => {} },
      environment: { load: async () => ({ route: agScope, config: loopConfig }) } as never,
      state: stateReader as never,
      surface: { read: async (id) => projection.surfaces[id]! },
      journal: {
        event: (type: RuntimeEvent['type'], scope: RuntimeEvent['scope'], payload: unknown) =>
          ({
            id: randomUUID() as EventId,
            type,
            eventVersion: 1,
            scope,
            payload,
            occurredAt: now,
            causationId: null,
          }) as never,
        append: async (_key: string, events: readonly EventIntent[]) => {
          let nextOrdinal =
            (Object.values(projection.steps)
              .filter((s) => s.turnId === turnId)
              .sort((a, b) => a.ordinal - b.ordinal)
              .at(-1)?.ordinal ?? 0) + 1;
          const list = events.map((event) =>
            event.type === 'step.started' && event.payload.step.ordinal === 0
              ? { ...event, payload: { step: { ...event.payload.step, ordinal: nextOrdinal++ } } }
              : event,
          );
          const committed = commitEvents(
            list.map((e) => ({ type: e.type, scope: e.scope, payload: e.payload })),
          );
          return {
            commandId: randomUUID() as CommandId,
            events: committed,
            lastPosition: position.toString() as EventPosition,
            deduplicated: false,
          };
        },
      } as never,
      clock: { now: () => now, delay: async () => {} },
      composer,
      gateway,
      executor: {
        executeBatch: async ({ assistantMessageId }: { readonly assistantMessageId: MessageId }) => {
          const settled: ToolMessage[] = [];
          const pendingCalls = Object.values(projection.calls).filter(
            (c) => c.call.assistantMessageId === assistantMessageId && c.status !== 'settled',
          );
          const existingSteps = Object.values(projection.steps).filter((s) => s.turnId === turnId);
          let nextOrdinal = (existingSteps.at(-1)?.ordinal ?? 0) + 1;
          for (const exec of pendingCalls) {
            const call = exec.call;
            const toolStepId = randomUUID() as StepId;
            const attemptId = randomUUID() as never;
            const toolMsgId = randomUUID() as MessageId;
            // 3500-char payload (< 8192 char Pruner threshold) so Stage 1 prunes 0 chars,
            // while 4 steps exceed the 16% protected tail so steps 1..2 are compactable.
            const result = {
              toolCallId: call.id,
              effect: 'none' as const,
              outcome: {
                status: 'success' as const,
                content: [{ type: 'text' as const, text: 'S'.repeat(3500) }],
              },
            };
            const msg: ToolMessage = {
              id: toolMsgId,
              agentSessionId,
              runId,
              turnId,
              role: 'tool',
              result,
            };
            commitEvents([
              {
                type: 'step.started',
                scope: agScope,
                payload: {
                  step: { id: toolStepId, turnId, ordinal: nextOrdinal++, kind: 'tool', status: 'running' },
                },
              },
              {
                type: 'tool.call.started',
                scope: agScope,
                payload: {
                  attempt: {
                    id: attemptId,
                    toolCallId: call.id,
                    stepId: toolStepId,
                    number: 1,
                    executionKey: exec.executionKey,
                    executorInstanceId: 'inst',
                    hostEpoch: 1,
                    startedAt: now,
                  },
                },
              },
              { type: 'tool.call.completed', scope: agScope, payload: { attemptId, result } },
              { type: 'step.completed', scope: agScope, payload: { stepId: toolStepId } },
              { type: 'tool.call.settled', scope: agScope, payload: { message: msg } },
            ]);
            settled.push(msg);
          }
          return { status: 'settled', messages: settled };
        },
      } as never,
      registry: {
        list: () => [testToolDef],
        get: (name: string) => (name === 'read_file' ? testToolDef : undefined),
        snapshot: () => ({ version: '1', definitions: [testToolDef] }),
      } as never,
      hash,
      id: randomUUID,
    });

    const result = await loop.execute(
      { workspaceId, sessionId, runId, agentId, agentSessionId, turnId, inputMessageId: inputMsgId },
      new AbortController().signal,
    );
    expect(result.status === 'completed' ? 'completed' : result).toBe('completed');

    if (hardLocalOverflow)
      expect(update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          phase: 'compacting',
          contextWindow: 10_000,
          windowInputTokens: 8_912,
          lastInputTokens: 9_000,
        }),
      );
    if (allowWarmup) expect(summaryTimeouts.length).toBeLessThanOrEqual(1);
    else expect(summaryTimeouts).toHaveLength(expectedTimeouts.length);
    for (const [index, timeout] of summaryTimeouts.entries()) {
      const budget = expectedTimeouts[index] ?? 90_000;
      expect(timeout).toBeGreaterThan(budget - 1000);
      expect(timeout).toBeLessThanOrEqual(budget);
    }
    const compacted = expectedTimeouts.length > 0;
    expect(allEvents.some((event) => event.type === 'surface.compacted')).toBe(compacted);
    expect(seenDecisions.includes('reset:compacted')).toBe(compacted);
    // Deterministic replay check.
    expect(projectBatch(initialProjection(), allEvents, hash).surfaces[agentSessionId]).toEqual(
      projection.surfaces[agentSessionId],
    );
  });

  it('recovers from upstream context_overflow mid-turn via auto-compaction without looping infinitely', async () => {
    const runOverflowScenario = async (alwaysOverflowAfterStep3: boolean, pruneOldResults = false) => {
      const workspaceId = randomUUID() as WorkspaceId;
      const sessionId = randomUUID() as SessionId;
      const runId = randomUUID() as RunId;
      const agentId = randomUUID() as AgentId;
      const agentSessionId = randomUUID() as AgentSessionId;
      const turnId = randomUUID() as TurnId;
      const inputMsgId = randomUUID() as MessageId;
      const now = '2026-11-24T00:00:00.000Z';

      const loopConfig: RunConfig = {
        ...testConfig,
        retry: { ...testConfig.retry, modelMaxAttemptsPerCall: 3 },
        ...(pruneOldResults ? { compaction: { enabled: true, minPrefixChars: 100_000 } } : {}),
      };

      let position = 0n;
      const streamSeqs = new Map<string, number>();
      const allEvents: RuntimeEvent[] = [];
      let projection: ProjectionState = initialProjection();

      const commitEvents = (
        events: readonly { type: RuntimeEvent['type']; scope: RuntimeEvent['scope']; payload: unknown }[],
      ): RuntimeEvent[] => {
        const built: RuntimeEvent[] = events.map((ev, idx) => {
          position += 1n;
          const streamKind = ev.scope.kind;
          const streamId =
            ev.scope.kind === 'workspace'
              ? ev.scope.workspaceId
              : ev.scope.kind === 'session'
                ? ev.scope.sessionId
                : ev.scope.kind === 'run'
                  ? ev.scope.runId
                  : ev.scope.agentSessionId;
          const key = `${streamKind}:${streamId}`;
          const nextSeq = (streamSeqs.get(key) ?? 0) + 1;
          streamSeqs.set(key, nextSeq);
          return {
            id: randomUUID() as EventId,
            type: ev.type,
            envelopeVersion: 1,
            eventVersion: 1,
            scope: ev.scope,
            stream: { kind: streamKind, id: streamId },
            streamSeq: nextSeq,
            position: position.toString() as EventPosition,
            occurredAt: now,
            recordedAt: now,
            metadata: {
              actor: { kind: 'runtime', id: 'saturn' },
              correlationId: 'corr',
              causationId: null,
              commandId: randomUUID() as CommandId,
              commandHash: 'h',
              commandEventIndex: idx,
              commandEventCount: events.length,
            },
            payload: ev.payload,
          } as RuntimeEvent;
        });
        projection = projectBatch(projection, built, hash);
        allEvents.push(...built);
        return built;
      };

      const wsScope = { kind: 'workspace' as const, workspaceId };
      const sessScope = { kind: 'session' as const, workspaceId, sessionId };
      const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
      const agScope: AgentExecutionScope = {
        kind: 'agent_session',
        workspaceId,
        sessionId,
        runId,
        agentId,
        agentSessionId,
      };

      commitEvents([
        {
          type: 'workspace.created',
          scope: wsScope,
          payload: { workspace: { id: workspaceId, rootUri: 'file:///ws', status: 'open', createdAt: now } },
        },
        {
          type: 'agent.created',
          scope: wsScope,
          payload: {
            agent: {
              id: agentId,
              workspaceId,
              role: 'main',
              defaultScope: 'session',
              modeRef: 'default@1',
              createdAt: now,
            },
          },
        },
        {
          type: 'session.created',
          scope: sessScope,
          payload: {
            session: { id: sessionId, workspaceId, title: 'overflow', status: 'open', createdAt: now },
          },
        },
        {
          type: 'agent_session.created',
          scope: { kind: 'agent_session', workspaceId, sessionId, agentId, agentSessionId },
          payload: {
            agentSession: {
              id: agentSessionId,
              workspaceId,
              agentId,
              owner: { scope: 'session', sessionId },
              status: 'open',
              createdAt: now,
            },
          },
        },
        {
          type: 'session.agent.bound',
          scope: sessScope,
          payload: { binding: { sessionId, agentId, agentSessionId, role: 'main' } },
        },
        {
          type: 'run.created',
          scope: runScope,
          payload: { runId, inputMessageId: inputMsgId, workingDirectoryUri: 'file:///ws' },
        },
        {
          type: 'run.agent.attached',
          scope: runScope,
          payload: { membership: { runId, agentId, agentSessionId, role: 'main', config: loopConfig } },
        },
        { type: 'turn.queued', scope: agScope, payload: { turnId, ordinal: 1, inputMessageId: inputMsgId } },
        {
          type: 'message.user.added',
          scope: agScope,
          payload: {
            message: {
              id: inputMsgId,
              agentSessionId,
              runId,
              turnId,
              role: 'user',
              content: [
                { type: 'text', text: 'Run multi-step investigation and recover from context_overflow.' },
              ],
            },
          },
        },
        { type: 'run.started', scope: runScope, payload: { startedAt: now } },
      ]);

      let mainCalls = 0;
      let summaryCalls = 0;
      let overflowThrown = 0;
      const recordedRequests: ModelRequest[] = [];

      const generateOrExecute: ModelGateway['generate'] = async (req): Promise<ModelResponse> => {
        if (String(req.agentSessionId).startsWith('compaction-')) {
          summaryCalls += 1;
          return {
            requestId: req.id,
            providerResponseId: `resp-sum-${summaryCalls}`,
            content: [{ type: 'text', text: `Compacted prefix #${summaryCalls}.` }],
            toolCalls: [],
            continuation: {
              version: 1,
              protocol: 'openai-responses',
              binding: testBinding,
              epochId: req.responses.epochId,
              responseId: `resp-sum-${summaryCalls}`,
              sourceRequestId: req.id,
              requestInputDigest: req.responses.fullInputDigest,
              configurationDigest: req.responses.configurationDigest,
              outputItems: [],
              outputDigest: hash([]),
              providerMetadata: {},
              capture: { source: 'wire_json', complete: true },
            },
            turnDisposition: 'final',
            finishReason: 'stop',
            usage: { inputTokens: 300, outputTokens: 20, accuracy: 'reported' },
          };
        }

        mainCalls += 1;
        recordedRequests.push(req);
        if (mainCalls <= 4) {
          const callId = `ov_pc_${mainCalls}`;
          const outputItems = [
            {
              kind: 'function_call' as const,
              value: {
                type: 'function_call' as const,
                id: `ov_fc_${mainCalls}`,
                call_id: callId,
                name: 'read_file',
                arguments: JSON.stringify({ path: `mod_${mainCalls}.ts` }),
              },
            },
          ];
          return {
            requestId: req.id,
            providerResponseId: `resp-ov-${mainCalls}`,
            content: [{ type: 'text', text: `Step ${mainCalls}` }],
            toolCalls: [
              {
                outputIndex: 0,
                providerCallId: callId,
                toolName: 'read_file',
                arguments: { kind: 'json', value: { path: `mod_${mainCalls}.ts` } },
              },
            ],
            continuation: {
              version: 1,
              protocol: 'openai-responses',
              binding: testBinding,
              epochId: req.responses.epochId,
              responseId: `resp-ov-${mainCalls}`,
              sourceRequestId: req.id,
              requestInputDigest: req.responses.fullInputDigest,
              configurationDigest: req.responses.configurationDigest,
              outputItems,
              outputDigest: hash(outputItems.map((i) => i.value)),
              providerMetadata: {},
              capture: { source: 'wire_json', complete: true },
            },
            turnDisposition: 'tool_calls',
            finishReason: 'tool_calls',
            usage: { inputTokens: 2000, outputTokens: 80, accuracy: 'reported' },
          };
        }

        // On step 4 attempt 1 (or always in the infinite-loop guard case), simulate upstream context_overflow.
        if (alwaysOverflowAfterStep3 || overflowThrown === 0) {
          overflowThrown += 1;
          throw {
            error: {
              code: 'context_overflow',
              message: 'Upstream context window exceeded',
              retryable: true,
            },
          };
        }

        const msgItem = {
          kind: 'message' as const,
          value: {
            type: 'message' as const,
            id: 'ov_final_msg',
            role: 'assistant' as const,
            status: 'completed' as const,
            content: [{ type: 'output_text' as const, text: 'Recovered from mid-turn context_overflow!' }],
          },
        };
        return {
          requestId: req.id,
          providerResponseId: 'resp-ov-final',
          content: [{ type: 'text', text: 'Recovered from mid-turn context_overflow!' }],
          toolCalls: [],
          continuation: {
            version: 1,
            protocol: 'openai-responses',
            binding: testBinding,
            epochId: req.responses.epochId,
            responseId: 'resp-ov-final',
            sourceRequestId: req.id,
            requestInputDigest: req.responses.fullInputDigest,
            configurationDigest: req.responses.configurationDigest,
            outputItems: [msgItem],
            outputDigest: hash([msgItem.value]),
            providerMetadata: {},
            capture: { source: 'wire_json', complete: true },
          },
          turnDisposition: 'final',
          finishReason: 'stop',
          usage: { inputTokens: 1800, outputTokens: 30, accuracy: 'reported' },
        };
      };

      const gateway: ModelGateway = {
        describe: async () => ({ binding: testBinding, capabilities: testCapabilities }),
        generate: generateOrExecute,
        execute: generateOrExecute,
        stream: async function* () {},
      };

      const historyBuilder = createHistoryBuilder({
        hash,
        counter: {
          estimate: async ({ responses }) => ({
            inputTokens:
              pruneOldResults && overflowThrown
                ? 7500
                : Math.min(4000, Math.ceil(JSON.stringify(responses.fullInput).length / 4)),
            accuracy: 'conservative_estimate',
          }),
        },
        codecs: { get: () => testCodec },
      });
      const stateReader = {
        workspace: async (id: WorkspaceId) => projection.workspaces[id]!,
        session: async (id: SessionId) => projection.sessions[id]!,
        agentSession: async (id: AgentSessionId) => projection.agentSessions[id]!,
        run: async (id: RunId) => projection.runStates[id]!,
        turn: async (id: TurnId) => projection.turns[id]!,
        turns: async (id: RunId) => Object.values(projection.turns).filter((t) => t.runId === id),
        ownedAgentSessions: async () => [],
        steps: async (id: TurnId) =>
          Object.values(projection.steps)
            .filter((s) => s.turnId === id)
            .sort((a, b) => a.ordinal - b.ordinal),
        modelAttempts: async (id: TurnId) =>
          Object.values(projection.models)
            .filter((m) => m.request.turnId === id)
            .map((m) =>
              m.status === 'requested'
                ? { status: 'requested' as const, request: m.request, stepId: m.stepId }
                : m.status === 'responded'
                  ? {
                      status: 'responded' as const,
                      request: m.request,
                      stepId: m.stepId,
                      response: m.response!,
                      assistant: projection.surfaces[agentSessionId]!.items.find(
                        (i) => i.message.id === m.assistantMessageId,
                      )!.message as AssistantMessage,
                    }
                  : {
                      status: 'failed' as const,
                      request: m.request,
                      stepId: m.stepId,
                      error: m.failure!,
                      ...(m.chargedUsage ? { chargedUsage: m.chargedUsage } : {}),
                      ...(m.retryAt ? { retryAt: m.retryAt } : {}),
                    },
            ),
        turnResult: async (id: TurnId) => projection.terminal[id] ?? null,
        pendingTools: async (id: TurnId) =>
          Object.values(projection.calls).filter((c) => c.turnId === id && c.status !== 'settled'),
        calls: async (id: TurnId) => Object.values(projection.calls).filter((c) => c.turnId === id),
        surface: async (id: AgentSessionId) => projection.surfaces[id]!,
      };
      const testModelTools = [
        {
          canonicalName: 'read_file',
          wireName: 'read_file',
          version: '1',
          description: 'Read a file',
          inputSchema: testToolDef.inputSchema,
        },
      ];
      const composer = createContextComposer({
        reader: {
          read: async (id, rId) => {
            const lastModel = Object.values(projection.models)
              .filter((m) => m.request.turnId === turnId)
              .at(-1);
            return {
              generation: projection.surfaces[id]!.generation,
              throughPosition: projection.surfaces[id]!.throughPosition,
              workspace: projection.workspaces[workspaceId]!,
              session: projection.sessions[sessionId]!,
              agent: projection.agents[agentId]!,
              agentSession: projection.agentSessions[id]!,
              run: projection.runs[rId]!,
              runState: projection.runStates[rId]!,
              surface: projection.surfaces[id]!,
              // Expose failed attempt as activeRequest (matching SQLite contextReader) to verify stale frozenRequest is skipped after compaction.
              ...(lastModel?.status === 'failed' ? { activeRequest: lastModel.request } : {}),
            };
          },
        },
        describe: gateway,
        builder: historyBuilder,
        providers: createBuiltinProviders(testModelTools),
        hash,
      });
      const loop = createAgentLoop({
        logger: { info: () => {}, error: () => {} },
        environment: { load: async () => ({ route: agScope, config: loopConfig }) } as never,
        state: stateReader as never,
        surface: { read: async (id) => projection.surfaces[id]! },
        journal: {
          event: (type: RuntimeEvent['type'], scope: RuntimeEvent['scope'], payload: unknown) =>
            ({
              id: randomUUID() as EventId,
              type,
              eventVersion: 1,
              scope,
              payload,
              occurredAt: now,
              causationId: null,
            }) as never,
          append: async (_key: string, events: readonly EventIntent[]) => {
            let nextOrdinal =
              (Object.values(projection.steps)
                .filter((s) => s.turnId === turnId)
                .sort((a, b) => a.ordinal - b.ordinal)
                .at(-1)?.ordinal ?? 0) + 1;
            const list = events.map((event) =>
              event.type === 'step.started' && event.payload.step.ordinal === 0
                ? { ...event, payload: { step: { ...event.payload.step, ordinal: nextOrdinal++ } } }
                : event,
            );
            const committed = commitEvents(
              list.map((e) => ({ type: e.type, scope: e.scope, payload: e.payload })),
            );
            return {
              commandId: randomUUID() as CommandId,
              events: committed,
              lastPosition: position.toString() as EventPosition,
              deduplicated: false,
            };
          },
        } as never,
        clock: { now: () => now, delay: async () => {} },
        composer,
        gateway,
        executor: {
          executeBatch: async ({ assistantMessageId }: { readonly assistantMessageId: MessageId }) => {
            const settled: ToolMessage[] = [];
            const pendingCalls = Object.values(projection.calls).filter(
              (c) => c.call.assistantMessageId === assistantMessageId && c.status !== 'settled',
            );
            const existingSteps = Object.values(projection.steps).filter((s) => s.turnId === turnId);
            let nextOrdinal = (existingSteps.at(-1)?.ordinal ?? 0) + 1;
            for (const exec of pendingCalls) {
              const call = exec.call;
              const toolStepId = randomUUID() as StepId;
              const attemptId = randomUUID() as never;
              const toolMsgId = randomUUID() as MessageId;
              const result = {
                toolCallId: call.id,
                effect: 'none' as const,
                outcome: {
                  status: 'success' as const,
                  content: [
                    {
                      type: 'text' as const,
                      text: 'M'.repeat(pruneOldResults && mainCalls === 1 ? 16_000 : 3500),
                    },
                  ],
                },
              };
              const msg: ToolMessage = {
                id: toolMsgId,
                agentSessionId,
                runId,
                turnId,
                role: 'tool',
                result,
              };
              commitEvents([
                {
                  type: 'step.started',
                  scope: agScope,
                  payload: {
                    step: { id: toolStepId, turnId, ordinal: nextOrdinal++, kind: 'tool', status: 'running' },
                  },
                },
                {
                  type: 'tool.call.started',
                  scope: agScope,
                  payload: {
                    attempt: {
                      id: attemptId,
                      toolCallId: call.id,
                      stepId: toolStepId,
                      number: 1,
                      executionKey: exec.executionKey,
                      executorInstanceId: 'inst',
                      hostEpoch: 1,
                      startedAt: now,
                    },
                  },
                },
                { type: 'tool.call.completed', scope: agScope, payload: { attemptId, result } },
                { type: 'step.completed', scope: agScope, payload: { stepId: toolStepId } },
                { type: 'tool.call.settled', scope: agScope, payload: { message: msg } },
              ]);
              settled.push(msg);
            }
            return { status: 'settled', messages: settled };
          },
        } as never,
        registry: {
          list: () => [testToolDef],
          get: (name: string) => (name === 'read_file' ? testToolDef : undefined),
          snapshot: () => ({ version: '1', definitions: [testToolDef] }),
        } as never,
        hash,
        id: randomUUID,
      });

      const result = await loop.execute(
        { workspaceId, sessionId, runId, agentId, agentSessionId, turnId, inputMessageId: inputMsgId },
        new AbortController().signal,
      );
      return {
        result,
        summaryCalls,
        overflowThrown,
        recordedRequests,
        allEvents,
        projection,
        agentSessionId,
      };
    };

    // Case A: Mid-turn context_overflow on step 4 triggers autoCompactSurface, retries with fresh compacted plan, and completes.
    const recovered = await runOverflowScenario(false);
    expect(recovered.result.status === 'completed' ? 'completed' : recovered.result).toBe('completed');
    expect(recovered.overflowThrown).toBe(1);
    expect(recovered.summaryCalls).toBe(1);
    const failedAttempt = recovered.recordedRequests[4]!;
    const retriedAttempt = recovered.recordedRequests[5]!;
    expect(retriedAttempt.attempt).toBe(2);
    expect(retriedAttempt.retryOf).toBe(failedAttempt.id);
    expect(retriedAttempt.responses.decision).toEqual({
      kind: 'reset',
      atTurnId: retriedAttempt.turnId,
      reason: 'compacted',
    });
    expect(JSON.stringify(retriedAttempt.responses.fullInput)).toContain(COMPACTION_SUMMARY_MARKER);
    // Projection replay from scratch must be 100% deterministic.
    expect(
      projectBatch(initialProjection(), recovered.allEvents, hash).surfaces[recovered.agentSessionId],
    ).toEqual(recovered.projection.surfaces[recovered.agentSessionId]);

    // Case B: Persistent context_overflow terminates cleanly with failed status (no infinite loop).
    const persistent = await runOverflowScenario(true);
    expect(persistent.result.status).toBe('failed');
    if (persistent.result.status === 'failed') {
      expect(persistent.result.error.code).toBe('context_overflow');
    }
    expect(persistent.summaryCalls).toBeGreaterThanOrEqual(1);
    expect(persistent.summaryCalls).toBeLessThanOrEqual(2);
    expect(persistent.overflowThrown).toBeLessThanOrEqual(3);

    // A durable prune changes the rejected input even when pressure still exceeds the target
    // and no older prefix can be summarized. No settled call is executed a second time.
    const pruned = await runOverflowScenario(false, true);
    expect(pruned.result.status === 'completed' ? 'completed' : pruned.result).toBe('completed');
    expect(pruned.overflowThrown).toBe(1);
    expect(pruned.summaryCalls).toBe(0);
    expect(pruned.allEvents.filter((event) => event.type === 'surface.tool_results_pruned')).toHaveLength(1);
    expect(pruned.allEvents.filter((event) => event.type === 'tool.call.completed')).toHaveLength(4);
    expect(pruned.recordedRequests[5]!.responses.fullInputDigest).not.toBe(
      pruned.recordedRequests[4]!.responses.fullInputDigest,
    );
    expect(JSON.stringify(pruned.recordedRequests[5]!.responses.fullInput)).toContain('pruned ');
  });
});
