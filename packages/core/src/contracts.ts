import type { AgentContextMetrics, AgentContextMetricsUpdate } from './telemetry.js';

// Shared runtime contracts and event types.
export type Id<K extends string> = string & { readonly __kind: K };
export type WorkspaceId = Id<'workspace'>;
export type SessionId = Id<'session'>;
export type RunId = Id<'run'>;
export type AgentId = Id<'agent'>;
export type AgentSessionId = Id<'agent-session'>;
export type TurnId = Id<'turn'>;
export type StepId = Id<'step'>;
export type MessageId = Id<'message'>;
export type ToolCallId = Id<'tool-call'>;
export type AttemptId = Id<'attempt'>;
export type RequestId = Id<'model-request'>;
export type ApprovalId = Id<'approval'>;
export type EventId = Id<'event'>;
export type CommandId = Id<'command'>;
export type ISODateTime = string;
export type EventPosition = Id<'event-position'>; // 规范十进制字符串，范围0..9223372036854775807
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonSchema = Readonly<Record<string, JsonValue>>;
export interface EventPositionCodec {
  parse(decimal: string): EventPosition;
  fromDatabase(value: bigint): EventPosition;
  toDatabase(value: EventPosition): bigint;
}

export interface Workspace {
  readonly id: WorkspaceId;
  readonly rootUri: string;
  readonly status: 'open' | 'archived';
  readonly createdAt: ISODateTime;
}
export interface Session {
  readonly id: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly title: string;
  readonly status: 'open' | 'archived';
  readonly createdAt: ISODateTime;
  readonly modeRef?: string;
}
export type AgentSessionScope = 'run' | 'session' | 'project';
export type AgentSessionOwner =
  | { readonly scope: 'run'; readonly sessionId: SessionId; readonly runId: RunId }
  | { readonly scope: 'session'; readonly sessionId: SessionId }
  | { readonly scope: 'project' };
export interface Agent {
  readonly id: AgentId;
  readonly workspaceId: WorkspaceId;
  readonly role: 'main' | 'worker' | 'specialist';
  readonly defaultScope: AgentSessionScope;
  readonly modeRef: string; // 指向版本化配置；不是可执行插件对象
  readonly createdAt: ISODateTime;
}
export interface AgentSession {
  readonly id: AgentSessionId;
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId;
  readonly owner: AgentSessionOwner;
  readonly status: 'open' | 'archived';
  readonly createdAt: ISODateTime;
}
export interface SessionAgentBinding {
  readonly sessionId: SessionId;
  readonly agentId: AgentId;
  readonly agentSessionId: AgentSessionId;
  readonly role: 'main' | 'participant';
}
export interface RunAgent {
  readonly runId: RunId;
  readonly agentSessionId: AgentSessionId;
  readonly agentId: AgentId;
  readonly role: 'main' | 'worker';
  readonly teamMemberId?: string;
  readonly searchBranchId?: string;
  readonly branchWorkingDirectoryUri?: string;
  readonly config: RunConfig;
}
export const nonTerminalRunStatuses = Object.freeze(['created', 'running', 'paused', 'cancelling'] as const);
export const terminalRunStatuses = Object.freeze(['completed', 'failed', 'cancelled'] as const);
export type TerminalRunStatus = (typeof terminalRunStatuses)[number];
export type RunStatus = (typeof nonTerminalRunStatuses)[number] | TerminalRunStatus;

export function isTerminalRunStatus(value: unknown): value is TerminalRunStatus {
  return terminalRunStatuses.some((status) => status === value);
}
export interface Run {
  readonly id: RunId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly inputMessageId: MessageId;
  readonly workingDirectoryUri: string;
  readonly status: RunStatus;
  readonly createdAt: ISODateTime;
}
export type ModePromptSectionMode = 'append' | 'replace';

export interface ModePromptOverride {
  readonly mode: ModePromptSectionMode;
  readonly text: string;
}

export interface ModeRolePromptSection {
  readonly id?: string;
  readonly text: string;
  readonly priority?: number;
  readonly required?: boolean;
  readonly mode?: ModePromptSectionMode;
}

export interface ModePromptsConfig {
  readonly core?: ModePromptOverride;
  readonly executionPolicy?: ModePromptOverride;
  readonly instructions?: string;
  readonly roles?: Readonly<{
    readonly main?: readonly ModeRolePromptSection[];
    readonly planner?: readonly ModeRolePromptSection[];
    readonly worker?: readonly ModeRolePromptSection[];
  }>;
}

export interface ModeToolFilter {
  readonly allowedTools?: readonly string[];
  readonly deniedTools?: readonly string[];
}

export interface ModeToolsConfig extends ModeToolFilter {
  readonly workspaceTools?: boolean;
  readonly processManager?: boolean;
  readonly builtinAgentTools?: boolean;
  readonly editStrategy?: 'file' | 'patch';
  readonly roles?: Readonly<Partial<Record<'main' | 'worker', ModeToolFilter>>>;
  readonly permissionMode?: PermissionMode;
}

export interface ModeReasoningConfig {
  readonly mainEffort?: string;
  readonly workerEffort?: string;
}

export interface ModePluginToolsGrant {
  readonly allowedTools: readonly string[];
  readonly readOnlyTools?: readonly string[];
  readonly autoApproveTools?: readonly string[];
}

export interface ModePluginBinding {
  readonly id: string;
  readonly entry?: string;
  readonly enabled?: boolean;
  readonly config?: Readonly<Record<string, JsonValue>>;
  readonly tools?: ModePluginToolsGrant;
}

export type SandboxBackendKind = 'host' | 'native' | 'auto' | 'docker' | 'gvisor' | 'sysbox';
export type SandboxScopeKind = 'none' | 'per_run_and_worker';
export type SandboxNetworkMode = 'none' | 'internal' | 'proxy' | 'strict_proxy' | 'bridge';
export type SandboxFallbackPolicy = 'fail_closed' | 'allow_host_fallback';
export type SandboxRetentionMode = 'always' | 'on_success' | 'ttl';
export type WorkerSandboxProfile = 'default' | 'readonly' | 'build';

export interface SandboxReadonlyMount {
  readonly hostPath: string;
  readonly containerPath: string;
}

export interface SandboxLaunchConfig {
  readonly proxyUrl?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly readonlyMounts?: readonly SandboxReadonlyMount[];
  readonly extraHosts?: Readonly<Record<string, string>>;
}

export interface SandboxResourceLimits {
  /** Index of the GPU exposed to the main Docker sandbox. */
  readonly gpuDevice?: number;
  readonly cpus?: number;
  readonly memoryMb?: number;
  readonly pidsLimit?: number;
  readonly diskSoftLimitMb?: number;
}

export interface SandboxRetentionPolicy {
  readonly mode: SandboxRetentionMode;
  readonly ttlHours?: number;
}

export interface SandboxConfig extends SandboxLaunchConfig {
  readonly backend: SandboxBackendKind;
  readonly scope: SandboxScopeKind;
  readonly image?: string;
  readonly network?: SandboxNetworkMode;
  readonly networkName?: string;
  readonly strictProxy?: {
    readonly image?: string;
    readonly allowedDestinations: readonly string[];
  };
  readonly capAdd?: readonly string[];
  readonly kvm?: boolean;
  readonly tmpfsSizeMb?: number;
  readonly resources?: SandboxResourceLimits;
  readonly retention?: SandboxRetentionPolicy;
  readonly snapshotExclude?: readonly string[];
  readonly outputs?: readonly string[];
  readonly fallbackPolicy?: SandboxFallbackPolicy;
  readonly allowTargetServices?: boolean;
  readonly workerAllowTargetServices?: boolean;
  readonly maxTargetsPerRun?: number;
  readonly maxConcurrentContainers?: number;
  readonly allowedTargetCapabilities?: readonly string[];
}

export interface HostSandboxStatus {
  readonly backend: SandboxBackendKind;
  readonly scope: SandboxScopeKind;
  readonly state: 'disabled' | 'ready' | 'fallback_host' | 'unavailable';
  readonly image?: string;
  readonly activeContainers: number;
  readonly fallbackActive: boolean;
  readonly reason?: string;
}

export interface ModeTeamConfig {
  readonly maxDepth?: number;
  readonly asyncCoordinator?: boolean;
  readonly asyncWorkers?: boolean;
  readonly coordinatorPollIntervalMs?: number;
  readonly workerSoftCheckpointMs?: number;
  readonly maxActiveDepth1?: number;
  readonly defaultConcurrency?: number;
  readonly maxConcurrency?: number;
  readonly defaultPreset?: string;
}

export type ModeLimitsConfig = Partial<RuntimeLimits>;

export type WorkerLimits = {
  readonly maxTotalTokens?: number;
  readonly maxTurns?: number;
};

export interface WorkerExecutionConfig {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly limits?: WorkerLimits;
}

export type ModeWebWorkspace = {
  readonly version: 1;
  readonly views: readonly {
    readonly id: string;
    readonly label: string;
    readonly component: 'conversation' | 'activity' | 'overview';
  }[];
  readonly settings?: {
    readonly defaultView?: string;
    readonly compact?: boolean;
  };
};

export interface ModeDefinition {
  readonly webWorkspace?: ModeWebWorkspace;
  readonly remoteWrite?: boolean;
  readonly diffSidebar?: boolean;
  readonly ref: string;
  readonly displayName: string;
  readonly description: string;
  readonly builtin?: boolean;
  readonly prompts?: ModePromptsConfig;
  readonly tools?: ModeToolsConfig;
  readonly reasoning?: ModeReasoningConfig;
  readonly plugins?: readonly ModePluginBinding[];
  readonly sandbox?: SandboxConfig;
  readonly team?: ModeTeamConfig;
  readonly limits?: ModeLimitsConfig;
  readonly worker?: WorkerExecutionConfig;
  readonly retry?: Partial<RetryPolicy>;
  readonly compaction?: AutoCompactionOptions;
}

export interface ModeSummary {
  readonly webWorkspace?: ModeWebWorkspace;
  readonly remoteWrite?: boolean;
  readonly diffSidebar?: boolean;
  readonly ref: string;
  readonly displayName: string;
  readonly description: string;
}

