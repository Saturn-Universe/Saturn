import { describe, expect, it } from 'vitest';
import type { ModelCapabilities } from '@saturn-universe/core';
import {
  catalogRegistrations,
  environmentProvider,
  formatProviderCatalog,
  hardLimits,
  parseProviderCatalog,
  parseProviderToml,
  profileModel,
  resolveRunDefaults,
  reasoningCapabilities as withReasoningDefaults,
  resolveDefaultReasoning,
  resolveWorkerReasoning,
  selectProfile,
} from './provider-catalog.js';
import { ProviderRegistry } from '@saturn-universe/model';
import { defaultCapabilities } from './configuration.js';

it('round trips a standalone idle timeout without enabling it by default', () => {
  const catalog = parseProviderCatalog({ version: 1, host: { idle_timeout_ms: 600000 } });
  expect(catalog.idleTimeoutMs).toBe(600000);
  expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  expect(
    parseProviderCatalog({ version: 1, host: { exit_policy: 'keep_alive' } }).idleTimeoutMs,
  ).toBeUndefined();
  for (const idle_timeout_ms of [0, -1, 1.5, 2147483648])
    expect(() => parseProviderCatalog({ version: 1, host: { idle_timeout_ms } })).toThrow();
});

it('round trips admission limits and the opt-out with the existing host policy', () => {
  for (const model_admission of [false, { member_limit: 3, group_limit: 6 }]) {
    const catalog = parseProviderCatalog({ version: 1, host: { exit_policy: 'if_idle', model_admission } });
    expect(catalog.modelAdmission).toEqual(model_admission);
    expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  }
  expect(() =>
    parseProviderCatalog({ version: 1, host: { model_admission: { member_limit: 0 } } }),
  ).toThrow();
});

it('supports credential-free loopback routes and validates model endpoint overrides', () => {
  const local = {
    base_url: 'http://127.0.0.1:11434/v1',
    protocol: 'openai-chat',
    models: ['demo'],
    credential_ref: 'none',
  };
  const config = { version: 1, default_profile: 'local/demo', providers: { local } };
  const catalog = parseProviderCatalog(config);
  expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  expect(catalogRegistrations(catalog)[0]?.apiKeyRef).toBe('none');
  expect(() =>
    parseProviderCatalog({
      ...config,
      providers: {
        local: { ...local, models: { demo: { base_url: 'http://127.0.0.1.example/v1' } } },
      },
    }),
  ).toThrow(/loopback/);
});

it('selects explicit, Saturn, and native credentials for environment routes in order', () => {
  const env = {
    SATURN_PROVIDER_BASE_URL: 'https://api.openai.com/v1',
    SATURN_PROVIDER_PROTOCOL: 'openai-chat',
    SATURN_PROVIDER_MODEL: 'demo',
    OPENAI_API_KEY: 'fixture',
    SATURN_PROVIDER_OPENAI_API_KEY: 'saturn-fixture',
  };
  expect(environmentProvider(undefined, env)?.credentialRef).toBe('env:SATURN_PROVIDER_OPENAI_API_KEY');
  expect(environmentProvider(undefined, { ...env, SATURN_PROVIDER_OPENAI_API_KEY: '' })?.credentialRef).toBe(
    'env:OPENAI_API_KEY',
  );
  expect(
    environmentProvider(undefined, { ...env, SATURN_PROVIDER_CREDENTIAL_REF: 'env:EXPLICIT' })?.credentialRef,
  ).toBe('env:EXPLICIT');
  expect(
    environmentProvider(undefined, {
      ...env,
      SATURN_PROVIDER_BASE_URL: 'http://[::1]:11434/v1',
      SATURN_PROVIDER_CREDENTIAL_REF: 'none',
    })?.credentialRef,
  ).toBe('none');
});

it('inherits a configured credential only on the configured origin', () => {
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'relay/demo',
    providers: {
      relay: {
        base_url: 'https://relay.example/v1',
        protocol: 'openai-chat',
        credential_ref: 'env:RELAY_KEY',
        models: ['demo'],
      },
    },
  });
  expect(
    environmentProvider(catalog, { SATURN_PROVIDER_BASE_URL: 'https://relay.example/v2' })?.credentialRef,
  ).toBe('env:RELAY_KEY');
  for (const endpoint of [
    'https://relay.example:8000/v1',
    'http://relay.example/v1',
    'https://other.example/v1',
  ]) {
    expect(environmentProvider(catalog, { SATURN_PROVIDER_BASE_URL: endpoint })?.credentialRef).toBe(
      'env:SATURN_PROVIDER_API_KEY',
    );
  }
  expect(
    environmentProvider(catalog, {
      SATURN_PROVIDER_BASE_URL: 'https://api.anthropic.com/v1',
      SATURN_PROVIDER_PROTOCOL: 'anthropic',
      ANTHROPIC_API_KEY: 'anthropic-fixture',
    })?.credentialRef,
  ).toBe('env:ANTHROPIC_API_KEY');
});

