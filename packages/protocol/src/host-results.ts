import {
  DEFAULT_SESSION_LIST_LIMIT,
  nonTerminalRunStatuses,
  terminalRunStatuses,
} from '@saturn-universe/core';
import type {
  ApprovalId,
  EventPosition,
  HostCommand,
  RunId,
  RunProgressPage,
  RunTimelinePage,
  Session,
  SessionExportPage,
  SessionHistoryMessage,
  SessionHistoryPage,
  SessionListItem,
  SurfaceCompactionReceipt,
  ToolCallId,
  TurnId,
  Workspace,
} from '@saturn-universe/core';
import { z } from 'zod';
import { validContextQueryResult, validSurfaceQueryResult } from './diagnostic-results.js';
import type { ContextQueryResult, SurfaceQueryResult } from './diagnostic-results.js';
import { modeSummary, parseHostStatusResult, type HostStatusSnapshot } from './host-status.js';
import { parseRunProgressResult, validRunTimelineResult } from './run-event-results.js';
import { validRunQueryResult, type RunQueryResult } from './run-query-result.js';
import {
  parseSessionExportResult,
  parseSessionListResult,
  parseSessionSummaryResult,
  parseSessionUsageResult,
  validSessionHistoryResult,
  type SessionSummary,
  type SessionUsageResult,
} from './session-results.js';
import { validTeamInboxResult, validTeamQueryResult } from './team-results.js';
import type { TeamInboxResult, TeamQueryResult } from './team-results.js';
import { eventPositionSchema as eventPosition, modelDisplaySchema } from './wire-shapes.js';
import type { Assert, Equal, ModelDisplay, Wire } from './wire-shapes.js';

type CreationReceipt = {
  readonly cursor?: EventPosition;
};

export interface HostCommandResults {
  readonly 'host.status': HostStatusSnapshot;
  readonly 'host.shutdown': Readonly<z.output<typeof hostShutdown>>;
  readonly 'run.model': ModelDisplay;
  readonly 'run.summary': Readonly<z.output<typeof runSummary>>;
  readonly 'run.submit': Readonly<Wire<z.output<typeof runSubmission>>>;
  readonly 'run.resume': Readonly<z.output<typeof runResume>>;
  readonly 'run.cancel': Readonly<Wire<z.output<typeof runCancellation>>>;
  readonly 'agent.message': Readonly<z.output<typeof deliveryReceipt>>;
  readonly 'agent.followup': HostCommandResults['run.submit'];
  readonly 'run.steer': Readonly<z.output<typeof runSteering>>;
  readonly 'board.action': Readonly<z.output<typeof boardActionReceipt>>;
  readonly 'run.query': RunQueryResult;
  readonly 'run.progress': RunProgressPage;
  readonly 'run.timeline': RunTimelinePage;
  readonly 'team.query': TeamQueryResult;
  readonly 'team.inbox': TeamInboxResult;
  readonly 'session.queue': { revision: string; items: { id: string; text: string }[]; applied: boolean };
  readonly 'run.withdraw': { withdrawn: boolean };
  readonly 'session.query': SessionSummary;
  readonly 'session.mode.select': Readonly<Wire<z.output<typeof sessionModeSelection>>>;
  readonly 'session.btw': Readonly<z.output<typeof sideQuestion>>;
  readonly 'session.usage': SessionUsageResult;
  readonly 'session.history': SessionHistoryPage;
  readonly 'session.history.message': SessionHistoryMessage;
  readonly 'session.export': SessionExportPage;
  readonly 'session.list': readonly SessionListItem[];
  readonly 'session.update': {
    sessionId: string;
    title: string;
    folder: NonNullable<SessionListItem['folder']>;
  };
  readonly 'workspace.query': readonly Pick<Workspace, 'id'>[];
  readonly 'workspace.create': CreationReceipt & { readonly workspaceId: Workspace['id'] };
  readonly 'session.create': CreationReceipt & { readonly sessionId: Session['id'] };
  readonly 'surface.compact': SurfaceCompactionReceipt;
  readonly 'surface.query': SurfaceQueryResult;
  readonly 'context.query': ContextQueryResult;
  readonly 'tool.approval.resolve': Readonly<z.output<typeof approvalResolution>>;
  readonly 'operator.respond': Readonly<z.output<typeof operatorResponseReceipt>>;
  readonly 'tool.reconcile': Readonly<z.output<typeof toolReconciliation>>;
}

