import { expect, it } from 'vitest';
import {
  catalogRegistrations,
  parseProviderCatalog,
  parseProviderToml,
  formatProviderCatalog,
} from './provider-catalog.js';
const first = {
  protocol: 'openai-chat',
  base_url: 'https://a.example/v1',
  models: ['demo'],
  credential_refs: ['env:KEY_A', 'env:KEY_B'],
  routing: 'least-in-flight',
};
const second = {
  protocol: 'openai-chat',
  base_url: 'https://b.example/v1',
  models: ['alt'],
  credential_ref: 'env:KEY_C',
};
const config = {
  version: 1,
  default_profile: 'pool/shared',
  providers: { first, second },
  model_pools: {
    shared: {
      strategy: 'weighted',
      sticky_per_session: true,
      members: [{ profile: 'first/demo', weight: 2 }, { profile: 'second/alt' }],
    },
  },
};
it('round-trips logical pools and registers only explicitly declared compatible routes', () => {
  const catalog = parseProviderCatalog(config);
  expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  expect(catalogRegistrations(catalog).at(-1)?.modelRoutes?.shared?.pool).toMatchObject({
    strategy: 'weighted',
    stickyPerSession: true,
    members: [
      { apiKeyRef: 'env:KEY_A', weight: 2 },
      { apiKeyRef: 'env:KEY_B', weight: 2 },
      { apiKeyRef: 'env:KEY_C', weight: 1, modelId: 'alt' },
    ],
  });
});
it.each([
  { first: { ...first, credential_ref: 'env:KEY' }, second },
  { first: { ...first, credential_refs: ['env:KEY_A', 'env:KEY_A'] }, second },
  { first, second: { ...second, protocol: 'anthropic' } },
  { first, second: { ...second, models: { alt: { reasoning_model: true } } } },
  { first, second: { ...second, models: ['unknown'] } },
])('rejects ambiguous credentials and incompatible routes', (providers) => {
  expect(() => parseProviderCatalog({ ...config, providers })).toThrow();
});

it('takes the common window and output limits for compatible endpoints', () => {
  const catalog = parseProviderCatalog({
    ...config,
    providers: {
      first,
      second: { ...second, models: { alt: { context_window: 4000, max_output_tokens: 200, tools: false } } },
    },
  });
  expect(catalog.profiles.at(-1)?.capabilities).toMatchObject({
    contextWindow: 4000,
    maxOutputTokens: 200,
    tools: false,
    parallelToolCalls: false,
  });
});
