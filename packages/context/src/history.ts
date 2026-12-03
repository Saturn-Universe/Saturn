import {
  BACKGROUND_CONTEXT_PREFIX,
  ENDED_HISTORY_CONTEXT_PREFIX,
  BudgetError,
  canonicalJson,
  pruneToolOutcome,
  RuntimeError,
  modelConfiguration,
  selectPrunableToolCallIds,
} from '@saturn-universe/core';
import type {
  ArtifactReader,
  BackgroundHistoryMessage,
  Hash,
  HistoryBuildInput,
  HistoryBuildResult,
  HistoryMessage,
  MessageHistoryBuilder,
  ResponsesCodecRegistry,
  ResponsesContinuationBlock,
  TokenCounter,
  SurfaceItem,
  ResponsesInputItem,
  ResponsesHistoryPlan,
  TurnId,
  ContentPart,
  ToolCallId,
  ToolOutcome,
  ToolResult,
} from '@saturn-universe/core';
import { formatModelToolOutcome, modelToolOutcome } from './tool-output.js';
import { projectRemovedToolHistory, type RemovedToolHistory } from './removed-tool-history.js';

type BackgroundMessage = BackgroundHistoryMessage;

export class ContinuationBudgetError extends BudgetError {
  constructor(
    readonly requiredTokens: number,
    readonly allowedTokens: number,
  ) {
    super('CONTINUATION_BUDGET_EXCEEDED', {
      resource: 'context',
      used: 0,
      max: allowedTokens,
      required: requiredTokens,
    });
  }
}

