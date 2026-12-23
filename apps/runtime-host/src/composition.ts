import { sessionQueue } from './session-queue.js';
import { providerSnapshots, type ProviderSnapshots } from './provider-snapshots.js';
import { localAccess } from '@saturn-universe/storage/local-access';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { realpath, stat } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { planContextWindow } from '@saturn-universe/context';
import {
  DEFAULT_MODE_REF,
  RuntimeError,
  agentExecutionRole,
  canonicalJson,
  configForDerivedAgent,
  contextCompactionThreshold,
  earlierDeadline,
  isAsyncCoordinatorConfig,
  isTerminalRunStatus,
  matchesModeSelector,
  resolveModeSelector,
  isLimited,
  normalizeFileUriForPlatform,
  reportDiagnostic,
  defaultTeamConcurrency,
  NO_PROVIDER_CREDENTIAL,
  validateTeamConfig,
  validateTeamWorkspaces,
  validateTeamHintConfig,
  validateWorkSubpath,
} from '@saturn-universe/core';
import type {
  AgentSessionId,
  ApprovalId,
  RequestId,
  SessionId,
  HostProtocolRequest,
  RunConfig,
  JsonValue,
  ExecutionEnvironmentReader,
  ExecutionEnvironment,
  RuntimeClock,
  CommandId,
  RunId,
  TeamConfig,
  TeamMemberConfig,
  RunPluginContributionBindings,
  RuntimeFailure,
} from '@saturn-universe/core';
import { PROJECT_MCP_CONFIG_FILENAME, resolveCredentialMap } from '@saturn-universe/protocol';
import type {
  HostCommandResults,
  RunQueryResult,
  SessionUsageReport,
  TeamInboxResult,
  TeamQueryResult,
} from '@saturn-universe/protocol';
import type { SqliteStore } from '@saturn-universe/storage';
import {
  askOperatorToolName,
  createProcessManager,
  createToolExecutor,
  dataReviewToolSet,
  isContainedPath,
  spawnTeamToolName,
} from '@saturn-universe/tools';
import type { ContainerRunner, ProcessManager } from '@saturn-universe/tools';
import {
  createCommandHandler,
  createContinuationCompletionPolicy,
  createRuntimeJournal,
  createAgentLoop,
  CompactionCache,
  createRunLoop,
  recoverRuntime,
  compactSurface,
  resolveAutoCompactionOptions,
} from '@saturn-universe/runtime';
import { createHostLogger, redactExportValue } from './logger.js';
import { createBoardGrants } from './board-grants.js';
import { createSemanticCompletionJudge } from './completion-judge.js';
import { loadHostConfiguration } from './host-configuration.js';
import { freezeContextExtensions } from './context-extensions.js';
import { createLiveText, runProgress, runTimeline } from './progress.js';
import { createSkillRegistryService } from './skills-runtime.js';
import { createSaturnInspectTool } from './saturn-inspect.js';
import { createSaturnConfigTool, configToolName } from './saturn-config.js';
import { interactiveToolPolicies, isInteractiveToolPolicy } from './cordis/tools/tools-core-plugin.js';
import { createPluginToolExecutionReader, createToolResultReader, runQueryTools } from './tool-result.js';
import { createRunCheckpoint } from './run-checkpoint.js';
import { resolvePluginSessionPaths } from './session-paths.js';
import { createSandboxJobDeliveries, defineSandboxJob } from './sandbox-job.js';
import { answerSideQuestion } from './side-question.js';
import { startHostContext } from './cordis/host-context.js';
import { commandCatalog } from './plugin-command-catalog.js';
import { loadModePlugins } from './cordis/plugin-loader.js';
import type { LoadedHostPlugin } from './cordis/plugin-loader.js';
import { createSessionModeRuntime } from './session-mode-runtime.js';
import type { WorkerModeMounts, WorkerModeRuntime } from './session-mode-runtime.js';
import { executionTarget, primaryRole } from './cordis/scoped-layers.js';
import type { ContributionTarget } from './cordis/scoped-layers.js';
import { resolveActiveMode, resolveModeToolLayers } from './modes.js';
import {
  reasoningCapabilities,
  resolveDefaultReasoning,
  resolveRunDefaults,
  resolveWorkerReasoning,
} from './provider-catalog.js';
import { explicitTimingLimits, hardLimits, readConfiguredWorker } from './run-budget.js';
import { resolveWebSearchKey } from './user-config.js';

type RuntimeOptions = {
  configFile?: string;
  profile?: string;
  taskProfile?: string;
  mode?: string;
  allowUnsafeSandboxFallback?: boolean;
  sandboxRunner?: ContainerRunner;
  hostPlugins?: NonNullable<Parameters<typeof startHostContext>[2]>['requiredPlugins'];
  hostPluginTimeoutMs?: number;
};

interface RuntimeResources {
  hostContext?: Awaited<ReturnType<typeof startHostContext>>;
}

