import { clearScreenDown, cursorTo, emitKeypressEvents, moveCursor, type Key } from 'node:readline';
import { cliDisplay, cleanText } from './cli-display.js';
import { nextCharOffset, prevCharOffset } from './composer.js';
import { padEndDisplay, stringDisplayWidth, truncateDisplay, truncateMiddle } from './terminal-text.js';
import { selectedModels, toggleModel } from './provider-selection.js';

type UI = ReturnType<typeof cliDisplay>;
type Draw = (ui: UI, height: number) => string[];
export class ExitProviderMenu extends Error {}
export class PreviousStep extends Error {}

// A single inline prompt owns stdin only while it is visible. Always clear the
// entire previous frame (including masked inputs) before returning to the caller.
function promptFrame<T>(draw: Draw, accept: (text: string, key: Key) => T | undefined): Promise<T> {
  const input = process.stdin,
    output = process.stdout;
  const raw = !!input.isRaw,
    flowing = input.readableFlowing === true;
  return new Promise((resolve, reject) => {
    let rows = 0;
    function clear() {
      if (rows > 1) moveCursor(output, 0, 1 - rows);
      cursorTo(output, 0);
      clearScreenDown(output);
    }
    function render() {
      const ui = cliDisplay(true, output.columns || 80);
      const height = Math.max(4, (output.rows || 24) - 1);
      const frame = draw(ui, height);
      const lines = (frame.length > height ? frame.filter(Boolean) : frame)
        .slice(-height)
        .map((line) => truncateDisplay(line, ui.width));
      clear();
      output.write(lines.join('\r\n'));
      rows = lines.length;
    }
    function end() {
      input.off('keypress', onKey);
      input.off('end', quit);
      output.off('resize', render);
      input.setRawMode(raw);
      if (!flowing) input.pause();
      clear();
      output.write('\x1b[?25h');
    }
    function quit() {
      end();
      reject(new ExitProviderMenu());
    }
    function onKey(text: string | undefined, key: Key = {}) {
      if (key.ctrl && (key.name === 'c' || key.name === 'd')) return quit();
      try {
        const result = accept(text ?? '', key);
        if (result === undefined) return render();
        end();
        resolve(result);
      } catch (e) {
        end();
        reject(e);
      }
    }
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.on('keypress', onKey);
    input.once('end', quit);
    output.on('resize', render);
    input.resume();
    output.write('\x1b[?25l');
    try {
      render();
    } catch (e) {
      end();
      reject(e);
    }
  });
}

const enter = (key: Key) => key.name === 'return' || key.name === 'enter';
const visible = (text: string, key: Key) => !!text && !key.ctrl && !key.meta && cleanText(text) === text;
function move(key: Key, index: number, length: number) {
  if (!length) return 0;
  if (key.name === 'pageup' || key.name === 'pagedown')
    return Math.max(0, Math.min(length - 1, index + (key.name === 'pageup' ? -8 : 8)));
  return (index + length + (key.name === 'up' ? -1 : key.name === 'down' ? 1 : 0)) % length;
}
function windowOf<T>(items: readonly T[], index: number, size: number) {
  const start = Math.max(0, Math.min(items.length - size, index - Math.floor(size / 2)));
  return items.slice(start, start + size).map((item, i) => ({ item, active: i + start === index }));
}
function hints(ui: UI, items: string[]) {
  const lines: string[] = [];
  let line = '';
  for (const value of items) {
    const [key, label] = value.split(' ');
    const part = ui.paint('secondary', key!) + ' ' + ui.paint('muted', label!);
    if (line && stringDisplayWidth(line + '  ' + part) > ui.width) {
      lines.push(line);
      line = '';
    }
    line += (line ? '  ' : '') + part;
  }
  return [...lines, line];
}
export type ServiceAction = 'add' | 'edit' | 'models' | 'remove' | 'use' | 'test' | 'exit';
export function serviceHome(
  items: readonly { label: string; count: number }[],
  initial: number,
  message: string,
) {
  let index = Math.max(0, Math.min(initial, items.length - 1));
  return promptFrame<{ action: ServiceAction; index: number }>(
    (ui, height) => {
      const footer = hints(
        ui,
        items.length
          ? ['↑↓ 选择', 'Enter 管理模型', 'E 编辑服务', 'Del 删除服务', 'T 测试', 'U 切换默认', 'Esc 退出']
          : ['Esc 退出'],
      );
      const size = Math.max(1, height - 6 - footer.length);
      const labelWidth = items.reduce(
        (max, item) => Math.max(max, stringDisplayWidth(cleanText(item.label))),
        20,
      );
      const width = Math.min(
        labelWidth,
        ui.width -
          5 -
          stringDisplayWidth(items.reduce((max, item) => Math.max(max, item.count), 0) + ' 个模型'),
      );
      const count = items.length > size ? ' ' + (index + 1) + '/' + items.length : '';
      return [
        ui.title('管理 AI 服务', count),
        '',
        ...windowOf(items, index, size).map(({ item, active }) => {
          const meta = item.count + ' 个模型';
          const name = padEndDisplay(truncateMiddle(cleanText(item.label), width), width);
          return (
            ui.paint(active ? 'accent' : 'secondary', (active ? '❯ ' : '  ') + name) +
            '  ' +
            ui.paint('muted', meta)
          );
        }),
        ...(!items.length ? [ui.paint('muted', '  尚未添加服务')] : []),
        ui.paint('secondary', '＋ 添加服务') + ui.paint('muted', '  [A]'),
        ...(message ? [message] : []),
        '',
        ...footer,
      ];
    },
    (s, key) => {
      if (key.name === 'escape') return { action: 'exit', index };
      if (s.toLowerCase() === 'a' || (!items.length && enter(key))) return { action: 'add', index };
      if (!items.length) return;
      if (enter(key)) return { action: 'models', index };
      if (key.name === 'delete') return { action: 'remove', index };
      const action = ({ e: 'edit', t: 'test', u: 'use' } as const)[s.toLowerCase() as 'e' | 't' | 'u'];
      if (action) return { action, index };
      index = move(key, index, items.length);
    },
  );
}

