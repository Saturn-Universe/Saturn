import {
  BACKGROUND_CONTEXT_PREFIX,
  canonicalJson,
  maxRunTeamWorkers,
  maxTeamDepth,
  RuntimeError,
  validateSpawnTeamRunLimits,
  validateTeamConfig,
  validateTeamWorkspaces,
} from '@saturn-universe/core';
import type {
  AgentId,
  AgentSessionId,
  EventIntent,
  ExecutionEnvironmentReader,
  RunConfig,
  RunId,
  RunScope,
  RuntimeJournal,
  RuntimeStateReader,
  TeamConfig,
  TeamMemberConfig,
  TeamState,
} from '@saturn-universe/core';

type Dependencies = {
  id(): string;
  now(): string;
  journal: RuntimeJournal;
  state: RuntimeStateReader;
  environment: ExecutionEnvironmentReader;
  requiresWorkspace?: (modeRef: string) => boolean | undefined;
  freezeWorkerConfig?: (
    runId: RunId,
    parent: RunConfig,
    team: TeamConfig,
    agentSessionId: AgentSessionId,
    member: TeamMemberConfig,
  ) => Promise<RunConfig>;
};

export function fallbackWorkerConfig(parent: RunConfig, member: TeamMemberConfig): RunConfig {
  if (
    (member.providerId !== undefined && member.providerId.trim() !== parent.model.providerId) ||
    (member.modelId !== undefined && member.modelId.trim() !== parent.model.modelId)
  )
    throw new RuntimeError('INVALID_TEAM_CONFIG', `Unknown worker model route for "${member.id}"`);
  const { planner: _planner, teamHint: _hint, workerLimits: _parentLimits, ...fallback } = parent;
  return {
    ...fallback,
    agentDepth: (parent.agentDepth ?? 0) + 1,
    ...(member.limits ? { workerLimits: member.limits } : {}),
  };
}

// Leave room for the commit envelope, stream guards and journal causation IDs.
const admissionBatchBytes = 4 * 1024 * 1024;
const admissionBatchEvents = 192;

export function spawnRejectionInput(message: string): string {
  return `${BACKGROUND_CONTEXT_PREFIX}The previous spawn_team request was rejected. ${message} Revise the request or continue without those workers.`;
}

export type AdmitTeam = (
  scope: RunScope,
  key: string,
  parent: RunConfig,
  plannerAgentSessionId: AgentSessionId,
  reason: string,
  team: TeamConfig,
) => ReturnType<typeof spawnTeam>;

export async function spawnTeam(
  d: Dependencies,
  scope: RunScope,
  key: string,
  parent: RunConfig,
  plannerAgentSessionId: AgentSessionId,
  reason: string,
  team: TeamConfig,
): Promise<{ status: 'admitted' | 'replayed' } | { status: 'rejected'; message: string }> {
  const payload = { plannerAgentSessionId, reason, team, decision: 'team', staged: true } as const;
  const previous = await d.journal.receipt(key, payload);
  if (previous) {
    await resumeTeamAdmission(d, scope, await d.state.team?.(scope.runId));
    return { status: 'replayed' };
  }
  try {
    validateTeamConfig(
      team,
      team.rootId === undefined
        ? { maxDepth: parent.teamMaxDepth ?? maxTeamDepth }
        : {
            rootId: team.rootId,
            maxDepth: Math.max(1, (parent.teamMaxDepth ?? 1) - (parent.agentDepth ?? 1)),
          },
    );
    if (d.requiresWorkspace)
      validateTeamWorkspaces(
        team,
        parent.modeRef,
        d.requiresWorkspace,
        parent.team?.members.find((m) => m.id === team.rootId)?.workSubpath,
      );
    const rootConfig = team.rootId === undefined ? parent : (await d.environment.load(scope.runId)).config;
    const state = await d.state.team?.(scope.runId);
    validateSpawnTeamRunLimits(
      team,
      new Set(state?.tasks.map(({ memberId }) => memberId)),
      maxRunTeamWorkers(rootConfig),
    );
    const plan = d.journal.event('run.team.planned', scope, payload);
    await appendWorkers(d, scope, team, parent, plan.id, new Map(), { key, plan, payload });
    return { status: 'admitted' };
  } catch (error) {
    if (!(error instanceof RuntimeError) || error.code !== 'INVALID_TEAM_CONFIG') throw error;
    // An identical request may have committed while the latest roster was being checked.
    if (await d.journal.receipt(key, payload)) {
      await resumeTeamAdmission(d, scope, await d.state.team?.(scope.runId));
      return { status: 'replayed' };
    }
    return { status: 'rejected', message: error.message };
  }
}

