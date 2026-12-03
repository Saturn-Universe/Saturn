import type {
  Agent,
  AgentSession,
  Run,
  Session,
  SessionAgentBinding,
  SessionSurface,
  Turn,
  Workspace,
  EventType,
  ScopeFor,
  EventDataMap,
  EventIntent,
  CommitReceipt,
  TurnId,
  AgentExecutionScope,
  RunConfig,
  RunId,
  AgentSessionId,
  ToolDefinition,
  ToolHandler,
  EventId,
  EventPosition,
  RuntimeEvent,
  StreamRef,
  ExpectedStream,
  RunAgent,
  BackgroundHistoryMessage,
  HistoryMessage,
  ModelRequest,
  PersistedModelRequest,
  PersistedResponsesHistoryPlan,
  ResponsesHistoryPlan,
  BudgetUsage,
  RunState,
  ModelResponse,
} from './contracts.js';

export interface AdmissionState {
  streams: Readonly<Record<string, number>>;
  workspaces: Readonly<Record<string, Workspace>>;
  agents: Readonly<Record<string, Agent>>;
  sessions: Readonly<Record<string, Session>>;
  agentSessions: Readonly<Record<string, AgentSession>>;
  runs: Readonly<Record<string, Run>>;
  runStates: Readonly<Record<string, RunState>>;
  bindings: Readonly<Record<string, SessionAgentBinding>>;
  surfaces: Readonly<Record<string, SessionSurface>>;
  turns: Readonly<Record<string, Turn>>;
}

export interface AdmissionSnapshot {
  generation: number;
  state: AdmissionState;
}

export interface JournalRunCursor {
  readonly runId: RunId;
  readonly after?: EventPosition | undefined;
}

export interface ExpectedStepOrdinal {
  readonly turnId: TurnId;
  readonly ordinal: number;
}

export interface JournalAppendSnapshot {
  readonly expected: readonly ExpectedStream[];
  readonly tails: readonly { readonly runId: RunId; readonly events: readonly RuntimeEvent[] }[];
}

export interface JournalReader {
  nextStepOrdinal(turnId: TurnId): Promise<number>;
  readJournalAppendSnapshot(
    streams: readonly StreamRef[],
    runs: readonly JournalRunCursor[],
    step?: ExpectedStepOrdinal,
  ): Promise<JournalAppendSnapshot>;
  readForRuns(
    runIds: readonly RunId[],
    eventIds: readonly EventId[],
    after?: EventPosition,
  ): Promise<readonly RuntimeEvent[]>;
}

export interface RuntimeJournal {
  event<T extends EventType>(
    type: T,
    scope: ScopeFor<T>,
    payload: EventDataMap[T],
    causationId?: EventId | null,
  ): EventIntent;
  receipt(key: string, command: unknown): Promise<CommitReceipt | null>;
  append(
    key: string,
    events: readonly EventIntent[] | ((nextStepOrdinal: number) => readonly EventIntent[]),
    turnId?: TurnId,
    command?: unknown,
    actor?: import('./contracts.js').EventMetadata['actor'],
  ): Promise<CommitReceipt>;
}

export interface ExecutionEnvironment {
  readonly actor?: import('./contracts.js').MemberActor;
  readonly route: AgentExecutionScope;
  readonly config: RunConfig;
  readonly workingDirectory: string;
  readonly membership?: RunAgent;
}
export function configForDerivedAgent(
  config: RunConfig,
  role: 'worker' | 'search',
  id?: AgentSessionId,
): RunConfig {
  const views = config.pluginBindings?.derived;
  const view =
    views?.find((view) => view.role === role && view.agentSessionId === id) ??
    views?.find((view) => view.role === role && view.agentSessionId === undefined);
  if (!config.pluginBindings) return config;
  const { derived: _derived, ...primary } = config.pluginBindings;
  if (!view) return views ? { ...config, pluginBindings: primary } : config;
  const { toolSnapshot: _snapshot, ...base } = config;
  return {
    ...base,
    ...(view.toolSnapshot ? { toolSnapshot: view.toolSnapshot } : {}),
    pluginBindings: { ...primary, ...view.bindings },
  };
}
export interface ExecutionEnvironmentReader {
  load(runId: RunId, agentSessionId?: AgentSessionId): Promise<ExecutionEnvironment>;
}
export interface RuntimeClock {
  now(): string;
  delay(ms: number, signal: AbortSignal): Promise<void>;
}
export function defaultModelTotalTimeoutMs(baselineMs: number, effort?: string): number {
  const minimum = effort === 'max' ? 600_000 : effort === 'high' || effort === 'xhigh' ? 360_000 : 0;
  return Math.max(baselineMs, minimum);
}
export const maxModelReasoningSummaryLength = 32 * 1024;

