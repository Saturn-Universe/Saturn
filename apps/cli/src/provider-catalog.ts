import type { ProviderProtocol, ProviderPreset } from '@saturn-universe/protocol';
import { enrichPrices, modelAlias } from './provider-pricing.js';
import {
  glmPlan,
  inferProviderProtocol,
  probeProviderEndpoint,
  supportsTextModel,
  type DiscoveredModel,
} from './provider-discovery.js';
import type { ChoiceItem } from './choice-menu.js';
import { formatTokenCompact } from './usage.js';

export async function discoverProviderModels(options: {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly explicitProtocol?: ProviderProtocol;
  readonly preset?: ProviderPreset;
  readonly signal?: AbortSignal;
  readonly probe?: typeof probeProviderEndpoint;
  readonly prices?: typeof enrichPrices;
}): Promise<{
  readonly protocol: ProviderProtocol;
  readonly discovered: readonly DiscoveredModel[];
  readonly candidates: readonly DiscoveredModel[];
  readonly warning?: string;
  readonly authFailed?: boolean;
}> {
  const { providerId: id, baseUrl, apiKey, explicitProtocol, preset, signal } = options;
  const openCodeModelsUrl = baseUrl === preset?.defaultBaseUrl ? preset?.openCodeModelsUrl : undefined;
  const preferredProtocol =
    explicitProtocol ??
    (preset?.id === 'custom'
      ? 'openai-chat'
      : baseUrl === preset?.defaultBaseUrl
        ? preset?.defaultProtocol
        : undefined) ??
    inferProviderProtocol(baseUrl);
  const probe = options.probe ?? probeProviderEndpoint;
  const prices = options.prices ?? enrichPrices;
  const result = await probe(baseUrl, apiKey, { preferredProtocol, ...(signal ? { signal } : {}) });
  signal?.throwIfAborted();
  const filtered = result.models.filter((model) => (id + '/' + model.id).length <= 200);
  const protocol = explicitProtocol ?? result.protocol;
  const discovered =
    result.authFailed ||
    glmPlan(baseUrl) === 'coding' ||
    (openCodeModelsUrl && !needsAnthropicCacheLookup(filtered, protocol))
      ? filtered
      : await prices(baseUrl, filtered, undefined, signal, protocol);
  const candidates = discovered.filter(supportsTextModel);
  return {
    protocol,
    discovered,
    candidates,
    ...(result.warning ? { warning: result.warning } : {}),
    ...(result.authFailed ? { authFailed: true } : {}),
  };
}

export function needsAnthropicCacheLookup(
  models: readonly DiscoveredModel[],
  protocol: ProviderProtocol,
): boolean {
  return models.some((model) => (model.protocol ?? protocol) === 'anthropic' && !model.promptCacheAuto);
}

export function formatDiscoveredModelLabel(model: DiscoveredModel): string {
  return modelChoice(model).label;
}

export function formatDiscoveredModelCost(model: DiscoveredModel): string | undefined {
  return modelCost(model);
}

export function formatDiscoveredModelCapabilities(model: DiscoveredModel): string {
  const context =
    model.contextWindow === undefined
      ? '上下文未知'
      : `${formatTokenCompact(model.contextWindow)} 上下文${model.contextSource === 'builtin' ? '（内置参考）' : model.contextSource === 'models.dev' ? '（models.dev）' : model.contextSource ? '（网关）' : ''}`;
  const vision =
    model.images === undefined
      ? '视觉未知'
      : model.imagesSource === 'builtin'
        ? model.images
          ? '视觉（内置支持）'
          : '视觉（内置不支持）'
        : model.images
          ? '视觉（网关支持）'
          : '视觉（网关不支持）';
  return `${context} · ${vision}`;
}

export function modelChoice(model: DiscoveredModel): ChoiceItem {
  const shortId = model.id.split('/').at(-1) ?? model.id;
  const { displayName } = model;
  const displayAlias = displayName && modelAlias(displayName);
  const label =
    displayAlias && displayAlias !== modelAlias(model.id) && displayAlias !== modelAlias(shortId)
      ? `${model.id} · ${displayName}`
      : model.id;
  return {
    label,
    detail: `${formatDiscoveredModelCapabilities(model)} · ${modelCost(model) ?? '价格未知'}`,
    ...(model.displayName ? { search: model.displayName } : {}),
  };
}

function modelCost(model: DiscoveredModel): string | undefined {
  const reference = model.referencePricing;
  if (reference)
    return `上游参考价 $${reference.pricing.inputPerMillion}/$${reference.pricing.outputPerMillion} · models.dev/${reference.source}`;
  if (model.pricing) {
    const cost = `$${model.pricing.inputPerMillion}/$${model.pricing.outputPerMillion}`;
    if (model.priceSource === 'models.dev-estimate') return `上游参考价 ${cost} · models.dev`;
    if (model.priceSource === undefined) return `内置参考价 ${cost}`;
    return cost;
  }
}

export function wizardModelChoice(model: DiscoveredModel, protocol: ProviderProtocol) {
  const metadata = [
    model.protocol ?? protocol,
    formatDiscoveredModelCapabilities(model),
    (model.reasoningModel ?? !!model.reasoningEfforts?.length) && 'reasoning',
    modelCost(model) ?? '价格未知',
  ];
  return { value: model.id, label: modelChoice(model).label, hint: metadata.filter(Boolean).join(' · ') };
}