export interface RunConfig {
  /** Frozen by the Host. Absence retains the original continuation policy on replay. */
  readonly executionPolicy?: 'standard';
  readonly remoteInitiated?: true;
  readonly nonInteractive?: true;
  readonly modeRef: string;
  readonly team?: TeamConfig;
  readonly teamMaxDepth?: number;
  readonly agentDepth?: number;
  readonly teamAsyncCoordinator?: boolean;
  readonly teamAsyncWorkers?: boolean;
  readonly coordinatorPollIntervalMs?: number;
  readonly workerSoftCheckpointMs?: number;
  readonly workerSoftCheckpointOnce?: true;
  readonly teamMaxActiveDepth1?: number;
  readonly teamDefaultConcurrency?: number;
  readonly teamMaxConcurrency?: number;
  readonly teamHint?: TeamHintConfig;
  readonly planner?: PlannerConfig;
  readonly contextExtensions?: {
    readonly mode?: ModeToolFilter & {
      readonly ref: string;
      readonly instructions: string;
      readonly toolRoles?: ModeToolsConfig['roles'];
      readonly editStrategy?: ModeToolsConfig['editStrategy'];
    };
    readonly skills: readonly FrozenSkill[];
  };
  readonly model: ModelRef;
  readonly providerBinding?: ProviderBinding;
  readonly workerLimits?: WorkerLimits;
  readonly toolSnapshot?: ToolSnapshot;
  readonly pluginBindings?: RunPluginBindings;
  readonly policyVersion: string;
  readonly toolSetVersion: string;
  readonly streamText?: boolean;
  readonly workerReasoningEffort?: string;
  readonly reasoningResolution?: {
    readonly role: 'main' | 'worker';
    readonly source: 'explicit' | 'mode' | 'run_defaults' | 'profile' | 'automatic' | 'inherited';
    readonly requested?: string;
    readonly supported: readonly string[];
    readonly effective?: string;
  };
  /** Local worker default bound to the same Provider catalog as the main model. */
  readonly workerModel?: ModelRef;
  /** Frozen by the local Host only. Never accepted from run.submit. */
  readonly summaryFallback?: { readonly model: ModelRef; readonly binding: ProviderBinding };
  readonly workerReasoningDefaults?: {
    readonly reasoning: NonNullable<ResponsesRequestOptions['reasoning']> | null;
    readonly modeEffort?: string;
    readonly explicitEffort?: true;
  };
  readonly disabledSkills?: readonly string[];
  readonly limits: RuntimeLimits;
  readonly retry: RetryPolicy;
  readonly compaction?: AutoCompactionOptions;
  readonly runtimeOverrides?: {
    readonly limits?: Partial<RuntimeTimingLimits>;
    readonly retry?: Partial<RetryPolicy>;
    readonly compaction?: AutoCompactionOptions;
  };
  readonly responses: ResponsesRequestOptions;
  readonly continuation?: RunContinuationConfig;
  readonly search?: TreeSearchConfig;
  readonly checkpoint?: RunCheckpoint;
}
export interface RunPluginContributionBindings {
  readonly tools: readonly RunToolBinding[];
  readonly contextProviders: readonly ContextProviderBinding[];
  readonly hooks: readonly HookBinding[];
}
export interface RunPluginBindings extends RunPluginContributionBindings {
  readonly runResources?: readonly string[];
  readonly modelProvider?: {
    readonly profileRef: string;
    readonly providerId: string;
    readonly revision: string;
    readonly compatibilityKey?: string;
  };
  readonly derived?: readonly {
    readonly role: 'worker' | 'search';
    readonly agentSessionId?: AgentSessionId;
    readonly bindings: RunPluginContributionBindings;
    readonly toolSnapshot?: ToolSnapshot;
  }[];
}
export interface ContextProviderBinding {
  readonly id: string;
  readonly version: string;
  readonly scopeKey?: string;
}
export interface RunToolBinding {
  readonly name: string;
  readonly version: string;
  readonly source: ToolSource;
  readonly scopeKey?: string;
  readonly definitionDigest?: string;
}
export type TreeSearchTrigger = 'planning_phase' | 'consecutive_failures' | 'stagnation' | 'model_fork';
export type SearchWorkspaceKind = 'shared_readonly' | 'git_worktree' | 'shallow_copy';
export interface TreeSearchConfig {
  readonly mode: 'off' | 'selective';
  readonly triggers?: readonly TreeSearchTrigger[];
  readonly branchFactor?: number;
  readonly maxRollouts?: number;
  readonly maxDepth?: number;
  readonly concurrency?: number;
  readonly maxBudgetRatio?: number;
  readonly maxBranchSteps?: number;
  readonly isolation?: 'readonly' | 'isolated';
  readonly maxCopyBytes?: number;
}
export interface SearchHypothesisSeed {
  readonly id: string;
  readonly summary: string;
  readonly strategy: string;
  readonly verification?: string;
}
export interface BranchWorkspaceHandleLike {
  readonly searchId?: string;
  readonly branchId?: string;
  readonly kind: SearchWorkspaceKind;
  readonly workingDirectory: string;
  readonly degradedToReadonly?: boolean;
  readonly degradeReason?: string;
}
export interface WorkspaceSnapshotPort {
  createBranchWorkspace(input: {
    readonly rootDir: string;
    readonly searchId: string;
    readonly branchId: string;
    readonly mode: 'readonly' | 'isolated';
    readonly maxCopyBytes?: number;
  }): Promise<BranchWorkspaceHandleLike>;
  mergeBranchWorkspace(
    handle: BranchWorkspaceHandleLike,
    rootDir: string,
  ): Promise<{ readonly mergedFiles: readonly string[] }>;
  cleanupBranchWorkspace(handle: BranchWorkspaceHandleLike, rootDir: string): Promise<void>;
}
export interface SearchBranchState {
  readonly branchId: string;
  readonly parentBranchId: string | null;
  readonly depth: number;
  readonly mode: 'wider' | 'deeper';
  readonly hypothesis: string;
  readonly strategy: string;
  readonly agentSessionId: AgentSessionId;
  readonly workspaceKind: SearchWorkspaceKind;
  readonly degradedToReadonly?: boolean;
  readonly status: 'running' | 'solved' | 'promising' | 'pruned';
  readonly hardScore?: number;
  readonly softScore?: number;
  readonly combinedScore?: number;
  readonly summary?: string;
  readonly reflection?: string;
}
export interface SearchTreeState {
  readonly searchId: string;
  readonly runId: RunId;
  readonly trigger: TreeSearchTrigger;
  readonly anchorAgentSessionId: AgentSessionId;
  readonly goal: string;
  readonly isolation: 'readonly' | 'isolated';
  readonly maxRollouts: number;
  readonly branchFactor: number;
  readonly maxDepth: number;
  readonly concurrency: number;
  readonly status: 'running' | 'solved' | 'best_candidate' | 'exhausted';
  readonly branches: readonly SearchBranchState[];
  readonly winnerBranchId?: string | null;
  readonly winnerSummary?: string;
  readonly mergedReflections: readonly string[];
  readonly mergedFiles?: readonly string[];
}
export interface RunContinuationConfig {
  readonly enabled?: boolean;
  readonly maxTurns?: number;
}
export interface TeamHintConfig {
  readonly force?: boolean;
  readonly concurrency?: number;
  readonly maxMembers?: number;
}
export const todoStatuses = Object.freeze(['pending', 'in_progress', 'completed', 'cancelled'] as const);
export type TodoStatus = (typeof todoStatuses)[number];

export function isTodoStatus(value: unknown): value is TodoStatus {
  return todoStatuses.some((status) => status === value);
}

export interface TodoItem {
  readonly id: string;
  readonly content: string;
  readonly status: TodoStatus;
}
export interface PlannerConfig {
  readonly mode: 'auto' | 'force_team';
  readonly maxMembers?: number;
  readonly concurrency?: number;
  readonly search?: TreeSearchConfig;
}
export interface TeamPlanState {
  readonly plannerAgentSessionId: AgentSessionId;
  readonly decision: 'single' | 'team';
  readonly reason: string;
  readonly summary?: string;
  readonly fallback?: boolean;
  readonly evidence?: readonly string[];
  readonly executionSteps?: readonly string[];
  readonly verificationCriteria?: readonly string[];
  readonly plannedAt: ISODateTime;
}
export interface TeamConfig {
  readonly members: readonly TeamMemberConfig[];
  readonly concurrency?: number;
  readonly rootId?: string;
}
export interface TeamMemberConfig extends WorkerExecutionConfig {
  readonly id: string;
  readonly parent: string;
  readonly task: string;
  readonly sandboxProfile?: WorkerSandboxProfile;
  readonly workSubpath?: string;
  readonly modeRef?: string;
}
export interface TeamState {
  readonly runId: RunId;
  readonly concurrency: number;
  readonly members: readonly TeamMemberState[];
  readonly tasks: readonly TeamTaskState[];
  readonly inbox: readonly TeamInboxMessage[];
  readonly plan?: TeamPlanState;
  readonly pendingAdmission?: { readonly planId: EventId; readonly team: TeamConfig };
}
export interface TeamMemberState {
  readonly id: string;
  readonly parent: string | null;
  readonly agentSessionId: AgentSessionId;
  readonly turnId?: TurnId;
  readonly status: TeamMemberStatus;
  readonly childWait?: TeamChildWait;
  readonly stopRequest?: {
    readonly requestedBy: 'main';
    readonly reason: string;
    readonly requestedByActor?: Pick<MemberActor, 'kind' | 'memberId' | 'name' | 'role'>;
  };
}
export interface TeamChildWait {
  readonly memberIds: readonly string[];
  readonly mode: 'any' | 'all';
}
export type TeamMemberStatus = 'waiting' | 'stopped' | TurnStatus;
export interface TeamTaskState {
  readonly memberId: string;
  readonly task: string;
  readonly turnId?: TurnId;
  readonly status: TeamMemberStatus;
  readonly resultMessageId?: MessageId;
}
export interface TeamInboxMessage {
  readonly messageId: string;
  readonly from: string;
  readonly to: string;
  readonly text: string;
  readonly sentAt: ISODateTime;
  readonly readAt?: ISODateTime;
}
export interface FrozenSkill {
  readonly ref: string;
  readonly instructions: string;
  readonly resources: readonly { readonly path: string; readonly text: string }[];
}
export interface RetryPolicy {
  readonly modelMaxAttemptsPerCall: number;
  readonly toolMaxAttemptsPerCall: number;
  readonly toolOutcomePolicy?: 'agent_first' | 'manual_review';
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly transportBaseDelayMs?: number;
  readonly transportMaxDelayMs?: number;
}
export interface AutoCompactionOptions {
  readonly prewarm?: boolean;
  readonly thresholdTokens?: number;
  readonly enabled?: boolean;
  readonly thresholdRatio?: number;
  readonly maxHeadroomTokens?: number;
  readonly headroomRatio?: number;
  readonly minRecentSteps?: number;
  readonly tailWindowRatio?: number;
  readonly preflightWindowRatio?: number;
  readonly maxHalvings?: number;
  readonly minPrefixChars?: number;
  readonly summaryTimeoutMs?: number;
}

export interface RuntimeLimits {
  readonly maxModelAttempts: number;
  readonly maxToolCalls: number;
  readonly maxSteps: number;
  readonly maxTotalTokens: number;
  readonly maxTurns?: number;
  readonly subagentMaxModelAttempts?: number;
  readonly wallTimeMs?: number;
  readonly subagentWallTimeMs?: number;
  readonly modelTimeoutMs: number;
  readonly streamIdleTimeoutMs?: number;
  readonly requestTotalTimeoutMs?: number;
  readonly toolTimeoutMs: number;
  /** Built-in shell timeout. Falls back to the tool timeout if omitted. */
  readonly shellTimeoutMs?: number;
  readonly maxParallelTools: number;
}
export type RuntimeTimingLimits = Pick<
  RuntimeLimits,
  | 'modelTimeoutMs'
  | 'streamIdleTimeoutMs'
  | 'requestTotalTimeoutMs'
  | 'toolTimeoutMs'
  | 'shellTimeoutMs'
  | 'maxParallelTools'
>;

export const turnStatuses = ['queued', 'running', 'paused', 'completed', 'failed', 'interrupted'] as const;
export type TurnStatus = (typeof turnStatuses)[number];
export interface WorkerProgress {
  readonly since: ISODateTime;
  readonly checkpointLevel: number;
  readonly lastReminderAt?: ISODateTime;
  readonly recentResults: readonly string[];
}
export interface Turn {
  readonly workerProgress?: WorkerProgress;
  readonly completionContinuation?: true;
  readonly id: TurnId;
  readonly runId: RunId;
  readonly agentSessionId: AgentSessionId;
  readonly inputMessageId: MessageId;
  readonly ordinal: number;
  readonly status: TurnStatus;
  readonly startedAt?: ISODateTime;
  readonly deadlineAt?: ISODateTime;
  readonly pausedAt?: ISODateTime;
  readonly transportResumeRequestId?: RequestId;
}
export interface Step {
  readonly id: StepId;
  readonly turnId: TurnId;
  readonly ordinal: number;
  readonly kind: 'model' | 'tool' | 'runtime';
  readonly status: 'running' | 'completed' | 'failed' | 'interrupted';
}
export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number; // input的子集，不再相加
  readonly cacheWriteInputTokens?: number;
  readonly reasoningTokens?: number; // output的子集，不再相加
  readonly accuracy: 'reported' | 'estimated';
}

export type SessionUsageCounts = Required<
  Pick<Usage, 'inputTokens' | 'cachedInputTokens' | 'outputTokens' | 'reasoningTokens'>
> &
  Pick<Usage, 'cacheWriteInputTokens'>;

export interface SessionUsageBucket extends SessionUsageCounts {
  readonly requests: number;
  readonly unknownUsageRequests: number;
}

export interface SessionUsageSummary {
  readonly agents?: readonly {
    readonly memberId: string;
    readonly requests: number;
    readonly inputTokens: number;
    readonly cachedInputTokens: number;
    readonly outputTokens: number;
    readonly unknownUsageRequests: number;
  }[];
  readonly sessionId: string;
  readonly model?: ModelRef;
  readonly latest?: SessionUsageCounts & {
    readonly outputTokensPerSec?: number;
    readonly windowInputTokens?: number;
    readonly estimatedInputTokens?: number;
  };
  readonly latestCompaction?: {
    readonly completedAt: ISODateTime;
    readonly trigger?: SurfaceCompaction['trigger'];
    readonly replacedCount: number;
  };
  readonly main: SessionUsageBucket;
  readonly subagent: SessionUsageBucket;
  readonly total: SessionUsageBucket;
  readonly avgOutputTokensPerSec?: number;
}

export interface ArtifactRef {
  readonly artifactId: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly byteLength: number;
}
export type ContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly artifact: ArtifactRef; readonly alt?: string }
  | { readonly type: 'file'; readonly artifact: ArtifactRef; readonly name: string };
