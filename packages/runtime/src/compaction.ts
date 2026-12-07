import {
  canonicalJson,
  COMPACTION_SUMMARY_MARKER,
  DEFAULT_COMPACTION_HEADROOM_RATIO,
  DEFAULT_COMPACTION_MAX_HEADROOM_TOKENS,
  DEFAULT_COMPACTION_THRESHOLD_RATIO,
  DEFAULT_PRUNER_MIN_RECENT_STEPS,
  DEFAULT_PRUNER_TAIL_WINDOW_RATIO,
  DEFAULT_SUMMARY_MAX_HALVINGS,
  DEFAULT_SUMMARY_PREFLIGHT_WINDOW_RATIO,
  estimateResponsesInputTokens,
  modelConfiguration,
  pruneTextMiddle,
  pruneToolOutcome,
  RuntimeError,
  selectSafeCompactionPrefix,
  streamForScope,
} from '@saturn-universe/core';
import type {
  AgentExecutionScope,
  AgentSessionId,
  AutoCompactionOptions,
  CommandId,
  CommitReceipt,
  EventId,
  ExecutionEnvironmentReader,
  Hash,
  HostCommand,
  LoggerPort,
  MessageId,
  ModelGateway,
  ModelCapabilities,
  ModelRequest,
  RequestId,
  ResponsesInputItem,
  RunConfig,
  RuntimeJournal,
  RuntimeStateReader,
  ScopeFor,
  SurfaceCompaction,
  SurfaceCompactionReceipt,
  SurfaceItem,
  SurfaceReader,
  SurfaceUnit,
  TurnId,
} from '@saturn-universe/core';
import type { CommandDependencies } from './command-dependencies.js';

const COMPACTION_SYSTEM_PROMPT = [
  'You are compacting earlier conversation history for an assistant continuing the user’s task.',
  'Produce a concise, factual state handoff summary that preserves:',
  '1. Original user objective and constraints.',
  '2. Concrete verified findings, file paths, symbol names, commands, and errors.',
  '3. Completed work, outstanding actions, and relevant draft text or decisions.',
  '4. Pending next steps and open questions.',
  'Rules: Be strictly concise and shorter than the source transcript. Omit verbose raw tool outputs and redundant prose. Output plain markdown only.',
].join('\n');

function summaryInput(transcript: string, placement: ModelCapabilities['responses']['instructionPlacement']) {
  const userPrompt =
    'Summarize the following earlier conversation prefix for continued execution:\n\n' + transcript;
  const fullInput: ResponsesInputItem[] = [
    ...(placement === 'instructions'
      ? []
      : [
          {
            type: 'message' as const,
            role: (placement === 'developer_item' ? 'developer' : 'system') as 'developer' | 'system',
            content: [{ type: 'input_text' as const, text: COMPACTION_SYSTEM_PROMPT }],
          },
        ]),
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: userPrompt }] },
  ];
  return {
    userPrompt,
    responses: {
      ...(placement === 'instructions' ? { instructions: COMPACTION_SYSTEM_PROMPT } : {}),
      fullInput,
    },
  };
}

export type { AutoCompactionOptions } from '@saturn-universe/core';

export interface PreflightSummaryPlan {
  readonly units: readonly SurfaceUnit[];
  readonly items: readonly SurfaceItem[];
  readonly transcript: string;
  readonly rawPrefixChars: number;
  readonly estimatedTokens: number;
  readonly halvings: number;
}

export type AutoCompactionOutcome =
  | {
      readonly compacted: true;
      readonly compactionId: string;
      readonly replacedCount: number;
      readonly halvings: number;
      readonly boundary: 'turn' | 'step_prefix';
    }
  | {
      readonly compacted: false;
      readonly reason: string;
    };

async function compactionBoundary(
  state: RuntimeStateReader,
  active: readonly SurfaceItem[],
  prefix: readonly SurfaceItem[],
): Promise<NonNullable<SurfaceCompaction['boundary']>> {
  const { turnId } = prefix.at(-1)!.message;
  const { status } = await state.turn(turnId);
  const replacedIds = new Set(prefix.map(({ message }) => message.id));
  const splitsTurn = active.some(({ message }) => message.turnId === turnId && !replacedIds.has(message.id));
  return splitsTurn || ['queued', 'running', 'paused'].includes(status) ? 'step_prefix' : 'turn';
}

