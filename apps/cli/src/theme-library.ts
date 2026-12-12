import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify, type TomlTable } from 'smol-toml';
import { contextExtensionRefPattern, saturnHomeDir } from '@saturn-universe/protocol';
import { atomicWriteText } from './config-file.js';
import { withUserConfigLock } from './config-lock.js';
import {
  colorFields,
  compileTheme,
  emptyTheme,
  initialTheme,
  resolveColors,
  validateColor,
  type ColorDepth,
  type CompiledTheme,
  type ThemeDefinition,
  type TuiTheme,
} from './tui-theme.js';

const idPattern = /^[a-z0-9][a-z0-9._-]*$/;
const reserved = new Set(['dark', 'light', 'export', 'reload', 'reset', 'list', 'saturn']);
function validId(id: string) {
  return idPattern.test(id) && !reserved.has(id) && !id.endsWith('.');
}
function table(value: unknown): value is TomlTable {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}
function label(value: unknown, key: string) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f-\x9f]/.test(value))
    throw new Error(key + ' 需要单行文本');
  return value.trim();
}
function readTable(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile()) throw new Error(path.basename(file) + ' 必须是普通文件');
  try {
    return parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(path.basename(file) + ' 无法读取，请检查 TOML 格式');
  }
}

export function checkModeTheme(directory: string, id: string) {
  if (!validId(id)) throw new Error('主题文件名无效或与内置命令重名');
  const folder = path.join(directory, 'themes');
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error('缺少 themes 目录');
  parseTheme(readTable(path.join(folder, id + '.toml')));
}
export function parseTheme(data: TomlTable) {
  if (data.version !== 1) throw new Error('version 应为 1');
  const definition = emptyTheme();
  function readFields(section: TomlTable, mode: TuiTheme, depth: ColorDepth, prefix = '') {
    for (const [key, value] of Object.entries(section)) {
      if (!prefix && key === 'ansi16' && depth === 'truecolor' && table(value)) {
        readFields(value, mode, 'ansi16');
        continue;
      }
      const field = prefix + key;
      if (!prefix && table(value) && colorFields.some((k) => k.startsWith(key + '.'))) {
        readFields(value, mode, depth, key + '.');
      } else {
        const name = mode + '.' + (depth === 'ansi16' ? 'ansi16.' : '') + field;
        if (!validateColor(field, value, depth)) throw new Error(name + ' 字段或颜色无效');
        Object.assign(definition[mode][depth], { [field]: value });
      }
    }
  }
  for (const [key, value] of Object.entries(data)) {
    if (key === 'version') continue;
    if (['name', 'description', 'author'].includes(key)) label(value, key);
    else if ((key === 'dark' || key === 'light') && table(value)) readFields(value, key, 'truecolor');
    else throw new Error('未知或无效的主题字段 ' + key);
  }
  if (!data.dark && !data.light) throw new Error('需要 [dark] 或 [light]');
  return definition;
}

export function serializeTheme(name: string, definition: ThemeDefinition) {
  const result: TomlTable = { version: 1, name };
  for (const mode of ['dark', 'light'] as const) {
    const variant: TomlTable = {};
    result[mode] = variant;
    for (const depth of ['truecolor', 'ansi16'] as const) {
      const section: TomlTable = depth === 'truecolor' ? variant : {};
      if (depth === 'ansi16') variant.ansi16 = section;
      for (const [key, value] of Object.entries(resolveColors(mode, depth, definition[mode][depth]))) {
        const [group, field] = key.split('.');
        if (field) ((section[group!] ??= {}) as TomlTable)[field] = value;
        else section[key] = value;
      }
    }
  }
  return stringify(result);
}

function directoryEntries(directory: string) {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error(path.basename(directory) + ' 必须是普通目录');
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}
function preferences(file: string) {
  const data = lstatSync(file, { throwIfNoEntry: false }) ? readTable(file) : {};
  if (data.terminals !== undefined && !table(data.terminals)) throw new Error('terminals 需要配置表');
  const terminals: TomlTable = table(data.terminals) ? data.terminals : {};
  for (const [key, config] of [['tui.toml', data], ...Object.entries(terminals)] as const) {
    if (!table(config)) throw new Error(key + ' 需要配置表');
    if (config.follow_mode_theme !== undefined && typeof config.follow_mode_theme !== 'boolean')
      throw new Error(key + '.follow_mode_theme 需要布尔值');
    if (config.theme !== undefined) label(config.theme, key + '.theme');
    if (
      config.appearance !== undefined &&
      (typeof config.appearance !== 'string' || !['light', 'dark', 'auto'].includes(config.appearance))
    )
      throw new Error(key + '.appearance 需要 dark、light 或 auto');
    if (
      config.color_depth !== undefined &&
      (typeof config.color_depth !== 'string' ||
        !['truecolor', 'ansi16', 'auto'].includes(config.color_depth))
    )
      throw new Error(key + '.color_depth 需要 truecolor、ansi16 或 auto');
  }
  return { data, terminals };
}

export type ThemeSelection = { id: string; mode: TuiTheme; palette: CompiledTheme };

