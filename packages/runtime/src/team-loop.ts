import {
  BACKGROUND_CONTEXT_PREFIX,
  coordinatorPollIntervalMs,
  earlierDeadline,
  isAsyncCoordinatorConfig,
  isTeamNotifyMessageId,
  isTerminalRunStatus,
  maxRunTeamWorkers,
  maxTeamDepth,
  resolveEffectiveTeamConcurrency,
  RuntimeError,
  teamRootId,
  validateStartedRun,
  validateTeamConfig,
} from '@saturn-universe/core';
import type {
  AgentExecutionScope,
  AgentId,
  AgentInput,
  AgentLoop,
  AgentResult,
  AgentSessionId,
  CommandId,
  EventIntent,
  ExecutionEnvironmentReader,
  MessageId,
  RunConfig,
  RunId,
  RunScope,
  RunState,
  RuntimeFailure,
  RuntimeJournal,
  RuntimeStateReader,
  SessionSurface,
  SurfaceReader,
  TeamConfig,
  TeamMemberConfig,
  TeamMemberState,
  TeamState,
  Turn,
  TurnId,
  WorkerSandboxProfile,
} from '@saturn-universe/core';

interface Dependencies {
  agent: AgentLoop;
  environment: ExecutionEnvironmentReader;
  state: RuntimeStateReader;
  journal: RuntimeJournal;
  surface?: SurfaceReader;
  resumeAutomatically(runId: RunState['runId'], commandId: CommandId): Promise<boolean>;
  freezeWorkerConfig?: (
    runId: RunId,
    mainConfig: RunConfig,
    team: TeamConfig,
    id: AgentSessionId,
    member: TeamMemberConfig,
  ) => Promise<RunConfig>;
  pendingSteers?: Map<CommandId, { readonly commandId: CommandId; readonly content: string }>;
  onWorkerStart?: (input: {
    readonly runId: RunId;
    readonly memberId: string;
    readonly agentSessionId: AgentSessionId;
    readonly parentMemberId?: string;
    readonly parentAgentSessionId?: AgentSessionId;
    readonly sandboxProfile?: WorkerSandboxProfile;
    readonly workSubpath?: string;
  }) => Promise<void>;
  onWorkerComplete?: (input: {
    readonly runId: RunId;
    readonly memberId: string;
    readonly agentSessionId: AgentSessionId;
    readonly parentMemberId?: string;
    readonly workSubpath?: string;
    readonly status: 'completed' | 'failed' | 'interrupted';
  }) => Promise<void>;
  now(): string;
  id(): string;
}

export const workerStopReason = Symbol('Worker stopped by main');

export interface TeamWake {
  readonly target: EventTarget;
  readonly waiters: Set<() => void>;
  readonly workers: Map<string, AbortController>;
}

