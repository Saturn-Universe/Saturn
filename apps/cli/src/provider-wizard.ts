import {
  autocompleteMultiselect,
  CANCEL_SYMBOL,
  cancel,
  intro,
  isCancel,
  outro,
  password,
  select,
  settings,
  spinner,
  text,
} from '@clack/prompts';
import { emitKeypressEvents, type Key } from 'node:readline';
import { cliDisplay } from './cli-display.js';
import {
  normalizeProviderBaseUrl,
  type ProviderPreset,
  type ProviderProtocol,
} from '@saturn-universe/protocol';

export const customProtocols = ['openai-chat', 'openai-responses', 'anthropic', 'gemini'] as const;

async function answer<T>(prompt: Promise<T | typeof CANCEL_SYMBOL>): Promise<T> {
  const value = await prompt;
  if (isCancel(value)) throw value;
  return value;
}

export function supportsProviderMenu() {
  return !!(
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    process.env.TERM !== 'dumb' &&
    process.stdout.columns >= 24 &&
    process.stdout.rows >= 6
  );
}

export const providerWizard = {
  start() {
    intro(cliDisplay().title('添加服务'));
  },
  finish(profile: string, configPath: string) {
    outro(cliDisplay().success('已保存 ' + profile) + '  ' + cliDisplay().pathText(configPath));
  },
  cancel(error: unknown) {
    if (!isCancel(error)) throw error;
    cancel('已取消设置。');
  },
  selectProvider(presets: readonly ProviderPreset[]) {
    return answer(
      select({
        message: '选择服务商',
        options: presets.map((preset) => ({
          value: preset.id,
          label: preset.label,
          ...(preset.defaultBaseUrl ? { hint: preset.defaultProtocol } : {}),
        })),
      }),
    );
  },
  selectProtocol() {
    return answer(
      select<ProviderProtocol>({
        message: '选择协议',
        initialValue: 'openai-chat',
        options: customProtocols.map((value) => ({
          value,
          label: value,
          ...(value === 'openai-chat' ? { hint: '推荐' } : {}),
        })),
      }),
    );
  },
  endpoint(protocol: ProviderProtocol | undefined) {
    return answer(
      text({
        message: '接口地址',
        placeholder: protocol === 'gemini' ? 'https://api.example.com/v1beta' : 'https://api.example.com/v1',
        validate: (value) =>
          normalizeProviderBaseUrl(value ?? '') ? undefined : '请输入完整的 HTTP 或 HTTPS 地址。',
      }),
    );
  },
  providerName(suggestion: string, validate: (value: string) => string | undefined) {
    return answer(
      text({
        message: '服务名称',
        defaultValue: suggestion,
        placeholder: suggestion,
        validate: (value) => validate(value?.trim() || suggestion),
      }),
    );
  },
  overwriteProvider(name: string) {
    return answer(
      select({
        message: `${name} 已存在`,
        options: [
          { value: false, label: '使用其他名称' },
          { value: true, label: '更新已有服务' },
        ],
      }),
    );
  },
  useLocalWithoutKey() {
    return answer(
      select({
        message: '本机端点的凭据方式',
        options: [
          { value: true, label: '跳过 API Key' },
          { value: false, label: '手动输入 API Key' },
        ],
      }),
    );
  },
  reuseCredential(key: string) {
    return answer(
      select({
        message: '选择凭据方式',
        options: [
          { value: true, label: `使用现有凭据 $${key}` },
          { value: false, label: '手动输入 API Key' },
        ],
        initialValue: false,
      }),
    );
  },
  apiKey(retry = false) {
    return answer(
      password({
        message: retry ? '鉴权失败，请重新输入 API Key' : 'API 密钥',
        validate: (value) => (value?.trim() ? undefined : '请输入 API 密钥。'),
      }),
    );
  },
  async selectModels(options: { value: string; label: string; hint: string }[]) {
    if (supportsProviderMenu()) {
      const { pickModels, PreviousStep, ExitProviderMenu } = await import('./provider-terminal.js');
      try {
        return await pickModels(options);
      } catch (error) {
        if (error instanceof PreviousStep || error instanceof ExitProviderMenu) throw CANCEL_SYMBOL;
        throw error;
      }
    }
    return answer(
      autocompleteMultiselect({ message: '选择模型', options, placeholder: '搜索模型', required: true }),
    );
  },
  manualModel() {
    return answer(
      text({
        message: '模型 ID（多个用逗号分隔）',
        validate: (value) => (value?.trim() ? undefined : '请输入模型 ID。'),
      }),
    );
  },
  async fetchModels<T extends { readonly authFailed?: boolean }>(
    load: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    const input = process.stdin;
    const wasRaw = Boolean(input.isRaw);
    const wasFlowing = input.readableFlowing === true;
    const controller = new AbortController();
    // The animated spinner otherwise handles these keys with process.exit(0).
    // Let the wizard abort discovery and render its cancellation footer instead.
    const cancelAliases = ['escape', '\x03'].filter((key) => settings.aliases.get(key) === 'cancel');
    const progress = spinner({
      onCancel: () => controller.abort(),
      signal: controller.signal,
      cancelMessage: '已取消读取模型。',
    });
    const onKey = (_: string, key?: Key) => {
      if (key?.name === 'escape' || (key?.ctrl && key.name === 'c')) controller.abort();
    };
    for (const key of cancelAliases) settings.aliases.delete(key);
    try {
      emitKeypressEvents(input);
      input.setRawMode(true);
      input.on('keypress', onKey);
      input.resume();
      progress.start('正在读取模型…');
      const result = await load(controller.signal).catch(() => undefined);
      if (controller.signal.aborted) throw CANCEL_SYMBOL;
      progress.stop(result?.authFailed ? '鉴权失败' : result ? '已读取模型列表' : '无法读取模型列表');
      return result;
    } finally {
      progress.clear();
      input.off('keypress', onKey);
      input.setRawMode(wasRaw);
      if (!wasFlowing) input.pause();
      for (const key of cancelAliases) settings.aliases.set(key, 'cancel');
    }
  },
};