export interface MessageBase {
  readonly id: MessageId;
  readonly agentSessionId: AgentSessionId;
  readonly runId: RunId;
  readonly turnId: TurnId;
}
export interface UserMessage extends MessageBase {
  readonly runtimeReminder?: 'worker_checkpoint' | 'coordinator_watchdog' | 'model_recovery';
  readonly role: 'user';
  readonly content: readonly ContentPart[];
}
export interface ToolCall {
  readonly id: ToolCallId;
  readonly assistantMessageId: MessageId;
  readonly providerCallId: string;
  readonly callIndex: number;
  readonly toolName: string;
  readonly toolVersion: string;
  readonly arguments:
    | { readonly kind: 'json'; readonly value: JsonValue }
    | { readonly kind: 'invalid'; readonly raw: string; readonly reason: string };
}
export interface AssistantMessage extends MessageBase {
  readonly role: 'assistant';
  readonly content: readonly ContentPart[];
  readonly toolCalls: readonly ToolCall[];
  readonly structuredOutput?: JsonValue;
}
export interface ToolError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}
export type ToolOutcome =
  | { readonly status: 'success'; readonly content: readonly ContentPart[]; readonly data?: JsonValue }
  | {
      readonly status: 'error' | 'denied' | 'cancelled';
      readonly error: ToolError;
      readonly data?: JsonValue;
    };
export interface ToolResult {
  readonly toolCallId: ToolCallId;
  readonly outcome: ToolOutcome;
  readonly effect: 'none' | 'applied' | 'unknown';
  readonly evidenceRef?: string;
  readonly unknownDisposition?: ToolUnknownDisposition;
}
export interface ToolMessage extends MessageBase {
  readonly role: 'tool';
  readonly result: ToolResult;
}
export type Message = UserMessage | AssistantMessage | ToolMessage;

export interface WorkspaceScope {
  readonly kind: 'workspace';
  readonly workspaceId: WorkspaceId;
}
export interface SessionScope {
  readonly kind: 'session';
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
}
export interface RunScope {
  readonly kind: 'run';
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly runId: RunId;
}
export type ExecutionRoute =
  | { readonly sessionId?: never; readonly runId?: never }
  | { readonly sessionId: SessionId; readonly runId?: never }
  | { readonly sessionId: SessionId; readonly runId: RunId };
export type AgentSessionEventScope = {
  readonly kind: 'agent_session';
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId;
  readonly agentSessionId: AgentSessionId;
} & ExecutionRoute;
export type AgentExecutionScope = {
  readonly kind: 'agent_session';
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId;
  readonly agentSessionId: AgentSessionId;
  readonly sessionId: SessionId;
  readonly runId: RunId;
};
export type EventScope = WorkspaceScope | SessionScope | RunScope | AgentSessionEventScope;
export interface StreamRef {
  readonly kind: EventScope['kind'];
  readonly id: string;
}
export type WorkspaceEventType = 'workspace.created' | 'workspace.archived' | 'agent.created';
export type SessionEventType =
  | 'session.created'
  | 'session.archived'
  | 'session.agent.bound'
  | 'session.mode.selected';
export const terminalRunEventTypes = Object.freeze(
  terminalRunStatuses.map((status) => `run.${status}` as const) satisfies readonly EventType[],
);
export type TerminalRunEventType = (typeof terminalRunEventTypes)[number];
export function isTerminalRunEventType(value: unknown): value is TerminalRunEventType {
  return terminalRunEventTypes.some((type) => type === value);
}
export type RunTransition =
  | 'run.started'
  | 'run.paused'
  | 'run.resumed'
  | 'run.cancel_requested'
  | TerminalRunEventType;
export type RunEventType =
  | 'compaction.started'
  | 'compaction.completed'
  | 'compaction.failed'
  | 'compaction.attempt'
  | 'run.created'
  | 'run.agent.attached'
  | 'run.delivery.accepted'
  | 'run.delivery.closed'
  | 'run.team.planned'
  | 'run.team.member.stop_requested'
  | 'run.team.message.sent'
  | 'run.team.message.read'
  | 'run.search.started'
  | 'run.search.branch.created'
  | 'run.search.branch.evaluated'
  | 'run.search.converged'
  | 'run.plugin.availability'
  | 'run.completion_guard'
  | RunTransition;
export type ScopeFor<K> = K extends WorkspaceEventType
  ? WorkspaceScope
  : K extends SessionEventType
    ? SessionScope
    : K extends RunEventType
      ? RunScope
      : K extends
            | 'agent_session.created'
            | 'agent_session.archived'
            | 'surface.compacted'
            | 'surface.tool_results_pruned'
        ? AgentSessionEventScope
        : AgentExecutionScope;
export type GatewayMember = {
  readonly memberId: string;
  readonly deviceId: string;
  readonly name: string;
  readonly role: 'observer' | 'collaborator' | 'lead';
};
export type MemberActor = GatewayMember & { readonly kind: 'user'; readonly id: string };
export interface EventMetadata {
  readonly actor:
    | MemberActor
    | { readonly kind: 'user' | 'runtime' | 'agent' | 'recovery'; readonly id: string };
  readonly correlationId: string;
  readonly causationId: EventId | null;
  readonly commandId: CommandId;
  readonly commandHash: string;
  readonly commandEventIndex: number;
  readonly commandEventCount: number;
  readonly traceparent?: string;
  readonly links?: readonly EventId[];
}
export type RuntimeEvent<K extends EventType = EventType> = {
  [T in K]: {
    readonly id: EventId;
    readonly type: T;
    readonly envelopeVersion: 1;
    readonly eventVersion: 1;
    readonly scope: ScopeFor<T>;
    readonly stream: StreamRef;
    readonly streamSeq: number;
    readonly position: EventPosition;
    readonly occurredAt: ISODateTime;
    readonly recordedAt: ISODateTime;
    readonly metadata: EventMetadata;
    readonly payload: EventDataMap[T];
  };
}[K];
export type EventType = keyof EventDataMap;
export type V1RuntimeEvent = RuntimeEvent;

export interface EventDataMap {
  'workspace.created': { readonly workspace: Workspace };
  'workspace.archived': { readonly reason: string };
  'agent.created': { readonly agent: Agent };
  'session.created': { readonly session: Session };
  'session.agent.bound': { readonly binding: SessionAgentBinding };
  'session.archived': { readonly reason: string };
  'session.mode.selected': { readonly modeRef: string };
  'agent_session.created': { readonly agentSession: AgentSession };
  'agent_session.archived': { readonly reason: 'run_ended' | 'session_archived' | 'explicit' };
  'run.created': {
    readonly runId: RunId;
    readonly inputMessageId: MessageId;
    readonly workingDirectoryUri: string;
    readonly submissionIdentityVersion?: 2;
  };
  'run.agent.attached': {
    readonly membership: RunAgent;
    readonly sharedWorkerConfigFrom?: AgentSessionId;
  };
  'run.delivery.accepted': Pick<
    Delivery,
    'key' | 'commandId' | 'agentSessionId' | 'memberId' | 'kind' | 'content'
  >;
  'run.delivery.closed': { readonly key: string };
  'run.team.planned': {
    readonly plannerAgentSessionId: AgentSessionId;
    readonly decision: 'single' | 'team';
    readonly staged?: true;
    readonly reason: string;
    readonly summary?: string;
    readonly fallback?: boolean;
    readonly evidence?: readonly string[];
    readonly executionSteps?: readonly string[];
    readonly verificationCriteria?: readonly string[];
    readonly team?: TeamConfig;
  };
  'run.team.member.stop_requested': {
    readonly memberId: string;
    readonly turnId?: TurnId;
    readonly requesterAgentSessionId: AgentSessionId;
    readonly requestedBy: 'main';
    readonly reason: string;
  };
  'run.team.message.sent': {
    readonly messageId: string;
    readonly from: string;
    readonly to: string;
    readonly text: string;
  };
  'run.team.message.read': { readonly messageId: string; readonly memberId: string };
  'run.search.started': {
    readonly searchId: string;
    readonly trigger: TreeSearchTrigger;
    readonly anchorAgentSessionId: AgentSessionId;
    readonly goal: string;
    readonly isolation: 'readonly' | 'isolated';
    readonly maxRollouts: number;
    readonly branchFactor: number;
    readonly maxDepth: number;
    readonly concurrency: number;
  };
  'run.search.branch.created': {
    readonly searchId: string;
    readonly branchId: string;
    readonly parentBranchId: string | null;
    readonly depth: number;
    readonly mode: 'wider' | 'deeper';
    readonly hypothesis: string;
    readonly strategy: string;
    readonly agentSessionId: AgentSessionId;
    readonly workspaceKind: SearchWorkspaceKind;
    readonly degradedToReadonly?: boolean;
  };
  'run.search.branch.evaluated': {
    readonly searchId: string;
    readonly branchId: string;
    readonly hardScore?: number;
    readonly softScore: number;
    readonly combinedScore: number;
    readonly verdict: 'solved' | 'promising' | 'pruned';
    readonly summary: string;
    readonly reflection?: string;
  };
  'run.search.converged': {
    readonly searchId: string;
    readonly winnerBranchId: string | null;
    readonly outcome: 'solved' | 'best_candidate' | 'exhausted';
    readonly winnerSummary: string;
    readonly mergedReflections: readonly string[];
    readonly mergedFiles?: readonly string[];
  };
  'run.started': { readonly startedAt: ISODateTime };
  'run.paused': { readonly reason: PauseReason; readonly blockedTurnId: TurnId };
  'run.resumed': { readonly reason: 'approval' | 'reconciled' | 'user' | 'recovery' };
  'run.plugin.availability': { readonly block: PluginVersionBlock | null };
  'run.completion_guard': { readonly reason: string | null };
  'compaction.started': CompactionTraceRef & {
    readonly trigger: 'threshold' | 'budget' | 'overflow' | 'prewarm';
    readonly assemblyMs: number;
    readonly estimatedInputTokens?: number;
    readonly reportedInputTokens?: number;
    readonly thresholdTokens?: number;
    readonly inputBudgetTokens?: number;
  };
  'compaction.completed': CompactionTraceResult;
  'compaction.failed': CompactionTraceResult;
  'compaction.attempt': CompactionTraceRef & {
    readonly requestId: RequestId;
    readonly callGroupId: string;
    readonly attempt: number;
    readonly model: string;
    readonly timing: ModelTiming;
    readonly errorCode?: string;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly reasoningTokens?: number;
  };
  'run.cancel_requested': { readonly reason: string };
  'run.completed': {
    readonly resultMessageId: MessageId;
    readonly usage: Usage;
    readonly completionWarning?: CompletionWarning;
  };
  'run.failed': { readonly error: RuntimeFailure; readonly usage: Usage };
  'run.cancelled': { readonly reason: string; readonly unresolvedCallIds: readonly ToolCallId[] };
  'turn.queued': {
    readonly turnId: TurnId;
    readonly ordinal: number;
    readonly inputMessageId: MessageId;
    readonly completionContinuation?: true;
  };
  'turn.started': { readonly turnId: TurnId; readonly startedAt: ISODateTime };
  'turn.paused': {
    readonly turnId: TurnId;
    readonly reason: PauseReason;
    readonly transportRequestId?: RequestId;
  };
  'turn.resumed': { readonly turnId: TurnId; readonly reason: string; readonly deadlineAt?: ISODateTime };
  'turn.completed': {
    readonly turnId: TurnId;
    readonly finalMessageId: MessageId;
    readonly usage: Usage;
    readonly childWait?: TeamChildWait;
  };
  'turn.failed': { readonly turnId: TurnId; readonly error: RuntimeFailure; readonly usage: Usage };
  'turn.interrupted': {
    readonly turnId: TurnId;
    readonly stoppedByMain?: true;
    readonly reason: 'cancelled' | 'timeout' | 'limit';
    readonly usage: Usage;
    readonly unresolvedCallIds: readonly ToolCallId[];
    readonly budget?: BudgetUsage;
  };
  'step.started': { readonly step: Step };
  'step.completed': { readonly stepId: StepId };
  'step.failed': { readonly stepId: StepId; readonly error: RuntimeFailure };
  'step.interrupted': { readonly stepId: StepId; readonly reason: string };
  'message.user.added': {
    readonly message: UserMessage;
    readonly deliveryKey?: string;
    readonly steering?: true;
    readonly steeringSource?: 'main' | 'user' | 'system' | 'unknown';
    readonly steeringId?: string;
    readonly checkpointLevel?: number;
    readonly teamReportIds?: readonly string[];
  };
  'message.assistant.added': { readonly message: AssistantMessage; readonly requestId: RequestId };
  'model.requested': { readonly stepId: StepId; readonly request: PersistedModelRequest };
  'model.responded': {
    readonly timing?: ModelTiming;
    readonly stepId: StepId;
    readonly response: ModelResponse;
    readonly reasoningSummary?: string;
  };
  'model.failed': {
    readonly timing?: ModelTiming;
    readonly stepId: StepId;
    readonly requestId: RequestId;
    readonly error: ModelError;
    readonly unknownUsagePolicy?: 'none' | 'once_per_group';
    readonly chargedUsage?: Usage;
    readonly reasoningSummary?: string;
    readonly retryAt?: ISODateTime;
  };
  'tool.call.requested': {
    readonly turnId: TurnId;
    readonly call: ToolCall;
    readonly executionKey: string;
    readonly policyVersion: string;
    readonly definition: ToolDefinition | null;
  };
  'tool.call.rejected': { readonly toolCallId: ToolCallId; readonly error: ToolError };
  'tool.approval.requested': { readonly request: ToolApprovalRequest };
  'tool.approval.resolved': { readonly decision: ToolApprovalDecision; readonly deferResume?: true };
  'tool.call.started': { readonly attempt: ToolAttempt };
  'tool.call.completed': { readonly attemptId: AttemptId; readonly result: ToolResult };
  'tool.call.failed': {
    readonly attemptId: AttemptId;
    readonly toolCallId: ToolCallId;
    readonly error: ToolError;
    readonly effect: 'none' | 'applied';
    readonly retryAt?: ISODateTime;
  };
  'tool.call.denied': {
    readonly toolCallId: ToolCallId;
    readonly approvalId?: ApprovalId;
    readonly reason: string;
  };
  'tool.call.outcome_unknown': ToolOutcomeUnknown & { readonly toolCallId: ToolCallId };
  'tool.call.reconciled': {
    readonly toolCallId: ToolCallId;
    readonly attemptId: AttemptId;
    readonly decision: ReconciliationDecision;
    readonly retryGranted?: true;
  };
  'tool.call.settled': { readonly message: ToolMessage };
  'surface.compacted': { readonly compaction: SurfaceCompaction };
  'surface.tool_results_pruned': SurfaceToolResultPruning;
}
export type PauseReason = 'approval' | 'tool_outcome_unknown' | 'recovery_review';
export interface BudgetUsage {
  readonly resource:
    | 'modelAttempts'
    | 'toolCalls'
    | 'steps'
    | 'tokens'
    | 'turns'
    | 'context'
    | 'timeMs'
    | 'modelOutput';
  readonly used: number;
  readonly max: number;
  readonly required?: number;
  readonly unknownUsageTokens?: number;
  readonly triggeredByUnknownUsage?: boolean;
  readonly scope?: 'worker';
}
export interface RuntimeFailure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly diagnosticId?: string;
  readonly budget?: BudgetUsage;
  readonly checkpoint?: RunCheckpoint;
}
export interface RunCheckpoint {
  readonly sourceRunId: RunId;
  readonly originalInputId: MessageId;
  readonly summary: string;
}