it('replaces the loopback no-auth default when an environment route moves to a remote origin', () => {
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'ollama/demo',
    providers: {
      ollama: {
        base_url: 'http://127.0.0.1:11434/v1',
        protocol: 'openai-chat',
        credential_ref: 'none',
        models: ['demo'],
      },
    },
  });
  expect(
    environmentProvider(catalog, { SATURN_PROVIDER_BASE_URL: 'https://relay.example/v1' })?.credentialRef,
  ).toBe('env:SATURN_PROVIDER_API_KEY');
});

it('round trips provider and per-model connection timeouts into the model registry', () => {
  const parsed = parseProviderToml(`version = 1
default_profile = "relay/default"
[providers.relay]
base_url = "https://example.test/v1"
credential_ref = "env:FIXTURE_KEY"
connect_timeout_ms = 45000
[providers.relay.models.default]
[providers.relay.models.slow]
connect_timeout_ms = 75000
`);
  const catalog = parseProviderToml(formatProviderCatalog(parsed));
  const registry = new ProviderRegistry();
  for (const profile of catalogRegistrations(catalog)) registry.register(profile);
  expect(
    catalog.profiles.map((profile) => registry.resolve(profileModel(profile)).profile.connectTimeoutMs),
  ).toEqual([45000, 75000]);
});

it('applies automatic cache metadata only to its recorded route and honors explicit overrides', () => {
  const provider = {
    protocol: 'anthropic',
    base_url: 'https://opencode.ai/inference/anthropic/v1',
    credential_ref: 'env:FIXTURE_KEY',
  };
  const prompt_cache_auto = {
    base_url: provider.base_url,
    protocol: provider.protocol,
    mode: 'anthropic-messages',
  };
  const config = {
    version: 1,
    default_profile: 'relay/fixed',
    providers: {
      relay: {
        ...provider,
        models: {
          fixed: { prompt_cache_auto },
          moved: { base_url: 'https://relay.example/v1', prompt_cache_auto },
          chat: { protocol: 'openai-chat', prompt_cache_auto },
          disabled: { prompt_cache: false, prompt_cache_auto },
          enabled: { prompt_cache: true, prompt_cache_auto },
        },
      },
    },
  };
  const catalog = parseProviderToml(formatProviderCatalog(parseProviderCatalog(config)));
  const registry = new ProviderRegistry();
  for (const profile of catalogRegistrations(catalog)) registry.register(profile);
  expect(
    catalog.profiles.map((profile) => registry.resolve(profileModel(profile)).profile.promptCache),
  ).toEqual(['anthropic-messages', undefined, undefined, false, true]);
  const switched = parseProviderCatalog({
    ...config,
    providers: { relay: { ...config.providers.relay, base_url: 'https://new-relay.example/v1' } },
  });
  expect(switched.profiles.find(({ modelId }) => modelId === 'fixed')?.promptCache).toBeUndefined();
});

it.each([true, false])('rejects retired previousResponseId capability set to %s', (previousResponseId) => {
  const current = formatProviderCatalog({
    defaultProfile: 'fixture',
    taskProfiles: {},
    profiles: [
      {
        name: 'fixture',
        providerId: 'fixture',
        revision: '1',
        codecVersion: 1,
        baseURL: 'https://example.test/v1',
        modelId: 'fixed',
        credentialRef: 'env:FIXTURE_KEY',
        capabilities: defaultCapabilities,
      },
    ],
  });
  expect(parseProviderToml(current).profiles[0]?.capabilities).toEqual(defaultCapabilities);
  const retired = current.replace(/^(store = .+)$/m, `$1\npreviousResponseId = ${previousResponseId}`);
  expect(retired).not.toBe(current);
  expect(() => parseProviderToml(retired)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
});

describe('configured run budgets', () => {
  const catalog = {
    version: 1,
    default_profile: 'fixture',
    profiles: {
      fixture: {
        provider_id: 'fixture',
        revision: '1',
        codec_version: 1,
        base_url: 'http://127.0.0.1:1',
        model_id: 'fixed',
        credential_ref: 'env:SATURN_BUDGET_TEST_KEY',
      },
    },
  };
  const modeRef = 'review@1';

  it.each([0, 7_200_001, 'unlimited'])('rejects invalid tool_timeout_ms %j in both layers', (value) => {
    const limits = { tool_timeout_ms: value };
    expect(() => parseProviderCatalog({ ...catalog, run_defaults: limits })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG' }),
    );
    expect(() => parseProviderCatalog({ ...catalog, modes: { [modeRef]: { limits } } })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG' }),
    );
  });

  it.each([
    ['max_model_attempts', 'maxModelAttempts'],
    ['max_tool_calls', 'maxToolCalls'],
    ['max_steps', 'maxSteps'],
    ['max_total_tokens', 'maxTotalTokens'],
    ['subagent_max_model_attempts', 'subagentMaxModelAttempts'],
    ['wall_time_ms', 'wallTimeMs'],
    ['subagent_wall_time_ms', 'subagentWallTimeMs'],
  ] as const)('preserves normalization and validation timing for %s', (rawField, field) => {
    for (const input of [0, 'unlimited', null, hardLimits[field]]) {
      const values = { [rawField]: input };
      const expected = { [rawField]: typeof input === 'number' ? input : 0 };
      const parsed = parseProviderCatalog({
        ...catalog,
        run_defaults: values,
        modes: { [modeRef]: { limits: values } },
      });
      expect(parsed.runDefaults).toEqual(expected);
      expect(parsed.modes?.[modeRef]?.limits).toEqual(expected);
    }

    const overLimit = { [rawField]: hardLimits[field] + 1 };
    expect(() => parseProviderCatalog({ ...catalog, run_defaults: overLimit })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG' }),
    );
    expect(
      parseProviderCatalog({ ...catalog, modes: { [modeRef]: { limits: overLimit } } }).modes?.[modeRef]
        ?.limits,
    ).toEqual(overLimit);

    for (const input of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'infinite']) {
      const values = { [rawField]: input };
      expect(() => parseProviderCatalog({ ...catalog, run_defaults: values })).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG' }),
      );
      expect(() => parseProviderCatalog({ ...catalog, modes: { [modeRef]: { limits: values } } })).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG' }),
      );
    }
  });
});

