import {
  canonicalJson,
  COMPACTION_SUMMARY_MARKER,
  isLimited,
  settledModelTokens,
} from '@saturn-universe/core';
import type {
  AgentSessionId,
  ContentPart,
  JsonValue,
  RunCompletionContext,
  RunCompletionDecision,
  RunCompletionDecisionKind,
  RunCompletionPolicy,
  RunConfig,
  RunId,
  SessionSurface,
  SurfaceItem,
  ToolCall,
  ToolDefinition,
  ToolOutcome,
  TurnId,
} from '@saturn-universe/core';

export interface SemanticCompletionJudgeInput {
  readonly runId: RunId;
  readonly agentSessionId: AgentSessionId;
  readonly turnId: TurnId;
  readonly config: RunConfig;
  readonly userGoal: string;
  readonly finalAssistantText: string;
  readonly todos: readonly { readonly id: string; readonly content: string; readonly status: string }[];
  readonly toolSummary: string;
  readonly continuationTurnsUsed: number;
  readonly teamReport?: string;
  readonly remainingTokens?: number;
  readonly remainingTimeMs?: number;
  readonly remainingAttempts?: number;
}

export interface SemanticCompletionVerdict {
  readonly goalAchieved: boolean;
  readonly isGenuineExternalBlocker: boolean;
  readonly missingCriteria: readonly string[];
  readonly nextConcreteAction: string;
}

export type SemanticCompletionJudge = (
  input: SemanticCompletionJudgeInput,
) => Promise<SemanticCompletionVerdict | undefined>;

export interface ContinuationCompletionPolicyOptions {
  readonly defaultMaxTurns?: number;
  readonly now?: () => number;
  readonly semanticJudge?: SemanticCompletionJudge;
}

interface RecordedToolCall {
  readonly turnId: TurnId;
  readonly toolName: string;
  readonly arguments: ToolCall['arguments'];
  readonly status: 'success' | 'error' | 'denied' | 'cancelled' | 'pending';
  readonly failed: boolean;
  readonly verification?: 'passed' | 'failed' | 'unconfirmed';
  readonly substantive: boolean;
  readonly workspaceEdit: boolean;
  readonly blocker?: string;
  readonly target?: string;
  readonly errorCode?: string;
  readonly todos?: readonly RecordedTodo[];
}

interface RecordedTodo {
  readonly id: string;
  readonly content: string;
  readonly status: string;
}

const writeToolNames = new Set(['edit_file', 'write_file', 'apply_patch']);
const verificationToolNames = new Set([
  'shell',
  'run_process',
  'run_readonly_command',
  'read_process',
  'sandbox_target_logs',
]);
const activeExecutionToolNames = new Set([
  'edit_file',
  'write_file',
  'apply_patch',
  'shell',
  'run_process',
  'start_process',
  'write_process',
  'sandbox_target_up',
  'sandbox_target_down',
  'spawn_team',
]);

