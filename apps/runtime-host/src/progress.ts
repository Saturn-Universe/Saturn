import {
  isLimited,
  maxModelReasoningSummaryLength,
  mergeAgentContextMetrics,
  modelReasoningSummary,
  modelTokenBudget,
  RUN_TIMELINE_PAGE_SIZE,
  RuntimeError,
  teamMemberIdPattern,
} from '@saturn-universe/core';
import path from 'node:path';
import type {
  AgentContextMetrics,
  AgentContextMetricsUpdate,
  AgentInput,
  AgentSessionId,
  HostCommand,
  JsonValue,
  LiveAgentTelemetry,
  RequestId,
  RunId,
  RunProgressPage,
  RunState,
  RunTimelinePage,
  RuntimeEvent,
  RuntimeLimits,
  ToolCall,
  TurnId,
} from '@saturn-universe/core';
import type { LiveAgentUpdate } from '@saturn-universe/runtime';
import type { SqliteStore } from '@saturn-universe/storage';
import { encodeRunProgressLiveAgent, maxFrameBytes } from '@saturn-universe/protocol';

export function createLiveText() {
  type AgentSnapshot = Omit<LiveAgentTelemetry, 'memberId'>;
  const agents = new Map<RunId, Map<AgentSessionId, { turnId: TurnId; snapshot: AgentSnapshot }>>();
  const retainedBySession = new Map<AgentSessionId, AgentContextMetrics>();
  const retainedByRun = new Map<RunId, Map<AgentSessionId, AgentContextMetrics>>();
  const drafts = new Map<
    RequestId,
    {
      runId: RunId;
      agentSessionId: string;
      revision: number;
      length: number;
      parts: Map<number, string>;
    }
  >();
  const maxDraftLength = 32 * 1024;
  const rememberMetrics = (
    runId: RunId,
    agentSessionId: AgentSessionId,
    source: AgentContextMetricsUpdate,
  ): AgentContextMetrics | undefined => {
    const merged = mergeAgentContextMetrics(retainedBySession.get(agentSessionId), source);
    if (!merged) return undefined;
    retainedBySession.delete(agentSessionId);
    retainedBySession.set(agentSessionId, merged);
    while (retainedBySession.size > 128) retainedBySession.delete(retainedBySession.keys().next().value!);
    let runMap = retainedByRun.get(runId);
    if (!runMap) {
      runMap = new Map();
      retainedByRun.set(runId, runMap);
      while (retainedByRun.size > 64) retainedByRun.delete(retainedByRun.keys().next().value!);
    }
    runMap.set(agentSessionId, merged);
    return merged;
  };
  return {
    update(input: AgentInput, { reasoningDelta, resetReasoning, ...patch }: LiveAgentUpdate) {
      const { runId, agentSessionId, turnId } = input;
      let active = agents.get(runId);
      if (!active) agents.set(runId, (active = new Map()));
      const previous = active.get(agentSessionId);
      const retained = rememberMetrics(runId, agentSessionId, patch);
      const snapshot: AgentSnapshot =
        previous?.turnId === turnId
          ? previous.snapshot
          : { agentSessionId, phase: 'idle', stepCount: 0, ...(retained ?? {}) };
      const reasoningSummary = (
        (resetReasoning ? '' : (snapshot.reasoningSummary ?? '')) + (reasoningDelta ?? '')
      ).slice(0, maxModelReasoningSummaryLength);
      const next = {
        ...snapshot,
        ...(retained ?? {}),
        ...patch,
        reasoningSummary: reasoningSummary || undefined,
      };
      active.set(agentSessionId, {
        turnId,
        snapshot: Object.fromEntries(
          Object.entries(next).filter(([, value]) => value !== undefined),
        ) as AgentSnapshot,
      });
    },
    clearAgent({ runId, agentSessionId, turnId }: AgentInput) {
      const active = agents.get(runId);
      if (active?.get(agentSessionId)?.turnId !== turnId) return;
      active.delete(agentSessionId);
      if (!active.size) agents.delete(runId);
    },
    agentSnapshots(runId: RunId) {
      return agents.get(runId)?.entries() ?? [];
    },
    runMetrics(runId: RunId) {
      return retainedByRun.get(runId)?.entries() ?? [];
    },
    sessionMetrics(agentSessionId: AgentSessionId) {
      return retainedBySession.get(agentSessionId);
    },
    append(input: AgentInput, delta: { requestId: RequestId; index: number; text: string }) {
      if (!delta.text) return;
      let draft = drafts.get(delta.requestId);
      if (!draft) {
        draft = {
          runId: input.runId,
          agentSessionId: input.agentSessionId,
          revision: 0,
          length: 0,
          parts: new Map(),
        };
        drafts.set(delta.requestId, draft);
      }
      const text = delta.text.slice(0, maxDraftLength - draft.length);
      if (!text) return;
      draft.parts.set(delta.index, (draft.parts.get(delta.index) ?? '') + text);
      draft.length += text.length;
      draft.revision++;
    },
    clear(requestId: RequestId) {
      drafts.delete(requestId);
    },
    mainDraft(runId: RunId, members: ReadonlyMap<string, string>) {
      for (const [requestId, draft] of drafts) {
        if (draft.runId === runId && members.get(draft.agentSessionId) === 'main') {
          const text = [...draft.parts]
            .sort(([a], [b]) => a - b)
            .map(([, part]) => part)
            .join('\n');
          return { requestId, revision: draft.revision, text };
        }
      }
      return undefined;
    },
  };
}

