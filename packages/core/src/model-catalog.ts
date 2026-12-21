import { providerProtocols, type ProviderProtocol } from './contracts.js';

export type ModelPricing = {
  readonly inputPerMillion: number;
  readonly cachedInputPerMillion?: number;
  readonly outputPerMillion: number;
};

export interface ModelMetadata {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly reasoningModel: boolean;
  readonly reasoningEfforts: readonly string[];
  readonly tools: boolean;
  readonly parallelToolCalls: boolean;
  readonly streaming: boolean;
  readonly images: boolean;
  readonly pricing: ModelPricing;
}

const standard = ['low', 'medium', 'high'];
const extended = [...standard, 'xhigh'];
const optional = ['none', ...extended];

// Curated models.dev API snapshot (https://models.dev/api.json). Prices are base-tier
// text rates in USD per million tokens. Effort levels and parallel tools are curated.
type ModelRow = readonly [
  contextWindow: number,
  maxOutputTokens: number,
  input: number,
  cachedInput: number | undefined,
  output: number,
  reasoning: boolean | readonly string[],
  parallelTools?: boolean,
  images?: boolean,
];
const rows: Record<string, ModelRow> = {
  'gpt-5.6': [1050000, 128000, 4, 0.4, 20, optional, true],
  'gpt-5.6-sol': [1050000, 128000, 4, 0.4, 20, optional, true],
  'gpt-5.6-terra': [1050000, 128000, 2, 0.2, 12, optional, true],
  'gpt-5.6-luna': [1050000, 128000, 0.2, 0.02, 1.2, optional, true],
  'gpt-5.5': [1050000, 128000, 5, 0.5, 30, optional, true],
  'gpt-5.5-pro': [1050000, 128000, 30, undefined, 180, ['medium', 'high', 'xhigh']],
  'gpt-5.4': [1050000, 128000, 2.5, 0.25, 15, optional, true],
  'gpt-5.4-pro': [1050000, 128000, 30, undefined, 180, ['medium', 'high', 'xhigh']],
  'gpt-5.4-mini': [400000, 128000, 0.75, 0.075, 4.5, optional, true],
  'gpt-5.4-nano': [400000, 128000, 0.2, 0.02, 1.25, optional, true],
  'gpt-5.3-codex': [400000, 128000, 1.75, 0.175, 14, extended, true],
  'gpt-5.2': [400000, 128000, 1.75, 0.175, 14, optional, true],
  'gpt-5.2-codex': [400000, 128000, 1.75, 0.175, 14, extended, true],
  'gpt-5.2-pro': [400000, 128000, 21, undefined, 168, ['medium', 'high', 'xhigh']],
  'gpt-5.1': [400000, 128000, 1.25, 0.125, 10, ['none', ...standard], true],
  'gpt-5.1-codex': [400000, 128000, 1.25, 0.125, 10, standard, true],
  'gpt-5.1-codex-max': [400000, 128000, 1.25, 0.125, 10, extended, true],
  'gpt-5.1-codex-mini': [400000, 128000, 0.25, 0.025, 2, standard, true],
  'gpt-5': [400000, 128000, 1.25, 0.125, 10, ['minimal', ...standard], true],
  'gpt-5-codex': [400000, 128000, 1.25, 0.125, 10, standard, true],
  'gpt-5-mini': [400000, 128000, 0.25, 0.025, 2, ['minimal', ...standard], true],
  'gpt-5-nano': [400000, 128000, 0.05, 0.005, 0.4, ['minimal', ...standard], true],
  'gpt-5-pro': [400000, 272000, 15, undefined, 120, ['high']],
  'gpt-4.1': [1047576, 32768, 2, 0.5, 8, false, true],
  'gpt-4.1-mini': [1047576, 32768, 0.4, 0.1, 1.6, false, true],
  'gpt-4.1-nano': [1047576, 32768, 0.1, 0.025, 0.4, false, true],
  'gpt-4o': [128000, 16384, 2.5, 1.25, 10, false, true],
  'gpt-4o-mini': [128000, 16384, 0.15, 0.075, 0.6, false, true],
  o3: [200000, 100000, 2, 0.5, 8, standard, true],
  'o3-mini': [200000, 100000, 1.1, 0.55, 4.4, standard, true, false],
  'o3-pro': [200000, 100000, 20, undefined, 80, standard],
  'o4-mini': [200000, 100000, 1.1, 0.275, 4.4, standard, true],
  'claude-opus-4': [200000, 32000, 15, 1.5, 75, true, true],
  'claude-opus-4-1': [200000, 32000, 15, 1.5, 75, true, true],
  'claude-opus-4-5': [200000, 64000, 5, 0.5, 25, standard, true],
  'claude-opus-4-6': [1000000, 128000, 5, 0.5, 25, [...standard, 'max'], true],
  'claude-opus-4-7': [1000000, 128000, 5, 0.5, 25, [...extended, 'max'], true],
  'claude-opus-4-8': [1000000, 128000, 5, 0.5, 25, [...extended, 'max'], true],
  'claude-sonnet-4': [200000, 64000, 3, 0.3, 15, true, true],
  'claude-sonnet-4-5': [200000, 64000, 3, 0.3, 15, true, true],
  'claude-sonnet-4-6': [1000000, 128000, 3, 0.3, 15, [...standard, 'max'], true],
  'claude-haiku-4-5': [200000, 64000, 1, 0.1, 5, true, true],
  'gemini-2.5-pro': [1048576, 65536, 1.25, 0.125, 10, true, true],
  'gemini-2.5-flash': [1048576, 65536, 0.3, 0.03, 2.5, true, true],
  'gemini-2.5-flash-lite': [1048576, 65536, 0.1, 0.01, 0.4, true, true],
  'gemini-3-pro-preview': [1048576, 65536, 2, 0.2, 12, ['low', 'high'], true],
  'gemini-3-flash-preview': [1048576, 65536, 0.5, 0.05, 3, ['minimal', ...standard], true],
  'gemini-3.1-pro-preview': [1048576, 65536, 2, 0.2, 12, standard, true],
  'gemini-3.1-flash-lite': [1048576, 65536, 0.25, 0.025, 1.5, ['minimal', ...standard], true],
  'gemini-3.5-flash': [1048576, 65536, 1.5, 0.15, 9, ['minimal', ...standard], true],
  'gemini-3.5-flash-lite': [1048576, 65536, 0.3, 0.03, 2.5, ['minimal', ...standard], true],
  'gemini-3.6-flash': [1048576, 65536, 0.75, 0.075, 3.75, true, true],
  'gemini-3.7-flash': [1048576, 65536, 0.75, 0.075, 3.75, true, true],
  'gemini-3.8-flash': [1048576, 65536, 0.75, 0.075, 3.75, true, true],
  'gemini-4-argon': [1048576, 32768, 2, 0.1, 10, true, true],
  'gemini-4-carbon': [1048576, 32768, 2, 0.1, 10, true, true],
  'gemini-4-hydrogen': [1048576, 65536, 1.5, 0.075, 7.5, true, true],
  'gemini-4-neon': [1048576, 65536, 3, 0.15, 15, true, true],
  // Retain the published rates for the legacy DeepSeek model IDs.
  'deepseek-chat': [128000, 8192, 0.27, 0.07, 1.1, false, false, false],
  'deepseek-reasoner': [128000, 65536, 0.55, 0.14, 2.19, true, false, false],
};

