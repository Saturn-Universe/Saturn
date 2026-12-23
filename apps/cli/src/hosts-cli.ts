import { setTimeout as delay } from 'node:timers/promises';
import { gte, lt, valid } from 'semver';
import { isTerminalRunStatus, workspaceHashKey, type HostStatusSnapshot } from '@saturn-universe/protocol';
import { CliError, CommandError, UsageError } from './cli-diagnostics.js';
import { discoverHosts, type HostProcess } from './host-discovery.js';
import { sendHostCommand } from './host-command.js';
import { stringDisplayWidth } from './terminal-text.js';
import { SATURN_CLI_VERSION } from './version.js';
import { cliDisplay, cleanText, idleDescription } from './cli-display.js';

type Action = 'list' | 'stop' | 'prune';
type Selection = { action: Action; pid?: number; preview: boolean };
type State = 'busy' | 'attached' | 'idle' | 'legacy' | 'unavailable' | 'ambiguous';
type Outcome =
  | 'candidate'
  | 'protected'
  | 'skipped'
  | 'busy'
  | 'changed'
  | 'stopped'
  | 'unconfirmed'
  | 'unsupported';
type HostRow = HostProcess & {
  state: State;
  version?: string;
  outdated?: boolean;
  mode?: string;
  epoch?: number;
  terminals?: number;
  outcome?: Outcome;
  lastActivityAt?: string;
  idleBlocker?: NonNullable<HostStatusSnapshot['idleBlocker']>;
  idleTimeoutMs?: number;
  idleWal?: NonNullable<HostStatusSnapshot['idleWal']>;
};
const timeoutMs = 1600;

export function selectHosts(args: string[]): Selection {
  const [action = 'list', target] = args;
  if (action === 'list' && args.length <= 1) return { action, preview: false };
  if (action === 'prune' && args.length <= 2 && (!target || target === '--yes' || target === '--dry-run'))
    return { action, preview: target !== '--yes' };
  if (action === 'stop' && args.length === 2 && /^[1-9]\d{0,9}$/.test(target!))
    return { action, pid: Number(target), preview: false };
  throw new UsageError('用法：saturn hosts [list | stop PID | prune [--yes]] [--json]');
}

function describe(item: HostProcess, status: HostStatusSnapshot): HostRow {
  const version = typeof status.hostVersion === 'string' ? status.hostVersion : '';
  const outdated = !!valid(version) && !!valid(SATURN_CLI_VERSION) && lt(version, SATURN_CLI_VERSION);
  const terminals = typeof status.terminalCount === 'number' ? status.terminalCount : undefined;
  const state =
    status.hostPid !== undefined && status.hostPid !== item.pid
      ? 'ambiguous'
      : status.activeWork === true || (status.idleBlocker && status.idleBlocker !== 'terminal')
        ? 'busy'
        : terminals
          ? 'attached'
          : status.activeWork === false && terminals === 0 && status.hostPid === item.pid
            ? 'idle'
            : 'legacy';
  return {
    ...item,
    version,
    outdated,
    epoch: status.epoch,
    mode: status.activeMode.ref,
    state,
    ...(terminals !== undefined && { terminals }),
    ...(status.lastActivityAt && { lastActivityAt: status.lastActivityAt }),
    ...(status.idleBlocker && { idleBlocker: status.idleBlocker }),
    ...(status.idleTimeoutMs && { idleTimeoutMs: status.idleTimeoutMs }),
    ...(status.idleWal && { idleWal: status.idleWal }),
  };
}

// Old Hosts have no activity flag. Ask only when stopping, never when
// listing. A partial scan must not count as an idle verdict.
async function legacyIdle(root: string) {
  for (let offset = 0; offset < 1000; offset += 50) {
    const sessions = await sendHostCommand(root, { type: 'session.list', limit: 50, offset }, { timeoutMs });
    if (sessions.some((s) => (s.runCount || s.latestRunId) && !isTerminalRunStatus(s.latestRunStatus)))
      return false;
    if (sessions.length < 50) return true;
  }
  return false;
}

async function stop(row: HostRow, status: HostStatusSnapshot): Promise<Outcome> {
  const { root, pid } = row;
  try {
    if (row.state === 'legacy' && !(await legacyIdle(root))) return 'busy';
    // The Host serializes the last idle check with task admission. A
    // replaced instance cannot inherit an older shutdown request.
    await sendHostCommand(
      root,
      {
        type: 'host.shutdown',
        expectedEpoch: status.epoch,
        ifIdle: true,
        ...(status.hostPid === pid && { unattendedPid: pid }),
      },
      { timeoutMs: 4000 },
    );
    for (let i = 0; i < 12; i++) {
      await delay(100);
      try {
        const current = await sendHostCommand(root, { type: 'host.status' }, { timeoutMs: 400 });
        if (current.epoch !== status.epoch) return 'changed';
      } catch (error) {
        if (error instanceof CliError && error.code === 'HOST_UNAVAILABLE') return 'stopped';
        return 'unconfirmed';
      }
    }
  } catch (error) {
    if (error instanceof CliError) {
      if (error.code === 'HOST_EPOCH_MISMATCH') return 'changed';
      if (['HOST_ACTIVE_RUNS', 'HOST_BUSY', 'SESSION_BUSY'].includes(error.code)) return 'busy';
    }
  }
  return 'unconfirmed';
}

