import { createHash } from 'node:crypto';
import {
  isOpenCodeGoEndpoint,
  normalizeProviderBaseUrl,
  type HostProfileSummary,
} from '@saturn-universe/protocol';
import { configuredEndpoint } from './auth-config.js';

function usageService(baseUrl: string) {
  const base = normalizeProviderBaseUrl(baseUrl);
  if (!base) return;
  const url = new URL(base);
  if (isOpenCodeGoEndpoint(url))
    return { name: 'OpenCode Go', go: true, url: 'https://opencode.ai/inference/go/v1/usage' };
  if (
    !['https://open.bigmodel.cn', 'https://api.z.ai'].includes(url.origin) ||
    !['/api/coding/paas/v4', '/api/anthropic', '/api/anthropic/v1'].includes(url.pathname)
  )
    return;
  return { name: 'GLM Coding Plan', go: false, url: url.origin + '/api/monitor/usage/quota/limit' };
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
export function usageMeters(payload: unknown, go: boolean) {
  const meters: string[] = [];
  function append(label: string, used: unknown, reset: unknown) {
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return;
    const time = typeof reset === 'number' ? reset : typeof reset === 'string' ? Date.parse(reset) : NaN;
    const date = new Date(time);
    const expires =
      Number.isFinite(date.getTime()) && time > 0
        ? ' (' +
          date.toLocaleString('zh-CN', {
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }) +
          ' 重置)'
        : '';
    meters.push(label + ' 剩余 ' + Number((100 - used).toFixed(1)) + '%' + expires);
  }
  if (go) {
    const usage = object(object(payload).usage);
    for (const [key, label] of Object.entries({ rolling: '5h', weekly: '本周', monthly: '本月' })) {
      const m = object(usage[key]);
      append(label, m.percent, m.resetsAt);
    }
  } else {
    const limits = object(object(payload).data).limits;
    if (Array.isArray(limits))
      for (const row of limits) {
        const m = object(row);
        const label =
          m.type === 'TOKENS_LIMIT'
            ? m.unit === 3 && m.number === 5
              ? '5h'
              : m.unit === 6
                ? '本周'
                : undefined
            : m.type === 'TIME_LIMIT' && m.unit === 5 && m.number === 1
              ? 'MCP 本月'
              : undefined;
        if (label) append(label, m.percentage, m.nextResetTime);
      }
  }
  return meters.join(' · ');
}

const cache = new Map<string, { expires: number; value: Promise<string> }>();
export async function subscriptionUsage(
  profile: HostProfileSummary | undefined,
  root: string,
  signal?: AbortSignal,
) {
  if (!profile?.baseURL || profile.pool || profile.ready === false) return;
  const service = usageService(profile.baseURL);
  if (!service) return;
  const unavailable = service.name + ' · 暂时无法查询额度';
  try {
    const timeout = AbortSignal.timeout(1800);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const entry = await configuredEndpoint(profile.name, root, process.env, undefined, combined);
    // Never reuse a key selected for a different endpoint, even across a hot reload.
    if (!entry.key || normalizeProviderBaseUrl(entry.baseUrl) !== normalizeProviderBaseUrl(profile.baseURL))
      return unavailable;
    const id = createHash('sha256').update(service.url).update(entry.key).digest('hex');
    const saved = cache.get(id);
    if (saved && saved.expires > Date.now()) return saved.value;
    const value = (async () => {
      try {
        const response = await fetch(service.url, {
          redirect: 'error',
          signal: combined,
          headers: { authorization: (service.go ? 'Bearer ' : '') + entry.key },
        });
        if (!response.ok) {
          await response.body?.cancel();
          return unavailable;
        }
        const meters = usageMeters(await response.json(), service.go);
        return meters ? service.name + ' · ' + meters : unavailable;
      } catch {
        return unavailable;
      }
    })();
    if (cache.size >= 32) cache.clear();
    cache.set(id, { expires: Date.now() + 60_000, value });
    return await value;
  } catch {
    return unavailable;
  }
}
