import { Sidebar } from './workspace-sidebar.js';
import { expect, it, vi } from 'vitest';
import { hostStatusFixture } from '../test-fixtures/host-status.js';
import { argumentsFor } from './commands.js';
import { openBoardUrl } from './board-url.js';
import { addPresets } from './provider.js';
import { stringDisplayWidth, stripAnsi } from './terminal-text.js';
import * as terminalText from './terminal-text.js';
import {
  groupToolEntry,
  renderConversationEvent,
  renderReplHelp,
  renderSaturnLogo,
  renderShortcutHelp,
} from './renderer.js';
import { handleSlashCommand, SLASH_COMMAND_HINTS } from './slash-commands.js';
import { toolReconciliationPrompt } from './reconcile-command.js';
import type { LoadResumeSessions, ReplHooks, ReplState, ResumeSessionList } from './slash-commands.js';
import { createOrbitalTui, renderOrbitalFrame } from './tui.js';
import { usesTermiusWinpty } from './tui-theme.js';
import type { OrbitalEntry, OrbitalViewModel } from './tui.js';
import { formatDuration, spinnerFrameMs } from './duration.js';
import { createTerminalInput } from './terminal-input.js';
import { copySelection, selectRows } from './terminal-selection.js';

vi.mock('./terminal-selection.js', { spy: true });