export function createContinuationCompletionPolicy(
  options: ContinuationCompletionPolicyOptions = {},
): RunCompletionPolicy {
  const defaultMaxTurns = options.defaultMaxTurns ?? 5;
  const now = options.now ?? (() => Date.now());
  const semanticJudge = options.semanticJudge;
  return {
    async decide(state, result, context): Promise<RunCompletionDecisionKind | RunCompletionDecision> {
      if (state.status === 'cancelling') return 'cancel';
      if (result.status === 'paused') return 'pause';
      if (result.status === 'interrupted' && result.reason === 'cancelled') return 'cancel';
      if (result.status !== 'completed') return 'fail';
      if (state.status !== 'running' || !context?.surface) return 'complete';

      const standard = context.config.executionPolicy === 'standard';
      const maxTurns =
        context.config.continuation?.maxTurns ?? context.maxContinuationTurns ?? defaultMaxTurns;
      const nowMs = now();
      const canContinue =
        !standard &&
        context.config.continuation?.enabled !== false &&
        context.continuationTurnsUsed < maxTurns &&
        hasSufficientBudget(state, context, nowMs);
      const { turnOrder, callsByTurn, assistantTextByTurn, latestTodos, initialUserGoal } = analyzeRunSurface(
        context.surface,
        context.runId,
        context.config.toolSnapshot?.definitions,
        standard,
      );
      const turnCalls = callsByTurn.get(context.turnId) ?? [];
      const runCalls = turnOrder.flatMap((turnId) => callsByTurn.get(turnId) ?? []);
      const finalAssistantText = assistantTextByTurn.get(context.turnId) ?? '';
      const continuation = context.completionContinuation ?? context.continuationTurnsUsed > 0;
      const emptyContinuation = continuation && turnCalls.length === 0;
      const priorTurnId = turnOrder[turnOrder.indexOf(context.turnId) - 1];
      const repeatedEmptyContinuation =
        emptyContinuation &&
        context.continuationTurnsUsed > 1 &&
        priorTurnId !== undefined &&
        callsByTurn.get(priorTurnId)?.length === 0;

      const partialGoalSurrender = matchesPartialGoalSurrender(finalAssistantText);
      const prematureBailout = matchesPrematureBailout(finalAssistantText);
      const externalBlocker = unresolvedExternalBlocker(
        runCalls,
        partialGoalSurrender || prematureBailout || reportsBlockedTask(finalAssistantText),
      );
      if (externalBlocker) return { kind: 'fail', code: 'COMPLETION_BLOCKED', reason: externalBlocker };

      const search = context.config.search;
      const triggers = search?.triggers ?? ['stagnation', 'consecutive_failures'];
      const canSearch =
        canContinue && search?.mode === 'selective' && !context.searchesUsed && initialUserGoal.length > 0;
      if (canSearch && !repeatedEmptyContinuation) {
        const checks = runCalls.filter((call) => call.verification !== undefined);
        const failedChecks =
          checks.length >= 2 && checks.slice(-2).every((call) => call.verification === 'failed');
        const failedCalls = runCalls.length >= 2 && runCalls.slice(-2).every((call) => call.failed);
        const trigger =
          turnCalls.some((call) => call.failed) &&
          (failedChecks || failedCalls) &&
          triggers.includes('consecutive_failures')
            ? 'consecutive_failures'
            : continuation &&
                isStagnantContinuation(context.continuationTurnsUsed, turnOrder, callsByTurn) &&
                triggers.includes('stagnation')
              ? 'stagnation'
              : undefined;
        if (trigger) {
          return {
            kind: 'branch',
            trigger,
            reason:
              trigger === 'stagnation'
                ? 'The last continuation made no progress.'
                : 'Recent tool checks failed repeatedly.',
            goal: initialUserGoal,
            input:
              'Revisit the unresolved user goal. Use the existing evidence to choose a different approach and verify it with a concrete check.',
          };
        }
      }

      const continueUnresolved = (reason: string, input: string): RunCompletionDecision =>
        canSearch && continuation && !repeatedEmptyContinuation && triggers.includes('stagnation')
          ? { kind: 'branch', trigger: 'stagnation', reason, goal: initialUserGoal, input }
          : { kind: 'continue', reason, input };
      const requireEvidence = (reason: string, input: string): RunCompletionDecision =>
        !canContinue || repeatedEmptyContinuation
          ? { kind: 'fail', code: 'COMPLETION_UNVERIFIED', reason }
          : continueUnresolved(reason, input);

      const lastWriteIndex = findLastIndex(runCalls, (call) => call.workspaceEdit);
      const latestCheckIndex = findLastIndex(
        runCalls,
        (call) =>
          call.verification !== undefined &&
          (lastWriteIndex >= 0 || isVerificationAttempt(call, initialUserGoal)),
      );
      const latestCheck = runCalls[latestCheckIndex];
      if (latestCheck?.verification === 'unconfirmed')
        return {
          kind: 'fail',
          code: 'COMPLETION_UNVERIFIED',
          reason: lastWriteIndex >= 0 ? 'unverified_edits' : 'verification_unconfirmed',
        };
      if (
        latestCheck?.verification === 'failed' ||
        (lastWriteIndex >= 0 && latestCheckIndex <= lastWriteIndex && hasVerificationToolsAvailable(context))
      ) {
        const reason = lastWriteIndex >= 0 ? 'unverified_edits' : 'verification_failed';
        if (standard)
          return {
            kind: 'fail',
            code: 'COMPLETION_UNVERIFIED',
            reason:
              lastWriteIndex >= 0 &&
              latestCheckIndex > lastWriteIndex &&
              latestCheck?.verification === 'failed'
                ? 'edited_verification_failed'
                : reason,
          };
        const editedPaths = collectTargets(runCalls.slice(0, lastWriteIndex + 1));
        const input =
          latestCheck?.verification === 'failed'
            ? buildFailedVerificationPrompt(latestCheck, editedPaths)
            : buildUnverifiedEditsPrompt(editedPaths);
        return lastWriteIndex >= 0 && canContinue && !repeatedEmptyContinuation
          ? { kind: 'continue', reason, input }
          : requireEvidence(reason, input);
      }

      // Standard ends on the requested deliverable. TODOs and semantic review
      // cannot reopen a finished response or mask a failed check above.
      if (standard) return 'complete';

      const incompleteTodos = latestTodos.filter(
        (todo) => todo.status === 'pending' || todo.status === 'in_progress',
      );
      if (incompleteTodos.length > 0) {
        return requireEvidence(
          'incomplete_todos',
          buildIncompleteTodosPrompt(incompleteTodos, context.continuationTurnsUsed),
        );
      }
      const cancelledTodos = latestTodos.filter((todo) => todo.status === 'cancelled');
      if (cancelledTodos.length > 0) {
        return requireEvidence(
          'incomplete_todos',
          buildCancelledTodosPrompt(cancelledTodos, context.continuationTurnsUsed),
        );
      }

      const substantiveTask = Boolean(context.teamReport) || runCalls.some((call) => call.substantive);
      if (canContinue && !repeatedEmptyContinuation && runCalls.length > 0 && partialGoalSurrender) {
        return continueUnresolved(
          'premature_bailout',
          buildPartialGoalSurrenderPrompt(context.continuationTurnsUsed),
        );
      }
      if (canContinue && !repeatedEmptyContinuation && runCalls.length > 0 && prematureBailout) {
        return continueUnresolved(
          'premature_bailout',
          buildPrematureBailoutPrompt(!substantiveTask, context.continuationTurnsUsed),
        );
      }

      if (semanticJudge && substantiveTask) {
        let verdict: SemanticCompletionVerdict | undefined;
        const { limits } = context.config;
        if (initialUserGoal.trim() && finalAssistantText.trim()) {
          try {
            verdict = await semanticJudge({
              runId: context.runId,
              agentSessionId: context.agentSessionId,
              turnId: context.turnId,
              config: context.config,
              userGoal: initialUserGoal,
              finalAssistantText,
              todos: latestTodos,
              toolSummary: summarizeRunCalls(runCalls),
              continuationTurnsUsed: context.continuationTurnsUsed,
              ...(context.teamReport ? { teamReport: context.teamReport } : {}),
              ...(isLimited(limits.maxTotalTokens)
                ? {
                    remainingTokens: Math.max(
                      0,
                      limits.maxTotalTokens - settledModelTokens(state) - state.reservedTokens,
                    ),
                  }
                : {}),
              ...(state.deadlineAt
                ? { remainingTimeMs: Math.max(0, Date.parse(state.deadlineAt) - nowMs) }
                : {}),
              ...(isLimited(limits.maxModelAttempts)
                ? { remainingAttempts: Math.max(0, limits.maxModelAttempts - state.modelAttempts) }
                : {}),
            });
          } catch {
            // A failed optional review leaves the deterministic evidence intact.
          }
        }
        if (!verdict) {
          return {
            kind: 'complete',
            warning: {
              code: 'judge_unavailable',
              message:
                'Deterministic checks passed, but the semantic completion judge could not return a verdict.',
            },
          };
        }
        if (!verdict.goalAchieved) {
          if (canContinue && !repeatedEmptyContinuation)
            return continueUnresolved(
              'premature_bailout',
              buildSemanticJudgePrompt(verdict, context.continuationTurnsUsed),
            );
          return {
            kind: 'complete',
            warning: {
              code: 'judge_incomplete',
              message:
                'Deterministic checks passed, but the semantic completion judge flagged missing criteria.',
            },
          };
        }
      }

      return 'complete';
    },
  };
}

