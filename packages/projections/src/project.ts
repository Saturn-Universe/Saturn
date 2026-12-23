import {
  acceptsModelResponse,
  agentExecutionRole,
  BudgetError,
  canRunAlongsideBlockedTool,
  canonicalJson,
  emptyWorkerBudget,
  contextExtensionRefPattern,
  earlierDeadline,
  isLimited,
  isTeamNotifyMessageId,
  recordWorkerProgress,
  isTerminalRunEventType,
  isTerminalRunStatus,
  matchesOperatorResponse,
  modelTokenBudget,
  ownerAllowsRoute,
  resolveSubagentWallTimeMs,
  settledModelTokens,
  teamReportContext,
  turnStartBudget,
  streamKey,
  RuntimeError,
  transitionRun,
} from '@saturn-universe/core';
import type {
  Run,
  AgentSessionId,
  Turn,
  RuntimeEvent,
  RunState,
  RunTransition,
  PersistedResponsesHistoryPlan,
  ModelResponse,
  EventPosition,
  Hash,
  Usage,
  WorkerBudgetState,
} from '@saturn-universe/core';
import { initialSurface, reduceSurface, type SurfaceState } from './surface.js';
import {
  coreProjectionName,
  coreProjectionVersion,
  emptyIndexes,
  initialProjection,
  projectionCollections,
} from './state.js';
import type {
  ExecutionFact,
  ModelFact,
  ProjectionCollection,
  ProjectionIndexes,
  ProjectionState,
} from './state.js';
import {
  attachTeamMember,
  finishTeam,
  isDegradedWorkerTurn,
  planTeam,
  projectTeamMessage,
  projectTeamStopRequest,
  projectTeamTurn,
} from './team.js';
import { reduceSearchEvent } from './search.js';

export function projectBatch(
  previous: ProjectionState,
  events: readonly RuntimeEvent[],
  hash: Hash,
): ProjectionState {
  return projectBatchWithChanges(previous, events, hash).state;
}
export type ProjectionChanges = {
  [K in ProjectionCollection]: Set<string>;
} & {
  messages: Map<string, SurfaceState['items'][number]>;
};
export function projectBatchWithChanges(
  previous: ProjectionState,
  events: readonly RuntimeEvent[],
  hash: Hash,
): {
  state: ProjectionState;
  changes: ProjectionChanges;
} {
  const state = { ...previous };
  const changes = {
    ...Object.fromEntries(projectionCollections.map((key) => [key, new Set<string>()])),
    messages: new Map(),
  } as ProjectionChanges;
  const indexDraft = createIndexDraft(previous.indexes ?? buildIndexes(previous));
  const indexes = indexDraft.value;
  const edits = createIndexEdits();
  state.indexes = indexes;
  const lazyCollections = new Map<ProjectionCollection, LazyCollection>();
  for (const key of projectionCollections) {
    const lazy = createLazyCollection(previous[key] ?? {}, (id) => changes[key].add(id));
    lazyCollections.set(key, lazy);
    Object.assign(state, { [key]: lazy.proxy });
  }
  // Nested facts are replaced before writes. A top-level dictionary is copied only
  // when an event actually changes one of its keys, so failed batches remain isolated.
  applyBatch(state, events, hash, edits, changes);
  for (const key of projectionCollections)
    Object.assign(state, { [key]: lazyCollections.get(key)!.materialize() });
  state.indexes = indexDraft.finish();
  return { state, changes };
}

/** The caller owns this unpublished checkpoint and must discard it if replay fails. */
export function createProjectionReplay(state: ProjectionState, hash: Hash) {
  const edits = createIndexEdits();
  return (events: readonly RuntimeEvent[]) => applyBatch(state, events, hash, edits);
}

function applyBatch(
  state: ProjectionState,
  events: readonly RuntimeEvent[],
  hash: Hash,
  edits: ReturnType<typeof createIndexEdits>,
  changes?: ProjectionChanges,
) {
  for (const event of events) {
    applyEvent(state, event, hash);
    refreshIndexesForEvent(state, state.indexes, event, edits);
    if (!changes || event.scope.kind !== 'agent_session') continue;
    if (event.type === 'message.user.added' || event.type === 'message.assistant.added') {
      changes.messages.set(
        event.payload.message.id,
        state.surfaces[event.scope.agentSessionId]!.items.at(-1)!,
      );
      continue;
    }
    const ids = new Set<string>();
    if ('message' in event.payload) ids.add(event.payload.message.id);
    if (event.type === 'surface.compacted') {
      for (const id of event.payload.compaction.replacedMessageIds) ids.add(id);
      ids.add(event.payload.compaction.replacement.id);
    }
    if (ids.size)
      for (const item of state.surfaces[event.scope.agentSessionId]!.items) {
        if (ids.has(item.message.id)) changes.messages.set(item.message.id, item);
      }
  }
  validateBatch(state, events);
}

function createIndexDraft(source: ProjectionIndexes) {
  const value = { ...source };
  const drafts = new Map<keyof ProjectionIndexes, LazyCollection>();
  for (const key of Object.keys(source) as (keyof ProjectionIndexes)[]) {
    const draft = createLazyCollection(source[key], () => {});
    drafts.set(key, draft);
    Object.assign(value, { [key]: draft.proxy });
  }
  return {
    value,
    finish(): ProjectionIndexes {
      for (const [key, draft] of drafts) Object.assign(value, { [key]: draft.materialize() });
      return value;
    },
  };
}

function buildIndexes(state: ProjectionState): ProjectionIndexes {
  const indexes = emptyIndexes();
  const { addIndex } = createIndexEdits();
  for (const session of Object.values(state.agentSessions)) {
    addIndex(indexes.agentSessionIdsByWorkspace, session.workspaceId, session.id);
    const owner = session.owner;
    if (owner.scope !== 'project')
      addIndex(
        indexes.agentSessionIdsByOwner,
        owner.scope === 'run' ? `run:${owner.runId}` : `session:${owner.sessionId}`,
        session.id,
      );
  }
  for (const run of Object.values(state.runs)) {
    addIndex(indexes.runIdsByWorkspace, run.workspaceId, run.id);
    addIndex(indexes.runIdsBySession, run.sessionId, run.id);
  }
  for (const turn of Object.values(state.turns)) {
    addIndex(indexes.turnIdsByAgentSession, turn.agentSessionId, turn.id);
    indexes.turnOrdinalByAgentSession[turn.agentSessionId] = Math.max(
      indexes.turnOrdinalByAgentSession[turn.agentSessionId] ?? 0,
      turn.ordinal,
    );
    if (liveTurn(turn.status)) indexes.activeTurnByAgentSession[turn.agentSessionId] = turn.id;
  }
  for (const step of Object.values(state.steps)) {
    addIndex(indexes.stepIdsByTurn, step.turnId, step.id);
    indexes.stepOrdinalByTurn[step.turnId] = Math.max(
      indexes.stepOrdinalByTurn[step.turnId] ?? 0,
      step.ordinal,
    );
  }
  for (const call of Object.values(state.calls)) {
    addIndex(indexes.callIdsByRun, call.runId, call.call.id);
    addIndex(indexes.callIdsByAgentSession, call.agentSessionId, call.call.id);
    addIndex(indexes.callIdsByTurn, call.turnId, call.call.id);
    if (call.status !== 'settled') {
      addIndex(indexes.pendingCallIdsByRun, call.runId, call.call.id);
      addIndex(indexes.pendingCallIdsByAgentSession, call.agentSessionId, call.call.id);
      addIndex(indexes.pendingCallIdsByTurn, call.turnId, call.call.id);
    }
    const run = state.runs[call.runId];
    if (run) addIndex(indexes.callIdsByWorkspace, run.workspaceId, call.call.id);
    for (const attempt of call.attempts) indexes.callIdByAttempt[attempt.id] = call.call.id;
  }
  for (const model of Object.values(state.models))
    addIndex(indexes.modelRequestIdsByAgentSession, model.request.agentSessionId, model.request.id);
  for (const model of Object.values(state.models)) {
    if (model.status === 'requested')
      indexes.activeModelByAgentSession[model.request.agentSessionId] = model.request.id;
    addIndex(indexes.modelRequestIdsByCallGroup, model.request.callGroupId, model.request.id);
    addIndex(indexes.modelRequestIdsByTurn, model.request.turnId, model.request.id);
  }
  for (const membership of Object.values(state.memberships)) {
    addIndex(
      indexes.membershipIdsByRun,
      membership.runId,
      `${membership.runId}:${membership.agentSessionId}`,
    );
    if (membership.role === 'main') indexes.mainMembershipByRun[membership.runId] = membership.agentSessionId;
  }
  for (const binding of Object.values(state.bindings)) {
    if (binding.role === 'main') indexes.mainBindingBySession[binding.sessionId] = binding.agentSessionId;
  }
  return indexes;
}

function createIndexEdits() {
  type Index = Record<string, readonly string[]>;
  const owned = new WeakSet<readonly string[]>();
  function edit(index: Index, key: string): string[] {
    const previous = index[key];
    if (previous && owned.has(previous)) return previous as string[];
    const list = previous?.slice() ?? [];
    owned.add(list);
    index[key] = list;
    return list;
  }
  return {
    // Each entry is appended only when the reducer creates its unique entity.
    addIndex(index: Index, key: string, value: string): void {
      edit(index, key).push(value);
    },
    removeIndex(index: Index, key: string, value: string): void {
      const list = edit(index, key);
      const offset = list.indexOf(value);
      if (offset !== -1) list.splice(offset, 1);
    },
  };
}

