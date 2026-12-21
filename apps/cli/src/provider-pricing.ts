import {
  normalizeProviderBaseUrl,
  saturnHomeDir,
  lookupModelMetadata,
  providerPresets,
  type ModelPricing,
  type ProviderProtocol,
} from '@saturn-universe/protocol';
import {
  discoveredPromptCache,
  imageInputFromModalities,
  textOutputFromModalities,
  type DiscoveredModel,
} from './provider-discovery.js';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteText } from './config-file.js';
import { saturnUserAgent } from './version.js';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function rate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function catalogPricing(entry: Record<string, unknown>): ModelPricing | undefined {
  const cost = object(entry.cost);
  if (!rate(cost.input) || !rate(cost.output)) return undefined;
  return {
    inputPerMillion: cost.input,
    outputPerMillion: cost.output,
    ...(rate(cost.cache_read) ? { cachedInputPerMillion: cost.cache_read } : {}),
  };
}

function reasoningMetadata(entry: Record<string, unknown>, model: DiscoveredModel): Partial<DiscoveredModel> {
  if (typeof entry.reasoning !== 'boolean') return {};
  if (!entry.reasoning) return { reasoningModel: false };
  const options = Array.isArray(entry.reasoning_options) ? entry.reasoning_options.map(object) : [];
  const effort = options.find((option) => option.type === 'effort');
  const values = Array.isArray(effort?.values) ? effort.values : entry.reasoning_efforts;
  const declared = Array.isArray(values)
    ? [
        ...new Set(
          values.filter(
            (value): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,60}$/.test(value),
          ),
        ),
      ]
    : [];
  const reasoningEfforts = declared.length
    ? declared
    : model.reasoningEfforts?.length
      ? model.reasoningEfforts
      : [];
  const fallback = effort?.default ?? entry.default_reasoning_effort;
  return {
    reasoningModel: true,
    ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
    ...(typeof fallback === 'string' && reasoningEfforts.includes(fallback)
      ? { defaultReasoningEffort: fallback }
      : {}),
  };
}

function enrichExact(model: DiscoveredModel, entry: Record<string, unknown>): DiscoveredModel {
  const builtin = lookupModelMetadata(model.id);
  const limit = object(entry.limit);
  const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
  const images = imageInputFromModalities(object(entry.modalities).input);
  const reasoning = reasoningMetadata(entry, model);
  return {
    ...model,
    ...(model.contextWindow === undefined && builtin?.contextWindow === undefined && positive(limit.context)
      ? { contextWindow: limit.context, contextSource: 'models.dev' }
      : {}),
    ...(model.maxOutputTokens === undefined &&
    builtin?.maxOutputTokens === undefined &&
    positive(limit.output)
      ? { maxOutputTokens: limit.output, outputLimitSource: 'models.dev' }
      : {}),
    ...(model.images === undefined && builtin?.images === undefined && images !== undefined
      ? { images, imagesSource: 'models.dev' }
      : {}),
    ...(model.reasoningModel === undefined &&
    builtin?.reasoningModel === undefined &&
    reasoning.reasoningModel !== undefined
      ? { ...reasoning, reasoningSource: 'models.dev' }
      : {}),
  };
}

export function modelAlias(id: string): string {
  return id
    .toLowerCase()
    .replace(/[-_.](?:\d{4}[-_.]\d{2}[-_.]\d{2}|\d{8}|\d{6}|latest)$/, '')
    .replace(/[._\s]+/g, '-');
}

function priceIndex(entries: Record<string, unknown>) {
  const byId = new Map<string, Record<string, unknown>>();
  const byAlias = new Map<string, Set<Record<string, unknown>>>();
  for (const [key, value] of Object.entries(entries)) {
    const entry = object(value);
    byId.set(key, entry);
    const ids = typeof entry.id === 'string' ? [key, entry.id] : [key];
    for (const id of ids) {
      const alias = modelAlias(id);
      const matches = byAlias.get(alias) ?? new Set<Record<string, unknown>>();
      matches.add(entry);
      byAlias.set(alias, matches);
    }
  }
  return (id: string) => {
    const exact = byId.get(id);
    if (exact) return { entry: exact, exact: true };
    const matches = byAlias.get(modelAlias(id));
    if (matches?.size === 1) return { entry: [...matches][0]!, exact: false };
    return undefined;
  };
}