const catalog = new Map<string, ModelMetadata>(
  Object.entries(rows).map(([id, row]) => {
    const [
      contextWindow,
      maxOutputTokens,
      input,
      cached,
      output,
      reasoning,
      parallelToolCalls = false,
      images = true,
    ] = row;
    return [
      id,
      {
        contextWindow,
        maxOutputTokens,
        reasoningModel: reasoning !== false,
        reasoningEfforts: typeof reasoning === 'boolean' ? [] : reasoning,
        tools: true,
        parallelToolCalls,
        streaming: true,
        images,
        pricing: {
          inputPerMillion: input,
          ...(cached === undefined ? {} : { cachedInputPerMillion: cached }),
          outputPerMillion: output,
        },
      },
    ];
  }),
);

export function lookupModelMetadata(modelId: string): ModelMetadata | undefined {
  const id = modelId.trim().toLowerCase().split('/').at(-1) ?? '';
  const unversioned = id.replace(/(?:-\d{4}-\d{2}-\d{2}|-\d{8}|-latest)$/, '');
  const canonical = unversioned
    .replace(/^(claude-(?:opus|sonnet|haiku)-4)\.(\d+)$/, '$1-$2')
    .replace(/^(gemini-3\.1-pro-preview)-customtools$/, '$1');
  return catalog.get(id) ?? catalog.get(canonical);
}

