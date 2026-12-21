import { expect, it, vi } from 'vitest';
import { saturnUserAgent } from './version.js';
import { mkdtemp, readFile, rm, writeFile, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cachedEnrichment, enrichPrices } from './provider-pricing.js';

it('keeps the last valid public catalog on refresh failure and ignores corrupt offline caches', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'saturn-catalog-'));
  try {
    const file = path.join(home, 'cache', 'models.dev.json');
    const catalog = { vendor: { models: { fixture: { limit: { context: 12345 } } } } };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(catalog))
      .mockRejectedValue(new Error('offline'));
    const enrich = (mode: 'auto' | 'offline' | 'online') =>
      cachedEnrichment({ SATURN_HOME: home }, mode)('https://relay.example/v1', [{ id: 'fixture' }], request);
    const result = await enrich('auto');
    expect(result[0]?.contextWindow).toBe(12345);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(catalog);
    expect(await enrich('auto')).toEqual(result);
    expect(request).toHaveBeenCalledTimes(1);
    await utimes(file, 0, 0);
    expect(await enrich('auto')).toEqual(result);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await enrich('offline')).toEqual(result);
    await writeFile(file, '{');
    expect(await enrich('offline')).toEqual([{ id: 'fixture' }]);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it('only fills missing limits from a unique, literal catalog key', async () => {
  const entry = { limit: { context: 4096, output: 2000 }, reasoning: true };
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      one: { models: { shared: entry, exact: entry, variant: entry } },
      two: { models: { shared: entry } },
    }),
  );
  const models = [
    { id: 'shared' },
    { id: 'variant-latest' },
    { id: 'exact', contextWindow: 8888, reasoningModel: false },
  ];
  expect(await enrichPrices('https://relay.example/v1', models, request)).toEqual([
    models[0],
    models[1],
    { ...models[2], maxOutputTokens: 2000, outputLimitSource: 'models.dev' },
  ]);
});

it('matches by provider and exact model without changing discovery order', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      openai: { models: { b: { cost: { input: 0, output: 3, cache_read: 0 } } } },
      other: { models: { a: { cost: { input: 50, output: 70 } } } },
    }),
  );
  expect(await enrichPrices('https://api.openai.com/v1', [{ id: 'b' }, { id: 'a' }], request)).toEqual([
    {
      id: 'b',
      priceSource: 'models.dev',
      pricing: { inputPerMillion: 0, outputPerMillion: 3, cachedInputPerMillion: 0 },
    },
    { id: 'a' },
  ]);
  expect(request).toHaveBeenCalledExactlyOnceWith('https://models.dev/api.json', {
    headers: { 'User-Agent': saturnUserAgent },
    signal: expect.any(AbortSignal),
    redirect: 'error',
  });
});

it('returns OpenCode catalog prices without calling models.dev', async () => {
  const request = vi.fn<typeof fetch>();
  const models = [{ id: 'big-pickle' }];
  expect(await enrichPrices('https://opencode.ai/inference/openai/v1', models, request)).toBe(models);
  expect(await enrichPrices('https://opencode.ai/inference/go/openai/v1', models, request)).toBe(models);
  expect(request).not.toHaveBeenCalled();
});

it('uses exact Anthropic Messages route evidence from the OpenCode catalog shard', async () => {
  const baseUrl = 'https://opencode.ai/inference/anthropic/v1';
  const cached = {
    id: 'claude-fable-5',
    capabilities: { cache: { explicit: { ttl: ['5m', '1h'], targets: ['tools', 'system', 'messages'] } } },
    api: {
      messages: { base_url: baseUrl },
      'chat-completions': { base_url: 'https://opencode.ai/inference/openai/v1' },
    },
  };
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      id: 'opencode',
      models: { 'claude-fable-5': cached, other: { ...cached, id: 'other' } },
    }),
  );
  const models = [
    { id: cached.id, protocol: 'anthropic', baseUrl },
    { id: cached.id + '-latest', protocol: 'anthropic', baseUrl },
    { id: 'other', protocol: 'anthropic', baseUrl: 'https://relay.example/v1' },
    { id: cached.id, protocol: 'openai-chat', baseUrl: 'https://opencode.ai/inference/openai/v1' },
  ] as const;
  const result = await enrichPrices(
    'https://opencode.ai/inference/openai/v1',
    models,
    request,
    undefined,
    'openai-chat',
  );
  expect(result).toEqual([
    { ...models[0], promptCacheAuto: { baseUrl, protocol: 'anthropic', mode: 'anthropic-messages' } },
    ...models.slice(1),
  ]);
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[0]).toBe('https://models.dev/experimental/v2.0/providers/opencode.json');
});