export type EventIntent<K extends EventType = EventType> = {
  [T in K]: {
    readonly id: EventId;
    readonly type: T;
    readonly eventVersion: 1;
    readonly scope: ScopeFor<T>;
    readonly occurredAt: ISODateTime;
    readonly causationId: EventId | null;
    readonly payload: EventDataMap[T];
  };
}[K];
export interface ExpectedStream {
  readonly stream: StreamRef;
  readonly lastSeq: number; // 不存在为0
}
export interface CommitRequest {
  readonly commandId: CommandId;
  readonly commandHash: string;
  readonly correlationId: string;
  readonly actor: EventMetadata['actor'];
  readonly expected: readonly ExpectedStream[];
  readonly events: readonly EventIntent[];
  readonly hostEpoch: number;
}
export interface CommitReceipt {
  readonly commandId: CommandId;
  readonly events: readonly RuntimeEvent[];
  readonly lastPosition: EventPosition;
  readonly deduplicated: boolean;
}
export interface RuntimeCommit {
  commit(request: CommitRequest): Promise<CommitReceipt>;
}
export interface EventReader {
  readStream(stream: StreamRef, afterSeq: number, limit: number): Promise<readonly RuntimeEvent[]>;
  readGlobal(after: EventPosition, through: EventPosition, limit: number): Promise<readonly RuntimeEvent[]>;
  head(): Promise<EventPosition>;
}
export type CommitFailureCode =
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_TRANSITION'
  | 'RUN_BUDGET_EXCEEDED'
  | 'STALE_HOST'
  | 'PROJECTION_FAILED'
  | 'STORAGE_BUSY'
  | 'STORAGE_UNAVAILABLE';

export type StoredEvent = Omit<RuntimeEvent, 'type' | 'payload' | 'eventVersion' | 'envelopeVersion'> & {
  readonly type: string;
  readonly envelopeVersion: number;
  readonly eventVersion: number;
  readonly payload: JsonValue;
};
export interface EventUpcaster {
  readonly eventType: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  upcast(payload: JsonValue): JsonValue;
}
export interface EventCodecRegistry {
  decode(stored: StoredEvent): RuntimeEvent;
}

export interface SurfaceItem {
  readonly actor?: MemberActor;
  readonly message: Message;
  readonly sourceEventId: EventId;
  readonly orderSeq: number;
  readonly orderPart: number;
  readonly active: boolean;
  readonly supersededBy?: EventId;
}
export interface ToolGroup {
  readonly assistantMessageId: MessageId;
  readonly callIds: readonly ToolCallId[];
  readonly settledCallIds: readonly ToolCallId[];
  readonly complete: boolean;
}
export interface SessionSurface {
  readonly lastCompactionSeq?: number;
  readonly lastToolResultPruningSeq?: number;
  readonly agentSessionId: AgentSessionId;
  readonly projectionVersion: number;
  readonly lastStreamSeq: number;
  readonly throughPosition: EventPosition;
  readonly generation: number;
  readonly items: readonly SurfaceItem[];
  readonly groups: readonly ToolGroup[];
  readonly continuations: readonly ResponsesContinuationBlock[];
  readonly pendingRequestIds: readonly RequestId[];
  readonly prunedToolCallIds?: readonly ToolCallId[];
  readonly prunedEmergencyToolCallIds?: readonly ToolCallId[];
  readonly prunedToolImageCallIds?: readonly ToolCallId[];
}
export type SurfaceQuerySnapshot = Pick<
  SessionSurface,
  'agentSessionId' | 'items' | 'groups' | 'lastStreamSeq' | 'throughPosition'
>;
export interface ResponsesContinuationBlock {
  readonly requestEventId: EventId;
  readonly responseEventId: EventId;
  readonly assistantMessageId: MessageId;
  readonly requestPlan: PersistedResponsesHistoryPlan;
  readonly selectedMessageIds: readonly MessageId[];
  readonly state: ProviderContinuationState;
  readonly usage?: Usage;
  readonly maxOutputTokens?: number;
  readonly active: boolean;
  readonly callBindings: readonly {
    readonly outputIndex: number;
    readonly providerCallId: string;
    readonly toolCallId: ToolCallId;
  }[];
}
export interface SurfaceCompaction {
  readonly id: string;
  readonly expectedSurfaceSeq: number;
  readonly replacedMessageIds: readonly MessageId[];
  readonly replacement: UserMessage;
  readonly sourceDigest: string;
  readonly summaryModelRef?: string;
  readonly boundary?: 'turn' | 'step_prefix';
  readonly trigger?: 'manual' | 'automatic' | 'background';
}
export interface SurfaceToolResultPruning {
  readonly emergencyToolCallIds?: readonly ToolCallId[];
  readonly expectedSurfaceSeq: number;
  readonly toolCallIds: readonly ToolCallId[];
  readonly imageCallIds: readonly ToolCallId[];
}
export type SurfaceCompactionReceipt = {
  readonly runId: RunId;
  readonly compactionId: SurfaceCompaction['id'];
  readonly replacedCount: number;
  readonly cursor: EventPosition;
};
export interface SurfaceReader {
  read(agentSessionId: AgentSessionId): Promise<SessionSurface>;
}
export interface ProjectionContext {
  readonly generation: number;
  readonly projectionVersion: number;
}
export interface Projection<S> {
  readonly name: string;
  readonly version: number;
  initial(scopeId: string): S;
  reduce(state: Readonly<S>, event: RuntimeEvent, context: ProjectionContext): S;
}
export interface ProjectionRebuilder {
  rebuild(options: {
    readonly names: readonly string[];
    readonly through?: EventPosition;
  }): Promise<{ readonly generation: number; readonly through: EventPosition; readonly digest: string }>;
}

export interface ProjectionSnapshot {
  readonly projectionName: string;
  readonly projectionVersion: number;
  readonly scopeKey: string;
  readonly throughPosition: EventPosition;
  readonly throughStreamSeq: number;
  readonly data: JsonValue;
  readonly snapshotHash: string;
}

export interface BackgroundHistoryMessage {
  readonly role: 'user';
  readonly content: readonly ContentPart[];
  readonly sourceBackgroundId: string;
  /** The new user message this context precedes. Absent on legacy suffixes. */
  readonly beforeMessageId?: MessageId;
}
export type HistoryMessage =
  | { readonly role: 'system'; readonly content: string }
  | { readonly role: 'user'; readonly content: readonly ContentPart[]; readonly sourceMessageId: MessageId }
  | BackgroundHistoryMessage
  | {
      readonly role: 'assistant';
      readonly content: readonly ContentPart[];
      readonly calls: readonly ToolCall[];
      readonly sourceMessageId: MessageId;
    }
  | {
      readonly role: 'tool';
      readonly callId: ToolCallId;
      readonly providerCallId: string;
      readonly outcome: ToolOutcome;
      readonly sourceMessageId: MessageId;
    };
export type ResponsesInputItem = ProtocolJsonObject & { readonly type: string };
export type ResponsesMessageInput = ProtocolJsonObject & {
  readonly type: 'message';
  readonly role: 'user' | 'system' | 'developer';
  readonly content: readonly ProtocolJsonObject[];
};
export type ResponsesFunctionOutputInput = ProtocolJsonObject & {
  readonly type: 'function_call_output';
  readonly call_id: string;
  readonly output: string | readonly ProtocolJsonObject[];
};
export type ContinuationDecision =
  | { readonly kind: 'new' }
  | { readonly kind: 'append'; readonly previousResponseEventId: EventId }
  | {
      readonly kind: 'reset';
      readonly atTurnId: TurnId;
      readonly reason: 'history_trimmed' | 'compacted' | 'prefix_changed' | 'binding_changed';
    };
export interface ResponsesReplaySource {
  readonly responseEventId: EventId;
  readonly outputDigest: string;
  readonly inputStart: number;
  readonly inputCount: number;
  readonly removedOutputOnlyPaths: readonly string[];
}
export type ResponsesTransportPlan = { readonly kind: 'local_replay' };
export interface PersistedResponsesHistoryPlan {
  readonly version: 1;
  readonly binding: ProviderBinding;
  readonly epochId: string;
  readonly decision: ContinuationDecision;
  readonly initialSystemPrompt?: string;
  readonly initialBackground?: readonly BackgroundHistoryMessage[];
  readonly appendedBackground?: readonly BackgroundHistoryMessage[];
  readonly prunedToolResults?: boolean;
  readonly prunedToolCallIds?: readonly ToolCallId[];
  readonly prunedEmergencyToolCallIds?: readonly ToolCallId[];
  readonly prunedToolImageCallIds?: readonly ToolCallId[];
  readonly projectedToolHistory?: true;
  readonly compactToolData?: true;
  readonly toolImageOutputs?: true;
  readonly fullInputDigest: string;
  readonly configurationDigest: string;
  readonly backgroundDigest?: string;
  readonly replaySources: readonly ResponsesReplaySource[];
  readonly transport: ResponsesTransportPlan;
}
export interface ResponsesHistoryPlan extends PersistedResponsesHistoryPlan {
  readonly instructions?: string;
  readonly fullInput: readonly ResponsesInputItem[];
}
export interface TokenEstimate {
  readonly inputTokens: number;
  readonly accuracy: 'tokenizer' | 'conservative_estimate';
}
export interface TokenCounter {
  estimate(input: {
    readonly model: ModelRef;
    readonly messages: readonly HistoryMessage[];
    readonly responses: ResponsesHistoryPlan;
    readonly tools: readonly ToolSpec[];
    readonly replay?: {
      readonly inputCount: number;
      readonly outputStart: number;
      /** The verified native prefix also has identical instructions and tool schemas. */
      readonly unchangedConfiguration?: true;
      readonly usage: Usage;
    };
    readonly opaqueReasoningBounds?: ReadonlyMap<number, number>;
  }): Promise<TokenEstimate>;
}
export interface HistoryBudget {
  /** Calibration hint for optional turns only. Never changes the model or run limit. */
  readonly preferredInputTokens?: number;
  readonly contextWindow: number;
  readonly maxInputTokens: number;
  readonly outputReserve: number;
  readonly safetyMargin: number;
}
export interface HistorySelection {
  readonly requiredTurnId: TurnId;
  readonly relevantTurnIds: readonly TurnId[];
  readonly keepRecentTurns: number | 'budget';
  readonly keepSummaries?: boolean;
  readonly checkpointInputId?: MessageId;
}
export interface HistoryBuildInput {
  readonly surface: SessionSurface;
  readonly allowToolChanges?: boolean;
  readonly modeRef?: string;
  readonly historicalRunModes?: Readonly<Record<string, string>>;
  readonly model: ModelRef;
  readonly binding: ProviderBinding;
  readonly capabilities: ModelCapabilities;
  readonly responsesPolicy: ResponsesRequestOptions;
  readonly systemPrompt: string;
  readonly tools: readonly ToolSpec[];
  readonly background: readonly string[];
  readonly appendedBackground?: readonly BackgroundHistoryMessage[];
  readonly budget: HistoryBudget;
  readonly selection: HistorySelection;
  readonly frozenRequest?: PersistedModelRequest;
  readonly previewToolResults?: boolean;
  readonly pruneToolResults?: boolean;
}
export type HistoryBuildResult =
  | {
      readonly status: 'ready';
      readonly messages: readonly HistoryMessage[];
      readonly responses: ResponsesHistoryPlan;
      readonly selectedMessageIds: readonly MessageId[];
      readonly omittedMessageIds: readonly MessageId[];
      readonly surfaceSeq: number;
      readonly estimate: TokenEstimate;
    }
  | { readonly status: 'blocked'; readonly callIds: readonly ToolCallId[] }
  | { readonly status: 'over_budget'; readonly requiredTokens: number; readonly allowedTokens: number };