const hostShutdown = z.object({ stopping: z.literal(true) });
const hasIdentifier = (value: unknown) => typeof value === 'string' && value.length > 0;
const workspaceId = z.custom<Workspace['id']>(hasIdentifier);
const workspaceList = z.array(z.object({ id: workspaceId }));
const cursor = eventPosition.optional();
const workspaceCreation = z.object({ workspaceId, cursor });
const sessionCreation = z.object({ sessionId: z.custom<Session['id']>(hasIdentifier), cursor });
const sessionModeSelection = sessionCreation.extend({ mode: modeSummary, cursor: eventPosition });
const runId = z.custom<RunId>(hasIdentifier);
const runSummary = z.strictObject({
  runId,
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
    })
    .optional(),
  status: z.enum([...nonTerminalRunStatuses, ...terminalRunStatuses]),
});
const runSubmission = z.object({ runId, turnId: z.custom<TurnId>(hasIdentifier), cursor });
const runResume = z.object({ runId, cursor: eventPosition });
const operatorResponseReceipt = runResume.extend({
  requestId: z.custom<ApprovalId>(hasIdentifier),
  outcome: z.enum(['resolved', 'already_processed']),
});
const runCancellation = runResume.extend({ status: z.string().optional() });
const deliveryFields = z.object({
  commandId: z.string(),
  agentSessionId: z.string(),
  memberId: z.string(),
  status: z.enum(['accepted', 'delivered', 'undelivered']),
  position: eventPosition,
});
const runSteering = deliveryFields.partial().extend({ runId, accepted: z.literal(true) });
const boardActionReceipt = z.object({
  runId,
  accepted: z.literal(true),
  items: z
    .array(
      z.object({
        id: z.string(),
        memberId: z.string(),
        files: z.number(),
        bytes: z.number(),
        status: z.string(),
      }),
    )
    .max(20)
    .optional(),
  nextOffset: z.number().optional(),
  verified: z.string().optional(),
  file: z
    .object({
      name: z.string(),
      sha256: z.string(),
      size: z.number(),
      offset: z.number(),
      base64: z.string().max(262144),
    })
    .optional(),
});
const deliveryReceipt = deliveryFields.extend({ runId, accepted: z.literal(true) });
const sideQuestion = z.object({ answer: z.string().trim().min(1) });
const surfaceCompaction = z.object({
  runId,
  compactionId: z.string().min(1),
  replacedCount: z.number().int().positive(),
  cursor: eventPosition,
});
const approvalResolution = z.object({
  approvalId: z.custom<ApprovalId>(hasIdentifier),
  cursor: eventPosition,
  outcome: z.enum(['resolved', 'already_processed']).optional(),
  approved: z.boolean().optional(),
  decidedBy: z.string().min(1).optional(),
  decidedByMemberId: z.string().min(1).optional(),
  decidedAt: z.string().datetime().optional(),
});
const toolReconciliation = z.object({
  toolCallId: z.custom<ToolCallId>(hasIdentifier),
  cursor: eventPosition,
});

