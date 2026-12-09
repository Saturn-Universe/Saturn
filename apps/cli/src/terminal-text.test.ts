import { expect, it, vi } from 'vitest';
import { renderMarkdown } from './markdown.js';
import {
  createTerminalPainter,
  linkifyTerminalUrls,
  stringDisplayWidth,
  stripAnsi,
  terminalHyperlink,
  terminalHyperlinkTarget,
  truncateDisplay,
  truncateDisplayPath,
  truncateMiddle,
  wrapTextByWidth,
} from './terminal-text.js';
import { selectRows } from './terminal-selection.js';

const linkClose = '\x1b]8;;\x1b\\';
const linkOpen = (id: string, url: string) => `\x1b]8;id=${id};${url}\x1b\\`;
const exampleUrl = 'https://example.com/path?q=a;b';

it('rejects unsafe protocols and control-bearing hyperlink targets', () => {
  const invalid = [
    'javascript:alert(1)',
    'file:///tmp/example',
    '//example.com/path',
    'https:example.com',
    'https:///example.com',
    'https://example.com/path\x07payload',
    'https://example.com/path\x1b\\payload',
    'https://example.com/path\x9dpayload',
    'https://example.com/path\x7fpayload',
    'https://exa\nmple.com',
  ];
  for (const target of invalid) {
    expect(terminalHyperlinkTarget(target)).toBeUndefined();
    expect(terminalHyperlink('label', target, 'message-0')).toBe('label');
  }
  expect(terminalHyperlinkTarget('HTTP://127.0.0.1:8080/path')).toBe('http://127.0.0.1:8080/path');
  expect(terminalHyperlink('label', exampleUrl, 'spoof\x1b')).toBe('label');
});

it('closes a clipped link and reopens the same target and ID on wrapped rows', () => {
  const id = 'message-5';
  const open = linkOpen(id, exampleUrl);
  const value = 'a' + terminalHyperlink('中👩🏽‍💻b', exampleUrl, id) + 'z';
  const softWraps = new Set<number>();

  expect(stringDisplayWidth(value)).toBe(7);
  expect(truncateDisplay(value, 3)).toBe('a' + open + '中' + linkClose);
  expect(truncateDisplay('\x1b[36m' + value + '\x1b[0m', 3)).toBe(
    '\x1b[36m' + 'a' + open + '中' + linkClose + '\x1b[0m',
  );
  expect(wrapTextByWidth(value, 3, softWraps)).toEqual([
    'a' + open + '中' + linkClose,
    open + '👩🏽‍💻b' + linkClose,
    'z',
  ]);
  expect([...softWraps]).toEqual([1, 2]);
  expect(wrapTextByWidth(terminalHyperlink('中\n文', exampleUrl, id), 8)).toEqual([
    open + '中' + linkClose,
    open + '文' + linkClose,
  ]);
});

it('linkifies occurrences independently without consuming surrounding punctuation', () => {
  const url = 'https://example.com/a(b)';
  const value = `(${url}), ${url}.`;
  const linked = linkifyTerminalUrls(value, 'plain');
  expect(linked).toBe(
    '(' +
      linkOpen('plain-1', url) +
      url +
      linkClose +
      '), ' +
      linkOpen('plain-' + (url.length + 4), url) +
      url +
      linkClose +
      '.',
  );
  expect(stripAnsi(linked)).toBe(value);
});

it('keeps visible text between separately terminated OSC sequences', () => {
  const start = '\x1b]0;First title\x1b\\';
  const stop = '\x1b]0;Second title\x1b\\';
  const text = `${start}中 ${stop}x`;

  expect(stripAnsi(text)).toBe('中 x');
  expect(stringDisplayWidth(text)).toBe(4);
  expect(stripAnsi(truncateDisplay(text, 3))).toBe('中 ');
  const softWraps = new Set<number>();
  expect(wrapTextByWidth(text, 3, softWraps).map(stripAnsi)).toEqual(['中 ', 'x']);
  expect([...softWraps]).toEqual([1]);
});

