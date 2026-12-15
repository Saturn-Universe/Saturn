import type { Context } from '@deepseek-ai/cordis';
import {
  buildCoreSystemPrompt,
  buildExecutionPolicyPrompt,
  createBuiltinProviders,
  createContextComposer,
  createContextProviderRegistry,
  createHistoryBuilder,
  registerProviders,
  validateProvider,
} from '@saturn-universe/context';
import { isCompactToolSet, RuntimeError } from '@saturn-universe/core';
import type {
  AgentSessionId,
  ContextProvider,
  ContextProviderBinding,
  Hash,
  ModeDefinition,
  RunId,
} from '@saturn-universe/core';
import { responsesCodecs } from '@saturn-universe/model';
import { formatCompactSkillIndex } from '@saturn-universe/protocol';
import { dataReviewToolSet } from '@saturn-universe/tools';
import { skillToolName, type SkillRegistryService } from '../skills-runtime.js';
import { responsesTokenCounter } from '../token-estimator.js';
import {
  executionTarget,
  globalScope,
  mainTarget,
  ScopedVersions,
  validateContributionScope,
} from './scoped-layers.js';
import type { ContributionScope, ContributionTarget } from './scoped-layers.js';
import { contributionScopeKey } from './scoped-layers.js';
import { registerPluginContribution, trackPluginWork } from './plugin-contributions.js';
import { teamHintSections } from './tools/builtin-agent-tools-plugin.js';
import { exposeTools } from './tools/tool-exposure.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    saturnContext: ReturnType<typeof createContextService>;
  }
}

export function createContextCorePlugin(
  hash: Hash,
  activeMode?: ModeDefinition,
  skillService?: SkillRegistryService,
) {
  return {
    name: 'context-core',
    inject: ['saturnStorage', 'saturnEnvProbe', 'saturnTools', 'saturnModel', 'saturnHooks'],
    apply(ctx: Context) {
      ctx.provide('saturnContext', createContextService(ctx, hash, activeMode, skillService));
    },
  };
}

function resolvePromptOverride(
  baseline: string,
  override?: { readonly mode: 'append' | 'replace'; readonly text: string },
): string {
  if (!override) return baseline;
  if (override.mode === 'replace') return override.text;
  return override.text.trim() ? `${baseline}\n\n${override.text}` : baseline;
}