function prepareCompaction(
  { hash, id: nextId }: Pick<CommandDependencies, 'hash' | 'id'>,
  {
    id,
    route,
    expectedSurfaceSeq,
    prefix,
    summary,
    summaryModelRef,
    boundary,
  }: {
    id: string;
    route: AgentExecutionScope;
    expectedSurfaceSeq: number;
    prefix: readonly SurfaceItem[];
    summary: string;
    summaryModelRef?: string | undefined;
    boundary?: SurfaceCompaction['boundary'];
  },
): { scope: ScopeFor<'surface.compacted'>; compaction: SurfaceCompaction } {
  const { kind, workspaceId, sessionId, agentSessionId, agentId } = route;
  const messages = prefix.map(({ message }) => message);
  const { runId, turnId } = messages.at(-1)!;
  return {
    scope: { kind, workspaceId, sessionId, agentSessionId, agentId },
    compaction: {
      id,
      expectedSurfaceSeq,
      replacedMessageIds: messages.map(({ id }) => id),
      sourceDigest: hash(messages),
      ...(summaryModelRef ? { summaryModelRef } : {}),
      ...(boundary ? { boundary } : {}),
      replacement: {
        id: nextId() as MessageId,
        role: 'user',
        agentSessionId,
        runId,
        turnId,
        content: [{ type: 'text', text: COMPACTION_SUMMARY_MARKER + '\n' + summary }],
      },
    },
  };
}

function committedCompaction(receipt: CommitReceipt): SurfaceCompaction {
  const event = receipt.events.find((item) => item.type === 'surface.compacted');
  if (!event) throw new Error('Compaction receipt is missing its committed event');
  return event.payload.compaction;
}

const DEFAULT_SUMMARY_TIMEOUT_MS = 90_000;

export function resolveAutoCompactionOptions(
  options?: boolean | AutoCompactionOptions,
): Required<AutoCompactionOptions> {
  const cfg = typeof options === 'object' ? options : {};
  return {
    enabled: options !== false && cfg.enabled !== false,
    thresholdRatio: cfg.thresholdRatio ?? DEFAULT_COMPACTION_THRESHOLD_RATIO,
    maxHeadroomTokens: cfg.maxHeadroomTokens ?? DEFAULT_COMPACTION_MAX_HEADROOM_TOKENS,
    headroomRatio: cfg.headroomRatio ?? DEFAULT_COMPACTION_HEADROOM_RATIO,
    minRecentSteps: cfg.minRecentSteps ?? DEFAULT_PRUNER_MIN_RECENT_STEPS,
    tailWindowRatio: cfg.tailWindowRatio ?? DEFAULT_PRUNER_TAIL_WINDOW_RATIO,
    preflightWindowRatio: cfg.preflightWindowRatio ?? DEFAULT_SUMMARY_PREFLIGHT_WINDOW_RATIO,
    maxHalvings: cfg.maxHalvings ?? DEFAULT_SUMMARY_MAX_HALVINGS,
    minPrefixChars: cfg.minPrefixChars ?? 256,
    summaryTimeoutMs: cfg.summaryTimeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS,
  };
}