export function modelReasoningSummary(response: ModelResponse, streamed?: string): string {
  const captured = response.continuation.providerMetadata.reasoningSummary;
  if (typeof captured === 'string' && captured.trim())
    return captured.slice(0, maxModelReasoningSummaryLength);
  const canonical = response.continuation.outputItems
    .flatMap((item) =>
      item.kind === 'reasoning'
        ? item.value.summary.flatMap((part) =>
            part.type === 'summary_text' && typeof part.text === 'string' ? [part.text] : [],
          )
        : [],
    )
    .join('\n');
  return (canonical.trim() ? canonical : (streamed ?? '')).slice(0, maxModelReasoningSummaryLength);
}
export function settledModelTokens(state: RunState): number {
  return state.chargedUsage.inputTokens + state.chargedUsage.outputTokens + (state.unknownUsageTokens ?? 0);
}

export function modelTokenBudget(state: RunState, max: number, nextReservation?: number): BudgetUsage {
  const used = settledModelTokens(state);
  const unknownUsageTokens = state.unknownUsageTokens ?? 0;
  const required = nextReservation === undefined ? undefined : used + nextReservation;
  const triggeredByUnknownUsage =
    required === undefined
      ? used >= max && used - unknownUsageTokens < max
      : required > max && required - unknownUsageTokens <= max;
  return {
    resource: 'tokens',
    used,
    max,
    ...(required === undefined ? {} : { required }),
    ...(unknownUsageTokens > 0 ? { unknownUsageTokens, triggeredByUnknownUsage } : {}),
  };
}
export interface ToolBinding {
  readonly definition: ToolDefinition;
  readonly handler: ToolHandler;
}
export type ToolAdapter = ToolHandler;
export type ExecutionKey = string;
export type Attempt = import('./contracts.js').ToolAttempt;
export type Reconcile = import('./contracts.js').ReconciliationDecision;
export type ApprovalPolicy = import('./contracts.js').ToolPermissionPolicy;
export type ToolExecutionResult = import('./contracts.js').ToolBatchResult;

export function modelConfiguration(input: {
  binding: import('./contracts.js').ProviderBinding;
  instructions: string;
  placement: import('./contracts.js').ResponsesCapabilities['instructionPlacement'];
  tools: readonly import('./contracts.js').ToolSpec[];
  output: import('./contracts.js').ModelRequest['output'];
  reasoning: import('./contracts.js').ResponsesRequestOptions['reasoning'];
}) {
  return {
    binding: input.binding,
    instructions: input.instructions,
    placement: input.placement,
    tools: input.tools,
    output: input.output,
    reasoning: input.reasoning ?? null,
  };
}

export function slimResponsesPlan(
  plan: ResponsesHistoryPlan,
  messages: readonly HistoryMessage[],
): PersistedResponsesHistoryPlan {
  const { fullInput: _fullInput, instructions: _instructions, ...rest } = plan;
  if (plan.decision.kind === 'append') return rest;
  const initialSystemPrompt = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');
  const initialBackground = messages.filter(
    (message): message is BackgroundHistoryMessage =>
      message.role === 'user' && 'sourceBackgroundId' in message,
  );
  return {
    ...rest,
    ...(initialSystemPrompt ? { initialSystemPrompt } : {}),
    ...(initialBackground.length ? { initialBackground } : {}),
  };
}

export function slimModelRequest(request: ModelRequest): PersistedModelRequest {
  const { messages, tools: _tools, responses, ...rest } = request;
  return {
    ...rest,
    responses: slimResponsesPlan(responses, messages),
  };
}
