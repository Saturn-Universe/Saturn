import path from 'node:path';
import { followUps, type FollowUps } from './follow-ups.js';
import { FileCheckpoint, workingDiff } from './file-checkpoint.js';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import {
  DEFAULT_SESSION_LIST_LIMIT,
  parseSessionListResult,
  isTerminalRunEventType,
  isTerminalRunStatus,
  MAX_SESSION_HISTORY_PAGE_SIZE,
  mergeAgentContextMetrics,
} from '@saturn-universe/protocol';
import type {
  AgentContextMetrics,
  HostCommandInput,
  HostCommandResults,
  HostStatusSnapshot,
  ModelDisplay,
  SessionHistoryMessage,
  SessionSummary,
  TerminalRunStatus,
  TodoItem,
} from '@saturn-universe/protocol';
import { formatDuration } from './duration.js';
import { withProjectProviderTransitionLock } from './config-lock.js';
import {
  CliError,
  formatCommandDiagnostic,
  formatDiagnosticReference,
  isHostConnectionError,
  SubmissionReceiptError,
} from './cli-diagnostics.js';
import { approvalCommand, retryRunSubmission, sendHostCommand } from './host-command.js';
import { renderOperatorRequest } from './operator-command.js';
import type { HostLaunchOptions, ManagedHost } from './host-launcher.js';
import { terminalLease } from './client.js';
import { applyReplSessionMode, createReplHostConnection } from './repl-host.js';
import { formatBoardUrlForSession } from './board-url.js';
import { createReplRunObserver } from './repl-run-observer.js';
import { pausePrompt } from './reconcile-command.js';
import {
  observePluginCommands,
  visiblePluginCommands,
  pluginCommandHints,
  runPluginCommand,
} from './plugin-commands.js';
import { readGatewayPresence } from './gateway-presence.js';
import { watchUpdateNotice } from './update-notifier.js';
import { installSelfUpdate, prepareSelfUpdate, updateChoice, type SelfUpdatePlan } from './self-update.js';
import {
  renderApprovalPrompt,
  renderAssistantText,
  renderUserText,
  renderBanner,
  renderConversationEvent,
  groupToolEntry,
  renderProgressEvent,
  renderUnifiedToolBlock,
} from './renderer.js';
import { createSessionHistoryLoader, historyEntryKey, messageEntryKey } from './session-history.js';
import type { ConversationEntry, PendingApprovalView, RenderProgressEvent } from './renderer.js';
import {
  SLASH_COMMAND_HINTS,
  SLASH_COMMAND_NAMES,
  ensureSessionId,
  ensureWorkspaceId,
  formatProviderWizardResult,
  handleSlashCommand,
  isCancelCommand,
  isOperatorResponseCommand,
  isReconciliationCommand,
  MORE_RESUME_SESSIONS,
} from './slash-commands.js';
import type { ReplHooks, ReplState, SubmitRunOptions } from './slash-commands.js';
import type { CliResult } from './results.js';
import { inspectProviderPresets } from './provider.js';
import type { ProviderWizardResult } from './tui-provider-wizard.js';
import { createOrbitalTui } from './tui.js';
import type {
  HostPhase,
  OrbitalEntry,
  OrbitalEntryKind,
  OrbitalSatellite,
  OrbitalTimeline,
  OrbitalTui,
  ThinkingPhase,
} from './tui.js';

export interface ReplOptions extends HostLaunchOptions {
  readonly workdir: string;
  readonly modeRef?: string | undefined;
  readonly skillRefs?: readonly string[] | undefined;
  readonly sessionId?: string | undefined;
}

type RunSubmissionInput = Extract<HostCommandInput, { type: 'run.submit' }>['input'];

function createReplSubmissions(state: ReplState) {
  const pending = new Map<string, { input: RunSubmissionInput; commandId: string; text: string }>();
  return {
    get unconfirmed() {
      return state.sessionId ? pending.get(state.sessionId) : undefined;
    },
    async submit(input: RunSubmissionInput, text: string, retry: boolean, signal?: AbortSignal) {
      const attempt = retry ? pending.get(input.sessionId) : { input, text, commandId: randomUUID() };
      if (!attempt) throw new Error('当前会话没有等待确认的提交。');
      try {
        const result = await retryRunSubmission(
          attempt.commandId,
          () =>
            sendHostCommand(
              state.workdir,
              { type: 'run.submit', input: attempt.input },
              signal ? { commandId: attempt.commandId, signal } : { commandId: attempt.commandId },
            ),
          signal,
        );
        pending.delete(input.sessionId);
        return result;
      } catch (error) {
        if (error instanceof SubmissionReceiptError) pending.set(input.sessionId, attempt);
        else pending.delete(input.sessionId);
        if (error instanceof CliError && error.commandDetail?.kind === 'unresolved_tool_calls') {
          const blockedRun = error.commandDetail.calls[0]?.runId;
          if (blockedRun) state.lastRunId = blockedRun;
        }
        throw error;
      }
    },
  };
}

const unconfirmedSubmissionMessage = '连接中断，暂未收到提交回执。输入「继续」或 /resume 找回刚才的任务。';

function asksToReopenSession(text: string): boolean {
  return /^(?:(?:恢复|重开|重新打开)(?:(?:上次|最近)的?)?会话|(?:resume|continue) (?:the |this )?session)[。！.!]?$/iu.test(
    text,
  );
}

function asksToContinue(text: string): boolean {
  return /^(?:请?继续(?:上次的?任务|当前任务|执行)?|接着做|(?:resume|continue)(?: (?:the |this )?(?:task|run))?)[。！.!]?$/iu.test(
    text,
  );
}

function shouldRouteNaturalContinueToResume(text: string, hasResumableWork: boolean): boolean {
  return asksToReopenSession(text) || (hasResumableWork && asksToContinue(text));
}

function replSubmission(
  state: ReplState,
  runOptions: SubmitRunOptions,
  target: { workspaceId: string; sessionId: string; streamText?: true },
): RunSubmissionInput {
  const config: NonNullable<RunSubmissionInput['config']> = {};
  if (target.streamText) config.streamText = target.streamText;
  if (runOptions.team) config.team = { ...runOptions.team, members: [...runOptions.team.members] };
  const reasoningEffort = state.userMutatedDefaults?.has('effort') ? state.reasoningEffort : undefined;
  if (reasoningEffort !== undefined) {
    config.responses = {
      storage: 'local_stateless',
      ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
    };
  }
  if (state.userMutatedDefaults?.has('workerEffort') && state.workerReasoningEffort !== undefined)
    config.workerReasoningEffort = state.workerReasoningEffort;
  if (state.disabledSkills?.length) config.disabledSkills = [...state.disabledSkills];
  return {
    workspaceId: target.workspaceId,
    sessionId: target.sessionId,
    permissionMode: state.permissionMode,
    content: [{ type: 'text', text: runOptions.text }],
    ...(state.profile ? { profile: state.profile } : {}),
    ...(state.taskProfile ? { taskProfile: state.taskProfile } : {}),
    ...(Object.keys(config).length ? { config } : {}),
    ...(state.skillRefs.length ? { skillRefs: [...state.skillRefs] } : {}),
    ...(runOptions.teamHint ? { teamHint: runOptions.teamHint } : {}),
    ...(runOptions.teamPreset ? { teamPreset: runOptions.teamPreset } : {}),
  };
}