export function serializeItemsForSummary(items: readonly SurfaceItem[], maxToolChars = 4096): string {
  const lines: string[] = [];
  for (const { message } of items) {
    if (message.role === 'user') {
      const text = message.content
        .map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
        .join('\n')
        .trim();
      if (text) lines.push(`[user]\n${text}`);
      continue;
    }
    if (message.role === 'assistant') {
      const text = message.content
        .map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
        .join('\n')
        .trim();
      const calls = message.toolCalls.map((call) => {
        const rawArgs =
          call.arguments.kind === 'json' ? canonicalJson(call.arguments.value) : call.arguments.raw;
        const clippedArgs = pruneTextMiddle(rawArgs, 512, 256, 128).text;
        return `${call.toolName}(${clippedArgs})`;
      });
      const body = [text, calls.length ? `tool_calls: ${calls.join('; ')}` : ''].filter(Boolean).join('\n');
      if (body) lines.push(`[assistant]\n${body}`);
      continue;
    }
    const pruned = pruneToolOutcome(message.result.outcome, {
      maxToolResultChars: maxToolChars,
      headChars: Math.floor(maxToolChars * 0.5),
      tailChars: Math.floor(maxToolChars * 0.25),
    }).outcome;
    const outcomeText =
      pruned.status === 'success'
        ? pruned.content.map((part) => (part.type === 'text' ? part.text : `[${part.type}]`)).join('\n')
        : `${pruned.status}:${pruned.error.code} ${pruned.error.message}`;
    lines.push(`[tool:${message.result.toolCallId} (${pruned.status})]\n${outcomeText}`);
  }
  return lines.join('\n\n');
}

export function preparePreflightSummaryPlan(
  units: readonly SurfaceUnit[],
  summaryContextWindow: number,
  options?: Pick<AutoCompactionOptions, 'preflightWindowRatio' | 'maxHalvings'>,
  placement: ModelCapabilities['responses']['instructionPlacement'] = 'instructions',
): PreflightSummaryPlan | undefined {
  if (!units.length || !Number.isFinite(summaryContextWindow) || summaryContextWindow < 256) return undefined;
  const ratio = options?.preflightWindowRatio ?? DEFAULT_SUMMARY_PREFLIGHT_WINDOW_RATIO;
  const maxHalvings = Math.max(0, options?.maxHalvings ?? DEFAULT_SUMMARY_MAX_HALVINGS);
  const safeBudgetTokens = Math.max(128, Math.floor(summaryContextWindow * ratio));

  let candidateUnits = [...units];
  let halvings = 0;

  for (;;) {
    const items = candidateUnits.flatMap((unit) => unit.items);
    const transcript = serializeItemsForSummary(items);
    const { responses } = summaryInput(transcript, placement);
    const estimatedTokens = estimateResponsesInputTokens({ responses, tools: [] });
    const rawPrefixChars = candidateUnits.reduce((sum, unit) => sum + unit.estimatedChars, 0);
    if (estimatedTokens <= safeBudgetTokens) {
      return { units: candidateUnits, items, transcript, rawPrefixChars, estimatedTokens, halvings };
    }
    // Keep an oversized unit active rather than replacing text the summarizer did not see.
    if (halvings >= maxHalvings || candidateUnits.length <= 1) return undefined;
    halvings += 1;
    candidateUnits = candidateUnits.slice(0, Math.max(1, Math.floor(candidateUnits.length / 2)));
  }
}

export async function generateCompactionSummary(
  deps: {
    readonly gateway: ModelGateway;
    readonly hash: Hash;
    readonly id: () => string;
    readonly logger?: LoggerPort;
  },
  input: {
    readonly runId: AgentExecutionScope['runId'];
    readonly turnId: TurnId;
    readonly config: RunConfig;
    readonly units: readonly SurfaceUnit[];
    readonly signal: AbortSignal;
    readonly options?: Pick<
      AutoCompactionOptions,
      'preflightWindowRatio' | 'maxHalvings' | 'summaryTimeoutMs'
    >;
  },
): Promise<
  | {
      readonly ok: true;
      readonly summary: string;
      readonly plan: PreflightSummaryPlan;
      readonly modelRef: string;
    }
  | { readonly ok: false; readonly reason: string }