export async function driveTeam(
  d: Dependencies,
  scope: RunScope,
  parentSignal: AbortSignal,
  wake: TeamWake,
): Promise<AgentResult | undefined> {
  const { runId } = scope;
  const stop = new AbortController();
  const signal = AbortSignal.any([parentSignal, stop.signal]);
  const inFlight = new Map<string, Promise<void>>();
  const settled = new Set<string>();
  const completedWorkers = new Set<string>();
  const workerStartedAt = new Map<string, number>();
  const workerWorkSubpaths = new Map<string, string | undefined>();
  const processedMainSpawnTurns = new Set<TurnId>();
  let lastMainActivityAt = Date.now();
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  let driverError: { cause: unknown } | undefined;
  const finishWorker = async (member: TeamMemberState, status: 'completed' | 'failed' | 'interrupted') => {
    if (!member.parent || completedWorkers.has(member.id)) return;
    completedWorkers.add(member.id);
    let workSubpath = workerWorkSubpaths.get(member.id);
    if (workSubpath === undefined && !workerWorkSubpaths.has(member.id)) {
      const env = await d.environment.load(runId, member.agentSessionId).catch(() => undefined);
      workSubpath = env?.config.team?.members.find((m) => m.id === member.id)?.workSubpath;
    }
    await d.onWorkerComplete?.({
      runId,
      memberId: member.id,
      agentSessionId: member.agentSessionId,
      parentMemberId: member.parent,
      ...(workSubpath !== undefined ? { workSubpath } : {}),
      status,
    });
  };
  let notifyCompletion = () => {};
  let notifyWake = () => {};
  const onWake = () => notifyWake();
  wake.target.addEventListener('wake', onWake);
  signal.addEventListener('abort', onWake);
  const readTeam = async () => {
    const team = await d.state.team?.(runId);
    if (!team) throw new RuntimeError('INVALID_RUN_STATE', 'Team roster missing');
    return team;
  };
  const routeFor = async (member: TeamMemberState) =>
    (await d.environment.load(runId, member.agentSessionId)).route;
  const runMember = async (
    member: TeamMemberState,
    route: AgentExecutionScope,
    turn: Pick<Turn, 'id' | 'inputMessageId'>,
    activeSignal: AbortSignal,
    teamMembers?: readonly TeamMemberState[],
  ): Promise<AgentResult> => {
    if (member.parent && !activeSignal.aborted) {
      const env = await d.environment.load(runId, member.agentSessionId);
      const memberCfg = env.config.team?.members.find((m) => m.id === member.id);
      workerWorkSubpaths.set(member.id, memberCfg?.workSubpath);
      const parentMember = teamMembers?.find((m) => m.id === member.parent);
      try {
        await d.onWorkerStart?.({
          runId,
          memberId: member.id,
          agentSessionId: member.agentSessionId,
          parentMemberId: member.parent,
          ...(parentMember && parentMember.parent !== null
            ? { parentAgentSessionId: parentMember.agentSessionId }
            : {}),
          ...(memberCfg?.sandboxProfile !== undefined ? { sandboxProfile: memberCfg.sandboxProfile } : {}),
          ...(memberCfg?.workSubpath !== undefined ? { workSubpath: memberCfg.workSubpath } : {}),
        });
      } catch (error) {
        if (activeSignal.aborted) throw error;
        const failure: RuntimeFailure = {
          code: error instanceof RuntimeError ? error.code : 'WORKER_START_FAILED',
          message: error instanceof Error ? error.message : 'Worker startup failed',
          retryable: false,
        };
        const runState = await d.state.run(runId);
        await d.journal.append(`turn:${turn.id}:start-failed`, [
          d.journal.event('turn.failed', route, {
            turnId: turn.id,
            error: failure,
            usage: runState.chargedUsage,
          }),
        ]);
        await finishWorker(member, 'failed').catch(() => {});
        return {
          status: 'failed',
          turnId: turn.id,
          error: failure,
          usage: runState.chargedUsage,
        };
      }
    }
    const input: AgentInput = { ...route, turnId: turn.id, inputMessageId: turn.inputMessageId };
    return d.agent.resume(input, activeSignal);
  };
  const cleanup = async (stopSignal: AbortSignal) => {
    await Promise.all(inFlight.values());
    const team = await readTeam().catch(() => undefined);
    const turns = await d.state.turns(runId);
    const results = await finishTurns(
      turns
        .filter((turn) => ['queued', 'running', 'paused'].includes(turn.status))
        .map(async (turn) => {
          const env = await d.environment.load(runId, turn.agentSessionId);
          const member = team?.members.find((m) => m.agentSessionId === turn.agentSessionId);
          if (member) {
            return runMember(member, env.route, turn, stopSignal, team?.members);
          }
          return d.agent.resume(
            { ...env.route, turnId: turn.id, inputMessageId: turn.inputMessageId },
            stopSignal,
          );
        }),
    );
    if (team) {
      for (const member of team.members) {
        if (member.parent) await finishWorker(member, 'interrupted');
      }
    }
    return results;
  };

  try {
    return await schedule();
  } finally {
    clearTimeout(watchdogTimer);
    watchdogTimer = undefined;
    wake.target.removeEventListener('wake', onWake);
    signal.removeEventListener('abort', onWake);
    for (const reply of wake.waiters) reply();
    wake.waiters.clear();
    stop.abort();
    await Promise.all(inFlight.values());
    if (driverError) {
      const latest = await readTeam().catch(() => undefined);
      if (latest) {
        for (const member of latest.members) {
          if (member.parent) await finishWorker(member, 'interrupted').catch(() => {});
        }
      }
    }
  }

  async function schedule(): Promise<AgentResult | undefined> {
    scheduling: while (true) {
      const wakeRequests = [...wake.waiters];
      const acknowledgeWake = () => {
        for (const reply of wakeRequests) {
          wake.waiters.delete(reply);
          reply();
        }
      };
      for (const id of settled) inFlight.delete(id);
      settled.clear();
      const completion = new Promise<void>((resolve) => {
        notifyCompletion = resolve;
      });
      const external = new Promise<void>((resolve) => {
        notifyWake = resolve;
      });
      const run = await d.state.run(runId);
      if (isTerminalRunStatus(run.status)) return;
      if (run.status === 'cancelling' || signal.aborted) {
        const [interruption] = await cleanup(AbortSignal.abort());
        return (
          interruption ?? {
            status: 'interrupted',
            turnId: (await d.state.turns(runId))[0]!.id,
            reason: 'cancelled',
            unresolvedCallIds: run.unresolvedCallIds,
            usage: run.chargedUsage,
          }
        );
      }
      if (driverError) throw driverError.cause;
      const mainEnv = await d.environment.load(runId);
      const startedRun = validateStartedRun(run, mainEnv.config.limits);
      const expired = Boolean(
        startedRun.deadlineAt && Date.parse(d.now()) >= Date.parse(startedRun.deadlineAt),
      );
      if (expired) {
        const turns = await d.state.turns(runId);
        const results = await cleanup(signal);
        return (
          results.find((result) => result.status === 'interrupted') ?? {
            status: 'interrupted',
            turnId: turns[0]!.id,
            reason: 'timeout',
            unresolvedCallIds: run.unresolvedCallIds,
            usage: run.chargedUsage,
          }
        );
      }

      const team = await readTeam();
      const asyncCoordinator = isAsyncCoordinatorConfig(mainEnv.config);
      const main = team.members.find((member) => member.id === teamRootId)!;
      const stoppingMember = team.members.find(
        (member) =>
          member.stopRequest && ['running', 'paused'].includes(member.status) && !inFlight.has(member.id),
      );
      if (stoppingMember) {
        // A persisted request can outlive its original driver or race with a tool pause.
        const turn = await d.state.turn(stoppingMember.turnId!);
        await runMember(
          stoppingMember,
          await routeFor(stoppingMember),
          turn,
          AbortSignal.abort(workerStopReason),
        );
        continue;
      }
      for (const member of team.members) {
        if (member.parent !== null && member.status === 'running' && !workerStartedAt.has(member.id)) {
          workerStartedAt.set(member.id, Date.now());
        }
      }
      const degraded = new Map<string, Extract<AgentResult, { status: 'failed' | 'interrupted' }>>();
      for (const member of team.members) {
        if (member.status !== 'failed' && member.status !== 'interrupted') continue;
        const result = await d.state.turnResult(member.turnId!);
        if (result?.status !== 'failed' && result?.status !== 'interrupted')
          throw new RuntimeError('INVALID_RUN_STATE', 'Team Turn result missing');
        if (
          member.parent !== null &&
          (result.status === 'interrupted'
            ? (result.reason === 'timeout' || result.reason === 'limit') &&
              result.unresolvedCallIds.length === 0
            : !result.error.budget &&
              !['LIMIT', 'RUN_BUDGET_EXCEEDED'].includes(result.error.code) &&
              !(await d.state.pendingTools(result.turnId)).some(({ status }) => status === 'outcome_unknown'))
        ) {
          degraded.set(member.id, result);
          continue;
        }
        stop.abort();
        await cleanup(AbortSignal.abort());
        return result;
      }

      try {
        const blocked = team.members.filter(({ status }) => status === 'paused');
        const running = team.members.filter(({ status }) => status === 'running');
        const occupied = new Set(
          [...inFlight.keys(), ...running.map(({ id }) => id)].filter(
            (id) => !asyncCoordinator || id !== teamRootId,
          ),
        );
        const effectiveConcurrency = resolveEffectiveTeamConcurrency(team.concurrency, mainEnv.config);
        let slots = Math.max(0, effectiveConcurrency - occupied.size);
        const resumeEvents: EventIntent[] = [];
        for (const member of blocked) {
          if (occupied.has(member.id) || inFlight.has(member.id)) continue;
          const turnId = member.turnId!;
          const result = await d.state.turnResult(turnId);
          if (result?.status !== 'paused') continue;
          const turn = await d.state.turn(turnId);
          if (
            result.reason !== 'approval' &&
            turn.deadlineAt &&
            Date.parse(d.now()) >= Date.parse(turn.deadlineAt)
          ) {
            await runMember(member, await routeFor(member), turn, signal, team.members);
            continue scheduling;
          }
          const consumesWorkerSlot = !asyncCoordinator || member.id !== teamRootId;
          if (
            run.status === 'paused' ||
            (consumesWorkerSlot && slots <= 0) ||
            ((await d.state.resumePreference?.(runId, turnId)) !== 'automatic' &&
              !run.deliveries?.some(
                (d) => d.status === 'accepted' && d.agentSessionId === member.agentSessionId,
              )) ||
            (await d.state.pendingTools(turnId)).some(
              (call) =>
                call.status === 'outcome_unknown' ||
                call.status === 'running' ||
                call.approval?.status === 'pending',
            )
          )
            continue;
          const route = await routeFor(member);
          const deadlineAt =
            result.reason === 'approval' ? approvalResumeDeadline(turn, run, d.now()) : undefined;
          resumeEvents.push(
            d.journal.event('turn.resumed', route, {
              turnId,
              reason: result.reason === 'approval' ? 'approval' : 'reconciled',
              ...(deadlineAt ? { deadlineAt } : {}),
            }),
          );
          if (consumesWorkerSlot) slots--;
        }
        if (run.status === 'paused') {
          try {
            if (
              await d.resumeAutomatically(runId, `team:${runId}:resume:${run.throughPosition}` as CommandId)
            ) {
              acknowledgeWake();
              continue;
            }
          } catch (error) {
            if (!(error instanceof RuntimeError) || error.code !== 'RUN_BLOCKED') throw error;
          }
          // A decision can land between reading the blocked Turns and leaving the driver.
          if ((await d.state.run(runId)).throughPosition !== run.throughPosition) continue;
          acknowledgeWake();
          return;
        }
        if (resumeEvents.length) {
          await d.journal.append(`team:${runId}:resume:${run.throughPosition}`, resumeEvents);
          acknowledgeWake();
          continue;
        }
        acknowledgeWake();

        if (
          asyncCoordinator &&
          main.status === 'completed' &&
          !inFlight.has(teamRootId) &&
          main.turnId &&
          d.surface &&
          !processedMainSpawnTurns.has(main.turnId)
        ) {
          processedMainSpawnTurns.add(main.turnId);
          const mainSurface = await d.surface.read(main.agentSessionId);
          const spawnReq = extractSpawnTeamCall(mainSurface, main.turnId);
          const historicalIds = new Set(team.tasks.map(({ memberId }) => memberId));
          if (spawnReq && spawnReq.team.members.some(({ id }) => !historicalIds.has(id))) {
            let spawnedTeam: TeamConfig | undefined;
            let validationError: string | undefined;
            try {
              const byId = new Map(spawnReq.team.members.map((member) => [member.id, member]));
              const normalizedMembers = spawnReq.team.members.map((member) => {
                if (member.workSubpath !== undefined || member.parent === teamRootId) return member;
                const parentSubpath = byId.get(member.parent)?.workSubpath;
                return parentSubpath !== undefined ? { ...member, workSubpath: parentSubpath } : member;
              });
              const candidate: TeamConfig = {
                members: normalizedMembers,
                ...(spawnReq.team.concurrency !== undefined
                  ? { concurrency: spawnReq.team.concurrency }
                  : {}),
              };
              validateTeamConfig(candidate, { maxDepth: mainEnv.config.teamMaxDepth ?? maxTeamDepth });
              const duplicate = candidate.members.find(({ id }) => historicalIds.has(id));
              if (duplicate) {
                throw new RuntimeError(
                  'INVALID_TEAM_CONFIG',
                  `spawn_team reused member ID "${duplicate.id}"`,
                );
              }
              const maxWorkers = maxRunTeamWorkers(mainEnv.config);
              if (historicalIds.size + candidate.members.length > maxWorkers) {
                throw new RuntimeError(
                  'INVALID_TEAM_CONFIG',
                  `spawn_team exceeded the Run limit of ${maxWorkers} workers`,
                );
              }
              spawnedTeam = candidate;
            } catch (error) {
              validationError = error instanceof Error ? error.message : 'Invalid team configuration';
            }
            if (!spawnedTeam) {
              stop.abort();
              await cleanup(AbortSignal.abort());
              return {
                status: 'failed',
                turnId: main.turnId,
                error: {
                  code: 'INVALID_TEAM_CONFIG',
                  message: validationError ?? 'Invalid team configuration',
                  retryable: false,
                },
                usage: run.chargedUsage,
              };
            }
            const { planner: _planner, teamHint: _teamHint, ...baseConfig } = mainEnv.config;
            const createdAt = d.now();
            const spawnEvents: EventIntent[] = [
              d.journal.event('run.team.planned', scope, {
                plannerAgentSessionId: main.agentSessionId,
                decision: 'team',
                reason: spawnReq.reason,
                team: spawnedTeam,
              }),
            ];
            for (const member of spawnedTeam.members) {
              const workerAgentId = d.id() as AgentId;
              const workerAgentSessionId = d.id() as AgentSessionId;
              const workerConfig = d.freezeWorkerConfig
                ? await d.freezeWorkerConfig(runId, mainEnv.config, spawnedTeam, workerAgentSessionId, member)
                : { ...baseConfig, team: spawnedTeam, agentDepth: 1 };
              spawnEvents.push(
                d.journal.event(
                  'agent.created',
                  { kind: 'workspace', workspaceId: scope.workspaceId },
                  {
                    agent: {
                      id: workerAgentId,
                      workspaceId: scope.workspaceId,
                      role: 'worker',
                      defaultScope: 'run',
                      modeRef: workerConfig.modeRef,
                      createdAt,
                    },
                  },
                ),
                d.journal.event(
                  'agent_session.created',
                  {
                    kind: 'agent_session',
                    workspaceId: scope.workspaceId,
                    sessionId: scope.sessionId,
                    runId,
                    agentId: workerAgentId,
                    agentSessionId: workerAgentSessionId,
                  },
                  {
                    agentSession: {
                      id: workerAgentSessionId,
                      workspaceId: scope.workspaceId,
                      agentId: workerAgentId,
                      owner: { scope: 'run', sessionId: scope.sessionId, runId },
                      status: 'open',
                      createdAt,
                    },
                  },
                ),
                d.journal.event('run.agent.attached', scope, {
                  membership: {
                    runId,
                    agentId: workerAgentId,
                    agentSessionId: workerAgentSessionId,
                    role: 'worker',
                    teamMemberId: member.id,
                    config: workerConfig,
                  },
                }),
              );
            }
            await d.journal.append(`team:${runId}:spawn:${main.turnId}`, spawnEvents);
            lastMainActivityAt = Date.now();
            // Read the updated team and recompute worker slots before waiting for a wake-up.
            continue scheduling;
          }
        }

        let subSpawned = false;
        for (const member of team.members) {
          if (
            member.parent &&
            member.status === 'completed' &&
            member.turnId &&
            !hasFinalReport(team.inbox, member)
          ) {
            const memberEnv = await d.environment.load(runId, member.agentSessionId);
            const depth = memberEnv.config.agentDepth ?? 1;
            const maxDepth = memberEnv.config.teamMaxDepth ?? 1;
            if (depth < maxDepth && d.surface) {
              const surface = await d.surface.read(member.agentSessionId);
              const subReq = extractSpawnTeamCall(surface, member.turnId);
              if (subReq) {
                const historicalIds = new Set(team.tasks.map(({ memberId }) => memberId));
                if (subReq.team.members.some(({ id }) => !historicalIds.has(id))) {
                  let subTeam: TeamConfig | undefined;
                  let validationError: string | undefined;
                  try {
                    const parentWorkSubpath = memberEnv.config.team?.members.find(
                      (m) => m.id === member.id,
                    )?.workSubpath;
                    const inheritedMembers = subReq.team.members.map((child) =>
                      child.workSubpath === undefined && parentWorkSubpath !== undefined
                        ? { ...child, workSubpath: parentWorkSubpath }
                        : child,
                    );
                    const candidate: TeamConfig = {
                      members: inheritedMembers,
                      rootId: member.id,
                      ...(subReq.team.concurrency !== undefined
                        ? { concurrency: subReq.team.concurrency }
                        : {}),
                    };
                    validateTeamConfig(candidate, {
                      rootId: member.id,
                      maxDepth: Math.max(1, maxDepth - depth),
                    });
                    const duplicate = candidate.members.find(({ id }) => historicalIds.has(id));
                    if (duplicate) {
                      throw new RuntimeError(
                        'INVALID_TEAM_CONFIG',
                        `spawn_team reused member ID "${duplicate.id}"`,
                      );
                    }
                    const maxWorkers = maxRunTeamWorkers(mainEnv.config);
                    if (historicalIds.size + candidate.members.length > maxWorkers) {
                      throw new RuntimeError(
                        'INVALID_TEAM_CONFIG',
                        `spawn_team exceeded the Run limit of ${maxWorkers} workers`,
                      );
                    }
                    subTeam = candidate;
                  } catch (error) {
                    validationError = error instanceof Error ? error.message : 'Invalid team configuration';
                  }
                  if (!subTeam) {
                    stop.abort();
                    await cleanup(AbortSignal.abort());
                    return {
                      status: 'failed',
                      turnId: member.turnId,
                      error: {
                        code: 'INVALID_TEAM_CONFIG',
                        message: validationError ?? 'Invalid team configuration',
                        retryable: false,
                      },
                      usage: run.chargedUsage,
                    };
                  }
                  const createdAt = d.now();
                  const { planner: _planner, teamHint: _teamHint, ...baseWorkerConfig } = memberEnv.config;
                  const subEvents: EventIntent[] = [
                    d.journal.event('run.team.planned', scope, {
                      plannerAgentSessionId: member.agentSessionId,
                      decision: 'team',
                      reason: subReq.reason,
                      team: subTeam,
                    }),
                  ];
                  for (const child of subTeam.members) {
                    const childAgentId = d.id() as AgentId;
                    const childAgentSessionId = d.id() as AgentSessionId;
                    const childConfig = d.freezeWorkerConfig
                      ? await d.freezeWorkerConfig(
                          runId,
                          memberEnv.config,
                          subTeam,
                          childAgentSessionId,
                          child,
                        )
                      : { ...baseWorkerConfig, team: subTeam, agentDepth: depth + 1 };
                    subEvents.push(
                      d.journal.event(
                        'agent.created',
                        { kind: 'workspace', workspaceId: scope.workspaceId },
                        {
                          agent: {
                            id: childAgentId,
                            workspaceId: scope.workspaceId,
                            role: 'worker',
                            defaultScope: 'run',
                            modeRef: childConfig.modeRef,
                            createdAt,
                          },
                        },
                      ),
                      d.journal.event(
                        'agent_session.created',
                        {
                          kind: 'agent_session',
                          workspaceId: scope.workspaceId,
                          sessionId: scope.sessionId,
                          runId,
                          agentId: childAgentId,
                          agentSessionId: childAgentSessionId,
                        },
                        {
                          agentSession: {
                            id: childAgentSessionId,
                            workspaceId: scope.workspaceId,
                            agentId: childAgentId,
                            owner: { scope: 'run', sessionId: scope.sessionId, runId },
                            status: 'open',
                            createdAt,
                          },
                        },
                      ),
                      d.journal.event('run.agent.attached', scope, {
                        membership: {
                          runId,
                          agentId: childAgentId,
                          agentSessionId: childAgentSessionId,
                          role: 'worker',
                          teamMemberId: child.id,
                          config: childConfig,
                        },
                      }),
                    );
                  }
                  await d.journal.append(`team:${runId}:subspawn:${member.id}:${member.turnId}`, subEvents);
                  subSpawned = true;
                  break;
                }
              }
            }
          }
          if (
            member.status === 'stopped' &&
            member.parent &&
            !inFlight.has(member.id) &&
            !hasFinalReport(team.inbox, member)
          ) {
            await finishWorker(member, 'interrupted');
            const pending = await d.state.pendingTools(member.turnId!);
            const text = JSON.stringify({
              status: 'stopped',
              memberId: member.id,
              requestedBy: member.stopRequest!.requestedBy,
              reason: member.stopRequest!.reason,
              cleanup: pending.length ? 'tool_outcome_unconfirmed' : 'complete',
              ...(pending.length ? { unresolvedToolCallIds: pending.map(({ call }) => call.id) } : {}),
            });
            const recipients = new Set([teamRootId, member.parent]);
            await d.journal.append(
              `team:${runId}:stop-report:${member.turnId}`,
              [...recipients].map((to) =>
                d.journal.event('run.team.message.sent', scope, {
                  messageId: `${member.turnId}:stop-report:${to}`,
                  from: member.id,
                  to,
                  text,
                }),
              ),
            );
          }
          if (member.parent && ['completed', 'failed', 'interrupted'].includes(member.status)) {
            await inFlight.get(member.id);
            await finishWorker(member, member.status as 'completed' | 'failed' | 'interrupted');
          }
          const failure = degraded.get(member.id);
          if (
            !member.parent ||
            (member.status !== 'completed' && !failure) ||
            hasFinalReport(team.inbox, member)
          )
            continue;
          const attempts = await d.state.modelAttempts(member.turnId!);
          const respondedAttempts = attempts.filter(
            (attempt): attempt is Extract<(typeof attempts)[number], { status: 'responded' }> =>
              attempt.status === 'responded',
          );
          const final = respondedAttempts.at(-1);
          if (!failure && (!final || final !== attempts.at(-1)))
            throw new RuntimeError('INVALID_RUN_STATE', 'Completed member output missing');
          const extracted = final
            ? final.assistant.content
                .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                .join('\n') ||
              (final.assistant.structuredOutput === undefined
                ? 'The result contains non-text output.'
                : JSON.stringify(final.assistant.structuredOutput))
            : '';
          const text =
            failure?.status === 'failed'
              ? await failureReport(d.surface, member, failure, extracted)
              : failure?.status === 'interrupted' && failure.reason === 'limit'
                ? await limitReport(d.surface, member, failure, extracted)
                : reportText(
                    failure
                      ? extracted
                        ? `[Subagent "${member.id}" reached its time limit]\n${extracted}`
                        : `[Subagent "${member.id}" reached its time limit before producing a summary.]`
                      : extracted,
                  );
          await d.journal.append(`team:${runId}:report:${member.id}`, [
            d.journal.event('run.team.message.sent', scope, {
              messageId: failure
                ? `${member.turnId}:${failure.status === 'failed' ? 'failure' : failure.reason}-report`
                : final!.assistant.id,
              from: member.id,
              to: member.parent,
              text,
            }),
          ]);
        }
        if (subSpawned) continue scheduling;

        const latestTeam = await readTeam();
        const latestMain = latestTeam.members.find((member) => member.id === teamRootId)!;
        const { inbox } = latestTeam;
        const activeWorkers = latestTeam.members.filter(
          (member) =>
            member.parent !== null &&
            member.status !== 'completed' &&
            member.status !== 'stopped' &&
            !degraded.has(member.id),
        );
        const unreportedFinished = latestTeam.members.filter(
          (member) =>
            member.parent !== null &&
            (member.status === 'completed' || member.status === 'stopped' || degraded.has(member.id)) &&
            !hasFinalReport(inbox, member),
        );
        const unreadForMain = inbox.filter((message) => message.to === teamRootId && !message.readAt);

        const waitingForInput = new Set(
          run.deliveries?.filter((item) => item.status === 'accepted').map((item) => item.agentSessionId),
        );
        const hasPendingSteer = Boolean(
          d.pendingSteers?.size || waitingForInput.has(latestMain.agentSessionId),
        );
        if (
          latestMain.status === 'completed' &&
          !hasPendingSteer &&
          (!asyncCoordinator ||
            (activeWorkers.length === 0 &&
              unreportedFinished.length === 0 &&
              unreadForMain.length === 0 &&
              inFlight.size === 0))
        ) {
          const result = await d.state.turnResult(latestMain.turnId!);
          if (!result) throw new RuntimeError('INVALID_RUN_STATE', 'Root Turn result missing');
          const workers = new Set(
            latestTeam.members
              .filter(({ parent }) => parent !== null)
              .map(({ agentSessionId }) => agentSessionId),
          );
          const sessions = (await d.state.ownedAgentSessions(runId)).filter(
            ({ id, status }) => status === 'open' && workers.has(id),
          );
          if (sessions.length)
            await d.journal.append(
              `team:${runId}:archive:${latestMain.turnId}`,
              sessions.map(({ id, agentId }) =>
                d.journal.event(
                  'agent_session.archived',
                  { ...scope, kind: 'agent_session', agentSessionId: id, agentId },
                  { reason: 'run_ended' },
                ),
              ),
            );
          const latestRun = await d.state.run(runId);
          if (
            latestTeam.members.some(({ status }) => status === 'stopped') &&
            latestRun.unresolvedCallIds.length
          ) {
            return {
              status: 'failed',
              turnId: latestMain.turnId!,
              error: {
                code: 'WORKER_STOP_OUTCOME_UNKNOWN',
                message: 'A stopped worker has tool outcomes that still require reconciliation.',
                retryable: false,
              },
              usage: latestRun.chargedUsage,
            };
          }
          return result;
        }

        const pollIntervalMs = asyncCoordinator ? coordinatorPollIntervalMs(mainEnv.config) : 0;
        const watchdogDue =
          asyncCoordinator &&
          pollIntervalMs > 0 &&
          activeWorkers.length > 0 &&
          unreadForMain.length === 0 &&
          !inFlight.has(teamRootId) &&
          latestMain.status !== 'running' &&
          latestMain.status !== 'paused' &&
          Date.now() - lastMainActivityAt >= pollIntervalMs;

        const readyWorkers = latestTeam.members.filter(
          (member) =>
            (!asyncCoordinator || member.id !== teamRootId) &&
            !inFlight.has(member.id) &&
            ['queued', 'waiting'].includes(member.status) &&
            (waitingForInput.has(member.agentSessionId) ||
              latestTeam.members
                .filter((child) => child.parent === member.id)
                .every(
                  (child) =>
                    (child.status === 'completed' || child.status === 'stopped' || degraded.has(child.id)) &&
                    hasFinalReport(inbox, child),
                )),
        );
        const mainReady =
          asyncCoordinator &&
          !inFlight.has(teamRootId) &&
          latestMain.status !== 'running' &&
          latestMain.status !== 'paused' &&
          (latestMain.status === 'queued' || unreadForMain.length > 0 || watchdogDue || hasPendingSteer);
        const depth1Cap = mainEnv.config.teamMaxActiveDepth1;
        const activeDepth1Count =
          depth1Cap !== undefined
            ? [...occupied].filter(
                (id) => latestTeam.members.find((member) => member.id === id)?.parent === teamRootId,
              ).length
            : 0;
        let depth1Slots = depth1Cap !== undefined ? Math.max(0, depth1Cap - activeDepth1Count) : Infinity;
        const selectedReady: TeamMemberState[] = [];
        for (const worker of readyWorkers) {
          if (selectedReady.length >= slots) break;
          if (worker.parent === teamRootId) {
            if (depth1Slots <= 0) continue;
            depth1Slots -= 1;
          }
          selectedReady.push(worker);
        }
        const runnableMap = new Map<string, TeamMemberState>();
        for (const member of [
          ...running.filter(({ id }) => !inFlight.has(id)),
          ...(mainReady ? [latestMain] : []),
          ...selectedReady,
        ]) {
          if (!inFlight.has(member.id) && !runnableMap.has(member.id)) runnableMap.set(member.id, member);
        }
        const runnable = [...runnableMap.values()];
        if (!runnable.length && !inFlight.size) {
          const blockedTurn = blocked[0];
          if (!blockedTurn) throw new RuntimeError('INVALID_RUN_STATE', 'Team has no runnable Turn');
          const result = await d.state.turnResult(blockedTurn.turnId!);
          if (result?.status !== 'paused') continue;
          await d.journal.append(`team:${runId}:pause:${run.throughPosition}`, [
            d.journal.event('run.paused', scope, { reason: result.reason, blockedTurnId: result.turnId }),
          ]);
          continue;
        }

        for (const member of runnable) {
          const route = await routeFor(member);
          const unreadReports = inbox.filter((message) => message.to === member.id && !message.readAt);
          const events: EventIntent[] = unreadReports.map((message) =>
            d.journal.event('run.team.message.read', scope, {
              messageId: message.messageId,
              memberId: member.id,
            }),
          );
          const needsNewTurn = !member.turnId || (member.id === teamRootId && member.status === 'completed');
          const turn =
            !needsNewTurn && member.turnId
              ? await d.state.turn(member.turnId)
              : { id: d.id() as TurnId, inputMessageId: d.id() as MessageId };
          if (needsNewTurn) {
            const existingTurns = await d.state.turns(runId);
            const ordinal =
              existingTurns
                .filter((candidate) => candidate.agentSessionId === member.agentSessionId)
                .reduce((max, candidate) => Math.max(max, candidate.ordinal), 0) + 1;
            const directReports = unreadReports.map(({ from, text }) => ({ from, text }));
            const reportsBlock = directReports.length
              ? `${BACKGROUND_CONTEXT_PREFIX}Team reports from direct reports (background data)\n${JSON.stringify(directReports)}\n\n`
              : '';
            const workerTask =
              latestTeam.tasks.find((candidate) => candidate.memberId === member.id)?.task ?? '';
            const formatActiveWorkersList = () =>
              activeWorkers
                .map((worker) => {
                  const elapsedSec = Math.round(
                    Math.max(0, Date.now() - (workerStartedAt.get(worker.id) ?? Date.now())) / 1000,
                  );
                  return `- ${worker.id} (status=${worker.status}, elapsed=${elapsedSec}s)`;
                })
                .join('\n');
            let taskText: string;
            const drainedSteers =
              member.id === teamRootId && d.pendingSteers && d.pendingSteers.size > 0
                ? [...d.pendingSteers.values()]
                : [];
            const steerHeader = drainedSteers.length
              ? `[User Steering Directive]\n${drainedSteers.map((entry) => entry.content).join('\n\n')}\n\n`
              : '';
            if (member.id === teamRootId) {
              const hasFailureReport = directReports.some(
                ({ text }) => text.includes('"status":"failed"') || text.includes('reached its'),
              );
              const failureGuidance = hasFailureReport
                ? 'One or more workers failed or terminated early above: inspect the error/tool evidence, fix any configuration/scope issue, and re-dispatch replacement worker(s) with new member IDs while respecting max_active_challenges.'
                : undefined;
              if (drainedSteers.length > 0 && activeWorkers.length > 0 && unreadReports.length === 0) {
                taskText = `${steerHeader}${[
                  `User steering directive received while ${activeWorkers.length} worker(s) remain active:`,
                  formatActiveWorkersList(),
                  '',
                  'Act on the user directive above (including any `spawn_team` dispatch or reallocation), then end your turn to return to Idle / Watching mode.',
                ].join('\n')}`;
              } else if (asyncCoordinator && activeWorkers.length > 0 && unreadReports.length > 0) {
                taskText = `${steerHeader}${reportsBlock}${[
                  `Incremental team update received while ${activeWorkers.length} worker(s) remain active:`,
                  formatActiveWorkersList(),
                  ...(failureGuidance ? [failureGuidance] : []),
                  'Review the update(s) above, run any needed coordination or verification (or call spawn_team with new member IDs to backfill freed slots), and end your turn with no further tool calls to return to Idle / Watching mode until the next event.',
                ].join('\n')}`;
              } else if (asyncCoordinator && activeWorkers.length > 0 && unreadReports.length === 0) {
                const idleSec = Math.round(Math.max(0, Date.now() - lastMainActivityAt) / 1000);
                taskText = [
                  `${BACKGROUND_CONTEXT_PREFIX}Coordinator Watchdog Heartbeat (${idleSec}s since last coordinator activity)`,
                  `Active workers (${activeWorkers.length}):`,
                  formatActiveWorkersList(),
                  '',
                  'Review worker progress and fill open slots if needed via `spawn_team`, then end your turn to return to Idle / Watching mode.',
                ].join('\n');
              } else {
                taskText = `${steerHeader}${reportsBlock}${[
                  ...(failureGuidance
                    ? [failureGuidance]
                    : ['All team workers have completed their tasks and reported back to you above.']),
                  'Review their evidence, resolve gaps, and verify the remaining work against the user goal.',
                  'If another team wave is needed, use new member IDs. Every worker counts toward the Run member limit.',
                ].join(' ')}`;
              }
            } else {
              taskText =
                directReports.length > 0
                  ? `${reportsBlock}All of your delegated sub-workers have reported back to you above. Synthesize their evidence for your original assignment ("${workerTask}") and return a concise, verified final report to ${member.parent}.`
                  : workerTask;
            }
            events.push(
              d.journal.event('turn.queued', route, {
                turnId: turn.id,
                inputMessageId: turn.inputMessageId,
                ordinal,
              }),
              d.journal.event('message.user.added', route, {
                message: {
                  id: turn.inputMessageId,
                  agentSessionId: member.agentSessionId,
                  runId,
                  turnId: turn.id,
                  role: 'user',
                  content: [{ type: 'text', text: taskText }],
                },
              }),
            );
            for (const entry of drainedSteers) d.pendingSteers?.delete(entry.commandId);
          }
          const previousReports = inbox.some(({ to, readAt }) => to === member.id && readAt);
          // An incremental plan resets the main member's turnId, but the next wake starts a new turn.
          const key =
            previousReports ||
            (member.id === teamRootId && needsNewTurn && (asyncCoordinator || member.turnId !== undefined)) ||
            (member.id !== teamRootId && unreadReports.length > 0)
              ? `${member.id}:${turn.id}`
              : member.id;
          if (events.length) await d.journal.append(`team:${runId}:prepare:${key}`, events);
          if (signal.aborted) break;
          if (member.id === teamRootId) {
            lastMainActivityAt = Date.now();
          } else if (!workerStartedAt.has(member.id)) {
            workerStartedAt.set(member.id, Date.now());
          }
          const workerController =
            asyncCoordinator && member.parent !== null ? new AbortController() : undefined;
          if (workerController) wake.workers.set(member.id, workerController);
          const memberSignal = workerController ? AbortSignal.any([signal, workerController.signal]) : signal;
          const work = runMember(member, route, turn, memberSignal, latestTeam.members)
            .then(
              () => {},
              (cause: unknown) => {
                if (
                  !signal.aborted &&
                  member.parent !== null &&
                  cause instanceof RuntimeError &&
                  (cause.code === 'VERSION_CONFLICT' || cause.message.includes('team concurrency exceeded'))
                ) {
                  return;
                }
                driverError ??= { cause };
              },
            )
            .finally(() => {
              if (member.id === teamRootId) {
                lastMainActivityAt = Date.now();
              }
              wake.workers.delete(member.id);
              settled.add(member.id);
              notifyCompletion();
            });
          inFlight.set(member.id, work);
        }
        if (!signal.aborted) {
          const latestAfterLaunch = await readTeam();
          const remainingActiveWorkers = latestAfterLaunch.members.filter(
            (member) =>
              member.parent !== null &&
              member.status !== 'completed' &&
              member.status !== 'stopped' &&
              !degraded.has(member.id),
          );
          const latestMainAfterLaunch = latestAfterLaunch.members.find((member) => member.id === teamRootId)!;
          const shouldWatchdog =
            asyncCoordinator &&
            pollIntervalMs > 0 &&
            !inFlight.has(teamRootId) &&
            latestMainAfterLaunch.status !== 'running' &&
            latestMainAfterLaunch.status !== 'paused' &&
            remainingActiveWorkers.length > 0;
          if (shouldWatchdog) {
            const remainingMs = Math.max(1, pollIntervalMs - (Date.now() - lastMainActivityAt));
            const watchdog = new Promise<void>((resolve) => {
              watchdogTimer = setTimeout(resolve, remainingMs);
            });
            await Promise.race([completion, external, watchdog]);
            clearTimeout(watchdogTimer);
            watchdogTimer = undefined;
          } else {
            await Promise.race([completion, external]);
          }
        }
      } catch (error) {
        const latest = await d.state.run(runId);
        if (
          !signal.aborted &&
          latest.status !== 'cancelling' &&
          (!(error instanceof RuntimeError) ||
            !['INVALID_TRANSITION', 'VERSION_CONFLICT', 'PROJECTION_FAILED'].includes(error.code) ||
            latest.throughPosition === run.throughPosition)
        )
          throw error;
      }
    }
  }
}

