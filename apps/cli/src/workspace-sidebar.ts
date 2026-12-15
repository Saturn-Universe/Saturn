import type { HostSandboxStatus, TodoItem } from '@saturn-universe/protocol';
import type { ChangedFile } from './workspace-changes.js';
interface Overview {
  sidebar?: Sidebar;
  changedFiles?: readonly ChangedFile[];
  selectedFile?: string | undefined;
  workdir: string;
  hyperlinks?: boolean | undefined;
  boardUrl?: string | undefined;
  mainTurn?: { ordinal: number } | undefined;
  stepCount?: number | undefined;
  sandbox?: HostSandboxStatus | undefined;
  todos: readonly TodoItem[];
  activeRun: boolean;
  teamMember?: string | undefined;
}
import { tintRow } from './tui-theme.js';
import {
  type TerminalPainter,
  stringDisplayWidth,
  truncateDisplay,
  truncateMiddle,
  truncateDisplayPath,
  terminalHyperlinkTarget,
  padEndDisplay,
} from './terminal-text.js';
import { prevCharOffset } from './composer.js';

export type Zone = 'agents' | 'files' | 'todos';
type Hit = {
  zone?: Zone | 'workspace';
  header?: boolean;
  memberId?: string;
  file?: string;
  boardUrl?: string;
  at?: number;
  filter?: boolean;
  offset?: number;
  cap?: number;
  total?: number;
  activeIndex?: number;
  colStart?: number;
  colEnd?: number;
};
export type SidebarItem = Hit & { row: number; colStart: number; colEnd: number };
export class Sidebar {
  focus: Zone | undefined;
  full: Zone | undefined;
  follow: Zone | undefined;
  index = 0;
  offset = { agents: 0, files: 0, todos: 0 };
  private saved: typeof this.offset | undefined;
  filter = '';
  info = false;
  private targets: readonly SidebarItem[] = [];

  update(items: readonly SidebarItem[]) {
    this.targets = items;
    for (const t of items)
      if (t.header && t.offset !== undefined && t.zone && t.zone !== 'workspace') {
        this.offset[t.zone] = t.offset;
        if (t.zone === this.focus) this.index = Math.max(0, Math.min(this.index, (t.total ?? 0) - 1));
      }
    this.follow = undefined;
  }
  section(zone: Zone) {
    return this.targets.find((t) => t.header && t.zone === zone);
  }
  close() {
    if (this.saved) this.offset = this.saved;
    this.saved = undefined;
    this.full = this.focus = this.follow = undefined;
    this.filter = '';
  }
  open(zone: Zone, full = false) {
    const t = this.section(zone),
      i = t?.activeIndex ?? -1,
      top = this.offset[zone];
    if (this.focus !== zone) this.index = i >= top && i < top + (t?.cap ?? 0) ? i : top;
    if (full && !this.saved) this.saved = { ...this.offset };
    this.focus = this.follow = zone;
    this.full = full ? zone : undefined;
    this.filter = '';
  }
  scroll(t: SidebarItem, direction: number) {
    const z = t.zone;
    if (!z || z === 'workspace' || !t.total || !t.cap) return;
    const start = (this.offset[z] = Math.max(
      0,
      Math.min(t.total - t.cap, this.offset[z] + direction * Math.min(3, t.cap)),
    ));
    if (z === this.focus) this.index = Math.max(start, Math.min(start + t.cap - 1, this.index));
  }
  type(input: string) {
    if (!this.full) return;
    this.filter = clean(input).slice(-100);
    this.index = this.filter ? 0 : (this.saved?.[this.full] ?? 0);
    this.offset[this.full] = this.index;
    this.follow = this.full;
  }
  key(name: string, text: string): SidebarItem | undefined {
    const z = this.focus;
    if (!z) return;
    const t = this.section(z);
    if (name === 'escape' || name === 'left') {
      if (this.filter && name === 'escape') this.type('');
      else this.close();
    } else if (name === 'tab' && !this.full && this.section('files'))
      this.open(z === 'files' ? 'agents' : 'files');
    else if (!this.full && (name === 'right' || text === '/')) this.open(z, true);
    else if (name === 'return' || name === 'enter')
      return this.targets.find((r) => r.zone === z && r.at === this.index);
    else if (this.full && name === 'backspace')
      this.type(this.filter.slice(0, prevCharOffset(this.filter, this.filter.length)));
    else if (this.full && text && !/[\p{Cc}]/u.test(text)) this.type(this.filter + text);
    else if (t?.total && t.cap) {
      const delta: Record<string, number> = {
        up: -1,
        down: 1,
        pageup: -t.cap,
        pagedown: t.cap,
        home: -t.total,
        end: t.total,
      };
      this.index = Math.max(0, Math.min(t.total - 1, this.index + (delta[name] ?? 0)));
      this.follow = z;
    }
    return;
  }
}
function clean(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}
function fitCell(text: string, n: number) {
  return padEndDisplay(truncateDisplay(text, Math.max(0, n)), Math.max(n, 0));
}

