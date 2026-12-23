import {
  BACKGROUND_CONTEXT_PREFIX,
  coordinatorPollIntervalMs,
  earlierDeadline,
  isAsyncCoordinatorConfig,
  isTerminalRunStatus,
  isWorkerLocalFailure,
  resolveEffectiveTeamConcurrency,
  RuntimeError,
  teamChildReport,
  teamRootId,
  teamSpawnRejectionMessageId,
  teamSpawnRejectionSender,
  validateStartedRun,
} from '@saturn-universe/core';
import type {
  AgentExecutionScope,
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
  ToolExecutor,
  Turn,
  TurnId,
  WorkerSandboxProfile,
} from '@saturn-universe/core';

import { resumeTeamAdmission, spawnRejectionInput, type AdmitTeam } from './team-admission.js';

// Cheap progress signal from the existing run projection. Defer at most one
// heartbeat: a worker can spend tokens without getting closer to completion.
export function createCoordinatorWatchdog() {
  let baseline: RunState['workerBudgets'];
  let stepsAtIdle = 0;
  let deferred = false;
  return {
    reset(budgets: RunState['workerBudgets'], steps: number) {
      baseline = budgets;
      stepsAtIdle = steps;
      deferred = false;
    },
    delay(
      interval: number,
      workers: readonly Pick<TeamMemberState, 'status' | 'agentSessionId'>[],
      budgets: RunState['workerBudgets'],
      elapsed: number,
      steps: number,
    ) {
      if (!interval || elapsed < interval || deferred) return deferred ? interval * 2 : interval;
      deferred =
        workers.length > 0 &&
        workers.every(({ agentSessionId, status }) => {
          if (status !== 'running') return false;
          const usage = budgets?.[agentSessionId];
          // Per-worker accounting exists only with worker token limits. Without it
          // only a lone worker can be credited for steps since the parent went idle.
          if (!usage) return workers.length === 1 && steps > stepsAtIdle + 1;
          return (
            usage.chargedUsage.outputTokens > (baseline?.[agentSessionId]?.chargedUsage.outputTokens ?? 0)
          );
        });
      return deferred ? interval * 2 : interval;
    },
  };
}

