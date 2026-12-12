import type { SlashCommandContext, SlashCommandHint } from './composer.js';

export type TuiTheme = NonNullable<SlashCommandContext['theme']>;
export type ColorDepth = 'truecolor' | 'ansi16';

export const themeHint: SlashCommandHint = {
  command: '/theme',
  summary: '切换明暗、选择或导出主题',
  submitWithoutArgs: true,
  currentValue: (ctx) =>
    ctx.themeId && ctx.themeId !== 'saturn' ? ctx.themeId + ' · ' + ctx.theme : ctx.theme,
  argOptions: (args, ctx) => {
    if (args.length)
      return args.length === 1 && !['export', 'reload', '--save'].includes(args[0]!)
        ? [{ value: '--save', summary: '保存为默认主题' }]
        : [];
    const modes = ['light', 'dark'].map((value) => ({
      value,
      summary: value === 'light' ? '浅色' : '深色',
      current: value === ctx.theme,
    }));
    return [
      ...(ctx.theme === 'light' ? modes.reverse() : modes),
      { value: 'list', summary: '预览并选择主题' },
      ...(ctx.themeIds ?? []).map((value) => ({ value, summary: '主题', current: value === ctx.themeId })),
      { value: 'reload', summary: '重新读取主题文件' },
      { value: 'reset', summary: '恢复内置主题' },
      { value: 'export', summary: '导出当前主题', appendSpace: true },
      { value: '--save', summary: '保存当前主题和明暗' },
    ];
  },
};

export function initialTheme(env = process.env): TuiTheme {
  const bg = env.COLORFGBG?.split(';').at(-1);
  return bg === '7' || bg === '15' ? 'light' : 'dark';
}
export function usesTermiusWinpty(platform = process.platform, env = process.env) {
  return (
    platform === 'win32' &&
    env.TERM_PROGRAM?.toLowerCase() === 'termius' &&
    !env.WT_SESSION &&
    !/^(truecolor|24bit)$/i.test(env.COLORTERM ?? '')
  );
}

