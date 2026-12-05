import { isLimited, settledModelTokens } from '@saturn-universe/core';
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
  readonly semanticJudgeMinToolCalls?: number;
}

interface RecordedToolCall {
  readonly toolName: string;
  readonly arguments: ToolCall['arguments'];
  readonly status: 'success' | 'error' | 'denied' | 'cancelled' | 'pending';
  readonly failed: boolean;
  readonly verificationObserved: boolean;
  readonly target?: string;
  readonly errorCode?: string;
  readonly outcomeText?: string;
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
]);

export function createContinuationCompletionPolicy(
  options: ContinuationCompletionPolicyOptions = {},
): RunCompletionPolicy {
  const defaultMaxTurns = options.defaultMaxTurns ?? 5;
  const now = options.now ?? (() => Date.now());
  const semanticJudge = options.semanticJudge;
  const semanticJudgeMinToolCalls = options.semanticJudgeMinToolCalls ?? 4;

  return {
    async decide(state, result, context): Promise<RunCompletionDecisionKind | RunCompletionDecision> {
      if (state.status === 'cancelling') return 'cancel';
      if (result.status === 'paused') return 'pause';
      if (result.status === 'interrupted' && result.reason === 'cancelled') return 'cancel';
      if (result.status !== 'completed') return 'fail';
      if (state.status !== 'running' || !context?.surface) return 'complete';

      if (context.config.continuation?.enabled === false) return 'complete';
      const maxTurns =
        context.config.continuation?.maxTurns ?? context.maxContinuationTurns ?? defaultMaxTurns;
      if (maxTurns <= 0 || context.continuationTurnsUsed >= maxTurns) return 'complete';

      if (!hasSufficientBudget(state, context, now())) return 'complete';

      const { turnOrder, callsByTurn, assistantTextByTurn, latestTodos, initialUserGoal } = analyzeRunSurface(
        context.surface,
        context.runId,
      );
      const turnCalls = callsByTurn.get(context.turnId) ?? [];
      const runCalls = turnOrder.flatMap((turnId) => callsByTurn.get(turnId) ?? []);
      const finalAssistantText = assistantTextByTurn.get(context.turnId) ?? '';

      if (hasExternalBlocker(finalAssistantText, turnCalls, runCalls)) {
        return 'complete';
      }

      const stagnant = isStagnantContinuation(context.continuationTurnsUsed, turnOrder, callsByTurn);
      const search = context.config.search;
      const triggers = search?.triggers ?? ['stagnation', 'consecutive_failures'];
      const canSearch = search?.mode === 'selective' && !context.searchesUsed && initialUserGoal.length > 0;
      if (canSearch) {
        // Successful reads between verification attempts do not resolve a verification failure.
        const checks = runCalls.filter((call) => call.verificationObserved);
        const failures =
          turnCalls.some((call) => call.failed) &&
          ((checks.length >= 2 && checks.slice(-2).every((call) => call.failed)) ||
            (runCalls.length >= 2 && runCalls.slice(-2).every((call) => call.failed)));
        const trigger =
          failures && triggers.includes('consecutive_failures')
            ? 'consecutive_failures'
            : stagnant && triggers.includes('stagnation')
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
      if (stagnant) {
        return 'complete';
      }

      const canVerify = hasVerificationToolsAvailable(context);

      // Case B1: current turn wrote files without running a verification/execution tool afterward.
      const lastTurnWriteIndex = findLastIndex(
        turnCalls,
        (call) => writeToolNames.has(call.toolName) && call.status === 'success',
      );
      if (lastTurnWriteIndex !== -1 && canVerify && !hasVerificationAfter(turnCalls, lastTurnWriteIndex)) {
        const editedPaths = collectTargets(turnCalls.slice(0, lastTurnWriteIndex + 1));
        return {
          kind: 'continue',
          reason: 'unverified_edits',
          input: buildUnverifiedEditsPrompt(editedPaths),
        };
      }

      const canSearchOnUnresolvedGoal =
        canSearch && triggers.includes('stagnation') && context.continuationTurnsUsed >= 1;
      const continueUnresolved = (reason: string, input: string): RunCompletionDecision =>
        canSearchOnUnresolvedGoal
          ? { kind: 'branch', trigger: 'stagnation', reason, goal: initialUserGoal, input }
          : { kind: 'continue', reason, input };

      // Case C1: todo_write checklist still has untouched pending items (or unfinished items with bailout phrasing).
      const incompleteTodos = latestTodos.filter(
        (todo) => todo.status === 'pending' || todo.status === 'in_progress',
      );
      const hasPendingTodos = latestTodos.some((todo) => todo.status === 'pending');
      const partialGoalSurrender = matchesPartialGoalSurrender(finalAssistantText);
      const prematureBailout = matchesPrematureBailout(finalAssistantText);
      if (incompleteTodos.length > 0 && (hasPendingTodos || prematureBailout || partialGoalSurrender)) {
        return continueUnresolved(
          'incomplete_todos',
          buildIncompleteTodosPrompt(incompleteTodos, context.continuationTurnsUsed),
        );
      }

      // Case C2: self-cancelled todo items without a tool-verified external blocker.
      const cancelledTodos = latestTodos.filter((todo) => todo.status === 'cancelled');
      const hadTaskWork = runCalls.length > 0;
      if (hadTaskWork && cancelledTodos.length > 0) {
        return continueUnresolved(
          'incomplete_todos',
          buildCancelledTodosPrompt(cancelledTodos, context.continuationTurnsUsed),
        );
      }

      // Case A: fast-path detection of partial-goal surrender or premature bail-out.
      if (hadTaskWork && partialGoalSurrender) {
        return continueUnresolved(
          'premature_bailout',
          buildPartialGoalSurrenderPrompt(context.continuationTurnsUsed),
        );
      }
      if (hadTaskWork && prematureBailout) {
        const readonlyOnly = !runCalls.some((call) => activeExecutionToolNames.has(call.toolName));
        return continueUnresolved(
          'premature_bailout',
          buildPrematureBailoutPrompt(readonlyOnly, context.continuationTurnsUsed),
        );
      }

      // Case D: semantic LLM completion judge as the final stop-gate for substantive multi-step runs.
      const substantiveTask =
        runCalls.length >= semanticJudgeMinToolCalls &&
        runCalls.some((call) => activeExecutionToolNames.has(call.toolName));
      if (semanticJudge && substantiveTask && initialUserGoal.trim() && finalAssistantText.trim()) {
        try {
          const verdict = await semanticJudge({
            runId: context.runId,
            agentSessionId: context.agentSessionId,
            turnId: context.turnId,
            config: context.config,
            userGoal: initialUserGoal,
            finalAssistantText,
            todos: latestTodos,
            toolSummary: summarizeRunCalls(runCalls),
            continuationTurnsUsed: context.continuationTurnsUsed,
          });
          if (verdict && !verdict.goalAchieved && !verdict.isGenuineExternalBlocker) {
            return continueUnresolved(
              'premature_bailout',
              buildSemanticJudgePrompt(verdict, context.continuationTurnsUsed),
            );
          }
        } catch {
          // Fail open if the lightweight semantic judge errors or times out.
        }
      }

      return 'complete';
    },
  };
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

function analyzeRunSurface(surface: SessionSurface, runId: RunCompletionContext['runId']) {
  const turnOrder: TurnId[] = [];
  const itemsByTurn = new Map<TurnId, SurfaceItem[]>();
  for (const item of surface.items) {
    if (!item.active || item.message.runId !== runId) continue;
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
          const todos = call.toolName === 'todo_write' ? extractTodosFromArgs(call.arguments) : undefined;
          callIndexById.set(call.id, calls.length);
          calls.push({
            toolName: call.toolName,
            arguments: call.arguments,
            status: 'pending',
            failed: false,
            verificationObserved: false,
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
          const failed =
            outcome.status === 'error' ||
            (verificationToolNames.has(prev.toolName) &&
              (!managedProcess || exitedProcess) &&
              typeof exitCode === 'number' &&
              exitCode !== 0);
          const verificationObserved =
            verificationToolNames.has(prev.toolName) &&
            (managedProcess
              ? outcome.status === 'success' && exitedProcess && typeof exitCode === 'number'
              : outcome.status !== 'denied');
          const errorCode = outcome.status === 'success' ? undefined : outcome.error.code;
          const outcomeText =
            outcome.status === 'success'
              ? renderText(outcome.content)
              : `${outcome.error.code}: ${outcome.error.message}`;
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
            verificationObserved,
            outcomeText,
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
    const currentSuccesses = currentCalls.filter((c) => c.status === 'success').length;
    const prevSuccesses = prevCalls.filter((c) => c.status === 'success').length;
    if (currentSuccesses === 0 && prevSuccesses === 0) return true;
  }
  return false;
}

function toolSignature(calls: readonly RecordedToolCall[]): string {
  return calls.map((c) => `${c.toolName}:${c.status}:${JSON.stringify(c.arguments)}`).join('|');
}

function hasVerificationToolsAvailable(context: RunCompletionContext): boolean {
  const allowed = context.config.contextExtensions?.mode?.allowedTools;
  const snapshot = context.config.toolSnapshot?.definitions;
  if (allowed && snapshot) {
    const allowedSet = new Set(allowed);
    return snapshot.some((def) => allowedSet.has(def.name) && verificationToolNames.has(def.name));
  }
  if (snapshot) return snapshot.some((def) => verificationToolNames.has(def.name));
  if (allowed) return allowed.some((name) => verificationToolNames.has(name));
  return true;
}

function hasVerificationAfter(calls: readonly RecordedToolCall[], afterIndex: number): boolean {
  for (let i = afterIndex + 1; i < calls.length; i++) {
    const call = calls[i]!;
    if (call.verificationObserved) return true;
  }
  return false;
}

const externalBlockerPattern =
  /(permission denied|access denied|approval denied|user denied|missing credentials?|no credentials?|api[_ ]?key|unauthorized|\b401\b|\b403\b|\b451\b|AUTH_REQUIRED|authentication required|SANDBOX_DISK_LIMIT_EXCEEDED|SANDBOX_UNAVAILABLE|SANDBOX_CONTAINER_LIMIT_EXCEEDED|PLATFORM_AUTH_FAILED|unreachable|connection refused|ECONNREFUSED|ENOTFOUND|权限不足|没有权限|未获批准|拒绝访问|缺少凭据|缺少凭证|缺少密钥|未配置密钥|认证失败|无法连接|网络不可达|基础设施故障|沙箱.*(?:不可恢复|未重建|已终止))/i;

const externalBlockerErrorCodes = new Set([
  'SANDBOX_DISK_LIMIT_EXCEEDED',
  'SANDBOX_UNAVAILABLE',
  'SANDBOX_CONTAINER_LIMIT_EXCEEDED',
  'PLATFORM_AUTH_FAILED',
]);

const structuredBlockerOutcomePattern =
  /("code"\s*:\s*"(?:AUTH_REQUIRED|UNAVAILABLE|FORBIDDEN|UNAUTHORIZED|PLATFORM_AUTH_FAILED|SANDBOX_DISK_LIMIT_EXCEEDED|SANDBOX_UNAVAILABLE)"|authentication required|SANDBOX_DISK_LIMIT_EXCEEDED|SANDBOX_UNAVAILABLE|HTTP\s*(?:401|403|451))/i;

const localValidationErrorCodes = new Set([
  'WORKSPACE_PATH_INVALID',
  'INVALID_ARGUMENTS',
  'TOOL_UNAVAILABLE',
  'INVALID_TEAM_CONFIG',
]);

function isPermissionDeniedCall(call: RecordedToolCall): boolean {
  return call.status === 'denied' && !localValidationErrorCodes.has(call.errorCode ?? '');
}

function hasExternalBlocker(
  text: string,
  turnCalls: readonly RecordedToolCall[],
  runCalls: readonly RecordedToolCall[],
): boolean {
  if (turnCalls.some(isPermissionDeniedCall)) {
    if (/(denied|approval|permission|拒绝|未批准|审批|权限)/i.test(text)) return true;
  }
  if (
    runCalls.some((call) => call.errorCode && externalBlockerErrorCodes.has(call.errorCode)) &&
    externalBlockerPattern.test(text)
  ) {
    return true;
  }
  if (
    runCalls.some(
      (call) => call.outcomeText !== undefined && structuredBlockerOutcomePattern.test(call.outcomeText),
    ) &&
    externalBlockerPattern.test(text)
  ) {
    return true;
  }
  const observedFailure = runCalls.some((call) => isPermissionDeniedCall(call) || call.failed);
  if (!observedFailure) return false;
  if (
    runCalls.some(
      (call) =>
        (isPermissionDeniedCall(call) || call.failed) &&
        call.outcomeText !== undefined &&
        externalBlockerPattern.test(call.outcomeText),
    )
  ) {
    return true;
  }
  return externalBlockerPattern.test(text);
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
    if (writeToolNames.has(call.toolName) && call.status === 'success' && call.target) {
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
