import {
  DEFAULT_SESSION_EXPORT_LIMIT,
  isEventPosition,
  MAX_SESSION_EXPORT_LIMIT,
  MAX_SESSION_LIST_LIMIT,
  todoStatuses,
} from '@saturn-universe/core';
import type {
  EventPosition,
  HostCommand,
  ModelPricing,
  SessionDetails,
  SessionExportPage,
  SessionHistoryMessage,
  SessionHistoryPage,
  SessionListItem,
  SessionUsageBucket,
  SessionUsageCounts,
  SessionUsageSummary,
} from '@saturn-universe/core';
import { z } from 'zod';
import { memberActorSchema, modelPricingSchema, runStopDetailsSchema } from './wire-shapes.js';
import type { Assert, Equal, Wire } from './wire-shapes.js';

export type SessionSummary = {
  readonly id: string;
  readonly workspaceId?: string;
  readonly mainTurn?: { readonly ordinal: number; readonly status: string };
} & Partial<
  Pick<
    SessionDetails,
    'member' | 'runCount' | 'turnCount' | 'stepCount' | 'cursor' | 'latestRun' | 'todos' | 'modeRef'
  >
>;

export interface SessionUsageReport extends SessionUsageSummary {
  readonly modelId?: string;
  readonly contextWindow?: number;
  readonly pricing?: ModelPricing;
  readonly pricingSource?: 'builtin';
  readonly autoCompaction?: { readonly enabled: boolean; readonly thresholdTokens?: number };
  readonly liveOutputTokensPerSec?: number;
}

type UsageBucketResult = SessionUsageCounts &
  Partial<Pick<SessionUsageBucket, 'requests' | 'unknownUsageRequests'>>;
export type SessionUsageResult = Omit<SessionUsageReport, 'main' | 'subagent' | 'total'> & {
  readonly main: UsageBucketResult;
  readonly subagent: UsageBucketResult;
  readonly total: UsageBucketResult;
};

const id = z.string().min(1);
const count = z.number().int().nonnegative();
const usageCounts = {
  inputTokens: count,
  cachedInputTokens: count,
  cacheWriteInputTokens: count.optional(),
  outputTokens: count,
  reasoningTokens: count,
};
const usageBucket = z.object({
  ...usageCounts,
  requests: count.optional(),
  unknownUsageRequests: count.optional(),
});
const sessionUsage = z.object({
  sessionId: id,
  model: z
    .object({
      providerId: z.string(),
      modelId: z.string(),
      profileRef: z.string(),
      providerSnapshot: z.string().optional(),
      providerDefault: z.string().optional(),
    })
    .optional(),
  latest: z
    .object({
      ...usageCounts,
      outputTokensPerSec: z.number().nonnegative().optional(),
      windowInputTokens: count.optional(),
      estimatedInputTokens: count.optional(),
    })
    .optional(),
  latestCompaction: z
    .object({
      completedAt: z.string(),
      trigger: z.enum(['manual', 'automatic', 'background']).optional(),
      replacedCount: count,
    })
    .optional(),
  autoCompaction: z.object({ enabled: z.boolean(), thresholdTokens: count.optional() }).optional(),
  agents: z
    .array(
      z.object({
        memberId: id,
        requests: count,
        inputTokens: count,
        cachedInputTokens: count,
        outputTokens: count,
        unknownUsageRequests: count,
      }),
    )
    .optional(),
  main: usageBucket,
  subagent: usageBucket,
  total: usageBucket,
  avgOutputTokensPerSec: z.number().nonnegative().optional(),
  liveOutputTokensPerSec: z.number().nonnegative().optional(),
  modelId: z.string().optional(),
  contextWindow: z.number().optional(),
  pricing: modelPricingSchema.optional(),
  pricingSource: z.literal('builtin').optional(),
});

export function parseSessionUsageResult(value: unknown): SessionUsageResult | undefined {
  return sessionUsage.safeParse(value).success ? (value as SessionUsageResult) : undefined;
}

const sessionSummary = z.object({
  id,
  workspaceId: id.optional(),
  modeRef: id.optional(),
  member: z.object({ id, agentSessionId: id, parentSessionId: id }).optional(),
  runCount: count.optional(),
  turnCount: count.optional(),
  stepCount: count.optional(),
  cursor: z.custom<string>(isEventPosition).optional(),
  mainTurn: z.object({ ordinal: count, status: z.string() }).optional(),
  latestRun: z
    .object({ id, status: z.string(), pauseReason: runStopDetailsSchema.shape.pauseReason })
    .optional(),
  todos: z.array(z.object({ id: z.string(), content: z.string(), status: z.enum(todoStatuses) })).optional(),
});

export function parseSessionSummaryResult(value: unknown, requestedId: string): SessionSummary | undefined {
  const result = sessionSummary.safeParse(value);
  if (!result.success) return undefined;
  const { id, member } = result.data;
  const matches = member
    ? member.agentSessionId === requestedId && member.parentSessionId === id
    : id === requestedId;
  return matches ? (value as SessionSummary) : undefined;
}

