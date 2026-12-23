import { createHash } from 'node:crypto';
import { z } from 'zod';
import { webSearchConfig } from './user-config.js';
import type { WebSearchConfig } from './user-config.js';
import { parse, stringify } from 'smol-toml';
import {
  DEFAULT_MODE_REF,
  canonicalJson,
  NO_PROVIDER_CREDENTIAL,
  RuntimeError,
  isLoopbackProviderEndpoint,
  lookupModelMetadata,
  resolveReasoningEffort,
  openCodeClientHeaders,
  providerPresetCredentialKeys,
  providerPresets,
  validateTeamConfig,
  validateWorkSubpath,
} from '@saturn-universe/core';
import {
  credentialRefSchema,
  providerBaseUrlSchema,
  providerIdSchema,
  providerModelIdSchema,
  providerModelRouteSchema,
} from '@saturn-universe/protocol';
import type {
  HostSubmitInput,
  ModeDefinition,
  ModelCapabilities,
  ModelPricing,
  ModelRef,
  ProviderProfile,
  ProviderPool,
  ProviderProtocol,
  RunConfig,
} from '@saturn-universe/core';
import { capabilities, defaultCapabilities, thinkingBudgetsSchema } from './configuration.js';
import { mcpServersSchema } from './mcp-configuration.js';
import {
  modeDefinitionsSchema,
  sandboxSnapshotExcludeSchema,
  skillDefinitionsSchema,
} from './context-extensions.js';
import { configurationTable } from './plugin-configuration.js';
import {
  configuredRunBudgetShape,
  configuredWorkerShape,
  hardLimits,
  readConfiguredWorker,
  resolveRunBudget,
  type ModeBudgetLayers,
} from './run-budget.js';
import { resolveRetryPolicy } from './runtime-tuning.js';

export { hardLimits } from './run-budget.js';

const id = z.string().trim().min(1).max(200);
const positive = z.number().int().positive().safe();
const nonnegativeNumber = z.number().nonnegative().finite();
const duplicateProfileName = 'Duplicate Provider profile name';
const pricingSchema = z.strictObject({
  input_per_million: nonnegativeNumber,
  cached_input_per_million: nonnegativeNumber.optional(),
  output_per_million: nonnegativeNumber,
});
export type ModelPricingConfig = ModelPricing;

const codecVersion = z.union([z.literal(1), z.literal(2)]);
const profile = z
  .strictObject({
    provider_id: id,
    revision: id,
    codec_version: codecVersion,
    base_url: providerBaseUrlSchema,
    connect_timeout_ms: positive.optional(),
    model_id: id,
    credential_ref: credentialRefSchema,
    default_reasoning_effort: id.optional(),
    capabilities: capabilities.optional(),
    pricing: pricingSchema.optional(),
  })
  .refine((value) => value.codec_version !== 2 || value.revision !== '1');

const runDefaults = z.strictObject({
  mode_ref: id.optional(),
  permission_mode: z.enum(['strict', 'default', 'full']).optional(),
  policy_version: id.optional(),
  tool_set_version: id.optional(),
  planner: z.enum(['auto', 'off']).optional(),
  search: z.enum(['selective', 'off']).optional(),
  reasoning_effort: id.optional(),
  worker_reasoning_effort: id.optional(),
  reasoning_summary: z.enum(['auto', 'concise', 'detailed']).optional(),
  ...configuredRunBudgetShape(hardLimits),
  model_idle_timeout_ms: positive.max(hardLimits.streamIdleTimeoutMs).optional(),
  model_total_timeout_ms: positive.max(hardLimits.requestTotalTimeoutMs).optional(),
});
const teamPresetSchema = z.strictObject({
  concurrency: positive.max(16).optional(),
  members: z
    .array(
      z.strictObject({
        id,
        parent: id,
        task: z.string().trim().min(1),
        sandbox_profile: z.enum(['default', 'readonly', 'build']).optional(),
        work_subpath: z.string().trim().min(1).max(512).optional(),
        mode_ref: id.optional(),
        ...configuredWorkerShape,
      }),
    )
    .min(1)
    .max(15),
});
const metadataSource = z.enum(['override', 'gateway', 'models.dev', 'builtin', 'default']);
const modelOverride = z.strictObject({
  metadata_sources: z
    .strictObject({
      context_window: metadataSource.optional(),
      max_output_tokens: metadataSource.optional(),
      reasoning_model: metadataSource.optional(),
      reasoning_efforts: metadataSource.optional(),
      images: metadataSource.optional(),
    })
    .optional(),
  ...providerModelRouteSchema.shape,
  connect_timeout_ms: positive.optional(),
  prompt_cache: z.boolean().optional(),
  prompt_cache_auto: z
    .strictObject({
      base_url: providerBaseUrlSchema,
      protocol: z.enum(['anthropic', 'openai-chat']),
      mode: z.enum(['off', 'anthropic-messages']),
    })
    .optional(),
  context_window: positive.optional(),
  max_output_tokens: positive.optional(),
  default_reasoning_effort: id.optional(),
  reasoning_model: z.boolean().optional(),
  reasoning_efforts: z.array(id).optional(),
  tie_break: z.enum(['higher', 'lower']).optional(),
  thinking_budgets: thinkingBudgetsSchema.optional(),
  tools: z.boolean().optional(),
  parallel_tool_calls: z.boolean().optional(),
  streaming: z.boolean().optional(),
  structured_output: z.boolean().optional(),
  images: z.boolean().optional(),
  pricing: pricingSchema.partial().optional(),
});
const strategy = z.enum(['round-robin', 'priority', 'weighted', 'least-in-flight']);
const modelPool = z.strictObject({
  strategy: strategy.optional(),
  sticky_per_session: z.boolean().optional(),
  members: z
    .array(z.strictObject({ profile: id, weight: positive.max(10000).optional() }))
    .min(2)
    .max(128),
});
const provider = z
  .strictObject({
    ...providerModelRouteSchema.shape,
    base_url: providerBaseUrlSchema,
    connect_timeout_ms: positive.optional(),
    prompt_cache: z.boolean().optional(),
    credential_ref: credentialRefSchema.optional(),
    credential_refs: z.array(credentialRefSchema).min(2).max(128).optional(),
    routing: strategy.optional(),
    sticky_per_session: z.boolean().optional(),
    models: z.union([
      z.array(providerModelIdSchema).min(1),
      configurationTable(providerModelIdSchema, modelOverride).refine(
        (models) => Object.keys(models).length > 0,
      ),
    ]),
    revision: id.optional(),
    codec_version: codecVersion.optional(),
    default_reasoning_effort: id.optional(),
    model_overrides: configurationTable(providerModelIdSchema, modelOverride).optional(),
  })
  .refine((v) =>
    v.credential_refs
      ? !v.credential_ref &&
        !v.credential_refs.includes(NO_PROVIDER_CREDENTIAL) &&
        new Set(v.credential_refs).size === v.credential_refs.length
      : !!v.credential_ref && !v.routing && v.sticky_per_session === undefined,
  )
  .refine((value) => value.codec_version !== 2 || (value.revision ?? '1') !== '1');

