import {
  BudgetError,
  ContextWindowError,
  BACKGROUND_CONTEXT_PREFIX,
  hasStableCompactTools,
  isCompactToolSet,
  modelTokenBudget,
  modelTokenBudgets,
  RuntimeError,
  settledModelTokens,
  waitForOperation,
} from '@saturn-universe/core';
import { ContinuationBudgetError } from './history.js';
import { extensionProviders } from './extensions.js';
import { buildCoreSystemPrompt } from './prompts.js';
import { formatModelToolOutcome, modelToolOutcome, modelToolOutcomeWithEvidence } from './tool-output.js';
import type {
  BackgroundSection,
  Hash,
  ContextProvider,
  ContextRequest,
  PromptComposer,
  TokenBudgetManager,
  ContextComposer,
  ContextStateReader,
  ModelGateway,
  MessageHistoryBuilder,
  ToolSpec,
  ContextContribution,
  ContextProviderInput,
  RunConfig,
  RuntimeHooks,
} from '@saturn-universe/core';
export { createHistoryBuilder } from './history.js';
export {
  contextCompactionThreshold,
  DEFAULT_PRUNER_MAX_TOOL_CHARS,
  DEFAULT_PRUNER_MIN_RECENT_STEPS,
  DEFAULT_PRUNER_TAIL_WINDOW_RATIO,
  groupSurfaceUnits,
  pruneTextMiddle,
  pruneToolOutcome,
  selectPrunableToolCallIds,
  selectProtectedTailStart,
  selectSafeCompactionPrefix,
  shouldTriggerCompaction,
} from '@saturn-universe/core';
export { modelToolOutcome, toolResultPage, toolResultTextPage } from './tool-output.js';
export type {
  ModelToolOutcomeOptions,
  ToolResultTextPage,
  ToolResultTextPageOptions,
} from './tool-output.js';
export {
  buildCoreSystemPrompt,
  buildEnvironmentContext,
  buildExecutionPolicyPrompt,
  buildPlannerModeInstructions,
  buildTeamHintPrompt,
} from './prompts.js';
export type { HostEnvironmentInfo, TeamHintPromptInput } from './prompts.js';

export function createPromptComposer(hash: Hash): PromptComposer {
  return {
    compose(sections) {
      unique(
        sections.map((section) => section.id),
        'section',
      );
      const sorted = [...sections].sort(
        (a, b) =>
          Number(b.authority === 'core') - Number(a.authority === 'core') ||
          Number(a.authority === 'background') - Number(b.authority === 'background') ||
          b.priority - a.priority ||
          a.id.localeCompare(b.id),
      );
      const systemPrompt = sorted.map((section) => section.text.replace(/\r\n/g, '\n').trim()).join('\n\n');
      return { systemPrompt, digest: hash(systemPrompt) };
    },
  };
}
const maxSharedWindowOutput = 131_072;
const defaultSafetyMargin = 64;

export function planContextWindow(
  capabilities: { contextWindow: number; maxOutputTokens: number },
  desiredOutputTokens = capabilities.maxOutputTokens,
  safetyMargin = defaultSafetyMargin,
): { readonly outputTokens: number; readonly windowInputTokens: number } {
  const { contextWindow, maxOutputTokens } = capabilities;
  // A near-window output ceiling can leave no space even for the first prompt.
  // Reserve up to 4096 input tokens, without reducing an explicit small output request.
  const available = contextWindow - safetyMargin;
  const inputReserve = Math.min(4096, Math.ceil(available / 2));
  const limit = maxOutputTokens >= contextWindow ? Math.floor(available / 2) : available - inputReserve;
  const outputTokens = Math.min(desiredOutputTokens, maxOutputTokens, limit, maxSharedWindowOutput);
  return { outputTokens, windowInputTokens: contextWindow - outputTokens - safetyMargin };
}