type ProgressMembers = NonNullable<Awaited<ReturnType<SqliteStore['progressState']>>['members']>;
const membersByStore = new WeakMap<SqliteStore, Map<RunId, ProgressMembers>>();

export async function runProgress(
  store: SqliteStore,
  command: Extract<HostCommand, { type: 'run.progress' }>,
  liveText?: ReturnType<typeof createLiveText>,
): Promise<JsonValue> {
  let memberCache = membersByStore.get(store);
  if (!memberCache) membersByStore.set(store, (memberCache = new Map()));
  const cached = memberCache.get(command.runId);
  const { run: state, head, members } = await store.progressState(command.runId, cached?.revision);
  const resolved = (members ?? cached)!;
  if (resolved.revision >= (memberCache.get(command.runId)?.revision ?? 0)) {
    memberCache.delete(command.runId);
    memberCache.set(command.runId, resolved);
    if (memberCache.size > 256) memberCache.delete(memberCache.keys().next().value!);
  }
  if (BigInt(command.after) > BigInt(head))
    throw new RuntimeError('INVALID_CURSOR', 'Cursor is ahead of EventLog');
  // Bound the page by the observed Run projection. A terminal status can never overtake its events.
  const through = state.throughPosition;
  const hasRange = BigInt(command.after) < BigInt(through);
  const events = hasRange
    ? await store.readRunPage(command.runId, command.after, through, command.limit)
    : [];
  let cursor = !hasRange ? command.after : events.length < command.limit ? through : events.at(-1)!.position;
  const { memberBySession, activeMembers } = resolved;
  const liveAgents = new Map<string, LiveAgentTelemetry>();
  if (state.status === 'running' || state.status === 'paused' || state.status === 'cancelling') {
    for (const [agentSessionId, memberId] of activeMembers)
      liveAgents.set(memberId, { memberId, agentSessionId, phase: 'idle', stepCount: 0 });
    for (const [agentSessionId, { snapshot }] of liveText?.agentSnapshots(command.runId) ?? []) {
      const memberId = memberBySession.get(agentSessionId);
      if (memberId) liveAgents.set(memberId, { ...snapshot, memberId });
    }
  }
  const pendingApprovals = (await store.pendingApprovals(command.runId)).flatMap((tool) => {
    if (tool.approval?.status !== 'pending') return [];
    const { approvalId, toolCallId, resources, reason, expiresAt, operator } = tool.approval.request;
    return [
      {
        approvalId,
        toolCallId,
        turnId: tool.turnId,
        memberId: memberBySession.get(tool.agentSessionId) ?? 'main',
        toolName: tool.call.toolName,
        resources: [...resources],
        reason,
        expiresAt,
        ...(operator ? { operator } : {}),
      },
    ];
  });
  for (const approval of pendingApprovals) {
    const agent = liveAgents.get(approval.memberId);
    if (!agent || agent.phase === 'waiting_approval') continue;
    const stepCount =
      agent.stepCount || (await store.stateReader.steps(approval.turnId)).at(-1)?.ordinal || 0;
    const { requestStartedAt: _startedAt, ...snapshot } = agent;
    liveAgents.set(approval.memberId, {
      ...snapshot,
      stepCount,
      phase: 'waiting_approval',
      currentTool: approval.toolName,
    });
  }
  const calls = command.interactive ? await resolveToolCalls(store, events) : undefined;
  const limits =
    command.interactive &&
    events.some((event) => event.type === 'run.failed' && event.payload.error.code === 'LIMIT')
      ? (await store.environmentReader.load(command.runId)).config.limits
      : undefined;
  const draft =
    command.interactive && state.status === 'running'
      ? liveText?.mainDraft(command.runId, memberBySession)
      : undefined;
  const telemetryByMember: Record<string, AgentContextMetrics> = {};
  for (const [agentSessionId, metrics] of liveText?.runMetrics(command.runId) ?? []) {
    const memberId = memberBySession.get(agentSessionId);
    if (memberId) telemetryByMember[memberId] = metrics;
  }
  const rows: ProgressEventRow[] = [];
  let rowBytes = 0;
  for (const event of events) {
    const row = progressEvent(event, memberBySession);
    const closed = state.deliveries?.filter((d) => d.closedAt === event.position);
    if (closed?.length)
      row.undelivered = closed.map((d) => ({
        memberId: d.memberId,
        agentSessionId: d.agentSessionId,
        commandId: d.commandId,
        actor: { ...d.actor },
      }));
    if (calls) {
      addInteractiveDetails(event, row, calls, state, limits);
      // Leave room for the reply envelope, live telemetry and pending approvals.
      const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (rows.length && rowBytes + bytes > maxFrameBytes / 2) {
        cursor = events[rows.length - 1]!.position;
        break;
      }
      rowBytes += bytes;
    }
    rows.push(row);
  }
  return {
    runId: command.runId,
    status: state.status,
    ...(state.pauseReason ? { pauseReason: state.pauseReason } : {}),
    ...(state.pluginBlock ? { pluginBlock: { ...state.pluginBlock } } : {}),
    ...(state.completionGuardReason ? { completionGuardReason: state.completionGuardReason } : {}),
    ...(state.deliveryOutcome ? { deliveryOutcome: state.deliveryOutcome } : {}),
    ...(state.completionWarning ? { completionWarning: { ...state.completionWarning } } : {}),
    cursor,
    through,
    pendingApprovals,
    liveAgents: Object.fromEntries(
      Array.from(liveAgents, ([memberId, agent]) => [memberId, encodeRunProgressLiveAgent(agent)]),
    ),
    ...(Object.keys(telemetryByMember).length ? { telemetry: telemetryByMember } : {}),
    hasMore: BigInt(cursor) < BigInt(through),
    events: rows,
    ...(draft ? { draft } : {}),
  } satisfies RunProgressPage & JsonValue;
}