const catalogSchema = z.strictObject({
  version: z.literal(1),
  check_updates: z.boolean().optional(),
  default_profile: id.optional(),
  model_pools: configurationTable(providerModelIdSchema, modelPool).optional(),
  profiles: z.record(id, profile).optional(),
  providers: configurationTable(providerIdSchema, provider).optional(),
  task_profiles: z.record(id, id).optional(),
  host: z
    .strictObject({
      summary_fallback_profile: id.optional(),
      idle_timeout_ms: z.number().int().min(1).max(2147483647).optional(),
      exit_policy: z.enum(['keep_alive', 'if_idle', 'shutdown']).optional(),
      model_admission: z
        .union([
          z.literal(false),
          z.strictObject({
            member_limit: z.number().int().positive().safe().optional(),
            group_limit: z.number().int().positive().safe().optional(),
          }),
        ])
        .optional(),
    })
    .optional(),
  run_defaults: runDefaults.optional(),
  workspace_tools: z.boolean().optional(),
  sandbox: z.strictObject({ snapshot_exclude: sandboxSnapshotExcludeSchema.optional() }).optional(),
  web_search: webSearchConfig.optional(),
  mcp_servers: mcpServersSchema.optional(),
  trusted_mcp_workspaces: z.array(z.string().trim().min(1).max(4096)).max(256).optional(),
  modes: modeDefinitionsSchema.optional(),
  skills: skillDefinitionsSchema.optional(),
  team_presets: z.record(id, teamPresetSchema).optional(),
  counter: z
    .strictObject({
      approval: z.enum(['allow', 'ask', 'deny']),
      reconcile: z.boolean().optional(),
      holdAfterApply: z.boolean().optional(),
    })
    .optional(),
});
export interface ProviderProfileConfig {
  readonly metadataSources?: import('@saturn-universe/protocol').HostProfileSummary['metadataSources'];
  readonly pool?: ProviderPool;
  readonly name: string;
  readonly providerId: string;
  readonly revision: string;
  readonly codecVersion: 1 | 2;
  readonly baseURL: string;
  readonly connectTimeoutMs?: number;
  readonly promptCache?: ProviderProfile['promptCache'];
  readonly modelId: string;
  readonly protocol?: ProviderProtocol;
  readonly credentialRef: string;
  readonly defaultReasoningEffort?: string;
  readonly capabilities?: ModelCapabilities;
  readonly pricing?: ModelPricingConfig;
  readonly pricingSource?: 'builtin';
}
export interface ProviderCatalog {
  readonly modelPools?: Record<string, z.output<typeof modelPool>>;
  readonly profiles: readonly ProviderProfileConfig[];
  readonly defaultProfile?: string;
  readonly providers?: Readonly<Record<string, z.output<typeof provider>>>;
  readonly taskProfiles: Readonly<Record<string, string>>;
  readonly checkUpdates?: boolean;
  readonly summaryFallbackProfile?: string;
  readonly idleTimeoutMs?: number;
  readonly exitPolicy?: 'keep_alive' | 'if_idle' | 'shutdown';
  readonly modelAdmission?:
    | false
    | { readonly member_limit?: number | undefined; readonly group_limit?: number | undefined };
  readonly runDefaults?: z.output<typeof runDefaults>;
  readonly workspaceTools?: boolean;
  readonly sandboxSnapshotExclude?: readonly string[];
  readonly webSearch?: WebSearchConfig;
  readonly mcpServers?: z.output<typeof mcpServersSchema>;
  readonly trustedMcpWorkspaces?: readonly string[];
  readonly modes?: z.output<typeof modeDefinitionsSchema>;
  readonly skills?: z.output<typeof skillDefinitionsSchema>;
  readonly teamPresets?: Readonly<Record<string, z.output<typeof teamPresetSchema>>>;
  readonly counter?: z.output<typeof catalogSchema>['counter'];
}

