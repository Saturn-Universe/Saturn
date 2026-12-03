import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { createSessionHistoryLoader, historyEntryKey } from './session-history.js';
import { CliError } from './cli-diagnostics.js';
import { attach } from './attach.js';
import { sendHostCommand } from './host-command.js';
import { connectRemoteHost } from './repl-host.js';
import type { RemoteHostTransport } from './remote-http.js';
import { renderProgressEvent } from './renderer.js';
import { createOrbitalTui } from './tui.js';
import { stripAnsi } from './terminal-text.js';

const readOnly = '远程只读 · 可以查看会话、代理和运行进度。';
const clean = (value: string) => stripAnsi(value).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');

export async function runRemoteRepl(transport: RemoteHostTransport, initialSession?: string) {
  const { info, status, boardUrl } = await connectRemoteHost(transport);
  const hints = [
    { command: '/sessions', summary: '列出会话' },
    { command: '/open', takesArgs: true, summary: '打开会话 ID' },
    { command: '/agents', summary: '列出会话中的代理' },
    { command: '/agent', takesArgs: true, summary: '切换到指定代理或 main' },
    { command: '/follow', takesArgs: true, summary: '从上次游标继续观察运行' },
    ...(boardUrl ? [{ command: '/board', summary: '显示远程看板地址' }] : []),
    { command: '/exit', summary: '断开连接' },
  ];
  const tui =
    process.stdin.isTTY && process.stdout.isTTY
      ? createOrbitalTui({
          hints,
          initialModel: {
            workdir: info.workspace.name + ' · 远程只读',
            hostPhase: 'attached',
            profileLabel: info.member.name,
            credReady: true,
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
            statusHint: readOnly,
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
  const agents = new Map<string, string>();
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
      },
      (frame) => {
        if (controller.signal.aborted) return;
        if (!frame.ok) {
          print('正在重连 · 游标 ' + frame.cursor);
          return;
        }
        if (frame.result.cursor) cursors.set(id, frame.result.cursor);
        for (const event of frame.result.events ?? []) {
          if (agentId && event.agentSessionId !== agentId) continue;
          const rendered = renderProgressEvent(event);
          if (rendered) print(rendered);
        }
      },
      controller.signal,
    )
      .then(() => {})
      .catch((error: Error) => {
        if (!controller.signal.aborted) print(error.message);
      });
  }
  async function open(id: string, member?: string) {
    const generation = ++view;
    history?.close();
    await stop();
    const session = await sendHostCommand(transport, { type: 'session.query', sessionId: id });
    if (generation !== view) return;
    sessionId = session.id;
    runId = session.latestRun?.id;
    agentId = session.member?.agentSessionId;
    agents.clear();
    if (runId) {
      const team = await sendHostCommand(transport, { type: 'team.query', runId }).catch((error: unknown) => {
        if (error instanceof CliError && error.code === 'TEAM_NOT_FOUND') return { members: [] };
        throw error;
      });
      if (generation !== view) return;
      for (const item of team.members) agents.set(item.id, item.agentSessionId);
      tui?.updateTelemetry({
        satellites: team.members.map((m) => ({
          id: m.id,
          role: m.id === 'main' ? 'main' : 'worker',
          status: m.status,
        })),
      });
    }
    if (member && member !== 'main') {
      agentId = agents.get(member);
      if (!agentId) {
        print('代理不存在。');
        return;
      }
    }
    tui?.clearEntries();
    tui?.updateTelemetry({
      sessionId,
      teamMember: member ?? session.member?.id ?? 'main',
      statusHint: readOnly,
    });
    history = createSessionHistoryLoader(
      transport,
      { sessionId, ...(agentId ? { agentSessionId: agentId } : {}) },
      {
        onPage(messages) {
          const entries = messages.map((m) => ({
            kind: 'system' as const,
            text: clean('[' + m.role + '] ' + m.text),
            key: historyEntryKey(m),
          }));
          if (tui) tui.prependHistory(entries);
          else for (const entry of entries) print(entry.text);
        },
        onMessage(message, text) {
          if (tui)
            tui.setEntry(
              { kind: 'system', text: clean('[' + message.role + '] ' + text) },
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
    if (
      generation === view &&
      runId &&
      ['running', 'created', 'cancelling'].includes(session.latestRun!.status)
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
  tui?.onOlderHistory(() => void history?.load());
  tui?.onSelectSatellite?.((member) => {
    if (sessionId) void open(sessionId, member).catch(report);
  });
  tui?.onDetach(() => observer?.abort());
  tui?.onInterrupt?.(() => observer?.abort());
  try {
    print(readOnly + ' ' + info.member.name + ' · ' + info.workspace.name);
    if (initialSession) await open(initialSession);
    else await sessions();
    for (;;) {
      const line = tui ? await tui.waitForSubmission() : ((await input!.next()).value as string | undefined);
      if (line === null || line === undefined) break;
      const [cmd, arg, ...extra] = line.trim().split(/\s+/);
      try {
        if (cmd === '/exit' || cmd === '/quit') break;
        if (extra.length) {
          print(readOnly);
          continue;
        }
        if (cmd === '/sessions') await sessions();
        else if (cmd === '/open' && arg) await open(arg);
        else if (cmd === '/agents')
          print(['main', ...Array.from(agents.keys()).filter((id) => id !== 'main')].join('\n'));
        else if (cmd === '/agent' && arg && sessionId) await open(sessionId, arg);
        else if (cmd === '/follow' && (arg ?? runId)) {
          const id = (arg ?? runId)!;
          await follow(id, cursors.get(id) ?? '0');
        } else if (cmd === '/board' && boardUrl) print(boardUrl);
        else if (cmd === '/help') print(hints.map((h) => h.command + '  ' + h.summary).join('\n'));
        else print(readOnly + ' 输入 /help 查看可用命令。');
      } catch (error) {
        report(error as Error);
      }
    }
  } finally {
    view++;
    history?.close();
    await stop();
    lines?.close();
    tui?.leave();
  }
}