export function confirmProvider(title: string, question: string, details: string[] = []) {
  let yes = false;
  let fits = false;
  return promptFrame<boolean>(
    (ui, height) => {
      const body = [
        ...ui.wrap(cleanText(question)),
        ...details.flatMap((line) => ui.wrap(cleanText(line)).map((row) => ui.paint('muted', row))),
      ];
      const footer = hints(ui, ['←→ 选择', 'Enter 确认', 'Esc 取消']);
      fits = body.length + 1 + footer.length <= height;
      if (!fits) {
        yes = false;
        return [ui.title(title), ...ui.wrap('请扩大终端窗口以查看完整提示。'), ...hints(ui, ['Esc 取消'])];
      }
      return [
        ui.title(title),
        '',
        ...body,
        '',
        yes ? '  No    ' + ui.paint('status.error', '[ Yes ]') : ui.paint('accent', '[ No ]') + '    Yes',
        '',
        ...footer,
      ];
    },
    (_, key) => {
      if (key.name === 'escape') return false;
      if (!fits) return;
      if (key.name === 'left' || key.name === 'right') yes = key.name === 'right';
      if (enter(key)) return yes;
    },
  );
}

export type Stage = { title: string; progress?: string; done?: [string, string][] };
function header(ui: UI, stage: Stage) {
  return [
    ui.title(stage.title, stage.progress),
    '',
    ...(stage.done ?? []).map(
      ([name, value]) =>
        ui.paint('status.success', '✓ ') +
        ui.paint('muted', padEndDisplay(name, 10)) +
        truncateMiddle(cleanText(value), ui.width - 12),
    ),
  ];
}
export function inputStep(
  stage: Stage,
  label: string,
  initial = '',
  secret = false,
  validate?: (s: string) => string | undefined,
) {
  let value = initial,
    cursor = value.length,
    error = '';
  return promptFrame<string>(
    (ui) => {
      const before = secret ? '•'.repeat(Math.min(cursor, 20)) : cleanText(value.slice(0, cursor));
      const after = secret ? '' : cleanText(value.slice(cursor));
      return [
        ...header(ui, stage),
        ui.paint('accent', '◆ ') + label,
        ui.paint('secondary', '│ ❯ ') +
          truncateMiddle(before, ui.width - 6) +
          ui.paint('accent', '▌') +
          after,
        ...(error ? [ui.paint('status.error', error)] : []),
        '',
        ...hints(ui, ['Enter 确认', 'Esc 返回']),
      ];
    },
    (s, key) => {
      if (key.name === 'escape') throw new PreviousStep();
      error = '';
      if (enter(key)) {
        const result = value.trim();
        error = validate?.(result) ?? '';
        if (!error) return result;
      } else if (key.ctrl && key.name === 'u') {
        value = '';
        cursor = 0;
      } else if (key.name === 'backspace') {
        const p = prevCharOffset(value, cursor);
        value = value.slice(0, p) + value.slice(cursor);
        cursor = p;
      } else if (key.name === 'delete')
        value = value.slice(0, cursor) + value.slice(nextCharOffset(value, cursor));
      else if (key.name === 'left') cursor = prevCharOffset(value, cursor);
      else if (key.name === 'right') cursor = nextCharOffset(value, cursor);
      else if (key.name === 'home') cursor = 0;
      else if (key.name === 'end') cursor = value.length;
      else if (visible(s, key) && value.length < 8192) {
        value = value.slice(0, cursor) + s + value.slice(cursor);
        cursor += s.length;
      }
    },
  );
}