export function environmentProvider(
  catalog: ProviderCatalog | undefined,
  env: NodeJS.ProcessEnv,
): ProviderProfileConfig | undefined {
  const {
    SATURN_PROVIDER_BASE_URL: baseURL,
    SATURN_PROVIDER_PROTOCOL: protocol,
    SATURN_PROVIDER_MODEL: model,
    SATURN_PROVIDER_CREDENTIAL_REF: credentialRef,
    SATURN_PROVIDER_PROFILE: profileName,
  } = env;
  if (baseURL === undefined && protocol === undefined && model === undefined && credentialRef === undefined)
    return undefined;

  const selection = profileName ?? catalog?.defaultProfile;
  const base = catalog?.profiles.find(({ name }) => name === selection);
  const endpoint = providerBaseUrlSchema.safeParse(baseURL ?? base?.baseURL);
  const inheritedCredential =
    endpoint.success && base && new URL(endpoint.data).origin === new URL(base.baseURL).origin
      ? base.credentialRef
      : undefined;
  const preset = endpoint.success
    ? (providerPresets.find(({ defaultBaseUrl }) => defaultBaseUrl === endpoint.data) ??
      providerPresets.find(
        ({ defaultBaseUrl, standardEnvKey }) =>
          standardEnvKey &&
          defaultBaseUrl &&
          new URL(defaultBaseUrl).origin === new URL(endpoint.data).origin,
      ))
    : undefined;
  const presetKey = preset && providerPresetCredentialKeys(preset).find((key) => env[key]?.trim());
  const modelId = providerModelIdSchema.safeParse(model ?? base?.modelId);
  const route = provider.safeParse({
    base_url: baseURL ?? base?.baseURL,
    protocol: protocol ?? (base ? (base.protocol ?? 'openai-responses') : undefined),
    models: [model ?? base?.modelId],
    credential_ref:
      credentialRef ??
      (env.SATURN_PROVIDER_API_KEY?.trim() ? 'env:SATURN_PROVIDER_API_KEY' : undefined) ??
      inheritedCredential ??
      (presetKey ? `env:${presetKey}` : undefined) ??
      'env:SATURN_PROVIDER_API_KEY',
  });
  if (
    !modelId.success ||
    !route.success ||
    !route.data.protocol ||
    (profileName !== undefined && !base && catalog?.profiles.length)
  )
    throw invalid(
      'Invalid environment Provider settings. Check SATURN_PROVIDER_BASE_URL, SATURN_PROVIDER_PROTOCOL, SATURN_PROVIDER_MODEL, SATURN_PROVIDER_CREDENTIAL_REF and SATURN_PROVIDER_PROFILE',
    );

  const revision = createHash('sha256')
    .update(
      JSON.stringify([route.data.base_url, route.data.protocol, route.data.credential_ref, modelId.data]),
    )
    .digest('hex');
  const providerId = 'saturn-environment';
  const name = `environment@${revision.slice(0, 12)}`;
  const generated = expandProfile(providerId, modelId.data, { ...route.data, revision }, name);
  const keepModelDefaults =
    base?.modelId === modelId.data && (base.protocol ?? 'openai-responses') === route.data.protocol;
  if (catalog?.profiles.some((profile) => profile.name === name || profile.providerId === providerId))
    throw invalid('Environment Provider conflicts with a configured profile');
  return {
    ...generated,
    ...(keepModelDefaults && base.capabilities ? { capabilities: base.capabilities } : {}),
    ...(keepModelDefaults && base.defaultReasoningEffort
      ? { defaultReasoningEffort: base.defaultReasoningEffort }
      : {}),
  };
}

export class ProviderConfigError extends RuntimeError {
  constructor(
    readonly source: 'user' | 'workspace' | 'explicit',
    readonly field: string,
    readonly hint: string,
  ) {
    super('INVALID_CONFIG', source + ' config.toml · ' + field + ' · ' + hint);
  }
}
type CatalogRead = {
  source: 'user' | 'workspace' | 'explicit';
  purpose: 'list' | 'write' | { discover: string };
};

function catalogProblem(options: CatalogRead, path: readonly PropertyKey[]) {
  const top = String(path[0] ?? '');
  const section = Object.hasOwn(catalogSchema.shape, top) ? top : 'config';
  // Never copy untrusted provider IDs, dynamic keys, input values or parser messages.
  if (
    section === 'modes' &&
    path[2] === 'sandbox' &&
    path[3] === 'readonly_mounts' &&
    typeof path[4] === 'number' &&
    path[5] === 'container_path'
  ) {
    const mode = String(path[1]);
    const label = /^[a-z][a-z0-9_-]{0,31}@\d{1,5}$/.test(mode) ? mode : '*';
    return new ProviderConfigError(
      options.source,
      'modes."' + label + '".sandbox.readonly_mounts[' + path[4] + '].container_path',
      '请使用 /readonly/ 下的绝对路径，不能包含 ..。',
    );
  }
  const key = path.at(-1);
  const field =
    typeof key === 'string' &&
    [
      'base_url',
      'credential_ref',
      'credential_refs',
      'models',
      'model_id',
      'protocol',
      'members',
      'profile',
    ].includes(key)
      ? section + '.*.' + key
      : section;
  return new ProviderConfigError(options.source, field, '请检查配置字段、模型引用与默认模型。');
}

