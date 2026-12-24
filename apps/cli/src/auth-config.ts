import { readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { parse, stringify, type TomlTable } from 'smol-toml';
import {
  credentialRefSchema,
  isLoopbackProviderEndpoint,
  lookupModelMetadata,
  NO_PROVIDER_CREDENTIAL,
  normalizeProviderBaseUrl,
  normalizeProviderProtocol,
  parseDotenvText,
  providerCredentialKey,
  providerModelRouteSchema,
  providerPresets,
  subscriptionGateway,
  resolveCredentialMap,
  saturnHomeDir,
  userAuthCredentialsPath,
  userConfigPath,
  workspaceEnvPath,
  workspaceConfigPath,
  type ProviderProtocol,
} from '@saturn-universe/protocol';
import { AuthError } from './cli-diagnostics.js';
import {
  glmPlan,
  glmModels,
  withGlmDefaults,
  subscriptionProtocol,
  type DiscoveredModel,
} from './provider-discovery.js';
import { atomicWriteText } from './config-file.js';
import { withUserConfigLock } from './config-lock.js';

interface LoginConfig {
  readonly checkSnapshot?: (id?: string, credentialKey?: string) => Promise<void>;
  readonly explicitProtocol?: ProviderProtocol;
  readonly providerId: string;
  readonly baseUrl: string;
  readonly protocol: ProviderProtocol;
  readonly apiKey: string;
  readonly credentialRef?: string;
  readonly models: readonly string[];
  readonly defaultModel?: string;
  readonly discovered: readonly DiscoveredModel[];
  readonly expectedExisting?: boolean;
  readonly renameFrom?: string;
  readonly preserveDefault?: boolean;
}

interface ConfiguredProfile {
  readonly name: string;
  readonly modelId: string;
  readonly providerId: string;
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  readonly credentialRef: string;
  readonly credentialRefs: readonly string[];
  readonly revision: string;
  readonly codecVersion: number;
  readonly layered: boolean;
  readonly modelRoute?: ReturnType<typeof providerModelRouteSchema.parse>;
}

function table(value: unknown): TomlTable {
  if (value === undefined) return {};
  if (value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value)))
    return value as TomlTable;
  throw new AuthError('Could not read provider tables in config.toml.');
}

