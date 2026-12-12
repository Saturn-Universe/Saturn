import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'smol-toml';
import { ThemeSession } from './theme-session.js';
import { parseTheme, serializeTheme } from './theme-library.js';
import { emptyTheme, resolveColors, roleText, themeHint } from './tui-theme.js';
import { createOrbitalTui } from './tui.js';
import { stripAnsi } from './terminal-text.js';

let home: string;
let env: NodeJS.ProcessEnv;
const themeFile = () => path.join(home, 'themes', 'dusk.toml');
const prefs = () => path.join(home, 'tui.toml');
const dusk = [
  'version = 1',
  'name = "Dusk"',
  '[dark]',
  'background = "#010203"',
  'accent = "#040506"',
  '[dark.composer]',
  'prompt = "#070809"',
  '[dark.timeline]',
  'code = "#0a0b0c"',
  'user_background = "transparent"',
  '[dark.logo]',
  'planet = "#0d0e0f"',
  '[dark.sidebar]',
  'active_foreground = "#101112"',
  '[dark.footer]',
  'foreground = "#131415"',
  '[light]',
  'background = "#f1f2f3"',
  '[dark.ansi16]',
  'accent = "brightGreen"',
  '[dark.ansi16.footer]',
  'background = "blue"',
].join('\n');
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'saturn-themes-'));
  env = { SATURN_HOME: home };
  await mkdir(path.join(home, 'themes'));
  await writeFile(themeFile(), dusk);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

it('loads the published Harbor example for both color depths and respects terminal preferences', async () => {
  await writeFile(themeFile(), await readFile(new URL('../../../theme.example.toml', import.meta.url)));
  await writeFile(
    prefs(),
    'theme = "dusk"\nappearance = "auto"\n[terminals.WindowsTerminal]\nappearance = "dark"\n',
  );
  const ansi = new ThemeSession({ ...env, COLORFGBG: '0;15' }, true);
  expect(ansi.current.mode).toBe('light');
  expect(ansi.current.palette.paint('')).toContain('0;30;47');
  const wt = new ThemeSession({ ...env, COLORFGBG: '0;15', WT_SESSION: 'test' }, false);
  expect(wt.current.mode).toBe('dark');
  expect(wt.current.palette.windowColors).toContain('#112129');
  expect(wt.choices().options.find((o) => o.id === 'dusk')?.label).toContain('Harbor');
  wt.command('LIGHT', true);
  expect(wt.current.palette.windowColors).toContain('#f0eee5');
});

it('inherits dependent colors, supports transparent surfaces, and round-trips full templates', () => {
  const data = parseTheme(parse(dusk));
  const dark = resolveColors('dark', 'truecolor', data.dark.truecolor);
  expect(dark['composer.border']).toBe('#040506');
  expect(dark['composer.prompt']).toBe('#070809');
  expect(dark['timeline.user_background']).toBe('transparent');
  const copy = parseTheme(parse(serializeTheme('copy', data)));
  for (const mode of ['light', 'dark'] as const)
    for (const depth of ['truecolor', 'ansi16'] as const) {
      expect(copy[mode][depth]).toEqual(resolveColors(mode, depth, data[mode][depth]));
    }
  const minimal = parseTheme(parse('version=1\n[dark]\nmuted="#123456"'));
  expect(minimal.light).toEqual(emptyTheme().light);
});

it.each([
  'unknown = "#112233"',
  'accent = "red"',
  'foreground = "transparent"',
  'accent = "\\u001b[31m"',
  'ansi16.accent = "rgb"',
  'logo.ring = 42',
])('rejects invalid data %s', (value) => {
  expect(() => parseTheme(parse('version=1\n[dark]\n' + value))).toThrow(/dark/);
});

it('retains the current palette on broken reload, refreshes changed values, and protects existing files', async () => {
  const session = new ThemeSession(env, false, undefined, 'dark');
  session.command('dusk', true);
  const old = session.current.palette;
  await writeFile(themeFile(), 'version=1\n[dark]\naccent = "purple"');
  expect(() => session.command('reload', true)).toThrow('dark.accent');
  expect(session.current.palette).toBe(old);
  await writeFile(themeFile(), dusk.replace('#010203', '#112233'));
  session.command('reload', true);
  expect(session.current.palette.paint('')).toContain('48;2;17;34;51');
  await expect(session.command('export ../outside', true)).rejects.toThrow();
  await expect(session.command('export dusk', true)).rejects.toThrow('已存在');
  await session.command('export custom', true);
  expect(session.ids).toContain('custom');
  session.command('custom', true);
  expect(session.current.palette.paint('')).toContain('48;2;17;34;51');
  expect(() => session.command('dark', false)).toThrow('禁用颜色');
});