interface Dependencies {
  admitTeam: AdmitTeam;
  agent: AgentLoop;
  environment: ExecutionEnvironmentReader;
  state: RuntimeStateReader;
  journal: RuntimeJournal;
  surface?: SurfaceReader;
  settleWorkerUnknown?: ToolExecutor['settleUnknown'];
  resumeAutomatically(runId: RunState['runId'], commandId: CommandId): Promise<boolean>;
  freezeWorkerConfig?: (
    runId: RunId,
    mainConfig: RunConfig,
    team: TeamConfig,
    id: AgentSessionId,
    member: TeamMemberConfig,
  ) => Promise<RunConfig>;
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
  const heartbeat = createCoordinatorWatchdog();
  const observedReminders = new Map<TurnId, string>();
  let captureBaseline = true;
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
    try {
      await d.onWorkerComplete?.({
        runId,
        memberId: member.id,
        agentSessionId: member.agentSessionId,
        parentMemberId: member.parent,
        ...(workSubpath !== undefined ? { workSubpath } : {}),
        status,
      });
    } catch (error) {
      d.onWorkerCleanupError?.(runId, member.id, error);
    }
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
  const notifySpawnRejection = async (to: string, turnId: TurnId, message: string) => {
    const messageId = teamSpawnRejectionMessageId(turnId);
    await d.journal.append(
      `team:${runId}:${messageId}`,
      [
        d.journal.event('run.team.message.sent', scope, {
          messageId,
          from: teamSpawnRejectionSender,
          to,
          text: message,
        }),
      ],
      undefined,
      { messageId, to },
    );
  };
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
          signal: activeSignal,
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
        if (
          activeSignal.aborted ||
          (error instanceof RuntimeError && error.code === 'RUN_RESOURCE_UNAVAILABLE')
        )
          throw error;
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
    stop.abort(
      driverError?.cause instanceof RuntimeError && driverError.cause.code === 'RUN_RESOURCE_UNAVAILABLE'
        ? hostSuspension
        : undefined,
    );
    await Promise.all(inFlight.values());
    if (driverError && signal.reason !== hostSuspension) {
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
      if (signal.reason === hostSuspension && run.status !== 'cancelling') throw hostSuspension;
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

      let team = await readTeam();
      if (team.pendingAdmission) {
        try {
          await resumeTeamAdmission(d, scope, team);
        } catch (error) {
          if (!(error instanceof RuntimeError) || error.code !== 'VERSION_CONFLICT') throw error;
        }
        team = await readTeam();
      }
      const asyncCoordinator = isAsyncCoordinatorConfig(mainEnv.config);
      const isolateWorkerFailures = mainEnv.config.retry.toolOutcomePolicy !== undefined;
      const main = team.members.find((member) => member.id === teamRootId)!;
      const stoppingMember = team.members.find(
        (member) =>
          member.stopRequest &&
          ['queued', 'running', 'paused'].includes(member.status) &&
          !inFlight.has(member.id),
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
        if (member.parent !== null) {
          const canDegrade = isolateWorkerFailures
            ? isWorkerLocalFailure(
                result,
                (await d.state.turn(result.turnId)).deadlineAt,
                startedRun.deadlineAt,
              )
            : result.status === 'interrupted'
              ? (result.reason === 'timeout' || result.reason === 'limit') &&
                result.unresolvedCallIds.length === 0
              : !result.error.budget &&
                !['LIMIT', 'RUN_BUDGET_EXCEEDED'].includes(result.error.code) &&
                !(await d.state.pendingTools(result.turnId)).some(
                  ({ status }) => status === 'outcome_unknown',
                );
          if (canDegrade) {
            degraded.set(member.id, result);
            continue;
          }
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
          !spawnRejectionFor(team.inbox, main) &&
          !processedMainSpawnTurns.has(main.turnId)
        ) {
          const mainSurface = await d.surface.read(main.agentSessionId);
          const spawnReq = extractSpawnTeamCall(mainSurface, main.turnId);
          if (spawnReq) {
            const result = await d.admitTeam(
              scope,
              `team:${runId}:spawn:${main.turnId}`,
              mainEnv.config,
              main.agentSessionId,
              spawnReq.reason,
              {
                members: inheritTeamWorkSubpaths(spawnReq.team.members),
                ...(spawnReq.team.concurrency !== undefined
                  ? { concurrency: spawnReq.team.concurrency }
                  : {}),
              },
            );
            if (result.status === 'rejected')
              await notifySpawnRejection(main.id, main.turnId, result.message);
            processedMainSpawnTurns.add(main.turnId);
            if (result.status !== 'replayed') {
              lastMainActivityAt = Date.now();
              // Recompute worker slots or wake the coordinator with the rejection.
              continue scheduling;
            }
          } else {
            processedMainSpawnTurns.add(main.turnId);
          }
        }

        for (const member of team.members) {
          const rejectedSpawn = spawnRejectionFor(team.inbox, member);
          if (
            member.parent &&
            member.status === 'completed' &&
            member.turnId &&
            !rejectedSpawn &&
            !hasFinalReport(team.inbox, member)
          ) {
            const memberEnv = await d.environment.load(runId, member.agentSessionId);
            const depth = memberEnv.config.agentDepth ?? 1;
            const maxDepth = memberEnv.config.teamMaxDepth ?? 1;
            if (depth < maxDepth && d.surface) {
              const surface = await d.surface.read(member.agentSessionId);
              const subReq = extractSpawnTeamCall(surface, member.turnId);
              if (subReq) {
                const parentWorkSubpath = memberEnv.config.team?.members.find(
                  (m) => m.id === member.id,
                )?.workSubpath;
                const result = await d.admitTeam(
                  scope,
                  `team:${runId}:subspawn:${member.id}:${member.turnId}`,
                  memberEnv.config,
                  member.agentSessionId,
                  subReq.reason,
                  {
                    ...subReq.team,
                    rootId: member.id,
                    members: subReq.team.members.map((child) =>
                      child.workSubpath === undefined && parentWorkSubpath !== undefined
                        ? { ...child, workSubpath: parentWorkSubpath }
                        : child,
                    ),
                  },
                );
                if (result.status === 'rejected')
                  await notifySpawnRejection(member.id, member.turnId, result.message);
                if (result.status !== 'replayed') continue scheduling;
              }
            }
          }
          if (
            member.status === 'stopped' &&
            member.parent &&
            !inFlight.has(member.id) &&
            !team.members.some((child) => child.parent === member.id && !hasFinalReport(team.inbox, child)) &&
            !hasFinalReport(team.inbox, member)
          ) {
            const pending = member.turnId ? await d.state.pendingTools(member.turnId) : [];
            if (
              isolateWorkerFailures &&
              member.turnId &&
              pending.some(({ status }) => status === 'outcome_unknown')
            )
              await d.settleWorkerUnknown?.(runId, member.turnId);
            const unconfirmed =
              isolateWorkerFailures && member.turnId
                ? (await turnToolEvidence(d.surface, member.agentSessionId, member.turnId, runId)).unconfirmed
                : [];
            await finishWorker(member, 'interrupted');
            const unresolvedToolCallIds = isolateWorkerFailures
              ? unconfirmed.map(({ toolCallId }) => toolCallId)
              : pending.map(({ call }) => call.id);
            const text = JSON.stringify({
              status: 'stopped',
              memberId: member.id,
              requestedBy: member.stopRequest!.requestedByActor ?? member.stopRequest!.requestedBy,
              reason: member.stopRequest!.reason,
              cleanup: unresolvedToolCallIds.length ? 'tool_outcome_unconfirmed' : 'complete',
              ...(unresolvedToolCallIds.length ? { unresolvedToolCallIds } : {}),
              ...(unconfirmed.length ? { unconfirmedTools: unconfirmed } : {}),
            });
            const recipients = new Set([teamRootId, member.parent]);
            const stopId = member.turnId ?? member.id;
            await d.journal.append(
              `team:${runId}:stop-report:${stopId}`,
              [...recipients].map((to) =>
                d.journal.event('run.team.message.sent', scope, {
                  messageId: `${stopId}:stop-report:${to}`,
                  from: member.id,
                  to,
                  text,
                }),
              ),
            );
          }
          const failure = degraded.get(member.id);
          if (
            member.parent &&
            !rejectedSpawn &&
            ['completed', 'failed', 'interrupted'].includes(member.status)
          ) {
            await inFlight.get(member.id);
            if (failure && isolateWorkerFailures && !hasFinalReport(team.inbox, member))
              await d.settleWorkerUnknown?.(runId, failure.turnId);
            await finishWorker(member, member.status as 'completed' | 'failed' | 'interrupted');
          }
          if (
            !member.parent ||
            (member.status !== 'completed' && !failure) ||
            rejectedSpawn ||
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
          const evidence = failure
            ? await turnToolEvidence(
                d.surface,
                member.agentSessionId,
                failure.turnId,
                isolateWorkerFailures ? runId : undefined,
              )
            : { recent: [], unconfirmed: [] };
          const text =
            failure?.status === 'failed'
              ? failureReport(member, failure, extracted, evidence)
              : failure?.status === 'interrupted' && failure.reason === 'limit'
                ? limitReport(member, failure, extracted, evidence)
                : failure
                  ? withUnconfirmedTools(
                      reportText(
                        extracted
                          ? `[Subagent "${member.id}" reached its time limit]\n${extracted}`
                          : `[Subagent "${member.id}" reached its time limit before producing a summary.]`,
                      ),
                      evidence.unconfirmed,
                    )
                  : reportText(extracted);
          const messageId = failure
            ? `${member.turnId}:${failure.status === 'failed' ? 'failure' : failure.reason}-report`
            : final!.assistant.id;
          const recipients = [member.parent];
          if (evidence.unconfirmed.length && member.parent !== teamRootId) recipients.push(teamRootId);
          await d.journal.append(
            `team:${runId}:report:${member.id}`,
            recipients.map((to) =>
              d.journal.event('run.team.message.sent', scope, {
                messageId: to === member.parent ? messageId : `${messageId}:${to}`,
                from: member.id,
                to,
                text,
              }),
            ),
          );
        }
        const latestTeam = await readTeam();
        const latestMain = latestTeam.members.find((member) => member.id === teamRootId)!;
        const { inbox } = latestTeam;
        const activeWorkers = latestTeam.members.filter(
          (member) =>
            member.parent !== null &&
            (member.status !== 'completed' || spawnRejectionFor(inbox, member)) &&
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

        const pendingDeliveries = run.deliveries?.filter((item) => item.status === 'accepted') ?? [];
        const waitingForInput = new Set(pendingDeliveries.map((item) => item.agentSessionId));
        const mainHasPendingInput = waitingForInput.has(latestMain.agentSessionId);
        // Use the coordinator wake prompt for steering routed through the idle local fallback.
        const mainHasLocalIdleSteer = pendingDeliveries.some(
          (item) =>
            item.kind === 'steer' &&
            item.agentSessionId === latestMain.agentSessionId &&
            item.key === `steer:${item.commandId}`,
        );
        if (
          latestMain.status === 'completed' &&
          !mainHasPendingInput &&
          activeWorkers.length === 0 &&
          inFlight.size === 0 &&
          unreportedFinished.length === 0 &&
          unreadForMain.length === 0
        ) {
          // An older Host could already have committed an incomplete parent report.
          // Never silently certify such a run or overwrite its durable report on recovery.
          if (
            latestTeam.members.some(
              (child) =>
                child.parent &&
                !teamChildReport(inbox, child.id, child.parent)?.readAt &&
                latestTeam.members.some(
                  (parent) => parent.id === child.parent && parent.status === 'completed',
                ),
            )
          ) {
            throw new RuntimeError(
              'INVALID_RUN_STATE',
              'A completed parent has an unread child report. Retry the team task.',
            );
          }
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
            !isolateWorkerFailures &&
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

        if (captureBaseline && !inFlight.has(teamRootId)) {
          heartbeat.reset(run.workerBudgets, run.stepsStarted);
          captureBaseline = false;
        }
        const pollIntervalMs = heartbeat.delay(
          asyncCoordinator ? coordinatorPollIntervalMs(mainEnv.config) : 0,
          activeWorkers,
          run.workerBudgets,
          Date.now() - lastMainActivityAt,
          run.stepsStarted,
        );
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
            !latestTeam.pendingAdmission?.team.members.some(({ id }) => id === member.id) &&
            !inFlight.has(member.id) &&
            (['queued', 'waiting'].includes(member.status) ||
              (member.status === 'completed' &&
                (spawnRejectionFor(inbox, member) ||
                  (member.id === teamRootId && (unreadForMain.length > 0 || mainHasPendingInput))))) &&
            (member.childWait
              ? childWaitSatisfied(inbox, member)
              : waitingForInput.has(member.agentSessionId) ||
                latestTeam.members
                  .filter((child) => child.parent === member.id)
                  .every(
                    (child) =>
                      (child.status === 'completed' ||
                        child.status === 'stopped' ||
                        degraded.has(child.id)) &&
                      hasFinalReport(inbox, child),
                  )),
        );
        const mainReady =
          asyncCoordinator &&
          !inFlight.has(teamRootId) &&
          latestMain.status !== 'running' &&
          latestMain.status !== 'paused' &&
          (latestMain.status === 'queued' || unreadForMain.length > 0 || watchdogDue || mainHasPendingInput);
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
          const rejectedSpawn = spawnRejectionFor(inbox, member);
          const needsNewTurn =
            !member.turnId ||
            member.childWait !== undefined ||
            (member.status === 'completed' && (member.id === teamRootId || rejectedSpawn !== undefined));
          // Reports arriving while the coordinator was blocked belong to a later input.
          // Resuming this Turn must keep both its existing input and its original prepare receipt.
          const resumingTurn = member.status === 'running';
          const unreadReports = resumingTurn
            ? []
            : inbox.filter((message) => message.to === member.id && !message.readAt);
          const events: EventIntent[] = unreadReports.map((message) =>
            d.journal.event('run.team.message.read', scope, {
              messageId: message.messageId,
              memberId: member.id,
            }),
          );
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
            const directReports = unreadReports
              .filter((message) => message !== rejectedSpawn)
              .map(({ from, text }) => ({ from, text }));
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
            let watchdog = false;
            if (member.id === teamRootId) {
              const hasFailureReport = directReports.some(
                ({ text }) => text.includes('"status":"failed"') || text.includes('reached its'),
              );
              const failureGuidance = hasFailureReport
                ? 'One or more workers failed or terminated early above: inspect the error/tool evidence, fix any configuration/scope issue, and re-dispatch replacement worker(s) with new member IDs while respecting max_active_challenges.'
                : undefined;
              if (mainHasLocalIdleSteer && activeWorkers.length > 0 && unreadReports.length === 0) {
                taskText = [
                  `${BACKGROUND_CONTEXT_PREFIX}User steering received while ${activeWorkers.length} worker(s) remain active:`,
                  formatActiveWorkersList(),
                  '',
                  'Act on the user steering message, then end your turn to return to Idle / Watching mode.',
                ].join('\n');
              } else if (asyncCoordinator && activeWorkers.length > 0 && unreadReports.length > 0) {
                taskText = `${reportsBlock}${[
                  `Incremental team update received while ${activeWorkers.length} worker(s) remain active:`,
                  formatActiveWorkersList(),
                  ...(failureGuidance ? [failureGuidance] : []),
                  'Review the update(s) above, run any needed coordination or verification (or call spawn_team with new member IDs to backfill freed slots), and end your turn with no further tool calls to return to Idle / Watching mode until the next event.',
                ].join('\n')}`;
              } else if (asyncCoordinator && activeWorkers.length > 0 && unreadReports.length === 0) {
                watchdog = true;
                const idleSec = Math.round(Math.max(0, Date.now() - lastMainActivityAt) / 1000);
                // Share one coordinator wake. Reports and blockers use the inbox
                // above and never wait for this observation window.
                const turnsById = new Map(existingTurns.map((t) => [t.id, t]));
                const stalled = activeWorkers.flatMap((worker) => {
                  const id = worker.turnId;
                  if (!id) return [];
                  const reminder = turnsById.get(id)?.workerProgress?.lastReminderAt;
                  if (!reminder || reminder === observedReminders.get(id)) return [];
                  observedReminders.set(id, reminder);
                  return [worker.id];
                });
                taskText = [
                  `${BACKGROUND_CONTEXT_PREFIX}Coordinator Watchdog Heartbeat (${idleSec}s since last coordinator activity)`,
                  ...(stalled.length
                    ? [`Workers with a new progress checkpoint: ${stalled.join(', ')}.`]
                    : []),
                  `Active workers (${activeWorkers.length}):`,
                  formatActiveWorkersList(),
                  '',
                  'Review worker progress and fill open slots if needed via `spawn_team`, then end your turn to return to Idle / Watching mode.',
                ].join('\n');
              } else {
                taskText = `${reportsBlock}${[
                  ...(failureGuidance
                    ? [failureGuidance]
                    : ['All team workers have completed their tasks and reported back to you above.']),
                  'Review their evidence, resolve gaps, and verify the remaining work against the user goal.',
                  'If another team wave is needed, use new member IDs. Every worker counts toward the Run member limit.',
                ].join(' ')}`;
              }
            } else if (member.childWait) {
              const pending = latestTeam.members.filter(
                ({ parent, id }) => parent === member.id && !teamChildReport(inbox, id, member.id),
              );
              taskText = `${reportsBlock}Continue your original task (${JSON.stringify(workerTask)}). ${
                pending.length
                  ? `Still working in the background: ${pending.map(({ id }) => id).join(', ')}. Keep progressing or wait for the remaining reports when needed.`
                  : `Integrate the child results and return your verified report to ${member.parent}.`
              }`;
            } else {
              taskText =
                directReports.length > 0
                  ? `${reportsBlock}All of your delegated sub-workers have reported back to you above. Synthesize their evidence for your original assignment ("${workerTask}") and return a concise, verified final report to ${member.parent}.`
                  : workerTask;
            }
            if (rejectedSpawn) {
              taskText = [spawnRejectionInput(rejectedSpawn.text), reportsBlock, workerTask]
                .filter(Boolean)
                .join('\n\n');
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
                  ...(watchdog ? { runtimeReminder: 'coordinator_watchdog' as const } : {}),
                  content: [{ type: 'text', text: taskText }],
                },
              }),
            );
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
          const workerController = member.parent !== null ? new AbortController() : undefined;
          if (workerController) wake.workers.set(member.id, workerController);
          const memberSignal = workerController ? AbortSignal.any([signal, workerController.signal]) : signal;
          const work = runMember(member, route, turn, memberSignal, latestTeam.members)
            .then(
              () => {},
              async (cause: unknown) => {
                if (signal.reason === hostSuspension) return;
                if (!signal.aborted && memberSignal.reason === workerStopReason) return;
                if (
                  !signal.aborted &&
                  member.parent !== null &&
                  cause instanceof RuntimeError &&
                  (cause.code === 'VERSION_CONFLICT' || cause.message.includes('team concurrency exceeded'))
                ) {
                  return;
                }
                if (
                  isolateWorkerFailures &&
                  member.parent !== null &&
                  !memberSignal.aborted &&
                  !(
                    cause instanceof RuntimeError &&
                    [
                      'STORAGE_UNAVAILABLE',
                      'STORAGE_BUSY',
                      'STALE_HOST',
                      'RUN_RESOURCE_UNAVAILABLE',
                    ].includes(cause.code)
                  )
                ) {
                  try {
                    const current = await d.state.turn(turn.id);
                    if (!['queued', 'running', 'paused'].includes(current.status)) return;
                    const attempts = await d.state.modelAttempts(turn.id);
                    const pending = await d.state.pendingTools(turn.id);
                    if (
                      !attempts.some(({ status }) => status === 'requested') &&
                      !pending.some(({ status }) => status !== 'settled')
                    ) {
                      await d.journal.append(`turn:${turn.id}:worker-driver-failed`, [
                        d.journal.event('turn.failed', route, {
                          turnId: turn.id,
                          error: {
                            code: 'WORKER_DRIVER_FAILED',
                            message: 'Worker driver stopped unexpectedly',
                            retryable: false,
                          },
                          usage: (await d.state.run(runId)).chargedUsage,
                        }),
                      ]);
                      return;
                    }
                  } catch (recoveryError) {
                    driverError ??= { cause: recoveryError };
                    return;
                  }
                }
                driverError ??= { cause };
              },
            )
            .finally(() => {
              if (member.id === teamRootId) {
                captureBaseline = true;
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
              (member.status !== 'completed' || spawnRejectionFor(latestAfterLaunch.inbox, member)) &&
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
              watchdogTimer = setTimeout(resolve, Math.min(remainingMs, 2_147_483_647));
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

export function inheritTeamWorkSubpaths(members: TeamConfig['members']): TeamConfig['members'] {
  const byId = new Map(members.map((member) => [member.id, member]));
  return members.map((member) => {
    if (member.workSubpath !== undefined || member.parent === teamRootId) return member;
    const parentSubpath = byId.get(member.parent)?.workSubpath;
    return parentSubpath !== undefined ? { ...member, workSubpath: parentSubpath } : member;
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

async function turnToolEvidence(
  surface: SurfaceReader | undefined,
  agentSessionId: TeamMemberState['agentSessionId'],
  turnId: TurnId,
  runId?: RunId,
) {
  const messages = (await surface?.read(agentSessionId))?.items ?? [];
  const toolNames = new Map(
    messages.flatMap(({ message }) =>
      message.role === 'assistant' &&
      (message.turnId === turnId || (runId !== undefined && message.runId === runId))
        ? message.toolCalls.map(({ id, toolName }) => [id, toolName] as const)
        : [],
    ),
  );
  const recent = messages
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
  const unconfirmed = runId
    ? messages.flatMap(({ message }) => {
        if (message.role !== 'tool' || message.runId !== runId || message.result.effect !== 'unknown')
          return [];
        const { toolCallId, outcome, evidenceRef } = message.result;
        return [
          {
            toolCallId,
            toolName: toolNames.get(toolCallId),
            effect: 'unknown' as const,
            status: outcome.status,
            evidenceRef: evidenceRef ?? `tool-call:${toolCallId}`,
            evidence: JSON.stringify(outcome).slice(0, 500),
          },
        ];
      })
    : [];
  return { recent, unconfirmed };
}

type WorkerToolEvidence = Awaited<ReturnType<typeof turnToolEvidence>>;

function withUnconfirmedTools(text: string, unconfirmed: WorkerToolEvidence['unconfirmed']): string {
  return unconfirmed.length ? `${text}\nUnconfirmed tools:\n${JSON.stringify(unconfirmed)}` : text;
}

function failureReport(
  member: TeamMemberState,
  failure: Extract<AgentResult, { status: 'failed' }>,
  summary: string,
  { recent: tools, unconfirmed }: WorkerToolEvidence,
): string {
  return JSON.stringify({
    status: 'failed',
    memberId: member.id,
    error: { code: failure.error.code, message: failure.error.message.slice(0, 500) },
    summary: summary.slice(0, 800),
    tools,
    ...(unconfirmed.length ? { unconfirmedTools: unconfirmed } : {}),
  });
}

function limitReport(
  member: TeamMemberState,
  interrupted: Extract<AgentResult, { status: 'interrupted' }>,
  summary: string,
  { recent: tools, unconfirmed }: WorkerToolEvidence,
): string {
  const { budget } = interrupted;
  const parts: string[] = [];
  if (budget?.resource === 'tokens' && budget.required !== undefined && budget.required > budget.max) {
    const scope = budget.scope === 'worker' ? 'Worker' : 'Run';
    const required = budget.required - budget.used;
    const available = Math.max(0, budget.max - budget.used);
    parts.push(
      `[Subagent "${member.id}" reached its ${scope} token budget while reserving a model request]`,
      `Model request blocked before dispatch. At least ${required} tokens required, ${available} available (${budget.used}/${budget.max} used, required amount includes pending reservations).`,
    );
  } else {
    const budgetText = budget ? `${budget.resource} (${budget.used}/${budget.max}) limit` : 'execution limit';
    parts.push(`[Subagent "${member.id}" reached its ${budgetText}]`);
    if (!summary.trim())
      parts.push(`Subagent "${member.id}" reached its ${budgetText} before producing a summary.`);
  }
  if (summary.trim()) parts.push(summary.trim());
  if (tools.length) parts.push(`Observed tool evidence:\n${JSON.stringify(tools)}`);
  return withUnconfirmedTools(reportText(parts.join('\n')), unconfirmed);
}

function spawnRejectionFor(inbox: TeamState['inbox'], member: TeamMemberState) {
  if (member.status !== 'completed' || !member.turnId) return undefined;
  const messageId = teamSpawnRejectionMessageId(member.turnId);
  return inbox.find(
    (message) => message.from === teamSpawnRejectionSender && message.messageId === messageId,
  );
}

function hasFinalReport(inbox: TeamState['inbox'], member: Pick<TeamMemberState, 'id' | 'parent'>): boolean {
  return member.parent !== null && teamChildReport(inbox, member.id, member.parent) !== undefined;
}

function childWaitSatisfied(inbox: TeamState['inbox'], member: TeamMemberState): boolean {
  const wait = member.childWait;
  if (!wait) return false;
  const hasReport = (childId: string) => teamChildReport(inbox, childId, member.id) !== undefined;
  return wait.mode === 'any' ? wait.memberIds.some(hasReport) : wait.memberIds.every(hasReport);
}

function reportText(value: string): string {
  const text = value.trim() || 'The member completed without a text summary.';
  if (text.length <= 4_000) return text;
  return `${text.slice(0, 4_000).replace(/[\uD800-\uDBFF]$/u, '')}\n[Report excerpt]`;
}
import { hostSuspension } from './host-suspension.js';