export function createHistoryBuilder(d: {
  hash: Hash;
  counter: TokenCounter;
  codecs: ResponsesCodecRegistry;
  artifactReader?: ArtifactReader;
  encodePart?: (part: ContentPart) => Promise<ResponsesInputItem>;
}): MessageHistoryBuilder {
  return {
    async build(input: HistoryBuildInput, formatToolResult): Promise<HistoryBuildResult> {
      const surface = input.surface;
      if (surface.items.some((item) => item.message.agentSessionId !== surface.agentSessionId))
        throw new RuntimeError('HISTORY_ISOLATION', 'foreign Agent history');
      const pending = surface.groups
        .filter((g) => !g.complete)
        .flatMap((g) => g.callIds.filter((id) => !g.settledCallIds.includes(id)));
      if (pending.length) return { status: 'blocked', callIds: pending };
      if (surface.pendingRequestIds.length)
        throw new RuntimeError(
          'MODEL_IN_FLIGHT',
          'cannot assemble another request while a model is in flight',
        );
      const active = surface.items.filter((item) => item.active).map(withSpeaker);
      const turns = [...new Set(active.map((item) => item.message.turnId))];
      if (!turns.includes(input.selection.requiredTurnId))
        throw new RuntimeError('INVALID_HISTORY', 'required Turn missing');
      const currentBlocks = surface.continuations.filter(
        (block) =>
          block.active &&
          active.find((item) => item.message.id === block.assistantMessageId)?.message.turnId ===
            input.selection.requiredTurnId,
      );
      const chain = currentBlocks.length > 0;
      const required = new Set<TurnId>([input.selection.requiredTurnId]);
      const supersedingEvents = new Set(surface.items.map((item) => item.supersededBy).filter(Boolean));
      const summaries = active.filter((item) => supersedingEvents.has(item.sourceEventId));
      if (chain) {
        const selectedIds = new Set(currentBlocks[0]!.selectedMessageIds);
        active
          .filter((item) => selectedIds.has(item.message.id))
          .forEach((item) => required.add(item.message.turnId));
      }
      const selected = chain
        ? new Set(required)
        : new Set<TurnId>([
            ...required,
            ...(input.selection.keepSummaries === false ? [] : summaries.map((item) => item.message.turnId)),
            ...input.selection.relevantTurnIds,
            ...(input.selection.keepRecentTurns > 0 ? turns.slice(-input.selection.keepRecentTurns) : []),
          ]);
      const allowedTokens = Math.min(
        input.budget.maxInputTokens,
        input.budget.contextWindow - input.budget.outputReserve - input.budget.safetyMargin,
      );
      const defaultBackground = (): BackgroundMessage[] =>
        input.background.map<BackgroundMessage>((text, index) => ({
          role: 'user',
          content: [{ type: 'text', text: `${BACKGROUND_CONTEXT_PREFIX}${text}` }],
          sourceBackgroundId: `background:${index}`,
        }));
      const frozenPlan = input.frozenRequest?.responses;
      const background: readonly BackgroundMessage[] = frozenPlan
        ? frozenPlan.backgroundDigest === undefined
          ? []
          : (frozenPlan.initialBackground ??
            surface.continuations.find(
              (block) =>
                block.active &&
                block.state.epochId === frozenPlan.epochId &&
                block.requestPlan.initialBackground !== undefined,
            )?.requestPlan.initialBackground ??
            defaultBackground())
        : defaultBackground();
      const preview = input.tools.some((tool) => tool.canonicalName === 'read_tool_result')
        ? { contextWindow: input.capabilities.contextWindow }
        : undefined;
      const defaultOutcome = (result: ToolResult) =>
        preview ? modelToolOutcome(result, preview) : result.outcome;
      const presented = new Map<ToolResult, ToolOutcome>();
      const basePresent = formatToolResult
        ? async (result: ToolResult) => {
            const cached = presented.get(result);
            if (cached) return cached;
            const outcome = await formatModelToolOutcome(result, formatToolResult, preview);
            presented.set(result, outcome);
            return outcome;
          }
        : defaultOutcome;
      // An existing chain must keep the projection that produced its original prefix.
      const recordedPlan = input.frozenRequest?.responses ?? currentBlocks[0]?.requestPlan;
      const removedHistory =
        !recordedPlan || recordedPlan.projectedToolHistory
          ? projectRemovedToolHistory(input, active)
          : undefined;
      while (true) {
        const items = active.filter((item) => selected.has(item.message.turnId));
        const omitted = active.filter((item) => !selected.has(item.message.turnId));
        const prunableCallIds: ReadonlySet<ToolCallId> = input.pruneToolResults
          ? selectPrunableToolCallIds(items, { contextWindow: input.capabilities.contextWindow })
          : new Set<ToolCallId>();
        const prunedOutcomes = new Map<ToolResult, ToolOutcome>();
        let anyPruned = false;
        if (prunableCallIds.size > 0) {
          for (const item of items) {
            if (item.message.role !== 'tool' || !prunableCallIds.has(item.message.result.toolCallId))
              continue;
            const base = await basePresent(item.message.result);
            const pruned = pruneToolOutcome(base);
            if (pruned.prunedChars > 0) {
              anyPruned = true;
              prunedOutcomes.set(item.message.result, pruned.outcome);
            }
          }
        }
        const present = async (result: ToolResult) => {
          const pruned = prunedOutcomes.get(result);
          if (pruned) return pruned;
          return basePresent(result);
        };
        const projected = items.some(({ message }) => removedHistory?.assistants.has(message.id))
          ? removedHistory
          : undefined;
        const responses = await plan(
          input,
          items,
          omitted.length > 0,
          chain,
          anyPruned,
          background,
          d,
          present,
          basePresent,
          projected,
        );
        const replayed = new Map<string, string>();
        if (formatToolResult) {
          // An appended native prefix already contains the presentation that was sent.
          for (const item of responses.fullInput) {
            if (
              item.type === 'function_call_output' &&
              typeof item.call_id === 'string' &&
              typeof item.output === 'string'
            )
              replayed.set(item.call_id, item.output);
          }
        }
        const history = projected
          ? items.flatMap((item) => {
              const message = projected.assistants.get(item.message.id) ?? item.message;
              return message.role === 'tool' && projected.calls.has(message.result.toolCallId)
                ? []
                : [{ ...item, message }];
            })
          : items;
        const messages = historyMessages(
          history,
          input.systemPrompt,
          background,
          (result, providerCallId) => {
            const pruned = prunedOutcomes.get(result);
            if (pruned) return pruned;
            const prior = replayed.get(providerCallId);
            return (
              presented.get(result) ??
              (prior === undefined ? defaultOutcome(result) : (JSON.parse(prior) as ToolOutcome))
            );
          },
        );
        const opaqueReasoningBounds = new Map<number, number>();
        const blocks = new Map(surface.continuations.map((block) => [block.responseEventId, block]));
        for (const source of responses.replaySources) {
          const block = blocks.get(source.responseEventId);
          if (!block) continue;
          // Charge one bound per response. Its reasoning may be spread across several replay items.
          const bound =
            block.usage?.accuracy === 'reported' ? block.usage.outputTokens : block.maxOutputTokens;
          if (bound === undefined) continue;
          let charge = bound;
          for (const [index, item] of block.state.outputItems.entries()) {
            if (item.kind !== 'reasoning') continue;
            opaqueReasoningBounds.set(source.inputStart + index, charge);
            charge = 0;
          }
        }
        const latestSource = responses.replaySources.at(-1);
        const usage = latestSource && blocks.get(latestSource.responseEventId)?.usage;
        const estimate = await d.counter.estimate({
          model: input.model,
          messages,
          responses,
          tools: input.tools,
          opaqueReasoningBounds,
          ...(latestSource && usage?.accuracy === 'reported' && responses.decision.kind === 'append'
            ? {
                replay: {
                  inputCount: latestSource.inputStart + latestSource.inputCount,
                  outputStart: latestSource.inputStart,
                  usage,
                },
              }
            : {}),
        });
        if (!Number.isSafeInteger(estimate.inputTokens) || estimate.inputTokens < 0)
          throw new RuntimeError('INVALID_TOKEN_ESTIMATE', 'invalid token estimate');
        if (estimate.inputTokens <= allowedTokens)
          return {
            status: 'ready',
            messages,
            responses,
            selectedMessageIds: items.map((item) => item.message.id),
            omittedMessageIds: omitted.map((item) => item.message.id),
            surfaceSeq: surface.lastStreamSeq,
            estimate,
          };
        const optional = turns.find((turn) => selected.has(turn) && !required.has(turn));
        if (!optional) {
          if (chain) throw new ContinuationBudgetError(estimate.inputTokens, allowedTokens);
          return { status: 'over_budget', requiredTokens: estimate.inputTokens, allowedTokens };
        }
        selected.delete(optional);
      }
    },
  };
}

