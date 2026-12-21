import { z } from 'zod';
import {
  contextExtensionRefPattern,
  isLoopbackProviderEndpoint,
  MAX_RUN_PROGRESS_PAGE_SIZE,
  MAX_SESSION_EXPORT_LIMIT,
  MAX_SESSION_HISTORY_PAGE_SIZE,
  MAX_SESSION_LIST_LIMIT,
  RuntimeError,
  validatePlannerConfig,
  validateTeamConfig,
} from '@saturn-universe/core';
import type {
  HostProtocolRequest,
  Id,
  PlannerConfig,
  ProtocolReply,
  TeamConfig,
} from '@saturn-universe/core';
import { encodeIpcFrame, maxFrameBytes } from './ipc-framing.js';
import { memberActorSchema, eventPositionSchema as position } from './wire-shapes.js';
import type { Assert, Equal, Wire } from './wire-shapes.js';

export { encodeIpcFrame, IpcFrameReader, maxFrameBytes, maxReplyBodyBytes } from './ipc-framing.js';
export * from './command-error.js';
export {
  parseSessionExportResult,
  parseSessionListResult,
  parseSessionSummaryResult,
} from './session-results.js';
export type { SessionSummary, SessionUsageReport, SessionUsageResult } from './session-results.js';
export {
  encodeRunProgressLiveAgent,
  parseRunProgressResult,
  restoreRunProgressActivities,
} from './run-event-results.js';
export type { RunQueryResult, ToolReconciliationPreview } from './run-query-result.js';
export {
  parseHostStatusResult,
  pluginCommandSchema,
  type PluginCommandSummary,
  modeWebWorkspaceSchema,
  parseModeWebWorkspace,
} from './host-status.js';
export { validHostCommandResult, type HostCommandResults } from './host-results.js';
export type { TeamInboxResult, TeamQueryResult } from './team-results.js';
export type {
  HostMcpServerSummary,
  HostProfileSummary,
  HostStatusFields,
  HostStatusSnapshot,
} from './host-status.js';
export type { ModelDisplay } from './wire-shapes.js';
export type { MemberScope } from '@saturn-universe/core';
export * from './endpoint.js';
export type {
  AgentContextMetrics,
  BranchWorkspaceHandleLike,
  HostSandboxStatus,
  LiveAgentTelemetry,
  ModeSummary,
  PermissionMode,
  PlannerConfig,
  ProtocolReply,
  ProtocolRequest,
  RunCompletionContext,
  RunCompletionDecision,
  RunCompletionDecisionKind,
  RunContinuationConfig,
  RunProgressApproval,
  RunProgressLiveAgent,
  RunProgressPage,
  RunTimelinePage,
  RuntimeCommand,
  SandboxBackendKind,
  SandboxConfig,
  SandboxFallbackPolicy,
  SandboxNetworkMode,
  SandboxReadonlyMount,
  SandboxResourceLimits,
  SandboxRetentionMode,
  SandboxRetentionPolicy,
  SandboxScopeKind,
  SearchBranchState,
  SearchHypothesisSeed,
  SearchTreeState,
  SearchWorkspaceKind,
  SessionDetails,
  SessionExportPage,
  SessionExportRecord,
  SessionHistoryMessage,
  SessionHistoryPage,
  SessionListItem,
  SessionUsageBucket,
  SessionUsageCounts,
  TeamHintConfig,
  TeamPlanState,
  TeamState,
  TerminalRunStatus,
  TodoItem,
  TodoStatus,
  TreeSearchConfig,
  TreeSearchTrigger,
  WorkerSandboxProfile,
  WorkspaceSnapshotPort,
} from '@saturn-universe/core';
export {
  contextExtensionRefPattern,
  DEFAULT_MODE_REF,
  DEFAULT_SESSION_EXPORT_LIMIT,
  DEFAULT_SESSION_LIST_LIMIT,
  isEventPosition,
  isTerminalRunEventType,
  isTerminalRunStatus,
  matchesModeSelector,
  MAX_RUN_PROGRESS_PAGE_SIZE,
  MAX_SESSION_HISTORY_PAGE_SIZE,
  mergeAgentContextMetrics,
  modeSelectorPattern,
  resolveModeSelector,
  validatePlannerConfig,
} from '@saturn-universe/core';