export async function resumeTeamAdmission(
  d: Dependencies,
  scope: RunScope,
  state: TeamState | null | undefined,
): Promise<void> {
  if (!state?.pendingAdmission || !state.plan) return;
  const { planId, team } = state.pendingAdmission;
  const { config } = await d.environment.load(scope.runId, state.plan.plannerAgentSessionId);
  const members = new Map(state.members.map(({ id, agentSessionId }) => [id, agentSessionId]));
  await appendWorkers(d, scope, team, config, planId, members);
}

function splitWorkerConfig(config: RunConfig) {
  const { team: _team, toolSnapshot, pluginBindings, contextExtensions, ...base } = config;
  return { base, shared: { toolSnapshot, pluginBindings, contextExtensions } };
}

async function appendWorkers(
  d: Dependencies,
  scope: RunScope,
  team: TeamConfig,
  parent: RunConfig,
  planId: string,
  attached: ReadonlyMap<string, AgentSessionId>,
  first?: { key: string; plan: EventIntent; payload: unknown },
): Promise<void> {
  const { runId, workspaceId, sessionId } = scope;
  const sources = new Map<string, AgentSessionId>();
  for (const { id } of team.members) {
    const source = attached.get(id);
    if (!source) continue;
    const { config } = await d.environment.load(runId, source);
    sources.set(canonicalJson(splitWorkerConfig(config).shared), source);
  }
  let events: EventIntent[] = first ? [first.plan] : [];
  let bytes = first ? Buffer.byteLength(JSON.stringify(first.plan)) : 0;
  let memberIds: string[] = [];
  const batches: { events: EventIntent[]; memberIds: string[] }[] = [];
  const sealBatch = () => {
    batches.push({ events, memberIds });
    events = [];
    bytes = 0;
    memberIds = [];
  };

  const createdAt = d.now();
  for (const member of team.members) {
    if (attached.has(member.id)) continue;
    const agentId = d.id() as AgentId;
    const agentSessionId = d.id() as AgentSessionId;
    const frozen = d.freezeWorkerConfig
      ? await d.freezeWorkerConfig(runId, parent, team, agentSessionId, member)
      : fallbackWorkerConfig(parent, member);
    const { base, shared } = splitWorkerConfig(frozen);
    const sharedKey = canonicalJson(shared);
    const sharedWorkerConfigFrom = sharedKey === '{}' ? undefined : sources.get(sharedKey);
    if (sharedKey !== '{}' && !sharedWorkerConfigFrom) sources.set(sharedKey, agentSessionId);
    const workerEvents = [
      d.journal.event(
        'agent.created',
        { kind: 'workspace', workspaceId },
        {
          agent: {
            id: agentId,
            workspaceId,
            role: 'worker',
            defaultScope: 'run',
            modeRef: base.modeRef,
            createdAt,
          },
        },
      ),
      d.journal.event(
        'agent_session.created',
        { kind: 'agent_session', workspaceId, sessionId, runId, agentId, agentSessionId },
        {
          agentSession: {
            id: agentSessionId,
            workspaceId,
            agentId,
            owner: { scope: 'run', sessionId, runId },
            status: 'open',
            createdAt,
          },
        },
      ),
      d.journal.event('run.agent.attached', scope, {
        membership: {
          runId,
          agentId,
          agentSessionId,
          role: 'worker',
          teamMemberId: member.id,
          config: sharedWorkerConfigFrom ? base : { ...base, ...shared },
        },
        ...(sharedWorkerConfigFrom ? { sharedWorkerConfigFrom } : {}),
      }),
    ];
    const workerBytes = Buffer.byteLength(JSON.stringify(workerEvents));
    if (
      events.length &&
      (bytes + workerBytes > admissionBatchBytes ||
        events.length + workerEvents.length > admissionBatchEvents)
    )
      sealBatch();
    events.push(...workerEvents);
    memberIds.push(member.id);
    bytes += workerBytes;
  }
  if (events.length) sealBatch();

  // Validate and freeze the entire request before a failed member can leave a staged plan incomplete.
  for (const batch of batches) {
    if (first) {
      const receipt = await d.journal.append(first.key, batch.events, undefined, first.payload);
      if (!receipt.events.some(({ id }) => id === planId)) {
        // Another driver committed the plan first. Only its persisted attachments are authoritative.
        await resumeTeamAdmission(d, scope, await d.state.team?.(runId));
        return;
      }
      first = undefined;
    } else {
      await d.journal.append(`team:${runId}:admit:${planId}:${batch.memberIds[0]}`, batch.events, undefined, {
        planId,
        memberIds: batch.memberIds,
      });
    }
  }
}
