import { normalizeProviderBaseUrl, providerPresets, type ModelPricing } from '@saturn-universe/protocol';
import { textOutputFromModalities, type DiscoveredModel } from './provider-discovery.js';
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
    ? [...new Set(values.filter((value): value is string => typeof value === 'string' && !!value.trim()))]
    : [];
  const reasoningEfforts = declared.length
    ? declared
    : model.reasoningEfforts?.length
      ? model.reasoningEfforts
      : ['low', 'medium', 'high'];
  const fallback = effort?.default ?? entry.default_reasoning_effort;
  return {
    reasoningModel: true,
    reasoningEfforts,
    ...(typeof fallback === 'string' && reasoningEfforts.includes(fallback)
      ? { defaultReasoningEffort: fallback }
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

// Only the public catalog URL is sent. Endpoint, credentials and model IDs stay local.
export async function enrichPrices(
  baseUrl: string,
  models: readonly DiscoveredModel[],
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<readonly DiscoveredModel[]> {
  if (!models.length) return models;
  const endpoint = normalizeProviderBaseUrl(baseUrl);
  const matchedPreset = providerPresets.find((p) => p.defaultBaseUrl && p.defaultBaseUrl === endpoint);
  if (matchedPreset?.openCodeModelsUrl) return models;
  const preset = matchedPreset?.id;
  try {
    const timeout = AbortSignal.timeout(4000);
    const response = await request('https://models.dev/api.json', {
      headers: { 'User-Agent': saturnUserAgent },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      return models;
    }
    const catalog = object(await response.json());
    const matchingProviders = Object.entries(catalog)
      .filter(([, value]) => {
        const api = object(value).api;
        return (
          endpoint !== undefined && typeof api === 'string' && normalizeProviderBaseUrl(api) === endpoint
        );
      })
      .map(([id]) => id);
    const provider = preset ?? (matchingProviders.length === 1 ? matchingProviders[0] : undefined);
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
    return models.map((model) => {
      const slash = model.id.indexOf('/');
      const source = provider ?? (slash > 0 ? model.id.slice(0, slash) : undefined);
      if (!source) {
        const referencePricing = unqualifiedReference(model.id);
        return referencePricing && model.priceSource !== 'gateway' ? { ...model, referencePricing } : model;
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
        (provider ? textOutputFromModalities(object(entry.modalities).output) : undefined);
      const enriched = {
        ...model,
        ...(textOutput === undefined ? {} : { textOutput }),
        ...(model.reasoningModel === undefined ? reasoningMetadata(entry, model) : {}),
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