async function plan(
  input: HistoryBuildInput,
  items: readonly SurfaceItem[],
  trimmed: boolean,
  chain: boolean,
  prunedToolResults: boolean,
  background: readonly BackgroundMessage[],
  d: Parameters<typeof createHistoryBuilder>[0],
  present: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>,
  basePresent: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>,
  projected: RemovedToolHistory | undefined,
): Promise<ResponsesHistoryPlan> {
  const blocks = input.surface.continuations.filter(
    (block) => block.active && items.some((item) => item.message.id === block.assistantMessageId),
  );
  const latest = blocks.at(-1);
  const backgroundDigest = input.frozenRequest
    ? input.frozenRequest.responses.backgroundDigest
    : background.length
      ? d.hash(background)
      : undefined;
  const configurationDigest =
    input.frozenRequest?.responses.configurationDigest ??
    d.hash(
      modelConfiguration({
        binding: input.binding,
        instructions: input.systemPrompt,
        placement: input.capabilities.responses.instructionPlacement,
        tools: input.tools,
        output: { kind: 'text' },
        reasoning: input.responsesPolicy.reasoning,
      }),
    );
  let reason: 'history_trimmed' | 'compacted' | 'prefix_changed' | 'binding_changed' | undefined;
  const previousPrefix = latest
    ? items
        .slice(
          0,
          items.findIndex((item) => item.message.id === latest.assistantMessageId),
        )
        .map((item) => item.message.id)
    : undefined;
  const samePrefix = latest && canonicalJson(previousPrefix) === canonicalJson(latest.selectedMessageIds);
  if (!latest && input.surface.lastCompactionSeq !== undefined) reason = 'compacted';
  else if (trimmed && !samePrefix) reason = 'history_trimmed';
  else if (!latest && input.surface.continuations.some((block) => !block.active)) reason = 'compacted';
  else if (latest && canonicalJson(latest.state.binding) !== canonicalJson(input.binding))
    reason = 'binding_changed';
  else if (latest && latest.requestPlan.configurationDigest !== configurationDigest)
    reason = 'prefix_changed';
  else if (latest && latest.requestPlan.backgroundDigest !== backgroundDigest) reason = 'prefix_changed';
  else if (latest && !samePrefix) reason = 'prefix_changed';
  else if (prunedToolResults) reason = 'history_trimmed';
  else if (projected && !latest?.requestPlan.projectedToolHistory) reason = 'prefix_changed';
  const prunerReset = prunedToolResults && reason === 'history_trimmed';
  if (chain && reason && !prunerReset)
    throw new RuntimeError('CONTINUATION_PREFIX_CHANGED', 'cannot reset inside active native chain');
  const codec = d.codecs.get(input.binding.codecId, input.binding.codecVersion);
  const encode = {
    ...d,
    surfaceItems: input.surface.items,
    capabilities: input.capabilities,
    codec,
    present,
    basePresent,
  };
  let fullInput: ResponsesInputItem[] = [];
  let replaySources: ResponsesHistoryPlan['replaySources'] = [];
  let decision: ResponsesHistoryPlan['decision'] = { kind: 'new' };
  let epochId: string;
  if (latest && !reason) {
    const priorFullInput = await reconstructPriorFullInput(
      input,
      items,
      blocks,
      latest,
      background,
      encode,
      projected,
    );
    const replay = latest.state.outputItems.map((item) => codec.replayItem(item));
    fullInput = [...priorFullInput, ...replay.map((item) => item.input)];
    replaySources = [
      ...latest.requestPlan.replaySources,
      {
        responseEventId: latest.responseEventId,
        outputDigest: latest.state.outputDigest,
        inputStart: priorFullInput.length,
        inputCount: replay.length,
        removedOutputOnlyPaths: replay.flatMap((item) => item.removedOutputOnlyPaths),
      },
    ];
    decision = { kind: 'append', previousResponseEventId: latest.responseEventId };
    epochId = latest.state.epochId;
    const assistantIndex = items.findIndex((item) => item.message.id === latest.assistantMessageId);
    await appendItems(fullInput, items.slice(assistantIndex + 1), encode);
  } else {
    const placement = input.capabilities.responses.instructionPlacement;
    if (input.systemPrompt && placement !== 'instructions')
      fullInput.push({
        type: 'message',
        role: placement === 'developer_item' ? 'developer' : 'system',
        content: [{ type: 'input_text', text: input.systemPrompt }],
      });
    for (const message of background)
      fullInput.push({
        type: 'message',
        role: 'user',
        content: await encodeUserContent(message.content, {
          ...d,
          capabilities: input.capabilities,
          codec,
        }),
      });
    if (reason) {
      decision = { kind: 'reset', atTurnId: input.selection.requiredTurnId, reason };
      const older = items.filter((item) => item.message.turnId !== input.selection.requiredTurnId);
      if (older.length)
        await appendEndedHistory(fullInput, older, input.surface.continuations, present, projected);
      await appendItems(
        fullInput,
        items.filter((item) => item.message.turnId === input.selection.requiredTurnId),
        encode,
        reason === 'compacted' || reason === 'history_trimmed',
      );
    } else await appendItems(fullInput, items, encode);
    epochId = d.hash({
      agentSessionId: input.surface.agentSessionId,
      turnId: input.selection.requiredTurnId,
      configurationDigest,
      initialInput: fullInput,
    });
  }
  const seen = new Set<string>();
  const outputs = new Set<string>();
  for (const item of fullInput) {
    if (item.type === 'function_call') {
      if (typeof item.call_id !== 'string' || seen.has(item.call_id))
        throw new RuntimeError('CONTINUATION_MISMATCH', 'ambiguous call_id');
      seen.add(item.call_id);
    }
    if (item.type === 'function_call_output') {
      if (typeof item.call_id !== 'string' || !seen.has(item.call_id) || outputs.has(item.call_id))
        throw new RuntimeError('CONTINUATION_MISMATCH', 'unpaired function result');
      outputs.add(item.call_id);
    }
  }
  if ([...seen].some((id) => !outputs.has(id)))
    throw new RuntimeError('CONTINUATION_MISMATCH', 'missing native function result');
  return {
    version: 1,
    binding: input.binding,
    epochId,
    decision,
    ...(input.capabilities.responses.instructionPlacement === 'instructions'
      ? { instructions: input.systemPrompt }
      : {}),
    ...(prunedToolResults && decision.kind === 'reset' ? { prunedToolResults: true } : {}),
    ...(projected ? { projectedToolHistory: true } : {}),
    fullInput,
    fullInputDigest: d.hash(fullInput),
    configurationDigest,
    ...(backgroundDigest === undefined ? {} : { backgroundDigest }),
    replaySources,
    transport: { kind: 'local_replay' },
  };
}

