import { homedir } from 'node:os';
import { help, helpSections } from './cli-help.js';
import { initialTheme, resolveColors } from './tui-theme.js';
import {
  stringDisplayWidth,
  truncateDisplay,
  truncateDisplayPath,
  padEndDisplay,
  wrapTextByWidth,
} from './terminal-text.js';
import { SATURN_CLI_VERSION } from './version.js';
import type { HostStatusSnapshot } from '@saturn-universe/protocol';

const fallback = {
  accent: '1;33',
  secondary: '36',
  muted: '2',
  'status.success': '32',
  'status.error': '31',
};
type Role = keyof typeof fallback;
export const cleanText = (value: unknown) =>
  String(value).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ');
export function cliDisplay(
  tty = !!process.stdout.isTTY,
  columns = process.stdout.columns ?? 80,
  env = process.env,
) {
  const color = tty && !('NO_COLOR' in env) && env.TERM !== 'dumb' && env.FORCE_COLOR !== '0';
  const rgb = color && (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? '') || !!env.WT_SESSION);
  const colors = rgb ? resolveColors(initialTheme(env), 'truecolor') : undefined;
  const width = tty ? Math.max(12, columns - 1) : 120;
  function paint(role: Role, text: string) {
    if (!color) return text;
    const hex = colors?.[role];
    const code = hex
      ? (role === 'accent' ? '1;' : '') +
        '38;2;' +
        [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(';')
      : fallback[role];
    return '\x1b[' + code + 'm' + text + '\x1b[0m';
  }
  const title = (topic: string, detail = '') =>
    paint('accent', '✦ Saturn') + '  ' + topic + (detail ? '  ' + paint('muted', detail) : '');
  const wrap = (value: string, indent = 0) => wrapTextByWidth(value, Math.max(1, width - indent));
  const key = (name: string, text: string, tone?: Role) => {
    const label = padEndDisplay(name, 12);
    const prefix = '  ' + paint('muted', label);
    const indent = 2 + stringDisplayWidth(label);
    const value = cleanText(text);
    const paintValue = (line: string) => (tone ? paint(tone, line) : line);
    if (!tty || indent + stringDisplayWidth(value) <= width) return prefix + paintValue(value);
    return (
      prefix.trimEnd() +
      '\n' +
      wrap(value, 4)
        .map((line) => '    ' + paintValue(line))
        .join('\n')
    );
  };
  const success = (message: string) => paint('status.success', '✓ ') + cleanText(message);
  const hint = (name: string, command: string) => key(name, command, 'secondary');
  const pathText = (root: string) => {
    const safe = cleanText(root);
    if (!tty) return safe;
    const home = homedir();
    const compact =
      safe.startsWith(home + '/') || safe.startsWith(home + '\\') ? '~' + safe.slice(home.length) : safe;
    return truncateDisplayPath(compact, width - 4);
  };
  return { width, paint, title, key, pathText, wrap, success, hint };
}

export function idleDescription(status: Pick<HostStatusSnapshot, 'idleBlocker' | 'idleTimeoutMs'>) {
  const labels = {
    terminal: '终端已连接',
    client: '客户端正在使用',
    work: '任务执行或清理中',
    approval: '等待审批',
    recoverable: '有可恢复任务',
    closing: '正在关闭',
  };
  if (status.idleBlocker) return labels[status.idleBlocker];
  return status.idleTimeoutMs ? '空闲，超时 ' + status.idleTimeoutMs + ' ms 后退出' : '空闲，未设置自动退出';
}

export function formatStatus(status: HostStatusSnapshot, ui = cliDisplay()) {
  const profile = status.selectedProfile ?? status.defaultProfile;
  const version = typeof status.hostVersion === 'string' ? status.hostVersion : '—';
  return [
    ui.title('工作台', cleanText(version)),
    '',
    ui.hint('模式', status.activeMode.ref),
    ui.hint('当前模型', profile ?? '—'),
    ...(status.modelId && !profile?.endsWith('/' + status.modelId)
      ? [ui.key('模型 ID', status.modelId)]
      : []),
    ...(status.hostPid ? [ui.key('PID', String(status.hostPid))] : []),
    ...(status.lastActivityAt
      ? [ui.key('最近活动', status.lastActivityAt), ui.key('状态', idleDescription(status))]
      : []),
    ui.key('Epoch', String(status.epoch)),
    ui.key('游标', status.cursor),
    ...(version !== '—' && version !== SATURN_CLI_VERSION
      ? ['', ui.paint('muted', '  CLI ' + SATURN_CLI_VERSION + '  ·  saturn hosts')]
      : []),
  ].join('\n');
}

export function formatActivityList(
  group: string,
  items: readonly { title: string; id: string | undefined; status: string | undefined }[],
  ui = cliDisplay(),
) {
  const lines = [ui.title(group === 'session' ? '会话' : '运行记录', String(items.length)), ''];
  if (!items.length) lines.push('  当前工作区还没有记录。');
  for (const item of items) {
    const status = cleanText(item.status ?? '—');
    const label = cleanText(item.title || 'Untitled');
    const id = cleanText(item.id ?? '');
    const tone =
      status === 'failed' ? 'status.error' : status === 'completed' ? 'status.success' : 'secondary';
    const left = '  ' + ui.paint(tone, status.padEnd(12));
    const available = ui.width - 16 - stringDisplayWidth(id);
    if (available >= 22) {
      const name = truncateDisplay(label, available);
      lines.push(
        left +
          name +
          ' '.repeat(Math.max(2, available - stringDisplayWidth(name) + 2)) +
          ui.paint('muted', id),
      );
    } else lines.push(left + truncateDisplay(label, ui.width - 14), '    ' + ui.paint('muted', id));
  }
  return lines.join('\n');
}

