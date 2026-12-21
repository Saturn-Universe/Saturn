import { afterEach, expect, it, vi } from 'vitest';
import { subscriptionUsage, usageMeters } from './subscription-usage.js';
import { configuredEndpoint } from './auth-config.js';

vi.mock('./auth-config.js', () => ({ configuredEndpoint: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
const baseURL = 'https://open.bigmodel.cn/api/coding/paas/v4';

it('only reads known quota fields and distinguishes used percent from remaining', () => {
  expect(
    usageMeters(
      {
        data: {
          limits: [
            { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 20 },
            { type: 'TOKENS_LIMIT', unit: 6, percentage: 100 },
            { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 0 },
            { type: 'UNKNOWN', unit: 5, number: 1, percentage: 10 },
            { type: 'TOKENS_LIMIT', unit: 6, percentage: -1 },
          ],
        },
      },
      false,
    ),
  ).toBe('5h 剩余 80% · 本周 剩余 0% · MCP 本月 剩余 100%');
  expect(
    usageMeters(
      { usage: { rolling: { percent: 40 }, monthly: { percent: 80, resetsAt: '2026-12-27T12:30:00Z' } } },
      true,
    ),
  ).toMatch(/5h 剩余 60% · 本月 剩余 20% .*重置/);
});
it('skips unknown hosts, ordinary paid routes, multi-key pools and changed profiles', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  for (const url of [
    baseURL.replace('.cn/', '.cn.example/'),
    baseURL.replace('coding/', ''),
    baseURL.replace('https:', 'http:'),
  ])
    expect(await subscriptionUsage({ name: 'custom', baseURL: url }, '.')).toBeUndefined();
  expect(
    await subscriptionUsage(
      { name: 'pool', baseURL, pool: { active: 2, total: 2, failovers: 0, members: [] } },
      '.',
    ),
  ).toBeUndefined();
  expect(configuredEndpoint).not.toHaveBeenCalled();
  vi.mocked(configuredEndpoint).mockResolvedValue({
    model: 'demo',
    key: 'fixture',
    baseUrl: 'https://example.org',
    protocol: 'openai-chat',
    limits: { reasoningModel: true },
  });
  expect(await subscriptionUsage({ name: 'glm', baseURL }, '.')).toContain('暂时无法');
  expect(fetcher).not.toHaveBeenCalled();
});
it.each([
  [baseURL, 'https://open.bigmodel.cn/api/monitor/usage/quota/limit', 'cn'],
  ['https://api.z.ai/api/coding/paas/v4', 'https://api.z.ai/api/monitor/usage/quota/limit', 'global'],
  ['https://opencode.ai/inference/go/openai/v1', 'https://opencode.ai/inference/go/v1/usage', 'go'],
])('loads once with the expected authentication for %s', async (baseUrl, url, key) => {
  vi.mocked(configuredEndpoint).mockResolvedValue({
    model: 'demo',
    key,
    baseUrl,
    protocol: 'openai-chat',
    limits: { reasoningModel: true },
  });
  const fetcher = vi.fn(async () =>
    Response.json(
      key === 'go'
        ? { usage: { rolling: { percent: 25 } } }
        : { data: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 25 }] } },
    ),
  );
  vi.stubGlobal('fetch', fetcher);
  for (let i = 0; i < 2; i++)
    expect(await subscriptionUsage({ name: 'model', baseURL: baseUrl }, '.')).toContain('剩余 75%');
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    url,
    expect.objectContaining({
      redirect: 'error',
      headers: { authorization: key === 'go' ? 'Bearer go' : key },
    }),
  );
});