export function parseProviderCatalog(value: unknown, options?: CatalogRead): ProviderCatalog {
  // Read-only provider views never activate Modes. Keep all routing and pool validation.
  const input =
    options?.purpose === 'list' && value && typeof value === 'object' && Object.hasOwn(value, 'modes')
      ? { ...value, modes: {} }
      : value;
  const parsed = catalogSchema.safeParse(input);
  if (!parsed.success)
    throw options ? catalogProblem(options, parsed.error.issues[0]?.path ?? []) : invalid();
  const data = parsed.data;
  for (const preset of Object.values(data.team_presets ?? {})) {
    validateTeamConfig({
      ...(preset.concurrency !== undefined ? { concurrency: preset.concurrency } : {}),
      members: preset.members.map((m) => ({
        id: m.id,
        parent: m.parent,
        task: m.task,
        ...(m.sandbox_profile ? { sandboxProfile: m.sandbox_profile } : {}),
        ...(m.work_subpath ? { workSubpath: validateWorkSubpath(m.work_subpath) } : {}),
        ...(m.mode_ref !== undefined ? { modeRef: m.mode_ref } : {}),
        ...readConfiguredWorker(m),
      })),
    });
  }
  const profiles = Object.entries(data.profiles ?? {}).map(([name, value]): ProviderProfileConfig => {
    return {
      name,
      providerId: value.provider_id,
      revision: value.revision,
      codecVersion: value.codec_version,
      baseURL: value.base_url,
      ...(value.connect_timeout_ms !== undefined ? { connectTimeoutMs: value.connect_timeout_ms } : {}),
      modelId: value.model_id,
      credentialRef: value.credential_ref,
      ...(value.default_reasoning_effort ? { defaultReasoningEffort: value.default_reasoning_effort } : {}),
      ...(value.capabilities ? { capabilities: value.capabilities } : {}),
      ...(value.pricing
        ? {
            pricing: {
              inputPerMillion: value.pricing.input_per_million,
              ...(value.pricing.cached_input_per_million !== undefined
                ? { cachedInputPerMillion: value.pricing.cached_input_per_million }
                : {}),
              outputPerMillion: value.pricing.output_per_million,
            },
          }
        : {}),
    };
  });
  for (const [providerId, value] of Object.entries(data.providers ?? {})) {
    const models = Array.isArray(value.models) ? value.models : Object.keys(value.models);
    if (
      `${providerId}@${value.revision ?? '1'}`.length > 200 ||
      Object.keys(value.model_overrides ?? {}).some((model) => !models.includes(model))
    )
      throw invalid();
    for (const modelId of models)
      profiles.push(
        expandProfile(
          providerId,
          modelId,
          value,
          undefined,
          options?.source === 'user' &&
            typeof options.purpose === 'object' &&
            options.purpose.discover === providerId,
        ),
      );
  }
  const byName = new Map(profiles.map((p) => [p.name, p]));
  for (const [modelId, config] of Object.entries(data.model_pools ?? {})) {
    const name = 'pool/' + modelId;
    if (
      name.length > 200 ||
      profiles.some((p) => p.providerId === 'pool' && !p.pool) ||
      Object.hasOwn(data.providers ?? {}, 'pool')
    )
      throw invalid();
    const first = byName.get(config.members[0]!.profile);
    if (!first) throw invalid();
    let common = first.capabilities ?? defaultCapabilities;
    const members = config.members.flatMap((m) => {
      const p = byName.get(m.profile);
      if (
        !p ||
        p.codecVersion !== first.codecVersion ||
        (p.protocol ?? 'openai-responses') !== (first.protocol ?? 'openai-responses') ||
        p.promptCache !== first.promptCache ||
        p.credentialRef === NO_PROVIDER_CREDENTIAL
      )
        throw invalid();
      const caps = p.capabilities ?? defaultCapabilities;
      const { parallelToolCallsParameter: parallel, ...response } = caps.responses;
      const { parallelToolCallsParameter: sharedParallel, ...sharedResponse } = common.responses;
      if (canonicalJson(response) !== canonicalJson(sharedResponse)) throw invalid();
      common = {
        contextWindow: Math.min(common.contextWindow, caps.contextWindow),
        maxOutputTokens: Math.min(common.maxOutputTokens, caps.maxOutputTokens),
        tools: common.tools && caps.tools,
        parallelToolCalls: common.parallelToolCalls && caps.parallelToolCalls,
        structuredOutput: common.structuredOutput && caps.structuredOutput,
        streaming: common.streaming && caps.streaming,
        images: common.images && caps.images,
        files: common.files && caps.files,
        responses: { ...sharedResponse, parallelToolCallsParameter: parallel && sharedParallel },
      };
      return (
        p.pool?.members ?? [
          {
            providerId: p.providerId,
            modelId: p.modelId,
            baseURL: p.baseURL,
            apiKeyRef: p.credentialRef,
            ...(p.connectTimeoutMs !== undefined ? { connectTimeoutMs: p.connectTimeoutMs } : {}),
          },
        ]
      ).map((member) => ({ ...member, weight: m.weight ?? 1 }));
    });
    if (
      members.length > 128 ||
      new Set(members.map((m) => JSON.stringify([m.baseURL, m.modelId, m.apiKeyRef]))).size !== members.length
    )
      throw invalid();
    const pool = {
      members,
      strategy: config.strategy ?? 'round-robin',
      stickyPerSession: config.sticky_per_session ?? false,
    };
    const { pricing, pricingSource: _pricingSource, metadataSources: _metadataSources, ...base } = first;
    const samePrice = config.members.every(
      (m) => canonicalJson(byName.get(m.profile)?.pricing ?? null) === canonicalJson(pricing ?? null),
    );
    profiles.push({
      ...base,
      ...(samePrice && pricing ? { pricing } : {}),
      name,
      providerId: 'pool',
      modelId,
      capabilities: common,
      protocol: first.protocol ?? 'openai-responses',
      revision: createHash('sha256')
        .update(JSON.stringify([modelId, pool, config.members.map((m) => byName.get(m.profile)?.revision)]))
        .digest('hex')
        .slice(0, 24),
      pool,
    });
  }
  if (
    !data.providers &&
    !data.profiles &&
    !data.modes &&
    !data.sandbox &&
    !data.host?.exit_policy &&
    data.host?.idle_timeout_ms === undefined &&
    data.host?.model_admission === undefined
  )
    throw invalid();
  const names = new Set<string>();
  const identities = new Set<string>();
  const revisions = new Map<string, string>();
  for (const p of profiles) {
    if (names.has(p.name)) throw invalid(duplicateProfileName);
    names.add(p.name);
    const identity = JSON.stringify([p.providerId, p.revision, p.modelId, p.codecVersion]);
    if (identities.has(identity)) throw invalid();
    identities.add(identity);
    const revisionRef = `${p.providerId}@${p.revision}`;
    const route = providerRoute(p, data.providers);
    validateProviderCredential(p.credentialRef, route.baseURL);
    validateProviderCredential(p.credentialRef, p.baseURL);
    const binding = JSON.stringify([route.baseURL, p.credentialRef, p.codecVersion, route.protocol]);
    if (revisions.has(revisionRef) && revisions.get(revisionRef) !== binding) throw invalid();
    revisions.set(revisionRef, binding);
  }
  if (
    (profiles.length
      ? !data.default_profile || !names.has(data.default_profile)
      : data.default_profile !== undefined) ||
    (data.host?.summary_fallback_profile !== undefined && !names.has(data.host.summary_fallback_profile)) ||
    Object.values(data.task_profiles ?? {}).some((name) => !names.has(name))
  )
    throw invalid();

  const result: ProviderCatalog = {
    profiles,
    ...(data.default_profile ? { defaultProfile: data.default_profile } : {}),
    ...(data.model_pools ? { modelPools: data.model_pools } : {}),
    ...(data.providers ? { providers: data.providers } : {}),
    taskProfiles: data.task_profiles ?? {},
    ...(data.check_updates === undefined ? {} : { checkUpdates: data.check_updates }),
    ...(data.host?.summary_fallback_profile && {
      summaryFallbackProfile: data.host.summary_fallback_profile,
    }),
    ...(data.host?.idle_timeout_ms !== undefined ? { idleTimeoutMs: data.host.idle_timeout_ms } : {}),
    ...(data.host?.exit_policy ? { exitPolicy: data.host.exit_policy } : {}),
    ...(data.host?.model_admission !== undefined ? { modelAdmission: data.host.model_admission } : {}),
    ...(data.run_defaults ? { runDefaults: data.run_defaults } : {}),
    ...(data.workspace_tools === undefined ? {} : { workspaceTools: data.workspace_tools }),
    ...(data.sandbox?.snapshot_exclude === undefined
      ? {}
      : { sandboxSnapshotExclude: data.sandbox.snapshot_exclude }),
    ...(data.web_search ? { webSearch: data.web_search } : {}),
    ...(data.mcp_servers ? { mcpServers: data.mcp_servers } : {}),
    ...(data.trusted_mcp_workspaces ? { trustedMcpWorkspaces: data.trusted_mcp_workspaces } : {}),
    ...(data.modes ? { modes: data.modes } : {}),
    ...(data.skills ? { skills: data.skills } : {}),
    ...(data.team_presets ? { teamPresets: data.team_presets } : {}),
    ...(data.counter ? { counter: data.counter } : {}),
  };
  return result;
}