function quoteShellArg(value: string): string {
  return /[\s"'$&|<>()^;!*?~]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

export function formatResumeCommand(workdir: string, sessionId: string, cwd = process.cwd()): string {
  const resolvedWorkdir = path.resolve(workdir);
  const resolvedCwd = path.resolve(cwd);
  const isSameDir =
    process.platform === 'win32'
      ? resolvedWorkdir.toLowerCase() === resolvedCwd.toLowerCase()
      : resolvedWorkdir === resolvedCwd;
  const sid = quoteShellArg(sessionId);
  if (isSameDir) {
    return `saturn --session ${sid}`;
  }
  return `saturn -C ${quoteShellArg(workdir)} --session ${sid}`;
}

function writeOut(text: string): void {
  process.stdout.write(text);
}

function writeLine(text: string): void {
  process.stdout.write(text + '\n');
}

function formatCliError(error: unknown): string {
  if (error instanceof SubmissionReceiptError) return unconfirmedSubmissionMessage;
  if (error instanceof CliError) {
    if (error.code === 'CREDENTIAL_UNAVAILABLE') {
      return `Error: ${error.code} (diagnosticId=${error.diagnosticId}). Configure credentials in ~/.saturn/credentials.toml or run \`/config check\`.`;
    }
    if (error.commandDetail?.kind === 'session_busy')
      return `当前会话已有任务。输入 /attach ${error.commandDetail.activeRunId} 查看进度。`;
    if (error.code === 'SESSION_BUSY')
      return '当前会话有正在执行的任务，请等待完成或先 /cancel 后再切换 Mode';
    if (error.code === 'HOST_ACTIVE_RUNS') return '工作区还有任务在运行。任务结束后可重新加载配置。';
    if (error.code === 'SESSION_UNRESOLVED_TOOL_CALLS')
      return '之前的工具操作需要核对。输入 /reconcile 查看并处理。';
    if (error.code === 'MODE_MISMATCH') {
      return `Error: MODE_MISMATCH (diagnosticId=${error.diagnosticId}). 当前工作区 Host 运行在其他 Mode 下；请使用 \`/mode <target>\` 切换或重启 Host。`;
    }
    if (error.code === 'SANDBOX_UNAVAILABLE' || error.code === 'SANDBOX_IMAGE_MISSING') {
      const advice =
        error.code === 'SANDBOX_IMAGE_MISSING'
          ? '请检查 Mode 的镜像名称和本地镜像。'
          : '原生沙箱请运行 saturn sandbox doctor，容器沙箱请检查运行时与镜像。';
      return `沙箱不可用。\n${advice}\n${error.code} · ${error.diagnosticId}`;
    }
    return `Error: ${formatCommandDiagnostic(error, '/reconcile', '/compact')}`;
  }
  if (error instanceof Error) return `Error: ${error.message}`;
  return 'Error: Command failed';
}

function pausedRunDetail(runId: string, reason: string): string {
  const { label, action } = pausePrompt(reason);
  return `[已暂停] ${label}。${action}。\nRun ${runId} (${reason})`;
}

function activeRestartMessage(targetMode?: string): string {
  const operation = targetMode === undefined ? '重启 Host' : '切换 Mode';
  return `当前有正在执行的任务，请等待完成或先 /cancel 后再${operation}`;
}

type PendingApprovalSnapshot = PendingApprovalView & { readonly expiresAt?: string | undefined };

function createApprovalQueue(
  root: string,
  prompt: (pending: PendingApprovalView, signal: AbortSignal) => Promise<'y' | 'n' | 'd' | null>,
  report: (text: string) => void,
  onPending?: (snapshot: readonly PendingApprovalSnapshot[]) => void,
) {
  let pending: readonly PendingApprovalView[] = [];
  let active: { approvalId: string; controller: AbortController } | undefined;
  let work: Promise<void> | undefined;
  let resolved = 0;
  let receivedSnapshot = false;
  const shown = new Set<string>();

  async function drain() {
    for (;;) {
      const approval = pending.find(({ approvalId }) => !shown.has(approvalId));
      if (!approval) return;
      const { approvalId, toolCallId, toolName } = approval;
      if (approval.operator) {
        shown.add(approvalId);
        if (!onPending) report(renderOperatorRequest(approvalId, approval.operator, approval.memberId));
        continue;
      }
      const controller = new AbortController();
      active = { approvalId, controller };
      shown.add(approvalId);
      try {
        const decision = await prompt(approval, controller.signal);
        if (controller.signal.aborted) continue;
        if (decision === null || decision === 'd') {
          report(`[Deferred] ${toolName}. Use /approve or /deny later.`);
          continue;
        }
        const approved = decision === 'y';
        await sendHostCommand(
          root,
          approvalCommand(
            { approvalId, toolCallId },
            { approved, reason: approved ? 'Approved in CLI' : 'Denied in CLI' },
          ),
        );
        resolved++;
        report(`  ${approved ? 'Approved' : 'Denied'} ${toolName}.`);
      } catch (error) {
        if (!controller.signal.aborted) report(formatCliError(error));
      } finally {
        active = undefined;
      }
    }
  }

  function update(snapshot: readonly PendingApprovalView[]) {
    pending = snapshot;
    if (active && !pending.some(({ approvalId }) => approvalId === active!.approvalId))
      active.controller.abort();
    if (!work && pending.some(({ approvalId }) => !shown.has(approvalId))) {
      work = drain().finally(() => {
        work = undefined;
        update(pending);
      });
    }
  }

  function observe(snapshot: readonly PendingApprovalSnapshot[]) {
    receivedSnapshot = true;
    onPending?.(snapshot);
    update(snapshot);
  }

  return {
    observe(snapshot: readonly PendingApprovalView[] | undefined) {
      if (snapshot) observe(snapshot);
    },
    async finishPause(runId: string, reason: string | undefined, signal: AbortSignal) {
      if (!receivedSnapshot && reason === 'approval') {
        const details = await sendHostCommand(root, { type: 'run.query', runId }, { signal });
        if (signal.aborted) return;
        observe(
          (details.tools ?? []).flatMap(({ call, memberId, approval }) => {
            if (approval?.status !== 'pending') return [];
            return [
              {
                toolCallId: call.id,
                toolName: call.toolName,
                approvalId: approval.request.approvalId,
                resources: approval.request.resources ?? [],
                reason: approval.request.reason ?? '',
                ...(approval.request.operator ? { operator: approval.request.operator } : {}),
                ...(memberId ? { memberId } : {}),
              },
            ];
          }),
        );
      }
      await work;
    },
    get resolved() {
      return resolved;
    },
    get onlyOperatorPending() {
      return pending.length > 0 && pending.every(({ operator }) => operator !== undefined);
    },
    async close() {
      update([]);
      await work;
    },
  };
}

function isSessionScopedEvent(type: string): boolean {
  return type.startsWith('model.') || type.startsWith('message.') || type.startsWith('tool.call.');
}

export function showTeamEvent(event: RenderProgressEvent, member: ReplState['member']): boolean {
  if (event.type.startsWith('tool.approval.')) return true;
  if (!member && event.type === 'turn.interrupted' && event.limit?.scope === 'worker') return true;
  if (event.type === 'run.team.message.sent')
    return member ? event.to === member.id || event.from === member.id : event.to === 'main';
  if (member) {
    if (event.agentSessionId) return event.agentSessionId === member.agentSessionId;
    if (event.memberId) return event.memberId === member.id;
    return !isSessionScopedEvent(event.type);
  }
  return !event.memberId || event.memberId === 'main' || event.memberId === 'planner';
}

function activeModeRef(state: ReplState, status?: HostStatusSnapshot): string | undefined {
  return state.sessionModeRef ?? status?.activeMode?.ref ?? state.activeMode?.ref ?? state.modeRef;
}

function hydrateDefaultsFromStatus(state: ReplState, status?: HostStatusSnapshot): void {
  const defaults = status?.runDefaults;
  if (!defaults) return;
  const mutated = state.userMutatedDefaults;
  if (!mutated?.has('permission') && defaults.permissionMode) {
    state.permissionMode = defaults.permissionMode;
  }
  if (
    !mutated?.has('effort') &&
    state.reasoningEffort === undefined &&
    defaults.reasoningEffort !== undefined
  ) {
    state.reasoningEffort = defaults.reasoningEffort;
  }
  if (
    !mutated?.has('workerEffort') &&
    state.workerReasoningEffort === undefined &&
    defaults.workerReasoningEffort !== undefined
  ) {
    state.workerReasoningEffort = defaults.workerReasoningEffort;
  }
}

function resolveProfileTelemetry(state: ReplState, status?: HostStatusSnapshot, running?: ModelDisplay) {
  const profiles = status?.profiles ?? [];
  const activeName =
    state.profile ??
    (state.taskProfile ? status?.taskProfiles?.[state.taskProfile] : undefined) ??
    status?.selectedProfile ??
    status?.defaultProfile;
  const active = profiles.find((item) => item.name === activeName);
  const profileName = active?.name ?? state.profile ?? 'no profile';
  const modelId = running?.modelId ?? active?.modelId ?? status?.modelId;
  const effort = running
    ? running.reasoningEffort
    : (state.reasoningEffort ??
      (state.profileDefaultReasoningEffort === undefined
        ? (active?.reasoningEffort ?? status?.reasoningEffort)
        : (state.profileDefaultReasoningEffort ?? (active?.reasoningModel ? 'auto' : undefined))));
  const availableReasoningEfforts = active?.reasoningEfforts ?? status?.reasoningEfforts;
  const contextWindow = active?.contextWindow ?? status?.contextWindow;
  const profileLabel = modelId ? [modelId, effort].filter(Boolean).join(' · ').toUpperCase() : '—';
  const credReady = Boolean(running || (active ? active.ready !== false : status?.modelId));
  let warning: string | undefined;
  if (status) {
    if (status.sandbox?.fallbackActive) {
      warning = `UNSAFE SANDBOX FALLBACK (${status.sandbox.backend} → host)`;
    } else if (!profiles.length && !status.modelId) {
      warning = '未配置 Provider · /provider';
    } else if (active && active.ready === false) {
      warning = `缺少 ${active.name} 凭据 · /provider`;
    }
  }
  return {
    profileLabel,
    profileName,
    modelId,
    reasoningEffort: effort,
    workerReasoningEffort: state.workerReasoningEffort,
    availableReasoningEfforts,
    contextWindow,
    credReady,
    workspaceTools: Boolean(status?.workspaceTools),
    warning,
  };
}

function eventEntryKind(event: RenderProgressEvent): OrbitalEntryKind {
  switch (event.type) {
    case 'run.search.started':
    case 'run.search.branch.created':
    case 'run.search.branch.evaluated':
    case 'run.search.converged':
      return 'planner';
    case 'run.team.planned':
    case 'run.team.message.sent':
      return 'team';
    case 'message.assistant.added':
      return event.memberId && event.memberId !== 'main' ? 'team' : 'assistant';
    case 'model.responded':
      return event.text?.trim() ? 'thinking' : 'system';
    case 'tool.call.requested':
    case 'tool.call.started':
      return 'tool';
    case 'tool.call.denied':
    case 'tool.call.rejected':
    case 'tool.call.failed':
      return 'error';
    case 'tool.call.settled': {
      const isCommand = event.toolName === 'run_process' || event.toolName === 'run_readonly_command';
      const nonZeroCommand =
        isCommand && Boolean(event.exitSignal || (event.exitCode !== undefined && event.exitCode !== 0));
      if (nonZeroCommand || event.toolStatus === 'success' || event.toolStatus === 'cancelled') return 'tool';
      return 'error';
    }
    case 'tool.call.outcome_unknown':
      return 'error';
    case 'tool.approval.requested':
    case 'tool.approval.resolved':
      return 'approval';
    case 'run.failed':
    case 'turn.failed':
    case 'step.failed':
    case 'model.failed':
      return 'error';
    default:
      return 'system';
  }
}

function initialReplState(options: ReplOptions): ReplState {
  return {
    workdir: options.workdir,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.taskProfile ? { taskProfile: options.taskProfile } : {}),
    ...(options.modeRef ? { modeRef: options.modeRef } : {}),
    skillRefs: [...(options.skillRefs ?? [])],
    permissionMode: 'default',
    runCursors: new Map<string, string>(),
  };
}

async function runPipedRepl(options: ReplOptions, hostOptions: HostLaunchOptions): Promise<void> {
  const state = initialReplState(options);
  const submissions = createReplSubmissions(state);
  const connection = createReplHostConnection(state, { ...hostOptions, detach: true });
  let initialHost: ManagedHost;
  try {
    initialHost = connection.accept(await connection.launch());
  } catch (error) {
    process.stderr.write(formatCliError(error) + '\n');
    process.exitCode = error instanceof CliError && error.code.startsWith('HOST_') ? 3 : 1;
    return;
  }

  hydrateDefaultsFromStatus(state, initialHost.status);

  async function printMemberHistory() {
    if (!state.member) return;
    const { parentSessionId, agentSessionId, id } = state.member;
    const page = await sendHostCommand(state.workdir, {
      type: 'session.history',
      sessionId: parentSessionId,
      agentSessionId,
      limit: MAX_SESSION_HISTORY_PAGE_SIZE,
    });
    writeLine('团队成员 ' + id);
    for (const { role, text } of page.messages) writeLine('[' + role + '] ' + text);
  }

  let initialSession: SessionSummary | undefined;
  if (state.sessionId) {
    try {
      const session = await sendHostCommand(state.workdir, {
        type: 'session.query',
        sessionId: state.sessionId,
      });
      state.member = session.member;
      applyReplSessionMode(state, session.modeRef);
      state.lastRunId = session.latestRun?.id;
      initialSession = session;
      await printMemberHistory();
    } catch (error) {
      writeLine(formatCliError(error));
    }
  }

  const buildBanner = () =>
    renderBanner({
      workdir: state.workdir,
      sessionId: state.sessionId,
      profile: state.profile,
      skillRefs: state.skillRefs,
      status: state.host?.status ?? initialHost.status,
      ownedHost: state.host?.owned ?? initialHost.owned,
    });

  writeOut(buildBanner());

  let inputClosed = false;
  let exitRequested = false;
  const runObserver = createReplRunObserver(state.workdir, state.runCursors, connection.recover);
  let sigintArmed = false;
  let sigintTimer: ReturnType<typeof setTimeout> | undefined;
  const lineQueue: string[] = [];
  let lineWaiter: ((line: string | null) => void) | undefined;

  const disarmSigint = () => {
    sigintArmed = false;
    if (sigintTimer) {
      clearTimeout(sigintTimer);
      sigintTimer = undefined;
    }
  };

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
    historySize: 200,
    completer: (line: string): [string[], string] => {
      if (!line.startsWith('/')) return [[], line];
      const matches = SLASH_COMMAND_NAMES.filter((name) => name.startsWith(line));
      return [matches.length ? matches : [...SLASH_COMMAND_NAMES], line];
    },
  });

  rl.on('line', (line) => {
    disarmSigint();
    if (lineWaiter) {
      const resolve = lineWaiter;
      lineWaiter = undefined;
      resolve(line);
    } else {
      lineQueue.push(line);
    }
  });

  rl.once('close', () => {
    disarmSigint();
    inputClosed = true;
    runObserver.close();
    if (lineWaiter) {
      const resolve = lineWaiter;
      lineWaiter = undefined;
      resolve(null);
    }
  });

  const onSigint = () => {
    if (runObserver.detach()) {
      disarmSigint();
      return;
    }
    if (sigintArmed) {
      disarmSigint();
      exitRequested = true;
      rl.close();
      return;
    }
    sigintArmed = true;
    writeLine('\n再按一次 Ctrl+C 退出（或输入 /exit）');
    sigintTimer = setTimeout(() => {
      sigintArmed = false;
      sigintTimer = undefined;
    }, 2000);
    sigintTimer.unref();
  };

  rl.on('SIGINT', onSigint);
  process.on('SIGINT', onSigint);

  async function promptLine(prompt: string, signal?: AbortSignal): Promise<string | null> {
    if (exitRequested || signal?.aborted) return null;
    if (!inputClosed) {
      rl.setPrompt(prompt);
      rl.prompt();
    }
    if (lineQueue.length > 0) return lineQueue.shift()!;
    if (inputClosed) return null;
    return new Promise<string | null>((resolve) => {
      const abort = () => {
        lineWaiter = undefined;
        resolve(null);
      };
      signal?.addEventListener('abort', abort, { once: true });
      lineWaiter = (line) => {
        signal?.removeEventListener('abort', abort);
        resolve(line);
      };
    });
  }

  async function ensureConnected(): Promise<ManagedHost> {
    if (state.host) {
      try {
        await connection.refreshStatus();
        if (state.host) return state.host;
      } catch (error) {
        if (!(error instanceof CliError) || error.code !== 'HOST_UNAVAILABLE') throw error;
        state.host = undefined;
      }
    }
    const launched = connection.accept(await connection.launch());
    hydrateDefaultsFromStatus(state, launched.status);
    return launched;
  }

  async function restartConnection(targetMode?: string): Promise<HostStatusSnapshot> {
    if (runObserver.active) {
      throw new Error(activeRestartMessage(targetMode));
    }
    return (await connection.restart(targetMode)).status;
  }

  let runNeedsFollow = false;
  async function followRun(runId: string, initialAfter = '0'): Promise<void> {
    state.lastRunId = runId;
    let startedAt: number | undefined;
    let endedAt: number | undefined;
    if (initialAfter !== '0') {
      const details = await sendHostCommand(state.workdir, { type: 'run.query', runId });
      if (details.startedAt) startedAt = Date.parse(details.startedAt);
    }

    const approvals = createApprovalQueue(
      state.workdir,
      async (pending, signal) => {
        writeLine(renderApprovalPrompt(pending));
        for (;;) {
          const answer = (await promptLine('  Choice [y/n/d]: ', signal))?.trim().toLowerCase();
          if (answer === undefined) return null;
          if (answer === 'y' || answer === 'yes') return 'y';
          if (answer === 'n' || answer === 'no') return 'n';
          if (answer === 'd' || answer === 'defer') return 'd';
          writeLine('  Please enter y, n, or d.');
        }
      },
      writeLine,
    );
    try {
      const result = await runObserver.follow({
        runId,
        after: initialAfter,
        approvals,
        onReconnect: writeLine,
        onPage(_page, events) {
          let reportedError = false;
          for (const event of events) {
            if (event.occurredAt) {
              if (event.type === 'run.started') startedAt = Date.parse(event.occurredAt);
              if (isTerminalRunEventType(event.type)) endedAt = Date.parse(event.occurredAt);
            }
            if (!showTeamEvent(event, state.member)) continue;
            if (event.error) reportedError = true;
            const rendered = renderProgressEvent(event);
            if (rendered) writeLine(rendered);
          }
          return reportedError;
        },
      });
      if (!result) return;
      runNeedsFollow = Boolean(result.detached || result.status === 'paused' || result.status === 'failed');

      if (result.detached) {
        writeLine(
          `[Detached] Run ${runId} (cursor=${result.cursor}). Use /attach ${runId} to resume watching.`,
        );
        return;
      }
      if (result.status === 'paused') {
        const { label, action } = pausePrompt(result.pauseReason ?? 'unknown');
        writeLine(`[已暂停] ${label}。${action}`);
        return;
      }

      if (startedAt !== undefined && endedAt !== undefined)
        writeLine('任务用时 ' + formatDuration(endedAt - startedAt));
      if (result.status === 'failed' && !result.reportedError) {
        const details = await sendHostCommand(state.workdir, {
          type: 'run.query',
          runId,
        });
        if (details.error) {
          writeLine(`Error: ${formatDiagnosticReference(details.error)}`);
        }
      }
    } catch (error) {
      if (!(error instanceof CliError) || !isHostConnectionError(error.code)) throw error;
      runNeedsFollow = true;
      writeLine('暂时无法连接工作区。输入 /attach 可重新查看当前任务。');
    } finally {
      await approvals.close();
    }
  }

  async function submitAndFollow(runOptions: SubmitRunOptions, retry = false): Promise<void> {
    if (state.member) throw new Error('请返回主会话提交任务（/team --member main）');
    if (!retry && submissions.unconfirmed) throw new Error(unconfirmedSubmissionMessage);
    await ensureConnected();
    const workspaceId = await ensureWorkspaceId(state);
    const sessionId = await ensureSessionId(state);

    const input =
      submissions.unconfirmed?.input ??
      replSubmission(state, runOptions, {
        workspaceId,
        sessionId,
      });

    const result = await submissions.submit(input, runOptions.text, retry);
    state.lastRunId = result.runId;
    state.hasRunHistory = true;
    state.runCursors.set(result.runId, '0');
    await followRun(result.runId, '0');
  }

  const promptReconciliation: NonNullable<ReplHooks['promptReconciliation']> = async ({
    title,
    subtitle,
    details,
    options,
  }) => {
    writeLine(title);
    if (subtitle) writeLine(subtitle);
    for (const line of details ?? []) writeLine(line);
    for (const [index, option] of options.entries()) writeLine(`${index + 1}. ${option.label}`);
    for (;;) {
      const answer = await promptLine('选择 [输入序号，回车返回]：');
      if (!answer?.trim()) return null;
      const selected = options[Number(answer.trim()) - 1];
      if (selected) return selected.id;
      writeLine('请输入列表中的序号。');
    }
  };

  const hooks: ReplHooks = {
    write: writeOut,
    writeLine,
    submitAndFollow,
    async retrySubmission() {
      const attempt = submissions.unconfirmed;
      if (!attempt) return false;
      await submitAndFollow({ text: attempt.text }, true);
      return true;
    },
    followRun,
    ensureConnected,
    refreshHostStatus: connection.refreshSnapshot,
    isRunActive: () => runObserver.active,
    promptReconciliation,
    isPausedOrCheckpointedRun: () => runNeedsFollow,
    pickSession: (sessions, page) =>
      promptReconciliation({
        title: '恢复会话',
        options: [
          ...sessions.map((session) => ({
            id: session.id,
            label: [session.title, session.firstUserMessage].filter(Boolean).join(' · ') || '未命名会话',
          })),
          ...(page?.canLoadMore ? [{ id: MORE_RESUME_SESSIONS, label: '加载更早的会话' }] : []),
        ],
      }),
    onRunCancelRequested: (runId) => {
      if (runId === state.lastRunId) runNeedsFollow = false;
    },
    switchMode: restartConnection,
    restartHost: restartConnection,
    renderBanner: buildBanner,
    async onSessionChanged(info) {
      runNeedsFollow = false;
      await printMemberHistory();
      const latest = info.latestRun;
      if (latest && !isTerminalRunStatus(latest.status))
        await followRun(latest.id, state.runCursors.get(latest.id) ?? '0');
    },
  };

  try {
    if (initialSession?.latestRun && !isTerminalRunStatus(initialSession.latestRun.status)) {
      await followRun(initialSession.latestRun.id).catch((error) => writeLine(formatCliError(error)));
    }
    for (;;) {
      const rawLine = await promptLine('saturn> ');
      if (rawLine === null || exitRequested) break;
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      try {
        const hasResumableWork =
          Boolean(submissions.unconfirmed) || Boolean(hooks.isPausedOrCheckpointedRun?.());
        if (trimmed.startsWith('/') || shouldRouteNaturalContinueToResume(trimmed, hasResumableWork)) {
          const action = await handleSlashCommand(
            trimmed.startsWith('/') ? trimmed : '/resume',
            state,
            hooks,
          );
          if (action === 'exit') break;
        } else {
          await submitAndFollow({ text: rawLine });
        }
      } catch (error) {
        writeLine(formatCliError(error));
      }
    }
  } finally {
    disarmSigint();
    rl.off('SIGINT', onSigint);
    process.off('SIGINT', onSigint);
    if (!inputClosed) rl.close();
    process.stdin.pause();
    if (state.sessionId) {
      process.stdout.write(
        `\n会话已保存，使用以下命令恢复会话：\n  ${formatResumeCommand(state.workdir, state.sessionId)}\n`,
      );
    }
  }
}

