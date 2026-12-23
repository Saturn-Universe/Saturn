import { createHash, randomUUID } from 'node:crypto';
import {
  canonicalJson,
  isTerminalRunStatus,
  reportDiagnostic,
  resolveModeSelector,
  RuntimeError,
} from '@saturn-universe/core';
import type {
  AgentSessionId,
  ApprovalId,
  RunConfig,
  TeamConfig,
  TeamMemberConfig,
  ToolDefinition,
  ToolApprovalRequest,
  EventId,
  HostCommand,
  HostProtocolRequest,
  JsonValue,
  LoggerPort,
  ModeDefinition,
  RunId,
  SessionId,
} from '@saturn-universe/core';
import type { HostCommandResults, HostStatusFields } from '@saturn-universe/protocol';
import type { SqliteStore } from '@saturn-universe/storage';
import type { ProcessManager, createToolExecutor } from '@saturn-universe/tools';
import type { createAgentLoop, createRunLoop } from '@saturn-universe/runtime';
import type { PluginLifecycle } from './cordis/plugin-lifecycle.js';
import type { LoadedHostPlugin } from './cordis/plugin-loader.js';
import type { ProviderSnapshots } from './provider-snapshots.js';

type PluginStatus = ReturnType<PluginLifecycle['status']>;

type RunDependencies = Parameters<typeof createRunLoop>[0];
export interface WorkerModeRuntime {
  readonly agent: ReturnType<typeof createAgentLoop>;
  readonly executor: ReturnType<typeof createToolExecutor>;
  readonly freeze: (
    parent: RunConfig,
    team: TeamConfig,
    agentSessionId: AgentSessionId,
    member: TeamMemberConfig,
    depth: number,
    runConfig: RunConfig,
  ) => Promise<RunConfig>;
  readonly verify: (config: RunConfig) => Promise<void>;
  readonly verifyTool: (definition: ToolDefinition) => Promise<unknown>;
  readonly start: NonNullable<RunDependencies['onWorkerStart']>;
  readonly complete: NonNullable<RunDependencies['onWorkerComplete']>;
}
export interface WorkerModeMounts {
  acquire(modeRef: string, runId: RunId, agentSessionId: AgentSessionId): Promise<WorkerModeRuntime>;
  find(runId: RunId, agentSessionId: AgentSessionId): WorkerModeRuntime | undefined;
  release(runId: RunId, agentSessionId?: AgentSessionId): Promise<void>;
  wake(runId: RunId): Promise<void>;
  spawnWorkerChildren: ReturnType<typeof createRunLoop>['spawnWorkerChildren'];
  watchOperatorRequest(runId: RunId, request: ToolApprovalRequest): void;
  unwatchOperatorRequest(requestId: ApprovalId): void;
}

interface ModeRuntime {
  readonly status: Omit<HostStatusFields, 'epoch' | 'cursor'> & {
    readonly configuredProfiles: number;
    readonly plugins: PluginStatus;
    readonly driverFailures: readonly { runId: string; code: string; diagnosticId: string }[];
  };
  handle(request: HostProtocolRequest, signal?: AbortSignal): Promise<JsonValue>;
  recoverRun(runId: RunId, onPrepared: () => void): Promise<void>;
  activePlugins(): readonly LoadedHostPlugin[];
  reloadPlugins(): Promise<PluginStatus>;
  reloadPlugin(id: string): Promise<PluginStatus>;
  deactivatePlugin(id: string): Promise<PluginStatus>;
  pluginGenerations(): PluginStatus;
  drainPlugins(): Promise<PluginStatus>;
  close(): Promise<void>;
  readonly hasActiveWork: boolean;
  stopAdmission(): void;
  stopRuns(): Promise<void>;
  wakeTeam(runId: RunId): Promise<void> | undefined;
  spawnWorkerChildren: ReturnType<typeof createRunLoop>['spawnWorkerChildren'];
  expireOperatorRequest(runId: RunId, requestId: ApprovalId): Promise<void>;
  readonly worker: WorkerModeRuntime;
}
type ModeSelection = HostCommandResults['session.mode.select'];
type Mount = {
  runtime: ModeRuntime;
  sessions: Set<SessionId>;
  workers: number;
};