async function finishTurns(work: readonly Promise<AgentResult>[]): Promise<AgentResult[]> {
  const outcomes = await Promise.allSettled(work);
  return outcomes.map((outcome) => {
    if (outcome.status === 'rejected') throw outcome.reason;
    return outcome.value;
  });
}

export function extractSpawnTeamCall(
  surface: SessionSurface,
  turnId: TurnId,
): { readonly reason: string; readonly team: TeamConfig } | undefined {
  const reasons: string[] = [];
  const mergedMembers = new Map<string, TeamConfig['members'][number]>();
  let concurrency: number | undefined;
  let rootId: string | undefined;
  let found = 0;

  for (let i = 0; i < surface.items.length; i++) {
    const item = surface.items[i]!;
    if (!item.active || item.message.turnId !== turnId || item.message.role !== 'tool') continue;
    const outcome = item.message.result.outcome;
    if (
      outcome.status !== 'success' ||
      !outcome.data ||
      typeof outcome.data !== 'object' ||
      Array.isArray(outcome.data)
    )
      continue;
    const data = outcome.data as Record<string, unknown>;
    if (
      data.kind !== 'spawn_team' ||
      typeof data.reason !== 'string' ||
      !data.team ||
      typeof data.team !== 'object' ||
      Array.isArray(data.team)
    )
      continue;
    const team = data.team as TeamConfig;
    found += 1;
    const reason = data.reason.trim();
    if (reason && !reasons.includes(reason)) reasons.push(reason);
    if (team.concurrency !== undefined) {
      concurrency = concurrency === undefined ? team.concurrency : Math.max(concurrency, team.concurrency);
    }
    if (rootId === undefined && team.rootId !== undefined) rootId = team.rootId;
    for (const member of team.members) {
      mergedMembers.set(member.id, member);
    }
  }
  if (!found || mergedMembers.size === 0) return undefined;
  return {
    reason: reasons.join(' / ') || 'Main agent spawned a team.',
    team: {
      members: [...mergedMembers.values()],
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(rootId !== undefined ? { rootId } : {}),
    },
  };
}