function openCodeCatalogId(endpoint: string | undefined): string | undefined {
  if (!endpoint) return undefined;
  const url = new URL(endpoint);
  if (url.origin !== 'https://opencode.ai') return undefined;
  const match = /^\/inference\/(go\/)?(?:openai|anthropic|google)\/v(?:1|1beta)$/.exec(url.pathname);
  return match ? (match[1] ? 'opencode-go' : 'opencode') : undefined;
}

interface CatalogCache {
  file: string;
  mode: 'auto' | 'offline' | 'online';
}

export function cachedEnrichment(
  env: NodeJS.ProcessEnv,
  mode: CatalogCache['mode'] = 'auto',
): typeof enrichPrices {
  const file = path.join(saturnHomeDir(env), 'cache', 'models.dev.json');
  return (url, models, request, signal, protocol) =>
    enrichPrices(url, models, request, signal, protocol, { file, mode });
}

async function publicCatalog(load: () => Promise<Record<string, unknown>>, cache?: CatalogCache) {
  if (!cache) return load();
  const read = async () => object(JSON.parse(await readFile(cache.file, 'utf8')));
  const valid = (catalog: Record<string, unknown>) =>
    Object.values(catalog).some((p) => Object.keys(object(object(p).models)).length);
  const fresh =
    cache.mode === 'auto' &&
    (await stat(cache.file).then(
      (s) => Date.now() - s.mtimeMs < 86400000,
      () => false,
    ));
  if (fresh || cache.mode === 'offline') {
    const cached = await read().catch(() => ({}));
    if (cache.mode === 'offline' || valid(cached)) return cached;
  }
  const catalog = await load();
  if (!valid(catalog)) return read().catch(() => ({}));
  await atomicWriteText(cache.file, JSON.stringify(catalog), 0o600).catch(() => {});
  return catalog;
}

