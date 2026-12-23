import {
  agentExecutionRole,
  canRunAlongsideBlockedTool,
  canonicalJson,
  earlierDeadline,
  isLimited,
  matchesOperatorResponse,
  reportDiagnostic,
  resolveSubagentWallTimeMs,
  RuntimeError,
  snapshotToolPermissionRequest,
  tightenToolPermission,
  validateArtifactRef,
  validateStartedRun,
  waitForOperation,
} from '@saturn-universe/core';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  AgentSessionId,
  ArtifactReader,
  BudgetUsage,
  ContentPart,
  LoggerPort,
  ToolExecutor,
  ToolBatchInput,
  ToolBatchResult,
  ToolExecution,
  ToolExecutionReader,
  ToolPermissionPolicy,
  ExecutionEnvironmentReader,
  ExecutionEnvironment,
  RuntimeStateReader,
  RuntimeJournal,
  RuntimeClock,
  Hash,
  StepId,
  AttemptId,
  ToolContext,
  ToolResult,
  ToolOutcome,
  ToolObservation,
  ToolUnknownDisposition,
  ToolAttempt,
  ToolHandler,
  ToolCallId,
  ToolApprovalDecision,
  MemberActor,
  ReconciliationDecision,
  CommandId,
  EventIntent,
  ApprovalId,
  MessageId,
  RunId,
  TurnId,
  RunConfig,
  RuntimeHooks,
  ToolPermissionPolicyRequest,
  OperatorResponse,
} from '@saturn-universe/core';
import { boundedObservation } from './observation-budget.js';
import type { Registry } from './registry.js';
import { dataReviewToolName } from './data-review.js';
import { askOperatorToolName, readOperatorPrompt } from './operator.js';
import { isTeamMemberControlTool, spawnTeamToolName, teamNotifyParentToolName } from './team.js';
import {
  fileWriteEvidence,
  managedShellVersion,
  normalizedWritePath,
  outsideWorkspacePrefix,
  processTimeoutMs,
  ToolLocks,
} from './workspace.js';
import type { ToolLock } from './workspace.js';

export const maxPluginTimeoutMs = 7_200_000;

type ApprovalChoice = Omit<ToolApprovalDecision, 'decidedAt' | 'decidedBy'> &
  Partial<Pick<ToolApprovalDecision, 'decidedAt' | 'decidedBy'>>;

interface ToolPermitScope {
  readonly key: string;
  readonly workspaceWriteDirectory?: string;
}

export interface ExecutorDependencies {
  logger: LoggerPort;
  registry: Registry;
  pluginGenerations?: (sourceId: string) => readonly { version: string; status: 'active' | 'draining' }[];
  reader: ToolExecutionReader;
  state: RuntimeStateReader;
  environment: ExecutionEnvironmentReader;
  artifactReader?: ArtifactReader;
  journal: RuntimeJournal;
  policy: ToolPermissionPolicy;
  restrictAccess?: (
    request: ToolPermissionPolicyRequest,
    env: ExecutionEnvironment,
    base: Awaited<ReturnType<ToolPermissionPolicy['evaluate']>>,
  ) => Awaited<ReturnType<ToolPermissionPolicy['evaluate']>>;
  hooks?: (config: RunConfig, environment: ExecutionEnvironment) => RuntimeHooks;
  toolPermitScope?: (env: ExecutionEnvironment) => Promise<ToolPermitScope | undefined>;
  onOperatorRequest?(runId: RunId, request: import('@saturn-universe/core').ToolApprovalRequest): void;
  isAgentIsolated?: (runId: RunId, agentSessionId: AgentSessionId) => boolean;
  clock: RuntimeClock;
  hash: Hash;
  id(): string;
  instanceId: string;
  epoch: number;
}
export interface Executor extends ToolExecutor {
  clearFileSnapshots(runId: RunId): void;
  clearRun(runId: RunId): void;
  resolveApproval(
    decision: ApprovalChoice,
    commandId: CommandId,
    resume?: boolean,
    automatic?: boolean,
    actor?: MemberActor,
  ): Promise<'resolved' | 'already_processed'>;
  resolveOperatorResponse(
    runId: RunId,
    requestId: ApprovalId,
    response: OperatorResponse,
    commandId: CommandId,
    actor?: MemberActor,
  ): Promise<'resolved' | 'already_processed'>;
  expireOperatorRequest(requestId: ApprovalId): Promise<boolean>;
  reconcile(callId: ToolCallId, decision: ReconciliationDecision, commandId: CommandId): Promise<void>;
  settleUnknown(runId: RunId, turnId: TurnId): Promise<readonly ToolExecution[]>;
}
const artifact = z.unknown().refine((value) => value !== undefined, 'artifact is required');
const toolContent = z.array(
  z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('text'), text: z.string() }),
    z.strictObject({ type: z.literal('image'), artifact, alt: z.string().optional() }),
    z.strictObject({ type: z.literal('file'), artifact, name: z.string() }),
  ]),
);
const observationSchema = z.strictObject({
  effect: z.enum(['none', 'applied', 'unknown']),
  evidenceRef: z.string().optional(),
  outcome: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('success'), content: toolContent, data: z.json().optional() }),
    z.strictObject({
      status: z.enum(['error', 'denied', 'cancelled']),
      error: z.strictObject({ code: z.string(), message: z.string(), retryable: z.boolean() }),
      data: z.json().optional(),
    }),
  ]),
});
type LiveInvocations = Map<AttemptId, { session: AgentSessionId; done: Promise<void> }>;