export async function manageHosts(args: string[], protectedRoot?: string) {
  const selection = selectHosts(args);
  const all = await discoverHosts();
  const targets = all.filter((h) => selection.pid === undefined || selection.pid === h.pid);
  if (selection.pid && !targets.length)
    throw new CommandError('HOST_NOT_FOUND', '未找到该 PID 对应的本地 Saturn Host。');
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  for (const h of all) {
    const key = workspaceHashKey(h.root);
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  const hosts: HostRow[] = [];
  async function inspect(h: HostProcess): Promise<HostRow> {
    const key = workspaceHashKey(h.root);
    if (duplicates.has(key)) return { ...h, state: 'ambiguous' };
    let status: HostStatusSnapshot;
    try {
      status = await sendHostCommand(h.root, { type: 'host.status' }, { timeoutMs });
    } catch {
      return { ...h, state: 'unavailable' };
    }
    const row = describe(h, status);
    if (selection.action === 'list') return row;
    if (protectedRoot && key === workspaceHashKey(protectedRoot)) row.outcome = 'protected';
    else if (!row.version || !valid(row.version) || !gte(row.version, '0.1.4')) row.outcome = 'unsupported';
    else if (
      (selection.action === 'prune' && (!row.outdated || row.state === 'legacy')) ||
      !['idle', 'legacy'].includes(row.state)
    )
      row.outcome = 'skipped';
    else row.outcome = selection.preview ? 'candidate' : await stop(row, status);
    return row;
  }
  for (let i = 0; i < targets.length; i += 4)
    hosts.push(...(await Promise.all(targets.slice(i, i + 4).map(inspect))));
  return { ...selection, cliVersion: SATURN_CLI_VERSION, hosts };
}

export function formatHosts(
  result: Awaited<ReturnType<typeof manageHosts>>,
  tui = false,
  ui = cliDisplay(!tui && !!process.stdout.isTTY),
) {
  const { hosts, action, preview } = result;
  const cmd = tui ? '/hosts' : 'saturn hosts';
  const lines = [ui.title('Hosts', hosts.length + '  ·  CLI ' + result.cliVersion), ''];
  const states: Record<State, string> = {
    busy: 'Busy',
    idle: 'Idle',
    legacy: 'Legacy',
    attached: 'Attached',
    unavailable: 'Offline',
    ambiguous: 'Unverified',
  };
  const outcomes: Record<Outcome, string> = {
    candidate: '待检查',
    protected: '当前 TUI',
    skipped: '已跳过',
    busy: '有任务或连接',
    changed: '实例已变更',
    stopped: '已停止',
    unconfirmed: '未确认',
    unsupported: '版本不支持安全关闭',
  };
  const compact = ui.width < 68;
  const pidWidth = Math.max(8, ...hosts.map((row) => String(row.pid).length + 6));
  for (const row of hosts) {
    const label = row.outcome === 'stopped' ? 'Stopped' : states[row.state];
    const tag = row.outdated ? '  ↑' : '';
    const mode = row.mode ? '  ' + cleanText(row.mode) : '';
    const outcome = row.outcome && row.outcome !== 'stopped' ? '  ·  ' + outcomes[row.outcome] : '';
    const tone =
      row.state === 'idle' || row.outcome === 'stopped'
        ? 'status.success'
        : row.state === 'unavailable'
          ? 'status.error'
          : 'accent';
    const pid = 'PID ' + row.pid;
    const heading =
      '  ' + ui.paint(tone, '● ' + label.padEnd(11)) + ui.paint('secondary', pid.padEnd(pidWidth));
    const version = cleanText(row.version || '—');
    const detail = version + ui.paint('accent', tag) + ui.paint('muted', mode) + outcome;
    if (compact || 15 + pidWidth + stringDisplayWidth(version + tag + mode + outcome) > ui.width)
      lines.push(heading.trimEnd(), '    ' + detail);
    else lines.push(heading + detail);
    if (row.lastActivityAt)
      lines.push('    最近活动 ' + cleanText(row.lastActivityAt) + '  ·  ' + idleDescription(row));
    lines.push('    ' + ui.pathText(row.root));
  }
  if (!hosts.length) lines.push('  当前系统没有发现 Saturn Host。');
  else {
    lines.push('');
    if (hosts.some((h) => h.outdated)) lines.push(ui.paint('muted', '  ↑  低于当前 CLI 版本'));
    if (hosts.some((h) => h.state === 'legacy'))
      lines.push(ui.paint('muted', '  Legacy  连接数未知，批量清理会跳过。'));
    if (preview)
      lines.push(
        hosts.some((h) => h.outcome === 'candidate')
          ? '  仅预览。确认清理请运行 ' + ui.paint('secondary', cmd + ' prune --yes')
          : '  仅预览。没有可批量清理的 Host。',
      );
    else if (action === 'list')
      lines.push(
        '  ' +
          ui.paint('secondary', cmd + ' stop <PID>') +
          '  停止空闲实例' +
          (ui.width < 68 ? '\n  ' : '    ') +
          ui.paint('secondary', cmd + ' prune') +
          '  预览清理',
      );
  }
  return lines.join('\n');
}

export async function runHosts(args: string[], json: boolean) {
  const report = await manageHosts(args.filter((a) => a !== '--json'));
  const failed = report.hosts.some((h) =>
    report.action === 'stop' ? h.outcome !== 'stopped' : h.outcome === 'unconfirmed',
  );
  if (json && failed)
    throw new CommandError('HOST_STOP_FAILED', 'Host 未确认停止，请运行 saturn hosts 查看当前状态。');
  process.stdout.write((json ? JSON.stringify({ ok: true, result: report }) : formatHosts(report)) + '\n');
  if (failed) process.exitCode = 1;
}