it('matches implicit-only Messages and ignores upstream cache pricing on an unknown relay', async () => {
  const baseUrl = 'https://api.deepseek.com/anthropic/v1';
  const row = { id: 'deepseek-flash', cost: { input: 1, output: 2, cache_read: 0.1 } };
  const request = vi.fn<typeof fetch>().mockImplementation(async (url) =>
    url === 'https://models.dev/api.json'
      ? Response.json({ deepseek: { api: 'https://api.deepseek.com', models: { [row.id]: row } } })
      : Response.json({
          id: 'deepseek',
          models: {
            [row.id]: {
              id: row.id,
              capabilities: { cache: { implicit: true } },
              api: { messages: { base_url: baseUrl } },
            },
          },
        }),
  );
  expect(await enrichPrices(baseUrl, [{ id: row.id }], request, undefined, 'anthropic')).toEqual([
    {
      id: row.id,
      promptCacheAuto: { baseUrl, protocol: 'anthropic', mode: 'off' },
      referencePricing: expect.anything(),
    },
  ]);
  expect(
    await enrichPrices('https://relay.example/v1', [{ id: row.id }], request, undefined, 'anthropic'),
  ).toEqual([{ id: row.id, referencePricing: expect.anything() }]);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    'https://models.dev/api.json',
    'https://models.dev/experimental/v2.0/providers/deepseek.json',
    'https://models.dev/api.json',
  ]);
});

it('retains the complete model list when the catalog is offline', async () => {
  const models = [{ id: 'private-model' }];
  expect(await enrichPrices('https://relay.example/v1', models, vi.fn().mockRejectedValue(new Error()))).toBe(
    models,
  );
});

it('enriches reasoning models even without pricing, including on a relay', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      upstream: {
        models: {
          defaults: { reasoning: true },
          explicit: {
            reasoning: true,
            reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
            default_reasoning_effort: 'high',
          },
          plain: { reasoning: false },
        },
      },
    }),
  );
  const models = ['defaults', 'explicit', 'plain'].map((id) => ({ id: 'upstream/' + id }));
  expect(await enrichPrices('https://relay.example/v1', models, request)).toEqual([
    { ...models[0], reasoningModel: true, reasoningSource: 'models.dev' },
    {
      ...models[1],
      reasoningModel: true,
      reasoningSource: 'models.dev',
      reasoningEfforts: ['low', 'high', 'max'],
      defaultReasoningEffort: 'high',
    },
    { ...models[2], reasoningModel: false, reasoningSource: 'models.dev' },
  ]);
  expect(request).toHaveBeenCalledOnce();
});

it('matches an Ark endpoint before aliases and leaves ambiguous or distinct variants unpriced', async () => {
  const endpoint = 'https://ark.cn-beijing.volces.com/api/v3';
  const cost = { input: 0.3, output: 1.2 };
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      volcengine: {
        api: endpoint + '/',
        models: {
          'deepseek-v4-1-flash-261017': { cost },
          'deepseek-v4-1-flash-260910': { cost: { input: 0.8, output: 1.4 } },
          'doubao-seed-2-1-pro': { cost, modalities: { output: ['text'] } },
          'doubao-seedream-5-5': { modalities: { output: ['image'] } },
        },
      },
      other: {
        api: 'https://other.example/v1',
        models: { 'doubao-seed-2-1-lite': { cost } },
      },
    }),
  );
  const ids = [
    'deepseek-v4-1-flash-261017',
    'deepseek-v4.1-flash',
    'doubao-seed-2-1-pro-260915',
    'doubao-seed-2-1-lite',
    'doubao-seedream-5-5',
  ];
  const models = await enrichPrices(
    endpoint,
    ids.map((id) => ({ id })),
    request,
  );
  expect(models).toEqual([
    { id: ids[0], priceSource: 'models.dev', pricing: { inputPerMillion: 0.3, outputPerMillion: 1.2 } },
    { id: ids[1] },
    {
      id: ids[2],
      referencePricing: { source: 'volcengine', pricing: { inputPerMillion: 0.3, outputPerMillion: 1.2 } },
    },
    { id: ids[3] },
    { id: ids[4], textOutput: false },
  ]);
});

it('treats an upstream model rate on an unidentified relay as an estimate', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json({ openai: { models: { 'gpt-5.4': { cost: { input: 1, output: 2 } } } } }),
    );
  expect(
    await enrichPrices('https://relay.example/v1', [{ id: 'openai/gpt-5.4' }, { id: 'gpt-5.4' }], request),
  ).toEqual([
    {
      id: 'openai/gpt-5.4',
      referencePricing: { source: 'openai', pricing: { inputPerMillion: 1, outputPerMillion: 2 } },
    },
    {
      id: 'gpt-5.4',
      referencePricing: { source: 'openai', pricing: { inputPerMillion: 1, outputPerMillion: 2 } },
    },
  ]);
});

it('adds a named publisher reference on a shared model ID without importing its capabilities or marked-up price', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      deepseek: {
        models: {
          'deepseek-flash': {
            cost: { input: 0.14, output: 0.28 },
            reasoning: true,
            modalities: { input: ['text', 'image'] },
          },
        },
      },
      other: { models: { 'deepseek-flash': { cost: { input: 1, output: 2 } } } },
    }),
  );
  expect(
    await enrichPrices('https://relay.example/v1', [{ id: 'deepseek-flash', images: false }], request),
  ).toEqual([
    {
      id: 'deepseek-flash',
      images: false,
      referencePricing: { source: 'deepseek', pricing: { inputPerMillion: 0.14, outputPerMillion: 0.28 } },
    },
  ]);
});