const resultPosition = z.custom<string>(isEventPosition);
const historyMessage = z.object({
  actor: memberActorSchema.optional(),
  steering: z.literal(true).optional(),
  id: z.string(),
  runId: z.string(),
  position: resultPosition,
  role: z.enum(['user', 'assistant', 'tool', 'thinking']),
  text: z.string(),
  requestId: z.string().optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  toolStatus: z.enum(['success', 'error', 'denied', 'cancelled']).optional(),
  toolArguments: z.string().optional(),
  toolOutput: z.string().optional(),
  toolData: z.json().optional(),
  error: z.object({ code: z.string(), message: z.string().optional() }).optional(),
  nextOffset: z.number().int().positive().optional(),
});
const historyPage = z.object({
  through: z.custom<EventPosition>(isEventPosition),
  messages: z.array(historyMessage),
  nextBefore: resultPosition.optional(),
});

function validHistoryOffset(message: z.output<typeof historyMessage>, offset: number): boolean {
  const { text, nextOffset } = message;
  return nextOffset === undefined || (text.length > 0 && nextOffset === offset + text.length);
}

export function validSessionHistoryResult(
  command: Extract<HostCommand, { type: 'session.history' | 'session.history.message' }>,
  value: unknown,
): boolean {
  if (command.type === 'session.history.message') {
    const chunk = historyMessage.safeParse(value);
    return (
      chunk.success &&
      chunk.data.position === command.position &&
      validHistoryOffset(chunk.data, command.offset)
    );
  }

  const result = historyPage.safeParse(value);
  if (!result.success) return false;
  const { through, messages, nextBefore } = result.data;
  if (
    (command.through !== undefined && through !== command.through) ||
    messages.length > command.limit ||
    (nextBefore !== undefined && nextBefore !== messages[0]?.position)
  )
    return false;

  const snapshot = BigInt(through);
  const before = command.before === undefined ? undefined : BigInt(command.before);
  let previous = 0n;
  for (const message of messages) {
    const position = BigInt(message.position);
    if (position <= previous || position > snapshot || (before !== undefined && position >= before))
      return false;
    if (!validHistoryOffset(message, 0)) return false;
    previous = position;
  }
  return true;
}

const sessionList = z
  .array(
    z.object({
      id,
      workspaceId: id,
      title: z.string(),
      folder: z.enum(['active', 'archived', 'removed']).optional(),
      status: z.string(),
      createdAt: z.string(),
      updatedAt: z.string(),
      modeRef: z.string().optional(),
      firstUserMessage: z.string().optional(),
      runCount: count,
      latestRunId: z.string().optional(),
      latestRunStatus: z.string().optional(),
    }),
  )
  .max(MAX_SESSION_LIST_LIMIT);

const sessionExportPage = z.object({
  sessionId: z.string().min(1),
  through: z.custom<EventPosition>(isEventPosition),
  records: z
    .array(
      z.object({
        position: resultPosition,
        ts: z.string(),
        sessionId: z.string(),
        runId: z.string().nullable(),
        agentId: z.string().nullable(),
        agentRole: z.enum(['main', 'worker']),
        memberId: z.string().optional(),
        kind: z.string(),
        payload: z.unknown(),
      }),
    )
    .max(MAX_SESSION_EXPORT_LIMIT),
  nextAfter: resultPosition.optional(),
});

export function parseSessionListResult(
  value: unknown,
  workspaceId?: string,
  limit?: number,
): readonly SessionListItem[] | undefined {
  const result = sessionList.safeParse(value);
  if (!result.success || (limit !== undefined && result.data.length > limit)) return undefined;
  if (workspaceId !== undefined && result.data.some((session) => session.workspaceId !== workspaceId))
    return undefined;
  return result.data;
}

export function parseSessionExportResult(
  value: unknown,
  request: Pick<Extract<HostCommand, { type: 'session.export' }>, 'after' | 'through' | 'limit'>,
): SessionExportPage | undefined {
  const result = sessionExportPage.safeParse(value);
  if (!result.success) return undefined;
  const { sessionId, through, records, nextAfter } = result.data;
  if (records.length > (request.limit ?? DEFAULT_SESSION_EXPORT_LIMIT)) return undefined;
  if (request.through !== undefined && through !== request.through) return undefined;

  const snapshot = BigInt(through);
  let previous = BigInt(request.after ?? '0');
  for (const record of records) {
    if (record.sessionId !== sessionId) return undefined;
    const position = BigInt(record.position);
    if (position <= previous || position > snapshot) return undefined;
    previous = position;
  }
  if (nextAfter !== undefined && records.at(-1)?.position !== nextAfter) return undefined;
  return result.data;
}

export type SessionResultSchemasMatchCore = [
  Assert<Equal<Wire<z.output<typeof sessionUsage>>, Wire<SessionUsageResult>>>,
  Assert<Equal<Wire<z.output<typeof sessionSummary>>, Wire<SessionSummary>>>,
  Assert<Equal<Wire<z.output<typeof sessionList>>, Wire<readonly SessionListItem[]>>>,
  Assert<Equal<Wire<z.output<typeof sessionExportPage>>, Wire<SessionExportPage>>>,
  Assert<Equal<Wire<z.output<typeof historyMessage>>, Wire<SessionHistoryMessage>>>,
  Assert<Equal<Wire<z.output<typeof historyPage>>, Wire<SessionHistoryPage>>>,
];