export function createToolExecutor(d: ExecutorDependencies): Executor {
  const locks = new ToolLocks();
  const activeInvocations: LiveInvocations = new Map();
  const fileSnapshotsByRun = new Map<RunId, Map<string, Map<string, string>>>();
  function fileSnapshots(input: ToolBatchInput) {
    let sessions = fileSnapshotsByRun.get(input.runId);
    if (!sessions) fileSnapshotsByRun.set(input.runId, (sessions = new Map()));
    let files = sessions.get(input.agentSessionId);
    if (!files) sessions.set(input.agentSessionId, (files = new Map()));
    return files;
  }
  async function executeBatch(
    input: ToolBatchInput,
    stopReason?: 'timeout' | 'limit',
  ): Promise<ToolBatchResult> {
    const env = await d.environment.load(input.runId, input.agentSessionId);
    let calls = (await d.reader.pending(input.turnId))
      .filter((call) => call.call.assistantMessageId === input.assistantMessageId)
      .sort((a, b) => a.call.callIndex - b.call.callIndex);
    for (const call of calls.filter((call) => call.status === 'running'))
      await unknown(d, env, call, 'Host lost an in-flight tool attempt');
    calls = await reload(d, input, calls);
    const run = await d.state.run(input.runId);
    const stopped = input.signal.aborted || run.status === 'cancelling' ? 'cancelled' : stopReason;
    if (stopped) {
      await reconcileUnknown(input, env, calls, stopReason);
      calls = await reload(d, input, calls);
      for (const call of calls.filter(
        (call) => call.status !== 'outcome_unknown' && call.status !== 'settled',
      )) {
        const pending = call.approval?.status === 'pending' ? call.approval.request : undefined;
        const expired = Boolean(pending && Date.parse(d.clock.now()) >= Date.parse(pending.expiresAt));
        if (pending)
          await d.journal.append(`approval:${pending.approvalId}:stopped`, [
            d.journal.event('tool.approval.resolved', env.route, {
              decision: {
                approvalId: pending.approvalId,
                toolCallId: call.call.id,
                approved: false,
                decidedBy: 'runtime',
                decidedAt: d.clock.now(),
                reason: expired ? 'Approval expired' : 'Run stopped',
              },
            }),
          ]);
        const expiredRequest = expired
          ? pending
          : call.approval?.status === 'denied' &&
              call.approval.request.operator &&
              call.approval.decision.decidedBy === 'runtime' &&
              call.approval.decision.reason === 'Approval expired'
            ? call.approval.request
            : undefined;
        if (expiredRequest)
          await reject(
            d,
            env,
            call,
            expiredRequest.operator ? 'OPERATOR_REQUEST_EXPIRED' : 'APPROVAL_EXPIRED',
            expiredRequest.operator ? 'Operator request expired' : 'Approval expired',
            true,
            expiredRequest.approvalId,
          );
        else if (stopped !== 'cancelled') await exhausted(d, env, call);
        else
          await settle(
            d,
            env,
            call,
            {
              status: 'cancelled',
              error: {
                code: 'CANCELLED',
                message: 'Cancelled before tool execution',
                retryable: false,
              },
            },
            'none',
          );
      }
      if (stopped !== 'cancelled')
        return { status: 'interrupted', reason: stopped, callIds: calls.map((call) => call.call.id) };
      return {
        status: 'cancelled',
        unresolvedCallIds: calls
          .filter((call) => call.status === 'outcome_unknown')
          .map((call) => call.call.id),
      };
    }
    if (!calls.length) return { status: 'settled', callIds: [] };
    const startedRun = validateStartedRun(run, env.config.limits);
    const turn = await d.state.turn(input.turnId);
    const deadlineAt = earlierDeadline(startedRun.deadlineAt, turn.deadlineAt);
    const subagentWall = resolveSubagentWallTimeMs(env.config.limits);
    const limitWallTimeMs =
      turn.deadlineAt && isLimited(subagentWall)
        ? subagentWall
        : isLimited(env.config.limits.wallTimeMs)
          ? env.config.limits.wallTimeMs
          : undefined;
    const dynamicTeam = env.config.team ? undefined : await d.state.team?.(input.runId);
    const hasTeam = Boolean(env.config.team || dynamicTeam);
    if (env.config.retry.toolOutcomePolicy === 'agent_first' && calls.some(isUnknownCall)) {
      await reconcileUnknown(input, env, calls);
      calls = await reload(d, input, calls);
    }
    const unresolved = calls.filter((call) => call.status === 'outcome_unknown');
    const validated = new Map<ToolCallId, import('@saturn-universe/core').JsonValue>();
    const approvals: EventIntent[] = [];
    const unavailable = new Map<ToolCallId, RuntimeError>();
    for (const call of calls) {
      if (call.status === 'settled' || call.status === 'outcome_unknown') continue;
      if (call.approval?.status === 'pending') {
        if (Date.parse(d.clock.now()) >= Date.parse(call.approval.request.expiresAt))
          await expireOperatorRequest(call.approval.request.approvalId);
      }
      const current = await d.reader.read(call.call.id);
      if (current.status === 'settled' || current.approval?.status === 'pending') continue;
      if (current.approval?.status === 'denied') {
        const operator = current.approval.request.operator;
        const expired =
          current.approval.decision.decidedBy === 'runtime' &&
          current.approval.decision.reason === 'Approval expired';
        await reject(
          d,
          env,
          current,
          expired
            ? operator
              ? 'OPERATOR_REQUEST_EXPIRED'
              : 'APPROVAL_EXPIRED'
            : operator
              ? 'OPERATOR_REQUEST_CANCELLED'
              : 'APPROVAL_DENIED',
          current.approval.decision.reason,
          true,
          current.approval.request.approvalId,
        );
        continue;
      }
      if (unresolved.some((blocked) => !canRunAlongsideBlockedTool(current, blocked))) continue;
      const binding = current.definition
        ? await d.registry.resolveFrozen(current.definition).catch((error: unknown) => {
            if (!(error instanceof RuntimeError) || error.code !== 'PLUGIN_VERSION_UNAVAILABLE') throw error;
            if (current.approval || current.attempts.length) unavailable.set(current.call.id, error);
            return undefined;
          })
        : undefined;
      if (!binding || !current.definition) {
        const frozen = current.definition;
        const reason = frozen ? d.registry.frozenFailure(frozen) : 'missing_frozen_definition';
        d.logger.error(
          {
            code: 'TOOL_UNAVAILABLE',
            reason,
            toolCallId: current.call.id,
            runId: input.runId,
            requestedName: current.call.toolName,
            requestedVersion: current.call.toolVersion,
            canonicalName: frozen?.name ?? null,
            source: frozen?.source ?? null,
            // The snapshot pins a tool definition, not a plugin generation.
            // Report observed versions without guessing which one provided it.
            ...(frozen?.source.kind === 'plugin' && d.pluginGenerations
              ? { observedPluginGenerations: d.pluginGenerations(frozen.source.sourceId) }
              : {}),
            scopeKey: frozen?.scopeKey ?? null,
            frozenVersion: frozen?.version ?? null,
            definitionDigest: frozen ? (d.registry.pin(frozen).definitionDigest ?? null) : null,
            toolSetVersion: env.config.toolSetVersion,
            modeRef: env.config.modeRef,
          },
          'Frozen tool resolution failed',
        );
        if (!unavailable.has(current.call.id))
          await reject(d, env, current, 'TOOL_UNAVAILABLE', 'Frozen tool unavailable (' + reason + ')');
        continue;
      }
      if (
        current.call.arguments.kind === 'invalid' ||
        !d.registry.validateInput(
          current.call.toolName,
          current.call.toolVersion,
          current.call.arguments.value,
          current.definition.scopeKey,
        )
      ) {
        const detail =
          current.call.arguments.kind === 'invalid'
            ? 'Tool arguments must be valid JSON'
            : d.registry.describeInvalidInput(
                current.call.toolName,
                current.call.toolVersion,
                current.call.arguments.value,
                current.definition.scopeKey,
              );
        await reject(d, env, current, 'INVALID_ARGUMENTS', detail ?? 'Tool arguments rejected');
        continue;
      }
      validated.set(current.call.id, current.call.arguments.value);
      if (!current.attempts.length && !current.approval) {
        let resources: readonly string[];
        try {
          resources = await resolveResources(
            binding.handler,
            current.call.arguments.value,
            env,
            input.signal,
            current.definition.timeoutMs,
          );
        } catch (error) {
          if (input.signal.aborted) return executeBatch(input, stopReason);
          const failure = preflightError(d, current, error);
          await reject(d, env, current, failure.code, failure.message, preflightDenied(failure.code));
          continue;
        }
        const request: ToolPermissionPolicyRequest = {
          toolCallId: current.call.id,
          definition: current.definition,
          argumentsHash: d.hash(current.call.arguments),
          resources,
          policyVersion: env.config.policyVersion,
          runId: env.route.runId,
        };
        let permission: Awaited<ReturnType<ToolPermissionPolicy['evaluate']>>;
        try {
          permission = await d.policy.evaluate(request);
          if (d.restrictAccess) permission = d.restrictAccess(request, env, permission);
        } catch (error) {
          if (input.signal.aborted) return executeBatch(input, stopReason);
          const failure = preflightError(d, current, error);
          await reject(d, env, current, failure.code, failure.message);
          continue;
        }
        if (
          env.membership?.searchBranchId &&
          resources.some((value) => value.startsWith(outsideWorkspacePrefix))
        )
          permission = { decision: 'deny', reason: 'Search branches are confined to their workspace' };
        const hook = d.hooks?.(env.config, env).evaluateToolPermission;
        if (hook) {
          try {
            const memberId =
              env.membership?.teamMemberId ??
              (dynamicTeam && dynamicTeam.members.length > 1
                ? dynamicTeam.members.find(
                    ({ agentSessionId }) => agentSessionId === env.route.agentSessionId,
                  )?.id
                : undefined);
            const snapshot = snapshotToolPermissionRequest({
              ...request,
              arguments: current.call.arguments.value,
              agentSessionId: env.route.agentSessionId,
              ...(memberId === undefined ? {} : { memberId }),
              role: agentExecutionRole(env.config, env.membership),
            });
            permission = tightenToolPermission(
              permission,
              await waitForOperation(
                AbortSignal.any([input.signal, AbortSignal.timeout(env.config.limits.toolTimeoutMs)]),
                () => hook(snapshot, structuredClone(permission)),
              ),
            );
          } catch (error) {
            if (input.signal.aborted) return executeBatch(input, stopReason);
            const diagnosticId = d.id();
            reportDiagnostic(d.logger, error, diagnosticId, 'TOOL_PERMISSION_HOOK_FAILED', {
              runId: input.runId,
              toolCallId: current.call.id,
            });
            permission = { decision: 'deny', reason: `Tool permission hook failed (${diagnosticId})` };
          }
        }
        if (permission.decision === 'deny') {
          const code =
            env.config.policyVersion === '1' &&
            resources.some((value) => value.startsWith(outsideWorkspacePrefix))
              ? 'WORKSPACE_PATH_INVALID'
              : permission.code === 'INVALID_ARGUMENTS'
                ? 'INVALID_ARGUMENTS'
                : 'PERMISSION_DENIED';
          await reject(d, env, current, code, permission.reason, true);
          continue;
        }
        const asksOperator =
          current.definition.source.kind === 'builtin' && current.definition.name === askOperatorToolName;
        if (env.config.nonInteractive && (asksOperator || permission.decision === 'ask')) {
          await reject(
            d,
            env,
            current,
            'PERMISSION_DENIED',
            'This tool call requires an operator response during a non-interactive Run',
            true,
          );
          continue;
        }
        const operator = asksOperator ? readOperatorPrompt(current.call.arguments.value) : undefined;
        if (asksOperator && !operator) {
          await reject(d, env, current, 'INVALID_ARGUMENTS', 'Invalid operator request');
          continue;
        }
        if (operator || permission.decision === 'ask') {
          const approvalId = d.id() as ApprovalId;
          const teamWorker = env.membership?.role === 'worker' && env.membership.teamMemberId !== undefined;
          const approvalDeadline = teamWorker ? startedRun.deadlineAt : deadlineAt;
          const expiresAt =
            approvalDeadline ?? new Date(Date.parse(d.clock.now()) + 24 * 60 * 60 * 1000).toISOString();
          approvals.push(
            d.journal.event('tool.approval.requested', env.route, {
              request: {
                approvalId,
                toolCallId: current.call.id,
                argumentsHash: d.hash(current.call.arguments),
                toolVersion: current.call.toolVersion,
                policyVersion: env.config.policyVersion,
                resources,
                reason:
                  permission.decision === 'ask' ? permission.reason : 'Waiting for an operator response',
                expiresAt,
                ...(operator ? { operator } : {}),
              },
            }),
          );
        }
      }
    }
    calls = await reload(d, input, calls);
    const pending = calls.filter((call) => call.status !== 'settled' && call.status !== 'outcome_unknown');
    const state = await d.state.run(input.runId);
    const newApprovalIds = new Set(
      approvals.flatMap((event) =>
        event.type === 'tool.approval.requested' ? [event.payload.request.toolCallId] : [],
      ),
    );
    const waiting = pending.filter(
      (call) => call.approval?.status === 'pending' || newApprovalIds.has(call.call.id),
    );
    const hasPendingApproval = pending.some((call) => call.approval?.status === 'pending');
    const newCalls = pending.filter((call) => !call.attempts.length).length;
    const limits = env.config.limits;
    const budgets: BudgetUsage[] = [
      ...(deadlineAt && limitWallTimeMs !== undefined
        ? [
            {
              resource: 'timeMs' as const,
              used: Math.max(0, limitWallTimeMs + Date.parse(d.clock.now()) - Date.parse(deadlineAt)),
              max: limitWallTimeMs,
            },
          ]
        : []),
      ...(isLimited(limits.maxToolCalls)
        ? [
            {
              resource: 'toolCalls' as const,
              used: state.toolCallsStarted,
              max: limits.maxToolCalls,
              required: state.toolCallsStarted + newCalls,
            },
          ]
        : []),
      ...(isLimited(limits.maxSteps)
        ? [
            {
              resource: 'steps' as const,
              used: state.stepsStarted,
              max: limits.maxSteps,
              required: state.stepsStarted + pending.length,
            },
          ]
        : []),
      ...(isLimited(limits.maxTotalTokens)
        ? [
            {
              resource: 'tokens' as const,
              used: state.chargedUsage.inputTokens + state.chargedUsage.outputTokens,
              max: limits.maxTotalTokens,
            },
          ]
        : []),
    ];
    const exhaustedBudget = budgets.find(({ used, max, required }) =>
      required === undefined ? used >= max : required > max,
    );
    if (!unresolved.length && !hasPendingApproval && !unavailable.size && exhaustedBudget) {
      for (const call of pending) await exhausted(d, env, call);
      return {
        status: 'interrupted',
        reason: exhaustedBudget.resource === 'timeMs' ? 'timeout' : 'limit',
        budget: exhaustedBudget,
        callIds: calls.map((call) => call.call.id),
      };
    }
    if (state.status === 'paused') {
      await reconcileUnknown(input, env, calls);
      calls = await reload(d, input, calls);
      return {
        status: 'paused',
        reason: state.pauseReason!,
        callIds: calls.filter((call) => call.status !== 'settled').map((call) => call.call.id),
      };
    }
    const blockers = [...unresolved, ...waiting, ...pending.filter((call) => unavailable.has(call.call.id))];
    const runnable = exhaustedBudget
      ? []
      : pending.filter(
          (call) =>
            validated.has(call.call.id) &&
            blockers.every((blocked) => canRunAlongsideBlockedTool(call, blocked)),
        );
    let cursor = 0;
    const scope =
      (await d.toolPermitScope?.(env)) ??
      (d.isAgentIsolated?.(input.runId, input.agentSessionId)
        ? { key: `${input.runId}:${input.agentSessionId}` }
        : undefined);
    const toolState = {
      fileSnapshots: fileSnapshots(input),
      ...(scope?.workspaceWriteDirectory ? { workspaceWriteDirectory: scope.workspaceWriteDirectory } : {}),
    };
    const workers = Array.from(
      { length: Math.min(env.config.limits.maxParallelTools, runnable.length) },
      async () => {
        while (cursor < runnable.length) {
          const call = runnable[cursor++]!;
          const definition = call.definition!;
          const builtin = definition.source.kind === 'builtin';
          const outOfBand =
            builtin &&
            (definition.name === teamNotifyParentToolName ||
              definition.name === 'stop_process' ||
              isTeamMemberControlTool(definition.name));
          const runControl = builtin && [spawnTeamToolName, dataReviewToolName].includes(definition.name);
          const lockFiles =
            builtin &&
            !scope?.workspaceWriteDirectory &&
            ['write_file', 'edit_file', 'apply_patch'].includes(definition.name);
          const serialKey = runControl
            ? ['control', input.runId, definition.name]
            : ['scope', input.runId, scope?.key ?? (hasTeam ? input.runId : input.agentSessionId)];
          const lockKeys = lockFiles
            ? (resources: readonly string[] | undefined) =>
                resources?.map((resource) => JSON.stringify(['file', normalizedWritePath(resource)]))
            : definition.concurrency === 'serial_per_run' && !outOfBand
              ? () => [JSON.stringify(serialKey)]
              : undefined;
          await invoke(
            d,
            env,
            input,
            call,
            validated.get(call.call.id)!,
            deadlineAt,
            toolState,
            hasTeam,
            activeInvocations,
            lockKeys ? { locks, lockKeys } : undefined,
          );
        }
      },
    );
    for (const result of await Promise.allSettled(workers))
      if (result.status === 'rejected') throw result.reason;
    calls = await reload(d, input, calls);
    if (input.signal.aborted || (await d.state.run(input.runId)).status === 'cancelling') {
      await reconcileUnknown(input, env, calls);
      calls = await reload(d, input, calls);
      return {
        status: 'cancelled',
        unresolvedCallIds: calls
          .filter((call) => call.status === 'outcome_unknown')
          .map((call) => call.call.id),
      };
    }
    if (calls.some((call) => call.status === 'outcome_unknown')) {
      await reconcileUnknown(input, env, calls);
      calls = await reload(d, input, calls);
    }
    const awaitingEvidence = calls.some((call) => call.status === 'outcome_unknown');
    if (awaitingEvidence || approvals.length || calls.some((call) => call.approval?.status === 'pending')) {
      const reason = awaitingEvidence ? 'tool_outcome_unknown' : 'approval';
      const paused = await pause(d, env, input, hasTeam, reason, calls, approvals);
      for (const event of approvals) {
        if (event.type === 'tool.approval.requested')
          d.onOperatorRequest?.(input.runId, event.payload.request);
      }
      return paused;
    }
    if (unavailable.size) throw unavailable.values().next().value!;
    if (calls.some((call) => call.status !== 'settled')) return executeBatch(input);
    if (deadlineAt && Date.parse(d.clock.now()) >= Date.parse(deadlineAt))
      return { status: 'interrupted', reason: 'timeout', callIds: calls.map((call) => call.call.id) };
    return { status: 'settled', callIds: calls.map((call) => call.call.id) };
  }
  async function reconcileUnknown(
    input: ToolBatchInput,
    env: ExecutionEnvironment,
    calls: readonly ToolExecution[],
    stopReason?: 'timeout' | 'limit',
  ): Promise<void> {
    for (const call of calls.filter((call) => call.status === 'outcome_unknown')) {
      const cancelled = input.signal.aborted || (await d.state.run(input.runId)).status === 'cancelling';
      const readOnly = call.definition?.effects === 'read';
      if (!readOnly && (cancelled || stopReason)) continue;
      try {
        if (!call.definition) continue;
        const invocationWasActive = activeInvocations.has(call.attempts.at(-1)!.id);
        let decision: ReconciliationDecision | undefined;
        if (readOnly) {
          const evidenceRef = 'read-only:no-write-side-effect';
          if (cancelled || stopReason || call.attempts.length >= env.config.retry.toolMaxAttemptsPerCall) {
            decision = {
              kind: 'completed',
              evidenceRef,
              result: {
                toolCallId: call.call.id,
                effect: 'none',
                outcome: {
                  status: cancelled ? 'cancelled' : 'error',
                  error: {
                    code: cancelled ? 'CANCELLED' : 'TOOL_READ_RESULT_UNAVAILABLE',
                    message: cancelled
                      ? 'Run cancelled before the read result was available'
                      : `Read result unavailable after retries. ${call.unknownEvidence?.reason ?? 'No response received.'}`,
                    retryable: false,
                  },
                },
              },
            };
          } else decision = { kind: 'not_applied', evidenceRef };
        } else if (call.definition.supportsReconcile) {
          const { handler } = await d.registry.resolveFrozen(call.definition);
          if (handler.reconcile && call.call.arguments.kind === 'json') {
            const deadlineAt = earlierDeadline(
              (await d.state.run(input.runId)).deadlineAt,
              (await d.state.turn(input.turnId)).deadlineAt,
            );
            const remaining = deadlineAt ? Date.parse(deadlineAt) - Date.parse(d.clock.now()) : Infinity;
            const timeout = Math.min(
              5000,
              call.definition.timeoutMs,
              env.config.limits.toolTimeoutMs,
              remaining,
            );
            if (timeout > 0) {
              const signal = AbortSignal.any([input.signal, AbortSignal.timeout(timeout)]);
              const args = call.call.arguments.value;
              decision = await waitForOperation(signal, () =>
                handler.reconcile!(call.executionKey, context(d, env, call, signal), args),
              );
            }
          }
        }
        // An invocation that ignored cancellation can still apply changes after a negative probe.
        if (decision && (decision.kind !== 'not_applied' || readOnly || !invocationWasActive))
          await reconcile(
            call.call.id,
            decision,
            `recover:${call.attempts.at(-1)!.id}:reconcile` as CommandId,
            false,
          );
      } catch (error) {
        if (input.signal.aborted) return;
        reportDiagnostic(d.logger, error, d.id(), 'TOOL_RECONCILIATION_FAILED', {
          toolCallId: call.call.id,
          runId: call.runId,
        });
      }
      if (
        env.config.retry.toolOutcomePolicy === 'agent_first' &&
        !cancelled &&
        !stopReason &&
        !input.signal.aborted
      ) {
        const remaining = await d.reader.read(call.call.id);
        if (isUnknownCall(remaining)) await settleUnknownCall(d, env, remaining, 'agent_first');
      }
    }
  }
  async function settleUnknown(runId: RunId, turnId: TurnId): Promise<readonly ToolExecution[]> {
    const turn = await d.state.turn(turnId);
    if (turn.runId !== runId) throw new RuntimeError('RECONCILE_CONFLICT', 'Turn is not part of this Run');
    const calls = (await d.reader.pending(turnId)).filter(isUnknownCall);
    if (!calls.length) return [];
    const env = await d.environment.load(runId, turn.agentSessionId);
    return Promise.all(calls.map((call) => settleUnknownCall(d, env, call, 'worker_stopped')));
  }
  async function resolveApproval(
    decision: ApprovalChoice,
    commandId: CommandId,
    resume = true,
    automatic = false,
    actor?: MemberActor,
  ): Promise<'resolved' | 'already_processed'> {
    const { decidedAt, decidedBy, ...identity } = decision;
    const { operatorResponse } = identity;
    const command = operatorResponse
      ? { type: 'operator.respond', ...identity, ...(actor ? { memberId: actor.memberId } : {}) }
      : actor
        ? {
            memberId: actor.memberId,
            approvalId: decision.approvalId,
            approved: decision.approved,
            reason: decision.reason,
            resume,
          }
        : {
            type: 'tool.approval.resolve',
            decision: automatic ? { ...identity, decidedBy } : decision,
            ...(resume ? {} : { resume: false }),
          };
    const approval = await d.reader.approval(decision.approvalId);
    if (!automatic && Boolean(approval.request.operator) !== Boolean(operatorResponse))
      throw new RuntimeError('OPERATOR_RESPONSE_REQUIRED', 'Use the response operation matching the request');
    if (approval && approval.request.toolCallId !== decision.toolCallId)
      throw new RuntimeError('APPROVAL_CONFLICT', 'Approval does not belong to the selected call');
    if (await d.journal.receipt(commandId, command)) return automatic ? 'already_processed' : 'resolved';
    if (!automatic && Date.parse(d.clock.now()) >= Date.parse(approval.request.expiresAt))
      throw new RuntimeError(
        operatorResponse ? 'OPERATOR_REQUEST_EXPIRED' : 'APPROVAL_EXPIRED',
        operatorResponse ? 'Operator request expired' : 'Approval expired',
      );
    if ((actor || operatorResponse) && approval.status !== 'pending') return 'already_processed';
    const recorded = actor
      ? { ...identity, decidedAt: d.clock.now(), decidedBy: actor.name }
      : decidedAt && decidedBy && { ...identity, decidedAt, decidedBy };
    if (!recorded)
      throw new RuntimeError('INVALID_COMMAND', 'Approval requires a decision identity and timestamp');
    const current = approval;
    const call = await d.reader.read(decision.toolCallId);
    const turn = await d.state.turn(call.turnId);
    const env = await d.environment.load(turn.runId, turn.agentSessionId);
    const run = await d.state.run(turn.runId);
    if (
      current.request.toolCallId !== call.call.id ||
      ['cancelling', 'cancelled', 'completed', 'failed'].includes(run.status)
    )
      throw new RuntimeError('APPROVAL_CONFLICT', 'Approval is no longer actionable');
    if (current.status !== 'pending')
      throw new RuntimeError('APPROVAL_CONFLICT', 'Approval already resolved');
    if (
      (decision.approved || operatorResponse) &&
      Date.parse(d.clock.now()) >= Date.parse(current.request.expiresAt)
    )
      throw new RuntimeError(
        operatorResponse ? 'OPERATOR_REQUEST_EXPIRED' : 'APPROVAL_EXPIRED',
        operatorResponse ? 'Operator request expired' : 'Approval expired',
      );
    const events = [
      d.journal.event('tool.approval.resolved', env.route, {
        decision: recorded,
        ...(resume ? {} : { deferResume: true }),
      }),
    ];
    if (automatic && !current.request.operator && decision.reason === 'Approval expired') {
      const error = { code: 'APPROVAL_EXPIRED', message: 'Approval expired', retryable: false };
      events.push(
        d.journal.event('tool.call.denied', env.route, {
          toolCallId: call.call.id,
          approvalId: decision.approvalId,
          reason: error.message,
        }),
        settlement(d, env, call, {
          toolCallId: call.call.id,
          outcome: { status: 'error', error },
          effect: 'none',
        }),
      );
    }
    const receipt = await d.journal.append(commandId, events, undefined, command, actor);
    return automatic && receipt.deduplicated ? 'already_processed' : 'resolved';
  }
  async function resolveOperatorResponse(
    runId: RunId,
    requestId: ApprovalId,
    response: OperatorResponse,
    commandId: CommandId,
    actor?: MemberActor,
  ) {
    const approval = await d.reader.approval(requestId);
    const { request } = approval;
    const { runId: actualRunId } = await d.reader.read(request.toolCallId);
    const operator = request.operator;
    if (actualRunId !== runId || !operator)
      throw new RuntimeError('OPERATOR_REQUEST_NOT_FOUND', 'Operator request is outside the selected Run');
    if (
      approval.status === 'denied' &&
      approval.decision.decidedBy === 'runtime' &&
      approval.decision.reason === 'Approval expired'
    )
      throw new RuntimeError('OPERATOR_REQUEST_EXPIRED', 'Operator request expired');
    if (!matchesOperatorResponse(operator, response))
      throw new RuntimeError('OPERATOR_RESPONSE_INVALID', 'Response does not match the operator prompt');
    const approved = response.kind !== 'cancel';
    return resolveApproval(
      {
        approvalId: requestId,
        toolCallId: request.toolCallId,
        approved,
        decidedAt: d.clock.now(),
        decidedBy: 'operator',
        reason: approved ? 'Operator responded' : 'Operator cancelled the request',
        operatorResponse: response,
      },
      commandId,
      true,
      false,
      actor,
    );
  }
  async function expireOperatorRequest(requestId: ApprovalId): Promise<boolean> {
    const { status, request } = await d.reader.approval(requestId);
    if (status !== 'pending' || Date.parse(d.clock.now()) < Date.parse(request.expiresAt)) return false;
    try {
      const outcome = await resolveApproval(
        {
          approvalId: requestId,
          toolCallId: request.toolCallId,
          approved: false,
          decidedAt: d.clock.now(),
          decidedBy: 'runtime',
          reason: 'Approval expired',
        },
        `${request.operator ? 'operator' : 'approval'}:${requestId}:expired` as CommandId,
        true,
        true,
      );
      return outcome === 'resolved';
    } catch (error) {
      if ((await d.reader.approval(requestId)).status !== 'pending') return false;
      throw error;
    }
  }
  async function reconcile(
    callId: ToolCallId,
    decision: ReconciliationDecision,
    commandId: CommandId,
    manual = true,
  ): Promise<void> {
    const command = { type: 'tool.reconcile', toolCallId: callId, decision };
    if (await d.journal.receipt(commandId, command)) return;
    const call = await d.reader.read(callId);
    const turn = await d.state.turn(call.turnId);
    const env = await d.environment.load(turn.runId, turn.agentSessionId);
    if (call.status !== 'outcome_unknown')
      throw new RuntimeError('RECONCILE_CONFLICT', 'Tool is not awaiting reconciliation');
    if (
      decision.kind === 'completed' &&
      (decision.result.toolCallId !== callId || decision.result.effect === 'unknown')
    )
      throw new RuntimeError(
        'RECONCILE_CONFLICT',
        'Reconciliation must describe a known result for the same call',
      );
    if (decision.kind === 'completed') await verifySuccessfulResult(d, call, decision.result);
    const run = await d.state.run(env.route.runId);
    const runStopped = ['cancelling', 'cancelled', 'failed', 'completed'].includes(run.status);
    const turnStopped = ['completed', 'failed', 'interrupted'].includes(turn.status);
    const retryGranted =
      manual &&
      decision.kind === 'not_applied' &&
      !runStopped &&
      !turnStopped &&
      !call.retryGranted &&
      call.attempts.length === env.config.retry.toolMaxAttemptsPerCall;
    const events = [
      d.journal.event('tool.call.reconciled', env.route, {
        toolCallId: callId,
        attemptId: call.attempts.at(-1)!.id,
        decision,
        ...(retryGranted ? { retryGranted: true } : {}),
      }),
    ];
    if (decision.kind === 'not_applied' && (runStopped || turnStopped))
      events.push(
        settlement(d, env, call, {
          toolCallId: callId,
          outcome: {
            status: 'cancelled',
            error: {
              code: 'CANCELLED',
              message: `Reconciled as not applied after the ${runStopped ? 'Run' : 'Turn'} stopped`,
              retryable: false,
            },
          },
          effect: 'none',
        }),
      );
    else if (decision.kind !== 'not_applied') {
      const result: ToolResult =
        decision.kind === 'completed'
          ? decision.result
          : {
              toolCallId: callId,
              outcome: {
                status: 'error',
                error: { code: 'ABANDONED_UNKNOWN', message: decision.reason, retryable: false },
              },
              effect: 'unknown',
            };
      events.push(settlement(d, env, call, result));
    }
    await d.journal.append(commandId, events, undefined, command);
  }
  async function recover(input: ToolBatchInput): Promise<ToolBatchResult> {
    // Recovery cancellation stops the recovery coordinator; persistent Run cancellation is state-driven.
    return executeBatch({ ...input, signal: new AbortController().signal });
  }
  return {
    executeBatch,
    recover,
    resolveApproval,
    resolveOperatorResponse,
    expireOperatorRequest,
    reconcile,
    settleUnknown,
    clearFileSnapshots: (runId) => fileSnapshotsByRun.delete(runId),
    clearRun(runId) {
      fileSnapshotsByRun.delete(runId);
    },
  };
}

