import {
  isLoopbackProviderEndpoint,
  lookupModelMetadata,
  normalizeProviderBaseUrl,
  openCodeClientHeaders,
  providerPresets,
  subscriptionGateway,
  type ModelPricing,
  type ProviderProtocol,
} from '@saturn-universe/protocol';
import { saturnUserAgent } from './version.js';

export interface DiscoveredModel {
  readonly id: string;
  readonly protocol?: ProviderProtocol;
  readonly baseUrl?: string;
  readonly promptCacheAuto?: {
    readonly baseUrl: string;
    readonly protocol: 'anthropic' | 'openai-chat';
    readonly mode: 'off' | 'anthropic-messages';
  };
  readonly tools?: boolean;
  readonly structuredOutput?: boolean;
  readonly images?: boolean;
  readonly parallelToolCalls?: boolean;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly reasoningSource?: 'models.dev' | 'builtin';
  readonly imagesSource?: 'models.dev' | 'builtin';
  readonly contextSource?: 'models.dev' | 'gateway' | 'codex-catalog' | 'builtin';
  readonly maxOutputTokens?: number;
  readonly outputLimitSource?: 'models.dev' | 'gateway' | 'codex-catalog' | 'builtin';
  readonly reasoningModel?: boolean;
  readonly reasoningEfforts?: readonly string[];
  readonly defaultReasoningEffort?: string;
  readonly pricing?: ModelPricing;
  readonly priceSource?: 'gateway' | 'models.dev' | 'models.dev-estimate' | 'opencode';
  readonly referencePricing?: { readonly pricing: ModelPricing; readonly source: string };
  readonly textOutput?: boolean;
}

export interface ProviderDiscovery {
  readonly protocol: ProviderProtocol;
  readonly confidence: 'detected' | 'inferred' | 'unknown';
  readonly models: readonly DiscoveredModel[];
  readonly warning?: string;
  readonly authFailed?: boolean;
}

type ModelListProtocol = 'openai' | 'anthropic' | 'gemini';

function modelListProtocol(protocol: ProviderProtocol): ModelListProtocol {
  return protocol === 'openai-responses' || protocol === 'openai-chat' ? 'openai' : protocol;
}

// The regional Coding Plan and pay-as-you-go endpoints have different keys
// and entitlements. Never try a second route when the catalog is unavailable.
export function glmPlan(baseUrl: string) {
  const endpoint = normalizeProviderBaseUrl(baseUrl);
  return providerPresets.find((preset) => preset.glmPlan && preset.defaultBaseUrl === endpoint)?.glmPlan;
}

// https://docs.bigmodel.cn/cn/coding-plan/latest-model
// https://docs.z.ai/guides/llm/glm-5.4
export function glmModels(plan: 'coding' | 'standard') {
  const ids = ['glm-5.4', 'glm-5.3-flash', 'glm-5.3'];
  if (plan === 'standard') ids.push('glm-5.3-flashx');
  return ids.map(
    (id) =>
      ({
        id,
        contextWindow: plan === 'coding' ? 512000 : 1000000,
        contextSource: 'builtin',
        maxOutputTokens: 131072,
        outputLimitSource: 'builtin',
        images: id !== 'glm-5.3',
        imagesSource: 'builtin',
        reasoningModel: true,
        reasoningSource: 'builtin',
        reasoningEfforts: ['low', 'high', 'max'],
        defaultReasoningEffort: 'max',
        tools: true,
      }) satisfies DiscoveredModel,
  );
}

export function withGlmDefaults(
  model: DiscoveredModel,
  defaults: ReturnType<typeof glmModels>,
): DiscoveredModel {
  const builtin = defaults.find(({ id }) => id === model.id.toLowerCase());
  if (!builtin) return model;
  const {
    images,
    imagesSource,
    reasoningModel,
    reasoningEfforts,
    reasoningSource,
    defaultReasoningEffort,
    ...limits
  } = builtin;
  return {
    ...limits,
    ...(model.images === undefined ? { images, imagesSource } : {}),
    ...(model.reasoningModel === undefined && !model.reasoningEfforts
      ? { reasoningModel, reasoningEfforts, reasoningSource, defaultReasoningEffort }
      : {}),
    ...model,
  };
}

