import {
  BACKGROUND_CONTEXT_PREFIX,
  ENDED_HISTORY_CONTEXT_PREFIX,
  ContextWindowError,
  canonicalJson,
  pruneEmergencyToolOutcome,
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
  PersistedResponsesHistoryPlan,
  ResponsesCodecRegistry,
  ResponsesContinuationBlock,
  TokenCounter,
  SurfaceItem,
  ResponsesInputItem,
  ResponsesHistoryPlan,
  ResponsesFunctionOutputInput,
  TurnId,
  ContentPart,
  ToolCallId,
  ToolOutcome,
  ToolResult,
} from '@saturn-universe/core';
import {
  compactToolOutcome,
  formatModelToolOutcome,
  modelToolOutcome,
  modelToolOutcomeWithEvidence,
} from './tool-output.js';
import { excerptId, omittedTurnExcerpts } from './omitted-turns.js';
import { projectRemovedToolHistory, type RemovedToolHistory } from './removed-tool-history.js';

type BackgroundMessage = BackgroundHistoryMessage;
type ToolImage = Extract<ContentPart, { type: 'image' }>;
const noToolCalls: ReadonlySet<ToolCallId> = new Set();
type ToolPruning = {
  readonly text: ReadonlySet<ToolCallId>;
  readonly emergency: ReadonlySet<ToolCallId>;
  readonly images: ReadonlySet<ToolCallId>;
};
// Twelve MiB of raw tool images encodes to at most sixteen MiB before framing.
const maxToolImageBytes = 12 * 1024 * 1024;

type AttachmentEncoding = Parameters<typeof createHistoryBuilder>[0] & {
  capabilities: HistoryBuildInput['capabilities'];
  codec: ReturnType<ResponsesCodecRegistry['get']>;
};

type HistoryEncoding = AttachmentEncoding & {
  surfaceItems: readonly SurfaceItem[];
  present: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>;
  // Undefined keeps the original text encoding when reconstructing older requests.
  toolImages?: { prunedCallIds: ReadonlySet<ToolCallId> } | undefined;
  toolImageBudget: { remainingBytes: number };
};