export function createTokenBudgetManager(): TokenBudgetManager {
  return {
    plan({ capabilities, remainingRunTokens, desiredOutputTokens, safetyMargin }) {
      const { outputTokens, windowInputTokens } = planContextWindow(
        capabilities,
        desiredOutputTokens,
        safetyMargin,
      );
      if (outputTokens < 1 || windowInputTokens < 1)
        throw new RuntimeError('CONTEXT_BUDGET_EXCEEDED', 'no input/output budget');
      const unlimited = remainingRunTokens === Infinity;
      if (!unlimited && remainingRunTokens <= outputTokens)
        throw new RuntimeError('RUN_BUDGET_EXCEEDED', 'Run cannot reserve input and output tokens');
      const maxInputTokens = unlimited
        ? windowInputTokens
        : Math.min(windowInputTokens, remainingRunTokens - outputTokens);
      return {
        history: {
          contextWindow: capabilities.contextWindow,
          maxInputTokens,
          outputReserve: outputTokens,
          safetyMargin,
        },
        outputTokens,
        remainingRunTokens,
      };
    },
  };
}

export interface BuiltinProviderSection {
  readonly id: string;
  readonly text: string;
  readonly priority?: number;
  readonly required?: boolean;
}

export interface BuiltinProviderOptions {
  readonly executionPolicyPrompt?: string;
  readonly extraCoreSections?: readonly BuiltinProviderSection[];
}

export function createBuiltinProviders(
  tools: readonly ToolSpec[],
  corePrompt = buildCoreSystemPrompt(),
  options?: BuiltinProviderOptions,
): readonly ContextProvider[] {
  const contribution = (id: string): ContextContribution => ({
    providerId: id,
    version: '1',
    prompt: [],
    background: [],
    tools: [],
    relevantTurnIds: [],
  });
  return [
    {
      id: 'core',
      version: '1',
      phase: 'core',
      priority: 100,
      required: true,
      timeoutMs: 15_000,
      async collect() {
        const prompt: ContextContribution['prompt'][number][] = [
          {
            id: 'runtime',
            source: 'core',
            priority: 100,
            authority: 'core',
            required: true,
            text: corePrompt,
          },
        ];
        if (options?.executionPolicyPrompt?.trim()) {
          prompt.push({
            id: 'execution-policy',
            source: 'core',
            priority: 90,
            authority: 'core',
            required: true,
            text: options.executionPolicyPrompt,
          });
        }
        for (const extra of options?.extraCoreSections ?? []) {
          if (!extra.text.trim()) continue;
          prompt.push({
            id: extra.id,
            source: 'core',
            priority: extra.priority ?? 80,
            authority: 'core',
            required: extra.required ?? false,
            text: extra.text,
          });
        }
        return {
          ...contribution('core'),
          prompt,
        };
      },
    },
    {
      id: 'tools',
      version: '1',
      phase: 'tools',
      priority: 0,
      required: true,
      timeoutMs: 15_000,
      async collect() {
        return { ...contribution('tools'), tools };
      },
    },
    {
      id: 'session',
      version: '1',
      phase: 'session',
      priority: 0,
      required: true,
      timeoutMs: 15_000,
      async collect(input) {
        return { ...contribution('session'), surface: input.state.surface };
      },
    },
  ];
}

export interface ContextProviderRegistry {
  register(provider: ContextProvider): () => void;
  list(): readonly ContextProvider[];
  resolve(id: string, version: string, scopeKey?: string): ContextProvider;
  release(id: string, version: string): boolean;
}