const id = z.string().min(1).max(200);
const brandedId = <K extends string>() => id.transform((value) => value as Id<K>);
const positive = z.number().int().positive().safe();
const nonnegative = z.number().int().nonnegative().safe();
const schema = z.record(z.string(), z.json());
const model = z.strictObject({ providerId: id, modelId: id, profileRef: id });
const responses = z.strictObject({
  storage: z.literal('local_stateless'),
  reasoning: z
    .strictObject({
      effort: z.string().optional(),
      summary: z.string().optional(),
      context: z.string().optional(),
    })
    .optional(),
  parallelToolCalls: z.boolean().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  extensionOptions: schema.optional(),
});
const team = z.strictObject({
  rootId: id.optional(),
  members: z.array(
    z.strictObject({
      id,
      parent: id,
      task: z.string(),
      sandboxProfile: z.enum(['default', 'readonly', 'build']).optional(),
      workSubpath: z.string().optional(),
      modeRef: id.optional(),
      providerId: id.optional(),
      modelId: id.optional(),
      limits: z
        .strictObject({ maxTotalTokens: nonnegative.optional(), maxTurns: nonnegative.optional() })
        .optional(),
    }),
  ),
  concurrency: positive.optional(),
});
const teamHint = z.strictObject({
  force: z.boolean().optional(),
  concurrency: positive.optional(),
  maxMembers: positive.optional(),
});
const searchTrigger = z.enum(['planning_phase', 'consecutive_failures', 'stagnation', 'model_fork']);
const search = z.strictObject({
  mode: z.enum(['off', 'selective']),
  triggers: z.array(searchTrigger).optional(),
  branchFactor: positive.optional(),
  maxRollouts: positive.optional(),
  maxDepth: positive.optional(),
  concurrency: positive.optional(),
  maxBudgetRatio: z.number().gt(0).lte(1).optional(),
  maxBranchSteps: positive.optional(),
  isolation: z.enum(['readonly', 'isolated']).optional(),
  maxCopyBytes: positive.optional(),
});
const planner = z.strictObject({
  mode: z.enum(['auto', 'force_team']),
  maxMembers: positive.optional(),
  concurrency: positive.optional(),
  search: search.optional(),
});
const continuation = z.strictObject({
  enabled: z.boolean().optional(),
  maxTurns: z.number().int().nonnegative().safe().optional(),
});
const ratio = z.number().gt(0).lte(1);
const emptyRatio = z.number().gte(0).lte(1);
const compaction = z.strictObject({
  enabled: z.boolean().optional(),
  thresholdRatio: ratio.optional(),
  maxHeadroomTokens: nonnegative.optional(),
  headroomRatio: emptyRatio.optional(),
  minRecentSteps: nonnegative.optional(),
  tailWindowRatio: emptyRatio.optional(),
  preflightWindowRatio: ratio.optional(),
  maxHalvings: nonnegative.optional(),
  minPrefixChars: nonnegative.optional(),
  summaryTimeoutMs: positive.optional(),
});

