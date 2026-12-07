import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostCommandInput, HostCommandResults } from '@saturn-universe/protocol';
import { CliError, isHostConnectionError, SubmissionReceiptError } from './cli-diagnostics.js';
import { request, type HostTarget } from './client.js';
import type { ReconciliationSelection } from './reconcile-command.js';

interface HostCommandOptions {
  readonly commandId?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export async function sendHostCommand<Type extends keyof HostCommandResults>(
  root: HostTarget,
  command: { readonly type: Type } & Extract<HostCommandInput, { readonly type: Type }>,
  { commandId = randomUUID(), timeoutMs, signal }: HostCommandOptions = {},
): Promise<HostCommandResults[Type]> {
  const reply = await request(root, command, commandId, timeoutMs, signal);
  if (!reply.ok) throw reply.error;
  // The client validates the reply against the decoded command before returning it.
  return reply.result as unknown as HostCommandResults[Type];
}

export async function retryRunSubmission<T>(
  commandId: string,
  send: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let retry = false; ; retry = true) {
    try {
      return await send();
    } catch (error) {
      signal?.throwIfAborted();
      if (
        !(error instanceof CliError) ||
        (!isHostConnectionError(error.code) && error.code !== 'INVALID_REPLY')
      )
        throw error;
      if (retry) throw new SubmissionReceiptError(commandId, error);
      await delay(150, undefined, { signal });
    }
  }
}

export async function ensureHostWorkspace(
  root: string,
  options: HostCommandOptions = {},
): Promise<HostCommandResults['workspace.create']> {
  const workspaces = await sendHostCommand(root, { type: 'workspace.query' }, options);
  if (workspaces.length) return { workspaceId: workspaces[0]!.id };

  const commandId = `cli:workspace:${createHash('sha256').update(root).digest('hex')}`;
  return sendHostCommand(
    root,
    { type: 'workspace.create', rootUri: pathToFileURL(root).href },
    { ...options, commandId },
  );
}

export async function reconcileRunTool(
  root: string,
  runId: string,
  command: ReconciliationSelection,
  options?: HostCommandOptions,
) {
  const run = await sendHostCommand(root, { type: 'run.query', runId }, options);
  if ('allUnknown' in command) {
    const toolCallIds = [];
    let cursor: HostCommandResults['tool.reconcile']['cursor'] | undefined;
    for (const tool of run.tools ?? []) {
      if (tool.status !== 'outcome_unknown') continue;
      const toolCallId = tool.call.id;
      const identity = createHash('sha256')
        .update(JSON.stringify([options?.commandId ?? null, runId, toolCallId, command.decision]))
        .digest('hex');
      const receipt = await sendHostCommand(
        root,
        { type: 'tool.reconcile', toolCallId, decision: command.decision },
        { ...options, commandId: `cli:reconcile:${identity}` },
      );
      toolCallIds.push(receipt.toolCallId);
      cursor = receipt.cursor;
    }
    return { toolCallIds, ...(cursor === undefined ? {} : { cursor }) };
  }
  if (!run.tools?.some((tool) => tool.call.id === command.toolCallId)) throw new CliError('INVALID_COMMAND');
  return sendHostCommand(root, command, options);
}

type ApprovalCommand = Extract<HostCommandInput, { type: 'tool.approval.resolve' }>;
type ApprovalTarget = Pick<ApprovalCommand['decision'], 'approvalId' | 'toolCallId'>;
type ApprovalChoice = {
  readonly approved: boolean;
  readonly decidedAt?: string | undefined;
  readonly decidedBy?: string | undefined;
  readonly reason?: string | undefined;
  readonly deferResume?: boolean | undefined;
};

export function approvalCommand(
  { approvalId, toolCallId }: ApprovalTarget,
  {
    approved,
    decidedAt = new Date().toISOString(),
    decidedBy = 'cli',
    reason = approved ? 'Approved from CLI' : 'Denied from CLI',
    deferResume,
  }: ApprovalChoice,
): ApprovalCommand {
  return {
    type: 'tool.approval.resolve',
    ...(deferResume ? { resume: false } : {}),
    decision: { approvalId, toolCallId, approved, decidedAt, decidedBy, reason },
  };
}

export async function resolveRunApproval(
  root: string,
  runId: string,
  choice: ApprovalChoice & {
    readonly approvalId?: string | undefined;
    readonly toolCallId?: string | undefined;
  },
  options?: HostCommandOptions,
) {
  const { approvalId, toolCallId } = choice;
  const explicitPair = approvalId !== undefined && toolCallId !== undefined;
  const run = await sendHostCommand(root, { type: 'run.query', runId }, options);
  const selected = run.tools?.find(
    ({ call, approval }) =>
      approval &&
      !approval.request.operator &&
      (explicitPair || approval.status === 'pending') &&
      (approvalId === undefined || approval.request.approvalId === approvalId) &&
      (toolCallId === undefined || call.id === toolCallId),
  );
  if (!selected?.approval) {
    if (approvalId !== undefined || toolCallId !== undefined) throw new CliError('INVALID_COMMAND');
    return undefined;
  }
  const command = approvalCommand(
    { approvalId: selected.approval.request.approvalId, toolCallId: selected.call.id },
    { ...choice, decidedAt: choice.decidedAt ?? selected.approval.decision?.decidedAt },
  );
  const receipt = await sendHostCommand(root, command, options);
  return { receipt, toolCallId: selected.call.id };
}
