import { DEFAULT_MODE_REF, resolveModeSelector, RuntimeError } from '@saturn-universe/core';
import { parseModeWebWorkspace } from '@saturn-universe/protocol';
import type {
  JsonValue,
  ModeDefinition,
  ModePluginBinding,
  ModePluginToolsGrant,
  ModePromptsConfig,
  ModeRolePromptSection,
  ModeToolsConfig,
  PermissionMode,
  SandboxConfig,
} from '@saturn-universe/core';
import type { RawModeDefinition } from './context-extensions.js';
import type { ProviderCatalog } from './provider-catalog.js';
import { readConfiguredPluginGrant } from './plugin-tool-grants.js';
import { readConfiguredRunBudget, readConfiguredWorker, type ModeBudgetLayers } from './run-budget.js';
import { readModeCompaction, readModeRetry, resolveRetryPolicy } from './runtime-tuning.js';

export const BUILTIN_MODES: readonly ModeDefinition[] = [
  {
    ref: DEFAULT_MODE_REF,
    displayName: '通用开发模式',
    description: '通用编程与工程任务模式（标准系统提示词与工具层）',
    builtin: true,
    remoteWrite: true,
    limits: { subagentMaxModelAttempts: 100 },
    tools: {
      workspaceTools: true,
      builtinAgentTools: true,
    },
    plugins: [],
    sandbox: {
      backend: 'host',
      scope: 'none',
      fallbackPolicy: 'fail_closed',
    },
  },
];

function toRoleSections(
  rawSections?: readonly {
    id?: string | undefined;
    text: string;
    priority?: number | undefined;
    required?: boolean | undefined;
    mode?: 'append' | 'replace' | undefined;
  }[],
): readonly ModeRolePromptSection[] | undefined {
  if (!rawSections) return undefined;
  return rawSections.map((section) => ({
    ...(section.id !== undefined ? { id: section.id } : {}),
    text: section.text,
    ...(section.priority !== undefined ? { priority: section.priority } : {}),
    ...(section.required !== undefined ? { required: section.required } : {}),
    ...(section.mode !== undefined ? { mode: section.mode } : {}),
  }));
}

function mergePrompts(
  base: ModePromptsConfig | undefined,
  raw: RawModeDefinition,
): ModePromptsConfig | undefined {
  const instructions = raw.prompts?.instructions ?? raw.instructions ?? base?.instructions;
  const core = raw.prompts?.core ?? base?.core;
  const executionPolicy = raw.prompts?.execution_policy ?? base?.executionPolicy;
  const mainRoles = toRoleSections(raw.prompts?.roles?.main) ?? base?.roles?.main;
  const plannerRoles = toRoleSections(raw.prompts?.roles?.planner) ?? base?.roles?.planner;
  const workerRoles = toRoleSections(raw.prompts?.roles?.worker) ?? base?.roles?.worker;
  const roles =
    mainRoles || plannerRoles || workerRoles
      ? {
          ...(mainRoles ? { main: mainRoles } : {}),
          ...(plannerRoles ? { planner: plannerRoles } : {}),
          ...(workerRoles ? { worker: workerRoles } : {}),
        }
      : undefined;
  if (!instructions && !core && !executionPolicy && !roles) return undefined;
  return {
    ...(instructions !== undefined ? { instructions } : {}),
    ...(core !== undefined ? { core } : {}),
    ...(executionPolicy !== undefined ? { executionPolicy } : {}),
    ...(roles !== undefined ? { roles } : {}),
  };
}