function validateProviderCredential(ref: string, baseURL: string) {
  if (ref === NO_PROVIDER_CREDENTIAL && !isLoopbackProviderEndpoint(baseURL))
    throw invalid('Credential-free Provider endpoints must use localhost or a loopback IP address');
}
function expandProfile(
  providerId: string,
  modelId: string,
  value: z.output<typeof provider>,
  name = `${providerId}/${modelId}`,
  discovering = false,
): ProviderProfileConfig {
  if (name.length > 200) throw invalid();
  const model = lookupModelMetadata(modelId);
  const legacy = value.model_overrides;
  const models = Array.isArray(value.models) ? undefined : value.models;
  const override = {
    ...(legacy && Object.hasOwn(legacy, modelId) ? legacy[modelId] : {}),
    ...(models && Object.hasOwn(models, modelId) ? models[modelId] : {}),
  };
  const reasoningModel =
    override?.reasoning_model ?? model?.reasoningModel ?? Boolean(override?.reasoning_efforts?.length);
  const tools = override?.tools ?? model?.tools ?? defaultCapabilities.tools;
  const parallelToolCalls =
    override?.parallel_tool_calls ??
    (tools && (model?.parallelToolCalls ?? defaultCapabilities.parallelToolCalls));
  const protocol = override.protocol ?? value.protocol ?? 'openai-responses';
  const input = override?.pricing?.input_per_million ?? model?.pricing.inputPerMillion;
  const output = override?.pricing?.output_per_million ?? model?.pricing.outputPerMillion;
  const cached = override?.pricing?.cached_input_per_million ?? model?.pricing.cachedInputPerMillion;
  // Rediscovery may fill the missing price for this provider. Final validation is always strict.
  if (!discovering && override?.pricing && (input === undefined || output === undefined)) throw invalid();
  const effort = override?.default_reasoning_effort ?? value.default_reasoning_effort;
  const connectTimeoutMs = override.connect_timeout_ms ?? value.connect_timeout_ms;
  const baseURL = override.base_url ?? value.base_url;
  const credentialRef = value.credential_ref ?? value.credential_refs![0]!;
  validateProviderCredential(credentialRef, baseURL);
  const detected = override.prompt_cache_auto;
  const automatic =
    detected?.base_url === baseURL && detected.protocol === protocol
      ? detected.mode === 'off'
        ? false
        : protocol === 'anthropic'
          ? detected.mode
          : undefined
      : undefined;
  const promptCache = override.prompt_cache ?? value.prompt_cache ?? automatic;
  const source = (
    key: 'context_window' | 'max_output_tokens' | 'reasoning_model' | 'reasoning_efforts' | 'images',
  ) =>
    override[key] !== undefined
      ? (override.metadata_sources?.[key] ?? 'override')
      : model
        ? 'builtin'
        : 'default';
  const metadataSources = {
    contextWindow: source('context_window'),
    maxOutputTokens: source('max_output_tokens'),
    images: source('images'),
    reasoningModel:
      override.reasoning_model === undefined && !model && override.reasoning_efforts?.length
        ? source('reasoning_efforts')
        : source('reasoning_model'),
    reasoningEfforts: source('reasoning_efforts'),
  };
  return {
    name,
    providerId,
    metadataSources,
    revision: value.revision ?? '1',
    // Keep existing bindings on v1. Responses wire capture handles provider-specific reasoning fields.
    codecVersion: value.codec_version ?? 1,
    baseURL,
    ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
    ...(promptCache !== undefined ? { promptCache } : {}),
    modelId,
    credentialRef,
    ...(value.credential_refs
      ? {
          pool: {
            strategy: value.routing ?? 'round-robin',
            stickyPerSession: value.sticky_per_session ?? false,
            members: value.credential_refs.map((apiKeyRef) => ({
              providerId,
              modelId,
              baseURL,
              apiKeyRef,
              weight: 1,
              ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
            })),
          },
        }
      : {}),
    protocol,
    ...(effort ? { defaultReasoningEffort: effort } : {}),
    capabilities: {
      ...defaultCapabilities,
      contextWindow: override?.context_window ?? model?.contextWindow ?? defaultCapabilities.contextWindow,
      maxOutputTokens:
        override?.max_output_tokens ?? model?.maxOutputTokens ?? defaultCapabilities.maxOutputTokens,
      tools,
      parallelToolCalls,
      streaming: override?.streaming ?? model?.streaming ?? defaultCapabilities.streaming,
      structuredOutput: override.structured_output ?? defaultCapabilities.structuredOutput,
      images: override?.images ?? model?.images ?? defaultCapabilities.images,
      responses: {
        ...defaultCapabilities.responses,
        reasoningModel,
        ...(override.tie_break ? { reasoningTieBreak: override.tie_break } : {}),
        ...(override.thinking_budgets ? { thinkingBudgets: override.thinking_budgets } : {}),
        reasoningEfforts: reasoningModel
          ? (override?.reasoning_efforts ?? model?.reasoningEfforts ?? [])
          : [],
        parallelToolCallsParameter: protocol !== 'gemini' && parallelToolCalls,
      },
    },
    ...(input !== undefined && output !== undefined
      ? {
          pricing: {
            inputPerMillion: input,
            outputPerMillion: output,
            ...(cached === undefined ? {} : { cachedInputPerMillion: cached }),
          },
          ...(model && !Object.keys(override?.pricing ?? {}).length
            ? { pricingSource: 'builtin' as const }
            : {}),
        }
      : {}),
  };
}