function hasVerificationToolsAvailable(context: RunCompletionContext): boolean {
  const mode = context.config.contextExtensions?.mode;
  const snapshot = context.config.toolSnapshot?.definitions;
  const available = (name: string) =>
    verificationToolNames.has(name) &&
    (!mode?.allowedTools || mode.allowedTools.includes(name)) &&
    !mode?.deniedTools?.includes(name);
  return snapshot ? snapshot.some(({ name }) => available(name)) : [...verificationToolNames].some(available);
}

function hasSufficientBudget(
  state: Parameters<RunCompletionPolicy['decide']>[0],
  context: RunCompletionContext,
  nowMs: number,
): boolean {
  const limits = context.config.limits;
  if (isLimited(limits.maxTotalTokens)) {
    const usedTokens = settledModelTokens(state) + state.reservedTokens;
    const remainingTokens = limits.maxTotalTokens - usedTokens;
    if (remainingTokens / limits.maxTotalTokens < 0.2) return false;
  }
  if (isLimited(limits.maxSteps) && (limits.maxSteps - state.stepsStarted) / limits.maxSteps < 0.2)
    return false;
  if (
    isLimited(limits.maxModelAttempts) &&
    (limits.maxModelAttempts - state.modelAttempts) / limits.maxModelAttempts < 0.2
  )
    return false;
  if (state.deadlineAt && isLimited(limits.wallTimeMs)) {
    const remainingMs = Date.parse(state.deadlineAt) - nowMs;
    if (!Number.isFinite(remainingMs) || remainingMs / limits.wallTimeMs < 0.2) return false;
  }
  return true;
}