type ToolBatchState = Pick<ToolContext, 'fileSnapshots' | 'workspaceWriteDirectory'>;
type InvocationLocks = {
  locks: ToolLocks;
  lockKeys(resources: readonly string[] | undefined): readonly string[] | undefined;
};

function releaseInvocationLock(lock: ToolLock, work: Promise<void> | undefined): void {
  if (!work) {
    lock.release();
    return;
  }
  const timer = setTimeout(() => lock.quarantine(), 5000);
  timer.unref();
  void work.then(() => {
    clearTimeout(timer);
    lock.release();
  });
}

async function invoke(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  input: ToolBatchInput,
  original: ToolExecution,
  value: import('@saturn-universe/core').JsonValue,
  deadlineAt: string | undefined,
  toolState: ToolBatchState,
  hasTeam: boolean,
  activeInvocations: LiveInvocations,
  lockScope?: InvocationLocks,
): Promise<void> {
  let call = original;
  const { handler } = await d.registry.resolveFrozen(call.definition!);
  while (true) {
    const run = await d.state.run(input.runId);
    if (
      (await d.state.pendingTools(input.turnId)).some(
        (item) => item.status === 'outcome_unknown' && !canRunAlongsideBlockedTool(call, item),
      )
    )
      return;
    if (input.signal.aborted || run.status === 'cancelling') {
      await settle(
        d,
        env,
        call,
        {
          status: 'cancelled',
          error: { code: 'CANCELLED', message: 'Cancelled before execution', retryable: false },
        },
        'none',
      );
      return;
    }
    if (
      call.attempts.length >= env.config.retry.toolMaxAttemptsPerCall + Number(call.retryGranted === true) ||
      (!call.attempts.length &&
        isLimited(env.config.limits.maxToolCalls) &&
        run.toolCallsStarted >= env.config.limits.maxToolCalls) ||
      (isLimited(env.config.limits.maxSteps) && run.stepsStarted >= env.config.limits.maxSteps) ||
      (deadlineAt !== undefined && Date.parse(d.clock.now()) >= Date.parse(deadlineAt)) ||
      (isLimited(env.config.limits.maxTotalTokens) &&
        run.chargedUsage.inputTokens + run.chargedUsage.outputTokens >= env.config.limits.maxTotalTokens)
    ) {
      await exhausted(d, env, call);
      return;
    }
    if (!(await waitForRetry(d, env, input, call, deadlineAt))) return;
    let resources: readonly string[] | undefined;
    if (handler.resolveResources) {
      try {
        resources = await resolveResources(handler, value, env, input.signal, call.definition!.timeoutMs);
        const approved = call.approval?.request;
        if (
          resources.some((resource) => resource.startsWith(outsideWorkspacePrefix)) &&
          (env.membership?.searchBranchId ||
            env.config.policyVersion === '1' ||
            (env.config.policyVersion !== 'interactive-full-v2' && call.approval?.status !== 'approved'))
        )
          throw new RuntimeError('APPROVAL_SCOPE_CHANGED', 'Outside workspace access requires approval');
        if (
          approved &&
          (approved.argumentsHash !== d.hash(call.call.arguments) ||
            approved.policyVersion !== env.config.policyVersion ||
            approved.toolVersion !== call.call.toolVersion ||
            canonicalJson(approved.resources) !== canonicalJson(resources))
        )
          throw new RuntimeError('APPROVAL_SCOPE_CHANGED', 'Approved tool resources have changed');
      } catch (error) {
        if (input.signal.aborted) continue;
        const failure = preflightError(d, call, error);
        if (!call.attempts.length)
          await reject(d, env, call, failure.code, failure.message, preflightDenied(failure.code));
        else
          await settle(
            d,
            env,
            call,
            {
              status: 'error',
              error: failure,
            },
            call.lastFailure?.effect ?? 'none',
          );
        return;
      }
    }
    let lock: ToolLock | undefined;
    const keys = lockScope?.lockKeys(resources);
    if (keys?.length && lockScope) {
      const remaining = deadlineAt ? Date.parse(deadlineAt) - Date.parse(d.clock.now()) : Infinity;
      const timeout = Number.isFinite(remaining)
        ? AbortSignal.timeout(Math.max(0, Math.min(remaining, 2_147_483_647)))
        : undefined;
      const signal = timeout ? AbortSignal.any([input.signal, timeout]) : input.signal;
      try {
        lock = await lockScope.locks.acquire(keys, signal, () =>
          input.onToolWaiting?.(call.call.toolName, d.clock.now()),
        );
      } catch (error) {
        if (signal.aborted) continue;
        if (!(error instanceof RuntimeError) || error.code !== 'WORKSPACE_WRITE_BUSY') throw error;
        if (!call.attempts.length) await reject(d, env, call, error.code, error.message);
        else await exhausted(d, env, call);
        return;
      }
    }
    let attempt: ToolAttempt | undefined;
    try {
      if (d.restrictAccess) {
        const check = d.restrictAccess(
          {
            toolCallId: call.call.id,
            definition: call.definition!,
            argumentsHash: d.hash(call.call.arguments),
            resources: resources ?? [env.workingDirectory],
            policyVersion: env.config.policyVersion,
            runId: env.route.runId,
          },
          env,
          { decision: 'allow' },
        );
        if (check.decision === 'deny' || (check.decision === 'ask' && call.approval?.status !== 'approved')) {
          if (!call.attempts.length)
            await reject(d, env, call, 'PERMISSION_DENIED', 'Access changed before execution', true);
          else
            await settle(
              d,
              env,
              call,
              {
                status: 'error',
                error: {
                  code: 'PERMISSION_DENIED',
                  message: 'Access changed before retry',
                  retryable: false,
                },
              },
              call.lastFailure?.effect ?? 'none',
            );
          return;
        }
      }
      attempt = await startToolAttempt(d, env, input, call, deadlineAt, hasTeam);
      if (!attempt) return;
      call = await d.reader.read(call.call.id);
      const observation = await invokeObservation(
        d,
        env,
        input,
        call,
        value,
        deadlineAt,
        handler,
        attempt.id,
        toolState,
        activeInvocations,
        resources,
      );
      if (
        !observation ||
        !(await commitToolObservation(
          d,
          env,
          input,
          call,
          attempt,
          observation,
          activeInvocations.has(attempt.id),
        ))
      )
        return;
    } finally {
      if (lock) releaseInvocationLock(lock, attempt && activeInvocations.get(attempt.id)?.done);
    }
    call = await d.reader.read(call.call.id);
  }
}