export async function runTimeline(
  store: SqliteStore,
  { runId, after }: Extract<HostCommand, { type: 'run.timeline' }>,
): Promise<JsonValue> {
  const run = await store.stateReader.run(runId);
  const matching = await store.readRunTimeline(runId, after, run.throughPosition, RUN_TIMELINE_PAGE_SIZE + 1);
  const events = matching.slice(0, RUN_TIMELINE_PAGE_SIZE);
  return {
    runId,
    status: run.status,
    ...(run.pluginBlock ? { pluginBlock: { ...run.pluginBlock } } : {}),
    ...(run.completionGuardReason ? { completionGuardReason: run.completionGuardReason } : {}),
    ...(run.deliveryOutcome ? { deliveryOutcome: run.deliveryOutcome } : {}),
    ...(run.completionWarning ? { completionWarning: { ...run.completionWarning } } : {}),
    events: events.map((event) => {
      const row = progressEvent(event, new Map());
      if (event.type === 'tool.call.settled') {
        const outcome = event.payload.message.result.outcome;
        const data = outcome.data;
        if (data && typeof data === 'object' && 'todos' in data && Array.isArray(data.todos)) {
          row.toolName =
            'kind' in data && data.kind === 'review_numeric_data' ? 'review_numeric_data' : 'todo_write';
          row.toolStatus = outcome.status;
          row.todos = data.todos;
        }
        if (data && typeof data === 'object' && 'rounds' in data && Array.isArray(data.rounds)) {
          row.toolName = 'review_numeric_data';
          row.dataReviewRounds = data.rounds;
        }
      }
      return row;
    }),
    ...(matching.length > events.length ? { nextAfter: events.at(-1)!.position } : {}),
  } satisfies RunTimelinePage & JsonValue;
}

