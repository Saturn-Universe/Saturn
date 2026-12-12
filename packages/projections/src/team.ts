import {
  canonicalJson,
  isAsyncCoordinatorConfig,
  isTeamNotifyMessageId,
  isWorkerLocalFailure,
  maxRunTeamWorkers,
  resolveEffectiveTeamConcurrency,
  RuntimeError,
  teamChildReport,
  teamConcurrency,
  teamRootId,
  teamSpawnRejectionMessageId,
  teamSpawnRejectionSender,
  validateSpawnTeamRunLimits,
  validateTeamConfig,
} from '@saturn-universe/core';
import type {
  RunAgent,
  RunState,
  RuntimeEvent,
  TeamMemberState,
  TeamPlanState,
  TeamState,
  Turn,
} from '@saturn-universe/core';
import type { ProjectionState } from './state.js';

type MessageEvent = RuntimeEvent<'run.team.message.sent' | 'run.team.message.read'>;
type TurnEvent = RuntimeEvent<
  | 'turn.queued'
  | 'turn.started'
  | 'turn.paused'
  | 'turn.resumed'
  | 'turn.completed'
  | 'turn.failed'
  | 'turn.interrupted'
>;

export function planTeam(
  s: ProjectionState,
  e: RuntimeEvent<'run.team.planned'>,
  run: RunState | undefined,
): void {
  const runId = e.scope.runId;
  const current = s.teams[runId];
  if (run?.status !== 'running' || current?.pendingAdmission || !e.payload.reason.trim())
    invalid('invalid team plan');
  const plannerMembership = s.memberships[`${runId}:${e.payload.plannerAgentSessionId}`];
  const mainAgentSessionId = s.indexes.mainMembershipByRun[runId];
  const mainMembership = mainAgentSessionId ? s.memberships[`${runId}:${mainAgentSessionId}`] : undefined;
  if (!mainMembership) invalid('missing main membership');
  const isLegacyPlanner =
    plannerMembership?.role === 'worker' && plannerMembership.teamMemberId === undefined;
  const isMainPlanner =
    plannerMembership?.role === 'main' && e.payload.plannerAgentSessionId === mainMembership.agentSessionId;
  const isWorkerSubSpawner =
    Boolean(current) &&
    plannerMembership?.role === 'worker' &&
    plannerMembership.teamMemberId !== undefined &&
    e.payload.decision === 'team' &&
    (plannerMembership.config.agentDepth ?? 1) < (plannerMembership.config.teamMaxDepth ?? 1);
  if (!plannerMembership || (!isLegacyPlanner && !isMainPlanner && !isWorkerSubSpawner))
    invalid('invalid planner membership');
  const spawnerMember = isWorkerSubSpawner
    ? current!.members.find((m) => m.agentSessionId === e.payload.plannerAgentSessionId)
    : undefined;
  const liveSubspawn =
    plannerMembership.config.teamAsyncWorkers === true && spawnerMember?.status === 'running';
  if (
    isWorkerSubSpawner &&
    (!spawnerMember || spawnerMember.stopRequest || (!liveSubspawn && spawnerMember.status !== 'completed'))
  )
    invalid('spawner worker is not eligible to dispatch');
  const asyncCoordinator = isAsyncCoordinatorConfig(mainMembership.config);
  if (
    current &&
    !isWorkerSubSpawner &&
    (!isMainPlanner ||
      e.payload.decision !== 'team' ||
      current.members[0]?.status !== 'completed' ||
      (!asyncCoordinator &&
        current.members
          .slice(1)
          .some(({ agentSessionId }) => s.agentSessions[agentSessionId]?.status !== 'archived')))
  )
    invalid('previous team wave is still active');
  const mainTurnId = isLegacyPlanner
    ? (s.indexes.turnIdsByAgentSession[mainMembership.agentSessionId] ?? []).find(
        (turnId) => s.turns[turnId]?.runId === runId,
      )
    : undefined;
  const mainTurn = mainTurnId ? s.turns[mainTurnId] : undefined;
  const summary = e.payload.summary?.trim();
  const evidence = normalizePlanList(e.payload.evidence);
  const executionSteps = normalizePlanList(e.payload.executionSteps);
  const verificationCriteria = normalizePlanList(e.payload.verificationCriteria);
  if (e.payload.fallback && e.payload.decision !== 'single') invalid('fallback plan must be single');
  const plan: TeamPlanState = {
    plannerAgentSessionId: e.payload.plannerAgentSessionId,
    decision: e.payload.decision,
    reason: e.payload.reason,
    ...(summary ? { summary } : {}),
    ...(e.payload.fallback !== undefined ? { fallback: e.payload.fallback } : {}),
    ...(evidence.length ? { evidence } : {}),
    ...(executionSteps.length ? { executionSteps } : {}),
    ...(verificationCriteria.length ? { verificationCriteria } : {}),
    plannedAt: e.occurredAt,
  };
  const mainMember: TeamMemberState = {
    id: teamRootId,
    parent: null,
    agentSessionId: mainMembership.agentSessionId,
    ...(mainTurn ? { turnId: mainTurn.id, status: mainTurn.status } : { status: 'waiting' }),
  };
  if (e.payload.decision === 'team') {
    const team = e.payload.team;
    if (!team || team.members.length < 1) invalid('team decision requires at least one worker');
    const pending = e.payload.staged ? { pendingAdmission: { planId: e.id, team } } : {};
    if (isWorkerSubSpawner && spawnerMember) {
      const depth = plannerMembership.config.agentDepth ?? 1;
      const maxDepth = plannerMembership.config.teamMaxDepth ?? 1;
      validateTeamConfig(team, {
        rootId: spawnerMember.id,
        maxDepth: Math.max(1, maxDepth - depth),
      });
    } else {
      validateTeamConfig(team);
    }
    const historicalTasks = current?.tasks ?? [];
    validateSpawnTeamRunLimits(
      team,
      new Set(historicalTasks.map(({ memberId }) => memberId)),
      maxRunTeamWorkers(mainMembership.config),
    );
    if (isWorkerSubSpawner && spawnerMember) {
      s.teams[runId] = {
        runId,
        concurrency: current!.concurrency,
        members: current!.members.map((m) =>
          !liveSubspawn && m.id === spawnerMember.id
            ? { id: m.id, parent: m.parent, agentSessionId: m.agentSessionId, status: 'waiting' as const }
            : m,
        ),
        tasks: [
          ...historicalTasks.map((t) =>
            !liveSubspawn && t.memberId === spawnerMember.id
              ? { memberId: t.memberId, task: t.task, status: 'waiting' as const }
              : t,
          ),
          ...team.members.map(({ id, task }) => ({ memberId: id, task, status: 'waiting' as const })),
        ],
        inbox: current!.inbox,
        plan,
        ...pending,
      };
      return;
    }
    const incomingConcurrency = resolveEffectiveTeamConcurrency(team.concurrency, mainMembership.config);
    const mergedConcurrency =
      asyncCoordinator && current ? Math.max(current.concurrency, incomingConcurrency) : incomingConcurrency;
    const cappedConcurrency = resolveEffectiveTeamConcurrency(mergedConcurrency, mainMembership.config);
    s.teams[runId] = {
      runId,
      concurrency: cappedConcurrency,
      members: [mainMember, ...(current?.members.slice(1) ?? [])],
      tasks: [
        ...historicalTasks,
        ...team.members.map(({ id, task }) => ({ memberId: id, task, status: 'waiting' as const })),
      ],
      inbox: current?.inbox ?? [],
      plan,
      ...pending,
    };
    return;
  }
  if (e.payload.team !== undefined || e.payload.staged) invalid('single decision must not include team');
  s.teams[runId] = {
    runId,
    concurrency: 1,
    members: [mainMember],
    tasks: [],
    inbox: [],
    plan,
  };
}