const config = z.strictObject({
  modeRef: id,
  model: model.optional(),
  policyVersion: id,
  toolSetVersion: id,
  streamText: z.boolean().optional(),
  workerReasoningEffort: id.optional(),
  disabledMcpServers: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  disabledSkills: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  limits: z
    .strictObject({
      maxModelAttempts: nonnegative,
      maxToolCalls: nonnegative,
      maxSteps: nonnegative,
      maxTotalTokens: nonnegative,
      maxTurns: nonnegative.optional(),
      subagentMaxModelAttempts: nonnegative.optional(),
      wallTimeMs: positive.optional(),
      subagentWallTimeMs: positive.optional(),
      modelTimeoutMs: positive,
      streamIdleTimeoutMs: positive.optional(),
      requestTotalTimeoutMs: positive.optional(),
      toolTimeoutMs: positive,
      shellTimeoutMs: positive.optional(),
      maxParallelTools: positive,
    })
    .partial(),
  retry: z
    .strictObject({
      modelMaxAttemptsPerCall: positive,
      toolMaxAttemptsPerCall: positive,
      toolOutcomePolicy: z.enum(['agent_first', 'manual_review']),
      baseDelayMs: positive,
      maxDelayMs: positive,
      transportBaseDelayMs: positive.optional(),
      transportMaxDelayMs: positive.optional(),
    })
    .partial()
    .refine(
      ({ baseDelayMs, maxDelayMs }) =>
        baseDelayMs === undefined || maxDelayMs === undefined || baseDelayMs <= maxDelayMs,
    ),
  compaction: compaction.optional(),
  responses,
  team: team.optional(),
  teamMaxDepth: positive.optional(),
  agentDepth: nonnegative.optional(),
  teamAsyncCoordinator: z.boolean().optional(),
  teamAsyncWorkers: z.boolean().optional(),
  coordinatorPollIntervalMs: nonnegative.optional(),
  workerSoftCheckpointMs: nonnegative.optional(),
  workerSoftCheckpointOnce: z.literal(true).optional(),
  teamMaxActiveDepth1: positive.optional(),
  teamDefaultConcurrency: positive.optional(),
  teamMaxConcurrency: positive.optional(),
  teamHint: teamHint.optional(),
  planner: planner.optional(),
  continuation: continuation.optional(),
  search: search.optional(),
});
const artifact = z
  .strictObject({
    artifactId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mediaType: id.regex(/^\S+$/),
    byteLength: z.number().int().nonnegative().safe(),
  })
  .refine((value) => value.artifactId === `sha256:${value.sha256}`);
const content = z.array(
  z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('text'), text: z.string() }),
    z.strictObject({ type: z.literal('image'), artifact, alt: z.string().optional() }),
    z.strictObject({ type: z.literal('file'), artifact, name: id }),
  ]),
);
const failure = z.strictObject({ code: id, message: z.string(), retryable: z.boolean() });
const toolResult = z.strictObject({
  toolCallId: brandedId<'tool-call'>(),
  effect: z.enum(['none', 'applied', 'unknown']),
  evidenceRef: z.string().optional(),
  unknownDisposition: z.enum(['agent_first', 'worker_stopped']).optional(),
  outcome: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('success'), content, data: z.json().optional() }),
    z.strictObject({
      status: z.enum(['error', 'denied', 'cancelled']),
      error: failure,
      data: z.json().optional(),
    }),
  ]),
});

export function parseReconciliationToolResult(value: unknown) {
  const result = toolResult.safeParse(value);
  return result.success ? result.data : undefined;
}