it('keeps color on the first wide character without emitting an empty wrapped row', () => {
  const text = '\x1b[33m中\x1b[0m';
  expect(wrapTextByWidth(text, 1)).toEqual([text]);
});

it('measures, truncates, and wraps a joined emoji as one display character', () => {
  const emoji = '👩🏽‍💻';
  const colored = '\x1b[33m👩🏽\x1b[0m‍💻';
  const text = `a${colored}b`;
  const softWraps = new Set<number>();

  expect.soft(stringDisplayWidth(text)).toBe(4);
  expect.soft(stringDisplayWidth('1️⃣')).toBe(2);
  expect.soft(stripAnsi(truncateDisplay(text, 3))).toBe(`a${emoji}`);
  expect.soft(truncateMiddle(`${emoji}abcdefgh1234`, 9)).toBe(`${emoji}...1234`);
  expect.soft(truncateMiddle('abcdef', 4)).toBe('a...');
  expect.soft(truncateDisplayPath(`${emoji}abcdef/leaf`, 10)).toBe(`${emoji}ab…/leaf`);
  expect.soft(wrapTextByWidth(text, 3, softWraps)).toEqual([`a${colored}`, 'b']);
  expect.soft([...softWraps]).toEqual([1]);
});

it.each([1, 2, 3, 4, 9])('wraps mixed-width plain and styled rows identically at width %i', (width) => {
  const text = '中│a·文\n\n山x\n';
  const plainSoft = new Set<number>();
  const styledSoft = new Set<number>();
  const plain = wrapTextByWidth(text, width, plainSoft);
  const styled = wrapTextByWidth(text.replace(/[^\n]+/g, '\x1b[33m$&\x1b[0m'), width, styledSoft);
  expect(plain).toEqual(styled.map(stripAnsi));
  expect([...plainSoft]).toEqual([...styledSoft]);
});

it('selects a joined emoji using the same display columns as the renderer', () => {
  const text = 'a👩🏽‍💻b';
  const rows = [{ text, indent: 0, soft: false, columns: 4 }];
  expect(selectRows(rows, { x: 2, y: 1 }, { x: 3, y: 1 }).text).toBe('👩🏽‍💻');
});

it.each([false, true])('keeps a Markdown grapheme across style boundaries with color %s', (color) => {
  const softWraps = new Set<number>();
  const lines = renderMarkdown('a**👩🏽**‍💻b  \ncd', 3, color, softWraps);

  expect.soft(lines.map(stripAnsi)).toEqual(['a👩🏽‍💻', 'b', 'cd']);
  expect.soft([...softWraps]).toEqual([1]);
  expect.soft(lines[0]).toBe(color ? 'a\x1b[1m👩🏽\x1b[0m‍💻' : 'a👩🏽‍💻');
  const rows = lines.map((text, index) => ({ text, indent: 0, soft: softWraps.has(index), columns: 3 }));
  expect(selectRows(rows, { x: 1, y: 1 }, { x: 2, y: lines.length }).text).toBe('a👩🏽‍💻b\ncd');
});

it('follows TTY and NO_COLOR at paint time while respecting a frame override', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const automatic = createTerminalPainter();
  try {
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    vi.stubEnv('NO_COLOR', '1');
    expect(automatic.colored).toBe(false);
    expect(automatic.yellow('中')).toBe('中');
    expect(createTerminalPainter(true).yellow('中')).toBe('\x1b[33m中\x1b[0m');

    vi.stubEnv('NO_COLOR', '');
    expect(automatic.colored).toBe(true);
    expect(automatic.yellow('中')).toBe('\x1b[33m中\x1b[0m');
    expect(createTerminalPainter(false).yellow('中')).toBe('中');

    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
    expect(automatic.colored).toBe(false);
    expect(automatic.yellow('中')).toBe('中');
  } finally {
    vi.unstubAllEnvs();
    if (descriptor) Object.defineProperty(process.stdout, 'isTTY', descriptor);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
});