export interface MessageHistoryBuilder {
  build(
    input: HistoryBuildInput,
    formatToolResult?: RuntimeHooks['formatToolResult'],
  ): Promise<HistoryBuildResult>;
}

export type ProtocolJsonObject = Readonly<Record<string, JsonValue>>;
export type ProviderHeader =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'secret_ref'; readonly ref: string };
export const providerProtocols = ['openai-responses', 'openai-chat', 'anthropic', 'gemini'] as const;
export type ProviderProtocol = (typeof providerProtocols)[number];

export interface ProviderPool {
  readonly strategy: 'priority' | 'round-robin' | 'least-in-flight' | 'weighted';
  readonly stickyPerSession: boolean;
  readonly members: readonly {
    readonly providerId: string;
    readonly modelId: string;
    readonly baseURL: string;
    readonly apiKeyRef: string;
    readonly weight: number;
    readonly connectTimeoutMs?: number;
  }[];
}
export interface ProviderProfile {
  readonly pool?: ProviderPool;
  readonly id: string;
  readonly revision: string;
  readonly protocol: ProviderProtocol;
  readonly baseURL: string;
  readonly connectTimeoutMs?: number;
  readonly promptCache?: boolean | 'anthropic-messages';
  readonly apiKeyRef: string;
  readonly headers: Readonly<Record<string, ProviderHeader>>;
  readonly credentialScopeRef: string;
  readonly codecId: string;
  readonly codecVersion: number;
  readonly models: Readonly<Record<string, ModelCapabilities>>;
  readonly modelRoutes?: Readonly<
    Record<
      string,
      Partial<Pick<ProviderProfile, 'protocol' | 'baseURL' | 'connectTimeoutMs' | 'promptCache' | 'pool'>>
    >
  >;
}
export interface ProviderBinding {
  readonly profileId: string;
  readonly profileRevision: string;
  readonly endpointFingerprint: string;
  readonly credentialScopeRef: string;
  readonly modelId: string;
  readonly codecId: string;
  readonly codecVersion: number;
  readonly compatibilityKey: string;
  readonly capabilityDigest: string;
}
export interface ModelRef {
  /** Opaque local catalog identity. Only the Host may supply it. */
  readonly providerSnapshot?: string;
  /** Frozen tie breaker for Worker routing, independent of later default changes. */
  readonly providerDefault?: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly profileRef: string;
}
export interface ResponsesCapabilities {
  readonly store: 'supported' | 'omit_verified_stateless' | 'unsupported';
  readonly encryptedReasoning: 'required' | 'not_emitted';
  readonly encryptedContentInclude: 'supported' | 'not_needed' | 'unsupported';
  readonly assistantPhase: 'supported' | 'not_emitted';
  readonly reasoningModel: boolean;
  readonly reasoningEfforts: readonly string[];
  readonly reasoningTieBreak?: 'higher' | 'lower';
  readonly thinkingBudgets?: Readonly<Record<string, number>>;
  readonly reasoningSummary: boolean;
  readonly reasoningContexts: readonly string[];
  readonly instructionPlacement: 'instructions' | 'developer_item' | 'system_item';
  readonly parallelToolCallsParameter: boolean;
  readonly truncation: 'explicit_disabled' | 'omit_verified_disabled' | 'unsupported';
  readonly metadataParameter: boolean;
}
export interface ModelCapabilities {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly tools: boolean;
  readonly parallelToolCalls: boolean;
  readonly structuredOutput: boolean;
  readonly streaming: boolean;
  readonly images: boolean;
  readonly files: boolean;
  readonly responses: ResponsesCapabilities;
}

export type ResponsesMessageItem = ProtocolJsonObject & {
  readonly type: 'message';
  readonly role: 'assistant';
  readonly id: string;
  readonly content: readonly ProtocolJsonObject[];
  readonly phase?: string | null;
};
export type ResponsesReasoningItem = ProtocolJsonObject & {
  readonly type: 'reasoning';
  readonly id: string;
  readonly summary: readonly ProtocolJsonObject[];
  readonly encrypted_content?: string | null;
};
export type ResponsesFunctionCallItem = ProtocolJsonObject & {
  readonly type: 'function_call';
  readonly id: string;
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
};
export type ResponsesOutputItem =
  | { readonly kind: 'message'; readonly value: ResponsesMessageItem }
  | { readonly kind: 'reasoning'; readonly value: ResponsesReasoningItem }
  | { readonly kind: 'function_call'; readonly value: ResponsesFunctionCallItem }
  | {
      readonly kind: 'extension';
      readonly codecId: string;
      readonly codecVersion: number;
      readonly value: ProtocolJsonObject;
    };
export interface ProviderContinuationState {
  readonly version: 1;
  readonly protocol: ProviderProtocol;
  readonly binding: ProviderBinding;
  readonly epochId: string;
  readonly responseId: string;
  readonly sourceRequestId: RequestId;
  readonly requestInputDigest: string;
  readonly configurationDigest: string;
  readonly outputItems: readonly ResponsesOutputItem[];
  readonly outputDigest: string;
  readonly providerMetadata: ProtocolJsonObject;
  readonly capture: { readonly source: 'wire_json' | 'wire_sse' | 'sdk'; readonly complete: true };
}
export interface ResponsesCodec {
  readonly id: string;
  readonly version: number;
  decodeOutput(
    items: readonly ProtocolJsonObject[],
    binding: ProviderBinding,
  ): readonly ResponsesOutputItem[];
  encodePart?(part: ContentPart, bytes: Uint8Array, capabilities: ModelCapabilities): ResponsesInputItem;
  replayItem(item: ResponsesOutputItem): {
    readonly input: ResponsesInputItem;
    readonly removedOutputOnlyPaths: readonly string[];
  };
}
export interface ResponsesCodecRegistry {
  get(id: string, version: number): ResponsesCodec;
}

export interface ToolSpec {
  readonly canonicalName: string;
  readonly wireName: string;
  readonly version: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
}
export interface ResponsesRequestOptions {
  readonly storage: 'local_stateless';
  readonly reasoning?: { readonly effort?: string; readonly summary?: string; readonly context?: string };
  readonly parallelToolCalls?: boolean;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly extensionOptions?: ProtocolJsonObject;
}
export interface PersistedModelRequest {
  readonly id: RequestId;
  readonly callGroupId: string;
  readonly attempt: number;
  readonly retryOf?: RequestId;
  readonly agentSessionId: AgentSessionId;
  readonly runId: RunId;
  readonly turnId: TurnId;
  readonly model: ModelRef;
  readonly binding: ProviderBinding;
  readonly responses: PersistedResponsesHistoryPlan;
  readonly responsesOptions: ResponsesRequestOptions;
  readonly output:
    | { readonly kind: 'text' }
    | { readonly kind: 'json'; readonly schema: JsonSchema; readonly name: string };
  readonly maxOutputTokens: number;
  readonly budget: {
    readonly estimatedInputTokens: number;
    readonly windowInputTokens?: number;
    readonly reservedTotalTokens: number;
    readonly accuracy: TokenEstimate['accuracy'];
  };
  readonly temperature?: number;
  readonly context: {
    readonly surfaceSeq: number;
    readonly selectedMessageIds: readonly MessageId[];
    readonly assemblyHash: string;
    readonly providerVersions: Readonly<Record<string, string>>;
  };
}
export interface ModelRequest extends PersistedModelRequest {
  readonly messages: readonly HistoryMessage[];
  readonly responses: ResponsesHistoryPlan;
  readonly tools: readonly ToolSpec[];
}
export interface ModelToolCall {
  readonly outputIndex: number;
  readonly providerCallId: string;
  readonly toolName: string;
  readonly arguments: ToolCall['arguments'];
}
export interface ModelResponse {
  readonly poolMember?: number;
  readonly requestId: RequestId;
  readonly providerResponseId: string;
  readonly content: readonly ContentPart[];
  readonly toolCalls: readonly ModelToolCall[];
  readonly structuredOutput?: JsonValue;
  readonly continuation: ProviderContinuationState;
  readonly turnDisposition: 'final' | 'tool_calls' | 'continue';
  readonly finishReason: 'stop' | 'tool_calls' | 'length' | 'content_filter';
  readonly usage: Usage;
}
export type ModelErrorCode =
  | 'auth'
  | 'rate_limit'
  | 'transport'
  | 'timeout'
  | 'cancelled'
  | 'context_overflow'
  | 'invalid_request'
  | 'unsupported_capability'
  | 'invalid_output'
  | 'protocol'
  | 'provider_internal'
  | 'response_not_committed'
  | 'steered'
  | 'continuation_unavailable'
  | 'continuation_mismatch'
  | 'unsupported_item'
  | 'native_capture_incomplete'
  | 'native_capture_limit'
  | 'MODEL_STREAM_INCOMPLETE'
  | 'profile_mismatch';
export interface SteeringCause {
  readonly source: 'user' | 'parent' | 'system' | 'unknown';
  readonly commandId?: string;
  readonly deliveryKey?: string;
}
export interface ModelError {
  /** Hint for the next retry of the identical input only. Does not authorize a retry. */
  readonly retryWithoutStreaming?: true;
  readonly steering?: SteeringCause;
  readonly pool?: {
    readonly member: number;
    readonly alternateAvailable: boolean;
    readonly partialOutput: boolean;
    readonly retryAtMs?: number;
  };
  readonly code: ModelErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly providerCode?: string;
  readonly outcomeUnknown: boolean;
  readonly usage?: Usage;
  readonly details?: ModelFailureDetails;
}
export interface ModelFailureDetails {
  readonly phase: 'queued' | 'dns' | 'connect' | 'awaiting_headers' | 'awaiting_first_frame' | 'stream_idle';
  readonly elapsedMs: number;
  readonly timeoutKind?: 'idle' | 'total' | 'deadline' | 'first_output';
  readonly underlyingCode?: string;
  readonly causes?: readonly { readonly code?: string; readonly message: string }[];
}
export interface ModelGatewayError extends Error {
  readonly error: ModelError;
}
export type ModelStreamEvent =
  | { readonly type: 'started'; readonly requestId: RequestId }
  | {
      readonly type: 'text_delta';
      readonly requestId: RequestId;
      readonly index: number;
      readonly text: string;
    }
  | {
      readonly type: 'reasoning_summary_delta';
      readonly requestId: RequestId;
      readonly text: string;
    }
  | {
      readonly type: 'activity';
      readonly requestId: RequestId;
      readonly stage: string;
      readonly bytes: number;
    }
  | {
      readonly type: 'tool_delta';
      readonly requestId: RequestId;
      readonly callIndex: number;
      readonly fragment: string;
    }
  | { readonly type: 'usage'; readonly requestId: RequestId; readonly usage: Usage }
  | { readonly type: 'finished'; readonly requestId: RequestId; readonly response: ModelResponse }
  | { readonly type: 'failed'; readonly requestId: RequestId; readonly error: ModelError };
export interface CompactionTraceRef {
  readonly operationId: string;
  readonly agentSessionId: AgentSessionId;
  readonly turnId: TurnId;
}
export interface CompactionTraceResult extends CompactionTraceRef {
  readonly outcome: 'compacted' | 'prepared' | 'skipped' | 'cancelled' | 'failed';
  readonly sourceOperationId?: string;
  readonly reason?: string;
  readonly durationMs: number;
  readonly pruningMs: number;
  readonly retainingMs: number;
  readonly waitingMs: number;
  readonly attempts: number;
}
export interface ModelTiming {
  readonly purpose: 'main' | 'worker' | 'summary' | 'prewarm';
  readonly elapsedMs: number;
  readonly queueMs?: number;
  readonly dispatched?: boolean;
  readonly poolMember?: number;
  readonly firstTokenMs?: number;
}
export interface ModelInvocationOptions {
  readonly purpose?: ModelTiming['purpose'];
  readonly onQueued?: () => void;
  readonly onDispatch?: (info: { queueMs: number; poolMember?: number }) => void;
  readonly previousPoolMember?: number;
  readonly failedPoolMember?: number;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** Reuse the prompt cache without forwarding or updating provider conversation state. */
  readonly promptCacheOnly?: boolean;
  readonly streamIdleTimeoutMs?: number;
  readonly requestTotalTimeoutMs?: number;
  readonly deadlineTimeoutMs?: number;
}
export const liveAgentPhases = [
  'compacting',
  'thinking',
  'streaming',
  'tool',
  'waiting_approval',
  'retrying',
  'idle',
] as const;