export function attachTeamMember(
  s: ProjectionState,
  { membership: m, sharedWorkerConfigFrom }: RuntimeEvent<'run.agent.attached'>['payload'],
): RunAgent | undefined {
  const current = s.teams[m.runId];
  const pending = current?.pendingAdmission;
  if (current && pending && m.teamMemberId !== undefined) {
    const worker = pending.team.members.find(({ id }) => id === m.teamMemberId);
    if (
      !worker ||
      m.role !== 'worker' ||
      m.searchBranchId !== undefined ||
      m.config.team ||
      current.members.some(({ id }) => id === worker.id) ||
      s.agentSessions[m.agentSessionId]!.owner.scope !== 'run'
    )
      invalid('invalid staged team worker membership');
    const config = m.config;
    let shared = {};
    if (sharedWorkerConfigFrom !== undefined) {
      const source = s.memberships[`${m.runId}:${sharedWorkerConfigFrom}`];
      if (
        !source ||
        !pending.team.members.some(({ id }) => id === source.teamMemberId) ||
        config.toolSnapshot ||
        config.pluginBindings ||
        config.contextExtensions
      )
        invalid('invalid staged worker configuration reference');
      const { toolSnapshot, pluginBindings, contextExtensions } = source.config;
      shared = {
        ...(toolSnapshot ? { toolSnapshot } : {}),
        ...(pluginBindings ? { pluginBindings } : {}),
        ...(contextExtensions ? { contextExtensions } : {}),
      };
    }
    const { pendingAdmission: _, ...admitted } = current;
    const members: TeamMemberState[] = [
      ...current.members,
      { id: worker.id, parent: worker.parent, agentSessionId: m.agentSessionId, status: 'waiting' },
    ];
    s.teams[m.runId] =
      members.length === current.tasks.length + 1 ? { ...admitted, members } : { ...current, members };
    return {
      ...m,
      config: {
        ...config,
        ...shared,
        team: { members: [worker], ...(worker.parent !== teamRootId ? { rootId: worker.parent } : {}) },
      },
    };
  }
  if (sharedWorkerConfigFrom !== undefined) invalid('worker configuration reference requires a staged team');
  if (m.searchBranchId !== undefined) return;
  const config = m.config.team;
  if (m.role === 'main' && config) {
    validateTeamConfig(config);
    if (m.teamMemberId !== teamRootId || current) invalid('invalid team root');
    s.teams[m.runId] = {
      runId: m.runId,
      concurrency:
        m.config.teamDefaultConcurrency === undefined
          ? teamConcurrency(config)
          : resolveEffectiveTeamConcurrency(config.concurrency, m.config),
      members: [{ id: teamRootId, parent: null, agentSessionId: m.agentSessionId, status: 'waiting' }],
      tasks: config.members.map(({ id, task }) => ({ memberId: id, task, status: 'waiting' })),
      inbox: [],
    };
    return;
  }
  if (!current) {
    if (config || m.teamMemberId !== undefined) invalid('team member requires a team root');
    return;
  }
  if (
    !['created', 'running'].includes(s.runStates[m.runId]?.status ?? '') ||
    m.role !== 'worker' ||
    m.teamMemberId === undefined
  )
    invalid('invalid team worker membership');
  if (current.plan) {
    if (current.plan.decision !== 'team' || !config) invalid('invalid team worker membership');
    if (config.rootId) {
      const rootMember = current.members.find(({ id }) => id === config.rootId);
      if (!rootMember || rootMember.agentSessionId !== current.plan.plannerAgentSessionId) {
        invalid('invalid team worker membership');
      }
      validateTeamConfig(config, {
        rootId: config.rootId,
        maxDepth: Math.max(1, (m.config.teamMaxDepth ?? 2) - (m.config.agentDepth ?? 2) + 1),
      });
      const worker = config.members.find(({ id }) => id === m.teamMemberId);
      if (
        !worker ||
        worker.parent !== config.rootId ||
        !current.tasks.some((t) => t.memberId === worker.id && t.status === 'waiting') ||
        current.members.some(({ id }) => id === worker.id) ||
        s.agentSessions[m.agentSessionId]!.owner.scope !== 'run'
      ) {
        invalid('invalid team worker membership');
      }
      s.teams[m.runId] = {
        ...current,
        members: [
          ...current.members,
          { id: worker.id, parent: worker.parent, agentSessionId: m.agentSessionId, status: 'waiting' },
        ],
      };
      return;
    }
    validateTeamConfig(config);
    const worker = config.members.find(({ id }) => id === m.teamMemberId);
    const rootConfig = s.memberships[`${m.runId}:${current.members[0]!.agentSessionId}`]!.config;
    const asyncCoordinator = isAsyncCoordinatorConfig(rootConfig);
    const expectedTasks = config.members.map(({ id, task }) => ({ memberId: id, task }));
    const currentTasks = current.tasks
      .filter(({ status }) => status === 'waiting')
      .map(({ memberId, task }) => ({ memberId, task }));
    const tasksMatch = asyncCoordinator
      ? expectedTasks.every((expected) =>
          currentTasks.some((cur) => cur.memberId === expected.memberId && cur.task === expected.task),
        )
      : canonicalJson(expectedTasks) === canonicalJson(currentTasks);
    const concurrency = resolveEffectiveTeamConcurrency(config.concurrency, rootConfig);
    // Legacy attachments with an explicit request must also fit the projected limit before capping.
    const legacyRequestExceedsLimit =
      rootConfig.teamDefaultConcurrency === undefined &&
      config.concurrency !== undefined &&
      config.concurrency > current.concurrency;
    const concurrencyValid =
      !legacyRequestExceedsLimit &&
      (asyncCoordinator ? concurrency <= current.concurrency : concurrency === current.concurrency);
    if (
      !worker ||
      !concurrencyValid ||
      !tasksMatch ||
      current.members.some(({ id }) => id === worker.id) ||
      s.agentSessions[m.agentSessionId]!.owner.scope !== 'run'
    )
      invalid('invalid team worker membership');
    s.teams[m.runId] = {
      ...current,
      members: [
        ...current.members,
        { id: worker.id, parent: worker.parent, agentSessionId: m.agentSessionId, status: 'waiting' },
      ],
    };
    return;
  }
  const root = current.members[0]!;
  const rootConfig = s.memberships[`${m.runId}:${root.agentSessionId}`]!.config;
  const worker = rootConfig.team?.members.find(({ id }) => id === m.teamMemberId);
  if (
    !worker ||
    s.runStates[m.runId]?.status !== 'created' ||
    current.members.some(({ id }) => id === worker.id) ||
    s.agentSessions[m.agentSessionId]!.owner.scope !== 'run' ||
    (config && canonicalJson(rootConfig.team) !== canonicalJson(config))
  )
    invalid('invalid team worker membership');
  s.teams[m.runId] = {
    ...current,
    members: [
      ...current.members,
      { id: worker.id, parent: worker.parent, agentSessionId: m.agentSessionId, status: 'waiting' },
    ],
  };
}

