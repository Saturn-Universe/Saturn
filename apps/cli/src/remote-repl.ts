import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { isTerminalRunStatus } from '@saturn-universe/protocol';
import type { RunProgressApproval } from '@saturn-universe/protocol';
import { createSessionHistoryLoader, historyEntryKey } from './session-history.js';
import { CliError } from './cli-diagnostics.js';
import { attach } from './attach.js';
import { sendHostCommand } from './host-command.js';
import { operatorCommand, renderOperatorRequest } from './operator-command.js';
import { connectRemoteHost } from './repl-host.js';
import type { GatewayInfo, RemoteHostTransport } from './remote-http.js';
import { renderProgressEvent } from './renderer.js';
import { createOrbitalTui } from './tui.js';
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
export function formatDelivery(receipt: Awaited<ReturnType<typeof remoteSteer>>) {
  return [
    deliveryLabels[receipt.status ?? 'accepted'],
    receipt.memberId,
    receipt.agentSessionId,
    receipt.commandId,
  ]
    .filter(Boolean)
    .join(' · ');
}
export async function runRemoteRepl(transport: RemoteHostTransport, initialSession?: string) {
  const { info, status, boardUrl } = await connectRemoteHost(transport);
  const writable = info.member.role !== 'observer';
  const can = (type: string) => info.capabilities.includes(type);
  const guidance = writable ? '远程协作 · 输入 /help 查看可用命令。' : readOnly;
  const profile = status.profiles?.find(
    ({ name }) => name === (status.selectedProfile ?? status.defaultProfile),
  );
  const modelId = profile?.modelId ?? status.modelId;
  let memberInfo = info;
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
    ...(writable && info.capabilities.includes('run.steer')
      ? [
          { command: '/steer', takesArgs: true, summary: '向当前代理发送纠偏' },
          { command: '/followup', takesArgs: true, summary: '基于当前子线程另建后续任务' },
        ]
      : []),
    ...(writable && info.capabilities.includes('session.create')
      ? [{ command: '/new', takesArgs: true, summary: '创建并打开会话' }]
      : []),
    ...(writable && info.capabilities.includes('session.btw')
      ? [{ command: '/btw', takesArgs: true, summary: '私下询问当前代理' }]
      : []),
    ...(can('tool.approval.resolve')
      ? [
          { command: '/approve', takesArgs: true, summary: '批准指定审批 ID' },
          { command: '/deny', takesArgs: true, summary: '拒绝指定审批 ID' },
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
    ...(boardUrl ? [{ command: '/board', summary: '显示远程看板地址' }] : []),
    { command: '/exit', summary: '断开连接' },
    { command: '/update', summary: '检查并安装本机 Saturn 更新' },
  ];
  const tui =
    process.stdin.isTTY && process.stdout.isTTY
      ? createOrbitalTui({
          hints,
          initialModel: {
            workdir: info.workspace.name + (writable ? ' · 远程协作' : ' · 远程只读'),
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
            statusHint: guidance,
          },
        })
      : undefined;
  const lines = tui ? undefined : createInterface({ input: process.stdin, crlfDelay: Infinity });
  const input = lines?.[Symbol.asyncIterator]();
  function print(value: string) {
    if (tui) tui.appendEntry('system', clean(value));
    else process.stdout.write(clean(value) + '\n');
  }
  let observer: AbortController | undefined;
  let observing: Promise<void> | undefined;
  const cursors = new Map<string, string>();
  let sessionId: string | undefined;
  let agentId: string | undefined;
  let runId: string | undefined;
  let history: ReturnType<typeof createSessionHistoryLoader> | undefined;
  let view = 0;
  let selection: Promise<void> | undefined;
  let targetReady = true;
  const agents = new Map<string, string>();
  const approvalCalls = new Map<string, string>();
  const reportedApprovals = new Set<string>();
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
    tui?.updateTelemetry({ statusHint: '运行状态 · ' + status });
    if (scheduledUpdate?.runId === id && isTerminalRunStatus(status)) {
      readyUpdate = scheduledUpdate.plan;
      tui?.leave();
    }
  }
  function pending(
    approvalId: string,
    toolCallId: string,
    toolName: string,
    operator?: RunProgressApproval['operator'],
    memberId?: string,
  ) {
    if (!operator) approvalCalls.set(approvalId, toolCallId);
    syncCollaboration();
    if (reportedApprovals.has(approvalId)) return;
    reportedApprovals.add(approvalId);
    print(
      operator
        ? renderOperatorRequest(approvalId, operator, memberId, can('operator.respond'))
        : '待审批 · ' + toolName + ' · ' + approvalId,
    );
  }
  function decided(approvalId: string, approved: boolean, decidedBy: string, operator = false) {
    approvalCalls.delete(approvalId);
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
    print(status + ' · ' + decidedBy + ' · ' + approvalId);
  }
  async function stop() {
    observer?.abort();
    await observing;
  }
  async function follow(id: string, after: string) {
    await stop();
    const controller = new AbortController();
    observer = controller;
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
          print('正在重连 · 游标 ' + frame.cursor);
          return;
        }
        if (frame.result.cursor) cursors.set(id, frame.result.cursor);
        if (frame.result.status) showStatus(id, frame.result.status);
        if (frame.result.pendingApprovals !== undefined) {
          const active = new Set(frame.result.pendingApprovals.map(({ approvalId }) => approvalId));
          for (const id of approvalCalls.keys()) if (!active.has(id)) approvalCalls.delete(id);
          for (const approval of frame.result.pendingApprovals)
            pending(
              approval.approvalId,
              approval.toolCallId,
              approval.toolName,
              approval.operator,
              approval.memberId,
            );
          syncCollaboration();
        }
        for (const event of frame.result.events ?? []) {
          if (
            (event.type === 'tool.approval.resolved' || event.type === 'operator.resolved') &&
            typeof event.approvalId === 'string' &&
            typeof event.approved === 'boolean' &&
            typeof event.decidedBy === 'string'
          ) {
            decided(event.approvalId, event.approved, event.decidedBy, event.type === 'operator.resolved');
            continue;
          }
          if (event.type === 'operator.requested') continue;
          for (const item of event.undelivered ?? []) {
            if (!agentId || agentId === item.agentSessionId)
              print(['未送达', item.memberId, item.agentSessionId, item.commandId].join(' · '));
          }
          if (agentId && event.agentSessionId !== agentId) continue;
          if (event.deliveryStatus && event.deliveryStatus in deliveryLabels)
            print(
              deliveryLabels[event.deliveryStatus as keyof typeof deliveryLabels] +
                ' · ' +
                (event.memberId ?? 'main') +
                ' · ' +
                (event.agentSessionId ?? ''),
            );
          const actor = event.actor;
          if (
            event.type === 'message.user.added' &&
            actor &&
            typeof actor === 'object' &&
            'name' in actor &&
            typeof actor.name === 'string'
          ) {
            print('[' + actor.name + '] → ' + (event.memberId ?? 'main') + ' · ' + event.text);
            continue;
          }
          const rendered = renderProgressEvent(event);
          if (rendered) print(rendered);
        }
      },
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted && isTerminalRunStatus(result.status)) showStatus(id, result.status);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) print(error.message);
      })
      .finally(() => {
        if (observer === controller) observer = undefined;
        if (scheduledUpdate?.runId === id && !readyUpdate) {
          scheduledUpdate = undefined;
          print('Run 尚未结束。任务完成后可重新运行 /update。');
        }
      });
  }
  async function open(id: string, member?: string) {
    const generation = ++view;
    targetReady = false;
    history?.close();
    await stop();
    const session = await sendHostCommand(transport, { type: 'session.query', sessionId: id });
    if (generation !== view) return;
    const nextRun = session.latestRun?.id;
    const nextAgents = new Map<string, string>();
    if (nextRun) {
      const team = await sendHostCommand(transport, { type: 'team.query', runId: nextRun }).catch(
        (error: unknown) => {
          if (error instanceof CliError && error.code === 'TEAM_NOT_FOUND') return { members: [] };
          throw error;
        },
      );
      if (generation !== view) return;
      for (const item of team.members) nextAgents.set(item.id, item.agentSessionId);
      tui?.updateTelemetry({
        satellites: team.members.map((m) => ({
          id: m.id,
          role: m.id === 'main' ? 'main' : 'worker',
          status: m.status,
        })),
      });
    }
    if (member && member !== 'main' && !nextAgents.has(member)) throw new CliError('INVALID_TARGET');
    sessionId = session.id;
    runId = nextRun;
    agentId = member
      ? member === 'main'
        ? undefined
        : nextAgents.get(member)
      : session.member?.agentSessionId;
    targetReady = true;
    agents.clear();
    approvalCalls.clear();
    syncCollaboration();
    reportedApprovals.clear();
    observedRunId = undefined;
    for (const [key, value] of nextAgents) agents.set(key, value);
    tui?.clearEntries();
    tui?.updateTelemetry({
      sessionId,
      teamMember: member ?? session.member?.id ?? 'main',
      statusHint: guidance,
    });
    history = createSessionHistoryLoader(
      transport,
      { sessionId, ...(agentId ? { agentSessionId: agentId } : {}) },
      {
        onPage(messages) {
          const entries = messages.map((m) => ({
            kind: 'system' as const,
            text: clean('[' + (m.actor?.name ?? m.role) + '] ' + m.text),
            key: historyEntryKey(m),
          }));
          if (tui) tui.prependHistory(entries);
          else for (const entry of entries) print(entry.text);
        },
        onMessage(message, text) {
          if (tui)
            tui.setEntry(
              { kind: 'system', text: clean('[' + (message.actor?.name ?? message.role) + '] ' + text) },
              historyEntryKey(message),
            );
          else print(text.slice(message.text.length));
        },
        onError(error) {
          print(error instanceof Error ? error.message : '历史加载失败');
        },
      },
    );
    await history.load();
    if (generation !== view) return;
    if (runId) {
      const run = await sendHostCommand(transport, { type: 'run.query', runId });
      if (generation !== view) return;
      showStatus(runId, run.status);
      for (const { call, approval, memberId } of run.tools ?? []) {
        if (approval?.status === 'pending')
          pending(approval.request.approvalId, call.id, call.toolName, approval.request.operator, memberId);
        else if (approval?.decision?.approved !== undefined && approval.decision.decidedBy)
          decided(
            approval.request.approvalId,
            approval.decision.approved,
            approval.decision.decidedBy,
            Boolean(approval.request.operator),
          );
      }
      for (const receipt of (run.deliveries ?? [])
        .filter((d) => !agentId || d.agentSessionId === agentId)
        .slice(-20)) {
        const name = 'name' in receipt.actor ? receipt.actor.name : receipt.actor.id;
        print(
          '[' +
            name +
            '] ' +
            [
              deliveryLabels[receipt.status],
              receipt.memberId,
              receipt.agentSessionId,
              receipt.commandId,
            ].join(' · '),
        );
      }
    }
    if (
      generation === view &&
      runId &&
      ['running', 'created', 'paused', 'cancelling'].includes(session.latestRun!.status)
    )
      await follow(runId, history.through ?? '0');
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
  const report = (e: Error) => print(e.message);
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
  tui?.onDetach(() => observer?.abort());
  tui?.onInterrupt?.(() => observer?.abort());
  try {
    print(guidance + ' ' + info.member.name + ' · ' + info.workspace.name);
    if (initialSession) await open(initialSession);
    else await sessions();
    while (!readyUpdate) {
      const line = tui ? await tui.waitForSubmission() : ((await input!.next()).value as string | undefined);
      if (line === null || line === undefined) break;
      const [cmd, arg, ...extra] = line.trim().split(/\s+/);
      try {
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
        await selection;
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
          const toolCallId = arg && approvalCalls.get(arg);
          if (!toolCallId || extra.length) throw new CliError('INVALID_TARGET');
          const approved = cmd === '/approve';
          const result = await sendHostCommand(transport, {
            type: 'tool.approval.resolve',
            decision: {
              approvalId: arg,
              toolCallId,
              approved,
              reason: approved ? 'Approved from remote TUI' : 'Denied from remote TUI',
            },
          });
          if (result.outcome === 'already_processed')
            print('审批已处理 · ' + result.decidedBy + ' · ' + (result.approved ? '已批准' : '已拒绝'));
          else decided(arg, result.approved!, result.decidedBy!);
          continue;
        }
        if (cmd === '/cancel' || cmd === '/resume') {
          const type = cmd === '/cancel' ? 'run.cancel' : 'run.resume';
          if (!can(type)) throw new CliError('REMOTE_FORBIDDEN');
          const id = arg ?? runId;
          if (!id || extra.length) throw new CliError('INVALID_TARGET');
          if (type === 'run.cancel') {
            await sendHostCommand(transport, { type, runId: id, reason: 'Cancelled from remote TUI' });
            print('已请求取消 · ' + id);
          } else {
            const result = await sendHostCommand(transport, { type, runId: id });
            print('已请求恢复 · ' + result.runId);
            await follow(result.runId, cursors.get(result.runId) ?? '0');
          }
          continue;
        }
        if (
          !targetReady &&
          (cmd === '/steer' || cmd === '/btw' || cmd === '/followup' || !cmd?.startsWith('/'))
        )
          throw new CliError('INVALID_TARGET');
        if (writable && cmd === '/new' && arg && info.capabilities.includes('session.create')) {
          const { sessionId: created } = await sendHostCommand(transport, {
            type: 'session.create',
            workspaceId: info.workspace.workspaceId,
            title: line.trim().slice(5),
          });
          await open(created);
          continue;
        }
        if (writable && cmd === '/btw' && arg && sessionId && info.capabilities.includes('session.btw')) {
          const { answer } = await sendHostCommand(transport, {
            type: 'session.btw',
            sessionId,
            ...(agentId ? { agentSessionId: agentId } : {}),
            question: line.trim().slice(5),
          });
          print('私下回答 · ' + (agentId ?? 'main') + '\n' + answer);
          continue;
        }
        if (writable && cmd && (cmd === '/steer' || cmd === '/followup' || !cmd.startsWith('/'))) {
          if (!sessionId && !cmd.startsWith('/')) {
            const created = await sendHostCommand(transport, {
              type: 'session.create',
              workspaceId: info.workspace.workspaceId,
              title: line.trim().slice(0, 100),
            });
            await open(created.sessionId);
          }
          const content = cmd.startsWith('/') ? line.trimStart().slice(cmd.length + 1) : line;
          if (!content.trim() || !sessionId) throw new CliError('INVALID_COMMAND');
          if (cmd === '/steer' && runId)
            print(
              formatDelivery(
                await remoteSteer(transport, runId, content, agentId ? { agentSessionId: agentId } : {}),
              ),
            );
          else if (cmd === '/followup' && agentId && runId) {
            const result = await sendHostCommand(transport, {
              type: 'agent.followup',
              runId,
              agentSessionId: agentId,
              content,
            });
            print('后续任务 · ' + result.runId);
            await open(sessionId);
          } else if (!cmd.startsWith('/') && agentId && runId)
            print(
              formatDelivery(
                await sendHostCommand(transport, {
                  type: 'agent.message',
                  runId,
                  agentSessionId: agentId,
                  content,
                }),
              ),
            );
          else if (!cmd.startsWith('/') && !agentId) {
            const result = await sendHostCommand(transport, {
              type: 'run.submit',
              input: {
                workspaceId: info.workspace.workspaceId,
                sessionId,
                content: [{ type: 'text', text: content }],
              },
            });
            print('已提交 · main · ' + result.runId);
            await open(sessionId);
          } else throw new CliError('INVALID_TARGET');
          continue;
        }
        if (extra.length) {
          print(readOnly);
          continue;
        }
        if (cmd === '/sessions') await sessions();
        else if (cmd === '/open' && arg) await open(arg);
        else if (cmd === '/agents') {
          if (runId) {
            const team = await sendHostCommand(transport, { type: 'team.query', runId });
            for (const m of team.members) agents.set(m.id, m.agentSessionId);
          }
          print(['main', ...Array.from(agents.keys()).filter((id) => id !== 'main')].join('\n'));
        } else if (cmd === '/agent' && arg && sessionId) await open(sessionId, arg);
        else if (cmd === '/follow' && (arg ?? runId)) {
          const id = (arg ?? runId)!;
          await follow(id, cursors.get(id) ?? '0');
        } else if (cmd === '/board' && boardUrl) print(boardUrl);
        else if (cmd === '/help') print(hints.map((h) => h.command + '  ' + h.summary).join('\n'));
        else print(writable ? '命令或目标无效。输入 /help 查看可用命令。' : readOnly);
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