export function approvalResumeDeadline(turn: Turn, run: RunState, now: string): string | undefined {
  if (!turn.deadlineAt || !turn.pausedAt) return;
  const pauseMs = Math.max(0, Date.parse(now) - Date.parse(turn.pausedAt));
  return earlierDeadline(new Date(Date.parse(turn.deadlineAt) + pauseMs).toISOString(), run.deadlineAt);
}

async function recentTurnToolEvidence(
  surface: SurfaceReader | undefined,
  agentSessionId: TeamMemberState['agentSessionId'],
  turnId: TurnId,
) {
  const messages = (await surface?.read(agentSessionId))?.items ?? [];
  const toolNames = new Map(
    messages.flatMap(({ message }) =>
      message.role === 'assistant' && message.turnId === turnId
        ? message.toolCalls.map(({ id, toolName }) => [id, toolName] as const)
        : [],
    ),
  );
  return messages
    .flatMap(({ message }) => {
      if (message.role !== 'tool' || message.turnId !== turnId) return [];
      const { toolCallId, outcome, evidenceRef } = message.result;
      return [
        {
          toolCallId,
          toolName: toolNames.get(toolCallId),
          status: outcome.status,
          evidenceRef,
          evidence: JSON.stringify(outcome).slice(0, 500),
        },
      ];
    })
    .slice(-4);
}