function refreshIndexesForEvent(
  state: ProjectionState,
  indexes: ProjectionIndexes,
  event: RuntimeEvent,
  { addIndex, removeIndex }: ReturnType<typeof createIndexEdits>,
): void {
  switch (event.type) {
    case 'agent_session.created': {
      const session = event.payload.agentSession;
      addIndex(indexes.agentSessionIdsByWorkspace, session.workspaceId, session.id);
      const owner = session.owner;
      if (owner.scope !== 'project')
        addIndex(
          indexes.agentSessionIdsByOwner,
          owner.scope === 'run' ? `run:${owner.runId}` : `session:${owner.sessionId}`,
          session.id,
        );
      break;
    }
    case 'run.created': {
      const run = state.runs[event.scope.runId];
      if (run) {
        addIndex(indexes.runIdsByWorkspace, run.workspaceId, run.id);
        addIndex(indexes.runIdsBySession, run.sessionId, run.id);
      }
      break;
    }
    case 'session.agent.bound':
      if (event.payload.binding.role === 'main')
        indexes.mainBindingBySession[event.payload.binding.sessionId] = event.payload.binding.agentSessionId;
      break;
    case 'turn.queued':
    case 'turn.started':
    case 'turn.paused':
    case 'turn.resumed':
    case 'turn.completed':
    case 'turn.failed':
    case 'turn.interrupted': {
      const turnId = 'turnId' in event.payload ? event.payload.turnId : undefined;
      if (!turnId) break;
      const turn = state.turns[turnId];
      if (turn) {
        if (event.type === 'turn.queued') {
          addIndex(indexes.turnIdsByAgentSession, turn.agentSessionId, turn.id);
          indexes.turnOrdinalByAgentSession[turn.agentSessionId] = turn.ordinal;
        }
        if (liveTurn(turn.status)) indexes.activeTurnByAgentSession[turn.agentSessionId] = turn.id;
        else if (indexes.activeTurnByAgentSession[turn.agentSessionId] === turn.id)
          delete indexes.activeTurnByAgentSession[turn.agentSessionId];
      }
      break;
    }
    case 'step.started':
      addIndex(indexes.stepIdsByTurn, event.payload.step.turnId, event.payload.step.id);
      indexes.stepOrdinalByTurn[event.payload.step.turnId] = event.payload.step.ordinal;
      break;
    case 'model.requested': {
      const request = state.models[event.payload.request.id]?.request ?? event.payload.request;
      addIndex(indexes.modelRequestIdsByAgentSession, request.agentSessionId, request.id);
      indexes.activeModelByAgentSession[request.agentSessionId] = request.id;
      addIndex(indexes.modelRequestIdsByCallGroup, request.callGroupId, request.id);
      addIndex(indexes.modelRequestIdsByTurn, request.turnId, request.id);
      break;
    }
    case 'model.responded':
    case 'model.failed': {
      const requestId =
        event.type === 'model.responded' ? event.payload.response.requestId : event.payload.requestId;
      const request = state.models[requestId]!.request;
      if (indexes.activeModelByAgentSession[request.agentSessionId] === requestId)
        delete indexes.activeModelByAgentSession[request.agentSessionId];
      break;
    }
    case 'tool.call.settled': {
      const call = state.calls[event.payload.message.result.toolCallId]!;
      removeIndex(indexes.pendingCallIdsByRun, call.runId, call.call.id);
      removeIndex(indexes.pendingCallIdsByAgentSession, call.agentSessionId, call.call.id);
      removeIndex(indexes.pendingCallIdsByTurn, call.turnId, call.call.id);
      break;
    }
    case 'run.agent.attached':
      addIndex(
        indexes.membershipIdsByRun,
        event.payload.membership.runId,
        `${event.payload.membership.runId}:${event.payload.membership.agentSessionId}`,
      );
      if (event.payload.membership.role === 'main')
        indexes.mainMembershipByRun[event.payload.membership.runId] = event.payload.membership.agentSessionId;
      break;
    case 'tool.call.requested': {
      const call = state.calls[event.payload.call.id]?.call ?? event.payload.call;
      const runId = event.scope.runId;
      const agentSessionId = event.scope.agentSessionId;
      addIndex(indexes.callIdsByRun, runId, call.id);
      addIndex(indexes.pendingCallIdsByRun, runId, call.id);
      addIndex(indexes.callIdsByAgentSession, agentSessionId, call.id);
      addIndex(indexes.pendingCallIdsByAgentSession, agentSessionId, call.id);
      const projectedCall = state.calls[call.id];
      if (projectedCall) {
        addIndex(indexes.callIdsByTurn, projectedCall.turnId, call.id);
        addIndex(indexes.pendingCallIdsByTurn, projectedCall.turnId, call.id);
      }
      const run = state.runs[runId];
      if (run) addIndex(indexes.callIdsByWorkspace, run.workspaceId, call.id);
      break;
    }
    case 'tool.call.started':
      indexes.callIdByAttempt[event.payload.attempt.id] = event.payload.attempt.toolCallId;
      break;
    default:
      break;
  }
}

type LazyCollection = {
  readonly proxy: Record<string, unknown>;
  materialize(): Record<string, unknown>;
};

// Share the immutable token directory across batches. Only changed keys and
// deletions are copied on write, never the full history or a chain of proxies.
type Dictionary = Record<string, unknown>;
type DeferredBase = { tokens: Map<string, number>; get: (key: string) => unknown };
interface DeferredState {
  base: DeferredBase;
  writes: Dictionary;
  removed: Set<string>;
}
const deferredCollections = new WeakMap<object, DeferredState>();

export function deferredCollection(entries: [string, number][], decode: (token: number) => unknown) {
  const tokens = new Map(entries);
  const cache = new Map<string, unknown>();
  const base = {
    tokens,
    get(key: string) {
      if (!cache.has(key)) cache.set(key, decode(tokens.get(key)!));
      return cache.get(key);
    },
  };
  return deferredView({ base, writes: Object.create(null), removed: new Set() });
}

function deferredView(state: DeferredState): Dictionary {
  const { base, writes, removed } = state;
  const archived = (key: PropertyKey): key is string =>
    typeof key === 'string' && base.tokens.has(key) && !removed.has(key);
  const view = new Proxy(writes, {
    get(target, key) {
      if (Object.hasOwn(target, key)) return Reflect.get(target, key);
      return archived(key) ? base.get(key) : undefined;
    },
    has(target, key) {
      return Object.hasOwn(target, key) || archived(key);
    },
    ownKeys(target) {
      const keys = new Set<string | symbol>();
      for (const key of base.tokens.keys()) if (!removed.has(key)) keys.add(key);
      for (const key of Reflect.ownKeys(target)) keys.add(key);
      return [...keys];
    },
    getOwnPropertyDescriptor(target, key) {
      const written = Reflect.getOwnPropertyDescriptor(target, key);
      if (written || !archived(key)) return written;
      return { enumerable: true, configurable: true, get: () => base.get(key) };
    },
    set(target, key, value) {
      return Reflect.set(target, key, value);
    },
    deleteProperty(target, key) {
      if (!Reflect.deleteProperty(target, key)) return false;
      if (archived(key)) removed.add(key);
      return true;
    },
  });
  deferredCollections.set(view, state);
  return view;
}

export function copyProjectionCollection(source: Dictionary): Dictionary {
  const state = deferredCollections.get(source);
  if (!state) return { ...source };
  return deferredView({
    base: state.base,
    writes: Object.assign(Object.create(null), state.writes),
    removed: new Set(state.removed),
  });
}

// The base can itself contain writes after in-place history compaction.
export function deferredChanges(previous: Dictionary, current: Dictionary) {
  const from = deferredCollections.get(previous);
  const to = deferredCollections.get(current);
  if (!from || !to || from.base !== to.base) return;
  const keys = new Set([
    ...Object.keys(from.writes),
    ...from.removed,
    ...Object.keys(to.writes),
    ...to.removed,
  ]);
  const group: Record<string, unknown[]> = Object.create(null);
  for (const key of keys) {
    if (!Object.hasOwn(current, key)) {
      if (Object.hasOwn(previous, key)) group[key] = [];
    } else if (!Object.hasOwn(from.writes, key) || from.writes[key] !== current[key]) {
      group[key] = [current[key]];
    }
  }
  return group;
}

// Structured clone does not accept proxies. Only full snapshot requests
// explicitly materialize the archived dictionaries for transfer.
export function transferableProjection(state: ProjectionState): ProjectionState {
  const result = { ...state };
  for (const key of projectionCollections) {
    if (deferredCollections.has(state[key])) Object.assign(result, { [key]: { ...state[key] } });
  }
  return result;
}

function createLazyCollection(
  source: Record<string, unknown>,
  markChanged: (id: string) => void,
): LazyCollection {
  let current = source;
  let copy: Record<string, unknown> | undefined;
  const writable = () => (copy ??= copyProjectionCollection(source));
  const proxy = new Proxy(
    {},
    {
      get(_target, property) {
        return Reflect.get(copy ?? current, property);
      },
      has(_target, property) {
        return Reflect.has(copy ?? current, property);
      },
      ownKeys() {
        return Reflect.ownKeys(copy ?? current);
      },
      getOwnPropertyDescriptor(_target, property) {
        const descriptor = Reflect.getOwnPropertyDescriptor(copy ?? current, property);
        return descriptor ? { ...descriptor, configurable: true } : undefined;
      },
      set(_target, property, value) {
        if (Reflect.has(copy ?? current, property) && Reflect.get(copy ?? current, property) === value)
          return true;
        if (typeof property === 'string') markChanged(property);
        current = writable();
        return Reflect.set(current, property, value);
      },
      deleteProperty(_target, property) {
        if (!Reflect.has(copy ?? current, property)) return true;
        if (typeof property === 'string') markChanged(property);
        current = writable();
        return Reflect.deleteProperty(current, property);
      },
    },
  );
  return {
    proxy: proxy as Record<string, unknown>,
    materialize: () => copy ?? source,
  };
}
export function createCoreProjections(hash: Hash) {
  return {
    name: coreProjectionName,
    version: coreProjectionVersion,
    initial: initialProjection,
    reduce: (state: ProjectionState, events: readonly RuntimeEvent[]) => projectBatch(state, events, hash),
  };
}
function applyEvent(s: ProjectionState, e: RuntimeEvent, hash: Hash): void {
  const key = streamKey(e.stream);
  if (e.streamSeq !== (s.streams[key] ?? 0) + 1 || BigInt(e.position) <= BigInt(s.through))
    invalid('projection sequence gap');
  validateRelations(s, e);
  const scope = e.scope;
  const runId = 'runId' in scope ? scope.runId : undefined;
  let r = runId ? s.runStates[runId] : undefined;
  if (
    r &&
    scope.kind === 'agent_session' &&
    ![
      'agent_session.created',
      'agent_session.archived',
      'surface.compacted',
      'surface.tool_results_pruned',
    ].includes(e.type)
  )
    guardExecution(s, e, r);
  switch (e.type) {
    case 'workspace.created':
    case 'workspace.archived':
      r = reduceWorkspaceEvent(s, e, r);
      break;
    case 'agent.created':
    case 'session.created':
    case 'session.agent.bound':
    case 'session.mode.selected':
    case 'session.archived':
    case 'agent_session.created':
    case 'agent_session.archived':
      r = reduceSessionEvent(s, e, r);
      break;
    case 'run.created':
    case 'run.agent.attached':
    case 'run.started':
    case 'run.paused':
    case 'run.resumed':
    case 'run.cancel_requested':
    case 'run.completed':
    case 'run.failed':
    case 'run.cancelled':
      r = reduceRunEvent(s, e, r);
      break;
    case 'run.plugin.availability': {
      if (!r || isTerminalRunStatus(r.status) || r.status === 'cancelling')
        invalid('run cannot change plugin availability');
      const { pluginBlock: _, ...rest } = r;
      r = { ...rest, ...(e.payload.block ? { pluginBlock: e.payload.block } : {}) };
      break;
    }
    case 'compaction.started':
    case 'compaction.completed':
    case 'compaction.failed':
    case 'compaction.attempt': {
      // Diagnostics use the run stream so they cannot invalidate the prefix
      // or change the surface sequence of the request being assembled.
      const turn = required(s.turns, e.payload.turnId);
      if (turn.runId !== e.scope.runId || turn.agentSessionId !== e.payload.agentSessionId)
        invalid('compaction trace route mismatch');
      break;
    }
    case 'run.completion_guard': {
      if (!r || r.status !== 'running') invalid('run cannot change completion guard state');
      const { completionGuardReason: _, ...rest } = r;
      r = { ...rest, ...(e.payload.reason === null ? {} : { completionGuardReason: e.payload.reason }) };
      break;
    }
    case 'run.delivery.accepted': {
      const { key, agentSessionId, memberId } = e.payload;
      const member = s.teams[e.scope.runId]?.members.find((m) => m.agentSessionId === agentSessionId);
      const main = s.indexes.mainMembershipByRun[e.scope.runId] === agentSessionId;
      const membership = s.memberships[`${e.scope.runId}:${agentSessionId}`];
      const planner =
        e.payload.kind === 'steer' &&
        memberId === 'planner' &&
        membership &&
        agentExecutionRole(membership.config, membership) === 'planner';
      if (
        !r ||
        isTerminalRunStatus(r.status) ||
        r.status === 'cancelling' ||
        (!main &&
          !planner &&
          (!member ||
            member.id !== memberId ||
            member.stopRequest ||
            ['completed', 'failed', 'interrupted', 'stopped'].includes(member.status)))
      )
        throw new RuntimeError('TARGET_ENDED', 'Target has ended');
      if ((main && memberId !== 'main') || r.deliveries?.some((d) => d.key === key))
        invalid('invalid delivery target or duplicate receipt');
      r = {
        ...r,
        deliveries: [
          ...(r.deliveries ?? []),
          {
            ...e.payload,
            position: e.position,
            actor: e.metadata.actor,
            status: 'accepted',
          },
        ],
      };
      break;
    }
    case 'run.delivery.closed':
      if (!r?.deliveries?.some((d) => d.key === e.payload.key && d.status === 'accepted'))
        invalid('missing pending delivery');
      r = {
        ...r,
        deliveries: r.deliveries.map((d) =>
          d.key === e.payload.key ? { ...d, status: 'undelivered', closedAt: e.position } : d,
        ),
      };
      break;
    case 'run.team.planned':
      planTeam(s, e, r);
      break;
    case 'run.team.member.stop_requested':
      projectTeamStopRequest(s, e, r);
      break;
    case 'run.team.message.sent':
    case 'run.team.message.read':
      projectTeamMessage(s, e, r);
      if (e.type === 'run.team.message.sent' && isTeamNotifyMessageId(e.payload.messageId)) {
        const { from, to, text } = e.payload;
        const member = s.teams[e.scope.runId]?.members.find((m) => m.id === from);
        if (member?.turnId && member.parent === to)
          progressForWorker(s, member.turnId, e.occurredAt, () => hash(['report', text]));
      }
      break;
    case 'run.search.started':
    case 'run.search.branch.created':
    case 'run.search.branch.evaluated':
    case 'run.search.converged':
      reduceSearchEvent(s, e, r);
      break;
    case 'turn.queued':
    case 'turn.started':
    case 'turn.paused':
    case 'turn.resumed':
    case 'turn.completed':
    case 'turn.failed':
    case 'turn.interrupted':
    case 'step.started':
    case 'step.completed':
    case 'step.failed':
    case 'step.interrupted':
    case 'message.user.added':
      r = reduceTurnEvent(s, e, r);
      break;
    case 'message.assistant.added':
    case 'model.requested':
    case 'model.responded':
    case 'model.failed':
      r = reduceModelEvent(s, e, r, hash);
      break;
    case 'tool.call.requested':
    case 'tool.approval.requested':
    case 'tool.approval.resolved':
    case 'tool.call.started':
    case 'tool.call.completed':
    case 'tool.call.failed':
    case 'tool.call.outcome_unknown':
    case 'tool.call.reconciled':
    case 'tool.call.rejected':
    case 'tool.call.denied':
    case 'tool.call.settled':
      r = reduceToolEvent(s, e, r, hash);
      break;
    case 'surface.compacted':
      r = reduceSurfaceEvent(s, e, r);
      break;
    case 'surface.tool_results_pruned':
      if (s.agentSessions[e.scope.agentSessionId]!.status !== 'open')
        throw new RuntimeError('RUN_BLOCKED', 'Tool pruning requires an open agent session');
      break;
    default: {
      const exhaustive: never = e;
      throw new Error(`unsupported event ${String(exhaustive)}`);
    }
  }
  if (
    r?.deliveries &&
    (isTerminalRunEventType(e.type) ||
      e.type === 'turn.completed' ||
      e.type === 'turn.failed' ||
      e.type === 'turn.interrupted' ||
      e.type === 'agent_session.archived')
  ) {
    const wholeRun = isTerminalRunEventType(e.type);
    const target = e.scope.kind === 'agent_session' ? e.scope.agentSessionId : undefined;
    const main = s.indexes.mainMembershipByRun[r.runId];
    // The coordinator can accept another turn while the run remains open.
    if (wholeRun || target !== main)
      r = {
        ...r,
        deliveries: r.deliveries.map((d) =>
          d.status === 'accepted' && (wholeRun || d.agentSessionId === target)
            ? { ...d, status: 'undelivered', closedAt: e.position }
            : d,
        ),
      };
  }
  if (scope.kind === 'agent_session')
    s.surfaces[scope.agentSessionId] = reduceSurface(s.surfaces[scope.agentSessionId]!, e, hash);
  if (
    r &&
    runId &&
    ![
      'agent_session.created',
      'agent_session.archived',
      'surface.compacted',
      'surface.tool_results_pruned',
    ].includes(e.type)
  ) {
    r = { ...r, throughPosition: e.position, lastRunSeq: scope.kind === 'run' ? e.streamSeq : r.lastRunSeq };
    s.runStates[runId] = r;
    checkLimits(s, runId, r, e);
  }
  s.streams[key] = e.streamSeq;
  s.streamPositions[key] = e.position;
  s.through = e.position;
}