function own(table: TomlTable, key: string) {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function configuredProfiles(config: TomlTable): ConfiguredProfile[] {
  const read = (name: string, providerId: unknown, modelId: unknown, entry: TomlTable, layered: boolean) => {
    const {
      base_url: url,
      protocol = 'openai-responses',
      credential_ref: credentialRef,
      revision = '1',
      codec_version: codecVersion = 1,
    } = entry;
    const baseUrl = typeof url === 'string' ? normalizeProviderBaseUrl(url) : undefined;
    const normalizedProtocol = typeof protocol === 'string' ? normalizeProviderProtocol(protocol) : undefined;
    const refs = Array.isArray(entry.credential_refs)
      ? entry.credential_refs.map((ref) => {
          const valid = credentialRefSchema.safeParse(ref);
          if (!valid.success || valid.data === NO_PROVIDER_CREDENTIAL)
            throw new AuthError('Invalid pool credential reference.');
          return valid.data;
        })
      : undefined;
    const credential = credentialRefSchema.safeParse(refs?.[0] ?? credentialRef);
    if (
      typeof providerId !== 'string' ||
      typeof modelId !== 'string' ||
      !baseUrl ||
      !credential.success ||
      (credential.data === NO_PROVIDER_CREDENTIAL && !isLoopbackProviderEndpoint(baseUrl)) ||
      typeof revision !== 'string' ||
      (codecVersion !== 1 && codecVersion !== 2) ||
      !normalizedProtocol
    )
      throw new AuthError('Could not read provider tables in config.toml.');
    return {
      name,
      providerId: providerId.trim(),
      modelId: modelId.trim(),
      baseUrl,
      credentialRef: credential.data,
      credentialRefs: refs ?? [credential.data],
      revision: revision.trim(),
      codecVersion,
      protocol: normalizedProtocol,
      layered,
    };
  };
  const profiles: ConfiguredProfile[] = Object.entries(table(config.profiles)).map(([name, value]) => {
    const entry = table(value);
    return read(name, entry.provider_id, entry.model_id, entry, false);
  });
  for (const [providerId, value] of Object.entries(table(config.providers))) {
    const entry = table(value);
    const modelTable = Array.isArray(entry.models) ? undefined : table(entry.models);
    const models = modelTable ? Object.keys(modelTable) : entry.models;
    if (!Array.isArray(models) || !models.length)
      throw new AuthError('Could not read provider models in config.toml.');
    const overrides = table(entry.model_overrides);
    for (const model of models) {
      if (typeof model !== 'string') throw new AuthError('Could not read provider models in config.toml.');
      const modelId = model.trim();
      const modelRoute = providerModelRouteSchema.safeParse({
        ...table(own(overrides, modelId)),
        ...(modelTable ? table(own(modelTable, model)) : {}),
      });
      if (!modelRoute.success) throw new AuthError('Could not read provider models in config.toml.');
      profiles.push({
        ...read(providerId + '/' + modelId, providerId, modelId, entry, true),
        modelRoute: modelRoute.data,
      });
    }
  }
  return profiles;
}

function credentialInUse(profiles: readonly ConfiguredProfile[], providerId: string, ref: string) {
  const sharesOpenCodeKey = (id: string) =>
    providerPresets.some(
      (preset) => preset.id === id && preset.openCodeModelsUrl && ref === `env:${preset.defaultEnvKey}`,
    );
  return (
    ref !== NO_PROVIDER_CREDENTIAL &&
    profiles.some(
      (profile) =>
        profile.providerId !== providerId &&
        profile.credentialRefs.includes(ref) &&
        !(sharesOpenCodeKey(providerId) && sharesOpenCodeKey(profile.providerId)),
    )
  );
}

export async function reusableProviderCredentialRefs(
  providerId: string,
  baseUrl: string,
  presetKeys: readonly string[],
  env: NodeJS.ProcessEnv,
) {
  const profiles = configuredProfiles(await readConfig(env));
  const origin = new URL(baseUrl).origin;
  const previous = profiles.find(
    (profile) =>
      profile.layered &&
      profile.providerId === providerId &&
      profile.credentialRef.startsWith('env:') &&
      new URL(profile.baseUrl).origin === origin,
  );
  const refs = new Set([
    ...(previous ? [previous.credentialRef] : []),
    ...presetKeys.map((key) => `env:${key}`),
  ]);
  return [...refs].filter((ref) => !credentialInUse(profiles, providerId, ref));
}

function validateProfileBindings(config: TomlTable, profiles: readonly ConfiguredProfile[]) {
  const names = new Set(Object.keys(table(config.model_pools)).map((name) => 'pool/' + name));
  const identities = new Set<string>();
  const revisions = new Map<string, string>();
  for (const p of profiles) {
    if (names.has(p.name)) throw new AuthError('A generated profile name already exists in config.toml.');
    names.add(p.name);
    const identity = JSON.stringify([p.providerId, p.revision, p.modelId]);
    const ref = `${p.providerId}@${p.revision}`;
    const binding = JSON.stringify([p.baseUrl, p.credentialRef, p.codecVersion, p.protocol]);
    if (identities.has(identity) || (revisions.has(ref) && revisions.get(ref) !== binding))
      throw new AuthError('A provider revision conflicts with an existing profile in config.toml.');
    identities.add(identity);
    revisions.set(ref, binding);
  }
  if (
    Object.values(table(config.task_profiles)).some(
      (ref) => typeof ref !== 'string' || !names.has(ref.trim()),
    )
  )
    throw new AuthError('A task profile references a model that would be removed.');
}

async function readOptional(file: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    return await readFile(file, { encoding: 'utf8', ...(signal ? { signal } : {}) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function readConfig(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<TomlTable> {
  const filePath = userConfigPath(env);
  try {
    const text = await readOptional(filePath, signal);
    if (text === undefined) return { version: 1 };
    const config = parse(text);
    if (config.version === 1) return config;
    throw new AuthError(`无法读取 ${filePath}：version 字段必须为 1。`);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AuthError) throw error;
    const loc = error as { line?: unknown; column?: unknown } | null;
    if (typeof loc?.line === 'number' && typeof loc?.column === 'number') {
      throw new AuthError(`无法解析 ${filePath}（第 ${loc.line} 行第 ${loc.column} 列）：请检查 TOML 语法。`);
    }
    throw new AuthError(`无法解析 ${filePath}：请检查 TOML 语法。`);
  }
}

function updateCredential(text: string, key: string, value?: string): string {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const assignment = new RegExp(`^\\s*(?:export \\s*)?${key}\\s*=`);
  const kept = lines.filter((line) => !assignment.test(line));
  while (kept.at(-1) === '') kept.pop();
  if (value !== undefined) {
    // The Host's dotenv parser preserves characters inside matching outer quotes.
    kept.push(`${key}=${/^["']/.test(value) ? `"${value}"` : value}`);
  }
  return kept.length
    ? kept.join(text.includes('\r\n') ? '\r\n' : '\n') + (text.includes('\r\n') ? '\r\n' : '\n')
    : '';
}

export async function preflightProviderWrite(env: NodeJS.ProcessEnv, root: string, discover?: string) {
  const { loadProviderConfiguration } = await import('@saturn-universe/runtime-host');
  const files = [userConfigPath(env), userAuthCredentialsPath(env), workspaceConfigPath(root)];
  const snapshot = await Promise.all(files.map((file) => readOptional(file)));
  await loadProviderConfiguration(root, undefined, env, undefined, discover ? { discover } : 'write');
  return async (id?: string, credentialKey?: string) => {
    const now = await Promise.all(files.map((file) => readOptional(file)));
    if (!now.some((text, index) => text !== snapshot[index])) return;
    if (id && credentialKey && snapshot[2] === now[2]) {
      // Concurrent edits to unrelated settings or providers can be merged under the config lock.
      const before = snapshot[0] ? parse(snapshot[0]) : {};
      const after = now[0] ? parse(now[0]) : {};
      const sameProvider =
        JSON.stringify(own(table(before.providers), id)) === JSON.stringify(own(table(after.providers), id));
      const sameKey =
        parseDotenvText(snapshot[1] ?? '').get(credentialKey) ===
        parseDotenvText(now[1] ?? '').get(credentialKey);
      const unrelated = JSON.stringify(before) !== JSON.stringify(after);
      if (
        sameProvider &&
        sameKey &&
        unrelated &&
        (!before.default_profile || before.default_profile === after.default_profile)
      )
        return;
    }
    throw new AuthError('设置期间配置或凭据已变更，请重新打开设置。');
  };
}

async function validateProviderUpdate(config: TomlTable) {
  const { parseProviderToml } = await import('@saturn-universe/runtime-host');
  parseProviderToml(stringify(config), { source: 'user', purpose: 'write' });
}

const authConfigBusy = () => new AuthError('Another auth update is in progress in SATURN_HOME.');

async function commitAuthUpdate(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string | undefined,
  config?: TomlTable,
) {
  const nextConfig = config && stringify(config);
  // Check serialization before changing the credential layer.
  if (nextConfig !== undefined) parse(nextConfig);
  const credentialPath = userAuthCredentialsPath(env);
  const previous = await readOptional(credentialPath);
  const entries = parseDotenvText(previous ?? '');
  const changed = value !== undefined || entries.has(key);
  if (changed) await atomicWriteText(credentialPath, updateCredential(previous ?? '', key, value), 0o600);
  try {
    if (nextConfig !== undefined) await atomicWriteText(userConfigPath(env), nextConfig, 0o600);
  } catch (error) {
    if (changed) {
      if (previous === undefined) await rm(credentialPath, { force: true });
      else await atomicWriteText(credentialPath, previous, 0o600);
    }
    throw error;
  }
}

export async function saveProviderLogin(
  input: LoginConfig,
  env: NodeJS.ProcessEnv,
  root?: string,
): Promise<string[]> {
  const warnings: string[] = [];
  const checkSnapshot = input.checkSnapshot ?? (await preflightProviderWrite(env, root ?? process.cwd()));
  await withUserConfigLock({ env, timeoutError: authConfigBusy }, async () => {
    const lockedVersion = await readOptional(userConfigPath(env));
    const config = await readConfig(env);
    let providers = table(config.providers);
    if (input.renameFrom && input.renameFrom !== input.providerId) {
      renameInConfig(config, providers, input.renameFrom, input.providerId);
      providers = table(config.providers);
    }
    if (
      input.expectedExisting !== undefined &&
      Object.hasOwn(providers, input.providerId) !== input.expectedExisting
    )
      throw new AuthError('The provider changed while setup was open. Run provider add again.');
    const previous = table(own(providers, input.providerId));
    if (previous.credential_refs !== undefined)
      throw new AuthError('该服务已配置多个密钥，请在 config.toml 中编辑，避免覆盖已有密钥池。');
    const priorOverrides = table(previous.model_overrides);
    const priorModels =
      previous.models !== undefined && !Array.isArray(previous.models) ? table(previous.models) : undefined;
    const currentProfiles = configuredProfiles(config);
    let credentialKey = providerCredentialKey(input.providerId);
    if (input.credentialRef === undefined) {
      const workspace = root
        ? parseDotenvText((await readOptional(workspaceEnvPath(root))) ?? '')
        : undefined;
      const shadowed = (key: string) => env[key] !== undefined || workspace?.has(key);
      if (shadowed(credentialKey)) {
        // The process and workspace layers override credentials.env even after an explicit rotation.
        const { values } = await resolveCredentialMap(root ?? process.cwd(), env);
        for (let suffix = 1; ; suffix++) {
          const candidate = providerCredentialKey(`${input.providerId}-local-${suffix}`);
          const ref = `env:${candidate}`;
          if (
            !shadowed(candidate) &&
            !credentialInUse(currentProfiles, input.providerId, ref) &&
            (previous.credential_ref === ref || !values.has(candidate))
          ) {
            credentialKey = candidate;
            break;
          }
        }
      }
    }
    const credentialRef = input.credentialRef ?? `env:${credentialKey}`;
    if (
      !(
        input.credentialRef &&
        previous.credential_ref === input.credentialRef &&
        previous.base_url === input.baseUrl
      ) &&
      credentialInUse(currentProfiles, input.providerId, credentialRef)
    )
      throw new AuthError('The credential name is already used by another provider.');

    const discovered = new Map(input.discovered.map((model) => [model.id, model]));
    const plan = glmPlan(input.baseUrl);
    if (plan) {
      const defaults = glmModels(plan);
      for (const id of input.models)
        discovered.set(id, withGlmDefaults(discovered.get(id) ?? { id }, defaults));
    }
    // Manual IDs and --no-probe have no catalog route.
    const gateway = subscriptionGateway(input.baseUrl);
    if (gateway) {
      for (const id of input.models) {
        const model = discovered.get(id);
        const protocol =
          input.explicitProtocol ?? model?.protocol ?? subscriptionProtocol(id) ?? input.protocol;
        discovered.set(id, { ...model, id, protocol });
      }
    }
    const useModelTable =
      priorModels || input.models.some((id) => discovered.get(id)?.protocol !== undefined);
    const overrides = Object.fromEntries(
      input.models.flatMap((id) => {
        const model = discovered.get(id);
        const metadata = lookupModelMetadata(id);
        const previous = {
          ...table(own(priorOverrides, id)),
          ...(priorModels ? table(own(priorModels, id)) : {}),
        };
        const pricing =
          model?.priceSource === 'models.dev' ||
          model?.priceSource === 'opencode' ||
          model?.priceSource === 'gateway'
            ? model.pricing
            : undefined;
        const values = {
          ...(model?.protocol === undefined ? {} : { protocol: model.protocol }),
          ...(plan && model?.reasoningSource === 'builtin' ? { tie_break: 'higher' } : {}),
          ...(model?.baseUrl === undefined ? {} : { base_url: model.baseUrl }),
          ...(model?.tools === undefined ? {} : { tools: model.tools }),
          ...(model?.parallelToolCalls === undefined ? {} : { parallel_tool_calls: model.parallelToolCalls }),
          ...(model?.structuredOutput === undefined ? {} : { structured_output: model.structuredOutput }),
          ...(model?.images === undefined ? {} : { images: model.images }),
          ...(model?.contextWindow !== undefined &&
          (model.protocol ||
            model.contextSource === 'gateway' ||
            model.contextSource === 'codex-catalog' ||
            metadata?.contextWindow !== model.contextWindow)
            ? { context_window: model.contextWindow }
            : {}),
          ...(model?.maxOutputTokens !== undefined &&
          (model.protocol ||
            model.outputLimitSource === 'gateway' ||
            model.outputLimitSource === 'codex-catalog' ||
            metadata?.maxOutputTokens !== model.maxOutputTokens)
            ? { max_output_tokens: model.maxOutputTokens }
            : {}),
          ...(!previous.reasoning_efforts && model?.reasoningModel !== undefined
            ? { reasoning_model: model.reasoningModel }
            : {}),
          ...(previous.reasoning_model !== false &&
          model?.reasoningModel !== false &&
          model?.reasoningEfforts &&
          (model.protocol || model.reasoningEfforts.length)
            ? { reasoning_efforts: [...model.reasoningEfforts] }
            : {}),
          ...(previous.reasoning_model !== false &&
          !previous.reasoning_efforts &&
          model?.defaultReasoningEffort
            ? { default_reasoning_effort: model.defaultReasoningEffort }
            : {}),
          ...previous,
          ...(model?.promptCacheAuto
            ? {
                prompt_cache_auto: {
                  base_url: model.promptCacheAuto.baseUrl,
                  protocol: model.promptCacheAuto.protocol,
                  mode: model.promptCacheAuto.mode,
                },
              }
            : {}),
          ...(pricing
            ? {
                pricing: {
                  input_per_million: pricing.inputPerMillion,
                  output_per_million: pricing.outputPerMillion,
                  ...(pricing.cachedInputPerMillion === undefined
                    ? {}
                    : { cached_input_per_million: pricing.cachedInputPerMillion }),
                  ...table(previous.pricing),
                },
              }
            : {}),
        };
        const sources = { ...table(previous.metadata_sources) };
        const recordSource = (field: string, source: string | undefined) => {
          if (Object.hasOwn(previous, field) || !Object.hasOwn(values, field)) return;
          sources[field] = source === 'codex-catalog' ? 'gateway' : (source ?? 'gateway');
        };
        recordSource('context_window', model?.contextSource);
        recordSource('max_output_tokens', model?.outputLimitSource);
        recordSource('images', model?.imagesSource);
        recordSource('reasoning_model', model?.reasoningSource);
        recordSource(
          'reasoning_efforts',
          model?.reasoningSource ??
            (metadata?.reasoningEfforts === model?.reasoningEfforts ? 'builtin' : 'gateway'),
        );
        if (Object.keys(sources).length) Object.assign(values, { metadata_sources: sources });
        if (!metadata) {
          const missing = ['context_window', 'max_output_tokens', 'reasoning_model', 'images'].filter(
            (key) =>
              !Object.hasOwn(values, key) && !(key === 'reasoning_model' && values.reasoning_efforts?.length),
          );
          if (values.reasoning_model !== false && !values.reasoning_efforts)
            missing.push('reasoning_efforts');
          if (missing.length) {
            const tableName = useModelTable ? 'models' : 'model_overrides';
            const section = `[providers.${input.providerId}.${tableName}.${JSON.stringify(id)}]`;
            warnings.push(`${id} 的 ${missing.join('、')} 未知，请按服务商说明在 ${section} 中配置。`);
          }
        }
        return Object.keys(values).length ? [[id, values]] : [];
      }),
    );
    delete previous.model_overrides;
    const models = [...input.models];
    const entry = {
      ...previous,
      base_url: input.baseUrl,
      protocol: input.protocol,
      credential_ref: credentialRef,
      models: useModelTable ? Object.fromEntries(models.map((id) => [id, own(overrides, id) ?? {}])) : models,
      ...(!useModelTable && Object.keys(overrides).length ? { model_overrides: overrides } : {}),
    };
    config.providers = { ...providers, [input.providerId]: entry };
    const profiles = configuredProfiles(config);
    validateProfileBindings(config, profiles);
    if (
      (input.defaultModel && !input.preserveDefault) ||
      (!profiles.some((p) => p.name === config.default_profile) &&
        !Object.keys(table(config.model_pools)).some((id) => 'pool/' + id === config.default_profile))
    ) {
      config.default_profile = `${input.providerId}/${input.defaultModel ?? models[0]}`;
    }
    await validateProviderUpdate(config);
    if (input.renameFrom) await checkSnapshot();
    else await checkSnapshot(input.providerId, credentialKey);
    if ((await readOptional(userConfigPath(env))) !== lockedVersion)
      throw new AuthError('设置期间配置已变更，请重试。');
    if (input.credentialRef) await atomicWriteText(userConfigPath(env), stringify(config), 0o600);
    else await commitAuthUpdate(env, credentialKey, input.apiKey, config);
  });
  return warnings;
}

export async function layeredProviderNames(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ReadonlySet<string>> {
  return new Set(Object.keys(table((await readConfig(env, signal)).providers)));
}

function renameInConfig(config: TomlTable, providers: TomlTable, oldId: string, newId: string) {
  if (!Object.hasOwn(providers, oldId)) throw new AuthError('找不到要重命名的服务。');
  if (oldId === newId) return;
  if (configuredProfiles(config).some(({ providerId }) => providerId === newId))
    throw new AuthError('服务名称已存在。');
  // Renaming must not move keyboard focus to the next service.
  config.providers = Object.fromEntries(
    Object.entries(providers).map(([id, provider]) => [id === oldId ? newId : id, provider]),
  );
  const prefix = `${oldId}/`;
  const rename = (ref: TomlTable[string]) =>
    typeof ref === 'string' && ref.trim().startsWith(prefix)
      ? `${newId}/${ref.trim().slice(prefix.length)}`
      : ref;
  if (config.default_profile !== undefined) config.default_profile = rename(config.default_profile);
  for (const member of poolMembers(config))
    if (typeof member.profile === 'string') member.profile = rename(member.profile);
  const tasks = table(config.task_profiles);
  for (const [name, ref] of Object.entries(tasks)) tasks[name] = rename(ref);
}

export async function renameProviderLogin(
  oldId: string,
  newId: string,
  env: NodeJS.ProcessEnv,
  checkSnapshot?: () => Promise<void>,
): Promise<void> {
  await withUserConfigLock({ env, timeoutError: authConfigBusy }, async () => {
    const config = await readConfig(env);
    const providers = table(config.providers);
    renameInConfig(config, providers, oldId, newId);
    validateProfileBindings(config, configuredProfiles(config));
    await validateProviderUpdate(config);
    await checkSnapshot?.();
    await atomicWriteText(userConfigPath(env), stringify(config), 0o600);
  });
}

function poolMembers(config: TomlTable) {
  return Object.values(table(config.model_pools)).flatMap((raw) => {
    const members = table(raw).members;
    if (!Array.isArray(members)) throw new AuthError('Invalid model pool.');
    return members.map(table);
  });
}

/** User-layer data only. Never print a credential reference or the raw profile names. */
export async function providerImpact(id: string, env: NodeJS.ProcessEnv) {
  const config = await readConfig(env);
  const profiles = configuredProfiles(config);
  const owned = profiles.filter((p) => p.layered && p.providerId === id);
  const others = profiles.filter((p) => !owned.includes(p));
  const current = owned.find((p) => p.name === config.default_profile);
  const removed = new Set(owned.map((p) => p.name));
  const refs = new Set(owned.flatMap((p) => p.credentialRefs).filter((r) => r !== NO_PROVIDER_CREDENTIAL));
  return {
    count: owned.length,
    shared: others.some((p) => p.credentialRefs.some((ref) => refs.has(ref))),
    current: current?.modelId,
    replacement: others[0]?.name,
    tasks: Object.values(table(config.task_profiles)).filter(
      (p) => typeof p === 'string' && removed.has(p.trim()),
    ).length,
    blocked: poolMembers(config).some((m) => typeof m.profile === 'string' && removed.has(m.profile.trim())),
  };
}

export async function removeProviderLogin(
  providerId: string,
  keepConfig: boolean,
  env: NodeJS.ProcessEnv,
  requireExisting = false,
  deactivate = false,
  checkSnapshot?: () => Promise<void>,
): Promise<void> {
  await withUserConfigLock({ env, timeoutError: authConfigBusy }, async () => {
    const config = await readConfig(env);
    const providers = table(config.providers);
    const exists = Object.hasOwn(providers, providerId);
    if (requireExisting && !exists) throw new AuthError('Provider no longer exists.');
    if (
      !keepConfig &&
      poolMembers(config).some(
        (m) => typeof m.profile === 'string' && m.profile.trim().startsWith(providerId + '/'),
      )
    )
      throw new AuthError('该服务仍被模型池使用，请先从模型池移除。');
    const ref = table(own(providers, providerId)).credential_ref;
    const key =
      typeof ref === 'string' && /^env:SATURN_PROVIDER_[A-Z0-9_]+_API_KEY$/.test(ref)
        ? ref.slice(4)
        : exists
          ? undefined
          : providerCredentialKey(providerId);
    const profiles = configuredProfiles(config);
    // Unlinking a provider must not revoke a credential still used by another route.
    const shared =
      key !== undefined &&
      profiles.some(
        (p) => !(p.layered && p.providerId === providerId) && p.credentialRefs.includes(`env:${key}`),
      );

    if (keepConfig || !exists) {
      if (shared) throw new AuthError('其他服务仍在使用此密钥，无法单独移除密钥。');
      await checkSnapshot?.();
      if (key) await commitAuthUpdate(env, key, undefined);
      return;
    }
    const removed = new Set(
      profiles.filter((p) => p.layered && p.providerId === providerId).map((p) => p.name),
    );
    delete providers[providerId];
    const remaining = profiles.filter((p) => !removed.has(p.name));
    const current = typeof config.default_profile === 'string' ? config.default_profile.trim() : '';
    if (removed.has(current)) {
      const replacement = remaining[0];
      if (replacement) config.default_profile = replacement.name;
      else delete config.default_profile;
    }
    const tasks = table(config.task_profiles);
    for (const [name, profile] of Object.entries(tasks)) {
      if (typeof profile === 'string' && removed.has(profile.trim())) delete tasks[name];
    }
    await validateProviderUpdate(config);
    await checkSnapshot?.();
    if (key && !shared) await commitAuthUpdate(env, key, undefined, config);
    else await atomicWriteText(userConfigPath(env), stringify(config), 0o600);
    if (deactivate) {
      const file = path.join(saturnHomeDir(env), '.provider-deactivations.json');
      const previous = await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return '{}';
        throw e;
      });
      await atomicWriteText(
        file,
        JSON.stringify({ ...JSON.parse(previous), [providerId]: randomUUID() }),
        0o600,
      );
    }
  });
}

function hasCredential(ref: string, values: ReadonlyMap<string, string>) {
  return ref === NO_PROVIDER_CREDENTIAL || Boolean(values.get(ref.slice(4))?.trim());
}

/** Return user-layer settings only. No credential values or references leave this module. */
export async function userProviderSettings(env: NodeJS.ProcessEnv, root: string, onlyId?: string) {
  const config = await readConfig(env);
  const profiles = configuredProfiles(config);
  const { values } = await resolveCredentialMap(root, env);
  const secrets = new Set(
    profiles
      .flatMap((p) =>
        p.credentialRefs.map((ref) =>
          ref === NO_PROVIDER_CREDENTIAL ? undefined : values.get(ref.slice(4)),
        ),
      )
      .filter((secret): secret is string => !!secret),
  );
  type Entry = {
    id: string;
    protocol: ProviderProtocol;
    baseURL: string;
    models: string[];
    configured: boolean;
    defaultModel?: string;
  };
  const providers = new Map<string, Entry>();
  for (const p of profiles) {
    if (!p.layered || (onlyId !== undefined && p.providerId !== onlyId)) continue;
    const fields = [p.providerId, p.modelId, p.baseUrl, decodeURIComponent(p.baseUrl)];
    if ([...secrets].some((secret) => fields.some((s) => s.includes(secret))))
      throw new AuthError('Provider details cannot be displayed.');
    const provider: Entry = providers.get(p.providerId) ?? {
      id: p.providerId,
      protocol: p.protocol,
      baseURL: p.baseUrl,
      models: [],
      configured: p.credentialRefs.some((ref) => hasCredential(ref, values)),
    };
    providers.set(p.providerId, provider);
    provider.models.push(p.modelId);
    if (config.default_profile === p.name) provider.defaultModel = p.modelId;
  }
  return [...providers.values()];
}
export async function editableProvider(id: string, env: NodeJS.ProcessEnv, root: string) {
  const [settings] = await userProviderSettings(env, root, id);
  if (!settings) throw new AuthError('服务配置已变更，请重新选择。');
  const provider = table(own(table((await readConfig(env)).providers), id));
  if (provider.credential_refs !== undefined)
    throw new AuthError('该服务使用多个密钥，请在 config.toml 中编辑。');
  const ref = credentialRefSchema.parse(provider.credential_ref);
  return { ...settings, ref };
}

export async function listProviderLogins(env: NodeJS.ProcessEnv, root: string, configFile?: string) {
  return (await providerLoginChoices(env, root, configFile)).map((choice) => choice.display);
}

// Only display may be printed or serialized. Redacted names are not unique lookup keys.
export async function providerLoginChoices(env: NodeJS.ProcessEnv, root: string, configFile?: string) {
  const { loadProviderConfiguration, defaultCapabilities } = await import('@saturn-universe/runtime-host');
  const { catalog, environmentProfile, userProfileNames } = await loadProviderConfiguration(
    root,
    configFile,
    env,
    undefined,
    'list',
  );
  const profiles = catalog?.profiles ?? [];
  if (!profiles.length) return [];
  const { values } = await resolveCredentialMap(root, env);
  const secrets = profiles
    .flatMap((p) => p.pool?.members.map((m) => m.apiKeyRef) ?? [p.credentialRef])
    .filter((ref) => ref !== NO_PROVIDER_CREDENTIAL)
    .map((ref) => values.get(ref.slice(4)))
    .filter((key): key is string => !!key);
  const clean = (value: string) => {
    for (const secret of secrets) value = value.replaceAll(secret, '[redacted]');
    return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  };
  return profiles.map((p) => {
    const caps = p.capabilities ?? defaultCapabilities;
    const source = p.capabilities ? 'override' : 'default';
    const display = {
      id: clean(p.providerId),
      profile: clean(p.name),
      model: clean(p.modelId),
      contextWindow: caps.contextWindow,
      maxOutputTokens: caps.maxOutputTokens,
      reasoningModel: caps.responses.reasoningModel,
      reasoningEfforts: caps.responses.reasoningEfforts.map(clean),
      images: caps.images,
      metadataSources:
        p.metadataSources ??
        (p.providerId === 'pool' && p.pool
          ? undefined
          : {
              contextWindow: source,
              maxOutputTokens: source,
              reasoningModel: source,
              reasoningEfforts: source,
              images: source,
            }),
      configured:
        p.pool?.members.some((m) => hasCredential(m.apiKeyRef, values)) ??
        hasCredential(p.credentialRef, values),
      ...(p.pool
        ? {
            pool: {
              total: p.pool.members.length,
              configured: p.pool.members.filter((m) => hasCredential(m.apiKeyRef, values)).length,
            },
          }
        : {}),
      supported: true,
      selected: p.name === (environmentProfile ?? env.SATURN_PROVIDER_PROFILE ?? catalog?.defaultProfile),
      removable:
        userProfileNames.has(p.name) && p.protocol !== undefined && !(p.providerId === 'pool' && p.pool),
    };
    return { providerId: p.providerId, profileName: p.name, modelId: p.modelId, display };
  });
}

export async function chooseDefault(
  profile: string,
  root: string,
  env: NodeJS.ProcessEnv,
  checkSnapshot?: () => Promise<void>,
) {
  const { loadProviderConfiguration } = await import('@saturn-universe/runtime-host');
  await withUserConfigLock({ env, timeoutError: authConfigBusy }, async () => {
    const config = await readConfig(env);
    const { parseProviderToml } = await import('@saturn-universe/runtime-host');
    const item = parseProviderToml(stringify(config)).profiles.find((p) => p.name === profile);
    const { values } = await resolveCredentialMap(root, env);
    if (
      !item ||
      !(
        item.pool?.members.some((m) => hasCredential(m.apiKeyRef, values)) ??
        hasCredential(item.credentialRef, values)
      )
    )
      throw new AuthError('请从用户配置中选择可用的模型。');
    config.default_profile = profile;
    await validateProviderUpdate(config);
    await checkSnapshot?.();
    await atomicWriteText(userConfigPath(env), stringify(config), 0o600);
  });
  const { catalog, environmentProfile, userProfileNames } = await loadProviderConfiguration(
    root,
    undefined,
    env,
  );
  return (
    userProfileNames.has(profile) &&
    (environmentProfile ?? env.SATURN_PROVIDER_PROFILE ?? catalog?.defaultProfile) === profile
  );
}

export async function configuredEndpoint(
  profile: string,
  root: string,
  env: NodeJS.ProcessEnv,
  configFile?: string,
  signal?: AbortSignal,
) {
  const { loadProviderConfiguration } = await import('@saturn-universe/runtime-host');
  const { catalog } = await loadProviderConfiguration(root, configFile, env, signal);
  const item = catalog?.profiles.find((p) => p.name === profile);
  if (!item) throw new AuthError('请选择支持对话的模型。');
  const values =
    item.credentialRef === NO_PROVIDER_CREDENTIAL
      ? undefined
      : (await resolveCredentialMap(root, env, signal)).values;
  const member = item.pool?.members.find((m) => values?.get(m.apiKeyRef.slice(4))?.trim());
  const key = values?.get((member?.apiKeyRef ?? item.credentialRef).slice(4));
  if (item.credentialRef !== NO_PROVIDER_CREDENTIAL && !key?.trim())
    throw new AuthError('尚未填写这个服务的密钥。');
  return {
    baseUrl: member?.baseURL ?? item.baseURL,
    model: member?.modelId ?? item.modelId,
    limits: {
      reasoningModel:
        item.capabilities?.responses?.reasoningModel ??
        lookupModelMetadata(item.modelId)?.reasoningModel ??
        false,
      ...(item.capabilities ? { maxOutputTokens: item.capabilities.maxOutputTokens } : {}),
    },
    key: key ?? '',
    protocol: item.protocol ?? 'openai-responses',
  };
}