function createContextService(
  ctx: Context,
  hash: Hash,
  activeMode?: ModeDefinition,
  skillService?: SkillRegistryService,
) {
  const {
    saturnStorage: { store },
    saturnEnvProbe,
    saturnTools,
    saturnModel,
    saturnHooks,
  } = ctx;
  const global = createContextProviderRegistry();
  const scoped = new ScopedVersions<ContextProvider>('Context provider', 'PROVIDER_CONFLICT');
  const workspaceAssignmentCache = new Map<string, string | null>();
  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
    scoped.clear();
    workspaceAssignmentCache.clear();
  });
  const registerBuiltin = (provider: ContextProvider) => ctx.effect(() => global.register(provider));
  const register = (provider: ContextProvider, scope: ContributionScope) => {
    if (disposed) throw new RuntimeError('HOST_DISPOSED', 'Context providers are disposed');
    const validated = validateContributionScope(scope);
    const { id, version } = provider;
    const scopeKey = contributionScopeKey(validated);
    const binding = { id, version, ...(scopeKey === undefined ? {} : { scopeKey }) };
    return registerPluginContribution({ kind: 'context', ...binding }, (managed) => {
      const tracked = { ...provider, collect: trackPluginWork(provider.collect.bind(provider)) };
      if (validated.kind === 'global') {
        let stop: () => void = managed ? global.register(tracked) : registerBuiltin(tracked);
        return {
          deactivate: () => stop(),
          activate: () => {
            stop = global.activate(id, version);
          },
          release: () => {
            global.release(id, version);
          },
        };
      }
      validateProvider(tracked);
      const registration = scoped.register(binding, tracked, validated);
      const deactivate = managed ? registration : ctx.effect(() => registration);
      return { deactivate, activate: registration.activate, release: () => scoped.release(binding) };
    });
  };
  const resolve = (binding: ContextProviderBinding) =>
    binding.scopeKey === undefined
      ? global.resolve(binding.id, binding.version)
      : scoped.resolve(binding).value;
  const listBindings = (target: ContributionTarget = mainTarget) => {
    const bindings = new Map(
      global.list().map(({ id, version }): [string, ContextProviderBinding] => [id, { id, version }]),
    );
    for (const binding of scoped.list(target)) bindings.set(binding.id, binding);
    return registerProviders([...bindings.values()].map(resolve)).map(({ id }) => ({ ...bindings.get(id)! }));
  };
  const listProviders = (target?: ContributionTarget) => listBindings(target).map(resolve);
  const resolveProvider = (id: string, version: string, scopeKey?: string) =>
    resolve({ id, version, ...(scopeKey === undefined ? {} : { scopeKey }) });
  const releaseProvider = (id: string, version: string, scopeKey?: string) =>
    scopeKey === undefined ? global.release(id, version) : scoped.release({ id, version, scopeKey });
  const corePrompt = resolvePromptOverride(buildCoreSystemPrompt(), activeMode?.prompts?.core);
  const executionPolicyPrompt = resolvePromptOverride(
    buildExecutionPolicyPrompt(),
    activeMode?.prompts?.executionPolicy,
  );
  for (const provider of createBuiltinProviders([], corePrompt, { executionPolicyPrompt })) {
    if (provider.id === 'tools') {
      registerBuiltin({
        ...provider,
        async collect(input) {
          const specs = await saturnTools.registry.specs(input.config);
          let tools = specs;
          if (isCompactToolSet(input.config.toolSetVersion)) {
            const { profile, capabilities } = saturnModel.providers.resolve(input.config.model);
            const orderedSpecs =
              profile.protocol === 'anthropic' && profile.promptCache === 'anthropic-messages'
                ? [...specs].sort(
                    (a, b) =>
                      a.wireName.localeCompare(b.wireName) || a.canonicalName.localeCompare(b.canonicalName),
                  )
                : specs;
            // Tool discovery appends to the visible prefix in discovery order.
            tools = exposeTools(input, orderedSpecs, capabilities);
          }
          return {
            ...(await provider.collect(input)),
            prompt: teamHintSections(input.config.teamHint, tools),
            tools,
          };
        },
      });
    } else if (provider.id === 'core') {
      registerBuiltin({
        ...provider,
        async collect(input) {
          const base = await provider.collect(input);
          if (input.config.toolSetVersion === dataReviewToolSet)
            return {
              ...base,
              prompt: [
                {
                  id: 'runtime',
                  source: 'core',
                  priority: 100,
                  authority: 'core',
                  required: true,
                  text: 'Review only inline numeric datasets. Use review_numeric_data with explicitly requested supported checks. Explain the selected transformations and any remaining failed checks.',
                },
              ],
            };
          const prompt = base.prompt.map((section) =>
            section.id === 'execution-policy' && input.config.executionPolicy === 'standard'
              ? {
                  ...section,
                  text: resolvePromptOverride(
                    buildExecutionPolicyPrompt('standard'),
                    activeMode?.prompts?.executionPolicy,
                  ),
                }
              : section,
          );
          const visibleTools = await saturnTools.registry.specs(input.config);
          const includeReadonlyCommands = visibleTools.some(
            ({ canonicalName }) => canonicalName === 'run_readonly_command',
          );
          const targetServicesAvailable = visibleTools.some(
            ({ canonicalName }) => canonicalName === 'sandbox_target_up',
          );
          const rawSandbox = (ctx.get('saturnSandbox') as Context['saturnSandbox'])?.getProbeContext(
            input.runId,
            input.agentSessionId,
          );
          const hostWorkspaceRoot = rawSandbox?.hostWorkspaceRoot;
          const pluginHost = ctx.get('saturnPluginHost') as Context['saturnPluginHost'] | undefined;
          let workSubpath = rawSandbox?.workSubpath;
          if (!workSubpath && input.agentSessionId && pluginHost?.resolveWorkspaceAssignment) {
            const cacheKey = `${input.runId}:${input.agentSessionId}`;
            if (workspaceAssignmentCache.has(cacheKey)) {
              workSubpath = workspaceAssignmentCache.get(cacheKey) ?? undefined;
            } else {
              try {
                const assignment = await pluginHost.resolveWorkspaceAssignment({
                  runId: input.runId,
                  agentSessionId: input.agentSessionId,
                });
                const resolved =
                  assignment?.role === 'worker' && assignment.workSubpath ? assignment.workSubpath : null;
                if (workspaceAssignmentCache.size >= 512) {
                  const oldest = workspaceAssignmentCache.keys().next().value;
                  if (oldest !== undefined) workspaceAssignmentCache.delete(oldest);
                }
                workspaceAssignmentCache.set(cacheKey, resolved);
                if (resolved) workSubpath = resolved;
              } catch {
                // Partial unit-test stores may not have full membership/team state.
              }
            }
          }
          const sandbox =
            rawSandbox && (!hostWorkspaceRoot || rawSandbox.backend === 'native')
              ? {
                  ...rawSandbox,
                  ...(targetServicesAvailable ? { targetServicesAvailable: true } : {}),
                }
              : undefined;
          const envText = await saturnEnvProbe.getSessionEnvironmentContext(input.sessionId, {
            includeReadonlyCommands,
            mcpServers:
              saturnTools.mcpServers?.map(({ id, discovery, toolCount, error }) => ({
                id,
                discovery,
                toolCount,
                ...(error ? { error } : {}),
              })) ?? [],
            ...(sandbox ? { sandbox } : {}),
            ...(workSubpath ? { workSubpath } : {}),
            ...(hostWorkspaceRoot ? { hostWorkspaceRoot } : {}),
          });
          prompt.push({
            id: 'environment-context',
            source: 'env-probe',
            priority: 0,
            authority: 'background',
            required: true,
            text: envText,
          });
          return { ...base, prompt };
        },
      });
    } else {
      registerBuiltin(provider);
    }
  }
  if (activeMode?.prompts?.roles) {
    const [modeName, modeVersion = '1'] = activeMode.ref.split('@');
    for (const role of ['main', 'planner', 'worker'] as const) {
      const sections = (activeMode.prompts.roles[role] ?? []).filter(
        (section) => section.text.trim().length > 0,
      );
      if (!sections.length) continue;
      const providerId = `mode:${modeName}:role:${role}`;
      const roleScope = { kind: 'role', roles: [role] } as const;
      const scopeKey = contributionScopeKey(roleScope);
      const roleProvider: ContextProvider = {
        id: providerId,
        version: modeVersion,
        phase: 'mode',
        priority: 45,
        required: true,
        timeoutMs: 15_000,
        async collect() {
          return {
            providerId,
            version: modeVersion,
            prompt: sections.map((section, index) => ({
              id: section.id ?? `mode:${modeName}:${role}:${index}`,
              source: `mode:${modeName}`,
              priority: section.priority ?? 45,
              authority: 'configured_instruction' as const,
              required: section.required ?? true,
              text: section.text,
            })),
            background: [],
            tools: [],
            relevantTurnIds: [],
          };
        },
      };
      validateProvider(roleProvider);
      ctx.effect(() =>
        scoped.register(
          { id: providerId, version: modeVersion, ...(scopeKey === undefined ? {} : { scopeKey }) },
          roleProvider,
          roleScope,
        ),
      );
    }
  }
  if (skillService && skillService.indexSkills().length > 0) {
    registerBuiltin({
      id: 'skills-index',
      version: '1',
      phase: 'extensions',
      priority: 20,
      required: false,
      timeoutMs: 15_000,
      async collect(input) {
        const visible = await saturnTools.registry.specs(input.config);
        if (!visible.some(({ canonicalName }) => canonicalName === skillToolName)) {
          return {
            providerId: 'skills-index',
            version: '1',
            prompt: [],
            background: [],
            tools: [],
            relevantTurnIds: [],
          };
        }
        const indexText = formatCompactSkillIndex(skillService.indexSkills(input.config.disabledSkills));
        return {
          providerId: 'skills-index',
          version: '1',
          prompt: indexText
            ? [
                {
                  id: 'skills-index',
                  source: 'skills',
                  priority: 20,
                  authority: 'configured_instruction',
                  required: false,
                  text: indexText,
                },
              ]
            : [],
          background: [],
          tools: [],
          relevantTurnIds: [],
        };
      },
    });
  }
  const target = async ({ runId, agentSessionId }: { runId: RunId; agentSessionId: AgentSessionId }) =>
    executionTarget(await store.environmentReader.load(runId, agentSessionId));
  function registerProvider(provider: ContextProvider, options: { scope?: ContributionScope }): () => void;
  function registerProvider(provider: ContextProvider): () => void;
  function registerProvider(
    provider: ContextProvider,
    { scope = globalScope }: { scope?: ContributionScope } = {},
  ) {
    if (provider.id === 'core' || provider.id === 'tools' || provider.id === 'session')
      throw new RuntimeError('RESERVED_CONTEXT_PROVIDER', `Context provider ${provider.id} is reserved`);
    return register(provider, scope);
  }
  const composer = createContextComposer({
    reader: store.contextReader,
    describe: saturnModel.gateway,
    async hooks(config, input) {
      const bindings = config.pluginBindings?.hooks ?? [];
      return bindings.length ? saturnHooks.forBindings(bindings, await target(input)) : {};
    },
    listProviders: async (input) => listProviders(await target(input)),
    hash,
    builder: createHistoryBuilder({
      hash,
      codecs: responsesCodecs,
      artifactReader: store.artifactStore,
      counter: responsesTokenCounter,
    }),
    providerRegistry: {
      register: registerProvider,
      list: listProviders,
      resolve: resolveProvider,
      release: releaseProvider,
    },
  });
  return {
    composer,
    registerProvider,
    listProviders,
    listBindings,
    agentSessionIds: () => scoped.agentSessionIds(),
    resolveProvider,
    releaseProvider,
  };
}