function captureScreen() {
  const lines = new Map<number, string>();
  const highlights = new Map<number, string>();
  const output = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    const text = String(chunk);
    if (text.includes('\x1b[?1049h')) {
      lines.clear();
      highlights.clear();
    }
    const painted = new Set<number>();
    for (const [, row, col, payload] of text.matchAll(/\x1b\[(\d+);(\d+)H(.*?)(?=\x1b\[\d+;\d+H|$)/gs)) {
      const content = payload!.replaceAll(/\x1b\[\?(?:7|25)[hl]/g, '');
      if (!content) continue;
      const y = Number(row);
      if (col === '1' && !painted.has(y)) {
        lines.set(y, content.replace(/\x1b\[K$/, ''));
        highlights.delete(y);
        painted.add(y);
      } else {
        highlights.set(y, content);
      }
    }
    return true;
  });
  const readLines = () =>
    Array.from({ length: Math.max(0, ...lines.keys()) }, (_, index) => lines.get(index + 1) ?? '');
  return {
    output,
    readLines,
    screen: () => stripAnsi(readLines().join('\n')),
    highlight: (row: number) => highlights.get(row),
  };
}
vi.mock('./board-url.js', { spy: true });

it('dispatches standalone Escape after only one ambiguity window and preserves split arrow and Alt input', async () => {
  const { output } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  vi.useFakeTimers();
  const tui = createOrbitalTui({ hints: [], initialModel: model() });
  const type = (keys: string) => process.stdin.emit('data', keys);
  try {
    tui.enter();
    const prompt = {
      title: 'Choose',
      options: [
        { id: 'a', label: 'A' },
        { id: 'b', label: 'B' },
      ],
    };
    const choice = tui.promptChoice(prompt);
    type('\x1b');
    vi.advanceTimersByTime(25);
    type('[B\r');
    await expect(choice).resolves.toBe('b');

    const cancelled = vi.fn();
    void tui.promptChoice(prompt).then(cancelled);
    type('\x1b');
    await vi.advanceTimersByTimeAsync(49);
    expect(cancelled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelled).toHaveBeenCalledExactlyOnceWith(null);

    const submission = tui.waitForSubmission();
    type('\x1bxplain\r');
    await expect(submission).resolves.toBe('plain');
  } finally {
    await tui.leave();
    vi.useRealTimers();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each(['save', 'reload'] as const)('accepts a prompt after Escape during provider %s', async (stage) => {
  const { output } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  vi.useFakeTimers();
  const tui = createOrbitalTui({ hints: [], initialModel: model() });
  const type = (keys: string) => process.stdin.emit('data', keys);
  let complete!: () => void;
  const blocked = new Promise<void>((resolve) => (complete = resolve));
  const saveLogin = vi.fn(async () => {
    if (stage === 'save') await blocked;
  });
  const onSavedReload = vi.fn(async () => {
    if (stage === 'reload') await blocked;
  });
  const onBackgroundResult = vi.fn();
  try {
    tui.enter();
    const providerModel = { id: 'test-model' };
    const wizard = tui.openProviderWizard({
      workdir: process.cwd(),
      inspectPresets: async () => addPresets.map((preset) => ({ preset, configured: false })),
      discoverModels: async () => ({
        protocol: 'openai-responses',
        discovered: [providerModel],
        candidates: [providerModel],
      }),
      saveLogin,
      onSavedReload,
      onBackgroundResult,
    });
    await vi.advanceTimersByTimeAsync(0);
    type('openrouter\rsk-fixture-credential-keep-private\r');
    await vi.advanceTimersByTimeAsync(0);
    type('\r');
    await vi.advanceTimersByTimeAsync(0);
    expect(saveLogin).toHaveBeenCalledOnce();
    expect(onSavedReload).toHaveBeenCalledTimes(stage === 'reload' ? 1 : 0);

    type('\x1b');
    await vi.advanceTimersByTimeAsync(50);
    await expect(wizard).resolves.toMatchObject({ pending: true });
    const submission = tui.waitForSubmission();
    type('next prompt\r');
    await expect(submission).resolves.toBe('next prompt');
    expect(onBackgroundResult).not.toHaveBeenCalled();

    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(onBackgroundResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ saved: true, reloadState: 'active' }),
    );
  } finally {
    complete();
    await tui.leave();
    vi.useRealTimers();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each(['\x03\x03', '/exit\r', '/quit\r'])(
  'signals confirmed exit ahead of queued commands (%j)',
  async (confirmation) => {
    const { output } = captureScreen();
    const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
    const tui = createOrbitalTui({ hints: [], initialModel: model() });
    const exit = vi.fn();
    const detach = vi.fn();
    tui.onExit(exit);
    tui.onDetach(detach);
    try {
      tui.enter();
      tui.updateTelemetry({ activeRun: true });
      process.stdin.emit('data', '\x03/provider\r');
      expect(detach).toHaveBeenCalledOnce();
      expect(exit).not.toHaveBeenCalled();
      tui.updateTelemetry({ activeRun: false });
      process.stdin.emit('data', confirmation);
      expect(exit).toHaveBeenCalledOnce();
      await expect(tui.waitForSubmission()).resolves.toBeNull();
    } finally {
      await tui.leave();
      output.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
    }
  },
);

it('decodes split SGR mouse reports without forwarding them as keyboard input', () => {
  const key = vi.fn();
  const wheel = vi.fn();
  const selection = vi.fn();
  const input = createTerminalInput(key, wheel, selection);
  input.write('a\x1b');
  input.write('[<0;3;1M\x1b[<32;1');
  input.write('1;2M\x1b[<0;11;2m\x1b[<64;2;1Mb');
  expect(key.mock.calls).toEqual([['a'], ['b']]);
  expect(selection.mock.calls.flat()).toEqual([
    { kind: 'down', x: 3, y: 1 },
    { kind: 'drag', x: 11, y: 2 },
    { kind: 'up', x: 11, y: 2 },
  ]);
  expect(wheel).toHaveBeenCalledWith({ x: 2, y: 1, direction: -1 });
  input.reset();
});

it('disables mouse reporting while still reading raw input and before restoring the shell', async () => {
  const input = process.stdin;
  const output = process.stdout;
  const descriptors = [
    [input, 'isTTY'],
    [input, 'setRawMode'],
    [output, 'isTTY'],
  ] as const;
  const previous = descriptors.map(([stream, key]) => Object.getOwnPropertyDescriptor(stream, key));
  const order: string[] = [];
  const write = vi.spyOn(output, 'write').mockImplementation((chunk) => {
    const text = String(chunk);
    if (text.includes('\x1b[?1002l\x1b[?1006l')) order.push('mouse disabled');
    if (text.includes('\x1b[?1049l')) order.push('alternate screen left');
    return true;
  });
  const resume = vi.spyOn(input, 'resume').mockReturnValue(input);
  const pause = vi.spyOn(input, 'pause').mockReturnValue(input);
  Object.defineProperty(input, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(output, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(input, 'setRawMode', {
    value: (raw: boolean) => order.push(raw ? 'raw enabled' : 'raw restored'),
    configurable: true,
  });
  const tui = createOrbitalTui({ hints: [], initialModel: model() });
  tui.onExit(() => {});
  try {
    tui.enter();
    input.emit('data', '\x03\x03\x1b[<64;7;');
    const leaving = tui.leave();
    expect(order).toEqual(['raw enabled', 'mouse disabled']);
    input.emit('data', '1M\x1b[<65;7;1M');
    await leaving;
    expect(order).toEqual(['raw enabled', 'mouse disabled', 'raw restored', 'alternate screen left']);
  } finally {
    await tui.leave();
    descriptors.forEach(([stream, key], i) => {
      const descriptor = previous[i];
      if (descriptor) Object.defineProperty(stream, key, descriptor);
      else Reflect.deleteProperty(stream, key);
    });
    write.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('copies a reverse selection across soft wraps while preserving code indentation and line breaks', () => {
  const frame = renderOrbitalFrame(
    model({
      entries: [{ kind: 'assistant', text: '```\n  中文🙂abcdefghijklmnopqrst\n  second\n```' }],
    }),
    20,
    14,
  );
  const { selectionRows: rows } = frame;
  const first = rows.findIndex((row) => row.text.includes('中文'));
  const last = rows.findIndex((row) => row.text.includes('second'));
  expect(selectRows(rows, { x: 20, y: last + 1 }, { x: 3, y: first + 1 }).text).toBe(
    '  中文🙂abcdefghijklmnopqrst\n  second',
  );
});

it('formats durations with whole seconds and uses the Host run start for live elapsed time', () => {
  expect([0, 59999, 60001, 3729999].map(formatDuration)).toEqual(['0s', '59s', '1m 00s', '1h 02m 09s']);
  const frame = renderOrbitalFrame(
    model({
      activeRun: true,
      thinking: { label: '执行', startedAt: 66000 },
      runStartedAt: 1000,
      nowMs: 68999,
    }),
    44,
    12,
  );
  expect(frame.lines.join('\n')).toContain('1m 07s');
});

it('copies a completed drag once and pauses the hidden activity spinner during approval', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  vi.mocked(copySelection).mockResolvedValue('copied');
  vi.useFakeTimers();
  const tui = createOrbitalTui({
    hints: SLASH_COMMAND_HINTS,
    initialModel: model({ activeRun: true, thinking: { label: '执行', startedAt: Date.now() } }),
  });
  try {
    tui.enter();
    tui.setEntry({ kind: 'user', text: '中文 hello' });
    tui.renderNow();
    process.stdin.emit('data', '\x1b[<0;6;1M\x1b[<32;15;1M');
    expect(copySelection).not.toHaveBeenCalled();
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('\x1b[7m中文 hello');
    process.stdin.emit('data', '\x1b[<0;15;1m\x1b[<0;15;1m');
    expect(copySelection).toHaveBeenCalledExactlyOnceWith('中文 hello', expect.any(Function));
    await vi.advanceTimersByTimeAsync(1);
    output.mockClear();
    vi.advanceTimersByTime(spinnerFrameMs - 2);
    expect(output).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(output).toHaveBeenCalledTimes(1);
    const approval = tui.promptApproval({
      toolName: 'edit_file',
      toolCallId: 'call',
      approvalId: 'approval',
      resources: [],
      reason: '',
    });
    output.mockClear();
    vi.advanceTimersByTime(spinnerFrameMs);
    expect(output).not.toHaveBeenCalled();
    process.stdin.emit('data', 'd');
    await expect(approval).resolves.toBe('d');
  } finally {
    tui.leave();
    vi.useRealTimers();
    vi.mocked(copySelection).mockRestore();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each([false, true])('keeps one prompt when history arrives before rekeying: %s', (historyFirst) => {
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: [], initialModel: model() });
  const prompt = { kind: 'user' as const, text: 'Original prompt', key: 'message:original' };
  const steering = { kind: 'user' as const, text: '[steer] Later steering', key: 'message:follow-up' };
  try {
    tui.enter();
    tui.setEntry({ kind: prompt.kind, text: prompt.text }, 'input:run');
    tui.setEntry(steering, steering.key);
    if (historyFirst) tui.prependHistory([prompt, steering]);
    tui.rekeyEntry('input:run', prompt.key);
    tui.prependHistory([prompt, steering]);
    tui.setEntry(steering, steering.key);
    tui.renderNow();

    const frame = stripAnsi(String(output.mock.calls.at(-1)?.[0]));
    expect(frame.match(/Original prompt/g)).toHaveLength(1);
    expect(frame.match(/\[steer\] Later steering/g)).toHaveLength(1);
    expect(frame.indexOf(prompt.text)).toBeLessThan(frame.indexOf(steering.text));
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('keeps each timeline and its scroll position when progress arrives in a background timeline', () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: [], initialModel: model() });
  const frame = () => {
    tui.renderNow();
    return screen();
  };
  try {
    tui.enter();
    tui.prependHistory(
      Array.from({ length: 60 }, (_, index) => ({
        kind: 'system',
        text: 'Main history ' + index,
        key: 'main:' + index,
      })),
    );
    expect(frame()).toContain('Main history 59');
    process.stdin.emit('data', '\x1b[<64;2;1M');
    expect(frame()).toContain('↓ 回到最新 (3行)');

    tui.selectTimeline('worker');
    tui.setEntry({ kind: 'assistant', text: 'Worker answer' }, 'answer');
    const main = tui.timelineFor('main');
    main.setEntry({ kind: 'assistant', text: 'Main incomplete' }, 'answer');
    main.setEntry({ kind: 'assistant', text: 'Main complete' }, 'answer');
    expect(frame()).toContain('Worker answer');
    expect(frame()).not.toContain('Main history');

    tui.selectTimeline('main');
    expect(frame()).toContain('↓ 有新输出');
    expect(frame()).toContain('Main history 57');
    process.stdin.emit('data', '\x1b[F');
    const latest = frame();
    expect(latest.match(/Main complete/g)).toHaveLength(1);
    expect(latest).not.toContain('Main incomplete');
    expect(latest).not.toContain('Worker answer');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('reuses unchanged transcript rows and matches a fresh layout across edits and view changes', () => {
  const { output, readLines } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const wrap = vi.spyOn(terminalText, 'wrapTextByWidth');
  const initial = model();
  const tui = createOrbitalTui({ hints: [], initialModel: initial });
  const compare = (entries: OrbitalEntry[], changes: Partial<OrbitalViewModel> = {}) => {
    tui.renderNow();
    const expected = renderOrbitalFrame(
      { ...initial, entries, ...changes },
      process.stdout.columns ?? 100,
      process.stdout.rows ?? 30,
    );
    expect(readLines().map((line) => stripAnsi(line).trimEnd())).toEqual(
      expected.lines.map((line) => stripAnsi(line).trimEnd()),
    );
  };
  const first: OrbitalEntry = { kind: 'user', text: '固定历史📅' };
  const activity: OrbitalEntry = { kind: 'tool', text: 'Read', activity: 'read_file' };
  const invisible: OrbitalEntry = { kind: 'ledger', text: '', detail: 'details' };
  const note: OrbitalEntry = { kind: 'system', text: 'Updated' };
  try {
    tui.enter();
    tui.showHistoryPreview([first]);
    tui.renderNow();
    expect(String(output.mock.calls.at(-1)?.[0])).toContain(first.text);
    tui.prependHistory([{ ...first, key: 'first' }]);
    tui.setEntry(activity, 'one');
    tui.setEntry(invisible, 'hidden');
    compare([first, activity, invisible]);
    wrap.mockClear();
    tui.updateTelemetry({ turnCount: 1 });
    tui.renderNow();
    tui.setEntry(activity, 'two');
    tui.renderNow();
    expect(wrap.mock.calls.some(([text]) => text === first.text)).toBe(false);
    compare([first, activity, invisible, activity], { turnCount: 1 });
    tui.setEntry(note, 'hidden');
    compare([first, activity, note, activity], { turnCount: 1 });
    tui.removeEntry('hidden');
    compare([first, activity, activity], { turnCount: 1 });
    tui.setEntry(note, 'middle', 'two');
    process.stdin.emit('data', '\x0f');
    compare([first, activity, note, activity], { turnCount: 1, showDetails: true });
    tui.updateTelemetry({ showSidebar: true, color: true });
    compare([first, activity, note, activity], {
      turnCount: 1,
      showDetails: true,
      showSidebar: true,
      color: true,
    });
    tui.clearEntries();
    compare([], { turnCount: 1, showDetails: true, showSidebar: true, color: true });
  } finally {
    tui.leave();
    wrap.mockRestore();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('refreshes the streaming thinking header while retaining earlier history rows', () => {
  vi.useFakeTimers();
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const wrap = vi.spyOn(terminalText, 'wrapTextByWidth');
  const tui = createOrbitalTui({ hints: [], initialModel: model({ activeRun: true }) });
  try {
    tui.setEntry({ kind: 'user', text: 'Earlier message' });
    tui.setEntry({ kind: 'thinking', streaming: true, text: 'In progress' }, 'thought');
    tui.enter();
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('⠋ Thinking…');
    wrap.mockClear();
    vi.advanceTimersByTime(spinnerFrameMs);
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('⠙ Thinking…');
    expect(wrap.mock.calls.some(([text]) => text === 'Earlier message')).toBe(false);
    tui.setEntry({ kind: 'thinking', text: 'Finished' }, 'thought');
    vi.advanceTimersByTime(spinnerFrameMs);
    expect(screen()).toContain('✦ Thinking');
  } finally {
    tui.leave();
    wrap.mockRestore();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
    vi.useRealTimers();
  }
});

it('animates deterministic Braille frames and switches to the compact logo below 70 columns', () => {
  const frame0 = renderSaturnLogo(0, false);
  const frame7 = renderSaturnLogo(7, false);
  expect(renderSaturnLogo().map(stripAnsi)).toEqual(frame0);
  expect(renderSaturnLogo(7, false)).toEqual(frame7);
  expect(frame7).not.toEqual(frame0);
  expect(frame0).toHaveLength(10);
  for (const row of frame0) expect(row).toMatch(/^[\u2800-\u28ff]{30}/);
  expect(frame0[2]!.slice(30).trim()).toBe('');
  expect(frame0[3]!.slice(30)).toMatch(/^ {4} ____/);
  expect(frame0[6]!.slice(30)).toMatch(/^ {4} ___\)/);
  expect(frame0[7]!.slice(30)).toMatch(/^ {4}\|____/);
  expect(frame0[8]!.slice(30).trim()).toBe('');
  expect(frame0[9]!.indexOf('o  Orbiting Multi-Agent Kernel  *')).toBe(35);
  const colored0 = renderSaturnLogo(0);
  const coloredJoined = colored0.join('');
  expect(coloredJoined).toContain('\x1b[38;2;255;230;163m');
  expect(coloredJoined).toContain('\x1b[38;2;240;198;116m');
  expect(coloredJoined).toContain('\x1b[38;2;184;138;59m');
  expect(colored0[2]).toMatch(/\x1b\[38;2;/);
  expect(colored0[8]).toMatch(/\x1b\[38;2;/);
  expect(colored0[2]).not.toContain('\x1b[96m');
  expect(colored0[8]).not.toContain('\x1b[96m');
  const atWidth = (cols: number) => renderOrbitalFrame(model({ spinnerFrame: 7 }), cols, 23).lines.join('\n');
  expect(atWidth(70)).toContain(frame7[3]!.trimEnd());
  expect(atWidth(69)).toContain('(=================)');
});

it('compensates for 8x15 Windows cells without changing the gold disc and cyan ring palette', () => {
  const logo = renderSaturnLogo(0, true, 'dark', false, 16 / 15);
  const rows = logo.map(stripAnsi);
  expect(rows.every((row) => stringDisplayWidth(row) === 70)).toBe(true);
  // At the center the top and bottom dots span 26 rows, about 97.5 px.
  expect(rows[1]![14]!.charCodeAt(0) & 0x40).toBeTruthy();
  expect(rows[8]![14]!.charCodeAt(0) & 0x01).toBeTruthy();
  const art = logo.join('');
  for (const color of ['38;2;255;230;163', '38;2;240;198;116', '38;2;184;138;59', '36', '96']) {
    expect(art).toContain('\x1b[' + color + 'm');
  }
});

it('keeps the welcome rotating until a conversation starts and stops after leaving', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  vi.useFakeTimers();
  const tui = createOrbitalTui({ hints: [], initialModel: model() });
  try {
    tui.enter();
    const landing = output.mock.calls.at(-1)?.[0];
    vi.advanceTimersByTime(250);
    expect(output.mock.calls.at(-1)?.[0]).not.toBe(landing);
    vi.advanceTimersByTime(1_750);
    output.mockClear();
    vi.advanceTimersByTime(4_000);
    expect(output.mock.calls.length).toBeGreaterThan(4);
    expect(output.mock.calls.length).toBeLessThanOrEqual(16);
    expect(output.mock.calls.flat().join('')).not.toMatch(/Enter|CACHE|default@1|Orbiting|____/);

    tui.setEntry({ kind: 'user', text: 'hello' }, 'one');
    await vi.advanceTimersByTimeAsync(1);
    output.mockClear();
    vi.advanceTimersByTime(spinnerFrameMs * 2);
    expect(output).not.toHaveBeenCalled();

    for (const [active, idle, interval] of [
      [{ activeRun: true }, { activeRun: false }, spinnerFrameMs],
      [{ hostPhase: 'connecting' }, { hostPhase: 'ready' }, 250],
      [{ thinking: { label: 'Thinking', startedAt: Date.now() } }, { thinking: undefined }, spinnerFrameMs],
    ] as const) {
      tui.updateTelemetry(active);
      await vi.advanceTimersByTimeAsync(1);
      output.mockClear();
      vi.advanceTimersByTime(interval);
      expect(output).toHaveBeenCalledTimes(1);
      tui.updateTelemetry(idle);
      await vi.advanceTimersByTimeAsync(1);
      output.mockClear();
      vi.advanceTimersByTime(interval);
      expect(output).not.toHaveBeenCalled();
    }

    tui.removeEntry('one');
    await vi.advanceTimersByTimeAsync(1);
    output.mockClear();
    vi.advanceTimersByTime(250);
    expect(output).not.toHaveBeenCalled();
    tui.selectTimeline('worker');
    await vi.advanceTimersByTimeAsync(1);
    output.mockClear();
    vi.advanceTimersByTime(250);
    expect(output).not.toHaveBeenCalled();

    tui.selectTimeline('new-session');
    tui.restartWelcomeAnimation();
    await vi.advanceTimersByTimeAsync(1);
    output.mockClear();
    vi.advanceTimersByTime(250);
    expect(output).toHaveBeenCalledTimes(1);
    tui.leave();
    output.mockClear();
    vi.advanceTimersByTime(spinnerFrameMs * 2);
    expect(output).not.toHaveBeenCalled();
  } finally {
    tui.leave();
    vi.useRealTimers();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each([false, true])(
  'keeps the welcome static with a compact terminal or reduced motion (%s)',
  (reduced) => {
    vi.useFakeTimers();
    vi.stubEnv('SATURN_REDUCED_MOTION', reduced ? '1' : undefined);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
    const columns = process.stdout.columns;
    process.stdout.columns = reduced ? 100 : 69;
    const tui = createOrbitalTui({ hints: [], initialModel: model() });
    try {
      tui.enter();
      output.mockClear();
      vi.advanceTimersByTime(2_000);
      expect(output).not.toHaveBeenCalled();
      tui.restartWelcomeAnimation();
      vi.advanceTimersByTime(1);
      output.mockClear();
      vi.advanceTimersByTime(2_000);
      expect(output).not.toHaveBeenCalled();
    } finally {
      tui.leave();
      process.stdout.columns = columns;
      vi.unstubAllEnvs();
      vi.useRealTimers();
      output.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
    }
  },
);

it('coalesces new frames under backpressure and restores the terminal without waiting for drain', () => {
  vi.useFakeTimers();
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: [], initialModel: model({ activeRun: true }) });
  const drainListeners = process.stdout.listenerCount('drain');
  try {
    tui.enter();
    output.mockClear();
    output.mockReturnValue(false);
    tui.setEntry({ kind: 'system', text: 'Submitted frame' }, 'status');
    tui.renderNow();
    tui.setEntry({ kind: 'system', text: 'Discarded intermediate update' }, 'status');
    tui.renderNow();
    tui.setEntry({ kind: 'system', text: 'Latest update' }, 'status');
    vi.advanceTimersByTime(1_000);
    expect(output).toHaveBeenCalledTimes(1);
    expect(process.stdout.listenerCount('drain')).toBe(drainListeners + 1);

    output.mockReturnValue(true);
    process.stdout.emit('drain');
    expect(output).toHaveBeenCalledTimes(2);
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('Latest update');
    expect(String(output.mock.calls.at(-1)?.[0])).not.toContain('Discarded intermediate update');

    output.mockReturnValue(false);
    tui.setEntry({ kind: 'system', text: 'Last submitted frame' }, 'status');
    tui.renderNow();
    tui.setEntry({ kind: 'system', text: 'Discarded exit update' }, 'status');
    tui.leave();
    expect(process.stdout.listenerCount('drain')).toBe(drainListeners);
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('\x1b]8;;\x1b\\\x1b[0m\x1b[?1049l');
    output.mockClear();
    process.stdout.emit('drain');
    vi.advanceTimersByTime(1_000);
    expect(output).not.toHaveBeenCalled();
  } finally {
    tui.leave();
    vi.useRealTimers();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('repaints only changed rows and refreshes the entire screen on resize', () => {
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: [], initialModel: model() });
  const lastPaintedRows = () =>
    Array.from(String(output.mock.calls.at(-1)?.[0]).matchAll(/\x1b\[(\d+);1H/g), (row) => Number(row[1]));
  const fullScreen = Array.from({ length: Math.max(10, process.stdout.rows ?? 30) }, (_, index) => index + 1);
  try {
    tui.setEntry({ kind: 'system', text: 'A long status line' }, 'status');
    tui.enter();
    expect(lastPaintedRows()).toEqual(fullScreen);
    output.mockClear();
    tui.renderNow();
    expect(output).not.toHaveBeenCalled();

    tui.setEntry({ kind: 'system', text: 'Short' }, 'status');
    tui.renderNow();
    expect(lastPaintedRows()).toEqual([1]);
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('Short\x1b[K');
    process.stdout.emit('resize');
    expect(lastPaintedRows()).toEqual(fullScreen);
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('repaints rows that lose reverse video when a drag shrinks or is cancelled', () => {
  const { output, highlight } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: [], initialModel: model() });
  try {
    tui.setEntry({ kind: 'user', text: 'first\nsecond\nthird' }, 'message');
    tui.enter();
    process.stdin.emit('data', '\x1b[<0;6;1M\x1b[<32;11;3M');
    expect(highlight(1)).toContain('\x1b[7mfirst');
    expect(highlight(2)).toContain('second');
    expect(highlight(3)).toContain('third');

    process.stdin.emit('data', '\x1b[<32;8;2M');
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('\x1b[3;1H┃    third\x1b[K');
    expect(highlight(1)).toContain('first');
    expect(highlight(2)).not.toContain('second');
    expect(highlight(3)).toBeUndefined();

    process.stdin.emit('data', '\x1b[<32;6;1M\x1b[<0;6;1m');
    expect(highlight(1)).toBeUndefined();
    expect(highlight(2)).toBeUndefined();
    expect(highlight(3)).toBeUndefined();
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('refreshes plugin completions, dispatches arguments locally and keeps visible inputs separate from secrets', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  const type = (s: string) => process.stdin.emit('data', s);
  vi.useFakeTimers();
  try {
    tui.enter();
    type('/wik');
    expect(screen()).not.toContain('管理知识库');
    tui.updateTelemetry({
      pluginHints: [{ command: '/wiki', summary: '管理知识库 · sample', submitWithoutArgs: true }],
    });
    await vi.advanceTimersByTimeAsync(60);
    expect(screen()).toContain('管理知识库');
    type('i use personal\r');
    await expect(tui.waitForSubmission()).resolves.toBe('/wiki use personal');
    type('\x10wiki');
    await vi.advanceTimersByTimeAsync(60);
    expect(screen()).toContain('/wiki');
    type('\r');
    await vi.advanceTimersByTimeAsync(60);
    await expect(tui.waitForSubmission()).resolves.toBe('/wiki');
    const visible = tui.promptSecret('Library', true);
    type('example-name');
    await vi.advanceTimersByTimeAsync(60);
    expect(screen()).toContain('example-name');
    type('\r');
    await expect(visible).resolves.toBe('example-name');
    const secret = tui.promptSecret('Key');
    type('must-stay-hidden');
    await vi.advanceTimersByTimeAsync(60);
    expect(screen()).not.toContain('must-stay-hidden');
    type('\x1b');
    await vi.advanceTimersByTimeAsync(80);
    await expect(secret).resolves.toBeNull();
    tui.updateTelemetry({ pluginHints: [] });
    type('/wik');
    await vi.advanceTimersByTimeAsync(60);
    expect(screen()).not.toContain('管理知识库');
  } finally {
    tui.leave();
    vi.useRealTimers();
    resume.mockRestore();
    pause.mockRestore();
    output.mockRestore();
  }
});

it('opens the last worker and file independently and filters without losing the scroll position', () => {
  const sidebar = new Sidebar();
  const m = model({
    compactView: true,
    sidebar,
    showSidebar: true,
    color: true,
    hyperlinks: true,
    boardUrl: 'http://127.0.0.1:5000',
    satellites: [
      { role: 'main', id: 'main', status: 'running' },
      ...Array.from({ length: 36 }, (_, i) => ({
        role: 'worker' as const,
        id: 'agent-' + i,
        status: i === 35 ? 'completed' : 'running',
      })),
    ],
    changedFiles: Array.from({ length: 128 }, (_, i) => ({
      path: '目录/中文文件-' + i + '.ts',
      kind: 'text',
      added: i,
      removed: 1,
    })),
  });
  function paint(width = 128, height = 28) {
    const f = renderOrbitalFrame(m, width, height);
    sidebar.update(f.sidebarTargets);
    for (const line of f.lines) expect(stringDisplayWidth(line)).toBeLessThanOrEqual(width);
    return stripAnsi(f.lines.join('\n'));
  }
  expect(paint()).toContain('Board ↗');
  sidebar.open('agents');
  paint();
  sidebar.key('end', '');
  paint();
  expect(sidebar.key('return', '')?.memberId).toBe('agent-35');
  sidebar.key('tab', '');
  paint();
  sidebar.key('end', '');
  paint();
  expect(sidebar.key('return', '')?.file).toBe('目录/中文文件-127.ts');
  sidebar.key('', '/');
  paint();
  sidebar.key('', '文件-32');
  paint();
  expect(sidebar.key('return', '')?.file).toBe('目录/中文文件-32.ts');
  sidebar.key('escape', '');
  paint();
  sidebar.key('escape', '');
  expect(paint()).toContain('agent-35');
  expect(paint()).toContain('127.ts');
  paint(100, 1);
  paint(100, 18);
});
it('keeps the main and worker drafts separate and returns from the usage page without submitting', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  vi.useFakeTimers();
  const tui = createOrbitalTui({ hints: [], initialModel: model({ compactView: true }) });
  const type = (value: string) => process.stdin.emit('data', value);
  try {
    tui.enter();
    type('main-draft');
    tui.selectTimeline?.('worker');
    type('worker-draft');
    await vi.advanceTimersByTimeAsync(80);
    expect(screen()).not.toContain('main-draft');
    expect(screen()).toContain('worker-draft');
    tui.selectTimeline?.('main');
    tui.setEntry({ kind: 'system', text: 'old-content' }, 'row');
    tui.showInfoOverlay('用量统计', async () => 'agent usage');
    await vi.advanceTimersByTimeAsync(80);
    expect(screen()).toContain('agent usage');
    expect(screen()).not.toContain('old-content');
    type('\x1b');
    await vi.advanceTimersByTimeAsync(80);
    expect(screen()).toContain('main-draft');
    expect(screen()).toContain('old-content');
  } finally {
    tui.leave();
    vi.useRealTimers();
    resume.mockRestore();
    pause.mockRestore();
    output.mockRestore();
  }
});
function model(overrides: Partial<OrbitalViewModel> = {}): OrbitalViewModel {
  return {
    workdir: 'D:\\workspace',
    hostPhase: 'ready',
    profileLabel: 'luna (gpt-6-luna)',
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

it.each([120, 78, 40, 34, 20])(
  'places model and telemetry metadata together on the bottom bar at width %i',
  (cols) => {
    const frame = renderOrbitalFrame(
      model({ showSidebar: cols >= 100, satellites: [{ id: 'main', role: 'main', status: 'idle' }] }),
      cols,
      16,
    );
    expect(frame.lines).toHaveLength(16);
    for (const line of frame.lines) expect(stringDisplayWidth(line)).toBeLessThanOrEqual(cols);
    const bottom = frame.lines.findIndex((line) => line.startsWith('╰'));
    const metadataLines = frame.lines.slice(bottom + 1);
    expect(metadataLines).toHaveLength(1);
    const metadata = metadataLines.join('\n');
    expect(metadata).toContain('CTX');
    expect(metadata).toContain('TPS');
    if (cols >= 78) expect(metadata).toContain('CACHE');
    if (cols >= 78) expect(metadata).toContain('luna (gpt-6-luna)');
    if (cols >= 100) {
      expect(frame.lines.slice(0, bottom).join('\n')).not.toContain('当前模型');
    }
    expect(frame.cursorRow).toBe(bottom - 1);
    expect(frame.lines[frame.cursorRow]).toContain('❯');
    const text = frame.lines.join('\n');
    for (const removed of ['MISSION CONSOLE', 'Host Ready', 'Ctrl+T', '输入任务开始对话']) {
      expect(text).not.toContain(removed);
    }
    expect(frame.viewport.rows).toBe(16 - 4);
  },
);

it('keeps narrow paused actions, active thinking and connection errors visible', () => {
  const paused = renderOrbitalFrame(
    model({ pauseReason: 'tool_outcome_unknown', buffer: 'one\ntwo\nthree\nfour', cursor: 18 }),
    20,
    10,
  );
  expect(paused.lines).toHaveLength(10);
  const text = paused.lines.join('\n');
  for (const label of ['已暂停', '/reconcile', '/cancel', 'CTX --']) expect(text).toContain(label);
  expect(text).not.toContain('/query');
  expect(paused.cursorRow).toBeLessThan(10);
  for (const line of paused.lines) expect(stringDisplayWidth(line)).toBeLessThanOrEqual(20);
  const activeFrame = renderOrbitalFrame(
    model({
      activeRun: true,
      pauseReason: 'approval',
      thinking: { label: '正在执行', startedAt: 0 },
      nowMs: 1000,
    }),
    40,
    10,
  );
  const active = activeFrame.lines.join('\n');
  const activeTop = activeFrame.lines.findIndex((line) => line.startsWith('╭─ ◎ '));
  expect(activeFrame.lines[activeTop - 1]).toContain('正在执行 · 1s');
  expect(active).not.toContain('已暂停');
  const error = renderOrbitalFrame(
    model({ entries: [{ kind: 'user', text: 'task' }], hostPhase: 'error', hostError: 'HOST_UNAVAILABLE' }),
    40,
    10,
  ).lines.join('\n');
  expect(error).toContain('HOST_UNAVAILABLE');
  const connecting = renderOrbitalFrame(model({ hostPhase: 'connecting' }), 40, 10).lines.join('\n');
  expect(connecting).toContain('Linking Orbit');
  expect(connecting).not.toContain('Linking Orbit.');
  const waiting = model({
    hostPhase: 'connecting',
    connectingSince: 1000,
    nowMs: 5600,
    modelId: '—',
    credReady: false,
  });
  const slow = renderOrbitalFrame(waiting, 100, 20).lines.join('\n');
  expect(slow).toContain('Linking Orbit · 4s');
  expect(slow).toContain('/resume');
  expect(slow).not.toContain('未配置 Provider');
  expect(renderOrbitalFrame(waiting, 32, 10).lines.join('\n')).not.toContain('/resume');
  const ready = renderOrbitalFrame({ ...waiting, hostPhase: 'ready' }, 100, 20).lines.join('\n');
  expect(ready).toContain('未配置 Provider');
  expect(ready).not.toContain('Linking Orbit');
  const defaultThinking = renderOrbitalFrame(model({ activeRun: true }), 40, 10).lines.join('\n');
  expect(defaultThinking).toContain('Saturn Orbiting');
  expect(defaultThinking).not.toContain('Saturn Orbiting.');
});

it.each([true, false])(
  'renders the reconciliation evidence and actions (retained evidence: %s)',
  (retained) => {
    const prompt = toolReconciliationPrompt({
      call: { id: 'tool-call', toolName: 'write_process' },
      status: 'outcome_unknown',
      ...(retained && {
        reconciliationPreview: {
          handle: 'retained-process',
          reason: 'lost acknowledgement',
          stdout: 'partial output [REDACTED]',
        },
      }),
    });
    const frame = renderOrbitalFrame(
      model({ choicePicker: { ...prompt, selectedIndex: 0 } }),
      120,
      31,
    ).lines.join('\n');
    expect(frame).toContain('稍后核对');
    expect(frame).toContain('已确认生效，记录核对结论并继续');
    expect(frame).toContain('已确认未生效，允许重新执行');
    if (retained) {
      expect(frame).toContain('retained-process');
      expect(frame).toContain('lost acknowledgement');
      expect(frame).toContain('partial output [REDACTED]');
    } else expect(frame).toContain('未保留可核对的句柄或输出');
  },
);

it('fits a combining character at the end of a full composer line', () => {
  const buffer = '12345678901e\u0301';
  const frame = renderOrbitalFrame(model({ buffer, cursor: buffer.length }), 20, 16);

  expect(frame.composerRegion.rows.map((row) => row.text)).toEqual([buffer]);
  expect(frame.lines[frame.cursorRow]).toContain(buffer);
  expect(frame.cursorCol).toBe(18);
});

it('truncates long metadata and marks missing credentials with amber without breaking colored widths', () => {
  for (const cols of [20, 40, 78]) {
    const frame = renderOrbitalFrame(
      model({
        workdir: 'F:\\很长的工作区\\nested\\workspace',
        profileLabel: 'long-provider-profile (very-long-model-identifier)',
        credReady: false,
        color: true,
      }),
      cols,
      12,
    );
    for (const line of frame.lines) expect(stringDisplayWidth(line)).toBeLessThanOrEqual(cols);
    expect(frame.lines.at(-1)).toMatch(/^\x1b\[44m\x1b\[33m/);
  }
});

it('shows complete local shortcut help via /shortcuts', async () => {
  const command = '/shortcuts';
  const writeLine = vi.fn();
  const hooks: ReplHooks = {
    write: vi.fn(),
    writeLine,
    submitAndFollow: vi.fn(),
    followRun: vi.fn(),
    ensureConnected: vi.fn(),
    refreshHostStatus: vi.fn(),
  };
  const state: ReplState = {
    workdir: process.cwd(),
    permissionMode: 'default',
    skillRefs: [],
    runCursors: new Map(),
  };
  expect(await handleSlashCommand(command, state, hooks)).toBe('continue');
  expect(hooks.ensureConnected).not.toHaveBeenCalled();
  expect(writeLine).toHaveBeenCalledWith(renderShortcutHelp());
  for (const key of [
    'Enter',
    'Tab',
    'Esc',
    'Home',
    'End',
    'Backspace',
    'Delete',
    'Ctrl+A',
    'Ctrl+E',
    'Ctrl+U',
    'Ctrl+W',
    'Ctrl+F',
    'Ctrl+B',
    'Ctrl+C',
    'PgUp',
    'PgDn',
    '历史',
    'y / n / d',
  ]) {
    expect(writeLine.mock.calls[0]![0]).toContain(key);
  }
  expect(writeLine.mock.calls[0]![0]).not.toContain('Ctrl+D');
  expect(SLASH_COMMAND_HINTS.some((hint) => hint.command === '/shortcuts')).toBe(false);
  expect(renderReplHelp()).toContain('全屏终端快捷键');
  expect(renderReplHelp()).not.toMatch(/\/shortcut\s/);
});

it('keeps all three planet shades legible on the light landing page without changing its geometry', () => {
  const landing = (theme: 'light' | 'dark') =>
    renderOrbitalFrame(model({ color: true, theme, showSidebar: true }), 132, 34).lines;
  const light = landing('light');
  const dark = landing('dark');
  expect(light.map(stripAnsi)).toEqual(dark.map(stripAnsi));
  for (const rgb of ['180;99;8', '146;72;9', '103;46;12']) {
    expect(light.join('')).toContain('38;2;' + rgb);
  }
  for (const rgb of ['255;230;163', '240;198;116', '184;138;59']) {
    expect(dark.join('')).toContain('38;2;' + rgb);
    expect(light.join('')).not.toContain('38;2;' + rgb);
  }
});

it.each([
  { terminal: 'windows', color: true, sync: true },
  { terminal: 'windows', color: false, sync: false },
  { terminal: 'other', color: true, sync: false },
])(
  'syncs and restores the Windows Terminal background and cursor only when applicable ($terminal, color=$color)',
  async ({ terminal, color, sync }) => {
    const input = process.stdin;
    const output = process.stdout;
    const descriptors = [
      [input, 'isTTY'],
      [output, 'isTTY'],
      [input, 'setRawMode'],
    ] as const;
    const previous = descriptors.map(([stream, key]) => Object.getOwnPropertyDescriptor(stream, key));
    const write = vi.spyOn(output, 'write').mockReturnValue(true);
    const resume = vi.spyOn(input, 'resume').mockReturnValue(input);
    const pause = vi.spyOn(input, 'pause').mockReturnValue(input);
    vi.stubEnv('WT_SESSION', terminal === 'windows' ? 'test' : undefined);
    vi.stubEnv('TERM', 'xterm-256color');
    vi.stubEnv('TERM_PROGRAM', undefined);
    vi.stubEnv('TMUX', undefined);
    Object.defineProperty(input, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(output, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(input, 'setRawMode', { value: vi.fn(), configurable: true });
    const tui = createOrbitalTui({
      hints: SLASH_COMMAND_HINTS,
      initialModel: model({ color, theme: 'dark' }),
    });
    try {
      tui.enter();
      tui.setEntry({ kind: 'user', text: '测试' });
      tui.renderNow();
      input.emit('data', '/theme light\r');
      tui.updateTelemetry({ stepCount: 2 });
      tui.renderNow();
      await tui.leave();
      const text = write.mock.calls.map(([chunk]) => String(chunk)).join('');
      const changes = text.match(/\x1b\](?:11|12|111|112);[^\x1b]*\x1b\\/g) ?? [];
      expect(changes).toEqual(
        sync
          ? [
              '\x1b]11;#10141e\x1b\\',
              '\x1b]12;#e1e6f1\x1b\\',
              '\x1b]11;#deddd5\x1b\\',
              '\x1b]12;#242b37\x1b\\',
              '\x1b]111;\x1b\\',
              '\x1b]112;\x1b\\',
            ]
          : [],
      );
    } finally {
      await tui.leave();
      descriptors.forEach(([stream, key], i) => {
        const descriptor = previous[i];
        if (descriptor) Object.defineProperty(stream, key, descriptor);
        else Reflect.deleteProperty(stream, key);
      });
      vi.unstubAllEnvs();
      write.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
    }
  },
);

it('limits WinPTY compatibility to Termius on Windows without true color', () => {
  const env = { TERM_PROGRAM: 'Termius' };
  expect(usesTermiusWinpty('win32', env)).toBe(true);
  expect(usesTermiusWinpty('linux', env)).toBe(false);
  expect(usesTermiusWinpty('win32', { ...env, WT_SESSION: 'test' })).toBe(false);
  expect(usesTermiusWinpty('win32', { ...env, COLORTERM: 'truecolor' })).toBe(false);
  expect(usesTermiusWinpty('win32', {})).toBe(false);
});

it.each(['light', 'dark'] as const)('uses a single Termius canvas and a gold disc in %s mode', (theme) => {
  const options = model({
    theme,
    winpty: true,
    color: true,
    showSidebar: true,
    satellites: [{ id: 'main', role: 'main', status: 'idle' }],
  });
  const landing = renderOrbitalFrame(options, 132, 34).lines.join('');
  const compact = renderOrbitalFrame(options, 69, 24).lines.join('');
  expect(stripAnsi(compact)).toContain('(=================)');
  const chat = renderOrbitalFrame(
    { ...options, entries: [{ kind: 'user', text: '检查一下配色' }] },
    132,
    34,
  ).lines.join('');
  const backgrounds = new Set(
    [...(landing + chat).matchAll(/\x1b\[([\d;]+)m/g)]
      .flatMap((match) => match[1]!.split(';'))
      .filter((code) => /^(4[0-7]|10[0-7])$/.test(code)),
  );
  expect([...backgrounds]).toEqual([theme === 'light' ? '47' : '40']);
  for (const frame of [0, 4, 8]) {
    const logo = renderSaturnLogo(frame, true, theme, true);
    const disc = logo.slice(2, 9).join('');
    expect(disc).toContain('\x1b[33m');
    expect(disc).toContain('\x1b[96m');
    expect(logo.map(stripAnsi)).toEqual(renderSaturnLogo(frame, false, theme, true));
  }
});

it('keeps Termius borders, member state and shortcuts clear of the WinPTY right edge', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const columns = process.stdout.columns;
  process.stdout.columns = 192;
  const tui = createOrbitalTui({
    hints: SLASH_COMMAND_HINTS,
    initialModel: model({
      color: true,
      winpty: true,
      theme: 'light',
      showSidebar: true,
      satellites: [{ id: 'main', role: 'main', status: 'idle' }],
      modeRef: 'default@1',
      permissionMode: 'full',
      modelId: 'deepseek-flash',
      reasoningEffort: 'high',
    }),
  });
  try {
    tui.enter();
    const light = screen();
    expect(light).toMatch(/◉ main +空闲/);
    expect(light).toContain('╭─ ◉ main ∙ default@1 ∙ full');
    expect(light).toContain('Enter ↵ │');
    expect(light).toContain('Ctrl+B 侧栏  / 命令');
    for (const row of light.split('\n').filter((line) => /main|Enter|╰|CACHE/.test(line))) {
      expect(row).not.toMatch(/[◎·]/);
      expect(stringDisplayWidth(row)).toBe(191);
    }
    const last = () => String(output.mock.calls.at(-1)?.[0]);
    expect(last()).toContain('\x1b[0;30;47m');
    expect(last()).not.toContain('\u00a0');
    expect(last()).toContain('\x1b[138G');
    expect(last()).toContain('\x1b[191G');
    expect(last()).not.toMatch(/(?:38|48);2;|\x1b\[31m/);
    process.stdin.emit('data', '/theme dark\r');
    expect(last()).toContain('\x1b[0;37;40m');
    expect(last()).not.toContain('\u00a0');
    expect(last()).not.toMatch(/(?:38|48);2;/);
    expect(screen()).toBe(light);
    process.stdout.columns = 112;
    tui.setEntry({ kind: 'user', text: '保留 ◎ · …' });
    tui.renderNow();
    expect(screen()).toContain('保留 ◎ · …');
    expect(screen()).toContain('╰' + '─'.repeat(109) + '╯');
    expect(last()).toContain('\x1b[80G');
    expect(last()).toContain('\x1b[111G');
  } finally {
    await tui.leave();
    process.stdout.columns = columns;
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('changes the live terminal palette locally while retaining the timeline and both detail shortcuts', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const immediate = vi.fn();
  const tui = createOrbitalTui({
    hints: SLASH_COMMAND_HINTS,
    initialModel: model({ theme: 'dark', color: true, activeRun: true, modeRef: 'default@1' }),
  });
  const send = (keys: string) => process.stdin.emit('data', keys);
  const last = () => String(output.mock.calls.at(-1)?.[0]);
  try {
    tui.onImmediateSubmission(immediate);
    tui.setEntry({ kind: 'user', text: '检查中文🌙' });
    tui.setEntry({ kind: 'assistant', text: '结果如下' });
    tui.setEntry({ kind: 'tool', activity: 'read_file', text: '', detail: 'file contents' });
    tui.enter();
    expect(last()).toContain('48;2;16;20;30');
    expect(last()).toContain('48;2;31;32;48');
    expect(screen()).toContain('✦ Saturn');
    expect(screen()).toContain('◎ main · default@1');
    const original = screen();
    send('/theme');
    expect(screen()).toContain('当前: dark');
    send('\r');
    expect(last()).toContain('48;2;222;221;213');
    expect(last()).toContain('48;2;209;205;220');
    expect(last()).toContain('48;2;203;205;199');
    expect(screen()).toBe(original);
    send('\x0f');
    expect(screen()).toContain('file contents');
    send('/theme dark\r');
    expect(last()).toContain('48;2;16;20;30');
    expect(screen()).toContain('file contents');
    send('\x0f');
    expect(screen()).toBe(original);
    send('/theme invalid\r');
    expect(screen()).toContain('用法：/theme');
    send('/theme light\r');
    expect(last()).toContain('48;2;222;221;213');
    send('继续\r');
    expect(immediate).not.toHaveBeenCalled();
    await expect(tui.waitForSubmission()).resolves.toBe('继续');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('respects a colorless terminal when switching themes', () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ color: false }) });
  try {
    tui.enter();
    process.stdin.emit('data', '/theme\r');
    expect(screen()).toContain('终端已禁用颜色');
    expect(output.mock.calls.map(([chunk]) => String(chunk)).join('')).not.toContain('48;2;');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('uses measured timing and full patch hunks only, keeping decorations out of copied text', () => {
  const input = [
    '*** Begin Patch',
    '*** Update File: src/布局.ts',
    '@@',
    '-old',
    '+new',
    '+more',
    '*** End Patch',
  ].join('\n');
  const args = JSON.stringify({ kind: 'json', value: { input } });
  const request = {
    type: 'tool.call.requested',
    position: '1',
    toolName: 'apply_patch',
    toolArguments: args,
  };
  const start = { type: 'tool.call.started', position: '2', occurredAt: '2026-01-01T00:00:00.000Z' };
  const done = {
    type: 'tool.call.settled',
    position: '3',
    toolName: 'apply_patch',
    toolStatus: 'success' as const,
    effect: 'applied',
    occurredAt: '2026-01-01T00:00:01.200Z',
  };
  const first = groupToolEntry(request, undefined, { text: '', detail: 'args' });
  const second = groupToolEntry(start, first, { text: '', detail: 'start' });
  const entry = groupToolEntry(done, second, { kind: 'tool' as const, ...renderConversationEvent(done)! });
  const frame = renderOrbitalFrame(model({ entries: [entry], color: true }), 64, 12);
  expect(stripAnsi(frame.lines[0]!)).toMatch(/^✓ 更新 src\/布局.ts +\+2 −1  1.2s $/);
  expect(frame.allSelectionRows[0]?.text).toBe('✓ 更新 src/布局.ts');
  expect(renderOrbitalFrame(model({ entries: [entry] }), 20, 12).lines.join('')).not.toContain('+2');
  expect(
    groupToolEntry({ ...request, toolArguments: args.slice(0, -1) }, undefined, { text: '' }),
  ).not.toHaveProperty('patchStats');
  expect(groupToolEntry({ ...done, effect: 'none' }, second, { text: '' })).not.toHaveProperty('patchStats');
  const unchanged = renderConversationEvent({ ...done, effect: 'none' })!;
  expect(unchanged.text).toContain('文件已符合要求');
  expect(unchanged.activity).toBeUndefined();
  expect(groupToolEntry(done, undefined, { text: '' })).not.toHaveProperty('durationMs');
});

it('keeps wrapped selections, links and column counts identical in both themes', () => {
  const text = '🌙 终端测试'.repeat(5) + '\n第二行';
  const entries: OrbitalEntry[] = [
    { kind: 'user', text },
    { kind: 'assistant', text: '[文档](https://example.com/docs)' },
  ];
  for (const cols of [20, 34, 72, 120]) {
    const view = model({ color: true, entries, hyperlinks: true, showSidebar: true });
    const frames = (['light', 'dark'] as const).map((theme) =>
      renderOrbitalFrame({ ...view, theme }, cols, 24),
    );
    const [light, dark] = frames;
    expect(light!.lines.map(stripAnsi)).toEqual(dark!.lines.map(stripAnsi));
    expect(light!.lines[0]).not.toBe(dark!.lines[0]);
    for (const frame of frames) {
      expect(frame.lines.join('')).toContain('https://example.com/docs');
      expect(frame.lines.every((line) => stringDisplayWidth(line) === cols)).toBe(true);
      const rows = frame.allSelectionRows;
      const end = rows.findIndex((row) => row.text === '');
      expect(selectRows(rows, { x: 1, y: 1 }, { x: cols, y: end }).text).toBe(text);
    }
  }
});

it('renders reviewed wide and narrow text snapshots', () => {
  for (const [cols, rows, state] of [
    [120, 22, model({ showSidebar: true, satellites: [{ id: 'main', role: 'main', status: 'idle' }] })],
    [40, 12, model({ pauseReason: 'tool_outcome_unknown' })],
  ] as const) {
    const frame = renderOrbitalFrame({ ...state, logoDotAspect: 1 }, cols, rows);
    expect(frame.lines.map((line) => line.trimEnd()).join('\n')).toMatchSnapshot(`${cols}x${rows}`);
  }
});

it('scrolls the first and last feed rows without scrolling the dock', () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 40 });
  Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 10 });
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    for (let i = 0; i < 30; i++) tui.appendEntry('system', `history ${i}`);
    tui.renderNow();
    const wheel = (y: number) => process.stdin.emit('data', `\x1b[<64;2;${y}M`);
    output.mockClear();
    wheel(1);
    expect(output).toHaveBeenCalledTimes(1);
    expect(output.mock.calls.at(-1)?.[0]).toContain('↓ 回到最新 (3行)');
    wheel(6);
    expect(output).toHaveBeenCalledTimes(2);
    expect(output.mock.calls.at(-1)?.[0]).toContain('↓ 回到最新 (6行)');
    wheel(7);
    wheel(8);
    wheel(10);
    expect(output).toHaveBeenCalledTimes(2);
    tui.setEntry({ kind: 'assistant', text: 'newest draft', streaming: true }, 'draft');
    tui.renderNow();
    expect(output.mock.calls.at(-1)?.[0]).toContain('↓ 有新输出 · 回到最新');
    process.stdin.emit('data', '\x1b[<0;39;6M');
    expect(output.mock.calls.at(-1)?.[0]).not.toContain('回到最新');
    process.stdin.emit('data', '\x1b[1;5H');
    expect(output.mock.calls.at(-1)?.[0]).toContain('回到最新');
    process.stdin.emit('data', '\x1b[1;3F');
    expect(output.mock.calls.at(-1)?.[0]).not.toContain('回到最新');
    wheel(1);
    process.stdin.emit('data', '\x1b[27u');
    expect(output.mock.calls.at(-1)?.[0]).not.toContain('回到最新');
    wheel(1);
    process.stdin.emit('data', '\x1b[F');
    expect(output.mock.calls.at(-1)?.[0]).not.toContain('回到最新');
    for (const prompt of ['next message', '/steer change direction']) {
      wheel(1);
      process.stdin.emit('data', prompt + '\r');
      expect(output.mock.calls.at(-1)?.[0]).not.toContain('回到最新');
    }
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
    if (cols) Object.defineProperty(process.stdout, 'columns', cols);
    else Reflect.deleteProperty(process.stdout, 'columns');
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
    else Reflect.deleteProperty(process.stdout, 'rows');
  }
});

it('places remote collaboration ahead of TODO without replacing the current model', () => {
  const frame = renderOrbitalFrame(
    model({
      showSidebar: true,
      modelId: 'fixture-model',
      collaboration: {
        kind: 'remote',
        member: 'Bob',
        role: 'lead',
        scope: '1 个会话 · 2 个卫星',
        pendingApprovals: 3,
      },
      todos: [{ id: 'x', content: 'Check the timeline', status: 'completed' }],
    }),
    120,
    26,
  );
  const screen = frame.lines.join('\n');
  expect(screen).toContain('fixture-model');
  expect(screen).toContain('Bob · lead');
  expect(screen).toMatch(/待审批.*3/);
  expect(screen.indexOf('协作')).toBeLessThan(screen.indexOf('任务进度'));
  expect(renderOrbitalFrame(model({ showSidebar: true }), 120, 26).lines.join('\n')).not.toContain('协作');
});

it('renders assistant Markdown and folds 50 ordinary tool results while keeping user input literal', () => {
  const frame = renderOrbitalFrame(
    model({
      color: true,
      entries: [
        { kind: 'assistant', text: '# 中文标题\n\n**下一步** 🚀\n\n- [x] 完成' },
        ...Array.from({ length: 50 }, () => ({
          kind: 'tool' as const,
          activity: 'command' as const,
          text: '',
        })),
      ],
      buffer: '**原文**',
      cursor: 0,
    }),
    48,
    18,
  );
  const text = stripAnsi(frame.lines.join('\n'));
  expect(text).toContain('中文标题');
  expect(text).toContain('☑ 完成');
  expect(text).toContain('运行 50 条命令');
  expect(text).toContain('**原文**');
  expect(frame.lines.join('\n')).toContain('\x1b[1;36m中文标题\x1b[0m');
});

it('keeps the cursor visible when a trailing backslash continues a tall draft', async () => {
  const { output } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    const submission = tui.waitForSubmission();
    const draft = 'abc\n'.repeat(30) + 'tail';
    process.stdin.emit('data', '\x1b[200~' + draft + '\x1b[201~');
    process.stdin.emit('data', '\\');
    output.mockClear();
    process.stdin.emit('data', '\r');
    expect(String(output.mock.calls.at(-1)?.[0])).toMatch(/\x1b\[\?25h$/);
    process.stdin.emit('data', 'done\r');
    expect(await submission).toBe(draft + '\ndone');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('uses LF for Ctrl+J, keeps pasted newlines in the draft, and submits on CR', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    const submission = tui.waitForSubmission();
    process.stdin.emit('data', 'one');
    process.stdin.emit('data', '\n');
    process.stdin.emit('data', '\x1b[200~two\r\nthree\x1b[201~');
    process.stdin.emit('data', '\r');
    expect(await submission).toBe('one\ntwo\nthree');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('renders pasted TSV and indented text as cells but submits the original tab bytes', async () => {
  const screen = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    const submission = tui.waitForSubmission();
    process.stdin.emit('data', '\x1b[200~A\tB\r\n\techo ok\x07\x1b[201~');
    expect(screen.screen()).toContain('A    B');
    expect(screen.screen()).toContain('    echo ok');
    expect(screen.screen()).not.toContain('\t');
    process.stdin.emit('data', '\r');
    expect(Buffer.from((await submission)!)).toEqual(Buffer.from('A\tB\n\techo ok'));
  } finally {
    tui.leave();
    screen.output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('keeps the unsent draft and every painted cursor address inside the real terminal on resize', async () => {
  const screen = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const originalCols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const originalRows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  const size = (cols: number, rows: number) => {
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: cols });
    Object.defineProperty(process.stdout, 'rows', { configurable: true, value: rows });
  };
  size(80, 6);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    const submission = tui.waitForSubmission();
    process.stdin.emit('data', 'ORBIT-SHORT');
    for (const height of [6, 8, 10, 2, 1, 6]) {
      for (const width of [80, 81]) {
        screen.output.mockClear();
        size(width, height);
        process.stdout.emit('resize');
        tui.renderNow();
        const output = screen.output.mock.calls.map((args) => String(args[0])).join('');
        const positions = Array.from(output.matchAll(/\x1b\[(\d+);(\d+)H/g));
        expect(positions.length).toBeGreaterThan(0);
        expect(positions.every(([, y, x]) => +y! >= 1 && +y! <= height && +x! >= 1 && +x! <= width)).toBe(
          true,
        );
        expect(screen.readLines().slice(0, height).join('\n')).toContain('ORBIT-SHORT');
      }
    }
    process.stdin.emit('data', '\r');
    expect(await submission).toBe('ORBIT-SHORT');
  } finally {
    tui.leave();
    screen.output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
    if (originalCols) Object.defineProperty(process.stdout, 'columns', originalCols);
    else Reflect.deleteProperty(process.stdout, 'columns');
    if (originalRows) Object.defineProperty(process.stdout, 'rows', originalRows);
    else Reflect.deleteProperty(process.stdout, 'rows');
  }
});

it('preserves the display column when moving to a line with a combining character', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    const submission = tui.waitForSubmission();
    process.stdin.emit('data', 'e\u0301x\nab');
    process.stdin.emit('data', '\x1b[A');
    process.stdin.emit('data', '!\r');
    expect(await submission).toBe('e\u0301x!\nab');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each([
  ['backspace after a combining character', 'ae\u0301b', ['\x1b[D', '\x7f'], 'ab'],
  ['backspace after a joined emoji', 'a👩🏽‍💻b', ['\x1b[D', '\x7f'], 'ab'],
  ['delete before a joined emoji', 'a👩🏽‍💻b', ['\x01', '\x1b[C', '\x1b[3~'], 'ab'],
  ['backspace after an insertion joins a combining mark', '\u0301b', ['\x01', 'e', '\x7f'], 'b'],
] as const)('edits a whole grapheme with %s', async (_name, draft, keys, expected) => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    const submission = tui.waitForSubmission();
    process.stdin.emit('data', draft);
    for (const key of keys) process.stdin.emit('data', key);
    process.stdin.emit('data', '\r');
    expect(await submission).toBe(expected);
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('moves from the highlighted completion after telemetry removes candidates', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const values = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const tui = createOrbitalTui({
    hints: [
      {
        command: '/choose',
        summary: 'Choose an option',
        takesArgs: true,
        argOptions: (_args, ctx) =>
          values.slice(0, ctx.profileName === 'expanded' ? 8 : 3).map((value) => ({ value, summary: value })),
      },
    ],
    initialModel: model({ profileName: 'expanded' }),
  });
  try {
    tui.enter();
    const submission = tui.waitForSubmission();
    process.stdin.emit('data', '/choose ');
    process.stdin.emit('data', '\x1b[A');
    expect(screen()).toContain('▸ eight');
    expect(screen()).toContain('8/8 ▲');

    tui.updateTelemetry({ profileName: 'reduced' });
    tui.renderNow();
    expect(screen()).toContain('▸ three');
    process.stdin.emit('data', '\x1b[B');
    expect(screen()).toContain('▸ one');
    process.stdin.emit('data', '\t\r');
    expect(await submission).toBe('/choose one');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each([
  { terminal: 'kitty', up: '\x1b[1;1:9A', down: '\x1b[1;1:9B' },
  { terminal: 'kitty with Num Lock', up: '\x1b[1;129A', down: '\x1b[1;129B' },
  { terminal: 'kitty with both locks', up: '\x1b[1;193A', down: '\x1b[1;193B' },
  { terminal: 'rxvt', up: '\x1b[a', down: '\x1b[b' },
])('navigates the slash palette with $terminal arrows', ({ up, down }) => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    process.stdin.emit('data', '/');
    expect(screen()).toContain(`▸ ${SLASH_COMMAND_HINTS[0]!.command}`);
    process.stdin.emit('data', up);
    expect(screen()).toContain(`▸ ${SLASH_COMMAND_HINTS.at(-1)!.command}`);
    expect(screen()).not.toContain('/9A');
    process.stdin.emit('data', down);
    expect(screen()).toContain(`▸ ${SLASH_COMMAND_HINTS[0]!.command}`);
    expect(screen()).not.toContain('/9B');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('preserves explicit slash arguments separated by Unicode whitespace when completing or submitting', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: [{ command: '/note', summary: 'Note' }], initialModel: model() });
  try {
    tui.enter();
    const submission = tui.waitForSubmission();
    process.stdin.emit('data', '\x1b[200~/note\u00a0literal\x1b[201~');
    process.stdin.emit('data', '\t\r');
    expect(await submission).toBe('/note\u00a0literal');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('shows both settings and scope before approving a configuration edit', () => {
  const frame = renderOrbitalFrame(
    model({
      approvalPrompt: {
        approvalId: 'a',
        toolCallId: 'b',
        toolName: 'saturn_config',
        reason: 'confirm',
        resources: [
          'apply user TOML · default@1 · default_concurrency 3 → 8 · ceiling 10 → 10',
          'max_concurrency 10 → 10',
          'before:digest',
          'after:digest',
        ],
      },
    }),
    48,
    18,
  );
  const text = frame.lines.join('\n');
  for (const label of [
    '保存 用户配置 · default@1',
    '默认并发 3 → 8',
    '配置上限 10 → 10',
    '生效上限 10 → 10',
    '[y]',
  ])
    expect(text).toContain(label);
  expect(text).not.toContain('digest');
});

it('keeps small-window palettes and approval controls above the dock', () => {
  const palette = renderOrbitalFrame(model({ buffer: '/', cursor: 1, paletteIndex: 6 }), 40, 10);
  expect(palette.lines[0]).toContain('Commands (/)');
  expect(palette.lines.join('\n')).toContain(`▸ ${SLASH_COMMAND_HINTS[6]!.command}`);
  expect(palette.lines[5]!.trimEnd()).toMatch(/^╰─+╯$/);
  const approval = renderOrbitalFrame(
    model({
      showDetails: true,
      approvalPrompt: {
        approvalId: 'approval',
        toolCallId: 'call',
        toolName: 'run_process',
        resources: ['node', '.', 'one', 'two', 'three'],
        reason: 'required',
      },
    }),
    40,
    10,
  );
  expect(approval.lines.join('\n')).toContain('Approval Required');
  expect(approval.lines.join('\n')).toContain('[y]');
  expect(approval.lines.at(-1)).toContain('CTX -- · TPS --');
});

it('scrolls a seven-row palette viewport through the full list with a position counter', () => {
  const options = Array.from({ length: 25 }, (_, index) => ({ value: `item-${index + 1}`, summary: '' }));
  for (const [index, counter, start] of [
    [0, '1/25 ▼', 0],
    [9, '10/25 ▲▼', 6],
    [10, '11/25 ▲▼', 7],
    [24, '25/25 ▲', 18],
  ] as const) {
    const frame = renderOrbitalFrame(
      model({
        paletteIndex: index,
        paletteState: {
          kind: 'args',
          command: '/fixture',
          prefixArgs: [],
          partial: '',
          hasSpace: true,
          options,
        },
      }),
      72,
      24,
    );
    expect(frame.lines.find((line) => line.includes('─ /fixture'))).toContain(counter);
    const visible = frame.lines.flatMap((line) => line.match(/\bitem-\d+\b/g) ?? []);
    expect(visible).toEqual(options.slice(start, start + 7).map(({ value }) => value));
    expect(frame.lines.some((line) => line.includes(`▸ ${options[index]!.value} `))).toBe(true);
  }
});

it.each([67, 62, 40])('aligns the compact Saturn ASCII logo line 6 with line 4 at width %i', (cols) => {
  const frame = renderOrbitalFrame(model({ showSidebar: cols >= 100 }), cols, 24);
  const line4 = frame.lines.find((line) => line.includes(".--'"));
  const line6 = frame.lines.find((line) => line.includes("'--.."));
  expect(line4).toBeDefined();
  expect(line6).toBeDefined();
  expect(line6!.indexOf("'--..")).toBe(line4!.indexOf(".--'"));
});

it('renders streamlined sidebar with SESSION, TODO prioritization/truncation, and SATELLITES', () => {
  const emptyFrame = renderOrbitalFrame(
    model({
      showSidebar: true,
      sessionId: 'sess-should-not-display',
      runCount: 3,
      turnCount: 7,
      stepCount: 116,
      mainTurn: { ordinal: 5, status: 'paused' },
      pauseReason: 'approval',
      todos: [],
      satellites: [{ id: 'main', role: 'main', status: 'idle' }],
    }),
    120,
    24,
  );
  const emptyText = emptyFrame.lines.join('\n');
  expect(emptyText).not.toContain('ORBITAL TELEMETRY');
  expect(emptyText).toContain('工作区');
  expect(emptyText).toContain('workspace');
  expect(emptyText).toContain('D:');
  expect(emptyText).toContain('轮次 5（待审批）  步数 116');
  expect(emptyText).not.toContain('当前模型');
  expect(emptyText).not.toContain('任务进度');
  expect(emptyText).not.toContain('(暂无待办)');
  expect(emptyText).toMatch(/智能体 ─+ 1/);
  expect(emptyText).not.toContain('CORE');
  expect(emptyText).not.toContain('EXTENSIONS');
  expect(emptyText).not.toContain('ID:');
  expect(emptyText).not.toContain('sess-should-not-display');
  const emptyStepIdx = emptyFrame.lines.findIndex((line) => line.includes('步数 116'));
  const emptySatIdx = emptyFrame.lines.findIndex((line) => line.includes('智能体'));
  expect(emptySatIdx - emptyStepIdx).toBe(2);

  const todoFrame = renderOrbitalFrame(
    model({
      showSidebar: true,
      runCount: 1,
      turnCount: 4,
      todos: [
        { id: '1', content: 'done item', status: 'completed' },
        { id: '2', content: 'active item', status: 'in_progress' },
        { id: '3', content: 'queued item', status: 'pending' },
        { id: '4', content: 'dropped item', status: 'cancelled' },
      ],
      satellites: [
        { id: 'main', role: 'main', status: 'running' },
        { id: 'worker-1', role: 'worker', status: 'running', task: 'Inspect' },
      ],
    }),
    120,
    17,
  );
  const todoText = todoFrame.lines.join('\n');
  expect(todoText).toMatch(/任务进度 ─+ 1\/4/);
  expect(todoText).toContain('▸ active item');
  expect(todoText).toContain('○ queued item');
  expect(todoText).toContain('+2 项...');
  expect(todoText).toMatch(/智能体 ─+ 2/);
  expect(todoText).toContain('worker-1');
});

it('shows concurrent member activity and a single-line reasoning summary in the run status', () => {
  const started = '2026-11-24T00:00:00.000Z';
  const nowMs = Date.parse(started) + 42000;
  const agent = (memberId: string) => ({ memberId, agentSessionId: memberId as never, stepCount: 1 });
  const satellites = ['main', 'static', 'dynamic', 'rop'].map((id) => ({
    id,
    role: id === 'main' ? ('main' as const) : ('worker' as const),
    status: 'running',
  }));
  const liveAgents = {
    main: { ...agent('main'), phase: 'idle' as const },
    static: {
      ...agent('static'),
      phase: 'thinking' as const,
      requestStartedAt: started,
      retryAttempt: 2,
      retryMaxAttempts: 3,
      reasoningSummary: '\x1b[31mChecking\n evidence\x1b[0m',
    },
    dynamic: {
      ...agent('dynamic'),
      phase: 'tool' as const,
      currentTool: 'run_process',
      stepCount: 12,
      lastActivityAt: new Date(nowMs).toISOString(),
    },
    rop: { ...agent('rop'), phase: 'waiting_approval' as const },
  };
  const options = { showSidebar: true, activeRun: true, nowMs, satellites, liveAgents };
  const frame = renderOrbitalFrame(model(options), 100, 26).lines.join('\n');
  expect(frame).toMatch(/├─ ⠋ static 42s · retry 2\/3 +思考中/);
  expect(frame).toMatch(/├─ ⠋ dynamic run_process +调用中/);
  expect(frame).toMatch(/└─ ◉ rop +待审批/);
  expect(frame).toContain('dynamic · run_process · step 12');
  expect(frame).not.toContain('Checking evidence');
  expect(frame).not.toContain('\x1b[31m');
  const thinking = renderOrbitalFrame(
    model({
      ...options,
      liveAgents: {
        static: liveAgents.static,
      },
    }),
    150,
    26,
  );
  expect(thinking.lines.join('\n')).toContain('static · thinking 42s · retry 2/3');
  expect(thinking.lines.join('\n')).toMatch(/├─ ⠋ static 42s · retry 2\/3 +思考中/);
  expect(thinking.lines.join('\n')).not.toContain('Checking evidence');
  const toolFrame = renderOrbitalFrame(
    model({ ...options, liveAgents: { dynamic: liveAgents.dynamic } }),
    150,
    26,
  );
  expect(toolFrame.lines.join('\n')).toContain('dynamic · run_process · step 12');
  const waiting = renderOrbitalFrame(model({ ...options, liveAgents: { rop: liveAgents.rop } }), 150, 26);
  expect(waiting.lines.join('\n')).toContain('rop · awaiting approval');
});

it('renders one orbit-tree row and click target per active satellite and hides finished workers', () => {
  const activeWorkers = [
    ['launching', '思考中', '⠹'],
    ['thinking', '思考中', '⠹'],
    ['tool', '调用中', '⠹'],
    ['waiting_approval', '待审批', '◉'],
    ['idle', '空闲', '·'],
    ['queued', '排队中', '·'],
  ] as const;
  const finishedWorkers = ['completed', 'failed', 'interrupted', 'cancelled'] as const;
  const main = { id: 'main', role: 'main' as const, status: 'idle' };
  const satellites = [
    main,
    ...activeWorkers.map(([status], index) => ({
      id: `worker${index}`,
      role: 'worker' as const,
      status,
      task: index === 0 ? 'See\nlogs' : '很长的活动'.repeat(10),
    })),
    ...finishedWorkers.map((status, index) => ({
      id: `done${index}`,
      role: 'worker' as const,
      status,
      task: 'Finished task',
    })),
  ];
  const view = model({ color: true, showSidebar: true, satellites, spinnerFrame: 2 });
  const frame = renderOrbitalFrame(view, 120, 30);
  const plain = stripAnsi(frame.lines.join('\n'));
  expect(plain).toMatch(new RegExp(`智能体 ─+ ${1 + activeWorkers.length}`));
  for (const status of ['已完成', '失败', '已中断', '已取消']) expect(plain).toContain('1 ' + status);
  expect(frame.sidebarTargets.map((target) => target.memberId)).toEqual([
    main.id,
    ...activeWorkers.map((_, index) => `worker${index}`),
  ]);
  const [root, ...children] = frame.sidebarTargets.map(({ row }) => frame.lines[row - 1]!);
  expect(stripAnsi(root!)).toMatch(/◎ main +执行中$/);
  for (const [index, [, label, glyph]] of activeWorkers.entries()) {
    const line = children[index]!;
    const branch = index === activeWorkers.length - 1 ? '└─' : '├─';
    expect(stripAnsi(line)).toContain(`${branch} ${glyph} worker${index}`);
    expect(stripAnsi(line)).toMatch(new RegExp(` +${label}$`));
    expect(stringDisplayWidth(line)).toBe(120);
  }
  expect(plain).not.toContain('done0');
  expect(plain).not.toContain('done1');
  expect(plain).not.toContain('done2');
  expect(stripAnsi(children[0]!)).toContain('worker0 See logs');
  expect(stripAnsi(children[1]!)).not.toContain('很长的活动');
  const nextPlain = stripAnsi(renderOrbitalFrame({ ...view, spinnerFrame: 4 }, 120, 30).lines.join('\n'));
  expect(nextPlain).toContain('○ worker3');
  expect(nextPlain).toContain('⠼ worker0');
  const idle = renderOrbitalFrame({ ...view, satellites: [main] }, 120, 30);
  expect(stripAnsi(idle.lines[idle.sidebarTargets[0]!.row - 1]!)).toMatch(/◎ main +空闲$/);

  // Even with many completed solvers ahead, active/queued solvers remain visible within a compact terminal height
  const manyCompleted = [
    main,
    ...Array.from({ length: 10 }, (_, idx) => ({
      id: `old-done-${idx}`,
      role: 'worker' as const,
      status: 'completed',
    })),
    ...Array.from({ length: 5 }, (_, idx) => ({
      id: `live-solver-${idx}`,
      role: 'worker' as const,
      status: idx < 3 ? 'running' : 'waiting',
    })),
  ];
  const compact = renderOrbitalFrame(
    model({ showSidebar: true, activeRun: true, satellites: manyCompleted }),
    120,
    24,
  );
  const compactPlain = stripAnsi(compact.lines.join('\n'));
  expect(compactPlain).toMatch(/智能体 ─+ 6 · 10 已完成/);
  expect(compact.sidebarTargets.map((t) => t.memberId)).toEqual([
    'main',
    'live-solver-0',
    'live-solver-1',
    'live-solver-2',
    'live-solver-3',
    'live-solver-4',
  ]);
  expect(compactPlain).not.toContain('old-done-0');
});

it('keeps detaching visible on a narrow Worker view with pending approval', () => {
  const frame = renderOrbitalFrame(
    model({
      activeRun: true,
      detaching: true,
      teamMember: 'worker',
      boardUrl: 'http://127.0.0.1:45678',
      approvalPrompt: {
        approvalId: 'approval',
        toolCallId: 'call',
        toolName: 'shell',
        resources: [],
        reason: 'Await approval',
      },
    }),
    22,
    10,
  );
  expect(frame.lines.join('\n')).toContain('正在分离');
});

it('requires double Ctrl+C within 2000ms to exit and ignores Ctrl+D', async () => {
  vi.useFakeTimers();
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    const waitPromise = tui.waitForSubmission();

    // Ctrl+D does not exit
    process.stdin.emit('data', '\x04');
    // 1st Ctrl+C shows hint
    process.stdin.emit('data', '\x03');
    expect(output.mock.calls.at(-1)?.[0]).toContain('再按一次 Ctrl+C 退出');

    // Expire 2000ms window, then 1st Ctrl+C again should re-arm rather than exit
    vi.advanceTimersByTime(2001);
    process.stdin.emit('data', '\x03');
    expect(output.mock.calls.at(-1)?.[0]).toContain('再按一次 Ctrl+C 退出');

    // 2nd Ctrl+C within 2000ms exits
    process.stdin.emit('data', '\x03');
    await expect(waitPromise).resolves.toBeNull();
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
    vi.useRealTimers();
  }
});

it('removes /planner, /plan, /single, /ask and passes teamHint from /team', async () => {
  const writeLine = vi.fn();
  const submitAndFollow = vi.fn(async () => {});
  const onSessionChanged = vi.fn();
  const hooks: ReplHooks = {
    write: vi.fn(),
    writeLine,
    submitAndFollow,
    followRun: vi.fn(async () => {}),
    ensureConnected: vi.fn(async () => ({ owned: true, status: hostStatusFixture({ epoch: 1 }) })),
    refreshHostStatus: vi.fn(),
    onSessionChanged,
  };
  const state: ReplState = {
    workdir: process.cwd(),
    permissionMode: 'default',
    skillRefs: [],
    runCursors: new Map(),
  };

  for (const removed of ['/planner on', '/plan task', '/single task', '/ask task']) {
    writeLine.mockClear();
    await handleSlashCommand(removed, state, hooks);
    expect(writeLine.mock.calls[0]?.[0]).toContain('Unknown command:');
  }
  expect(SLASH_COMMAND_HINTS.some((h) => ['/planner', '/plan', '/single', '/ask'].includes(h.command))).toBe(
    false,
  );

  await handleSlashCommand('/team --concurrency 3 --max-members 4 analyze repo', state, hooks);
  expect(submitAndFollow).toHaveBeenCalledWith({
    text: 'analyze repo',
    teamHint: { force: true, concurrency: 3, maxMembers: 4 },
  });
});

it('rejects --planner and allows --concurrency/--max-members on submit', () => {
  expect(() => argumentsFor(['submit', '--text', 'hi', '--planner', 'auto'])).toThrow();
  const parsed = argumentsFor(['submit', '--text', 'hi', '--concurrency', '2', '--max-members', '4']);
  expect(parsed.values.concurrency).toBe('2');
  expect(parsed.values['max-members']).toBe('4');
});

it('renders team messages with Markdown and folds tools, file edits, failed commands, and team reports by default', () => {
  const entries = [
    { kind: 'user' as const, text: 'Solve challenge' },
    { kind: 'tool' as const, text: '› 已更新待办 (0/2)', activity: 'todo' as const },
    { kind: 'tool' as const, text: '', activity: 'list_dir' as const },
    { kind: 'tool' as const, text: '', activity: 'read_file' as const },
    { kind: 'tool' as const, text: '', activity: 'command' as const },
    { kind: 'tool' as const, text: '› 已执行 gdb · 退出码 1', activity: 'command_failed' as const },
    {
      kind: 'tool' as const,
      text: '› 已写入 solve.py',
      activity: 'write_file' as const,
      activityLabel: 'solve.py',
    },
    {
      kind: 'tool' as const,
      text: '› 已修改 gdbinput',
      activity: 'edit_file' as const,
      activityLabel: 'gdbinput',
    },
    {
      kind: 'team' as const,
      text: '## 结论\n\n发现 **格式化字符串** `printf(buf)` 漏洞\n\n- [x] 已确认',
      header: 'static → main',
      activity: 'team_report' as const,
      activityLabel: 'static',
      detail: '## 结论\n\n发现 **格式化字符串** `printf(buf)` 漏洞\n\n- [x] 已确认',
    },
    { kind: 'assistant' as const, text: '主代理最终回复。' },
  ];

  const collapsed = renderOrbitalFrame(model({ color: true, entries, showDetails: false }), 120, 20);
  const collapsedPlain = stripAnsi(collapsed.lines.join('\n'));
  expect(collapsedPlain).toContain('✓ 查看了 1 个目录 · 读取了 1 个文件');
  expect(collapsedPlain).toContain('✓ 更新 solve.py, gdbinput');
  expect(collapsedPlain).toContain('› 运行 2 条命令（1 非零）');
  expect(collapsedPlain).toContain('◎ 团队 · 已收到 1 份卫星汇报（static）');
  expect(collapsedPlain).toContain('主代理最终回复。');
  expect(collapsedPlain).not.toContain('发现 格式化字符串');
  expect(collapsedPlain).not.toContain('Ctrl+T 展开');

  const expanded = renderOrbitalFrame(model({ color: true, entries, showDetails: true }), 100, 24);
  const expandedRaw = expanded.lines.join('\n');
  const expandedPlain = stripAnsi(expandedRaw);
  expect(expandedPlain).toContain('◎ Team · static → main');
  expect(expandedPlain).toContain('☑ 已确认');
  expect(expandedPlain).not.toContain('## 结论');
  expect(expandedRaw).toContain('\x1b[1;33m结论\x1b[0m');
  expect(expandedRaw).toContain('\x1b[33mprintf(buf)\x1b[0m');
});

it('summarizes discovery tools in the feed and expands their actual results', () => {
  const toolOutput = ['src/search.ts', 'src/search.ts:8:findFiles()'];
  const entries = (['glob', 'grep'] as const).map((name, index) => ({
    kind: 'tool' as const,
    ...renderConversationEvent({
      position: String(index + 1),
      type: 'tool.call.settled',
      toolName: name,
      toolStatus: 'success',
      toolOutput: toolOutput[index]!,
    })!,
  }));
  const collapsed = renderOrbitalFrame(model({ entries, showDetails: false }), 100, 20).lines.join('\n');
  expect(collapsed).toContain('✓ 搜索了 2 次');
  expect(collapsed).not.toContain(toolOutput[0]);
  const expanded = renderOrbitalFrame(model({ entries, showDetails: true }), 100, 20).lines.join('\n');
  for (const output of toolOutput) expect(expanded).toContain(output);
});

it('renders one status row per Ledger and Skill block and keeps full output in details', () => {
  const outputs = [
    [
      'security_record_fact',
      { kind: 'fact', id: 'F1', category: 'target', confidence: 'verified', summary: '观察结果' },
      '{"summary":"观察结果","evidence":"RAW_FACT_DETAIL"}',
    ],
    [
      'security_record_hypothesis',
      {
        kind: 'hypothesis',
        id: 'H1',
        status: 'open',
        title: 'Hypothesis title',
        conclusion: 'RAW_HYPOTHESIS_DETAIL',
      },
      '{"title":"Hypothesis title","conclusion":"RAW_HYPOTHESIS_DETAIL"}',
    ],
    [
      'security_skill',
      { kind: 'skill', action: 'load', skill: 'project-audit', lines: 142 },
      'SKILL_MANIFEST_BODY',
    ],
    [
      'security_skill',
      { kind: 'skill', action: 'read', skill: 'project-audit', path: 'refs/check.md' },
      'SECURITY_REFERENCE_BODY',
    ],
    [
      'skill',
      { kind: 'skill', action: 'read', skill: 'docs', path: 'references/spec.md' },
      'SKILL_RESOURCE_BODY',
    ],
    ['skill', { kind: 'skill', action: 'list', count: 2 }, '{"skills":["RAW_LIST_DETAIL"]}'],
  ] as const;
  const entries = outputs.map(([toolName, toolBlock, toolOutput], index) => {
    const entry = renderConversationEvent({
      type: 'tool.call.settled',
      position: String(index + 1),
      toolName,
      toolStatus: 'success',
      toolBlock,
      toolOutput,
    })!;
    expect(entry.activity).toBeUndefined();
    return { ...entry, kind: entry.block! };
  });
  expect(entries.map(({ kind }) => kind)).toEqual(['ledger', 'ledger', 'skill', 'skill', 'skill', 'skill']);
  const view = model({
    entries: [...entries, { kind: 'tool', text: '', activity: 'read_file' }],
    color: true,
  });
  const frame = renderOrbitalFrame(view, 60, 35);
  const plain = stripAnsi(frame.lines.join('\n'));
  const bodyRows = plain.split('\n').slice(
    0,
    plain.split('\n').findIndex((line) => line.startsWith('╭')),
  );
  expect(bodyRows.filter((line) => line.startsWith('│ ')).map((line) => line.trimEnd())).toEqual([
    '│ ◆ LEDGER · 事实已写入 (F1 · target)',
    '│ ◇ LEDGER · 假设已写入 (H1 · open)',
    '│ ◈ SKILL · 已加载 project-audit',
    '│ ◈ SKILL · 已读取 project-audit / refs/check.md',
    '│ ◈ SKILL · 已读取 docs / references/spec.md',
    '│ ◈ SKILL · 已列出技能 (2)',
  ]);
  expect(plain).toContain('✓ 读取了 1 个文件');
  expect(plain).not.toContain('Ctrl+T 展开');
  expect(plain).not.toContain('其他工具');
  expect(plain).not.toContain('观察结果');
  expect(plain).not.toContain('Hypothesis title');
  for (const [, , result] of outputs) expect(plain).not.toContain(result);
  const details = stripAnsi(renderOrbitalFrame({ ...view, showDetails: true }, 100, 35).lines.join('\n'));
  for (const [, , result] of outputs) expect(details).toContain(result);
});

it.each([
  {
    kind: 'ledger',
    label: '◆ LEDGER · 事实已写入',
    text: '◆ LEDGER · 事实已写入 (' + '中文'.repeat(60) + ')',
  },
  {
    kind: 'skill',
    label: '◈ SKILL · 已读取',
    text: '◈ SKILL · 已读取 documentation / ' + '中文/'.repeat(60),
  },
] as const)('truncates the $kind block to one row on a narrow terminal', ({ kind, label, text }) => {
  const frame = renderOrbitalFrame(
    model({
      entries: [
        {
          kind,
          text,
          detail: 'UNSHOWN_RESOURCE',
        },
      ],
    }),
    26,
    16,
  );
  const first = frame.lines.findIndex((line) => line.startsWith('│ ' + label));
  expect(first).toBeGreaterThanOrEqual(0);
  expect(frame.lines[first + 1]?.trim()).toBe('');
  expect(frame.lines[first]?.trimEnd()).toMatch(/…$/);
  expect(stringDisplayWidth(frame.lines[first]!)).toBeLessThanOrEqual(26);
});

it('fits Scheme B telemetry through each width tier and shows permission only in the composer border', () => {
  const view = model({
    modelId: 'gpt-5',
    reasoningEffort: 'high',
    permissionMode: 'strict',
    teamMember: 'reviewer',
    usage: {
      contextWindow: 275_000,
      lastInputTokens: 120_000,
      lastOutputTokens: 3_000,
      lastCachedInputTokens: 108_000,
      outputTokensPerSec: 72.1,
    },
  });
  const footer = (frame: ReturnType<typeof renderOrbitalFrame>) =>
    frame.lines[frame.lines.findIndex((line) => line.startsWith('╰')) + 1]!.trimEnd();
  for (const [cols, expectedFooter] of [
    [
      120,
      'gpt-5 · high  CTX ▓▓▓▓░░░░ 45% 123k/275k · 72 t/s · CACHE 90%                                        Ctrl+B 侧栏  / 命令',
    ],
    [56, 'gpt-5 · high  CTX ▓▓▓▓░░░░ 45% · 72 t/s · CACHE 90%'],
    [37, 'gpt-5 · high  CTX 45% · 72 t/s'],
  ] as const) {
    const frame = renderOrbitalFrame(view, cols, 14);
    expect(footer(frame)).toBe(expectedFooter);
    expect(frame.lines.find((line) => line.startsWith('╭─ ◎ '))).toContain(' · strict');
  }
  const withSidebar = renderOrbitalFrame(
    { ...view, showSidebar: true, satellites: [{ id: 'main', role: 'main', status: 'idle' }] },
    120,
    14,
  );
  expect(footer(withSidebar)).toContain('gpt-5 · high');
  expect(withSidebar.lines.slice(0, -1).join('\n')).not.toContain('当前模型');
  const tiny = renderOrbitalFrame(view, 20, 14);
  expect(footer(tiny)).toBe('CTX 45% · 72 t/s');
  const withInputBudget = renderOrbitalFrame(
    model({
      contextWindow: 300_000,
      teamMember: 'reviewer',
      usage: {
        contextWindow: 1_000_000,
        windowInputTokens: 868_864,
        lastInputTokens: 480_000,
        lastOutputTokens: 12_000,
      },
    }),
    120,
    14,
  );
  expect(footer(withInputBudget)).toContain('49% 492k/1M');
  for (const line of tiny.lines) expect(stringDisplayWidth(line)).toBeLessThanOrEqual(20);
  const pending = renderOrbitalFrame(model({ modelId: 'saturn', contextWindow: 100_000 }), 80, 14);
  expect(footer(pending)).toContain('saturn');
  expect(footer(pending)).toContain('CTX ░░░░░░░░ -- · TPS -- · CACHE --');
});

it.each([
  [59, 39, 36, 2],
  [60, 40, 33, 33],
  [84, 74, 33, 33],
  [85, 75, 31, 32],
])('colors the CTX %i%% bar and CACHE %i%% numeric thresholds', (ctx, cache, ctxCode, cacheCode) => {
  const frame = renderOrbitalFrame(
    model({
      color: true,
      modelId: 'saturn',
      usage: {
        contextWindow: 10_000,
        lastInputTokens: ctx * 100,
        lastCachedInputTokens: ctx * cache,
        outputTokensPerSec: 72,
      },
    }),
    110,
    14,
  );
  const footer = frame.lines.at(-1)!;
  expect(footer).toContain(`CTX \x1b[${ctxCode}m▓`);
  expect(footer).toContain(`CACHE \x1b[${cacheCode}m${cache}%`);
  expect(footer).toContain('\x1b[1;33m72\x1b[0;44m \x1b[2mt/s');
  expect(stringDisplayWidth(footer)).toBe(110);
});

it('styles non-zero command entries in amber (never red), true errors in red, and toggles details with Ctrl+O', () => {
  const entries = [
    {
      kind: 'tool' as const,
      tone: 'warn' as const,
      text: '› pnpm test · exit 1\n  fail line',
      detail: 'full stderr output',
    },
    {
      kind: 'error' as const,
      tone: 'error' as const,
      text: '✕ edit_file · 权限策略已拒绝',
      detail: 'POLICY_DENIED raw detail',
    },
  ];
  const collapsed = renderOrbitalFrame(model({ color: true, entries, showDetails: false }), 100, 16);
  const collapsedRaw = collapsed.lines.join('\n');
  const warnLine = collapsed.lines.find((line) => stripAnsi(line).includes('pnpm test · exit 1'))!;
  expect(warnLine).toContain('\x1b[33m');
  expect(warnLine).not.toContain('\x1b[31m');
  const errLine = collapsed.lines.find((line) => stripAnsi(line).includes('✕ edit_file'))!;
  expect(errLine).toContain('\x1b[31m');
  expect(stripAnsi(collapsedRaw)).not.toContain('POLICY_DENIED raw detail');

  const expanded = renderOrbitalFrame(model({ color: true, entries, showDetails: true }), 100, 20);
  expect(stripAnsi(expanded.lines.join('\n'))).toContain('POLICY_DENIED raw detail');
  expect(stripAnsi(expanded.lines.join('\n'))).toContain('full stderr output');
});

it('keeps the focused satellite visible and selected by identity as the team changes', () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const columns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 120 });
  Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 16 });
  const main = { id: 'main', role: 'main' as const, status: 'idle' };
  const workers = Array.from({ length: 12 }, (_, index) => ({
    id: `reviewer-${index + 1}`,
    role: 'worker' as const,
    status: 'waiting',
  }));
  const tui = createOrbitalTui({
    hints: [],
    initialModel: model({ showSidebar: true, satellites: [main, ...workers] }),
  });
  const selected = vi.fn();
  tui.onSelectSatellite?.(selected);
  const highlight = () => screen().match(/▸[├└]─ \S+ (reviewer-\d+)/)?.[1];
  try {
    tui.enter();
    expect(screen()).not.toContain('reviewer-12');
    process.stdin.emit('data', '\x1b[C\x1b[A');
    expect(highlight()).toBe('reviewer-12');

    tui.updateTelemetry({ satellites: [main, ...workers.slice().reverse()] });
    tui.renderNow();
    expect(highlight()).toBe('reviewer-12');
    process.stdin.emit('data', '\r');
    expect(selected).toHaveBeenCalledExactlyOnceWith('reviewer-12');

    process.stdin.emit('data', '\x1b[C\x1b[A');
    expect(highlight()).toBe('reviewer-1');
    tui.updateTelemetry({ satellites: [main, ...workers.slice(1).reverse()] });
    tui.renderNow();
    expect(screen()).toContain('▸◎ main');

    Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 10 });
    tui.renderNow();
    process.stdin.emit('data', '\x1b[Ctest');
    expect(screen()).toContain('❯ test');
  } finally {
    tui.leave();
    if (columns) Object.defineProperty(process.stdout, 'columns', columns);
    else Reflect.deleteProperty(process.stdout, 'columns');
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
    else Reflect.deleteProperty(process.stdout, 'rows');
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('supports keyboard focus navigation and SGR mouse click switching on SATELLITES without disrupting composer or left scroll', async () => {
  const satellites = [
    { id: 'main', role: 'main' as const, status: 'idle' as const },
    {
      id: 'helper-a',
      role: 'worker' as const,
      status: 'queued' as const,
      parentMemberId: 'reviewer',
      depth: 2,
    },
    { id: 'reviewer', role: 'worker' as const, status: 'running' as const },
    { id: 'writer', role: 'worker' as const, status: 'completed' as const },
  ];

  // Verify renderOrbitalFrame reports accurate clickable sidebarTargets
  const frame = renderOrbitalFrame(
    model({
      logoDotAspect: 1,
      showSidebar: true,
      satellites,
      focusArea: 'sidebar',
      focusedSatelliteId: 'reviewer',
    }),
    120,
    20,
  );
  expect(frame.sidebarTargets.map((t) => t.memberId)).toEqual(['main', 'reviewer', 'helper-a']);
  expect(
    frame.sidebarTargets.map(({ row }) =>
      stripAnsi(frame.lines[row - 1]!).replace(/ {2,}/g, (space) => (space.length > 4 ? '  ' : space)),
    ),
  ).toMatchSnapshot();
  const reviewerTarget = frame.sidebarTargets.find((t) => t.memberId === 'reviewer')!;
  const helperTarget = frame.sidebarTargets.find((t) => t.memberId === 'helper-a')!;
  expect(frame.lines[reviewerTarget.row - 1]).toContain('reviewer');

  // Interactive test with createOrbitalTui for keyboard + mouse + Ctrl+O
  const writes: string[] = [];
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const colsDesc = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rowsDesc = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  const isTtyDesc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const setRawModeDesc = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');
  const resume = vi.spyOn(process.stdin, 'resume').mockImplementation(() => process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockImplementation(() => process.stdin);
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 120 });
  Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 20 });
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });

  const selected: string[] = [];
  const tui = createOrbitalTui({
    hints: [],
    initialModel: {
      workdir: 'D:\\workspace',
      profileLabel: 'luna (gpt-6-luna)',
      sessionId: 'sess-1',
      workspaceTools: true,
      skillRefs: [],
      inboxCount: 0,
      runCount: 1,
      turnCount: 1,
      stepCount: 1,
      todos: [],
      satellites,
      showSidebar: true,
      credReady: true,
      activeRun: false,
      hostPhase: 'ready',
    },
  });
  tui.onSelectSatellite?.((memberId) => {
    selected.push(memberId);
    tui.updateTelemetry({ teamMember: memberId === 'main' ? undefined : memberId });
  });
  try {
    tui.enter();
    const waitPromise = tui.waitForSubmission();

    // Non-empty input: right/left arrow moves composer cursor, does NOT enter sidebar
    process.stdin.emit('data', 'ab');
    process.stdin.emit('data', '\x1b[D'); // Left arrow
    process.stdin.emit('data', '\x1b[C'); // Right arrow (still in composer)
    process.stdin.emit('data', '\x7f\x7f'); // Clear 'ab'

    // Empty input: Right arrow enters sidebar; Down moves to 'reviewer'; Enter selects 'reviewer'
    process.stdin.emit('data', '\x1b[C');
    process.stdin.emit('data', '\x1b[B');
    process.stdin.emit('data', '\r');
    expect(selected).toEqual(['reviewer']);

    // Ctrl+Right enters sidebar; Down moves to the helper.
    process.stdin.emit('data', '\x1b[1;5C');
    process.stdin.emit('data', '\x1b[B');
    process.stdin.emit('data', '\r');
    expect(selected).toEqual(['reviewer', 'helper-a']);

    // Empty input Esc while viewing subagent returns directly to 'main' (Node readline buffers bare ESC briefly)
    process.stdin.emit('data', '\x1b');
    await vi.waitFor(() => expect(selected).toEqual(['reviewer', 'helper-a', 'main']), { timeout: 1500 });

    // Exercise the mouse path with a long old feed and a delayed target history page.
    const history = Array.from({ length: 40 }, (_, i) => ({
      key: `thinking:${i}`,
      kind: 'thinking' as const,
      text: '中文思考记录'.repeat(335),
    }));
    tui.prependHistory(history);
    tui.renderNow();
    let releasePage!: () => void;
    const page = new Promise<void>((resolve) => (releasePage = resolve));
    const beforeClick = writes.length;
    tui.onSelectSatellite?.((memberId) => {
      expect(writes).toHaveLength(beforeClick);
      selected.push(memberId);
      tui.updateTelemetry({ pendingSatellite: memberId, statusHint: `正在切换到 ${memberId}...` });
      void page.then(() => {
        tui.clearEntries();
        tui.updateTelemetry({ teamMember: memberId, pendingSatellite: undefined, statusHint: undefined });
        tui.prependHistory([{ key: 'target', kind: 'user', text: 'Target history loaded' }]);
      });
    });
    const clickCol = helperTarget.colStart + 2;
    const clickRow = helperTarget.row;
    process.stdin.emit('data', `\x1b[<0;${clickCol};${clickRow}M`);
    process.stdin.emit('data', `\x1b[<0;${clickCol};${clickRow}m`);
    expect(selected).toEqual(['reviewer', 'helper-a', 'main', 'helper-a']);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writes.at(-1)).toContain('正在切换到 helper-a');
    expect(writes.at(-1)).not.toContain('Target history loaded');
    releasePage();
    await page;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writes.at(-1)).toContain('Target history loaded');

    // Left-pane wheel scroll still works without triggering satellite selection
    process.stdin.emit('data', '\x1b[<64;10;5M');
    expect(selected).toHaveLength(4);

    tui.setEntry({ kind: 'assistant', text: 'Final reply' }, 'assistant:req');
    tui.setEntry({ kind: 'thinking', text: 'Older draft' }, 'thinking:req', 'assistant:req');
    tui.setEntry(
      { kind: 'thinking', text: 'First\nSecond\nThird\nFourth\nFifth\nSixth line of thinking' },
      'thinking:req',
    );
    process.stdin.emit('data', '\x0f');
    const expanded = writes.at(-1)!;
    expect(expanded).not.toContain('Older draft');
    expect(expanded).toContain('Sixth line of thinking');
    expect(expanded.indexOf('Sixth line of thinking')).toBeLessThan(expanded.indexOf('Final reply'));
    process.stdin.emit('data', '\x0f');
    expect(writes.at(-1)).toContain('│ … +2 行');
    expect(writes.at(-1)).not.toContain('Ctrl+O 展开');
    expect(writes.at(-1)).not.toContain('Sixth line of thinking');

    // Ctrl+O toggles detail expansion cleanly without inserting characters.
    process.stdin.emit('data', '\x0f');
    process.stdin.emit('data', 'ok\r');
    await expect(waitPromise).resolves.toBe('ok');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
    if (colsDesc) Object.defineProperty(process.stdout, 'columns', colsDesc);
    if (rowsDesc) Object.defineProperty(process.stdout, 'rows', rowsDesc);
    if (isTtyDesc) Object.defineProperty(process.stdin, 'isTTY', isTtyDesc);
    if (setRawModeDesc) Object.defineProperty(process.stdin, 'setRawMode', setRawModeDesc);
  }
});

it('renders streaming thinking tail lines live and switches to collapsed head when finalized', () => {
  const streamingText = ['Line 1', 'Line 2', 'Line 3', 'Line 4', 'Line 5', 'Latest Line 6'].join('\n');
  const streamingFrame = renderOrbitalFrame(
    model({
      color: false,
      entries: [
        { kind: 'user', text: 'Inspect bug' },
        { kind: 'thinking', text: streamingText, streaming: true },
      ],
      showDetails: false,
    }),
    100,
    24,
  ).lines.join('\n');
  expect(streamingFrame).toContain('Thinking…');
  expect(streamingFrame).toContain('… +2 行');
  expect(streamingFrame).not.toContain('Ctrl+O 展开');
  expect(streamingFrame).toContain('Latest Line 6');
  expect(streamingFrame).not.toContain('Line 1');

  const streamingExpanded = renderOrbitalFrame(
    model({
      color: false,
      entries: [{ kind: 'thinking', text: streamingText, streaming: true }],
      showDetails: true,
    }),
    100,
    24,
  ).lines.join('\n');
  expect(streamingExpanded).toContain('Line 1');
  expect(streamingExpanded).toContain('Latest Line 6');

  const finalizedFrame = renderOrbitalFrame(
    model({
      color: false,
      entries: [
        { kind: 'thinking', text: streamingText, streaming: false },
        { kind: 'assistant', text: 'Answer' },
      ],
      showDetails: false,
    }),
    100,
    24,
  ).lines.join('\n');
  expect(finalizedFrame).toContain('✦ Thinking');
  expect(finalizedFrame).toContain('│ Line 1');
  expect(finalizedFrame).toContain('│ … +2 行');
  expect(finalizedFrame).not.toContain('Ctrl+O 展开');
  expect(finalizedFrame).not.toContain('Latest Line 6');
});

it.each(['\n', ''])(
  'bounds wrapping before layout on each streaming revision (separator %j)',
  (separator) => {
    const wrap = vi.spyOn(terminalText, 'wrapTextByWidth');
    const prefix = ('较早的中文记录🙂' + separator).repeat(2048);
    try {
      for (const suffix of ['End-A', 'End-B']) {
        wrap.mockClear();
        const entry = { kind: 'thinking' as const, streaming: true, text: prefix + suffix };
        const view = model({ entries: [entry] });
        expect(renderOrbitalFrame(view, 100, 24).lines.join('\n')).toContain(suffix);
        const tail = wrap.mock.calls.find(([text]) => text.endsWith(suffix));
        expect(tail).toBeDefined();
        expect(tail![0].length).toBeLessThan(2600);
        expect(tail![0].split('\n').length).toBeLessThanOrEqual(6);
        wrap.mockClear();
        renderOrbitalFrame({ ...view, spinnerFrame: 3 }, 100, 24);
        expect(wrap.mock.calls.some(([text]) => text.endsWith(suffix))).toBe(false);
        renderOrbitalFrame({ ...view, showDetails: true }, 100, 24);
        expect(wrap.mock.calls.some(([text]) => text === entry.text)).toBe(true);
      }
    } finally {
      wrap.mockRestore();
    }
  },
);

it('colors tiered tool summaries separately for edits, commands, MCP, and named tools without Ctrl+T hints', () => {
  const entries = [
    { kind: 'tool' as const, text: '', activity: 'read_file' as const, activityLabel: 'provider.ts' },
    { kind: 'tool' as const, text: '', activity: 'mcp' as const, activityLabel: 'github: get_issue' },
    { kind: 'tool' as const, text: '', activity: 'command' as const, activityLabel: 'pnpm test' },
    {
      kind: 'tool' as const,
      text: '› 已写入 /workspace/gdb_leak.py',
      activity: 'write_file' as const,
      activityLabel: '/workspace/gdb_leak.py',
    },
    {
      kind: 'tool' as const,
      text: '› 已修改 /workspace/in1.txt',
      activity: 'edit_file' as const,
      activityLabel: '/workspace/in1.txt',
    },
    {
      kind: 'tool' as const,
      text: '› security_scan',
      activity: 'tool_other' as const,
      activityLabel: 'security_scan',
    },
  ];
  const frame = renderOrbitalFrame(model({ color: true, entries, showDetails: false }), 120, 20);
  const allPlain = stripAnsi(frame.lines.join('\n'));
  expect(allPlain).toContain('✓ 读取 provider.ts');
  expect(allPlain).toContain('⊕ MCP · github: get_issue');
  expect(allPlain).toContain('✓ 更新 /workspace/gdb_leak.py, /workspace/in1.txt');
  expect(allPlain).toContain('✓ 运行 pnpm test');
  expect(allPlain).toContain('› security_scan');
  expect(allPlain).not.toContain('其他工具');
  expect(allPlain).not.toContain('Ctrl+T 展开');

  const wrapped = renderOrbitalFrame(model({ color: true, entries, showDetails: false }), 42, 20);
  for (const line of wrapped.lines) expect(stringDisplayWidth(line)).toBeLessThanOrEqual(42);
  const plain = renderOrbitalFrame(model({ color: false, entries, showDetails: false }), 120, 20);
  expect(plain.lines.join('\n')).not.toContain('\x1b[');
});

it('displays workspace folder name and compact parent path in the SESSION sidebar', () => {
  const frame = renderOrbitalFrame(
    model({
      color: true,
      showSidebar: true,
      workdir: '/mnt/d/very/deep/nested/workspace/project/app',
      satellites: [{ id: 'main', role: 'main', status: 'idle' }],
    }),
    120,
    20,
  );
  const nameRow = frame.lines.find((line) => stripAnsi(line).includes('  app'))!;
  expect(stripAnsi(nameRow)).toContain('  app');
  const parentRow = frame.lines.find((line) => stripAnsi(line).includes('/mnt/d/'))!;
  expect(stripAnsi(parentRow)).toContain('…/project');
  expect(stringDisplayWidth(nameRow)).toBe(120);
  expect(stringDisplayWidth(parentRow)).toBe(120);
});

it('renders standalone single-line web blocks without folding into tool aggregation and expands detail on Ctrl+T', () => {
  const entries = [
    { kind: 'tool' as const, text: '', activity: 'command' as const, detail: 'cmd detail' },
    {
      kind: 'web' as const,
      text: '⊕ SEARCH · undici proxy configuration (3 条结果)',
      detail: 'full search results payload',
    },
    {
      kind: 'web' as const,
      tone: 'error' as const,
      text: '✕ FETCH · docs.example.com · HTTP 403',
      detail: 'full fetch error detail',
    },
  ];
  const narrow = renderOrbitalFrame(model({ color: true, entries, showDetails: false }), 40, 14);
  const plain = stripAnsi(narrow.lines.join('\n'));
  expect(plain).toContain('✓ 运行 1 条命令');
  expect(plain).toContain('│ ⊕ SEARCH · undici proxy');
  expect(plain).toContain('…');
  expect(plain).toContain('│ ✕ FETCH · docs.example.com · HTTP 403');

  const expanded = renderOrbitalFrame(model({ color: false, entries, showDetails: true }), 80, 14);
  expect(expanded.lines.join('\n')).toContain('full search results payload');
  expect(expanded.lines.join('\n')).toContain('full fetch error detail');
});

it('decodes SGR right-click events and supports right-click copy of retained selection', async () => {
  const key = vi.fn();
  const wheel = vi.fn();
  const select = vi.fn();
  const rightClick = vi.fn();
  const input = createTerminalInput(key, wheel, select, rightClick);
  input.write('\x1b[<2;5;3M\x1b[<2;5;3m');
  expect(rightClick.mock.calls.flat()).toEqual([
    { kind: 'down', x: 5, y: 3 },
    { kind: 'up', x: 5, y: 3 },
  ]);
  input.reset();

  const { output, screen, highlight } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  vi.mocked(copySelection).mockResolvedValue('copied');
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    tui.setEntry({ kind: 'user', text: 'copy target' });
    tui.renderNow();
    process.stdin.emit('data', '\x1b[<0;6;1M\x1b[<32;16;1M\x1b[<0;16;1m');
    await vi.waitFor(() => {
      expect(copySelection).toHaveBeenCalledTimes(1);
      expect(screen()).toContain('已复制');
    });
    expect(highlight(1)).toContain('\x1b[7mcopy target');
    process.stdin.emit('data', '\x1b[<2;5;1M');
    await vi.waitFor(() => expect(copySelection).toHaveBeenCalledTimes(2));
    expect(copySelection).toHaveBeenLastCalledWith('copy target', expect.any(Function));
  } finally {
    tui.leave();
    vi.mocked(copySelection).mockRestore();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('extends feed selection across scrolled lines via wheel and edge auto-scroll', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 40 });
  Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 12 });
  vi.mocked(copySelection).mockResolvedValue('copied');
  vi.useFakeTimers();
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    for (let i = 0; i < 20; i++) tui.appendEntry('system', `line-${i}`);
    tui.renderNow();
    // Start drag at bottom row (y=8, x=10), wheel up to extend selection into earlier rows, then edge auto-scroll at y=1.
    process.stdin.emit('data', '\x1b[<0;10;8M\x1b[<32;5;8M');
    process.stdin.emit('data', '\x1b[<64;3;4M');
    process.stdin.emit('data', '\x1b[<32;1;1M');
    vi.advanceTimersByTime(160);
    process.stdin.emit('data', '\x1b[<0;1;1m');
    expect(copySelection).toHaveBeenCalledTimes(1);
    const copied = vi.mocked(copySelection).mock.calls[0]?.[0] ?? '';
    expect(copied.split('\n').length).toBeGreaterThan(3);
    expect(copied).toContain('line-19');
  } finally {
    tui.leave();
    vi.useRealTimers();
    vi.mocked(copySelection).mockRestore();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
    if (cols) Object.defineProperty(process.stdout, 'columns', cols);
    else Reflect.deleteProperty(process.stdout, 'columns');
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
    else Reflect.deleteProperty(process.stdout, 'rows');
  }
});

it('supports composer multiline scrolling, drag copy, Ctrl+Y, multiline history, Esc interrupt, and message queuing', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 40 });
  Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 14 });
  vi.mocked(copySelection).mockResolvedValue('copied');
  const interrupt = vi.fn();
  const tui = createOrbitalTui({
    hints: SLASH_COMMAND_HINTS,
    initialModel: model({
      activeRun: true,
      thinking: { label: 'thinking', startedAt: 0 },
      runStartedAt: 0,
      nowMs: 42_000,
      usage: { lastInputTokens: 3000, lastOutputTokens: 400 },
    }),
  });
  tui.onInterrupt?.(interrupt);
  try {
    tui.enter();
    // Activity row above composer shows Transmitting + stopwatch without live token counter.
    const runningFrame = renderOrbitalFrame(
      model({
        activeRun: true,
        thinking: { label: 'Saturn Transmitting', startedAt: 0 },
        runStartedAt: 0,
        nowMs: 42_000,
        usage: { lastInputTokens: 3000, lastOutputTokens: 400 },
        queuedCount: 2,
      }),
      70,
      14,
    );
    const borderTop = runningFrame.lines.findIndex((l) => l.startsWith('╭─ ◎ '));
    expect(runningFrame.lines[borderTop - 1]).toContain('Saturn Transmitting · 42s · 排队 2');
    expect(runningFrame.lines.join('\n')).not.toContain('3.4k tok');
    const idleFrame = renderOrbitalFrame(model({ activeRun: false }), 70, 14);
    const idleBorderTop = idleFrame.lines.findIndex((l) => l.startsWith('╭─ ◎ '));
    expect(idleFrame.lines[idleBorderTop - 1]).not.toContain('Saturn Transmitting');

    // Submit first prompt (queued while activeRun), then verify history recall & draft preservation.
    process.stdin.emit('data', 'first prompt\r');
    expect(await tui.waitForSubmission()).toBe('first prompt');

    // Multiline buffer: 6 lines -> composer scrolls with wheel and Ctrl+Y copies full buffer.
    process.stdin.emit('data', 'L1\nL2\nL3\nL4\nL5\nL6');
    tui.renderNow();
    expect(stripAnsi(String(output.mock.calls.at(-1)?.[0]))).toContain('L6');
    // Scroll composer up by wheel (composer topRow is around row 8)
    const frameNow = renderOrbitalFrame(model({ buffer: 'L1\nL2\nL3\nL4\nL5\nL6', cursor: 17 }), 40, 14);
    const composerY = frameNow.composerRegion.topRow;
    process.stdin.emit('data', `\x1b[<64;10;${composerY}M`);
    expect(stripAnsi(String(output.mock.calls.at(-1)?.[0]))).toContain('L5');
    // Ctrl+Y copies full buffer
    process.stdin.emit('data', '\x19');
    expect(copySelection).toHaveBeenCalledWith('L1\nL2\nL3\nL4\nL5\nL6', expect.any(Function));

    // Up arrow inside multiline moves cursor up without clobbering draft; at top line recalls history.
    for (let i = 0; i < 6; i++) process.stdin.emit('data', '\x1b[A');
    // Now we recalled 'first prompt', Down returns to preserved multiline draft!
    process.stdin.emit('data', '\x1b[B');
    // Single Esc triggers soft interrupt without exiting TUI.
    process.stdin.emit('data', '\x1b');
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
    // Submit queued messages during activeRun.
    process.stdin.emit('data', '\r');
    expect(await tui.waitForSubmission()).toBe('L1\nL2\nL3\nL4\nL5\nL6');
  } finally {
    tui.leave();
    vi.mocked(copySelection).mockRestore();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
    if (cols) Object.defineProperty(process.stdout, 'columns', cols);
    else Reflect.deleteProperty(process.stdout, 'columns');
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
    else Reflect.deleteProperty(process.stdout, 'rows');
  }
});

it('renders the interactive /resume picker and supports ↑/↓/Enter/Esc selection', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  const sessions = [
    {
      id: 'sess-1',
      workspaceId: 'ws',
      title: 'First',
      status: 'open',
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
      modeRef: 'default@1',
      firstUserMessage: 'Inspect web_fetch proxy',
      runCount: 2,
      latestRunStatus: 'completed',
    },
    {
      id: 'sess-2',
      workspaceId: 'ws',
      title: 'Second',
      status: 'open',
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T11:30:00.000Z',
      modeRef: 'security@1',
      firstUserMessage: 'Audit login endpoint',
      runCount: 1,
      latestRunStatus: 'paused',
    },
  ];
  try {
    tui.enter();
    let finish!: (page: ResumeSessionList) => void;
    const load = vi
      .fn<LoadResumeSessions>()
      .mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const pick1 = tui.promptResumeSession!(load);
    expect(screen()).toContain('Resume Session');
    expect(screen()).toContain('正在加载…');
    process.stdin.emit('data', '\r');
    finish({ kind: 'page', sessions, canLoadMore: false });
    await vi.waitFor(() => {
      expect(screen()).toContain('Inspect web_fetch proxy');
      expect(screen()).toContain('Audit login endpoint');
    });
    process.stdin.emit('data', '\x1b[B');
    process.stdin.emit('data', '\r');
    await expect(pick1).resolves.toEqual({ kind: 'selected', id: 'sess-2' });

    const pick2 = tui.promptResumeSession!(load);
    const late = finish;
    process.stdin.emit('data', '\x1b');
    await expect(pick2).resolves.toBeNull();
    expect(load.mock.calls.at(-1)?.[0].aborted).toBe(true);
    const pick3 = tui.promptResumeSession!(load);
    late({ kind: 'page', sessions, canLoadMore: false });
    await Promise.resolve();
    expect(screen()).toContain('正在加载…');
    expect(screen()).not.toContain('Audit login endpoint');
    process.stdin.emit('data', '\x1b');
    await expect(pick3).resolves.toBeNull();
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('keeps resume choices and keyboard focus while loading older sessions', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  const sessions = ['First session', 'Second session', 'Earlier session'].map((title, i) => ({
    id: `sess-${i}`,
    workspaceId: 'ws',
    title,
    status: 'open',
    createdAt: '2026-11-26T10:00:00.000Z',
    updatedAt: '2026-11-26T10:00:00.000Z',
    runCount: 0,
  }));
  let resolvePage!: (page: ResumeSessionList) => void;
  const load = vi
    .fn<LoadResumeSessions>()
    .mockResolvedValueOnce({ kind: 'page', sessions: sessions.slice(0, 2), canLoadMore: true })
    .mockImplementation(() => new Promise((resolve) => (resolvePage = resolve)));
  try {
    tui.enter();
    const pick = tui.promptResumeSession!(load);
    await vi.waitFor(() => expect(screen()).toContain('▸ First session'));
    process.stdin.emit('data', '\x1b[A');
    process.stdin.emit('data', '\r');
    expect(screen()).toContain('正在加载…');
    expect(screen()).toContain('▸ 加载更早的会话');
    expect(screen()).toContain('Second session');
    process.stdin.emit('data', '\x1b[A');
    expect(screen()).toContain('▸ Second session');
    resolvePage({ kind: 'page', sessions, canLoadMore: false });
    await vi.waitFor(() => expect(screen()).toContain('Earlier session'));
    expect(screen()).toContain('▸ Second session');
    process.stdin.emit('data', '\r');
    await expect(pick).resolves.toEqual({ kind: 'selected', id: 'sess-1' });
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('routes Enter through the highlighted action and protects mutations during a run', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
  const immediate = vi.fn();
  const type = (value: string) => process.stdin.emit('data', value);
  try {
    tui.enter();
    tui.onImmediateSubmission(immediate);
    for (const [line, command] of [
      ['/config', '/config check'],
      ['/mcp', '/mcp status'],
    ] as const) {
      type(line + '\x1b[B\r');
      expect(immediate).toHaveBeenLastCalledWith(command);
    }
    type('/mcp\x1b[B\x1b[B\r');
    expect(screen()).toContain('任务运行中仅可查看');
    expect(immediate).toHaveBeenCalledTimes(2);
    type('/hosts prune \r');
    expect(immediate).toHaveBeenLastCalledWith('/hosts prune');
    tui.updateTelemetry({ activeRun: false });
    const next = tui.waitForSubmission();
    type('/mode\r');
    await expect(next).resolves.toBe('/mode');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('prefers exact Ctrl+P commands, opens submenus, and cancels without dispatch', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({
    hints: SLASH_COMMAND_HINTS,
    initialModel: model({
      discoveredSkills: [
        { name: 'sample', scope: 'user', description: 'demo', source: 'sample', resources: [] },
      ],
      availableTeamPresets: ['review'],
    }),
  });
  const type = (value: string) => process.stdin.emit('data', value);
  const immediate = vi.fn();
  vi.useFakeTimers();
  try {
    tui.enter();
    tui.onImmediateSubmission(immediate);
    const next = tui.waitForSubmission();
    type('/skill\x1b[B\r');
    expect(screen()).toContain('/skill show');
    expect(screen()).toContain('sample');
    type('\x1b');
    await vi.advanceTimersByTimeAsync(80);
    type('/skill disable \r');
    expect(screen()).toContain('取消');
    type('\r');
    await vi.advanceTimersByTimeAsync(80);
    type('/team\r');
    type('\x1b[A\r');
    await vi.advanceTimersByTimeAsync(80);
    expect(screen()).toContain('/team --preset review');
    type('\x15');
    type('\x10/mode\r');
    await vi.advanceTimersByTimeAsync(80);
    await expect(next).resolves.toBe('/mode');
    expect(immediate).not.toHaveBeenCalled();
  } finally {
    tui.leave();
    vi.useRealTimers();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('submits bare /model and renders successive choices in the same terminal screen', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({
    hints: SLASH_COMMAND_HINTS,
    initialModel: model({ availableProfiles: [{ name: 'current' }, { name: 'next' }] }),
  });
  try {
    tui.enter();
    const command = tui.waitForSubmission();
    process.stdin.emit('data', '/model \r');
    expect((await command)?.trim()).toBe('/model');

    const pick = tui.promptChoice({
      title: '选择模型',
      options: Array.from({ length: 14 }, (_, index) => ({
        id: `profile-${index + 1}`,
        label: `profile-${index + 1}`,
        meta: '64k 上下文',
        current: index === 11,
      })),
    });
    expect(screen()).toContain('12/14 ▲▼');
    expect(screen()).toContain('▸ profile-12');
    expect(screen()).toContain('● 当前');
    expect(screen()).toContain('64k 上下文');
    process.stdin.emit('data', '\x1b[B\r');
    await expect(pick).resolves.toBe('profile-13');

    const effort = tui.promptChoice({
      title: '选择思考强度',
      subtitle: 'profile-13',
      options: [
        { id: 'high', label: 'high', current: true },
        { id: 'off', label: 'off' },
      ],
    });
    expect(screen()).toContain('选择思考强度');
    expect(screen()).not.toContain('选择模型');
    process.stdin.emit('data', '\x1b');
    await expect(effort).resolves.toBeNull();
    expect(output.mock.calls.map(([value]) => String(value)).join('')).not.toContain('\x1b[?1049l');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('accepts arrow keys and a mouse click in the update choice overlay', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const initialModel = model({ activeRun: true });
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel });
  const prompt = {
    title: 'Saturn 更新',
    subtitle: '1.0.0 → 1.1.0',
    options: [
      { id: 'install', label: '结束后更新' },
      { id: 'close', label: '关闭' },
    ],
  };
  try {
    tui.enter();
    const keyboard = tui.promptChoice(prompt);
    process.stdin.emit('data', '\x1b[B\r');
    await expect(keyboard).resolves.toBe('close');

    const mouse = tui.promptChoice(prompt);
    const { choiceTargets } = renderOrbitalFrame(
      model({ activeRun: true, choicePicker: { ...prompt, selectedIndex: 0 } }),
      process.stdout.columns ?? 100,
      process.stdout.rows ?? 30,
    );
    const installRow = choiceTargets?.find(({ id }) => id === 'install')?.row;
    expect(installRow).toBeDefined();
    process.stdin.emit('data', `\x1b[<0;4;${installRow}M`);
    await expect(mouse).resolves.toBe('install');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('masks typed and pasted secrets, handles backspace, and keeps secrets out of the composer', async () => {
  const { output, screen: readScreen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  const screen = () => {
    tui.renderNow();
    return readScreen();
  };
  try {
    tui.enter();
    const submission = tui.waitForSubmission();
    const secret = tui.promptSecret('fixture Bearer Token');
    expect(screen()).toContain('fixture Bearer Token');
    process.stdin.emit('data', 'sk-');
    process.stdin.emit('data', '\x1b[200~sampleX\x1b[201~');
    expect(screen()).toContain('› ' + '•'.repeat(10));
    process.stdin.emit('data', '\x7f');
    expect(screen()).toMatch(/› •{9} /);
    process.stdin.emit('data', '\r');
    await expect(secret).resolves.toBe('sk-sample');

    const cancelled = tui.promptSecret('cancel fixture');
    process.stdin.emit('data', '\x1b[200~discard-me\x1b[201~');
    expect(screen()).toContain('•');
    process.stdin.emit('data', '\x1b');
    await expect(cancelled).resolves.toBeNull();
    process.stdin.emit('data', '\x1b[A');
    process.stdin.emit('data', 'ordinary\r');
    await expect(submission).resolves.toBe('ordinary');
    const writes = output.mock.calls.map(([value]) => String(value)).join('');
    expect(writes).not.toMatch(/sk-|sampleX|discard-me|\x1b\[\?1049l/);
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each([20, 34, 70, 120])('keeps queue feedback on the composer border at %i columns', (cols) => {
  const base = model({ activeRun: true, color: true, showSidebar: cols >= 100 });
  const normal = renderOrbitalFrame(base, cols, 14);
  for (const queueFeedback of [undefined, 'pending', 'returned', 'accepted'] as const) {
    const frame = renderOrbitalFrame(
      {
        ...base,
        queuedCount: 3,
        queuedPrompt: { count: 3, text: 'First line\n' + '宽'.repeat(100) },
        queueFeedback,
      },
      cols,
      14,
    );
    const border = frame.lines[frame.cursorRow + 1]!;
    const line = stripAnsi(border);
    expect(frame.cursorRow).toBe(normal.cursorRow);
    expect(frame.composerRegion).toEqual(normal.composerRegion);
    expect(frame.lines.slice(0, frame.cursorRow)).toEqual(normal.lines.slice(0, normal.cursorRow));
    expect(stringDisplayWidth(border)).toBe(cols);
    expect(line).toMatch(/^╰.*╯$/);
    if (cols <= 34) expect(line).not.toContain('First');
    if (cols >= 70) {
      expect(border).toContain('\x1b[2m');
      expect(line).toContain('待发 3  First line ');
      expect(line).toContain('… ─');
    }
    if (queueFeedback) {
      expect(line).not.toContain('Enter');
      expect(line).toContain(
        { pending: '插队中', returned: '已放回队列', accepted: '已插队' }[queueFeedback],
      );
    } else expect(line).toContain(cols < 25 ? '↑ 编辑' : 'Esc 撤回');
  }
});

it('keeps the queued preview without advertising Enter while editing a draft', () => {
  const frame = renderOrbitalFrame(
    model({ activeRun: true, queuedPrompt: { count: 1, text: 'check progress' }, buffer: 'next', cursor: 4 }),
    70,
    14,
  );
  const line = frame.lines[frame.cursorRow + 1]!;
  expect(line).toContain('待发  check progress');
  expect(line).not.toContain('Enter');
  expect(line).toContain('Esc 撤回');
});

it.each([true, false])(
  'only releases cold preview submissions for the selected session (matched %s)',
  async (matched) => {
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
    const tui = createOrbitalTui({
      hints: SLASH_COMMAND_HINTS,
      initialModel: model({ hostPhase: 'connecting' }),
    });
    try {
      tui.enter();
      tui.updateTelemetry({ startupSelection: 'target' });
      process.stdin.emit('data', 'pending message\r');
      tui.updateTelemetry({
        hostPhase: 'ready',
        sessionId: matched ? 'target' : 'old',
        startupSelection: undefined,
      });
      if (!matched) {
        expect(tui.restoreInput('replacement')).toBe(false);
        process.stdin.emit('data', '!\r');
      }
      expect(await tui.waitForSubmission()).toBe(matched ? 'pending message' : 'pending message!');
    } finally {
      tui.leave();
      output.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
    }
  },
);

it('keeps local editing and archive search usable while the host is restoring', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({
    hints: SLASH_COMMAND_HINTS,
    initialModel: model({ hostPhase: 'connecting', activeRun: false }),
  });
  const type = (value: string) => process.stdin.emit('data', value);
  try {
    vi.useFakeTimers();
    tui.enter();
    tui.updateTelemetry({ startupSelection: 'target', archivePreviewReady: true });
    tui.showHistoryPreview([{ kind: 'assistant', text: 'archived hello' }]);
    type('first draft\rsecond draft\r');
    type('/queue\r');
    expect(screen()).toContain('选择消息取回编辑');
    type('second\r');
    await vi.advanceTimersByTimeAsync(70);
    expect(screen()).toContain('second draft');
    type('\x06hello');
    expect(screen()).toContain('archived hello');
    type('\x1b');
    await vi.advanceTimersByTimeAsync(65);
    tui.updateTelemetry({ hostPhase: 'ready', startupSelection: undefined, sessionId: 'target' });
    type(' edited\r');
    expect(await tui.waitForSubmission()).toBe('first draft');
    expect(await tui.waitForSubmission()).toBe('second draft edited');
  } finally {
    tui.leave();
    vi.useRealTimers();
    output.mockRestore();
    pause.mockRestore();
    resume.mockRestore();
  }
});

it('steers drafts with Ctrl+Enter and ignores Alt+Enter', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
  const steer = vi.fn(async (_text: string) => true);
  tui.onSteer(steer);
  const type = (value: string) => process.stdin.emit('data', value);
  try {
    tui.enter();
    type('queued first\tqueued second\t');
    expect(stripAnsi(String(output.mock.calls.at(-1)?.[0]))).toContain('待发 2  queued first');
    type('kitty draft\x1b[13;5u');
    type('xterm draft\x1b[27;5;');
    type('13~');
    type('third draft\x1b\r\x1b[13;3u');
    expect(steer.mock.calls.map(([text]) => text)).toEqual(['kitty draft', 'xterm draft']);
    type('\x1b[13;5u');
    type('\x1b[13;5u');
    expect(steer.mock.calls.map(([text]) => text)).toEqual([
      'kitty draft',
      'xterm draft',
      'third draft',
      'queued first',
    ]);
    expect(await tui.waitForSubmission()).toBe('queued second');

    expect(tui.restoreInput('recovered draft')).toBe(true);
    expect(tui.restoreInput('would overwrite draft')).toBe(false);
    expect(steer).toHaveBeenCalledTimes(4);
    type('\x1b[13;5u');
    expect(steer).toHaveBeenLastCalledWith('recovered draft', expect.any(AbortSignal));
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each([true, false])('steers past deferred /effort on Ctrl+Enter (accepted %s)', async (accepted) => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
  const steer = vi.fn(async () => accepted);
  tui.onSteer(steer);
  tui.onImmediateSubmission(vi.fn());
  try {
    vi.useFakeTimers();
    tui.enter();
    process.stdin.emit('data', '/effort\r');
    process.stdin.emit('data', 'check progress\t');
    expect(screen()).toContain('待发  check progress');
    process.stdin.emit('data', '\x1b[13;5u');
    expect(steer).toHaveBeenCalledExactlyOnceWith('check progress', expect.any(AbortSignal));
    expect(screen()).toContain('插队中');
    expect(screen()).not.toContain('待发  check');
    await vi.advanceTimersByTimeAsync(0);
    expect(screen()).toContain(accepted ? '已插队' : '已放回队列');
    await vi.advanceTimersByTimeAsync(2000);
    expect(screen()).not.toMatch(/已插队|已放回队列/);
    expect(screen().includes('Esc 撤回')).toBe(!accepted);
    expect(screen().includes('待发  check progress')).toBe(!accepted);
    tui.updateTelemetry({ activeRun: false });
    await expect(tui.waitForSubmission()).resolves.toBe('/effort');
    if (!accepted) await expect(tui.waitForSubmission()).resolves.toBe('check progress');
  } finally {
    tui.leave();
    vi.useRealTimers();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each([false, true])(
  'Esc withdraws the first ordinary prompt without losing a draft (%s)',
  async (busy) => {
    const { output, screen } = captureScreen();
    const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
    const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
    const interrupt = vi.fn();
    tui.onInterrupt?.(interrupt);
    tui.onImmediateSubmission(vi.fn());
    const type = (value: string) => process.stdin.emit('data', value);
    try {
      vi.useFakeTimers();
      tui.enter();
      type('/effort\rfirst\nline\rsecond\r');
      if (busy) type('keep draft');
      type('\x1b');
      await vi.advanceTimersByTimeAsync(55);
      expect(interrupt).not.toHaveBeenCalled();
      expect(screen()).toContain('待发  second');
      expect(screen()).toContain('已撤回');
      if (busy) {
        expect(screen()).toContain('keep draft');
        type('\x1b[A');
        expect(screen()).toContain('first');
        type('\x1b[B');
      }
      type('!\r');
      await expect(tui.waitForSubmission()).resolves.toBe('/effort');
      await expect(tui.waitForSubmission()).resolves.toBe('second');
      await expect(tui.waitForSubmission()).resolves.toBe(busy ? 'keep draft!' : 'first\nline!');
      type('\x1b');
      await vi.advanceTimersByTimeAsync(55);
      expect(interrupt).toHaveBeenCalledTimes(1);
    } finally {
      tui.leave();
      vi.useRealTimers();
      output.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
    }
  },
);

it.each([
  { direct: false, result: false },
  { direct: false, result: true },
  { direct: false, result: 'unknown' },
  { direct: true, result: false },
  { direct: true, result: true },
] as const)(
  'Esc waits for the steering receipt ($result, direct $direct) without replaying the message',
  async ({ direct, result }) => {
    const { output, screen } = captureScreen();
    const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
    const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
    const interrupt = vi.fn();
    tui.onInterrupt?.(interrupt);
    let complete!: (value: boolean | 'unknown') => void;
    const reply = new Promise<boolean | 'unknown'>((resolve) => {
      complete = resolve;
    });
    let withdrawal!: AbortSignal;
    tui.onSteer((_text, signal) => {
      withdrawal = signal;
      return reply;
    });
    try {
      vi.useFakeTimers();
      tui.enter();
      process.stdin.emit('data', direct ? 'second\tfirst\r\x1b' : 'first\tsecond\t\x1b[13;5u\x1b');
      await vi.advanceTimersByTimeAsync(55);
      expect(withdrawal.aborted).toBe(true);
      expect(interrupt).not.toHaveBeenCalled();
      expect(screen()).toContain('等待确认');
      complete(result);
      await vi.advanceTimersByTimeAsync(0);
      expect(screen()).toContain(result === 'unknown' ? '送达未确认' : result ? '已插队' : '已撤回');
      process.stdin.emit('data', '!\t');
      await expect(tui.waitForSubmission()).resolves.toBe('second');
      await expect(tui.waitForSubmission()).resolves.toBe(result === false ? 'first!' : '!');
    } finally {
      tui.leave();
      vi.useRealTimers();
      output.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
    }
  },
);

it('queues drafts with Tab and ignores empty Enter before Ctrl+Enter', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
  const steer = vi.fn(async () => true);
  tui.onSteer(steer);
  const type = (value: string) => process.stdin.emit('data', value);
  try {
    tui.enter();
    type('\r');
    type('/he\rfirst prompt\t');
    expect(stripAnsi(String(output.mock.calls.at(-1)?.[0]))).toContain('Esc 撤回');
    type('second prompt\t');
    const choice = tui.promptChoice({ title: 'Choose', options: [{ id: 'selected', label: 'Selected' }] });
    type('\r');
    await expect(choice).resolves.toBe('selected');
    expect(steer).not.toHaveBeenCalled();
    type('\r');
    expect(steer).not.toHaveBeenCalled();
    type('\x1b[13;5u');
    expect(steer).toHaveBeenCalledExactlyOnceWith('first prompt', expect.any(AbortSignal));

    tui.updateTelemetry({ activeRun: false });
    type('\r');
    await expect(tui.waitForSubmission()).resolves.toBe('/help');
    await expect(tui.waitForSubmission()).resolves.toBe('second prompt');
    const next = tui.waitForSubmission();
    type('\rthird prompt\r');
    await expect(next).resolves.toBe('third prompt');
    expect(steer).toHaveBeenCalledTimes(1);
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it.each([true, false])(
  'preserves queue order when the Run finishes with steer acceptance %s',
  async (accepted) => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
    const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
    let finishSteer!: (accepted: boolean) => void;
    const result = new Promise<boolean>((resolve) => {
      finishSteer = resolve;
    });
    const steer = vi.fn(() => result);
    tui.onSteer(steer);
    try {
      tui.enter();
      process.stdin.emit('data', 'first\t/help\rlast\t\x1b[13;5u\r');
      expect(steer).toHaveBeenCalledExactlyOnceWith('first', expect.any(AbortSignal));

      tui.updateTelemetry({ activeRun: false });
      const submitted = vi.fn();
      const next = tui.waitForSubmission().then(submitted);
      process.stdin.emit('data', 'new draft\r');
      await Promise.resolve();
      expect(submitted).not.toHaveBeenCalled();
      finishSteer(accepted);
      await next;
      expect(submitted).toHaveBeenCalledExactlyOnceWith(accepted ? '/help' : 'first');
      if (!accepted) await expect(tui.waitForSubmission()).resolves.toBe('/help');
      await expect(tui.waitForSubmission()).resolves.toBe('last');
      await expect(tui.waitForSubmission()).resolves.toBe('new draft');
    } finally {
      tui.leave();
      output.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
    }
  },
);

it('opens a temporary /btw overlay during a run and consumes its close keys', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
  const interrupt = vi.fn();
  let resolve!: (answer: string) => void;
  const answer = new Promise<string>((finish) => {
    resolve = finish;
  });
  const immediate = vi.fn((value: string) => tui.showSideQuestion(value.slice(5), () => answer));
  tui.onInterrupt?.(interrupt);
  tui.onImmediateSubmission(immediate);
  const type = (value: string) => process.stdin.emit('data', value);
  const overlayTitle = 'BTW · Side Question（不写入历史）';
  try {
    tui.enter();
    type('next main prompt\r/btw What happened?\r');
    expect(immediate).toHaveBeenCalledWith('/btw What happened?');
    expect(screen()).toContain(overlayTitle);
    expect(screen()).toContain('正在回答…');
    resolve('Side answer');
    await vi.waitFor(() => expect(screen()).toContain('Side answer'));
    expect(screen()).not.toContain('Esc / Enter 关闭');
    type('\r');
    expect(screen()).not.toContain(overlayTitle);
    for (const key of ['\x1b[27u', ' ']) {
      type('/btw What happened?\r');
      expect(screen()).toContain(overlayTitle);
      type(key);
      expect(screen()).not.toContain(overlayTitle);
    }
    expect(interrupt).not.toHaveBeenCalled();
    expect(await tui.waitForSubmission()).toBe('next main prompt');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('shares pending operator requests across timelines and dispatches a response during a follow', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
  const immediate = vi.fn();
  tui.onImmediateSubmission(immediate);

  try {
    tui.enter();
    tui.setEntry({ kind: 'assistant', text: 'Main history' });
    tui.timelineFor('worker').setEntry({ kind: 'assistant', text: 'Worker history' });
    tui.updateTelemetry({
      operatorRequests: [
        { kind: 'approval', text: '[Operator · main] request-id\nWhich fruit?\n  pear  Pear' },
      ],
    });
    tui.renderNow();
    expect(screen()).toContain('Main history');
    expect(screen()).toContain('[Operator · main] request-id');

    tui.selectTimeline('worker');
    tui.renderNow();
    expect(screen()).toContain('Worker history');
    expect(screen()).toContain('request-id');
    expect(screen()).toContain('Which fruit?');
    expect(screen()).not.toContain('Main history');

    process.stdin.emit('data', 'queued prompt\r/respond request-id choice pear\r');
    expect(immediate).toHaveBeenCalledExactlyOnceWith('/respond request-id choice pear');
    expect(await tui.waitForSubmission()).toBe('queued prompt');
    tui.updateTelemetry({ operatorRequests: [] });
    tui.renderNow();
    expect(screen()).not.toContain('request-id');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('dispatches reconciliation immediately and explains queued slash commands during a follow', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({
    hints: SLASH_COMMAND_HINTS,
    initialModel: model({ activeRun: true, reconciliationPending: true }),
  });
  const immediate = vi.fn();
  tui.onImmediateSubmission(immediate);
  try {
    tui.enter();
    expect(screen()).toContain('/reconcile · 工具操作结果待核对');
    process.stdin.emit('data', '/reconcile\r');
    expect(immediate).toHaveBeenCalledExactlyOnceWith('/reconcile');
    process.stdin.emit('data', '/compact run-1\r');
    expect(screen()).toContain('命令已加入队列');
    await expect(tui.waitForSubmission()).resolves.toBe('/compact run-1');

    tui.updateTelemetry({ reconciliationPending: false });
    tui.renderNow();
    expect(screen()).not.toContain('/reconcile · 工具操作结果待核对');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('displays boardUrl in the sidebar at wide width and in dock status at narrow width', () => {
  const wideFrame = renderOrbitalFrame(
    model({
      showSidebar: true,
      boardUrl: 'http://127.0.0.1:45678',
      satellites: [{ id: 'main', role: 'main', status: 'idle' }],
    }),
    120,
    22,
  );
  const wideText = stripAnsi(wideFrame.lines.join('\n'));
  expect(wideText).toContain('Board: http://127.0.0.1:45678');

  const narrowFrame = renderOrbitalFrame(
    model({
      showSidebar: false,
      boardUrl: 'http://127.0.0.1:45678',
    }),
    40,
    12,
  );
  const narrowText = stripAnsi(narrowFrame.lines.join('\n'));
  expect(narrowText).toContain('Board: http://127.0.0.1:45678');
});

it.each([true, false])('opens the full Board URL via the mouse target (sidebar %s)', async (showSidebar) => {
  const boardUrl = 'http://localhost:45678/?session=abcdefghijklmnopqrstuvwxyz';
  const initialModel = model({ showSidebar, boardUrl, hyperlinks: true, color: false });
  const cols = process.stdout.columns ?? 100;
  const rows = process.stdout.rows ?? 30;
  const frame = renderOrbitalFrame(initialModel, cols, rows);
  const target = frame.sidebarTargets.find((candidate) => candidate.boardUrl === boardUrl)!;
  const line = frame.lines[target.row - 1]!;
  expect(line).toContain('\x1b]8;id=board;' + boardUrl + '\x1b\\');
  expect(line).toContain('\x1b]8;;\x1b\\');
  expect(line).not.toContain('\x1b[36m');
  expect(target.colStart > 1).toBe(showSidebar && cols >= 100);

  const open = vi.mocked(openBoardUrl).mockResolvedValue(true);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const tui = createOrbitalTui({ hints: [], initialModel });
  try {
    tui.enter();
    process.stdin.emit('data', '\x1b[<0;' + target.colStart + ';' + target.row + 'M');
    await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(boardUrl));
  } finally {
    tui.leave();
    open.mockRestore();
    output.mockRestore();
  }
});

it('keeps unsafe Board targets plain and omits their mouse hit areas', () => {
  for (const boardUrl of [
    'file:///local.html',
    'https://example.org/a\x07b',
    'https://example.org/\x1b[31m',
  ]) {
    const frame = renderOrbitalFrame(model({ boardUrl, hyperlinks: true, color: false }), 120, 24);
    expect(frame.lines.join('\n')).toContain('Board:');
    expect(frame.lines.join('\n')).not.toContain('\x1b]8;');
    expect(frame.sidebarTargets.some((target) => target.boardUrl)).toBe(false);
  }
});

it('displays Coordinator Idle status when main is waiting on active workers', () => {
  const twoWorkersFrame = renderOrbitalFrame(
    model({
      activeRun: true,
      runStartedAt: 0,
      nowMs: 15_000,
      thinking: { label: 'Saturn Transmitting', startedAt: 0, tone: 'thinking' },
      satellites: [
        { id: 'main', role: 'main', status: 'idle' },
        { id: 'w1', role: 'worker', status: 'running' },
        { id: 'w2', role: 'worker', status: 'queued' },
        { id: 'w3', role: 'worker', status: 'completed' },
      ],
      liveAgents: {
        main: { memberId: 'main', agentSessionId: 'main' as never, phase: 'idle', stepCount: 2 },
        w1: {
          memberId: 'w1',
          agentSessionId: 'w1' as never,
          phase: 'tool',
          currentTool: 'shell',
          stepCount: 4,
        },
      },
    }),
    90,
    16,
  );
  const twoBorder = twoWorkersFrame.lines.findIndex((l) => l.startsWith('╭─ ◎ '));
  const twoLine = stripAnsi(twoWorkersFrame.lines[twoBorder - 1]!);
  expect(twoLine).toContain('Coordinator Idle · 2 Workers Active · 15s');
  expect(twoLine).not.toContain('Saturn Transmitting');

  const oneWorkerFrame = renderOrbitalFrame(
    model({
      activeRun: true,
      satellites: [
        { id: 'main', role: 'main', status: 'idle' },
        { id: 'w1', role: 'worker', status: 'running' },
      ],
    }),
    90,
    16,
  );
  const oneBorder = oneWorkerFrame.lines.findIndex((l) => l.startsWith('╭─ ◎ '));
  expect(stripAnsi(oneWorkerFrame.lines[oneBorder - 1]!)).toContain('Coordinator Idle · 1 Worker Active');

  const zoomedWorkerFrame = renderOrbitalFrame(
    model({
      activeRun: true,
      teamMember: 'w1',
      satellites: [
        { id: 'main', role: 'main', status: 'idle' },
        { id: 'w1', role: 'worker', status: 'running' },
      ],
      liveAgents: {
        main: { memberId: 'main', agentSessionId: 'main' as never, phase: 'idle', stepCount: 2 },
        w1: {
          memberId: 'w1',
          agentSessionId: 'w1' as never,
          phase: 'tool',
          currentTool: 'shell',
          stepCount: 4,
        },
      },
    }),
    90,
    16,
  );
  const zoomedBorder = zoomedWorkerFrame.lines.findIndex((l) => l.startsWith('╭─ ◎ '));
  expect(stripAnsi(zoomedWorkerFrame.lines[zoomedBorder - 1]!)).toContain('w1 · shell · step 4');
});

it('shows a Worker organizing context in its activity line and the team sidebar', () => {
  const { lines } = renderOrbitalFrame(
    model({
      activeRun: true,
      showSidebar: true,
      teamMember: 'reviewer',
      satellites: [
        { id: 'main', role: 'main', status: 'waiting' },
        { id: 'reviewer', role: 'worker', status: 'running' },
      ],
      liveAgents: { reviewer: { phase: 'compacting' } },
    }),
    120,
    24,
  );
  const visible = lines.map(stripAnsi);
  expect(visible.some((line) => /reviewer · 正在整理上下文/.test(line))).toBe(true);
  expect(visible.some((line) => /reviewer\s+整理上下文/.test(line))).toBe(true);
});

it('shows elapsed stage time and summary retries independently of run time', () => {
  for (const [phase, activityStage, label] of [
    ['compacting', 'summary', '正在生成摘要'],
    ['compacting', 'queued', '摘要等待配额'],
    ['compacting', 'pruning', '正在裁剪工具结果'],
    ['thinking', 'queued', '等待模型配额'],
  ] as const) {
    const { lines } = renderOrbitalFrame(
      model({
        activeRun: true,
        nowMs: 100000,
        liveAgents: {
          main: { phase, activityStage, requestStartedAt: new Date(94000).toISOString(), retryAttempt: 2 },
        },
      }),
      120,
      24,
    );
    expect(lines.map(stripAnsi).join('\n')).toContain(label + ' 6s · retry 2');
  }
});

it('renders partial live entries using the progress member key and available activity', () => {
  const view = {
    activeRun: true,
    teamMember: 'reviewer',
    nowMs: 0,
    satellites: [{ id: 'reviewer', role: 'worker', status: 'running' }],
    thinking: { label: 'Review active', tone: 'thinking', startedAt: 0 },
  } satisfies Partial<OrbitalViewModel>;
  const activity = (liveAgents: OrbitalViewModel['liveAgents']) => {
    const { lines } = renderOrbitalFrame(model({ ...view, liveAgents }), 90, 16);
    const border = lines.findIndex((line) => line.startsWith('╭─ ◎ '));
    return stripAnsi(lines[border - 1]!);
  };

  expect(activity({ reviewer: {} })).toContain('Review active');
  const tool = activity({ reviewer: { phase: 'tool', currentTool: 'preview' } });
  expect(tool).toContain('reviewer · preview');
  expect(tool).not.toContain('undefined');
});

it('shows compact TODO/Worker summary on narrow screens and reports width feedback on Ctrl+B', () => {
  const frame = renderOrbitalFrame(
    model({
      showSidebar: true,
      todos: [
        { id: 't1', content: '已完成任务', status: 'completed' },
        { id: 't2', content: '修复 TUI 浅色主题', status: 'in_progress' },
      ],
      satellites: [
        { id: 'main', role: 'main', status: 'running' },
        { id: 'w1', role: 'worker', status: 'running' },
      ],
    }),
    84,
    20,
  );
  const plain = stripAnsi(frame.lines.join('\n'));
  expect(plain).toContain('任务进度 1/2');
  expect(plain).toContain('智能体 1 活跃');

  const colsDesc = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rowsDesc = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 84 });
  Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 24 });
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ showSidebar: false }) });
  try {
    tui.enter();
    process.stdin.emit('data', '\x02');
    const screen = stripAnsi(String(output.mock.calls.at(-1)?.[0]));
    expect(screen).toContain('84 列');
    expect(screen).toContain('至少 100 列');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
    if (colsDesc) Object.defineProperty(process.stdout, 'columns', colsDesc);
    else Reflect.deleteProperty(process.stdout, 'columns');
    if (rowsDesc) Object.defineProperty(process.stdout, 'rows', rowsDesc);
    else Reflect.deleteProperty(process.stdout, 'rows');
  }
});

it('inserts a newline on Shift+Enter and displays composer scroll indicators for tall drafts', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    process.stdin.emit('data', 'line1\x1b[13;2uline2\x1b[27;2;13~line3\r');
    await expect(tui.waitForSubmission()).resolves.toBe('line1\nline2\nline3');

    const tallFrame = renderOrbitalFrame(
      model({
        buffer: Array.from({ length: 10 }, (_, idx) => `row-${idx + 1}`).join('\n'),
        cursor: 0,
      }),
      90,
      20,
    );
    const topBorder = tallFrame.lines.find((line) => stripAnsi(line).startsWith('╭─ ◎ ')) ?? '';
    expect(stripAnsi(topBorder)).toContain('▼');
  } finally {
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});

it('supports wheel scrolling, Space pagination, and copying inside /btw and choice picker overlays', async () => {
  vi.mocked(copySelection).mockResolvedValue('copied');
  const rowsDesc = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  const colsDesc = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 90 });
  Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 22 });
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model() });
  try {
    tui.enter();
    const longAnswer = Array.from({ length: 30 }, (_, idx) => `btw-line-${idx + 1}`).join('\n');
    tui.showSideQuestion('Explain', async () => longAnswer);
    await vi.waitFor(() => expect(screen()).toContain('btw-line-1'));
    expect(screen()).not.toContain('btw-line-30');

    // Mouse wheel down scrolls /btw content
    process.stdin.emit('data', '\x1b[<65;20;10M');
    expect(screen()).toContain('btw-line-5');

    // 'c' copies the answer and shows confirmation
    process.stdin.emit('data', 'c');
    expect(copySelection).toHaveBeenCalledWith(longAnswer, expect.any(Function));
    await vi.waitFor(() => expect(screen()).toContain('已复制'));

    // Space pages down without closing until reaching the bottom
    process.stdin.emit('data', ' ');
    expect(screen()).toContain('BTW · Side Question');
    for (let i = 0; i < 4 && !screen().includes('btw-line-30'); i++) {
      process.stdin.emit('data', ' ');
    }
    expect(screen()).toContain('btw-line-30');

    // Pressing Space at the bottom closes /btw
    process.stdin.emit('data', ' ');
    expect(screen()).not.toContain('BTW · Side Question');

    // Choice picker supports mouse wheel scrolling
    const choicePromise = tui.promptChoice({
      title: 'Pick item',
      options: [
        { id: 'a', label: 'alpha' },
        { id: 'b', label: 'beta' },
        { id: 'c', label: 'gamma' },
      ],
    });
    process.stdin.emit('data', '\x1b[<65;20;10M');
    process.stdin.emit('data', '\r');
    await expect(choicePromise).resolves.toBe('b');
  } finally {
    vi.mocked(copySelection).mockRestore();
    tui.leave();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
    if (colsDesc) Object.defineProperty(process.stdout, 'columns', colsDesc);
    else Reflect.deleteProperty(process.stdout, 'columns');
    if (rowsDesc) Object.defineProperty(process.stdout, 'rows', rowsDesc);
    else Reflect.deleteProperty(process.stdout, 'rows');
  }
});

it('steers with Enter, queues with Tab and searches input without submitting a second time', async () => {
  const { output, screen } = captureScreen();
  const resume = vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  const pause = vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const tui = createOrbitalTui({ hints: SLASH_COMMAND_HINTS, initialModel: model({ activeRun: true }) });
  const type = (value: string) => process.stdin.emit('data', value);
  const steer = vi.fn(async () => true as const);
  tui.onSteer(steer);
  try {
    vi.useFakeTimers();
    tui.enter();
    type('now\r');
    await vi.advanceTimersByTimeAsync(30);
    expect(steer).toHaveBeenCalledWith('now', expect.any(AbortSignal));
    type('later\t');
    expect(screen()).toContain('待发  later');
    type('\x12now\r');
    await vi.advanceTimersByTimeAsync(30);
    expect(screen()).toContain('now');
    expect(steer).toHaveBeenCalledTimes(1);
    type('\x10');
    expect(screen()).toContain('命令');
    type('\x1b');
    await vi.advanceTimersByTimeAsync(55);
    type('\x14');
    expect(screen()).toContain('工作区改动');
    type('\x14');
    expect(screen()).not.toContain('工作区改动');
    type('\x15/queue\r');
    await vi.advanceTimersByTimeAsync(55);
    expect(screen()).toContain('待发消息');
    expect(steer).toHaveBeenCalledTimes(1);
  } finally {
    tui.leave();
    vi.useRealTimers();
    output.mockRestore();
    resume.mockRestore();
    pause.mockRestore();
  }
});
