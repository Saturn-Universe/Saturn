import type { Context } from '@deepseek-ai/cordis';
import { canonicalJson, NO_PROVIDER_CREDENTIAL, RuntimeError } from '@saturn-universe/core';
import type {
  Hash,
  HostCommand,
  ModelRef,
  ProviderProfile,
  RunConfig,
  WebProviderBinding,
} from '@saturn-universe/core';
import {
  createModelGateway,
  GatewayError,
  ProviderRegistry,
  resolveAnthropicThinkingBudget,
} from '@saturn-universe/model';
import type { CredentialVault } from '@saturn-universe/model';
import type { ModelDisplay } from '@saturn-universe/protocol';
import {
  catalogRegistrations,
  profileModel,
  reasoningCapabilities,
  resolveRunDefaults,
  selectProfile,
} from '../provider-catalog.js';
import type { ProviderCatalog, ProviderProfileConfig } from '../provider-catalog.js';
import { defaultCapabilities } from '../configuration.js';
import { registerPluginContribution } from './plugin-contributions.js';
import type { ProviderSnapshots } from '../provider-snapshots.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    saturnModel: ReturnType<typeof createModelService>;
  }
}

export interface ModelResponsesOptions {
  readonly snapshots?: ProviderSnapshots;
  readonly catalog: ProviderCatalog | undefined;
  readonly entryProfile: string | undefined;
  readonly profile: string | undefined;
  readonly taskProfile: string | undefined;
  readonly credential: (ref: string) => string | undefined;
  readonly hash: Hash;
}

type RunModelInput = Pick<
  Extract<HostCommand, { type: 'run.submit' }>['input'],
  'model' | 'config' | 'profile' | 'taskProfile'
>;

export function createModelResponsesPlugin(options: ModelResponsesOptions) {
  return {
    name: 'model-responses',
    apply(ctx: Context) {
      ctx.provide('saturnModel', createModelService(ctx, options));
    },
  };
}

