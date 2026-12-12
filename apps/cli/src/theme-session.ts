import { ThemeLibrary, themeError, type ThemeSelection } from './theme-library.js';
import type { TuiTheme } from './tui-theme.js';
import type { ChoicePrompt } from './composer.js';

const usage = '用法：/theme [light|dark|名称|list|reload|reset] [--save] 或 /theme export <名称>';

// The session owns local preferences. Only the Mode ref comes from the host.
export class ThemeSession {
  private library: ThemeLibrary;
  private selected: ThemeSelection;
  private preview?: ThemeSelection | undefined;
  private pinned = false;
  private explicitAppearance = false;
  private saving = false;
  readonly warning: string | undefined;

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly winpty: boolean,
    private ref?: string,
    mode?: TuiTheme,
  ) {
    const library = new ThemeLibrary(env, winpty);
    this.library = library;
    const appearance = mode ?? library.appearance;
    this.warning = library.warning;
    try {
      this.selected = library.select(library.preferredId(ref), appearance);
    } catch (error) {
      this.warning = themeError(error);
      this.selected = library.select('saturn', appearance);
    }
  }

  get current() {
    return this.preview ?? this.selected;
  }
  get ids() {
    return this.library.ids;
  }

  follow(ref: string | undefined) {
    if (ref === this.ref) return;
    this.ref = ref;
    if (!this.pinned) this.selected = this.library.select(this.library.preferredId(ref), this.selected.mode);
  }

  choices(): ChoicePrompt {
    return {
      title: '选择主题',
      subtitle: '↑↓ 预览  Enter 应用  Esc 取消',
      options: this.ids.map((id) => ({
        id,
        label: this.library.displayName(id),
        meta: id === 'saturn' ? '内置' : id.includes('/') ? 'Mode' : '用户',
        current: id === this.selected.id,
      })),
    };
  }
  previewTheme(id: string) {
    this.preview = undefined;
    this.preview = this.library.select(id, this.selected.mode);
  }
  finishPreview(id: string | null) {
    this.preview = undefined;
    if (id) {
      this.selected = this.library.select(id, this.selected.mode);
      this.pinned = true;
    }
  }
  command(input: string, colors: boolean) {
    const words = input.trim().split(/\s+/).filter(Boolean);
    const save = words.at(-1) === '--save';
    if (save) words.pop();
    const [raw, name] = words;
    // Mode references may contain uppercase characters.
    const arg = raw?.includes('/') ? raw : raw?.toLowerCase();
    if (this.saving) throw new Error('正在写入主题，请稍后重试');
    if (arg === 'export' && name && !save && words.length === 2) {
      this.saving = true;
      return this.library
        .export(this.selected.id, name)
        .then((file) => '已导出 ' + file)
        .finally(() => {
          this.saving = false;
        });
    }
    if (words.length > 1 || arg === 'export' || arg === '--save') throw new Error(usage);
    if (arg === 'reload' && !save) {
      const next = new ThemeLibrary(this.env, this.winpty, true);
      const id = this.pinned ? this.selected.id : next.preferredId(this.ref);
      const mode = this.explicitAppearance ? this.selected.mode : next.appearance;
      const loaded = next.select(id, mode);
      this.library = next;
      this.selected = loaded;
      return '已重载主题 · ' + id;
    }
    if (!colors) throw new Error('终端已禁用颜色，无法切换主题');
    const { id, mode } = this.selected;
    if ((!arg && !save) || arg === 'light' || arg === 'dark') {
      this.selected = this.library.select(
        id,
        arg === 'light' || arg === 'dark' ? arg : mode === 'light' ? 'dark' : 'light',
      );
      this.explicitAppearance = true;
    } else if (arg) {
      if (arg === 'list' || arg === 'reload') throw new Error(usage);
      this.selected = this.library.select(arg === 'reset' ? 'saturn' : arg, mode);
      this.pinned = true;
    }
    if (save) {
      this.saving = true;
      const selection = this.selected;
      return this.library
        .save(selection)
        .then(() => '已保存主题 · ' + selection.id + ' · ' + selection.mode)
        .finally(() => {
          this.saving = false;
        });
    }
    return undefined;
  }
}