function progressForWorker(s: ProjectionState, id: Turn['id'], at: string, fingerprint: () => string) {
  const turn = s.turns[id];
  if (
    turn?.status !== 'running' ||
    !turn.workerProgress ||
    s.memberships[`${turn.runId}:${turn.agentSessionId}`]?.config.workerSoftCheckpointOnce
  )
    return;
  const progress = recordWorkerProgress(turn.workerProgress, at, fingerprint());
  if (progress !== turn.workerProgress) s.turns[id] = { ...turn, workerProgress: progress };
}

function updateWorkerBudget(
  run: RunState,
  id: AgentSessionId,
  update: (budget: WorkerBudgetState) => WorkerBudgetState,
): RunState {
  return {
    ...run,
    workerBudgets: {
      ...run.workerBudgets,
      [id]: update(run.workerBudgets?.[id] ?? emptyWorkerBudget),
    },
  };
}

function reduceWorkspaceEvent(
  s: ProjectionState,
  e: Extract<RuntimeEvent, { type: 'workspace.created' | 'workspace.archived' }>,
  r: RunState | undefined,
): RunState | undefined {
  const scope = e.scope;
  switch (e.type) {
    case 'workspace.created':
      if (Object.keys(s.workspaces).length) invalid('one Workspace per database');
      add(s.workspaces, e.payload.workspace.id, e.payload.workspace);
      break;
    case 'workspace.archived': {
      if (
        s.workspaces[scope.workspaceId]!.status !== 'open' ||
        someRuns(
          s,
          s.indexes.runIdsByWorkspace[scope.workspaceId],
          (run) => !isTerminalRunStatus(run.status),
        ) ||
        someCalls(s, s.indexes.callIdsByWorkspace[scope.workspaceId], (call) => call.status !== 'settled')
      )
        invalid('workspace has active work or is archived');
      s.workspaces[scope.workspaceId] = { ...s.workspaces[scope.workspaceId]!, status: 'archived' };
      break;
    }
  }
  return r;
}

export function sessionHasActiveRun(s: ProjectionState, sessionId: string): boolean {
  return someRuns(s, s.indexes.runIdsBySession[sessionId], (run) => !isTerminalRunStatus(run.status));
}

function reduceSessionEvent(
  s: ProjectionState,
  e: Extract<
    RuntimeEvent,
    {
      type:
        | 'agent.created'
        | 'session.created'
        | 'session.agent.bound'
        | 'session.mode.selected'
        | 'session.archived'
        | 'agent_session.created'
        | 'agent_session.archived';
    }
  >,
  r: RunState | undefined,
): RunState | undefined {
  switch (e.type) {
    case 'agent.created':
      add(s.agents, e.payload.agent.id, e.payload.agent);
      break;
    case 'session.created':
      add(s.sessions, e.payload.session.id, e.payload.session);
      break;
    case 'session.agent.bound': {
      const b = e.payload.binding;
      const a = s.agentSessions[b.agentSessionId];
      if (!a || a.agentId !== b.agentId || (a.owner.scope !== 'project' && a.owner.sessionId !== b.sessionId))
        invalid('binding owner mismatch');
      if (b.role === 'main' && s.indexes.mainBindingBySession[b.sessionId] !== undefined)
        invalid('duplicate main binding');
      add(s.bindings, `${b.sessionId}:${b.agentSessionId}`, b);
      break;
    }
    case 'session.mode.selected': {
      const { sessionId } = e.scope;
      const session = s.sessions[sessionId]!;
      if (session.status !== 'open' || !contextExtensionRefPattern.test(e.payload.modeRef))
        invalid('invalid session mode selection');
      if (sessionHasActiveRun(s, sessionId)) invalid('session has active work');
      s.sessions[sessionId] = { ...session, modeRef: e.payload.modeRef };
      break;
    }
    case 'session.archived': {
      const id = e.scope.sessionId;
      if (s.sessions[id]!.status !== 'open') invalid('session already archived');
      if (
        someRuns(s, s.indexes.runIdsBySession[id], (run) => !isTerminalRunStatus(run.status)) ||
        someCalls(
          s,
          s.indexes.runIdsBySession[id]?.flatMap((runId) => s.indexes.pendingCallIdsByRun[runId] ?? []),
          (call) => call.status !== 'settled',
        )
      )
        invalid('session has active work');
      s.sessions[id] = { ...s.sessions[id]!, status: 'archived' };
      break;
    }
    case 'agent_session.created': {
      const a = e.payload.agentSession;
      if (!ownerAllowsRoute(a.owner, e.scope)) invalid('creation owner route mismatch');
      if (a.owner.scope !== 'project' && !s.sessions[a.owner.sessionId]) invalid('missing owner session');
      if (a.owner.scope === 'run' && s.runs[a.owner.runId]?.sessionId !== a.owner.sessionId)
        invalid('missing owner run');
      add(s.agentSessions, a.id, a);
      s.surfaces[a.id] = initialSurface(a.id, '0' as EventPosition);
      break;
    }
    case 'agent_session.archived': {
      const a = s.agentSessions[e.scope.agentSessionId]!;
      if (a.status !== 'open') invalid('Agent Session already archived');
      if (s.indexes.activeTurnByAgentSession[a.id] !== undefined) invalid('cannot archive live turn');
      if (s.occupancy[a.id] && e.payload.reason !== 'run_ended') invalid('stream occupied');
      s.agentSessions[a.id] = { ...a, status: 'archived' };
      break;
    }
  }
  return r;
}