export type LiveAgentTelemetry = AgentContextMetrics & {
  readonly reasoningAdjustment?: string;
  readonly activityStage?: 'pruning' | 'retaining' | 'waiting' | 'queued' | 'summary' | 'backoff';
  readonly memberId: string;
  readonly agentSessionId: AgentSessionId;
  readonly phase: (typeof liveAgentPhases)[number];
  readonly reasoningSummary?: string;
  readonly requestId?: RequestId;
  readonly currentTool?: string;
  readonly stepCount: number;
  readonly requestStartedAt?: ISODateTime;
  readonly retryAttempt?: number;
  readonly retryMaxAttempts?: number;
  readonly lastActivityAt?: ISODateTime;
};
export interface ModelGateway {
  describe(
    model: ModelRef,
  ): Promise<{ readonly binding: ProviderBinding; readonly capabilities: ModelCapabilities }>;
  /** Validate a rewritten request before it is committed or dispatched. */
  validateRequest?(request: ModelRequest): void | Promise<void>;
  execute(request: ModelRequest, options: ModelInvocationOptions): Promise<ModelResponse>;
  generate(request: ModelRequest, options: ModelInvocationOptions): Promise<ModelResponse>;
  stream(request: ModelRequest, options: ModelInvocationOptions): AsyncIterable<ModelStreamEvent>;
}
export interface ModelProvider {
  readonly id: string;
  readonly protocol: ProviderProtocol;
  capabilities(modelId: string): Promise<ModelCapabilities>;
  readonly adapter: ProviderAdapter;
}
export interface ProviderAdapter {
  generate(request: ModelRequest, options: ModelInvocationOptions): Promise<ModelResponse>;
  stream(request: ModelRequest, options: ModelInvocationOptions): AsyncIterable<ModelStreamEvent>;
}
export interface CredentialResolver {
  resolve(profileRef: string): Promise<{ readonly endpoint: string; readonly credentialHandle: string }>;
}
export interface ArtifactReader {
  read(ref: ArtifactRef): Promise<Uint8Array>;
}
export interface ArtifactStore extends ArtifactReader {
  put(content: Uint8Array, mediaType: string): Promise<ArtifactRef>;
}

export type ToolSource =
  | { readonly kind: 'builtin' }
  | { readonly kind: 'custom' | 'plugin' | 'script'; readonly sourceId: string }
  | { readonly kind: 'mcp'; readonly serverId: string; readonly remoteName: string };
export interface ToolDefinition {
  /** Host-assigned identity for a tool implementation registered in a specific scope. */
  readonly scopeKey?: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly outputSchema?: JsonSchema;
  readonly source: ToolSource;
  readonly effects: 'read' | 'idempotent_write' | 'non_idempotent_write';
  readonly supportsIdempotencyKey: boolean;
  readonly supportsReconcile: boolean;
  readonly concurrency: 'parallel' | 'serial_per_run';
  readonly timeoutMs: number;
  /** Bounded cleanup time after abort; omitted tools keep immediate unknown-outcome handling. */
  readonly abortGraceMs?: number;
}
export interface ToolContext {
  readonly actor?: EventMetadata['actor'];
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly runId: RunId;
  readonly agentId: AgentId;
  readonly agentSessionId: AgentSessionId;
  readonly turnId: TurnId;
  readonly attemptId: AttemptId;
  readonly executionKey: string;
  readonly workingDirectory: string;
  readonly checkpointSourceRunId?: string;
  /** Host assignment used to serialize workspace writes within the same directory. */
  readonly workspaceWriteDirectory?: string;
  readonly resources?: readonly string[];
  /** In-memory revisions from successful file tools, scoped to this Run and agent session. */
  readonly fileSnapshots?: Map<string, string>;
  readonly signal: AbortSignal;
  /** Source of the invocation deadline within signal, distinct from Run cancellation. */
  readonly invocationTimeoutSignal?: AbortSignal;
  readonly logger: LoggerPort;
}
export interface LoggerPort {
  info(fields: Readonly<Record<string, JsonValue>>, message: string): void;
  error(fields: Readonly<Record<string, JsonValue>>, message: string): void;
}
export interface ToolHandler {
  resolveResources?(
    input: JsonValue,
    workingDirectory: string,
    target?: { readonly runId: RunId; readonly agentSessionId: AgentSessionId },
  ): Promise<readonly string[]>;
  invoke(input: JsonValue, context: ToolContext): Promise<ToolObservation>;
  reconcile?(
    executionKey: string,
    context: ToolContext,
    input: JsonValue,
  ): Promise<ReconciliationDecision | undefined>;
}
export interface ToolObservation {
  readonly outcome: ToolOutcome;
  readonly effect: 'none' | 'applied' | 'unknown';
  readonly evidenceRef?: string;
}
export interface ToolOutcomeUnknown {
  readonly attemptId: AttemptId;
  readonly reason: string;
  readonly observation?: ToolObservation;
}
export type ToolUnknownDisposition = 'agent_first' | 'worker_stopped';
export interface ToolSnapshot {
  readonly version: string;
  readonly definitions: readonly ToolDefinition[];
}
export interface ToolRegistrationOptions {
  /** Unordered tools keep their insertion order as a prefix. Ordered tools follow by tier and ascending priority. */
  readonly order?: { readonly tier: 'shared' | 'team-variant' | 'tail'; readonly priority?: number };
}
export interface ToolRegistry {
  register(
    definition: ToolDefinition,
    handler: ToolHandler,
    versions?: readonly string[],
    options?: ToolRegistrationOptions,
  ): () => void;
  deactivate(name: string, version: string, scopeKey?: string): void;
  isActive(name: string, version: string, scopeKey?: string): boolean;
  /** Remove the binding after callers that need the old version have drained. */
  release(name: string, version: string, scopeKey?: string): boolean;
  snapshot(config: RunConfig): Promise<ToolSnapshot>;
  resolve(
    name: string,
    version: string,
    scopeKey?: string,
  ): Promise<{ readonly definition: ToolDefinition; readonly handler: ToolHandler }>;
}
export interface ToolBatchInput {
  readonly runId: RunId;
  readonly agentSessionId: AgentSessionId;
  readonly turnId: TurnId;
  readonly assistantMessageId: MessageId;
  readonly signal: AbortSignal;
  readonly onToolWaiting?: (toolName: string, waitingAt: ISODateTime) => void;
  readonly onToolStarted?: (toolName: string, stepCount: number, startedAt: ISODateTime) => void;
}
export type ToolBatchResult =
  | { readonly status: 'settled'; readonly callIds: readonly ToolCallId[] }
  | {
      readonly status: 'interrupted';
      readonly reason: 'timeout' | 'limit';
      readonly callIds: readonly ToolCallId[];
      readonly budget?: BudgetUsage;
    }
  | { readonly status: 'paused'; readonly reason: PauseReason; readonly callIds: readonly ToolCallId[] }
  | { readonly status: 'cancelled'; readonly unresolvedCallIds: readonly ToolCallId[] };
export interface ToolExecutor {
  executeBatch(input: ToolBatchInput, stopReason?: 'timeout' | 'limit'): Promise<ToolBatchResult>;
  recover(input: ToolBatchInput): Promise<ToolBatchResult>;
  settleUnknown?(runId: RunId, turnId: TurnId): Promise<readonly ToolExecution[]>;
}

export type AgentExecutionRole = 'main' | 'worker' | 'planner' | 'search';

export interface ToolPermissionPolicyRequest {
  readonly toolCallId: ToolCallId;
  readonly definition: ToolDefinition;
  readonly argumentsHash: string;
  readonly resources: readonly string[];
  readonly policyVersion: string;
  readonly runId: RunId;
}
export interface ToolPermissionRequest extends ToolPermissionPolicyRequest {
  /** JSON input validated against the frozen tool schema. Hooks receive a deep-frozen snapshot. */
  readonly arguments: JsonValue;
  readonly agentSessionId: AgentSessionId;
  /** Team member ID, omitted for callers without a team membership. */
  readonly memberId?: string;
  readonly role: AgentExecutionRole;
}
export type ToolPermission =
  | { readonly decision: 'allow' }
  // A hook can reject malformed input without claiming an external authorization failure.
  | { readonly decision: 'deny'; readonly reason: string; readonly code?: 'INVALID_ARGUMENTS' }
  | { readonly decision: 'ask'; readonly reason: string };
export type PermissionMode = 'strict' | 'default' | 'full';
export interface ToolPermissionPolicy {
  evaluate(request: ToolPermissionPolicyRequest): Promise<ToolPermission>;
}

export interface HookBinding {
  readonly id: string;
  readonly version: string;
  readonly scopeKey?: string;
}

export interface HookRegistry {
  register(binding: HookBinding, hooks: RuntimeHooks, options?: { readonly active?: boolean }): () => void;
  list(): readonly HookBinding[];
  resolve(binding: HookBinding): RuntimeHooks;
  /** Remove a version after Runs that need it have drained. */
  release(binding: HookBinding): boolean;
}

export type ModelRequestPatch = Pick<ResponsesRequestOptions, 'metadata'>;
type HookResult<T> = T | void | Promise<T | void>;

export interface RuntimeHooks {
  guardCompletion?(
    input: RunCompletionGuardInput,
  ): RunCompletionGuardDecision | Promise<RunCompletionGuardDecision>;
  /** Return a patch to the provider metadata. The request snapshot is isolated. */
  beforeModelRequest?(request: ModelRequest): HookResult<ModelRequestPatch>;
  /** The decision may only tighten the effective permission. */
  evaluateToolPermission?(
    request: ToolPermissionRequest,
    permission: ToolPermission,
  ): HookResult<ToolPermission>;
  /** Replace model-facing text in a settled result. The original result is isolated. */
  formatToolResult?(
    result: ToolResult,
    text: string,
    context?: Pick<ToolContext, 'runId' | 'agentSessionId' | 'signal'>,
  ): HookResult<string>;
}
export interface ToolApprovalRequest {
  readonly approvalId: ApprovalId;
  readonly toolCallId: ToolCallId;
  readonly argumentsHash: string;
  readonly toolVersion: string;
  readonly policyVersion: string;
  readonly resources: readonly string[];
  readonly reason: string;
  readonly expiresAt: ISODateTime;
  readonly operator?: OperatorPrompt;
}
export type OperatorPrompt =
  | { readonly kind: 'text'; readonly prompt: string }
  | { readonly kind: 'external'; readonly prompt: string }
  | {
      readonly kind: 'choice';
      readonly prompt: string;
      readonly options: readonly { readonly id: string; readonly label: string }[];
    };
export type OperatorResponse =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'choice'; readonly optionId: string }
  | { readonly kind: 'external_complete' }
  | { readonly kind: 'cancel' };
export interface ToolApprovalDecision {
  readonly approvalId: ApprovalId;
  readonly toolCallId: ToolCallId;
  readonly approved: boolean;
  readonly decidedBy: string;
  readonly decidedAt: ISODateTime;
  readonly reason: string;
  readonly operatorResponse?: OperatorResponse;
}
export interface ApprovalService {
  notifyPending(approvalId: ApprovalId): Promise<void>;
  resolve(input: ToolApprovalDecision, commandId: CommandId): Promise<void>;
}
export type ReconciliationDecision =
  | { readonly kind: 'completed'; readonly result: ToolResult; readonly evidenceRef: string }
  | { readonly kind: 'not_applied'; readonly evidenceRef: string }
  | { readonly kind: 'abandon_unknown'; readonly acceptedBy: string; readonly reason: string };

export type ToolExecutionStatus =
  | 'requested'
  | 'waiting_approval'
  | 'running'
  | 'retry_wait'
  | 'outcome_unknown'
  | 'settled';
export interface ToolAttempt {
  readonly id: AttemptId;
  readonly toolCallId: ToolCallId;
  readonly stepId: StepId;
  readonly number: number;
  readonly executionKey: string;
  readonly executorInstanceId: string;
  readonly hostEpoch: number;
  readonly startedAt: ISODateTime;
}
export interface ToolExecution {
  readonly runId: RunId;
  readonly turnId: TurnId;
  readonly agentSessionId: AgentSessionId;
  readonly call: ToolCall;
  readonly definition: ToolDefinition | null;
  readonly status: ToolExecutionStatus;
  readonly executionKey: string;
  readonly attempts: readonly ToolAttempt[];
  readonly result?: ToolResult;
  readonly unknownEvidence?: ToolOutcomeUnknown;
  readonly retryGranted?: true;
  readonly retryAt?: ISODateTime;
  readonly lastFailure?: { readonly error: ToolError; readonly effect: 'none' | 'applied' };
  readonly approval?: ToolApprovalState;
}
export type ToolApprovalState =
  | { readonly status: 'pending'; readonly request: ToolApprovalRequest }
  | {
      readonly status: 'approved' | 'denied';
      readonly request: ToolApprovalRequest;
      readonly decision: ToolApprovalDecision;
    };