type ProgressEventRow = Record<string, JsonValue> & RunProgressPage['events'][number];

function progressEvent(event: RuntimeEvent, memberBySession: ReadonlyMap<string, string>): ProgressEventRow {
  const summary: ProgressEventRow = {
    id: event.id,
    position: event.position,
    type:
      event.type === 'message.user.added' && event.payload.message.runtimeReminder
        ? 'runtime.reminder'
        : event.type === 'tool.approval.requested' && event.payload.request.operator
          ? 'operator.requested'
          : event.type === 'tool.approval.resolved' && event.payload.decision.operatorResponse
            ? 'operator.resolved'
            : event.type,
    occurredAt: event.occurredAt,
  };
  if (event.scope.kind === 'agent_session') {
    summary.agentSessionId = event.scope.agentSessionId;
    const memberId = memberBySession.get(event.scope.agentSessionId);
    if (memberId) summary.memberId = memberId;
  }
  if (event.type === 'run.delivery.accepted') {
    summary.deliveryStatus = 'accepted';
    summary.actor = { ...event.metadata.actor };
    summary.memberId = event.payload.memberId;
    summary.agentSessionId = event.payload.agentSessionId;
  }
  if (event.type === 'run.team.member.stop_requested') {
    summary.actor = { ...event.metadata.actor };
    summary.memberId = event.payload.memberId;
  }
  if (event.type === 'message.user.added') {
    if (event.payload.deliveryKey) summary.deliveryStatus = 'delivered';
    if (event.payload.message.runtimeReminder) summary.reminder = event.payload.message.runtimeReminder;
    if (event.payload.steering) {
      summary.steeringSource =
        event.payload.steeringSource === 'main' ? 'parent' : (event.payload.steeringSource ?? 'unknown');
      if (event.payload.steeringId) summary.steeringId = event.payload.steeringId;
    }
  }
  if ('turnId' in event.payload && event.payload.turnId !== undefined) summary.turnId = event.payload.turnId;
  if (event.type === 'turn.completed' && event.payload.childWait) summary.waitingOnChildren = true;
  if ('stepId' in event.payload) summary.stepId = event.payload.stepId;
  if (event.type === 'step.started')
    summary.step = JSON.parse(JSON.stringify(event.payload.step)) as JsonValue;
  if (event.type === 'tool.call.requested') {
    summary.toolCallId = event.payload.call.id;
    summary.toolName = event.payload.call.toolName;
  }
  if (event.type === 'tool.call.started') {
    summary.toolCallId = event.payload.attempt.toolCallId;
    summary.stepId = event.payload.attempt.stepId;
  }
  if (event.type === 'tool.approval.requested') {
    summary.approval = JSON.parse(JSON.stringify(event.payload.request)) as JsonValue;
  }
  if (event.type === 'tool.approval.resolved') {
    summary.approvalId = event.payload.decision.approvalId;
    summary.approved = event.payload.decision.approved;
    summary.decidedBy = event.payload.decision.decidedBy;
  }
  if (event.type === 'message.assistant.added') {
    summary.messageId = event.payload.message.id;
    summary.text = event.payload.message.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n');
  }
  if (event.type === 'run.team.planned') {
    summary.decision = event.payload.decision;
    summary.reason = event.payload.reason;
    if (event.payload.fallback !== undefined) summary.fallback = event.payload.fallback;
    if (event.payload.summary !== undefined) summary.summary = event.payload.summary;
    if (event.payload.evidence !== undefined) summary.evidence = [...event.payload.evidence];
    if (event.payload.executionSteps !== undefined)
      summary.executionSteps = [...event.payload.executionSteps];
    if (event.payload.verificationCriteria !== undefined)
      summary.verificationCriteria = [...event.payload.verificationCriteria];
    if (event.payload.team !== undefined)
      summary.team = JSON.parse(JSON.stringify(event.payload.team)) as JsonValue;
  }
  if (event.type === 'run.team.message.sent') {
    summary.from = event.payload.from;
    summary.to = event.payload.to;
    summary.text = event.payload.text;
  }
  if (event.type === 'run.search.started') {
    summary.searchId = event.payload.searchId;
    summary.trigger = event.payload.trigger;
    summary.goal = event.payload.goal;
    summary.isolation = event.payload.isolation;
    summary.maxRollouts = event.payload.maxRollouts;
    summary.branchFactor = event.payload.branchFactor;
    summary.maxDepth = event.payload.maxDepth;
    summary.concurrency = event.payload.concurrency;
  }
  if (event.type === 'run.search.branch.created') {
    summary.searchId = event.payload.searchId;
    summary.branchId = event.payload.branchId;
    summary.parentBranchId = event.payload.parentBranchId;
    summary.depth = event.payload.depth;
    summary.mode = event.payload.mode;
    summary.hypothesis = event.payload.hypothesis;
    summary.strategy = event.payload.strategy;
    summary.workspaceKind = event.payload.workspaceKind;
    if (event.payload.degradedToReadonly !== undefined)
      summary.degradedToReadonly = event.payload.degradedToReadonly;
  }
  if (event.type === 'run.search.branch.evaluated') {
    summary.searchId = event.payload.searchId;
    summary.branchId = event.payload.branchId;
    if (event.payload.hardScore !== undefined) summary.hardScore = event.payload.hardScore;
    summary.softScore = event.payload.softScore;
    summary.combinedScore = event.payload.combinedScore;
    summary.verdict = event.payload.verdict;
    summary.summary = event.payload.summary;
    if (event.payload.reflection !== undefined) summary.reflection = event.payload.reflection;
  }
  if (event.type === 'run.search.converged') {
    summary.searchId = event.payload.searchId;
    summary.winnerBranchId = event.payload.winnerBranchId;
    summary.outcome = event.payload.outcome;
    summary.winnerSummary = event.payload.winnerSummary;
    summary.mergedReflections = [...event.payload.mergedReflections];
    if (event.payload.mergedFiles !== undefined) summary.mergedFiles = [...event.payload.mergedFiles];
  }
  if (event.type === 'run.paused' || event.type === 'turn.paused') summary.reason = event.payload.reason;
  if (event.type === 'turn.interrupted') {
    summary.reason = event.payload.reason;
    if (event.payload.budget) summary.limit = { ...event.payload.budget };
  }
  if (event.type === 'turn.resumed') {
    summary.reason = event.payload.reason;
    if (event.payload.deadlineAt) summary.deadlineAt = event.payload.deadlineAt;
  }
  if (event.type === 'run.plugin.availability')
    summary.pluginBlock = event.payload.block ? { ...event.payload.block } : null;
  if (event.type === 'run.completed' && event.payload.completionWarning)
    summary.completionWarning = { ...event.payload.completionWarning };
  if (event.type === 'run.failed' || event.type === 'turn.failed' || event.type === 'step.failed') {
    const { code, diagnosticId, message } = event.payload.error;
    const detail =
      diagnosticId ||
      ['COMPLETION_BLOCKED', 'COMPLETION_UNVERIFIED', 'COMPLETION_GUARD_FAILED', 'TOOL_NO_PROGRESS'].includes(
        code,
      )
        ? message
        : code === 'INVALID_TEAM_CONFIG'
          ? spawnTeamFailureMessage(message)
          : undefined;
    summary.error = {
      code,
      diagnosticId: diagnosticId ?? event.id,
      ...(detail === undefined ? {} : { message: detail }),
    };
  }
  if (event.type === 'run.failed') {
    const { budget, checkpoint } = event.payload.error;
    if (budget) summary.limit = { ...budget };
    if (checkpoint) summary.checkpoint = true;
  }
  if (event.type === 'model.failed') {
    const { code, message, details, retryAfterMs, steering } = event.payload.error;
    if (code === 'steered') {
      summary.steeringSource = steering?.source ?? 'unknown';
      if (steering?.commandId) summary.steeringId = steering.commandId;
      if (steering?.deliveryKey) summary.deliveryKey = steering.deliveryKey;
    }
    summary.requestId = event.payload.requestId;
    summary.error = {
      code,
      message: code === 'steered' && !steering ? 'Superseded by steering (source unknown)' : message,
      diagnosticId: event.id,
      ...(details
        ? { ...details, ...(details.causes ? { causes: details.causes.map((cause) => ({ ...cause })) } : {}) }
        : {}),
    };
    if (retryAfterMs !== undefined) summary.retryAfterMs = retryAfterMs;
    if (event.payload.retryAt) summary.retryAt = event.payload.retryAt;
  }
  return summary;
}