export const providerProtocolInputs = [...providerProtocols, 'anthropic-messages', 'google-gemini'] as const;

export function normalizeProviderProtocol(value: string): ProviderProtocol | undefined {
  if (value === 'anthropic-messages') return 'anthropic';
  if (value === 'google-gemini') return 'gemini';
  return providerProtocols.find((protocol) => protocol === value);
}

export function geminiModelPath(modelId: string): string | undefined {
  const segments = modelId.split('/');
  if (segments.some((part) => !/^[a-z\d_.-]+$/i.test(part) || /^\.{1,2}$/.test(part))) return undefined;
  return segments.length === 1 ? 'models/' + modelId : modelId;
}

export const providerIdPattern = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/;

export function providerCredentialKey(id: string): string {
  return `SATURN_PROVIDER_${id.toUpperCase().replaceAll('-', '_')}_API_KEY`;
}

export const NO_PROVIDER_CREDENTIAL = 'none';

export function isLoopbackProviderEndpoint(baseURL: string): boolean {
  const normalized = normalizeProviderBaseUrl(baseURL);
  if (!normalized) return false;
  const { hostname } = new URL(normalized);
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

export interface ProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly defaultBaseUrl?: string;
  readonly defaultProtocol: ProviderProtocol;
  readonly defaultEnvKey: string;
  readonly standardEnvKey?: string;
  readonly subscriptionGateway?: boolean;
  readonly openCodeModelsUrl?: string;
  readonly glmPlan?: 'coding' | 'standard';
}

export const openCodeClientHeaders = { 'x-opencode-client': 'saturn' } as const;

export function isOpenCodeGoEndpoint(url: URL): boolean {
  return url.origin === 'https://opencode.ai' && /^\/(?:inference|zen)\/go(?:\/|$)/.test(url.pathname);
}