// A wrapper's zero exit code is not evidence for the wrapped check. Only
// recognize common terminal suffixes; never interpret arbitrary tool output.
function masksExitStatus(call: RecordedToolCall): boolean {
  if (call.toolName !== 'shell' || call.arguments.kind !== 'json') return false;
  const args = call.arguments.value;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const command = (args as Readonly<Record<string, JsonValue>>).command;
  return (
    typeof command === 'string' &&
    /(?:\|\|\s*(?:true|:)|[;\n]\s*echo\s+[^;\n&|]*(?:\$\?|\$LASTEXITCODE|%ERRORLEVEL%)["']?)\s*;?\s*$/i.test(
      command,
    )
  );
}

function analyzeRunSurface(
  surface: SessionSurface,
  runId: RunCompletionContext['runId'],
  definitions: readonly ToolDefinition[] | undefined,
  standard: boolean,
) {
  const maskedProcesses = new Set<string>();
  const effectByTool = new Map(
    definitions?.map(({ name, version, effects }) => [`${name}:${version}`, effects]),
  );
  const compactionEvents = new Set(
    surface.items.flatMap((item) => (item.supersededBy ? [item.supersededBy] : [])),
  );
  const turnOrder: TurnId[] = [];
  const itemsByTurn = new Map<TurnId, SurfaceItem[]>();
  for (const item of surface.items) {
    if (item.message.runId !== runId) continue;
    if (
      item.message.role === 'user' &&
      compactionEvents.has(item.sourceEventId) &&
      item.message.content.some(
        (part) => part.type === 'text' && part.text.includes(COMPACTION_SUMMARY_MARKER),
      )
    )
      continue;
    const list = itemsByTurn.get(item.message.turnId);
    if (list) list.push(item);
    else {
      turnOrder.push(item.message.turnId);
      itemsByTurn.set(item.message.turnId, [item]);
    }
  }

  const callsByTurn = new Map<TurnId, RecordedToolCall[]>();
  const assistantTextByTurn = new Map<TurnId, string>();
  let latestTodos: readonly RecordedTodo[] = [];
  let initialUserGoal = '';

  for (const turnId of turnOrder) {
    const items = itemsByTurn.get(turnId) ?? [];
    const calls: RecordedToolCall[] = [];
    const callIndexById = new Map<string, number>();
    let lastText = '';

    for (const item of items) {
      const msg = item.message;
      if (msg.role === 'user') {
        if (!initialUserGoal) {
          const text = renderText(msg.content).trim();
          if (text) initialUserGoal = text;
        }
      } else if (msg.role === 'assistant') {
        for (const call of msg.toolCalls) {
          const target = extractTarget(call.arguments);
          const effect = effectByTool.get(`${call.toolName}:${call.toolVersion}`);
          const todos = call.toolName === 'todo_write' ? extractTodosFromArgs(call.arguments) : undefined;
          callIndexById.set(call.id, calls.length);
          calls.push({
            turnId,
            toolName: call.toolName,
            arguments: call.arguments,
            status: 'pending',
            failed: false,
            substantive:
              activeExecutionToolNames.has(call.toolName) ||
              (call.toolName !== 'todo_write' && effect !== undefined && effect !== 'read'),
            workspaceEdit: false,
            ...(target ? { target } : {}),
            ...(todos ? { todos } : {}),
          });
        }
        const text = renderText(msg.content).trim();
        if (text) lastText = text;
      } else if (msg.role === 'tool') {
        const index = callIndexById.get(msg.result.toolCallId);
        if (index !== undefined) {
          const prev = calls[index]!;
          const outcome = msg.result.outcome;
          const data =
            outcome.status === 'success' &&
            outcome.data &&
            typeof outcome.data === 'object' &&
            !Array.isArray(outcome.data)
              ? (outcome.data as Record<string, unknown>)
              : undefined;
          const managedProcess =
            prev.toolName === 'read_process' ||
            (prev.toolName === 'shell' && typeof data?.process_id === 'string');
          const exitedProcess = managedProcess && data?.status === 'exited';
          const exitCode = managedProcess ? data?.exit_code : data?.exitCode;
          const processId = typeof data?.process_id === 'string' ? data.process_id : undefined;
          const masked = standard && masksExitStatus(prev);
          if (masked && processId) maskedProcesses.add(processId);
          const verificationTool = verificationToolNames.has(prev.toolName);
          const errorCode = outcome.status === 'success' ? undefined : outcome.error.code;
          const verification =
            verificationTool && typeof exitCode === 'number' && (!managedProcess || exitedProcess)
              ? exitCode === 0
                ? masked || (processId && maskedProcesses.has(processId))
                  ? 'unconfirmed'
                  : 'passed'
                : 'failed'
              : verificationTool && outcome.status === 'error' && !validationErrors.has(outcome.error.code)
                ? 'failed'
                : undefined;
          const failed = outcome.status === 'error' || verification === 'failed';
          const blocker = externalBlockerCode(outcome, verificationTool);
          const todosFromOutcome =
            prev.toolName === 'todo_write' && outcome.status === 'success'
              ? (extractTodosFromData(data) ?? prev.todos)
              : undefined;
          if (todosFromOutcome !== undefined) {
            latestTodos = todosFromOutcome;
          }
          calls[index] = {
            ...prev,
            status: outcome.status,
            failed,
            substantive:
              prev.toolName !== 'todo_write' &&
              (msg.result.effect !== 'none' ||
                (prev.substantive && !writeToolNames.has(prev.toolName) && outcome.status === 'success')),
            workspaceEdit: writeToolNames.has(prev.toolName) && msg.result.effect !== 'none',
            ...(verification && !blocker ? { verification } : {}),
            ...(blocker ? { blocker } : {}),
            ...(errorCode ? { errorCode } : {}),
            ...(todosFromOutcome ? { todos: todosFromOutcome } : {}),
          };
        }
      }
    }

    callsByTurn.set(turnId, calls);
    assistantTextByTurn.set(turnId, lastText);
  }

  return { turnOrder, callsByTurn, assistantTextByTurn, latestTodos, initialUserGoal };
}

function isStagnantContinuation(
  continuationTurnsUsed: number,
  turnOrder: readonly TurnId[],
  callsByTurn: ReadonlyMap<TurnId, readonly RecordedToolCall[]>,
): boolean {
  if (continuationTurnsUsed < 1 || !turnOrder.length) return false;
  const currentTurnId = turnOrder.at(-1)!;
  const currentCalls = callsByTurn.get(currentTurnId) ?? [];
  if (currentCalls.length === 0) return true;

  if (continuationTurnsUsed >= 2 && turnOrder.length >= 2) {
    const prevTurnId = turnOrder.at(-2)!;
    const prevCalls = callsByTurn.get(prevTurnId) ?? [];
    const currentSig = toolSignature(currentCalls);
    const prevSig = toolSignature(prevCalls);
    if (currentSig === prevSig) return true;
    const currentSuccesses = currentCalls.filter((c) => c.status === 'success' && !c.failed).length;
    const prevSuccesses = prevCalls.filter((c) => c.status === 'success' && !c.failed).length;
    if (currentSuccesses === 0 && prevSuccesses === 0) return true;
  }
  return false;
}

function toolSignature(calls: readonly RecordedToolCall[]): string {
  return calls.map((c) => `${c.toolName}:${c.status}:${JSON.stringify(c.arguments)}`).join('|');
}

const externalBlockerErrorCodes = new Set([
  'APPROVAL_DENIED',
  'PERMISSION_DENIED',
  'AUTH_REQUIRED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'PLATFORM_AUTH_FAILED',
  'MCP_AUTH_REQUIRED',
  'SANDBOX_DISK_LIMIT_EXCEEDED',
  'SANDBOX_UNAVAILABLE',
  'SANDBOX_CONTAINER_LIMIT_EXCEEDED',
]);

const blockersRequiringConfirmation = new Set([
  'APPROVAL_DENIED',
  'PERMISSION_DENIED',
  'SANDBOX_DISK_LIMIT_EXCEEDED',
  'SANDBOX_UNAVAILABLE',
  'SANDBOX_CONTAINER_LIMIT_EXCEEDED',
]);
const validationErrors = new Set([
  'APPROVAL_EXPIRED',
  'APPROVAL_SCOPE_CHANGED',
  'INVALID_ARGUMENTS',
  'READONLY_COMMAND_DENIED',
  'TOOL_UNAVAILABLE',
  'WORKSPACE_PATH_INVALID',
]);

function isVerificationAttempt(call: RecordedToolCall, goal: string): boolean {
  const input = call.arguments.kind === 'json' ? call.arguments.value : undefined;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const { program, command, description, args } = input as Readonly<Record<string, JsonValue>>;
    const values = [program, command, description, ...(Array.isArray(args) ? args : [])];
    if (
      values.some(
        (value) =>
          typeof value === 'string' &&
          /(?:\b(?:tests?|lint|typecheck|verify|validate|build|vitest|jest|pytest)\b|测试|验证|核实|构建)/i.test(
            value,
          ),
      )
    )
      return true;
  }
  return /(?:\b(?:verify|validate|assert|tests?|lint|typecheck|build)\b|核实|验证|测试|编译|构建)/i.test(
    goal,
  );
}