export class ContinuationBudgetError extends ContextWindowError {
  constructor(requiredTokens: number, allowedTokens: number, canReadToolResults = false) {
    super('CONTINUATION_BUDGET_EXCEEDED', requiredTokens, allowedTokens, canReadToolResults);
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
      const allActive = surface.items.filter((item) => item.active).map(withSpeaker);
      const supersedingEvents = new Set(surface.items.map((item) => item.supersededBy).filter(Boolean));
      const checkpointId = input.selection.checkpointInputId;
      const original = checkpointId && surface.items.find((item) => item.message.id === checkpointId);
      // The checkpoint supplies the interrupted task. Retain earlier conversation and any
      // committed summary without replaying that task's settled calls on the new turn.
      const active = checkpointId
        ? allActive.filter(
            (item) =>
              item.message.turnId === input.selection.requiredTurnId ||
              supersedingEvents.has(item.sourceEventId) ||
              (original &&
                item.orderSeq < original.orderSeq &&
                item.message.turnId !== original.message.turnId),
          )
        : allActive;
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
      const summaries = active.filter((item) => supersedingEvents.has(item.sourceEventId));
      if (chain) {
        const selectedIds = new Set(currentBlocks[0]!.selectedMessageIds);
        active
          .filter((item) => selectedIds.has(item.message.id))
          .forEach((item) => required.add(item.message.turnId));
      }
      const keep = input.selection.keepRecentTurns;
      const recentTurns = keep === 'budget' ? turns : keep > 0 ? turns.slice(-keep) : [];
      const selected = chain
        ? new Set(required)
        : new Set<TurnId>([
            ...required,
            ...(input.selection.keepSummaries === false ? [] : summaries.map((item) => item.message.turnId)),
            ...input.selection.relevantTurnIds,
            ...recentTurns,
          ]);
      // Compaction replaces a prefix, so its active summary is usually the oldest
      // turn. Try removing raw history first, without changing a frozen chain.
      const summaryTurn =
        input.selection.keepSummaries === false ? undefined : summaries.at(-1)?.message.turnId;
      const optionalTurns = turns.filter(
        (turn) => selected.has(turn) && !required.has(turn) && turn !== summaryTurn,
      );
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
      const initialBackground: readonly BackgroundMessage[] = frozenPlan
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
      const epoch = currentBlocks.at(-1)?.state.epochId;
      const recordedExcerpt =
        !frozenPlan && chain
          ? surface.continuations
              .find(
                (block) =>
                  block.active &&
                  block.state.epochId === epoch &&
                  block.requestPlan.initialBackground !== undefined,
              )
              ?.requestPlan.initialBackground?.find((message) => message.sourceBackgroundId === excerptId)
          : undefined;
      let background = recordedExcerpt ? [...initialBackground, recordedExcerpt] : initialBackground;
      let withoutExcerpts: HistoryBuildResult | undefined;
      const canReadRetainedResult = input.tools.some((tool) => tool.canonicalName === 'read_tool_result');
      const preview =
        canReadRetainedResult || input.previewToolResults
          ? { contextWindow: input.capabilities.contextWindow, canReadRetainedResult }
          : undefined;
      // Frozen requests and active turns must reproduce their original input digest.
      const recordedPlan = input.frozenRequest?.responses ?? currentBlocks[0]?.requestPlan;
      const compact = !recordedPlan || recordedPlan.compactToolData === true;
      const project = (value: ToolOutcome) => (compact ? compactToolOutcome(value) : value);
      const defaultOutcome = (result: ToolResult) =>
        project(preview ? modelToolOutcome(result, preview) : modelToolOutcomeWithEvidence(result));
      const presented = new Map<ToolResult, ToolOutcome>();
      const basePresent = formatToolResult
        ? async (result: ToolResult) => {
            const cached = presented.get(result);
            if (cached) return cached;
            const outcome = project(await formatModelToolOutcome(result, formatToolResult, preview));
            presented.set(result, outcome);
            return outcome;
          }
        : defaultOutcome;
      // An existing chain must keep the projection that produced its original prefix.
      const removedHistory =
        !recordedPlan || recordedPlan.projectedToolHistory
          ? projectRemovedToolHistory(input, active)
          : undefined;
      const durablePruning: ToolPruning = {
        text: new Set(surface.prunedToolCallIds),
        emergency: new Set(surface.prunedEmergencyToolCallIds),
        images: new Set(surface.prunedToolImageCallIds),
      };
      while (true) {
        const items = active.filter((item) => selected.has(item.message.turnId));
        const itemIds = new Set(items.map(({ message }) => message.id));
        const omitted = allActive.filter((item) => !itemIds.has(item.message.id));
        const blocks = surface.continuations.filter(
          (block) => block.active && itemIds.has(block.assistantMessageId),
        );
        const latest = blocks.at(-1);
        const previousInputIds = new Set(latest?.selectedMessageIds);
        const epochStart = blocks.find((block) => block.state.epochId === latest?.state.epochId);
        const pruning = previousPruning(items, input.capabilities.contextWindow, latest, epochStart);
        const prunedText = new Set(pruning.text);
        const prunedEmergency = new Set(pruning.emergency);
        const prunedImages = new Set(pruning.images);
        const prunableCallIds: ReadonlySet<ToolCallId> = input.pruneToolResults
          ? selectPrunableToolCallIds(items, { contextWindow: input.capabilities.contextWindow })
          : noToolCalls;
        // Media has its own reservation. Keep recent steps and let image-only
        // history shed older images even when its text fits in the protected tail.
        const prunableImageCallIds =
          input.pruneToolResults && input.capabilities.images
            ? selectPrunableToolCallIds(items, { tailWindowRatio: 0 })
            : noToolCalls;
        const prunedOutcomes = new Map<ToolResult, ToolOutcome>();
        let anyPruned = false;
        if (
          durablePruning.text.size ||
          durablePruning.emergency.size ||
          durablePruning.images.size ||
          prunableCallIds.size ||
          prunableImageCallIds.size ||
          prunedText.size ||
          prunedEmergency.size
        ) {
          for (const item of items) {
            if (item.message.role !== 'tool') continue;
            const { toolCallId } = item.message.result;
            if (
              !prunedImages.has(toolCallId) &&
              input.capabilities.images &&
              (durablePruning.images.has(toolCallId) || prunableImageCallIds.has(toolCallId)) &&
              resultImages(item.message.result).length
            ) {
              prunedImages.add(toolCallId);
              anyPruned ||= previousInputIds.has(item.message.id);
            }
            if (durablePruning.emergency.has(toolCallId) || prunedEmergency.has(toolCallId)) {
              const base = await basePresent(item.message.result);
              const pruned = pruneEmergencyToolOutcome(base, toolCallId);
              if (pruned.omittedBytes > 0) {
                anyPruned ||= !prunedEmergency.has(toolCallId) && previousInputIds.has(item.message.id);
                prunedEmergency.add(toolCallId);
                prunedOutcomes.set(item.message.result, pruned.outcome);
                continue;
              }
            }
            if (
              !durablePruning.text.has(toolCallId) &&
              !prunableCallIds.has(toolCallId) &&
              !prunedText.has(toolCallId)
            )
              continue;
            const base = await basePresent(item.message.result);
            const pruned = pruneToolOutcome(base);
            if (pruned.prunedChars > 0) {
              anyPruned ||= !prunedText.has(toolCallId) && previousInputIds.has(item.message.id);
              prunedText.add(toolCallId);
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
          { text: prunedText, emergency: prunedEmergency, images: prunedImages },
          blocks,
          background,
          d,
          present,
          basePresent,
          compact,
          projected,
        );
        const replayed = new Map<string, string>();
        if (formatToolResult) {
          // An appended native prefix already contains the presentation that was sent.
          for (const item of responses.fullInput) {
            if (item.type !== 'function_call_output' || typeof item.call_id !== 'string') continue;
            const text = typeof item.output === 'string' ? item.output : toolOutputText(item.output);
            if (text !== undefined) replayed.set(item.call_id, text);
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
        const appended: BackgroundMessage[] = [];
        if (responses.decision.kind === 'append') {
          for (const block of blocks) {
            if (block.state.epochId === responses.epochId)
              appended.push(...(block.requestPlan.appendedBackground ?? []));
          }
        }
        appended.push(...(responses.appendedBackground ?? []));
        const messages = historyMessages(
          history,
          input.systemPrompt,
          background,
          appended,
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
        const blockByResponse = new Map(surface.continuations.map((block) => [block.responseEventId, block]));
        for (const source of responses.replaySources) {
          const block = blockByResponse.get(source.responseEventId);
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
        const usage = latestSource && blockByResponse.get(latestSource.responseEventId)?.usage;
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
                  ...(chain &&
                  latest?.responseEventId === latestSource.responseEventId &&
                  latest.requestPlan.configurationDigest === responses.configurationDigest
                    ? { unchangedConfiguration: true as const }
                    : {}),
                  usage,
                },
              }
            : {}),
        });
        if (!Number.isSafeInteger(estimate.inputTokens) || estimate.inputTokens < 0)
          throw new RuntimeError('INVALID_TOKEN_ESTIMATE', 'invalid token estimate');
        // A provider estimate can bound optional history, but never evict the
        // handoff or break an active chain that fits the actual window.
        const optional = optionalTurns.find((turn) => selected.has(turn));
        if (
          estimate.inputTokens <= allowedTokens &&
          ((!optional && !withoutExcerpts) ||
            estimate.inputTokens <= (input.budget.preferredInputTokens ?? Infinity))
        ) {
          const ready: HistoryBuildResult = {
            status: 'ready',
            messages,
            responses,
            selectedMessageIds: items.map((item) => item.message.id),
            omittedMessageIds: omitted.map((item) => item.message.id),
            surfaceSeq: surface.lastStreamSeq,
            estimate,
          };
          // Do not evict another turn for excerpts or change an existing epoch.
          // Only retry a fitting selection, once, with the same budget check.
          if (
            !withoutExcerpts &&
            omitted.length &&
            keep === 'budget' &&
            !chain &&
            !checkpointId &&
            !frozenPlan &&
            input.selection.keepSummaries !== false &&
            allowedTokens >= 256_000
          ) {
            const excerpt = await omittedTurnExcerpts(
              omitted.filter((item) => !supersedingEvents.has(item.sourceEventId)),
              new Set([
                ...durablePruning.text,
                ...durablePruning.emergency,
                ...durablePruning.images,
                ...(removedHistory?.calls ?? []),
              ]),
              present,
              canReadRetainedResult,
            );
            if (excerpt) {
              withoutExcerpts = ready;
              background = [...initialBackground, excerpt];
              continue;
            }
          }
          return ready;
        }
        if (withoutExcerpts) return withoutExcerpts;
        if (!optional) {
          if (summaryTurn && !required.has(summaryTurn) && selected.delete(summaryTurn)) {
            // The summary itself cannot fit. Retry with recent raw turns instead.
            for (const turn of optionalTurns) selected.add(turn);
            continue;
          }
          if (chain)
            throw new ContinuationBudgetError(estimate.inputTokens, allowedTokens, canReadRetainedResult);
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
  pruning: ToolPruning,
  blocks: readonly ResponsesContinuationBlock[],
  background: readonly BackgroundMessage[],
  d: Parameters<typeof createHistoryBuilder>[0],
  present: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>,
  basePresent: (result: ToolResult) => ToolOutcome | Promise<ToolOutcome>,
  compact: boolean,
  projected: RemovedToolHistory | undefined,
): Promise<ResponsesHistoryPlan> {
  const latest = blocks.at(-1);
  // Reference-driven tools can change after a tool result. Reuse the verified replay input,
  // but validate each new wire request against the tools it actually sends.
  const changingTools =
    input.allowToolChanges && chain && input.frozenRequest?.turnId === input.selection.requiredTurnId;
  const backgroundDigest = input.frozenRequest
    ? input.frozenRequest.responses.backgroundDigest
    : background.length
      ? d.hash(background)
      : undefined;
  const configurationDigest =
    (changingTools ? undefined : input.frozenRequest?.responses.configurationDigest) ??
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
  else if (latest && !changingTools && latest.requestPlan.configurationDigest !== configurationDigest)
    reason = 'prefix_changed';
  else if (latest && latest.requestPlan.backgroundDigest !== backgroundDigest) reason = 'prefix_changed';
  else if (latest && !samePrefix) reason = 'prefix_changed';
  else if (prunedToolResults) reason = 'history_trimmed';
  else if (latest && compact && !latest.requestPlan.compactToolData) reason = 'prefix_changed';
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
    toolImages: { prunedCallIds: pruning.images },
    toolImageBudget: { remainingBytes: maxToolImageBytes },
  };
  let fullInput: ResponsesInputItem[] = [];
  let replaySources: ResponsesHistoryPlan['replaySources'] = [];
  let decision: ResponsesHistoryPlan['decision'] = { kind: 'new' };
  let epochId: string;
  const sectionKey = (id: string) => id.slice(0, id.lastIndexOf(':'));
  const delivered = new Map(
    !reason && latest
      ? blocks.flatMap(({ state, requestPlan }) =>
          state.epochId === latest.state.epochId
            ? (requestPlan.appendedBackground ?? []).map(
                ({ sourceBackgroundId }) => [sectionKey(sourceBackgroundId), sourceBackgroundId] as const,
              )
            : [],
        )
      : [],
  );
  const appendedBackground = input.appendedBackground?.filter(
    ({ sourceBackgroundId }) => delivered.get(sectionKey(sourceBackgroundId)) !== sourceBackgroundId,
  );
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
    await appendBackground(fullInput, appendedBackground, encode, items.at(-1));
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
    await appendBackground(fullInput, appendedBackground, encode, items.at(-1));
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
    ...(pruning.text.size ? { prunedToolCallIds: [...pruning.text] } : {}),
    ...(pruning.emergency.size ? { prunedEmergencyToolCallIds: [...pruning.emergency] } : {}),
    ...(pruning.images.size ? { prunedToolImageCallIds: [...pruning.images] } : {}),
    ...(appendedBackground?.length ? { appendedBackground } : {}),
    ...(projected ? { projectedToolHistory: true } : {}),
    ...(compact ? { compactToolData: true as const } : {}),
    ...(items.some(({ message }) => message.role === 'tool' && resultImages(message.result).length)
      ? { toolImageOutputs: true as const }
      : {}),
    fullInput,
    fullInputDigest: d.hash(fullInput),
    configurationDigest,
    ...(backgroundDigest === undefined ? {} : { backgroundDigest }),
    replaySources,
    transport: { kind: 'local_replay' },
  };
}

async function appendBackground(
  output: ResponsesInputItem[],
  background: readonly BackgroundMessage[] | undefined,
  encode: AttachmentEncoding,
  last: SurfaceItem | undefined,
): Promise<void> {
  // Use the recorded position even when the current model window or workspace
  // changed. Older journals always appended these sections after the user.
  let at = output.length - 1;
  for (const message of background ?? []) {
    const entry = {
      type: 'message' as const,
      role: 'user' as const,
      content: await encodeUserContent(message.content, encode),
    };
    if (
      message.beforeMessageId &&
      last?.message.role === 'user' &&
      last.message.id === message.beforeMessageId &&
      at >= 0
    )
      output.splice(at++, 0, entry);
    else output.push(entry);
  }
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

function recordedPruning(
  plan: PersistedResponsesHistoryPlan | undefined,
  items: readonly SurfaceItem[],
  contextWindow: number,
): ToolPruning {
  if (plan?.prunedToolCallIds || plan?.prunedEmergencyToolCallIds || plan?.prunedToolImageCallIds) {
    const retained = new Set(
      items.flatMap(({ message }) => (message.role === 'tool' ? [message.result.toolCallId] : [])),
    );
    return {
      text: new Set(plan.prunedToolCallIds?.filter((id) => retained.has(id))),
      emergency: new Set(plan.prunedEmergencyToolCallIds?.filter((id) => retained.has(id))),
      images: new Set(plan.prunedToolImageCallIds?.filter((id) => retained.has(id))),
    };
  }
  return {
    text: plan?.prunedToolResults ? selectPrunableToolCallIds(items, { contextWindow }) : noToolCalls,
    emergency: noToolCalls,
    images:
      plan?.prunedToolResults && plan.toolImageOutputs
        ? selectPrunableToolCallIds(items, { tailWindowRatio: 0 })
        : noToolCalls,
  };
}

function previousPruning(
  items: readonly SurfaceItem[],
  contextWindow: number,
  latest: ResponsesContinuationBlock | undefined,
  epochStart: ResponsesContinuationBlock | undefined,
): ToolPruning {
  const plan = latest?.requestPlan;
  if (plan?.prunedToolCallIds || plan?.prunedEmergencyToolCallIds || plan?.prunedToolImageCallIds)
    return recordedPruning(plan, items, contextWindow);
  const selectedIds = new Set(epochStart?.selectedMessageIds);
  return recordedPruning(
    epochStart?.requestPlan,
    items.filter(({ message }) => selectedIds.has(message.id)),
    contextWindow,
  );
}

async function reconstructPriorFullInput(
  input: HistoryBuildInput,
  items: readonly SurfaceItem[],
  blocks: readonly ResponsesContinuationBlock[],
  latest: ResponsesContinuationBlock,
  background: readonly BackgroundMessage[],
  encode: HistoryEncoding & {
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
  const encodingAt = (plan: PersistedResponsesHistoryPlan, part: readonly SurfaceItem[]) => {
    const pruning = recordedPruning(plan, part, input.capabilities.contextWindow);
    return {
      ...encode,
      async present(result: ToolResult) {
        const base = await encode.basePresent(result);
        if (pruning.emergency.has(result.toolCallId))
          return pruneEmergencyToolOutcome(base, result.toolCallId).outcome;
        return pruning.text.has(result.toolCallId) ? pruneToolOutcome(base).outcome : base;
      },
      toolImages: plan.toolImageOutputs ? { prunedCallIds: pruning.images } : undefined,
    };
  };
  const encodeFirst = encodingAt(first.requestPlan, firstItems);
  if (first.requestPlan.decision.kind === 'reset') {
    const resetTurnId = first.requestPlan.decision.atTurnId;
    const resetReason = first.requestPlan.decision.reason;
    const older = firstItems.filter((item) => item.message.turnId !== resetTurnId);
    if (older.length)
      await appendEndedHistory(
        reconstructed,
        older,
        input.surface.continuations,
        encodeFirst.present,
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
  await appendBackground(reconstructed, first.requestPlan.appendedBackground, encode, firstItems.at(-1));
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
    const part = items.slice(currentIdx + 1, nextIdx);
    await appendItems(reconstructed, part, encodingAt(next.requestPlan, part));
    await appendBackground(reconstructed, next.requestPlan.appendedBackground, encode, part.at(-1));
  }
  if (encode.hash(reconstructed) !== latest.requestPlan.fullInputDigest)
    throw new RuntimeError('CONTINUATION_MISMATCH', 'reconstructed continuation input digest mismatch');
  return reconstructed;
}

async function appendItems(
  output: ResponsesInputItem[],
  items: readonly SurfaceItem[],
  d: HistoryEncoding,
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
        output: await encodeToolOutput(m.result, d),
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
  d: AttachmentEncoding,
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

function resultImages(result: ToolResult): readonly ToolImage[] {
  const { outcome } = result;
  return outcome.status === 'success' ? outcome.content.filter((part) => part.type === 'image') : [];
}

function toolOutputText(output: unknown): string | undefined {
  const first = Array.isArray(output) ? output[0] : undefined;
  return first?.type === 'input_text' && typeof first.text === 'string' ? first.text : undefined;
}

async function encodeToolOutput(
  result: ToolResult,
  d: HistoryEncoding,
): Promise<ResponsesFunctionOutputInput['output']> {
  const outcome = await d.present(result);
  if (!d.toolImages || outcome.status !== 'success') return canonicalJson(outcome);
  // The text preview can drop large tool output, including its artifact references.
  const images = resultImages(result);
  if (!images.length) return canonicalJson(outcome);
  const byteLength = images.reduce((total, part) => total + part.artifact.byteLength, 0);
  const omitted = !d.capabilities.images
    ? 'Images omitted because the selected model does not support image input.'
    : d.toolImages.prunedCallIds.has(result.toolCallId)
      ? 'Older images omitted to fit the context window.'
      : byteLength > d.toolImageBudget.remainingBytes
        ? 'Images omitted because this request has reached its maximum tool image size.'
        : undefined;
  const descriptions = images.map(({ alt }, index) =>
    alt ? `Image ${index + 1}: ${alt}` : `Image ${index + 1}`,
  );
  const text = canonicalJson({
    ...outcome,
    content: [
      ...outcome.content.filter((part) => part.type !== 'image'),
      { type: 'text', text: omitted ?? descriptions.join('\n') },
    ],
  });
  if (omitted) return text;
  d.toolImageBudget.remainingBytes -= byteLength;
  return [{ type: 'input_text', text }, ...(await encodeUserContent(images, d))];
}

function historyMessages(
  items: readonly SurfaceItem[],
  prompt: string,
  background: readonly BackgroundMessage[],
  appended: readonly BackgroundMessage[],
  outcome: (result: ToolResult, providerCallId: string) => ToolOutcome,
): HistoryMessage[] {
  const messages: HistoryMessage[] = prompt ? [{ role: 'system', content: prompt }] : [];
  messages.push(...background);
  const before = new Map<string, BackgroundMessage[]>();
  for (const change of appended) {
    if (!change.beforeMessageId) continue;
    const group = before.get(change.beforeMessageId) ?? [];
    group.push(change);
    before.set(change.beforeMessageId, group);
  }
  for (const item of items) {
    const m = item.message;
    switch (m.role) {
      case 'user':
        if (before.has(m.id)) {
          messages.push(...before.get(m.id)!);
          before.delete(m.id);
        }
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
  for (const change of appended) {
    if (!change.beforeMessageId || before.has(change.beforeMessageId)) messages.push(change);
  }
  return messages;
}