const decision = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('completed'), result: toolResult, evidenceRef: id }),
  z.strictObject({ kind: z.literal('not_applied'), evidenceRef: id }),
  z.strictObject({ kind: z.literal('abandon_unknown'), acceptedBy: id, reason: z.string() }),
]);
const commandSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('surface.compact'),
    runId: brandedId<'run'>(),
    throughTurnId: brandedId<'turn'>().optional(),
    summary: z.string().trim().min(1).max(4096).optional(),
  }),
  z.strictObject({ type: z.literal('session.usage'), sessionId: brandedId<'session'>() }),
  z
    .strictObject({
      type: z.literal('session.update'),
      expectedTitle: z.string().max(256).optional(),
      sessionId: brandedId<'session'>(),
      title: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .regex(/^[^\x00-\x1f\x7f]+$/)
        .optional(),
      folder: z.enum(['active', 'archived', 'removed']).optional(),
    })
    .refine(({ title, folder }) => title !== undefined || folder !== undefined),
  z.strictObject({
    type: z.literal('session.list'),
    modeRef: z.string().max(129).regex(contextExtensionRefPattern).optional(),
    folder: z.enum(['active', 'archived', 'removed', 'all']).optional(),
    search: z.string().trim().max(256).optional(),
    workspaceId: brandedId<'workspace'>().optional(),
    limit: z.number().int().min(1).max(MAX_SESSION_LIST_LIMIT).optional(),
    offset: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    type: z.literal('session.export'),
    sessionId: brandedId<'session'>(),
    after: position.optional(),
    through: position.optional(),
    limit: z.number().int().min(1).max(MAX_SESSION_EXPORT_LIMIT).optional(),
  }),
  z.strictObject({
    type: z.literal('run.progress'),
    runId: brandedId<'run'>(),
    after: position,
    limit: z.number().int().min(1).max(MAX_RUN_PROGRESS_PAGE_SIZE),
    interactive: z.boolean().optional(),
    subscribe: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('session.queue'),
    sessionId: brandedId<'session'>(),
    replace: z
      .strictObject({
        revision: id,
        items: z
          .array(
            z.strictObject({
              id: z.string().uuid(),
              text: z
                .string()
                .min(1)
                .max(131072)
                .refine((s) => !!s.trim() && !s.trimStart().startsWith('/')),
            }),
          )
          .max(64)
          .refine((items) => new Set(items.map((i) => i.id)).size === items.length),
      })
      .optional(),
  }),
  z.strictObject({
    type: z.literal('run.withdraw'),
    runId: brandedId<'run'>(),
    steeringId: z.string().uuid(),
  }),
  z.strictObject({ type: z.literal('workspace.create'), rootUri: z.string().min(1) }),
  z.strictObject({
    type: z.literal('session.create'),
    workspaceId: brandedId<'workspace'>(),
    title: z.string().min(1).max(1000),
  }),
  z.strictObject({ type: z.literal('workspace.query') }),
  z.strictObject({ type: z.literal('session.query'), sessionId: brandedId<'session'>() }),
  z.strictObject({
    type: z.literal('session.mode.select'),
    sessionId: brandedId<'session'>(),
    modeRef: z.string().trim().min(1).max(129),
  }),
  z.strictObject({
    type: z.literal('session.btw'),
    sessionId: brandedId<'session'>(),
    agentSessionId: brandedId<'agent-session'>().optional(),
    question: z.string().trim().min(1),
  }),
  z.strictObject({
    type: z.literal('session.history'),
    sessionId: brandedId<'session'>(),
    agentSessionId: brandedId<'agent-session'>().optional(),
    through: position.optional(),
    before: position.optional(),
    limit: z.number().int().min(1).max(MAX_SESSION_HISTORY_PAGE_SIZE),
  }),
  z.strictObject({
    type: z.literal('session.history.message'),
    sessionId: brandedId<'session'>(),
    agentSessionId: brandedId<'agent-session'>().optional(),
    position,
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  z.strictObject({ type: z.literal('run.model'), runId: brandedId<'run'>() }),
  z.strictObject({
    type: z.literal('run.summary'),
    runId: brandedId<'run'>(),
    usage: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal('run.timeline'), runId: brandedId<'run'>(), after: position }),
  z.strictObject({ type: z.literal('run.query'), runId: brandedId<'run'>() }),
  z.strictObject({ type: z.literal('team.query'), runId: brandedId<'run'>() }),
  z.strictObject({ type: z.literal('team.inbox'), runId: brandedId<'run'>(), memberId: id.optional() }),
  z.strictObject({ type: z.literal('surface.query'), agentSessionId: brandedId<'agent-session'>() }),
  z.strictObject({ type: z.literal('context.query'), runId: brandedId<'run'>() }),
  z.strictObject({ type: z.literal('host.status'), tui: z.enum(['open', 'exit']).optional() }),
  z.strictObject({
    type: z.literal('host.shutdown'),
    expectedEpoch: z.number().int().positive().optional(),
    ifIdle: z.boolean().optional(),
    unattendedPid: z.number().int().positive().optional(),
  }),
  z.strictObject({
    type: z.literal('run.submit'),
    autoTitle: z.string().min(1).max(256).optional(),
    input: z.strictObject({
      workspaceId: brandedId<'workspace'>(),
      sessionId: brandedId<'session'>(),
      content: content.min(1),
      config: config.partial().optional(),
      model: model.optional(),
      profile: id.optional(),
      workerProfile: id.optional(),
      taskProfile: id.optional(),
      skillRefs: z.array(z.string().regex(contextExtensionRefPattern)).max(16).optional(),
      workingDirectoryUri: z.string().optional(),
      planner: planner.optional(),
      teamHint: teamHint.optional(),
      teamPreset: id.optional(),
      permissionMode: z.enum(['strict', 'default', 'full']).optional(),
      nonInteractive: z.boolean().optional(),
    }),
  }),
  z.strictObject({ type: z.literal('run.cancel'), runId: brandedId<'run'>(), reason: z.string() }),
  z.strictObject({
    type: z.literal('agent.message'),
    runId: brandedId<'run'>(),
    agentSessionId: brandedId<'agent-session'>(),
    content: z.string().refine((s) => s.trim().length > 0),
  }),
  z.strictObject({
    type: z.literal('agent.followup'),
    runId: brandedId<'run'>(),
    agentSessionId: brandedId<'agent-session'>(),
    content: z.string().refine((s) => s.trim().length > 0),
  }),
  z.strictObject({
    type: z.literal('run.steer'),
    memberId: id.optional(),
    runId: brandedId<'run'>(),
    agentSessionId: brandedId<'agent-session'>().optional(),
    content: z.string().refine((s) => s.trim().length > 0),
  }),
  z.strictObject({ type: z.literal('run.resume'), runId: brandedId<'run'>() }),
  z.strictObject({
    type: z.literal('board.action'),
    runId: brandedId<'run'>(),
    grant: z.string().uuid(),
    action: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('artifacts_list'),
        offset: z.number().int().nonnegative().optional(),
      }),
      z.strictObject({ kind: z.literal('artifacts_verify'), id: z.string().regex(/^[a-f0-9]{64}$/) }),
      z.strictObject({
        kind: z.literal('artifacts_export'),
        id: z.string().regex(/^[a-f0-9]{64}$/),
        index: z.number().int().nonnegative(),
        offset: z.number().int().nonnegative(),
      }),
      z.strictObject({
        kind: z.literal('approval'),
        approvalId: brandedId<'approval'>(),
        toolCallId: brandedId<'tool-call'>(),
        approved: z.boolean(),
        reason: z.string().max(4096),
      }),
      z.strictObject({
        kind: z.literal('planner_hint'),
        agentSessionId: brandedId<'agent-session'>(),
        content: z.string().trim().min(1).max(32768),
      }),
      z.strictObject({
        kind: z.literal('stop_worker'),
        memberId: id,
        reason: z.string().trim().min(1).max(4000),
      }),
    ]),
  }),
  z.strictObject({
    type: z.literal('tool.approval.resolve'),
    resume: z.boolean().optional(),
    decision: z.strictObject({
      approvalId: brandedId<'approval'>(),
      toolCallId: brandedId<'tool-call'>(),
      approved: z.boolean(),
      decidedBy: id.optional(),
      decidedAt: z.string().datetime().optional(),
      reason: z.string(),
    }),
  }),
  z.strictObject({
    type: z.literal('operator.respond'),
    runId: brandedId<'run'>(),
    requestId: brandedId<'approval'>(),
    response: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('text'), text: z.string().trim().min(1).max(8192) }),
      z.strictObject({ kind: z.literal('choice'), optionId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/) }),
      z.strictObject({ kind: z.literal('external_complete') }),
      z.strictObject({ kind: z.literal('cancel') }),
    ]),
  }),
  z.strictObject({ type: z.literal('tool.reconcile'), toolCallId: brandedId<'tool-call'>(), decision }),
]);
export type HostCommandInput = z.input<typeof commandSchema>;