function createModelService(ctx: Context, options: ModelResponsesOptions) {
  const { taskProfile, credential, hash, snapshots } = options;
  const providers = new ProviderRegistry();
  const resolveRaw = providers.resolve.bind(providers);
  if (snapshots)
    providers.resolve = (model) => {
      const snapshot = snapshots.snapshot(model.providerSnapshot, model.profileRef);
      if (
        !model.providerSnapshot &&
        (providers.isActive(model.profileRef) || !snapshot.registry.isActive(model.profileRef))
      )
        return resolveRaw(model);
      if (model.providerSnapshot && snapshot.disabled.has(model.providerId))
        throw new RuntimeError('PLUGIN_VERSION_UNAVAILABLE', 'Provider was deactivated');
      const resolved = snapshot.registry.resolve(model);
      const pool = resolved.profile.pool;
      if (model.providerSnapshot && pool?.members.some((m) => snapshot.disabled.has(m.providerId)))
        throw new RuntimeError('PLUGIN_VERSION_UNAVAILABLE', 'Pool member was deactivated');
      const ref = resolved.profile.apiKeyRef;
      if (ref === NO_PROVIDER_CREDENTIAL) return resolved;
      return {
        ...resolved,
        profile: {
          ...resolved.profile,
          ...(pool
            ? {
                pool: {
                  ...pool,
                  members: pool.members.map((m) => ({
                    ...m,
                    apiKeyRef: 'snapshot:' + snapshot.id + ':' + m.apiKeyRef,
                  })),
                },
              }
            : {}),
          apiKeyRef: 'snapshot:' + snapshot.id + ':' + ref,
        },
      };
    };
  const registerRaw = providers.register.bind(providers);
  const contributed = new Set<string>();
  const retired = new Set<string>();
  const register = (profile: ProviderProfile): (() => void) => ctx.effect(() => registerRaw(profile));
  if (!snapshots && options.catalog)
    for (const profile of catalogRegistrations(options.catalog)) register(profile);
  function initialModel() {
    if (snapshots) return snapshots.current.defaultModel;
    const { catalog, entryProfile } = options;
    return catalog && (catalog.profiles.length || entryProfile || taskProfile)
      ? profileModel(
          selectProfile(catalog, {
            ...(entryProfile ? { entryProfile } : {}),
            ...(taskProfile ? { taskProfile } : {}),
          }),
        )
      : undefined;
  }

  // Local IPC carries managed credentials. They are kept in this mount's vault
  // and excluded from the Run command, journal, Host status and client replies.
  const managedCredentials = new Map<string, string>();
  function registerWebProvider(binding: WebProviderBinding): ModelRef {
    const profileRef = binding.id + '@' + binding.revision;
    const model = { providerId: binding.id, modelId: binding.modelId, profileRef };
    if (managedCredentials.get(profileRef) === binding.apiKey && providers.isActive(profileRef)) return model;
    if (managedCredentials.has(profileRef))
      throw new RuntimeError('INVALID_CONFIG', 'Managed Provider revision changed');
    const capabilities = {
      ...defaultCapabilities,
      contextWindow: binding.contextWindow,
      maxOutputTokens: binding.maxOutputTokens,
    };
    register({
      id: binding.id,
      revision: binding.revision,
      protocol: binding.protocol,
      baseURL: binding.baseURL,
      apiKeyRef: profileRef,
      credentialScopeRef: profileRef,
      headers: {},
      codecId: 'saturn-responses',
      codecVersion: 1,
      models: { [binding.modelId]: capabilities },
    });
    managedCredentials.set(profileRef, binding.apiKey);
    contributed.add(profileRef);
    return model;
  }

  function lookupCredential(ref: string) {
    return ref.startsWith('snapshot:')
      ? snapshots?.credential(ref)
      : (managedCredentials.get(ref) ?? credential(ref));
  }
  const available = (ref: string) =>
    ref === NO_PROVIDER_CREDENTIAL ||
    (ref.startsWith('snapshot:')
      ? snapshots?.hasCredential(ref) === true
      : Boolean(lookupCredential(ref)?.trim()));
  function requireCredential(ref: string): string {
    if (ref === NO_PROVIDER_CREDENTIAL) return '';
    const value = lookupCredential(ref);
    if (!value?.trim()) throw new RuntimeError('CREDENTIAL_UNAVAILABLE', 'Credential reference unavailable');
    return value;
  }
  function requireCredentials(profile: ProviderProfile) {
    if (!profile.pool?.members.some((m) => available(m.apiKeyRef))) requireCredential(profile.apiKeyRef);
  }
  const vault: CredentialVault = {
    available,
    async resolve(ref) {
      return requireCredential(ref);
    },
  };
  const admission = (snapshots?.current.catalog ?? options.catalog)?.modelAdmission;
  const gateway = createModelGateway(
    providers,
    vault,
    undefined,
    (model) => snapshots?.snapshot(model.providerSnapshot, model.profileRef).registry ?? providers,
    admission === false
      ? false
      : {
          ...(admission?.member_limit ? { memberLimit: admission.member_limit } : {}),
          ...(admission?.group_limit ? { groupLimit: admission.group_limit } : {}),
        },
  );

  function requireActive(model: ModelRef) {
    if (snapshots?.snapshot(model.providerSnapshot, model.profileRef).registry.isActive(model.profileRef))
      return;
    if (!providers.isActive(model.profileRef))
      throw new RuntimeError('PLUGIN_INACTIVE', `Model profile ${model.profileRef} is inactive`);
  }

  function selectRunModel(input: RunModelInput, snapshotId?: string) {
    const selectedSnapshot = snapshots?.snapshot(snapshotId);
    const { catalog, entryProfile } = selectedSnapshot ?? options;
    if (
      input.model &&
      input.config?.model &&
      canonicalJson(input.model) !== canonicalJson(input.config.model)
    )
      throw new RuntimeError('INVALID_CONFIG', 'Run model selections conflict');
    const explicitModel = input.model ?? input.config?.model;
    if (explicitModel && (input.profile !== undefined || input.taskProfile !== undefined))
      throw new RuntimeError('INVALID_CONFIG', 'Run selectors are mutually exclusive');
    if (!catalog && (input.profile || input.taskProfile || options.profile || taskProfile))
      throw new RuntimeError('INVALID_CONFIG', 'Profiles require TOML configuration');
    const requestTaskProfile =
      input.taskProfile ?? (!explicitModel && !input.profile ? taskProfile : undefined);
    const isContribution =
      explicitModel && (contributed.has(explicitModel.profileRef) || retired.has(explicitModel.profileRef));
    const selected =
      catalog && !isContribution
        ? selectProfile(catalog, {
            ...(explicitModel ? { model: explicitModel } : {}),
            ...(input.profile ? { profile: input.profile } : {}),
            ...(entryProfile && !input.profile && !explicitModel && !requestTaskProfile
              ? { entryProfile }
              : {}),
            ...(requestTaskProfile ? { taskProfile: requestTaskProfile } : {}),
          })
        : undefined;
    const model: ModelRef | undefined = selected
      ? {
          ...profileModel(selected),
          ...(selectedSnapshot
            ? {
                providerSnapshot: selectedSnapshot.id,
                ...(catalog?.defaultProfile ? { providerDefault: catalog.defaultProfile } : {}),
              }
            : {}),
        }
      : (explicitModel ?? initialModel());
    if (!model || (!isContribution && !catalog))
      throw new RuntimeError('INVALID_CONFIG', 'Run model does not match configured Provider');
    requireActive(model);
    const resolvedModel = providers.resolve(model);
    if (selected || isContribution) requireCredentials(resolvedModel.profile);
    return { model, resolvedModel, profileReasoningEffort: selected?.defaultReasoningEffort };
  }

  function selectWorkerModel(fallback: ModelRef, providerId?: string, modelId?: string) {
    const { catalog } = snapshots?.snapshot(fallback.providerSnapshot, fallback.profileRef) ?? options;
    const workerDefault = fallback.providerDefault ?? catalog?.defaultProfile;
    const provider = providerId ?? fallback.providerId;
    if (provider === fallback.providerId && (modelId === undefined || modelId === fallback.modelId)) return;
    const profiles = catalog?.profiles.filter((profile) => profile.providerId === provider) ?? [];
    const matching = profiles.filter((profile) => profile.modelId === (modelId ?? fallback.modelId));
    const selected =
      matching.find(({ name }) => name === workerDefault) ??
      (matching.length === 1 ? matching[0] : undefined) ??
      (modelId === undefined
        ? (profiles.find(({ name }) => name === workerDefault) ??
          (profiles.length === 1 ? profiles[0] : undefined))
        : undefined);
    if (selected) return selectRunModel({ model: profileModel(selected) }, fallback.providerSnapshot);
    const ambiguous = matching.length > 1 || (modelId === undefined && profiles.length > 1);
    throw new RuntimeError(
      'INVALID_TEAM_CONFIG',
      ambiguous
        ? `Ambiguous worker model route for provider "${provider}". Select an unambiguous provider and model.`
        : `Unknown worker model route: ${provider}${modelId === undefined ? '' : `/${modelId}`}`,
    );
  }

  function resolveFrozenModel(config: RunConfig) {
    const model = config.model;
    const expected = config.pluginBindings?.modelProvider;
    const unavailable = () =>
      new RuntimeError(
        'PLUGIN_VERSION_UNAVAILABLE',
        `Model profile ${expected?.profileRef ?? model.profileRef} is unavailable or changed`,
      );
    let resolved: ReturnType<typeof providers.resolve>;
    try {
      resolved = providers.resolve(model);
    } catch (error) {
      if (error instanceof GatewayError) throw unavailable();
      throw error;
    }
    const { binding } = resolved;
    if (
      (config.providerBinding && hash(config.providerBinding) !== hash(binding)) ||
      (expected &&
        (expected.profileRef !== model.profileRef ||
          expected.providerId !== binding.profileId ||
          expected.revision !== binding.profileRevision ||
          (expected.compatibilityKey !== undefined &&
            expected.compatibilityKey !== binding.compatibilityKey)))
    )
      throw unavailable();
    return resolved;
  }

  function modelDisplay(model: ModelRef, effort?: string): ModelDisplay {
    if (effort) return { modelId: model.modelId, reasoningEffort: effort };
    try {
      if (providers.resolve(model).capabilities.responses?.reasoningModel)
        return { modelId: model.modelId, reasoningEffort: 'auto' };
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
    }
    return { modelId: model.modelId };
  }

  function defaultModelDisplay(model: ModelRef, profileReasoningEffort?: string) {
    const { catalog } = snapshots?.current ?? options;
    const resolved = providers.resolve(model);
    const capabilities = reasoningCapabilities(resolved);
    const defaults = {
      capabilities,
      ...(profileReasoningEffort ? { profileReasoningEffort } : {}),
    };
    const reasoning = resolveRunDefaults(model, catalog?.runDefaults, defaults).responses.reasoning;
    const requestedEffort = catalog?.runDefaults?.reasoning_effort ?? profileReasoningEffort;
    const budget =
      reasoning?.effort && resolved.profile.protocol === 'anthropic'
        ? resolveAnthropicThinkingBudget(
            model.modelId,
            reasoning.effort,
            capabilities.maxOutputTokens,
            capabilities.responses.thinkingBudgets,
          )
        : undefined;
    return {
      ...modelDisplay(model, reasoning?.effort),
      ...(requestedEffort && requestedEffort !== reasoning?.effort && reasoning?.effort
        ? { requestedEffort }
        : {}),
      ...(budget !== undefined && budget >= 1024 ? { thinkingBudget: budget } : {}),
      maxOutputTokens: capabilities.maxOutputTokens,
      defaultReasoningEffort:
        resolveRunDefaults(model, undefined, defaults).responses.reasoning?.effort ?? null,
      contextWindow: capabilities.contextWindow,
      ...(capabilities.images ? { images: true } : {}),
      reasoningModel: capabilities.responses.reasoningModel,
      reasoningEfforts: [...capabilities.responses.reasoningEfforts],
    };
  }

  function pricingForModel(model: ModelRef) {
    // Never apply a newer price to a retired revision.
    const catalog = snapshots ? snapshots.catalogFor(model) : options.catalog;
    const profile = catalog?.profiles.find((p) => {
      const ref = profileModel(p);
      return (
        ref.providerId === model.providerId &&
        ref.modelId === model.modelId &&
        ref.profileRef === model.profileRef
      );
    });
    return profile ? profilePricing(profile) : {};
  }

  function profilePricing(profile: ProviderProfileConfig) {
    return profile.pricing
      ? {
          pricing: profile.pricing,
          ...(profile.pricingSource ? { pricingSource: profile.pricingSource } : {}),
        }
      : {};
  }

  function registerProfile(profile: ProviderProfile, hostEffect: boolean): () => void {
    const ref = `${profile.id}@${profile.revision}`;
    return registerPluginContribution({ kind: 'model', ref }, (managed) => {
      const deactivate = hostEffect && !managed ? register(profile) : registerRaw(profile);
      if (hostEffect || managed) contributed.add(ref);
      return {
        deactivate,
        activate: () => providers.activate(ref),
        release(rememberInactive) {
          if (rememberInactive) retired.add(ref);
          contributed.delete(ref);
          providers.release(ref);
        },
      };
    });
  }
  providers.register = (profile) => registerProfile(profile, false);

  return {
    providers,
    gateway,
    get defaultModel() {
      return initialModel();
    },
    registerProfile: (profile: ProviderProfile) => registerProfile(profile, true),
    releaseProfile(profileRef: string): void {
      contributed.delete(profileRef);
      providers.release(profileRef);
    },
    requireActive,
    registerWebProvider,
    selectRunModel,
    selectWorkerModel,
    resolveFrozenModel,
    verifyCheckpointCredential(config: RunConfig) {
      requireCredentials(resolveFrozenModel(config).profile);
    },
    modelDisplay,
    defaultModelDisplay,
    pricingForModel,
    statusSummary() {
      const { catalog } = snapshots?.current ?? options;
      const defaultModel = initialModel();
      return {
        configuredProfiles: catalog?.profiles.length ?? 0,
        ...(catalog
          ? {
              ...(catalog.defaultProfile ? { defaultProfile: catalog.defaultProfile } : {}),
              ...(defaultModel
                ? {
                    selectedProfile: catalog.profiles.find(
                      (p) => canonicalJson(profileModel(p)) === canonicalJson(defaultModel),
                    )!.name,
                  }
                : {}),
              profiles: catalog.profiles.map((p) => {
                const model = profileModel(p);
                const { profile, binding } = providers.resolve(model);
                return {
                  ...(p.pool ? { pool: gateway.poolStatus(model)! } : {}),
                  name: p.name,
                  providerId: p.providerId,
                  revision: p.revision,
                  codecVersion: p.codecVersion,
                  protocol: profile.protocol,
                  baseURL: profile.baseURL,
                  ...defaultModelDisplay(model, p.defaultReasoningEffort),
                  ...(p.metadataSources ? { metadataSources: p.metadataSources } : {}),
                  capabilityDigest: binding.capabilityDigest,
                  ...profilePricing(p),
                  ready:
                    !snapshots?.current.disabled.has(p.providerId) &&
                    (profile.pool
                      ? profile.pool.members.some((m) => available(m.apiKeyRef)) &&
                        !profile.pool.members.some((m) => snapshots?.current.disabled.has(m.providerId))
                      : available(profile.apiKeyRef)),
                };
              }),
            }
          : {}),
      };
    },
  };
}