export function projectTeamTurn(s: ProjectionState, turn: Turn, e: TurnEvent): void {
  const team = s.teams[turn.runId];
  if (!team) return;
  const membership = s.memberships[`${turn.runId}:${turn.agentSessionId}`];
  if (
    team.plan?.plannerAgentSessionId === turn.agentSessionId &&
    membership?.role === 'worker' &&
    membership.teamMemberId === undefined
  )
    return;
  if (s.memberships[`${turn.runId}:${turn.agentSessionId}`]?.searchBranchId !== undefined) return;
  const member = team.members.find(({ agentSessionId }) => agentSessionId === turn.agentSessionId);
  if (!member) invalid('turn requires team membership');
  const previousTurnId = member.turnId;
  const asyncWorker = member.parent !== null && membership?.config.teamAsyncWorkers === true;
  const resumingChildWait =
    e.type === 'turn.queued' && member.parent !== null && member.childWait !== undefined;
  if (resumingChildWait && member.childWait) {
    const { mode, memberIds } = member.childWait;
    const delivered = (id: string) => teamChildReport(team.inbox, id, member.id)?.readAt !== undefined;
    if (
      e.metadata.actor.kind !== 'runtime' ||
      !(mode === 'any' ? memberIds.some(delivered) : memberIds.every(delivered))
    )
      invalid('team member is waiting for child reports');
  }
  const retryRejectedSpawn =
    e.type === 'turn.queued' &&
    e.metadata.actor.kind === 'runtime' &&
    member.status === 'completed' &&
    previousTurnId !== undefined &&
    team.inbox.some(
      ({ from, to, messageId }) =>
        from === teamSpawnRejectionSender &&
        to === member.id &&
        messageId === teamSpawnRejectionMessageId(previousTurnId),
    );
  if (
    e.type === 'turn.queued'
      ? member.turnId !== undefined &&
        !(member.id === teamRootId && member.status === 'completed') &&
        !resumingChildWait &&
        !retryRejectedSpawn
      : member.turnId !== turn.id
  )
    invalid('team member already owns a different turn');

  const mainAgentSessionId = s.indexes.mainMembershipByRun[turn.runId];
  const mainConfig = mainAgentSessionId
    ? s.memberships[`${turn.runId}:${mainAgentSessionId}`]?.config
    : undefined;
  const asyncCoordinator = mainConfig ? isAsyncCoordinatorConfig(mainConfig) : false;

  // Older event logs may contain starts above the recorded team concurrency.
  const effectiveConcurrency =
    asyncCoordinator && mainConfig?.teamDefaultConcurrency === undefined
      ? (mainConfig?.teamMaxConcurrency ?? team.concurrency)
      : resolveEffectiveTeamConcurrency(team.concurrency, mainConfig);
  if (e.type === 'turn.started' || e.type === 'turn.resumed') {
    if (asyncCoordinator) {
      if (
        member.id !== teamRootId &&
        team.members.filter(({ id, status }) => id !== teamRootId && status === 'running').length >=
          effectiveConcurrency
      )
        invalid('team concurrency exceeded');
    } else if (team.members.filter(({ status }) => status === 'running').length >= effectiveConcurrency) {
      invalid('team concurrency exceeded');
    }
  }
  const hasDirectInput = s.runStates[turn.runId]?.deliveries?.some(
    (item) => item.agentSessionId === turn.agentSessionId && item.status === 'accepted',
  );
  if (
    e.type === 'turn.started' &&
    !hasDirectInput &&
    !asyncWorker &&
    !(member.id === teamRootId && asyncCoordinator)
  ) {
    for (const child of team.members.filter(({ parent }) => parent === member.id)) {
      const childFinished =
        child.status === 'completed' || child.status === 'stopped' || isDegradedWorkerTurn(s, child.turnId);
      if (
        !childFinished ||
        !team.inbox.some(
          ({ messageId, from, to, readAt }) =>
            from === child.id &&
            to === member.id &&
            readAt !== undefined &&
            !isTeamNotifyMessageId(messageId),
        )
      )
        invalid('team member is waiting for child reports');
    }
  }
  const stoppedByMain = e.type === 'turn.interrupted' && e.payload.stoppedByMain;
  if (stoppedByMain && (!member.stopRequest || e.payload.reason !== 'cancelled'))
    invalid('member stop requires a coordinator request');
  const childWait = e.type === 'turn.completed' ? e.payload.childWait : undefined;
  if (childWait) {
    const direct = new Set(team.members.filter(({ parent }) => parent === member.id).map(({ id }) => id));
    if (
      !member.parent ||
      (!asyncWorker &&
        (e.metadata.actor.kind !== 'runtime' ||
          childWait.mode !== 'all' ||
          childWait.memberIds.some((id) => teamChildReport(team.inbox, id, member.id)?.readAt) ||
          [...direct].some(
            (id) => !teamChildReport(team.inbox, id, member.id)?.readAt && !childWait.memberIds.includes(id),
          ))) ||
      !childWait.memberIds.length ||
      new Set(childWait.memberIds).size !== childWait.memberIds.length ||
      childWait.memberIds.some((id) => !direct.has(id))
    )
      invalid('invalid Worker child wait');
  }
  const status =
    stoppedByMain && s.runStates[turn.runId]?.status !== 'cancelling'
      ? 'stopped'
      : childWait
        ? 'waiting'
        : turn.status;
  const progress = { turnId: turn.id, status } as const;
  const { childWait: _priorWait, ...previousMember } = member;
  s.teams[turn.runId] = {
    ...team,
    members: team.members.map((item) =>
      item === member ? { ...previousMember, ...progress, ...(childWait ? { childWait } : {}) } : item,
    ),
    tasks: team.tasks.map((task) =>
      task.memberId === member.id
        ? {
            ...task,
            ...progress,
            ...(e.type === 'turn.completed' && !childWait
              ? { resultMessageId: e.payload.finalMessageId }
              : {}),
          }
        : task,
    ),
  };
}