const requestSchema = z.strictObject({
  protocolVersion: z.literal(1),
  requestId: id,
  commandId: brandedId<'command'>(),
  command: commandSchema,
});
const requestWithWebProvider = requestSchema.extend({
  webProvider: z
    .strictObject({
      id: z.string().regex(/^web-[a-f0-9-]{36}$/),
      revision: z.string().uuid(),
      modelId: id.max(128),
      protocol: z.enum(['openai-responses', 'openai-chat', 'anthropic', 'gemini']),
      baseURL: z.url().refine((value) => {
        const url = new URL(value);
        return (
          (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackProviderEndpoint(value))) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      }),
      apiKey: z.string().min(1).max(8192),
      contextWindow: z.number().int().min(256).max(10_000_000),
      maxOutputTokens: z.number().int().min(1).max(1_000_000),
      modeRef: z.string().min(1).max(129),
      maxTotalTokens: z.number().int().min(1).max(10_000_000),
    })
    .optional(),
});
export type WebProviderInput = NonNullable<z.input<typeof requestWithWebProvider>['webProvider']>;
const gatewayRequestSchema = requestSchema.extend({
  actor: memberActorSchema.optional(),
  memberScope: z
    .strictObject({
      sessionIds: z.array(id).max(256).optional(),
      agentTargets: z.array(id).max(256).optional(),
    })
    .optional(),
});
export function parseTeamConfig(value: unknown): TeamConfig {
  const decoded = team.safeParse(value);
  if (!decoded.success) throw new RuntimeError('INVALID_TEAM_CONFIG', 'Invalid team configuration shape');
  const { rootId, members, concurrency } = decoded.data;
  const config = {
    ...(rootId === undefined ? {} : { rootId }),
    members,
    ...(concurrency === undefined ? {} : { concurrency }),
  };
  validateTeamConfig(config);
  return config;
}

