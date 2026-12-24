import type readline from 'node:readline';
import {
  isLoopbackProviderEndpoint,
  NO_PROVIDER_CREDENTIAL,
  normalizeProviderBaseUrl,
  providerIdSchema,
  redactExportValue,
  type ProviderProtocol,
} from '@saturn-universe/protocol';
import { selectedModels, toggleModel } from './provider-selection.js';
import { configuredEndpoint, saveProviderLogin, userProviderSettings } from './auth-config.js';
import { CliError, formatDiagnosticReference } from './cli-diagnostics.js';
import { prevCharOffset } from './composer.js';
import { glmPlan, type DiscoveredModel } from './provider-discovery.js';
import {
  discoverProviderModels,
  formatDiscoveredModelCapabilities,
  formatDiscoveredModelCost,
  formatDiscoveredModelLabel,
  inspectProviderPresets,
  suggestCustomProviderName,
  testModel,
  validateProviderApiKey,
  validateProviderModels,
  type ProviderPresetStatus,
} from './provider.js';
import { customProtocols } from './provider-wizard.js';
import { cachedEnrichment, type enrichPrices } from './provider-pricing.js';
import {
  padEndDisplay,
  segmentGraphemes,
  stringDisplayWidth,
  stripAnsi,
  truncateDisplay,
  truncateMiddle,
  type TerminalPainter as Painter,
} from './terminal-text.js';
import { formatTokenCompact } from './usage.js';

type ProviderReloadState = 'saved' | 'reloading' | 'active' | 'deferred' | 'shadowed' | 'failed';

export interface ProviderWizardResult {
  readonly saved: boolean;
  readonly provider?: string;
  readonly models?: readonly string[];
  readonly defaultModel?: string;
  readonly defaultProfile?: string;
  readonly reloadState?: ProviderReloadState;
  readonly pending?: true;
  readonly saveError?: string;
}

export interface ProviderWizardDeps {
  readonly workdir: string;
  readonly configFile?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly onSavedReload?: (result: {
    readonly provider: string;
    readonly defaultModel: string;
    readonly defaultProfile: string;
  }) => Promise<void | 'deferred' | 'shadowed'>;
  readonly runTransition?: (
    operation: () => Promise<ProviderWizardResult>,
    onFailure?: (error: unknown) => ProviderWizardResult,
  ) => Promise<ProviderWizardResult>;
  readonly onBackgroundResult?: (result: ProviderWizardResult) => void;
  readonly inspectPresets?: typeof inspectProviderPresets;
  readonly suggestName?: typeof suggestCustomProviderName;
  readonly discoverModels?: typeof discoverProviderModels;
  readonly enrichModels?: typeof enrichPrices;
  readonly saveLogin?: (...args: Parameters<typeof saveProviderLogin>) => Promise<void | string[]>;
  readonly resolveEndpoint?: typeof configuredEndpoint;
  readonly runModelTest?: typeof testModel;
  readonly now?: () => number;
}

type WizardStep =
  | 'loading-presets'
  | 'provider'
  | 'custom-protocol'
  | 'custom-endpoint'
  | 'custom-name'
  | 'custom-overwrite'
  | 'env-choice'
  | 'api-key'
  | 'probing'
  | 'probe-fallback'
  | 'model-select'
  | 'model-confirm'
  | 'model-manual'
  | 'saving'
  | 'done';

type DoneButton = 'test' | 'reload' | 'finish';

export interface ProviderWizardView {
  readonly step: WizardStep;
  readonly custom: boolean;
  readonly presets: readonly ProviderPresetStatus[];
  readonly providerQuery: string;
  readonly selectedIndex: number;
  readonly selectedPreset?: ProviderPresetStatus;
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  readonly providerName: string;
  readonly nameSuggestion: string;
  readonly apiKeyLength: number;
  readonly pastedTrimmed: boolean;
  readonly credentialRef?: string;
  readonly discovered: readonly DiscoveredModel[];
  readonly candidates: readonly DiscoveredModel[];
  readonly modelQuery: string;
  readonly checkedModels: ReadonlySet<string>;
  readonly manualModel: string;
  readonly error?: string;
  readonly reloadError?: string;
  readonly savedSummary?: {
    readonly provider: string;
    readonly defaultModel: string;
    readonly defaultProfile: string;
    readonly modelCount: number;
    readonly reloadState: ProviderReloadState;
    readonly warnings?: string[];
  };
  readonly doneFocus: DoneButton;
  readonly testState:
    | { readonly kind: 'idle' }
    | { readonly kind: 'testing' }
    | { readonly kind: 'passed'; readonly elapsedMs: number }
    | { readonly kind: 'failed'; readonly message: string };
}