it('renders Markdown heading levels, code fences, link URLs, table separators, and adaptive rules', () => {
  const md = [
    '# 一级标题',
    '',
    '## 二级标题',
    '',
    '### 三级标题',
    '',
    '查看 [Saturn 文档](https://example.com/docs) 与 [https://example.com](https://example.com)',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 值1 | 值2 |',
    '',
    '---',
  ].join('\n');
  const lines = renderMarkdown(md, 60, true);
  const raw = lines.join('\n');
  const plain = lines.map(stripAnsi);

  expect(raw).toContain('\x1b[1;36m一级标题\x1b[0m');
  expect(raw).toContain('\x1b[1;33m二级标题\x1b[0m');
  expect(raw).toContain('\x1b[1m三级标题\x1b[0m');
  expect(raw).toContain('\x1b[36mconst x = 1;\x1b[0m');
  expect(plain).toContain('const x = 1;');
  expect(plain.some((line) => line.includes('── ts ──'))).toBe(true);
  expect(plain.some((line) => /^─{48}$/.test(line))).toBe(true);
  expect(plain.some((line) => line.includes('Saturn 文档 (https://example.com/docs)'))).toBe(true);
  expect(plain.some((line) => line.includes('https://example.com (https://example.com)'))).toBe(false);
  expect(plain.some((line) => line.includes('┼'))).toBe(true);
  expect(plain.some((line) => /^─{36}$/.test(line))).toBe(true);
});

it('links styled Markdown spans and references without SGR and keeps links balanced on every row', () => {
  const text = [
    `[中文**文档**](${exampleUrl}) and [另一份][docs]`,
    '',
    '| Notes | link |',
    '| --- | --- |',
    '| ordinary | [docs] |',
    '',
    `[docs]: ${exampleUrl}`,
  ].join('\n');
  const links = renderMarkdown(text, 19, false, undefined, 'message');
  const ids = new Set(links.join('').match(/id=message-\d+/g));

  expect(ids.size).toBe(3);
  expect(links.join('')).not.toContain('\x1b[');
  expect(renderMarkdown(text, 19, false).join('')).not.toContain('\x1b]8;');
  for (const row of links) {
    const opens = [...row.matchAll(/\x1b\]8;id=([^;]*);([^\x1b]*)\x1b\\/g)];
    expect(opens.map((open) => open[2])).toEqual(opens.map(() => exampleUrl));
    expect(row.split(linkClose).length - 1).toBe(opens.length);
  }
  expect(links[0]).toContain(linkOpen('message-0', exampleUrl));
  expect(links.find((row) => row.includes('ordinary'))).toContain(' │ \x1b]8;id=message-');
  const resized = renderMarkdown(text, 24, false, undefined, 'message');
  expect(new Set(resized.join('').match(/id=message-\d+/g))).toEqual(ids);
});

it('links Markdown web autolinks but leaves code, non-web URLs and control-bearing URLs unlinked', () => {
  const text = [
    'https://example.com/path',
    '',
    '`https://example.com/code`',
    '',
    '[local](file:///tmp/example)',
    '',
    '[unsafe](https://example.com/pre\x07post)',
  ].join('\n');
  const rendered = renderMarkdown(text, 120, false, undefined, 'message').join('\n');

  expect(rendered).toContain(linkOpen('message-0', 'https://example.com/path'));
  expect(rendered.split('\x1b]8;id=').length).toBe(2);
  expect(rendered).not.toContain('\x07');
  expect(stripAnsi(rendered)).toContain('https://example.com/code');
});

it('uses terminal-adaptive SGR without dark-only bright-white or light-gray TrueColor codes', () => {
  const p = createTerminalPainter(true);
  expect(p.white('hello')).toBe('hello');
  expect(p.light('hello')).toBe('hello');
  expect(p.whiteBold('hello')).toBe('\x1b[1mhello\x1b[0m');
  expect(p.thinkingItalic('hello')).toBe('\x1b[2;3mhello\x1b[0m');
});