export function parseProviderToml(text: string, options?: CatalogRead): ProviderCatalog {
  let value;
  try {
    value = parse(text);
  } catch (error) {
    if (!options) throw invalid();
    const loc = error as { line?: number; column?: number };
    const position =
      Number.isSafeInteger(loc.line) && Number.isSafeInteger(loc.column)
        ? '第 ' + loc.line + ' 行第 ' + loc.column + ' 列，'
        : '';
    throw new ProviderConfigError(options.source, 'TOML', position + '请检查 TOML 语法。');
  }
  try {
    return parseProviderCatalog(value, options);
  } catch (error) {
    if (error instanceof ProviderConfigError) throw error;
    if (options) throw catalogProblem(options, []);
    if (error instanceof RuntimeError && error.message === duplicateProfileName) throw error;
    throw invalid();
  }
}
export function formatProviderCatalog(catalog: ProviderCatalog): string {
  const profiles = Object.fromEntries(
    catalog.profiles
      .filter((p) => p.protocol === undefined)
      .map((p) => [
        p.name,
        {
          provider_id: p.providerId,
          revision: p.revision,
          codec_version: p.codecVersion,
          base_url: p.baseURL,
          ...(p.connectTimeoutMs !== undefined ? { connect_timeout_ms: p.connectTimeoutMs } : {}),
          model_id: p.modelId,
          credential_ref: p.credentialRef,
          ...(p.defaultReasoningEffort ? { default_reasoning_effort: p.defaultReasoningEffort } : {}),
          ...(p.capabilities ? { capabilities: p.capabilities } : {}),
          ...(p.pricing
            ? {
                pricing: {
                  input_per_million: p.pricing.inputPerMillion,
                  ...(p.pricing.cachedInputPerMillion !== undefined
                    ? { cached_input_per_million: p.pricing.cachedInputPerMillion }
                    : {}),
                  output_per_million: p.pricing.outputPerMillion,
                },
              }
            : {}),
        },
      ]),
  );
  return stringify({
    version: 1,
    ...(catalog.defaultProfile === undefined ? {} : { default_profile: catalog.defaultProfile }),
    ...(catalog.modelPools ? { model_pools: catalog.modelPools } : {}),
    ...(catalog.providers ? { providers: catalog.providers } : {}),
    ...(!catalog.providers || Object.keys(profiles).length ? { profiles } : {}),
    task_profiles: catalog.taskProfiles,
    ...(catalog.checkUpdates === undefined ? {} : { check_updates: catalog.checkUpdates }),
    ...(catalog.exitPolicy ||
    catalog.summaryFallbackProfile ||
    catalog.idleTimeoutMs !== undefined ||
    catalog.modelAdmission !== undefined
      ? {
          host: {
            ...(catalog.summaryFallbackProfile && {
              summary_fallback_profile: catalog.summaryFallbackProfile,
            }),
            ...(catalog.idleTimeoutMs !== undefined ? { idle_timeout_ms: catalog.idleTimeoutMs } : {}),
            ...(catalog.exitPolicy ? { exit_policy: catalog.exitPolicy } : {}),
            ...(catalog.modelAdmission !== undefined ? { model_admission: catalog.modelAdmission } : {}),
          },
        }
      : {}),
    ...(catalog.runDefaults ? { run_defaults: catalog.runDefaults } : {}),
    ...(catalog.workspaceTools === undefined ? {} : { workspace_tools: catalog.workspaceTools }),
    ...(catalog.sandboxSnapshotExclude === undefined
      ? {}
      : { sandbox: { snapshot_exclude: [...catalog.sandboxSnapshotExclude] } }),
    ...(catalog.webSearch ? { web_search: catalog.webSearch } : {}),
    ...(catalog.mcpServers ? { mcp_servers: catalog.mcpServers } : {}),
    ...(catalog.trustedMcpWorkspaces ? { trusted_mcp_workspaces: [...catalog.trustedMcpWorkspaces] } : {}),
    ...(catalog.modes ? { modes: catalog.modes } : {}),
    ...(catalog.skills ? { skills: catalog.skills } : {}),
    ...(catalog.teamPresets ? { team_presets: catalog.teamPresets } : {}),
    ...(catalog.counter ? { counter: catalog.counter } : {}),
  });
}
export const profileModel = (p: ProviderProfileConfig): ModelRef => ({
  providerId: p.providerId,
  modelId: p.modelId,
  profileRef: `${p.providerId}@${p.revision}`,
});
function providerRoute(p: ProviderProfileConfig, providers: ProviderCatalog['providers']) {
  const layered =
    p.protocol && providers && Object.hasOwn(providers, p.providerId) ? providers[p.providerId] : undefined;
  return {
    baseURL: layered?.base_url ?? p.baseURL,
    protocol: (layered ? layered.protocol : p.protocol) ?? 'openai-responses',
  };
}