function externalBlockerCode(outcome: ToolOutcome, commandOutput: boolean): string | undefined {
  if (outcome.status !== 'success')
    return !outcome.error.retryable && externalBlockerErrorCodes.has(outcome.error.code)
      ? outcome.error.code
      : undefined;
  const structured = structuredBlockerCode(outcome.data);
  if (structured || !commandOutput) return structured;

  // Some local command adapters return structured service errors through stdout even on exit 0.
  for (const line of renderText(outcome.content).split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    try {
      const code = structuredBlockerCode(JSON.parse(line));
      if (code) return code;
    } catch {
      // Ordinary diagnostic output is not structured blocker evidence.
    }
  }
  return undefined;
}

function structuredBlockerCode(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const result = value as { ok?: boolean; error?: { code?: string } };
  const code = result.error?.code;
  return result.ok === false && typeof code === 'string' && externalBlockerErrorCodes.has(code)
    ? code
    : undefined;
}

function unresolvedExternalBlocker(
  runCalls: readonly RecordedToolCall[],
  reportedBlocked: boolean,
): string | undefined {
  if (
    !runCalls.some(
      ({ blocker }) => blocker && (reportedBlocked || !blockersRequiringConfirmation.has(blocker)),
    )
  )
    return undefined;
  const pending = new Map<string, string>();
  const completedInTurn = new Set<string>();
  for (const call of runCalls) {
    if (!call.blocker && (call.status !== 'success' || call.failed)) continue;
    const key = `${call.toolName}:${canonicalJson(call.arguments)}`;
    const turnKey = `${call.turnId}:${key}`;
    if (call.blocker) {
      if (
        blockersRequiringConfirmation.has(call.blocker) &&
        (!reportedBlocked || completedInTurn.has(turnKey))
      )
        continue;
      pending.set(key, `${call.blocker} from ${call.toolName}`);
    } else {
      completedInTurn.add(turnKey);
      pending.delete(key);
    }
  }
  return Array.from(pending.values()).at(-1);
}