export async function createSessionModeRuntime({
  snapshots,
  store,
  activeMode,
  availableModes,
  processManager,
  logger,
  mount,
}: {
  snapshots?: ProviderSnapshots;
  store: SqliteStore;
  activeMode: ModeDefinition;
  availableModes: readonly ModeDefinition[];
  processManager: ProcessManager;
  logger: LoggerPort;
  mount: (
    modeRef: string,
    workers: WorkerModeMounts,
    plugins?: readonly LoadedHostPlugin[],
  ) => Promise<ModeRuntime>;
}) {
  const defaultRef = activeMode.ref;
  const mounts = new Map<string, Mount>();
  const workerMounts = new Map<RunId, Map<AgentSessionId, { ref: string; mount: Mount }>>();
  const approvalTimers = new Map<ApprovalId, { runId: RunId; timer: ReturnType<typeof setTimeout> }>();
  let queue = Promise.resolve();
  let mountQueue = Promise.resolve();
  let closing = false;
  let closeTask: Promise<void> | undefined;
  const recoveryFailures: ModeRuntime['status']['driverFailures'][number][] = [];

  function resolve(selector: string) {
    const mode = resolveModeSelector(selector, availableModes);
    if (!mode) throw new RuntimeError('INVALID_CONFIG', `Unknown mode: ${selector}`);
    return mode;
  }

  function serializeMount<T>(work: () => Promise<T>): Promise<T> {
    const pending = mountQueue.then(work);
    mountQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  const workers: WorkerModeMounts = {
    watchOperatorRequest(runId, request) {
      if (closing || approvalTimers.has(request.approvalId)) return;
      const requestId = request.approvalId;
      const remaining = Math.min(2_147_483_647, Math.max(1, Date.parse(request.expiresAt) - Date.now()));
      approvalTimers.set(requestId, {
        runId,
        timer: setTimeout(() => {
          approvalTimers.delete(requestId);
          if (closing) return;
          if (Date.now() < Date.parse(request.expiresAt)) {
            workers.watchOperatorRequest(runId, request);
            return;
          }
          void serialize(async () => {
            if (!closing) await (await runRuntime(runId)).expireOperatorRequest(runId, requestId);
          }).catch((error) =>
            reportDiagnostic(logger, error, randomUUID(), 'APPROVAL_EXPIRY_FAILED', { runId, requestId }),
          );
        }, remaining).unref(),
      });
    },
    unwatchOperatorRequest(requestId) {
      clearTimeout(approvalTimers.get(requestId)?.timer);
      approvalTimers.delete(requestId);
    },
    acquire: (ref, runId, agentSessionId) =>
      serializeMount(async () => {
        const entries = workerMounts.get(runId) ?? new Map();
        const existing = entries.get(agentSessionId);
        if (existing) return existing.mount.runtime.worker;
        const mount = await open(ref);
        mount.workers++;
        entries.set(agentSessionId, { ref, mount });
        workerMounts.set(runId, entries);
        return mount.runtime.worker;
      }),
    find: (runId, agentSessionId) => workerMounts.get(runId)?.get(agentSessionId)?.mount.runtime.worker,
    release: (runId, agentSessionId) => {
      if (agentSessionId === undefined)
        for (const [requestId, entry] of approvalTimers)
          if (entry.runId === runId) workers.unwatchOperatorRequest(requestId);
      return !workerMounts.has(runId)
        ? Promise.resolve()
        : serializeMount(async () => {
            const entries = workerMounts.get(runId);
            if (!entries) return;
            for (const [id, { ref, mount }] of entries) {
              if (agentSessionId !== undefined && id !== agentSessionId) continue;
              entries.delete(id);
              if (--mount.workers === 0 && mount.sessions.size === 0 && !closing) {
                await retire(ref, mount).catch((error) =>
                  reportDiagnostic(logger, error, randomUUID(), 'MODE_CLEANUP_FAILED', { modeRef: ref }),
                );
              }
            }
            if (entries.size === 0) workerMounts.delete(runId);
          });
    },
    async wake(runId) {
      const { config } = await store.environmentReader.load(runId);
      const ref = resolveModeSelector(config.modeRef, availableModes)?.ref ?? defaultRef;
      await mounts.get(ref)?.runtime.wakeTeam(runId);
    },
    async spawnWorkerChildren(caller, reason, team) {
      const { config } = await store.environmentReader.load(caller.runId);
      const ref = resolveModeSelector(config.modeRef, availableModes)?.ref ?? defaultRef;
      const owner = mounts.get(ref)?.runtime;
      if (!owner) throw new RuntimeError('INVALID_RUN_STATE', 'Run Mode is unavailable for child dispatch');
      return owner.spawnWorkerChildren(caller, reason, team);
    },
  };

  async function open(modeRef: string, plugins?: readonly LoadedHostPlugin[]) {
    const existing = mounts.get(modeRef);
    if (existing) return existing;
    const opened = {
      runtime: await mount(modeRef, workers, plugins),
      sessions: new Set<SessionId>(),
      workers: 0,
    };
    mounts.set(modeRef, opened);
    return opened;
  }

  async function retire(modeRef: string, mounted: Mount) {
    mounts.delete(modeRef);
    await mounted.runtime.close();
  }

  const initial = await open(defaultRef);
  const initialStatus = initial.runtime.status;

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(new RuntimeError('HOST_CLOSING', 'Host is shutting down'));
    const pending = queue.then(work);
    queue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  function currentRuntime(): ModeRuntime {
    const runtime = (mounts.get(defaultRef) ?? mounts.values().next().value)?.runtime;
    if (!runtime) throw new RuntimeError('MODE_UNAVAILABLE', 'No Mode is mounted');
    return runtime;
  }

  async function restore(modeRef: string, plugins: readonly LoadedHostPlugin[]) {
    try {
      return await open(modeRef, plugins);
    } catch (error) {
      reportDiagnostic(logger, error, randomUUID(), 'MODE_ROLLBACK_FAILED', { modeRef });
      throw new RuntimeError('MODE_ROLLBACK_FAILED', 'Could not restore Mode ' + modeRef);
    }
  }

  async function useMount(ref: string, sessionId: SessionId) {
    const unusedDefault = mounts.get(defaultRef);
    if (
      ref !== defaultRef &&
      !mounts.has(ref) &&
      unusedDefault?.sessions.size === 0 &&
      unusedDefault.workers === 0
    ) {
      // Cold recovery may start with a default scope that has no session users yet.
      const plugins = unusedDefault.runtime.activePlugins();
      try {
        await retire(defaultRef, unusedDefault);
        await open(ref);
      } catch (error) {
        await restore(defaultRef, plugins);
        throw error;
      }
    }
    const mounted = await open(ref);
    mounted.sessions.add(sessionId);
    return mounted.runtime;
  }

  async function sessionRuntime(sessionId: SessionId) {
    const { session } = await store.sessionModeState(sessionId);
    return serializeMount(() => useMount(session.modeRef ?? defaultRef, sessionId));
  }

  async function runRuntime(runId: RunId, resume = false) {
    const { route, config } = await store.environmentReader.load(runId);
    const canonical = config.modeRef && resolveModeSelector(config.modeRef, availableModes)?.ref;
    if (isTerminalRunStatus((await store.stateReader.run(runId)).status)) {
      return resume
        ? sessionRuntime(route.sessionId)
        : (mounts.get(canonical || defaultRef)?.runtime ?? currentRuntime());
    }
    // Pre-Mode logs used a legacy non-versioned name. A removed versioned Mode cannot
    // safely execute its Run's frozen tools or sandbox settings on a different mount.
    const ref = canonical || (config.modeRef?.includes('@') ? config.modeRef : defaultRef);
    return serializeMount(() => {
      if (closing) throw new RuntimeError('HOST_CLOSING', 'Host is shutting down');
      return useMount(ref, route.sessionId);
    });
  }

  async function select(
    commandId: HostProtocolRequest['commandId'],
    command: Extract<HostCommand, { type: 'session.mode.select' }>,
  ): Promise<ModeSelection> {
    const { sessionId } = command;
    const commandHash = createHash('sha256').update(canonicalJson(command)).digest('hex');
    const previous = await store.receipt(commandId, commandHash);
    if (previous) {
      const selection = previous.events.find((event) => event.type === 'session.mode.selected');
      if (!selection)
        throw new RuntimeError('IDEMPOTENCY_CONFLICT', 'Command ID belongs to a different command');
      const { ref, displayName, description } = resolve(selection.payload.modeRef);
      return { sessionId, mode: { ref, displayName, description }, cursor: previous.lastPosition };
    }

    const { session, busy, lastSeq } = await store.sessionModeState(sessionId);
    if (session.status !== 'open') throw new RuntimeError('INVALID_TRANSITION', 'Session is archived');
    if (busy) throw new RuntimeError('SESSION_BUSY', 'A Run is active in the session');
    const { ref, displayName, description } = resolve(command.modeRef);
    const previousRef = session.modeRef ?? defaultRef;
    const priorMount = mounts.get(previousRef);
    const targetWasMounted = mounts.has(ref);
    const shouldRetire =
      priorMount &&
      previousRef !== ref &&
      priorMount.workers === 0 &&
      priorMount.sessions.size === Number(priorMount.sessions.has(sessionId));

    const priorPlugins = shouldRetire ? priorMount.runtime.activePlugins() : undefined;
    let target: Mount | undefined;
    try {
      // Retire the last user's scope before activating the next one, including plugins that
      // bind the same host resource. Other sessions keep an independent reference to their Mode.
      if (shouldRetire) await retire(previousRef, priorMount);
      target = await open(ref);
      const receipt = await store.commit({
        commandId,
        commandHash,
        correlationId: commandId,
        actor: { kind: 'user', id: 'local' },
        expected: [{ stream: { kind: 'session', id: sessionId }, lastSeq }],
        events: [
          {
            id: randomUUID() as EventId,
            type: 'session.mode.selected',
            eventVersion: 1,
            scope: { kind: 'session', workspaceId: session.workspaceId, sessionId },
            occurredAt: new Date().toISOString(),
            causationId: null,
            payload: { modeRef: ref },
          },
        ],
        hostEpoch: store.epoch,
      });
      if (previousRef !== ref) priorMount?.runtime.worker.agent.invalidateCompaction(sessionId);
      priorMount?.sessions.delete(sessionId);
      target.sessions.add(sessionId);
      return { sessionId, mode: { ref, displayName, description }, cursor: receipt.lastPosition };
    } catch (error) {
      if (target && !targetWasMounted) {
        mounts.delete(ref);
        await target.runtime.close().catch((cleanupError) => {
          reportDiagnostic(logger, cleanupError, randomUUID(), 'MODE_CLEANUP_FAILED', { modeRef: ref });
        });
      }
      if (priorPlugins) {
        const restored = await restore(previousRef, priorPlugins);
        if (priorMount?.sessions.has(sessionId)) restored.sessions.add(sessionId);
      }
      if (error instanceof RuntimeError) throw error;
      reportDiagnostic(logger, error, randomUUID(), 'MODE_ACTIVATION_FAILED', { modeRef: ref });
      throw new RuntimeError('MODE_ACTIVATION_FAILED', `Could not activate Mode ${ref}`);
    }
  }

  async function reconcile() {
    await snapshots?.refresh(async (runId) => {
      if (isTerminalRunStatus((await store.stateReader.run(runId)).status)) return;
      const runtime = await runRuntime(runId);
      await runtime.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as HostProtocolRequest['commandId'],
        command: { type: 'run.cancel', runId, reason: 'Local provider deactivated' },
      });
    });
  }
  let refreshing: Promise<void> | undefined;
  const refreshProviders = () =>
    (refreshing ??= serialize(reconcile).finally(() => {
      refreshing = undefined;
    }));
  // Status and admission reconcile on demand. Only pinned snapshots need
  // background checks for credential revocation, including paused Runs.
  let timer: NodeJS.Timeout | undefined;
  snapshots?.watchUsage((active) => {
    clearInterval(timer);
    if (active && !closing)
      timer = setInterval(() => {
        if (!closing) void refreshProviders().catch(() => {});
      }, 1500).unref();
  });
  function handle(request: HostProtocolRequest, signal?: AbortSignal) {
    const { command, commandId } = request;
    switch (command.type) {
      case 'session.mode.select':
        return serialize(() => serializeMount(() => select(commandId, command)));
      case 'run.submit':
        return serialize(async () => {
          if (!request.webProvider) await reconcile();
          const runtime = await sessionRuntime(command.input.sessionId);
          return runtime.handle(request, signal);
        });
      case 'run.resume':
      case 'agent.message':
      case 'agent.followup':
      case 'run.withdraw':
      case 'run.steer':
      case 'board.action':
      case 'operator.respond':
      case 'run.cancel':
      case 'surface.compact':
        return serialize(async () => {
          const runtime = await runRuntime(command.runId, command.type === 'run.resume');
          return runtime.handle(request, signal);
        });
      case 'tool.approval.resolve':
      case 'tool.reconcile':
        return serialize(async () => {
          const call = await store.toolReader.read(
            command.type === 'tool.reconcile' ? command.toolCallId : command.decision.toolCallId,
          );
          const runtime = await runRuntime(call.runId);
          return runtime.handle(request, signal);
        });
      case 'session.btw':
        return serialize(async () => {
          signal?.throwIfAborted();
          return { pending: (await sessionRuntime(command.sessionId)).handle(request, signal) };
        }).then(({ pending }) => pending);
      case 'run.progress':
        return serialize(async () => (await runRuntime(command.runId)).handle(request, signal));
      case 'session.create':
      case 'workspace.create':
        return serialize(() => currentRuntime().handle(request, signal));
      default:
        return queue.then(() => {
          if (closing) throw new RuntimeError('HOST_CLOSING', 'Host is shutting down');
          signal?.throwIfAborted();
          return currentRuntime().handle(request, signal);
        });
    }
  }

  return {
    refreshProviders,
    logger,
    async idleBlocker() {
      if (closing) return 'closing' as const;
      if (approvalTimers.size) return 'approval' as const;
      if (workerMounts.size || [...mounts.values()].some(({ runtime }) => runtime.hasActiveWork))
        return 'work' as const;
      const recoverable = await store.recoverableRuns();
      if (!recoverable.length) return;
      for (const id of recoverable) {
        if ((await store.pendingApprovals(id)).some((call) => call.approval?.status === 'pending'))
          return 'approval' as const;
      }
      return 'recoverable' as const;
    },
    get hasActiveWork() {
      return [...mounts.values()].some(({ runtime }) => runtime.hasActiveWork);
    },
    get status(): ModeRuntime['status'] {
      const defaultStatus = mounts.get(defaultRef)?.runtime.status;
      const driverFailures = [
        ...recoveryFailures,
        ...[...mounts.values()].flatMap(({ runtime }) => runtime.status.driverFailures),
      ];
      if (defaultStatus) return { ...defaultStatus, driverFailures };
      const {
        sandbox: _sandbox,
        boardUrl: _board,
        profiles: _profiles,
        defaultProfile: _profile,
        selectedProfile: _selected,
        taskProfiles: _tasks,
        providerReload: _reload,
        ...status
      } = initialStatus;
      const { profiles, defaultProfile, selectedProfile, taskProfiles, providerReload, configuredProfiles } =
        mounts.values().next().value?.runtime.status ?? initialStatus;
      return {
        ...status,
        profiles: profiles ?? [],
        ...(defaultProfile ? { defaultProfile } : {}),
        ...(selectedProfile ? { selectedProfile } : {}),
        ...(taskProfiles ? { taskProfiles } : {}),
        ...(providerReload ? { providerReload } : {}),
        configuredProfiles,
        plugins: [],
        driverFailures,
      };
    },
    recover: () =>
      serialize(async () => {
        const processes = await processManager.recover();
        for (const runId of new Set(processes.map(({ scope }) => scope.runId))) {
          try {
            if (!isTerminalRunStatus((await store.stateReader.run(runId as RunId)).status)) continue;
          } catch (error) {
            if (!(error instanceof RuntimeError) || error.code !== 'NOT_FOUND') throw error;
            logger.info(
              { code: 'ORPHAN_PROCESS_RUN', runId },
              'Cleaning up a process scope absent from the database',
            );
          }
          await processManager.stopRun(runId);
        }
        const runIds = await store.recoverableRuns();
        let next = 0;
        async function startNext(): Promise<void> {
          if (closing || next >= runIds.length) return;
          const runId = runIds[next++]!;
          let released = false;
          // The slot is for selecting the Mode and preparing the Run. Once prepared,
          // a long-running model or tool request leaves the slot available to siblings.
          const release = () => {
            if (released) return;
            released = true;
            void startNext();
          };
          try {
            const runtime = await runRuntime(runId);
            for (const { approval } of await store.pendingApprovals(runId)) {
              if (approval?.status === 'pending') workers.watchOperatorRequest(runId, approval.request);
            }
            if (!closing) await runtime.recoverRun(runId, release);
          } catch (error) {
            if (closing) return;
            const diagnosticId = randomUUID();
            const code = 'RUN_RECOVERY_INIT_FAILED';
            recoveryFailures.push({ runId, code, diagnosticId });
            if (recoveryFailures.length > 100) recoveryFailures.shift();
            reportDiagnostic(logger, error, diagnosticId, code, { runId });
            release();
          }
        }
        await Promise.all(runIds.slice(0, 8).map(() => startNext()));
      }),
    handle,
    reloadPlugins: () =>
      serialize(async () => (await serializeMount(() => open(defaultRef))).runtime.reloadPlugins()),
    reloadPlugin: (id: string) =>
      serialize(async () => (await serializeMount(() => open(defaultRef))).runtime.reloadPlugin(id)),
    deactivatePlugin: (id: string) =>
      serialize(async () => (await serializeMount(() => open(defaultRef))).runtime.deactivatePlugin(id)),
    pluginGenerations: () => mounts.get(defaultRef)?.runtime.pluginGenerations() ?? [],
    drainPlugins: () =>
      serialize(async () => (await serializeMount(() => open(defaultRef))).runtime.drainPlugins()),
    prepareIdleShutdown: (stillIdle?: () => boolean) =>
      serialize(() =>
        serializeMount(async () => {
          const runtimes = [...mounts.values()].map(({ runtime }) => runtime);
          // Automatic exit must also leave paused runs and pending approvals available.
          if (
            runtimes.some(({ hasActiveWork }) => hasActiveWork) ||
            (stillIdle &&
              ((await store.recoverableRuns()).length > 0 ||
                approvalTimers.size ||
                workerMounts.size ||
                runtimes.some(({ hasActiveWork }) => hasActiveWork) ||
                !stillIdle()))
          )
            throw new RuntimeError('HOST_ACTIVE_RUNS', 'The Host still has active Runs');
          closing = true;
          for (const runtime of runtimes) runtime.stopAdmission();
        }),
      ),
    close() {
      clearInterval(timer);
      closing = true;
      for (const { timer } of approvalTimers.values()) clearTimeout(timer);
      approvalTimers.clear();
      return (closeTask ??= (async () => {
        await queue;
        try {
          await mountQueue;
          const stopped = await Promise.allSettled(
            [...mounts.values()].map(({ runtime }) => runtime.stopRuns()),
          );
          await mountQueue;
          const results = await Promise.allSettled(
            [...mounts.values()].map(({ runtime }) => runtime.close()),
          );
          const failed = [...stopped, ...results].find((result) => result.status === 'rejected');
          if (failed) throw failed.reason;
        } finally {
          snapshots?.close();
          await processManager.close();
        }
      })());
    },
  };
}