// Discovery reads file names and Mode declarations only. Parse a palette on first use.
// All disk access is confined to initialization and explicit commands, never frame rendering.
export class ThemeLibrary {
  private readonly home: string;
  private readonly file: string;
  private readonly terminal: string;
  private readonly sources = new Map<string, string>();
  private readonly modeDefaults = new Map<string, string>();
  private readonly definitions = new Map<string, ThemeDefinition>([['saturn', emptyTheme()]]);
  private readonly names = new Map<string, string>([['saturn', 'Saturn']]);
  private readonly palettes = new Map<string, CompiledTheme>();
  private readonly config: TomlTable;
  readonly ids: string[];
  readonly depth: ColorDepth;
  readonly appearance: TuiTheme;
  readonly warning?: string;

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    winpty: boolean,
    strict = false,
  ) {
    this.home = saturnHomeDir(env);
    this.file = path.join(this.home, 'tui.toml');
    this.terminal = env.WT_SESSION ? 'WindowsTerminal' : (env.TERM_PROGRAM ?? '');
    this.config = {};
    try {
      this.discover();
      const { data, terminals } = preferences(this.file);
      const perTerminal = terminals[this.terminal];
      this.config = { ...data, ...(table(perTerminal) ? perTerminal : {}) };
    } catch (error) {
      if (strict) throw error;
      this.warning = themeError(error);
    }
    this.ids = [...this.definitions.keys(), ...this.sources.keys()];
    const { appearance, color_depth } = this.config;
    this.appearance = appearance === 'dark' || appearance === 'light' ? appearance : initialTheme(env);
    this.depth =
      color_depth === 'truecolor' || color_depth === 'ansi16' ? color_depth : winpty ? 'ansi16' : 'truecolor';
  }
  private discover() {
    const add = (directory: string, prefixes: string[]) => {
      for (const item of directoryEntries(directory)) {
        if (!item.isFile() || !item.name.endsWith('.toml')) continue;
        const id = item.name.slice(0, -5);
        if (validId(id))
          for (const prefix of prefixes) this.sources.set(prefix + id, path.join(directory, item.name));
      }
    };
    add(path.join(this.home, 'themes'), ['']);
    const root = path.join(this.home, 'modes');
    for (const dir of directoryEntries(root)) {
      if (!dir.isDirectory()) continue;
      const folder = path.join(root, dir.name);
      const themes = path.join(folder, 'themes');
      if (!lstatSync(themes, { throwIfNoEntry: false })?.isDirectory()) continue;
      const file = path.join(folder, 'mode.toml');
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      const { modes } = readTable(file);
      if (!table(modes)) continue;
      const prefixes: string[] = [];
      for (const [ref, mode] of Object.entries(modes)) {
        if (!contextExtensionRefPattern.test(ref) || !table(mode)) continue;
        prefixes.push(ref + '/');
        if (table(mode.tui) && typeof mode.tui.theme === 'string')
          this.modeDefaults.set(ref, ref + '/' + mode.tui.theme);
      }
      add(themes, prefixes);
    }
  }
  preferredId(ref?: string) {
    const suggested = ref && this.config.follow_mode_theme === true ? this.modeDefaults.get(ref) : undefined;
    return suggested ?? (typeof this.config.theme === 'string' ? this.config.theme : 'saturn');
  }
  private definition(id: string) {
    const known = this.definitions.get(id);
    if (known) return known;
    const source = this.sources.get(id);
    if (!source) throw new Error('找不到主题 ' + id + '，用法：/theme list');
    try {
      const file = readTable(source);
      const parsed = parseTheme(file);
      if (typeof file.name === 'string') this.names.set(id, file.name.trim());
      this.definitions.set(id, parsed);
      return parsed;
    } catch (error) {
      throw new Error(id + ' · ' + themeError(error));
    }
  }
  displayName(id: string) {
    try {
      this.definition(id);
      const name = this.names.get(id);
      return name && name.toLowerCase() !== id ? name + ' · ' + id : (name ?? id);
    } catch {
      return id + '（配置无效）';
    }
  }
  select(id: string, mode: TuiTheme): ThemeSelection {
    const key = id + ':' + mode;
    let palette = this.palettes.get(key);
    if (!palette) {
      const data = this.definition(id);
      palette = compileTheme(mode, this.depth, data[mode][this.depth]);
      this.palettes.set(key, palette);
    }
    return { id, mode, palette };
  }
  async save({ id, mode }: ThemeSelection) {
    await withUserConfigLock({ env: this.env }, async () => {
      const { data, terminals } = preferences(this.file);
      const specific = terminals[this.terminal];
      const target = table(specific) ? specific : data;
      target.theme = id;
      target.appearance = mode;
      await atomicWriteText(this.file, stringify(data), 0o600);
      this.config.theme = id;
      this.config.appearance = mode;
    });
  }
  async export(id: string, name: string) {
    if (!validId(name)) throw new Error('请使用小写字母、数字、点、短横线或下划线，避开命令名');
    const dir = path.join(this.home, 'themes');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error('themes 必须是普通目录');
    const file = path.join(dir, name + '.toml');
    try {
      await writeFile(file, serializeTheme(name, this.definition(id)), {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error(name + '.toml 已存在，请换个名称');
      throw error;
    }
    this.sources.set(name, file);
    this.ids.push(name);
    return file;
  }
}
export function themeError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
}