export function projectTeamStopRequest(
  s: ProjectionState,
  e: RuntimeEvent<'run.team.member.stop_requested'>,
  run: RunState | undefined,
): void {
  const { runId } = e.scope;
  const team = s.teams[runId];
  const { memberId, turnId, requesterAgentSessionId, requestedBy, reason } = e.payload;
  const main = team?.members.find(({ id }) => id === teamRootId);
  const config = main && s.memberships[`${runId}:${main.agentSessionId}`]?.config;
  const worker = team?.members.find(({ id }) => id === memberId);
  const actor = e.metadata.actor;
  const lead = 'memberId' in actor && actor.role === 'lead';
  const asyncWorker = config?.teamAsyncWorkers === true;
  const queuedOrWaiting = asyncWorker && (worker?.status === 'queued' || worker?.status === 'waiting');
  if (
    !team ||
    (run?.status !== 'running' && !(lead && run?.status === 'paused')) ||
    main?.agentSessionId !== requesterAgentSessionId ||
    (!lead && (main.status !== 'running' || !config || !isAsyncCoordinatorConfig(config))) ||
    !worker?.parent ||
    (!queuedOrWaiting && !['running', 'paused'].includes(worker.status)) ||
    worker.turnId !== turnId ||
    worker.stopRequest ||
    !reason.trim() ||
    reason.length > 4000
  )
    invalid('member stop requires a running or paused worker and the main coordinator');
  const stopRequest = {
    requestedBy,
    reason,
    ...(lead && {
      requestedByActor: { kind: actor.kind, memberId: actor.memberId, name: actor.name, role: actor.role },
    }),
  };
  const stopped = worker.status === 'waiting';
  const { childWait: _priorWait, ...member } = worker;
  s.teams[runId] = {
    ...team,
    members: team.members.map((item) =>
      item === worker ? { ...member, stopRequest, ...(stopped ? { status: 'stopped' } : {}) } : item,
    ),
    tasks: stopped
      ? team.tasks.map((task) => (task.memberId === worker.id ? { ...task, status: 'stopped' } : task))
      : team.tasks,
  };
}

