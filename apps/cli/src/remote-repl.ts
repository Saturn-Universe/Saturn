import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { isTerminalRunStatus } from '@saturn-universe/protocol';
import type { RunProgressPage, SessionHistoryMessage } from '@saturn-universe/protocol';
import { createSessionHistoryLoader, historyEntryKey, messageEntryKey } from './session-history.js';
import { CliError, CommandError, formatCommandDiagnostic, UsageError } from './cli-diagnostics.js';
import { attach } from './attach.js';
import { sendHostCommand } from './host-command.js';
import { operatorCommand, renderOperatorRequest } from './operator-command.js';
import { connectRemoteHost } from './repl-host.js';
import type { GatewayInfo, RemoteHostTransport } from './remote-http.js';
import {
  renderAssistantText,
  renderConversationEvent,
  groupToolEntry,
  renderProgressEvent,
  renderUnifiedToolBlock,
  renderUsageCard,
  renderUserText,
  type PendingApprovalView,
  type RenderProgressEvent,
} from './renderer.js';
import { tokenizeCommandLine } from './slash-commands.js';
import { createOrbitalTui } from './tui.js';
import { themeHint } from './tui-theme.js';
import type { OrbitalEntry, OrbitalSatellite } from './tui.js';
import { stripAnsi } from './terminal-text.js';
import { watchUpdateNotice } from './update-notifier.js';
import { installSelfUpdate, prepareSelfUpdate, updateChoice, type SelfUpdatePlan } from './self-update.js';

const readOnly = '远程只读 · 可以查看会话、代理和运行进度。输入 /help 查看命令。';
const clean = (value: string) => stripAnsi(value).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');