function reduceRunEvent(
  s: ProjectionState,
  e: RuntimeEvent<'run.created' | 'run.agent.attached' | RunTransition>,
  r: RunState | undefined,
): RunState | undefined {
  switch (e.type) {
    case 'run.created': {
      const scope = e.scope;
      add(s.runs, scope.runId, {
        id: scope.runId,
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        inputMessageId: e.payload.inputMessageId,
        workingDirectoryUri: e.payload.workingDirectoryUri,
        createdAt: e.occurredAt,
        status: 'created',
      });
      s.runStates[scope.runId] = {
        runId: scope.runId,
        status: 'created',
        lastRunSeq: 0,
        throughPosition: e.position,
        activeTurnIds: [],
        blockedTurnIds: [],
        unresolvedCallIds: [],
        modelAttempts: 0,
        toolCallsStarted: 0,
        stepsStarted: 0,
        reservedTokens: 0,
        chargedUsage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
      };
      r = s.runStates[scope.runId];
      break;
    }
    case 'run.agent.attached': {
      const m = e.payload.membership;
      if (!r || !['created', 'running'].includes(r.status)) invalid('run cannot attach stream');
      const a = s.agentSessions[m.agentSessionId];
      if (!a || a.status !== 'open' || a.agentId !== m.agentId || !ownerAllowsRoute(a.owner, e.scope))
        invalid('agent stream unavailable');
      const pendingCalls = s.indexes.pendingCallIdsByAgentSession[a.id];
      if (m.role === 'main' && r.status === 'created') {
        const unresolved = (pendingCalls ?? []).flatMap((id) => {
          const call = s.calls[id];
          return call?.status === 'outcome_unknown' ? [call.runId + '/' + call.call.id] : [];
        });
        if (unresolved.length)
          throw new RuntimeError(
            'SESSION_UNRESOLVED_TOOL_CALLS',
            'Unresolved tool calls: ' + unresolved.join(', '),
          );
      }
      const occupyingRunId = s.occupancy[a.id];
      if (occupyingRunId) {
        if (m.role === 'main' && r.status === 'created' && occupyingRunId !== m.runId)
          throw new RuntimeError('SESSION_BUSY', `Active Run ${occupyingRunId}`);
        invalid('agent stream unavailable');
      }
      if (someCalls(s, pendingCalls, (call) => call.status !== 'settled'))
        invalid('stream has unresolved calls');
      if (m.role === 'main' && s.indexes.mainMembershipByRun[m.runId] !== undefined)
        invalid('duplicate run main');
      const selectedModeRef = s.sessions[e.scope.sessionId]?.modeRef;
      if (m.role === 'main' && selectedModeRef && m.config.modeRef !== selectedModeRef)
        invalid('Run Mode does not match the session selection');
      if (m.config.checkpoint) {
        const { sourceRunId, originalInputId } = m.config.checkpoint;
        const source = s.memberships[`${sourceRunId}:${m.agentSessionId}`];
        if (
          m.role !== 'main' ||
          source?.role !== 'main' ||
          s.runStates[sourceRunId]?.status !== 'failed' ||
          !s.surfaces[m.agentSessionId]?.items.some(
            ({ message }) => message.id === originalInputId && message.role === 'user',
          )
        )
          invalid('invalid checkpoint provenance');
        if (Object.values(s.memberships).some(({ config }) => config.checkpoint?.sourceRunId === sourceRunId))
          throw new RuntimeError(
            'CHECKPOINT_ALREADY_RESUMED',
            'This checkpoint already has a continuation Run',
          );
      }
      const attached = attachTeamMember(s, e.payload) ?? m;
      add(s.memberships, `${m.runId}:${a.id}`, attached);
      s.occupancy[a.id] = m.runId;
      break;
    }
    case 'run.started':
    case 'run.paused':
    case 'run.resumed':
    case 'run.cancel_requested':
    case 'run.completed':
    case 'run.failed':
    case 'run.cancelled': {
      const id = e.scope.runId;
      r = s.runStates[id]!;
      const team = s.teams[id];
      if (isTerminalRunEventType(e.type) && r.activeTurnIds.length) invalid('run has live turns');
      if (
        e.type === 'run.completed' &&
        (r.unresolvedCallIds.length ||
          someCalls(s, s.indexes.pendingCallIdsByRun[id], (call) => call.status !== 'settled'))
      )
        invalid('run has pending calls');
      if (e.type === 'run.completed') {
        if (
          team?.members.some(
            (member) =>
              member.status !== 'completed' &&
              member.status !== 'stopped' &&
              !(member.parent !== null && isDegradedWorkerTurn(s, member.turnId)),
          )
        )
          invalid('team has unfinished members');
        const main = s.memberships[`${id}:${s.indexes.mainMembershipByRun[id]}`]!;
        if (
          !someTurns(
            s,
            s.indexes.turnIdsByAgentSession[main.agentSessionId],
            (turn) =>
              turn.runId === id &&
              turn.status === 'completed' &&
              (s.terminal[turn.id] as { finalMessageId?: string }).finalMessageId ===
                e.payload.resultMessageId,
          )
        )
          invalid('Run has no completed main result');
      }
      if (
        e.type === 'run.cancelled' &&
        (canonicalJson([...e.payload.unresolvedCallIds].sort()) !==
          canonicalJson([...r.unresolvedCallIds].sort()) ||
          someCalls(
            s,
            s.indexes.pendingCallIdsByRun[id],
            (call) => !['settled', 'outcome_unknown'].includes(call.status),
          ))
      )
        invalid('cancellation cleanup incomplete');
      if (
        e.type === 'run.resumed' &&
        r.blockedTurnIds.length &&
        !(team && team.members.some(({ status }) => status === 'running'))
      )
        invalid('run still blocked');
      if (
        e.type === 'run.failed' &&
        e.payload.error.checkpoint?.sourceRunId !== undefined &&
        e.payload.error.checkpoint.sourceRunId !== id
      )
        invalid('checkpoint source does not match failed Run');
      if (
        e.type === 'run.paused' &&
        team &&
        (!r.blockedTurnIds.includes(e.payload.blockedTurnId) ||
          team.members.some(({ status }) => status === 'running'))
      )
        invalid('team pause requires a blocked turn and no running members');
      if (
        (e.type === 'run.completed' || e.type === 'run.failed') &&
        !matchesTerminalUsage(s, r, e.payload.usage)
      )
        invalid('terminal usage mismatch');
      const status = transitionRun(r.status, e.type);
      const { pauseReason: _, pluginBlock, completionGuardReason, deliveryOutcome: _outcome, ...rest } = r;
      r = {
        ...rest,
        status,
        ...(e.type === 'run.paused'
          ? { pauseReason: e.payload.reason, deliveryOutcome: 'needs_input' as const }
          : {}),
        ...(e.type === 'run.completed'
          ? {
              deliveryOutcome: e.payload.completionWarning ? ('unverified' as const) : ('completed' as const),
            }
          : {}),
        ...(e.type === 'run.failed' ? { deliveryOutcome: failedDelivery(e.payload.error) } : {}),
        ...(e.type === 'run.completed' && e.payload.completionWarning
          ? { completionWarning: e.payload.completionWarning }
          : {}),
        ...(pluginBlock && status !== 'cancelling' && !isTerminalRunStatus(status) ? { pluginBlock } : {}),
        ...(completionGuardReason && status === 'running' ? { completionGuardReason } : {}),
      };
      if (e.type === 'run.started') {
        const mainAgentSessionId = s.indexes.mainMembershipByRun[id];
        const config = mainAgentSessionId ? s.memberships[`${id}:${mainAgentSessionId}`]?.config : undefined;
        if (!config) invalid('missing main membership');
        if (team && team.members.length !== team.tasks.length + 1)
          invalid('team admission must attach the entire roster');
        if (isLimited(config.limits.wallTimeMs)) {
          r = {
            ...r,
            deadlineAt: new Date(Date.parse(e.payload.startedAt) + config.limits.wallTimeMs).toISOString(),
          };
        }
      }
      s.runs[id] = { ...s.runs[id]!, status };
      if (isTerminalRunStatus(status)) {
        if (team) s.teams[id] = finishTeam(team);
        for (const memberId of s.indexes.membershipIdsByRun[id] ?? []) {
          const agentSessionId = s.memberships[memberId]!.agentSessionId;
          if (s.occupancy[agentSessionId] === id) delete s.occupancy[agentSessionId];
        }
      }
      break;
    }
  }
  return r;
}