function toolCallId(event: RuntimeEvent): ToolCall['id'] | undefined {
  switch (event.type) {
    case 'tool.call.requested':
      return event.payload.call.id;
    case 'tool.approval.requested':
      return event.payload.request.toolCallId;
    case 'tool.approval.resolved':
      return event.payload.decision.toolCallId;
    case 'tool.call.started':
      return event.payload.attempt.toolCallId;
    case 'tool.call.completed':
      return event.payload.result.toolCallId;
    case 'tool.call.settled':
      return event.payload.message.result.toolCallId;
    default:
      return 'toolCallId' in event.payload ? event.payload.toolCallId : undefined;
  }
}

async function resolveToolCalls(store: SqliteStore, events: readonly RuntimeEvent[]) {
  const calls = new Map<ToolCall['id'], ToolCall>();
  const needed = new Set<ToolCall['id']>();
  for (const event of events) {
    if (event.type === 'tool.call.requested') calls.set(event.payload.call.id, event.payload.call);
    const id = toolCallId(event);
    if (id) needed.add(id);
  }
  const missing = [...needed].filter((id) => !calls.has(id));
  if (missing.length) {
    for (const { call } of await store.toolReader.readMany(missing)) calls.set(call.id, call);
  }
  return calls;
}

function bounded(text: string, limit = 12 * 1024) {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n… (truncated)`;
}

function spawnTeamFailureMessage(message: string): string | undefined {
  const duplicate = /^spawn_team reused member ID "([^"\r\n]{1,64})"/.exec(message);
  if (duplicate && teamMemberIdPattern.test(duplicate[1]!)) return duplicate[0];
  return /^spawn_team exceeded the Run limit of [1-9]\d{0,15} workers\b/.exec(message)?.[0];
}

const blockTools = new Set([
  'security_record_fact',
  'security_record_hypothesis',
  'security_skill',
  'skill',
  'web_search',
  'web_fetch',
]);

function blockDetail(text: string): string {
  // Normally keep the entire result. A materialized detail still has to fit a single IPC frame.
  return Buffer.byteLength(JSON.stringify(text)) <= maxFrameBytes / 2 - 32 * 1024
    ? text
    : bounded(text, 512 * 1024);
}

function toolBlock(
  name: string,
  args: JsonValue | undefined,
  result: JsonValue | undefined,
  output: string,
): JsonValue | undefined {
  const fields = (value: JsonValue | undefined): Readonly<Record<string, JsonValue>> =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Readonly<Record<string, JsonValue>>)
      : {};
  const data = fields(result);
  const input = fields(args);
  const field = (value: JsonValue | undefined, limit: number) =>
    typeof value === 'string'
      ? value
          .trim()
          .slice(0, limit)
          .replace(/[\uD800-\uDBFF]$/, '')
      : '';
  if (name === 'web_search') {
    return {
      kind: 'web_search',
      query: field(input.query, 512),
      ...(Array.isArray(result) ? { count: result.length } : {}),
    };
  }
  if (name === 'web_fetch') {
    return {
      kind: 'web_fetch',
      url: field(input.url, 2048),
    };
  }
  if (name === 'security_record_fact') {
    return {
      kind: 'fact',
      id: field(data.id, 80),
      category: field(data.category, 80),
      confidence: field(data.confidence, 80),
      summary: field(data.summary, 2048),
    };
  }
  if (name === 'security_record_hypothesis') {
    return {
      kind: 'hypothesis',
      id: field(data.id, 80),
      status: field(data.status, 80),
      title: field(data.title, 2048),
      conclusion: field(data.conclusion ?? data.outcome, 2048),
    };
  }
  const skill = field(data.skill ?? input.skill, 512);
  switch (input.action) {
    case 'list':
      return { kind: 'skill', action: 'list', count: Array.isArray(data.skills) ? data.skills.length : 0 };
    case 'load': {
      const content = typeof data.content === 'string' ? data.content : output;
      const lines = content ? content.replace(/(?:\r\n?|\n)$/, '').split(/\r\n?|\n/).length : 0;
      return { kind: 'skill', action: 'load', skill, ...(lines ? { lines } : {}) };
    }
    case 'read_ref':
    case 'read_resource':
      return { kind: 'skill', action: 'read', skill, path: field(data.path ?? input.path, 1024) };
  }
}

function addInteractiveDetails(
  event: RuntimeEvent,
  summary: Record<string, JsonValue>,
  calls: ReadonlyMap<ToolCall['id'], ToolCall>,
  state: RunState,
  limits: RuntimeLimits | undefined,
) {
  const id = toolCallId(event);
  const call = id ? calls.get(id) : undefined;
  if (call) {
    summary.toolCallId = call.id;
    summary.toolName = call.toolName;
  }
  switch (event.type) {
    case 'tool.call.requested': {
      const { call } = event.payload;
      const args = JSON.stringify(call.arguments);
      summary.toolArguments = blockTools.has(call.toolName) ? blockDetail(args) : bounded(args);
      break;
    }
    case 'tool.call.denied':
    case 'tool.call.outcome_unknown':
      summary.reason = bounded(event.payload.reason, 512);
      break;
    case 'tool.call.failed':
    case 'tool.call.rejected':
      summary.error = {
        code: event.payload.error.code,
        diagnosticId: event.id,
        message: bounded(event.payload.error.message, 512),
      };
      break;
    case 'tool.call.settled': {
      const { effect, outcome } = event.payload.message.result;
      summary.toolStatus = outcome.status;
      summary.effect = effect;
      if (
        outcome.data &&
        typeof outcome.data === 'object' &&
        'kind' in outcome.data &&
        outcome.data.kind === 'spawn_team' &&
        'memberIds' in outcome.data &&
        Array.isArray(outcome.data.memberIds)
      )
        summary.asyncChildDispatch = true;
      const isShell = call?.toolName === 'shell';
      const args = call?.arguments.kind === 'json' ? call.arguments.value : undefined;
      if (args && typeof args === 'object' && !Array.isArray(args)) {
        if (
          (call?.toolName === 'edit_file' ||
            call?.toolName === 'write_file' ||
            call?.toolName === 'apply_patch') &&
          'path' in args &&
          typeof args.path === 'string'
        )
          summary.toolTarget = bounded(args.path, 512);
        if (
          (call?.toolName === 'run_process' || call?.toolName === 'run_readonly_command') &&
          'program' in args &&
          typeof args.program === 'string'
        )
          summary.toolTarget = bounded(path.basename(args.program), 512);
        if (isShell && 'command' in args && typeof args.command === 'string') {
          const description =
            'description' in args && typeof args.description === 'string' ? args.description.trim() : '';
          summary.toolTarget = bounded((description || args.command).replace(/\s+/g, ' ').trim(), 512);
        }
      }
      if (outcome.status === 'success') {
        const output = outcome.content
          .map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
          .join('\n');
        const hasBlock = call && blockTools.has(call.toolName);
        summary.toolOutput = hasBlock ? blockDetail(output) : bounded(output);
        if (hasBlock) {
          const block = toolBlock(call.toolName, args, outcome.data, output);
          if (block) summary.toolBlock = block;
        }
        const data = outcome.data;
        if (
          (isShell || call?.toolName === 'run_process' || call?.toolName === 'run_readonly_command') &&
          data &&
          typeof data === 'object' &&
          !Array.isArray(data)
        ) {
          const exitCode =
            'exitCode' in data ? data.exitCode : isShell && 'exit_code' in data ? data.exit_code : undefined;
          if (typeof exitCode === 'number') summary.exitCode = exitCode;
          if ('signal' in data && typeof data.signal === 'string') summary.exitSignal = data.signal;
        }
        if (
          (call?.toolName === 'todo_write' || call?.toolName === 'review_numeric_data') &&
          data &&
          typeof data === 'object' &&
          !Array.isArray(data) &&
          'todos' in data &&
          Array.isArray(data.todos)
        ) {
          summary.todos = data.todos;
        }
        if (
          call?.toolName === 'spawn_team' &&
          data &&
          typeof data === 'object' &&
          !Array.isArray(data) &&
          'team' in data &&
          data.team !== undefined
        ) {
          summary.team = data.team;
        }
      } else {
        summary.error = {
          code: outcome.error.code,
          diagnosticId: event.id,
          message: bounded(outcome.error.message, 512),
        };
        if (call && (call.toolName === 'web_fetch' || call.toolName === 'web_search')) {
          const block = toolBlock(call.toolName, args, undefined, '');
          if (block) summary.toolBlock = block;
        }
        const data = outcome.data;
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const fields = data as Record<string, JsonValue>;
          const output = ['stdout', 'stderr']
            .flatMap((key) => (typeof fields[key] === 'string' ? [`${key}:\n${fields[key]}`] : []))
            .join('\n');
          if (output) summary.toolOutput = bounded(output);
          if (typeof fields.exitCode === 'number') summary.exitCode = fields.exitCode;
          if (typeof fields.signal === 'string') summary.exitSignal = fields.signal;
        }
      }
      break;
    }
    case 'model.requested':
      summary.requestId = event.payload.request.id;
      break;
    case 'model.failed':
      if (event.payload.reasoningSummary) summary.reasoningSummary = event.payload.reasoningSummary;
      break;
    case 'model.responded': {
      summary.requestId = event.payload.response.requestId;
      const text = modelReasoningSummary(event.payload.response, event.payload.reasoningSummary);
      if (text) summary.text = bounded(text);
      break;
    }
    case 'message.user.added':
      if ('memberId' in event.metadata.actor) summary.actor = { ...event.metadata.actor };
      if (event.payload.steering && !event.payload.message.runtimeReminder) summary.steering = true;
      summary.messageId = event.payload.message.id;
      summary.text = bounded(
        event.payload.message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
      );
      break;
    case 'message.assistant.added':
      summary.requestId = event.payload.requestId;
      break;
    case 'run.cancelled':
      summary.reason = event.payload.reason;
      break;
    case 'run.failed':
      if (event.payload.error.code === 'LIMIT' && limits && !event.payload.error.budget) {
        const counters = [
          ...(isLimited(limits.maxModelAttempts)
            ? [{ resource: 'modelAttempts', used: state.modelAttempts, max: limits.maxModelAttempts }]
            : []),
          ...(isLimited(limits.maxToolCalls)
            ? [{ resource: 'toolCalls', used: state.toolCallsStarted, max: limits.maxToolCalls }]
            : []),
          ...(isLimited(limits.maxSteps)
            ? [{ resource: 'steps', used: state.stepsStarted, max: limits.maxSteps }]
            : []),
          ...(isLimited(limits.maxTotalTokens)
            ? [{ ...modelTokenBudget(state, limits.maxTotalTokens) }]
            : []),
        ];
        const limit = counters.find(({ used, max }) => used >= max);
        if (limit) summary.limit = limit;
      }
      break;
  }
}