export function projectTeamMessage(s: ProjectionState, e: MessageEvent, run: RunState | undefined): void {
  const team = s.teams[e.scope.runId];
  if (!team || run?.status !== 'running') invalid('team messages require a running team');
  const p = e.payload;
  const existing = team.inbox.find(({ messageId }) => messageId === p.messageId);
  if (e.type === 'run.team.message.sent') {
    const { messageId, from, to, text } = e.payload;
    const recipient = team.members.find(({ id }) => id === to);
    const validSender =
      from === teamSpawnRejectionSender
        ? e.metadata.actor.kind === 'runtime' &&
          recipient?.status === 'completed' &&
          recipient.turnId !== undefined &&
          messageId === teamSpawnRejectionMessageId(recipient.turnId)
        : team.members.some(({ id }) => id === from);
    if (existing || !messageId.trim() || !text.trim() || from === to || !validSender || !recipient)
      invalid('invalid team message');
    s.teams[team.runId] = { ...team, inbox: [...team.inbox, { ...e.payload, sentAt: e.occurredAt }] };
    return;
  }
  if (!existing || existing.to !== e.payload.memberId || existing.readAt !== undefined)
    invalid('team message requires an unread recipient');
  s.teams[team.runId] = {
    ...team,
    inbox: team.inbox.map((item) => (item === existing ? { ...item, readAt: e.occurredAt } : item)),
  };
}