function reportsBlockedTask(text: string): boolean {
  return /(?:\b(?:cannot|can't|could not|unable to)\s+\S.{0,72}\b(?:approval|permission|access|quota|disk space)\b|\bblocked\s+by\b|(?:无法|未能).{0,16}(?:完成|执行|继续).{0,16}(?:权限|审批|拒绝|配额|磁盘)|(?:权限|审批|拒绝|配额|磁盘).{0,16}(?:导致|因此).{0,12}(?:无法|不能)(?:完成|执行|继续))/i.test(
    text,
  );
}

function buildFailedVerificationPrompt(call: RecordedToolCall, editedPaths: readonly string[]): string {
  return [
    `The latest verification attempt (${call.toolName}) failed. Investigate the recorded tool result, address the failure, and run a successful verification before completing the task.`,
    ...(editedPaths.length ? [`Changed paths: ${editedPaths.join(', ')}`] : []),
  ].join('\n');
}

function matchesPartialGoalSurrender(text: string): boolean {
  if (!text.trim()) return false;
  return /(?:没有确认可实现|不足以证明|现有证据不足|现有实验没有证明|(?:未能|尚未|没有)(?:实现|完成|验证).{0,16}(?:完整|全部|最终)|(?:仅|只)(?:完成|实现|验证|确认).{0,14}(?:部分|初步)|\binsufficient\s+evidence\s+to\s+prove\b|\bpartial\s+(?:solution|result)\s+only\b)/i.test(
    text,
  );
}

function matchesPrematureBailout(text: string): boolean {
  if (!text.trim()) return false;
  return /(还需要(?:继续)?(?:确定|确认|检查|调查|分析|排查|验证|查看|定位|测试|补充|完成)|(?:目前|现在|我)?还不能(?:给出|确定|确认|完成|下结论|验证)|尚未(?:完成|建立|打通|验证|确认|检查|测试|实现|修复)|还未(?:完成|建立|验证|确认|检查|测试)|(?:暂时)?无法(?:确定|确认|完成|给出|验证|取得|继续)|仅凭(?:目前|当前|本地)|要继续完成|需要提供|请提供|补充.{0,12}(?:源码|源代码|代码|地址|端口)|拿到.{0,12}(?:后|再).{0,12}(?:继续|分析|验证)|需要进一步(?:调查|分析|检查|确认|验证|排查|测试)|下一步(?:需要|可以|将|是)|(?:\bneed|\bneeds|\bhave)\s+to\s+(?:further\s+)?(?:investigate|check|verify|inspect|confirm|determine|test|complete|finish)\b|\b(?:haven't|have\s+not|not\s+yet)\s+(?:verified|checked|tested|completed|finished|confirmed|established|investigated)\b|\bnext\s+steps?\s+(?:would\s+be|are|include)\b|\b(?:cannot|can't|unable\s+to)\s+(?:determine|confirm|conclude|complete|verify|solve)\b|\bto\s+be\s+(?:verified|confirmed|checked|completed)\b|\bstill\s+(?:need|needs)\s+to\s+(?:check|verify|investigate|test|complete)\b|\bplease\s+provide\b|\bonce\s+you\s+provide\b|\bwith\s+only\s+the\s+(?:current|local)\b)/i.test(
    text,
  );
}

function pivotProtocolHint(continuationTurnsUsed: number): readonly string[] {
  if (continuationTurnsUsed < 1) return [];
  return [
    'Pivot protocol: explicitly list which hypothesis/path failed so far, formulate 2 genuinely different technical approaches (do NOT repeat the same command or diagnostic script), pick the highest-leverage alternative, and dynamically test it right away.',
  ];
}

function buildUnverifiedEditsPrompt(editedPaths: readonly string[]): string {
  const targets = editedPaths.length ? editedPaths.join(', ') : 'workspace files';
  return [
    `You modified ${targets} in the previous turn without observing verification afterward (shell, run_process, run_readonly_command, or read_process for an exited process).`,
    'Run the relevant tests, build, or read-only checks to empirically verify your changes and report the observed output.',
    'If a verification process is already running, use read_process to observe its exit; do not start a duplicate process.',
    'If verification is blocked by an external environment limitation, demonstrate the exact blocker.',
  ].join('\n');
}

function buildIncompleteTodosPrompt(todos: readonly RecordedTodo[], continuationTurnsUsed: number): string {
  const summary = todos.map((todo) => `- [${todo.status}] ${todo.id}: ${todo.content}`).join('\n');
  return [
    'Your todo_write checklist still has unfinished items while local tools and budget remain available:',
    summary,
    'Continue working autonomously to complete the remaining items (implement and verify the work using the available tools), then update todo_write before giving your final answer.',
    ...pivotProtocolHint(continuationTurnsUsed),
  ].join('\n');
}

function buildCancelledTodosPrompt(
  cancelledTodos: readonly RecordedTodo[],
  continuationTurnsUsed: number,
): string {
  const summary = cancelledTodos.map((todo) => `- [cancelled] ${todo.id}: ${todo.content}`).join('\n');
  return [
    'You marked core todo_write item(s) as cancelled without a concrete, tool-verified external blocker:',
    summary,
    'Self-cancelling unfinished user objectives is not permitted while local workspace files, debugging/execution tools, and budget remain available.',
    'Restore the unfinished item(s) to in_progress in todo_write and continue working autonomously using the available implementation and verification tools until the original goal is genuinely achieved and verified.',
    ...pivotProtocolHint(continuationTurnsUsed),
  ].join('\n');
}

function buildPartialGoalSurrenderPrompt(continuationTurnsUsed: number): string {
  return [
    'Your previous response reported a partial result or found that the full outcome could not yet be verified while local tools and budget remain available.',
    'Do NOT downgrade the user goal, self-cancel or rewrite todo_write items to mark partial progress as completed, or give up based on static analysis alone.',
    'Continue using the available tools to address the missing requirements and verify the complete outcome against the original goal.',
    ...pivotProtocolHint(continuationTurnsUsed),
  ].join('\n');
}

function buildPrematureBailoutPrompt(readonlyOnly: boolean, continuationTurnsUsed: number): string {
  return [
    'Your previous response stopped at partial analysis or deferred work to the user while local workspace files, tools, and budget are still available.',
    ...(readonlyOnly
      ? [
          'You have only performed read-only reconnaissance so far. Use the available workspace files to identify a concrete next step.',
          'Read any relevant truncated tool output and use the available tools to implement and verify the remaining work.',
        ]
      : [
          'Continue using the available tools to implement and verify a complete working solution locally, or produce concrete failed tool output proving an unresolvable external blocker.',
        ]),
    ...pivotProtocolHint(continuationTurnsUsed),
  ].join('\n');
}

function buildSemanticJudgePrompt(verdict: SemanticCompletionVerdict, continuationTurnsUsed: number): string {
  const missing = verdict.missingCriteria.length
    ? ['Missing completion criteria:', ...verdict.missingCriteria.map((item) => `- ${item}`)].join('\n')
    : 'The original user objective has not yet been fully achieved and empirically verified.';
  return [
    'Completion verification detected that your previous response stopped before achieving the full user objective while local tools and budget remain available.',
    missing,
    ...(verdict.nextConcreteAction.trim()
      ? [`Recommended next concrete action: ${verdict.nextConcreteAction.trim()}`]
      : []),
    'Do NOT downgrade the goal or settle for a partial diagnostic. Continue autonomously with the available tools to implement and empirically verify the complete solution.',
    ...pivotProtocolHint(continuationTurnsUsed),
  ].join('\n');
}

function summarizeRunCalls(calls: readonly RecordedToolCall[]): string {
  const recent = calls.slice(-24);
  return recent
    .map((call, idx) => {
      const target = call.target ? ` target=${call.target}` : '';
      const err = call.errorCode ? ` error=${call.errorCode}` : '';
      const failed = call.failed ? ' [failed]' : '';
      return `${idx + 1}. ${call.toolName}${target} status=${call.status}${failed}${err}`;
    })
    .join('\n');
}

function extractTodosFromArgs(args: ToolCall['arguments']): readonly RecordedTodo[] | undefined {
  if (
    args.kind !== 'json' ||
    args.value === null ||
    typeof args.value !== 'object' ||
    Array.isArray(args.value)
  )
    return undefined;
  return parseTodoArray((args.value as Record<string, unknown>).todos);
}

function extractTodosFromData(
  data: Record<string, unknown> | undefined,
): readonly RecordedTodo[] | undefined {
  if (!data || data.kind !== 'todo_write') return undefined;
  return parseTodoArray(data.todos);
}

function parseTodoArray(value: unknown): readonly RecordedTodo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const todos: RecordedTodo[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.id === 'string' &&
      typeof record.content === 'string' &&
      typeof record.status === 'string'
    ) {
      todos.push({ id: record.id, content: record.content, status: record.status });
    }
  }
  return todos;
}

function collectTargets(calls: readonly RecordedToolCall[]): readonly string[] {
  const seen = new Set<string>();
  for (const call of calls) {
    if (call.workspaceEdit && call.target) {
      seen.add(call.target);
    }
  }
  return [...seen];
}

function extractTarget(args: ToolCall['arguments']): string | undefined {
  if (
    args.kind !== 'json' ||
    args.value === null ||
    typeof args.value !== 'object' ||
    Array.isArray(args.value)
  )
    return undefined;
  const pathVal = (args.value as Record<string, JsonValue>).path;
  return typeof pathVal === 'string' && pathVal.trim() ? pathVal.trim() : undefined;
}

function renderText(parts: readonly ContentPart[]): string {
  return parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i]!)) return i;
  }
  return -1;
}