export function formatHelp(text: string, ui = cliDisplay()) {
  if (text === help) return overview(ui);
  const lines = text.split('\n');
  const [lead, ...notes] = (lines[0] ?? '').split(/(?<=。)/u).filter(Boolean);
  const heading = ui
    .wrap(lead ?? '', 10)
    .map((line, i) => (i ? '          ' + line : ui.title(line)))
    .join('\n');
  return [
    heading,
    ...lines.slice(1).map((line) => {
      if (!line.trim()) return '';
      if (!line.startsWith(' '))
        return ui
          .wrap(line, 2)
          .map((l) => '  ' + ui.paint('muted', l))
          .join('\n');
      const [, name, spaces, rest] = /^  (.+?)( {2,})(.+)$/.exec(line) ?? [];
      if (name && spaces && rest) {
        const summary = rest.split(/(?<=。)/u)[0] ?? rest;
        const desc = stringDisplayWidth('  ' + name + spaces + summary) > ui.width ? '\n    ' : spaces;
        const command = ui
          .wrap(name, 4)
          .map((part) => ui.paint('secondary', part))
          .join('\n    ');
        return '  ' + command + desc + ui.wrap(summary, 4).join('\n    ');
      }
      return ui
        .wrap(line.trim(), 4)
        .map((l, i) => (i ? '    ' : '  ') + ui.paint('secondary', l))
        .join('\n');
    }),
    ...(notes.length ? ['', ...ui.wrap(notes.join(''), 2).map((t) => '  ' + ui.paint('muted', t))] : []),
  ].join('\n');
}

function overview(ui: ReturnType<typeof cliDisplay>) {
  const lines = [ui.title('CLI', 'v' + SATURN_CLI_VERSION), ''];
  const sections = helpSections.map(({ title, rows }) => {
    const pad = Math.max(...rows.map(([name]) => name.length)) + 2;
    return [
      { text: '  ' + ui.paint('accent', title), width: 2 + title.length },
      ...rows.map(([name, summary]) => {
        const width = 2 + pad + stringDisplayWidth(summary);
        const gap = width > ui.width ? '\n    ' : ' '.repeat(pad - name.length);
        return { text: '  ' + ui.paint('secondary', name) + gap + summary, width };
      }),
    ];
  });
  const maximum = (column: number) =>
    Math.max(
      ...sections
        .filter((_, i) => i % 2 === column)
        .flat()
        .map((r) => r.width),
    );
  const left = maximum(0) + (ui.width >= 85 ? 4 : 1);
  const paired = left + maximum(1) <= ui.width;
  for (let i = 0; i < sections.length; i += paired ? 2 : 1) {
    const a = sections[i]!;
    const b = paired ? sections[i + 1] : undefined;
    for (let j = 0; j < Math.max(a.length, b?.length ?? 0); j++) {
      const first = a[j],
        second = b?.[j];
      lines.push((first?.text ?? '') + (second ? ' '.repeat(left - (first?.width ?? 0)) + second.text : ''));
    }
    lines.push('');
  }
  const hint = '  ' + ui.paint('secondary', 'saturn help <command>') + '  查看参数';
  const advanced = ui.paint('secondary', 'saturn --advanced-help') + '  脚本与退出码';
  lines.push(hint + (ui.width >= 75 ? '    ' : '\n  ') + advanced);
  return lines.join('\n');
}

type DetailRow = {
  name: string;
  meta?: string;
  detail?: string;
  path?: string;
  status?: 'ok' | 'warning' | 'error';
};
export function formatDetails(title: string, rows: readonly DetailRow[], empty = '', ui = cliDisplay()) {
  const lines = [ui.title(title, String(rows.length)), ''];
  if (!rows.length && empty) lines.push('  ' + empty);
  for (const item of rows) {
    const indicator =
      item.status === 'ok'
        ? ui.paint('status.success', '✓ ')
        : item.status === 'warning'
          ? ui.paint('accent', '! ')
          : item.status === 'error'
            ? ui.paint('status.error', '✕ ')
            : '';
    const name = cleanText(item.name);
    const meta = cleanText(item.meta ?? '');
    const label = ui
      .wrap(name, 4)
      .map((line, i) => (i ? '    ' : '  ' + indicator) + ui.paint('secondary', line))
      .join('\n');
    const gap = stringDisplayWidth(name + meta) + 6 > ui.width ? '\n    ' : '  ';
    const info = ui
      .wrap(meta, 4)
      .map((line) => ui.paint('muted', line))
      .join('\n    ');
    lines.push(label + (meta ? gap + info : ''));
    if (item.detail) lines.push(...ui.wrap(cleanText(item.detail), 4).map((line) => '    ' + line));
    if (item.path) lines.push('    ' + ui.paint('muted', ui.pathText(item.path)));
  }
  return lines.join('\n');
}
export function formatFields(
  title: string,
  fields: readonly (readonly [string, string])[],
  detail = '',
  ui = cliDisplay(),
) {
  return [ui.title(title, cleanText(detail)), '', ...fields.map(([name, value]) => ui.key(name, value))].join(
    '\n',
  );
}

export function writeSuccess(message: string, plain: string) {
  process.stdout.write((process.stdout.isTTY ? cliDisplay().success(message) : plain) + '\n');
}
