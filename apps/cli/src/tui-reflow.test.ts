import { expect, it, vi } from 'vitest';
import { parseMarkdown, renderParsedMarkdown } from './markdown.js';
import { copySelection } from './terminal-selection.js';
import { stripAnsi } from './terminal-text.js';
import { createOrbitalTui, renderOrbitalFrame } from './tui.js';
import type { OrbitalEntry, OrbitalViewModel } from './tui.js';

vi.mock('./markdown.js', { spy: true });
vi.mock('./terminal-selection.js', { spy: true });

function view(overrides: Partial<OrbitalViewModel> = {}): OrbitalViewModel {
  return {
    workdir: 'F:\\saturn',
    hostPhase: 'ready',
    profileLabel: 'Test',
    credReady: true,
    workspaceTools: true,
    skillRefs: [],
    runCount: 0,
    turnCount: 0,
    todos: [],
    inboxCount: 0,
    activeRun: false,
    satellites: [],
    entries: [],
    scrollOffset: 0,
    showSidebar: false,
    buffer: '',
    cursor: 0,
    color: false,
    ...overrides,
  };
}

function terminal(initialWidth: number, rows: number) {
  const previous = ['columns', 'rows'].map((key) => Object.getOwnPropertyDescriptor(process.stdout, key));
  let width = initialWidth;
  Object.defineProperty(process.stdout, 'columns', { configurable: true, get: () => width });
  Object.defineProperty(process.stdout, 'rows', { configurable: true, value: rows });
  const lines = new Array<string>(rows).fill('');
  const highlights = new Map<number, string>();
  const output = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    const painted = new Set<number>();
    for (const [, y, col, payload] of String(chunk).matchAll(
      /\x1b\[(\d+);(\d+)H(.*?)(?=\x1b\[\d+;\d+H|$)/gs,
    )) {
      const row = Number(y);
      const content = payload!.replaceAll(/\x1b\[\?(?:7|25)[hl]/g, '');
      if (col === '1' && content && !content.startsWith('\x1b[7m') && !painted.has(row)) {
        lines[row - 1] = stripAnsi(content).trimEnd();
        highlights.delete(row);
        painted.add(row);
      } else if (content.includes('\x1b[7m')) {
        highlights.set(row, stripAnsi(content));
      }
    }
    return true;
  });
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  return {
    lines,
    highlights,
    resize(cols: number) {
      width = cols;
      process.stdout.emit('resize');
    },
    restore() {
      output.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
      for (const [index, key] of ['columns', 'rows'].entries()) {
        const descriptor = previous[index];
        if (descriptor) Object.defineProperty(process.stdout, key, descriptor);
        else Reflect.deleteProperty(process.stdout, key);
      }
    },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const plain = (lines: readonly string[]) => lines.map((line) => stripAnsi(line).trimEnd());

it('reflows the viewport first, accepts input during reflow, and only lays out the latest width', async () => {
  const large = process.env.SATURN_TUI_REFLOW_STRESS === '1';
  const count = large ? 20_000 : 384;
  const entries = Array.from({ length: count }, (_, index) => ({
    key: `entry:${index}`,
    kind: 'assistant' as const,
    text: `History ${index} · **strong** · [docs](https://example.com)\n\n${'wide 内容 '.repeat(12)}`,
  }));
  const { lines, resize, restore } = terminal(82, 16);
  const tui = createOrbitalTui({ hints: [], initialModel: view() });
  let report = '';
  try {
    tui.prependHistory(entries);
    tui.enter();
    await vi.waitFor(() => expect(parseMarkdown).toHaveBeenCalledTimes(count), { timeout: 20_000 });
    vi.mocked(parseMarkdown).mockClear();
    vi.mocked(renderParsedMarkdown).mockClear();
    const started = performance.now();
    resize(40);
    resize(110);
    resize(56);
    expect(renderParsedMarkdown).not.toHaveBeenCalled();

    await tick();
    const firstFrameMs = performance.now() - started;
    expect(renderParsedMarkdown).toHaveBeenCalled();
    expect(vi.mocked(renderParsedMarkdown).mock.calls.length).toBeLessThan(count);
    expect(lines.join('\n')).toContain(`History ${count - 1}`);
    process.stdin.emit('data', 'k');
    const inputMs = performance.now() - started;
    expect(lines.join('\n')).toContain('◎ > k');
    expect(vi.mocked(renderParsedMarkdown).mock.calls.length).toBeLessThan(count);
    // Supersede a width whose background work has already begun.
    resize(38);
    vi.mocked(renderParsedMarkdown).mockClear();
    await tick();
    await vi.waitFor(() => expect(renderParsedMarkdown).toHaveBeenCalledTimes(count), { timeout: 20_000 });
    expect(vi.mocked(renderParsedMarkdown).mock.calls.every(([, width]) => width === 36)).toBe(true);
    expect(parseMarkdown).not.toHaveBeenCalled();
    const settledMs = performance.now() - started;
    await tick();
    const expected = renderOrbitalFrame(view({ entries, buffer: 'k', cursor: 1 }), 38, 16);
    expect(lines).toEqual(plain(expected.lines));
    report = `20k Markdown entries: first resized frame ${firstFrameMs.toFixed(1)} ms; key echoed ${inputMs.toFixed(1)} ms; final width settled ${settledMs.toFixed(1)} ms`;
  } finally {
    tui.leave();
    restore();
    vi.mocked(parseMarkdown).mockClear();
    vi.mocked(renderParsedMarkdown).mockClear();
  }
  if (large) process.stderr.write(`${report}\n`);
}, 45_000);

it('keeps a scrolled text position and a Unicode selection through repeated width changes', async () => {
  const previousWidth = 60;
  const rows = 14;
  const entries: (OrbitalEntry & { key: string })[] = [
    {
      kind: 'assistant',
      key: 'answer',
      text: `**Answer**\n\n${Array.from({ length: 140 }, (_, index) => `词${index}🙂 marker${index}`).join(' ')}`,
    },
  ];
  const { lines, highlights, resize, restore } = terminal(previousWidth, rows);
  const tui = createOrbitalTui({ hints: [], initialModel: view() });
  vi.mocked(copySelection).mockResolvedValue('copied');
  try {
    tui.prependHistory(entries);
    tui.enter();
    process.stdin.emit('data', '\x1b[<64;3;2M'.repeat(4));
    const initial = renderOrbitalFrame(view({ entries, scrollOffset: 12 }), previousWidth, rows);
    expect(lines[0]).toEqual(plain(initial.lines)[0]);
    process.stdin.emit('data', '\x1b[<0;6;1M\x1b[<32;19;3M\x1b[<0;19;3m');
    const selected = vi.mocked(copySelection).mock.calls[0]?.[0];
    expect(selected).toContain('🙂');
    await tick();

    for (const cols of [27, 95, 32]) {
      resize(cols);
      await tick();
      const expected = renderOrbitalFrame(
        view({ entries, scrollOffset: 12 }),
        cols,
        rows,
        initial.viewport.anchor,
      );
      expect(lines[0]).toEqual(plain(expected.lines)[0]);
      expect([...highlights.values()].join('')).toContain(selected?.slice(5, -10));
    }
    process.stdin.emit('data', '\x1b[<2;5;2M');
    expect(copySelection).toHaveBeenCalledTimes(2);
    expect(copySelection).toHaveBeenLastCalledWith(selected, expect.any(Function));
    await tick();
  } finally {
    tui.leave();
    restore();
    vi.mocked(copySelection).mockReset();
  }
});

it('anchors Markdown text after a table whose row count changes with the width', () => {
  const entries: OrbitalEntry[] = [
    {
      kind: 'assistant',
      text: [
        '| Alpha | Beta | Gamma | Delta | Epsilon |',
        '| ----- | ---- | ----- | ----- | ------- |',
        '| A long cell to wrap across rows | 2 | 3 | 4 | 5 |',
        '',
        'Anchor after table',
        '',
        'Then more history\n\n'.repeat(15),
      ].join('\n'),
    },
  ];
  const full = renderOrbitalFrame(view({ entries }), 80, 14);
  const anchorRow = full.allSelectionRows.findIndex(({ text }) => text === 'Anchor after table');
  expect(anchorRow).toBeGreaterThan(0);
  const scrollOffset = full.viewport.maxOffset - anchorRow;
  const before = renderOrbitalFrame(view({ entries, scrollOffset }), 80, 14);
  const after = renderOrbitalFrame(view({ entries, scrollOffset }), 21, 14, before.viewport.anchor);
  expect(plain(before.lines)[0]).toBe('  Anchor after table');
  expect(plain(after.lines)[0]).toBe('  Anchor after table');
});

it('reaches the oldest entry early and copies entries inserted inside a dragged range', async () => {
  const entries = Array.from({ length: 128 }, (_, index) => ({
    key: `entry:${index}`,
    kind: 'assistant' as const,
    text: `History ${index}`,
  }));
  const { lines, restore } = terminal(50, 14);
  const tui = createOrbitalTui({ hints: [], initialModel: view() });
  vi.mocked(copySelection).mockResolvedValue('copied');
  try {
    tui.prependHistory(entries);
    tui.enter();
    process.stdin.emit('data', '\x1b[1;5H');
    expect(lines[1]).toBe('  History 0');
    const lastRow = lines.indexOf('  History 2') + 1;
    expect(lastRow).toBeGreaterThan(0);
    process.stdin.emit('data', `\x1b[<0;3;2M\x1b[<32;12;${lastRow}M`);
    const inserted = Array.from({ length: 64 }, (_, index) => `Inserted ${index}`);
    for (const [index, text] of inserted.entries()) {
      tui.setEntry({ kind: 'assistant', text }, `inserted:${index}`, 'entry:1');
    }
    tui.renderNow();
    process.stdin.emit('data', '\x1b[<2;5;2M');
    expect(copySelection).toHaveBeenCalledTimes(1);
    const copied = vi.mocked(copySelection).mock.calls[0]?.[0] ?? '';
    expect(copied.match(/Inserted \d+/g)).toEqual(inserted);
    await tick();
  } finally {
    tui.leave();
    restore();
    vi.mocked(copySelection).mockReset();
  }
});