function withSpeaker(item: SurfaceItem): SurfaceItem {
  const { actor, message } = item;
  if (!actor || message.role !== 'user') return item;
  // Keep user-controlled text inside its own JSON value on both model transports.
  const speaker = { memberId: actor.memberId, name: actor.name, role: actor.role };
  const content: ContentPart[] = [
    { type: 'text', text: JSON.stringify({ speaker, content: message.content }) },
    ...message.content.filter((part) => part.type !== 'text'),
  ];
  return { ...item, message: { ...message, content } };
}

async function appendEndedHistory(
  output: ResponsesInputItem[],
  older: readonly SurfaceItem[],
  continuations: readonly ResponsesContinuationBlock[],
  present: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>,
  projected?: RemovedToolHistory,
): Promise<void> {
  const ended = [];
  for (const item of older) {
    const { id } = item.message;
    const replacement = projected?.assistants.get(id);
    const message = replacement ?? item.message;
    if (message.role === 'tool' && projected?.calls.has(message.result.toolCallId)) continue;
    const outcome = message.role === 'tool' ? await present(message.result) : undefined;
    ended.push({
      sourceMessageId: message.id,
      message:
        message.role === 'tool' && outcome !== message.result.outcome
          ? { ...message, result: { ...message.result, outcome } }
          : message,
      nativePhases: (replacement ? [] : continuations)
        .filter((block) => block.assistantMessageId === message.id)
        .flatMap((block) =>
          block.state.outputItems.flatMap((outputItem) =>
            outputItem.kind === 'message' ? [outputItem.value.phase ?? null] : [],
          ),
        ),
    });
  }
  output.push({
    type: 'message',
    role: 'user',
    content: [
      {
        type: 'input_text',
        text: ENDED_HISTORY_CONTEXT_PREFIX + canonicalJson(ended),
      },
    ],
  });
}