export function parsePlannerConfig(value: unknown): PlannerConfig {
  const decoded = planner.safeParse(value);
  if (!decoded.success) throw new RuntimeError('INVALID_TEAM_CONFIG', 'Invalid planner configuration shape');
  const { mode, maxMembers, concurrency, search: rawSearch } = decoded.data;
  const normalizedSearch = rawSearch
    ? {
        mode: rawSearch.mode,
        ...(rawSearch.triggers === undefined ? {} : { triggers: rawSearch.triggers }),
        ...(rawSearch.branchFactor === undefined ? {} : { branchFactor: rawSearch.branchFactor }),
        ...(rawSearch.maxRollouts === undefined ? {} : { maxRollouts: rawSearch.maxRollouts }),
        ...(rawSearch.maxDepth === undefined ? {} : { maxDepth: rawSearch.maxDepth }),
        ...(rawSearch.concurrency === undefined ? {} : { concurrency: rawSearch.concurrency }),
        ...(rawSearch.maxBudgetRatio === undefined ? {} : { maxBudgetRatio: rawSearch.maxBudgetRatio }),
        ...(rawSearch.maxBranchSteps === undefined ? {} : { maxBranchSteps: rawSearch.maxBranchSteps }),
        ...(rawSearch.isolation === undefined ? {} : { isolation: rawSearch.isolation }),
        ...(rawSearch.maxCopyBytes === undefined ? {} : { maxCopyBytes: rawSearch.maxCopyBytes }),
      }
    : undefined;
  const config = {
    mode,
    ...(maxMembers === undefined ? {} : { maxMembers }),
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(normalizedSearch === undefined ? {} : { search: normalizedSearch }),
  };
  validatePlannerConfig(config);
  return config;
}