async function runTtyRepl(options: ReplOptions, hostOptions: HostLaunchOptions): Promise<void> {
  const state = initialReplState(options);
  const submissions = createReplSubmissions(state);
  const lease = terminalLease(state.workdir);
  const connection = createReplHostConnection(state, { ...hostOptions, detach: true }, (status) => {
    void lease.attach(status).catch(() => {
      /* A failed lease must not block the UI. */
    });
  });

  let sessionSummary: SessionSummary | undefined;
  let runningModel: ModelDisplay | undefined;
  let retainedContextTelemetry: AgentContextMetrics | undefined;
  let todos: TodoItem[] = [];
  let exiting = false;
  const exitController = new AbortController();
  let confirmExit!: () => void;
  const exitRequested = new Promise<void>((resolve) => {
    confirmExit = resolve;
  });
  const runObserver = createReplRunObserver(state.workdir, state.runCursors, connection.recover);
  let followingRun: string | undefined;
  let pendingRun: Promise<HostCommandResults['run.submit']> | undefined;
  let providerTransition: Promise<ProviderWizardResult> | undefined;
  let waitingForInput = false;
  let updateDialogOpen = false;
  let scheduledUpdate: SelfUpdatePlan | undefined;
  let readyUpdate: SelfUpdatePlan | undefined;
  let unfinishedRun: string | undefined;
  const runStarts = new Map<string, number>();
  let openingMember = false;
  let navigationSeq = 0;
  let navigationAbort: AbortController | undefined;
  let navigationPausesHistory = false;
  let lastHostConnectedAt = 0;
  const liveMemberSessions = new Map<string, string>();
  let liveParentSessionId: string | undefined;
  let liveParentSummary: SessionSummary | undefined;
  let liveStatus: string | undefined;
  let liveAgents: CliResult['liveAgents'];
  let interruptingRun: string | undefined;
  let detachingRun: string | undefined;
  let observedResumeState: { runId: string; state: 'paused' | 'checkpoint' | 'finished' } | undefined;

  const tui: OrbitalTui = createOrbitalTui({
    hints: SLASH_COMMAND_HINTS,
    initialModel: {
      workdir: state.workdir,
      hostPhase: 'connecting',
      ...resolveProfileTelemetry(state, undefined),
      permissionMode: state.permissionMode,
      workspaceTools: false,
      ...(state.modeRef ? { modeRef: state.modeRef } : {}),
      skillRefs: [...state.skillRefs],
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      runCount: 0,
      turnCount: 0,
      todos: [],
      inboxCount: 0,
      activeRun: false,
      satellites: [{ id: 'main', role: 'main', status: 'idle' }],
      showSidebar: false,
      compactView: true,
    },
  });
  tui.onExit(() => {
    exiting = true;
    exitController.abort();
    confirmExit();
  });

  const files = new FileCheckpoint();
  let queueSession: string | undefined;
  let queue: FollowUps | undefined;
  let drainQueue: FollowUps | undefined;
  let installedCommands: HostStatusSnapshot['pluginCommands'];
  const pluginCommands = () =>
    state.member || !state.host
      ? []
      : visiblePluginCommands(
          installedCommands ?? state.host?.status.pluginCommands,
          activeModeRef(state, state.host?.status),
        );
  let refreshCommands: (() => void) | undefined;
  const watchCommands = () =>
    observePluginCommands(state.workdir, hostOptions.config, exitController.signal, (items) => {
      installedCommands = items;
      tui.updateTelemetry({ pluginHints: pluginCommandHints(pluginCommands()) });
    });
  const findPluginCommand = (line: string) =>
    pluginCommands().find((c) => '/' + c.name === line.split(/\s/, 1)[0]?.toLowerCase());
  const syncTuiTelemetry = (phaseOverride?: HostPhase) => {
    if (tui.useFollowUps && state.host && queueSession !== state.sessionId) {
      queueSession = state.sessionId;
      queue = queueSession ? followUps(state.workdir, queueSession) : undefined;
      tui.useFollowUps(queue);
    }
    const status = state.host?.status;
    const hostPhase: HostPhase =
      phaseOverride ?? (state.host ? (state.host.owned ? 'ready' : 'attached') : 'connecting');
    const resolvedProfile = resolveProfileTelemetry(state, status, runningModel);
    tui.updateTelemetry({
      hostPhase,
      ...resolvedProfile,
      usage: retainedContextTelemetry,
      permissionMode: state.permissionMode,
      ...(activeModeRef(state, status) ? { modeRef: activeModeRef(state, status) } : { modeRef: undefined }),
      activeMode: state.activeMode ?? status?.activeMode,
      sandbox: status?.sandbox,
      skillRefs: [...state.skillRefs],
      ...(state.disabledSkills?.length ? { disabledSkills: [...state.disabledSkills] } : {}),
      ...(state.sessionId ? { sessionId: state.sessionId } : { sessionId: undefined }),
      teamMember: state.member?.id,
      runCount: sessionSummary?.runCount ?? 0,
      turnCount: sessionSummary?.turnCount ?? 0,
      stepCount: sessionSummary?.stepCount,
      mainTurn: sessionSummary?.mainTurn,
      latestRunStatus: sessionSummary?.latestRun?.status,
      todos: [...todos],
      availableProfiles: status?.profiles,
      availableModes: status?.availableModes,
      pluginHints: pluginCommandHints(pluginCommands()),
      availableSkills: status?.skills,
      discoveredSkills: status?.discoveredSkills,
      mcpServers: status?.mcpServers,
      availableTeamPresets: status?.teamPresets,
      boardUrl: formatBoardUrlForSession(status?.boardUrl, state.member?.parentSessionId ?? state.sessionId),
      configSource: status?.configSource,
    });
  };

  let sessionToken = new AbortController();
  let operatorRequestRunId: string | undefined;
  let operatorRequests: readonly PendingApprovalSnapshot[] = [];
  let operatorRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const answeredOperatorRequests = new Set<string>();
  const activeOperatorResponses = new Map<Promise<unknown>, string>();
  let activeReconciliation: { runId: string; result: Promise<boolean> } | undefined;
  let reconciliationsResolved = 0;

  function scheduleOperatorRefresh() {
    clearTimeout(operatorRefreshTimer);
    const runId = operatorRequestRunId;
    if (exiting || followingRun || !runId || !operatorRequests.length) return;
    operatorRefreshTimer = setTimeout(() => void refreshOperatorRequests(runId), 1000);
    operatorRefreshTimer.unref();
  }

  function updateOperatorRequests(runId: string | undefined, pending: readonly PendingApprovalSnapshot[]) {
    if (runId !== operatorRequestRunId) answeredOperatorRequests.clear();
    operatorRequestRunId = runId;
    const next = pending.filter(
      ({ approvalId, operator, expiresAt }) =>
        operator &&
        !answeredOperatorRequests.has(approvalId) &&
        !(expiresAt && Date.parse(expiresAt) <= Date.now()),
    );
    if (
      next.length !== operatorRequests.length ||
      next.some(({ approvalId }, index) => approvalId !== operatorRequests[index]?.approvalId)
    ) {
      tui.updateTelemetry({
        operatorRequests: next.map(({ approvalId, operator, memberId }) => ({
          kind: 'approval',
          text: renderOperatorRequest(approvalId, operator!, memberId),
        })),
      });
    }
    operatorRequests = next;
    scheduleOperatorRefresh();
  }

  async function refreshOperatorRequests(runId: string) {
    const signal = sessionToken.signal;
    const current = () => !exiting && !signal.aborted && !followingRun && operatorRequestRunId === runId;
    try {
      if (!current()) return;
      const page = await sendHostCommand(
        state.workdir,
        { type: 'run.progress', runId, after: state.runCursors.get(runId) ?? '0', limit: 1 },
        { signal },
      );
      if (!current()) return;
      if (!page.pendingApprovals) {
        updateOperatorRequests(runId, operatorRequests);
        return;
      }
      updateOperatorRequests(runId, page.pendingApprovals);
      const onlyOperator =
        operatorRequests.length > 0 && page.pendingApprovals.every(({ operator }) => operator);
      tui.updateTelemetry({
        pauseReason: page.status === 'paused' ? (onlyOperator ? 'operator' : page.pauseReason) : undefined,
      });
      return onlyOperator;
    } catch {
      if (current()) updateOperatorRequests(runId, operatorRequests);
    }
  }

  let viewGeneration = 0;
  let restoredSessionId: string | undefined;
  let restoringSummary: ReturnType<typeof refreshSummary> | undefined;
  interface ViewHistory {
    readonly loader: ReturnType<typeof createSessionHistoryLoader>;
    firstLoad?: Promise<void>;
  }
  const viewHistory = new Map<string, ViewHistory>();
  const viewedMembers = new Map<string, { member: ReplState['member']; runId?: string | undefined }>();
  let history: ViewHistory | undefined;
  let timelineRoot: string | undefined;
  const currentViewKey = () => state.member?.agentSessionId ?? 'main';

  function selectTimeline(targetId: string, runId = state.lastRunId) {
    const root = state.member?.parentSessionId ?? targetId;
    if (timelineRoot && timelineRoot !== root) {
      updateOperatorRequests(undefined, []);
      for (const { loader } of viewHistory.values()) loader.close();
      viewHistory.clear();
      viewedMembers.clear();
      tui.resetTimelines();
    }
    timelineRoot = root;
    const key = currentViewKey();
    viewedMembers.set(key, { member: state.member, runId });
    tui.selectTimeline(key);
    const nextHistory = viewHistory.get(key);
    if (history !== nextHistory) history?.loader.pause();
    history = nextHistory;
    if (!navigationPausesHistory) history?.loader.resume();
  }
  let lastSummaryRefresh = 0;
  let progressSummary: AbortSignal | undefined;
  let lastHostStatusRefresh = 0;
  let hostStatusRefreshInFlight: ReturnType<typeof connection.refreshStatus> | undefined;
  let hostStatusRefreshQueued = false;

  async function refreshHostStatus(signal: AbortSignal, force = false) {
    if (exiting || !state.host) return;
    if (hostStatusRefreshInFlight && !force) {
      hostStatusRefreshQueued = true;
      return;
    }
    if (force) hostStatusRefreshQueued = false;
    const request = connection.refreshStatus({ signal, merge: true });
    hostStatusRefreshInFlight = request;
    lastHostStatusRefresh = Date.now();
    try {
      const refreshed = await request;
      if (exiting || signal.aborted || !refreshed || state.host !== refreshed.current) return;
      lastHostConnectedAt = Date.now();
      const { sandbox: prevSandbox, boardUrl: prevBoardUrl } = refreshed.previous.status;
      const nextStatus = refreshed.current.status;
      const nextSandbox = nextStatus.sandbox;
      const sandboxChanged =
        prevSandbox?.backend !== nextSandbox?.backend ||
        prevSandbox?.state !== nextSandbox?.state ||
        prevSandbox?.activeContainers !== nextSandbox?.activeContainers ||
        prevSandbox?.fallbackActive !== nextSandbox?.fallbackActive ||
        prevSandbox?.image !== nextSandbox?.image ||
        prevSandbox?.reason !== nextSandbox?.reason;
      const boardUrlChanged = prevBoardUrl !== nextStatus.boardUrl;
      if (
        sandboxChanged ||
        boardUrlChanged ||
        refreshed.previous.status.providerReload?.generation !== nextStatus.providerReload?.generation
      )
        syncTuiTelemetry();
    } catch {
      // A later poll can recover sandbox telemetry after a transient disconnect.
    } finally {
      if (hostStatusRefreshInFlight === request) {
        hostStatusRefreshInFlight = undefined;
        if (hostStatusRefreshQueued && !exiting && !signal.aborted) {
          hostStatusRefreshQueued = false;
          void refreshHostStatus(signal);
        }
      }
    }
  }

  function applySummary(info: SessionSummary, targetId: string, initial = false) {
    if (exiting || state.sessionId !== targetId) return;
    if (
      sessionSummary?.id === targetId &&
      sessionSummary.cursor &&
      (!info.cursor || BigInt(info.cursor) < BigInt(sessionSummary.cursor))
    )
      return;
    if (info.member) state.member = info.member;
    applyReplSessionMode(state, info.modeRef);
    selectTimeline(targetId, info.latestRun?.id);
    if ((info.runCount ?? 0) > 0 || info.latestRun?.id) state.hasRunHistory = true;
    sessionSummary = { ...info, id: targetId };
    todos = [...(info.todos ?? [])];
    if (initial) {
      state.lastRunId ??= info.latestRun?.id;
      tui.updateTelemetry({ pauseReason: info.latestRun?.pauseReason });
    }
    syncTuiTelemetry();
  }

  async function refreshSummary(initial = false) {
    if (!state.sessionId) return;
    const targetId = state.sessionId;
    const signal = sessionToken.signal;
    lastSummaryRefresh = Date.now();
    try {
      const session = await sendHostCommand(
        state.workdir,
        {
          type: 'session.query',
          sessionId: targetId,
        },
        { signal },
      );
      if (session && !signal.aborted) applySummary(session, targetId, initial);
      return session;
    } catch {
      // A later refresh can recover telemetry after a transient disconnect.
    }
  }

  function formatHistoryEntry(
    message: SessionHistoryMessage,
    memberId?: string,
    fullText?: string,
  ): OrbitalEntry {
    if (message.role === 'tool') {
      const toolOutput = fullText ?? message.toolOutput;
      const detail = [
        `[Tool${memberId ? `:${memberId}` : ''}] ${message.toolName ?? 'tool'} ${message.toolStatus ?? ''} (${message.toolCallId ?? ''})`,
        message.toolArguments ? `Args: ${message.toolArguments}` : '',
        message.error ? `${message.error.code} ${message.error.message ?? ''}` : '',
        toolOutput ?? message.text,
      ]
        .filter(Boolean)
        .join('\n');
      const unified = renderUnifiedToolBlock({
        toolName: message.toolName,
        toolArguments: message.toolArguments,
        toolData: message.toolData,
        toolOutput,
        toolStatus: message.toolStatus,
        error: message.error,
        detail,
      });
      if (unified) {
        return { kind: unified.block ?? 'tool', ...unified };
      }
      if (message.toolName && message.toolStatus === 'success') {
        const event: RenderProgressEvent = {
          type: 'tool.call.settled',
          position: message.position,
          ...(memberId ? { memberId } : {}),
          ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
          toolName: message.toolName,
          toolStatus: message.toolStatus,
        };
        const entry = renderConversationEvent(event);
        if (entry) return { kind: eventEntryKind(event), ...entry, detail };
      }
      return {
        kind: 'tool',
        text: fullText ?? message.text,
        activity: 'tool_other',
        detail: detail || (fullText ?? message.text),
      };
    }
    const content = fullText ?? message.text;
    if (message.role === 'user') return { kind: 'user', text: renderUserText(content, message.steering) };
    return {
      kind: message.role,
      text: message.role === 'assistant' ? renderAssistantText(content) : content,
    };
  }

  function bindHistory(targetId: string) {
    selectTimeline(targetId);
    if (history) return history;
    const { member } = state;
    const sessionId = member?.parentSessionId ?? targetId;
    const agentSessionId = member?.agentSessionId;
    const route = agentSessionId === undefined ? { sessionId } : { sessionId, agentSessionId };
    const agent = member && liveAgents?.[member.id];
    if (agent?.agentSessionId && agent.agentSessionId === agentSessionId) {
      if (agent.reasoningSummary && (agent.phase === 'thinking' || agent.phase === 'streaming')) {
        tui.showHistoryPreview([
          { kind: 'thinking', text: agent.reasoningSummary, streaming: agent.phase === 'thinking' },
        ]);
      } else if (agent.phase === 'tool' && agent.currentTool) {
        tui.showHistoryPreview([{ kind: 'tool', text: agent.currentTool }]);
      }
    }
    const loader = createSessionHistoryLoader(
      state.workdir,
      route,
      {
        onPage: (messages) =>
          tui.prependHistory(
            messages.map((message) => ({
              ...formatHistoryEntry(message, member?.id),
              key: historyEntryKey(message),
            })),
          ),
        onMessage: (message, text) =>
          tui.setEntry(formatHistoryEntry(message, member?.id, text), historyEntryKey(message)),
        onError: (error) => {
          delete selectedHistory.firstLoad;
          tui.showHistoryPreview([]);
          tui.appendEntry('error', `历史加载失败 · ${formatCliError(error)}`);
        },
      },
      navigationPausesHistory ? 8 : MAX_SESSION_HISTORY_PAGE_SIZE,
    );
    if (navigationPausesHistory) loader.pause();
    const selectedHistory: ViewHistory = { loader };
    history = selectedHistory;
    viewHistory.set(currentViewKey(), history);
    return history;
  }

  function restoreSession() {
    const targetId = state.sessionId;
    if (!targetId || restoredSessionId === targetId) return;
    restoredSessionId = targetId;
    const signal = sessionToken.signal;
    restoringSummary =
      sessionSummary?.id === targetId ? Promise.resolve(sessionSummary) : refreshSummary(true);
    void (async () => {
      const info = await restoringSummary;
      if (signal.aborted || exiting || state.sessionId !== targetId) return;
      const hadFollowingRun = Boolean(followingRun);
      let operatorOnly = false;
      if (
        !hadFollowingRun &&
        !state.member &&
        info?.latestRun?.status === 'paused' &&
        info.latestRun.pauseReason === 'approval'
      ) {
        const runId = info.latestRun.id;
        if (operatorRequestRunId !== runId) updateOperatorRequests(runId, []);
        operatorOnly = (await refreshOperatorRequests(runId)) === true;
      }
      if (signal.aborted || exiting || state.sessionId !== targetId) return;
      const selectedHistory = bindHistory(targetId);
      selectedHistory.firstLoad ??= selectedHistory.loader.load();
      await selectedHistory.firstLoad;
      if (signal.aborted || exiting) return;
      // A live route can restore a view before the Host answers. Refresh its
      // snapshot independently, including a cached parent with an older cursor.
      if (hadFollowingRun && info && (!info.member || !info.cursor)) void refreshSummary();
      if (hadFollowingRun || followingRun || openingMember) return;
      if (operatorOnly) return;
      const followStatuses = ['created', 'running', 'paused', 'cancelling'];
      if (!info?.latestRun || !followStatuses.includes(info.latestRun.status)) return;
      openingMember = true;
      try {
        await followRun(info.latestRun.id);
      } catch (error) {
        if (!exiting) tui.appendEntry('error', formatCliError(error));
      } finally {
        openingMember = false;
      }
    })();
  }

  tui.enter();
  const stopUpdateNotice = watchUpdateNotice((updateNotice) => tui.updateTelemetry({ updateNotice }));
  let gatewayPresence = '';
  const refreshGatewayPresence = async () => {
    const presence = await readGatewayPresence(state.workdir);
    const summary = presence ? JSON.stringify([presence.address, presence.members]) : '';
    if (exiting || summary === gatewayPresence) return;
    gatewayPresence = summary;
    tui.updateTelemetry({
      collaboration: presence
        ? { kind: 'host', address: presence.address, members: presence.members }
        : undefined,
    });
  };
  const gatewayTimer = setInterval(() => {
    void refreshGatewayPresence();
    if (state.host?.status.boardPending || state.host?.status.providerReload)
      void refreshHostStatus(sessionToken.signal);
  }, 4_000);
  gatewayTimer.unref();
  void refreshGatewayPresence();
  tui.onOlderHistory(() => void history?.loader.load());
  tui.onDetach(() => {
    const runId = followingRun;
    if (!runId || !runObserver.active || detachingRun === runId) return;
    detachingRun = runId;
    tui.updateTelemetry({ detaching: true });
    tui.renderNow();
    runObserver.detach();
  });
  let withdrawStartupDraft: (() => void) | undefined;
  tui.onInterrupt?.(() => {
    if (withdrawStartupDraft) {
      withdrawStartupDraft();
      return;
    }
    const runId = followingRun;
    if (!runId || interruptingRun === runId) return;
    interruptingRun = runId;
    tui.updateTelemetry({ statusHint: '正在中断当前运行...' });
    void sendHostCommand(state.workdir, {
      type: 'run.cancel',
      runId,
      reason: 'Interrupted from CLI (Esc)',
    }).catch((error) => {
      if (interruptingRun === runId) interruptingRun = undefined;
      if (!exiting) tui.appendEntry('error', formatCliError(error));
    });
  });

  function showConnectedHost(host: ManagedHost): ManagedHost {
    lastHostConnectedAt = Date.now();
    syncTuiTelemetry(host.owned ? 'ready' : 'attached');
    restoreSession();
    return host;
  }

  function adoptLaunchedHost(host: ManagedHost): ManagedHost {
    connection.accept(host);
    refreshCommands ??= watchCommands();
    // A long-lived Host may predate a Mode installation or removal.
    if (!host.owned) refreshCommands();
    hydrateDefaultsFromStatus(state, host.status);
    return showConnectedHost(host);
  }

  let previewTarget = state.member ? undefined : state.sessionId;
  let excerpts: import('@saturn-universe/storage').StartupPreview[] = [];
  let previewVisible = false;
  let pendingSelection: string | undefined;
  function previewSession(id: string) {
    if (exiting || state.host || state.member) return;
    if (id !== state.sessionId && !pendingSelection && hostBootPromise) {
      pendingSelection = id;
      tui.updateTelemetry({ startupSelection: id });
    }
    previewTarget = id;
    const page = excerpts.find((s) => s.sessionId === id);
    if (!page) {
      if (previewVisible) tui.showHistoryPreview([]);
      previewVisible = false;
      return;
    }
    const entries: OrbitalEntry[] = page.messages.map((m) =>
      m.role === 'user'
        ? { kind: 'user', text: renderUserText(m.text, m.steering) }
        : { kind: 'assistant', text: renderAssistantText(m.text) },
    );
    tui.showHistoryPreview([{ kind: 'system', text: '归档对话节选 · 正在后台恢复完整历史' }, ...entries]);
    previewVisible = true;
  }
  function finishPreview() {
    if (!exiting && previewVisible) tui.showHistoryPreview([]);
    if (!exiting && excerpts.length) tui.updateTelemetry({ archivePreviewReady: false });
    excerpts = [];
    previewVisible = false;
  }
  let hostBootPromise: Promise<ManagedHost | undefined> | undefined = connection
    .launch(exitController.signal, (pages) => {
      if (exiting || state.host) return;
      excerpts = pages;
      tui.updateTelemetry({ archivePreviewReady: true });
      if (previewTarget) previewSession(previewTarget);
    })
    .then(
      (host) => {
        hostBootPromise = undefined;
        finishPreview();
        return exiting ? host : adoptLaunchedHost(host);
      },
      (error) => {
        hostBootPromise = undefined;
        finishPreview();
        if (exiting) return undefined;
        const message = formatCliError(error);
        tui.updateTelemetry({ hostPhase: 'error', hostError: message, warning: message });
        tui.appendEntry('error', message);
        return undefined;
      },
    );

  async function ensureConnected(): Promise<ManagedHost> {
    const signal = exitController.signal;
    signal.throwIfAborted();
    const booted = hostBootPromise && (await hostBootPromise);
    signal.throwIfAborted();
    if (booted) return booted;
    if (state.host) {
      if (followingRun || Date.now() - lastHostConnectedAt < 2000) return state.host;
      try {
        const refreshed = await connection.refreshStatus({ signal });
        signal.throwIfAborted();
        if (refreshed && state.host === refreshed.current) return showConnectedHost(refreshed.current);
        if (state.host) return state.host;
      } catch (error) {
        if (!(error instanceof CliError) || error.code !== 'HOST_UNAVAILABLE') throw error;
        state.host = undefined;
      }
    }
    tui.updateTelemetry({ hostPhase: 'connecting' });
    const launched = await connection.launch(signal);
    signal.throwIfAborted();
    return adoptLaunchedHost(launched);
  }

  async function restartConnection(targetMode?: string): Promise<HostStatusSnapshot> {
    await waitForProviderTransition();
    if (followingRun) {
      throw new Error(activeRestartMessage(targetMode));
    }
    return replaceConnection(
      () => connection.restart(targetMode),
      targetMode === undefined ? '正在重新加载 Host 与 MCP 配置...' : `正在切换至模式 ${targetMode}...`,
    );
  }

  async function replaceConnection(
    restart: () => Promise<ManagedHost>,
    statusHint: string,
    keepLastHost = false,
  ): Promise<HostStatusSnapshot> {
    if (hostBootPromise) await hostBootPromise;
    tui.updateTelemetry({
      hostPhase: 'connecting',
      hostError: undefined,
      statusHint,
    });
    hostStatusRefreshInFlight = undefined;
    hostStatusRefreshQueued = false;
    try {
      const nextHost = await restart();
      lastHostConnectedAt = Date.now();
      tui.updateTelemetry({ statusHint: undefined });
      syncTuiTelemetry();
      return nextHost.status;
    } catch (error) {
      if (error instanceof CliError && error.code === 'HOST_ACTIVE_RUNS') {
        tui.updateTelemetry({ statusHint: undefined });
        syncTuiTelemetry();
        throw error;
      }
      if (!keepLastHost) state.host = undefined;
      lastHostConnectedAt = 0;
      tui.updateTelemetry({
        hostPhase: 'error',
        statusHint: undefined,
        hostError: formatCliError(error),
      });
      throw error;
    }
  }

  function queueProviderTransition(
    operation: () => Promise<ProviderWizardResult>,
    onFailure?: (error: unknown) => ProviderWizardResult,
  ) {
    const start = () => withProjectProviderTransitionLock(state.workdir, operation);
    const transition = (providerTransition ? providerTransition.then(start) : start()).catch(
      (error: unknown) => onFailure?.(error) ?? { saved: false, saveError: formatCliError(error) },
    );
    providerTransition = transition;
    const clear = () => {
      if (providerTransition === transition) providerTransition = undefined;
    };
    void transition.then(clear, clear);
    return transition;
  }

  async function waitForProviderTransition(): Promise<void> {
    await providerTransition;
    exitController.signal.throwIfAborted();
  }

  async function followRun(
    runId: string,
    initialAfter = '0',
    initialInputKey?: string,
    submittedSessionId?: string,
  ): Promise<void> {
    if (exiting) return;
    if (followingRun) throw new Error('当前正在跟随一个任务');
    state.lastRunId = runId;
    followingRun = runId;
    const runQueue = queue;
    files.start();
    reconciliationsResolved = 0;
    if (operatorRequestRunId !== runId) updateOperatorRequests(runId, []);
    else scheduleOperatorRefresh();
    if (!viewedMembers.has('main')) viewedMembers.set('main', { member: undefined });
    viewedMembers.set(currentViewKey(), { member: state.member, runId });
    liveParentSessionId =
      submittedSessionId ??
      (sessionSummary?.latestRun?.id === runId
        ? (state.member?.parentSessionId ?? state.sessionId)
        : undefined);
    let pendingInputKey = initialInputKey;
    let terminalAt: number | undefined;
    const satellites: OrbitalSatellite[] = [{ id: 'main', role: 'main', status: 'running' }];
    const pendingReconciliation = new Set<string>();
    const pendingSubspawns = new Set<string>();
    let inboxCount = 0;
    let searchActive = false;
    let searchRollouts = 0;
    let searchMaxRollouts = 0;
    let activeViewKey = currentViewKey();
    let activeDraft: { requestId: string; revision: number } | undefined;
    const liveThinking = new Map<string, { requestId: string; text: string; streaming: boolean }>();
    let renderedViewGeneration = viewGeneration;
    let pauseReason: string | undefined;
    let detached = false;
    let terminalStatus: TerminalRunStatus | undefined;
    let reconnecting = false;
    let returning = initialAfter !== '0';
    let resumableCheckpoint =
      observedResumeState?.runId === runId && observedResumeState.state === 'checkpoint';
    const toolEntries = new Map<string, OrbitalEntry>();
    const timelineFor = (key: string): OrbitalTimeline =>
      key === currentViewKey() ? tui : tui.timelineFor(key);
    const approvals = createApprovalQueue(
      state.workdir,
      (pending, signal) => tui.promptApproval(pending, signal),
      (text) => {
        if (!exiting && !detached) tui.appendEntry('approval', text);
      },
      (pending) => updateOperatorRequests(runId, pending),
    );
    const modelRead = new AbortController();
    const readSignal = AbortSignal.any([modelRead.signal, exitController.signal]);
    void sendHostCommand(state.workdir, { type: 'run.model', runId }, { signal: readSignal })
      .then((model) => {
        if (!exiting && !modelRead.signal.aborted && model?.modelId) {
          runningModel = model;
          syncTuiTelemetry();
        }
      })
      .catch(() => {});
    void refreshSummary();
    void refreshHostStatus(readSignal);
    const sandboxTimer =
      state.host?.status.sandbox && state.host.status.sandbox.backend !== 'host'
        ? setInterval(() => {
            if (Date.now() - lastHostStatusRefresh >= 2000) void refreshHostStatus(readSignal);
          }, 2000)
        : undefined;
    sandboxTimer?.unref();
    function clearDraft() {
      if (activeDraft) timelineFor('main').removeEntry(`assistant:${activeDraft.requestId}`);
      activeDraft = undefined;
    }

    function finalizeThinking(key: string, requestId?: string) {
      const thinking = liveThinking.get(key);
      if (!thinking?.streaming || (requestId && thinking.requestId !== requestId)) return;
      liveThinking.set(key, { ...thinking, streaming: false });
      timelineFor(key).setEntry(
        { kind: 'thinking', text: thinking.text, streaming: false },
        `thinking:${thinking.requestId}`,
        `assistant:${thinking.requestId}`,
      );
    }

    function renderProgressForView(
      viewKey: string,
      memberView: ReplState['member'],
      event: RenderProgressEvent,
    ) {
      const timeline = timelineFor(viewKey);
      if (event.type === 'message.assistant.added' || event.type === 'tool.call.requested') {
        finalizeThinking(viewKey, event.type === 'message.assistant.added' ? event.requestId : undefined);
      }
      if (event.requestId && (event.type === 'model.responded' || event.type === 'model.failed')) {
        const summary = event.type === 'model.responded' ? event.text : event.reasoningSummary;
        if (summary?.trim()) {
          timeline.setEntry(
            { kind: 'thinking', text: summary, streaming: false },
            `thinking:${event.requestId}`,
            `assistant:${event.requestId}`,
          );
        } else if (event.error?.code === 'steered') {
          timeline.removeEntry(`thinking:${event.requestId}`);
        } else {
          finalizeThinking(viewKey, event.requestId);
        }
        if (liveThinking.get(viewKey)?.requestId === event.requestId) liveThinking.delete(viewKey);
        if (event.type === 'model.responded' && summary?.trim()) return;
      }
      if (event.type === 'message.user.added') {
        if (event.steering && event.text && !memberView) tui.steeringConsumed?.(event.text);
        if (!event.messageId) return;
        const key = messageEntryKey(event.messageId);
        if (memberView || event.steering) {
          if (event.text)
            timeline.setEntry({ kind: 'user', text: renderUserText(event.text, event.steering) }, key);
        } else if (pendingInputKey && (!event.memberId || event.memberId === 'main')) {
          timeline.rekeyEntry(pendingInputKey, key);
          pendingInputKey = undefined;
        }
        return;
      }
      const isMemberReply = memberView && event.type === 'message.assistant.added';
      const entry: ConversationEntry | undefined = isMemberReply
        ? event.text
          ? { text: renderAssistantText(event.text) }
          : undefined
        : renderConversationEvent(event);
      const messageKey = event.messageId
        ? messageEntryKey(event.messageId)
        : event.type === 'message.assistant.added' && event.requestId
          ? `assistant:${event.requestId}`
          : undefined;
      if (!memberView && activeDraft && event.requestId === activeDraft.requestId) {
        if (event.type === 'model.failed' || (messageKey && (!entry || event.messageId))) clearDraft();
        else if (messageKey) activeDraft = undefined;
      }
      if (entry) {
        const next = {
          kind: entry.block ?? (isMemberReply ? ('assistant' as const) : eventEntryKind(event)),
          ...entry,
        };
        if (event.toolCallId && event.type.startsWith('tool.call.')) {
          const groupedKey = viewKey + ':' + event.toolCallId;
          const grouped = groupToolEntry(event, toolEntries.get(groupedKey), next);
          if (event.type === 'tool.call.settled') toolEntries.delete(groupedKey);
          else toolEntries.set(groupedKey, grouped);
          timeline.setEntry(grouped, `tool:${runId}:${event.toolCallId}`);
        } else {
          timeline.setEntry(next, messageKey ?? `event:${runId}:${event.position}`);
        }
      }
    }

    const upsertSatellite = (next: OrbitalSatellite) => {
      const idx = satellites.findIndex((s) => s.id === next.id);
      if (idx >= 0) {
        const prev = satellites[idx]!;
        satellites[idx] = {
          ...prev,
          ...next,
          ...(next.task === undefined && prev.task !== undefined ? { task: prev.task } : {}),
        };
      } else {
        satellites.push(next);
      }
    };

    const thinkingStartedAt = Date.now();
    let completionGuardReason: string | undefined;
    let currentThinking: ThinkingPhase | undefined = {
      label: 'Saturn Orbiting',
      startedAt: thinkingStartedAt,
      tone: 'thinking',
    };
    const countRunningWorkers = () =>
      satellites.filter(
        (s) =>
          s.role === 'worker' &&
          [
            'running',
            'running:ro',
            'queued',
            'waiting',
            'waiting_approval',
            'delegating',
            'waiting_children',
          ].includes(s.status),
      ).length;
    const formatTeamOrbitLabel = (count: number) =>
      count === 1 ? 'Coordinator Idle · 1 Worker Active' : `Coordinator Idle · ${count} Workers Active`;

    tui.updateTelemetry({
      activeRun: true,
      pauseReason: undefined,
      reconciliationPending: false,
      completionGuardReason: undefined,
      thinking: currentThinking,
      runStartedAt: runStarts.get(runId),
      satellites: [...satellites],
      inboxCount,
    });

    try {
      if (initialAfter !== '0') {
        // The plan and earlier turns may precede the cursor when the user reattaches.
        const options = { signal: readSignal, timeoutMs: 1000 };
        const [team, details] = await Promise.all([
          sendHostCommand(state.workdir, { type: 'team.query', runId }, options).catch(() => undefined),
          sendHostCommand(state.workdir, { type: 'run.query', runId }, options).catch(() => undefined),
        ]);
        for (const tool of details?.tools ?? []) {
          if (tool.status === 'outcome_unknown') pendingReconciliation.add(tool.call.id);
        }
        if (details?.startedAt && !runStarts.has(runId)) {
          runStarts.set(runId, Date.parse(details.startedAt));
        }
        if (team?.members?.length) {
          const parentIds = new Set(team.members.map(({ parent }) => parent));
          const tasks = new Map(team.tasks.map(({ memberId, task }) => [memberId, task]));
          for (const member of team.members) {
            if (member.id === 'main') continue;
            const status =
              member.status === 'waiting' && (member.childWait || parentIds.has(member.id))
                ? 'waiting_children'
                : member.status;
            upsertSatellite({
              id: member.id,
              role: 'worker',
              status: status === 'stopped' ? 'cancelled' : status,
              task: tasks.get(member.id),
              parentMemberId: member.parent ?? undefined,
            });
          }
        }
        tui.updateTelemetry({
          satellites: [...satellites],
          runStartedAt: runStarts.get(runId),
          reconciliationPending: pendingReconciliation.size > 0,
        });
      }
      const result = await runObserver.follow({
        runId,
        after: initialAfter,
        interactiveProgress: true,
        approvals: {
          observe: approvals.observe,
          get resolved() {
            return approvals.resolved + answeredOperatorRequests.size + reconciliationsResolved;
          },
          async finishPause(id, reason, signal) {
            await approvals.finishPause(id, reason, signal);
            await Promise.all(
              [...activeOperatorResponses].flatMap(([response, run]) => (run === id ? [response] : [])),
            );
            if (activeReconciliation?.runId === id) {
              await activeReconciliation.result.catch(() => false);
            }
          },
        },
        onReconnect() {
          if (!reconnecting) tui.updateTelemetry({ reconnecting: true });
          reconnecting = true;
        },
        onPage(page, newEvents) {
          if (reconnecting || returning) {
            tui.updateTelemetry({ reconnecting: false });
            const pending = page.pendingApprovals?.length ?? 0;
            tui.setEntry(
              {
                kind: 'system',
                text:
                  (reconnecting ? '连接已恢复' : '已重新接入') +
                  ' · ' +
                  newEvents.length +
                  ' 条新事件' +
                  (pending ? ' · ' + pending + ' 项待审批' : ''),
              },
              'reconnect:' + runId,
            );
            reconnecting = false;
            returning = false;
          }
          const viewKey = currentViewKey();
          const viewChanged = renderedViewGeneration !== viewGeneration || activeViewKey !== viewKey;
          if (viewChanged) {
            renderedViewGeneration = viewGeneration;
            activeViewKey = viewKey;
            currentThinking = {
              label: 'Saturn Orbiting',
              startedAt: Date.now(),
              tone: 'thinking',
            };
          }
          const events = page.events ?? [];
          const runViews = [...viewedMembers].filter(
            ([key, view]) => !view.member || view.runId === runId || key === viewKey,
          );
          const workerBySession = new Map<string, string>();
          for (const [key, { member }] of runViews) {
            if (member) workerBySession.set(key, member.id);
          }
          for (const [memberId, agent] of Object.entries(page.liveAgents ?? {})) {
            if (memberId !== 'main' && memberId !== 'planner' && agent.agentSessionId)
              workerBySession.set(agent.agentSessionId, memberId);
          }
          let telemetryDirty = viewChanged;
          let reportedError = false;

          for (const event of newEvents) {
            if (event.toolCallId) {
              if (
                event.type === 'tool.call.outcome_unknown' &&
                !pendingReconciliation.has(event.toolCallId)
              ) {
                pendingReconciliation.add(event.toolCallId);
                telemetryDirty = true;
              } else if (event.type === 'tool.call.reconciled' || event.type === 'tool.call.settled') {
                telemetryDirty = pendingReconciliation.delete(event.toolCallId) || telemetryDirty;
              }
            }
            if (event.type === 'run.failed' && event.error) reportedError = true;
            if (event.type === 'run.failed') resumableCheckpoint = Boolean(event.checkpoint);
            if (event.occurredAt) {
              if (event.type === 'run.started') {
                const startedAt = Date.parse(event.occurredAt);
                runStarts.set(runId, startedAt);
                tui.updateTelemetry({ runStartedAt: startedAt });
              }
              if (isTerminalRunEventType(event.type)) terminalAt = Date.parse(event.occurredAt);
            }

            if (
              event.type === 'tool.call.settled' &&
              (event.toolName === 'todo_write' || event.toolName === 'review_numeric_data') &&
              (!event.memberId || event.memberId === 'main') &&
              event.toolStatus === 'success' &&
              Array.isArray(event.todos)
            ) {
              todos = [...event.todos];
              telemetryDirty = true;
            }

            if (event.type === 'run.team.planned') {
              if (event.decision === 'team' && event.team?.members?.length) {
                for (const member of event.team.members) {
                  upsertSatellite({
                    id: member.id,
                    role: 'worker',
                    status: 'queued',
                    task: member.task,
                    parentMemberId: member.parent,
                  });
                }
                const parentIds = new Set(event.team.members.map(({ parent }) => parent));
                for (const id of parentIds) {
                  if (!id || id === 'main') continue;
                  pendingSubspawns.delete(id);
                  const parent = satellites.find((satellite) => satellite.id === id);
                  if (!parent || ['queued', 'delegating', 'completed'].includes(parent.status))
                    upsertSatellite({ id, role: 'worker', status: 'waiting_children' });
                }
                telemetryDirty = true;
              }
            } else if (event.type === 'run.search.started') {
              searchActive = true;
              searchRollouts = 0;
              searchMaxRollouts = event.maxRollouts ?? 0;
              currentThinking = {
                label: searchMaxRollouts
                  ? `Trajectory Search [0/${searchMaxRollouts}] · ${event.trigger ?? 'search'}`
                  : `Trajectory Search · ${event.trigger ?? 'search'}`,
                startedAt: thinkingStartedAt,
                tone: 'planner',
              };
              telemetryDirty = true;
            } else if (event.type === 'run.search.branch.created') {
              searchRollouts += 1;
              const branchId = event.branchId ?? `b${searchRollouts}`;
              upsertSatellite({
                id: branchId,
                role: 'worker',
                status: event.degradedToReadonly ? 'running:ro' : 'running',
                ...(event.hypothesis ? { task: event.hypothesis } : {}),
              });
              if (searchActive) {
                currentThinking = {
                  label: searchMaxRollouts
                    ? `Trajectory Search [${searchRollouts}/${searchMaxRollouts}] · ${branchId}`
                    : `Trajectory Search [${searchRollouts}] · ${branchId}`,
                  startedAt: thinkingStartedAt,
                  tone: 'planner',
                };
              }
              telemetryDirty = true;
            } else if (event.type === 'run.search.branch.evaluated') {
              if (event.branchId) {
                upsertSatellite({
                  id: event.branchId,
                  role: 'worker',
                  status: event.verdict ?? 'evaluated',
                });
                telemetryDirty = true;
              }
            } else if (event.type === 'run.search.converged') {
              searchActive = false;
              if (event.winnerBranchId) {
                upsertSatellite({
                  id: event.winnerBranchId,
                  role: 'worker',
                  status: 'winner',
                });
              }
              currentThinking = {
                label: 'Saturn Orbiting',
                startedAt: thinkingStartedAt,
                tone: 'thinking',
              };
              telemetryDirty = true;
            } else if (event.memberId && event.memberId !== 'planner') {
              const existing = satellites.find((s) => s.id === event.memberId);
              const role = existing?.role ?? (event.memberId === 'main' ? 'main' : 'worker');
              if (
                role === 'worker' &&
                event.type === 'tool.call.settled' &&
                event.toolName === 'spawn_team' &&
                event.toolStatus === 'success' &&
                !event.asyncChildDispatch
              )
                pendingSubspawns.add(event.memberId);
              if (
                event.type === 'turn.started' ||
                event.type === 'turn.resumed' ||
                event.type === 'tool.call.requested'
              ) {
                if (event.type === 'turn.started') pendingSubspawns.delete(event.memberId);
                upsertSatellite({ id: event.memberId, role, status: 'running' });
                telemetryDirty = true;
              } else if (event.type === 'turn.paused') {
                upsertSatellite({
                  id: event.memberId,
                  role,
                  status: event.reason === 'approval' ? 'waiting_approval' : 'paused',
                });
                telemetryDirty = true;
              } else if (event.type === 'turn.interrupted') {
                pendingSubspawns.delete(event.memberId);
                upsertSatellite({
                  id: event.memberId,
                  role,
                  status: event.reason === 'cancelled' ? 'cancelled' : 'interrupted',
                });
                telemetryDirty = true;
              } else if (event.type === 'turn.failed') {
                pendingSubspawns.delete(event.memberId);
                upsertSatellite({ id: event.memberId, role, status: 'failed' });
                telemetryDirty = true;
              } else if (
                event.type === 'turn.completed' &&
                role === 'worker' &&
                !['solved', 'promising', 'pruned', 'winner'].includes(existing?.status ?? '')
              ) {
                // A successful tool result records a request. The scheduler decides admission after this turn.
                const status =
                  existing?.status === 'waiting_children' || event.waitingOnChildren
                    ? 'waiting_children'
                    : pendingSubspawns.has(event.memberId)
                      ? 'delegating'
                      : 'completed';
                upsertSatellite({ id: event.memberId, role, status });
                telemetryDirty = true;
              } else if (event.type === 'turn.completed' && role === 'main') {
                clearDraft();
                const activeWorkers = countRunningWorkers();
                upsertSatellite({ id: 'main', role: 'main', status: 'idle' });
                if (activeWorkers > 0) {
                  currentThinking = {
                    label: formatTeamOrbitLabel(activeWorkers),
                    startedAt: thinkingStartedAt,
                    tone: 'team',
                  };
                }
                telemetryDirty = true;
              }
            }

            if (event.type === 'run.team.message.sent') {
              const sender = satellites.find(({ id }) => id === event.from);
              if (sender?.status === 'delegating' && event.to === (sender.parentMemberId ?? 'main')) {
                // The parent turn may produce a final report without an admitted subteam.
                pendingSubspawns.delete(sender.id);
                upsertSatellite({ ...sender, status: 'completed' });
              }
              inboxCount += 1;
              telemetryDirty = true;
            }

            if (event.type === 'tool.call.started') {
              currentThinking = {
                label: `Running ${event.toolName ?? 'tool'}`,
                startedAt: Date.now(),
                tone: 'tool',
              };
              telemetryDirty = true;
            } else if (event.type === 'model.requested' && (!event.memberId || event.memberId === 'main')) {
              currentThinking = {
                label: 'Saturn Orbiting',
                startedAt: thinkingStartedAt,
                tone: 'thinking',
              };
              telemetryDirty = true;
            } else if (event.type === 'tool.call.settled') {
              const runningWorkers = countRunningWorkers();
              currentThinking = searchActive
                ? {
                    label: searchMaxRollouts
                      ? `Trajectory Search [${searchRollouts}/${searchMaxRollouts}]`
                      : `Trajectory Search [${searchRollouts}]`,
                    startedAt: thinkingStartedAt,
                    tone: 'planner',
                  }
                : !page.liveAgents && runningWorkers > 0
                  ? {
                      label: formatTeamOrbitLabel(runningWorkers),
                      startedAt: thinkingStartedAt,
                      tone: 'team',
                    }
                  : {
                      label: 'Saturn Orbiting',
                      startedAt: thinkingStartedAt,
                      tone: 'thinking',
                    };
              telemetryDirty = true;
            }

            if (
              event.type === 'message.user.added' &&
              event.steering &&
              event.memberId &&
              event.memberId !== 'planner' &&
              event.actor &&
              'name' in event.actor &&
              typeof event.actor.name === 'string'
            ) {
              const sat = satellites.find(({ id }) => id === event.memberId);
              if (sat) {
                upsertSatellite({
                  ...sat,
                  lastSteered: {
                    by: event.actor.name,
                    at: event.occurredAt ? Date.parse(event.occurredAt) : Date.now(),
                  },
                });
                telemetryDirty = true;
              }
            }
            const knownMember = event.agentSessionId && workerBySession.get(event.agentSessionId);
            const routedEvent = !event.memberId && knownMember ? { ...event, memberId: knownMember } : event;
            for (const [key, { member }] of runViews) {
              if (showTeamEvent(routedEvent, member)) renderProgressForView(key, member, routedEvent);
            }
          }
          for (const { memberId } of page.pendingApprovals ?? []) {
            if (!memberId || memberId === 'planner') continue;
            const existing = satellites.find(({ id }) => id === memberId);
            if (existing?.status === 'waiting_approval') continue;
            upsertSatellite({
              id: memberId,
              role: memberId === 'main' ? 'main' : 'worker',
              status: 'waiting_approval',
            });
            telemetryDirty = true;
          }
          liveStatus = page.status;
          liveAgents = page.liveAgents;
          for (const [memberId, agent] of Object.entries(page.liveAgents ?? {})) {
            if (memberId === 'planner') continue;
            if (agent.agentSessionId) liveMemberSessions.set(memberId, agent.agentSessionId);
            if (!agent.phase && !agent.memberId && !agent.agentSessionId) continue;
            if (satellites.some(({ id }) => id === memberId)) continue;
            upsertSatellite({ id: memberId, role: 'worker', status: 'running' });
            telemetryDirty = true;
          }
          if (
            events.length &&
            Date.now() - lastSummaryRefresh >= 750 &&
            progressSummary !== sessionToken.signal
          ) {
            const signal = sessionToken.signal;
            progressSummary = signal;
            void refreshSummary().finally(() => {
              if (progressSummary === signal) progressSummary = undefined;
            });
          }
          const sandboxLifecycleEvent = events.some(
            (event) =>
              event.type === 'run.started' ||
              event.type === 'turn.started' ||
              event.type === 'turn.completed' ||
              event.type === 'turn.failed' ||
              event.type === 'turn.interrupted' ||
              (event.type === 'tool.call.settled' && event.toolName === 'spawn_team'),
          );
          if (sandboxLifecycleEvent || Date.now() - lastHostStatusRefresh >= 2000) {
            void refreshHostStatus(readSignal);
          }

          const draft = page.draft;
          for (const [key, { member }] of runViews) {
            const agent = page.liveAgents?.[member?.id ?? 'main'];
            const liveAgent =
              member && agent?.agentSessionId && agent.agentSessionId !== member.agentSessionId
                ? undefined
                : agent;
            const assistantStarted = Boolean(
              !member && draft && draft.requestId === liveAgent?.requestId && draft.text.length > 0,
            );
            const thinking = liveThinking.get(key);
            if (
              !page.hasMore &&
              liveAgent?.requestId &&
              liveAgent.reasoningSummary?.trim() &&
              (liveAgent.phase === 'thinking' || liveAgent.phase === 'streaming')
            ) {
              const { requestId, reasoningSummary } = liveAgent;
              if (thinking?.requestId !== requestId) finalizeThinking(key);
              const streaming = liveAgent.phase === 'thinking' && !assistantStarted;
              if (
                thinking?.requestId !== requestId ||
                thinking.text !== reasoningSummary ||
                thinking.streaming !== streaming
              ) {
                liveThinking.set(key, { requestId, text: reasoningSummary, streaming });
                timelineFor(key).setEntry(
                  { kind: 'thinking', text: reasoningSummary, streaming },
                  'thinking:' + requestId,
                  'assistant:' + requestId,
                );
              }
            } else if (
              thinking?.streaming &&
              (!liveAgent || liveAgent.phase !== 'thinking' || assistantStarted)
            ) {
              finalizeThinking(key);
            }
          }
          const draftStreaming = Boolean(
            draft &&
              !page.hasMore &&
              (draft.requestId !== activeDraft?.requestId || draft.revision !== activeDraft.revision),
          );
          if (draft && draftStreaming) {
            finalizeThinking('main', draft.requestId);
            if (draft.requestId !== activeDraft?.requestId) clearDraft();
            timelineFor('main').setEntry(
              { kind: 'assistant', text: renderAssistantText(draft.text) },
              'assistant:' + draft.requestId,
            );
            activeDraft = { requestId: draft.requestId, revision: draft.revision };
          }
          if (!state.member && draftStreaming) {
            if (currentThinking?.label !== 'Saturn Transmitting') {
              currentThinking = {
                label: 'Saturn Transmitting',
                startedAt: thinkingStartedAt,
                tone: 'thinking',
              };
              telemetryDirty = true;
            }
          } else if (!page.liveAgents) {
            const runningWorkers = countRunningWorkers();
            if (runningWorkers > 0 && currentThinking?.tone !== 'tool' && !activeDraft) {
              const teamLabel = formatTeamOrbitLabel(runningWorkers);
              if (currentThinking?.tone !== 'team' || currentThinking.label !== teamLabel) {
                currentThinking = {
                  label: teamLabel,
                  startedAt: thinkingStartedAt,
                  tone: 'team',
                };
                telemetryDirty = true;
              }
            } else if (runningWorkers === 0 && currentThinking?.tone === 'team') {
              currentThinking = {
                label: 'Saturn Orbiting',
                startedAt: thinkingStartedAt,
                tone: 'thinking',
              };
              telemetryDirty = true;
            }
          }

          const activeMemberKey = state.member?.id ?? 'main';
          const nextGuardReason = page.status === 'running' ? page.completionGuardReason : undefined;
          if (
            telemetryDirty ||
            page.liveAgents ||
            page.telemetry ||
            nextGuardReason !== completionGuardReason
          ) {
            completionGuardReason = nextGuardReason;
            retainedContextTelemetry = mergeAgentContextMetrics(
              retainedContextTelemetry,
              page.telemetry?.[activeMemberKey],
              page.liveAgents?.[activeMemberKey],
            );
            tui.updateTelemetry({
              satellites: [...satellites],
              inboxCount,
              todos: [...todos],
              thinking: currentThinking,
              completionGuardReason,
              reconciliationPending: pendingReconciliation.size > 0,
              liveAgents: page.liveAgents,
              usage: retainedContextTelemetry,
            });
          }
          return reportedError;
        },
      });

      if (exiting || !result) return;

      if (result.detached) {
        detached = true;
        tui.setEntry({
          kind: 'system',
          text: '[已分离] 已暂停跟随当前任务，输入 /attach 可继续查看',
          detail: `[Detached] Run ${runId} (cursor=${result.cursor}). Use /attach ${runId} to resume watching.`,
        });
        return;
      }

      if (result.status === 'paused') {
        pauseReason =
          result.pauseReason === 'approval' && approvals.onlyOperatorPending
            ? 'operator'
            : (result.pauseReason ?? 'unknown');
        observedResumeState = { runId, state: 'paused' };
        const { label, action } = pausePrompt(pauseReason);
        tui.setEntry({
          kind: 'system',
          text: `[已暂停] ${label}。${action}`,
          detail: pausedRunDetail(runId, pauseReason),
        });
        return;
      }

      const { status } = result;
      terminalStatus = status;
      if (status)
        observedResumeState = {
          runId,
          state: status === 'failed' && resumableCheckpoint ? 'checkpoint' : 'finished',
        };
      if (status === 'failed' && !result.reportedError) {
        const details = await sendHostCommand(
          state.workdir,
          { type: 'run.query', runId },
          { signal: readSignal },
        );
        if (!exiting && details.error)
          tui.appendEntry('error', `Error: ${formatDiagnosticReference(details.error)}`);
      }
    } catch (error) {
      if (!(error instanceof CliError) || !isHostConnectionError(error.code)) throw error;
      if (!exiting) tui.appendEntry('system', '暂时无法连接工作区。输入 /attach 可重新查看当前任务。');
    } finally {
      if (sandboxTimer) clearInterval(sandboxTimer);
      modelRead.abort();
      const closingApprovals = approvals.close();
      if (detached) void closingApprovals;
      else await closingApprovals;
      if (interruptingRun === runId) interruptingRun = undefined;
      if (detachingRun === runId) detachingRun = undefined;
      followingRun = undefined;
      if (terminalStatus && !detached) {
        await files.finish().catch(() => tui.appendEntry('system', '无法校验文件检查点，未回滚文件。'));
        if (terminalStatus === 'completed' && queue === runQueue && queueSession === state.sessionId)
          drainQueue = runQueue;
        if (process.stdout.isTTY && process.env.SATURN_BELL === '1') process.stdout.write('\x07');
      }
      if (terminalStatus) {
        updateOperatorRequests(undefined, []);
        if (unfinishedRun === runId) unfinishedRun = undefined;
      } else {
        scheduleOperatorRefresh();
        unfinishedRun = runId;
        if (scheduledUpdate && !exiting) {
          scheduledUpdate = undefined;
          tui.appendEntry('system', 'Run 尚未结束。任务完成后可重新运行 /update。');
        }
      }
      liveMemberSessions.clear();
      liveParentSessionId = undefined;
      liveParentSummary = undefined;
      liveStatus = undefined;
      liveAgents = undefined;
      runningModel = undefined;
      if (!exiting) {
        const startedAt = runStarts.get(runId);
        if (terminalAt !== undefined && startedAt !== undefined) {
          tui.setEntry(
            { kind: 'system', text: '任务用时 ' + formatDuration(terminalAt - startedAt) },
            'duration:' + runId,
          );
        }
        syncTuiTelemetry();
        for (const key of liveThinking.keys()) finalizeThinking(key);
        clearDraft();
        for (let i = 0; i < satellites.length; i++) {
          const sat = satellites[i]!;
          if (sat.id === 'main') {
            satellites[i] = {
              ...sat,
              status: pauseReason ? 'paused' : terminalStatus === 'failed' ? 'failed' : 'idle',
            };
          } else if (
            ['running', 'running:ro', 'queued', 'delegating', 'waiting_children'].includes(sat.status)
          ) {
            satellites[i] = {
              ...sat,
              status: pauseReason
                ? 'paused'
                : terminalStatus === 'completed'
                  ? 'completed'
                  : terminalStatus === 'failed'
                    ? 'failed'
                    : terminalStatus === 'cancelled'
                      ? 'cancelled'
                      : 'idle',
            };
          }
        }
        tui.updateTelemetry({
          activeRun: false,
          reconnecting: false,
          detaching: false,
          pauseReason,
          reconciliationPending: false,
          completionGuardReason: undefined,
          statusHint: undefined,
          thinking: undefined,
          liveAgents: undefined,
          runStartedAt: undefined,
          satellites: [...satellites],
          inboxCount,
          todos: [...todos],
        });
        const refreshed = Promise.all([refreshSummary(), refreshHostStatus(sessionToken.signal, true)]);
        if (detached) void refreshed;
        else await refreshed;
      }
    }
  }

  async function submitAndFollow(runOptions: SubmitRunOptions, draft?: string, retry = false): Promise<void> {
    if (state.member) throw new Error('请返回主会话提交任务（/team --member main）');
    if (!retry && submissions.unconfirmed) throw new Error(unconfirmedSubmissionMessage);
    if (providerTransition) {
      const outcome = await providerTransition;
      exitController.signal.throwIfAborted();
      if (!outcome.saved || outcome.reloadState === 'failed') {
        const restored = draft !== undefined && tui.restoreInput(draft);
        throw new Error(`模型配置未能切换，任务未提交。${restored ? '输入已放回输入框。' : ''}`);
      }
    }
    if (draft !== undefined && hostBootPromise) {
      // Only race the startup gate, never an in-flight command. Withdrawing a
      // draft cannot cancel the shared Host launch or submit a second copy.
      const pending = hostBootPromise;
      const withdrawn = new Promise<false>((resolve) => {
        withdrawStartupDraft = () => resolve(false);
      });
      tui.updateTelemetry({ startupDraft: draft });
      let result: ManagedHost | false | undefined;
      try {
        result = await Promise.race([pending, withdrawn]);
        // Keep the existing single reconnect attempt when the first launch fails.
        if (result === undefined && !exiting) {
          result = await Promise.race([ensureConnected(), withdrawn]);
        }
      } catch (error) {
        if (!exiting) tui.restoreInput(draft);
        throw error;
      } finally {
        withdrawStartupDraft = undefined;
        if (!exiting) tui.updateTelemetry({ startupDraft: undefined });
      }
      if (exiting) return;
      if (!result) {
        const restored = tui.restoreInput(draft);
        tui.appendEntry(
          'system',
          (result === false ? '已撤回，任务未提交。' : '启动失败，任务未提交。') +
            (restored ? '输入已放回输入框。' : '可从输入历史找回。'),
        );
        return;
      }
    }
    await ensureConnected();
    const signal = exitController.signal;
    signal.throwIfAborted();
    const workspaceId = await ensureWorkspaceId(state, signal);
    signal.throwIfAborted();
    const createsSession = !state.sessionId;
    const sessionId = await ensureSessionId(state, undefined, signal);
    signal.throwIfAborted();
    if (createsSession) {
      bindHistory(sessionId);
      syncTuiTelemetry();
    }

    const input =
      submissions.unconfirmed?.input ??
      replSubmission(state, runOptions, {
        workspaceId,
        sessionId,
        streamText: true,
      });

    tui.updateTelemetry({
      activeRun: true,
      pauseReason: undefined,
      thinking: { label: 'Saturn Orbiting', startedAt: Date.now(), tone: 'thinking' },
    });
    let result: HostCommandResults['run.submit'];
    pendingRun = submissions.submit(input, runOptions.text, retry, signal);
    try {
      result = await pendingRun.finally(() => {
        pendingRun = undefined;
      });
    } catch (error) {
      if (!followingRun) tui.updateTelemetry({ activeRun: false, thinking: undefined });
      if (draft === undefined || !(error instanceof CliError) || error.commandDetail?.kind !== 'session_busy')
        throw error;
      const { activeRunId } = error.commandDetail;
      if (exiting || state.sessionId !== sessionId || (followingRun && followingRun !== activeRunId))
        throw error;
      const inputLocation = tui.restoreInput(draft) ? '输入已放回输入框' : '可从输入历史找回刚才的内容';
      tui.appendEntry(
        'system',
        `当前会话已有任务 ${activeRunId}。${inputLocation}，跟随任务时可按 Ctrl+Enter 发送。`,
      );
      state.lastRunId = activeRunId;
      state.hasRunHistory = true;
      if (!followingRun)
        await followRun(activeRunId, state.runCursors.get(activeRunId) ?? '0', undefined, sessionId);
      return;
    }
    if (exiting) return;
    state.lastRunId = result.runId;
    state.hasRunHistory = true;
    state.runCursors.set(result.runId, '0');
    const inputKey = `input:${result.runId}`;
    tui.setEntry({ kind: 'user', text: runOptions.text }, inputKey);
    tui.setEntry({ kind: 'system', text: '', detail: `Run ${result.runId} submitted.` });
    await followRun(result.runId, '0', inputKey, sessionId);
  }

  async function requestUpdate(): Promise<void> {
    if (updateDialogOpen) return;
    if (scheduledUpdate) {
      tui.updateTelemetry({ statusHint: 'Run 结束后更新 Saturn。' });
      return;
    }
    updateDialogOpen = true;
    tui.updateTelemetry({ statusHint: '正在检查更新…' });
    try {
      const plan = await prepareSelfUpdate();
      if (exiting) return;
      if (!plan.target) {
        tui.updateTelemetry({ statusHint: `Saturn ${plan.current} 已是最新版本。`, updateNotice: undefined });
        return;
      }
      const running = Boolean(followingRun || pendingRun);
      if (!running && unfinishedRun) {
        const run = await sendHostCommand(
          state.workdir,
          { type: 'run.query', runId: unfinishedRun },
          { signal: exitController.signal },
        );
        if (!isTerminalRunStatus(run.status)) {
          tui.updateTelemetry({ statusHint: 'Run 尚未结束。任务完成后再更新。' });
          return;
        }
        unfinishedRun = undefined;
      }
      tui.updateTelemetry({ statusHint: undefined, updateNotice: plan.target });
      const choice = await tui.promptChoice(updateChoice(plan, running));
      if (choice !== 'install' || exiting) return;
      if (!followingRun && !pendingRun && unfinishedRun) {
        tui.updateTelemetry({ statusHint: 'Run 尚未结束。任务完成后再更新。' });
        return;
      }
      scheduledUpdate = plan;
      if (waitingForInput && !followingRun && !pendingRun) {
        readyUpdate = plan;
        tui.leave();
      } else if (followingRun || pendingRun) {
        tui.updateTelemetry({ statusHint: 'Run 结束后更新 Saturn。' });
      }
    } catch (error) {
      if (!exiting) {
        tui.updateTelemetry({ statusHint: undefined });
        tui.appendEntry('error', formatCliError(error));
      }
    } finally {
      updateDialogOpen = false;
    }
  }

  async function steer(content: string, withdraw?: AbortSignal) {
    const agentSessionId = state.member?.agentSessionId;
    const runId = followingRun ?? (await pendingRun)?.runId;
    withdraw?.throwIfAborted();
    if (!runId) throw new Error('No active run to steer');
    const commandId = randomUUID();
    await sendHostCommand(
      state.workdir,
      { type: 'run.steer', runId, content, ...(agentSessionId ? { agentSessionId } : {}) },
      { commandId },
    );
    if (!withdraw || agentSessionId) return;
    // Never assume a lost client receipt cancelled delivery. Only the Host
    // can remove a steering command before the journal append has begun.
    return async () =>
      (await sendHostCommand(state.workdir, { type: 'run.withdraw', runId, steeringId: commandId }))
        .withdrawn;
  }

  const hooks: ReplHooks = {
    promptMcpSecret: (label) => tui.promptSecret(label),
    signal: exitController.signal,
    write: (text) => tui.appendEntry('system', text),
    writeLine: (text) => tui.appendEntry('system', text),
    clearScreen: () => tui.clearEntries(),
    onNewSession: () => tui.restartWelcomeAnimation(),
    async interaction(cmd) {
      if (cmd === '/diff') {
        if (tui.showWorkspaceDiff) tui.showWorkspaceDiff();
        else tui.showInfoOverlay('工作区改动', () => workingDiff(state.workdir));
        return;
      }
      if (followingRun || pendingRun) throw new Error('请等待当前任务结束。');
      if (cmd === '/checkpoint') {
        const { count, skipped } = await files.capture(state.workdir);
        tui.appendEntry(
          'system',
          '已记录 ' +
            count +
            ' 个已跟踪文本文件，跳过 ' +
            skipped +
            ' 个。检查点仅在本次终端内有效，适用于下一次任务。',
        );
        return;
      }
      if (cmd === '/undo') {
        const changed = files.files();
        if (!changed.length) throw new Error('没有可恢复的文件。请先 /checkpoint，再执行任务。');
        const choice = await tui.promptChoice({
          title: '恢复 ' + changed.length + ' 个文件？',
          subtitle: '包含任务期间的所有编辑。不会删除新文件。',
          details: changed,
          options: [
            { id: 'cancel', label: '取消' },
            { id: 'restore', label: '恢复列出的文件' },
          ],
        });
        if (choice !== 'restore') return;
        const { restored, skipped } = await files.undo();
        tui.appendEntry(
          'system',
          '已恢复 ' +
            restored.length +
            ' 个文件。' +
            (skipped.length ? '已跳过后续改动 ' + skipped.join(', ') : ''),
        );
        return;
      }
      if (cmd === '/fork' || cmd === '/rewind') {
        if (!state.sessionId || state.member) throw new Error('请先选择主会话。');
        await ensureConnected();
        const id = state.sessionId;
        const page = await sendHostCommand(state.workdir, {
          type: 'session.history',
          sessionId: id,
          limit: 20,
        });
        const messages = page.messages.filter((m) => m.role === 'user' || m.role === 'assistant');
        if (!messages.length) throw new Error('没有可分支的消息。');
        const chosen =
          cmd === '/fork'
            ? messages.at(-1)!.id
            : await tui.promptChoice({
                title: '从哪条消息继续？',
                subtitle: '将在新会话中准备上下文草稿，原会话不变',
                options: messages
                  .map((m) => ({
                    id: m.id,
                    label: m.role + '  ' + m.text.replace(/\s+/g, ' ').slice(0, 100),
                  }))
                  .reverse(),
              });
        if (!chosen) return;
        if (cmd === '/rewind') {
          const choice = await tui.promptChoice({
            title: '确认会话分支',
            subtitle: '将截至所选消息的对话节选放入新会话草稿，保留原会话和文件。',
            options: [
              { id: 'create', label: '创建分支草稿' },
              { id: 'cancel', label: '取消' },
            ],
          });
          if (choice !== 'create' || id !== state.sessionId) return;
        }
        const context = messages
          .slice(0, messages.findIndex((m) => m.id === chosen) + 1)
          .map((m) => m.role + ' · ' + m.text + (m.nextOffset ? '…' : ''))
          .join('\n\n')
          .slice(-16000);
        if (!tui.restoreInput('以下为原会话的历史摘录，仅供参考。\n' + context + '\n\n接下来，请'))
          throw new Error('请先暂存当前草稿。');
        await handleSlashCommand('/new 分支-' + id.slice(0, 8), state, hooks);
        tui.appendEntry('system', '已准备最近对话的摘录，请确认并补充要求后再发送。原会话和文件未修改。');
      }
    },
    boardInStatus: true,
    requestUpdate,
    submitAndFollow,
    followRun,
    getFollowedRunId: () => followingRun,
    getOperatorRequestRunId: (id) =>
      operatorRequests.some(({ approvalId }) => approvalId === id) ? operatorRequestRunId : undefined,
    onOperatorResponse(runId, requestId) {
      if (runId !== operatorRequestRunId) return;
      answeredOperatorRequests.add(requestId);
      updateOperatorRequests(runId, operatorRequests);
    },
    ensureConnected,
    refreshHostStatus: () => connection.refreshSnapshot(exitController.signal),
    isRunActive: () => Boolean(followingRun),
    steer: async (content) => {
      await steer(content);
    },
    showSideQuestion: (question, ask) =>
      tui.showSideQuestion(question, async (signal) => {
        try {
          return await ask(signal);
        } catch (error) {
          return formatCliError(error);
        }
      }),
    showInfoOverlay: (title, load, subtitle) =>
      tui.showInfoOverlay(
        title,
        async (signal) => {
          try {
            return await load(signal);
          } catch (error) {
            return formatCliError(error);
          }
        },
        subtitle,
      ),
    isPausedOrCheckpointedRun() {
      const runId = state.lastRunId;
      if (!runId) return false;
      if (observedResumeState?.runId === runId) return observedResumeState.state !== 'finished';
      if (unfinishedRun === runId) return true;
      const latest = sessionSummary?.latestRun;
      return latest?.id === runId && latest.status === 'paused';
    },
    async retrySubmission() {
      const attempt = submissions.unconfirmed;
      if (!attempt) return false;
      await submitAndFollow({ text: attempt.text }, undefined, true);
      return true;
    },
    previewSession,
    async prepareResume(previewList, signal, offset = 0) {
      const pending = hostBootPromise;
      if (!pending) {
        if (state.sessionId && !sessionSummary) await restoringSummary;
        return;
      }
      // The picker already renders its own loading state.
      if (!signal) tui.updateTelemetry({ statusHint: '正在启动 Saturn，随后恢复会话' });
      try {
        if (previewList) {
          const { readWorkspaceSessionPreview } = await import('@saturn-universe/storage');
          signal?.throwIfAborted();
          const snapshot = readWorkspaceSessionPreview(state.workdir, offset);
          const preview = snapshot && parseSessionListResult(snapshot, undefined, DEFAULT_SESSION_LIST_LIMIT);
          if (preview && (preview.length || offset)) return preview;
        }
        if (!(await pending)) return 'startup-failed';
        signal?.throwIfAborted();
        if (state.sessionId && !sessionSummary) await restoringSummary;
      } finally {
        if (!signal) tui.updateTelemetry({ statusHint: undefined });
      }
    },
    browseResumeSessions: (load) => tui.promptResumeSession?.(load) ?? Promise.resolve(null),
    onRunCancelRequested(runId) {
      if (state.lastRunId !== runId) return;
      if (unfinishedRun === runId) unfinishedRun = undefined;
      observedResumeState = { runId, state: 'finished' };
      tui.updateTelemetry({ pauseReason: undefined });
    },
    promptChoice: (prompt) => tui.promptChoice(prompt),
    async runReconciliation(runId, reconcile) {
      if (activeReconciliation) return false;
      const request = {
        runId,
        result: reconcile(() => {
          if (followingRun === runId) reconciliationsResolved++;
        }),
      };
      activeReconciliation = request;
      try {
        return await request.result;
      } finally {
        activeReconciliation = undefined;
      }
    },
    openProviderWizard: () =>
      tui.openProviderWizard({
        workdir: state.workdir,
        ...(hostOptions.config ? { configFile: hostOptions.config } : {}),
        inspectPresets: async (root, env, signal) => {
          await providerTransition;
          signal?.throwIfAborted();
          return inspectProviderPresets(root, env, signal);
        },
        runTransition: queueProviderTransition,
        onBackgroundResult(result) {
          if (exiting) return;
          const message = formatProviderWizardResult(result);
          if (message)
            tui.appendEntry(!result.saved || result.reloadState === 'failed' ? 'error' : 'system', message);
        },
        onSavedReload: async ({ defaultProfile }) => {
          if (followingRun && !state.host?.status.providerReload) return 'deferred';
          const { loadProviderConfiguration } = await import('@saturn-universe/runtime-host');
          const { userProfileNames, catalog, environmentProfile } = await loadProviderConfiguration(
            state.workdir,
            hostOptions.config,
          );
          if (!userProfileNames.has(defaultProfile)) return 'shadowed';
          const current = state.profile ?? state.host?.status.selectedProfile;
          const selected =
            current && catalog?.profiles.some((p) => p.name === current)
              ? current
              : (environmentProfile ?? catalog?.defaultProfile ?? defaultProfile);
          try {
            if (state.host?.status.providerReload) await connection.reloadProvider(selected);
            else
              await replaceConnection(
                () => {
                  if (followingRun) throw new CliError('HOST_ACTIVE_RUNS');
                  return connection.reloadProvider(selected);
                },
                '正在重新加载模型配置...',
                true,
              );
          } catch (error) {
            if (error instanceof CliError && error.code === 'HOST_ACTIVE_RUNS') return 'deferred';
            throw error;
          }
          if (current === selected) return;
          state.profile = selected;
          state.taskProfile = undefined;
          state.reasoningEffort = undefined;
          state.profileDefaultReasoningEffort = undefined;
          syncTuiTelemetry();
        },
      }),
    waitForProviderTransition,
    switchMode: restartConnection,
    restartHost: restartConnection,
    getNavigationSignal: () => navigationAbort?.signal,
    checkSessionSwitch(info) {
      if (followingRun && info.latestRun?.id !== followingRun)
        throw new Error('请先按 Ctrl+C 分离当前任务，再切换到其他任务的会话');
    },
    getLiveMemberSession(sessionId) {
      if (!followingRun || !liveParentSessionId || liveStatus !== 'running') return;
      // Esc must work even when the Host is too busy to answer session.query.
      if (sessionId === liveParentSessionId) {
        return {
          ...(liveParentSummary?.id === sessionId ? liveParentSummary : {}),
          id: sessionId,
          latestRun: { id: followingRun, status: liveStatus },
          ...(state.sessionModeRef ? { modeRef: state.sessionModeRef } : {}),
        };
      }
      for (const [id, agentSessionId] of liveMemberSessions) {
        if (id !== 'main' && agentSessionId === sessionId)
          return {
            id: sessionId,
            member: { id, agentSessionId, parentSessionId: liveParentSessionId },
            latestRun: { id: followingRun, status: liveStatus },
            ...(state.sessionModeRef ? { modeRef: state.sessionModeRef } : {}),
          };
      }
    },
    onSessionChanged(info) {
      if (operatorRequestRunId !== info.latestRun?.id) updateOperatorRequests(undefined, []);
      if (followingRun && info.latestRun?.id === followingRun) {
        liveParentSessionId = info.member?.parentSessionId ?? info.id;
        if (sessionSummary?.id === liveParentSessionId && sessionSummary.latestRun?.id === followingRun)
          liveParentSummary = sessionSummary;
        if (info.member) liveMemberSessions.set(info.member.id, info.member.agentSessionId);
      }
      observedResumeState = undefined;
      if (restoredSessionId !== info.id) {
        viewGeneration += 1;
        tui.closeSideQuestion();
        sessionToken.abort();
        sessionToken = new AbortController();
        sessionSummary = undefined;
        retainedContextTelemetry = undefined;
        history?.loader.pause();
        tui.updateTelemetry({ thinking: undefined, liveAgents: undefined });
      }
      applySummary(info, info.id, true);
      syncTuiTelemetry();
      restoreSession();
    },
  };

  function runNavigation(command: string, label?: string) {
    const seq = ++navigationSeq;
    navigationAbort?.abort();
    const navAbort = new AbortController();
    navigationAbort = navAbort;
    navigationPausesHistory = Boolean(label) || /^\/session\s+\S|^\/team\s+.*--member(?:\s|=)/i.test(command);
    if (navigationPausesHistory) history?.loader.pause();
    else history?.loader.resume();
    tui.updateTelemetry({
      pendingSatellite: label,
      statusHint: label ? `正在切换到 ${label}...` : '正在切换会话...',
    });
    void handleSlashCommand(command, state, hooks)
      .catch((error) => {
        if (
          !exiting &&
          !navAbort.signal.aborted &&
          seq === navigationSeq &&
          !(error instanceof Error && error.name === 'AbortError')
        ) {
          tui.appendEntry('error', formatCliError(error));
        }
      })
      .finally(() => {
        if (navigationAbort !== navAbort) return;
        navigationAbort = undefined;
        navigationPausesHistory = false;
        if (!exiting) {
          history?.loader.resume();
          tui.updateTelemetry({ pendingSatellite: undefined, statusHint: undefined });
        }
      });
  }

  tui.onSelectSatellite?.((memberId) => {
    if (exiting) return;
    const currentMember = state.member?.id ?? 'main';
    if (memberId === currentMember && !navigationAbort) return;
    if (memberId === 'main') {
      const parentSessionId = state.member?.parentSessionId ?? state.sessionId;
      if (!parentSessionId) return;
      runNavigation('/session ' + parentSessionId, 'main');
      return;
    }
    const directAgentSessionId = followingRun ? liveMemberSessions.get(memberId) : undefined;
    if (directAgentSessionId) {
      runNavigation('/session ' + directAgentSessionId, memberId);
      return;
    }
    const runId = followingRun ?? state.lastRunId;
    if (!runId) return;
    runNavigation(`/team ${runId} --member ${memberId}`, memberId);
  });

  // The submission loop may be waiting for Host readiness. Browsing an
  // excerpt must neither wait behind that draft nor change its destination.
  async function browseDuringRestore() {
    const pages = excerpts;
    const { readWorkspaceSessionPreview } = await import('@saturn-universe/storage');
    const rows = readWorkspaceSessionPreview(state.workdir) ?? [];
    const titles = new Map(rows.map((row) => [String(row.id), row.title]));
    const ids = [...new Set([...titles.keys(), ...pages.map((page) => page.sessionId)])];
    if (!ids.length) {
      tui.appendEntry('system', '会话预览尚未就绪，待发消息已保留。');
      return;
    }
    const id = await tui.promptChoice({
      title: '会话预览',
      subtitle: '只读浏览 · 不改变待发消息的目标会话',
      options: ids.map((id) => ({ id, label: titles.get(id) || id })),
    });
    if (!id || exiting) return;
    const page = [...excerpts, ...pages].find((p) => p.sessionId === id);
    tui.showInfoOverlay(
      titles.get(id) || id,
      async () =>
        page?.messages.map((m) => (m.role === 'user' ? '你' : 'Saturn') + ' · ' + m.text).join('\n\n') ||
        '暂无对话节选，完整历史将在启动后可用。',
      '归档节选 · 只读',
    );
  }
  tui.onNavigation?.((value) => {
    const command = value.trim();
    if ((pendingRun || followingRun) && findPluginCommand(command)) {
      tui.appendEntry('system', '请在当前 Run 结束后使用插件管理命令。');
      return true;
    }
    if (
      hostBootPromise &&
      (withdrawStartupDraft || pendingSelection) &&
      command.toLowerCase() === '/resume'
    ) {
      void browseDuringRestore().catch((error) => {
        if (!exiting) tui.appendEntry('error', formatCliError(error));
      });
      return true;
    }
    if (!followingRun || !/^\/(?:team(?:\s|$)|session\s)/.test(command)) return false;
    runNavigation(command);
    return true;
  });

  tui.onImmediateSubmission((value) => {
    const runId = followingRun;
    const respond = isOperatorResponseCommand(value);
    if (!runId && (respond || isReconciliationCommand(value) || isCancelCommand(value))) return false;
    const submitted = handleSlashCommand(value, state, hooks).catch((error) => {
      if (!exiting) tui.appendEntry('error', formatCliError(error));
    });
    if (respond && runId) {
      activeOperatorResponses.set(submitted, runId);
      void submitted.then(() => activeOperatorResponses.delete(submitted));
    }
  });
  tui.onSteer(async (text, signal) => {
    try {
      const recall = await steer(text, signal);
      if (recall && signal.aborted) {
        try {
          return !(await recall());
        } catch {
          return 'unknown';
        }
      }
      return recall ?? true;
    } catch (error) {
      if (
        signal.aborted &&
        (error === signal.reason || (error instanceof Error && error.name === 'AbortError'))
      )
        return false;
      if (!exiting) tui.appendEntry('error', formatCliError(error));
      if (
        error instanceof CliError &&
        (error.code === 'INVALID_REPLY' ||
          error.code === 'HOST_DISCONNECTED' ||
          error.code === 'HOST_TIMEOUT')
      )
        return 'unknown';
      return false;
    }
  });

  async function consumeSubmissions() {
    while (!exiting && !readyUpdate) {
      waitingForInput = true;
      const ready = drainQueue;
      drainQueue = undefined;
      let next: string | undefined;
      if (ready && ready === queue && queueSession === state.sessionId && !state.member) {
        try {
          await ready.refresh();
          next = await ready.take();
          tui.renderNow();
        } catch {
          if (ready.list().length) tui.appendEntry('system', '未确认队列状态，请用 /queue 检查。');
        }
      }
      const rawLine = next ?? (await tui.waitForSubmission());
      waitingForInput = false;
      if (exiting || rawLine === null || readyUpdate) break;
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const hasResumableWork =
        Boolean(submissions.unconfirmed) || Boolean(hooks.isPausedOrCheckpointedRun?.());
      const command = trimmed.startsWith('/')
        ? trimmed
        : shouldRouteNaturalContinueToResume(trimmed, hasResumableWork)
          ? '/resume'
          : undefined;

      try {
        if (command) {
          const plugin = findPluginCommand(command);
          if (plugin) {
            if (next !== undefined) throw new Error('插件管理命令需要在当前终端手动输入。');
            if (pendingRun || followingRun || hasResumableWork)
              throw new Error('请在当前 Run 结束后使用插件管理命令。');
            await runPluginCommand(
              tui,
              plugin,
              command,
              state.workdir,
              activeModeRef(state, state.host?.status)!,
              hostOptions.config,
              exitController.signal,
            );
            continue;
          }
          tui.appendEntry('user', trimmed);
          const action = await handleSlashCommand(command, state, hooks);
          if (exiting || action === 'exit') break;
          syncTuiTelemetry(state.host ? (state.host.owned ? 'ready' : 'attached') : 'connecting');
        } else {
          // Trimming is for blank/command detection only. Preserve significant prompt whitespace.
          await submitAndFollow({ text: rawLine }, rawLine);
        }
      } catch (error) {
        if (exiting) break;
        if (!command) tui.appendEntry('user', rawLine);
        tui.appendEntry('error', formatCliError(error));
      }
      if (pendingSelection) {
        tui.updateTelemetry({ startupSelection: undefined, sessionId: state.sessionId });
        pendingSelection = undefined;
      }
      if (scheduledUpdate && !unfinishedRun) readyUpdate = scheduledUpdate;
    }
  }

  try {
    await Promise.race([exitRequested, consumeSubmissions()]);
  } finally {
    lease.close(!readyUpdate);
    exiting = true;
    exitController.abort();
    clearTimeout(operatorRefreshTimer);
    clearInterval(gatewayTimer);
    stopUpdateNotice();
    runObserver.close();
    navigationAbort?.abort();
    sessionToken.abort();
    for (const { loader } of viewHistory.values()) loader.close();
    await queue?.flush();
    await tui.leave();
    if (state.sessionId) {
      process.stdout.write(
        `\n会话已保存，使用以下命令恢复会话：\n  ${formatResumeCommand(state.workdir, state.sessionId)}\n`,
      );
    }
  }
  if (readyUpdate) {
    try {
      await installSelfUpdate(readyUpdate, (message) => process.stdout.write(message + '\n'));
    } catch (error) {
      process.stderr.write(formatCliError(error) + '\n');
      process.exitCode = 1;
    }
  }
}

export async function startRemoteRepl(
  transport: import('./remote-http.js').RemoteHostTransport,
  sessionId?: string,
) {
  const { runRemoteRepl } = await import('./remote-repl.js');
  await runRemoteRepl(transport, sessionId);
}

export async function startRepl(options: ReplOptions): Promise<void> {
  const hostOptions: HostLaunchOptions = {
    ...(options.config ? { config: options.config } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.taskProfile ? { taskProfile: options.taskProfile } : {}),
    ...(options.modeRef ? { mode: options.modeRef } : {}),
    ...(options.allowUnsafeSandboxFallback ? { allowUnsafeSandboxFallback: true } : {}),
  };

  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (isTty) {
    await runTtyRepl(options, hostOptions);
  } else {
    await runPipedRepl(options, hostOptions);
  }
}