export interface ToolExecutionReader {
  read(toolCallId: ToolCallId): Promise<ToolExecution>;
  pending(turnId: TurnId): Promise<readonly ToolExecution[]>;
  approval(approvalId: ApprovalId): Promise<ToolApprovalState>;
}

export interface ToolExecutionQuery {
  readonly agentSessionId?: AgentSessionId;
  readonly toolCallId?: ToolCallId;
  readonly after?: EventPosition;
  readonly limit?: number;
}

export interface SettledToolExecution {
  readonly position: EventPosition;
  readonly runId: RunId;
  readonly agentSessionId: AgentSessionId;
  readonly memberId?: string;
  readonly role: AgentExecutionRole;
  readonly toolCallId: ToolCallId;
  readonly toolName: string;
  readonly arguments: Extract<ToolCall['arguments'], { kind: 'json' }> | { readonly kind: 'invalid' };
  readonly result: ToolResult;
  readonly status: 'settled';
}

export interface SettledToolExecutionPage {
  readonly records: readonly SettledToolExecution[];
  readonly nextAfter?: EventPosition;
}

export type ContextPhase = 'core' | 'mode' | 'tools' | 'session' | 'extensions';
export interface PromptSection {
  readonly id: string;
  readonly source: string;
  readonly priority: number;
  readonly authority: 'core' | 'configured_instruction' | 'background';
  readonly text: string;
  readonly required: boolean;
}
export interface BackgroundSection {
  readonly id: string;
  readonly source: string;
  readonly priority: number;
  readonly text: string;
  readonly required: boolean;
  readonly placement?: 'prefix' | 'suffix';
}
export interface ContextContribution {
  readonly providerId: string;
  readonly version: string;
  readonly prompt: readonly PromptSection[];
  readonly background: readonly BackgroundSection[];
  readonly tools: readonly ToolSpec[];
  readonly surface?: SessionSurface;
  readonly relevantTurnIds: readonly TurnId[];
}
export interface ContextRequest {
  readonly preferredInputTokens?: number;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly runId: RunId;
  readonly agentId: AgentId;
  readonly agentSessionId: AgentSessionId;
  readonly turnId: TurnId;
  readonly config: RunConfig;
  readonly signal: AbortSignal;
  readonly pruneToolResults?: boolean;
}
export interface ContextStateSnapshot {
  readonly generation: number;
  readonly throughPosition: EventPosition;
  readonly surface: SessionSurface;
  readonly runState: RunState;
  readonly activeRequest?: PersistedModelRequest;
  readonly historicalRunModes?: Readonly<Record<string, string>>;
  readonly teamReports?: readonly { readonly from: string; readonly text: string }[];
  readonly planSummary?: string;
}
export interface ContextStateReader {
  read(agentSessionId: AgentSessionId, runId: RunId): Promise<ContextStateSnapshot>;
}
export interface ContextProviderInput extends ContextRequest {
  readonly state: ContextStateSnapshot;
  readonly checkpointSourceRunId?: string;
}
export interface ContextProvider {
  readonly id: string;
  readonly version: string;
  readonly phase: ContextPhase;
  readonly priority: number;
  readonly required: boolean;
  readonly timeoutMs: number;
  collect(input: ContextProviderInput): Promise<ContextContribution>;
}
export interface PromptComposer {
  compose(sections: readonly PromptSection[]): { readonly systemPrompt: string; readonly digest: string };
}
export interface BudgetPlan {
  readonly history: HistoryBudget;
  readonly outputTokens: number;
  readonly remainingRunTokens: number;
}
export interface TokenBudgetManager {
  plan(input: {
    readonly capabilities: ModelCapabilities;
    readonly remainingRunTokens: number;
    readonly desiredOutputTokens: number;
    readonly safetyMargin: number;
  }): BudgetPlan;
}
export interface ContextAssembly {
  readonly messages: readonly HistoryMessage[];
  readonly binding: ProviderBinding;
  readonly responses: ResponsesHistoryPlan;
  readonly tools: readonly ToolSpec[];
  readonly model: ModelRef;
  readonly surfaceSeq: number;
  readonly selectedMessageIds: readonly MessageId[];
  readonly omittedMessageIds: readonly MessageId[];
  readonly providerVersions: Readonly<Record<string, string>>;
  readonly estimate: TokenEstimate;
  readonly outputReserve: number;
  readonly contextWindow?: number;
  readonly windowInputTokens?: number;
  readonly assemblyHash: string;
  readonly lastContextReductionSeq?: number;
  readonly warnings: readonly string[];
}
export interface ContextComposer {
  /** A recovered ordinary retry must reuse the previously delivered suffix, including an empty one. */
  assemble(
    input: ContextRequest,
    retryBackground?: readonly BackgroundHistoryMessage[],
  ): Promise<ContextAssembly>;
  rebuildAfterOverflow(input: ContextRequest, previous: PersistedModelRequest): Promise<ContextAssembly>;
  toolResultPresentation?(
    input: ContextRequest,
    contextWindow: number,
    canReadRetainedResult: boolean,
  ): Promise<(result: ToolResult) => ToolOutcome | Promise<ToolOutcome>>;
}

export interface AgentInput {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly runId: RunId;
  readonly agentId: AgentId;
  readonly agentSessionId: AgentSessionId;
  readonly turnId: TurnId;
  readonly inputMessageId: MessageId;
}
export type AgentResult =
  | {
      readonly status: 'completed';
      readonly turnId: TurnId;
      readonly finalMessageId: MessageId;
      readonly usage: Usage;
    }
  | { readonly status: 'paused'; readonly turnId: TurnId; readonly reason: PauseReason }
  | {
      readonly status: 'interrupted';
      readonly turnId: TurnId;
      readonly reason: 'cancelled' | 'timeout' | 'limit';
      readonly unresolvedCallIds: readonly ToolCallId[];
      readonly usage: Usage;
      readonly budget?: BudgetUsage;
    }
  | {
      readonly status: 'failed';
      readonly turnId: TurnId;
      readonly error: RuntimeFailure;
      readonly usage: Usage;
    };
export interface AgentLoop {
  execute(input: AgentInput, signal: AbortSignal): Promise<AgentResult>;
  resume(input: AgentInput, signal: AbortSignal): Promise<AgentResult>;
}
export interface SubmitTask {
  readonly commandId: CommandId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly content: readonly ContentPart[];
  readonly config: RunConfig;
  readonly plannerConfig?: RunConfig;
  readonly workingDirectoryUri?: string;
}
export interface RunLoop {
  submit(input: SubmitTask): Promise<{ readonly runId: RunId; readonly turnId: TurnId }>;
  drive(runId: RunId, signal: AbortSignal): Promise<void>;
  cancel(runId: RunId, commandId: CommandId, reason: string): Promise<void>;
  resume(runId: RunId, commandId: CommandId): Promise<void>;
}
export type Delivery = {
  readonly key: string;
  readonly commandId: string;
  readonly agentSessionId: AgentSessionId;
  readonly memberId: string;
  readonly kind: 'message' | 'steer';
  readonly content: string;
  readonly actor: EventMetadata['actor'];
  readonly status: 'accepted' | 'delivered' | 'undelivered';
  readonly closedAt?: EventPosition;
  readonly position: EventPosition;
};

export interface ModelTokenUsage {
  readonly chargedUsage: Usage;
  readonly reservedTokens: number;
  readonly unknownUsageTokens?: number;
}

export interface WorkerBudgetState extends ModelTokenUsage {
  readonly turnsStarted: number;
}

export const deliveryOutcomes = [
  'completed',
  'partial',
  'needs_input',
  'blocked',
  'unverified',
  'failed',
] as const;
export type DeliveryOutcome = (typeof deliveryOutcomes)[number];

export interface RunState extends ModelTokenUsage {
  readonly deliveryOutcome?: DeliveryOutcome;
  readonly deliveries?: readonly Delivery[];
  readonly runId: RunId;
  readonly status: RunStatus;
  readonly pauseReason?: PauseReason;
  readonly pluginBlock?: PluginVersionBlock;
  readonly completionGuardReason?: string;
  readonly completionWarning?: CompletionWarning;
  readonly continuationTurnsUsed?: number;
  readonly lastRunSeq: number;
  readonly throughPosition: EventPosition;
  readonly activeTurnIds: readonly TurnId[];
  readonly blockedTurnIds: readonly TurnId[];
  readonly unresolvedCallIds: readonly ToolCallId[];
  readonly modelAttempts: number;
  readonly toolCallsStarted: number;
  readonly stepsStarted: number;
  readonly unknownUsageRequests?: number;
  readonly turnsStarted?: number;
  readonly workerBudgets?: Readonly<Record<string, WorkerBudgetState>>;
  readonly deadlineAt?: ISODateTime;
}
interface RunPluginBlock {
  readonly code: string;
  readonly message: string;
}
export interface PluginVersionBlock extends RunPluginBlock {
  readonly code: 'PLUGIN_VERSION_UNAVAILABLE' | 'RUN_RESOURCE_UNAVAILABLE';
}
export interface RunStopDetails {
  readonly pauseReason?: string | undefined;
  readonly pluginBlock?: RunPluginBlock | undefined;
}
export interface RuntimeStateReader {
  run(runId: RunId): Promise<RunState>;
  resumePreference?(runId: RunId, turnId?: TurnId): Promise<'automatic' | 'deferred' | null>;
  team?(runId: RunId): Promise<TeamState | null>;
  searches?(runId: RunId): Promise<readonly SearchTreeState[]>;
  turn(turnId: TurnId): Promise<Turn>;
  turns(runId: RunId): Promise<readonly Turn[]>;
  ownedAgentSessions(runId: RunId): Promise<readonly AgentSession[]>;
  turnResult(turnId: TurnId): Promise<AgentResult | null>;
  steps(turnId: TurnId): Promise<readonly Step[]>;
  modelAttempts(turnId: TurnId): Promise<readonly ModelAttemptState[]>;
  pendingTools(turnId: TurnId): Promise<readonly ToolExecution[]>;
}
export type ModelAttemptState = { readonly request: PersistedModelRequest; readonly stepId: StepId } & (
  | { readonly status: 'requested' }
  | { readonly status: 'responded'; readonly response: ModelResponse; readonly assistant: AssistantMessage }
  | {
      readonly status: 'failed';
      readonly error: ModelError;
      readonly chargedUsage?: Usage;
      readonly retryAt?: ISODateTime;
    }
);
export type RunCompletionDecisionKind = 'complete' | 'continue' | 'pause' | 'fail' | 'cancel' | 'branch';
export interface RunCompletionGuardInput {
  readonly runId: RunId;
  readonly agentSessionId: AgentSessionId;
  readonly turnId: TurnId;
  readonly signal: AbortSignal;
}
export type RunCompletionGuardDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'wait'; readonly reason: string }
  | { readonly kind: 'continue'; readonly reason: string; readonly input: string };
export interface CompletionWarning {
  readonly code: 'judge_unavailable' | 'judge_incomplete';
  readonly message: string;
}

export type RunCompletionDecision =
  | { readonly kind: 'complete'; readonly reason?: string; readonly warning?: CompletionWarning }
  | {
      readonly kind: 'fail';
      readonly reason?: string;
      readonly code?: 'COMPLETION_UNVERIFIED' | 'COMPLETION_BLOCKED';
    }
  | { readonly kind: 'pause' | 'cancel'; readonly reason?: string }
  | { readonly kind: 'continue'; readonly reason: string; readonly input: string }
  | {
      readonly kind: 'branch';
      readonly trigger: 'consecutive_failures' | 'stagnation';
      readonly reason: string;
      readonly goal: string;
      readonly input?: string;
      readonly hypotheses?: readonly SearchHypothesisSeed[];
    };
export interface RunCompletionContext {
  readonly runId: RunId;
  readonly agentSessionId: AgentSessionId;
  readonly turnId: TurnId;
  readonly continuationTurnsUsed: number;
  readonly completionContinuation?: boolean;
  readonly maxContinuationTurns: number;
  readonly searchesUsed?: number;
  readonly config: RunConfig;
  readonly surface?: SessionSurface;
  readonly plan?: TeamPlanState;
  readonly teamReport?: string;
}
export interface RunCompletionPolicy {
  decide(
    state: RunState,
    result: AgentResult,
    context?: RunCompletionContext,
  ):
    | RunCompletionDecisionKind
    | RunCompletionDecision
    | Promise<RunCompletionDecisionKind | RunCompletionDecision>;
}