function reduceTurnEvent(
  s: ProjectionState,
  e: Extract<
    RuntimeEvent,
    {
      type:
        | 'turn.queued'
        | 'turn.started'
        | 'turn.paused'
        | 'turn.resumed'
        | 'turn.completed'
        | 'turn.failed'
        | 'turn.interrupted'
        | 'step.started'
        | 'step.completed'
        | 'step.failed'
        | 'step.interrupted'
        | 'message.user.added';
    }
  >,
  r: RunState | undefined,
): RunState | undefined {
  switch (e.type) {
    case 'turn.queued': {
      const p = e.payload;
      const a = e.scope.agentSessionId;
      if (
        s.agentSessions[a]!.status !== 'open' ||
        s.occupancy[a] !== e.scope.runId ||
        s.indexes.activeTurnByAgentSession[a] !== undefined
      )
        invalid('stream already has live turn or no occupancy');
      const ordinal = (s.indexes.turnOrdinalByAgentSession[a] ?? 0) + 1;
      if (p.ordinal !== ordinal) invalid('turn ordinal gap');
      add(s.turns, p.turnId, {
        id: p.turnId,
        runId: e.scope.runId,
        agentSessionId: a,
        inputMessageId: p.inputMessageId,
        ordinal: p.ordinal,
        status: 'queued',
        ...(p.completionContinuation ? { completionContinuation: true } : {}),
      });
      projectTeamTurn(s, s.turns[p.turnId]!, e);
      r = {
        ...r!,
        activeTurnIds: [...r!.activeTurnIds, p.turnId],
        ...(p.completionContinuation ? { continuationTurnsUsed: (r!.continuationTurnsUsed ?? 0) + 1 } : {}),
      };
      break;
    }
    case 'turn.started':
    case 'turn.paused':
    case 'turn.resumed':
    case 'turn.completed':
    case 'turn.failed':
    case 'turn.interrupted': {
      const t = required(s.turns, e.payload.turnId);
      const allowed = {
        'turn.started': ['queued'],
        'turn.paused': ['running'],
        'turn.resumed': ['paused'],
        'turn.completed': ['running'],
        'turn.failed': ['queued', 'running', 'paused'],
        'turn.interrupted': ['queued', 'running', 'paused'],
      };
      if (!allowed[e.type].includes(t.status)) invalid('invalid turn transition');
      if (
        e.type === 'turn.completed' &&
        someCalls(s, s.indexes.pendingCallIdsByTurn[t.id], (call) => call.status !== 'settled')
      )
        invalid('turn has pending calls');
      if (e.type === 'turn.completed') {
        const surfaceItems = s.surfaces[t.agentSessionId]?.items ?? [];
        const item = surfaceItems.find((entry) => entry.message.id === e.payload.finalMessageId);
        const delegationCalls = new Map(
          item?.message.role === 'assistant'
            ? item.message.toolCalls
                .filter(({ toolName }) => toolName === 'spawn_team' || toolName === 'team_wait')
                .map(({ id, toolName }) => [id, toolName])
            : [],
        );
        const isSettledDelegation =
          delegationCalls.size > 0 &&
          surfaceItems.some((entry) => {
            if (!entry.active || entry.message.role !== 'tool' || entry.message.turnId !== t.id) return false;
            const { toolCallId, outcome } = entry.message.result;
            const name = delegationCalls.get(toolCallId);
            if (
              !name ||
              outcome.status !== 'success' ||
              !outcome.data ||
              typeof outcome.data !== 'object' ||
              Array.isArray(outcome.data)
            )
              return false;
            const { kind, memberIds, mode } = outcome.data as Record<string, unknown>;
            if (kind !== name) return false;
            if (name === 'spawn_team') return !Array.isArray(memberIds);
            const wait = e.payload.childWait;
            return (
              wait !== undefined &&
              mode === wait.mode &&
              canonicalJson(memberIds) === canonicalJson(wait.memberIds)
            );
          });
        if (
          !item ||
          item.message.role !== 'assistant' ||
          item.message.turnId !== t.id ||
          (item.message.toolCalls.length && !isSettledDelegation)
        )
          invalid('invalid final message');
        if (
          !someModels(
            s,
            s.indexes.modelRequestIdsByTurn[t.id],
            (model) =>
              model.assistantMessageId === item.message.id &&
              (model.response?.turnDisposition === 'final' || isSettledDelegation),
          )
        )
          invalid('response does not finish Turn');
      }
      const statuses = {
        'turn.started': 'running',
        'turn.resumed': 'running',
        'turn.paused': 'paused',
        'turn.completed': 'completed',
        'turn.failed': 'failed',
        'turn.interrupted': 'interrupted',
      } as const;
      const status = statuses[e.type];
      let deadlineAt = t.deadlineAt;
      if (e.type === 'turn.started') {
        const membership = s.memberships[`${t.runId}:${t.agentSessionId}`];
        const main = s.indexes.mainMembershipByRun[t.runId];
        const runConfig = s.memberships[`${t.runId}:${main}`]!.config;
        const turnBudget = turnStartBudget(
          r!,
          t.agentSessionId,
          runConfig.limits.maxTurns,
          membership?.config.workerLimits?.maxTurns,
        );
        if (turnBudget) throw new BudgetError('RUN_BUDGET_EXCEEDED', turnBudget);
        if (isLimited(runConfig.limits.maxTurns)) r = { ...r!, turnsStarted: (r!.turnsStarted ?? 0) + 1 };
        if (isLimited(membership?.config.workerLimits?.maxTurns))
          r = updateWorkerBudget(r!, t.agentSessionId, (budget) => ({
            ...budget,
            turnsStarted: budget.turnsStarted + 1,
          }));
        if (membership?.role === 'worker') {
          const subagentWall = resolveSubagentWallTimeMs(membership.config.limits);
          if (isLimited(subagentWall)) {
            const workerDeadline = new Date(Date.parse(e.payload.startedAt) + subagentWall).toISOString();
            deadlineAt = earlierDeadline(workerDeadline, r?.deadlineAt);
          }
        }
      }
      if (e.type === 'turn.resumed') deadlineAt = e.payload.deadlineAt ?? deadlineAt;
      const terminal = s.terminal[t.id] as
        | Extract<RuntimeEvent, { type: 'turn.paused' }>['payload']
        | undefined;
      const transportResumeRequestId = e.type === 'turn.resumed' ? terminal?.transportRequestId : undefined;
      const { pausedAt: _, ...previous } = t;
      const membership = s.memberships[`${t.runId}:${t.agentSessionId}`];
      const periodic =
        membership?.role === 'worker' &&
        (membership.config.workerSoftCheckpointMs ?? 0) > 0 &&
        !membership.config.workerSoftCheckpointOnce &&
        (membership.config.agentDepth ?? 1) === 1;
      s.turns[t.id] = {
        ...previous,
        status,
        ...(e.type === 'turn.started' && (membership?.config.workerSoftCheckpointOnce || periodic)
          ? {
              startedAt: e.payload.startedAt,
              ...(periodic
                ? { workerProgress: { since: e.payload.startedAt, checkpointLevel: 0, recentResults: [] } }
                : {}),
            }
          : {}),
        ...(deadlineAt ? { deadlineAt } : {}),
        ...(e.type === 'turn.paused' ? { pausedAt: e.occurredAt } : {}),
        ...(transportResumeRequestId ? { transportResumeRequestId } : {}),
      };
      projectTeamTurn(s, s.turns[t.id]!, e);
      r = {
        ...r!,
        activeTurnIds: liveTurn(status) ? r!.activeTurnIds : r!.activeTurnIds.filter((id) => id !== t.id),
        blockedTurnIds:
          status === 'paused' ? [...r!.blockedTurnIds, t.id] : r!.blockedTurnIds.filter((id) => id !== t.id),
      };
      if (!liveTurn(status) || status === 'paused')
        s.terminal[t.id] =
          'usage' in e.payload && e.payload.usage.accuracy === 'estimated'
            ? { ...e.payload, usage: r.chargedUsage }
            : e.payload;
      if (e.type === 'turn.resumed') delete s.terminal[t.id];
      break;
    }
    case 'step.started': {
      const step = e.payload.step;
      const t = required(s.turns, step.turnId);
      if (t.status !== 'running' || step.ordinal !== (s.indexes.stepOrdinalByTurn[t.id] ?? 0) + 1)
        invalid('invalid step start');
      add(s.steps, step.id, step);
      r = { ...r!, stepsStarted: r!.stepsStarted + 1 };
      break;
    }
    case 'step.completed':
    case 'step.failed':
    case 'step.interrupted': {
      const step = required(s.steps, e.payload.stepId);
      if (step.status !== 'running') invalid('step already terminal');
      s.steps[step.id] = {
        ...step,
        status:
          e.type === 'step.completed' ? 'completed' : e.type === 'step.failed' ? 'failed' : 'interrupted',
      };
      s.terminal[step.id] = e.payload;
      break;
    }
    case 'message.user.added': {
      const m = e.payload.message;
      const t = required(s.turns, m.turnId);
      if (
        t.runId !== m.runId ||
        t.agentSessionId !== m.agentSessionId ||
        (e.payload.steering || e.payload.deliveryKey || e.payload.teamReportIds
          ? t.status !== 'running' ||
            r?.status !== 'running' ||
            s.indexes.activeModelByAgentSession[m.agentSessionId] !== undefined ||
            s.surfaces[m.agentSessionId]?.groups.some((group) => !group.complete)
          : t.inputMessageId !== m.id)
      )
        invalid('input does not match turn');
      if (
        m.runtimeReminder === 'worker_checkpoint' ||
        (e.payload.steering && e.metadata.commandId.startsWith(`turn:${t.id}:soft-checkpoint:`))
      ) {
        const prior = t.workerProgress ?? {
          since: t.startedAt ?? e.occurredAt,
          checkpointLevel: 0,
          recentResults: [],
        };
        s.turns[t.id] = {
          ...t,
          workerProgress: {
            ...prior,
            lastReminderAt: e.occurredAt,
            checkpointLevel: e.payload.checkpointLevel ?? Math.min(3, prior.checkpointLevel + 1),
          },
        };
      }
      if (e.payload.teamReportIds) {
        const ids = e.payload.teamReportIds;
        const team = s.teams[m.runId];
        const membership = s.memberships[`${m.runId}:${m.agentSessionId}`];
        const member = team?.members.find(({ agentSessionId }) => agentSessionId === m.agentSessionId);
        if (
          !team ||
          !member?.parent ||
          membership?.config.teamAsyncWorkers !== true ||
          e.metadata.actor.kind !== 'runtime' ||
          e.payload.deliveryKey ||
          e.payload.steering ||
          !ids.length ||
          new Set(ids).size !== ids.length
        )
          invalid('invalid team report delivery');
        const direct = new Set(team.members.filter(({ parent }) => parent === member.id).map(({ id }) => id));
        const reports = ids.map((id) =>
          team.inbox.find(
            ({ messageId, from, to, readAt }) =>
              messageId === id && to === member.id && direct.has(from) && !readAt,
          ),
        );
        if (
          reports.some((report) => report === undefined) ||
          canonicalJson(m.content) !==
            canonicalJson([
              { type: 'text', text: teamReportContext(reports.filter((report) => report !== undefined)) },
            ])
        )
          invalid('team report content does not match the inbox');
      }
      if (e.payload.deliveryKey) {
        const next = r?.deliveries?.find(
          (d) => d.agentSessionId === m.agentSessionId && d.status === 'accepted',
        );
        if (
          !r ||
          !next ||
          next.key !== e.payload.deliveryKey ||
          canonicalJson(next.actor) !== canonicalJson(e.metadata.actor) ||
          canonicalJson(m.content) !== canonicalJson([{ type: 'text', text: next.content }])
        )
          invalid('delivery must consume the oldest pending message for this agent');
        r = { ...r, deliveries: r.deliveries!.map((d) => (d === next ? { ...d, status: 'delivered' } : d)) };
      }
      break;
    }
  }
  return r;
}

function reduceModelEvent(
  s: ProjectionState,
  e: Extract<
    RuntimeEvent,
    { type: 'message.assistant.added' | 'model.requested' | 'model.responded' | 'model.failed' }
  >,
  r: RunState | undefined,
  hash: Hash,
): RunState | undefined {
  switch (e.type) {
    case 'message.assistant.added': {
      const fact = { ...required(s.models, e.payload.requestId) };
      if (fact.status !== 'responded' || fact.assistantMessageId) invalid('assistant without response');
      if (
        canonicalJson(fact.response!.content) !== canonicalJson(e.payload.message.content) ||
        canonicalJson(fact.response!.structuredOutput) !== canonicalJson(e.payload.message.structuredOutput)
      )
        invalid('assistant content mismatch');
      fact.assistantMessageId = e.payload.message.id;
      s.models[e.payload.requestId] = fact;
      break;
    }
    case 'model.requested': {
      const request = e.payload.request;
      const step = required(s.steps, e.payload.stepId);
      if (step.kind !== 'model' || step.turnId !== request.turnId || step.status !== 'running')
        invalid('model step mismatch');
      if (s.indexes.activeModelByAgentSession[request.agentSessionId] !== undefined)
        invalid('model already in flight');
      const attempts = modelsFor(s, s.indexes.modelRequestIdsByCallGroup[request.callGroupId]);
      if (
        request.attempt !== attempts.length + 1 ||
        request.budget.reservedTotalTokens !== request.budget.estimatedInputTokens + request.maxOutputTokens
      )
        invalid('invalid model reservation/attempt');
      if (canonicalJson(request.binding) !== canonicalJson(request.responses.binding))
        invalid('request plan binding mismatch');
      if (request.context.surfaceSeq !== e.streamSeq - 2)
        invalid('model context does not match admission snapshot');
      const previous = attempts.at(-1);
      if (previous) {
        if (
          previous.status !== 'failed' ||
          request.retryOf !== previous.request.id ||
          request.agentSessionId !== previous.request.agentSessionId ||
          request.turnId !== previous.request.turnId
        )
          invalid('invalid model retry');
        const overflow = previous.failure?.code === 'context_overflow';
        const safeOverflow =
          overflow &&
          !someModels(
            s,
            s.indexes.modelRequestIdsByTurn[request.turnId],
            (model) => model.status === 'responded',
          );
        const currentResponsesView = responsesComparisonView(request.responses);
        const previousResponsesView = responsesComparisonView(previous.request.responses);
        const surface = s.surfaces[request.agentSessionId]!;
        const compacted =
          (surface.lastCompactionSeq ?? 0) > previous.request.context.surfaceSeq &&
          request.responses.decision.kind === 'reset' &&
          request.responses.decision.reason === 'compacted';
        const prunedAfterOverflow =
          overflow &&
          (surface.lastToolResultPruningSeq ?? 0) > previous.request.context.surfaceSeq &&
          (request.responses.prunedToolCallIds?.some(
            (id) =>
              surface.prunedToolCallIds?.includes(id) &&
              !previous.request.responses.prunedToolCallIds?.includes(id),
          ) ||
            request.responses.prunedToolImageCallIds?.some(
              (id) =>
                surface.prunedToolImageCallIds?.includes(id) &&
                !previous.request.responses.prunedToolImageCallIds?.includes(id),
            ) ||
            request.responses.prunedEmergencyToolCallIds?.some(
              (id) =>
                surface.prunedEmergencyToolCallIds?.includes(id) &&
                !previous.request.responses.prunedEmergencyToolCallIds?.includes(id),
            ));
        if (
          !safeOverflow &&
          !compacted &&
          !prunedAfterOverflow &&
          canonicalJson(currentResponsesView) !== canonicalJson(previousResponsesView)
        )
          invalid('ordinary retry must preserve request plan');
        if (
          !safeOverflow &&
          !compacted &&
          !prunedAfterOverflow &&
          (canonicalJson(request.context.selectedMessageIds) !==
            canonicalJson(previous.request.context.selectedMessageIds) ||
            request.maxOutputTokens !== previous.request.maxOutputTokens)
        )
          invalid('ordinary retry must preserve selected messages and output budget');
      }
      add(s.models, request.id, { request, stepId: step.id, requestedEventId: e.id, status: 'requested' });
      r = {
        ...r!,
        modelAttempts: r!.modelAttempts + 1,
        reservedTokens: r!.reservedTokens + request.budget.reservedTotalTokens,
      };
      const member = s.memberships[`${request.runId}:${request.agentSessionId}`];
      if (isLimited(member?.config.workerLimits?.maxTotalTokens))
        r = updateWorkerBudget(r, request.agentSessionId, (budget) => ({
          ...budget,
          reservedTokens: budget.reservedTokens + request.budget.reservedTotalTokens,
        }));
      break;
    }
    case 'model.responded':
    case 'model.failed': {
      const id = e.type === 'model.responded' ? e.payload.response.requestId : e.payload.requestId;
      const fact = { ...required(s.models, id) };
      if (fact.status !== 'requested' || fact.stepId !== e.payload.stepId)
        invalid('model already terminal or step mismatch');
      const observed =
        e.type === 'model.responded'
          ? e.payload.response.usage
          : (e.payload.chargedUsage ?? e.payload.error.usage);
      const usage = e.type === 'model.responded' || observed?.accuracy === 'reported' ? observed : undefined;
      if (e.type === 'model.responded') {
        const response = e.payload.response;
        const c = response.continuation;
        const plan = fact.request.responses;
        validateFinalResponse(response);
        if (
          c.sourceRequestId !== id ||
          c.epochId !== plan.epochId ||
          c.requestInputDigest !== plan.fullInputDigest ||
          c.configurationDigest !== plan.configurationDigest ||
          canonicalJson(c.binding) !== canonicalJson(plan.binding) ||
          c.outputDigest !== hash(c.outputItems.map((item) => item.value))
        )
          invalid('continuation mismatch');
        const calls = c.outputItems.flatMap((item, outputIndex) =>
          item.kind === 'function_call' ? [{ outputIndex, item: item.value }] : [],
        );
        if (
          calls.length !== response.toolCalls.length ||
          calls.some(
            (value, i) =>
              value.outputIndex !== response.toolCalls[i]!.outputIndex ||
              value.item.call_id !== response.toolCalls[i]!.providerCallId,
          ) ||
          new Set(calls.map((call) => call.item.call_id)).size !== calls.length
        )
          invalid('native call mismatch');
        for (const [i, native] of calls.entries()) {
          const proposal = response.toolCalls[i]!;
          if (native.item.name !== proposal.toolName) invalid('native tool name mismatch');
          if (proposal.arguments.kind === 'invalid') {
            if (native.item.arguments !== proposal.arguments.raw)
              invalid('native invalid arguments mismatch');
          } else {
            let args: unknown;
            try {
              args = JSON.parse(native.item.arguments);
            } catch {
              invalid('native arguments are not JSON');
            }
            if (canonicalJson(args) !== canonicalJson(proposal.arguments.value))
              invalid('native arguments mismatch');
          }
        }
        if (
          c.outputItems.some(
            (item) =>
              item.kind === 'reasoning' && ('content' in item.value || 'reasoning_text' in item.value),
          )
        )
          invalid('private reasoning is not a persisted public fact');
        fact.response = response;
        fact.respondedEventId = e.id;
        fact.status = 'responded';
      } else {
        fact.status = 'failed';
        fact.failure = e.payload.error;
        if (e.payload.unknownUsagePolicy) fact.unknownUsagePolicy = e.payload.unknownUsagePolicy;
        if (e.payload.retryAt) fact.retryAt = e.payload.retryAt;
        if (observed?.accuracy === 'estimated') fact.legacyEstimatedUsage = observed;
      }
      if (usage) fact.chargedUsage = usage;
      s.models[id] = fact;
      r = {
        ...r!,
        reservedTokens: r!.reservedTokens - fact.request.budget.reservedTotalTokens,
        chargedUsage: usage ? sumUsage(r!.chargedUsage, usage) : r!.chargedUsage,
      };
      const estimated = fact.legacyEstimatedUsage;
      const chargedEarlierInGroup =
        fact.unknownUsagePolicy === 'once_per_group' &&
        someModels(
          s,
          s.indexes.modelRequestIdsByCallGroup[fact.request.callGroupId],
          (prior) =>
            prior.request.id !== id &&
            prior.status === 'failed' &&
            !prior.chargedUsage &&
            prior.unknownUsagePolicy !== 'none',
        );
      const unknownTokens =
        fact.unknownUsagePolicy === 'none' || chargedEarlierInGroup
          ? 0
          : estimated
            ? estimated.inputTokens + estimated.outputTokens
            : fact.request.budget.reservedTotalTokens;
      const member = s.memberships[`${r.runId}:${fact.request.agentSessionId}`];
      if (isLimited(member?.config.workerLimits?.maxTotalTokens))
        r = updateWorkerBudget(r, fact.request.agentSessionId, (budget) => ({
          ...budget,
          reservedTokens: budget.reservedTokens - fact.request.budget.reservedTotalTokens,
          ...(usage
            ? { chargedUsage: sumUsage(budget.chargedUsage, usage) }
            : unknownTokens
              ? { unknownUsageTokens: (budget.unknownUsageTokens ?? 0) + unknownTokens }
              : {}),
        }));
      if (!usage) {
        const main = s.indexes.mainMembershipByRun[r.runId];
        const strict = [main, fact.request.agentSessionId].some((agent) =>
          isLimited(s.memberships[`${r!.runId}:${agent}`]?.config.limits.maxTotalTokens ?? 0),
        );
        r = {
          ...r,
          unknownUsageRequests: (r.unknownUsageRequests ?? 0) + 1,
          ...(strict && unknownTokens
            ? {
                unknownUsageTokens: (r.unknownUsageTokens ?? 0) + unknownTokens,
              }
            : {}),
        };
      }
      break;
    }
  }
  return r;
}

