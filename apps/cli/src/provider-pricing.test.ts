import { expect, it, vi } from 'vitest';
import { saturnUserAgent } from './version.js';
import { enrichPrices } from './provider-pricing.js';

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
    { ...models[0], reasoningModel: true, reasoningEfforts: ['low', 'medium', 'high'] },
    {
      ...models[1],
      reasoningModel: true,
      reasoningEfforts: ['low', 'high', 'max'],
      defaultReasoningEffort: 'high',
    },
    { ...models[2], reasoningModel: false },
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
      textOutput: true,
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