export function inferProviderProtocol(baseUrl: string): ProviderProtocol {
  const url = new URL(baseUrl);
  if (url.hostname === 'generativelanguage.googleapis.com' || /\/v1beta(?:\/|$)/.test(url.pathname))
    return 'gemini';
  if (url.hostname === 'api.anthropic.com') return 'anthropic';
  if (glmPlan(baseUrl)) return 'openai-chat';
  if (url.hostname === 'api.deepseek.com') return 'openai-chat';
  return 'openai-responses';
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function discoveredPromptCache(
  id: string,
  baseUrl: string,
  protocol: ProviderProtocol | undefined,
  row: Record<string, unknown>,
): DiscoveredModel['promptCacheAuto'] {
  if ((protocol !== 'anthropic' && protocol !== 'openai-chat') || (row.id !== undefined && row.id !== id))
    return undefined;
  const route = protocol === 'anthropic' ? 'messages' : 'chat-completions';
  const api = record(record(row.api)?.[route]);
  const endpoint = normalizeProviderBaseUrl(baseUrl);
  if (
    endpoint === undefined ||
    typeof api?.base_url !== 'string' ||
    normalizeProviderBaseUrl(api.base_url) !== endpoint
  )
    return undefined;
  const cache = record(row.capabilities)?.cache;
  if (cache === false) return { baseUrl: endpoint, protocol, mode: 'off' };
  // Implicit caching does not establish support for an additional Chat Completions wire field.
  if (protocol !== 'anthropic') return undefined;
  const implicit = record(cache)?.implicit;
  const explicit = record(cache)?.explicit;
  const targets = record(explicit)?.targets;
  if (Array.isArray(targets) && targets.includes('messages'))
    return { baseUrl: endpoint, protocol, mode: 'anthropic-messages' };
  if (explicit === undefined && (implicit === true || record(implicit)))
    return { baseUrl: endpoint, protocol, mode: 'off' };
}

export function textOutputFromModalities(value: unknown): boolean | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.includes('text')) return true;
  if (value.length && value.every((item) => ['image', 'video', 'audio', 'embedding', '3d'].includes(item)))
    return false;
  return undefined;
}

export function imageInputFromModalities(value: unknown): boolean | undefined {
  if (!Array.isArray(value) || !value.length || !value.every((type) => typeof type === 'string'))
    return undefined;
  return value.some((type: string) => type === 'image' || type.startsWith('image/'));
}

function declaredBoolean(...values: unknown[]): boolean | undefined {
  return values.find((value): value is boolean => typeof value === 'boolean');
}

export function supportsTextModel(model: DiscoveredModel): boolean {
  if (model.textOutput !== undefined) return model.textOutput;
  const id = model.id.toLowerCase().split('/').at(-1) ?? '';
  return (
    !/^(?:doubao-(?:seedream|seedance|seed3d|embedding)|gpt-image|dall-e|imagen|veo|hitem3d|hyper3d|whisper|tts|(?:text-)?embedding)(?:[-.:]|$)/.test(
      id,
    ) && !/^(?:gemini-[\w.-]+-image|gemini-[\w.-]+-tts)(?:[-.:]|$)/.test(id)
  );
}

function tokenLimit(...values: unknown[]): number | undefined {
  return values.find(
    (value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
  );
}

function safeModelId(id: string, apiKey: string): boolean {
  return (
    Boolean(id) &&
    id.length <= 200 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(id) &&
    (!apiKey || !id.includes(apiKey))
  );
}

function safeDisplayName(value: unknown, apiKey: string): string | undefined {
  return typeof value === 'string' && (!apiKey || !value.includes(apiKey))
    ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 200) || undefined
    : undefined;
}