function reduceToolEvent(
  s: ProjectionState,
  e: Extract<
    RuntimeEvent,
    {
      type:
        | 'tool.call.requested'
        | 'tool.approval.requested'
        | 'tool.approval.resolved'
        | 'tool.call.started'
        | 'tool.call.completed'
        | 'tool.call.failed'
        | 'tool.call.outcome_unknown'
        | 'tool.call.reconciled'
        | 'tool.call.rejected'
        | 'tool.call.denied'
        | 'tool.call.settled';
    }
  >,
  r: RunState | undefined,
  hash: Hash,
): RunState | undefined {
  switch (e.type) {
    case 'tool.call.requested': {
      const p = e.payload;
      if (
        p.definition
          ? p.definition.name !== p.call.toolName || p.definition.version !== p.call.toolVersion
          : p.call.toolVersion !== 'unresolved'
      )
        invalid('tool definition snapshot mismatch');
      add(s.calls, p.call.id, {
        call: p.call,
        definition: p.definition,
        policyVersion: p.policyVersion,
        executionKey: p.executionKey,
        status: 'requested',
        attempts: [],
        runId: e.scope.runId,
        turnId: p.turnId,
        agentSessionId: e.scope.agentSessionId,
      });
      break;
    }
    case 'tool.approval.requested': {
      const request = e.payload.request;
      const call = required(s.calls, request.toolCallId);
      if (call.status !== 'requested') invalid('call cannot request approval');
      const asksOperator =
        call.definition?.source.kind === 'builtin' && call.definition.name === 'ask_operator';
      if (Boolean(request.operator) !== asksOperator) invalid('operator request does not match tool');
      const membership = s.memberships[`${call.runId}:${call.agentSessionId}`];
      const teamWorker = membership?.role === 'worker' && membership.teamMemberId !== undefined;
      const effectiveDeadline = teamWorker
        ? r!.deadlineAt
        : earlierDeadline(r!.deadlineAt, s.turns[call.turnId]?.deadlineAt);
      if (
        request.toolVersion !== call.call.toolVersion ||
        request.policyVersion !== call.policyVersion ||
        request.argumentsHash !== hash(call.call.arguments) ||
        (effectiveDeadline && Date.parse(request.expiresAt) > Date.parse(effectiveDeadline))
      )
        invalid('approval snapshot/deadline mismatch');
      add(s.approvals, request.approvalId, { request });
      s.calls[call.call.id] = {
        ...call,
        status: 'waiting_approval',
        approval: { status: 'pending', request },
      };
      break;
    }
    case 'tool.approval.resolved': {
      const decision = e.payload.decision;
      const approval = { ...required(s.approvals, decision.approvalId) };
      if (approval.decision || approval.request.toolCallId !== decision.toolCallId)
        invalid('approval already resolved or mismatched');
      const { operator } = approval.request;
      const { operatorResponse } = decision;
      if (
        operatorResponse &&
        (!operator ||
          !matchesOperatorResponse(operator, operatorResponse) ||
          decision.approved !== (operatorResponse.kind !== 'cancel'))
      )
        invalid('operator response does not match request');
      if (operator && !operatorResponse && (decision.approved || decision.decidedBy !== 'runtime'))
        invalid('operator request requires a response');
      if (decision.approved && Date.parse(e.occurredAt) >= Date.parse(approval.request.expiresAt))
        invalid('approval expired');
      const call = s.calls[decision.toolCallId]!;
      if (call.status !== 'waiting_approval') invalid('call is not waiting for approval');
      approval.decision = decision;
      s.approvals[decision.approvalId] = approval;
      s.calls[decision.toolCallId] = {
        ...call,
        approval: { status: decision.approved ? 'approved' : 'denied', request: approval.request, decision },
        status: 'requested',
      };
      break;
    }
    case 'tool.call.started': {
      const attempt = e.payload.attempt;
      const call = required(s.calls, attempt.toolCallId);
      const step = required(s.steps, attempt.stepId);
      if (
        !call.definition ||
        !['requested', 'retry_wait'].includes(call.status) ||
        call.approval?.status === 'denied' ||
        attempt.number !== call.attempts.length + 1 ||
        attempt.executionKey !== call.executionKey ||
        step.kind !== 'tool' ||
        step.status !== 'running' ||
        step.turnId !== call.turnId
      )
        invalid('invalid tool start');
      add(s.attempts, attempt.id, { status: 'running' });
      s.calls[call.call.id] = { ...call, status: 'running', attempts: [...call.attempts, attempt] };
      if (!call.attempts.length) r = { ...r!, toolCallsStarted: r!.toolCallsStarted + 1 };
      break;
    }
    case 'tool.call.completed':
    case 'tool.call.failed':
    case 'tool.call.outcome_unknown':
    case 'tool.call.reconciled': {
      const attemptId = e.payload.attemptId;
      const attempt = { ...required(s.attempts, attemptId) };
      const callId = s.indexes.callIdByAttempt[attemptId];
      const call = callId ? s.calls[callId] : undefined;
      if (
        !call ||
        (e.type !== 'tool.call.reconciled' && attempt.status !== 'running') ||
        (e.type === 'tool.call.reconciled' && attempt.status !== 'outcome_unknown')
      )
        invalid('invalid attempt observation');
      if ('toolCallId' in e.payload && e.payload.toolCallId !== call.call.id)
        invalid('attempt call mismatch');
      if (e.type === 'tool.call.completed' && e.payload.result.toolCallId !== call.call.id)
        invalid('attempt result mismatch');
      if (
        e.type === 'tool.call.outcome_unknown' &&
        e.payload.observation?.effect !== undefined &&
        e.payload.observation.effect !== 'unknown'
      )
        invalid('unknown attempt evidence has a known effect');
      const statuses = {
        'tool.call.completed': 'completed',
        'tool.call.failed': 'failed',
        'tool.call.outcome_unknown': 'outcome_unknown',
        'tool.call.reconciled': 'reconciled',
      } as const;
      attempt.status = statuses[e.type];
      attempt.observation = e.payload;
      if (e.type === 'tool.call.completed') attempt.result = e.payload.result;
      if (e.type === 'tool.call.failed') {
        attempt.error = e.payload.error;
        attempt.effect = e.payload.effect;
      }
      if (e.type === 'tool.call.reconciled') {
        attempt.reconciliation = e.payload.decision;
        if (e.payload.decision.kind === 'completed') attempt.result = e.payload.decision.result;
        if (e.payload.retryGranted) {
          const { retry } = required(s.memberships, `${call.runId}:${call.agentSessionId}`).config;
          if (
            e.payload.decision.kind !== 'not_applied' ||
            call.retryGranted ||
            call.attempts.length !== retry.toolMaxAttemptsPerCall ||
            ['completed', 'failed', 'interrupted'].includes(required(s.turns, call.turnId).status) ||
            r!.status === 'cancelling' ||
            isTerminalRunStatus(r!.status)
          )
            invalid('invalid manual tool retry grant');
        }
      }
      const retryAt = 'retryAt' in e.payload ? e.payload.retryAt : undefined;
      if (retryAt) attempt.retryAt = retryAt;
      s.attempts[attemptId] = attempt;
      s.calls[call.call.id] = {
        ...call,
        status:
          e.type === 'tool.call.outcome_unknown' ? 'outcome_unknown' : retryAt ? 'retry_wait' : 'requested',
        ...(retryAt ? { retryAt } : {}),
        ...(e.type === 'tool.call.failed'
          ? { lastFailure: { error: e.payload.error, effect: e.payload.effect } }
          : {}),
        ...(e.type === 'tool.call.reconciled' && e.payload.retryGranted ? { retryGranted: true } : {}),
        ...(e.type === 'tool.call.outcome_unknown'
          ? {
              unknownEvidence: {
                attemptId,
                reason: e.payload.reason,
                ...(e.payload.observation ? { observation: e.payload.observation } : {}),
              },
            }
          : {}),
      };
      r = {
        ...r!,
        unresolvedCallIds:
          e.type === 'tool.call.outcome_unknown'
            ? [...r!.unresolvedCallIds, call.call.id]
            : r!.unresolvedCallIds.filter((id) => id !== call.call.id),
      };
      break;
    }
    case 'tool.call.rejected':
    case 'tool.call.denied': {
      const call = required(s.calls, e.payload.toolCallId);
      if (!['requested', 'waiting_approval'].includes(call.status) || call.attempts.length)
        invalid('started call cannot be denied/rejected');
      break;
    }
    case 'tool.call.settled': {
      const result = e.payload.message.result;
      const call = required(s.calls, result.toolCallId);
      const disposition = result.unknownDisposition;
      if (
        call.status === 'settled' ||
        call.status === 'running' ||
        (call.status === 'outcome_unknown' && !disposition)
      )
        invalid('call cannot settle');
      if (disposition) {
        const membership = required(s.memberships, `${call.runId}:${call.agentSessionId}`);
        if (
          call.status !== 'outcome_unknown' ||
          result.effect !== 'unknown' ||
          result.outcome.status !== 'error' ||
          result.outcome.error.retryable ||
          (disposition === 'agent_first' && membership.config.retry.toolOutcomePolicy !== 'agent_first') ||
          (disposition === 'worker_stopped' &&
            (membership.role !== 'worker' ||
              !['failed', 'interrupted'].includes(required(s.turns, call.turnId).status)))
        )
          invalid('invalid unknown tool settlement');
      }
      const observation = call.attempts.length ? s.attempts[call.attempts.at(-1)!.id] : undefined;
      if (observation?.result && canonicalJson(observation.result) !== canonicalJson(result))
        invalid('settlement differs from observed result');
      if (result.outcome.status === 'success' && !observation?.result)
        invalid('success requires an observed result');
      if (
        result.effect === 'unknown' &&
        !disposition &&
        observation?.reconciliation?.kind !== 'abandon_unknown'
      )
        invalid('unknown outcome requires explicit risk acceptance');
      if (
        observation?.error &&
        (result.outcome.status === 'success' ||
          !('error' in result.outcome) ||
          canonicalJson(result.outcome.error) !== canonicalJson(observation.error) ||
          result.effect !== observation.effect) &&
        !(r!.status === 'cancelling' && result.outcome.status === 'cancelled' && result.effect === 'none')
      )
        invalid('failure settlement differs from observation');
      s.calls[call.call.id] = { ...call, result, status: 'settled' };
      // Notifications count once at durable delivery. Poll identifiers and
      // timestamps are not progress; only changed output or state is.
      if (
        result.outcome.status === 'success' &&
        !['team_notify_parent', 'team_wait'].includes(call.call.toolName)
      ) {
        const { toolName, arguments: args } = call.call;
        const { data, content } = result.outcome;
        progressForWorker(s, call.turnId, e.occurredAt, () =>
          hash(toolName === 'read_process' ? [toolName, content] : [toolName, args, data ?? content]),
        );
      }
      r = { ...r!, unresolvedCallIds: r!.unresolvedCallIds.filter((id) => id !== call.call.id) };
      break;
    }
  }
  return r;
}