// Only the public catalog URL is sent. Endpoint, credentials and model IDs stay local.
export async function enrichPrices(
  baseUrl: string,
  models: readonly DiscoveredModel[],
  request: typeof fetch = fetch,
  signal?: AbortSignal,
  protocol?: ProviderProtocol,
  cache?: CatalogCache,
): Promise<readonly DiscoveredModel[]> {
  if (!models.length) return models;
  const endpoint = normalizeProviderBaseUrl(baseUrl);
  const matchedPreset = providerPresets.find((p) => p.defaultBaseUrl && p.defaultBaseUrl === endpoint);
  const openCode = openCodeCatalogId(endpoint);
  if (openCode && !protocol) return models;
  const preset = matchedPreset?.id;
  const timeout = AbortSignal.timeout(4000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const getCatalog = async (url: string): Promise<Record<string, unknown>> => {
    try {
      const response = await request(url, {
        headers: { 'User-Agent': saturnUserAgent },
        signal: requestSignal,
        redirect: 'error',
      });
      if (response.ok) return object(await response.json());
      await response.body?.cancel();
    } catch {
      // Provider setup can continue without catalog enrichment.
    }
    return {};
  };
  const cacheRoutes =
    protocol !== undefined &&
    models.some(
      ({ protocol: modelProtocol, baseUrl: modelBaseUrl, promptCacheAuto }) =>
        !promptCacheAuto &&
        ((modelProtocol ?? protocol) === 'anthropic' ||
          ((modelProtocol ?? protocol) === 'openai-chat' &&
            normalizeProviderBaseUrl(modelBaseUrl ?? baseUrl) === 'https://api.openai.com/v1')),
    );
  const loadShard = async (id: string | undefined) => {
    if (cache?.mode === 'offline' || !cacheRoutes || !id || !/^[a-z0-9_-]{1,60}$/.test(id)) return {};
    const shard = await getCatalog(`https://models.dev/experimental/v2.0/providers/${id}.json`);
    return shard.id === id ? shard : {};
  };
  const knownShard = openCode ?? preset;
  const [catalog, knownMetadata]: [Record<string, unknown>, Record<string, unknown>] = await Promise.all([
    openCode ? {} : publicCatalog(() => getCatalog('https://models.dev/api.json'), cache),
    loadShard(knownShard),
  ]);
  try {
    const matchingProviders = Object.entries(catalog)
      .filter(([, value]) => {
        const api = object(value).api;
        return (
          endpoint !== undefined && typeof api === 'string' && normalizeProviderBaseUrl(api) === endpoint
        );
      })
      .map(([id]) => id);
    const provider = preset ?? (matchingProviders.length === 1 ? matchingProviders[0] : undefined);
    const origins =
      !knownShard && !provider && endpoint && cacheRoutes
        ? Object.entries(catalog).flatMap(([id, provider]) => {
            const api = object(provider).api;
            const base = typeof api === 'string' ? normalizeProviderBaseUrl(api) : undefined;
            return base && new URL(base).origin === new URL(endpoint).origin ? [id] : [];
          })
        : [];
    const cacheProvider = provider ?? (origins.length === 1 ? origins[0] : undefined);
    const metadata = knownShard ? knownMetadata : await loadShard(cacheProvider);
    if (!Object.keys(catalog).length && !Object.keys(metadata).length) return models;
    const indexes = new Map<string, ReturnType<typeof priceIndex>>();
    const providers = Object.entries(catalog).filter(([source]) => /^[a-z0-9_-]{1,60}$/i.test(source));
    const unqualifiedReference = (modelId: string) => {
      const matches = providers.flatMap(([source, value]) => {
        const entry = object(object(value).models);
        const pricing = Object.hasOwn(entry, modelId) && catalogPricing(object(entry[modelId]));
        return pricing ? [{ pricing, source }] : [];
      });
      if (matches.length === 1) return matches[0];
      // A publisher-named entry is a useful reference on a relay with a shared model ID.
      const publisher = matches.filter(({ source }) => modelId.startsWith(source + '-'));
      return publisher.length === 1 ? publisher[0] : undefined;
    };
    const supportedModels = object(metadata.models);
    return models.map((candidate) => {
      const automatic =
        candidate.promptCacheAuto ??
        (Object.hasOwn(supportedModels, candidate.id)
          ? discoveredPromptCache(
              candidate.id,
              candidate.baseUrl ?? baseUrl,
              candidate.protocol ?? protocol,
              object(supportedModels[candidate.id]),
            )
          : undefined);
      const model = automatic ? { ...candidate, promptCacheAuto: automatic } : candidate;
      if (openCode) return model;
      const slash = model.id.indexOf('/');
      const source = provider ?? (slash > 0 ? model.id.slice(0, slash) : undefined);
      if (!source) {
        const referencePricing = unqualifiedReference(model.id);
        const exact = providers.flatMap(([, value]) => {
          const entries = object(object(value).models);
          return Object.hasOwn(entries, model.id) ? [object(entries[model.id])] : [];
        });
        const enriched = exact.length === 1 ? enrichExact(model, exact[0]!) : model;
        return referencePricing && model.priceSource !== 'gateway'
          ? { ...enriched, referencePricing }
          : enriched;
      }
      if (!Object.hasOwn(catalog, source)) return model;
      let lookup = indexes.get(source);
      if (!lookup) {
        lookup = priceIndex(object(object(catalog[source]).models));
        indexes.set(source, lookup);
      }
      const id = provider ? model.id : model.id.slice(slash + 1);
      const match = lookup(id);
      if (!match) return model;
      const { entry, exact } = match;
      const textOutput =
        model.textOutput ??
        (provider && exact ? textOutputFromModalities(object(entry.modalities).output) : undefined);
      const enriched = {
        ...(exact ? enrichExact(model, entry) : model),
        ...(textOutput === undefined ? {} : { textOutput }),
      };
      const pricing = catalogPricing(entry);
      if (!pricing || textOutput === false || model.priceSource === 'gateway') return enriched;
      return provider && exact
        ? { ...enriched, pricing, priceSource: 'models.dev' }
        : { ...enriched, referencePricing: { pricing, source } };
    });
  } catch {
    return models;
  }
}