export function catalogRegistrations(catalog: ProviderCatalog): ProviderProfile[] {
  const groups = new Map<string, ProviderProfile>();
  for (const p of catalog.profiles) {
    const ref = profileModel(p).profileRef;
    const route = providerRoute(p, catalog.providers);
    const modelRoute = {
      ...(p.pool ? { pool: p.pool } : {}),
      ...(p.protocol && p.protocol !== route.protocol ? { protocol: p.protocol } : {}),
      ...(p.baseURL !== route.baseURL ? { baseURL: p.baseURL } : {}),
      ...(p.connectTimeoutMs !== undefined ? { connectTimeoutMs: p.connectTimeoutMs } : {}),
      ...(p.promptCache !== undefined ? { promptCache: p.promptCache } : {}),
    };
    const previous = groups.get(ref);
    const modelRoutes = {
      ...previous?.modelRoutes,
      ...(Object.keys(modelRoute).length ? { [p.modelId]: modelRoute } : {}),
    };
    const entry: ProviderProfile = {
      id: p.providerId,
      revision: p.revision,
      ...route,
      apiKeyRef: p.credentialRef,
      headers: providerPresets.some((preset) => preset.id === p.providerId && preset.openCodeModelsUrl)
        ? { 'x-opencode-client': { kind: 'literal', value: openCodeClientHeaders['x-opencode-client'] } }
        : {},
      credentialScopeRef: p.credentialRef,
      codecId: 'saturn-responses',
      codecVersion: p.codecVersion,
      models: { ...previous?.models, [p.modelId]: p.capabilities ?? defaultCapabilities },
      ...(Object.keys(modelRoutes).length ? { modelRoutes } : {}),
    };
    groups.set(ref, entry);
  }
  return [...groups.values()];
}
export function selectProfile(
  catalog: ProviderCatalog,
  selection: { model?: ModelRef; profile?: string; entryProfile?: string; taskProfile?: string },
): ProviderProfileConfig {
  if (
    (selection.profile && selection.model) ||
    (selection.profile && selection.taskProfile) ||
    (selection.model && selection.taskProfile)
  )
    throw invalid();
  if (selection.taskProfile && !Object.hasOwn(catalog.taskProfiles, selection.taskProfile)) throw invalid();
  if (
    selection.entryProfile !== undefined &&
    !catalog.profiles.some((p) => p.name === selection.entryProfile)
  )
    throw invalid();
  const explicit = selection.profile;
  const model = selection.model;
  const byModel =
    model &&
    catalog.profiles.find((p) => {
      const ref = profileModel(p);
      return (
        ref.providerId === model.providerId &&
        ref.modelId === model.modelId &&
        ref.profileRef === model.profileRef
      );
    });
  if (model && !byModel) throw invalid();
  const name =
    explicit ??
    (model
      ? byModel!.name
      : ((selection.taskProfile ? catalog.taskProfiles[selection.taskProfile] : undefined) ??
        selection.entryProfile ??
        catalog.defaultProfile));
  const selected = catalog.profiles.find((p) => p.name === name);
  if (!selected || (model && selected !== byModel)) throw invalid();
  return selected;
}
export interface ResolveRunDefaultsOptions {
  readonly capabilities?: ModelCapabilities;
  readonly profileReasoningEffort?: string;
  readonly modeBudget?: ModeBudgetLayers;
  readonly modeRuntime?: Pick<ModeDefinition, 'retry' | 'compaction'>;
  readonly overrides?: Pick<NonNullable<HostSubmitInput['config']>, 'limits' | 'retry' | 'compaction'>;
}