export function decodeCommand(text: string): HostProtocolRequest {
  const request = decodeCommandInput(text);
  if (
    request.command.type === 'tool.approval.resolve' &&
    (!request.command.decision.decidedBy || !request.command.decision.decidedAt)
  )
    throw new RuntimeError('INVALID_COMMAND', 'Local approval requires a decision identity and timestamp');
  return request;
}
export function decodeCommandInput(text: string): HostProtocolRequest {
  return parseCommand(text, false);
}
const gatewayReads = new Set<string>([
  'session.list',
  'session.query',
  'session.history',
  'session.history.message',
  'session.usage',
  'run.query',
  'run.progress',
  'run.timeline',
  'team.query',
  'team.inbox',
  'surface.query',
  'context.query',
] satisfies readonly HostCommandInput['type'][]);
const collaboratorWrites = [
  'session.create',
  'run.submit',
  'agent.message',
  'agent.followup',
  'run.steer',
  'board.action',
  'session.btw',
] as const;
const leadWrites = ['tool.approval.resolve', 'operator.respond', 'run.cancel', 'run.resume'] as const;
export const gatewayWriteTypes = [...collaboratorWrites, ...leadWrites] as const;
const gatewayWrites = new Set<string>(gatewayWriteTypes);
const leadOnly = new Set<string>(leadWrites);
function isGatewayWrite(type: string): type is (typeof gatewayWriteTypes)[number] {
  return gatewayWrites.has(type);
}
export function gatewayRoleAllows(
  type: HostCommandInput['type'],
  role: 'observer' | 'collaborator' | 'lead',
) {
  return !gatewayWrites.has(type) || (role !== 'observer' && (!leadOnly.has(type) || role === 'lead'));
}
export function hasApprovalIdentity(command: HostProtocolRequest['command']) {
  return (
    command.type === 'tool.approval.resolve' &&
    (command.decision.decidedBy !== undefined || command.decision.decidedAt !== undefined)
  );
}
export function decodeGatewayCommand(text: string): HostProtocolRequest {
  const request = parseCommand(text, true);
  const type = request.command.type;
  if (request.command.type === 'host.status' && request.command.tui)
    throw new RuntimeError('REMOTE_FORBIDDEN', 'TUI lifecycle is local only');
  if (type === 'host.status' || type === 'workspace.query') return request;
  if (!request.actor) throw new RuntimeError('GATEWAY_IDENTITY_REQUIRED', 'Missing authenticated member');
  if (gatewayReads.has(type)) return request;
  if (!isGatewayWrite(type) || !gatewayRoleAllows(type, request.actor.role))
    throw new RuntimeError('REMOTE_FORBIDDEN', 'Gateway command is forbidden');
  if (hasApprovalIdentity(request.command))
    throw new RuntimeError('INVALID_COMMAND', 'Remote approval identity is server-assigned');
  if (
    request.command.type === 'run.submit' &&
    (Object.keys(request.command.input).some(
      (key) => !['workspaceId', 'sessionId', 'content'].includes(key),
    ) ||
      request.command.input.content.some((part) => part.type !== 'text'))
  )
    throw new RuntimeError('INVALID_COMMAND', 'Remote submission has unsupported fields');
  return request;
}
function parseCommand(text: string, gateway: boolean): HostProtocolRequest {
  if (new TextEncoder().encode(text).byteLength > maxFrameBytes)
    throw new RuntimeError('INVALID_COMMAND', 'frame exceeds 8 MiB');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RuntimeError('INVALID_COMMAND', 'invalid JSON');
  }
  const decoded = (gateway ? gatewayRequestSchema : requestWithWebProvider).safeParse(value);
  if (!decoded.success) throw new RuntimeError('INVALID_COMMAND', 'invalid protocol version or command');
  if ('webProvider' in decoded.data && decoded.data.webProvider && decoded.data.command.type !== 'run.submit')
    throw new RuntimeError('INVALID_COMMAND', 'Managed provider requires a Run submission');
  // JSON cannot contain undefined; Zod optional output types include it explicitly.
  // ProtocolSchemaMatchesCore checks equality of the normalized wire shapes.
  return decoded.data as HostProtocolRequest;
}
export function encodeReply(reply: ProtocolReply): string {
  return encodeIpcFrame(reply);
}
const replySchema = z.discriminatedUnion('ok', [
  z.strictObject({ requestId: id, ok: z.literal(true), result: z.json() }),
  z.strictObject({ requestId: id, ok: z.literal(false), error: failure }),
]);
export function decodeReply(text: string): ProtocolReply {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RuntimeError('INVALID_REPLY', 'invalid Host reply');
  }
  const decoded = replySchema.safeParse(value);
  if (!decoded.success) throw new RuntimeError('INVALID_REPLY', 'invalid Host reply');
  return decoded.data;
}
export type ProtocolSchemaMatchesCore = [
  Assert<
    Equal<
      Wire<z.output<typeof requestWithWebProvider>>,
      Wire<Omit<HostProtocolRequest, 'actor' | 'memberScope'>>
    >
  >,
  Assert<Equal<Wire<z.output<typeof replySchema>>, Wire<ProtocolReply>>>,
];
export * from './provider-credentials.js';
export { atomicWriteText, withSqliteWriteLock } from './config-file.js';
export * from './skills.js';
export * from './mcp-config.js';
export { redactExportValue } from './redaction.js';
export {
  geminiModelPath,
  isOpenCodeGoEndpoint,
  lookupModelMetadata,
  normalizeProviderBaseUrl,
  normalizeProviderProtocol,
  openCodeClientHeaders,
  providerCredentialKey,
  providerIdPattern,
  providerPresets,
  subscriptionGateway,
  providerProtocols,
} from '@saturn-universe/core';
export type { ModelMetadata, ModelPricing, ProviderProtocol, ProviderPreset } from '@saturn-universe/core';

export { pipeScriptArgs, validateWindowsSid, windowsPowerShell } from './windows-pipe.js';