export function validHostCommandResult(command: HostCommand, result: unknown): boolean {
  switch (command.type) {
    case 'host.status':
      return parseHostStatusResult(result) !== undefined;
    case 'host.shutdown':
      return hostShutdown.safeParse(result).success;
    case 'run.model':
      return modelDisplaySchema.safeParse(result).success;
    case 'run.summary': {
      const summary = runSummary.safeParse(result);
      return summary.success && summary.data.runId === command.runId;
    }
    case 'agent.message': {
      const receipt = deliveryReceipt.safeParse(result);
      return (
        receipt.success &&
        receipt.data.runId === command.runId &&
        receipt.data.agentSessionId === command.agentSessionId
      );
    }
    case 'agent.followup':
    case 'run.submit':
      return runSubmission.safeParse(result).success;
    case 'run.resume':
      // Resuming a checkpoint creates a new Run rather than transitioning the original.
      return runResume.safeParse(result).success;
    case 'run.cancel': {
      const receipt = runCancellation.safeParse(result);
      return receipt.success && receipt.data.runId === command.runId;
    }
    case 'run.steer': {
      const receipt = runSteering.safeParse(result);
      return receipt.success && receipt.data.runId === command.runId;
    }
    case 'run.query':
      return validRunQueryResult(result, command.runId);
    case 'run.progress':
      return parseRunProgressResult(result, command) !== undefined;
    case 'run.timeline':
      return validRunTimelineResult(result, command);
    case 'team.query':
      return validTeamQueryResult(command, result);
    case 'team.inbox':
      return validTeamInboxResult(command, result);
    case 'run.withdraw':
      return z.strictObject({ withdrawn: z.boolean() }).safeParse(result).success;
    case 'session.queue':
      return z
        .strictObject({
          revision: z.string().min(1),
          items: z
            .array(
              z.strictObject({
                id: z.string().uuid(),
                text: z
                  .string()
                  .min(1)
                  .max(131072)
                  .refine((t) => !!t.trim() && !t.trimStart().startsWith('/')),
              }),
            )
            .max(64),
          applied: z.boolean(),
        })
        .safeParse(result).success;
    case 'session.query':
      return parseSessionSummaryResult(result, command.sessionId) !== undefined;
    case 'session.mode.select': {
      const receipt = sessionModeSelection.safeParse(result);
      return receipt.success && receipt.data.sessionId === command.sessionId;
    }
    case 'session.btw':
      return sideQuestion.safeParse(result).success;
    case 'session.usage':
      return parseSessionUsageResult(result) !== undefined;
    case 'session.history':
    case 'session.history.message':
      return validSessionHistoryResult(command, result);
    case 'session.export':
      return parseSessionExportResult(result, command) !== undefined;
    case 'session.update':
      return z
        .strictObject({
          sessionId: z.literal(command.sessionId),
          title: z.string(),
          folder: z.enum(['active', 'archived', 'removed']),
        })
        .safeParse(result).success;
    case 'session.list':
      return (
        parseSessionListResult(result, command.workspaceId, command.limit ?? DEFAULT_SESSION_LIST_LIMIT) !==
        undefined
      );
    case 'workspace.query':
      return workspaceList.safeParse(result).success;
    case 'workspace.create':
      return workspaceCreation.safeParse(result).success;
    case 'session.create':
      return sessionCreation.safeParse(result).success;
    case 'surface.compact': {
      const receipt = surfaceCompaction.safeParse(result);
      return receipt.success && receipt.data.runId === command.runId;
    }
    case 'surface.query':
      return validSurfaceQueryResult(result, command.agentSessionId);
    case 'context.query':
      return validContextQueryResult(result, command.runId);
    case 'operator.respond': {
      const receipt = operatorResponseReceipt.safeParse(result);
      return (
        receipt.success &&
        receipt.data.runId === command.runId &&
        receipt.data.requestId === command.requestId
      );
    }
    case 'tool.approval.resolve': {
      const receipt = approvalResolution.safeParse(result);
      return (
        receipt.success &&
        receipt.data.approvalId === command.decision.approvalId &&
        (command.decision.decidedAt !== undefined ||
          (receipt.data.outcome !== undefined &&
            receipt.data.approved !== undefined &&
            receipt.data.decidedBy !== undefined &&
            receipt.data.decidedAt !== undefined))
      );
    }
    case 'board.action': {
      const receipt = boardActionReceipt.safeParse(result);
      return receipt.success && receipt.data.runId === command.runId;
    }
    case 'tool.reconcile': {
      const receipt = toolReconciliation.safeParse(result);
      return receipt.success && receipt.data.toolCallId === command.toolCallId;
    }
  }
}

export type HostResultCommandsAreExhaustive = Assert<Equal<keyof HostCommandResults, HostCommand['type']>>;

export type WorkspaceAndSessionResultSchemasMatchContracts = [
  Assert<Equal<Wire<z.output<typeof workspaceList>>, Wire<HostCommandResults['workspace.query']>>>,
  Assert<Equal<Wire<z.output<typeof workspaceCreation>>, Wire<HostCommandResults['workspace.create']>>>,
  Assert<Equal<Wire<z.output<typeof sessionCreation>>, Wire<HostCommandResults['session.create']>>>,
];

export type SurfaceCompactionResultSchemaMatchesContract = Assert<
  Equal<Wire<z.output<typeof surfaceCompaction>>, Wire<SurfaceCompactionReceipt>>
>;