export function renderOverview<OrbitalSatellite extends { id: string; role: string; status: string }>(
  m: Overview,
  tree: readonly { sat: OrbitalSatellite; branch: string }[],
  w: number,
  h: number,
  p: TerminalPainter,
  x: number,
  status: (a: OrbitalSatellite) => { label: string; state: string },
) {
  const lines: string[] = [],
    targets: SidebarItem[] = [],
    s = m.sidebar ?? new Sidebar(),
    dim = p.dim,
    gold = p.gold,
    cyan = p.cyan,
    bold = p.whiteBold;
  const W = w - 4,
    cur = m.teamMember || 'main',
    full = s.full;
  function row(str = '', hit: Hit | null = null) {
    if (lines.length >= h) return;
    if (hit) targets.push({ row: lines.length + 1, colStart: x, colEnd: x + w - 1, ...hit });
    lines.push(fitCell(str, w));
  }
  function pair(left: string, right = '') {
    return fitCell(left, W - stringDisplayWidth(right)) + right;
  }
  function heading(title: string, num: string, zone: Zone, hit: Hit = {}) {
    const hot = s.focus === zone || full === zone;
    const label = (full === zone ? '‹ ' : '') + title;
    const gap = Math.max(0, W - stringDisplayWidth(label + num) - 2);
    row('  ' + (hot ? cyan : bold)(label) + ' ' + dim('─'.repeat(gap)) + ' ' + (hot ? cyan : dim)(num), {
      zone,
      header: true,
      ...hit,
    });
  }
  const allA = tree,
    allF = m.changedFiles ?? [];
  const items = { agents: allA, files: allF, todos: m.todos };
  const done = m.todos.filter((t) => t.status === 'completed').length;
  const now = m.todos.find((t) => t.status === 'in_progress') || m.todos[done] || m.todos.at(-1);

  const hasFiles = allF.length > 0;
  const wide = h >= 21,
    roomy = h >= 24;
  if (!full && h >= (hasFiles ? 10 : 8)) {
    const ws = { name: clean(m.workdir).split(/[\\/]/).filter(Boolean).at(-1) ?? '.' },
      info: Hit = { zone: 'workspace', header: true };
    const stamp = '第 ' + (m.mainTurn?.ordinal ?? '—') + ' 轮 · ' + (m.stepCount ?? 0) + ' 步';
    const sb = m.sandbox;
    const docker = sb?.fallbackActive
      ? p.yellow('⚠ ' + sb.backend + ' → host')
      : sb
        ? (sb.state === 'ready' ? p.green('● ') : p.red('● ')) +
          (sb.backend === 'native'
            ? dim('Native')
            : dim(sb.backend === 'docker' ? 'Docker' : sb.backend) + dim(' ×') + sb.activeContainers)
        : dim('本地环境');
    const board = m.hyperlinks && m.boardUrl && terminalHyperlinkTarget(m.boardUrl);
    const addr = board ? new URL(board).host : '';
    const linkHit = (start: number, end: number) => ({
      boardUrl: String(board),
      colStart: x + start,
      colEnd: x + end - 1,
    });
    const label = board ? 'Board ↗' : '';
    row(
      '  ' + bold('工作区') + ' ' + dim('─'.repeat(W - stringDisplayWidth(label) - 8)) + ' ' + cyan(label),
      info,
    );
    if (board && targets.length) {
      targets.at(-1)!.colEnd = x + W + 1 - 7;
      targets.push({ row: lines.length, ...linkHit(W + 2 - 7, W + 2) });
    }
    if (h >= 24 && !s.info) row();
    row('  ' + pair(gold('▎ ' + truncateMiddle(ws.name, W - stringDisplayWidth(docker) - 3)), docker), info);
    row('  ' + gold('▎ ') + dim(truncateDisplayPath(clean(m.workdir), W - 2)), info);
    row('  ' + gold('▎ ') + dim(stamp), info);
    if (s.info && board && h >= 13) {
      const host = cyan(truncateMiddle(addr, W - 5) + ' ↗');
      row('  ' + gold('▎ ') + host, linkHit(4, 4 + stringDisplayWidth(host)));
    }
    if (m.todos.length && h >= (hasFiles ? 12 : 10)) {
      const click: Hit = { header: true, zone: 'todos' },
        n = m.todos.length;
      const progress = done + ' / ' + n;
      if (h >= 18) row();
      const length = Math.max(2, W - 10 - progress.length);
      const filled = Math.round((length * done) / n);
      row(
        '  ' +
          bold('任务进度') +
          ' ' +
          p.green('━'.repeat(filled)) +
          dim('─'.repeat(length - filled)) +
          ' ' +
          dim(progress),
        click,
      );
      const slots = roomy || (wide && (!hasFiles || allA.length + allF.length < 10)) ? 3 : wide ? 2 : 1;
      const current = m.todos.indexOf(now!),
        start = Math.max(0, Math.min(n - slots, current - (slots === 3 ? 1 : 0)));
      for (let i = start; i < Math.min(n, start + slots); i++) {
        const t = m.todos[i]!,
          active = t.status === 'in_progress',
          past = t.status === 'completed';
        const mark = past ? p.green('✓') : active ? gold('▸') : dim('○');
        row('  ' + mark + ' ' + (active ? p.whiteBold : dim)(truncateMiddle(clean(t.content), W - 2)), click);
      }
    }
  }
  const short = h < 17;

  const room = h - lines.length - (short ? 0 : 1) - (hasFiles ? (short ? 2 : 3) : 1);
  const agentRows = hasFiles
    ? Math.min(allA.length, Math.max(1, Math.ceil(room * 0.5), room - allF.length))
    : room;
  function list(zone: Zone, count: number) {
    const agents = zone === 'agents',
      todos = zone === 'todos',
      files = zone === 'files';
    const name = agents ? '智能体' : todos ? '任务进度' : '变更文件';
    const filter = full ? s.filter.trim().toLowerCase() : '';
    const origin = items[zone],
      bucket = filter
        ? origin
            .map((item, i) => ({ item, i }))
            .filter(
              ({ item }) =>
                !filter ||
                ('sat' in item ? item.sat.id : 'path' in item ? item.path : item.content)
                  .toLowerCase()
                  .includes(filter),
            )
        : null;
    const total = bucket ? bucket.length : origin.length;
    const cap = Math.max(1, Math.min(count, total));
    let offset = Math.min(Math.max(0, total - cap), s.offset[zone]);
    const active = s.focus === zone;
    const activeIndex = agents
      ? allA.findIndex((a) => a.sat.id === cur)
      : files
        ? allF.findIndex((f) => f.path === m.selectedFile)
        : -1;
    const idx = active ? s.index : activeIndex;
    if (s.follow === zone && idx >= 0 && idx < total) {
      if (idx < offset) offset = idx;
      if (idx >= offset + cap) offset = idx - cap + 1;
    }
    const info = { offset, cap, total, activeIndex };
    const caption =
      total > cap
        ? offset + 1 + '–' + (offset + cap) + ' / ' + total
        : filter
          ? total + ' / ' + origin.length
          : String(total);
    const attention = agents ? allA.filter(({ sat }) => sat.status === 'waiting_approval').length : 0;
    heading(name, attention && W >= 31 ? attention + ' 待审批  ' + caption : caption, zone, info);
    if (full) {
      row(
        '  ' +
          cyan('⌕  ') +
          (s.filter
            ? truncateMiddle(s.filter, W - 5)
            : dim(files ? '输入路径或文件名' : agents ? '输入 Agent 名称' : '输入任务内容')) +
          cyan('▏'),
        { zone, ...info, filter: true },
      );
      row();
    }
    if (!total) row('  ' + dim('没有匹配项'));
    for (let j = offset; j < offset + cap && j < total; j++) {
      const i = bucket ? bucket[j]!.i : j,
        selected = active && s.index === j,
        shown = i === activeIndex;
      const hit: Hit = { zone, at: j, ...info };
      let left, right;
      if (agents) {
        const item = allA[i]!,
          a = item.sat,
          main = a.role === 'main';
        const { state, label } = status(a);
        const pending = state === 'approval' || a.status === 'waiting_approval';
        const glyph = main
          ? '◎ '
          : pending
            ? '! '
            : state === 'tool'
              ? '◆ '
              : state === 'thinking'
                ? '◌ '
                : '· ';
        right = (pending || (main && m.activeRun) ? gold : state === 'tool' ? cyan : dim)(
          truncateDisplay(clean(label), Math.min(12, W - 12)),
        );
        const prefix = item.branch.startsWith('│') || item.branch.startsWith(' ') ? '  ' : '';
        left =
          prefix +
          (main || pending ? gold : state === 'tool' ? cyan : dim)(glyph) +
          (shown ? gold : p.white)(
            truncateMiddle(clean(a.id), W - stringDisplayWidth(right + prefix + glyph) - 1),
          );
        hit.memberId = a.id;
      } else if (files) {
        const file = allF[i]!,
          item = { ...file, path: clean(file.path) };
        right =
          file.kind === 'untracked'
            ? p.green('新文件')
            : file.kind === 'binary'
              ? dim('二进制')
              : p.green('+' + item.added) + (item.removed ? ' ' + p.red('−' + item.removed) : '');
        const avail = W - 1 - stringDisplayWidth(right),
          filename = item.path.split('/').pop()!;
        const dir = item.path.slice(0, -filename.length);
        const rest = avail - stringDisplayWidth(filename);
        left =
          (rest > 2 ? dim(stringDisplayWidth(dir) <= rest ? dir : truncateMiddle(dir, rest)) : '') +
          (shown ? gold : p.white)(truncateMiddle(filename, avail));
        hit.file = file.path;
      } else {
        const todo = m.todos[i]!;
        left = truncateDisplay(
          (todo.status === 'completed'
            ? p.green('✓ ')
            : todo.status === 'in_progress'
              ? gold('▸ ')
              : dim('○ ')) + clean(todo.content),
          W,
        );
        right = '';
      }
      const bar =
        total <= cap
          ? ' '
          : j - offset === Math.round(((cap - 1) * offset) / (total - cap))
            ? cyan('┃')
            : dim('│');
      const body = (selected ? cyan('▸ ') : '  ') + pair(left, right) + ' ';
      row((selected || shown ? tintRow(body, 'member') : body) + bar, hit);
    }
  }
  if (full) {
    list(full, h - 4);
    while (lines.length < h - 1) row();
    row('  ' + dim('↑ ↓ 选择   Enter 查看   Esc 返回'));
  } else {
    if (!short) row();
    list('agents', agentRows);
    if (hasFiles) {
      if (!short) row();
      list('files', h - lines.length - 1);
    }
  }
  while (lines.length < h) row();
  return { lines, targets, animated: false, navigation: undefined };
}