> {
  if (typeof deps.gateway.generate !== 'function') {
    return { ok: false, reason: 'gateway_generate_unavailable' };
  }
  try {
    const { binding, capabilities } = await deps.gateway.describe(input.config.model);
    const placement = capabilities.responses.instructionPlacement;
    const plan = preparePreflightSummaryPlan(
      input.units,
      capabilities.contextWindow,
      input.options,
      placement,
    );
    if (!plan) return { ok: false, reason: 'preflight_window_insufficient' };

    const { userPrompt, responses } = summaryInput(plan.transcript, placement);
    const reasoning =
      capabilities.responses.reasoningModel && capabilities.responses.reasoningEfforts.includes('low')
        ? { effort: 'low' as const }
        : undefined;
    const requestId = deps.id() as RequestId;
    const summarySessionId = `compaction-${input.runId}` as AgentSessionId;
    const configurationDigest = deps.hash(
      modelConfiguration({
        binding,
        instructions: COMPACTION_SYSTEM_PROMPT,
        placement,
        tools: [],
        output: { kind: 'text' },
        reasoning,
      }),
    );
    const fullInputDigest = deps.hash(responses.fullInput);
    const maxOutputTokens = Math.min(
      2048,
      capabilities.maxOutputTokens,
      capabilities.contextWindow - plan.estimatedTokens,
    );
    if (maxOutputTokens < 1) return { ok: false, reason: 'preflight_window_insufficient' };
    const request: ModelRequest = {
      id: requestId,
      callGroupId: requestId,
      attempt: 1,
      agentSessionId: summarySessionId,
      runId: input.runId,
      turnId: input.turnId,
      model: input.config.model,
      binding,
      messages: [
        { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
        {
          role: 'user',
          content: [{ type: 'text', text: userPrompt }],
          sourceBackgroundId: 'compaction-input',
        },
      ],
      responses: {
        version: 1,
        binding,
        epochId: deps.hash({ summarySessionId, turnId: input.turnId, configurationDigest, fullInputDigest }),
        decision: { kind: 'new' },
        ...responses,
        fullInputDigest,
        configurationDigest,
        replaySources: [],
        transport: { kind: 'local_replay' },
      },
      responsesOptions: {
        storage: 'local_stateless',
        ...(reasoning ? { reasoning } : {}),
      },
      tools: [],
      output: { kind: 'text' },
      maxOutputTokens,
      budget: {
        estimatedInputTokens: plan.estimatedTokens,
        reservedTotalTokens: plan.estimatedTokens + maxOutputTokens,
        accuracy: 'conservative_estimate',
      },
      context: {
        surfaceSeq: 0,
        selectedMessageIds: [],
        assemblyHash: fullInputDigest,
        providerVersions: {},
      },
    };
    const timeoutMs = Math.min(
      input.options?.summaryTimeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS,
      input.config.limits.modelTimeoutMs,
    );
    const response = await deps.gateway.generate(request, {
      signal: input.signal,
      timeoutMs: Math.max(1000, timeoutMs),
    });
    if (response.finishReason !== 'stop') {
      deps.logger?.info(
        { runId: input.runId, turnId: input.turnId, finishReason: response.finishReason },
        'Compaction summary did not finish; skipped',
      );
      return { ok: false, reason: 'incomplete_summary' };
    }
    const summary = response.content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n')
      .trim();
    if (!summary) {
      deps.logger?.info(
        { runId: input.runId, turnId: input.turnId },
        'Compaction summary was empty; skipped',
      );
      return { ok: false, reason: 'empty_summary' };
    }
    if (summary.length >= plan.rawPrefixChars) {
      deps.logger?.info(
        {
          runId: input.runId,
          turnId: input.turnId,
          summaryChars: summary.length,
          rawPrefixChars: plan.rawPrefixChars,
        },
        'Compaction summary was not shorter than source prefix; degrading safely',
      );
      return { ok: false, reason: 'summary_not_shorter' };
    }
    return {
      ok: true,
      summary,
      plan,
      modelRef: `${input.config.model.providerId}/${input.config.model.modelId}`,
    };
  } catch (error) {
    deps.logger?.error(
      {
        code: error instanceof RuntimeError ? error.code : 'COMPACTION_SUMMARY_FAILED',
        runId: input.runId,
        turnId: input.turnId,
        message: error instanceof Error ? error.message : String(error),
      },
      'Auto-compaction summary call failed; degrading safely',
    );
    return { ok: false, reason: 'summary_call_failed' };
  }
}

export async function autoCompactSurface(
  deps: {
    readonly surface: SurfaceReader;
    readonly state: RuntimeStateReader;
    readonly journal: RuntimeJournal;
    readonly gateway: ModelGateway;
    readonly hash: Hash;
    readonly id: () => string;
    readonly logger?: LoggerPort;
  },
  input: {
    readonly route: AgentExecutionScope;
    readonly turnId: TurnId;
    readonly config: RunConfig;
    readonly contextWindow: number;
    readonly signal: AbortSignal;
    readonly options?: AutoCompactionOptions;
  },
): Promise<AutoCompactionOutcome> {
  const opts = resolveAutoCompactionOptions(input.options);
  if (!opts.enabled) return { compacted: false, reason: 'disabled' };
  const surface = await deps.surface.read(input.route.agentSessionId);
  const selected = selectSafeCompactionPrefix(surface, {
    contextWindow: input.contextWindow,
    minRecentSteps: opts.minRecentSteps,
    tailWindowRatio: opts.tailWindowRatio,
    minPrefixChars: opts.minPrefixChars,
  });
  if (!selected) return { compacted: false, reason: 'no_safe_prefix' };

  const generated = await generateCompactionSummary(deps, {
    runId: input.route.runId,
    turnId: input.turnId,
    config: input.config,
    units: selected.units,
    signal: input.signal,
    options: opts,
  });
  if (!generated.ok) return { compacted: false, reason: generated.reason };

  const prefix = generated.plan.items;
  const active = surface.items.filter((item) => item.active);
  const boundary = await compactionBoundary(deps.state, active, prefix);
  const compactionKey = `auto-compact:${input.route.agentSessionId}:${surface.lastStreamSeq}`;
  try {
    const { scope, compaction } = prepareCompaction(deps, {
      id: deps.id(),
      route: input.route,
      expectedSurfaceSeq: surface.lastStreamSeq,
      prefix,
      summary: generated.summary,
      summaryModelRef: generated.modelRef,
      boundary,
    });
    const receipt = await deps.journal.append(
      compactionKey,
      [deps.journal.event('surface.compacted', scope, { compaction })],
      undefined,
      {
        type: 'surface.auto_compact',
        agentSessionId: input.route.agentSessionId,
        expectedSurfaceSeq: surface.lastStreamSeq,
        replacedMessageIds: compaction.replacedMessageIds,
      },
    );
    const committed = committedCompaction(receipt);
    return {
      compacted: true,
      compactionId: committed.id,
      replacedCount: committed.replacedMessageIds.length,
      halvings: generated.plan.halvings,
      boundary: committed.boundary ?? 'turn',
    };
  } catch (error) {
    deps.logger?.error(
      {
        code: error instanceof RuntimeError ? error.code : 'COMPACTION_COMMIT_FAILED',
        runId: input.route.runId,
        turnId: input.turnId,
        message: error instanceof Error ? error.message : String(error),
      },
      'Auto-compaction commit failed; degrading safely',
    );
    return { compacted: false, reason: 'commit_failed' };
  }
}

export async function compactSurface(
  d: Pick<CommandDependencies, 'commit' | 'receipt' | 'hash' | 'id' | 'now' | 'epoch'> & {
    environment: ExecutionEnvironmentReader;
    surfaceReader: SurfaceReader;
    stateReader: RuntimeStateReader;
    gateway?: ModelGateway;
    logger?: LoggerPort;
  },
  commandId: CommandId,
  command: Extract<HostCommand, { type: 'surface.compact' }>,
): Promise<SurfaceCompactionReceipt> {
  const commandHash = d.hash(command);
  let receipt = await d.receipt(commandId, commandHash);
  if (!receipt) {
    const { route, config } = await d.environment.load(command.runId);
    const surface = await d.surfaceReader.read(route.agentSessionId);
    const active = surface.items.filter((item) => item.active);

    let prefix: readonly SurfaceItem[];
    let summaryText: string;
    let boundary: SurfaceCompaction['boundary'];
    let summaryModelRef: string | undefined;

    if (command.throughTurnId && command.summary) {
      const lastIndex = active.map((item) => item.message.turnId).lastIndexOf(command.throughTurnId);
      if (lastIndex < 0)
        throw new RuntimeError('INVALID_COMMAND', 'Turn is absent from the effective Surface');
      prefix = active.slice(0, lastIndex + 1);
      const { turnId } = prefix.at(-1)!.message;
      const { status } = await d.stateReader.turn(turnId);
      if (!['completed', 'failed', 'interrupted'].includes(status))
        throw new RuntimeError('RUN_BLOCKED', 'Compaction must cover ended Turns only');
      if (prefix.length === 1 && surface.items.some((item) => item.supersededBy === prefix[0]!.sourceEventId))
        throw new RuntimeError('INVALID_COMMAND', 'Prefix has already been compacted');
      summaryText = command.summary;
    } else {
      if (!d.gateway) {
        throw new RuntimeError(
          'INVALID_COMMAND',
          'Auto compaction requires a model gateway or explicit throughTurnId and summary',
        );
      }
      const { capabilities } = await d.gateway.describe(config.model);
      const selected = selectSafeCompactionPrefix(surface, {
        contextWindow: capabilities.contextWindow,
        minRecentSteps: command.throughTurnId ? 0 : DEFAULT_PRUNER_MIN_RECENT_STEPS,
        tailWindowRatio: command.throughTurnId ? 0 : DEFAULT_PRUNER_TAIL_WINDOW_RATIO,
        minPrefixChars: 64,
      });
      if (!selected) {
        throw new RuntimeError('INVALID_COMMAND', 'Nothing eligible to compact on the current Surface');
      }
      let targetUnits = selected.units;
      if (command.throughTurnId) {
        const lastUnitIdx = targetUnits.map((unit) => unit.turnId).lastIndexOf(command.throughTurnId);
        if (lastUnitIdx < 0) {
          throw new RuntimeError('INVALID_COMMAND', 'Turn is absent from the compactable Surface prefix');
        }
        targetUnits = targetUnits.slice(0, lastUnitIdx + 1);
      }
      const targetTurnId = targetUnits.at(-1)!.turnId;
      if (command.summary) {
        prefix = targetUnits.flatMap((unit) => unit.items);
        summaryText = command.summary;
      } else {
        const controller = new AbortController();
        const generated = await generateCompactionSummary(
          { gateway: d.gateway, hash: d.hash, id: d.id, ...(d.logger ? { logger: d.logger } : {}) },
          {
            runId: command.runId,
            turnId: targetTurnId,
            config,
            units: targetUnits,
            signal: controller.signal,
            ...(config.compaction ? { options: config.compaction } : {}),
          },
        );
        if (!generated.ok) {
          throw new RuntimeError('COMPACTION_FAILED', `Automatic compaction skipped: ${generated.reason}`);
        }
        prefix = generated.plan.items;
        summaryText = generated.summary;
        summaryModelRef = generated.modelRef;
      }
      if ((await compactionBoundary(d.stateReader, active, prefix)) === 'step_prefix') {
        boundary = 'step_prefix';
      }
    }

    const id = d.id() as EventId;
    const { scope, compaction } = prepareCompaction(d, {
      id,
      route,
      expectedSurfaceSeq: surface.lastStreamSeq,
      prefix,
      summary: summaryText,
      summaryModelRef,
      boundary,
    });
    receipt = await d.commit.commit({
      commandId,
      commandHash,
      correlationId: commandId,
      actor: { kind: 'user', id: 'local' },
      hostEpoch: d.epoch,
      expected: [{ stream: streamForScope(scope), lastSeq: surface.lastStreamSeq }],
      events: [
        {
          id,
          type: 'surface.compacted',
          eventVersion: 1,
          scope,
          occurredAt: d.now(),
          causationId: null,
          payload: { compaction },
        },
      ],
    });
  }
  const compaction = committedCompaction(receipt);
  return {
    runId: command.runId,
    compactionId: compaction.id,
    replacedCount: compaction.replacedMessageIds.length,
    cursor: receipt.lastPosition,
  };
}
