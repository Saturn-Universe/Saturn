import {
  isEventPosition,
  liveAgentPhases,
  MAX_RUN_PROGRESS_PAGE_SIZE,
  RUN_TIMELINE_PAGE_SIZE,
} from '@saturn-universe/core';
import type {
  AgentSessionId,
  EventPosition,
  HostCommand,
  JsonValue,
  LiveAgentTelemetry,
  RequestId,
  RunProgressLiveAgent,
  RunProgressPage,
  RunTimelinePage,
} from '@saturn-universe/core';
import { z } from 'zod';
import {
  approvalIdentity,
  approvalSummary,
  deliveryOutcomeSchema,
  runResultIdentity,
  runStopDetailsSchema,
  toolApprovalIdentitiesAreUnique,
} from './wire-shapes.js';
import type { Assert, Equal, Wire } from './wire-shapes.js';

const position = z.custom<EventPosition>(isEventPosition);
const runEventPage = {
  ...runResultIdentity,
  deliveryOutcome: deliveryOutcomeSchema,
  pluginBlock: runStopDetailsSchema.shape.pluginBlock,
  completionGuardReason: z.string().optional(),
  completionWarning: z
    .object({
      code: z.enum(['judge_unavailable', 'judge_incomplete']),
      message: z.string(),
    })
    .optional(),
};
const runEvents = z.array(z.object({ type: z.string().min(1), position }));
const id = z.string().min(1);
const count = z.number().int().nonnegative();
const compactionActivity = 'compacting';
const wirePhases = liveAgentPhases.filter((phase) => phase !== compactionActivity);
const metrics = {
  contextWindow: count,
  windowInputTokens: count,
  lastInputTokens: count,
  lastOutputTokens: count,
  lastCachedInputTokens: count,
  outputTokensPerSec: z.number().nonnegative(),
};
const liveAgent = z
  .object({
    ...metrics,
    memberId: id,
    agentSessionId: id.transform((value) => value as AgentSessionId),
    phase: z.enum(wirePhases),
    activity: z.literal(compactionActivity),
    reasoningAdjustment: z.string(),
    activityStage: z.enum(['pruning', 'retaining', 'waiting', 'queued', 'summary', 'backoff']),
    reasoningSummary: z.string(),
    requestId: id.transform((value) => value as RequestId),
    currentTool: z.string(),
    stepCount: count,
    requestStartedAt: z.string(),
    retryAttempt: count,
    retryMaxAttempts: count,
    lastActivityAt: z.string(),
  })
  .partial()
  .refine(({ phase, activity }) => activity === undefined || phase === 'thinking')
  .transform(
    ({ activity, ...agent }): RunProgressLiveAgent =>
      activity === compactionActivity ? { ...agent, phase: compactionActivity } : agent,
  );
const liveAgents = z
  .record(id, liveAgent)
  .refine((agents) =>
    Object.entries(agents).every(
      ([memberId, agent]) => agent.memberId === undefined || agent.memberId === memberId,
    ),
  );
const progressApproval = z.object({
  ...approvalSummary,
  toolCallId: approvalIdentity.toolCallId,
  turnId: id,
  toolName: id,
  memberId: id.optional(),
  expiresAt: z.string(),
});
const runProgress = z.object({
  ...runEventPage,
  events: runEvents.max(MAX_RUN_PROGRESS_PAGE_SIZE),
  pauseReason: runStopDetailsSchema.shape.pauseReason,
  cursor: position,
  through: position.optional(),
  hasMore: z.boolean(),
  draft: z.object({ requestId: id, revision: count, text: z.string() }).optional(),
  liveAgents: liveAgents.optional(),
  telemetry: z.record(id, z.object(metrics).partial()).optional(),
  pendingApprovals: z.array(progressApproval).refine(toolApprovalIdentitiesAreUnique).optional(),
});
const runTimeline = z.object({
  ...runEventPage,
  events: runEvents.max(RUN_TIMELINE_PAGE_SIZE),
  nextAfter: position.optional(),
});

function eventsAdvanceAfter(events: RunProgressPage['events'], start: bigint): boolean {
  let previous = start;
  for (const event of events) {
    const position = BigInt(event.position);
    if (position <= previous) return false;
    previous = position;
  }
  return true;
}

type ProgressRequest = Extract<HostCommand, { type: 'run.progress' }>;

export function encodeRunProgressLiveAgent(agent: LiveAgentTelemetry) {
  // Older clients validate the phase against a closed enum and ignore additional fields.
  return agent.phase === compactionActivity
    ? { ...agent, phase: 'thinking' as const, activity: compactionActivity }
    : { ...agent, phase: agent.phase };
}

/** Restore the internal phase after wire validation while retaining progress extensions. */
export function restoreRunProgressActivities(result: JsonValue): JsonValue {
  const page = result as Record<string, JsonValue>;
  const agents = page.liveAgents as Record<string, Record<string, JsonValue>> | undefined;
  if (!agents || !Object.values(agents).some(({ activity }) => activity === compactionActivity))
    return result;
  const liveAgents = Object.fromEntries(
    Object.entries(agents).map(([member, agent]) => {
      if (agent.activity !== compactionActivity) return [member, agent];
      const { activity: _activity, ...fields } = agent;
      return [member, { ...fields, phase: compactionActivity }];
    }),
  );
  return { ...page, liveAgents };
}

export function parseRunProgressResult(
  value: unknown,
  request?: Pick<ProgressRequest, 'runId' | 'after'> & Partial<Pick<ProgressRequest, 'limit'>>,
): RunProgressPage | undefined {
  const result = runProgress.safeParse(value);
  if (!result.success) return undefined;
  const page = result.data;
  if (!request) return page;
  if (page.runId !== request.runId) return undefined;
  if (request.limit !== undefined && page.events.length > request.limit) return undefined;

  const start = BigInt(request.after);
  const cursor = BigInt(page.cursor);
  if (cursor < start || (page.hasMore && cursor === start)) return undefined;
  if (page.through !== undefined) {
    const through = BigInt(page.through);
    const hasMore = cursor < through;
    if (page.hasMore !== hasMore || (cursor > through && cursor !== start)) return undefined;
  }
  const last = page.events.at(-1);
  if (last && BigInt(last.position) > cursor) return undefined;
  return eventsAdvanceAfter(page.events, start) ? page : undefined;
}

export function validRunTimelineResult(
  value: unknown,
  request: Extract<HostCommand, { type: 'run.timeline' }>,
): boolean {
  const result = runTimeline.safeParse(value);
  if (!result.success) return false;
  const { runId, events, nextAfter } = result.data;
  return (
    runId === request.runId &&
    (nextAfter === undefined || nextAfter === events.at(-1)?.position) &&
    eventsAdvanceAfter(events, BigInt(request.after))
  );
}

export type RunProgressSchemaMatchesCore = Assert<
  Equal<Wire<z.output<typeof runProgress>>, Wire<RunProgressPage>>
>;
export type RunTimelineSchemaMatchesCore = Assert<
  Equal<Wire<z.output<typeof runTimeline>>, Wire<RunTimelinePage>>
>;