export function selectStep(
  stage: Stage,
  label: string,
  items: readonly string[],
  initial = 0,
  searchable = false,
) {
  let index = initial,
    query = '';
  const rows = items.map((label, i) => ({ label: cleanText(label), i }));
  let matches = rows;
  return promptFrame<number>(
    (ui, height) => {
      const top = [...header(ui, stage), ui.paint('accent', '◆ ') + label + (query ? '  / ' + query : '')];
      const footer = hints(ui, ['↑↓ 选择', 'Enter 确认', ...(searchable ? ['输入 搜索'] : []), 'Esc 返回']);
      const size = Math.max(1, height - top.length - footer.length - 1);
      return [
        ...top,
        ...windowOf(matches, index, size).map(
          ({ item, active }) =>
            ui.paint('muted', '│  ') + (active ? ui.paint('accent', '● ' + item.label) : '○ ' + item.label),
        ),
        ...(!matches.length ? ['没有匹配项'] : []),
        '',
        ...footer,
      ];
    },
    (s, key) => {
      if (key.name === 'escape' && !query) throw new PreviousStep();
      if (enter(key)) return matches[index]?.i;
      index = move(key, index, matches.length);
      if (!searchable) return;
      if (key.name === 'escape') query = '';
      else if (key.name === 'backspace') query = query.slice(0, -1);
      else if (visible(s, key)) query = (query + s).slice(0, 100);
      else return;
      index = 0;
      matches = rows.filter((r) => r.label.toLowerCase().includes(query.toLowerCase()));
    },
  );
}

export type ModelOption = { value: string; label: string; hint: string };
export function pickModels(options: readonly ModelOption[], initial: readonly string[] = [], detail = '') {
  const checked = new Set(initial);
  let index = 0,
    query = '',
    matches = options,
    feedback = '';
  return promptFrame<string[]>(
    (ui, height) => {
      const footer = hints(ui, ['↑↓ 移动', 'Space 勾选', 'Enter 保存', '输入 搜索', 'Esc 返回']);
      const current = matches[index];
      const size = Math.max(1, height - footer.length - 6);
      return [
        ui.title('选择模型', detail),
        ui.paint('muted', query ? '搜索  ' + query : (current?.hint ?? '')),
        ...windowOf(matches, index, size).map(({ item, active }) => {
          const mark = checked.has(item.value) ? ui.paint('secondary', '[×] ') : ui.paint('muted', '[ ] ');
          const label = truncateMiddle(cleanText(item.label), ui.width - 6);
          return (
            (active ? ui.paint('accent', '❯ ') : '  ') + mark + (active ? ui.paint('accent', label) : label)
          );
        }),
        ...(!matches.length ? ['没有匹配的模型'] : []),
        '',
        feedback
          ? ui.paint('status.error', feedback)
          : '已选 ' + ui.paint('secondary', String(checked.size)) + ' / ' + options.length,
        ...footer,
      ];
    },
    (s, key) => {
      const current = matches[index]?.value;
      feedback = '';
      if (enter(key)) {
        const result = selectedModels(checked, current, initial.length > 0);
        if (result.length) return result;
        feedback = '请至少勾选一个模型';
        return;
      }
      if (s === ' ') {
        if (current) toggleModel(checked, current);
        return;
      }
      if (key.name === 'escape' && !query) throw new PreviousStep();
      if (key.name === 'escape' || (key.ctrl && key.name === 'u')) query = '';
      else if (key.name === 'backspace') query = query.slice(0, -1);
      else if (visible(s, key)) query = (query + s).slice(0, 120);
      else {
        index = move(key, index, matches.length);
        return;
      }
      index = 0;
      matches = options.filter((item) => item.label.toLowerCase().includes(query.toLowerCase()));
    },
  );
}