export interface ProviderWizardController {
  readonly isAnimating: () => boolean;
  readonly view: () => ProviderWizardView;
  readonly handleKey: (str: string | undefined, key: readline.Key) => void;
  readonly handlePaste: (content: string) => void;
  readonly cancel: () => void;
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

const PROBE_FALLBACK_OPTIONS = [
  { id: 'retry', label: '重试' },
  { id: 'manual', label: '手动输入模型 ID' },
  { id: 'back', label: '返回修改' },
] as const;

const OVERWRITE_OPTIONS = [
  { id: 'rename', label: '换一个名称' },
  { id: 'overwrite', label: '更新现有 Provider' },
] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deletePrevWord(text: string): string {
  const withoutTrailing = text.replace(/[\s/._-]+$/u, '');
  if (!withoutTrailing) return '';
  return withoutTrailing.replace(/[^\s/._-]+$/u, '');
}

function sanitizeLine(text: string): string {
  return stripAnsi(text).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

function fitCell(text: string, width: number): string {
  const used = stringDisplayWidth(text);
  return used <= width ? text + ' '.repeat(width - used) : padEndDisplay(truncateDisplay(text, width), width);
}

function viewportStart(index: number, count: number, visibleCount: number): number {
  return Math.max(0, Math.min(index - Math.floor(visibleCount / 2), count - visibleCount));
}

function topBorder(title: string, width: number, counter: string, p: Painter): string {
  const titleText = truncateDisplay(title, Math.max(0, width - 2 - stringDisplayWidth(counter)));
  const fill = Math.max(0, width - 2 - stringDisplayWidth(titleText + counter));
  return p.cyan(`╭${titleText}${'─'.repeat(fill)}${counter}╮`);
}

function plainBottomBorder(width: number, p: Painter): string {
  return p.cyan(`╰${'─'.repeat(Math.max(0, width - 2))}╯`);
}

function modelSelectBottomBorder(width: number, p: Painter): string {
  const innerBudget = Math.max(0, width - 2);
  const plainHint = '── Space 勾选  Enter 保存 ';
  if (stringDisplayWidth(plainHint) > innerBudget) return plainBottomBorder(width, p);
  const styled =
    p.cyan('── ') + p.whiteBold('Space') + p.dim(' 勾选  ') + p.whiteBold('Enter') + p.dim(' 保存 ');
  const fill = Math.max(0, innerBudget - stringDisplayWidth(plainHint));
  return `${p.cyan('╰')}${styled}${p.cyan(`${'─'.repeat(fill)}╯`)}`;
}

function paintMatch(value: string, query: string, p: Painter): string {
  const needle = query.trim().toLowerCase();
  const at = needle ? value.toLowerCase().indexOf(needle) : -1;
  if (at < 0) return value;
  return value.slice(0, at) + p.gold(value.slice(at, at + needle.length)) + value.slice(at + needle.length);
}

function filterPresets(
  presets: readonly ProviderPresetStatus[],
  query: string,
): readonly ProviderPresetStatus[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return presets;
  return presets.filter(({ preset }) =>
    `${preset.id} ${preset.label} ${preset.defaultProtocol}`.toLowerCase().includes(needle),
  );
}

function filterModels(models: readonly DiscoveredModel[], query: string): readonly DiscoveredModel[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return models;
  return models.filter((model) =>
    `${model.id} ${model.displayName ?? ''} ${model.protocol ?? ''}`.toLowerCase().includes(needle),
  );
}

function stepMeta(view: ProviderWizardView): { title: string; counter?: string } {
  const total = view.custom ? 4 : 3;
  switch (view.step) {
    case 'loading-presets':
    case 'provider':
      return { title: `─ 添加服务 · 1/${total} ` };
    case 'custom-protocol':
    case 'custom-endpoint':
    case 'custom-name':
    case 'custom-overwrite':
      return { title: `─ 添加服务 · 2/${total} ` };
    case 'env-choice':
    case 'api-key':
    case 'probing':
    case 'probe-fallback':
      return { title: `─ 添加服务 · ${view.custom ? 3 : 2}/${total} ` };
    case 'model-select':
    case 'model-manual':
    case 'model-confirm':
    case 'saving':
      return { title: `─ 添加服务 · ${total}/${total} ` };
    case 'done':
      return { title: '─ 服务已保存 ' };
  }
}

function breadcrumb(view: ProviderWizardView): string | undefined {
  if (view.step === 'provider' || view.step === 'loading-presets' || view.step === 'done') return undefined;
  const name = view.custom
    ? view.providerName || 'Custom'
    : (view.selectedPreset?.preset.label ?? 'Provider');
  if (view.step === 'custom-protocol') return 'Custom';
  if (view.step === 'model-select') return `${name} · ${view.candidates.length} 个模型`;
  return `${name} · ${view.protocol}`;
}

function modelMetadata(model: DiscoveredModel, widthBudget: number): string {
  const ctx = model.contextWindow ? formatTokenCompact(model.contextWindow).toUpperCase() : undefined;
  const reasoning = (model.reasoningModel ?? Boolean(model.reasoningEfforts?.length)) ? '✦' : undefined;
  const cost = model.referencePricing ? undefined : formatDiscoveredModelCost(model);
  const tiers = [[ctx, reasoning, cost], [ctx, reasoning], [ctx]];
  for (const tier of tiers) {
    const text = tier.filter(Boolean).join(' · ');
    if (text && stringDisplayWidth(text) <= widthBudget) return text;
  }
  return '';
}

export function renderProviderWizardOverlay(
  view: ProviderWizardView,
  leftWidth: number,
  maxRows: number,
  spinnerFrame: number,
  p: Painter,
): string[] {
  const boxWidth = Math.min(leftWidth, Math.max(Math.min(leftWidth, 48), Math.min(82, leftWidth - 2)));
  const innerWidth = Math.max(8, boxWidth - 4);
  const spin = SPINNER[Math.max(0, Math.floor(spinnerFrame)) % SPINNER.length]!;
  const row = (text: string) => `${p.cyan('│')} ${fitCell(text, innerWidth)} ${p.cyan('│')}`;
  const { title } = stepMeta(view);
  const body: string[] = [];
  let counter = '';

  const crumb = breadcrumb(view);
  if (crumb && maxRows >= 6) {
    if (view.step === 'model-select' && view.checkedModels.size > 0) {
      const tag = `已选 ${view.checkedModels.size} 个`;
      const tagW = stringDisplayWidth(tag);
      const left = truncateDisplay(crumb, Math.max(4, innerWidth - tagW - 2));
      body.push(fitCell(p.dim(left), innerWidth - tagW) + p.cyan(tag));
    } else {
      body.push(p.dim(truncateDisplay(crumb, innerWidth)));
    }
  }

  switch (view.step) {
    case 'loading-presets': {
      body.push(p.cyan(`${spin} 正在读取 Provider 配置...`));
      break;
    }

    case 'provider': {
      const items = filterPresets(view.presets, view.providerQuery);
      const selected = Math.min(view.selectedIndex, Math.max(0, items.length - 1));
      if (items.length) {
        const arrows = `${selected > 0 ? '▲' : ''}${selected + 1 < items.length ? '▼' : ''}`;
        counter = ` ${selected + 1}/${items.length}${arrows ? ' ' + arrows : ''} `;
      }
      const queryText = view.providerQuery
        ? `${p.cyan('›')} ${truncateDisplay(view.providerQuery, innerWidth - 2)}`
        : `${p.dim('› 搜索...')}`;
      body.push(queryText);
      if (view.error) body.push(p.red(`✕ ${truncateDisplay(view.error, Math.max(4, innerWidth - 2))}`));

      const dividerReserve = !view.providerQuery && items.some((item) => item.preset.id === 'custom') ? 1 : 0;
      const listBudget = Math.max(1, Math.min(9, maxRows - 4 - body.length - dividerReserve));
      if (!items.length) {
        body.push(p.dim('没有匹配的 Provider'));
      } else {
        const start = viewportStart(selected, items.length, listBudget);
        const slice = items.slice(start, start + listBudget);
        for (let i = 0; i < slice.length; i++) {
          const item = slice[i]!;
          const abs = start + i;
          const isSelected = abs === selected;
          const isCustom = item.preset.id === 'custom';
          if (isCustom && !view.providerQuery && i > 0 && body.length + 1 < maxRows - 2) {
            body.push(p.dim('─'.repeat(Math.max(4, innerWidth))));
          }
          const status = item.configured ? p.green('● 已配置') : item.envKey ? p.cyan('ENV 就绪') : '';
          const statusW = stringDisplayWidth(status);
          const hintText = isCustom ? '自定义端点与协议' : item.preset.defaultProtocol;
          const labelBudget = Math.max(8, Math.min(26, innerWidth - statusW - 4));
          const label = truncateDisplay(item.preset.label, labelBudget);
          const matchedLabel = paintMatch(label, view.providerQuery, p);
          const lead = isSelected ? p.brightCyan('▸ ') + p.whiteBold(matchedLabel) : '  ' + matchedLabel;
          const leadW = stringDisplayWidth(lead);
          const hintBudget = innerWidth - leadW - statusW - (statusW ? 4 : 2);
          const hint = hintBudget >= 6 ? `  ${p.dim(truncateDisplay(hintText, hintBudget))}` : '';
          const leftPart = `${lead}${hint}`;
          body.push(status ? fitCell(leftPart, innerWidth - statusW) + status : leftPart);
        }
      }
      break;
    }

    case 'custom-protocol': {
      body.push(p.whiteBold('选择协议'));
      const count = customProtocols.length;
      const selected = Math.min(view.selectedIndex, count - 1);
      counter = ` ${selected + 1}/${count} `;
      for (let i = 0; i < count; i++) {
        const proto = customProtocols[i]!;
        const isSelected = i === selected;
        const left = isSelected ? p.brightCyan('▸ ') + p.whiteBold(proto) : '  ' + proto;
        const tag = proto === 'openai-chat' ? p.dim('推荐') : '';
        const tagW = stringDisplayWidth(tag);
        body.push(tag ? fitCell(left, innerWidth - tagW) + tag : left);
      }
      break;
    }

    case 'custom-endpoint': {
      body.push(p.whiteBold('接口地址'));
      const placeholder =
        view.protocol === 'gemini' ? 'https://api.example.com/v1beta' : 'https://api.example.com/v1';
      const inputText = view.baseUrl
        ? `${p.cyan('›')} ${truncateMiddle(view.baseUrl, Math.max(4, innerWidth - 3))}█`
        : `${p.cyan('›')} ${p.dim(truncateDisplay(placeholder, Math.max(4, innerWidth - 2)))}`;
      body.push(inputText);
      if (view.error) body.push(p.red(`✕ ${truncateDisplay(view.error, Math.max(4, innerWidth - 2))}`));
      break;
    }

    case 'custom-name': {
      body.push(p.whiteBold('服务名称'));
      const inputText = view.providerName
        ? `${p.cyan('›')} ${truncateMiddle(view.providerName, Math.max(4, innerWidth - 3))}█`
        : `${p.cyan('›')} ${p.dim(truncateDisplay(view.nameSuggestion, Math.max(4, innerWidth - 2)))}`;
      body.push(inputText);
      if (view.error) body.push(p.red(`✕ ${truncateDisplay(view.error, Math.max(4, innerWidth - 2))}`));
      break;
    }

    case 'custom-overwrite': {
      body.push(p.yellow(`${view.providerName} 已存在`));
      const selected = Math.min(view.selectedIndex, OVERWRITE_OPTIONS.length - 1);
      for (let i = 0; i < OVERWRITE_OPTIONS.length; i++) {
        const option = OVERWRITE_OPTIONS[i]!;
        const isSelected = i === selected;
        body.push(isSelected ? p.brightCyan('▸ ') + p.whiteBold(option.label) : '  ' + option.label);
      }
      break;
    }

    case 'env-choice': {
      const envKey = view.selectedPreset?.envKey ?? 'API_KEY';
      const options = [`使用环境变量 $${envKey}`, '手动输入 API Key'];
      const selected = Math.min(view.selectedIndex, options.length - 1);
      body.push(p.whiteBold('凭据方式'));
      for (let i = 0; i < options.length; i++) {
        const label = options[i]!;
        const isSelected = i === selected;
        const left = isSelected ? p.brightCyan('▸ ') + p.whiteBold(label) : '  ' + label;
        const badge = i === 0 ? p.dim('推荐') : '';
        const badgeW = stringDisplayWidth(badge);
        body.push(badge ? fitCell(left, innerWidth - badgeW) + badge : left);
      }
      break;
    }

    case 'api-key': {
      body.push(p.whiteBold('API Key'));
      const countText = view.apiKeyLength > 0 ? p.dim(`(${view.apiKeyLength} 字符)`) : '';
      const countW = stringDisplayWidth(countText);
      const maxMask = Math.max(4, innerWidth - 3 - (countW ? countW + 2 : 0));
      const mask = '•'.repeat(Math.min(view.apiKeyLength, maxMask));
      const endpoint = view.custom ? view.baseUrl : view.selectedPreset?.preset.defaultBaseUrl;
      const emptyHint =
        endpoint && isLoopbackProviderEndpoint(endpoint) ? '输入密钥，或按 Enter 跳过' : '粘贴或输入密钥...';
      const inputLeft =
        view.apiKeyLength > 0 ? `${p.cyan('›')} ${mask}` : `${p.cyan('›')} ${p.dim(emptyHint)}`;
      body.push(countText ? fitCell(inputLeft, innerWidth - countW) + countText : inputLeft);
      if (view.error) {
        body.push(p.red(`✕ ${truncateDisplay(view.error, Math.max(4, innerWidth - 2))}`));
      } else if (view.pastedTrimmed) {
        body.push(p.dim('已自动清理首尾空白'));
      }
      break;
    }

    case 'probing': {
      body.push(p.cyan(`${spin} 正在获取模型列表...`));
      break;
    }

    case 'probe-fallback': {
      body.push(p.yellow(truncateDisplay(view.error ?? '未能获取模型列表', innerWidth)));
      const selected = Math.min(view.selectedIndex, PROBE_FALLBACK_OPTIONS.length - 1);
      for (let i = 0; i < PROBE_FALLBACK_OPTIONS.length; i++) {
        const option = PROBE_FALLBACK_OPTIONS[i]!;
        const isSelected = i === selected;
        body.push(isSelected ? p.brightCyan('▸ ') + p.whiteBold(option.label) : '  ' + option.label);
      }
      break;
    }

    case 'model-select': {
      const items = filterModels(view.candidates, view.modelQuery);
      const selected = Math.min(view.selectedIndex, Math.max(0, items.length - 1));
      if (items.length) {
        const arrows = `${selected > 0 ? '▲' : ''}${selected + 1 < items.length ? '▼' : ''}`;
        counter = ` ${selected + 1}/${items.length}${arrows ? ' ' + arrows : ''} `;
      }
      const queryText = view.modelQuery
        ? `${p.cyan('›')} ${truncateDisplay(view.modelQuery, Math.max(4, innerWidth - 3))}█`
        : `${p.dim('› 搜索模型...')}`;
      body.push(queryText);

      const selectedModel = items[selected];
      if (selectedModel && maxRows >= 7) {
        const capabilities = formatDiscoveredModelCapabilities(selectedModel);
        body.push(p.dim(truncateDisplay(capabilities, innerWidth)));
        const cost = selectedModel.referencePricing && formatDiscoveredModelCost(selectedModel);
        if (cost && maxRows >= 8) body.push(p.dim(truncateDisplay(`${cost}（USD/1M）`, innerWidth)));
      }

      const errorReserve = view.error ? 1 : 0;
      const listBudget = Math.max(1, Math.min(10, maxRows - 3 - body.length - errorReserve));
      if (!items.length) {
        body.push(p.dim('没有匹配的模型'));
      } else {
        const start = viewportStart(selected, items.length, listBudget);
        const slice = items.slice(start, start + listBudget);
        for (let i = 0; i < slice.length; i++) {
          const item = slice[i]!;
          const abs = start + i;
          const isSelected = abs === selected;
          const isChecked = view.checkedModels.has(item.id);
          const mark = isChecked ? p.cyan('[×]') : p.dim('[ ]');
          const metaPlain = modelMetadata(item, Math.floor(innerWidth * 0.42));
          const meta = metaPlain ? p.dim(metaPlain) : '';
          const metaW = stringDisplayWidth(meta);
          const labelBudget = Math.max(8, innerWidth - 6 - (metaW ? metaW + 2 : 0));
          const label = truncateMiddle(formatDiscoveredModelLabel(item), labelBudget);
          const matched = paintMatch(label, view.modelQuery, p);
          const left = `${isSelected ? p.gold('❯') : ' '} ${mark} ${isSelected ? p.gold(matched) : matched}`;
          body.push(meta ? fitCell(left, innerWidth - metaW) + meta : left);
        }
      }
      if (view.error) body.push(p.red(`✕ ${truncateDisplay(view.error, Math.max(4, innerWidth - 2))}`));
      break;
    }

    case 'model-confirm': {
      body.push(p.yellow('当前默认模型已取消勾选，确认保存？'));
      body.push(view.selectedIndex === 1 ? '  No    ' + p.gold('[ Yes ]') : p.gold('[ No ]') + '    Yes');
      body.push(p.dim('← → 选择  Enter 确认  Esc 取消'));
      break;
    }
    case 'model-manual': {
      body.push(p.whiteBold('模型 ID'));
      const inputText = view.manualModel
        ? `${p.cyan('›')} ${truncateMiddle(view.manualModel, Math.max(4, innerWidth - 3))}█`
        : `${p.cyan('›')} ${p.dim('例如 gpt-5 或逗号分隔多个模型')}`;
      body.push(inputText);
      if (view.error) body.push(p.red(`✕ ${truncateDisplay(view.error, Math.max(4, innerWidth - 2))}`));
      break;
    }

    case 'saving': {
      body.push(p.cyan(`${spin} 正在保存配置...`));
      break;
    }

    case 'done': {
      const summary = view.savedSummary;
      if (summary) {
        body.push(
          `${p.green('✓')} ${p.whiteBold(truncateMiddle(summary.defaultProfile, Math.max(4, innerWidth - 2)))}`,
        );
        if (summary.warnings?.length)
          body.push(
            p.dim(
              truncateDisplay('部分模型参数未知，请用 saturn provider list --json 查看默认值。', innerWidth),
            ),
          );
        const state = {
          saved: '',
          reloading: `${spin} 正在重新加载配置`,
          active: '配置已加载',
          deferred: 'Host 仍有任务或正在清理',
          shadowed: '当前 Host 配置优先，请检查同名 Provider 或显式配置文件',
          failed: '重新加载失败，可重试',
        }[summary.reloadState];
        const detail = [`已保存 ${summary.modelCount} 个模型`, state].filter(Boolean).join(' · ');
        body.push(`  ${p.dim(truncateDisplay(detail, Math.max(4, innerWidth - 2)))}`);
      }
      if (view.reloadError) {
        body.push(`${p.red('✕')} ${p.red(truncateDisplay(view.reloadError, Math.max(4, innerWidth - 2)))}`);
      }
      if (view.testState.kind === 'testing') {
        body.push(`${p.cyan(spin)} ${p.cyan('正在测试连接...')}`);
      } else if (view.testState.kind === 'passed') {
        body.push(`${p.green('✓')} ${p.green(`模型连接测试通过 · ${view.testState.elapsedMs}ms`)}`);
      } else if (view.testState.kind === 'failed') {
        body.push(
          `${p.red('✕')} ${p.red(truncateDisplay(view.testState.message, Math.max(4, innerWidth - 2)))}`,
        );
      }
      const testLabel =
        view.testState.kind === 'passed' || view.testState.kind === 'failed' ? '重新测试' : '测试连接';
      const testBtn =
        summary?.reloadState === 'shadowed'
          ? undefined
          : view.doneFocus === 'test'
            ? `${p.brightCyan('▸')} ${p.whiteBold(`[ ${testLabel} ]`)}`
            : `  ${p.dim(`[ ${testLabel} ]`)}`;
      const finishBtn =
        view.doneFocus === 'finish'
          ? `${p.brightCyan('▸')} ${p.whiteBold('[ 完成 ]')}`
          : `  ${p.dim('[ 完成 ]')}`;
      body.push('');
      const reloadBtn =
        summary?.reloadState === 'failed' || summary?.reloadState === 'deferred'
          ? view.doneFocus === 'reload'
            ? `${p.brightCyan('▸')} ${p.whiteBold('[ 重新加载 ]')}`
            : `  ${p.dim('[ 重新加载 ]')}`
          : undefined;
      const buttons = [testBtn, reloadBtn, finishBtn].filter(Boolean);
      body.push(`  ${buttons.join('    ')}`);
      if (buttons.length > 1) {
        body.push(`  ${p.dim(truncateDisplay('←/→ 或 Tab 切换按钮 · Enter 确认', innerWidth))}`);
      }
      break;
    }
  }

  const maxBody = Math.max(1, maxRows - 2);
  const clipped = body.slice(0, maxBody);
  const bottom =
    view.step === 'model-select' ? modelSelectBottomBorder(boxWidth, p) : plainBottomBorder(boxWidth, p);
  return [topBorder(title, boxWidth, counter, p), ...clipped.map(row), bottom];
}

export function createProviderWizardSession(
  deps: ProviderWizardDeps,
  onChange: () => void,
  onResolve: (result: ProviderWizardResult) => void,
): ProviderWizardController {
  const env = deps.env ?? process.env;
  const inspectPresets = deps.inspectPresets ?? inspectProviderPresets;
  const suggestName = deps.suggestName ?? suggestCustomProviderName;
  const discover = deps.discoverModels ?? discoverProviderModels;
  const saveLogin = deps.saveLogin ?? saveProviderLogin;
  const resolveEndpoint = deps.resolveEndpoint ?? configuredEndpoint;
  const runTest = deps.runModelTest ?? testModel;
  const now = deps.now ?? Date.now;

  let closed = false;
  let activeAbort: AbortController | undefined;
  let step: WizardStep = 'loading-presets';
  let presets: readonly ProviderPresetStatus[] = [];
  let providerQuery = '';
  let selectedIndex = 0;
  let selectedPreset: ProviderPresetStatus | undefined;
  let custom = false;
  let protocol: ProviderProtocol = 'openai-chat';
  let explicitProtocol: ProviderProtocol | undefined;
  let baseUrl = '';
  let providerName = '';
  let nameSuggestion = '';
  let usedNames: ReadonlySet<string> = new Set();
  let expectedExisting: boolean | undefined;
  let apiKey = '';
  let pastedTrimmed = false;
  let credentialRef: string | undefined;
  let discovered: readonly DiscoveredModel[] = [];
  let candidates: readonly DiscoveredModel[] = [];
  let modelQuery = '';
  const checkedModels = new Set<string>();
  let existing: Awaited<ReturnType<typeof userProviderSettings>>[number] | undefined;
  let pendingModels: string[] = [];
  let previousIndex = 0;
  let manualModel = '';
  let error: string | undefined;
  let savedSummary: ProviderWizardView['savedSummary'];
  let reloadError: string | undefined;
  let transitionPending = false;
  let doneFocus: DoneButton = 'finish';
  let testState: ProviderWizardView['testState'] = { kind: 'idle' };

  const notify = () => {
    if (!closed) onChange();
  };

  const abortInFlight = () => {
    activeAbort?.abort();
    activeAbort = undefined;
  };

  const clearSecret = () => {
    apiKey = '';
    pastedTrimmed = false;
  };

  const result = (): ProviderWizardResult => {
    if (!savedSummary) return { saved: false };
    const { modelCount: _modelCount, ...saved } = savedSummary;
    return { saved: true, ...saved };
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    abortInFlight();
    clearSecret();
    onResolve(transitionPending ? { ...result(), pending: true } : result());
  };

  const initialRead = new AbortController();
  activeAbort = initialRead;
  void inspectPresets(deps.workdir, env, initialRead.signal)
    .then((loaded) => {
      if (closed) return;
      activeAbort = undefined;
      presets = loaded;
      step = 'provider';
      selectedIndex = 0;
      notify();
    })
    .catch((err) => {
      if (closed) return;
      activeAbort = undefined;
      error = errorMessage(err);
      step = 'provider';
      notify();
    });

  const resolvedProviderId = () => (custom ? providerName : (selectedPreset?.preset.id ?? ''));
  const resolvedBaseUrl = () => (custom ? baseUrl : (selectedPreset?.preset.defaultBaseUrl ?? ''));
  const currentProbeKey = () =>
    credentialRef?.startsWith('env:') ? (selectedPreset?.envValue ?? '') : apiKey;
  const returnToApiKey = (message?: string, previous: 'api-key' | 'custom-endpoint' = 'api-key') => {
    if (credentialRef) clearSecret();
    credentialRef = undefined;
    step = previous;
    error = message;
    notify();
  };

  const goToCredential = () => {
    error = undefined;
    clearSecret();
    credentialRef = undefined;
    if (!custom && selectedPreset?.envKey && selectedPreset.envValue) {
      step = 'env-choice';
      selectedIndex = 0;
    } else {
      step = 'api-key';
    }
    notify();
  };

  const startProbing = (key: string, ref?: string) => {
    abortInFlight();
    const controller = new AbortController();
    activeAbort = controller;
    step = 'probing';
    error = undefined;
    credentialRef = ref;
    discovered = [];
    candidates = [];
    checkedModels.clear();
    existing = undefined;
    modelQuery = '';
    selectedIndex = 0;
    notify();

    const load = async () => {
      if (expectedExisting || (!custom && selectedPreset?.configured)) {
        const previous = (await userProviderSettings(env, deps.workdir, resolvedProviderId()))[0];
        controller.signal.throwIfAborted();
        if (closed || activeAbort !== controller) return;
        existing = previous;
      }
      return discover({
        prices: deps.enrichModels ?? cachedEnrichment(env),
        providerId: resolvedProviderId(),
        baseUrl: resolvedBaseUrl(),
        apiKey: key,
        ...(explicitProtocol ? { explicitProtocol } : {}),
        ...(selectedPreset ? { preset: selectedPreset.preset } : {}),
        signal: controller.signal,
      });
    };
    void load()
      .then((result) => {
        if (!result || closed || activeAbort !== controller) return;
        activeAbort = undefined;
        discovered = result.discovered;
        candidates = result.candidates;
        protocol = explicitProtocol ?? result.protocol;
        if (result.authFailed) {
          returnToApiKey('密钥无效或没有访问权限，请检查后重试。');
          return;
        }
        if (existing && candidates.length) {
          const known = new Set(candidates.map((m) => m.id));
          candidates = [
            ...candidates,
            ...existing.models.filter((id) => !known.has(id)).map((id) => ({ id })),
          ];
          for (const model of existing.models) checkedModels.add(model);
        }
        if (candidates.length > 0) {
          step = 'model-select';
          selectedIndex = 0;
          notify();
          return;
        }
        step = 'probe-fallback';
        selectedIndex = 0;
        error = discovered.length ? '模型列表中没有可选的对话模型。' : '未能获取模型列表。';
        notify();
      })
      .catch((err) => {
        if (closed || activeAbort !== controller) return;
        activeAbort = undefined;
        if (controller.signal.aborted) return;
        if (!existing && (expectedExisting || (!custom && selectedPreset?.configured))) {
          returnToApiKey(errorMessage(err));
          return;
        }
        step = 'probe-fallback';
        selectedIndex = 0;
        error = errorMessage(err);
        notify();
      });
  };

  const reloadSaved = async () => {
    if (!savedSummary || !deps.onSavedReload || savedSummary.reloadState === 'reloading') return;
    const { provider, defaultModel, defaultProfile } = savedSummary;
    savedSummary = { ...savedSummary, reloadState: 'reloading' };
    reloadError = undefined;
    notify();
    let reloadState: ProviderReloadState;
    try {
      const outcome = await deps.onSavedReload({ provider, defaultModel, defaultProfile });
      reloadState = outcome ?? 'active';
    } catch (cause) {
      reloadState = 'failed';
      const message = cause instanceof CliError ? formatDiagnosticReference(cause) : errorMessage(cause);
      reloadError = sanitizeLine(String(redactExportValue(message.replace(/\s+/g, ' '))));
    }
    savedSummary = { ...savedSummary, reloadState };
    doneFocus = reloadState === 'deferred' ? 'reload' : 'finish';
    notify();
  };

  const startTransition = (operation: () => Promise<void>) => {
    if (transitionPending) return;
    transitionPending = true;
    const onFailure = (err: unknown): ProviderWizardResult => {
      step = candidates.length > 0 ? 'model-select' : 'model-manual';
      error = errorMessage(err);
      notify();
      return {
        saved: false,
        saveError: sanitizeLine(String(redactExportValue(error.replace(/\s+/g, ' ')))),
      };
    };
    const run = async (): Promise<ProviderWizardResult> => {
      try {
        await operation();
        return result();
      } catch (err) {
        return onFailure(err);
      }
    };
    void (deps.runTransition ? deps.runTransition(run, onFailure) : run())
      .catch(onFailure)
      .then((outcome) => {
        transitionPending = false;
        if (closed) deps.onBackgroundResult?.(outcome);
      });
  };

  const commitModels = (models: string[], confirmed = false) => {
    const id = resolvedProviderId();
    const validationError = validateProviderModels(id, models, protocol, discovered, currentProbeKey());
    if (validationError) {
      error = validationError;
      notify();
      return;
    }
    if (!confirmed && existing?.defaultModel && !models.includes(existing.defaultModel)) {
      pendingModels = models;
      previousIndex = selectedIndex;
      selectedIndex = 0;
      step = 'model-confirm';
      notify();
      return;
    }
    const defaultModel = confirmed ? models[0]! : (existing?.defaultModel ?? models[0]!);
    step = 'saving';
    error = undefined;
    notify();

    const keyToSave = credentialRef ? '' : apiKey;
    const refToSave = credentialRef;
    startTransition(async () => {
      const manual = models.filter((id) => !discovered.some((model) => model.id === id));
      let metadata: readonly DiscoveredModel[] = [];
      if (!closed && manual.length && glmPlan(resolvedBaseUrl()) !== 'coding') {
        const controller = new AbortController();
        activeAbort = controller;
        try {
          const enriched = await (deps.enrichModels ?? cachedEnrichment(env))(
            resolvedBaseUrl(),
            manual.map((id) => ({ id })),
            undefined,
            controller.signal,
            protocol,
          );
          if (!controller.signal.aborted) metadata = enriched;
        } catch (err) {
          if (!controller.signal.aborted) throw err;
        } finally {
          if (activeAbort === controller) activeAbort = undefined;
        }
      }
      const warnings = await saveLogin(
        {
          providerId: id,
          baseUrl: resolvedBaseUrl(),
          protocol,
          ...(explicitProtocol ? { explicitProtocol } : {}),
          apiKey: keyToSave,
          ...(refToSave ? { credentialRef: refToSave } : {}),
          models,
          discovered: [...discovered, ...metadata],
          ...(expectedExisting === undefined ? {} : { expectedExisting }),
          defaultModel,
          preserveDefault: true,
        },
        env,
        deps.workdir,
      );
      clearSecret();
      const defaultProfile = `${id}/${defaultModel}`;
      savedSummary = {
        provider: id,
        defaultModel,
        defaultProfile,
        modelCount: models.length,
        ...(warnings?.length ? { warnings } : {}),
        reloadState: 'saved',
      };
      doneFocus = 'finish';
      testState = { kind: 'idle' };
      step = 'done';
      notify();
      await reloadSaved();
    });
  };

  const triggerConnectionTest = () => {
    if (!savedSummary || savedSummary.reloadState === 'shadowed' || testState.kind === 'testing') return;
    testState = { kind: 'testing' };
    notify();
    const started = now();
    const profile = savedSummary.defaultProfile;
    const controller = new AbortController();
    activeAbort = controller;
    void (async () => {
      const entry = await resolveEndpoint(profile, deps.workdir, env, deps.configFile, controller.signal);
      controller.signal.throwIfAborted();
      await runTest(entry.baseUrl, entry.key, entry.model, entry.protocol, controller.signal, entry.limits);
      if (closed) return;
      testState = { kind: 'passed', elapsedMs: Math.max(1, Math.round(now() - started)) };
      doneFocus = 'finish';
      notify();
    })()
      .catch((err) => {
        if (closed) return;
        testState = { kind: 'failed', message: errorMessage(err) };
        notify();
      })
      .finally(() => {
        if (activeAbort === controller) activeAbort = undefined;
      });
  };

  const appendSingleLine = (current: string, input: string, maxLen: number): string =>
    (current + sanitizeLine(input)).slice(0, maxLen);

  const handlePaste = (content: string) => {
    if (closed) return;
    if (step === 'api-key') {
      const trimmed = content.trim();
      if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
        error = '请粘贴一行有效的 API Key。';
        notify();
        return;
      }
      if (!trimmed) return;
      pastedTrimmed = trimmed.length !== content.length;
      apiKey += trimmed;
      error = undefined;
      notify();
      return;
    }
    const cleaned = sanitizeLine(content);
    if (!cleaned) return;
    if (step === 'custom-endpoint') {
      baseUrl = appendSingleLine(baseUrl, cleaned.trim(), 512);
      error = undefined;
      notify();
      return;
    }
    if (step === 'custom-name') {
      providerName = appendSingleLine(providerName, cleaned.trim(), 64);
      error = undefined;
      notify();
      return;
    }
    if (step === 'model-manual') {
      manualModel = appendSingleLine(manualModel, cleaned.trim(), Math.max(8192, manualModel.length));
      error = undefined;
      notify();
      return;
    }
    if (step === 'model-select') {
      modelQuery = appendSingleLine(modelQuery, cleaned.trim(), 120);
      selectedIndex = 0;
      notify();
      return;
    }
    if (step === 'provider') {
      providerQuery = appendSingleLine(providerQuery, cleaned.trim(), 64);
      selectedIndex = 0;
      notify();
    }
  };

  const handleKey = (str: string | undefined, key: readline.Key) => {
    if (closed) return;
    if (key.ctrl && key.name === 'c') {
      finish();
      return;
    }

    const isEnter = key.name === 'return' || key.name === 'enter';
    const isEsc = key.name === 'escape';
    if (
      isEsc &&
      (step === 'loading-presets' ||
        step === 'probing' ||
        step === 'saving' ||
        step === 'done' ||
        (step === 'custom-endpoint' && activeAbort))
    ) {
      finish();
      return;
    }
    const printable = Boolean(str && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f-\x9f]/.test(str));

    switch (step) {
      case 'loading-presets': {
        return;
      }

      case 'provider': {
        const items = filterPresets(presets, providerQuery);
        if (isEsc) {
          if (providerQuery) {
            providerQuery = '';
            selectedIndex = 0;
            notify();
          } else {
            finish();
          }
          return;
        }
        if (key.name === 'up' || key.name === 'down') {
          if (!items.length) return;
          selectedIndex = (selectedIndex + (key.name === 'up' ? -1 : 1) + items.length) % items.length;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'u') {
          if (!providerQuery) return;
          providerQuery = '';
          selectedIndex = 0;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'w') {
          if (!providerQuery) return;
          providerQuery = deletePrevWord(providerQuery);
          selectedIndex = 0;
          notify();
          return;
        }
        if (key.name === 'backspace') {
          if (!providerQuery) return;
          providerQuery = providerQuery.slice(0, prevCharOffset(providerQuery, providerQuery.length));
          selectedIndex = 0;
          notify();
          return;
        }
        if (isEnter) {
          const picked = items[selectedIndex];
          if (!picked) return;
          selectedPreset = picked;
          custom = picked.preset.id === 'custom';
          explicitProtocol = undefined;
          protocol = picked.preset.defaultProtocol;
          expectedExisting = undefined;
          baseUrl = '';
          providerName = '';
          if (custom) {
            step = 'custom-protocol';
            selectedIndex = 0;
            notify();
          } else {
            goToCredential();
          }
          return;
        }
        if (printable && str) {
          providerQuery = appendSingleLine(providerQuery, str, 64);
          selectedIndex = 0;
          notify();
        }
        return;
      }

      case 'custom-protocol': {
        if (isEsc) {
          step = 'provider';
          selectedIndex = 0;
          notify();
          return;
        }
        if (key.name === 'up' || key.name === 'down') {
          selectedIndex =
            (selectedIndex + (key.name === 'up' ? -1 : 1) + customProtocols.length) % customProtocols.length;
          notify();
          return;
        }
        if (isEnter) {
          const chosen = customProtocols[selectedIndex] ?? 'openai-chat';
          protocol = chosen;
          explicitProtocol = chosen;
          step = 'custom-endpoint';
          error = undefined;
          notify();
        }
        return;
      }

      case 'custom-endpoint': {
        if (isEsc) {
          step = 'custom-protocol';
          selectedIndex = Math.max(0, customProtocols.indexOf(protocol));
          error = undefined;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'u') {
          if (!baseUrl) return;
          baseUrl = '';
          error = undefined;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'w') {
          if (!baseUrl) return;
          baseUrl = deletePrevWord(baseUrl);
          error = undefined;
          notify();
          return;
        }
        if (key.name === 'backspace') {
          if (!baseUrl) return;
          baseUrl = baseUrl.slice(0, prevCharOffset(baseUrl, baseUrl.length));
          error = undefined;
          notify();
          return;
        }
        if (isEnter) {
          const normalized = normalizeProviderBaseUrl(baseUrl.trim());
          if (!normalized) {
            error = '需要完整的 HTTP 或 HTTPS URL。';
            notify();
            return;
          }
          baseUrl = normalized;
          error = undefined;
          abortInFlight();
          const controller = new AbortController();
          activeAbort = controller;
          void suggestName(normalized, env, controller.signal)
            .then(({ suggestion, used }) => {
              if (closed || activeAbort !== controller || baseUrl !== normalized) return;
              nameSuggestion = suggestion;
              usedNames = used;
              providerName = '';
              step = 'custom-name';
              notify();
            })
            .catch((err) => {
              if (closed || activeAbort !== controller || baseUrl !== normalized) return;
              error = errorMessage(err);
              notify();
            })
            .finally(() => {
              if (activeAbort === controller) activeAbort = undefined;
            });
          return;
        }
        if (printable && str) {
          baseUrl = appendSingleLine(baseUrl, str, 512);
          error = undefined;
          notify();
        }
        return;
      }

      case 'custom-name': {
        if (isEsc) {
          step = 'custom-endpoint';
          error = undefined;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'u') {
          if (!providerName) return;
          providerName = '';
          error = undefined;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'w') {
          if (!providerName) return;
          providerName = deletePrevWord(providerName);
          error = undefined;
          notify();
          return;
        }
        if (key.name === 'backspace') {
          if (!providerName) return;
          providerName = providerName.slice(0, prevCharOffset(providerName, providerName.length));
          error = undefined;
          notify();
          return;
        }
        if (isEnter) {
          const candidate = providerName.trim() || nameSuggestion;
          if (!providerIdSchema.safeParse(candidate).success) {
            error = '名称只能包含字母、数字、连字符。';
            notify();
            return;
          }
          providerName = candidate;
          expectedExisting = usedNames.has(candidate);
          if (expectedExisting) {
            step = 'custom-overwrite';
            selectedIndex = 0;
            error = undefined;
            notify();
            return;
          }
          goToCredential();
          return;
        }
        if (printable && str) {
          providerName = appendSingleLine(providerName, str, 64);
          error = undefined;
          notify();
        }
        return;
      }

      case 'custom-overwrite': {
        if (isEsc) {
          step = 'custom-name';
          notify();
          return;
        }
        if (key.name === 'up' || key.name === 'down') {
          selectedIndex = (selectedIndex + 1) % OVERWRITE_OPTIONS.length;
          notify();
          return;
        }
        if (isEnter) {
          const choice = OVERWRITE_OPTIONS[selectedIndex]?.id;
          if (choice === 'overwrite') {
            expectedExisting = true;
            goToCredential();
          } else {
            providerName = '';
            step = 'custom-name';
            notify();
          }
        }
        return;
      }

      case 'env-choice': {
        if (isEsc) {
          step = 'provider';
          selectedIndex = 0;
          notify();
          return;
        }
        if (key.name === 'up' || key.name === 'down') {
          selectedIndex = (selectedIndex + 1) % 2;
          notify();
          return;
        }
        if (isEnter) {
          if (selectedIndex === 0 && selectedPreset?.envKey && selectedPreset.envValue) {
            startProbing(selectedPreset.envValue, `env:${selectedPreset.envKey}`);
          } else {
            clearSecret();
            credentialRef = undefined;
            step = 'api-key';
            error = undefined;
            notify();
          }
        }
        return;
      }

      case 'api-key': {
        if (isEsc) {
          clearSecret();
          error = undefined;
          if (!custom && selectedPreset?.envKey && selectedPreset.envValue) {
            step = 'env-choice';
            selectedIndex = 0;
          } else if (custom) {
            step = 'custom-name';
          } else {
            step = 'provider';
            selectedIndex = 0;
          }
          notify();
          return;
        }
        if (key.ctrl && key.name === 'u') {
          if (!apiKey) return;
          clearSecret();
          error = undefined;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'w') {
          if (!apiKey) return;
          apiKey = deletePrevWord(apiKey);
          pastedTrimmed = false;
          error = undefined;
          notify();
          return;
        }
        if (key.name === 'backspace') {
          if (!apiKey) return;
          apiKey = apiKey.slice(0, prevCharOffset(apiKey, apiKey.length));
          pastedTrimmed = false;
          error = undefined;
          notify();
          return;
        }
        if (isEnter) {
          const trimmed = apiKey.trim();
          if (!trimmed && isLoopbackProviderEndpoint(resolvedBaseUrl())) {
            startProbing('', NO_PROVIDER_CREDENTIAL);
            return;
          }
          const keyError = validateProviderApiKey(trimmed, resolvedProviderId(), resolvedBaseUrl());
          if (keyError) {
            error = keyError;
            notify();
            return;
          }
          apiKey = trimmed;
          startProbing(apiKey);
          return;
        }
        if (printable && str) {
          apiKey += str;
          pastedTrimmed = false;
          error = undefined;
          notify();
        }
        return;
      }

      case 'probing': {
        return;
      }

      case 'probe-fallback': {
        if (isEsc) {
          returnToApiKey();
          return;
        }
        if (key.name === 'up' || key.name === 'down') {
          selectedIndex =
            (selectedIndex + (key.name === 'up' ? -1 : 1) + PROBE_FALLBACK_OPTIONS.length) %
            PROBE_FALLBACK_OPTIONS.length;
          notify();
          return;
        }
        if (isEnter) {
          const option = PROBE_FALLBACK_OPTIONS[selectedIndex]?.id;
          if (option === 'retry') {
            startProbing(currentProbeKey(), credentialRef);
          } else if (option === 'manual') {
            manualModel = existing?.models.join(',') ?? '';
            error = undefined;
            step = 'model-manual';
            notify();
          } else {
            returnToApiKey(undefined, custom ? 'custom-endpoint' : 'api-key');
          }
        }
        return;
      }

      case 'model-confirm': {
        if (isEsc || (isEnter && selectedIndex === 0)) {
          selectedIndex = previousIndex;
          step = candidates.length ? 'model-select' : 'model-manual';
        } else if (isEnter) {
          commitModels(pendingModels, true);
          return;
        } else if (key.name === 'left' || key.name === 'right') selectedIndex = key.name === 'right' ? 1 : 0;
        notify();
        return;
      }
      case 'model-select': {
        const items = filterModels(candidates, modelQuery);
        if (isEsc) {
          if (modelQuery) {
            modelQuery = '';
            selectedIndex = 0;
            notify();
          } else {
            returnToApiKey();
          }
          return;
        }
        if (key.name === 'up' || key.name === 'down') {
          if (!items.length) return;
          selectedIndex = (selectedIndex + (key.name === 'up' ? -1 : 1) + items.length) % items.length;
          error = undefined;
          notify();
          return;
        }
        if (key.name === 'pageup' || key.name === 'pagedown') {
          if (!items.length) return;
          const delta = key.name === 'pageup' ? -8 : 8;
          selectedIndex = Math.max(0, Math.min(items.length - 1, selectedIndex + delta));
          notify();
          return;
        }
        if (key.ctrl && key.name === 'u') {
          if (!modelQuery) return;
          modelQuery = '';
          selectedIndex = 0;
          error = undefined;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'w') {
          if (!modelQuery) return;
          modelQuery = deletePrevWord(modelQuery);
          selectedIndex = 0;
          error = undefined;
          notify();
          return;
        }
        if (key.name === 'backspace') {
          if (!modelQuery) return;
          modelQuery = modelQuery.slice(0, prevCharOffset(modelQuery, modelQuery.length));
          selectedIndex = 0;
          notify();
          return;
        }
        if (str === ' ' && !key.ctrl && !key.meta) {
          const current = items[selectedIndex];
          if (!current) return;
          toggleModel(checkedModels, current.id);
          error = undefined;
          notify();
          return;
        }
        if (isEnter) {
          const current = items[selectedIndex];
          const models = selectedModels(checkedModels, current?.id, !!existing);
          if (!models.length) {
            error = '请至少勾选一个模型';
            notify();
            return;
          }
          commitModels(models);
          return;
        }
        if (printable && str) {
          modelQuery = appendSingleLine(modelQuery, str, 120);
          selectedIndex = 0;
          error = undefined;
          notify();
        }
        return;
      }

      case 'model-manual': {
        if (isEsc) {
          step = 'probe-fallback';
          selectedIndex = 0;
          error = undefined;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'u') {
          if (!manualModel) return;
          manualModel = '';
          error = undefined;
          notify();
          return;
        }
        if (key.ctrl && key.name === 'w') {
          if (!manualModel) return;
          manualModel = deletePrevWord(manualModel);
          error = undefined;
          notify();
          return;
        }
        if (key.name === 'backspace') {
          if (!manualModel) return;
          manualModel = manualModel.slice(0, prevCharOffset(manualModel, manualModel.length));
          error = undefined;
          notify();
          return;
        }
        if (isEnter) {
          const models = [
            ...new Set(
              manualModel
                .split(/[,，]/)
                .map((part) => part.trim())
                .filter(Boolean),
            ),
          ];
          if (!models.length) {
            error = '请输入至少一个模型 ID。';
            notify();
            return;
          }
          commitModels(models);
          return;
        }
        if (printable && str) {
          manualModel = appendSingleLine(manualModel, str, Math.max(8192, manualModel.length));
          error = undefined;
          notify();
        }
        return;
      }

      case 'saving': {
        return;
      }

      case 'done': {
        if (key.name === 'left' || key.name === 'right' || key.name === 'tab') {
          const buttons: readonly DoneButton[] =
            savedSummary?.reloadState === 'failed' || savedSummary?.reloadState === 'deferred'
              ? ['test', 'reload', 'finish']
              : savedSummary?.reloadState === 'shadowed'
                ? ['finish']
                : ['test', 'finish'];
          const direction = key.name === 'left' ? -1 : 1;
          doneFocus = buttons[(buttons.indexOf(doneFocus) + direction + buttons.length) % buttons.length]!;
          notify();
          return;
        }
        if (isEnter) {
          if (doneFocus === 'test') {
            triggerConnectionTest();
          } else if (doneFocus === 'reload') {
            startTransition(reloadSaved);
          } else {
            finish();
          }
        }
        return;
      }
    }
  };

  return {
    isAnimating: () =>
      !closed &&
      (step === 'loading-presets' ||
        step === 'probing' ||
        step === 'saving' ||
        (step === 'done' && (testState.kind === 'testing' || savedSummary?.reloadState === 'reloading'))),
    view: (): ProviderWizardView => ({
      step,
      custom,
      presets,
      providerQuery,
      selectedIndex,
      ...(selectedPreset ? { selectedPreset } : {}),
      protocol,
      baseUrl,
      providerName,
      nameSuggestion,
      apiKeyLength: Array.from(segmentGraphemes(apiKey)).length,
      pastedTrimmed,
      ...(credentialRef ? { credentialRef } : {}),
      discovered,
      candidates,
      modelQuery,
      checkedModels: new Set(checkedModels),
      manualModel,
      ...(error ? { error } : {}),
      ...(savedSummary ? { savedSummary } : {}),
      ...(reloadError ? { reloadError } : {}),
      doneFocus,
      testState,
    }),
    handleKey,
    handlePaste,
    cancel: finish,
  };
}
