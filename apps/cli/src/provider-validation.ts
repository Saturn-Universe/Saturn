import {
  geminiModelPath,
  isLoopbackProviderEndpoint,
  type ProviderProtocol,
} from '@saturn-universe/protocol';
import type { DiscoveredModel } from './provider-discovery.js';

export function validateProviderApiKey(
  apiKey: string,
  providerId: string,
  baseUrl: string,
): string | undefined {
  if (!apiKey?.trim() || apiKey !== apiKey.trim() || /[\u0000-\u001f\u007f]/.test(apiKey))
    return '请输入一行有效的 API Key。';
  if (
    !isLoopbackProviderEndpoint(baseUrl) &&
    (providerId.includes(apiKey) || baseUrl.includes(apiKey) || decodeURI(baseUrl).includes(apiKey))
  )
    return '请只在密钥输入框中填写 API Key。';
  return undefined;
}

export function validateProviderModels(
  providerId: string,
  models: readonly string[],
  protocol: ProviderProtocol,
  discovered: readonly DiscoveredModel[],
  apiKey: string,
): string | undefined {
  const knownModel = new Map(discovered.map((model) => [model.id, model]));
  if (
    !models.length ||
    models.some(
      (model) =>
        !model ||
        `${providerId}/${model}`.length > 200 ||
        ((knownModel.get(model)?.protocol ?? protocol) === 'gemini' && !geminiModelPath(model)) ||
        /[\u0000-\u001f\u007f-\u009f]/.test(model) ||
        (apiKey && model.includes(apiKey)),
    )
  )
    return '请指定有效的模型名称。';
  return undefined;
}