const ansi = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
];
// Each row contains truecolor dark/light and ANSI dark/light defaults.
// References inherit the user's base colors unless explicitly overridden.
const defaults = {
  background: ['#10141e', '#deddd5', 'black', 'white'],
  foreground: ['#e1e6f1', '#242b37', 'white', 'black'],
  muted: ['#98a6bd', '#4c5460', 'white', 'brightBlack'],
  accent: ['#ffc178', '#844409', 'brightYellow', 'black'],
  secondary: ['#7bd2ea', '#00576e', 'cyan', 'black'],
  highlight: ['#94e2f9', '#00526d', 'brightCyan', 'cyan'],
  'status.success': ['#7cdbb3', '#0c5d45', 'brightGreen', 'green'],
  'status.error': ['#ff9299', '#9c2f38', 'brightRed', 'red'],
  'status.thinking': ['#c1afff', '#564390', 'brightMagenta', 'magenta'],
  'status.warning': 'accent',
  'timeline.user_background': ['#1f2030', '#d1cddc', 'transparent', 'transparent'],
  'timeline.user_accent': 'status.thinking',
  'timeline.assistant': 'accent',
  'timeline.code': 'secondary',
  'composer.border': 'accent',
  'composer.prompt': 'accent',
  'composer.placeholder': 'muted',
  'sidebar.divider': 'muted',
  'sidebar.active_background': ['#312820', '#e2cdae', 'transparent', 'transparent'],
  'sidebar.active_foreground': 'accent',
  'footer.background': ['#1c2332', '#cbcdc7', 'transparent', 'transparent'],
  'footer.foreground': 'foreground',
  'logo.planet_highlight': ['#ffe6a3', '#b46308', 'brightYellow', 'yellow'],
  'logo.planet': ['#f0c674', '#924809', 'yellow', 'yellow'],
  'logo.planet_shadow': ['#b88a3b', '#672e0c', 'yellow', 'yellow'],
  'logo.ring': 'secondary',
  'logo.ring_highlight': 'highlight',
  'logo.glint': ['#fcf8f1', '#5c4d82', 'brightWhite', 'black'],
  'logo.wordmark': 'accent',
} as const;
type Field = keyof typeof defaults;
export type ThemeOverrides = Partial<Record<Field, string>>;
export type ThemeVariant = { truecolor: ThemeOverrides; ansi16: ThemeOverrides };
export type ThemeDefinition = Record<TuiTheme, ThemeVariant>;
export function emptyTheme(): ThemeDefinition {
  return { dark: { truecolor: {}, ansi16: {} }, light: { truecolor: {}, ansi16: {} } };
}
export function validateColor(key: string, value: unknown, depth: ColorDepth) {
  if (!Object.hasOwn(defaults, key)) return false;
  if (value === 'transparent') return key !== 'background' && key.endsWith('background');
  return (
    typeof value === 'string' &&
    (depth === 'truecolor' ? /^#[\da-fA-F]{6}$/.test(value) : ansi.includes(value))
  );
}
export const colorFields = Object.keys(defaults) as Field[];

export function resolveColors(mode: TuiTheme, depth: ColorDepth, overrides: ThemeOverrides = {}) {
  const result = {} as Record<Field, string>;
  const index = (mode === 'dark' ? 0 : 1) + (depth === 'ansi16' ? 2 : 0);
  for (const key of colorFields) {
    const fallback = defaults[key];
    result[key] = overrides[key] ?? (typeof fallback === 'string' ? result[fallback] : fallback[index]!);
  }
  return result;
}

// These internal SGR identifiers are resolved before writing to the terminal.
// Cached history contains roles, so changing a palette never reflows the transcript.
const roles = {
  'timeline.user_accent': ['1001', '35'],
  'timeline.assistant': ['1002', '1;33'],
  'timeline.code': ['1003', '33'],
  'composer.border': ['1004', '1;33'],
  'composer.prompt': ['1005', '1;33'],
  'composer.placeholder': ['1006', '2'],
  'sidebar.divider': ['1007', '2'],
  'sidebar.active_foreground': ['1008', '1;33'],
  'logo.planet_highlight': ['1009', '93'],
  'logo.planet': ['1010', '33'],
  'logo.planet_shadow': ['1011', '33'],
  'logo.ring': ['1012', '36'],
  'logo.ring_highlight': ['1013', '96'],
  'logo.wordmark': ['1014', '1;33'],
} as const;
export function roleCode(role: keyof typeof roles) {
  return roles[role][0];
}
export function roleText(role: keyof typeof roles, text: string, enabled: boolean) {
  return enabled ? '\x1b[' + roleCode(role) + 'm' + text + '\x1b[0m' : text;
}
const fallbackCodes = Object.fromEntries(Object.values(roles));
export function basicTheme(line: string) {
  return line.replace(/\x1b\[(10\d\d)m/g, (_, id: string) => '\x1b[' + fallbackCodes[id] + 'm');
}
export const resetWindowColors = '\x1b]111;\x1b\\\x1b]112;\x1b\\';
export function compileTheme(mode: TuiTheme, depth: ColorDepth, overrides: ThemeOverrides = {}) {
  const colors = resolveColors(mode, depth, overrides);
  const rgb = depth === 'truecolor';
  const dark = mode === 'dark';
  function sgr(key: Field, background = false) {
    const value = colors[key] === 'transparent' ? colors.background : colors[key];
    if (rgb)
      return (
        (background ? '48;2;' : '38;2;') + [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)).join(';')
      );
    const i = ansi.indexOf(value);
    return String((background ? 40 : 30) + (i >= 8 ? 60 : 0) + (i % 8));
  }
  const base = '0;' + sgr('foreground') + ';' + sgr('background', true);
  const codes: Record<string, string> = {
    '0': base,
    '2': sgr('muted'),
    '31': sgr('status.error'),
    '32': sgr('status.success'),
    '33': sgr('status.warning'),
    '1;33': (rgb ? '1;' : '') + sgr('accent'),
    '35': sgr('status.thinking'),
    '36': sgr('secondary'),
    '96': sgr('highlight'),
    '97': sgr('logo.glint'),
    '43': sgr('sidebar.active_background', true),
    '44': sgr('footer.background', true) + ';' + sgr('footer.foreground'),
    '45': sgr('timeline.user_background', true),
  };
  if (!rgb) codes['1'] = dark ? '97' : '30';
  for (const key of Object.keys(roles) as (keyof typeof roles)[]) {
    const [id, native] = roles[key];
    codes[id] = (rgb && native.startsWith('1;') ? '1;' : '') + sgr(key);
  }
  const sequences = new Map<string, string>();
  function paint(output: string) {
    const body = output.replace(/\x1b\[([0-9;]+)m/g, (raw, code: string) => {
      if (code.startsWith('38;') || code.startsWith('48;')) return raw;
      const cached = sequences.get(code);
      if (cached) return cached;
      const result =
        '\x1b[' +
        (codes[code] ??
          code
            .split(';')
            .map((k) => codes[k] ?? k)
            .join(';')) +
        'm';
      sequences.set(code, result);
      return result;
    });
    return '\x1b[' + base + 'm' + body + '\x1b[0m';
  }
  const windowColors = rgb
    ? '\x1b]11;' + colors.background + '\x1b\\\x1b]12;' + colors.foreground + '\x1b\\'
    : undefined;
  return { paint, windowColors, mode, depth };
}
export type CompiledTheme = ReturnType<typeof compileTheme>;
export function tintRow(text: string, surface: 'user' | 'member' | 'footer') {
  const code = { user: '45', member: '43', footer: '44' }[surface];
  return '\x1b[' + code + 'm' + text.replaceAll('\x1b[0m', '\x1b[0;' + code + 'm') + '\x1b[0m';
}