function mergeTools(base: ModeToolsConfig | undefined, raw: RawModeDefinition): ModeToolsConfig | undefined {
  const workspaceTools = raw.tools?.workspace_tools ?? base?.workspaceTools;
  const processManager = raw.tools?.process_manager ?? base?.processManager;
  const builtinAgentTools = raw.tools?.builtin_agent_tools ?? base?.builtinAgentTools;
  const editStrategy = raw.tools?.edit_strategy ?? base?.editStrategy;
  const rawAllowed = raw.tools?.allowed_tools ?? raw.allowed_tools;
  const allowedTools = rawAllowed ?? base?.allowedTools;
  const rawDenied = raw.tools?.denied_tools ?? raw.denied_tools;
  const baseDenied = base?.deniedTools?.filter((tool) => !rawAllowed?.includes(tool));
  const deniedTools =
    rawDenied !== undefined
      ? [...new Set([...(baseDenied ?? []), ...rawDenied])]
      : baseDenied && baseDenied.length > 0
        ? [...baseDenied]
        : undefined;
  const permissionMode = raw.tools?.permission_mode ?? base?.permissionMode;
  const roles = { ...base?.roles };
  for (const role of ['main', 'worker'] as const) {
    const filter = raw.tools?.roles?.[role];
    if (!filter) continue;
    roles[role] = {
      ...roles[role],
      ...(filter.allowed_tools !== undefined ? { allowedTools: [...filter.allowed_tools] } : {}),
      ...(filter.denied_tools !== undefined ? { deniedTools: [...filter.denied_tools] } : {}),
    };
  }
  const hasRoles = Object.keys(roles).length > 0;
  if (
    workspaceTools === undefined &&
    processManager === undefined &&
    builtinAgentTools === undefined &&
    editStrategy === undefined &&
    allowedTools === undefined &&
    deniedTools === undefined &&
    permissionMode === undefined &&
    !hasRoles
  )
    return undefined;
  return {
    ...(workspaceTools !== undefined ? { workspaceTools } : {}),
    ...(processManager !== undefined ? { processManager } : {}),
    ...(builtinAgentTools !== undefined ? { builtinAgentTools } : {}),
    ...(editStrategy !== undefined ? { editStrategy } : {}),
    ...(allowedTools !== undefined ? { allowedTools: [...allowedTools] } : {}),
    ...(deniedTools !== undefined ? { deniedTools: [...deniedTools] } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(hasRoles ? { roles } : {}),
  };
}

function mergePlugins(
  base: readonly ModePluginBinding[] | undefined,
  raw: RawModeDefinition['plugins'],
): ModeDefinition['plugins'] {
  if (raw === undefined) return base;
  const baseById = new Map((base ?? []).map((item) => [item.id, item]));
  if (Array.isArray(raw)) {
    return raw.map((id) => baseById.get(id) ?? { id });
  }
  const merged = new Map<string, ModePluginBinding>(baseById);
  for (const [id, entry] of Object.entries(raw)) {
    const existing = merged.get(id);
    const config =
      existing?.config || entry.config
        ? ({
            ...(existing?.config ?? {}),
            ...((entry.config as Record<string, JsonValue> | undefined) ?? {}),
          } satisfies Record<string, JsonValue>)
        : undefined;
    const configuredTools = entry.allowed_tools
      ? readConfiguredPluginGrant({ ...entry, allowed_tools: entry.allowed_tools })
      : undefined;
    const tools = configuredTools ?? existing?.tools;
    const enabled = entry.enabled ?? existing?.enabled;
    const resolvedEntry = entry.entry ?? existing?.entry;
    merged.set(id, {
      id,
      ...(resolvedEntry !== undefined ? { entry: resolvedEntry } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(config !== undefined ? { config } : {}),
      ...(tools !== undefined ? { tools } : {}),
    });
  }
  return [...merged.values()];
}

function mergeSandbox(
  base: SandboxConfig | undefined,
  raw: RawModeDefinition['sandbox'],
): SandboxConfig | undefined {
  if (!base && !raw) return undefined;
  const backend = raw?.backend ?? base?.backend ?? 'host';
  const scope =
    raw?.scope ??
    (raw?.backend && raw.backend !== base?.backend ? undefined : base?.scope) ??
    (backend === 'host' ? 'none' : 'per_run_and_worker');
  const image = raw?.image ?? base?.image;
  const network = raw?.network ?? base?.network;
  const networkName = raw?.network_name ?? base?.networkName;
  const proxyUrl = raw?.proxy_url ?? base?.proxyUrl;
  const env = raw?.env ?? base?.env;
  const extraHosts = raw?.extra_hosts ?? base?.extraHosts;
  const strictProxy = raw?.strict_proxy
    ? {
        allowedDestinations: raw.strict_proxy.allowed_destinations,
        ...(raw.strict_proxy.image !== undefined ? { image: raw.strict_proxy.image } : {}),
      }
    : base?.strictProxy;
  const capAdd = raw?.cap_add ?? base?.capAdd;
  const readonlyMounts =
    raw?.readonly_mounts !== undefined
      ? raw.readonly_mounts.map((mount) => ({
          hostPath: mount.host_path,
          containerPath: mount.container_path,
        }))
      : base?.readonlyMounts;
  const kvm = raw?.kvm ?? base?.kvm;
  const tmpfsSizeMb = raw?.tmpfs_size_mb ?? base?.tmpfsSizeMb;
  const resources =
    raw?.resources || base?.resources
      ? {
          ...(base?.resources ?? {}),
          ...(raw?.resources?.gpu_device !== undefined ? { gpuDevice: raw.resources.gpu_device } : {}),
          ...(raw?.resources?.cpus !== undefined ? { cpus: raw.resources.cpus } : {}),
          ...(raw?.resources?.memory_mb !== undefined ? { memoryMb: raw.resources.memory_mb } : {}),
          ...(raw?.resources?.pids_limit !== undefined ? { pidsLimit: raw.resources.pids_limit } : {}),
          ...(raw?.resources?.disk_soft_limit_mb !== undefined
            ? { diskSoftLimitMb: raw.resources.disk_soft_limit_mb }
            : {}),
        }
      : undefined;
  if (resources?.gpuDevice !== undefined && (backend !== 'docker' || scope === 'none'))
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'gpu_device requires an active Docker sandbox');
  const ttlHours = raw?.retention?.ttl_hours ?? base?.retention?.ttlHours;
  const retention =
    raw?.retention || base?.retention
      ? {
          mode: raw?.retention?.mode ?? base?.retention?.mode ?? 'ttl',
          ...(ttlHours !== undefined ? { ttlHours } : {}),
        }
      : undefined;
  const fallbackPolicy = raw?.fallback_policy ?? base?.fallbackPolicy;
  const outputs = raw?.outputs ?? base?.outputs;
  const snapshotExclude = raw?.snapshot_exclude ?? base?.snapshotExclude;
  const allowTargetServices = raw?.allow_target_services ?? base?.allowTargetServices;
  const workerAllowTargetServices = raw?.worker_allow_target_services ?? base?.workerAllowTargetServices;
  const maxTargetsPerRun = raw?.max_targets_per_run ?? base?.maxTargetsPerRun;
  const maxConcurrentContainers = raw?.max_concurrent_containers ?? base?.maxConcurrentContainers;
  const allowedTargetCapabilities = raw?.allowed_target_capabilities ?? base?.allowedTargetCapabilities;
  return {
    backend,
    scope,
    ...(outputs ? { outputs } : {}),
    ...(image !== undefined ? { image } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(networkName !== undefined ? { networkName } : {}),
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(extraHosts !== undefined ? { extraHosts } : {}),
    ...(strictProxy !== undefined ? { strictProxy } : {}),
    ...(capAdd !== undefined ? { capAdd: [...capAdd] } : {}),
    ...(readonlyMounts !== undefined ? { readonlyMounts: [...readonlyMounts] } : {}),
    ...(kvm !== undefined ? { kvm } : {}),
    ...(tmpfsSizeMb !== undefined ? { tmpfsSizeMb } : {}),
    ...(resources !== undefined && Object.keys(resources).length ? { resources } : {}),
    ...(retention !== undefined ? { retention } : {}),
    ...(snapshotExclude !== undefined ? { snapshotExclude: [...snapshotExclude] } : {}),
    ...(fallbackPolicy !== undefined ? { fallbackPolicy } : {}),
    ...(allowTargetServices !== undefined ? { allowTargetServices } : {}),
    ...(workerAllowTargetServices !== undefined ? { workerAllowTargetServices } : {}),
    ...(maxTargetsPerRun !== undefined ? { maxTargetsPerRun } : {}),
    ...(maxConcurrentContainers !== undefined ? { maxConcurrentContainers } : {}),
    ...(allowedTargetCapabilities !== undefined
      ? { allowedTargetCapabilities: [...allowedTargetCapabilities] }
      : {}),
  };
}

function configureMode(ref: string, raw: RawModeDefinition, builtin?: RegisteredMode): RegisteredMode {
  const base = builtin?.definition;
  const prompts = mergePrompts(base?.prompts, raw);
  const tools = mergeTools(base?.tools, raw);
  const mainEffort = raw.reasoning?.main_effort ?? base?.reasoning?.mainEffort;
  const workerEffort = raw.reasoning?.worker_effort ?? base?.reasoning?.workerEffort;
  const plugins = mergePlugins(base?.plugins, raw.plugins);
  const sandbox = mergeSandbox(base?.sandbox, raw.sandbox);
  const maxDepth = raw.team?.max_depth ?? base?.team?.maxDepth;
  const asyncCoordinator = raw.team?.async_coordinator ?? base?.team?.asyncCoordinator;
  const asyncWorkers = raw.team?.async_workers ?? base?.team?.asyncWorkers;
  const coordinatorPollIntervalMs =
    raw.team?.coordinator_poll_interval_ms ?? base?.team?.coordinatorPollIntervalMs;
  const workerSoftCheckpointMs = raw.team?.worker_soft_checkpoint_ms ?? base?.team?.workerSoftCheckpointMs;
  const maxActiveDepth1 = raw.team?.max_active_depth1 ?? base?.team?.maxActiveDepth1;
  const isContainerSandbox = Boolean(sandbox && sandbox.backend !== 'host' && sandbox.scope !== 'none');
  const sandboxConcurrency = isContainerSandbox
    ? sandbox?.maxConcurrentContainers !== undefined
      ? Math.max(1, sandbox.maxConcurrentContainers - 1)
      : base?.team?.maxConcurrency
    : undefined;
  const maxConcurrency =
    raw.team?.max_concurrency ?? (isContainerSandbox ? base?.team?.maxConcurrency : undefined);
  const defaultConcurrency = raw.team?.default_concurrency ?? base?.team?.defaultConcurrency;
  if (defaultConcurrency !== undefined && maxConcurrency !== undefined && defaultConcurrency > maxConcurrency)
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Mode ${ref}: team.default_concurrency exceeds team.max_concurrency`,
    );
  const effectiveMaxConcurrency =
    sandboxConcurrency === undefined
      ? maxConcurrency
      : Math.min(sandboxConcurrency, raw.team?.max_concurrency ?? sandboxConcurrency);
  const defaultPreset = raw.team?.default_preset ?? base?.team?.defaultPreset;
  const team =
    defaultPreset !== undefined ||
    maxDepth !== undefined ||
    asyncCoordinator !== undefined ||
    asyncWorkers !== undefined ||
    coordinatorPollIntervalMs !== undefined ||
    workerSoftCheckpointMs !== undefined ||
    maxActiveDepth1 !== undefined ||
    defaultConcurrency !== undefined ||
    effectiveMaxConcurrency !== undefined
      ? {
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          ...(defaultPreset !== undefined ? { defaultPreset } : {}),
          ...(asyncCoordinator !== undefined ? { asyncCoordinator } : {}),
          ...(asyncWorkers !== undefined ? { asyncWorkers } : {}),
          ...(coordinatorPollIntervalMs !== undefined ? { coordinatorPollIntervalMs } : {}),
          ...(workerSoftCheckpointMs !== undefined ? { workerSoftCheckpointMs } : {}),
          ...(maxActiveDepth1 !== undefined ? { maxActiveDepth1 } : {}),
          ...(defaultConcurrency !== undefined ? { defaultConcurrency } : {}),
          ...(effectiveMaxConcurrency !== undefined ? { maxConcurrency: effectiveMaxConcurrency } : {}),
        }
      : undefined;
  const budget = { ...builtin?.budget, overrides: readConfiguredRunBudget(raw.limits) };
  const limits = { ...budget.defaults, ...budget.overrides };
  const worker = readConfiguredWorker(raw.worker, base?.worker);
  const retry = raw.retry ? readModeRetry(raw.retry) : base?.retry;
  if (retry) resolveRetryPolicy(retry);
  const compaction = raw.compaction ? readModeCompaction(raw.compaction) : base?.compaction;
  const diffSidebar = raw.diff_sidebar ?? base?.diffSidebar;
  const webWorkspace = raw.web
    ? parseModeWebWorkspace({
        version: raw.web.version ?? base?.webWorkspace?.version,
        views: raw.web.views ?? base?.webWorkspace?.views,
        settings: {
          defaultView: raw.web.settings?.default_view ?? base?.webWorkspace?.settings?.defaultView,
          compact: raw.web.settings?.compact ?? base?.webWorkspace?.settings?.compact,
        },
      })
    : base?.webWorkspace;
  const definition: ModeDefinition = {
    ref,
    remoteWrite: raw.remote_write ?? base?.remoteWrite ?? false,
    ...(diffSidebar !== undefined ? { diffSidebar } : {}),
    ...(webWorkspace ? { webWorkspace } : {}),
    displayName: raw.display_name ?? base?.displayName ?? ref,
    description:
      raw.description ??
      base?.description ??
      raw.prompts?.instructions ??
      raw.instructions ??
      `Custom mode ${ref}`,
    ...(base?.builtin ? { builtin: true } : {}),
    ...(prompts ? { prompts } : {}),
    ...(tools ? { tools } : {}),
    ...(mainEffort || workerEffort
      ? { reasoning: { ...(mainEffort ? { mainEffort } : {}), ...(workerEffort ? { workerEffort } : {}) } }
      : {}),
    ...(plugins ? { plugins } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(team ? { team } : {}),
    ...(Object.keys(limits).length ? { limits } : {}),
    ...(worker ? { worker } : {}),
    ...(retry ? { retry } : {}),
    ...(compaction ? { compaction } : {}),
  };
  return { definition, budget };
}

interface RegisteredMode {
  readonly definition: ModeDefinition;
  readonly budget: ModeBudgetLayers;
}

function resolveModePluginToolGrants(mode: ModeDefinition) {
  const configured: [string, ModePluginToolsGrant][] = [];
  for (const plugin of mode.plugins ?? []) {
    if (plugin.tools) configured.push([plugin.id, plugin.tools]);
  }
  return { pluginTools: Object.fromEntries(configured) };
}

export function resolveActiveMode(catalog: ProviderCatalog | undefined, requested?: string) {
  const registry = new Map<string, RegisteredMode>(
    BUILTIN_MODES.map((definition) => [
      definition.ref,
      { definition, budget: definition.limits ? { defaults: definition.limits } : {} },
    ]),
  );
  // The global setting overrides the built-in default; an explicit mode setting still takes precedence.
  if (catalog?.workspaceTools !== undefined) {
    const defaultMode = registry.get(DEFAULT_MODE_REF);
    registry.set(
      DEFAULT_MODE_REF,
      configureMode(DEFAULT_MODE_REF, { tools: { workspace_tools: catalog.workspaceTools } }, defaultMode),
    );
  }
  for (const [ref, raw] of Object.entries(catalog?.modes ?? {})) {
    registry.set(ref, configureMode(ref, raw, registry.get(ref)));
  }
  const availableModes = Array.from(registry.values(), ({ definition }) => {
    const sandbox = definition.sandbox;
    if (!sandbox || sandbox.snapshotExclude !== undefined || catalog?.sandboxSnapshotExclude === undefined)
      return definition;
    return { ...definition, sandbox: { ...sandbox, snapshotExclude: [...catalog.sandboxSnapshotExclude] } };
  });
  const raw = requested ?? catalog?.runDefaults?.mode_ref ?? DEFAULT_MODE_REF;
  const activeMode = resolveModeSelector(raw, availableModes);
  if (!activeMode) throw new RuntimeError('INVALID_CONFIG', `Unknown mode: ${raw}`);
  const selected = registry.get(activeMode.ref)!;
  return {
    activeMode,
    availableModes,
    modeBudget: selected.budget,
    budgetFor: (ref: string) => registry.get(ref)?.budget,
    pluginToolGrants: resolveModePluginToolGrants(activeMode),
  };
}

export interface ResolvedModeToolLayers {
  readonly workspaceTools: boolean;
  readonly processManager: boolean;
  readonly builtinAgentTools: boolean;
  readonly allowedTools?: readonly string[];
  readonly deniedTools?: readonly string[];
  readonly permissionMode?: PermissionMode;
}

export function resolveModeToolLayers(
  activeMode: ModeDefinition,
  configWorkspaceTools?: boolean,
): ResolvedModeToolLayers {
  const workspaceTools = activeMode.tools?.workspaceTools ?? Boolean(configWorkspaceTools);
  const processManager = activeMode.tools?.processManager ?? workspaceTools;
  const builtinAgentTools = activeMode.tools?.builtinAgentTools ?? true;
  return {
    workspaceTools,
    processManager,
    builtinAgentTools,
    ...(activeMode.tools?.allowedTools !== undefined ? { allowedTools: activeMode.tools.allowedTools } : {}),
    ...(activeMode.tools?.deniedTools !== undefined ? { deniedTools: activeMode.tools.deniedTools } : {}),
    ...(activeMode.tools?.permissionMode !== undefined
      ? { permissionMode: activeMode.tools.permissionMode }
      : {}),
  };
}