export function resolveRunDefaults(
  model: ModelRef,
  defaults?: ProviderCatalog['runDefaults'],
  options?: ResolveRunDefaultsOptions,
): RunConfig {
  const reasoning = resolveDefaultReasoning(defaults, options);
  const limits = resolveRunBudget(
    defaults && {
      ...defaults,
      stream_idle_timeout_ms: defaults.stream_idle_timeout_ms ?? defaults.model_idle_timeout_ms,
      request_total_timeout_ms: defaults.request_total_timeout_ms ?? defaults.model_total_timeout_ms,
    },
    options?.modeBudget,
    options?.overrides?.limits,
  );
  const modeCompaction = options?.modeRuntime?.compaction;
  const explicitCompaction = options?.overrides?.compaction;
  return {
    model,
    modeRef: defaults?.mode_ref ?? DEFAULT_MODE_REF,
    policyVersion: defaults?.policy_version ?? '1',
    toolSetVersion: defaults?.tool_set_version ?? '1',
    ...(defaults?.search ? { search: { mode: defaults.search } } : {}),
    ...(defaults?.worker_reasoning_effort ? { workerReasoningEffort: defaults.worker_reasoning_effort } : {}),
    responses: {
      storage: 'local_stateless',
      ...(reasoning ? { reasoning } : {}),
    },
    limits,
    retry: resolveRetryPolicy(options?.modeRuntime?.retry, options?.overrides?.retry),
    ...(modeCompaction || explicitCompaction
      ? { compaction: { ...modeCompaction, ...explicitCompaction } }
      : {}),
  };
}

// Apply protocol defaults only while choosing an effort. Materializing them in
// a catalog would change saved provider snapshots and the binding digest.
export function reasoningCapabilities({
  capabilities,
  profile,
}: {
  capabilities: ModelCapabilities;
  profile: Pick<ProviderProfile, 'protocol'>;
}): ModelCapabilities {
  const { responses } = capabilities;
  if (profile.protocol !== 'anthropic' || responses.reasoningTieBreak) return capabilities;
  return { ...capabilities, responses: { ...responses, reasoningTieBreak: 'higher' } };
}

export function resolveWorkerReasoning(config: RunConfig, capabilities?: ModelCapabilities): RunConfig {
  const defaults = config.workerReasoningDefaults;
  const effort =
    (defaults?.explicitEffort ? undefined : defaults?.modeEffort) ?? config.workerReasoningEffort;
  if (!effort && !defaults && !config.reasoningResolution) return config;
  const { reasoning, ...restResponses } = config.responses;
  const fallback = defaults ? defaults.reasoning : reasoning;
  const baseResponses = { ...restResponses, ...(fallback ? { reasoning: fallback } : {}) };
  const responses = capabilities?.responses;
  const finish = (chosen: RunConfig['responses']): RunConfig => ({
    ...config,
    responses: chosen,
    ...(config.reasoningResolution && {
      reasoningResolution: {
        role: 'worker',
        source: defaults?.explicitEffort
          ? 'explicit'
          : defaults?.modeEffort
            ? 'mode'
            : config.workerReasoningEffort
              ? 'run_defaults'
              : 'inherited',
        ...(effort || fallback?.effort ? { requested: effort ?? fallback!.effort! } : {}),
        supported: responses?.reasoningEfforts ?? config.reasoningResolution.supported,
        ...(chosen.reasoning?.effort && { effective: chosen.reasoning.effort }),
      },
    }),
  });
  if (effort === 'off' || effort === 'none') return finish(restResponses);
  const effective = responses?.reasoningModel
    ? resolveReasoningEffort(effort, responses.reasoningEfforts, responses.reasoningTieBreak)
    : undefined;
  if (!effective) return finish(baseResponses);
  return finish({ ...baseResponses, reasoning: { ...fallback, effort: effective } });
}

export function resolveDefaultReasoning(
  defaults?: ProviderCatalog['runDefaults'],
  options?: Pick<ResolveRunDefaultsOptions, 'capabilities' | 'profileReasoningEffort'> & {
    readonly modeMainReasoningEffort?: string;
  },
): RunConfig['responses']['reasoning'] | undefined {
  const caps = options?.capabilities?.responses;
  if (!caps?.reasoningModel) return undefined;
  const supportedEfforts = caps.reasoningEfforts;
  const requestedEffort =
    options?.modeMainReasoningEffort ?? defaults?.reasoning_effort ?? options?.profileReasoningEffort;
  if (requestedEffort === 'off' || requestedEffort === 'none') return undefined;
  const effort = requestedEffort
    ? resolveReasoningEffort(requestedEffort, supportedEfforts, caps.reasoningTieBreak)
    : supportedEfforts.length > 0
      ? supportedEfforts.includes('high')
        ? 'high'
        : supportedEfforts.includes('medium')
          ? 'medium'
          : supportedEfforts[0]
      : undefined;
  const summary =
    defaults?.reasoning_summary && caps.reasoningSummary ? defaults.reasoning_summary : undefined;
  if (!effort && !summary) return undefined;
  return {
    ...(effort ? { effort } : {}),
    ...(summary ? { summary } : {}),
  };
}
function invalid(message = 'Invalid Provider configuration or selection'): RuntimeError {
  return new RuntimeError('INVALID_CONFIG', message);
}
