import { turnStatuses } from '@saturn-universe/core';
import type { HostCommand, Id, TeamState } from '@saturn-universe/core';
import { z } from 'zod';
import type { Assert, Equal, Wire } from './wire-shapes.js';

export type TeamQueryResult = Pick<TeamState, 'runId' | 'concurrency' | 'members' | 'tasks'> &
  Partial<Pick<TeamState, 'inbox' | 'plan'>> & {
    readonly sessionId?: string | undefined;
  };

export type TeamInboxResult = Pick<TeamState, 'runId' | 'inbox'>;

const id = z.string().min(1);
const brandedId = <K extends string>() => id.transform((value) => value as Id<K>);
const runId = brandedId<'run'>();
const workStatus = z.enum(['waiting', 'stopped', ...turnStatuses]);
const member = z.object({
  id,
  parent: id.nullable(),
  agentSessionId: brandedId<'agent-session'>(),
  turnId: brandedId<'turn'>().optional(),
  status: workStatus,
  childWait: z.object({ memberIds: z.array(id), mode: z.enum(['any', 'all']) }).optional(),
  stopRequest: z
    .object({
      requestedBy: z.literal('main'),
      reason: z.string(),
      requestedByActor: z
        .object({
          kind: z.literal('user'),
          memberId: id,
          name: z.string(),
          role: z.enum(['observer', 'collaborator', 'lead']),
        })
        .optional(),
    })
    .optional(),
});
const task = z.object({
  memberId: id,
  task: z.string(),
  turnId: brandedId<'turn'>().optional(),
  status: workStatus,
  resultMessageId: brandedId<'message'>().optional(),
});
const message = z.object({
  messageId: id,
  from: id,
  to: id,
  text: z.string(),
  sentAt: z.string(),
  readAt: z.string().optional(),
});
const plan = z.object({
  plannerAgentSessionId: brandedId<'agent-session'>(),
  decision: z.enum(['single', 'team']),
  reason: z.string(),
  summary: z.string().optional(),
  fallback: z.boolean().optional(),
  evidence: z.array(z.string()).optional(),
  executionSteps: z.array(z.string()).optional(),
  verificationCriteria: z.array(z.string()).optional(),
  plannedAt: z.string(),
});
const teamInbox = z.object({ runId, inbox: z.array(message) });
const teamQuery = z.object({
  ...teamInbox.partial({ inbox: true }).shape,
  sessionId: id.optional(),
  concurrency: z.number().int().positive(),
  members: z.array(member),
  tasks: z.array(task),
  plan: plan.optional(),
});

export function validTeamQueryResult(
  command: Extract<HostCommand, { type: 'team.query' }>,
  value: unknown,
): boolean {
  const result = teamQuery.safeParse(value);
  if (!result.success || result.data.runId !== command.runId) return false;
  const { members } = result.data;
  return new Set(members.map(({ id }) => id)).size === members.length;
}

export function validTeamInboxResult(
  command: Extract<HostCommand, { type: 'team.inbox' }>,
  value: unknown,
): boolean {
  const result = teamInbox.safeParse(value);
  return (
    result.success &&
    result.data.runId === command.runId &&
    (command.memberId === undefined || result.data.inbox.every(({ to }) => to === command.memberId))
  );
}

export type TeamResultSchemasMatchContracts = [
  Assert<Equal<Wire<z.output<typeof teamQuery>>, Wire<TeamQueryResult>>>,
  Assert<Equal<Wire<z.output<typeof teamInbox>>, Wire<TeamInboxResult>>>,
];