async function reconstructPriorFullInput(
  input: HistoryBuildInput,
  items: readonly SurfaceItem[],
  blocks: readonly ResponsesContinuationBlock[],
  latest: ResponsesContinuationBlock,
  background: readonly BackgroundMessage[],
  encode: Parameters<typeof createHistoryBuilder>[0] & {
    surfaceItems: readonly SurfaceItem[];
    capabilities: HistoryBuildInput['capabilities'];
    codec: ReturnType<ResponsesCodecRegistry['get']>;
    present: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>;
    basePresent: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>;
  },
  projected: RemovedToolHistory | undefined,
): Promise<ResponsesInputItem[]> {
  const epochBlocks = blocks.filter((block) => block.state.epochId === latest.state.epochId);
  const first = epochBlocks[0];
  if (!first) throw new RuntimeError('CONTINUATION_MISMATCH', 'missing epoch start block');
  const reconstructed: ResponsesInputItem[] = [];
  const placement = input.capabilities.responses.instructionPlacement;
  if (input.systemPrompt && placement !== 'instructions')
    reconstructed.push({
      type: 'message',
      role: placement === 'developer_item' ? 'developer' : 'system',
      content: [{ type: 'input_text', text: input.systemPrompt }],
    });
  const epochBackground = first.requestPlan.initialBackground ?? background;
  for (const message of epochBackground)
    reconstructed.push({
      type: 'message',
      role: 'user',
      content: await encodeUserContent(message.content, encode),
    });
  const firstSelectedIds = new Set(first.selectedMessageIds);
  const firstItems = items.filter((item) => firstSelectedIds.has(item.message.id));
  const firstPrunableIds = first.requestPlan.prunedToolResults
    ? selectPrunableToolCallIds(firstItems, { contextWindow: input.capabilities.contextWindow })
    : new Set<ToolCallId>();
  const presentFirst = async (result: ToolResult) => {
    const base = await encode.basePresent(result);
    return firstPrunableIds.has(result.toolCallId) ? pruneToolOutcome(base).outcome : base;
  };
  const encodeFirst = { ...encode, present: presentFirst };
  if (first.requestPlan.decision.kind === 'reset') {
    const resetTurnId = first.requestPlan.decision.atTurnId;
    const resetReason = first.requestPlan.decision.reason;
    const older = firstItems.filter((item) => item.message.turnId !== resetTurnId);
    if (older.length)
      await appendEndedHistory(
        reconstructed,
        older,
        input.surface.continuations,
        presentFirst,
        first.requestPlan.projectedToolHistory ? projected : undefined,
      );
    await appendItems(
      reconstructed,
      firstItems.filter((item) => item.message.turnId === resetTurnId),
      encodeFirst,
      resetReason === 'compacted' || resetReason === 'history_trimmed',
    );
  } else {
    await appendItems(reconstructed, firstItems, encodeFirst);
  }
  for (let i = 0; i < epochBlocks.length - 1; i++) {
    const current = epochBlocks[i]!;
    const next = epochBlocks[i + 1]!;
    for (const outputItem of current.state.outputItems) {
      reconstructed.push(encode.codec.replayItem(outputItem).input);
    }
    const currentIdx = items.findIndex((item) => item.message.id === current.assistantMessageId);
    const nextIdx = items.findIndex((item) => item.message.id === next.assistantMessageId);
    if (currentIdx < 0 || nextIdx <= currentIdx)
      throw new RuntimeError('CONTINUATION_MISMATCH', 'broken continuation item ordering');
    await appendItems(reconstructed, items.slice(currentIdx + 1, nextIdx), encode);
  }
  if (encode.hash(reconstructed) !== latest.requestPlan.fullInputDigest)
    throw new RuntimeError('CONTINUATION_MISMATCH', 'reconstructed continuation input digest mismatch');
  return reconstructed;
}