export function subscriptionProtocol(id: string, endpoints?: unknown): ProviderProtocol | undefined {
  const family = id.split('/').at(-1) ?? '';
  const routes = Array.isArray(endpoints)
    ? endpoints.map((path: unknown) => (typeof path === 'string' ? path.replace(/^\/v1\//, '/') : ''))
    : undefined;
  if (/^claude-/i.test(family) && (!routes || routes.includes('/messages'))) return 'anthropic';
  if (/^(?:gpt-|o[134](?:-|$))/i.test(family) && (!routes || routes.includes('/responses')))
    return 'openai-responses';
  if (!routes || routes.includes('/chat/completions')) return 'openai-chat';
  if (routes.includes('/messages')) return 'anthropic';
  if (routes.includes('/responses')) return 'openai-responses';
}

function modelList(
  value: unknown,
  protocol: ModelListProtocol,
  apiKey: string,
  gateway?: string,
): DiscoveredModel[] | undefined {
  const body = record(value);
  const items =
    protocol === 'gemini'
      ? body?.models
      : protocol === 'anthropic'
        ? body?.data
        : (body?.data ?? body?.models);
  if (!Array.isArray(items)) return undefined;
  const models = new Map<string, DiscoveredModel>();
  for (const item of items) {
    const row = record(item);
    if (!row) continue;
    const gemini = protocol === 'gemini';
    const rawId = gemini ? row.name : row.id;
    if (typeof rawId !== 'string') continue;
    if (
      gemini &&
      !(
        Array.isArray(row.supportedGenerationMethods) &&
        row.supportedGenerationMethods.includes('generateContent')
      )
    )
      continue;
    const id = (gemini ? rawId.replace(/^models\//, '') : rawId).trim();
    if (!safeModelId(id, apiKey) || models.has(id)) continue;
    // OpenKodo also lists video generators with text->text architecture.
    if (gateway === 'openkodo' && /^(?:happyhorse|kling|viduq|wan[0-9])/i.test(id)) continue;
    const route = gateway ? subscriptionProtocol(id, row.supported_endpoints) : undefined;
    if (gateway && !route) continue;
    const metadata = lookupModelMetadata(id);
    const topProvider = record(row.top_provider);
    const gatewayContext = tokenLimit(
      row.context_length,
      row.context_window,
      row.max_input_tokens,
      row.inputTokenLimit,
      topProvider?.context_length,
    );
    const gatewayOutput = tokenLimit(
      row.max_output_tokens,
      row.max_tokens,
      row.outputTokenLimit,
      row.max_completion_tokens,
      topProvider?.max_completion_tokens,
    );
    const contextWindow = gatewayContext ?? metadata?.contextWindow;
    const maxOutputTokens = gatewayOutput ?? metadata?.maxOutputTokens;
    const architecture = record(row.architecture);
    const modalities = record(row.modalities);
    const capabilities = record(row.capabilities);
    const reasoning = record(capabilities?.reasoning);
    const reasoningModel = declaredBoolean(
      row.reasoning_model,
      row.reasoning,
      reasoning?.supported,
      capabilities?.reasoning,
    );
    const efforts = row.reasoning_efforts ?? reasoning?.effort;
    const reasoningEfforts = Array.isArray(efforts)
      ? [
          ...new Set(
            efforts.filter((v): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,60}$/.test(v)),
          ),
        ]
      : [];
    const images = declaredBoolean(
      record(capabilities?.image_input)?.supported,
      capabilities?.images,
      imageInputFromModalities(row.input_modalities ?? architecture?.input_modalities ?? modalities?.input),
    );
    const parallelToolCalls = declaredBoolean(
      row.supports_parallel_tool_calls,
      capabilities?.parallel_tool_calls,
    );
    const textOutput = textOutputFromModalities(
      row.output_modalities ?? architecture?.output_modalities ?? modalities?.output,
    );
    const pricing = gatewayPricing(row.pricing);
    const displayName = safeDisplayName(row.display_name ?? row.displayName ?? row.name, apiKey);
    models.set(id, {
      id,
      ...(route ? { protocol: route } : {}),
      ...(displayName ? { displayName } : {}),
      ...(textOutput === undefined ? {} : { textOutput }),
      ...(images === undefined ? {} : { images }),
      ...(parallelToolCalls === undefined ? {} : { parallelToolCalls }),
      ...(contextWindow === undefined
        ? {}
        : { contextWindow, contextSource: gatewayContext === undefined ? 'builtin' : 'gateway' }),
      ...(maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens, outputLimitSource: gatewayOutput === undefined ? 'builtin' : 'gateway' }),
      ...(metadata ? { pricing: metadata.pricing } : {}),
      ...(reasoningModel !== undefined
        ? { reasoningModel }
        : reasoningEfforts.length
          ? { reasoningModel: true }
          : {}),
      ...(reasoningModel === false
        ? {}
        : reasoningEfforts.length
          ? { reasoningEfforts }
          : metadata
            ? { reasoningEfforts: metadata.reasoningEfforts }
            : {}),
      ...(pricing ? { pricing, priceSource: 'gateway' } : {}),
    });
  }
  // An array with entries in a different protocol's shape is not evidence.
  if (items.length && protocol === 'openai' && !items.some((item) => typeof record(item)?.id === 'string'))
    return undefined;
  return [...models.values()];
}

// Codex gateways can serve a different representation for the very same authenticated route.
const codexCatalogQuery = '/models?client_version=0.162.1';

function codexModels(value: unknown, apiKey: string): DiscoveredModel[] | undefined {
  const rows = record(value)?.models;
  if (!Array.isArray(rows)) return undefined;
  const models = new Map<string, DiscoveredModel>();
  const seen = new Set<string>();
  for (const item of rows) {
    const row = record(item);
    const id = row?.slug;
    if (!row || typeof id !== 'string' || id.trim() !== id || !safeModelId(id, apiKey)) continue;
    if (seen.has(id)) {
      models.delete(id);
      continue;
    }
    seen.add(id);
    if (row.supported_in_api === false || row.visibility === 'hide') continue;
    const contextWindow = tokenLimit(row.context_window, row.max_context_window);
    const maxOutputTokens = tokenLimit(row.max_output_tokens, row.max_completion_tokens);
    const images = imageInputFromModalities(row.input_modalities);
    const displayName = safeDisplayName(row.display_name, apiKey);
    const parallelToolCalls = declaredBoolean(row.supports_parallel_tool_calls);
    const reasoningEfforts = Array.isArray(row.supported_reasoning_levels)
      ? [
          ...new Set(
            row.supported_reasoning_levels.flatMap((level) => {
              const effort = record(level)?.effort;
              return typeof effort === 'string' &&
                /^[a-z][a-z0-9_-]{0,39}$/.test(effort) &&
                (!apiKey || !effort.includes(apiKey))
                ? [effort]
                : [];
            }),
          ),
        ]
      : undefined;
    const defaultReasoningEffort =
      typeof row.default_reasoning_level === 'string' &&
      reasoningEfforts?.includes(row.default_reasoning_level)
        ? row.default_reasoning_level
        : undefined;
    const pricing = gatewayPricing(row.pricing);
    models.set(id, {
      id,
      ...(displayName ? { displayName } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow, contextSource: 'codex-catalog' }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens, outputLimitSource: 'codex-catalog' }),
      ...(images === undefined ? {} : { images }),
      ...(parallelToolCalls === undefined ? {} : { parallelToolCalls }),
      ...(reasoningEfforts?.length ? { reasoningModel: true, reasoningEfforts } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(pricing ? { pricing, priceSource: 'gateway' } : {}),
    });
  }
  return seen.size ? [...models.values()] : undefined;
}

function supplementModels(models: readonly DiscoveredModel[], catalog: readonly DiscoveredModel[]) {
  const byId = new Map(catalog.map((model) => [model.id, model]));
  return models.map((model) => {
    const extra = byId.get(model.id);
    if (!extra) return model;
    return {
      ...extra,
      ...model,
      ...(model.contextSource !== 'gateway' && extra.contextWindow !== undefined
        ? { contextWindow: extra.contextWindow, contextSource: extra.contextSource }
        : {}),
      ...(model.outputLimitSource !== 'gateway' && extra.maxOutputTokens !== undefined
        ? { maxOutputTokens: extra.maxOutputTokens, outputLimitSource: extra.outputLimitSource }
        : {}),
      ...(model.priceSource !== 'gateway' && extra.pricing
        ? { pricing: extra.pricing, priceSource: extra.priceSource }
        : {}),
      ...(model.reasoningModel === undefined && extra.reasoningEfforts?.length
        ? { reasoningEfforts: extra.reasoningEfforts }
        : {}),
    };
  });
}

function gatewayPricing(value: unknown): ModelPricing | undefined {
  const pricing = record(value);
  if (!pricing) return undefined;
  if (
    pricing.currency !== undefined &&
    (typeof pricing.currency !== 'string' || pricing.currency.toUpperCase() !== 'USD')
  )
    return undefined;
  // OpenRouter-style model lists report USD per token, unless explicit per-million fields are present.
  const amount = (perMillion: unknown, perToken: unknown) => {
    const numeric = (part: unknown) =>
      typeof part === 'number' || (typeof part === 'string' && /^\d+(?:\.\d+)?(?:e[-+]?\d+)?$/i.test(part))
        ? Number(part)
        : NaN;
    const rate = perMillion === undefined ? numeric(perToken) * 1_000_000 : numeric(perMillion);
    return Number.isFinite(rate) && rate >= 0 ? rate : undefined;
  };
  const inputPerMillion = amount(pricing.input_per_million, pricing.prompt);
  const outputPerMillion = amount(pricing.output_per_million, pricing.completion);
  if (inputPerMillion === undefined || outputPerMillion === undefined) return undefined;
  const cachedInputPerMillion = amount(pricing.cached_input_per_million, pricing.input_cache_read);
  return {
    inputPerMillion,
    outputPerMillion,
    ...(cachedInputPerMillion === undefined ? {} : { cachedInputPerMillion }),
  };
}

const openCodeProtocols = {
  'chat-completions': 'openai-chat',
  responses: 'openai-responses',
  messages: 'anthropic',
  'generate-content': 'gemini',
} as const;

function openCodePricing(value: unknown): ModelPricing | undefined {
  const text = record(record(value)?.text);
  const input = record(text?.input);
  const inputPerMillion = input?.price;
  const outputPerMillion = record(text?.output)?.price;
  const cachedInputPerMillion = record(input?.cache)?.read;
  const rate = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (!rate(inputPerMillion) || !rate(outputPerMillion)) return undefined;
  return {
    inputPerMillion,
    outputPerMillion,
    ...(rate(cachedInputPerMillion) ? { cachedInputPerMillion } : {}),
  };
}

function openCodeModels(value: unknown, catalogUrl: string, apiKey: string): DiscoveredModel[] | undefined {
  const rows = record(value)?.data;
  if (!Array.isArray(rows)) return undefined;
  const origin = new URL(catalogUrl).origin;
  const models = new Map<string, DiscoveredModel>();
  for (const item of rows) {
    const row = record(item);
    if (!row || typeof row.id !== 'string') continue;
    const id = row.id.trim();
    if (!safeModelId(id, apiKey) || models.has(id)) continue;
    const api = record(row.api);
    if (!api) continue;
    const routes = Object.entries(openCodeProtocols).flatMap(([name, protocol]) => {
      const rawUrl = record(api[name])?.base_url;
      const baseUrl = typeof rawUrl === 'string' ? normalizeProviderBaseUrl(rawUrl) : undefined;
      if (!baseUrl || new URL(baseUrl).origin !== origin || decodeURI(baseUrl).includes(apiKey)) return [];
      return [{ name, protocol, baseUrl }];
    });
    const route = routes.find(({ name }) => name === row.recommended_api) ?? routes[0];
    if (!route) continue;
    const capabilities = record(row.capabilities);
    const limit = record(row.limit);
    const reasoning = record(capabilities?.reasoning);
    const effort = reasoning?.effort;
    const reasoningEfforts = Array.isArray(effort)
      ? [
          ...new Set(
            effort.filter(
              (value): value is string =>
                typeof value === 'string' && value.trim() === value && safeModelId(value, apiKey),
            ),
          ),
        ]
      : [];
    const tools = record(capabilities?.tools)?.supported;
    const reasoningModel = reasoning?.supported;
    const structuredOutput = capabilities?.structured_output;
    const images = imageInputFromModalities(record(row.modalities)?.input);
    const contextWindow = tokenLimit(limit?.context);
    const maxOutputTokens = tokenLimit(limit?.output);
    const pricing = openCodePricing(row.cost);
    const promptCacheAuto = discoveredPromptCache(id, route.baseUrl, route.protocol, row);
    const displayName = safeDisplayName(row.name, apiKey);
    models.set(id, {
      id,
      protocol: route.protocol,
      baseUrl: route.baseUrl,
      ...(promptCacheAuto ? { promptCacheAuto } : {}),
      textOutput: true,
      ...(displayName ? { displayName } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow, contextSource: 'gateway' }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens, outputLimitSource: 'gateway' }),
      ...(typeof tools === 'boolean' ? { tools } : {}),
      ...(typeof reasoningModel === 'boolean' ? { reasoningModel, reasoningEfforts } : {}),
      ...(typeof structuredOutput === 'boolean' ? { structuredOutput } : {}),
      ...(images === undefined ? {} : { images }),
      ...(pricing ? { pricing, priceSource: 'opencode' } : {}),
    });
  }
  return [...models.values()];
}