export const providerPresets: readonly ProviderPreset[] = (
  [
    {
      id: 'openai',
      label: 'OpenAI',
      defaultBaseUrl: 'https://api.openai.com/v1',
      defaultProtocol: 'openai-responses',
      standardEnvKey: 'OPENAI_API_KEY',
    },
    {
      id: 'anthropic',
      label: 'Anthropic',
      defaultBaseUrl: 'https://api.anthropic.com/v1',
      defaultProtocol: 'anthropic',
      standardEnvKey: 'ANTHROPIC_API_KEY',
    },
    {
      id: 'google',
      label: 'Google Gemini',
      defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      defaultProtocol: 'gemini',
      standardEnvKey: 'GEMINI_API_KEY',
    },
    {
      id: 'deepseek',
      label: 'DeepSeek',
      defaultBaseUrl: 'https://api.deepseek.com/v1',
      defaultProtocol: 'openai-chat',
      standardEnvKey: 'DEEPSEEK_API_KEY',
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      defaultBaseUrl: 'https://openrouter.ai/api/v1',
      defaultProtocol: 'openai-responses',
      standardEnvKey: 'OPENROUTER_API_KEY',
    },
    {
      id: 'opencode-go',
      label: 'OpenCode Go Subscription',
      defaultBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
      defaultProtocol: 'openai-chat',
      defaultEnvKey: 'OPENCODE_API_KEY',
      openCodeModelsUrl: 'https://opencode.ai/zen/go/v1/models',
    },
    {
      id: 'opencode-zen',
      label: 'OpenCode Zen',
      defaultBaseUrl: 'https://opencode.ai/inference/openai/v1',
      defaultProtocol: 'openai-chat',
      defaultEnvKey: 'OPENCODE_API_KEY',
      openCodeModelsUrl: 'https://opencode.ai/zen/v1/models',
    },
    {
      id: 'openkodo',
      label: 'OpenKodo Subscription',
      defaultBaseUrl: 'https://api.openkodo.ai/v1',
      defaultProtocol: 'openai-chat',
      standardEnvKey: 'OPENKODO_API_KEY',
      subscriptionGateway: true,
    },
    {
      id: 'command-code',
      label: 'Command Code Subscription',
      defaultBaseUrl: 'https://api.commandcode.ai/provider/v1',
      defaultProtocol: 'openai-chat',
      standardEnvKey: 'CMD_API_KEY',
      defaultEnvKey: 'COMMAND_CODE_API_KEY',
      subscriptionGateway: true,
    },
    {
      id: 'opendesign',
      label: 'OpenDesign Subscription',
      defaultBaseUrl: 'https://amr-link.open-design.ai/v1',
      defaultProtocol: 'openai-chat',
      standardEnvKey: 'OPENDESIGN_API_KEY',
      defaultEnvKey: 'COROUTER_API_KEY',
      subscriptionGateway: true,
    },
    {
      id: 'zhipu-coding',
      label: '智谱 GLM Coding Plan · 国内订阅',
      defaultBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      defaultProtocol: 'openai-chat',
      standardEnvKey: 'ZHIPU_CODING_API_KEY',
      glmPlan: 'coding',
    },
    {
      id: 'zhipu',
      label: '智谱 GLM · 国内按量',
      defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      defaultProtocol: 'openai-chat',
      standardEnvKey: 'ZHIPUAI_API_KEY',
      glmPlan: 'standard',
    },
    {
      id: 'zai-coding',
      label: 'Z.AI GLM Coding Plan · 海外订阅',
      defaultBaseUrl: 'https://api.z.ai/api/coding/paas/v4',
      defaultProtocol: 'openai-chat',
      standardEnvKey: 'ZAI_CODING_API_KEY',
      glmPlan: 'coding',
    },
    {
      id: 'zai',
      label: 'Z.AI GLM · 海外按量',
      defaultBaseUrl: 'https://api.z.ai/api/paas/v4',
      defaultProtocol: 'openai-chat',
      standardEnvKey: 'ZAI_API_KEY',
      glmPlan: 'standard',
    },
    { id: 'custom', label: 'Custom', defaultProtocol: 'openai-chat' },
  ] satisfies (Omit<ProviderPreset, 'defaultEnvKey'> & Partial<Pick<ProviderPreset, 'defaultEnvKey'>>)[]
).map((preset) => ({
  ...preset,
  defaultEnvKey: 'defaultEnvKey' in preset ? preset.defaultEnvKey : providerCredentialKey(preset.id),
}));

export function subscriptionGateway(baseUrl: string): ProviderPreset | undefined {
  const endpoint = normalizeProviderBaseUrl(baseUrl);
  return providerPresets.find((preset) => preset.subscriptionGateway && preset.defaultBaseUrl === endpoint);
}

export function providerPresetCredentialKeys(preset: ProviderPreset): readonly string[] {
  return [
    ...new Set([
      providerCredentialKey(preset.id),
      preset.defaultEnvKey,
      ...(preset.standardEnvKey ? [preset.standardEnvKey] : []),
    ]),
  ];
}

export function normalizeProviderBaseUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /\/responses(?:\/|$)/i.test(decodeURIComponent(url.pathname))
    )
      return undefined;
    return url.href.replace(/\/$/, '');
  } catch {
    return undefined;
  }
}