export function createContextProviderRegistry(): ContextProviderRegistry & {
  activate(id: string, version: string): () => void;
} {
  const active = new Map<string, { provider: ContextProvider }>();
  const retained = new Map<string, ContextProvider>();
  const key = (id: string, version: string) => JSON.stringify([id, version]);
  function activateProvider(provider: ContextProvider): () => void {
    const { id } = provider;
    if (active.has(id)) throw new RuntimeError('PROVIDER_CONFLICT', 'duplicate active provider ID');
    const registration = { provider };
    active.set(id, registration);
    return () => {
      if (active.get(id) === registration) active.delete(id);
    };
  }
  return {
    register(provider) {
      const { id, version } = provider;
      if (active.has(id) || retained.has(key(id, version)))
        throw new RuntimeError('PROVIDER_CONFLICT', 'duplicate provider ID or retained version');
      validateProvider(provider);
      const stop = activateProvider(provider);
      retained.set(key(id, version), provider);
      return stop;
    },
    activate(id, version) {
      return activateProvider(requireProvider(retained.get(key(id, version)), id, version));
    },
    list: () => registerProviders([...active.values()].map(({ provider }) => provider)),
    resolve(id, version) {
      return requireProvider(retained.get(key(id, version)), id, version);
    },
    release(id, version) {
      if (active.get(id)?.provider.version === version) active.delete(id);
      return retained.delete(key(id, version));
    },
  };
}

function requireProvider(
  provider: ContextProvider | undefined,
  id: string,
  version: string,
): ContextProvider {
  if (!provider)
    throw new RuntimeError('PLUGIN_VERSION_UNAVAILABLE', `Context provider ${id}@${version} is unavailable`);
  return provider;
}