describe('layered provider configuration', () => {
  const base = `
version = 1
default_profile = "openai/gpt-5.4"
[providers.openai]
base_url = "https://api.openai.com/v1/"
credential_ref = "env:SATURN_PROVIDER_OPENAI_API_KEY"
models = ["gpt-5.4", "gpt-5-mini", "custom/model"]
default_reasoning_effort = "high"
[task_profiles]
review = "openai/gpt-5-mini"
`;

  it.each([
    { fields: 'allowed_tools = []', valid: true },
    { fields: 'read_only_tools = []', valid: false },
    { fields: 'allowed_tools = ["read"]\nread_only_tools = ["write"]', valid: false },
    { fields: 'allowed_tools = ["read"]\nauto_approve_tools = ["write"]', valid: false },
    { fields: 'allowed_tools = [" read ", "read"]', valid: true },
    { fields: 'allowed_tools = [" "]', valid: true },
    { fields: `allowed_tools = ["${'r'.repeat(129)}"]`, valid: false },
    {
      fields: `allowed_tools = ${JSON.stringify(Array.from({ length: 129 }, (_, i) => `tool_${i}`))}`,
      valid: true,
    },
    {
      fields:
        'allowed_tools = [" read ", "write"]\nread_only_tools = [" read "]\nauto_approve_tools = ["write"]',
      valid: true,
    },
  ])(
    'validates mode-owned plugin grant $fields and rejects top-level [plugin_tools.*]',
    ({ fields, valid }) => {
      expect(() => parseProviderToml(`${base}\n[plugin_tools.fixture]\n${fields}`)).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG' }),
      );
      const config = `${base}\n[modes."review@1".plugins.fixture]\n${fields}`;
      if (!valid) {
        expect(() => parseProviderToml(config)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
        return;
      }
      const catalog = parseProviderToml(config);
      expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
    },
  );

  it('hydrates named models, keeps the custom fallback, and round-trips the layered format', () => {
    const catalog = parseProviderToml(base);
    const profile = selectProfile(catalog, {});
    expect(profile).toMatchObject({
      name: 'openai/gpt-5.4',
      providerId: 'openai',
      modelId: 'gpt-5.4',
      revision: '1',
      codecVersion: 1,
      protocol: 'openai-responses',
      baseURL: 'https://api.openai.com/v1',
      pricing: { inputPerMillion: 2.5, cachedInputPerMillion: 0.25, outputPerMillion: 15 },
      capabilities: {
        contextWindow: 1050000,
        maxOutputTokens: 128000,
        tools: true,
        parallelToolCalls: true,
        streaming: true,
        images: true,
        responses: { reasoningModel: true, reasoningEfforts: expect.arrayContaining(['high']) },
      },
    });
    expect(selectProfile(catalog, { taskProfile: 'review' }).modelId).toBe('gpt-5-mini');
    expect(catalog.profiles[2]).toMatchObject({
      codecVersion: 1,
      capabilities: {
        contextWindow: 128000,
        maxOutputTokens: 16384,
        parallelToolCalls: true,
        responses: { encryptedReasoning: 'not_emitted', parallelToolCallsParameter: true },
      },
    });
    expect(catalog.profiles[2]?.pricing).toBeUndefined();
    expect(catalogRegistrations(catalog)).toMatchObject([
      {
        models: {
          'gpt-5.4': { tools: true },
          'gpt-5-mini': { tools: true },
          'custom/model': { tools: true },
        },
      },
    ]);
    expect(formatProviderCatalog(catalog)).toContain('[providers.openai]');
    expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  });

  it('resolves separate protocol and endpoint overrides under one provider revision', () => {
    const catalog = parseProviderToml(`version = 1
default_profile = "relay/default"
[providers.relay]
protocol = "openai-chat"
base_url = "https://chat.example/v1"
credential_ref = "env:RELAY_KEY"
[providers.relay.models.default]
[providers.relay.models."other/claude"]
protocol = "anthropic-messages"
base_url = "https://anthropic.example/v1/"
[providers.relay.models.responses]
protocol = "openai-responses"
[providers.relay.models.replica]
base_url = "https://replica.example/v1"
`);
    expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
    const registrations = catalogRegistrations(catalog);
    expect(registrations).toHaveLength(1);
    const registry = new ProviderRegistry();
    registry.register(registrations[0]!);
    const routed = catalog.profiles.map((profile) => registry.resolve(profileModel(profile)));
    expect(routed.map(({ profile }) => [profile.protocol, profile.baseURL])).toEqual([
      ['openai-chat', 'https://chat.example/v1'],
      ['anthropic', 'https://anthropic.example/v1'],
      ['openai-responses', 'https://chat.example/v1'],
      ['openai-chat', 'https://replica.example/v1'],
    ]);
    expect(new Set(routed.map(({ binding }) => binding.endpointFingerprint)).size).toBe(3);
    expect(registrations[0]?.modelRoutes).toEqual({
      'other/claude': { protocol: 'anthropic', baseURL: 'https://anthropic.example/v1' },
      responses: { protocol: 'openai-responses' },
      replica: { baseURL: 'https://replica.example/v1' },
    });
  });

  it('registers OpenCode requests with client identification and native model capabilities', () => {
    const catalog = parseProviderToml(`version = 1
default_profile = "opencode-zen/claude-haiku-5-5"
[providers.opencode-zen]
protocol = "openai-chat"
base_url = "https://opencode.ai/inference/openai/v1"
credential_ref = "env:OPENCODE_API_KEY"
[providers.opencode-zen.models."claude-haiku-5-5"]
protocol = "anthropic"
base_url = "https://opencode.ai/inference/anthropic/v1"
tools = false
structured_output = true
images = true
`);
    const selected = selectProfile(catalog, {});
    expect(selected.capabilities).toMatchObject({ tools: false, structuredOutput: true, images: true });
    expect(catalogRegistrations(catalog)[0]?.headers).toEqual({
      'x-opencode-client': { kind: 'literal', value: 'saturn' },
    });
  });

  it('applies per-model fields and partial pricing on top of catalog defaults', () => {
    const catalog = parseProviderToml(`${base}
[providers.openai.model_overrides."gpt-5.4"]
context_window = 272000
max_output_tokens = 32768
default_reasoning_effort = "medium"
reasoning_efforts = ["medium", "high"]
tools = false
[providers.openai.model_overrides."gpt-5.4".pricing]
cached_input_per_million = 0
output_per_million = 17
[providers.openai.model_overrides."custom/model".pricing]
input_per_million = 1
output_per_million = 2
`);
    expect(catalog.profiles[0]).toMatchObject({
      defaultReasoningEffort: 'medium',
      capabilities: {
        contextWindow: 272000,
        maxOutputTokens: 32768,
        tools: false,
        parallelToolCalls: false,
        images: true,
        responses: { reasoningEfforts: ['medium', 'high'] },
      },
      pricing: { inputPerMillion: 2.5, cachedInputPerMillion: 0, outputPerMillion: 17 },
    });
    expect(catalog.profiles[1]?.defaultReasoningEffort).toBe('high');
    expect(catalog.profiles[2]?.pricing).toEqual({ inputPerMillion: 1, outputPerMillion: 2 });
    expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  });

  it.each([
    ['openai-chat', 'openai-chat'],
    ['anthropic', 'anthropic'],
    ['gemini', 'gemini'],
    ['anthropic-messages', 'anthropic'],
    ['google-gemini', 'gemini'],
  ])('registers %s as %s alongside legacy Responses profiles', (configured, protocol) => {
    const legacy = `
[profiles.legacy]
provider_id = "legacy"
revision = "1"
codec_version = 1
base_url = "http://localhost/v1"
credential_ref = "env:LEGACY_KEY"
model_id = "gpt-5.4"
`;
    const catalog = parseProviderToml(
      base.replace('[providers.openai]', `[providers.openai]\nprotocol = "${configured}"`) + legacy,
    );
    expect(catalog.profiles[0]).toEqual({
      name: 'legacy',
      providerId: 'legacy',
      revision: '1',
      codecVersion: 1,
      baseURL: 'http://localhost/v1',
      credentialRef: 'env:LEGACY_KEY',
      modelId: 'gpt-5.4',
    });
    expect(catalog.profiles[1]?.protocol).toBe(protocol);
    expect(catalogRegistrations(catalog)).toMatchObject([
      { id: 'legacy', protocol: 'openai-responses' },
      { id: 'openai', protocol, models: { 'gpt-5.4': { streaming: true } } },
    ]);
    expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  });

  it('rejects collisions with explicit profiles', () => {
    expect(() =>
      parseProviderToml(`${base}
[profiles."openai/gpt-5.4"]
provider_id = "legacy"
revision = "1"
codec_version = 1
base_url = "https://legacy.example"
credential_ref = "env:LEGACY_KEY"
model_id = "legacy-model"
`),
    ).toThrow('Duplicate Provider profile name');
  });

  it.each([
    base.replace('"gpt-5-mini", "custom/model"', '"gpt-5-mini", "gpt-5.4"'),
    base.replace('[providers.openai]', '[providers.openai]\nprotocol = "invalid"'),
    base.replace('[providers.openai]', '[providers.openai]\ncodec_version = 2'),
    base.replace('review = "openai/gpt-5-mini"', 'review = "unconfigured"'),
  ])('rejects invalid provider configurations', (value) => {
    expect(() => parseProviderToml(value)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('accepts an empty configuration after logout', () => {
    const catalog = parseProviderToml('version = 1\n[providers]\n[run_defaults]\nmax_total_tokens = 123');
    expect(catalog).toMatchObject({ profiles: [], runDefaults: { max_total_tokens: 123 } });
    expect(catalog.defaultProfile).toBeUndefined();
    expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  });
});

const reasoningCapabilities: ModelCapabilities = {
  contextWindow: 1050000,
  maxOutputTokens: 128000,
  tools: true,
  parallelToolCalls: true,
  structuredOutput: false,
  streaming: true,
  images: true,
  files: false,
  responses: {
    store: 'supported',
    encryptedReasoning: 'required',
    encryptedContentInclude: 'supported',
    assistantPhase: 'supported',
    reasoningModel: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    reasoningSummary: true,
    reasoningContexts: [],
    instructionPlacement: 'instructions',
    parallelToolCallsParameter: false,
    truncation: 'explicit_disabled',
    metadataParameter: false,
  },
};

const nonReasoningCapabilities: ModelCapabilities = {
  ...reasoningCapabilities,
  responses: {
    ...reasoningCapabilities.responses,
    encryptedReasoning: 'not_emitted',
    encryptedContentInclude: 'not_needed',
    reasoningModel: false,
    reasoningEfforts: [],
    reasoningSummary: false,
  },
};

describe('mode-owned external plugin configuration', () => {
  const base = `
version = 1
default_profile = "fixture"
[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "http://localhost/v1"
model_id = "fixed"
credential_ref = "env:FIXTURE_KEY"
`;

  it('round-trips a nested mode plugin config and preserves enabled omission', () => {
    const catalog = parseProviderToml(`${base}
[modes."review@1".plugins."fixture.read"]
enabled = true
entry = "./plugins/read.mjs"
[modes."review@1".plugins."fixture.read".config]
options = { levels = [1, 2], verbose = true }
[modes."review@1".plugins.disabled]
enabled = false
entry = "./absent.mjs"
`);
    const plugins = catalog.modes?.['review@1']?.plugins;
    expect(Array.isArray(plugins)).toBe(false);
    expect(plugins).toEqual({
      'fixture.read': {
        enabled: true,
        entry: './plugins/read.mjs',
        config: { options: { levels: [1, 2], verbose: true } },
      },
      disabled: { enabled: false, entry: './absent.mjs' },
    });
    expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  });

  it('preserves nested tables and __proto__ plugin keys as data under modes', () => {
    const catalog = parseProviderToml(`${base}
[modes."review@1".plugins."fixture.read"]
entry = "./plugins/read.mjs"
[modes."review@1".plugins."fixture.read".config]
options = [{ "__proto__" = "fixture", constructor = { enabled = true } }]
`);
    const modePlugins = catalog.modes?.['review@1']?.plugins;
    expect(Array.isArray(modePlugins)).toBe(false);
    const modePlugin = Array.isArray(modePlugins) ? undefined : modePlugins?.['fixture.read'];
    expect(modePlugin?.enabled).toBeUndefined();
    expect(modePlugin?.entry).toBe('./plugins/read.mjs');
    const options = modePlugin?.config?.options;
    expect(options).toEqual([{ ['__proto__']: 'fixture', constructor: { enabled: true } }]);
    expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
  });

  it('rejects retired top-level [plugins.*] and [plugin_tools.*] tables', () => {
    expect(() =>
      parseProviderToml(`${base}\n[plugins."fixture.read"]\nenabled = true\nentry = "./plugins/read.mjs"\n`),
    ).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() =>
      parseProviderToml(`${base}\n[plugin_tools."fixture.read"]\nallowed_tools = ["read"]\n`),
    ).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it.each(['entry = "  "', 'entry = "plugin.mjs"\nconfig = []', 'entry = "plugin.mjs"\nenabled = "true"'])(
    'rejects malformed mode plugin declarations (%s)',
    (declaration) => {
      expect(() => parseProviderToml(`${base}\n[modes."review@1".plugins.fixture]\n${declaration}`)).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG' }),
      );
    },
  );
});

describe('provider-catalog reasoning defaults', () => {
  it('resolves a legacy Anthropic profile after reload without changing its provider binding', () => {
    const toml = `version = 1
default_profile = "local/glm-5.3-flash"
[providers.local]
base_url = "http://127.0.0.1:11434/v1"
credential_ref = "none"
protocol = "anthropic"
models = ["glm-5.3-flash"]
[providers.local.model_overrides."glm-5.3-flash"]
reasoning_model = true
reasoning_efforts = ["low", "high", "max"]
`;
    const catalog = parseProviderToml(toml);
    const model = profileModel(selectProfile(catalog, {}));
    const registry = new ProviderRegistry();
    registry.register(catalogRegistrations(catalog)[0]!);
    const original = registry.resolve(model);
    expect(original.capabilities.responses).not.toHaveProperty('reasoningTieBreak');
    expect(original.capabilities.responses).not.toHaveProperty('thinkingBudgets');
    const restarted = new ProviderRegistry();
    restarted.register(catalogRegistrations(parseProviderToml(formatProviderCatalog(catalog)))[0]!);
    const resolved = restarted.resolve(model);
    expect(
      resolveDefaultReasoning(undefined, {
        capabilities: withReasoningDefaults(resolved),
        modeMainReasoningEffort: 'medium',
      }),
    ).toEqual({ effort: 'high' });
    expect(restarted.resolve(model).binding).toEqual(original.binding);
    expect(resolved.capabilities).toEqual(original.capabilities);
  });

  it.each([
    ['', 'high'],
    ['tie_break = "lower"', 'low'],
  ])('uses the same Anthropic tie break for main and worker (%s)', (policy, expected) => {
    const toml = `version = 1
default_profile = "local/glm-5.3-flash"
[providers.local]
base_url = "http://127.0.0.1:11434/v1"
credential_ref = "none"
protocol = "anthropic"
models = ["glm-5.3-flash"]
[providers.local.model_overrides."glm-5.3-flash"]
reasoning_model = true
reasoning_efforts = ["max", "low", "high"]
thinking_budgets = { high = 6144 }
${policy}
`;
    const catalog = parseProviderToml(toml);
    const profile = selectProfile(catalog, {});
    const registry = new ProviderRegistry();
    registry.register(catalogRegistrations(catalog)[0]!);
    const resolved = registry.resolve(profileModel(profile));
    const capabilities = withReasoningDefaults(resolved);
    if (!policy) {
      expect(resolved.capabilities.responses).not.toHaveProperty('reasoningTieBreak');
      expect(profile.capabilities?.responses).not.toHaveProperty('reasoningTieBreak');
    }
    expect(capabilities.responses.thinkingBudgets).toEqual({ high: 6144 });
    expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
    expect(() => parseProviderToml(toml.replace('6144', '1000'))).toThrow();
    expect(resolveDefaultReasoning(undefined, { capabilities, modeMainReasoningEffort: 'medium' })).toEqual({
      effort: expected,
    });
    const config = resolveRunDefaults(profileModel(profile), { reasoning_effort: 'max' }, { capabilities });
    expect(
      resolveWorkerReasoning(
        {
          ...config,
          workerReasoningDefaults: { reasoning: config.responses.reasoning!, modeEffort: 'medium' },
        },
        capabilities,
      ).responses.reasoning,
    ).toEqual({ effort: expected });
  });

  it('parses and round-trips reasoning_effort, reasoning_summary, and default_reasoning_effort', () => {
    const toml = `
version = 1
default_profile = "reasoning"
workspace_tools = true

[run_defaults]
reasoning_effort = "high"
reasoning_summary = "concise"

[profiles.reasoning]
provider_id = "example-provider"
revision = "v1"
codec_version = 2
base_url = "https://api.example.com/v1"
model_id = "example-reasoning"
credential_ref = "env:SATURN_PROVIDER_API_KEY"
default_reasoning_effort = "medium"
`;
    const parsed = parseProviderToml(toml);
    expect(parsed.runDefaults?.reasoning_effort).toBe('high');
    expect(parsed.runDefaults?.reasoning_summary).toBe('concise');
    expect(parsed.profiles[0]?.defaultReasoningEffort).toBe('medium');
    expect(parseProviderToml(formatProviderCatalog(parsed))).toEqual(parsed);
  });

  it('applies explicit or automatic reasoning defaults only when the profile supports them', () => {
    const model = profileModel({
      name: 'reasoning',
      providerId: 'example-provider',
      revision: 'v1',
      codecVersion: 2,
      baseURL: 'https://api.example.com/v1',
      modelId: 'example-reasoning',
      credentialRef: 'env:SATURN_PROVIDER_API_KEY',
    });

    // Explicit run_defaults wins over profile default
    expect(
      resolveRunDefaults(
        model,
        { reasoning_effort: 'xhigh', reasoning_summary: 'concise' },
        { capabilities: reasoningCapabilities, profileReasoningEffort: 'medium' },
      ).responses,
    ).toEqual({
      storage: 'local_stateless',
      reasoning: { effort: 'xhigh', summary: 'concise' },
    });

    // Profile default used when run_defaults omits reasoning_effort
    expect(
      resolveRunDefaults(model, undefined, {
        capabilities: reasoningCapabilities,
        profileReasoningEffort: 'medium',
      }).responses,
    ).toEqual({
      storage: 'local_stateless',
      reasoning: { effort: 'medium' },
    });

    // Automatic 'high' selected when reasoningModel=true and no explicit effort is given
    expect(resolveRunDefaults(model, undefined, { capabilities: reasoningCapabilities }).responses).toEqual({
      storage: 'local_stateless',
      reasoning: { effort: 'high' },
    });

    // Safely omits reasoning on non-reasoning models even if run_defaults specifies reasoning_effort
    expect(
      resolveRunDefaults(
        model,
        { reasoning_effort: 'high', reasoning_summary: 'concise' },
        { capabilities: nonReasoningCapabilities },
      ).responses,
    ).toEqual({
      storage: 'local_stateless',
    });
  });

  it('defaults main agent to unlimited wall time while keeping subagents time-limited', () => {
    const model = profileModel({
      name: 'reasoning',
      providerId: 'example-provider',
      revision: 'v1',
      codecVersion: 2,
      baseURL: 'https://api.example.com/v1',
      modelId: 'example-reasoning',
      credentialRef: 'env:SATURN_PROVIDER_API_KEY',
    });

    const defaults = resolveRunDefaults(model);
    expect(defaults.limits.maxModelAttempts).toBe(0);
    expect(defaults.limits.maxToolCalls).toBe(0);
    expect(defaults.limits.maxSteps).toBe(0);
    expect(defaults.limits.maxTotalTokens).toBe(0);
    expect(defaults.limits.subagentMaxModelAttempts).toBe(100);
    expect(defaults.limits.wallTimeMs).toBeUndefined();
    expect(defaults.limits.subagentWallTimeMs).toBe(17 * 60_000);
    expect(defaults.limits).toMatchObject({ toolTimeoutMs: 30_000, shellTimeoutMs: 300_000 });
    const toolLimits = resolveRunDefaults(model, { tool_timeout_ms: 15_000 }).limits;
    expect(toolLimits.toolTimeoutMs).toBe(15_000);
    expect(toolLimits.shellTimeoutMs).toBeUndefined();

    const toml = `
version = 1
default_profile = "reasoning"

[run_defaults]
max_model_attempts = 0
max_tool_calls = 0
max_steps = 0
max_total_tokens = 0
subagent_max_model_attempts = 12
subagent_wall_time_ms = 120000

[modes."custom@1".plugins.custom]
allowed_tools = ["read_info", "write_cache"]
read_only_tools = ["read_info"]
auto_approve_tools = ["write_cache"]

[profiles.reasoning]
provider_id = "example-provider"
revision = "v1"
codec_version = 2
base_url = "https://api.example.com/v1"
model_id = "example-reasoning"
credential_ref = "env:SATURN_PROVIDER_API_KEY"
`;
    const parsed = parseProviderToml(toml);
    expect(parsed.runDefaults?.wall_time_ms).toBeUndefined();
    expect(parsed.runDefaults?.subagent_wall_time_ms).toBe(120000);
    expect(parsed.runDefaults?.max_model_attempts).toBe(0);
    expect(parsed.runDefaults?.subagent_max_model_attempts).toBe(12);
    expect(parsed.modes?.['custom@1']?.plugins).toEqual({
      custom: {
        allowed_tools: ['read_info', 'write_cache'],
        read_only_tools: ['read_info'],
        auto_approve_tools: ['write_cache'],
      },
    });
    expect(parseProviderToml(formatProviderCatalog(parsed))).toEqual(parsed);

    const configured = resolveRunDefaults(model, parsed.runDefaults);
    expect(configured.limits.modelTimeoutMs).toBe(300000);
    expect(configured.limits.streamIdleTimeoutMs).toBeUndefined();
    expect(configured.retry).toMatchObject({ modelMaxAttemptsPerCall: 7, baseDelayMs: 2000 });
    expect(configured.limits.wallTimeMs).toBeUndefined();
    expect(configured.limits.subagentWallTimeMs).toBe(120000);
    expect(configured.limits.subagentMaxModelAttempts).toBe(12);

    const explicit = resolveRunDefaults(model, {
      max_model_attempts: 40,
      max_tool_calls: 50,
      max_steps: 100,
      max_total_tokens: 500000,
      subagent_max_model_attempts: 0,
      wall_time_ms: 60000,
      subagent_wall_time_ms: 30000,
    });
    expect(explicit.limits.maxModelAttempts).toBe(40);
    expect(explicit.limits.maxToolCalls).toBe(50);
    expect(explicit.limits.maxSteps).toBe(100);
    expect(explicit.limits.maxTotalTokens).toBe(500000);
    expect(explicit.limits.subagentMaxModelAttempts).toBe(0);
    expect(explicit.limits.wallTimeMs).toBe(60000);
    expect(explicit.limits.subagentWallTimeMs).toBe(30000);

    // Rejects auto_approve_tools not listed in allowed_tools and top-level [plugin_tools.*]
    expect(() =>
      parseProviderToml(
        `${toml}\n[modes."custom@1".plugins.bad]\nallowed_tools = ["a"]\nauto_approve_tools = ["b"]\n`,
      ),
    ).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => parseProviderToml(`${toml}\n[plugin_tools.bad]\nallowed_tools = ["a"]\n`)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG' }),
    );
    // Rejects negative run_defaults limits
    expect(() =>
      parseProviderToml(toml.replace('max_model_attempts = 0', 'max_model_attempts = -1')),
    ).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));

    // Supports explicit 0 and 'unlimited' / null in run_defaults, while mode limits override defaults cleanly
    const unlimitedToml = parseProviderToml(`
version = 1
default_profile = "reasoning"

[run_defaults]
max_model_attempts = "unlimited"
max_steps = "unlimited"
max_total_tokens = "unlimited"
subagent_max_model_attempts = "unlimited"
wall_time_ms = "unlimited"
subagent_wall_time_ms = 0

[profiles.reasoning]
provider_id = "example-provider"
revision = "v1"
codec_version = 2
base_url = "https://api.example.com/v1"
model_id = "example-reasoning"
credential_ref = "env:SATURN_PROVIDER_API_KEY"
`);
    expect(unlimitedToml.runDefaults).toMatchObject({
      max_model_attempts: 0,
      max_steps: 0,
      max_total_tokens: 0,
      subagent_max_model_attempts: 0,
      wall_time_ms: 0,
      subagent_wall_time_ms: 0,
    });
    const resolvedUnlimited = resolveRunDefaults(model, unlimitedToml.runDefaults);
    expect(resolvedUnlimited.limits.maxModelAttempts).toBe(0);
    expect(resolvedUnlimited.limits.subagentMaxModelAttempts).toBe(0);
    expect(resolvedUnlimited.limits.wallTimeMs).toBeUndefined();
    expect(resolvedUnlimited.limits.subagentWallTimeMs).toBe(0);
  });

  it('parses, round-trips, and validates optional profile [pricing] configuration', () => {
    const toml = `
version = 1
default_profile = "priced"

[profiles.priced]
provider_id = "openai"
revision = "2"
codec_version = 2
base_url = "https://api.openai.com/v1"
model_id = "gpt-5"
credential_ref = "env:OPENAI_API_KEY"

[profiles.priced.pricing]
input_per_million = 1.25
cached_input_per_million = 0.125
output_per_million = 10
`;
    const parsed = parseProviderToml(toml);
    expect(parsed.profiles[0]?.pricing).toEqual({
      inputPerMillion: 1.25,
      cachedInputPerMillion: 0.125,
      outputPerMillion: 10,
    });
    expect(parseProviderToml(formatProviderCatalog(parsed))).toEqual(parsed);

    expect(() =>
      parseProviderToml(toml.replace('output_per_million = 10', 'output_per_million = -2')),
    ).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('supports permission_mode, worker_reasoning_effort, reasoning_effort=off, and trusted_mcp_workspaces', () => {
    const toml = `
version = 1
default_profile = "openai/gpt-5"
trusted_mcp_workspaces = ["/tmp/trusted-repo"]

[run_defaults]
permission_mode = "strict"
reasoning_effort = "off"
worker_reasoning_effort = "low"
mode_ref = "security@1"

[providers.openai]
base_url = "https://api.openai.com/v1"
credential_ref = "env:OPENAI_API_KEY"
models = ["gpt-5"]
`;
    const parsed = parseProviderToml(toml);
    expect(parsed.runDefaults).toEqual({
      permission_mode: 'strict',
      reasoning_effort: 'off',
      worker_reasoning_effort: 'low',
      mode_ref: 'security@1',
    });
    expect(parsed.trustedMcpWorkspaces).toEqual(['/tmp/trusted-repo']);
    expect(parseProviderToml(formatProviderCatalog(parsed))).toEqual(parsed);

    const runCfg = resolveRunDefaults(profileModel(parsed.profiles[0]!), parsed.runDefaults, {
      ...(parsed.profiles[0]!.capabilities ? { capabilities: parsed.profiles[0]!.capabilities } : {}),
    });
    expect(runCfg.modeRef).toBe('security@1');
    expect(runCfg.workerReasoningEffort).toBe('low');
    expect(runCfg.responses.reasoning).toBeUndefined();
  });
});