it('saves both theme and appearance locally and leaves unrelated settings alone', async () => {
  await writeFile(
    prefs(),
    'appearance = "light"\nfollow_mode_theme = false\n[terminals.Termius]\ncolor_depth = "ansi16"\n',
  );
  const session = new ThemeSession(env, false);
  session.command('dusk', true);
  expect(session.current.mode).toBe('light');
  expect(new ThemeSession(env, false).current.id).toBe('saturn');
  await session.command('dark --save', true);
  expect(new ThemeSession(env, false).current).toMatchObject({ id: 'dusk', mode: 'dark' });
  const termius = new ThemeSession({ ...env, TERM_PROGRAM: 'Termius' }, false);
  expect(termius.current.palette.depth).toBe('ansi16');
  const painted = termius.current.palette.paint(roleText('composer.border', 'ok', true) + '\x1b[44m');
  expect(painted).toContain('\x1b[92mok');
  expect(painted).toContain('\x1b[44;37m');
  expect(painted).not.toContain('38;2;');
  await termius.command('reset --save', true);
  expect(parse(await readFile(prefs(), 'utf8'))).toMatchObject({
    theme: 'dusk',
    appearance: 'dark',
    follow_mode_theme: false,
    terminals: { Termius: { theme: 'saturn', color_depth: 'ansi16' } },
  });
});

it('starts with built-in colors if a saved file is invalid without overwriting preferences', async () => {
  await writeFile(prefs(), 'theme = "missing"');
  const missing = new ThemeSession(env, false);
  expect(missing.current.id).toBe('saturn');
  expect(missing.warning).toContain('missing');
  await writeFile(prefs(), 'invalid {');
  const bad = new ThemeSession(env, false);
  await expect(bad.command('--save', true)).rejects.toThrow('tui.toml');
  expect(await readFile(prefs(), 'utf8')).toEqual('invalid {');
});

it('previews the actual TUI, cancels without changing content, and repaints same-mode changes', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  const oldCols = process.stdout.columns;
  process.stdout.columns = 132;
  const tui = createOrbitalTui({
    themeEnv: env,
    hints: [themeHint],
    initialModel: {
      workdir: 'workspace',
      profileLabel: 'model',
      hostPhase: 'ready',
      credReady: true,
      workspaceTools: true,
      skillRefs: [],
      runCount: 0,
      turnCount: 0,
      todos: [],
      inboxCount: 0,
      activeRun: false,
      showSidebar: true,
      satellites: [{ id: 'main', role: 'main', status: 'idle' }],
      color: true,
      theme: 'dark',
      winpty: false,
    },
  });
  const last = () => String(output.mock.calls.at(-1)?.[0]);
  const send = (s: string) => process.stdin.emit('data', s);
  try {
    tui.enter();
    send('/theme list\r');
    expect(stripAnsi(last())).toContain('选择主题');
    send('\x1b[B');
    expect(last()).toContain('48;2;1;2;3');
    expect(last()).toContain('38;2;13;14;15');
    expect(last()).toContain('38;2;16;17;18');
    expect(last()).toContain('38;2;19;20;21');
    send('\x1b');
    await vi.waitFor(() => expect(last()).toContain('48;2;16;20;30'));
    tui.setEntry({ kind: 'user', text: '保留中文' });
    tui.setEntry({
      kind: 'assistant',
      text: '示例 ' + String.fromCharCode(96) + 'code' + String.fromCharCode(96),
    });
    tui.renderNow();
    send('/theme list\r');
    send('\x1b[B');
    expect(last()).toContain('38;2;10;11;12mcode');
    expect(last()).toContain('38;2;7;8;9m❯');
    expect(last()).not.toMatch(/\x1b\[10\d\dm/);
    send('\r');
    send('/theme\r');
    expect(last()).toContain('48;2;241;242;243');
    expect(stripAnsi(last())).toContain('保留中文');
    send('/theme dark\r');
    expect(last()).toContain('48;2;1;2;3');
    await writeFile(themeFile(), dusk.replace('#010203', '#030201'));
    send('/theme reload\r');
    expect(last()).toContain('48;2;3;2;1');
  } finally {
    await tui.leave();
    process.stdout.columns = oldCols;
  }
});