export function finishTeam(team: TeamState): TeamState {
  const { pendingAdmission: _, ...finished } = team;
  return {
    ...finished,
    members: team.members.map((member) =>
      member.status === 'waiting' ? { ...member, status: 'interrupted' } : member,
    ),
    tasks: team.tasks.map((task) => (task.status === 'waiting' ? { ...task, status: 'interrupted' } : task)),
  };
}

export function isDegradedWorkerTurn(s: ProjectionState, turnId: string | undefined): boolean {
  if (!turnId) return false;
  const turn = s.turns[turnId];
  if (!turn) return false;
  const mainAgentSessionId = s.indexes.mainMembershipByRun[turn.runId];
  const mainConfig = s.memberships[`${turn.runId}:${mainAgentSessionId}`]?.config;
  if (mainConfig?.retry.toolOutcomePolicy !== undefined) {
    const runDeadlineAt = s.runStates[turn.runId]?.deadlineAt;
    if (turn.status === 'failed') {
      const { error } = s.terminal[turnId] as RuntimeEvent<'turn.failed'>['payload'];
      return isWorkerLocalFailure({ status: 'failed', error }, turn.deadlineAt, runDeadlineAt);
    }
    if (turn.status === 'interrupted') {
      const { reason, budget } = s.terminal[turnId] as RuntimeEvent<'turn.interrupted'>['payload'];
      return isWorkerLocalFailure(
        { status: 'interrupted', reason, ...(budget ? { budget } : {}) },
        turn.deadlineAt,
        runDeadlineAt,
      );
    }
    return false;
  }
  if (turn.status === 'failed') {
    const { error } = s.terminal[turnId] as RuntimeEvent<'turn.failed'>['payload'];
    return (
      !error.budget &&
      !['LIMIT', 'RUN_BUDGET_EXCEEDED'].includes(error.code) &&
      !(s.indexes.pendingCallIdsByTurn[turnId] ?? []).some((id) => s.calls[id]?.status === 'outcome_unknown')
    );
  }
  const terminal = s.terminal[turnId] as
    | { readonly reason?: string; readonly unresolvedCallIds?: readonly string[] }
    | undefined;
  return (
    (terminal?.reason === 'timeout' || terminal?.reason === 'limit') &&
    (terminal.unresolvedCallIds?.length ?? 0) === 0
  );
}

function normalizePlanList(values: readonly string[] | undefined): readonly string[] {
  return (values ?? []).map((item) => item.trim()).filter(Boolean);
}

function invalid(message: string): never {
  throw new RuntimeError('INVALID_TRANSITION', message);
}