function reduceSurfaceEvent(
  s: ProjectionState,
  e: Extract<RuntimeEvent, { type: 'surface.compacted' }>,
  r: RunState | undefined,
): RunState | undefined {
  const agentSessionId = e.scope.agentSessionId;
  const surface = s.surfaces[agentSessionId]!;
  const activeTurn = s.indexes.activeTurnByAgentSession[agentSessionId];
  const stepPrefix = e.payload.compaction.boundary === 'step_prefix';
  if (
    s.agentSessions[agentSessionId]!.status !== 'open' ||
    surface.pendingRequestIds.length ||
    surface.groups.some((group) => !group.complete) ||
    (!stepPrefix &&
      activeTurn &&
      (someModels(s, s.indexes.modelRequestIdsByTurn[activeTurn], (model) => model.status === 'responded') ||
        s.indexes.callIdsByTurn[activeTurn]?.length))
  )
    throw new RuntimeError('RUN_BLOCKED', 'Compaction requires a safe Turn boundary');
  if (!stepPrefix) {
    const replaced = new Set(e.payload.compaction.replacedMessageIds);
    for (const { active, message } of surface.items) {
      if (active && replaced.has(message.id) && liveTurn(required(s.turns, message.turnId).status))
        throw new RuntimeError('RUN_BLOCKED', 'Compaction must cover ended Turns only');
    }
  }
  return r;
}

function validateRelations(s: ProjectionState, e: RuntimeEvent): void {
  const scope = e.scope;
  if (
    (e.type === 'workspace.created' && e.payload.workspace.id !== scope.workspaceId) ||
    (e.type === 'session.created' && e.payload.session.id !== e.scope.sessionId) ||
    (e.type === 'agent_session.created' && e.payload.agentSession.id !== e.scope.agentSessionId) ||
    (e.type === 'run.created' && e.payload.runId !== e.scope.runId)
  )
    invalid('aggregate identity mismatch');
  const closing = ['workspace.archived', 'session.archived', 'agent_session.archived'].includes(e.type);
  if (
    e.type !== 'workspace.created' &&
    (!s.workspaces[scope.workspaceId] || (!closing && s.workspaces[scope.workspaceId]!.status !== 'open'))
  )
    invalid('workspace unavailable');
  if ('sessionId' in scope && scope.sessionId && e.type !== 'session.created') {
    const session = required(s.sessions, scope.sessionId);
    if (session.workspaceId !== scope.workspaceId || (!closing && session.status !== 'open'))
      invalid('session route mismatch');
  }
  if ('runId' in scope && scope.runId && e.type !== 'run.created') {
    const run = required(s.runs, scope.runId);
    if (run.workspaceId !== scope.workspaceId || run.sessionId !== scope.sessionId)
      invalid('run route mismatch');
  }
  if (scope.kind === 'agent_session') {
    const agent = required(s.agents, scope.agentId);
    if (agent.workspaceId !== scope.workspaceId) invalid('agent workspace mismatch');
    if (e.type !== 'agent_session.created') {
      const a = required(s.agentSessions, scope.agentSessionId);
      if (a.agentId !== scope.agentId || !ownerAllowsRoute(a.owner, scope)) invalid('owner route mismatch');
      if ('runId' in scope && scope.runId && !s.memberships[`${scope.runId}:${a.id}`])
        invalid('missing run membership');
    }
  }
  for (const value of Object.values(e.payload)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entity = value as Record<string, unknown>;
    for (const field of ['workspaceId', 'sessionId', 'runId', 'agentId', 'agentSessionId'] as const) {
      if (field in entity && field in scope && entity[field] !== scope[field as keyof typeof scope])
        invalid(`${field} payload mismatch`);
    }
    if (scope.kind === 'agent_session' && typeof entity.turnId === 'string' && e.type !== 'turn.queued')
      checkTurnRoute(s, entity.turnId, e);
    if (scope.kind === 'agent_session' && typeof entity.toolCallId === 'string')
      checkCallRoute(s, entity.toolCallId, e);
  }
  if (scope.kind === 'agent_session') {
    if ('stepId' in e.payload && typeof e.payload.stepId === 'string')
      checkTurnRoute(s, required(s.steps, e.payload.stepId).turnId, e);
    if ('toolCallId' in e.payload && typeof e.payload.toolCallId === 'string')
      checkCallRoute(s, e.payload.toolCallId, e);
    if ('attemptId' in e.payload && typeof e.payload.attemptId === 'string') {
      const attemptId = e.payload.attemptId;
      const callId = s.indexes.callIdByAttempt[attemptId];
      const call = callId ? s.calls[callId] : undefined;
      if (!call) invalid('missing attempt');
      checkCallRoute(s, call.call.id, e);
    }
  }
}
function checkTurnRoute(s: ProjectionState, id: string, e: RuntimeEvent): void {
  const turn = required(s.turns, id);
  if (
    e.scope.kind === 'agent_session' &&
    (turn.agentSessionId !== e.scope.agentSessionId || turn.runId !== e.scope.runId)
  )
    invalid('Turn route mismatch');
}
function checkCallRoute(s: ProjectionState, id: string, e: RuntimeEvent): void {
  const call = required(s.calls, id);
  if (
    e.scope.kind === 'agent_session' &&
    (call.agentSessionId !== e.scope.agentSessionId || call.runId !== e.scope.runId)
  )
    invalid('ToolCall route mismatch');
}
function guardExecution(s: ProjectionState, e: RuntimeEvent, r: RunState): void {
  if (
    isTerminalRunStatus(r.status) &&
    ![
      'tool.call.reconciled',
      'tool.call.settled',
      'agent_session.archived',
      'tool.approval.resolved',
    ].includes(e.type)
  )
    invalid('terminal Run only permits reconciliation');
  if (
    ['model.responded', 'message.assistant.added', 'tool.call.requested'].includes(e.type) &&
    !acceptsModelResponse(r.status)
  )
    invalid('cancellation guard');
  if (
    ['step.started', 'model.requested', 'tool.call.started', 'turn.started'].includes(e.type) &&
    r.status !== 'running'
  )
    invalid('run cannot schedule');
  if (e.type === 'tool.call.started') {
    const isMultiMemberTeam = (s.teams[r.runId]?.members.length ?? 0) > 1;
    const call = s.calls[e.payload.attempt.toolCallId];
    if (
      r.unresolvedCallIds.some((id) => {
        const blocked = s.calls[id];
        return (
          (!isMultiMemberTeam || blocked?.turnId === call?.turnId) &&
          (!blocked || !call || !canRunAlongsideBlockedTool(call, blocked))
        );
      })
    )
      invalid('unknown tool outcome blocks new scheduling');
  }
  if (e.type === 'turn.resumed' && r.status !== 'paused' && r.status !== 'running')
    invalid('run cannot resume Turn');
  if (e.type === 'turn.queued' && r.status !== 'created' && r.status !== 'running')
    invalid('run cannot queue');
  if (
    e.type === 'model.requested' &&
    someCalls(
      s,
      s.indexes.pendingCallIdsByAgentSession[e.scope.agentSessionId],
      (call) => call.status !== 'settled',
    )
  )
    invalid('pending tools');
  const turnId =
    'turnId' in e.payload ? e.payload.turnId : 'message' in e.payload ? e.payload.message.turnId : undefined;
  if (typeof turnId === 'string' && e.type !== 'turn.queued') {
    const turn = required(s.turns, turnId);
    if (
      e.scope.kind === 'agent_session' &&
      (turn.agentSessionId !== e.scope.agentSessionId || turn.runId !== e.scope.runId)
    )
      invalid('turn route mismatch');
  }
}
function validateBatch(s: ProjectionState, events: readonly RuntimeEvent[]): void {
  for (const e of events) {
    if (e.type === 'session.created' && s.indexes.mainBindingBySession[e.scope.sessionId] === undefined)
      invalid('session missing main binding in batch');
    if (
      e.type === 'workspace.archived' &&
      (s.indexes.agentSessionIdsByWorkspace[e.scope.workspaceId] ?? []).some(
        (id) => s.agentSessions[id]!.status === 'open',
      )
    )
      invalid('Workspace archive must archive remaining Agent Sessions');
    if (
      e.type === 'model.requested' &&
      !events.some((event) => event.type === 'step.started' && event.payload.step.id === e.payload.stepId)
    )
      invalid('model start missing Step in batch');
    if (
      e.type === 'tool.call.started' &&
      !events.some(
        (event) => event.type === 'step.started' && event.payload.step.id === e.payload.attempt.stepId,
      )
    )
      invalid('tool start missing Step in batch');
    if (e.type === 'model.responded') {
      const model = s.models[e.payload.response.requestId]!;
      if (!model.assistantMessageId || s.steps[model.stepId]!.status !== 'completed')
        invalid('response missing assistant or completed Step in batch');
    }
    if (e.type === 'model.failed' && s.steps[e.payload.stepId]!.status !== 'failed')
      invalid('model failure missing failed Step');
    if (e.type === 'message.assistant.added' && e.payload.message.toolCalls.some((call) => !s.calls[call.id]))
      invalid('assistant missing tool requests in batch');
    if (
      e.type === 'turn.queued' &&
      !events.some(
        (event) =>
          event.type === 'message.user.added' &&
          event.payload.message.id === e.payload.inputMessageId &&
          event.payload.message.turnId === e.payload.turnId,
      )
    )
      invalid('turn missing input in batch');
    if (e.type === 'run.created' && s.indexes.mainMembershipByRun[e.scope.runId] === undefined)
      invalid('run missing membership in batch');
    if (e.type === 'run.created') {
      const team = s.teams[e.scope.runId];
      if (
        team &&
        (team.members.length !== team.tasks.length + 1 ||
          team.members.length !== s.indexes.membershipIdsByRun[team.runId]?.length)
      )
        invalid('team admission must attach the entire roster');
    }
    if (e.type === 'run.team.planned' && !e.payload.staged) {
      const team = s.teams[e.scope.runId];
      const nonSearchMemberships = (s.indexes.membershipIdsByRun[e.scope.runId] ?? []).filter(
        (id) => s.memberships[id]?.searchBranchId === undefined,
      );
      const plannerOffset = nonSearchMemberships.filter((id) => {
        const membership = s.memberships[id];
        return membership?.role === 'worker' && membership.teamMemberId === undefined;
      }).length;
      if (
        !team ||
        (team.plan?.decision === 'team' &&
          (team.members.length !== team.tasks.length + 1 ||
            nonSearchMemberships.length !== team.members.length + plannerOffset))
      )
        invalid('team admission must attach the entire roster');
    }
    if (e.type === 'tool.call.completed' || e.type === 'tool.call.failed') {
      const attemptId = e.payload.attemptId;
      const call = s.calls[s.indexes.callIdByAttempt[attemptId]!]!;
      const attempt = call.attempts.find((a) => a.id === attemptId)!;
      const retry = e.type === 'tool.call.failed' && e.payload.retryAt;
      if (
        s.steps[attempt.stepId]!.status !== (e.type === 'tool.call.completed' ? 'completed' : 'failed') ||
        (!retry && call.status !== 'settled')
      )
        invalid('tool observation missing settlement/Step boundary');
    }
    if (
      (e.type === 'tool.call.denied' || e.type === 'tool.call.rejected') &&
      s.calls[e.payload.toolCallId]!.status !== 'settled'
    )
      invalid('denied/rejected call missing settlement');
    if (
      e.type === 'tool.call.reconciled' &&
      e.payload.decision.kind !== 'not_applied' &&
      s.calls[e.payload.toolCallId]!.status !== 'settled'
    )
      invalid('terminal reconciliation must settle the call');
    if (isTerminalRunEventType(e.type)) {
      for (const id of s.indexes.agentSessionIdsByOwner[`run:${e.stream.id}`] ?? [])
        if (s.agentSessions[id]!.status !== 'archived')
          invalid('run-owned stream must archive in terminal batch');
    }
    if (e.type === 'session.archived')
      for (const id of s.indexes.agentSessionIdsByOwner[`session:${e.scope.sessionId}`] ?? [])
        if (s.agentSessions[id]!.status !== 'archived') invalid('session-owned stream must archive');
  }
}