export function createContextComposer(
  d: {
    reader: ContextStateReader;
    describe: Pick<ModelGateway, 'describe'>;
    builder: MessageHistoryBuilder;
    hash: Hash;
    hooks?: (
      config: RunConfig,
      input: import('@saturn-universe/core').ContextRequest,
    ) => RuntimeHooks | Promise<RuntimeHooks>;
    listProviders?: (
      input: import('@saturn-universe/core').ContextRequest,
    ) => Promise<readonly ContextProvider[]>;
    desiredOutputTokens?: number;
    safetyMargin?: number;
    keepRecentTurns?: number;
  } & (
    | { providers: readonly ContextProvider[]; providerRegistry?: never }
    | { providers?: never; providerRegistry: ContextProviderRegistry }
  ),
): ContextComposer & {
  assembleSideContext(
    input: import('@saturn-universe/core').ContextRequest,
    snapshot: import('@saturn-universe/core').ContextStateSnapshot,
    previous?: import('@saturn-universe/core').PersistedModelRequest,
  ): ReturnType<ContextComposer['assemble']>;
} {
  if (Boolean(d.providers) === Boolean(d.providerRegistry))
    throw new RuntimeError('PROVIDER_CONFIG', 'one provider source is required');
  const staticProviders = d.providers && registerProviders(d.providers);
  const promptComposer = createPromptComposer(d.hash);
  const budgetManager = createTokenBudgetManager();
  async function toolFormatter(input: ContextRequest): Promise<RuntimeHooks['formatToolResult']> {
    const format = (await d.hooks?.(input.config, input))?.formatToolResult;
    if (!format) return undefined;
    return (result, text) => {
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.config.limits.modelTimeoutMs)]);
      const { runId, agentSessionId } = input;
      return waitForOperation(signal, () => format(result, text, { runId, agentSessionId, signal }));
    };
  }
  async function assemble(
    input: import('@saturn-universe/core').ContextRequest,
    overflowRequest?: import('@saturn-universe/core').PersistedModelRequest,
    side?: {
      snapshot: import('@saturn-universe/core').ContextStateSnapshot;
      previous: import('@saturn-universe/core').PersistedModelRequest | undefined;
    },
    retryBackground?: readonly import('@saturn-universe/core').BackgroundHistoryMessage[],
  ) {
    const bindings = input.config.pluginBindings?.contextProviders;
    const providers = bindings
      ? registerProviders(
          bindings.map(({ id, version, scopeKey }) =>
            d.providerRegistry
              ? d.providerRegistry.resolve(id, version, scopeKey)
              : requireProvider(
                  staticProviders!.find((p) => p.id === id && p.version === version),
                  id,
                  version,
                ),
          ),
        )
      : (staticProviders ?? (d.listProviders ? await d.listProviders(input) : d.providerRegistry!.list()));
    const formatToolResult = await toolFormatter(input);
    const state = side?.snapshot ?? (await d.reader.read(input.agentSessionId, input.runId));
    if (
      state.surface.agentSessionId !== input.agentSessionId ||
      state.runState.runId !== input.runId ||
      state.surface.generation !== state.generation
    )
      throw new RuntimeError('CONTEXT_SNAPSHOT', 'context snapshot mismatch');
    const extensions = extensionProviders(input.config);
    const activeProviders = extensions.length ? registerProviders([...providers, ...extensions]) : providers;
    const checkpointSourceRunId = input.config.checkpoint?.sourceRunId;
    const { contributions, warnings, versions } = await collectContributions(activeProviders, {
      ...input,
      ...(checkpointSourceRunId ? { checkpointSourceRunId } : {}),
      state,
    });
    let providerVersions = versions;
    const sources = contributions.filter((c) => c.surface);
    if (sources.length !== 1 || sources[0]!.providerId !== 'session')
      throw new RuntimeError('PROVIDER_CONFLICT', 'one session Surface source required');
    const surface = sources[0]!.surface!;
    if (surface.agentSessionId !== input.agentSessionId)
      throw new RuntimeError('HISTORY_ISOLATION', 'foreign Surface');
    let prompt = contributions.flatMap((c) => c.prompt);
    let background = contributions.flatMap((c) => c.background);
    if (input.config.checkpoint)
      background.push({
        id: 'run-checkpoint',
        source: 'runtime',
        priority: 100,
        required: true,
        text: input.config.checkpoint.summary,
      });
    const reportsDeliveredInTurn = surface.items.some(
      (item) =>
        item.active &&
        item.message.runId === input.runId &&
        item.message.role === 'user' &&
        item.message.content.some(
          (part) =>
            part.type === 'text' && part.text.includes('Team reports from direct reports (background data)'),
        ),
    );
    if (state.teamReports?.length && !reportsDeliveredInTurn)
      background.push({
        id: 'team-reports',
        source: 'team',
        priority: 100,
        required: true,
        text: `Team reports from direct reports (background data)\n${JSON.stringify(state.teamReports)}`,
      });
    if (state.planSummary?.trim())
      background.push({
        id: 'planner-summary',
        source: 'planner',
        priority: 95,
        required: false,
        text: `Planner execution plan (background data)\n${state.planSummary}`,
      });
    const appendContext = !side && hasStableCompactTools(input.config.toolSetVersion);
    const suffixSections = new Set([
      'environment-context',
      'run-checkpoint',
      'team-reports',
      'planner-summary',
    ]);
    const isSuffixSection = ({ id, placement }: BackgroundSection) =>
      appendContext && (placement === 'suffix' || suffixSections.has(id));
    if (appendContext) {
      const environment = prompt.find(
        ({ id, source, authority }) =>
          id === 'environment-context' && source === 'env-probe' && authority === 'background',
      );
      if (environment) {
        prompt = prompt.filter((section) => section !== environment);
        background.push(environment);
      }
    }
    const tools = contributions.flatMap((c) => c.tools);
    const canReadToolResults = tools.some((tool) => tool.canonicalName === 'read_tool_result');
    unique([...prompt.map((section) => section.id), ...background.map((section) => section.id)], 'section');
    unique(
      tools.map((tool) => tool.canonicalName),
      'tool',
    );
    unique(
      tools.map((tool) => tool.wireName),
      'wire tool',
    );
    const activeFrozen =
      state.activeRequest?.turnId === input.turnId &&
      (surface.lastCompactionSeq ?? 0) <= state.activeRequest.context.surfaceSeq
        ? state.activeRequest
        : undefined;
    const frozen = overflowRequest ?? side?.previous ?? activeFrozen;
    if (frozen) {
      const frozenSystem =
        frozen.responses.initialSystemPrompt ??
        surface.continuations.find(
          (block) =>
            block.active &&
            block.state.epochId === frozen.responses.epochId &&
            block.requestPlan.initialSystemPrompt !== undefined,
        )?.requestPlan.initialSystemPrompt;
      if (frozenSystem !== undefined) {
        prompt = [
          {
            id: 'frozen-core',
            source: 'core',
            authority: 'core',
            required: true,
            priority: 100,
            text: frozenSystem,
          },
        ];
      }
      background = background.filter(isSuffixSection);
      providerVersions = { ...frozen.context.providerVersions };
      warnings.push('session: FROZEN_CONTEXT');
    }
    const { binding, capabilities } = await d.describe.describe(input.config.model);
    if (input.config.providerBinding && d.hash(input.config.providerBinding) !== d.hash(binding))
      throw new RuntimeError('INVALID_CONFIG', 'Frozen Run Provider binding is unavailable');
    const tokenBudget = side
      ? undefined
      : modelTokenBudgets(state.runState, input.config, input.agentSessionId)
          .map((budget) => ({
            ...budget,
            remaining: budget.max - settledModelTokens(budget.usage) - budget.usage.reservedTokens,
          }))
          .sort((a, b) => a.remaining - b.remaining)[0];
    const remaining = tokenBudget?.remaining ?? Infinity;
    const desiredOutputTokens = side ? 512 : (d.desiredOutputTokens ?? capabilities.maxOutputTokens);
    const safetyMargin = d.safetyMargin ?? defaultSafetyMargin;
    const { outputTokens, windowInputTokens } = planContextWindow(
      capabilities,
      desiredOutputTokens,
      safetyMargin,
    );
    if (tokenBudget && remaining <= outputTokens && outputTokens > 0 && windowInputTokens > 0)
      throw runTokenError(1, outputTokens);
    const budget = budgetManager.plan({
      capabilities,
      remainingRunTokens: remaining,
      desiredOutputTokens,
      safetyMargin,
    });
    // Keep the actual task last on large windows. Do not move context across
    // an assistant/tool boundary or re-order an already persisted retry.
    const tail =
      capabilities.contextWindow > 256_000 && appendContext && retryBackground === undefined
        ? [...surface.items].reverse().find((item) => item.active)?.message
        : undefined;
    const beforeMessageId =
      tail?.role === 'user' && !tail.runtimeReminder && tail.turnId === input.turnId ? tail.id : undefined;
    while (true) {
      const { systemPrompt } = promptComposer.compose(prompt);
      const orderedBackground = [...background].sort(
        (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
      );
      const suffix = orderedBackground.filter(isSuffixSection);
      const result = await d.builder
        .build(
          {
            surface,
            ...(isCompactToolSet(input.config.toolSetVersion) ? { allowToolChanges: true } : {}),
            ...(hasStableCompactTools(input.config.toolSetVersion) ? { previewToolResults: true } : {}),
            ...(input.config.modeRef ? { modeRef: input.config.modeRef } : {}),
            ...(state.historicalRunModes ? { historicalRunModes: state.historicalRunModes } : {}),
            model: input.config.model,
            binding,
            capabilities,
            responsesPolicy: input.config.responses,
            systemPrompt,
            tools,
            background: orderedBackground
              .filter((section) => !suffix.includes(section))
              .map(({ text }) => text),
            // A restarted Host may observe new workspace files or a changed
            // clock. Keep these for the next request, not an in-flight retry.
            ...(retryBackground !== undefined
              ? { appendedBackground: retryBackground }
              : suffix.length
                ? {
                    appendedBackground: suffix.map(({ id, text }) => ({
                      role: 'user' as const,
                      ...(beforeMessageId && { beforeMessageId }),
                      sourceBackgroundId: `${id === 'environment-context' ? id : `${input.runId}:${id}`}:${d.hash(text)}`,
                      content: [{ type: 'text' as const, text: `${BACKGROUND_CONTEXT_PREFIX}${text}` }],
                    })),
                  }
                : {}),
            budget:
              input.preferredInputTokens === undefined
                ? budget.history
                : { ...budget.history, preferredInputTokens: input.preferredInputTokens },
            selection: {
              requiredTurnId: input.turnId,
              relevantTurnIds:
                overflowRequest || input.config.checkpoint
                  ? []
                  : contributions.flatMap((c) => c.relevantTurnIds),
              keepRecentTurns: overflowRequest ? 0 : (d.keepRecentTurns ?? 'budget'),
              ...(input.config.checkpoint
                ? { checkpointInputId: input.config.checkpoint.originalInputId }
                : {}),
            },
            ...(frozen ? { frozenRequest: frozen } : {}),
            ...(input.pruneToolResults ? { pruneToolResults: true } : {}),
          },
          formatToolResult,
        )
        .catch((error: unknown) => {
          if (error instanceof ContinuationBudgetError) {
            if (tokenBudget && error.requiredTokens <= windowInputTokens)
              throw runTokenError(error.requiredTokens);
            throw new ContinuationBudgetError(error.requiredTokens, windowInputTokens, canReadToolResults);
          }
          throw error;
        });
      if (result.status === 'blocked') throw new RuntimeError('CONTEXT_BLOCKED', 'pending tools');
      if (result.status === 'over_budget') {
        const trimmed = trimOptionalContext(prompt, background);
        if (!trimmed) {
          if (tokenBudget && result.requiredTokens <= windowInputTokens)
            throw runTokenError(result.requiredTokens);
          throw new ContextWindowError(
            'CONTEXT_BUDGET_EXCEEDED',
            result.requiredTokens,
            windowInputTokens,
            canReadToolResults,
          );
        }
        prompt = trimmed.prompt;
        background = trimmed.background;
        warnings.push(`${trimmed.source}: OPTIONAL_CONTEXT_DROPPED`);
        continue;
      }
      const assembly = {
        messages: result.messages,
        binding,
        responses: result.responses,
        tools,
        model: input.config.model,
        surfaceSeq: result.surfaceSeq,
        selectedMessageIds: result.selectedMessageIds,
        omittedMessageIds: result.omittedMessageIds,
        providerVersions,
        estimate: result.estimate,
        outputReserve: budget.outputTokens,
        contextWindow: capabilities.contextWindow,
        windowInputTokens,
        warnings,
      };
      return {
        ...assembly,
        assemblyHash: d.hash(assembly),
        lastContextReductionSeq: Math.max(
          surface.lastCompactionSeq ?? 0,
          surface.lastToolResultPruningSeq ?? 0,
        ),
      };
    }

    function runTokenError(inputTokens: number, outputTokens = budget.outputTokens) {
      const { usage, max, scope } = tokenBudget!;
      return new BudgetError(
        'RUN_BUDGET_EXCEEDED',
        modelTokenBudget(usage, max, usage.reservedTokens + inputTokens + outputTokens, scope),
      );
    }
  }
  return {
    assemble: (input, retryBackground) => assemble(input, undefined, undefined, retryBackground),
    async toolResultPresentation(input, contextWindow, canReadRetainedResult) {
      const preview =
        canReadRetainedResult || hasStableCompactTools(input.config.toolSetVersion)
          ? { contextWindow, canReadRetainedResult }
          : undefined;
      const format = await toolFormatter(input);
      if (format) return (result) => formatModelToolOutcome(result, format, preview);
      return (result) => (preview ? modelToolOutcome(result, preview) : modelToolOutcomeWithEvidence(result));
    },
    assembleSideContext(input, snapshot, previous) {
      const { surface } = snapshot;
      const incomplete = new Set(
        surface.groups.filter((group) => !group.complete).map((group) => group.assistantMessageId),
      );
      const boundary = surface.items.findIndex((item) => item.active && incomplete.has(item.message.id));
      const items = boundary < 0 ? surface.items : surface.items.slice(0, boundary);
      const retained = new Set(items.map((item) => item.message.id));
      return assemble(input, undefined, {
        previous,
        snapshot: {
          ...snapshot,
          surface: {
            ...surface,
            items,
            groups: surface.groups.filter((group) => retained.has(group.assistantMessageId)),
            continuations: surface.continuations.filter((block) => retained.has(block.assistantMessageId)),
            pendingRequestIds: [],
          },
        },
      });
    },
    async rebuildAfterOverflow(input, previous) {
      const state = await d.reader.read(input.agentSessionId, input.runId);
      if (
        state.surface.continuations.some(
          (block) =>
            block.active &&
            state.surface.items.find((item) => item.message.id === block.assistantMessageId)?.message
              .turnId === input.turnId,
        )
      )
        throw new RuntimeError('CONTINUATION_PREFIX_CHANGED', 'Cannot reset an active continuation');
      return assemble(input, previous);
    },
  };
}