async function resolveResources(
  handler: ToolHandler,
  value: import('@saturn-universe/core').JsonValue,
  env: ExecutionEnvironment,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<readonly string[]> {
  if (!handler.resolveResources) return [env.workingDirectory];
  const timeout = AbortSignal.timeout(Math.min(timeoutMs, env.config.limits.toolTimeoutMs));
  try {
    return await waitForOperation(AbortSignal.any([signal, timeout]), () =>
      handler.resolveResources!(value, env.workingDirectory, {
        runId: env.route.runId,
        agentSessionId: env.route.agentSessionId,
      }),
    );
  } catch (error) {
    if (timeout.aborted && !signal.aborted)
      throw new RuntimeError('TOOL_PREFLIGHT_TIMEOUT', 'Resolving tool resources timed out');
    throw error;
  }
}

function preflightError(d: ExecutorDependencies, call: ToolExecution, error: unknown) {
  if (error instanceof RuntimeError) return { code: error.code, message: error.message, retryable: false };
  const diagnosticId = d.id();
  reportDiagnostic(d.logger, error, diagnosticId, 'TOOL_PREFLIGHT_FAILED', {
    runId: call.runId,
    turnId: call.turnId,
    toolCallId: call.call.id,
  });
  return {
    code: 'TOOL_PREFLIGHT_FAILED',
    message: `Could not resolve tool resources (${diagnosticId})`,
    retryable: false,
  };
}

function preflightDenied(code: string): boolean {
  return [
    'APPROVAL_SCOPE_CHANGED',
    'PERMISSION_DENIED',
    'READONLY_COMMAND_DENIED',
    'SANDBOX_READONLY',
    'SANDBOX_SYMLINK_ESCAPE',
    'WORKSPACE_PATH_INVALID',
  ].includes(code);
}

function retryDelay(env: ExecutionEnvironment, attempt: number) {
  return Math.min(env.config.retry.maxDelayMs, env.config.retry.baseDelayMs * 2 ** (attempt - 1));
}

async function waitForRetry(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  input: ToolBatchInput,
  call: ToolExecution,
  deadlineAt: string | undefined,
): Promise<boolean> {
  const previous = call.attempts.at(-1);
  const recoveredRead =
    previous && call.definition?.effects === 'read' && call.unknownEvidence?.attemptId === previous.id;
  if (recoveredRead || call.retryAt) {
    const delay = recoveredRead
      ? retryDelay(env, previous.number)
      : Math.max(0, Date.parse(call.retryAt!) - Date.parse(d.clock.now()));
    if (deadlineAt !== undefined && delay >= Date.parse(deadlineAt) - Date.parse(d.clock.now())) {
      await exhausted(d, env, call);
      return false;
    }
    try {
      await d.clock.delay(delay, input.signal);
    } catch {
      await settle(
        d,
        env,
        call,
        {
          status: 'cancelled',
          error: { code: 'CANCELLED', message: 'Cancelled during retry wait', retryable: false },
        },
        'none',
      );
      return false;
    }
  }
  return true;
}

async function startToolAttempt(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  input: ToolBatchInput,
  call: ToolExecution,
  deadlineAt: string | undefined,
  hasTeam: boolean,
): Promise<ToolAttempt | undefined> {
  const stepId = d.id() as StepId;
  const attemptId = d.id() as AttemptId;
  const attempt = {
    id: attemptId,
    toolCallId: call.call.id,
    stepId,
    number: call.attempts.length + 1,
    executionKey: call.executionKey,
    executorInstanceId: d.instanceId,
    hostEpoch: d.epoch,
    startedAt: d.clock.now(),
  };
  try {
    const receipt = await d.journal.append(
      `attempt:${attemptId}:start`,
      [
        d.journal.event('step.started', env.route, {
          step: { id: stepId, turnId: input.turnId, ordinal: 0, kind: 'tool', status: 'running' },
        }),
        d.journal.event('tool.call.started', env.route, { attempt }),
      ],
      input.turnId,
    );
    const step = receipt.events[0];
    if (step?.type === 'step.started')
      input.onToolStarted?.(call.call.toolName, step.payload.step.ordinal, attempt.startedAt);
  } catch (error) {
    const current = await d.state.run(input.runId);
    if (current.status === 'cancelling') {
      await settle(
        d,
        env,
        call,
        {
          status: 'cancelled',
          error: { code: 'CANCELLED', message: 'Tool scheduling stopped', retryable: false },
        },
        'none',
      );
      return;
    }
    if (current.status === 'paused') return;
    const unresolved = hasTeam
      ? (await d.state.pendingTools(input.turnId)).filter((item) => item.status === 'outcome_unknown')
      : await Promise.all(current.unresolvedCallIds.map((id) => d.reader.read(id)));
    if (unresolved.some((item) => !canRunAlongsideBlockedTool(call, item))) return;
    if (
      (!call.attempts.length &&
        isLimited(env.config.limits.maxToolCalls) &&
        current.toolCallsStarted >= env.config.limits.maxToolCalls) ||
      (isLimited(env.config.limits.maxSteps) && current.stepsStarted >= env.config.limits.maxSteps) ||
      (deadlineAt !== undefined && Date.parse(d.clock.now()) >= Date.parse(deadlineAt)) ||
      (isLimited(env.config.limits.maxTotalTokens) &&
        current.chargedUsage.inputTokens + current.chargedUsage.outputTokens >=
          env.config.limits.maxTotalTokens)
    ) {
      await exhausted(d, env, call);
      return;
    }
    throw error;
  }
  return attempt;
}

async function invokeObservation(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  input: ToolBatchInput,
  call: ToolExecution,
  value: import('@saturn-universe/core').JsonValue,
  deadlineAt: string | undefined,
  handler: ToolHandler,
  attemptId: AttemptId,
  toolState: ToolBatchState,
  activeInvocations: LiveInvocations,
  resources?: readonly string[],
): Promise<ToolObservation | undefined> {
  const remaining = deadlineAt !== undefined ? Date.parse(deadlineAt) - Date.parse(d.clock.now()) : Infinity;
  if (remaining <= 0 || input.signal.aborted)
    return {
      effect: 'none',
      outcome: {
        status: 'error',
        error: input.signal.aborted
          ? { code: 'CANCELLED', message: 'Cancelled before invocation', retryable: false }
          : { code: 'TIMEOUT', message: 'Run deadline elapsed before invocation', retryable: false },
      },
    };
  const definition = call.definition!;
  if (call.approval?.status === 'approved' && call.approval.request.operator) {
    const answer = call.approval.decision.operatorResponse;
    if (answer && answer.kind !== 'cancel') {
      const text =
        answer.kind === 'text'
          ? answer.text
          : answer.kind === 'choice'
            ? answer.optionId
            : 'Operator confirmed completion.';
      return {
        effect: 'none',
        outcome: { status: 'success', content: [{ type: 'text', text }], data: answer },
      };
    }
  }
  // A timed-out adapter may ignore abort. It still owns its slot until it exits.
  const session = input.agentSessionId;
  if (
    [...activeInvocations.values()].filter((work) => work.session === session).length >=
    env.config.limits.maxParallelTools
  )
    return {
      effect: 'none',
      outcome: {
        status: 'error',
        error: {
          code: 'TOOL_BUSY',
          message: 'Previous tool work is still stopping. Wait before retrying.',
          retryable: true,
        },
      },
    };
  const { toolTimeoutMs, shellTimeoutMs } = env.config.limits;
  let invocationLimit = toolTimeoutMs;
  if (definition.name === 'shell' && definition.source.kind === 'builtin') {
    invocationLimit = shellTimeoutMs ?? toolTimeoutMs;
    if (definition.version !== managedShellVersion) {
      const requested =
        value && typeof value === 'object' && 'timeout_ms' in value ? value.timeout_ms : undefined;
      const shellLimit =
        typeof requested === 'number' ? Math.max(requested, processTimeoutMs) : processTimeoutMs;
      invocationLimit = Math.min(shellLimit, invocationLimit);
    }
  } else if (definition.source.kind === 'plugin') {
    invocationLimit = maxPluginTimeoutMs;
  }
  const timeout = Math.max(1, Math.min(definition.timeoutMs, invocationLimit, remaining));
  const timeoutController = new AbortController();
  const timer = setTimeout(
    () => timeoutController.abort(new DOMException('Tool invocation timed out', 'TimeoutError')),
    timeout,
  );
  const signal = AbortSignal.any([input.signal, timeoutController.signal]);
  let observation: ToolObservation;
  let work: Promise<ToolObservation> | undefined;
  const invocation: ToolContext = {
    ...context(d, env, call, signal),
    invocationTimeoutSignal: timeoutController.signal,
    ...toolState,
    ...(resources ? { resources } : {}),
  };
  try {
    work = handler.invoke(value, invocation);
    const clear = () => void activeInvocations.delete(attemptId);
    activeInvocations.set(attemptId, { session, done: work.then(clear, clear) });
    // Only the local adapter records evidence. A proxy with the same name cannot
    // establish a local commit or inherit its cancellation semantics.
    observation = await abortable(
      work,
      signal,
      fileWriteEvidence(invocation) ? 250 : definition.abortGraceMs,
    );
  } catch (error) {
    const file = fileWriteEvidence(invocation);
    if (file?.committed) return file.committed;
    if (file && work && signal.aborted) {
      const reason = 'File operation did not confirm its result within the cancellation grace period';
      await unknown(d, env, call, reason, unknownError('TOOL_INVOCATION_FAILED', reason), input.signal);
      void work
        .then(async (result) => {
          if (result !== file.committed && (file.submitted || result.outcome.status !== 'cancelled')) return;
          const latest = await d.reader.read(call.call.id);
          if (latest.status !== 'outcome_unknown' || latest.attempts.at(-1)?.id !== attemptId) return;
          const completed: ToolResult = { ...result, toolCallId: call.call.id };
          await d.journal.append('attempt:' + attemptId + ':file-evidence', [
            d.journal.event('tool.call.reconciled', env.route, {
              attemptId,
              toolCallId: call.call.id,
              decision: { kind: 'completed', result: completed, evidenceRef: 'file-attempt:' + attemptId },
            }),
            settlement(d, env, latest, completed),
          ]);
        })
        .catch((error) =>
          reportDiagnostic(d.logger, error, d.id(), 'TOOL_RECONCILIATION_FAILED', {
            toolCallId: call.call.id,
            attemptId,
          }),
        );
      return;
    }
    if (definition.effects === 'read' && input.signal.aborted)
      return {
        effect: 'none',
        outcome: {
          status: 'cancelled',
          error: { code: 'CANCELLED', message: 'Read invocation cancelled', retryable: false },
        },
      };
    const diagnosticId = d.id();
    reportDiagnostic(d.logger, error, diagnosticId, 'TOOL_INVOCATION_FAILED', {
      runId: call.runId,
      turnId: call.turnId,
      toolCallId: call.call.id,
      attemptId,
    });
    const reason = `Tool invocation ended without a known result (${diagnosticId})`;
    if (definition.effects === 'read') {
      const code = error instanceof RuntimeError ? error.code : 'TOOL_INVOCATION_FAILED';
      const timedOut =
        timeoutController.signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
      const detail = error as NodeJS.ErrnoException | undefined;
      const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
      const retryable = timedOut || transientReadError(detail?.code) || transientReadError(cause?.code);
      if (retryable || error instanceof RuntimeError)
        return {
          effect: 'none',
          outcome: {
            status: 'error',
            error: {
              code: timedOut ? 'TIMEOUT' : code,
              message: timedOut ? 'Read invocation timed out' : reason,
              retryable,
            },
          },
        };
    }
    const code = definition.source.kind === 'mcp' ? 'MCP_CALL_UNCONFIRMED' : 'TOOL_INVOCATION_FAILED';
    await unknown(d, env, call, reason, unknownError(code, reason), input.signal);
    return;
  } finally {
    clearTimeout(timer);
  }
  observation = boundedObservation(observation, definition.effects === 'read');
  let validation;
  try {
    validation = observationSchema.safeParse(observation);
  } catch {
    // Adapter-owned objects can throw while being inspected.
    validation = undefined;
  }
  if (!validation?.success) {
    const missingArtifact = validation?.error.issues.every(
      (issue) =>
        issue.code === 'custom' &&
        issue.path[0] === 'outcome' &&
        issue.path[1] === 'content' &&
        issue.path.at(-1) === 'artifact',
    );
    if (missingArtifact && observation.effect !== 'unknown')
      return {
        effect: observation.effect,
        outcome: {
          status: 'error',
          error: {
            code: 'ARTIFACT_REF_INVALID',
            message: 'Tool content requires an artifact reference',
            retryable: false,
          },
        },
      };
    const reason = 'Adapter returned an invalid observation';
    if (definition.effects === 'read')
      return {
        effect: 'none',
        outcome: {
          status: 'error',
          error: { code: 'TOOL_INVALID_OBSERVATION', message: reason, retryable: false },
        },
      };
    await unknown(d, env, call, reason, unknownError('TOOL_INVALID_OBSERVATION', reason), input.signal);
    return;
  }
  if (observation.effect === 'unknown') {
    if (observation.outcome.status === 'success') {
      const content: ContentPart[] = [];
      for (const part of observation.outcome.content) {
        try {
          await verifyArtifacts(d, [part]);
          content.push(part);
        } catch {
          // A bad artifact must not discard the rest of the observation.
        }
      }
      observation = { ...observation, outcome: { ...observation.outcome, content } };
    }
    await unknown(d, env, call, 'Adapter reported an unknown outcome', observation, input.signal);
    return;
  }
  return observation;
}

function transientReadError(code: string | undefined): boolean {
  return (
    code !== undefined &&
    /^(?:TIMEOUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|EPIPE|EAI_AGAIN|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|RATE_LIMIT|HTTP_(?:408|429|499|500|502|503|504))$/.test(
      code,
    )
  );
}

async function commitToolObservation(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  input: ToolBatchInput,
  call: ToolExecution,
  attempt: ToolAttempt,
  observation: ToolObservation,
  stillRunning: boolean,
): Promise<boolean> {
  const { id: attemptId, stepId } = attempt;
  const result: ToolResult = { toolCallId: call.call.id, ...observation };
  if (observation.outcome.status === 'success') {
    try {
      await verifySuccessfulResult(d, call, result);
    } catch (error) {
      const artifactError = {
        code: error instanceof RuntimeError ? error.code : 'ARTIFACT_INVALID',
        message: error instanceof Error ? error.message : 'artifact validation failed',
        retryable: false,
      };
      const effect: 'none' | 'applied' = observation.effect === 'applied' ? 'applied' : 'none';
      const invalidResult: ToolResult = {
        toolCallId: call.call.id,
        outcome: { status: 'error', error: artifactError },
        effect,
      };
      await d.journal.append(`attempt:${attemptId}:artifact-failed`, [
        d.journal.event('tool.call.failed', env.route, {
          attemptId,
          toolCallId: call.call.id,
          error: artifactError,
          effect,
        }),
        d.journal.event('step.failed', env.route, { stepId, error: artifactError }),
        settlement(d, env, call, invalidResult),
      ]);
      return false;
    }
    await d.journal.append(`attempt:${attemptId}:complete`, [
      d.journal.event('tool.call.completed', env.route, { attemptId, result }),
      settlement(d, env, call, result),
      d.journal.event('step.completed', env.route, { stepId }),
    ]);
    return false;
  }
  const failure = observation.outcome.error;
  const error = stillRunning
    ? { ...failure, retryable: false }
    : call.definition?.effects === 'read' &&
        observation.outcome.status === 'error' &&
        transientReadError(failure.code)
      ? { ...failure, retryable: true }
      : failure;
  const retry =
    observation.outcome.status === 'error' &&
    error.retryable &&
    observation.effect === 'none' &&
    attempt.number < env.config.retry.toolMaxAttemptsPerCall &&
    !input.signal.aborted;
  const delay = retryDelay(env, attempt.number);
  const retryAt = retry ? new Date(Date.parse(d.clock.now()) + delay).toISOString() : undefined;
  await d.journal.append(`attempt:${attemptId}:failed`, [
    d.journal.event('tool.call.failed', env.route, {
      attemptId,
      toolCallId: call.call.id,
      error,
      effect: observation.effect as 'none' | 'applied',
      ...(retryAt ? { retryAt } : {}),
    }),
    d.journal.event('step.failed', env.route, { stepId, error }),
    ...(retryAt ? [] : [settlement(d, env, call, { ...result, outcome: { ...observation.outcome, error } })]),
  ]);
  return Boolean(retryAt);
}

async function pause(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  input: ToolBatchInput,
  hasTeam: boolean,
  reason: import('@saturn-universe/core').PauseReason,
  calls: readonly ToolExecution[],
  events: EventIntent[] = [],
): Promise<ToolBatchResult> {
  const run = await d.state.run(input.runId);
  if (run.status === 'cancelling' || input.signal.aborted)
    return {
      status: 'cancelled',
      unresolvedCallIds: calls
        .filter((call) => call.status === 'outcome_unknown')
        .map((call) => call.call.id),
    };
  if (run.status === 'running' && (!hasTeam || (await d.state.turn(input.turnId)).status === 'running')) {
    events.push(d.journal.event('turn.paused', env.route, { turnId: input.turnId, reason }));
    if (!hasTeam)
      events.push(
        d.journal.event(
          'run.paused',
          {
            kind: 'run',
            workspaceId: env.route.workspaceId,
            sessionId: env.route.sessionId,
            runId: input.runId,
          },
          { reason, blockedTurnId: input.turnId },
        ),
      );
  }
  if (events.length)
    try {
      await d.journal.append(
        `pause:${input.turnId}:${input.assistantMessageId}:${reason}:${calls.map((c) => c.attempts.length).join('-')}`,
        events,
      );
    } catch (error) {
      if ((await d.state.run(input.runId)).status === 'cancelling')
        return {
          status: 'cancelled',
          unresolvedCallIds: calls
            .filter((call) => call.status === 'outcome_unknown')
            .map((call) => call.call.id),
        };
      throw error;
    }
  return {
    status: 'paused',
    reason,
    callIds: calls.filter((call) => call.status !== 'settled').map((call) => call.call.id),
  };
}
async function unknown(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  call: ToolExecution,
  reason: string,
  observation?: ToolObservation,
  invocationSignal?: AbortSignal,
): Promise<void> {
  const attempt = call.attempts.at(-1)!;
  const events = [
    d.journal.event('tool.call.outcome_unknown', env.route, {
      toolCallId: call.call.id,
      attemptId: attempt.id,
      reason,
      ...(observation ? { observation } : {}),
    }),
    d.journal.event('step.interrupted', env.route, { stepId: attempt.stepId, reason }),
  ];
  if (
    env.config.retry.toolOutcomePolicy === 'agent_first' &&
    invocationSignal &&
    !invocationSignal.aborted &&
    call.definition?.effects !== 'read' &&
    !call.definition?.supportsReconcile
  )
    events.push(settlement(d, env, call, unknownToolResult(call, 'agent_first', reason, observation)));
  await d.journal.append(`recover:${attempt.id}:unknown`, events);
}

function isUnknownCall(call: ToolExecution): boolean {
  return call.status === 'outcome_unknown';
}

function unknownError(code: string, message: string): ToolObservation {
  return { effect: 'unknown', outcome: { status: 'error', error: { code, message, retryable: false } } };
}

function unknownToolResult(
  call: ToolExecution,
  disposition: ToolUnknownDisposition,
  reason: string,
  observation?: ToolObservation,
): ToolResult {
  const outcome = observation?.outcome;
  const failure = outcome && outcome.status !== 'success' ? outcome.error : undefined;
  const evidenceRef = observation?.evidenceRef ?? `tool-call:${call.call.id}`;
  const inspect =
    call.call.toolName === 'stop_process'
      ? 'Inspect the managed process and its descendants.'
      : call.call.toolName === 'write_process'
        ? 'Inspect the managed process status and output.'
        : 'Inspect the affected resource using an available read or status operation.';
  return {
    toolCallId: call.call.id,
    effect: 'unknown',
    evidenceRef,
    unknownDisposition: disposition,
    outcome: {
      status: 'error',
      error: {
        code: failure?.code ?? 'TOOL_OUTCOME_UNKNOWN',
        message: `${failure?.message ?? reason} Side effects are unconfirmed. ${inspect} Verify the state before repeating the operation. Evidence: ${evidenceRef}.`,
        retryable: false,
      },
      ...(outcome?.data === undefined ? {} : { data: outcome.data }),
    },
  };
}

async function settleUnknownCall(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  call: ToolExecution,
  disposition: ToolUnknownDisposition,
): Promise<ToolExecution> {
  const reason = call.unknownEvidence?.reason ?? 'The tool outcome is unconfirmed.';
  const result = unknownToolResult(call, disposition, reason, call.unknownEvidence?.observation);
  try {
    await d.journal.append(`attempt:${call.attempts.at(-1)!.id}:settle-unknown`, [
      settlement(d, env, call, result),
    ]);
  } catch (error) {
    const latest = await d.reader.read(call.call.id);
    if (isUnknownCall(latest)) throw error;
    return latest;
  }
  return d.reader.read(call.call.id);
}
function context(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  call: ToolExecution,
  signal: AbortSignal,
): ToolContext {
  const checkpointSourceRunId = env.config.checkpoint?.sourceRunId;
  return {
    ...env.route,
    actor: Object.freeze(env.actor ? { ...env.actor } : { kind: 'user' as const, id: 'local' }),
    ...(checkpointSourceRunId ? { checkpointSourceRunId } : {}),
    turnId: call.turnId,
    attemptId: call.attempts.at(-1)!.id,
    executionKey: call.executionKey,
    workingDirectory: env.workingDirectory,
    signal,
    logger: {
      info(fields, message) {
        d.logger.info(
          {
            ...fields,
            runId: call.runId,
            turnId: call.turnId,
            toolCallId: call.call.id,
            attemptId: call.attempts.at(-1)?.id ?? '',
          },
          message,
        );
      },
      error(fields, message) {
        d.logger.error(
          {
            ...fields,
            runId: call.runId,
            turnId: call.turnId,
            toolCallId: call.call.id,
            attemptId: call.attempts.at(-1)?.id ?? '',
          },
          message,
        );
      },
    },
  };
}
function settlement(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  call: ToolExecution,
  result: ToolResult,
): EventIntent {
  return d.journal.event('tool.call.settled', env.route, {
    message: {
      id: d.id() as MessageId,
      agentSessionId: env.route.agentSessionId,
      runId: env.route.runId,
      turnId: call.turnId,
      role: 'tool',
      result,
    },
  });
}
async function settle(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  call: ToolExecution,
  outcome: ToolOutcome,
  effect: ToolResult['effect'],
): Promise<void> {
  await d.journal.append(`call:${call.call.id}:settle`, [
    settlement(d, env, call, { toolCallId: call.call.id, outcome, effect }),
  ]);
}
async function reject(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  call: ToolExecution,
  code: string,
  message: string,
  denied = false,
  approvalId?: ApprovalId,
): Promise<void> {
  const error = { code, message, retryable: false };
  await d.journal.append(`call:${call.call.id}:reject`, [
    denied
      ? d.journal.event('tool.call.denied', env.route, {
          toolCallId: call.call.id,
          ...(approvalId ? { approvalId } : {}),
          reason: message,
        })
      : d.journal.event('tool.call.rejected', env.route, { toolCallId: call.call.id, error }),
    settlement(d, env, call, {
      toolCallId: call.call.id,
      outcome: { status: denied && code !== 'APPROVAL_EXPIRED' ? 'denied' : 'error', error },
      effect: 'none',
    }),
  ]);
}
async function exhausted(
  d: ExecutorDependencies,
  env: ExecutionEnvironment,
  call: ToolExecution,
): Promise<void> {
  if (!call.attempts.length) {
    await reject(d, env, call, 'LIMIT', 'Tool group cannot fit the remaining run budget');
    return;
  }
  const error = call.lastFailure?.error ?? {
    code: 'LIMIT',
    message: 'Tool attempt limit reached',
    retryable: false,
  };
  await settle(d, env, call, { status: 'error', error }, call.lastFailure?.effect ?? 'none');
}
async function reload(
  d: ExecutorDependencies,
  _input: ToolBatchInput,
  calls: readonly ToolExecution[],
): Promise<ToolExecution[]> {
  return Promise.all(calls.map((call) => d.reader.read(call.call.id)));
}
async function abortable<T>(work: Promise<T>, signal: AbortSignal, abortGraceMs = 0): Promise<T> {
  let abort: () => void = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then((result) => {
        if (abortGraceMs === 0) signal.throwIfAborted();
        return result;
      }),
      new Promise<never>((_, reject) => {
        abort = () => {
          if (abortGraceMs > 0) timer = setTimeout(() => reject(signal.reason), abortGraceMs);
          else reject(signal.reason);
        };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}
async function verifyArtifacts(d: ExecutorDependencies, content: readonly ContentPart[]): Promise<void> {
  for (const part of content)
    if (part.type !== 'text') {
      if (!d.artifactReader)
        throw new RuntimeError('UNSUPPORTED_ARTIFACT', 'tool artifact reader is unavailable');
      const ref = validateArtifactRef(part.artifact);
      const bytes = await d.artifactReader.read(ref);
      if (
        bytes.byteLength !== ref.byteLength ||
        createHash('sha256').update(bytes).digest('hex') !== ref.sha256
      )
        throw new RuntimeError('ARTIFACT_CORRUPT', 'tool artifact digest or byteLength mismatch');
    }
}
async function verifySuccessfulResult(
  d: ExecutorDependencies,
  call: ToolExecution,
  result: ToolResult,
): Promise<void> {
  if (result.outcome.status !== 'success') return;
  const schema = call.definition?.outputSchema;
  if (schema && !z.fromJSONSchema(schema).safeParse(result.outcome.data ?? null).success)
    throw new RuntimeError('INVALID_TOOL_OUTPUT', 'Tool output schema rejected');
  await verifyArtifacts(d, result.outcome.content);
}