async function appendItems(
  output: ResponsesInputItem[],
  items: readonly SurfaceItem[],
  d: Parameters<typeof createHistoryBuilder>[0] & {
    surfaceItems: readonly SurfaceItem[];
    capabilities: HistoryBuildInput['capabilities'];
    codec: ReturnType<ResponsesCodecRegistry['get']>;
    present: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>;
  },
  allowAssistants = false,
): Promise<void> {
  for (const item of items) {
    const m = item.message;
    if (m.role === 'user') {
      const content = await encodeUserContent(m.content, d);
      output.push({ type: 'message', role: 'user', content });
    } else if (m.role === 'tool') {
      const assistant = d.surfaceItems.find(
        (value) =>
          value.message.role === 'assistant' &&
          value.message.toolCalls.some((call) => call.id === m.result.toolCallId),
      );
      const call =
        assistant?.message.role === 'assistant'
          ? assistant.message.toolCalls.find((call) => call.id === m.result.toolCallId)
          : undefined;
      const providerCallId = call?.providerCallId;
      if (typeof providerCallId !== 'string')
        throw new RuntimeError('CONTINUATION_MISMATCH', 'missing tool binding');
      output.push({
        type: 'function_call_output',
        call_id: providerCallId,
        output: canonicalJson(await d.present(m.result)),
      });
    } else if (allowAssistants) {
      const textParts = m.content
        .filter(
          (part): part is Extract<ContentPart, { type: 'text' }> =>
            part.type === 'text' && part.text.length > 0,
        )
        .map((part) => ({ type: 'output_text' as const, text: part.text }));
      if (textParts.length > 0) {
        output.push({
          type: 'message',
          role: 'assistant',
          id: m.id,
          content: textParts,
        });
      }
      for (const call of m.toolCalls) {
        output.push({
          type: 'function_call',
          id: call.id,
          call_id: call.providerCallId,
          name: call.toolName,
          arguments:
            call.arguments.kind === 'json' ? canonicalJson(call.arguments.value) : call.arguments.raw,
        });
      }
    } else
      throw new RuntimeError('CONTINUATION_MISSING', 'assistant requires native continuation or safe reset');
  }
}