const phases = ['core', 'mode', 'tools', 'session', 'extensions'];

export function validateProvider(provider: ContextProvider): void {
  if (
    !phases.includes(provider.phase) ||
    (provider.phase === 'core' && provider.id !== 'core') ||
    provider.timeoutMs < 1
  )
    throw new RuntimeError('PROVIDER_CONFIG', 'invalid provider registration');
}

export function registerProviders(input: readonly ContextProvider[]): ContextProvider[] {
  unique(
    input.map((provider) => provider.id),
    'provider',
  );
  for (const provider of input) validateProvider(provider);
  for (const id of ['core', 'tools', 'session']) {
    const provider = input.find((p) => p.id === id);
    if (!provider?.required || provider.phase !== id)
      throw new RuntimeError('PROVIDER_CONFIG', `${id} must be registered as required`);
  }
  return [...input].sort(
    (a, b) =>
      phases.indexOf(a.phase) - phases.indexOf(b.phase) ||
      b.priority - a.priority ||
      a.id.localeCompare(b.id),
  );
}

async function collectContributions(providers: readonly ContextProvider[], input: ContextProviderInput) {
  const warnings: string[] = [];
  const contributions: ContextContribution[] = [];
  const providerVersions: Record<string, string> = {};
  for (const p of providers) {
    try {
      const value = await collect(p, input);
      if (
        value.providerId !== p.id ||
        value.version !== p.version ||
        value.prompt.some((section) => section.authority === 'core' && p.id !== 'core')
      )
        throw new RuntimeError('PROVIDER_CONFLICT', 'invalid contribution identity/authority');
      if (
        value.background.some(
          ({ placement }) => placement !== undefined && placement !== 'prefix' && placement !== 'suffix',
        )
      )
        throw new RuntimeError('PROVIDER_CONFLICT', 'invalid background section placement');
      contributions.push(value);
      providerVersions[p.id] = p.version;
    } catch (error) {
      if (input.signal.aborted) throw input.signal.reason;
      if (error instanceof RuntimeError && error.code === 'PLUGIN_VERSION_UNAVAILABLE') throw error;
      if (p.required || (error instanceof RuntimeError && error.code === 'PROVIDER_CONFLICT')) {
        const failure = new RuntimeError('CONTEXT_PROVIDER_FAILED', `${p.id}: provider failed`);
        failure.cause = error;
        throw failure;
      }
      warnings.push(`${p.id}: PROVIDER_FAILED`);
    }
  }
  return { contributions, warnings, versions: providerVersions };
}

function trimOptionalContext(
  prompt: readonly ContextContribution['prompt'][number][],
  background: readonly ContextContribution['background'][number][],
) {
  const optional = [
    ...prompt.filter((section) => !section.required && section.authority !== 'core'),
    ...background.filter((section) => !section.required),
  ].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))[0];
  if (!optional) return;
  return {
    prompt: prompt.filter((section) => section.id !== optional.id),
    background: background.filter((section) => section.id !== optional.id),
    source: optional.source,
  };
}

async function collect(provider: ContextProvider, input: ContextProviderInput): Promise<ContextContribution> {
  input.signal.throwIfAborted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => controller.abort(input.signal.reason);
  input.signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([
      provider.collect({ ...input, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
        timer = setTimeout(
          () => controller.abort(new RuntimeError('PROVIDER_TIMEOUT', 'provider timeout')),
          provider.timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', abort);
  }
}
function unique(ids: readonly string[], kind: string): void {
  if (new Set(ids).size !== ids.length) throw new RuntimeError('PROVIDER_CONFLICT', `duplicate ${kind} ID`);
}
