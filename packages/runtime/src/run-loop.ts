import {
  BACKGROUND_CONTEXT_PREFIX,
  isTerminalRunStatus,
  RuntimeError,
  teamMemberIdPattern,
  teamRootId,
  transitionRun,
  validateStartedRun,
  validateWorkSubpath,
  isAsyncCoordinatorConfig,
  waitForOperation,
} from '@saturn-universe/core';
import type {
  HostCommand,
  AgentSessionId,
  RunLoop,
  RunId,
  CommandId,
  CompletionWarning,
  AgentLoop,
  AgentInput,
  AgentResult,
  MessageId,
  RuntimeJournal,
  RuntimeStateReader,
  ExecutionEnvironmentReader,
  RunCompletionContext,
  RuntimeHooks,
  MemberActor,
  RunCompletionGuardDecision,
  RunCompletionDecisionKind,
  RunCompletionPolicy,
  ToolExecutionReader,
  ToolExecutor,
  EventIntent,
  EventDataMap,
  SurfaceReader,
  RunConfig,
  TeamConfig,
  TeamMemberConfig,
  TeamMemberActionResult,
  TeamMemberState,
  ToolContext,
  Turn,
  TurnId,
  RuntimeFailure,
  RunCheckpoint,
  WorkerSandboxProfile,
} from '@saturn-universe/core';
import type { CommandDependencies } from './command-dependencies.js';
import { resumeTeamAdmission, spawnRejectionInput, spawnTeam, type AdmitTeam } from './team-admission.js';
import { createCommandHandler } from './command-handler.js';
import { hostSuspension } from './host-suspension.js';
import {
  approvalResumeDeadline,
  driveTeam,
  extractSpawnTeamCall,
  inheritTeamWorkSubpaths,
  type TeamWake,
  workerStopReason,
} from './team-loop.js';
import {
  driveSelectiveSearch,
  formatSearchResultMessage,
  hasSearchBudget,
  searchTokenUsage,
} from './search-loop.js';
type MemberToolCaller = Pick<ToolContext, 'runId' | 'agentSessionId' | 'executionKey'>;
type SteeringCommand = Parameters<ReturnType<typeof import('./agent-loop.js').createAgentLoop>['steer']>[2];
type PrepareRun = (signal: AbortSignal) => Promise<void>;
export const defaultCompletionPolicy: RunCompletionPolicy = {
  decide(state, result) {
    if (state.status === 'cancelling') return 'cancel';
    return result.status === 'completed'
      ? 'complete'
      : result.status === 'paused'
        ? 'pause'
        : result.status === 'interrupted' && result.reason === 'cancelled'
          ? 'cancel'
          : 'fail';
  },
};
export function createRunLoop(
  d: CommandDependencies & {
    journal: RuntimeJournal;
    state: RuntimeStateReader;
    environment: ExecutionEnvironmentReader;
    agent: AgentLoop &
      Partial<
        Pick<
          ReturnType<typeof import('./agent-loop.js').createAgentLoop>,
          'steer' | 'clearSteering' | 'interruptForDelivery'
        >
      >;
    tools: ToolExecutionReader;
    settleWorkerUnknown?: ToolExecutor['settleUnknown'];
    surface?: SurfaceReader;
    requiresWorkspace?: (modeRef: string) => boolean | undefined;
    freezeWorkerConfig?: (
      runId: RunId,
      mainConfig: RunConfig,
      team: TeamConfig,
      id: AgentSessionId,
      member: TeamMemberConfig,
    ) => Promise<RunConfig>;
    verifyPluginVersions?: (runId: RunId) => Promise<void>;
    beforeComplete?: (runId: RunId) => Promise<RuntimeFailure | undefined>;
    completionPolicy?: RunCompletionPolicy;
    completionGuard?: (config: RunConfig, agentSessionId: AgentSessionId) => RuntimeHooks['guardCompletion'];
    createCheckpoint?: (input: AgentInput, prior?: RunCheckpoint) => Promise<RunCheckpoint | undefined>;
    onWorkerStart?: (input: {
      readonly runId: RunId;
      readonly memberId: string;
      readonly agentSessionId: AgentSessionId;
      readonly parentMemberId?: string;
      readonly parentAgentSessionId?: AgentSessionId;
      readonly sandboxProfile?: WorkerSandboxProfile;
      readonly workSubpath?: string;
      readonly signal?: AbortSignal;
    }) => Promise<void>;
    onWorkerComplete?: (input: {
      readonly runId: RunId;
      readonly memberId: string;
      readonly agentSessionId: AgentSessionId;
      readonly parentMemberId?: string;
      readonly workSubpath?: string;
      readonly status: 'completed' | 'failed' | 'interrupted';
    }) => Promise<void>;
    onWorkerCleanupError?: (runId: RunId, memberId: string, error: unknown) => void;
  },
): RunLoop & {
  drive(runId: RunId, signal: AbortSignal, prepare?: PrepareRun): Promise<void>;
  checkPluginVersions(runId: RunId): Promise<void>;
  resumeAutomatically(runId: RunId, commandId: CommandId): Promise<boolean>;
  wakeTeam(runId: RunId): Promise<void> | undefined;
  wakeCoordinator(runId: RunId): boolean;
  spawnWorkerChildren(caller: ToolContext, reason: string, team: TeamConfig): ReturnType<typeof spawnTeam>;
  steer(commandId: CommandId, command: Extract<HostCommand, { type: 'run.steer' }>): Promise<void>;
  steerMember(caller: MemberToolCaller, memberId: string, message: string): Promise<TeamMemberActionResult>;
  stopMember(
    caller: MemberToolCaller,
    memberId: string,
    reason: string,
    actor?: MemberActor,
  ): Promise<TeamMemberActionResult>;
  requestCancel(runId: RunId, commandId: CommandId, reason: string): Promise<{ work: Promise<void> }>;
  drain(): Promise<void>;
  stop(): Promise<void>;
} {
  const handler = createCommandHandler(d);
  const teamWakes = new Map<RunId, TeamWake>();
  const pendingAdmissions = new Map<RunId, Promise<void>>();
  const completionWakes = new Map<RunId, AbortController>();
  const active = new Map<
    RunId,
    {
      work: Promise<void>;
      controller: AbortController;
    }
  >();
  const cancellations = new Set<Promise<void>>();

  async function serializeTeamChange<T>(runId: RunId, change: () => Promise<T>): Promise<T> {
    const previous = pendingAdmissions.get(runId);
    const work = previous ? previous.then(change) : change();
    const settled = work.then(
      () => {},
      () => {},
    );
    pendingAdmissions.set(runId, settled);
    try {
      return await work;
    } finally {
      if (pendingAdmissions.get(runId) === settled) pendingAdmissions.delete(runId);
    }
  }
  const admitTeam: AdmitTeam = (scope, key, parent, sessionId, reason, team) =>
    serializeTeamChange(scope.runId, () => spawnTeam(d, scope, key, parent, sessionId, reason, team));

  async function spawnWorkerChildren(caller: ToolContext, reason: string, team: TeamConfig) {
    const env = await d.environment.load(caller.runId, caller.agentSessionId);
    const { route, config } = env;
    const roster = await d.state.team?.(caller.runId);
    const member = roster?.members.find(({ agentSessionId }) => agentSessionId === caller.agentSessionId);
    const rejected = (message: string) => ({ status: 'rejected' as const, message });
    if (
      !config.teamAsyncWorkers ||
      !member?.parent ||
      member.status !== 'running' ||
      member.stopRequest ||
      member.turnId !== caller.turnId ||
      team.rootId !== member.id ||
      (config.agentDepth ?? 1) >= (config.teamMaxDepth ?? 1)
    )
      return rejected('Only an active Worker with nested delegation enabled can dispatch child Workers.');
    const assignment = config.team?.members.find(({ id }) => id === member.id);
    const parentPath =
      assignment?.workSubpath === undefined ? undefined : validateWorkSubpath(assignment.workSubpath);
    const members: TeamMemberConfig[] = [];
    for (const child of team.members) {
      if (child.parent !== member.id) return rejected('Child Workers must belong directly to the caller.');
      if (child.modeRef !== undefined && child.modeRef !== config.modeRef)
        return rejected('A child Worker must use the parent Worker’s Mode.');
      const subpath = child.workSubpath === undefined ? parentPath : validateWorkSubpath(child.workSubpath);
      if (parentPath && subpath !== parentPath && !subpath?.startsWith(`${parentPath}/`))
        return rejected(
          `Worker "${child.id}" must use a working directory inside the parent Worker’s assignment.`,
        );
      const parentProfile = assignment?.sandboxProfile ?? 'default';
      if (
        child.sandboxProfile &&
        child.sandboxProfile !== parentProfile &&
        child.sandboxProfile !== 'readonly'
      )
        return rejected('A child Worker cannot broaden its parent Worker’s sandbox profile.');
      members.push({
        ...child,
        ...(subpath ? { workSubpath: subpath } : {}),
        ...(child.sandboxProfile || assignment?.sandboxProfile
          ? { sandboxProfile: child.sandboxProfile ?? parentProfile }
          : {}),
      });
    }
    caller.signal.throwIfAborted();
    const outcome = await admitTeam(
      { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
      `team:${route.runId}:child-spawn:${caller.executionKey}`,
      config,
      route.agentSessionId,
      reason,
      { ...team, members },
    );
    if (outcome.status !== 'rejected') teamWakes.get(route.runId)?.target.dispatchEvent(new Event('wake'));
    return outcome;
  }

  async function findTeamWorker(
    caller: MemberToolCaller,
    memberId: string,
    actor?: MemberActor,
  ): Promise<TeamMemberState | TeamMemberActionResult> {
    const { route, config } = await d.environment.load(caller.runId);
    if (
      route.agentSessionId !== caller.agentSessionId ||
      (actor ? actor.role !== 'lead' : !isAsyncCoordinatorConfig(config))
    )
      return {
        status: 'forbidden',
        message: 'Only the main coordinator of an asynchronous Run can control workers.',
      };
    const team = await d.state.team?.(caller.runId);
    const member = team?.members.find(({ id }) => id === memberId);
    if (!teamMemberIdPattern.test(memberId) || memberId === teamRootId || !member?.parent)
      return { status: 'invalid_target', message: `Worker "${memberId}" does not belong to this Run.` };
    return member;
  }

  function endedMember(memberId: string): TeamMemberActionResult {
    return { status: 'ended', message: `Worker "${memberId}" has already ended.` };
  }

  function isFinishedWorker(member: TeamMemberState): boolean {
    return ['completed', 'failed', 'interrupted', 'stopped'].includes(member.status);
  }

  async function steer(commandId: CommandId, command: SteeringCommand): Promise<void> {
    const { runId, agentSessionId } = command;
    const { route, config } = await d.environment.load(runId, agentSessionId);
    // Only unambiguous, untargeted user commands cancel the whole Run.
    if (
      config.executionPolicy === 'standard' &&
      !agentSessionId &&
      !command.memberId &&
      !command.source &&
      /^(?:stop(?: now)?|cancel|停止|停下|停|取消|停止执行|立即停止)[.!！。]*$/i.test(command.content.trim())
    ) {
      await requestCancel(runId, `steer:${commandId}` as CommandId, 'Stopped by user');
      return;
    }
    if (!d.agent.steer)
      throw new RuntimeError('STEER_UNAVAILABLE', 'Runtime agent does not support steering');
    try {
      await d.agent.steer(route.agentSessionId, commandId, command);
    } catch (error) {
      if (!(error instanceof RuntimeError) || error.code !== 'STEER_UNAVAILABLE') throw error;
      const [runState, teamState, mainEnv] = await Promise.all([
        d.state.run(runId),
        d.state.team?.(runId) ?? Promise.resolve(null),
        d.environment.load(runId),
      ]);
      const isIdleAsyncMain =
        runState.status === 'running' &&
        Boolean(teamState) &&
        isAsyncCoordinatorConfig(mainEnv.config) &&
        route.agentSessionId === mainEnv.route.agentSessionId;
      if (!isIdleAsyncMain) throw error;
      // Share the active Turn's receipt so a retry can safely cross the idle boundary.
      const key = `steer:${commandId}`;
      const { workspaceId, sessionId } = route;
      const receipt = await d.journal.append(
        key,
        [
          d.journal.event(
            'run.delivery.accepted',
            { kind: 'run', runId, workspaceId, sessionId },
            {
              key,
              commandId,
              agentSessionId: route.agentSessionId,
              memberId: teamRootId,
              kind: 'steer',
              content: command.content,
            },
          ),
        ],
        undefined,
        command,
        { kind: 'user', id: 'local' },
      );
      const delivery = (await d.state.run(runId)).deliveries?.find(
        (d) => d.key === key && d.status === 'accepted',
      );
      if (receipt.events.some(({ type }) => type === 'run.delivery.accepted') && delivery) {
        // An active Turn may have started since the original steer attempt.
        d.agent.interruptForDelivery?.(route.agentSessionId, delivery);
        teamWakes.get(runId)?.target.dispatchEvent(new Event('wake'));
      }
    }
  }

  async function steerMember(
    caller: MemberToolCaller,
    memberId: string,
    message: string,
  ): Promise<TeamMemberActionResult> {
    const worker = await findTeamWorker(caller, memberId);
    if (!('agentSessionId' in worker)) return worker;
    if (isFinishedWorker(worker)) return endedMember(memberId);
    if (worker.status === 'running') {
      try {
        await steer(`team-steer:${caller.runId}:${caller.executionKey}` as CommandId, {
          type: 'run.steer',
          runId: caller.runId,
          agentSessionId: worker.agentSessionId,
          source: teamRootId,
          content: `[Steering directive from main]\n${message}`,
        });
        return { status: 'accepted', message: `Steering accepted for worker "${memberId}".` };
      } catch (error) {
        if (!(error instanceof RuntimeError) || error.code !== 'STEER_UNAVAILABLE') throw error;
        const latest = (await d.state.team?.(caller.runId))?.members.find(({ id }) => id === memberId);
        if (latest && isFinishedWorker(latest)) return endedMember(memberId);
      }
    }
    return { status: 'inactive', message: `Worker "${memberId}" has no active turn accepting steering.` };
  }
  async function stopMember(
    caller: MemberToolCaller,
    memberId: string,
    reason: string,
    actor?: MemberActor,
  ): Promise<TeamMemberActionResult> {
    const key = actor ? caller.executionKey : `team-stop:${caller.runId}:${caller.executionKey}`;
    const identity = { kind: 'stop_worker', runId: caller.runId, memberId, reason, member: actor?.memberId };
    if (actor && (await d.journal.receipt(key, identity)))
      return { status: 'accepted', message: `Stop already requested for worker "${memberId}".` };
    const worker = await findTeamWorker(caller, memberId, actor);
    if (!('agentSessionId' in worker)) return worker;
    const root = await d.environment.load(caller.runId);
    if (root.config.teamAsyncWorkers) {
      return serializeTeamChange(caller.runId, async () => {
        if (await d.journal.receipt(key, identity))
          return { status: 'accepted', message: `Stop already requested for worker "${memberId}".` };
        const roster = await d.state.team?.(caller.runId);
        const members = roster?.members ?? [];
        const target = members.find(({ id }) => id === memberId);
        if (!target || isFinishedWorker(target)) return endedMember(memberId);
        const subtree = new Set([memberId]);
        for (const parent of subtree) {
          for (const child of members) if (child.parent === parent) subtree.add(child.id);
        }
        const stopping = members.filter(
          (member) => subtree.has(member.id) && !isFinishedWorker(member) && !member.stopRequest,
        );
        if (!stopping.length)
          return { status: 'accepted', message: `Stop already requested for worker "${memberId}".` };
        const { workspaceId, sessionId, runId } = root.route;
        const scope = { kind: 'run', workspaceId, sessionId, runId } as const;
        await d.journal.append(
          key,
          stopping.map((member) =>
            d.journal.event('run.team.member.stop_requested', scope, {
              memberId: member.id,
              ...(member.turnId ? { turnId: member.turnId } : {}),
              requesterAgentSessionId: caller.agentSessionId,
              requestedBy: teamRootId,
              reason,
            }),
          ),
          undefined,
          identity,
          actor,
        );
        const wake = teamWakes.get(runId);
        for (const member of stopping) wake?.workers.get(member.id)?.abort(workerStopReason);
        wake?.target.dispatchEvent(new Event('wake'));
        return {
          status: 'accepted',
          message: `Stop requested for worker "${memberId}" and its child workers.`,
        };
      });
    }
    if (isFinishedWorker(worker)) return endedMember(memberId);
    const wake = teamWakes.get(caller.runId);
    const controller = wake?.workers.get(memberId);
    const inactive: TeamMemberActionResult = {
      status: 'inactive',
      message: `Worker "${memberId}" has no active turn to stop.`,
    };
    if (worker.stopRequest)
      return {
        status: actor ? 'inactive' : 'accepted',
        message: `Stop already requested for worker "${memberId}".`,
      };
    if ((!wake && !actor) || !worker.turnId) return inactive;
    if (worker.status !== 'paused' && (worker.status !== 'running' || !controller)) return inactive;

    const { workspaceId, sessionId, runId } = root.route;
    const request: EventDataMap['run.team.member.stop_requested'] = {
      memberId,
      turnId: worker.turnId,
      requesterAgentSessionId: caller.agentSessionId,
      requestedBy: teamRootId,
      reason,
    };
    try {
      await d.journal.append(
        key,
        [
          d.journal.event(
            'run.team.member.stop_requested',
            { kind: 'run', workspaceId, sessionId, runId },
            request,
          ),
        ],
        undefined,
        actor ? identity : request,
        actor,
      );
    } catch (error) {
      if (
        !(error instanceof RuntimeError) ||
        !['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED'].includes(error.code)
      )
        throw error;
      const latest = (await d.state.team?.(runId))?.members.find(({ id }) => id === memberId);
      if (latest && isFinishedWorker(latest)) return endedMember(memberId);
      if (latest?.stopRequest)
        return {
          status: actor ? 'inactive' : 'accepted',
          message: `Stop already requested for worker "${memberId}".`,
        };
      if (
        !latest ||
        !['running', 'paused'].includes(latest.status) ||
        (await d.state.run(runId)).status !== 'running'
      )
        return inactive;
      throw error;
    }
    controller?.abort(workerStopReason);
    wake?.target.dispatchEvent(new Event('wake'));
    return {
      status: 'accepted',
      message: `Stop requested for worker "${memberId}". Cleanup is in progress.`,
    };
  }

  let stopping = false;
  async function drive(runId: RunId, signal: AbortSignal, prepare?: PrepareRun): Promise<void> {
    const existing = active.get(runId);
    if (existing)
      return existing.work.then(async () => {
        if (stopping || signal.reason === hostSuspension) return;
        const current = await d.state.run(runId).catch((error: unknown) => {
          if (!stopping && signal.reason !== hostSuspension) throw error;
        });
        if (current?.status === 'running' && !current.pluginBlock && !stopping && !active.has(runId))
          await drive(runId, new AbortController().signal);
      });
    if (stopping) return;
    const controller = new AbortController();
    const runSignal = AbortSignal.any([signal, controller.signal]);
    const work = run(runId, runSignal, prepare)
      .catch(async (error: unknown) => {
        if (error === hostSuspension || runSignal.reason === hostSuspension) return;
        if (
          !(error instanceof RuntimeError) ||
          !['PLUGIN_VERSION_UNAVAILABLE', 'RUN_RESOURCE_UNAVAILABLE'].includes(error.code)
        )
          throw error;
        await recordPluginAvailability(runId, error);
      })
      .finally(async () => {
        active.delete(runId);
        if (stopping || runSignal.reason === hostSuspension) return;
        const state = await d.state.run(runId).catch((error: unknown) => {
          if (!stopping && runSignal.reason !== hostSuspension) throw error;
        });
        if (state && isTerminalRunStatus(state.status)) d.agent.clearSteering?.(runId);
      });
    active.set(runId, { work, controller });
    return work;
  }
  async function recordPluginAvailability(runId: RunId, error?: RuntimeError) {
    const state = await d.state.run(runId);
    if (!['created', 'running', 'paused'].includes(state.status)) return;
    if (state.pluginBlock?.message === error?.message && state.pluginBlock?.code === error?.code) return;
    const { route } = await d.environment.load(runId);
    const scope = { kind: 'run' as const, workspaceId: route.workspaceId, sessionId: route.sessionId, runId };
    try {
      await d.journal.append(`run:${runId}:plugin-availability:${state.lastRunSeq}`, [
        d.journal.event('run.plugin.availability', scope, {
          block: error
            ? {
                code: error.code === 'RUN_RESOURCE_UNAVAILABLE' ? error.code : 'PLUGIN_VERSION_UNAVAILABLE',
                message: error.message,
              }
            : null,
        }),
      ]);
    } catch (error) {
      if (['created', 'running', 'paused'].includes((await d.state.run(runId)).status)) throw error;
    }
  }
  async function checkPluginVersions(runId: RunId) {
    if (!d.verifyPluginVersions) return;
    const state = await d.state.run(runId);
    if (!['created', 'running', 'paused'].includes(state.status)) return;
    try {
      await d.verifyPluginVersions(runId);
    } catch (error) {
      if (
        error instanceof RuntimeError &&
        ['PLUGIN_VERSION_UNAVAILABLE', 'RUN_RESOURCE_UNAVAILABLE'].includes(error.code)
      )
        await recordPluginAvailability(runId, error);
      throw error;
    }
    if (state.pluginBlock?.code === 'PLUGIN_VERSION_UNAVAILABLE') await recordPluginAvailability(runId);
  }
  async function run(runId: RunId, signal: AbortSignal, prepare?: PrepareRun): Promise<void> {
    await checkPluginVersions(runId);
    await prepare?.(signal);
    const run = await d.state.run(runId);
    if (run.pluginBlock?.code === 'RUN_RESOURCE_UNAVAILABLE' && prepare)
      await recordPluginAvailability(runId);
    if (isTerminalRunStatus(run.status)) return;
    const env = await d.environment.load(runId);
    if (run.status === 'running' || run.status === 'paused') validateStartedRun(run, env.config.limits);
    const team = env.config.team;
    const route = env.route;
    const mainTurns = (await d.state.turns(runId)).filter(
      (candidate) => candidate.agentSessionId === route.agentSessionId,
    );
    let currentTurn: Turn = mainTurns.at(-1)!;
    let continuationTurnsUsed = run.continuationTurnsUsed ?? 0;
    const scope = { kind: 'run' as const, workspaceId: route.workspaceId, sessionId: route.sessionId, runId };
    if (run.status === 'created') {
      try {
        await d.journal.append(`run:${runId}:start`, [
          d.journal.event('run.started', scope, { startedAt: d.now() }),
          ...(!team
            ? [d.journal.event('turn.started', route, { turnId: currentTurn.id, startedAt: d.now() })]
            : []),
        ]);
      } catch (error) {
        const latest = await d.state.run(runId);
        if (isTerminalRunStatus(latest.status)) return;
        if (
          latest.status !== 'cancelling' ||
          !(error instanceof RuntimeError) ||
          !['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED'].includes(error.code)
        )
          throw error;
      }
    }
    let currentInput: AgentInput = {
      workspaceId: route.workspaceId,
      sessionId: route.sessionId,
      runId,
      agentId: route.agentId,
      agentSessionId: route.agentSessionId,
      turnId: currentTurn.id,
      inputMessageId: currentTurn.inputMessageId,
    };
    let teamState = await d.state.team?.(runId);
    if (teamState?.pendingAdmission && (await d.state.run(runId)).status === 'running' && !signal.aborted) {
      try {
        await resumeTeamAdmission(d, scope, teamState);
      } catch (error) {
        const latest = await d.state.run(runId);
        if (isTerminalRunStatus(latest.status)) return;
        if (latest.status !== 'cancelling') throw error;
      }
      teamState = await d.state.team?.(runId);
    }
    let teamCompleted = false;

    const completionPolicy = d.completionPolicy ?? defaultCompletionPolicy;
    const maxContinuationTurns =
      env.config.continuation?.enabled === false ? 0 : (env.config.continuation?.maxTurns ?? 5);
    let decision: RunCompletionDecisionKind = 'fail';
    let current = await d.state.run(runId);
    let finalResult: AgentResult | undefined;
    let completionWarning: CompletionWarning | undefined;

    const admitFollowupTurn = async (
      key: string,
      text: string,
      options: { command?: unknown; completionContinuation?: true } = {},
    ): Promise<boolean> => {
      const nextOrdinal = currentTurn.ordinal + 1;
      const nextTurnId = d.id() as TurnId;
      const nextMessageId = d.id() as MessageId;
      try {
        const receipt = await d.journal.append(
          key,
          [
            d.journal.event('turn.queued', route, {
              turnId: nextTurnId,
              ordinal: nextOrdinal,
              inputMessageId: nextMessageId,
              ...(options.completionContinuation ? { completionContinuation: true } : {}),
            }),
            d.journal.event('message.user.added', route, {
              message: {
                id: nextMessageId,
                agentSessionId: route.agentSessionId,
                runId,
                turnId: nextTurnId,
                role: 'user',
                content: [{ type: 'text', text }],
              },
            }),
          ],
          undefined,
          options.command,
        );
        const queued = receipt.events.find((event) => event.type === 'turn.queued')!;
        currentTurn = {
          id: queued.payload.turnId,
          runId,
          agentSessionId: route.agentSessionId,
          inputMessageId: queued.payload.inputMessageId,
          ordinal: queued.payload.ordinal,
          status: 'queued',
          ...(queued.payload.completionContinuation ? { completionContinuation: true } : {}),
        };
        currentInput = {
          workspaceId: route.workspaceId,
          sessionId: route.sessionId,
          runId,
          agentId: route.agentId,
          agentSessionId: route.agentSessionId,
          turnId: currentTurn.id,
          inputMessageId: currentTurn.inputMessageId,
        };
        return true;
      } catch (error) {
        const latest = await d.state.run(runId);
        if (isTerminalRunStatus(latest.status)) return false;
        if (
          latest.status === 'cancelling' &&
          error instanceof RuntimeError &&
          ['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED'].includes(error.code)
        ) {
          current = latest;
          decision = 'cancel';
          return false;
        }
        throw error;
      }
    };

    const syncLatestMainTurn = async () => {
      const latestMainTurn = (await d.state.turns(runId))
        .filter((candidate) => candidate.agentSessionId === route.agentSessionId)
        .at(-1);
      if (latestMainTurn) {
        currentTurn = latestMainTurn;
        currentInput = {
          workspaceId: route.workspaceId,
          sessionId: route.sessionId,
          runId,
          agentId: route.agentId,
          agentSessionId: route.agentSessionId,
          turnId: currentTurn.id,
          inputMessageId: currentTurn.inputMessageId,
        };
      }
    };

    while (true) {
      const shouldDriveTeam = Boolean(teamState && teamState.members.length > 1 && !teamCompleted);
      let stepResult: AgentResult | undefined;
      if (shouldDriveTeam) {
        const wake: TeamWake = { target: new EventTarget(), waiters: new Set(), workers: new Map() };
        teamWakes.set(runId, wake);
        try {
          stepResult = await driveTeam(
            {
              ...d,
              admitTeam,
              resumeAutomatically,
              ...(d.freezeWorkerConfig ? { freezeWorkerConfig: d.freezeWorkerConfig } : {}),
              ...(d.onWorkerStart ? { onWorkerStart: d.onWorkerStart } : {}),
              ...(d.onWorkerComplete ? { onWorkerComplete: d.onWorkerComplete } : {}),
            },
            scope,
            signal,
            wake,
          );
        } finally {
          teamWakes.delete(runId);
        }
      } else stepResult = await d.agent.resume(currentInput, signal);
      if (!stepResult) return;
      if (shouldDriveTeam) {
        await syncLatestMainTurn();
        if (stepResult.status === 'completed') teamCompleted = true;
      }
      current = await d.state.run(runId);
      if (isTerminalRunStatus(current.status)) return;

      const surface =
        d.surface && stepResult.status === 'completed'
          ? await d.surface.read(route.agentSessionId)
          : undefined;

      const spawnReq =
        (!teamState || teamCompleted || teamState.members.length === 1) &&
        surface &&
        stepResult.status === 'completed' &&
        current.status === 'running' &&
        !signal.aborted
          ? extractSpawnTeamCall(surface, currentInput.turnId)
          : undefined;

      if (spawnReq) {
        const concurrency = spawnReq.team.concurrency ?? env.config.teamHint?.concurrency;
        const key = `team:${runId}:spawn:${currentTurn.ordinal}`;
        try {
          const result = await spawnTeam(d, scope, key, env.config, route.agentSessionId, spawnReq.reason, {
            members: inheritTeamWorkSubpaths(spawnReq.team.members),
            ...(concurrency !== undefined ? { concurrency } : {}),
          });
          if (result.status === 'rejected') {
            const admitted = await admitFollowupTurn(`${key}:rejected`, spawnRejectionInput(result.message), {
              command: { turnId: currentTurn.id },
            });
            if (!admitted) {
              if (isTerminalRunStatus((await d.state.run(runId)).status)) return;
              finalResult = stepResult;
              break;
            }
            continue;
          }
          if (result.status === 'admitted' || !teamCompleted) {
            teamState = await d.state.team?.(runId);
            teamCompleted = false;
            continue;
          }
        } catch (error) {
          const latest = await d.state.run(runId);
          if (isTerminalRunStatus(latest.status)) return;
          if (
            latest.status === 'cancelling' &&
            error instanceof RuntimeError &&
            ['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED'].includes(error.code)
          ) {
            current = latest;
            decision = 'cancel';
            finalResult = stepResult;
            break;
          }
          throw error;
        }
      }

      const searches =
        env.config.search?.mode === 'selective' ? ((await d.state.searches?.(runId)) ?? []) : [];
      const searchId = `execution-t${currentTurn.ordinal}`;
      const priorSearch = searches.find((tree) => tree.searchId === searchId);
      const searchesUsed = searches.filter(
        (tree) => tree.searchId.startsWith('execution-') && tree !== priorSearch,
      ).length;
      const reports = teamState
        ? (await d.state.team?.(runId))?.inbox
            .filter(({ to }) => to === teamRootId)
            .slice(-8)
            .map(({ from, text }) => `${from}: ${text.slice(0, 1000)}`)
            .join('\n')
        : undefined;
      const completionContext: RunCompletionContext = {
        runId,
        agentSessionId: route.agentSessionId,
        turnId: currentInput.turnId,
        continuationTurnsUsed,
        completionContinuation: currentTurn.completionContinuation === true,
        maxContinuationTurns,
        searchesUsed,
        config: env.config,
        ...(surface ? { surface } : {}),
        ...(teamState?.plan ? { plan: teamState.plan } : {}),
        ...(reports ? { teamReport: reports } : {}),
      };
      let rawDecision =
        priorSearch?.trigger === 'stagnation' || priorSearch?.trigger === 'consecutive_failures'
          ? {
              kind: 'branch' as const,
              trigger: priorSearch.trigger,
              goal: priorSearch.goal,
              reason: 'Continue the recorded search.',
            }
          : await completionPolicy.decide(current, stepResult, completionContext);
      if (
        current.status === 'running' &&
        stepResult.status === 'completed' &&
        (rawDecision === 'complete' || (typeof rawDecision !== 'string' && rawDecision.kind === 'complete'))
      ) {
        const guard = d.completionGuard?.(env.config, route.agentSessionId);
        if (guard) {
          const result = await waitForCompletionGuard(guard, completionContext, current, signal);
          current = await d.state.run(runId);
          if (isTerminalRunStatus(current.status)) return;
          if (result.kind === 'cancel' || current.status === 'cancelling' || signal.aborted) {
            decision = 'cancel';
            finalResult = stepResult;
            break;
          }
          if (
            result.kind === 'timeout' ||
            result.kind === 'failed' ||
            (result.kind === 'continue' && continuationTurnsUsed >= maxContinuationTurns)
          ) {
            decision = 'fail';
            finalResult = {
              status: 'failed',
              turnId: currentTurn.id,
              usage: current.chargedUsage,
              error:
                result.kind === 'timeout'
                  ? {
                      code: 'TIMEOUT',
                      message: 'Run deadline reached while waiting for completion guard',
                      retryable: false,
                    }
                  : {
                      code: result.kind === 'failed' ? 'COMPLETION_GUARD_FAILED' : 'COMPLETION_GUARD_LIMIT',
                      message: result.reason,
                      retryable: false,
                    },
            };
            break;
          }
          if (result.kind === 'continue') rawDecision = result;
        }
      }
      if (typeof rawDecision === 'string') {
        decision = rawDecision;
        finalResult = stepResult;
        break;
      }
      if (rawDecision.kind !== 'continue' && rawDecision.kind !== 'branch') {
        decision = rawDecision.kind;
        if (rawDecision.kind === 'complete') completionWarning = rawDecision.warning;
        finalResult =
          rawDecision.kind === 'fail' && rawDecision.code
            ? {
                status: 'failed',
                turnId: currentTurn.id,
                usage: current.chargedUsage,
                error: {
                  code: rawDecision.code,
                  message: rawDecision.reason ?? rawDecision.code,
                  retryable: false,
                },
              }
            : stepResult;
        break;
      }
      if (current.status !== 'running' || signal.aborted || stepResult.status !== 'completed') {
        decision = current.status === 'cancelling' || signal.aborted ? 'cancel' : 'complete';
        finalResult = stepResult;
        break;
      }
      let nextInput = rawDecision.input;
      if (rawDecision.kind === 'branch') {
        const search = env.config.search;
        const maxRollouts =
          (search?.maxRollouts ?? 3) -
          searches.reduce((count, tree) => count + (tree === priorSearch ? 0 : tree.branches.length), 0);
        const triggers = search?.triggers ?? ['stagnation', 'consecutive_failures'];
        const ratio = search?.maxBudgetRatio ?? 0.4;
        if (
          search?.mode === 'selective' &&
          triggers.includes(rawDecision.trigger) &&
          !searchesUsed &&
          (priorSearch ||
            (maxRollouts >= 2 &&
              hasSearchBudget(current, searchTokenUsage(current), env.config, ratio, Date.parse(d.now()))))
        ) {
          try {
            const result = await driveSelectiveSearch(
              d,
              scope,
              {
                searchId,
                trigger: rawDecision.trigger,
                phase: 'execution',
                anchorAgentSessionId: route.agentSessionId,
                anchorTurnId: currentTurn.id,
                goal: rawDecision.goal,
                isolation: 'readonly',
                searchConfig: {
                  ...search,
                  maxRollouts,
                  branchFactor: Math.min(3, Math.max(2, search.branchFactor ?? 2)),
                },
                baseConfig: env.config,
                rootWorkingDirectory: env.workingDirectory,
                rootWorkingDirectoryUri: d.rootUri,
                initialHypotheses: rawDecision.hypotheses ?? [],
              },
              signal,
            );
            if (result.branchSummaries.length) {
              nextInput = [
                `${BACKGROUND_CONTEXT_PREFIX}${formatSearchResultMessage(result, 'execution')}`,
                `Original user goal: ${rawDecision.goal}`,
                'Use the findings as evidence. Continue working toward the user goal and verify the result.',
              ].join('\n\n');
            }
          } catch (error) {
            if (!signal.aborted && (await d.state.run(runId)).status !== 'cancelling') throw error;
          }
          current = await d.state.run(runId);
          if (signal.aborted || current.status === 'cancelling') {
            decision = 'cancel';
            finalResult = stepResult;
            break;
          }
        }
        nextInput ??= 'Revisit the unresolved user goal and verify a different approach.';
      }
      const admitted = await admitFollowupTurn(
        `run:${runId}:continue:${currentTurn.ordinal + 1}`,
        nextInput!,
        { completionContinuation: true },
      );
      if (!admitted) {
        if (isTerminalRunStatus((await d.state.run(runId)).status)) return;
        finalResult = stepResult;
        break;
      }
      continuationTurnsUsed += 1;
    }

    if (signal.reason === hostSuspension || decision === 'pause' || !finalResult) return;
    if (decision === 'complete' && finalResult.status === 'completed') {
      const error = await d.beforeComplete?.(runId);
      if (signal.reason === hostSuspension) return;
      if (error) {
        decision = 'fail';
        finalResult = { status: 'failed', turnId: finalResult.turnId, usage: finalResult.usage, error };
      }
    }
    const events: EventIntent[] = [];
    if (decision === 'complete' && finalResult.status === 'completed') {
      events.push(
        d.journal.event('run.completed', scope, {
          resultMessageId: finalResult.finalMessageId,
          usage: current.chargedUsage,
          ...(completionWarning ? { completionWarning } : {}),
        }),
      );
    } else if (decision === 'cancel') {
      const searches = (await d.state.searches?.(runId)) ?? [];
      const branchSessions = new Set(
        searches
          .filter(({ status }) => status === 'running')
          .flatMap(({ branches }) => branches.map(({ agentSessionId }) => agentSessionId)),
      );
      if (branchSessions.size) {
        for (const turn of await d.state.turns(runId)) {
          if (
            !branchSessions.has(turn.agentSessionId) ||
            !['queued', 'running', 'paused'].includes(turn.status)
          )
            continue;
          const { route: branchRoute } = await d.environment.load(runId, turn.agentSessionId);
          await d.agent.resume(
            { ...branchRoute, turnId: turn.id, inputMessageId: turn.inputMessageId },
            AbortSignal.abort(),
          );
        }
        current = await d.state.run(runId);
      }
      if (current.status !== 'cancelling')
        events.push(d.journal.event('run.cancel_requested', scope, { reason: 'Driver cancelled' }));
      events.push(
        d.journal.event('run.cancelled', scope, {
          reason: 'Cancelled',
          unresolvedCallIds: current.unresolvedCallIds,
        }),
      );
    } else {
      const error: RuntimeFailure =
        finalResult.status === 'failed'
          ? finalResult.error
          : {
              code:
                decision === 'continue'
                  ? 'NEW_TURN_INPUT_REQUIRED'
                  : finalResult.status === 'interrupted'
                    ? finalResult.reason.toUpperCase()
                    : 'COMPLETION_POLICY',
              message:
                decision === 'continue'
                  ? 'Continuation requires explicit new Turn input'
                  : 'Run did not complete',
              retryable: false,
              ...(finalResult.status === 'interrupted' && finalResult.budget
                ? { budget: finalResult.budget }
                : {}),
            };
      const guardFailed = error.code === 'COMPLETION_GUARD_FAILED';
      const canCheckpoint =
        !current.unresolvedCallIds.length &&
        (guardFailed || (!team && !teamState && (error.budget || error.code === 'context_overflow')));
      const originalInputId = env.config.checkpoint?.originalInputId ?? mainTurns[0]!.inputMessageId;
      let checkpoint: RunCheckpoint | undefined;
      if (canCheckpoint) {
        const summary = await d.createCheckpoint?.(currentInput, env.config.checkpoint).catch((cause) => {
          if (!guardFailed) throw cause;
          return undefined;
        });
        if (summary) checkpoint = { ...summary, originalInputId };
        else if (guardFailed) {
          checkpoint = {
            sourceRunId: runId,
            originalInputId,
            summary:
              'The task reached its final response but the completion guard stopped responding. Review the previous work and verify the remaining completion conditions before repeating any writes.',
          };
        }
      }
      events.push(
        d.journal.event('run.failed', scope, {
          error: checkpoint ? { ...error, checkpoint } : error,
          usage: current.chargedUsage,
        }),
      );
    }
    for (const agentSession of await d.state.ownedAgentSessions(runId))
      if (
        agentSession.owner.scope === 'run' &&
        agentSession.owner.runId === runId &&
        agentSession.status === 'open'
      )
        events.push(
          d.journal.event(
            'agent_session.archived',
            { ...route, agentSessionId: agentSession.id, agentId: agentSession.agentId },
            { reason: 'run_ended' },
          ),
        );
    try {
      await d.journal.append(`run:${runId}:terminal`, events);
    } catch (error) {
      const latest = await d.state.run(runId);
      if (isTerminalRunStatus(latest.status)) return;
      if (
        latest.status !== 'cancelling' ||
        !(error instanceof RuntimeError) ||
        !['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED'].includes(error.code)
      )
        throw error;
      await d.journal.append(`run:${runId}:terminal`, [
        d.journal.event('run.cancelled', scope, {
          reason: 'Cancelled',
          unresolvedCallIds: latest.unresolvedCallIds,
        }),
        ...events.filter((event) => event.type === 'agent_session.archived'),
      ]);
    }
  }
  async function waitForCompletionGuard(
    guard: NonNullable<RuntimeHooks['guardCompletion']>,
    context: RunCompletionContext,
    initial: Awaited<ReturnType<RuntimeStateReader['run']>>,
    signal: AbortSignal,
  ): Promise<
    RunCompletionGuardDecision | { kind: 'timeout' } | { kind: 'cancel' } | { kind: 'failed'; reason: string }
  > {
    const { runId, agentSessionId, turnId } = context;
    const { route } = await d.environment.load(runId);
    const scope = { kind: 'run' as const, workspaceId: route.workspaceId, sessionId: route.sessionId, runId };
    let state = initial;
    const retryDelays = [1_000, 3_000, 8_000];
    let failures = 0;
    let pending: Promise<RunCompletionGuardDecision> | undefined;
    while (!signal.aborted && state.status === 'running') {
      const remaining = state.deadlineAt ? Date.parse(state.deadlineAt) - Date.parse(d.now()) : Infinity;
      if (remaining <= 0) return { kind: 'timeout' };
      const wake = new AbortController();
      completionWakes.set(runId, wake);
      const deadline = Number.isFinite(remaining)
        ? AbortSignal.timeout(Math.min(remaining, 2_147_483_647))
        : undefined;
      const life = deadline ? AbortSignal.any([signal, deadline]) : signal;
      const check = AbortSignal.any([
        life,
        AbortSignal.timeout(Math.min(context.config.limits.toolTimeoutMs, 5_000)),
      ]);
      try {
        let verdict: RunCompletionGuardDecision | undefined;
        let failureReason: string | undefined;
        try {
          // A timed-out hook may still be running. Discard its result and wait for it
          // to leave before invoking the hook again, within this check's own deadline.
          const prior = pending;
          if (prior)
            await waitForOperation(check, () =>
              prior.then(
                () => undefined,
                () => undefined,
              ),
            );
          check.throwIfAborted();
          const invocation = Promise.resolve().then(() =>
            guard({ runId, agentSessionId, turnId, signal: check }),
          );
          pending = invocation;
          const clear = () => {
            if (pending === invocation) pending = undefined;
          };
          void invocation.then(clear, clear);
          verdict = await waitForOperation(check, () => invocation);
          const valid =
            verdict?.kind === 'allow' ||
            (typeof verdict?.reason === 'string' &&
              verdict.reason.trim() &&
              verdict.reason.length <= 4096 &&
              (verdict.kind === 'wait' ||
                (verdict.kind === 'continue' &&
                  typeof verdict.input === 'string' &&
                  verdict.input.trim() &&
                  verdict.input.length <= 32768)));
          if (!valid) {
            throw new RuntimeError('INVALID_COMPLETION_GUARD', 'Invalid completion guard decision');
          }
        } catch {
          if (life.aborted) return { kind: signal.aborted ? 'cancel' : 'timeout' };
          verdict = undefined;
          failureReason = check.aborted ? 'Completion guard timed out' : 'Completion guard failed';
        }
        if (!life.aborted) {
          if (verdict) failures = 0;
          const reason = failureReason ?? (verdict?.kind === 'wait' ? verdict.reason : undefined);
          if (state.completionGuardReason !== reason)
            await d.journal.append(`run:${runId}:completion-guard:${state.lastRunSeq}`, [
              d.journal.event('run.completion_guard', scope, { reason: reason ?? null }),
            ]);
          if (verdict && verdict.kind !== 'wait') return verdict;
          if (failureReason) {
            const retryDelay = retryDelays[failures++];
            if (retryDelay === undefined)
              return { kind: 'failed', reason: `${failureReason} after ${failures} checks.` };
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await waitForOperation(
                life,
                () =>
                  new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, retryDelay);
                  }),
              ).catch(() => {});
            } finally {
              clearTimeout(timer);
            }
            state = await d.state.run(runId);
            continue;
          }
        }
        const wait = AbortSignal.any([life, wake.signal]);
        await waitForOperation(wait, () => new Promise<never>(() => {})).catch(() => {});
      } catch (error) {
        if (!signal.aborted && (await d.state.run(runId)).status === 'running') throw error;
      } finally {
        completionWakes.delete(runId);
      }
      state = await d.state.run(runId);
    }
    return { kind: 'cancel' };
  }
  async function requestCancel(
    runId: RunId,
    commandId: CommandId,
    reason: string,
  ): Promise<{ work: Promise<void> }> {
    const command = { type: 'run.cancel', runId, reason };
    const previous = await d.journal.receipt(commandId, command);
    const state = await d.state.run(runId);
    if (isTerminalRunStatus(state.status)) return { work: Promise.resolve() };
    if (!previous && state.status !== 'cancelling') {
      const { route } = await d.environment.load(runId);
      try {
        await d.journal.append(
          commandId,
          [
            d.journal.event(
              'run.cancel_requested',
              { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId },
              { reason },
            ),
          ],
          undefined,
          command,
        );
      } catch (error) {
        const latest = await d.state.run(runId);
        if (
          !(error instanceof RuntimeError) ||
          !['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED'].includes(error.code) ||
          (latest.status !== 'cancelling' && !isTerminalRunStatus(latest.status))
        )
          throw error;
      }
    }
    active.get(runId)?.controller.abort();
    const work = drive(runId, new AbortController().signal).then(async () => {
      // The active driver may have returned a pause just as cancellation committed.
      if ((await d.state.run(runId)).status === 'cancelling')
        await drive(runId, new AbortController().signal);
    });
    cancellations.add(work);
    void work.then(
      () => cancellations.delete(work),
      () => cancellations.delete(work),
    );
    return { work };
  }
  async function resumeAutomatically(runId: RunId, commandId: CommandId): Promise<boolean> {
    return resume(runId, commandId, true);
  }
  async function resume(runId: RunId, commandId: CommandId, automatic = false): Promise<boolean> {
    const command = { type: 'run.resume', runId };
    if (await d.journal.receipt(commandId, command)) return true;
    const state = await d.state.run(runId);
    if (state.status === 'running' && !state.pluginBlock) return true;
    transitionRun(state.status, 'run.resumed');
    await checkPluginVersions(runId);
    const { route } = await d.environment.load(runId);
    const turns = await d.state.turns(runId);
    const pending = await Promise.all(turns.map((turn) => d.tools.pending(turn.id)));
    if (
      pending
        .flat()
        .some(
          (call) =>
            call.status === 'outcome_unknown' ||
            call.status === 'running' ||
            call.approval?.status === 'pending',
        )
    )
      throw new RuntimeError('RUN_BLOCKED', 'Run still has unresolved blockers');
    const awaitingInput = new Set(
      state.deliveries?.filter((d) => d.status === 'accepted').map((d) => d.agentSessionId),
    );
    if (automatic && !awaitingInput.size && (await d.state.resumePreference?.(runId)) !== 'automatic')
      return false;
    const team = await d.state.team?.(runId);
    const ordered = [...state.blockedTurnIds].sort(
      (a, b) =>
        Number(awaitingInput.has(turns.find((t) => t.id === b)!.agentSessionId)) -
        Number(awaitingInput.has(turns.find((t) => t.id === a)!.agentSessionId)),
    );
    const blocked = ordered.slice(0, team && team.members.length > 1 ? team.concurrency : undefined);
    const resumedTurns = await Promise.all(
      blocked.map(async (turnId) => {
        const blocked = turns.find((turn) => turn.id === turnId)!;
        const { route } = await d.environment.load(runId, blocked.agentSessionId);
        const result = team && (await d.state.turnResult(turnId));
        const deadlineAt =
          result && result.status === 'paused' && result.reason === 'approval'
            ? approvalResumeDeadline(blocked, state, d.now())
            : undefined;
        return d.journal.event('turn.resumed', route, {
          turnId,
          reason: 'user',
          ...(deadlineAt ? { deadlineAt } : {}),
        });
      }),
    );
    await d.journal.append(
      commandId,
      [
        ...resumedTurns,
        d.journal.event(
          'run.resumed',
          { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId },
          { reason: 'user' },
        ),
      ],
      undefined,
      command,
    );
    return true;
  }
  return {
    async submit(input) {
      const { commandId, ...task } = input;
      return (await handler.handle(commandId, { type: 'run.submit', input: task })) as {
        runId: RunId;
        turnId: import('@saturn-universe/core').TurnId;
      };
    },
    drive,
    checkPluginVersions,
    requestCancel,
    steer,
    steerMember,
    stopMember,
    spawnWorkerChildren,
    async cancel(runId: RunId, commandId: CommandId, reason: string) {
      const { work } = await requestCancel(runId, commandId, reason);
      await work;
    },
    async resume(runId, commandId) {
      await resume(runId, commandId);
    },
    resumeAutomatically,
    wakeTeam(runId) {
      const wake = teamWakes.get(runId);
      if (!wake) return;
      const checked = new Promise<void>((resolve) => wake.waiters.add(resolve));
      wake.target.dispatchEvent(new Event('wake'));
      return checked;
    },
    wakeCoordinator(runId) {
      if (stopping || active.get(runId)?.controller.signal.aborted) return false;
      const completion = completionWakes.get(runId);
      if (completion) {
        completion.abort();
        return true;
      }
      const team = teamWakes.get(runId);
      if (!team) return false;
      team.target.dispatchEvent(new Event('wake'));
      return true;
    },
    async drain() {
      await Promise.all([...cancellations, ...[...active.values()].map((item) => item.work)]);
    },
    async stop() {
      stopping = true;
      for (const item of active.values()) item.controller.abort(hostSuspension);
      await Promise.all([...cancellations, ...[...active.values()].map((item) => item.work)]);
    },
  };
}