export async function composeRuntime(
  store: SqliteStore,
  root: string,
  options: RuntimeOptions = {},
  diagnosticDestination?: Parameters<typeof createHostLogger>[1],
) {
  const configStarted = performance.now();
  const hostConfiguration = await loadHostConfiguration(root, options.configFile);
  const { activeMode, availableModes } = resolveActiveMode(hostConfiguration.catalog, options.mode);
  const secrets: string[] = [];
  const logger = createHostLogger(secrets, diagnosticDestination);
  logger.info(
    { mode: activeMode.ref, modeConfigMs: Math.round(performance.now() - configStarted) },
    'Mode configuration resolved',
  );
  const processManager = createProcessManager({
    directory: path.join(workspaceDataDir(root), 'processes'),
    async getRunDeadline(runId) {
      const state = await store.stateReader.run(runId as RunId);
      return state.deadlineAt ? Date.parse(state.deadlineAt) : undefined;
    },
    onRecordError: (processId) =>
      logger.error(
        { code: 'PROCESS_RECORD_INVALID', processId },
        'Skipped an invalid process journal; the reservation will not be restarted',
      ),
    onSupervisorError: (processId, scope, executionKey, error) =>
      logger.error(
        {
          code: 'PROCESS_SUPERVISOR_ERROR',
          processId,
          runId: scope.runId,
          executionKey,
          supervisorError: { ...error },
        },
        'Process supervisor reported a failure',
      ),
  });
  // Container ownership labels belong to the workspace. A later Mode mount must
  // not run startup orphan cleanup against other scopes' live containers.
  let sandboxCleanup: Promise<void> | undefined;
  const dependencies = {
    commit: store,
    reader: store,
    receipt: (id: string, hash: string) => store.receipt(id, hash),
    hash: (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex'),
    now: () => new Date().toISOString(),
    id: randomUUID,
    epoch: store.epoch,
    rootUri: pathToFileURL(root).href,
  };
  const shared: SharedHostServices = {
    compactionCache: new CompactionCache(),
    snapshots: await providerSnapshots(root, options, secrets),
    hostConfiguration,
    dependencies,
    journal: createRuntimeJournal(dependencies),
    liveProgress: createLiveText(),
    processManager,
    secrets,
    cleanupSandboxOrphans: {
      get started() {
        return sandboxCleanup !== undefined;
      },
      run: (cleanup) => (sandboxCleanup ??= cleanup()),
    },
  };
  return createSessionModeRuntime({
    snapshots: shared.snapshots,
    store,
    activeMode,
    availableModes,
    processManager,
    logger,
    mount: (mode, workers, plugins) =>
      composeModeRuntime(store, root, { ...options, mode }, diagnosticDestination, shared, workers, plugins),
  });
}

type SharedHostServices = {
  compactionCache: CompactionCache;
  snapshots: ProviderSnapshots;
  hostConfiguration: Awaited<ReturnType<typeof loadHostConfiguration>>;
  dependencies: Parameters<typeof createCommandHandler>[0];
  journal: ReturnType<typeof createRuntimeJournal>;
  liveProgress: ReturnType<typeof createLiveText>;
  processManager: ProcessManager;
  secrets: string[];
  cleanupSandboxOrphans: import('./sandbox-manager.js').WorkspaceSandboxCleanup;
};

async function composeModeRuntime(
  store: SqliteStore,
  root: string,
  options: RuntimeOptions,
  diagnosticDestination: Parameters<typeof createHostLogger>[1],
  shared: SharedHostServices,
  workers: WorkerModeMounts,
  plugins?: readonly LoadedHostPlugin[],
) {
  const resources: RuntimeResources = {};
  try {
    return await assembleRuntime(
      resources,
      store,
      root,
      options,
      diagnosticDestination,
      shared,
      workers,
      plugins,
    );
  } catch (error) {
    try {
      await resources.hostContext?.dispose();
    } finally {
      throw error;
    }
  }
}

async function assembleRuntime(
  resources: RuntimeResources,
  store: SqliteStore,
  root: string,
  options: RuntimeOptions,
  diagnosticDestination: Parameters<typeof createHostLogger>[1],
  shared: SharedHostServices,
  workers: WorkerModeMounts,
  plugins: readonly LoadedHostPlugin[] | undefined,
) {
  const readConfiguration = () => loadHostConfiguration(root, options.configFile);
  const hostConfiguration = shared.hostConfiguration;
  const { catalog, configSource, trustedMcp, mcpServers, mcpServerMeta, mcpJsonError } = hostConfiguration;
  const credentialMap = await resolveCredentialMap(root);
  const otherValues = new Map(credentialMap.values);
  const entryProfile =
    options.profile ?? hostConfiguration.environmentProfile ?? process.env.SATURN_PROVIDER_PROFILE;
  const credential = (ref: string) =>
    ref.startsWith('env:')
      ? (shared.snapshots.current.credentials.get(ref) ?? otherValues.get(ref.slice(4)))
      : undefined;
  const environmentProvider = catalog?.profiles.find(
    ({ name }) => name === hostConfiguration.environmentProfile,
  );
  if (
    environmentProvider &&
    environmentProvider.credentialRef !== NO_PROVIDER_CREDENTIAL &&
    !credential(environmentProvider.credentialRef)?.trim()
  )
    throw new RuntimeError('CREDENTIAL_UNAVAILABLE', 'Environment Provider credential reference unavailable');
  const webSearch = hostConfiguration.webSearch;
  const webSearchKey = resolveWebSearchKey(webSearch, credentialMap.values);
  const initialSecrets = [
    ...credentialMap.secrets,
    ...(webSearchKey ? [webSearchKey] : []),
    ...(catalog?.profiles.flatMap((p) =>
      (p.pool?.members.map((m) => m.apiKeyRef) ?? [p.credentialRef]).map(
        (ref) => credentialMap.values.get(ref.slice(4)) ?? '',
      ),
    ) ?? []),
  ];
  const secrets = shared.secrets;
  // Model credentials live in revision vaults. Mode services that also use
  // those environment variables resolve the current value on demand.
  for (const ref of shared.snapshots.current.credentials.keys()) otherValues.delete(ref.slice(4));
  const logger = createHostLogger(secrets, diagnosticDestination);
  const { activeMode, availableModes, modeBudget, pluginToolGrants } = resolveActiveMode(
    catalog,
    options.mode,
  );
  const toolLayers = resolveModeToolLayers(activeMode, catalog?.workspaceTools);
  const suppressedGuidanceRoles = new Set<'main' | 'worker'>(
    (['main', 'worker'] as const).filter((role) =>
      activeMode.prompts?.roles?.[role]?.some((section) => section.mode === 'replace'),
    ),
  );
  for (const secret of initialSecrets) if (secret && !secrets.includes(secret)) secrets.push(secret);
  const importStarted = performance.now();
  function requiresWorkspace(selector: string) {
    const mode = resolveModeSelector(selector, availableModes);
    if (!mode) return undefined;
    return (
      mode.team?.asyncCoordinator === true &&
      mode.sandbox?.scope === 'per_run_and_worker' &&
      mode.sandbox.backend !== 'host'
    );
  }
  const pluginCommands = commandCatalog(availableModes, hostConfiguration);
  const externalPlugins = plugins ?? (await loadModePlugins(activeMode, hostConfiguration, logger));
  logger.info(
    {
      mode: activeMode.ref,
      count: externalPlugins.length,
      pluginImportMs: Math.round(performance.now() - importStarted),
    },
    'Mode plugins imported',
  );
  const pluginStatuses = new Map<string, Readonly<Record<string, JsonValue>>>();
  const boardGrants = createBoardGrants();
  const skillService = await createSkillRegistryService(root, activeMode, catalog, {
    packageRoot: hostConfiguration.modePackageDirectories.get(activeMode.ref),
  });
  const { dependencies, journal, liveProgress } = shared;
  const { hash, now } = dependencies;
  const clock: RuntimeClock = {
    now,
    async delay(ms, signal) {
      signal.throwIfAborted();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: () => void = () => {};
      try {
        await new Promise<void>((resolve, reject) => {
          timer = setTimeout(resolve, ms);
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        });
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }
    },
  };
  let stopMemberImpl: import('@saturn-universe/tools').TeamMemberAction | undefined;
  let wakeCoordinatorImpl: ((runId: RunId) => boolean) | undefined;
  let steerMemberImpl: import('@saturn-universe/tools').TeamMemberAction | undefined;
  let notifyParentImpl:
    | ((delivery: import('@saturn-universe/tools').TeamNotifyParentDelivery) => Promise<void>)
    | undefined;
  let syncWorkspaceSubpathsImpl:
    | ((
        context: { readonly runId: string; readonly agentSessionId: string; readonly sessionId?: string },
        subpaths: readonly string[],
      ) => Promise<import('./sandbox-manager.js').SandboxMainSyncResult>)
    | undefined;
  const jobDeliveries = createSandboxJobDeliveries(root);
  async function pendingJobOutputs(runId: RunId) {
    try {
      return await jobDeliveries.pending(runId);
    } catch (error) {
      reportDiagnostic(logger, error, randomUUID(), 'JOB_EXPORT_FAILED', { runId });
      throw new RuntimeError('JOB_EXPORT_FAILED', 'Could not read pending sandbox job outputs');
    }
  }
  async function collectJobOutputs(runId: RunId) {
    const pending = await pendingJobOutputs(runId);
    if (!pending.length) return;
    const { route } = await environment.load(runId);
    const failed: string[] = [];
    for (const handle of pending) {
      try {
        await jobDeliveries.collect({ ...route, signal: AbortSignal.timeout(300_000) }, handle);
      } catch (error) {
        reportDiagnostic(logger, error, randomUUID(), 'JOB_EXPORT_FAILED', { runId, handle });
        failed.push(handle);
      }
    }
    if (failed.length)
      return {
        code: 'JOB_EXPORT_FAILED',
        message: 'Could not deliver declared sandbox job outputs for ' + failed.join(', '),
        retryable: false,
      };
  }
  const workerLifecycleListeners = new Set<
    (event: import('@saturn-universe/plugin-sdk').WorkerLifecycleEvent) => void | Promise<void>
  >();
  async function emitWorkerLifecycle(event: import('@saturn-universe/plugin-sdk').WorkerLifecycleEvent) {
    for (const listener of [...workerLifecycleListeners]) {
      try {
        await listener(structuredClone(event));
      } catch (error) {
        logger.error(
          {
            code: 'PLUGIN_WORKER_LIFECYCLE_FAILED',
            memberId: event.memberId,
            phase: event.phase,
            message: redactExportValue(
              error instanceof Error ? error.message : 'Worker lifecycle listener failed',
              secrets,
            ) as JsonValue,
          },
          'Plugin worker lifecycle listener failed',
        );
      }
    }
  }
  async function resolveWorkspaceAssignment({
    runId,
    agentSessionId,
  }: {
    runId: RunId;
    agentSessionId: AgentSessionId;
  }): Promise<{ role: 'main' | 'worker'; workSubpath?: string } | undefined> {
    const main = await store.environmentReader.load(runId);
    if (main.route.agentSessionId === agentSessionId) return { role: 'main' };
    const team = await store.stateReader.team?.(runId);
    let member = team?.members.find((candidate) => candidate.agentSessionId === agentSessionId);
    if (!member?.parent) return undefined;
    // A leaf inherits its parent's assignment when it omits workSubpath.
    while (member?.parent) {
      const env = await store.environmentReader.load(runId, member.agentSessionId);
      const workSubpath = env.config.team?.members.find(({ id }) => id === member?.id)?.workSubpath;
      if (workSubpath) return { role: 'worker', workSubpath: validateWorkSubpath(workSubpath) };
      const parentId: string = member.parent;
      member = team?.members.find(({ id }) => id === parentId);
    }
    return { role: 'worker' };
  }
  const hostContext = await startHostContext(store, root, {
    ...(options.hostPlugins ? { requiredPlugins: options.hostPlugins } : {}),
    ...(options.hostPluginTimeoutMs !== undefined ? { timeoutMs: options.hostPluginTimeoutMs } : {}),
    activeMode,
    sandbox: {
      cleanupOrphans: shared.cleanupSandboxOrphans,
      ...(options.allowUnsafeSandboxFallback ? { allowUnsafeFallback: true } : {}),
      ...(options.sandboxRunner ? { runner: options.sandboxRunner } : {}),
    },
    skillService,
    ...(webSearch && webSearchKey ? { webSearch: { config: webSearch, apiKey: webSearchKey } } : {}),
    externalPlugins,
    logger,
    pluginHostServices: {
      registerSecret(value) {
        if (value.trim() && !secrets.includes(value)) secrets.push(value);
      },
      redactValue(value) {
        return redactExportValue(value, secrets) as JsonValue;
      },
      queryToolExecutions: createPluginToolExecutionReader(store.toolReader, shared.secrets),
      ...(toolLayers.processManager
        ? {
            defineSandboxJob: (pluginId, definition) =>
              defineSandboxJob(pluginId, definition, {
                root,
                processes: shared.processManager,
                artifacts: store.artifactStore,
                deliveries: jobDeliveries,
                sandbox(context) {
                  if (!saturnSandbox)
                    throw new RuntimeError('SANDBOX_UNAVAILABLE', 'Sandbox service is unavailable');
                  return saturnSandbox.jobSandbox(context.runId, context.agentSessionId, context.sessionId);
                },
              }),
          }
        : {}),
      resolveSessionPaths(pluginId, sessionId) {
        return resolvePluginSessionPaths(root, sessionId, pluginId);
      },
      reportPluginStatus(pluginId, status) {
        if (!status) {
          pluginStatuses.delete(pluginId);
          return;
        }
        pluginStatuses.set(
          pluginId,
          redactExportValue(status, secrets) as Readonly<Record<string, JsonValue>>,
        );
      },
      resolveWorkspaceAssignment,
      async syncWorkspaceSubpaths(context, subpaths) {
        if (!syncWorkspaceSubpathsImpl) return { synced: [], skipped: [], partial: false };
        return syncWorkspaceSubpathsImpl(context, subpaths);
      },
      onWorkerLifecycle(listener) {
        workerLifecycleListeners.add(listener);
        return () => {
          workerLifecycleListeners.delete(listener);
        };
      },
      async wakeCoordinator(pluginId, runId) {
        if (!wakeCoordinatorImpl) return false;
        try {
          const { config } = await store.environmentReader.load(runId);
          if (!matchesModeSelector(config.modeRef, activeMode.ref, availableModes)) return false;
          const state = await store.stateReader.run(runId);
          return state.status === 'running' && !state.pluginBlock && wakeCoordinatorImpl(runId);
        } catch (error) {
          if (error instanceof RuntimeError && error.code === 'NOT_FOUND') return false;
          reportDiagnostic(logger, error, randomUUID(), 'COORDINATOR_WAKE_FAILED', { pluginId, runId });
          throw error;
        }
      },
      async createBoardActionGrant(_pluginId, runId, isActive) {
        const { config } = await store.environmentReader.load(runId);
        if (!matchesModeSelector(config.modeRef, activeMode.ref, availableModes) || !activeMode.remoteWrite)
          throw new RuntimeError('MODE_READ_ONLY', 'This Mode cannot grant board actions for this Run');
        if (isTerminalRunStatus((await store.stateReader.run(runId)).status))
          throw new RuntimeError('INVALID_RUN_STATE', 'The Run has already ended');
        return boardGrants.issue(runId, isActive);
      },
    },
    model: {
      snapshots: shared.snapshots,
      catalog,
      entryProfile,
      profile: options.profile,
      taskProfile: options.taskProfile,
      credential,
      hash,
    },
    tools: {
      config: {
        ...catalog,
        ...(mcpServers ? { mcpServers } : {}),
        ...(mcpServerMeta ? { mcpServerMeta } : {}),
        mcpEnvLookup: (name) => credential('env:' + name) ?? process.env[name],
        mcpSecrets: secrets,
        workspaceTools: toolLayers.workspaceTools,
        processManager: toolLayers.processManager,
        builtinAgentTools: toolLayers.builtinAgentTools,
        ...pluginToolGrants,
        ...(toolLayers.allowedTools ? { allowedTools: toolLayers.allowedTools } : {}),
        ...(toolLayers.deniedTools ? { deniedTools: toolLayers.deniedTools } : {}),
        ...(activeMode.sandbox?.workerAllowTargetServices !== undefined
          ? { workerAllowTargetServices: activeMode.sandbox.workerAllowTargetServices }
          : {}),
      },
      trustedConfig: trustedMcp,
      hash,
      resultReader: createToolResultReader(store.toolReader, secrets),
      inspectTool: createSaturnInspectTool(
        store,
        availableModes,
        catalog?.modes,
        pluginCommands,
        configSource,
      ),
      ...(hostConfiguration.configPath
        ? {
            configTool: createSaturnConfigTool(
              store,
              root,
              activeMode.ref,
              hostConfiguration.configPath,
              configSource,
            ),
          }
        : {}),
      artifactStore: store.artifactStore,
      suppressedGuidanceRoles,
      sharedProcessManager: shared.processManager,
      requiresWorkspace,
      resolveWorkerModeRef: (selector) => resolveModeSelector(selector, availableModes)?.ref,
      spawnWorkerChildren: workers.spawnWorkerChildren,
      previousDataReview: (runId) => store.hasNumericReview(runId),
      stopMember: (ctx, memberId, reason) => {
        if (!stopMemberImpl) throw new RuntimeError('INVALID_RUN_STATE', 'Team stopping is not initialized');
        return stopMemberImpl(ctx, memberId, reason);
      },
      steerMember: (ctx, memberId, message) => {
        if (!steerMemberImpl) throw new RuntimeError('INVALID_RUN_STATE', 'Team steering is not initialized');
        return steerMemberImpl(ctx, memberId, message);
      },
      notifyParent: (delivery) => {
        if (!notifyParentImpl) {
          return Promise.reject(new RuntimeError('INVALID_RUN_STATE', 'Team notifier is not initialized'));
        }
        return notifyParentImpl(delivery);
      },
    },
  });
  resources.hostContext = hostContext;
  const { lifecycle } = hostContext;
  const reload = (pluginId?: string) =>
    lifecycle.replace(async (active) => {
      const refreshed = await readConfiguration();
      const refreshedMode = resolveActiveMode(refreshed.catalog, activeMode.ref).activeMode;
      return loadModePlugins(refreshedMode, refreshed, logger, {
        active,
        ...(pluginId === undefined ? {} : { pluginId }),
        ...(options.hostPluginTimeoutMs === undefined ? {} : { timeoutMs: options.hostPluginTimeoutMs }),
      });
    }, pluginId);
  const {
    saturnTools: tools,
    saturnProcessManager: processManager,
    saturnSandbox,
    saturnModel,
    saturnContext,
    saturnHooks: hookRegistry,
  } = hostContext.ctx;
  const { gateway, resolveFrozenModel } = saturnModel;
  const { composer } = saturnContext;
  const { registry } = tools;
  const admission = createCommandHandler(dependencies);
  async function checkWorkingDirectory(uri: string) {
    let working: string;
    try {
      working = await realpath(fileURLToPath(normalizeFileUriForPlatform(uri, process.platform)));
      if (!(await stat(working)).isDirectory()) throw new Error('Not a directory');
    } catch {
      throw new RuntimeError('INVALID_COMMAND', 'Working directory unavailable');
    }
    if (!isContainedPath(root, working))
      throw new RuntimeError('INVALID_COMMAND', 'Working directory must be inside the workspace');
  }
  const environment: ExecutionEnvironmentReader = {
    async load(runId, agentSessionId) {
      const env = await store.environmentReader.load(runId, agentSessionId);
      return {
        ...env,
        workingDirectory: fileURLToPath(normalizeFileUriForPlatform(env.workingDirectory, process.platform)),
      };
    },
  };
  const hooks = (config: RunConfig, env: ExecutionEnvironment) =>
    hookRegistry.forBindings(config.pluginBindings?.hooks ?? [], executionTarget(env));
  function freezeContributions(
    config: RunConfig,
    target: ContributionTarget,
    legacyTeamTools: boolean,
    operatorRequests = !legacyTeamTools,
  ) {
    const { toolSnapshot, pluginBindings } = tools.freeze(config, target, legacyTeamTools, {
      admission: true,
      operatorRequests:
        operatorRequests &&
        config.policyVersion === interactiveToolPolicies.default &&
        !config.nonInteractive,
    });
    const bindings: RunPluginContributionBindings = {
      tools: pluginBindings.tools,
      contextProviders: saturnContext.listBindings(target),
      hooks: hookRegistry.list(target),
    };
    return { bindings, ...(toolSnapshot ? { toolSnapshot } : {}) };
  }
  function freezeDerived(
    config: RunConfig,
    primary: RunPluginContributionBindings,
    legacyTeamTools: boolean,
  ) {
    // Retain the admission-time alternatives for Agent sessions attached after this Run starts.
    const sessionIds = [
      ...new Set([
        ...tools.agentSessionIds(),
        ...saturnContext.agentSessionIds(),
        ...hookRegistry.agentSessionIds(),
      ]),
    ].sort();
    return (['worker', 'search'] as const).flatMap((role) => {
      const base = freezeContributions(config, { role }, legacyTeamTools);
      const variants = sessionIds.flatMap((agentSessionId) => {
        const view = freezeContributions(config, { role, agentSessionId }, legacyTeamTools);
        return canonicalJson(view.bindings) === canonicalJson(base.bindings)
          ? []
          : [{ role, agentSessionId, ...view }];
      });
      return canonicalJson(base.bindings) === canonicalJson(primary)
        ? variants
        : [{ role, ...base }, ...variants];
    });
  }
  const access = localAccess(root);
  const executor = createToolExecutor({
    logger,
    pluginGenerations: (sourceId) =>
      lifecycle
        .status()
        .filter(({ id }) => id === sourceId)
        .map(({ version, status }) => ({ version, status })),
    registry,
    reader: store.toolReader,
    artifactReader: store.artifactStore,
    state: store.stateReader,
    environment,
    journal,
    policy: tools.policy,
    restrictAccess: (request, env, base) =>
      access.restrict(
        request,
        {
          sessionId: env.route.sessionId,
          mode: activeMode.ref,
          main: agentExecutionRole(env.config, env.membership) === 'main' && !env.membership?.searchBranchId,
          sandboxRoot: () => saturnSandbox?.executionBackend.resolveContext(root, env.route).effectiveRoot,
          isolated: saturnSandbox?.isAgentIsolated(env.route.runId, env.route.agentSessionId) ?? false,
        },
        base,
      ),
    hooks,
    onOperatorRequest: workers.watchOperatorRequest,
    async toolPermitScope(env) {
      const { runId, agentSessionId } = env.route;
      if (saturnSandbox?.isAgentIsolated(runId, agentSessionId)) return { key: `${runId}:${agentSessionId}` };
      const hostWorkspace = saturnSandbox?.getHostWorkerWorkspace(runId, agentSessionId);
      const sandbox = activeMode.sandbox;
      if (sandbox && sandbox.backend !== 'host' && sandbox.scope !== 'none') return undefined;
      const memberId =
        !hostWorkspace && env.membership?.role === 'worker' ? env.membership.teamMemberId : undefined;
      const workSubpath =
        memberId &&
        (env.config.team?.members.find(({ id }) => id === memberId)?.workSubpath ??
          (await resolveWorkspaceAssignment(env.route))?.workSubpath);
      const directory =
        hostWorkspace?.sourceDir ??
        (env.membership?.branchWorkingDirectoryUri
          ? path.resolve(env.workingDirectory)
          : workSubpath
            ? path.resolve(root, validateWorkSubpath(workSubpath))
            : undefined);
      if (!directory) return undefined;
      const normalized = process.platform === 'win32' ? directory.toLowerCase() : directory;
      return { key: `${runId}:subpath:${normalized}`, workspaceWriteDirectory: directory };
    },
    clock,
    hash,
    id: randomUUID,
    instanceId: randomUUID(),
    epoch: store.epoch,
  });
  async function verifyConfigVersions(config: RunConfig, deferToolAvailability = false) {
    if (config.providerBinding || config.pluginBindings?.modelProvider) resolveFrozenModel(config);
    await registry.verifyBound(config, { deferToolAvailability });
    const verifyExtensions = ({ contextProviders, hooks }: RunPluginContributionBindings) => {
      for (const { id, version, scopeKey } of contextProviders)
        saturnContext.resolveProvider(id, version, scopeKey);
      for (const binding of hooks) hookRegistry.resolve(binding);
    };
    if (config.pluginBindings) verifyExtensions(config.pluginBindings);
    const { toolSnapshot: _snapshot, ...base } = config;
    for (const { bindings, toolSnapshot } of config.pluginBindings?.derived ?? []) {
      await registry.verifyBound(
        { ...base, pluginBindings: bindings, ...(toolSnapshot ? { toolSnapshot } : {}) },
        { deferToolAvailability },
      );
      verifyExtensions(bindings);
    }
  }
  async function verifyRunVersions(runId: RunId) {
    const { config, route } = await environment.load(runId);
    const state = await store.stateReader.run(runId);
    if (
      state.status !== 'cancelling' &&
      canonicalJson(config.pluginBindings?.runResources ?? []) !==
        canonicalJson(saturnSandbox?.resourceBindings() ?? [])
    )
      throw new RuntimeError(
        'RUN_RESOURCE_UNAVAILABLE',
        'Run resource bindings changed. Restore the original Mode providers before resuming.',
      );
    const remoteRun =
      config.remoteInitiated ||
      state.deliveries?.some((d) => 'memberId' in d.actor && d.status !== 'undelivered');
    if (remoteRun && !resolveModeSelector(config.modeRef, availableModes)?.remoteWrite)
      throw new RuntimeError(
        'PLUGIN_VERSION_UNAVAILABLE',
        'Remote access to the configured Mode is disabled',
      );
    const [owned, turns] = await Promise.all([
      store.stateReader.ownedAgentSessions(runId),
      store.stateReader.turns(runId),
    ]);
    async function verifyPendingTools(agentSessionId: AgentSessionId, runtime: WorkerModeRuntime) {
      for (const turn of turns) {
        if (turn.agentSessionId !== agentSessionId) continue;
        for (const call of await store.toolReader.pending(turn.id)) {
          if (
            call.definition &&
            (call.approval?.status === 'pending' ||
              call.approval?.status === 'approved' ||
              (call.status === 'outcome_unknown' &&
                call.definition.effects !== 'read' &&
                call.definition.supportsReconcile))
          )
            await runtime.verifyTool(call.definition);
        }
      }
    }
    await verifyPendingTools(route.agentSessionId, worker);
    await verifyConfigVersions(config, true);
    const others = new Set([
      ...owned.map(({ id }) => id),
      ...turns.map(({ agentSessionId }) => agentSessionId),
    ]);
    others.delete(route.agentSessionId);
    const team = await store.stateReader.team?.(runId);
    for (const agentSessionId of others) {
      const { config } = await environment.load(runId, agentSessionId);
      shared.snapshots.pin(runId, config.model);
      const member = team?.members.find((member) => member.agentSessionId === agentSessionId);
      if (
        config.modeRef !== activeMode.ref &&
        member &&
        ['completed', 'failed', 'interrupted', 'stopped'].includes(member.status)
      )
        continue;
      if (remoteRun && !resolveModeSelector(config.modeRef, availableModes)?.remoteWrite)
        throw new RuntimeError('PLUGIN_VERSION_UNAVAILABLE', 'Remote access to the worker Mode is disabled');
      const runtime = await workerRuntime(runId, agentSessionId, config.modeRef);
      await verifyPendingTools(agentSessionId, runtime);
      await runtime.verify(config);
    }
  }
  async function allowsRemoteInput(runId: RunId, agentSessionId?: AgentSessionId) {
    const main = await environment.load(runId);
    const target = agentSessionId ? await environment.load(runId, agentSessionId) : main;
    const team = await store.stateReader.team?.(runId);
    const active =
      team?.members.filter((m) => !['completed', 'failed', 'interrupted', 'stopped'].includes(m.status)) ??
      [];
    const others = await Promise.all(
      active
        .filter((m) => m.agentSessionId !== agentSessionId && m.agentSessionId !== main.route.agentSessionId)
        .map((m) => environment.load(runId, m.agentSessionId)),
    );
    return [main, target, ...others].every(
      (env) => resolveModeSelector(env.config.modeRef, availableModes)?.remoteWrite === true,
    );
  }
  const agent = createAgentLoop({
    compactionCache: shared.compactionCache,
    ...(saturnSandbox && {
      checkRunResources: async (input, signal) => {
        await saturnSandbox.checkResources(input.runId, input.agentSessionId, signal);
      },
    }),
    allowsRemoteInput,
    logger,
    environment,
    state: store.stateReader,
    surface: store.surfaceReader,
    journal,
    clock,
    composer,
    gateway,
    hooks,
    executor,
    registry,
    hash,
    id: randomUUID,
    liveText: liveProgress,
    liveAgents: liveProgress,
  });
  const stop = new AbortController();
  const semanticJudge = createSemanticCompletionJudge({
    gateway,
    hash,
    id: randomUUID,
    signal: stop.signal,
  });
  const worker: WorkerModeRuntime = {
    agent,
    executor,
    verify: (config) => verifyConfigVersions(config, true),
    verifyTool: (definition) => registry.resolveFrozen(definition),
    async freeze(parent, team, agentSessionId, member, depth, runConfig) {
      const modeChanged = parent.modeRef !== activeMode.ref;
      const configured = activeMode.worker;
      const selected =
        runConfig.workerModel && member.providerId === undefined && member.modelId === undefined
          ? saturnModel.selectRunModel({ model: runConfig.workerModel }, runConfig.model.providerSnapshot)
          : saturnModel.selectWorkerModel(
              runConfig.model,
              member.providerId?.trim() ?? configured?.providerId,
              member.modelId?.trim() ?? configured?.modelId,
            );
      const routeChanged =
        selected !== undefined || canonicalJson(parent.model) !== canonicalJson(runConfig.model);
      const model = selected?.model ?? runConfig.model;
      const resolved = selected?.resolvedModel ?? resolveFrozenModel(runConfig);
      const { binding } = resolved;
      const capabilities = reasoningCapabilities(resolved);
      const maxTotalTokens =
        member.limits?.maxTotalTokens ??
        configured?.limits?.maxTotalTokens ??
        (modeChanged ? activeMode.limits?.maxTotalTokens : undefined);
      const maxTurns =
        member.limits?.maxTurns ??
        configured?.limits?.maxTurns ??
        (modeChanged ? activeMode.limits?.maxTurns : undefined);
      if ((maxTotalTokens ?? 0) > hardLimits.maxTotalTokens || (maxTurns ?? 0) > hardLimits.maxTurns)
        throw new RuntimeError('INVALID_TEAM_CONFIG', `Worker "${member.id}" limits exceed hard maximum`);
      const { workerLimits: _parentWorkerLimits, ...parentConfig } = parent;
      let config: RunConfig = parentConfig;
      if (modeChanged || routeChanged) {
        const parentSpawn = (parent.pluginBindings?.tools ?? parent.toolSnapshot?.definitions)?.find(
          ({ name }) => name === spawnTeamToolName,
        );
        const legacyTeamTools = parentSpawn !== undefined && ['1', '2', '3'].includes(parentSpawn.version);
        const {
          executionPolicy,
          contextExtensions: _context,
          pluginBindings,
          toolSnapshot: _snapshot,
          workerSoftCheckpointMs: _checkpoint,
          workerSoftCheckpointOnce: _checkpointOnce,
          compaction: _compaction,
          ...base
        } = parentConfig;
        const defaults = resolveRunDefaults(model, catalog?.runDefaults, {
          modeBudget,
          capabilities,
          modeRuntime: activeMode,
          ...(selected?.profileReasoningEffort
            ? { profileReasoningEffort: selected.profileReasoningEffort }
            : {}),
          ...(parent.runtimeOverrides ? { overrides: parent.runtimeOverrides } : {}),
        });
        const { wallTimeMs: modeWallTime, maxTurns: _modeTurns, ...modeLimits } = defaults.limits;
        const limits = {
          ...modeLimits,
          maxTotalTokens: runConfig.limits.maxTotalTokens,
          ...(runConfig.limits.maxTurns !== undefined ? { maxTurns: runConfig.limits.maxTurns } : {}),
          ...(parent.limits.wallTimeMs !== undefined ? { wallTimeMs: parent.limits.wallTimeMs } : {}),
        };
        for (const key of ['maxModelAttempts', 'maxToolCalls', 'maxSteps'] as const) {
          const parentLimit = parent.limits[key];
          if (isLimited(parentLimit))
            limits[key] = isLimited(limits[key]) ? Math.min(limits[key], parentLimit) : parentLimit;
        }
        if (isLimited(modeWallTime)) {
          const limit = limits.subagentWallTimeMs;
          limits.subagentWallTimeMs = isLimited(limit) ? Math.min(limit, modeWallTime) : modeWallTime;
        }
        const { modeEffort: _sourceModeEffort, ...workerReasoning } = parent.workerReasoningDefaults ?? {
          reasoning: parent.responses.reasoning ?? null,
        };
        const modeEffort = activeMode.reasoning?.workerEffort;
        const { reasoning: _reasoning, parallelToolCalls, metadata, ...responses } = parent.responses;
        const workerSoftCheckpointMs = modeChanged
          ? (activeMode.team?.workerSoftCheckpointMs ?? parent.workerSoftCheckpointMs)
          : parent.workerSoftCheckpointMs;
        const workerSoftCheckpointOnce =
          (!modeChanged || activeMode.team?.workerSoftCheckpointMs === undefined) &&
          parent.workerSoftCheckpointOnce;
        const compaction = modeChanged ? defaults.compaction : parent.compaction;
        config = {
          ...base,
          ...(!modeChanged && executionPolicy ? { executionPolicy } : {}),
          model,
          providerBinding: binding,
          modeRef: activeMode.ref,
          ...(routeChanged
            ? {
                responses: {
                  ...responses,
                  ...(parallelToolCalls !== undefined && capabilities.responses?.parallelToolCallsParameter
                    ? { parallelToolCalls: parallelToolCalls && capabilities.parallelToolCalls }
                    : {}),
                  ...(metadata && capabilities.responses?.metadataParameter ? { metadata } : {}),
                },
              }
            : {}),
          ...(parent.workerReasoningDefaults || modeEffort || routeChanged
            ? {
                workerReasoningDefaults: {
                  ...workerReasoning,
                  ...(routeChanged ? { reasoning: defaults.responses.reasoning ?? null } : {}),
                  ...(modeEffort ? { modeEffort } : {}),
                },
              }
            : {}),
          toolSetVersion:
            modeChanged || !capabilities.tools ? tools.defaultVersion(capabilities) : parent.toolSetVersion,
          ...(modeChanged
            ? { teamMaxDepth: Math.min(parent.teamMaxDepth ?? 1, activeMode.team?.maxDepth ?? 1) }
            : {}),
          ...(modeChanged && !legacyTeamTools
            ? {
                teamDefaultConcurrency: activeMode.team?.defaultConcurrency ?? defaultTeamConcurrency,
                teamMaxConcurrency:
                  activeMode.team?.maxConcurrency ??
                  activeMode.team?.defaultConcurrency ??
                  defaultTeamConcurrency,
              }
            : {}),
          ...(workerSoftCheckpointMs !== undefined ? { workerSoftCheckpointMs } : {}),
          ...(workerSoftCheckpointOnce ? { workerSoftCheckpointOnce } : {}),
          ...(modeChanged && toolLayers.permissionMode
            ? { policyVersion: interactiveToolPolicies[toolLayers.permissionMode] }
            : {}),
          limits: modeChanged ? limits : parent.limits,
          retry: modeChanged && (parent.runtimeOverrides || activeMode.retry) ? defaults.retry : parent.retry,
          ...(compaction ? { compaction } : {}),
          ...(modeChanged
            ? await freezeContextExtensions(root, activeMode, catalog?.skills)
            : parent.contextExtensions
              ? { contextExtensions: parent.contextExtensions }
              : {}),
        };
        const parentWorker = configForDerivedAgent(parent, 'worker', agentSessionId);
        const operatorRequests =
          (parentWorker.pluginBindings?.tools ?? parentWorker.toolSnapshot?.definitions)?.some(
            ({ name }) => name === askOperatorToolName,
          ) ?? false;
        const { bindings } = freezeContributions(
          config,
          { role: 'worker', agentSessionId },
          legacyTeamTools,
          operatorRequests,
        );
        config = {
          ...config,
          pluginBindings: {
            ...bindings,
            ...(routeChanged || pluginBindings?.modelProvider
              ? {
                  modelProvider: {
                    profileRef: model.profileRef,
                    providerId: binding.profileId,
                    revision: binding.profileRevision,
                    compatibilityKey: binding.compatibilityKey,
                  },
                }
              : {}),
          },
        };
      }
      if (maxTotalTokens !== undefined || maxTurns !== undefined)
        config = {
          ...config,
          workerLimits: {
            ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
            ...(maxTurns !== undefined ? { maxTurns } : {}),
          },
        };
      return tools.freezeWorker(config, team, agentSessionId, capabilities, { depth });
    },
    start: async (workerInput) => {
      const workerEnv = await environment.load(workerInput.runId, workerInput.agentSessionId);
      const sessionId = workerEnv.route.sessionId;
      if (saturnSandbox) {
        const workSubpath =
          workerInput.workSubpath ??
          (activeMode.sandbox?.backend === 'host' && activeMode.sandbox.scope === 'per_run_and_worker'
            ? (await resolveWorkspaceAssignment(workerEnv.route))?.workSubpath
            : undefined);
        await saturnSandbox.ensureWorkerSandbox({
          ...workerInput,
          sessionId,
          ...(workSubpath !== undefined ? { workSubpath } : {}),
        });
      }
      await emitWorkerLifecycle({
        phase: 'started',
        runId: workerInput.runId,
        sessionId,
        memberId: workerInput.memberId,
        ...(workerInput.parentMemberId !== undefined ? { parentMemberId: workerInput.parentMemberId } : {}),
        ...(workerInput.workSubpath !== undefined ? { workSubpath: workerInput.workSubpath } : {}),
      });
    },
    complete: async (workerInput) => {
      const workerEnv = await environment
        .load(workerInput.runId, workerInput.agentSessionId)
        .catch(() => undefined);
      const sessionId = workerEnv?.route.sessionId;
      let usage: { readonly inputTokens: number; readonly outputTokens: number } | undefined;
      try {
        const turns = await store.stateReader.turns(workerInput.runId);
        const workerTurns = turns.filter((turn) => turn.agentSessionId === workerInput.agentSessionId);
        let inputTokens = 0;
        let outputTokens = 0;
        let sawUsage = false;
        for (const turn of workerTurns) {
          for (const attempt of await store.stateReader.modelAttempts(turn.id)) {
            const u =
              attempt.status === 'responded'
                ? attempt.response.usage
                : attempt.status === 'failed'
                  ? attempt.chargedUsage
                  : undefined;
            if (u) {
              inputTokens += u.inputTokens;
              outputTokens += u.outputTokens;
              sawUsage = true;
            }
          }
        }
        if (sawUsage) usage = { inputTokens, outputTokens };
      } catch {
        // Worker token aggregation is best-effort telemetry.
      }
      if (saturnSandbox) {
        if (
          saturnSandbox.executionBackend.kind === 'native' &&
          saturnSandbox.isAgentIsolated(workerInput.runId, workerInput.agentSessionId)
        ) {
          const view = saturnSandbox.executionBackend.resolveContext(root, workerInput);
          const results = await processManager?.stopWorkspace(view.effectiveRoot);
          if (results?.some((p) => p.status !== 'exited' || !p.terminationConfirmed))
            throw new RuntimeError(
              'PROCESS_CLEANUP_UNCONFIRMED',
              'Cannot confirm native Worker exit. Working copy retained.',
            );
        }
        await saturnSandbox.teardownWorker(workerInput.runId, workerInput.agentSessionId, workerInput.status);
      }
      await emitWorkerLifecycle({
        phase: 'completed',
        runId: workerInput.runId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        memberId: workerInput.memberId,
        ...(workerInput.parentMemberId !== undefined ? { parentMemberId: workerInput.parentMemberId } : {}),
        ...(workerInput.workSubpath !== undefined ? { workSubpath: workerInput.workSubpath } : {}),
        status: workerInput.status,
        ...(usage ? { usage } : {}),
      });
    },
  };
  async function workerRuntime(runId: RunId, agentSessionId: AgentSessionId, modeRef?: string) {
    const selector = modeRef ?? (await environment.load(runId, agentSessionId)).config.modeRef;
    const ref = resolveModeSelector(selector, availableModes)?.ref;
    if (!ref && selector.includes('@'))
      throw new RuntimeError('PLUGIN_VERSION_UNAVAILABLE', `Worker Mode ${selector} is unavailable`);
    return ref && ref !== activeMode.ref ? workers.acquire(ref, runId, agentSessionId) : worker;
  }
  async function freezeWorker(
    runId: RunId,
    parent: RunConfig,
    team: TeamConfig,
    agentSessionId: AgentSessionId,
    member: TeamMemberConfig,
    staticAdmission = false,
  ) {
    let selector = member.modeRef;
    let depth = (parent.agentDepth ?? 0) + 1;
    let ancestor = team.members.find(({ id }) => id === member.parent);
    while (ancestor) {
      selector ??= ancestor.modeRef;
      depth++;
      const ancestorParent = ancestor.parent;
      ancestor = team.members.find(({ id }) => id === ancestorParent);
    }
    if (parent.policyVersion === 'web-org-v1')
      throw new RuntimeError('MODE_FORBIDDEN', 'Managed web Runs cannot delegate to worker configurations');
    const selectedMode = resolveModeSelector(selector ?? parent.modeRef, availableModes);
    if (!selectedMode)
      throw new RuntimeError('INVALID_TEAM_CONFIG', `Unknown worker Mode: ${selector ?? parent.modeRef}`);
    if (
      (parent.remoteInitiated ||
        (!staticAdmission &&
          (await store.stateReader.run(runId)).deliveries?.some(
            (d) => 'memberId' in d.actor && d.status !== 'undelivered',
          ))) &&
      !selectedMode.remoteWrite
    )
      throw new RuntimeError('MODE_READ_ONLY', 'This worker Mode does not accept remote tasks');
    const runConfig =
      staticAdmission || (parent.agentDepth ?? 0) === 0 ? parent : (await environment.load(runId)).config;
    const runtime = await workerRuntime(runId, agentSessionId, selectedMode.ref);
    try {
      const frozen = await runtime.freeze(parent, team, agentSessionId, member, depth, runConfig);
      shared.snapshots.pin(runId, frozen.model);
      return frozen;
    } catch (error) {
      await workers.release(runId, agentSessionId);
      if (error instanceof RuntimeError && error.code === 'INVALID_TEAM_CONFIG')
        throw new RuntimeError(error.code, `Worker "${member.id}": ${error.message}`);
      throw error;
    }
  }
  const loop = createRunLoop({
    ...dependencies,
    journal,
    state: store.stateReader,
    environment,
    agent: {
      ...agent,
      async resume(input, signal) {
        return (await workerRuntime(input.runId, input.agentSessionId)).agent.resume(input, signal);
      },
      async steer(agentSessionId, commandId, command) {
        return (await workerRuntime(command.runId, agentSessionId)).agent.steer(
          agentSessionId,
          commandId,
          command,
        );
      },
    },
    tools: store.toolReader,
    async settleWorkerUnknown(runId, turnId) {
      const turn = await store.stateReader.turn(turnId);
      const { executor } = await workerRuntime(runId, turn.agentSessionId);
      return executor.settleUnknown(runId, turnId);
    },
    surface: store.surfaceReader,
    freezeWorkerConfig: freezeWorker,
    requiresWorkspace,
    verifyPluginVersions: verifyRunVersions,
    beforeComplete: collectJobOutputs,
    completionPolicy: createContinuationCompletionPolicy({ semanticJudge }),
    completionGuard(config, agentSessionId) {
      const guard = hookRegistry.forBindings(config.pluginBindings?.hooks ?? [], {
        role: primaryRole(config),
        agentSessionId,
      }).guardCompletion;
      if (!guard) return undefined;
      return async (input) => {
        const verdict = await guard(input);
        return redactExportValue(verdict, secrets) as typeof verdict;
      };
    },
    createCheckpoint: (input, prior) => createRunCheckpoint(store.surfaceReader, input, prior),
    async onWorkerStart(input) {
      const { parentAgentSessionId, ...details } = input;
      const runtime = await workerRuntime(input.runId, input.agentSessionId);
      const sameParentMode =
        parentAgentSessionId &&
        (await environment.load(input.runId, parentAgentSessionId)).config.modeRef ===
          (await environment.load(input.runId, input.agentSessionId)).config.modeRef;
      await runtime.start({ ...details, ...(sameParentMode ? { parentAgentSessionId } : {}) });
    },
    async onWorkerComplete(input) {
      try {
        const { config } = await environment.load(input.runId, input.agentSessionId);
        const runtime = matchesModeSelector(config.modeRef, activeMode.ref, availableModes)
          ? worker
          : workers.find(input.runId, input.agentSessionId);
        await runtime?.complete(input);
      } finally {
        await workers.release(input.runId, input.agentSessionId);
      }
    },
    onWorkerCleanupError(runId, memberId, error) {
      reportDiagnostic(logger, error, randomUUID(), 'WORKER_CLEANUP_FAILED', { runId, memberId });
    },
  });
  steerMemberImpl = loop.steerMember;
  stopMemberImpl = loop.stopMember;
  wakeCoordinatorImpl = loop.wakeCoordinator;
  notifyParentImpl = async ({ runId, from, to, messageId, text }) => {
    const { route } = await environment.load(runId);
    const scope = { kind: 'run' as const, workspaceId: route.workspaceId, sessionId: route.sessionId, runId };
    await journal.append(`team:${runId}:notify:${messageId}`, [
      journal.event('run.team.message.sent', scope, { messageId, from, to, text }),
    ]);
    void workers
      .wake(runId)
      .catch((error) => reportDiagnostic(logger, error, randomUUID(), 'TEAM_WAKE_FAILED', { runId }));
  };
  syncWorkspaceSubpathsImpl = async ({ runId, sessionId }, subpaths) => {
    if (!saturnSandbox || !subpaths.length) return { synced: [], skipped: [], partial: false };
    return saturnSandbox.syncMainWorkspaceSubpaths(runId as RunId, subpaths, sessionId);
  };
  const tasks = new Set<Promise<void>>();
  const requests = new Set<Promise<JsonValue>>();
  const failures: { runId: string; code: string; diagnosticId: string }[] = [];
  const deadlines = new Map<RunId, ReturnType<typeof setTimeout>>();
  type PrepareRun = (signal: AbortSignal) => Promise<void>;
  type ScheduledRun = { work: Promise<void>; rerun: boolean; prepareRerun?: PrepareRun };
  const scheduled = new Map<RunId, ScheduledRun>();
  let closing = false;
  let closeTask: Promise<void> | undefined;
  async function cleanupRunProcesses(runId: string, terminalStatus?: string) {
    if (terminalStatus === 'cancelled' || terminalStatus === 'failed') {
      const env = await store.environmentReader.load(runId as RunId).catch(() => undefined);
      if (env) shared.compactionCache.invalidate(env.route.sessionId);
    }
    shared.snapshots.release(runId as RunId);
    executor.clearRun(runId as RunId);
    await workers.release(runId as RunId);
    const processes = await processManager?.stopRun(runId);
    for (const process of processes ?? []) {
      if (process.status === 'unknown' || !process.terminationConfirmed)
        logger.error(
          { code: 'PROCESS_CLEANUP_UNCONFIRMED', runId, processId: process.processId },
          'Managed process cleanup requires inspection',
        );
    }
    if (
      saturnSandbox?.executionBackend.kind === 'native' &&
      processes?.some((p) => p.status !== 'exited' || !p.terminationConfirmed)
    )
      throw new RuntimeError(
        'PROCESS_CLEANUP_UNCONFIRMED',
        'Cannot confirm native process exit. Working copy retained.',
      );
    await saturnSandbox?.teardownRun(runId as RunId, terminalStatus);
  }
  async function failDrivenRun(
    runId: RunId,
    failure: RuntimeFailure & { diagnosticId: string },
  ): Promise<void> {
    const state = await store.stateReader.run(runId);
    if (isTerminalRunStatus(state.status)) return;
    const { route: mainRoute } = await store.environmentReader.load(runId);
    const { workspaceId, sessionId } = mainRoute;
    const scope = { kind: 'run' as const, workspaceId, sessionId, runId };
    // The terminal batch requires all live turns to be settled and all owned streams archived.
    for (const turnId of state.activeTurnIds) {
      const { agentSessionId } = await store.stateReader.turn(turnId);
      const { route } = await store.environmentReader.load(runId, agentSessionId);
      try {
        const pending = await store.stateReader.pendingTools(turnId);
        const assistants = new Set(pending.map(({ call }) => call.assistantMessageId));
        for (const assistantMessageId of assistants) {
          const runtime = await workerRuntime(runId, agentSessionId);
          await runtime.executor.executeBatch({
            ...route,
            turnId,
            assistantMessageId,
            signal: AbortSignal.abort(),
          });
        }
      } catch (error) {
        reportDiagnostic(logger, error, failure.diagnosticId, 'DRIVER_FAILURE_TOOL_CLEANUP_FAILED', {
          runId,
          turnId,
        });
      }
      const current = await store.stateReader.run(runId);
      if (isTerminalRunStatus(current.status)) return;
      if (!current.activeTurnIds.includes(turnId)) continue;
      const attempts = await store.stateReader.modelAttempts(turnId);
      const steps = await store.stateReader.steps(turnId);
      await journal.append(`run:${runId}:driver-failure:turn:${turnId}:${current.throughPosition}`, [
        ...attempts
          .filter(({ status }) => status === 'requested')
          .map(({ request, stepId }) =>
            journal.event('model.failed', route, {
              requestId: request.id,
              stepId,
              error: {
                code: 'response_not_committed',
                message: failure.message,
                retryable: false,
                outcomeUnknown: true,
              },
            }),
          ),
        ...steps
          .filter(({ status }) => status === 'running')
          .map(({ id }) => journal.event('step.failed', route, { stepId: id, error: failure })),
        journal.event('turn.failed', route, { turnId, error: failure, usage: current.chargedUsage }),
      ]);
    }
    const latest = await store.stateReader.run(runId);
    if (isTerminalRunStatus(latest.status)) return;
    const owned = await store.stateReader.ownedAgentSessions(runId);
    await journal.append(`run:${runId}:driver-failure:${latest.throughPosition}`, [
      journal.event('run.failed', scope, { error: failure, usage: latest.chargedUsage }),
      ...owned
        .filter(({ status }) => status === 'open')
        .map(({ id, agentId }) =>
          journal.event(
            'agent_session.archived',
            { ...mainRoute, agentSessionId: id, agentId },
            { reason: 'run_ended' },
          ),
        ),
    ]);
  }
  function track(work: Promise<void>, runId: RunId, done?: () => void) {
    const tracked = work
      .catch(async (error: unknown) => {
        const diagnosticId = randomUUID();
        const code = error instanceof RuntimeError ? error.code : 'DRIVER_FAILED';
        const driverFailure = { runId, code, diagnosticId };
        failures.push(driverFailure);
        if (failures.length > 100) failures.shift();
        reportDiagnostic(logger, error, diagnosticId, 'DRIVER_FAILED', { runId });
        clearTimeout(deadlines.get(runId));
        deadlines.delete(runId);
        const reason = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
        const message = String(redactExportValue(reason, shared.secrets))
          .replace(/[\x00-\x1f\x7f]/g, ' ')
          .trim()
          .slice(0, 1024);
        const failure = {
          code,
          message: message || 'The run driver stopped unexpectedly.',
          retryable: false,
          diagnosticId,
        };
        for (let attempt = 0; ; attempt++) {
          try {
            await failDrivenRun(runId, failure);
            break;
          } catch (failureError) {
            if (
              attempt < 4 &&
              failureError instanceof RuntimeError &&
              ['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED', 'STORAGE_BUSY'].includes(
                failureError.code,
              )
            ) {
              await delay(25 * 2 ** attempt);
              continue;
            }
            driverFailure.code = 'DRIVER_FAILURE_PERSIST_FAILED';
            reportDiagnostic(logger, failureError, diagnosticId, 'DRIVER_FAILURE_PERSIST_FAILED', { runId });
            break;
          }
        }
        await cleanupRunProcesses(runId, 'failed').catch((cleanupError) =>
          reportDiagnostic(logger, cleanupError, diagnosticId, 'DRIVER_FAILURE_PROCESS_CLEANUP_FAILED', {
            runId,
          }),
        );
      })
      .finally(() => {
        tasks.delete(tracked);
        done?.();
      });
    tasks.add(tracked);
    return tracked;
  }
  async function driveScheduledRun(runId: RunId, prepare: PrepareRun): Promise<void> {
    let busy: RuntimeError | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        if (busy) {
          if (closing || stop.signal.aborted) break;
          const state = await store.stateReader.run(runId);
          if (isTerminalRunStatus(state.status)) return;
          if (state.status !== 'created' && state.status !== 'cancelling') {
            // Team failure handling may already have interrupted active workers.
            if (((await store.stateReader.team?.(runId))?.members.length ?? 0) > 1) break;
            const inFlight = await Promise.all(
              state.activeTurnIds.map(async (turnId) => {
                const [models, tools] = await Promise.all([
                  store.stateReader.modelAttempts(turnId),
                  store.stateReader.pendingTools(turnId),
                ]);
                return (
                  models.some(({ status }) => status === 'requested') ||
                  tools.some(
                    ({ status, definition }) =>
                      (status === 'running' || status === 'outcome_unknown') &&
                      definition?.effects !== 'read',
                  )
                );
              }),
            );
            if (inFlight.some(Boolean)) break;
          }
        }
        await loop.drive(runId, stop.signal, prepare);
        return;
      } catch (error) {
        // STORAGE_BUSY means the store rejected work before admitting it to the queue.
        if (!(error instanceof RuntimeError) || error.code !== 'STORAGE_BUSY' || attempt >= 4) throw error;
        busy = error;
        await delay(25 * 2 ** attempt);
      }
    }
    throw busy;
  }
  function schedule(runId: RunId, prepare?: PrepareRun): Promise<void> | undefined {
    if (closing) return;
    const current = scheduled.get(runId);
    if (current) {
      current.rerun = true;
      if (prepare) current.prepareRerun = prepare;
      return current.work;
    }
    clearTimeout(deadlines.get(runId));
    deadlines.delete(runId);
    const entry: ScheduledRun = { work: Promise.resolve(), rerun: false };
    const releaseRun = lifecycle.trackRun(runId);
    const prepareRun = async (signal: AbortSignal) => {
      if (saturnSandbox) {
        const mainEnv = await environment.load(runId);
        const preserveJobOutputs = (await pendingJobOutputs(runId)).length > 0;
        await saturnSandbox.ensureMainSandbox(
          runId,
          mainEnv.route.agentSessionId,
          mainEnv.route.sessionId,
          signal,
          { preserveJobOutputs },
        );
        await saturnSandbox.checkResources(runId, mainEnv.route.agentSessionId, signal);
      }
      await prepare?.(signal);
    };
    let canRerun = false;
    const drive = driveScheduledRun(runId, prepareRun).then(async () => {
      const state = await store.stateReader.run(runId);
      if (isTerminalRunStatus(state.status)) await cleanupRunProcesses(runId, state.status);
      clearTimeout(deadlines.get(runId));
      deadlines.delete(runId);
      if (!closing && state.status === 'paused' && !state.pluginBlock) {
        const blockedDeadlines = await Promise.all(
          state.blockedTurnIds.map(async (turnId) => {
            const result = await store.stateReader.turnResult(turnId);
            if (result?.status === 'paused' && result.reason === 'approval') return;
            return (await store.stateReader.turn(turnId)).deadlineAt;
          }),
        );
        const nextDeadline = [state.deadlineAt, ...blockedDeadlines].reduce<string | undefined>(
          (min, value) => earlierDeadline(min, value),
          undefined,
        );
        if (!closing && nextDeadline)
          deadlines.set(
            runId,
            setTimeout(
              () => {
                deadlines.delete(runId);
                schedule(runId);
              },
              Math.min(2147483647, Math.max(0, Date.parse(nextDeadline) - Date.parse(clock.now()))),
            ),
          );
      }
      canRerun = ['running', 'paused'].includes(state.status) && !state.pluginBlock;
    });
    entry.work = track(drive, runId, () => {
      try {
        if (scheduled.get(runId) !== entry) return;
        scheduled.delete(runId);
        if (!closing && entry.rerun && canRerun) schedule(runId, entry.prepareRerun);
      } finally {
        releaseRun();
      }
    });
    scheduled.set(runId, entry);
    return entry.work;
  }
  async function maybeResume(runId: RunId, key: string) {
    if (closing) return;
    const state = await store.stateReader.run(runId);
    if (
      ['running', 'paused'].includes(state.status) &&
      ((await store.stateReader.team?.(runId))?.members.length ?? 0) > 1
    ) {
      // The Team driver claims a free slot before appending the eligible Turn's resume event.
      const checked = loop.wakeTeam(runId);
      if (checked || state.status === 'running') {
        schedule(runId);
        await checked;
        return;
      }
    }
    if (state.status !== 'paused') return;
    try {
      if (!(await loop.resumeAutomatically(runId, key as CommandId))) return;
    } catch (error) {
      if (error instanceof RuntimeError && ['RUN_BLOCKED', 'PLUGIN_VERSION_UNAVAILABLE'].includes(error.code))
        return;
      if (
        !(error instanceof RuntimeError) ||
        !['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED'].includes(error.code) ||
        (await store.stateReader.run(runId)).status === 'paused'
      )
        throw error;
    }
    schedule(runId);
  }
  async function recoverRun(runId: RunId, onPrepared?: () => void) {
    const { config } = await environment.load(runId);
    shared.snapshots.pin(runId, config.model);
    if (config.workerModel) shared.snapshots.pin(runId, config.workerModel);
    if (config.summaryFallback) shared.snapshots.pin(runId, config.summaryFallback.model);
    return recoverRuntime(
      {
        reader: store,
        state: store.stateReader,
        environment,
        tools: store.toolReader,
        executor: {
          async executeBatch(input) {
            return (await workerRuntime(input.runId, input.agentSessionId)).executor.executeBatch(input);
          },
          async recover(input) {
            return (await workerRuntime(input.runId, input.agentSessionId)).executor.recover(input);
          },
        },
        clock,
        hash,
        loop,
        signal: stop.signal,
      },
      (id, prepare) => {
        if (!onPrepared) {
          schedule(id, prepare);
          return;
        }
        const work = schedule(id, async (signal) => {
          try {
            await prepare(signal);
          } finally {
            onPrepared();
          }
        });
        if (work) void work.then(onPrepared, onPrepared);
        else onPrepared();
      },
      [runId],
    );
  }
  let stopRunsTask: Promise<void> | undefined;
  const stopRuns = () => (stopRunsTask ??= loop.stop());
  async function shutdown() {
    closing = true;
    agent.closeCompaction();
    const stopLifecycle = lifecycle.stop();
    for (const timer of deadlines.values()) clearTimeout(timer);
    deadlines.clear();
    try {
      await stopRuns();
    } finally {
      stop.abort();
      try {
        await Promise.allSettled(requests);
        await stopLifecycle;
        const failed = (await Promise.allSettled(tasks)).find((task) => task.status === 'rejected');
        if (failed) throw failed.reason;
      } finally {
        await hostContext.dispose();
      }
    }
  }
  async function withRun<T>(runId: RunId, work: () => Promise<T>) {
    const release = lifecycle.trackRun(runId);
    try {
      return await work();
    } finally {
      release();
    }
  }
  const runtime = {
    get status() {
      const boardUrl = [...pluginStatuses.values()].find(
        (entry): entry is typeof entry & { boardUrl: string } =>
          typeof entry.boardUrl === 'string' && entry.boardUrl.length > 0,
      )?.boardUrl;
      return {
        ...saturnModel.statusSummary(),
        configSource: shared.snapshots.current.configSource,
        providerReload: shared.snapshots.status,
        ...(catalog?.idleTimeoutMs ? { idleTimeoutMs: catalog.idleTimeoutMs } : {}),
        ...(catalog?.exitPolicy && catalog.exitPolicy !== 'keep_alive'
          ? { exitPolicy: catalog.exitPolicy }
          : {}),
        plugins: lifecycle.status(),
        workspaceTools: toolLayers.workspaceTools,
        ...(saturnSandbox ? { sandbox: saturnSandbox.status() } : {}),
        ...(boardUrl ? { boardUrl } : {}),
        boardPending: [...pluginStatuses.values()].some((entry) => entry.boardPending === true),
        activeMode: {
          ref: activeMode.ref,
          ...(activeMode.remoteWrite ? { remoteWrite: true } : {}),
          ...(activeMode.diffSidebar !== undefined ? { diffSidebar: activeMode.diffSidebar } : {}),
          ...(activeMode.webWorkspace ? { webWorkspace: activeMode.webWorkspace } : {}),
          displayName: activeMode.displayName,
          description: activeMode.description,
        },
        ...(pluginCommands.length ? { pluginCommands } : {}),
        availableModes: availableModes.map(
          ({ ref, displayName, description, remoteWrite, diffSidebar, webWorkspace }) => ({
            ...(webWorkspace ? { webWorkspace } : {}),
            ...(diffSidebar !== undefined ? { diffSidebar } : {}),
            ...(remoteWrite ? { remoteWrite } : {}),
            ref,
            displayName,
            description,
          }),
        ),
        modes: Object.keys(catalog?.modes ?? {}),
        skills: Object.keys(catalog?.skills ?? {}),
        discoveredSkills: skillService.summaries(),
        teamPresets: Object.keys(catalog?.teamPresets ?? {}),
        ...(tools.mcpServers.length || mcpJsonError
          ? {
              mcpServers: [
                ...tools.mcpServers,
                ...(mcpJsonError
                  ? [
                      {
                        id: PROJECT_MCP_CONFIG_FILENAME,
                        scope: 'project' as const,
                        discovery: 'unavailable' as const,
                        toolCount: 0,
                        error: mcpJsonError,
                      },
                    ]
                  : []),
              ],
            }
          : {}),
        driverFailures: failures,
        ...(shared.snapshots.current.catalog?.taskProfiles
          ? { taskProfiles: shared.snapshots.current.catalog.taskProfiles }
          : {}),
        ...(catalog?.runDefaults
          ? {
              runDefaults: {
                ...(catalog.runDefaults.permission_mode
                  ? { permissionMode: catalog.runDefaults.permission_mode }
                  : {}),
                ...(catalog.runDefaults.reasoning_effort
                  ? { reasoningEffort: catalog.runDefaults.reasoning_effort }
                  : {}),
                ...(catalog.runDefaults.worker_reasoning_effort
                  ? { workerReasoningEffort: catalog.runDefaults.worker_reasoning_effort }
                  : {}),
                ...(catalog.runDefaults.mode_ref ? { modeRef: catalog.runDefaults.mode_ref } : {}),
              },
            }
          : {}),
      };
    },
    recoverRun,
    get hasActiveWork() {
      return tasks.size > 0 || requests.size > 0 || scheduled.size > 0 || !!saturnSandbox?.hasPendingWork;
    },
    stopAdmission() {
      closing = true;
    },
    stopRuns,
    wakeTeam: loop.wakeTeam,
    spawnWorkerChildren: loop.spawnWorkerChildren,
    async expireOperatorRequest(runId: RunId, requestId: ApprovalId) {
      const { status } = await store.stateReader.run(runId);
      if (isTerminalRunStatus(status) || status === 'cancelling') return;
      if (await executor.expireOperatorRequest(requestId))
        await maybeResume(runId, `approval:${requestId}:expired:resume`);
    },
    worker,
    activePlugins: () => lifecycle.activePlugins(),
    handle(request: HostProtocolRequest, requestSignal?: AbortSignal): Promise<JsonValue> {
      if (closing) return Promise.reject(new RuntimeError('HOST_CLOSING', 'Host is shutting down'));
      const task = handle(request, requestSignal).finally(() => requests.delete(task));
      requests.add(task);
      return task;
    },
    reloadPlugins: () => reload(),
    reloadPlugin: (pluginId: string) => reload(pluginId),
    deactivatePlugin: (pluginId: string) => lifecycle.deactivate(pluginId),
    pluginGenerations: () => lifecycle.status(),
    drainPlugins: () => lifecycle.drain(),
    close: () => (closeTask ??= shutdown()),
  };
  return runtime;

  async function handle(request: HostProtocolRequest, requestSignal?: AbortSignal): Promise<JsonValue> {
    const { actor, webProvider } = request;
    const { command } = request;
    const commandId = actor
      ? (('member:' + hash([actor.memberId, request.commandId])) as typeof request.commandId)
      : request.commandId;
    if (actor && command.type === 'session.create' && !activeMode.remoteWrite)
      throw new RuntimeError('MODE_READ_ONLY', 'Mode is read-only');
    switch (command.type) {
      case 'board.action': {
        const { runId, action } = command;
        if (
          !actor ||
          actor.role === 'observer' ||
          (action.kind !== 'planner_hint' && actor.role !== 'lead') ||
          !boardGrants.allows(runId, command.grant)
        )
          throw new RuntimeError('REMOTE_FORBIDDEN', 'Board action is not authorized for this Run');
        if (
          action.kind === 'artifacts_list' ||
          action.kind === 'artifacts_verify' ||
          action.kind === 'artifacts_export'
        ) {
          if (process.env.SATURN_BOARD_ARTIFACTS !== '1' || request.memberScope?.agentTargets)
            throw new RuntimeError('REMOTE_FORBIDDEN', 'Board delivery access disabled');
          const { boardDeliveries } = await import('./board-deliveries.js');
          return boardDeliveries(
            workspaceDataDir(root),
            runId,
            await store.runSessionId(runId),
            action,
            () => boardGrants.allows(runId, command.grant),
            requestSignal,
          );
        }
        const delegated = { ...request, commandId: `board:${request.commandId}` as typeof request.commandId };
        const key = `member:${hash([actor.memberId, delegated.commandId])}`;
        if (action.kind === 'approval') {
          const call = await store.toolReader.read(action.toolCallId);
          if (call.runId !== runId)
            throw new RuntimeError('REMOTE_FORBIDDEN', 'Approval is outside this Run');
          if (
            call.approval?.status === 'pending' &&
            Date.parse(call.approval.request.expiresAt) <= Date.now()
          )
            throw new RuntimeError('APPROVAL_EXPIRED', 'Approval expired');
          const { kind: _, ...decision } = action;
          const result = (await handle(
            { ...delegated, command: { type: 'tool.approval.resolve', decision } },
            requestSignal,
          )) as HostCommandResults['tool.approval.resolve'];
          if (result.outcome === 'already_processed')
            throw new RuntimeError('APPROVAL_CONFLICT', 'Approval already resolved');
        } else if (action.kind === 'planner_hint') {
          const main = await environment.load(runId);
          const target = await environment.load(runId, action.agentSessionId);
          if (
            agentExecutionRole(target.config, target.membership) !== 'planner' &&
            !(
              target.route.agentSessionId === main.route.agentSessionId &&
              isAsyncCoordinatorConfig(main.config)
            )
          )
            throw new RuntimeError('INVALID_TARGET', 'Select the Planner or Coordinator for this Run');
          if (!(await store.receipt(key))) {
            const turns = await store.stateReader.turns(runId);
            const activeTurn = turns.some(
              (turn) =>
                turn.agentSessionId === action.agentSessionId &&
                ['queued', 'running', 'paused'].includes(turn.status),
            );
            const coordinating =
              target.route.agentSessionId === main.route.agentSessionId &&
              (await store.stateReader.team?.(runId))?.members.some(
                (member) =>
                  member.parent && ['waiting', 'queued', 'running', 'paused'].includes(member.status),
              );
            if (!activeTurn && !coordinating)
              throw new RuntimeError('TARGET_ENDED', 'Planner has no work to steer');
          }
          await handle(
            {
              ...delegated,
              command: {
                type: 'run.steer',
                runId,
                agentSessionId: action.agentSessionId,
                content: action.content,
              },
            },
            requestSignal,
          );
        } else {
          const { route } = await environment.load(runId);
          const worker = (await store.stateReader.team?.(runId))?.members.find(
            (member) => member.id === action.memberId && member.parent,
          );
          if (!worker) throw new RuntimeError('INVALID_TARGET', 'Worker is outside this Run');
          if (!(await allowsRemoteInput(runId, worker.agentSessionId)))
            throw new RuntimeError('MODE_READ_ONLY', 'Mode is read-only');
          const result = await loop.stopMember(
            { runId, agentSessionId: route.agentSessionId, executionKey: key },
            action.memberId,
            action.reason,
            actor,
          );
          if (result.status !== 'accepted') throw new RuntimeError('INVALID_TARGET', result.message);
          if ((await store.stateReader.run(runId)).status === 'paused') schedule(runId);
        }
        return { runId, accepted: true };
      }
      case 'session.mode.select':
        throw new RuntimeError('UNSUPPORTED', 'Session Mode selection belongs to the Host');
      case 'run.submit': {
        if (actor && !activeMode.remoteWrite) throw new RuntimeError('MODE_READ_ONLY', 'Mode is read-only');
        return lifecycle.withAdmission<HostCommandResults['run.submit']>(async () => {
          const identity = { version: 2 as const, hash: hash({ version: 2, command }) };
          const previous = await store.receipt(commandId);
          if (
            previous?.events.some(
              (e) => e.type === 'run.created' && e.payload.submissionIdentityVersion === 2,
            )
          ) {
            if (previous.events[0]!.metadata.commandHash !== identity.hash)
              throw new RuntimeError('IDEMPOTENCY_CONFLICT', 'command ID already has another hash');
            const run = previous.events.find((e) => e.type === 'run.created')!;
            const turn = previous.events.find((e) => e.type === 'turn.queued')!;
            return { runId: run.payload.runId, turnId: turn.payload.turnId };
          }
          let input = command.input;
          if ((webProvider || actor) && input.workerProfile !== undefined)
            throw new RuntimeError('INVALID_CONFIG', 'A worker profile can only be selected locally');
          if (webProvider) {
            // The outer Host dispatch keeps Mode selection and submission serialized.
            if (activeMode.ref !== webProvider.modeRef)
              throw new RuntimeError('MODE_FORBIDDEN', 'Managed Run uses a different session Mode');
            const { workspaceId, sessionId, content } = command.input;
            input = {
              workspaceId,
              sessionId,
              content,
              model: saturnModel.registerWebProvider(webProvider),
              config: {
                modeRef: webProvider.modeRef,
                policyVersion: 'web-org-v1',
                streamText: true,
                limits: { maxTotalTokens: webProvider.maxTotalTokens },
                responses: { storage: 'local_stateless' },
              },
              nonInteractive: true,
            };
          }
          for (const [name, value] of [
            ['profile', input.profile],
            ['workerProfile', input.workerProfile],
            ['taskProfile', input.taskProfile],
            ['teamPreset', input.teamPreset],
          ] as const)
            if (value !== undefined && !value.trim())
              throw new RuntimeError('INVALID_CONFIG', `${name} must not be empty`);
          const { model, resolvedModel, profileReasoningEffort } = saturnModel.selectRunModel(input);
          if (input.workerProfile && !model.providerSnapshot)
            throw new RuntimeError('INVALID_CONFIG', 'A worker profile requires a local Provider catalog');
          const workerModel = input.workerProfile
            ? saturnModel.selectRunModel({ profile: input.workerProfile }, model.providerSnapshot).model
            : undefined;
          if (input.config && Object.hasOwn(input.config, 'summaryFallback'))
            throw new RuntimeError('INVALID_CONFIG', 'Summary fallback is Host-controlled');
          const fallbackProfile =
            !previous && !webProvider && !actor && model.providerSnapshot
              ? shared.snapshots.snapshot(model.providerSnapshot).summaryFallbackProfile
              : undefined;
          let summaryFallback: RunConfig['summaryFallback'];
          if (fallbackProfile) {
            try {
              const selected = saturnModel.selectRunModel(
                { profile: fallbackProfile },
                model.providerSnapshot,
              );
              summaryFallback = { model: selected.model, binding: selected.resolvedModel.binding };
            } catch (error) {
              if (!(error instanceof RuntimeError) || error.code !== 'CREDENTIAL_UNAVAILABLE') throw error;
              logger.info(
                { code: 'SUMMARY_FALLBACK_UNAVAILABLE' },
                'No trusted credential for the summary fallback',
              );
            }
          }
          const defaults = catalog?.runDefaults;
          const defaultToolSet = tools.defaultVersion(resolvedModel.capabilities);
          let team: TeamConfig | undefined = input.config?.team;
          const presetName = webProvider
            ? undefined
            : (input.teamPreset ?? (team === undefined ? activeMode.team?.defaultPreset : undefined));
          if (presetName !== undefined) {
            if (input.config?.team !== undefined)
              throw new RuntimeError('INVALID_CONFIG', 'teamPreset and config.team are mutually exclusive');
            if (!catalog?.teamPresets || !Object.hasOwn(catalog.teamPresets, presetName))
              throw new RuntimeError(
                'INVALID_CONFIG',
                `Unknown team preset "${presetName}"${input.teamPreset === undefined ? ` configured as team.default_preset for Mode ${activeMode.ref}` : ''}`,
              );
            const preset = catalog.teamPresets[presetName]!;
            const userPrompt = input.content
              .flatMap((part) => (part.type === 'text' ? [part.text] : []))
              .join('\n')
              .trim();
            team = {
              ...(preset.concurrency !== undefined ? { concurrency: preset.concurrency } : {}),
              members: preset.members.map((member) => ({
                id: member.id,
                parent: member.parent,
                task: member.task.split('{{prompt}}').join(userPrompt || '(empty)'),
                ...(member.sandbox_profile ? { sandboxProfile: member.sandbox_profile } : {}),
                ...(member.work_subpath ? { workSubpath: member.work_subpath } : {}),
                ...(member.mode_ref !== undefined ? { modeRef: member.mode_ref } : {}),
                ...readConfiguredWorker(member),
              })),
            };
          }
          const teamHint = input.teamHint ?? input.config?.teamHint;
          if (team && teamHint)
            throw new RuntimeError('INVALID_CONFIG', 'team and teamHint are mutually exclusive');
          if (team) {
            validateTeamConfig(
              team,
              activeMode.team?.maxDepth !== undefined ? { maxDepth: activeMode.team.maxDepth } : undefined,
            );
            validateTeamWorkspaces(team, activeMode.ref, requiresWorkspace);
          }
          if (teamHint) validateTeamHintConfig(teamHint);
          if (
            input.config?.modeRef !== undefined &&
            !matchesModeSelector(input.config.modeRef, activeMode.ref, availableModes)
          )
            throw new RuntimeError(
              'MODE_MISMATCH',
              `Session is using mode ${activeMode.ref}; cannot submit run for mode ${input.config.modeRef}`,
            );
          const {
            planner: _ignoredPlanner,
            limits: suppliedLimits,
            retry: suppliedRetry,
            compaction: suppliedCompaction,
            ...restInputConfig
          } = input.config ?? {};
          const timingOverrides = explicitTimingLimits(suppliedLimits);
          const effectivePermissionMode = webProvider
            ? undefined
            : (input.permissionMode ?? toolLayers.permissionMode ?? defaults?.permission_mode);
          const runDefaults =
            defaultToolSet !== '1' ? { tool_set_version: defaultToolSet, ...defaults } : defaults;
          const defaultOptions = {
            capabilities: reasoningCapabilities(resolvedModel),
            ...(profileReasoningEffort ? { profileReasoningEffort } : {}),
            modeBudget,
            modeRuntime: activeMode,
            overrides: {
              ...(suppliedLimits ? { limits: suppliedLimits } : {}),
              ...(suppliedRetry ? { retry: suppliedRetry } : {}),
              ...(suppliedCompaction ? { compaction: suppliedCompaction } : {}),
            },
          };
          const defaultConfig = resolveRunDefaults(model, runDefaults, defaultOptions);
          // Use the admitted ceiling even when the workspace configuration supplies its own defaults.
          if (webProvider && defaultConfig.limits.maxTotalTokens > webProvider.maxTotalTokens)
            throw new RuntimeError('INVALID_CONFIG', 'Managed Run token ceiling was overridden');
          const { mainEffort, workerEffort } = activeMode.reasoning ?? {};
          const { reasoning: _globalReasoning, ...responseDefaults } = defaultConfig.responses;
          const { reasoning: explicitReasoning, ...responseOverrides } = restInputConfig.responses ?? {};
          const suppliedEffort = explicitReasoning?.effort;
          const requested =
            suppliedEffort ?? mainEffort ?? runDefaults?.reasoning_effort ?? profileReasoningEffort;
          const disabled = suppliedEffort === 'off' || suppliedEffort === 'none';
          const resolved = resolveDefaultReasoning(runDefaults, {
            ...defaultOptions,
            ...((suppliedEffort ?? mainEffort) && { modeMainReasoningEffort: suppliedEffort ?? mainEffort! }),
          });
          const mainReasoning = disabled
            ? undefined
            : explicitReasoning
              ? { ...resolved, ...explicitReasoning, ...(resolved?.effort && { effort: resolved.effort }) }
              : resolved;
          const mainResponses =
            previous && restInputConfig.responses
              ? restInputConfig.responses
              : {
                  ...responseDefaults,
                  ...responseOverrides,
                  ...(mainReasoning && { reasoning: mainReasoning }),
                };
          const workerReasoning = explicitReasoning
            ? (mainReasoning ?? null)
            : (defaultConfig.responses.reasoning ?? null);
          const selectedConfig: RunConfig = {
            ...defaultConfig,
            ...restInputConfig,
            ...(input.nonInteractive ? { nonInteractive: true } : {}),
            responses: mainResponses,
            ...(!previous && {
              reasoningResolution: {
                role: 'main' as const,
                source: suppliedEffort
                  ? ('explicit' as const)
                  : mainEffort
                    ? ('mode' as const)
                    : runDefaults?.reasoning_effort
                      ? ('run_defaults' as const)
                      : profileReasoningEffort
                        ? ('profile' as const)
                        : ('automatic' as const),
                ...(requested && { requested }),
                supported: defaultOptions.capabilities.responses.reasoningEfforts,
                ...(mainResponses.reasoning?.effort && { effective: mainResponses.reasoning.effort }),
              },
            }),
            modeRef: activeMode.ref,
            // Version-one receipts hashed the complete limits supplied by the caller.
            ...(previous && suppliedLimits ? { limits: suppliedLimits as RunConfig['limits'] } : {}),
            ...(!previous && (timingOverrides || suppliedRetry || suppliedCompaction || activeMode.retry)
              ? {
                  runtimeOverrides: {
                    ...(timingOverrides ? { limits: timingOverrides } : {}),
                    ...(suppliedRetry ? { retry: suppliedRetry } : {}),
                    ...(suppliedCompaction ? { compaction: suppliedCompaction } : {}),
                  },
                }
              : {}),
            // Keep the baseline and explicit override intent for workers dispatched to another Mode.
            ...(!previous && availableModes.some((mode) => mode.reasoning)
              ? {
                  workerReasoningDefaults: {
                    reasoning: workerReasoning,
                    ...(workerEffort ? { modeEffort: workerEffort } : {}),
                    ...(restInputConfig.workerReasoningEffort !== undefined ? { explicitEffort: true } : {}),
                  },
                }
              : {}),
            ...(activeMode.team?.maxDepth !== undefined ? { teamMaxDepth: activeMode.team.maxDepth } : {}),
            ...(activeMode.team?.asyncCoordinator !== undefined
              ? { teamAsyncCoordinator: activeMode.team.asyncCoordinator }
              : {}),
            ...(activeMode.team?.asyncWorkers !== undefined
              ? { teamAsyncWorkers: activeMode.team.asyncWorkers }
              : {}),
            ...(activeMode.team?.coordinatorPollIntervalMs !== undefined
              ? { coordinatorPollIntervalMs: activeMode.team.coordinatorPollIntervalMs }
              : {}),
            ...(activeMode.team?.workerSoftCheckpointMs !== undefined
              ? { workerSoftCheckpointMs: activeMode.team.workerSoftCheckpointMs }
              : !previous
                ? { workerSoftCheckpointMs: 15 * 60_000, workerSoftCheckpointOnce: true }
                : {}),
            ...(activeMode.team?.maxActiveDepth1 !== undefined
              ? { teamMaxActiveDepth1: activeMode.team.maxActiveDepth1 }
              : {}),
            teamDefaultConcurrency: activeMode.team?.defaultConcurrency ?? defaultTeamConcurrency,
            ...(previous
              ? activeMode.team?.maxConcurrency !== undefined
                ? { teamMaxConcurrency: activeMode.team.maxConcurrency }
                : {}
              : {
                  teamMaxConcurrency:
                    activeMode.team?.maxConcurrency ??
                    activeMode.team?.defaultConcurrency ??
                    defaultTeamConcurrency,
                }),
            model,
            ...(workerModel ? { workerModel } : {}),
            ...(summaryFallback ? { summaryFallback } : {}),
            ...(effectivePermissionMode
              ? { policyVersion: interactiveToolPolicies[effectivePermissionMode] }
              : {}),
            ...(webProvider ? { continuation: { enabled: false }, search: { mode: 'off' } } : {}),
            ...(team ? { team } : {}),
            ...(teamHint ? { teamHint } : {}),
            providerBinding: resolvedModel.binding,
          };
          if (!effectivePermissionMode && isInteractiveToolPolicy(selectedConfig.policyVersion))
            throw new RuntimeError('INVALID_CONFIG', 'Select interactive tool permissions explicitly');
          const dataReview = selectedConfig.toolSetVersion === dataReviewToolSet;
          if (dataReview && (team || teamHint || input.skillRefs?.length || input.config?.modeRef))
            throw new RuntimeError('INVALID_CONFIG', 'Data review accepts only its built-in tools');
          const withContext: RunConfig = dataReview
            ? { ...selectedConfig, continuation: { enabled: false } }
            : {
                ...selectedConfig,
                ...(!previous && activeMode.builtin && activeMode.ref === DEFAULT_MODE_REF
                  ? { executionPolicy: 'standard' as const }
                  : {}),
                ...(await freezeContextExtensions(root, activeMode, catalog?.skills, input.skillRefs)),
              };
          if (input.workingDirectoryUri) await checkWorkingDirectory(input.workingDirectoryUri);
          saturnModel.requireActive(model);
          resolveFrozenModel(withContext);
          for (const key of Object.keys(hardLimits) as (keyof typeof hardLimits)[]) {
            const value = withContext.limits[key];
            if (value !== undefined && value > hardLimits[key])
              throw new RuntimeError('INVALID_CONFIG', 'Run limits exceed hard maximum');
          }
          const prepareAgentConfig = (
            config: RunConfig,
            role: 'main' | 'worker' | 'planner',
            agentSessionId: AgentSessionId,
          ): RunConfig => {
            const effectiveRole = role === 'main' ? primaryRole(config) : role;
            const runResources = saturnSandbox?.resourceBindings();
            const legacyTeamTools = previous !== null;
            const { bindings, toolSnapshot } = freezeContributions(
              config,
              { role: effectiveRole, agentSessionId },
              legacyTeamTools,
            );
            const derived = role === 'worker' ? [] : freezeDerived(config, bindings, legacyTeamTools);
            return {
              ...(role === 'worker'
                ? resolveWorkerReasoning(config, reasoningCapabilities(resolvedModel))
                : config),
              ...(toolSnapshot ? { toolSnapshot } : {}),
              pluginBindings: {
                ...bindings,
                ...(runResources?.length ? { runResources } : {}),
                modelProvider: {
                  profileRef: model.profileRef,
                  providerId: resolvedModel.binding.profileId,
                  revision: resolvedModel.binding.profileRevision,
                  compatibilityKey: resolvedModel.binding.compatibilityKey,
                },
                ...(derived.length ? { derived } : {}),
              },
            };
          };
          // Legacy receipts hash the resolved command, including its main Agent's bindings.
          const previousMain = previous?.events.find((event) => event.type === 'run.agent.attached');
          let admittingRunId: RunId | undefined;
          const result = (await admission
            .handle(
              commandId,
              {
                type: 'run.submit',
                input: {
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  content: input.content,
                  config: previousMain
                    ? prepareAgentConfig(withContext, 'main', previousMain.payload.membership.agentSessionId)
                    : { ...withContext, ...(actor ? { remoteInitiated: true as const } : {}) },
                  ...(input.workingDirectoryUri ? { workingDirectoryUri: input.workingDirectoryUri } : {}),
                },
              },
              previous ? undefined : identity,
              prepareAgentConfig,
              request.actor,
              (runId, parent, team, agentSessionId, member) => {
                admittingRunId = runId;
                return freezeWorker(runId, parent, team, agentSessionId, member, true);
              },
            )
            .catch(async (error: unknown) => {
              if (admittingRunId) {
                shared.snapshots.release(admittingRunId);
                await workers.release(admittingRunId);
              }
              throw error;
            })) as Pick<HostCommandResults['run.submit'], 'runId' | 'turnId'>;
          if (!previous) {
            shared.snapshots.pin(result.runId, model);
            if (workerModel) shared.snapshots.pin(result.runId, workerModel);
            if (summaryFallback) shared.snapshots.pin(result.runId, summaryFallback.model);
            schedule(result.runId);
          }
          return { runId: result.runId, turnId: result.turnId };
        });
      }
      case 'agent.followup': {
        const thread = await environment.load(command.runId, command.agentSessionId);
        if (thread.membership?.role !== 'worker')
          throw new RuntimeError('INVALID_TARGET', 'Select a worker thread');
        if (actor && !(await allowsRemoteInput(command.runId, command.agentSessionId)))
          throw new RuntimeError('MODE_READ_ONLY', 'Mode is read-only');
        const state = await store.stateReader.run(command.runId);
        const team = await store.stateReader.team?.(command.runId);
        const member = team?.members.find((m) => m.agentSessionId === command.agentSessionId);
        if (
          !isTerminalRunStatus(state.status) &&
          member &&
          !['completed', 'failed', 'interrupted', 'stopped'].includes(member.status)
        )
          throw new RuntimeError('INVALID_TARGET', 'The selected worker thread is still active');
        const surface = await store.surfaceReader.read(command.agentSessionId);
        const history = surface.items
          .filter(
            (item) => item.active && item.message.runId === command.runId && item.message.role !== 'tool',
          )
          .map(({ message, actor }) => ({
            role: message.role,
            ...(actor ? { speaker: actor.name } : {}),
            content: 'content' in message ? message.content : [],
          }));
        return handle(
          {
            ...request,
            command: {
              type: 'run.submit',
              input: {
                workspaceId: thread.route.workspaceId,
                sessionId: thread.route.sessionId,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      sourceRunId: command.runId,
                      sourceThread: command.agentSessionId,
                      history,
                    }),
                  },
                  { type: 'text', text: command.content },
                ],
              },
            },
          },
          requestSignal,
        );
      }
      case 'agent.message':
      case 'run.steer': {
        if (command.type === 'run.steer' && !actor && !command.memberId && !command.agentSessionId) {
          await loop.steer(commandId, command);
          return { runId: command.runId, accepted: true };
        }
        const { runId } = command;
        const main = await environment.load(runId);
        const team = await store.stateReader.team?.(runId);
        const requestedMember = command.type === 'run.steer' ? command.memberId : undefined;
        const member = requestedMember
          ? team?.members.find((m) => m.id === requestedMember)
          : team?.members.find((m) => m.agentSessionId === command.agentSessionId);
        const target = member?.agentSessionId ?? command.agentSessionId ?? main.route.agentSessionId;
        const alternate =
          command.type === 'run.steer' &&
          !member &&
          target !== main.route.agentSessionId &&
          (await environment.load(runId, target).catch((error: unknown) => {
            if (error instanceof RuntimeError && error.code === 'NOT_FOUND') return undefined;
            throw error;
          }));
        const planner = alternate && agentExecutionRole(alternate.config, alternate.membership) === 'planner';
        const identity = {
          type: command.type,
          runId,
          agentSessionId: requestedMember && requestedMember !== 'main' && !member ? requestedMember : target,
          content: command.content,
        };
        const previous = await journal.receipt(commandId, identity);
        if (requestedMember && requestedMember !== 'main' && !member)
          throw new RuntimeError('INVALID_TARGET', 'Member is not in this run');
        if (requestedMember && command.agentSessionId)
          throw new RuntimeError('INVALID_TARGET', 'Ambiguous target');
        if (command.type === 'agent.message' && target === main.route.agentSessionId)
          throw new RuntimeError('INVALID_TARGET', 'Select a worker thread');
        if (!previous) {
          if (target !== main.route.agentSessionId && !member && !planner)
            throw new RuntimeError('INVALID_TARGET', 'Target is not a member of this run');
          if (
            planner &&
            !(await store.stateReader.turns(runId)).some(
              (turn) =>
                turn.agentSessionId === target && ['queued', 'running', 'paused'].includes(turn.status),
            )
          )
            throw new RuntimeError('TARGET_ENDED', 'Planner has no active Turn');
          if (actor && !(await allowsRemoteInput(runId, target)))
            throw new RuntimeError('MODE_READ_ONLY', 'Mode is read-only');
          const { workspaceId, sessionId } = main.route;
          await journal.append(
            commandId,
            [
              journal.event(
                'run.delivery.accepted',
                { kind: 'run', runId, workspaceId, sessionId },
                {
                  key: commandId,
                  commandId: request.commandId,
                  agentSessionId: target,
                  memberId: member?.id ?? (planner ? 'planner' : 'main'),
                  kind: command.type === 'run.steer' ? 'steer' : 'message',
                  content: command.content,
                },
              ),
            ],
            undefined,
            identity,
            actor ?? { kind: 'user', id: 'local' },
          );
        }
        const state = await store.stateReader.run(runId);
        const delivery = state.deliveries?.find((d) => d.key === commandId && d.status === 'accepted');
        if (delivery && (!actor || (await allowsRemoteInput(runId, target)))) {
          if (command.type === 'run.steer')
            (await workerRuntime(runId, target)).agent.interruptForDelivery(target, delivery);
          void loop.wakeTeam(runId);
          if (state.status === 'paused' && !state.pluginBlock) {
            try {
              await loop.resume(runId, ('wake:' + commandId) as typeof commandId);
              schedule(runId);
            } catch (error) {
              if (
                !(error instanceof RuntimeError && ['RUN_BLOCKED', 'INVALID_TRANSITION'].includes(error.code))
              )
                throw error;
            }
          }
        }
        const receipt = (await store.stateReader.run(runId)).deliveries?.find(
          (item) => item.key === commandId,
        );
        if (!receipt) throw new RuntimeError('IDEMPOTENCY_CONFLICT', 'Command ID belongs to another command');
        if (!actor && command.type === 'run.steer' && !command.memberId) return { runId, accepted: true };
        return {
          runId,
          commandId: request.commandId,
          accepted: true,
          memberId: receipt.memberId,
          agentSessionId: receipt.agentSessionId,
          position: receipt.position,
          status: receipt.status,
        };
      }
      case 'run.cancel': {
        return withRun<HostCommandResults['run.cancel']>(command.runId, async () => {
          if (actor && !(await allowsRemoteInput(command.runId)))
            throw new RuntimeError('MODE_READ_ONLY', 'Mode is read-only');
          const { work } = await loop.requestCancel(command.runId, commandId, command.reason);
          clearTimeout(deadlines.get(command.runId));
          deadlines.delete(command.runId);
          const done = lifecycle.trackRun(command.runId);
          track(
            work.then(() => cleanupRunProcesses(command.runId, 'cancelled')),
            command.runId,
            done,
          );
          return { runId: command.runId, cursor: await store.head() };
        });
      }
      case 'run.resume': {
        return withRun<HostCommandResults['run.resume']>(command.runId, async () => {
          if (actor && (!activeMode.remoteWrite || !(await allowsRemoteInput(command.runId))))
            throw new RuntimeError('MODE_READ_ONLY', 'Mode is read-only');
          const previous = await store.receipt(commandId);
          const identity = { version: 2 as const, hash: hash({ version: 2, command }) };
          const created = previous?.events.find((event) => event.type === 'run.created');
          if (created) {
            if (created.metadata.commandHash !== identity.hash)
              throw new RuntimeError('IDEMPOTENCY_CONFLICT', 'command ID already has another hash');
            return { runId: created.payload.runId, cursor: await store.head() };
          }
          const { runId } = command;
          const state = await store.stateReader.run(runId);
          if (state.status === 'failed') {
            const { route, config: original, workingDirectory } = await store.environmentReader.load(runId);
            if (original.modeRef && !matchesModeSelector(original.modeRef, activeMode.ref, availableModes))
              throw new RuntimeError(
                'MODE_MISMATCH',
                `Session is using mode ${activeMode.ref}; checkpoint run belongs to mode ${original.modeRef}`,
              );
            const terminal = (await store.receipt(`run:${runId}:terminal`))?.events.find(
              (event) => event.type === 'run.failed',
            );
            const checkpoint = terminal?.payload.error.checkpoint;
            if (!checkpoint)
              throw new RuntimeError('INVALID_TRANSITION', 'This Run has no resumable checkpoint');
            const surface = await store.surfaceReader.read(route.agentSessionId);
            const originalInput = surface.items.find(
              ({ message }) => message.id === checkpoint.originalInputId,
            )?.message;
            if (originalInput?.role !== 'user')
              throw new RuntimeError('INVALID_HISTORY', 'Checkpoint input is missing');
            await verifyConfigVersions(original);
            saturnModel.verifyCheckpointCredential(original);
            await checkWorkingDirectory(workingDirectory);
            const result = (await admission.handle(
              commandId,
              {
                type: 'run.submit',
                input: {
                  workspaceId: route.workspaceId,
                  sessionId: route.sessionId,
                  workingDirectoryUri: workingDirectory,
                  config: { ...original, checkpoint, ...(actor ? { remoteInitiated: true as const } : {}) },
                  content: originalInput.content,
                },
              },
              identity,
              (config, role, agentSessionId) =>
                role === 'worker'
                  ? resolveWorkerReasoning(
                      configForDerivedAgent(config, role, agentSessionId),
                      config.workerReasoningEffort || config.workerReasoningDefaults
                        ? reasoningCapabilities(resolveFrozenModel(config))
                        : undefined,
                    )
                  : config,
              actor,
            )) as Pick<HostCommandResults['run.submit'], 'runId'>;
            shared.snapshots.pin(result.runId, original.model);
            if (original.workerModel) shared.snapshots.pin(result.runId, original.workerModel);
            if (original.summaryFallback && !actor)
              shared.snapshots.pin(result.runId, original.summaryFallback.model);
            schedule(result.runId);
            return { runId: result.runId, cursor: await store.head() };
          }
          if (state.pluginBlock) {
            await loop.checkPluginVersions(runId);
            if (state.status === 'paused') {
              try {
                await loop.resume(runId, commandId);
              } catch (error) {
                if (
                  !(error instanceof RuntimeError) ||
                  error.code !== 'RUN_BLOCKED' ||
                  !state.unresolvedCallIds.length
                )
                  throw error;
                await recoverRun(runId);
                return { runId, cursor: await store.head() };
              }
            }
          } else await loop.resume(runId, commandId);
          schedule(runId);
          return { runId: command.runId, cursor: await store.head() };
        });
      }
      case 'operator.respond': {
        const { runId, requestId, response } = command;
        if (actor && actor.role !== 'lead')
          throw new RuntimeError('REMOTE_FORBIDDEN', 'Member cannot respond to operator requests');
        return withRun(runId, async () => {
          const { request } = await store.toolReader.approval(requestId);
          const call = await store.toolReader.read(request.toolCallId);
          if (!request.operator || call.runId !== runId)
            throw new RuntimeError(
              'OPERATOR_REQUEST_NOT_FOUND',
              'Operator request is outside the selected Run',
            );
          if (actor && !(await allowsRemoteInput(runId, call.agentSessionId)))
            throw new RuntimeError('MODE_READ_ONLY', 'Mode is read-only');
          const { executor } = await workerRuntime(runId, call.agentSessionId);
          const outcome = await executor.resolveOperatorResponse(
            runId,
            requestId,
            response,
            commandId,
            actor,
          );
          workers.unwatchOperatorRequest(requestId);
          if (outcome === 'resolved') await maybeResume(runId, `operator:${requestId}:resume`);
          const event = await store.approvalResolution(runId, requestId);
          return {
            runId,
            requestId,
            outcome,
            cursor: event.position,
          } satisfies HostCommandResults['operator.respond'];
        });
      }
      case 'tool.approval.resolve': {
        const call = await store.toolReader.read(command.decision.toolCallId);
        return withRun(call.runId, async () => {
          const { decidedAt, decidedBy } = command.decision;
          if (actor && call.call.toolName === configToolName)
            throw new RuntimeError('REMOTE_FORBIDDEN', 'Configuration changes require local approval.');
          if (actor) {
            if (!(await allowsRemoteInput(call.runId, call.agentSessionId)))
              throw new RuntimeError('MODE_READ_ONLY', 'Mode is read-only');
            const outcome = await executor.resolveApproval(
              command.decision,
              commandId,
              command.resume,
              false,
              actor,
            );
            workers.unwatchOperatorRequest(command.decision.approvalId);
            if (outcome === 'resolved' && command.resume !== false)
              await maybeResume(call.runId, `approval:${command.decision.approvalId}:resume`);
            const event = await store.approvalResolution(call.runId, command.decision.approvalId);
            const processor = event.metadata.actor;
            return {
              approvalId: command.decision.approvalId,
              cursor: event.position,
              outcome,
              approved: event.payload.decision.approved,
              decidedBy: event.payload.decision.decidedBy,
              decidedAt: event.payload.decision.decidedAt,
              ...('memberId' in processor ? { decidedByMemberId: processor.memberId } : {}),
            } satisfies HostCommandResults['tool.approval.resolve'];
          }
          if (!decidedAt || !decidedBy)
            throw new RuntimeError(
              'INVALID_COMMAND',
              'Local approval requires a decision identity and timestamp',
            );
          await executor.resolveApproval(
            { ...command.decision, decidedAt, decidedBy },
            commandId,
            command.resume,
          );
          workers.unwatchOperatorRequest(command.decision.approvalId);
          if (command.resume !== false)
            await maybeResume(call.runId, `approval:${command.decision.approvalId}:resume`);
          return {
            approvalId: command.decision.approvalId,
            cursor: await store.head(),
          } satisfies HostCommandResults['tool.approval.resolve'];
        });
      }
      case 'tool.reconcile': {
        const call = await store.toolReader.read(command.toolCallId);
        return withRun(call.runId, async () => {
          const runtime = await workerRuntime(call.runId, call.agentSessionId);
          await runtime.executor.reconcile(command.toolCallId, command.decision, commandId);
          await maybeResume(call.runId, `reconcile:${commandId}:resume`);
          return {
            toolCallId: command.toolCallId,
            cursor: await store.head(),
          } satisfies HostCommandResults['tool.reconcile'];
        });
      }
      case 'session.update':
        if (actor) throw new RuntimeError('REMOTE_FORBIDDEN', 'Session organization is local only');
        return store.sessionUpdate(command);
      case 'session.queue':
        if (actor) throw new RuntimeError('REMOTE_FORBIDDEN', 'Queue is local only');
        return sessionQueue(root, command);
      case 'run.withdraw': {
        if (actor) throw new RuntimeError('REMOTE_FORBIDDEN', 'Withdrawal is local only');
        const { route } = await environment.load(command.runId);
        const runtime = await workerRuntime(command.runId, route.agentSessionId);
        return {
          withdrawn: runtime.agent.withdrawSteering(route.agentSessionId, command.runId, command.steeringId),
        };
      }
      case 'session.query':
        return (await store.sessionDetails(command.sessionId)) as unknown as JsonValue;
      case 'session.btw': {
        const signal = requestSignal ? AbortSignal.any([requestSignal, stop.signal]) : stop.signal;
        signal.throwIfAborted();
        const { sessionId, agentSessionId, question } = command;
        const details = await store.sessionDetails(sessionId);
        if (details.id !== sessionId)
          throw new RuntimeError('NOT_FOUND', 'Agent session does not belong to the requested session');
        if (!details.latestRun)
          throw new RuntimeError('BTW_NO_CONTEXT', 'The session has no conversation to ask about');
        const { route, config } = await environment
          .load(details.latestRun.id as RunId, agentSessionId)
          .catch(async (error: unknown) => {
            if (!agentSessionId || !(error instanceof RuntimeError) || error.code !== 'NOT_FOUND')
              throw error;
            const satellite = await store.sessionDetails(agentSessionId as string as SessionId);
            if (satellite.member?.parentSessionId !== sessionId || !satellite.latestRun) throw error;
            return environment.load(satellite.latestRun.id as RunId, agentSessionId);
          });
        const { runId } = route;
        const snapshot = await store.contextReader.read(route.agentSessionId, runId);
        const turn = snapshot.surface.items
          .filter((item) => item.active && item.message.runId === runId)
          .at(-1);
        if (!turn)
          throw new RuntimeError('BTW_NO_CONTEXT', 'The agent has no committed conversation to ask about');
        const turnId = turn.message.turnId;
        const previous = (await store.stateReader.modelAttempts(turnId))
          .filter(({ request }) => request.context.surfaceSeq + 2 <= snapshot.surface.lastStreamSeq)
          .at(-1)?.request;
        signal.throwIfAborted();
        const assembly = await composer.assembleSideContext(
          { ...route, turnId, config, signal },
          snapshot,
          previous,
        );
        return answerSideQuestion(
          { gateway, hash, signal, requestId: randomUUID() as RequestId },
          { assembly, config, route, turnId, question },
        );
      }
      case 'session.list':
        return (await store.sessionList(
          command,
          actor ? request.memberScope?.sessionIds : undefined,
        )) as unknown as JsonValue;
      case 'session.export': {
        const { toolCredentials, ...page } = await store.sessionExport(command);
        const exportSecrets = [...shared.secrets, ...toolCredentials];
        return {
          ...page,
          records: page.records.map((record) => ({
            ...record,
            payload: redactExportValue(record.payload, exportSecrets) as JsonValue,
          })),
        } as unknown as JsonValue;
      }
      case 'session.usage': {
        const usage = await store.sessionUsage(command.sessionId);
        const session = await store.sessionDetails(command.sessionId);
        const env = session.latestRun
          ? await store.environmentReader
              .load(
                session.latestRun.id as RunId,
                session.member?.agentSessionId as AgentSessionId | undefined,
              )
              .catch(() => undefined)
          : undefined;
        const targetModel = usage.model ?? env?.config.model ?? saturnModel.defaultModel;
        let contextWindow: number | undefined;
        if (targetModel) {
          try {
            contextWindow = saturnModel.providers.resolve(targetModel).capabilities.contextWindow;
          } catch {
            // Model may no longer be registered; omit contextWindow cleanly.
          }
        }
        const sessionMode =
          resolveModeSelector(session.modeRef ?? activeMode.ref, availableModes) ?? activeMode;
        const policy = resolveAutoCompactionOptions(env ? env.config.compaction : sessionMode.compaction);
        let thresholdTokens: number | undefined;
        if (policy.enabled) {
          try {
            const capabilities = env
              ? resolveFrozenModel(env.config).capabilities
              : targetModel && saturnModel.providers.resolve(targetModel).capabilities;
            if (capabilities) {
              const { windowInputTokens } = planContextWindow(capabilities);
              if (windowInputTokens > 0)
                thresholdTokens = contextCompactionThreshold(
                  capabilities.contextWindow,
                  windowInputTokens,
                  policy,
                );
            }
          } catch {
            // The frozen model may no longer be available.
          }
        }
        const liveOutputTokensPerSec =
          env && liveProgress.sessionMetrics(env.route.agentSessionId)?.outputTokensPerSec;
        const report = {
          ...usage,
          ...(targetModel ? { modelId: targetModel.modelId } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(targetModel ? saturnModel.pricingForModel(targetModel) : {}),
          autoCompaction: {
            enabled: policy.enabled,
            ...(thresholdTokens === undefined ? {} : { thresholdTokens }),
          },
          ...(liveOutputTokensPerSec === undefined ? {} : { liveOutputTokensPerSec }),
        } satisfies SessionUsageReport;
        return report as unknown as JsonValue;
      }
      case 'session.history': {
        const started = performance.now();
        const page = await store.sessionHistory(command);
        if (!command.before)
          logger.info(
            {
              sessionId: command.sessionId,
              historyFirstPageMs: Math.round(performance.now() - started),
            },
            'Session history loaded',
          );
        return page;
      }
      case 'session.history.message':
        return await store.sessionHistory(command);
      case 'run.model': {
        const { config } = await store.environmentReader.load(command.runId);
        return saturnModel.modelDisplay(config.model, config.responses.reasoning?.effort);
      }
      case 'run.summary': {
        const { runId, status, chargedUsage } = await store.stateReader.run(command.runId);
        return {
          runId,
          status,
          ...(command.usage
            ? {
                usage: {
                  inputTokens: chargedUsage.inputTokens,
                  outputTokens: chargedUsage.outputTokens,
                },
              }
            : {}),
        } satisfies HostCommandResults['run.summary'];
      }
      case 'run.query': {
        const details = await store.runDetails(command.runId);
        const result = {
          ...details,
          tools: runQueryTools(details.tools, shared.secrets),
        } satisfies RunQueryResult;
        return result as unknown as JsonValue;
      }
      case 'team.query':
      case 'team.inbox': {
        const team = await store.stateReader.team?.(command.runId);
        if (!team) throw new RuntimeError('TEAM_NOT_FOUND', 'Run has no team');
        if (command.type === 'team.query') {
          const { runId, concurrency, members, tasks } = team;
          const { route } = await store.environmentReader.load(runId);
          const result = {
            runId,
            sessionId: route.sessionId,
            concurrency,
            members,
            tasks,
          } satisfies TeamQueryResult;
          return result as unknown as JsonValue;
        }
        const { memberId } = command;
        if (memberId && !team.members.some((member) => member.id === memberId))
          throw new RuntimeError('TEAM_MEMBER_NOT_FOUND', 'Unknown team member');
        const inbox = memberId ? team.inbox.filter((message) => message.to === memberId) : team.inbox;
        const result = { runId: team.runId, inbox } satisfies TeamInboxResult;
        return result as unknown as JsonValue;
      }
      case 'run.progress':
        return runProgress(store, command, liveProgress);
      case 'run.timeline':
        return runTimeline(store, command);
      case 'surface.compact':
        return compactSurface(
          {
            ...dependencies,
            environment,
            stateReader: store.stateReader,
            surfaceReader: store.surfaceReader,
            gateway,
            logger,
          },
          commandId,
          command,
        );
      case 'context.query': {
        const { route } = await environment.load(command.runId);
        const snapshot = await store.contextReader.read(route.agentSessionId, command.runId);
        const result = {
          generation: snapshot.generation,
          throughPosition: snapshot.throughPosition,
          surfaceSeq: snapshot.surface.lastStreamSeq,
          pendingRequestIds: snapshot.surface.pendingRequestIds,
          runState: snapshot.runState,
          ...(snapshot.activeRequest
            ? {
                activeRequest: {
                  id: snapshot.activeRequest.id,
                  assemblyHash: snapshot.activeRequest.context.assemblyHash,
                  selectedMessageIds: snapshot.activeRequest.context.selectedMessageIds,
                },
              }
            : {}),
        } satisfies HostCommandResults['context.query'];
        return result as unknown as JsonValue;
      }
      default:
        return admission.handle(commandId, command, undefined, undefined, request.actor);
    }
  }
}