export interface HostOwnership {
  readonly instanceId: string;
  readonly epoch: number;
  release(): Promise<void>;
}
export interface HostOwnershipPort {
  acquire(workspaceId: WorkspaceId, rootUri: string): Promise<HostOwnership>;
}
export interface StorageLifecycle {
  open(workspaceRoot: string): Promise<void>;
  migrate(): Promise<void>;
  verify(): Promise<{ readonly sqliteVersion: string; readonly quickCheck: string }>;
  backup(destination: string): Promise<{ readonly through: EventPosition; readonly manifestPath: string }>;
  close(): Promise<void>;
}

export type RuntimeCommand =
  | { readonly type: 'workspace.create'; readonly rootUri: string }
  | {
      readonly type: 'session.queue';
      readonly sessionId: SessionId;
      readonly replace?:
        | {
            readonly revision: string;
            readonly items: readonly { readonly id: string; readonly text: string }[];
          }
        | undefined;
    }
  | { readonly type: 'run.withdraw'; readonly runId: RunId; readonly steeringId: string }
  | { readonly type: 'session.create'; readonly workspaceId: WorkspaceId; readonly title: string }
  | { readonly type: 'workspace.query' }
  | { readonly type: 'session.query'; readonly sessionId: SessionId }
  | { readonly type: 'run.query'; readonly runId: RunId }
  | { readonly type: 'surface.query'; readonly agentSessionId: AgentSessionId }
  | { readonly type: 'context.query'; readonly runId: RunId }
  | { readonly type: 'host.status'; readonly tui?: 'open' | 'exit' }
  | {
      readonly type: 'host.shutdown';
      readonly expectedEpoch?: number;
      readonly ifIdle?: boolean;
      readonly unattendedPid?: number;
    }
  | { readonly type: 'run.submit'; readonly input: Omit<SubmitTask, 'commandId'> }
  | { readonly type: 'run.cancel'; readonly runId: RunId; readonly reason: string }
  | { readonly type: 'run.resume'; readonly runId: RunId }
  | { readonly type: 'tool.approval.resolve'; readonly decision: ToolApprovalDecision }
  | {
      readonly type: 'tool.reconcile';
      readonly toolCallId: ToolCallId;
      readonly decision: ReconciliationDecision;
    };
export interface ProtocolRequest {
  readonly protocolVersion: 1;
  readonly requestId: string;
  readonly commandId: CommandId;
  readonly command: RuntimeCommand;
}
export type HostSubmitInput = Omit<SubmitTask, 'commandId' | 'config' | 'plannerConfig'> & {
  readonly config?: Partial<
    Omit<
      RunConfig,
      | 'model'
      | 'executionPolicy'
      | 'remoteInitiated'
      | 'nonInteractive'
      | 'providerBinding'
      | 'contextExtensions'
      | 'toolSnapshot'
      | 'pluginBindings'
      | 'checkpoint'
      | 'reasoningResolution'
      | 'workerReasoningDefaults'
      | 'workerModel'
      | 'summaryFallback'
      | 'workerLimits'
      | 'limits'
      | 'retry'
      | 'runtimeOverrides'
    >
  > & {
    readonly model?: Omit<ModelRef, 'providerSnapshot' | 'providerDefault'>;
    readonly limits?: Partial<RuntimeLimits>;
    readonly retry?: Partial<RetryPolicy>;
  };
  readonly skillRefs?: readonly string[];
  readonly model?: Omit<ModelRef, 'providerSnapshot' | 'providerDefault'>;
  readonly profile?: string;
  readonly workerProfile?: string;
  readonly taskProfile?: string;
  readonly planner?: PlannerConfig;
  readonly teamHint?: TeamHintConfig;
  readonly teamPreset?: string;
  readonly permissionMode?: PermissionMode;
  readonly nonInteractive?: boolean;
};
export type BoardAction =
  | { readonly kind: 'artifacts_list'; readonly offset?: number }
  | { readonly kind: 'artifacts_verify'; readonly id: string }
  | {
      readonly kind: 'artifacts_export';
      readonly id: string;
      readonly index: number;
      readonly offset: number;
    }
  | {
      readonly kind: 'approval';
      readonly approvalId: ApprovalId;
      readonly toolCallId: ToolCallId;
      readonly approved: boolean;
      readonly reason: string;
    }
  | { readonly kind: 'planner_hint'; readonly agentSessionId: AgentSessionId; readonly content: string }
  | { readonly kind: 'stop_worker'; readonly memberId: string; readonly reason: string };

export type HostCommand =
  | Exclude<RuntimeCommand, { readonly type: 'run.submit' | 'tool.approval.resolve' }>
  | {
      readonly type: 'agent.message';
      readonly runId: RunId;
      readonly agentSessionId: AgentSessionId;
      readonly content: string;
    }
  | {
      readonly type: 'agent.followup';
      readonly runId: RunId;
      readonly agentSessionId: AgentSessionId;
      readonly content: string;
    }
  | { readonly type: 'session.mode.select'; readonly sessionId: SessionId; readonly modeRef: string }
  | {
      readonly type: 'run.steer';
      readonly memberId?: string;
      readonly runId: RunId;
      readonly content: string;
      readonly agentSessionId?: AgentSessionId;
    }
  | {
      readonly type: 'session.btw';
      readonly sessionId: SessionId;
      readonly question: string;
      readonly agentSessionId?: AgentSessionId;
    }
  | {
      readonly type: 'session.history';
      readonly sessionId: SessionId;
      readonly agentSessionId?: AgentSessionId;
      readonly through?: EventPosition;
      readonly before?: EventPosition;
      readonly limit: number;
    }
  | {
      readonly type: 'session.history.message';
      readonly sessionId: SessionId;
      readonly agentSessionId?: AgentSessionId;
      readonly position: EventPosition;
      readonly offset: number;
    }
  | { readonly type: 'run.model'; readonly runId: RunId }
  | { readonly type: 'run.summary'; readonly runId: RunId; readonly usage?: boolean }
  | { readonly type: 'run.timeline'; readonly runId: RunId; readonly after: EventPosition }
  | {
      readonly type: 'board.action';
      readonly runId: RunId;
      readonly grant: string;
      readonly action: BoardAction;
    }
  | { readonly type: 'run.submit'; readonly input: HostSubmitInput }
  | { readonly type: 'team.query'; readonly runId: RunId }
  | { readonly type: 'team.inbox'; readonly runId: RunId; readonly memberId?: string }
  | {
      readonly type: 'tool.approval.resolve';
      readonly decision: Omit<ToolApprovalDecision, 'decidedAt' | 'decidedBy' | 'operatorResponse'> &
        Partial<Pick<ToolApprovalDecision, 'decidedAt' | 'decidedBy'>>;
      readonly resume?: boolean;
    }
  | {
      readonly type: 'operator.respond';
      readonly runId: RunId;
      readonly requestId: ApprovalId;
      readonly response: OperatorResponse;
    }
  | { readonly type: 'session.usage'; readonly sessionId: SessionId }
  | {
      readonly type: 'session.update';
      readonly sessionId: SessionId;
      readonly title?: string;
      readonly folder?: SessionFolder;
    }
  | {
      readonly type: 'session.list';
      readonly folder?: SessionFolder | 'all';
      readonly search?: string;
      readonly workspaceId?: WorkspaceId;
      readonly limit?: number;
      readonly offset?: number;
    }
  | {
      readonly type: 'session.export';
      readonly sessionId: SessionId;
      readonly after?: EventPosition;
      readonly through?: EventPosition;
      readonly limit?: number;
    }
  | {
      readonly type: 'surface.compact';
      readonly runId: RunId;
      readonly throughTurnId?: TurnId;
      readonly summary?: string;
    }
  | {
      readonly type: 'run.progress';
      readonly runId: RunId;
      readonly after: EventPosition;
      readonly limit: number;
      readonly interactive?: boolean;
    };
export interface MemberScope {
  readonly sessionIds?: readonly string[];
  readonly agentTargets?: readonly string[];
}

export interface WebProviderBinding {
  readonly id: string;
  readonly revision: string;
  readonly modelId: string;
  readonly protocol: ProviderProtocol;
  readonly baseURL: string;
  readonly apiKey: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly modeRef: string;
  readonly maxTotalTokens: number;
}

export type HostProtocolRequest = Omit<ProtocolRequest, 'command'> & {
  readonly actor?: MemberActor;
  readonly memberScope?: MemberScope;
  readonly webProvider?: WebProviderBinding;
  readonly command: HostCommand;
};

export interface SessionDetails extends Session {
  readonly member?: {
    readonly id: string;
    readonly agentSessionId: string;
    readonly parentSessionId: string;
  };
  readonly runCount: number;
  readonly turnCount: number;
  readonly stepCount: number;
  readonly cursor: string;
  readonly mainTurn?: Pick<Turn, 'ordinal' | 'status'>;
  readonly latestRun?: Pick<RunStopDetails, 'pauseReason'> & { readonly id: string; readonly status: string };
  readonly todos: readonly TodoItem[];
}

export type SessionFolder = 'active' | 'archived' | 'removed';
export interface SessionListItem {
  readonly folder?: SessionFolder | undefined;
  readonly id: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly modeRef?: string | undefined;
  readonly firstUserMessage?: string | undefined;
  readonly runCount: number;
  readonly latestRunId?: string | undefined;
  readonly latestRunStatus?: string | undefined;
}

export type SessionHistoryMessage = {
  readonly actor?: MemberActor;
  readonly steering?: true;
  readonly id: string;
  readonly runId: string;
  readonly position: string;
  readonly role: 'user' | 'assistant' | 'tool' | 'thinking';
  readonly text: string;
  readonly requestId?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly toolStatus?: ToolOutcome['status'];
  readonly toolArguments?: string;
  readonly toolOutput?: string;
  readonly toolData?: JsonValue;
  readonly error?: { readonly code: string; readonly message?: string };
  readonly nextOffset?: number;
};

export type SessionHistoryPage = {
  readonly through: EventPosition;
  readonly messages: readonly SessionHistoryMessage[];
  readonly nextBefore?: string;
};

export interface SessionExportRecord {
  readonly position: string;
  readonly ts: string;
  readonly sessionId: string;
  readonly runId: string | null;
  readonly agentId: string | null;
  readonly agentRole: 'main' | 'worker';
  readonly memberId?: string | undefined;
  readonly kind: string;
  readonly payload: unknown;
}

export interface SessionExportPage {
  readonly sessionId: string;
  readonly records: readonly SessionExportRecord[];
  readonly nextAfter?: string | undefined;
  readonly through: EventPosition;
}

type RunEventPage = Pick<RunStopDetails, 'pluginBlock'> & {
  readonly deliveryOutcome?: DeliveryOutcome | undefined;
  readonly runId: string;
  readonly status: string;
  readonly completionGuardReason?: string | undefined;
  readonly completionWarning?: CompletionWarning | undefined;
  readonly events: readonly { readonly type: string; readonly position: EventPosition }[];
};

/** Older Hosts may report only part of a live sample. The record key identifies its member. */
export type RunProgressLiveAgent = {
  readonly [Key in keyof LiveAgentTelemetry]?: LiveAgentTelemetry[Key] | undefined;
};

export type RunProgressApproval = Pick<ToolApprovalRequest, 'resources' | 'reason' | 'expiresAt'> & {
  readonly operator?: OperatorPrompt | undefined;
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly memberId?: string | undefined;
};

export type RunProgressPage = RunEventPage &
  Pick<RunStopDetails, 'pauseReason'> & {
    readonly cursor: EventPosition;
    readonly through?: EventPosition | undefined;
    readonly hasMore: boolean;
    readonly draft?:
      | { readonly requestId: string; readonly revision: number; readonly text: string }
      | undefined;
    readonly liveAgents?: Readonly<Record<string, RunProgressLiveAgent>> | undefined;
    readonly telemetry?: Readonly<Record<string, AgentContextMetricsUpdate>> | undefined;
    readonly pendingApprovals?: readonly RunProgressApproval[] | undefined;
  };

export type RunTimelinePage = RunEventPage & {
  readonly nextAfter?: EventPosition | undefined;
};

export type ProtocolReply =
  | { readonly requestId: string; readonly ok: true; readonly result: JsonValue }
  | {
      readonly requestId: string;
      readonly ok: false;
      readonly error: Pick<RuntimeFailure, 'code' | 'message' | 'retryable'>;
    };
export type RuntimeNotification =
  | { readonly type: 'committed'; readonly cursor: EventPosition }
  | { readonly type: 'provisional_model'; readonly event: ModelStreamEvent }
  | { readonly type: 'resync_required'; readonly cursor: EventPosition };
export interface RuntimeSubscription {
  subscribe(after: EventPosition, signal: AbortSignal): AsyncIterable<RuntimeNotification>;
}
