import { RuntimeError } from '@saturn-universe/core';
import type { AgentSessionId, HostProtocolRequest, SessionId } from '@saturn-universe/core';
import type { SqliteStore } from '@saturn-universe/storage';

function forbidden(): never {
  throw new RuntimeError('REMOTE_FORBIDDEN', 'Member scope does not allow this target');
}

async function agentOwner(store: SqliteStore, id: AgentSessionId) {
  const owner = await store.agentSessionOwner(id);
  return owner?.scope === 'project' ? undefined : owner;
}

export async function authorizeMemberScope(store: SqliteStore, request: HostProtocolRequest) {
  const { actor, memberScope, command } = request;
  if (command.type === 'operator.respond' && actor && actor.role !== 'lead') forbidden();
  if (
    command.type === 'board.action' &&
    (!actor || actor.role === 'observer' || (command.action.kind !== 'planner_hint' && actor.role !== 'lead'))
  )
    forbidden();
  if (!actor || !memberScope) return;
  const { sessionIds, agentTargets } = memberScope;
  if (sessionIds) {
    let sessionId: SessionId | undefined;
    if (command.type === 'session.create') forbidden();
    if (command.type === 'tool.approval.resolve') {
      const call = await store.toolReader.read(command.decision.toolCallId).catch((error: unknown) => {
        if (error instanceof RuntimeError && error.code === 'NOT_FOUND') return undefined;
        throw error;
      });
      if (call) sessionId = await store.runSessionId(call.runId);
    } else if (command.type === 'run.submit') {
      sessionId = command.input.sessionId;
    } else if ('runId' in command) {
      sessionId = await store.runSessionId(command.runId);
    } else if ('sessionId' in command) {
      sessionId = command.sessionId;
      if (command.type === 'session.query') {
        const owner = await store.agentSessionOwner(sessionId as string as AgentSessionId);
        if (owner) sessionId = owner.scope === 'project' ? undefined : owner.sessionId;
      }
    } else if (command.type === 'surface.query') {
      sessionId = (await agentOwner(store, command.agentSessionId))?.sessionId;
    } else {
      return;
    }
    if (!sessionId || !sessionIds.includes(sessionId)) forbidden();
  }
  if (actor.role !== 'collaborator' || !agentTargets) return;
  if (command.type === 'board.action' && command.action.kind === 'planner_hint') {
    const { route } = await store.environmentReader.load(command.runId);
    if (
      command.action.agentSessionId !== route.agentSessionId &&
      !agentTargets.includes(command.action.agentSessionId)
    )
      forbidden();
  }
  if (command.type === 'agent.message' || command.type === 'agent.followup' || command.type === 'run.steer') {
    if (command.type === 'run.steer' && command.agentSessionId && command.memberId) forbidden();
    const memberId = command.type === 'run.steer' ? command.memberId : undefined;
    if (command.type === 'run.steer' && !command.agentSessionId && (!memberId || memberId === 'main')) return;
    const run = await store.environmentReader.load(command.runId);
    if (command.type === 'run.steer' && command.agentSessionId === run.route.agentSessionId) return;
    const team = await store.stateReader.team?.(command.runId);
    const member = team?.members.find((entry) =>
      memberId === undefined ? entry.agentSessionId === command.agentSessionId : entry.id === memberId,
    );
    if (!member || (!agentTargets.includes(member.id) && !agentTargets.includes(member.agentSessionId)))
      forbidden();
  }
  if (command.type === 'session.btw' && command.agentSessionId) {
    const owner = await agentOwner(store, command.agentSessionId);
    if (owner?.sessionId !== command.sessionId) forbidden();
    if (owner.scope === 'session') return;
    const team = await store.stateReader.team?.(owner.runId);
    const member = team?.members.find((entry) => entry.agentSessionId === command.agentSessionId);
    if (
      !member ||
      (member.id !== 'main' &&
        !agentTargets.includes(member.id) &&
        !agentTargets.includes(member.agentSessionId))
    )
      forbidden();
  }
}