export function remoteSteer(
  transport: RemoteHostTransport,
  runId: string,
  content: string,
  target: { memberId?: string; agentSessionId?: string },
) {
  return sendHostCommand(transport, { type: 'run.steer', runId, content, ...target });
}
const deliveryLabels = { accepted: '已接收', delivered: '已送达', undelivered: '未送达' };
export function formatDelivery(receipt: Awaited<ReturnType<typeof remoteSteer>>, includeIdentifiers = true) {
  return [
    deliveryLabels[receipt.status ?? 'accepted'],
    receipt.memberId,
    ...(includeIdentifiers ? [receipt.agentSessionId, receipt.commandId] : []),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function remoteHistoryEntry(message: SessionHistoryMessage, fullText?: string): OrbitalEntry {
  const text = clean(fullText ?? message.text);
  if (message.role === 'user') {
    const actor = message.actor ? `[${clean(message.actor.name)}] ` : '';
    return { kind: 'user', text: actor + renderUserText(text, message.steering) };
  }
  if (message.role === 'assistant') return { kind: 'assistant', text: renderAssistantText(text) };
  if (message.role === 'thinking') return { kind: 'thinking', text };

  const detail = clean(
    [message.toolArguments, message.error?.message, fullText ?? message.toolOutput ?? message.text]
      .filter(Boolean)
      .join('\n'),
  );
  const unified = renderUnifiedToolBlock({
    toolName: message.toolName,
    toolArguments: message.toolArguments,
    toolData: message.toolData,
    toolOutput: fullText ?? message.toolOutput,
    toolStatus: message.toolStatus,
    error: message.error,
    detail,
  });
  if (unified) return { ...unified, kind: unified.block ?? 'tool', text: clean(unified.text) };
  return {
    kind: 'tool',
    text: clean(message.text || message.toolName || '工具'),
    detail,
    activity: 'tool_other',
  };
}

export function remoteProgressEntry(
  event: RenderProgressEvent,
  focusedAgent: boolean,
): OrbitalEntry | undefined {
  if (event.type === 'message.user.added') {
    if (!event.text) return;
    const actor = event.actor ? `[${clean(event.actor.name)}] ` : '';
    return { kind: 'user', text: actor + renderUserText(clean(event.text), event.steering) };
  }
  if (event.type === 'message.assistant.added' && focusedAgent && event.text?.trim())
    return { kind: 'assistant', text: renderAssistantText(clean(event.text)) };
  if (event.type === 'model.responded' && event.text?.trim())
    return { kind: 'thinking', text: clean(event.text) };
  const entry = renderConversationEvent(event);
  if (!entry) return;
  const kind =
    entry.block ??
    (event.type === 'message.assistant.added'
      ? event.memberId && event.memberId !== 'main'
        ? 'team'
        : 'assistant'
      : event.type.startsWith('tool.call.')
        ? event.type === 'tool.call.failed' || event.toolStatus === 'error'
          ? 'error'
          : 'tool'
        : event.type.startsWith('run.team.')
          ? 'team'
          : event.type.endsWith('.failed')
            ? 'error'
            : 'system');
  return {
    ...entry,
    kind,
    text: clean(entry.text),
    ...(entry.header ? { header: clean(entry.header) } : {}),
    ...(entry.detail ? { detail: clean(entry.detail) } : {}),
  };
}

export function remoteApprovalSelection(args: readonly string[], ids: Iterable<string>) {
  const marker = args.indexOf('--reason');
  const target = marker < 0 ? args : args.slice(0, marker);
  const reason =
    marker < 0
      ? undefined
      : args
          .slice(marker + 1)
          .join(' ')
          .trim();
  if (target.length > 1 || target[0]?.startsWith('--') || (marker >= 0 && !reason))
    throw new UsageError('用法：/approve|/deny [审批 ID] [--reason "理由"]');
  const pending = Array.from(ids);
  const approvalId = target[0] ?? (pending.length === 1 ? pending[0] : undefined);
  if (!approvalId || !pending.includes(approvalId))
    throw new UsageError(pending.length > 1 ? '存在多项待审批请求，请指定审批 ID。' : '找不到待处理的审批。');
  return { approvalId, reason };
}

function remoteError(error: unknown): string {
  if (error instanceof CommandError) return error.detail;
  if (!(error instanceof CliError)) return error instanceof Error ? error.message : '远程请求失败。';
  const guidance: Record<string, string> = {
    INVALID_TARGET: '当前会话没有匹配的目标。',
    MODE_READ_ONLY: '当前 Mode 为远程只读。',
    REMOTE_FORBIDDEN: '当前身份或授权范围不允许执行此操作。',
    HOST_UNAVAILABLE: '远程 Host 暂时不可用。',
  };
  return [guidance[error.code], formatCommandDiagnostic(error)].filter(Boolean).join('\n');
}

export async function runRemoteRepl(transport: RemoteHostTransport, initialSession?: string) {
  const { info, status, boardUrl } = await connectRemoteHost(transport);
  let memberInfo = info;
  const can = (type: string) => memberInfo.capabilities.includes(type);
  const writable = () => memberInfo.member.role !== 'observer' && can('run.submit');
  const guidance = () => (writable() ? '远程协作 · 输入 /help 查看可用命令。' : readOnly);
  const profile = status.profiles?.find(
    ({ name }) => name === (status.selectedProfile ?? status.defaultProfile),
  );
  const modelId = profile?.modelId ?? status.modelId;
  const collaboration = (info: GatewayInfo, pendingApprovals = 0) => ({
    kind: 'remote' as const,
    member: info.member.name,
    role: info.member.role,
    scope: [
      info.scope?.sessionIds === undefined ? '全部会话' : `${info.scope.sessionIds.length} 个会话`,
      info.scope?.agentTargets === undefined ? '全部卫星' : `${info.scope.agentTargets.length} 个卫星`,
    ].join(' · '),
    ...(info.member.role === 'lead' ? { pendingApprovals } : {}),
  });
  const hints = [
    ...(can('run.steer')
      ? [
          { command: '/steer', takesArgs: true, summary: '向当前代理发送纠偏' },
          { command: '/followup', takesArgs: true, summary: '基于当前子线程另建后续任务' },
        ]
      : []),
    ...(can('session.create') ? [{ command: '/new', takesArgs: true, summary: '创建并打开会话' }] : []),
    ...(can('session.btw') ? [{ command: '/btw', takesArgs: true, summary: '私下询问当前代理' }] : []),
    ...(can('tool.approval.resolve')
      ? [
          { command: '/approve', takesArgs: true, summary: '批准待处理的审批，可附 --reason' },
          { command: '/deny', takesArgs: true, summary: '拒绝待处理的审批，可附 --reason' },
        ]
      : []),
    ...(can('operator.respond')
      ? [{ command: '/respond', takesArgs: true, summary: '回应或取消当前运行的人工请求' }]
      : []),
    ...(can('run.cancel') ? [{ command: '/cancel', takesArgs: true, summary: '取消当前或指定运行' }] : []),
    ...(can('run.resume') ? [{ command: '/resume', takesArgs: true, summary: '恢复当前或指定运行' }] : []),
    { command: '/sessions', summary: '列出会话' },
    { command: '/open', takesArgs: true, summary: '打开会话 ID' },
    { command: '/agents', summary: '列出会话中的代理' },
    { command: '/agent', takesArgs: true, summary: '切换到指定代理或 main' },
    { command: '/follow', takesArgs: true, summary: '从上次游标继续观察运行' },
    { command: '/usage', summary: '查看当前会话的用量' },
    { command: '/clear', summary: '清除终端中已显示的会话内容' },
    ...(process.stdin.isTTY && process.stdout.isTTY ? [themeHint] : []),
    ...(boardUrl ? [{ command: '/board', summary: '显示远程看板地址' }] : []),
    { command: '/exit', summary: '断开连接' },
    { command: '/update', summary: '检查并安装本机 Saturn 更新' },
  ];
  const tui =
    process.stdin.isTTY && process.stdout.isTTY
      ? createOrbitalTui({
          hints,
          initialModel: {
            workdir: info.workspace.name + (writable() ? ' · 远程协作' : ' · 远程只读'),
            hostPhase: 'attached',
            profileLabel: modelId ?? profile?.name ?? '—',
            modelId,
            reasoningEffort: profile?.reasoningEffort ?? status.reasoningEffort,
            credReady: profile?.ready ?? Boolean(modelId),
            collaboration: collaboration(info),
            workspaceTools: false,
            skillRefs: [],
            runCount: 0,
            turnCount: 0,
            todos: [],
            inboxCount: 0,
            activeRun: false,
            satellites: [],
            showSidebar: true,
            activeMode: status.activeMode,
            boardUrl,
            statusHint: guidance(),
          },
        })
      : undefined;
  const lines = tui ? undefined : createInterface({ input: process.stdin, crlfDelay: Infinity });
  const input = lines?.[Symbol.asyncIterator]();
  function print(value: string, kind: OrbitalEntry['kind'] = 'system') {
    if (tui) tui.appendEntry(kind, clean(value));
    else process.stdout.write(clean(value) + '\n');
  }
  const report = (error: unknown) => print(remoteError(error), 'error');
  let observer: AbortController | undefined;
  let observing: Promise<void> | undefined;
  const cursors = new Map<string, string>();
  let sessionId: string | undefined;
  let agentId: string | undefined;
  let runId: string | undefined;
  let history: ReturnType<typeof createSessionHistoryLoader> | undefined;
  let view = 0;
  let opening: AbortController | undefined;
  let selection: Promise<void> | undefined;
  let targetReady = true;
  const agents = new Map<string, string>();
  const approvalCalls = new Map<string, PendingApprovalView>();
  const reportedApprovals = new Set<string>();
  const promptedApprovals = new Set<string>();
  const submittingApprovals = new Set<string>();
  const warnedRuns = new Set<string>();
  const toolEntries = new Map<string, OrbitalEntry>();
  let approvalPrompt: { id: string; controller: AbortController } | undefined;
  let satellites: OrbitalSatellite[] = [];
  let activeDraft: { runId: string; requestId: string; revision: number } | undefined;
  let activeThinking: { requestId: string; text: string } | undefined;
  function syncCollaboration() {
    tui?.updateTelemetry({ collaboration: collaboration(memberInfo, approvalCalls.size) });
  }
  let observedRunId: string | undefined;
  let observedStatus: string | undefined;
  let scheduledUpdate: { readonly runId: string; readonly plan: SelfUpdatePlan } | undefined;
  let readyUpdate: SelfUpdatePlan | undefined;
  function showStatus(id: string, status: string) {
    if (id === observedRunId && status === observedStatus) return;
    observedRunId = id;
    observedStatus = status;
    print('运行状态 · ' + status);
    tui?.updateTelemetry({
      statusHint: '运行状态 · ' + status,
      activeRun: ['created', 'running', 'cancelling'].includes(status),
    });
    if (scheduledUpdate?.runId === id && isTerminalRunStatus(status)) {
      readyUpdate = scheduledUpdate.plan;
      tui?.leave();
    }
  }
  function pending(approval: PendingApprovalView) {
    const { approvalId, toolName, operator, memberId, reason, resources } = approval;
    if (!operator) approvalCalls.set(approvalId, approval);
    if (reportedApprovals.has(approvalId)) return;
    reportedApprovals.add(approvalId);
    if (operator) {
      print(renderOperatorRequest(approvalId, operator, memberId, can('operator.respond')), 'approval');
      return;
    }
    const title = `待审批 · ${memberId ?? 'main'} · ${toolName} · ${approvalId}`;
    const detail = [reason && `理由 ${reason}`, ...resources.map((resource) => `资源 ${resource}`)]
      .filter(Boolean)
      .join('\n');
    const summary = [title, detail].filter(Boolean).join('\n');
    if (tui) {
      const text = clean(summary);
      tui.setEntry({ kind: 'approval', text, ...(detail ? { detail: text } : {}) }, `approval:${approvalId}`);
    } else print(summary);
  }
  function decided(approvalId: string, approved: boolean, decidedBy: string, operator = false) {
    approvalCalls.delete(approvalId);
    if (approvalPrompt?.id === approvalId) approvalPrompt.controller.abort();
    syncCollaboration();
    const key = 'resolved:' + approvalId;
    if (reportedApprovals.has(key)) return;
    reportedApprovals.add(key);
    const status = operator
      ? approved
        ? '人工请求已回应'
        : '人工请求已取消'
      : approved
        ? '已批准'
        : '已拒绝';
    print(status + ' · ' + decidedBy + ' · ' + approvalId, 'approval');
  }

  async function resolveApproval(approvalId: string, approved: boolean, reason?: string) {
    const approval = approvalCalls.get(approvalId);
    if (!approval || submittingApprovals.has(approvalId)) return;
    if (!can('tool.approval.resolve')) throw new CliError('REMOTE_FORBIDDEN');
    submittingApprovals.add(approvalId);
    try {
      const result = await sendHostCommand(transport, {
        type: 'tool.approval.resolve',
        decision: {
          approvalId,
          toolCallId: approval.toolCallId,
          approved,
          reason: reason ?? (approved ? 'Approved from remote TUI' : 'Denied from remote TUI'),
        },
      });
      if (approvalCalls.get(approvalId) === undefined || result.approved === undefined || !result.decidedBy)
        return;
      decided(approvalId, result.approved, result.decidedBy);
    } finally {
      submittingApprovals.delete(approvalId);
    }
  }

  function promptNextApproval(signal: AbortSignal) {
    if (!tui || signal.aborted || approvalPrompt || !can('tool.approval.resolve')) return;
    const approval = Array.from(approvalCalls.values()).find(
      ({ approvalId }) => !promptedApprovals.has(approvalId),
    );
    if (!approval) return;
    const { approvalId } = approval;
    const controller = new AbortController();
    const prompt = { id: approvalId, controller };
    approvalPrompt = prompt;
    promptedApprovals.add(approvalId);
    const pendingSignal = AbortSignal.any([signal, controller.signal]);
    void tui
      .promptApproval(
        {
          ...approval,
          toolName: clean(approval.toolName),
          reason: clean(approval.reason),
          resources: approval.resources.map(clean),
        },
        pendingSignal,
      )
      .then(async (decision) => {
        if (!pendingSignal.aborted && (decision === 'y' || decision === 'n'))
          await resolveApproval(approvalId, decision === 'y');
      })
      .catch(report)
      .finally(() => {
        if (approvalPrompt === prompt) approvalPrompt = undefined;
        if (!signal.aborted) promptNextApproval(signal);
      });
  }

  function resetApprovals() {
    approvalPrompt?.controller.abort();
    approvalPrompt = undefined;
    approvalCalls.clear();
    reportedApprovals.clear();
    promptedApprovals.clear();
    syncCollaboration();
  }

  function clearDraft() {
    if (activeDraft) tui?.removeEntry(`draft:${activeDraft.runId}:${activeDraft.requestId}`);
    activeDraft = undefined;
  }

  function finalizeThinking() {
    if (!activeThinking) return;
    const { requestId, text } = activeThinking;
    activeThinking = undefined;
    tui?.setEntry({ kind: 'thinking', text }, `thinking:${requestId}`);
  }

  function showProgress(id: string, event: RenderProgressEvent) {
    for (const item of event.undelivered ?? []) {
      if (!agentId || agentId === item.agentSessionId) print(`未送达 · ${item.memberId}`);
    }
    if (agentId && event.agentSessionId !== agentId) return;
    if (!tui) {
      const entry = remoteProgressEntry(event, Boolean(agentId));
      const rendered = entry?.text || renderProgressEvent(event);
      if (rendered) print(rendered);
      return;
    }
    if (activeDraft?.runId === id && activeDraft.requestId === event.requestId) {
      if (event.type === 'message.assistant.added' || event.type === 'model.failed') clearDraft();
    }
    if (
      activeThinking?.requestId === event.requestId &&
      (event.type === 'model.responded' ||
        event.type === 'model.failed' ||
        event.type === 'message.assistant.added')
    )
      finalizeThinking();
    const entry = remoteProgressEntry(event, Boolean(agentId));
    if (!entry) return;
    if (event.toolCallId && event.type.startsWith('tool.call.')) {
      const key = `tool:${id}:${event.toolCallId}`;
      const grouped = groupToolEntry(event, toolEntries.get(key), entry);
      if (event.type === 'tool.call.settled') toolEntries.delete(key);
      else toolEntries.set(key, grouped);
      tui.setEntry(grouped, key);
      return;
    }
    const key = event.messageId
      ? messageEntryKey(event.messageId)
      : entry.kind === 'thinking' && event.requestId
        ? `thinking:${event.requestId}`
        : `event:${id}:${event.position}`;
    tui.setEntry(entry, key);
  }

  function showCompletionWarning(id: string, message: string) {
    if (warnedRuns.has(id)) return;
    warnedRuns.add(id);
    if (tui) tui.setEntry({ kind: 'system', text: clean(message), tone: 'warn' }, `warning:${id}`);
    else print(message);
  }

  async function lookupTeam(id: string, signal?: AbortSignal) {
    return sendHostCommand(transport, { type: 'team.query', runId: id }, { signal }).catch(
      (error: unknown) => {
        if (error instanceof CliError && error.code === 'TEAM_NOT_FOUND') return { members: [] };
        throw error;
      },
    );
  }

  function setTeam(members: Awaited<ReturnType<typeof lookupTeam>>['members']) {
    agents.clear();
    satellites = members.map((m) => {
      agents.set(m.id, m.agentSessionId);
      return { id: m.id, role: m.id === 'main' ? 'main' : 'worker', status: m.status };
    });
    tui?.updateTelemetry({ satellites });
  }

  function liveProgress(id: string, page: Pick<RunProgressPage, 'draft' | 'liveAgents'>) {
    const liveAgents = page.liveAgents;
    if (tui && liveAgents) {
      const visible = satellites.slice();
      for (const [member, agent] of Object.entries(liveAgents)) {
        if (agent.agentSessionId) agents.set(member, agent.agentSessionId);
        if (!visible.some(({ id }) => id === member))
          visible.push({ id: member, role: member === 'main' ? 'main' : 'worker', status: 'running' });
      }
      tui.updateTelemetry({ satellites: visible, liveAgents });
      const focused = agentId
        ? Object.values(liveAgents).find((agent) => agent.agentSessionId === agentId)
        : liveAgents.main;
      if (
        focused?.requestId &&
        focused.reasoningSummary?.trim() &&
        (focused.phase === 'thinking' || focused.phase === 'streaming')
      ) {
        const text = clean(focused.reasoningSummary);
        if (activeThinking?.requestId !== focused.requestId) finalizeThinking();
        activeThinking = { requestId: focused.requestId, text };
        tui.setEntry(
          { kind: 'thinking', text, streaming: focused.phase === 'thinking' },
          `thinking:${focused.requestId}`,
        );
      } else finalizeThinking();
    }
    if (!tui) return;
    const draft = agentId ? undefined : page.draft;
    if (!draft) {
      clearDraft();
      return;
    }
    if (activeDraft?.requestId !== draft.requestId || activeDraft.runId !== id) clearDraft();
    if (activeDraft?.revision === draft.revision) return;
    activeDraft = { runId: id, requestId: draft.requestId, revision: draft.revision };
    tui.setEntry(
      { kind: 'assistant', text: renderAssistantText(clean(draft.text)), streaming: true },
      `draft:${id}:${draft.requestId}`,
    );
  }

  async function stop() {
    observer?.abort();
    await observing;
  }
  async function follow(id: string, after: string) {
    const generation = view;
    await stop();
    if (generation !== view) return;
    const controller = new AbortController();
    observer = controller;
    let renderedThrough = BigInt(after);
    let reconnecting = false;
    let teamChanged = false;
    let refreshingTeam = false;
    observing = attach(
      transport,
      {
        runId: id,
        commandId: randomUUID(),
        values: { after, 'poll-ms': '500', 'timeout-ms': '0', reconnect: true },
        interactiveProgress: true,
        followPaused: true,
      },
      (frame) => {
        if (controller.signal.aborted) return;
        if (!frame.ok) {
          reconnecting = true;
          tui?.updateTelemetry({ statusHint: '正在重新连接远程 Host…' });
          if (!tui) print('正在重新连接远程 Host…');
          return;
        }
        const page = frame.result;
        if (page.cursor) cursors.set(id, page.cursor);
        if (reconnecting) {
          reconnecting = false;
          tui?.updateTelemetry({ statusHint: page.status ? '运行状态 · ' + page.status : guidance() });
        }
        if (page.status) showStatus(id, page.status);
        if (page.completionWarning) showCompletionWarning(id, page.completionWarning.message);
        for (const event of page.events ?? []) {
          const position = BigInt(event.position);
          if (position <= renderedThrough) continue;
          renderedThrough = position;
          if (
            (event.type === 'tool.approval.resolved' || event.type === 'operator.resolved') &&
            typeof event.approvalId === 'string' &&
            typeof event.approved === 'boolean' &&
            typeof event.decidedBy === 'string'
          ) {
            decided(event.approvalId, event.approved, event.decidedBy, event.type === 'operator.resolved');
            continue;
          }
          if (event.type === 'operator.requested' || event.type === 'tool.approval.requested') continue;
          if (event.type === 'run.completed' && event.completionWarning) {
            showCompletionWarning(id, event.completionWarning.message);
            continue;
          }
          if (event.type === 'run.team.planned' || event.type.startsWith('turn.')) teamChanged = true;
          showProgress(id, event);
        }
        if (teamChanged && tui && page.hasMore !== true && !refreshingTeam) {
          teamChanged = false;
          refreshingTeam = true;
          void lookupTeam(id, controller.signal)
            .then(({ members }) => {
              if (!controller.signal.aborted && view === generation && observedRunId === id) setTeam(members);
            })
            .catch((error: unknown) => {
              if (!controller.signal.aborted) report(error);
            })
            .finally(() => {
              refreshingTeam = false;
            });
        }
        if (page.pendingApprovals !== undefined) {
          const active = new Set(page.pendingApprovals.map(({ approvalId }) => approvalId));
          for (const id of approvalCalls.keys()) if (!active.has(id)) approvalCalls.delete(id);
          if (approvalPrompt && !active.has(approvalPrompt.id)) approvalPrompt.controller.abort();
          for (const approval of page.pendingApprovals) pending(approval);
          syncCollaboration();
          promptNextApproval(controller.signal);
        }
        if (page.hasMore !== true) liveProgress(id, page);
      },
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted && isTerminalRunStatus(result.status)) showStatus(id, result.status);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) report(error);
      })
      .finally(() => {
        if (observer === controller) {
          observer = undefined;
          clearDraft();
          finalizeThinking();
        }
        if (scheduledUpdate?.runId === id && !readyUpdate) {
          scheduledUpdate = undefined;
          print('Run 尚未结束。任务完成后可重新运行 /update。');
        }
      });
  }
  async function open(id: string, member?: string) {
    opening?.abort();
    const request = new AbortController();
    opening = request;
    const { signal } = request;
    if (member) tui?.updateTelemetry({ pendingSatellite: member });
    try {
      await openTarget(id, member, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (opening === request) {
        opening = undefined;
        if (member) tui?.updateTelemetry({ pendingSatellite: undefined });
      }
    }
  }
  async function openTarget(id: string, member: string | undefined, signal: AbortSignal) {
    const session = await sendHostCommand(transport, { type: 'session.query', sessionId: id }, { signal });
    if (signal.aborted) return;
    const nextRun = session.latestRun?.id;
    const team = nextRun ? await lookupTeam(nextRun, signal) : { members: [] };
    if (signal.aborted) return;
    const worker = member && member !== 'main' ? team.members.find((m) => m.id === member) : undefined;
    if (member && member !== 'main' && !worker) throw new CliError('INVALID_TARGET');
    const nextAgent = member ? worker?.agentSessionId : session.member?.agentSessionId;
    const changed = session.id !== sessionId || nextAgent !== agentId;
    const generation = ++view;
    targetReady = false;
    await stop();
    if (generation !== view) return;
    if (changed || nextRun !== runId) {
      resetApprovals();
      clearDraft();
      toolEntries.clear();
      observedRunId = undefined;
    }
    sessionId = session.id;
    runId = nextRun;
    agentId = nextAgent;
    setTeam(team.members);
    tui?.updateTelemetry({ sessionId, teamMember: member ?? session.member?.id ?? 'main' });
    if (changed || !history) {
      history?.close();
      warnedRuns.clear();
      tui?.clearEntries();
      const pendingHistory: { message: SessionHistoryMessage; resolved?: string }[] = [];
      function flushHistory(incomplete = false) {
        while (pendingHistory.length) {
          const first = pendingHistory[0]!;
          if (!incomplete && first.message.nextOffset !== undefined && first.resolved === undefined) return;
          const entry = remoteHistoryEntry(first.message, first.resolved);
          print(`[${first.message.role}] ${entry.text}`);
          pendingHistory.shift();
        }
      }
      history = createSessionHistoryLoader(
        transport,
        { sessionId, ...(agentId ? { agentSessionId: agentId } : {}) },
        {
          onPage(messages) {
            if (tui)
              tui.prependHistory(
                messages.map((m) => ({ ...remoteHistoryEntry(m), key: historyEntryKey(m) })),
              );
            else {
              for (const message of messages) pendingHistory.push({ message });
              flushHistory();
            }
          },
          onMessage(message, text) {
            if (tui) tui.setEntry(remoteHistoryEntry(message, text), historyEntryKey(message));
            else {
              const first = pendingHistory.find((entry) => entry.message.position === message.position);
              if (first) first.resolved = text;
              flushHistory();
            }
          },
          onError(error) {
            flushHistory(true);
            report(error);
          },
        },
      );
      await history.load();
    }
    if (generation !== view) return;
    targetReady = true;
    if (runId && session.latestRun) {
      showStatus(runId, session.latestRun.status);
      if (!isTerminalRunStatus(session.latestRun.status)) {
        const after = changed ? history.through : (cursors.get(runId) ?? history.through);
        await follow(runId, after ?? '0');
      } else tui?.updateTelemetry({ liveAgents: undefined });
    } else tui?.updateTelemetry({ activeRun: false, statusHint: guidance(), liveAgents: undefined });
  }

  async function beginRun(id: string) {
    const generation = view;
    await stop();
    if (generation !== view) return;
    runId = id;
    resetApprovals();
    clearDraft();
    toolEntries.clear();
    setTeam([]);
    showStatus(id, 'created');
    await follow(id, '0');
  }
  async function sessions() {
    const items = await sendHostCommand(transport, {
      type: 'session.list',
      workspaceId: info.workspace.workspaceId,
      limit: 50,
    });
    if (!items.length) print('工作区还没有会话。');
    for (const item of items) print(item.id + ' · ' + item.title);
  }
  tui?.enter();
  const stopUpdateNotice = tui
    ? watchUpdateNotice((updateNotice) => tui.updateTelemetry({ updateNotice }))
    : undefined;
  const presenceStop = new AbortController();
  let presencePending = false;
  const presenceTimer = tui
    ? setInterval(() => {
        if (presencePending) return;
        presencePending = true;
        void transport
          .info(presenceStop.signal)
          .then((current) => {
            if (presenceStop.signal.aborted) return;
            memberInfo = current;
            syncCollaboration();
          })
          .catch(() => {
            /* An idle presence refresh can retry on the next tick. */
          })
          .finally(() => {
            presencePending = false;
          });
      }, 20_000)
    : undefined;
  presenceTimer?.unref();
  tui?.onOlderHistory(() => void history?.load());
  tui?.onSelectSatellite?.((member) => {
    if (sessionId) selection = open(sessionId, member).catch(report);
  });
  tui?.onDetach(() => {
    observer?.abort();
    tui.updateTelemetry({ activeRun: false, statusHint: '已停止观察。输入 /follow 继续。' });
  });
  let interrupting: string | undefined;
  tui?.onInterrupt?.(() => {
    const current = observedRunId;
    if (!observer || !current || interrupting === current || !can('run.cancel')) return;
    interrupting = current;
    void sendHostCommand(transport, {
      type: 'run.cancel',
      runId: current,
      reason: 'Interrupted from remote TUI (Esc)',
    })
      .catch(report)
      .finally(() => {
        if (interrupting === current) interrupting = undefined;
      });
  });
  try {
    print(guidance() + ' ' + info.member.name + ' · ' + info.workspace.name);
    if (initialSession) await open(initialSession);
    else await sessions();
    while (!readyUpdate) {
      const line = tui ? await tui.waitForSubmission() : ((await input!.next()).value as string | undefined);
      if (line === null || line === undefined) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const word = trimmed.split(/\s+/, 1)[0]!;
        const command = word.startsWith('/') ? word.toLowerCase() : '';
        const payload = command ? trimmed.slice(word.length).trimStart() : line;
        const aliases: Record<string, string> = {
          '/session': payload ? '/open' : '/sessions',
          '/team': '/agents',
          '/attach': '/follow',
        };
        const cmd = aliases[command] ?? command;
        const freeText = ['/steer', '/followup', '/new', '/btw'].includes(cmd);
        const [arg, ...extra] = !command ? [] : freeText ? [payload] : tokenizeCommandLine(payload);
        if (cmd === '/exit' || cmd === '/quit') break;
        if (cmd === '/update') {
          if (arg || extra.length) throw new Error('用法：/update');
          if (!tui) {
            print('运行 saturn update 检查并安装更新。');
            continue;
          }
          if (scheduledUpdate) {
            tui.updateTelemetry({ statusHint: 'Run 结束后更新 Saturn。' });
            continue;
          }
          tui.updateTelemetry({ statusHint: '正在检查更新…' });
          const plan = await prepareSelfUpdate().finally(() =>
            tui.updateTelemetry({ statusHint: undefined }),
          );
          if (!plan.target) {
            tui.updateTelemetry({
              statusHint: `Saturn ${plan.current} 已是最新版本。`,
              updateNotice: undefined,
            });
            continue;
          }
          const watched =
            observer && !observer.signal.aborted && !isTerminalRunStatus(observedStatus)
              ? observedRunId
              : undefined;
          tui.updateTelemetry({ updateNotice: plan.target });
          if ((await tui.promptChoice(updateChoice(plan, Boolean(watched)))) !== 'install') continue;
          if (watched && !isTerminalRunStatus(observedStatus) && !observer) {
            tui.updateTelemetry({ statusHint: 'Run 尚未结束。任务完成后再更新。' });
          } else if (watched && !isTerminalRunStatus(observedStatus)) {
            scheduledUpdate = { runId: watched, plan };
            tui.updateTelemetry({ statusHint: 'Run 结束后更新 Saturn。' });
          } else readyUpdate = plan;
          continue;
        }
        // A second click can supersede the lookup while this submission is waiting.
        while (selection) {
          const pending = selection;
          await pending;
          if (selection === pending) selection = undefined;
        }
        if (cmd === '/respond') {
          if (!can('operator.respond')) throw new CliError('REMOTE_FORBIDDEN');
          if (!runId || !arg) throw new CliError('INVALID_TARGET');
          const result = await sendHostCommand(transport, operatorCommand(runId, [arg, ...extra]));
          print(
            (result.outcome === 'resolved' ? '人工请求已处理' : '人工请求已经处理') +
              ' · ' +
              result.requestId,
          );
          continue;
        }
        if (cmd === '/approve' || cmd === '/deny') {
          if (!can('tool.approval.resolve')) throw new CliError('REMOTE_FORBIDDEN');
          const { approvalId, reason } = remoteApprovalSelection(
            arg === undefined ? [] : [arg, ...extra],
            approvalCalls.keys(),
          );
          await resolveApproval(approvalId, cmd === '/approve', reason);
          continue;
        }
        if (cmd === '/cancel' || cmd === '/resume') {
          const type = cmd === '/cancel' ? 'run.cancel' : 'run.resume';
          if (!can(type)) throw new CliError('REMOTE_FORBIDDEN');
          const id = arg ?? runId;
          if (!id || extra.length) throw new CliError('INVALID_TARGET');
          if (type === 'run.cancel') {
            await sendHostCommand(transport, { type, runId: id, reason: 'Cancelled from remote TUI' });
            print('已请求取消');
          } else {
            const result = await sendHostCommand(transport, { type, runId: id });
            print('已请求恢复');
            await follow(result.runId, cursors.get(result.runId) ?? '0');
          }
          continue;
        }
        if (!targetReady && (cmd === '/steer' || cmd === '/btw' || cmd === '/followup' || !cmd))
          throw new CliError('INVALID_TARGET');
        if (cmd === '/new' && arg && can('session.create')) {
          const { sessionId: created } = await sendHostCommand(transport, {
            type: 'session.create',
            workspaceId: info.workspace.workspaceId,
            title: payload,
          });
          await open(created);
          continue;
        }
        if (cmd === '/btw' && arg && sessionId && can('session.btw')) {
          const ask = async (signal?: AbortSignal) =>
            (
              await sendHostCommand(
                transport,
                {
                  type: 'session.btw',
                  sessionId: sessionId!,
                  ...(agentId ? { agentSessionId: agentId } : {}),
                  question: payload,
                },
                { signal },
              )
            ).answer;
          if (tui) tui.showSideQuestion(payload, ask);
          else print('私下回答\n' + (await ask()));
          continue;
        }
        if (!command || cmd === '/steer' || cmd === '/followup') {
          const capability =
            cmd === '/steer'
              ? 'run.steer'
              : cmd === '/followup'
                ? 'agent.followup'
                : agentId
                  ? 'agent.message'
                  : 'run.submit';
          if (!can(capability)) {
            print(readOnly);
            continue;
          }
          if (!sessionId && !command) {
            if (!can('session.create')) throw new CliError('REMOTE_FORBIDDEN');
            const created = await sendHostCommand(transport, {
              type: 'session.create',
              workspaceId: info.workspace.workspaceId,
              title: line.trim().slice(0, 100),
            });
            await open(created.sessionId);
          }
          const content = payload;
          if (!content.trim() || !sessionId) throw new CliError('INVALID_COMMAND');
          if (cmd === '/steer' && runId)
            print(
              formatDelivery(
                await remoteSteer(transport, runId, content, agentId ? { agentSessionId: agentId } : {}),
                false,
              ),
            );
          else if (cmd === '/followup' && agentId && runId) {
            const current = sessionId;
            await sendHostCommand(transport, {
              type: 'agent.followup',
              runId,
              agentSessionId: agentId,
              content,
            });
            print('已提交后续任务');
            if (current === sessionId) await open(current, 'main');
          } else if (!command && agentId && runId)
            print(
              formatDelivery(
                await sendHostCommand(transport, {
                  type: 'agent.message',
                  runId,
                  agentSessionId: agentId,
                  content,
                }),
                false,
              ),
            );
          else if (!command && !agentId) {
            const generation = view;
            const result = await sendHostCommand(transport, {
              type: 'run.submit',
              input: {
                workspaceId: info.workspace.workspaceId,
                sessionId,
                content: [{ type: 'text', text: content }],
              },
            });
            if (generation === view) await beginRun(result.runId);
          } else throw new CliError('INVALID_TARGET');
          continue;
        }
        if (extra.length) throw new UsageError('命令参数过多。输入 /help 查看用法。');
        if (cmd === '/sessions' && !arg) await sessions();
        else if (cmd === '/open' && arg) await open(arg);
        else if (cmd === '/agents' && !arg) {
          if (runId) setTeam((await lookupTeam(runId)).members);
          print(['main', ...Array.from(agents.keys()).filter((id) => id !== 'main')].join('\n'));
        } else if (cmd === '/agent' && arg && sessionId) await open(sessionId, arg);
        else if (cmd === '/follow' && (arg ?? runId)) {
          const id = (arg ?? runId)!;
          await follow(id, cursors.get(id) ?? '0');
        } else if (cmd === '/board' && boardUrl) print(boardUrl);
        else if (cmd === '/usage' && !arg && sessionId) {
          const current = sessionId;
          const load = async (signal?: AbortSignal) =>
            renderUsageCard(
              await sendHostCommand(transport, { type: 'session.usage', sessionId: current }, { signal }),
            );
          if (tui) tui.showInfoOverlay('会话用量', load);
          else print(await load());
        } else if (cmd === '/clear' && !arg) {
          if (tui) {
            tui.clearEntries();
            toolEntries.clear();
            clearDraft();
          }
        } else if (cmd === '/help') print(hints.map((h) => h.command + '  ' + h.summary).join('\n'));
        else print('命令或目标无效。输入 /help 查看可用命令。');
      } catch (error) {
        if (error instanceof CliError && error.code === 'TARGET_ENDED')
          print('目标已结束。可用 /followup 基于此线程创建后续任务。');
        else report(error as Error);
      }
    }
  } finally {
    clearInterval(presenceTimer);
    presenceStop.abort();
    stopUpdateNotice?.();
    view++;
    opening?.abort();
    opening = undefined;
    history?.close();
    await stop();
    lines?.close();
    tui?.leave();
  }
  if (readyUpdate) {
    try {
      await installSelfUpdate(readyUpdate, (message) => process.stdout.write(message + '\n'));
    } catch (error) {
      process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
      process.exitCode = 1;
    }
  }
}