async function encodeUserContent(
  parts: readonly ContentPart[],
  d: Parameters<typeof createHistoryBuilder>[0] & {
    capabilities: HistoryBuildInput['capabilities'];
    codec: ReturnType<ResponsesCodecRegistry['get']>;
  },
): Promise<ResponsesInputItem[]> {
  const content: ResponsesInputItem[] = [];
  for (const part of parts) {
    if (part.type === 'text') content.push({ type: 'input_text', text: part.text });
    else if (d.encodePart) content.push(await d.encodePart(part));
    else {
      if (!d.artifactReader || !d.codec.encodePart)
        throw new RuntimeError(
          'UNSUPPORTED_ARTIFACT',
          'artifact mapping is unavailable for this Responses codec',
        );
      const bytes = await d.artifactReader.read(part.artifact);
      content.push(d.codec.encodePart(part, bytes, d.capabilities));
    }
  }
  return content;
}

function historyMessages(
  items: readonly SurfaceItem[],
  prompt: string,
  background: readonly BackgroundMessage[],
  outcome: (result: ToolResult, providerCallId: string) => ToolOutcome,
): HistoryMessage[] {
  const messages: HistoryMessage[] = prompt ? [{ role: 'system', content: prompt }] : [];
  messages.push(...background);
  for (const item of items) {
    const m = item.message;
    switch (m.role) {
      case 'user':
        messages.push({ role: 'user', content: m.content, sourceMessageId: m.id });
        break;
      case 'assistant':
        messages.push({ role: 'assistant', content: m.content, calls: m.toolCalls, sourceMessageId: m.id });
        break;
      case 'tool': {
        const parent = items.find(
          (item) =>
            item.message.role === 'assistant' &&
            item.message.toolCalls.some((call) => call.id === m.result.toolCallId),
        );
        const call =
          parent?.message.role === 'assistant'
            ? parent.message.toolCalls.find((call) => call.id === m.result.toolCallId)
            : undefined;
        if (!call) throw new RuntimeError('INVALID_HISTORY', 'orphan result');
        messages.push({
          role: 'tool',
          callId: m.result.toolCallId,
          providerCallId: call.providerCallId,
          outcome: outcome(m.result, call.providerCallId),
          sourceMessageId: m.id,
        });
        break;
      }
    }
  }
  return messages;
}