export async function probeProviderEndpoint(
  baseUrl: string,
  apiKey: string,
  options: {
    readonly preferredProtocol?: ProviderProtocol;
    readonly fetch?: typeof fetch;
    readonly signal?: AbortSignal;
  } = {},
): Promise<ProviderDiscovery> {
  const endpoint = normalizeProviderBaseUrl(baseUrl);
  const preset = providerPresets.find(
    (preset) => preset.openCodeModelsUrl && preset.defaultBaseUrl === endpoint,
  );
  const gateway = endpoint ? subscriptionGateway(endpoint) : undefined;
  const fallback =
    options.preferredProtocol ??
    gateway?.defaultProtocol ??
    preset?.defaultProtocol ??
    (endpoint ? inferProviderProtocol(endpoint) : 'openai-responses');
  const unavailable: ProviderDiscovery = {
    protocol: fallback,
    confidence: 'unknown',
    models: [],
    warning: 'Could not discover models. Confirm the protocol and enter model IDs manually.',
  };
  if (!endpoint || (!apiKey.trim() && !isLoopbackProviderEndpoint(endpoint))) return unavailable;
  const request = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(8000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  if (preset?.openCodeModelsUrl) {
    try {
      const response = await request(preset?.openCodeModelsUrl, {
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'User-Agent': saturnUserAgent,
          ...openCodeClientHeaders,
        },
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        const authFailed = response.status === 401 || response.status === 403;
        await response.body?.cancel();
        return authFailed ? { ...unavailable, authFailed: true } : unavailable;
      }
      const models = openCodeModels(await response.json(), preset?.openCodeModelsUrl, apiKey);
      return models ? { protocol: fallback, confidence: 'detected', models } : unavailable;
    } catch {
      return unavailable;
    }
  }
  const headersFor = {
    openai: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    anthropic: { ...(apiKey ? { 'x-api-key': apiKey } : {}), 'anthropic-version': '2023-06-01' },
    gemini: apiKey ? { 'x-goog-api-key': apiKey } : {},
  };
  const formats = new Set<ModelListProtocol>([modelListProtocol(fallback), 'openai', 'anthropic', 'gemini']);
  let sawAuthError = false;
  let lastReadAuthError = false;
  const readList = async (suffix: string, format: ModelListProtocol): Promise<unknown> => {
    lastReadAuthError = false;
    try {
      const response = await request(endpoint + suffix, {
        headers: { ...headersFor[format], 'User-Agent': saturnUserAgent },
        signal,
        redirect: 'error',
      });
      if (response.ok) return await response.json();
      if (response.status === 401 || response.status === 403) lastReadAuthError = sawAuthError = true;
      await response.body?.cancel();
    } catch {
      // Some providers lack a catalog. A failed supplement need not block a successful list.
    }
  };
  const plan = glmPlan(endpoint);
  if (plan) {
    const data = await readList('/models', 'openai');
    if (sawAuthError) return { ...unavailable, authFailed: true };
    if (options.signal?.aborted) return unavailable;
    const defaults = glmModels(plan);
    const models = modelList(data, 'openai', apiKey)?.filter(
      (model) => /^glm-/i.test(model.id) && supportsTextModel(model),
    );
    if (!models?.length)
      return {
        protocol: fallback,
        confidence: 'inferred',
        models: defaults,
        warning: '使用内置 GLM 模型列表，请以账户实际权限为准。',
      };
    return {
      protocol: fallback,
      confidence: 'detected',
      models: models.map((model) => withGlmDefaults(model, defaults)),
    };
  }
  if (gateway) {
    const data = await readList('/models', 'openai');
    const models = modelList(data, 'openai', apiKey, gateway.id);
    if (models) return { protocol: fallback, confidence: 'detected', models };
    return sawAuthError ? { ...unavailable, authFailed: true } : unavailable;
  }
  for (const format of formats) {
    if (signal.aborted) break;
    const suffix = format === 'gemini' ? '/models?pageSize=1000' : '/models';
    const data = await readList(suffix, format);
    let models = modelList(data, format, apiKey);
    if (format !== 'openai') {
      if (models) return { protocol: format, confidence: 'detected', models };
      continue;
    }
    const catalog = codexModels(data, apiKey);
    if (!models) models = catalog;
    if (
      !catalog &&
      !lastReadAuthError &&
      !signal.aborted &&
      (!models ||
        models.some(
          (model) =>
            supportsTextModel(model) &&
            (model.contextSource !== 'gateway' ||
              model.outputLimitSource !== 'gateway' ||
              model.images === undefined),
        ))
    ) {
      const supplement = codexModels(await readList(codexCatalogQuery, format), apiKey);
      if (supplement) models = models ? supplementModels(models, supplement) : supplement;
    }
    if (!models) continue;
    const openaiFallback = fallback === 'openai-chat' ? fallback : 'openai-responses';
    return { protocol: openaiFallback, confidence: 'inferred', models };
  }
  return sawAuthError ? { ...unavailable, authFailed: true } : unavailable;
}
