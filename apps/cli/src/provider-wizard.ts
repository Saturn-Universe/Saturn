import {
  autocomplete,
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
import { styleText } from 'node:util';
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

export const providerWizard = {
  start() {
    const brand = styleText(['bgYellow', 'black', 'bold'], ' SATURN ');
    intro(`${brand} ${styleText('bold', 'Provider Setup')}`);
  },
  finish(profile: string, configPath: string) {
    outro(`Saved ${styleText('bold', profile)} to ${configPath}`);
  },
  cancel(error: unknown) {
    if (!isCancel(error)) throw error;
    cancel('Provider setup cancelled.');
  },
  selectProvider(presets: readonly ProviderPreset[]) {
    return answer(
      select({
        message: 'Select provider',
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
        message: 'Select protocol',
        initialValue: 'openai-chat',
        options: customProtocols.map((value) => ({
          value,
          label: value,
          ...(value === 'openai-chat' ? { hint: 'recommended' } : {}),
        })),
      }),
    );
  },
  endpoint(protocol: ProviderProtocol | undefined) {
    return answer(
      text({
        message: 'Enter endpoint URL',
        placeholder: protocol === 'gemini' ? 'https://api.example.com/v1beta' : 'https://api.example.com/v1',
        validate: (value) =>
          normalizeProviderBaseUrl(value ?? '') ? undefined : 'Enter a complete HTTP or HTTPS URL.',
      }),
    );
  },
  providerName(suggestion: string, validate: (value: string) => string | undefined) {
    return answer(
      text({
        message: 'Enter provider name',
        defaultValue: suggestion,
        placeholder: suggestion,
        validate: (value) => validate(value?.trim() || suggestion),
      }),
    );
  },
  overwriteProvider(name: string) {
    return answer(
      select({
        message: `${name} already exists`,
        options: [
          { value: false, label: 'Enter a different name' },
          { value: true, label: 'Update existing provider' },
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
        message: retry ? '鉴权失败，请重新输入 API Key' : 'Enter API key',
        validate: (value) => (value?.trim() ? undefined : 'Enter an API key.'),
      }),
    );
  },
  selectModel(options: { value: string; label: string; hint: string }[]) {
    return answer(autocomplete({ message: 'Select default model', options, placeholder: 'Search models' }));
  },
  manualModel() {
    return answer(
      text({
        message: 'Enter model ID',
        validate: (value) => (value?.trim() ? undefined : 'Enter a model ID.'),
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
      cancelMessage: 'Model discovery cancelled.',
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
      progress.start('Fetching models...');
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