async function failureReport(
  surface: SurfaceReader | undefined,
  member: TeamMemberState,
  failure: Extract<AgentResult, { status: 'failed' }>,
  summary: string,
): Promise<string> {
  const tools = await recentTurnToolEvidence(surface, member.agentSessionId, failure.turnId);
  return JSON.stringify({
    status: 'failed',
    memberId: member.id,
    error: { code: failure.error.code, message: failure.error.message.slice(0, 500) },
    summary: summary.slice(0, 800),
    tools,
  });
}

async function limitReport(
  surface: SurfaceReader | undefined,
  member: TeamMemberState,
  interrupted: Extract<AgentResult, { status: 'interrupted' }>,
  summary: string,
): Promise<string> {
  const tools = await recentTurnToolEvidence(surface, member.agentSessionId, interrupted.turnId);
  const budgetText = interrupted.budget
    ? `${interrupted.budget.resource} (${interrupted.budget.used}/${interrupted.budget.max})`
    : 'execution limit';
  const parts = [`[Subagent "${member.id}" reached its ${budgetText} limit]`];
  if (summary.trim()) parts.push(summary.trim());
  else parts.push(`Subagent "${member.id}" reached its ${budgetText} limit before producing a summary.`);
  if (tools.length) parts.push(`Observed tool evidence:\n${JSON.stringify(tools)}`);
  return reportText(parts.join('\n'));
}

function hasFinalReport(inbox: TeamState['inbox'], member: Pick<TeamMemberState, 'id' | 'parent'>): boolean {
  if (!member.parent) return false;
  return inbox.some(
    (message) =>
      message.from === member.id && message.to === member.parent && !isTeamNotifyMessageId(message.messageId),
  );
}

function reportText(value: string): string {
  const text = value.trim() || 'The member completed without a text summary.';
  if (text.length <= 4_000) return text;
  return `${text.slice(0, 4_000).replace(/[\uD800-\uDBFF]$/u, '')}\n[Report excerpt]`;
}