function runsFor(s: ProjectionState, ids: readonly string[] | undefined): Run[] {
  return (ids ?? []).map((id) => s.runs[id]).filter((run): run is Run => run !== undefined);
}

function turnsFor(s: ProjectionState, ids: readonly string[] | undefined): Turn[] {
  return (ids ?? []).map((id) => s.turns[id]).filter((turn): turn is Turn => turn !== undefined);
}

function modelsFor(s: ProjectionState, ids: readonly string[] | undefined): ModelFact[] {
  return (ids ?? []).map((id) => s.models[id]).filter((model): model is ModelFact => model !== undefined);
}

function someRuns(
  s: ProjectionState,
  ids: readonly string[] | undefined,
  predicate: (run: Run) => boolean,
): boolean {
  return runsFor(s, ids).some(predicate);
}

function someTurns(
  s: ProjectionState,
  ids: readonly string[] | undefined,
  predicate: (turn: Turn) => boolean,
): boolean {
  return turnsFor(s, ids).some(predicate);
}

function someModels(
  s: ProjectionState,
  ids: readonly string[] | undefined,
  predicate: (model: ModelFact) => boolean,
): boolean {
  return modelsFor(s, ids).some(predicate);
}

function someCalls(
  s: ProjectionState,
  ids: readonly string[] | undefined,
  predicate: (call: ExecutionFact) => boolean,
): boolean {
  return (ids ?? []).some((id) => {
    const call = s.calls[id];
    return call !== undefined && predicate(call);
  });
}

function checkLimits(s: ProjectionState, runId: string, r: RunState, e: RuntimeEvent): void {
  if (!['step.started', 'model.requested', 'tool.call.started'].includes(e.type)) return;
  const mainAgentSessionId = s.indexes.mainMembershipByRun[runId];
  const config = s.memberships[`${runId}:${mainAgentSessionId}`]!.config;
  const l = config.limits;
  const isMultiMemberTeam = (s.teams[runId]?.members.length ?? 0) > 1;
  const hasActiveSearch = s.searches[runId]?.some((search) => search.status === 'running') ?? false;
  if (
    (isLimited(l.maxSteps) && r.stepsStarted > l.maxSteps) ||
    (isLimited(l.maxModelAttempts) && r.modelAttempts > l.maxModelAttempts) ||
    (isLimited(l.maxToolCalls) && r.toolCallsStarted > l.maxToolCalls) ||
    (isLimited(l.maxTotalTokens) && r.reservedTokens + settledModelTokens(r) > l.maxTotalTokens)
  ) {
    if (isMultiMemberTeam || hasActiveSearch)
      throw new RuntimeError('RUN_BUDGET_EXCEEDED', 'run limit exceeded');
    invalid('run limit exceeded');
  }
  if (r.deadlineAt && Date.parse(e.occurredAt) >= Date.parse(r.deadlineAt)) {
    if (isMultiMemberTeam || hasActiveSearch)
      throw new RuntimeError('RUN_BUDGET_EXCEEDED', 'run deadline exceeded');
    invalid('run deadline exceeded');
  }
  const turnId =
    e.type === 'step.started'
      ? e.payload.step.turnId
      : e.type === 'model.requested'
        ? e.payload.request.turnId
        : e.type === 'tool.call.started'
          ? s.calls[e.payload.attempt.toolCallId]?.turnId
          : undefined;
  const turnDeadlineAt = turnId ? s.turns[turnId]?.deadlineAt : undefined;
  const branch = e.type === 'model.requested' && s.memberships[`${runId}:${e.scope.agentSessionId}`];
  if (e.type === 'model.requested' && branch) {
    const max = branch.config.workerLimits?.maxTotalTokens;
    const worker = r.workerBudgets?.[e.scope.agentSessionId];
    if (worker && isLimited(max) && worker.reservedTokens + settledModelTokens(worker) > max)
      throw new BudgetError(
        'RUN_BUDGET_EXCEEDED',
        modelTokenBudget(worker, max, worker.reservedTokens, 'worker'),
      );
  }
  if (
    branch &&
    branch.searchBranchId !== undefined &&
    isLimited(branch.config.limits.maxTotalTokens) &&
    (!isLimited(l.maxTotalTokens) || branch.config.limits.maxTotalTokens < l.maxTotalTokens) &&
    r.reservedTokens + settledModelTokens(r) > branch.config.limits.maxTotalTokens
  )
    throw new RuntimeError('RUN_BUDGET_EXCEEDED', 'search token limit exceeded');
  if (turnDeadlineAt && Date.parse(e.occurredAt) >= Date.parse(turnDeadlineAt)) {
    if (isMultiMemberTeam || hasActiveSearch)
      throw new RuntimeError('RUN_BUDGET_EXCEEDED', 'subagent deadline exceeded');
    invalid('subagent deadline exceeded');
  }
  if (e.type === 'model.requested' && e.payload.request.attempt > config.retry.modelMaxAttemptsPerCall)
    invalid('model attempt limit');
  if (e.type === 'tool.call.started') {
    const call = required(s.calls, e.payload.attempt.toolCallId);
    const toolLimit = call.retryGranted
      ? required(s.memberships, `${call.runId}:${call.agentSessionId}`).config.retry.toolMaxAttemptsPerCall +
        1
      : config.retry.toolMaxAttemptsPerCall;
    if (e.payload.attempt.number > toolLimit) invalid('tool attempt limit');
  }
}
function responsesComparisonView(plan: PersistedResponsesHistoryPlan): PersistedResponsesHistoryPlan {
  const { initialSystemPrompt: _initialSystemPrompt, initialBackground: _initialBackground, ...rest } = plan;
  return rest;
}

function validateFinalResponse(response: ModelResponse): void {
  if (response.turnDisposition !== 'final') return;
  if (response.finishReason !== 'stop') invalid('final response must stop normally');
  if (response.toolCalls.length) invalid('final response cannot request tools');
  const hasContent = response.content.some((part) => part.type !== 'text' || part.text.trim().length > 0);
  if (!hasContent && response.structuredOutput === undefined) invalid('final response must contain content');
  const phases = response.continuation.outputItems
    .filter((item) => item.kind === 'message')
    .map((item) => item.value.phase);
  if (phases.includes('commentary') && !phases.includes('final_answer'))
    invalid('final response must include final_answer phase');
}

function sumUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    accuracy: a.accuracy === 'estimated' || b.accuracy === 'estimated' ? 'estimated' : 'reported',
    cachedInputTokens: (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0),
    ...(a.cacheWriteInputTokens !== undefined || b.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: (a.cacheWriteInputTokens ?? 0) + (b.cacheWriteInputTokens ?? 0) }
      : {}),
    reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
  };
}

function matchesTerminalUsage(s: ProjectionState, run: RunState, usage: Usage): boolean {
  const zero: Usage = { inputTokens: 0, outputTokens: 0, accuracy: 'reported' };
  const expected = canonicalJson(sumUsage(zero, usage));
  let projected = sumUsage(zero, run.chargedUsage);
  if (expected === canonicalJson(projected)) return true;
  if (usage.accuracy !== 'estimated') return false;
  for (const membershipId of s.indexes.membershipIdsByRun[run.runId] ?? []) {
    const { agentSessionId } = s.memberships[membershipId]!;
    for (const model of modelsFor(s, s.indexes.modelRequestIdsByAgentSession[agentSessionId])) {
      if (model.request.runId === run.runId && model.legacyEstimatedUsage)
        projected = sumUsage(projected, model.legacyEstimatedUsage);
    }
  }
  return expected === canonicalJson(projected);
}
function liveTurn(status: string): boolean {
  return ['queued', 'running', 'paused'].includes(status);
}
function required<T>(map: Record<string, T>, id: string): T {
  const value = map[id];
  if (!value) invalid(`missing reference ${id}`);
  return value;
}
function add<T>(map: Record<string, T>, id: string, value: T): void {
  if (map[id]) invalid(`duplicate entity ${id}`);
  map[id] = value;
}
function invalid(message: string): never {
  throw new RuntimeError('INVALID_TRANSITION', message);
}

function failedDelivery({ code, message }: { code: string; message: string }) {
  if (code === 'COMPLETION_BLOCKED' || code === 'TOOL_NO_PROGRESS') return 'blocked' as const;
  if (code === 'COMPLETION_UNVERIFIED') {
    if (message === 'edited_verification_failed') return 'partial' as const;
    if (message !== 'verification_failed') return 'unverified' as const;
  }
  return 'failed' as const;
}
