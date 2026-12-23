import {
  agentExecutionRole,
  DEFAULT_SESSION_EXPORT_LIMIT,
  DEFAULT_SESSION_LIST_LIMIT,
  eventPositionCodec,
  MAX_SESSION_EXPORT_LIMIT,
  MAX_SESSION_LIST_LIMIT,
  isTodoStatus,
  isEventPosition,
  modelReasoningSummary,
  nonTerminalRunStatuses,
  RuntimeError,
  streamKey,
  terminalRunStatuses,
} from '@saturn-universe/core';
import type {
  AdmissionSnapshot,
  AdmissionState,
  AgentResult,
  AgentSessionId,
  ApprovalId,
  AssistantMessage,
  ContextStateSnapshot,
  ExecutionEnvironment,
  ModelAttemptState,
  ModelResponse,
  JsonValue,
  RuntimeCommand,
  HostCommand,
  RunState,
  RunConfig,
  RunId,
  RuntimeEvent,
  SessionDetails,
  SessionId,
  SessionExportPage,
  SessionExportRecord,
  SessionHistoryMessage,
  SessionHistoryPage,
  SessionListItem,
  SessionSurface,
  Usage,
  SessionUsageBucket,
  SessionUsageSummary,
  SettledToolExecution,
  SettledToolExecutionPage,
  Turn,
  Step,
  EventDataMap,
  TeamPlanState,
  TodoItem,
  ToolDefinition,
  ToolApprovalState,
  ToolCallId,
  ToolExecutionQuery,
  ToolOutcome,
  TurnId,
} from '@saturn-universe/core';
import type { ProjectionState } from '@saturn-universe/projections';
import type { Database, ReadDatabase, Row } from './driver.js';
import { sessionClocks } from './archive-context.js';

export function readRecoverableRuns(db: Database, generation: number): readonly RunId[] {
  const statuses = terminalRunStatuses.map(() => '?').join(', ');
  return db
    .prepare(`SELECT run_id FROM runs WHERE generation=? AND status NOT IN (${statuses})`)
    .all(generation, ...terminalRunStatuses)
    .map((row) => row.run_id as RunId);
}

export function readRunDependencies(
  db: Database,
  state: ProjectionState,
  generation: number,
  inFlight: readonly RunId[],
) {
  const configs = new Map<string, RunConfig>();
  const tools: ToolDefinition[] = [];
  const include = (runId: string, agentSessionId: string) => {
    const key = `${runId}:${agentSessionId}`;
    configs.set(key, found(state.memberships[key]).config);
  };
  const statuses = nonTerminalRunStatuses.map(() => '?').join(', ');
  const runs = db
    .prepare(
      `
    SELECT run_id FROM run_states WHERE generation=? AND status IN (${statuses})
    UNION SELECT value FROM json_each(?)
  `,
    )
    .all(generation, ...nonTerminalRunStatuses, JSON.stringify(inFlight));
  const members = db.prepare('SELECT agent_session_id FROM run_agents WHERE generation=? AND run_id=?');
  for (const { run_id } of runs)
    for (const { agent_session_id } of members.all(generation, run_id!))
      include(String(run_id), String(agent_session_id));

  const calls = db
    .prepare(
      `
    SELECT c.tool_call_id FROM tool_calls c WHERE c.generation=? AND c.status<>'settled'
    AND (c.status='outcome_unknown' OR EXISTS (
      SELECT 1 FROM tool_approvals a WHERE a.generation=c.generation
      AND a.tool_call_id=c.tool_call_id AND a.status IN ('pending','approved')
    ))
  `,
    )
    .all(generation);
  for (const { tool_call_id } of calls) {
    const call = found(state.calls[String(tool_call_id)]);
    if (call.definition) tools.push(call.definition);
  }

  // A continuation consumes its failed Run's checkpoint in the same commit that attaches
  // the new main Agent. The dependency then moves to that Run's live membership.
  const checkpoints = db
    .prepare(
      `
    SELECT e.run_id FROM events_decoded e JOIN run_states r ON r.run_id=e.run_id
    WHERE r.generation=? AND r.status='failed' AND e.event_type='run.failed'
    AND e.position<=? AND json_type(e.payload_json, '$.error.checkpoint')='object'
    AND e.run_id NOT IN (
      SELECT json_extract(config_json, '$.checkpoint.sourceRunId') FROM run_agents
      WHERE generation=? AND json_type(config_json, '$.checkpoint.sourceRunId')='text'
    )
  `,
    )
    .all(generation, BigInt(state.through), generation);
  for (const { run_id } of checkpoints) {
    const id = String(run_id);
    include(id, found(state.indexes.mainMembershipByRun[id]));
  }
  return { configs: [...configs.values()], tools };
}
type TurnTerminal = EventDataMap['turn.paused' | 'turn.completed' | 'turn.failed' | 'turn.interrupted'];
export interface RunDetails extends RunState {
  readonly startedAt?: string;
  readonly turns: readonly Turn[];
  readonly steps: readonly Step[];
  readonly turnResults: Readonly<Record<string, TurnTerminal>>;
  readonly tools: readonly (ProjectionState['calls'][string] & { readonly memberId?: string })[];
  readonly error?: { readonly code: string; readonly diagnosticId: string; readonly message?: string };
}

type ProgressMemberCache = {
  generation: number;
  membershipIds: readonly string[] | undefined;
  attached: ReadonlyMap<AgentSessionId, string>;
  teamMembers: ProjectionState['teams'][string]['members'] | undefined;
  planner: AgentSessionId | undefined;
  searches: ProjectionState['searches'][string] | undefined;
  view: {
    revision: number;
    memberBySession: ReadonlyMap<AgentSessionId, string>;
    activeMembers: ReadonlyMap<AgentSessionId, string>;
  };
};

// The worker serializes only the requested view. Indexed lists select keys, then reuse
// already validated projection facts; Context is assembled within the same dispatch.
export function createProjectionReaders(
  db: Database,
  current: () => { state: ProjectionState; generation: number },
  displayTitle?: (id: string) => string | undefined,
) {
  const progressMembers = new Map<RunId, ProgressMemberCache>();
  let progressRevision = 0;

  function progressState(id: RunId, known?: number) {
    const { state, generation } = current();
    const run = found(state.runStates[id]);
    const membershipIds = state.indexes.membershipIdsByRun[id];
    const teamMembers = state.teams[id]?.members;
    const planner = state.teams[id]?.plan?.plannerAgentSessionId;
    const searches = state.searches[id];
    let entry = progressMembers.get(id);
    if (entry?.generation !== generation) entry = undefined;
    if (
      !entry ||
      entry.membershipIds !== membershipIds ||
      entry.teamMembers !== teamMembers ||
      entry.planner !== planner ||
      entry.searches !== searches
    ) {
      // Run membership is append-only within a generation. Reuse the existing
      // identities when team activity changes or another AgentSession is attached.
      const attached = new Map(entry?.attached);
      for (const key of membershipIds?.slice(entry?.membershipIds?.length ?? 0) ?? []) {
        const { agentSessionId, teamMemberId, searchBranchId, role, config } = found(state.memberships[key]);
        const memberId =
          teamMemberId ??
          searchBranchId ??
          (role === 'main' ? 'main' : config.modeRef === 'planner@1' ? 'planner' : undefined);
        if (memberId) attached.set(agentSessionId, memberId);
      }
      const memberBySession = new Map(attached);
      const activeMembers = new Map<AgentSessionId, string>();
      const main = state.indexes.mainMembershipByRun[id];
      if (main) activeMembers.set(main as AgentSessionId, 'main');
      for (const member of teamMembers ?? []) {
        memberBySession.set(member.agentSessionId, member.id);
        if (member.status === 'running' || member.status === 'paused')
          activeMembers.set(member.agentSessionId, member.id);
      }
      if (planner && !memberBySession.has(planner)) memberBySession.set(planner, 'planner');
      for (const search of searches ?? [])
        for (const branch of search.branches) memberBySession.set(branch.agentSessionId, branch.branchId);
      entry = {
        generation,
        membershipIds,
        attached,
        teamMembers,
        planner,
        searches,
        view: { revision: ++progressRevision, memberBySession, activeMembers },
      };
    }
    progressMembers.delete(id);
    progressMembers.set(id, entry);
    if (progressMembers.size > 256) progressMembers.delete(progressMembers.keys().next().value!);
    return { run, head: state.through, members: known === entry.view.revision ? undefined : entry.view };
  }

  const surface = (key: AgentSessionId): SessionSurface => {
    const { state, generation } = current();
    const { requests: _requests, requestedCallIds: _requestedCallIds, ...view } = found(state.surfaces[key]);
    return { ...view, generation };
  };
  const turns = (runId: RunId) => {
    const { state, generation } = current();
    return (
      db
        // Start with this Run's memberships so the (generation, agent_session_id,
        // ordinal) index can serve the lookup without scanning all historical Turns.
        .prepare(
          `SELECT t.turn_id FROM run_agents r CROSS JOIN turns t
        ON t.generation=r.generation AND t.agent_session_id=r.agent_session_id
        WHERE r.generation=? AND r.run_id=? AND t.run_id=r.run_id
        ORDER BY t.ordinal, t.turn_id`,
        )
        .all(generation, runId)
        .map((row) => found(state.turns[String(row.turn_id)]))
    );
  };
  // The projection already tracks these IDs. A progress poll should not
  // prepare two additional statements per member of a large team.
  const steps = (id: TurnId) => {
    const { state } = current();
    return (state.indexes.stepIdsByTurn[id] ?? [])
      .map((key) => found(state.steps[key]))
      .sort((a, b) => a.ordinal - b.ordinal);
  };
  const calls = (turnId: TurnId, pending: boolean) => {
    const { state } = current();
    found(state.turns[turnId]);
    const index = pending ? state.indexes.pendingCallIdsByTurn : state.indexes.callIdsByTurn;
    return (index[turnId] ?? [])
      .map((key) => found(state.calls[key]))
      .sort((a, b) => a.call.callIndex - b.call.callIndex);
  };
  return {
    surface,
    run: (id: RunId) => found(current().state.runStates[id]),
    progressState,
    pendingApprovals(id: RunId) {
      const { state } = current();
      return (state.indexes.pendingCallIdsByRun[id] ?? [])
        .map((callId) => found(state.calls[callId]))
        .filter(({ approval }) => approval?.status === 'pending');
    },
    resumePreference(id: RunId, related?: TurnId): 'automatic' | 'deferred' | null {
      const { state } = current();
      const blocked = found(state.runStates[id]).blockedTurnIds;
      const sessions = blocked
        .filter((turnId) => related === undefined || turnId === related)
        .map((turnId) => found(state.turns[turnId]).agentSessionId);
      if (!sessions.length) return null;
      // Early approvals belong to the Turn's current pause, even if they precede the Run pause.
      const resolution = db
        .prepare(
          `
        SELECT resolution.event_type, resolution.payload_json FROM events_decoded AS resolution
        WHERE resolution.run_id = ?
          AND (
            (resolution.event_type IN ('tool.approval.resolved', 'tool.call.reconciled')
             AND resolution.agent_session_id IN (SELECT value FROM json_each(?)))
            OR (? = 1 AND resolution.event_type = 'run.resumed'
                AND json_extract(resolution.payload_json, '$.reason') = 'user')
          )
          AND resolution.position > (
            SELECT MAX(pause.position) FROM events AS pause
            WHERE pause.run_id = resolution.run_id
              AND pause.agent_session_id IN (SELECT value FROM json_each(?))
              AND (resolution.agent_session_id IS NULL OR pause.agent_session_id = resolution.agent_session_id)
              AND pause.event_type = 'turn.paused'
          )
        ORDER BY resolution.position DESC LIMIT 1
      `,
        )
        .get(id, JSON.stringify(sessions), related ? 1 : 0, JSON.stringify(sessions));
      if (!resolution) return null;
      return resolution.event_type === 'tool.approval.resolved' &&
        JSON.parse(String(resolution.payload_json)).deferResume === true
        ? 'deferred'
        : 'automatic';
    },
    team(id: RunId) {
      const { state } = current();
      found(state.runs[id]);
      return state.teams[id] ?? null;
    },
    searches(id: RunId) {
      const { state } = current();
      found(state.runs[id]);
      return state.searches[id] ?? [];
    },
    turn: (id: TurnId) => found(current().state.turns[id]),
    turns,
    ownedAgentSessions(id: RunId) {
      const { state, generation } = current();
      return db
        .prepare(
          "SELECT agent_session_id FROM agent_sessions WHERE generation=? AND owner_kind='run' AND owner_run_id=?",
        )
        .all(generation, id)
        .map((row) => found(state.agentSessions[String(row.agent_session_id)]));
    },
    call: (id: ToolCallId) => found(current().state.calls[id]),
    callsById(ids: readonly ToolCallId[]) {
      const { state } = current();
      return ids.map((id) => found(state.calls[id]));
    },
    // Seek through active and superseded results. Decode only call metadata for
    // this window, never the result or the full session projection.
    resultIndex(agentSessionId: AgentSessionId, beforeSeq: number, beforePart: number) {
      const rows = db
        .prepare(
          `SELECT m.order_seq,m.order_part,c.tool_call_id,
          json_extract(c.call_json,'$.toolName') AS tool,
          substr(json_extract(c.call_json,'$.arguments.value.path'),1,241) AS path
         FROM session_messages m INDEXED BY retained_tool_messages
         CROSS JOIN tool_calls_decoded c ON c.generation=m.generation AND c.result_message_id=m.message_id
         WHERE m.generation=? AND m.agent_session_id=? AND m.role='tool'
           AND (m.order_seq,m.order_part)<(?,?)
           AND c.agent_session_id=m.agent_session_id AND c.status='settled'
         ORDER BY m.order_seq DESC,m.order_part DESC LIMIT 513`,
        )
        .all(current().generation, agentSessionId, beforeSeq, beforePart);
      const first = rows[0];
      const last = rows[511];
      return {
        // Reuse this upper bound for byte/line pagination even if another
        // tool (including the directory read itself) settles in the meantime.
        anchor: first ? 'index:' + first.order_seq + ':' + (Number(first.order_part) + 1) : undefined,
        entries: rows.slice(0, 512).map((row) => ({
          id: String(row.tool_call_id),
          tool: String(row.tool),
          path: typeof row.path === 'string' ? row.path : undefined,
        })),
        next: rows.length > 512 && last ? 'index:' + last.order_seq + ':' + last.order_part : undefined,
      };
    },
    settledToolExecutions(
      runId: RunId,
      { agentSessionId, toolCallId, after, limit = 20 }: ToolExecutionQuery,
    ) {
      const { state, generation } = current();
      if (!Number.isInteger(limit) || limit < 1 || limit > 50)
        throw new RuntimeError('INVALID_ARGUMENTS', 'Tool execution page limit must be between 1 and 50');
      if (after !== undefined && !isEventPosition(after))
        throw new RuntimeError('INVALID_CURSOR', 'Invalid tool execution cursor');
      const start = after === undefined ? 0n : eventPositionCodec.toDatabase(after);
      const rows = db
        .prepare(
          `SELECT c.tool_call_id, e.position
           FROM tool_calls c
           JOIN session_messages m ON m.generation=c.generation AND m.message_id=c.result_message_id
           JOIN events e ON e.event_id=m.source_event_id
           WHERE c.generation=? AND c.run_id=? AND c.status='settled' AND e.position>?
             ${agentSessionId === undefined ? '' : 'AND c.agent_session_id=?'}
             ${toolCallId === undefined ? '' : 'AND c.tool_call_id=?'}
           ORDER BY e.position LIMIT ?`,
        )
        .safeIntegers()
        .iterate(
          generation,
          runId,
          start,
          ...(agentSessionId === undefined ? [] : [agentSessionId]),
          ...(toolCallId === undefined ? [] : [toolCallId]),
          limit + 1,
        );
      const { entries: records, nextPosition } = collectSessionPage(
        rows,
        limit,
        (row): SettledToolExecution => {
          const { agentSessionId, call, result } = found(state.calls[String(row.tool_call_id)]);
          const member = found(state.memberships[`${runId}:${agentSessionId}`]);
          return {
            position: eventPositionCodec.fromDatabase(row.position as bigint),
            runId,
            agentSessionId,
            ...(member.teamMemberId === undefined ? {} : { memberId: member.teamMemberId }),
            role: agentExecutionRole(member.config, member),
            toolCallId: call.id,
            toolName: call.toolName,
            arguments: call.arguments.kind === 'json' ? call.arguments : { kind: 'invalid' },
            result: found(result),
            status: 'settled',
          };
        },
      );
      const page: SettledToolExecutionPage = {
        records,
        ...(nextPosition ? { nextAfter: nextPosition } : {}),
      };
      return { page, toolCredentials: records.length ? readToolCredentials(db, 'run_id', runId) : [] };
    },
    pending: (id: TurnId) => calls(id, true),
    approval(id: ApprovalId): ToolApprovalState {
      const approval = found(current().state.approvals[id]);
      return approval.decision
        ? {
            status: approval.decision.approved ? 'approved' : 'denied',
            request: approval.request,
            decision: approval.decision,
          }
        : { status: 'pending', request: approval.request };
    },
    turnResult(id: TurnId) {
      const { state } = current();
      const turn = found(state.turns[id]);
      if (turn.status === 'queued' || turn.status === 'running') return null;
      const payload = state.terminal[id];
      return payload ? ({ status: turn.status, ...(payload as object) } as AgentResult) : null;
    },
    steps,
    modelAttempts(id: TurnId) {
      const { state, generation } = current();
      const turn = found(state.turns[id]);
      return db
        .prepare(
          'SELECT m.request_id FROM model_requests m JOIN steps s ON s.generation=m.generation AND s.step_id=m.step_id WHERE m.generation=? AND m.run_id=? AND m.turn_id=? ORDER BY s.ordinal',
        )
        .all(generation, turn.runId, id)
        .map((row) => {
          const fact = found(state.models[String(row.request_id)]);
          const base = { request: fact.request, stepId: fact.stepId };
          if (fact.status === 'responded')
            return {
              ...base,
              status: 'responded',
              response: fact.response!,
              assistant: found(
                state.surfaces[fact.request.agentSessionId]!.items.find(
                  (item) => item.message.id === fact.assistantMessageId,
                ),
              ).message as AssistantMessage,
            };
          if (fact.status === 'failed')
            return {
              ...base,
              status: 'failed',
              error: fact.failure,
              ...(fact.chargedUsage ? { chargedUsage: fact.chargedUsage } : {}),
              ...(fact.retryAt ? { retryAt: fact.retryAt } : {}),
            };
          return { ...base, status: 'requested' };
        }) as ModelAttemptState[];
    },
    context(id: AgentSessionId, runId: RunId): ContextStateSnapshot {
      return db.transaction(() => {
        const { state, generation } = current();
        const runState = found(state.runStates[runId]);
        found(state.memberships[`${runId}:${id}`]);
        const team = state.teams[runId];
        const member = team?.members.find((candidate) => candidate.agentSessionId === id);
        const planSummary = member?.id === 'main' && team?.plan ? formatPlanSummary(team.plan) : undefined;
        const teamReports = team?.inbox
          .filter((message) => message.to === member?.id && message.readAt)
          .map(({ from, text }) => ({ from, text }));
        const requests = db
          .prepare(
            "SELECT m.request_id FROM model_requests m JOIN steps s ON s.generation=m.generation AND s.step_id=m.step_id WHERE m.generation=? AND m.run_id=? AND m.agent_session_id=? AND m.status='responded' ORDER BY s.ordinal",
          )
          .all(generation, runId, id)
          .map((row) => state.models[String(row.request_id)]!);
        const activeRequest = requests.find((fact) =>
          ['running', 'paused'].includes(state.turns[fact.request.turnId]!.status),
        )?.request;
        const rawSurface = found(state.surfaces[id]);
        const currentSurface = surface(id);
        const historicalRuns = new Set(
          currentSurface.items.flatMap(({ active, message }) =>
            active && message.role === 'assistant' && message.runId !== runId && message.toolCalls.length
              ? [message.runId]
              : [],
          ),
        );
        const historicalRunModes = Object.fromEntries(
          [...historicalRuns].flatMap((historicalRunId) => {
            const mode = state.memberships[`${historicalRunId}:${id}`]?.config.modeRef;
            return mode ? [[historicalRunId, mode]] : [];
          }),
        );
        const byEvent = new Map(
          Object.values(rawSurface.requests).map((entry) => [entry.responseEventId, entry]),
        );
        return {
          surface: {
            ...currentSurface,
            continuations: currentSurface.continuations.map((block) => {
              if (block.usage !== undefined && block.maxOutputTokens !== undefined) return block;
              const entry = byEvent.get(block.responseEventId);
              return entry?.response
                ? { ...block, usage: entry.response.usage, maxOutputTokens: entry.request.maxOutputTokens }
                : block;
            }),
          },
          runState,
          generation,
          throughPosition: state.through,
          ...(activeRequest ? { activeRequest } : {}),
          ...(historicalRuns.size ? { historicalRunModes } : {}),
          ...(teamReports?.length ? { teamReports } : {}),
          ...(planSummary ? { planSummary } : {}),
        };
      })();
    },
    environment(id: RunId, related?: AgentSessionId): ExecutionEnvironment {
      const { state } = current();
      const run = found(state.runs[id]);
      const agentSessionId = related ?? state.indexes.mainMembershipByRun[id];
      const member = found(state.memberships[`${id}:${agentSessionId}`]);
      const items = state.surfaces[member.agentSessionId]?.items ?? [];
      let actor: ExecutionEnvironment['actor'];
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]!;
        if (item.message.runId === id && item.message.role === 'user') {
          actor = item.actor;
          break;
        }
      }
      if (!actor && member.config.remoteInitiated) {
        // A scheduler-authored task or reminder inherits the last human input on this thread.
        const human = db
          .prepare(
            "SELECT actor_json FROM events_decoded WHERE run_id=? AND agent_session_id=? AND event_type='message.user.added' AND json_extract(actor_json,'$.kind')='user' ORDER BY position DESC LIMIT 1",
          )
          .get(id, member.agentSessionId) as { actor_json: string } | undefined;
        if (human) {
          const identity = JSON.parse(
            human.actor_json,
          ) as import('@saturn-universe/core').EventMetadata['actor'];
          if ('memberId' in identity) actor = identity;
        } else {
          const main = state.indexes.mainMembershipByRun[id];
          if (main)
            actor = state.surfaces[main]?.items.find(
              (item) => item.message.runId === id && item.message.role === 'user',
            )?.actor;
        }
      }
      return {
        route: {
          kind: 'agent_session',
          workspaceId: run.workspaceId,
          sessionId: run.sessionId,
          runId: run.id,
          agentId: member.agentId,
          agentSessionId: member.agentSessionId,
        },
        config: member.config,
        membership: member,
        ...(actor ? { actor } : {}),
        workingDirectory: member.branchWorkingDirectoryUri ?? run.workingDirectoryUri,
      };
    },
    runDetails(id: RunId): RunDetails {
      const { state } = current();
      const runState = found(state.runStates[id]);
      const runTurns = turns(id);
      const members = new Map(state.teams[id]?.members.map((member) => [member.agentSessionId, member.id]));
      // Unary + disqualifies the low-selectivity event type index. Otherwise
      // SQLite may read every historical Run start on each progress poll.
      const started = db
        .prepare(
          "SELECT occurred_at FROM events WHERE run_id=? AND +event_type='run.started' ORDER BY position LIMIT 1",
        )
        .get(id);
      const failed =
        runState.status === 'failed'
          ? db
              .prepare(
                "SELECT event_id,payload_json FROM events_decoded WHERE run_id=? AND +event_type='run.failed' ORDER BY position DESC LIMIT 1",
              )
              .get(id)
          : undefined;
      const failure = failed
        ? (JSON.parse(String(failed.payload_json)) as EventDataMap['run.failed']).error
        : undefined;
      return {
        ...runState,
        ...(started ? { startedAt: String(started.occurred_at) } : {}),
        turns: runTurns,
        steps: runTurns.flatMap((turn) => steps(turn.id)),
        ...(failed && failure
          ? {
              error: {
                code: failure.code,
                diagnosticId: failure.diagnosticId ?? String(failed.event_id),
                ...(failure.diagnosticId ? { message: failure.message } : {}),
              },
            }
          : {}),
        turnResults: Object.fromEntries(
          runTurns
            .filter(
              (turn) => turn.status !== 'queued' && turn.status !== 'running' && state.terminal[turn.id],
            )
            .map((turn) => [turn.id, state.terminal[turn.id] as TurnTerminal]),
        ),
        tools: runTurns.flatMap((turn) => {
          const memberId = members.get(turn.agentSessionId);
          return calls(turn.id, false).map((call) => (memberId ? { ...call, memberId } : call));
        }),
      };
    },
    sessionDetails(id: SessionId): SessionDetails {
      const { state, generation } = current();
      if (!state.sessions[id]) {
        const { run, member } = teamMemberSession(state, id);
        const session = found(state.sessions[run.sessionId]);
        const runState = found(state.runStates[run.id]);
        const memberTurn = member.turnId ? state.turns[member.turnId] : undefined;
        const counts = db
          .prepare(
            `SELECT COUNT(DISTINCT t.turn_id) AS turns, COUNT(s.step_id) AS steps
          FROM turns t LEFT JOIN steps s USING (generation, turn_id)
          WHERE t.generation=? AND t.run_id=? AND t.agent_session_id=?`,
          )
          .get(generation, run.id, id)!;
        return {
          ...session,
          member: { id: member.id, agentSessionId: id, parentSessionId: session.id },
          runCount: 1,
          turnCount: Number(counts.turns),
          stepCount: Number(counts.steps),
          cursor: state.through,
          todos: extractLatestTodos(state.surfaces[id]),
          ...(memberTurn ? { mainTurn: { ordinal: memberTurn.ordinal, status: memberTurn.status } } : {}),
          latestRun: {
            id: run.id,
            status: runState.status,
            ...(runState.pauseReason ? { pauseReason: runState.pauseReason } : {}),
          },
        };
      }
      const session = found(state.sessions[id]);
      const counts = db
        .prepare(
          'SELECT COUNT(*) AS runs, COALESCE(SUM(s.steps_started),0) AS steps FROM runs r LEFT JOIN run_states s USING (generation,run_id) WHERE r.generation=? AND r.session_id=?',
        )
        .get(generation, id)!;
      const latest = db
        .prepare(
          'SELECT run_id FROM runs WHERE generation=? AND session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1',
        )
        .get(generation, id);
      const latestState = latest ? state.runStates[String(latest.run_id)] : undefined;
      const mainAgentSessionId = mainSession(db, generation, id);
      const turnCount = mainAgentSessionId
        ? Number(
            db
              .prepare('SELECT COUNT(*) AS value FROM turns WHERE generation=? AND agent_session_id=?')
              .get(generation, mainAgentSessionId)!.value,
          )
        : 0;
      const todos = extractLatestTodos(mainAgentSessionId ? state.surfaces[mainAgentSessionId] : undefined);
      const mainTurn = mainAgentSessionId
        ? db
            .prepare(
              "SELECT ordinal,status FROM turns WHERE generation=? AND agent_session_id=? AND status!='queued' ORDER BY ordinal DESC LIMIT 1",
            )
            .get(generation, mainAgentSessionId)
        : undefined;
      return {
        ...session,
        title: displayTitle?.(id) ?? session.title,
        runCount: Number(counts.runs),
        turnCount,
        stepCount: Number(counts.steps),
        cursor: state.through,
        todos,
        ...(mainTurn
          ? { mainTurn: { ordinal: Number(mainTurn.ordinal), status: mainTurn.status as Turn['status'] } }
          : {}),
        ...(latest && latestState
          ? {
              latestRun: {
                id: String(latest.run_id),
                status: latestState.status,
                ...(latestState.pauseReason ? { pauseReason: latestState.pauseReason } : {}),
              },
            }
          : {}),
      };
    },
    sessionUsage(id: SessionId): SessionUsageSummary {
      const { state, generation } = current();
      const mainSession = state.sessions[id];
      const targetSessionId = mainSession ? id : teamMemberSession(state, id).run.sessionId;
      found(state.sessions[targetSessionId]);
      const agentSessionId = mainSession ? state.indexes.mainBindingBySession[id] : id;
      // Read only the latest compaction event. Resolving the surface would
      // also decode all archived messages just to locate one stream sequence.
      const completed = agentSessionId
        ? db
            .prepare(
              `SELECT occurred_at, payload_json FROM events_decoded
            WHERE event_type='surface.compacted' AND scope_kind='agent_session'
              AND stream_id=? AND position<=? ORDER BY position DESC LIMIT 1`,
            )
            .get(agentSessionId, BigInt(state.through))
        : undefined;
      const compaction = completed
        ? (JSON.parse(String(completed.payload_json)) as RuntimeEvent<'surface.compacted'>['payload'])
            .compaction
        : undefined;
      const runIds = state.indexes.runIdsBySession[targetSessionId] ?? [];
      const mainBucket = {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteInputTokens: undefined as number | undefined,
        outputTokens: 0,
        reasoningTokens: 0,
        requests: 0,
        unknownUsageRequests: 0,
      };
      const subBucket = {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteInputTokens: undefined as number | undefined,
        outputTokens: 0,
        reasoningTokens: 0,
        requests: 0,
        unknownUsageRequests: 0,
      };
      // Group the same charged attempts without materializing request bodies or archived messages.
      const agents = new Map<
        string,
        {
          memberId: string;
          requests: number;
          inputTokens: number;
          cachedInputTokens: number;
          outputTokens: number;
          unknownUsageRequests: number;
        }
      >();
      const modelAttempts = db
        .prepare(
          `SELECT model.request_id, model.agent_session_id, model.charged_usage_json, model.responded_event_id, requested.occurred_at AS requested_at,
            responded.occurred_at AS responded_at, responded.position AS responded_position
           FROM model_requests model
           LEFT JOIN events requested ON requested.event_id=model.requested_event_id
           LEFT JOIN events responded ON responded.event_id=model.responded_event_id
           WHERE model.generation=? AND model.run_id=? AND model.status IN ('responded','failed')`,
        )
        .safeIntegers();
      let latestPos = -1n;
      let latest: SessionUsageSummary['latest'];
      let firstRequest: string | undefined;
      let lastResponse: { id: string; usage: Usage; tps: number | undefined } | undefined;
      let totalOutputForRate = 0;
      let totalElapsedSecForRate = 0;

      for (const runId of runIds) {
        const mainAgentSessionId = state.indexes.mainMembershipByRun[runId];
        const names = new Map<string, string>();
        for (const member of state.teams[runId]?.members ?? []) names.set(member.agentSessionId, member.id);
        const planner = state.teams[runId]?.plan?.plannerAgentSessionId;
        if (planner) names.set(planner, 'planner');
        for (const row of modelAttempts.iterate(generation, runId)) {
          // Summing charges must not materialize or pin every historical
          // request, response and provider context in the deferred projection.
          const id = String(row.request_id);
          if (!Object.hasOwn(state.models, id)) continue;
          const usage = row.charged_usage_json
            ? (JSON.parse(String(row.charged_usage_json)) as Usage)
            : undefined;
          const isMain = row.agent_session_id === mainAgentSessionId;
          const target = isMain ? mainBucket : subBucket;
          const memberId = isMain ? 'main' : (names.get(String(row.agent_session_id)) ?? '其他子代理');
          const key = agents.has(memberId) || agents.size < 128 || isMain ? memberId : '其他子代理';
          const agent = agents.get(key) ?? {
            memberId: key,
            requests: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            unknownUsageRequests: 0,
          };
          agents.set(key, agent);
          agent.requests++;
          if (usage) {
            agent.inputTokens += usage.inputTokens;
            agent.cachedInputTokens += usage.cachedInputTokens ?? 0;
            agent.outputTokens += usage.outputTokens;
          } else agent.unknownUsageRequests++;
          firstRequest ??= id;
          target.requests += 1;
          if (!usage) {
            target.unknownUsageRequests += 1;
            continue;
          }
          target.inputTokens += usage.inputTokens;
          target.cachedInputTokens += usage.cachedInputTokens ?? 0;
          if (usage.cacheWriteInputTokens !== undefined)
            target.cacheWriteInputTokens = (target.cacheWriteInputTokens ?? 0) + usage.cacheWriteInputTokens;
          target.outputTokens += usage.outputTokens;
          target.reasoningTokens += usage.reasoningTokens ?? 0;
          if (!row.responded_event_id) continue;

          let tps: number | undefined;
          if (row.requested_at && row.responded_at && usage.outputTokens > 0) {
            const elapsedSec =
              (Date.parse(String(row.responded_at)) - Date.parse(String(row.requested_at))) / 1000;
            if (elapsedSec > 0.05) {
              tps = Number((usage.outputTokens / elapsedSec).toFixed(1));
              totalOutputForRate += usage.outputTokens;
              totalElapsedSecForRate += elapsedSec;
            }
          }
          const pos = (row.responded_position as bigint | null) ?? 0n;
          if (isMain && pos >= latestPos) {
            latestPos = pos;
            lastResponse = { id, usage, tps };
          }
        }
      }
      const selected = lastResponse?.id ?? firstRequest;
      const request = selected === undefined ? undefined : state.models[selected]?.request;
      const latestModel = request?.model;
      if (request && lastResponse) {
        const { usage, tps } = lastResponse;
        latest = {
          ...(request.budget.windowInputTokens !== undefined
            ? { windowInputTokens: request.budget.windowInputTokens }
            : {}),
          estimatedInputTokens: request.budget.estimatedInputTokens,
          inputTokens: usage.inputTokens,
          cachedInputTokens: usage.cachedInputTokens ?? 0,
          ...(usage.cacheWriteInputTokens !== undefined
            ? { cacheWriteInputTokens: usage.cacheWriteInputTokens }
            : {}),
          outputTokens: usage.outputTokens,
          reasoningTokens: usage.reasoningTokens ?? 0,
          ...(tps !== undefined ? { outputTokensPerSec: tps } : {}),
        };
      }
      const total: SessionUsageBucket = {
        inputTokens: mainBucket.inputTokens + subBucket.inputTokens,
        cachedInputTokens: mainBucket.cachedInputTokens + subBucket.cachedInputTokens,
        ...(mainBucket.cacheWriteInputTokens !== undefined || subBucket.cacheWriteInputTokens !== undefined
          ? {
              cacheWriteInputTokens:
                (mainBucket.cacheWriteInputTokens ?? 0) + (subBucket.cacheWriteInputTokens ?? 0),
            }
          : {}),
        outputTokens: mainBucket.outputTokens + subBucket.outputTokens,
        reasoningTokens: mainBucket.reasoningTokens + subBucket.reasoningTokens,
        requests: mainBucket.requests + subBucket.requests,
        unknownUsageRequests: mainBucket.unknownUsageRequests + subBucket.unknownUsageRequests,
      };
      const avgOutputTokensPerSec =
        totalOutputForRate > 0 && totalElapsedSecForRate > 0.05
          ? Number((totalOutputForRate / totalElapsedSecForRate).toFixed(1))
          : undefined;
      const { cacheWriteInputTokens: mainWrites, ...main } = mainBucket;
      const { cacheWriteInputTokens: subWrites, ...subagent } = subBucket;
      return {
        sessionId: targetSessionId,
        ...(latestModel ? { model: latestModel } : {}),
        ...(latest ? { latest } : {}),
        ...(completed && compaction
          ? {
              latestCompaction: {
                completedAt: completed.occurred_at as RuntimeEvent['occurredAt'],
                replacedCount: compaction.replacedMessageIds.length,
                ...(compaction.trigger ? { trigger: compaction.trigger } : {}),
              },
            }
          : {}),
        ...(agents.size
          ? {
              agents: [...agents.values()].sort(
                (a, b) => b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens,
              ),
            }
          : {}),
        main: { ...main, ...(mainWrites !== undefined ? { cacheWriteInputTokens: mainWrites } : {}) },
        subagent: { ...subagent, ...(subWrites !== undefined ? { cacheWriteInputTokens: subWrites } : {}) },
        total,
        ...(avgOutputTokensPerSec !== undefined ? { avgOutputTokensPerSec } : {}),
      };
    },
  };
}

function mainSession(db: Database, generation: number, sessionId: string): string | undefined {
  const row = db
    .prepare(
      "SELECT agent_session_id FROM session_agent_bindings WHERE generation=? AND session_id=? AND role='main'",
    )
    .get(generation, sessionId);
  return typeof row?.agent_session_id === 'string' ? row.agent_session_id : undefined;
}

type HistoryCommand = Extract<HostCommand, { type: 'session.history' | 'session.history.message' }>;
function teamMemberSession(state: ProjectionState, id: string) {
  const agent = found(state.agentSessions[id]);
  if (agent.owner.scope !== 'run') throw new RuntimeError('NOT_FOUND', 'Team member unavailable');
  const run = found(state.runs[agent.owner.runId]);
  const member = found(state.teams[run.id]?.members.find((candidate) => candidate.agentSessionId === id));
  if (
    run.sessionId !== agent.owner.sessionId ||
    run.workspaceId !== agent.workspaceId ||
    member.id === 'main'
  )
    throw new RuntimeError('NOT_FOUND', 'Team member unavailable');
  return { run, member };
}

const blockHistoryTools = new Set([
  'security_record_fact',
  'security_record_hypothesis',
  'security_skill',
  'skill',
  'web_search',
  'web_fetch',
]);

const visibleHistory = `(
  (e.event_type='message.user.added' AND json_extract(e.payload_json,'$.message.runtimeReminder') IS NULL AND (json_extract(e.payload_json,'$.steering')=1 OR EXISTS (
    SELECT 1 FROM runs r WHERE r.generation=? AND r.run_id=e.run_id
      AND r.input_message_id=json_extract(e.payload_json,'$.message.id')
  ))) OR
  (e.event_type='message.assistant.added' AND EXISTS (
    SELECT 1 FROM json_each(e.payload_json,'$.message.content') p
    WHERE json_extract(p.value,'$.type')='text' AND trim(json_extract(p.value,'$.text'), char(9,10,13,32))!=''
  )) OR
  e.event_type='tool.call.settled' OR
  (e.event_type IN ('model.responded', 'model.failed') AND (
    trim(json_extract(e.payload_json, '$.reasoningSummary'), char(9,10,13,32))!='' OR
    (json_type(e.payload_json, '$.response.continuation.providerMetadata.reasoningSummary')='text' AND
      trim(json_extract(e.payload_json, '$.response.continuation.providerMetadata.reasoningSummary'), char(9,10,13,32))!='') OR EXISTS (
      SELECT 1 FROM json_each(e.payload_json, '$.response.continuation.outputItems') i,
        json_each(i.value, '$.value.summary') p
      WHERE json_extract(i.value, '$.kind')='reasoning' AND json_extract(p.value, '$.type')='summary_text'
        AND trim(json_extract(p.value, '$.text'), char(9,10,13,32))!=''
    )
  ))
)`;

type HistoryRow = { payload_json: string; run_id: string; actor_json: string };

function decodeHistoryMessage(
  row: HistoryRow,
  position: string,
  includeToolDetails: boolean,
  state: ProjectionState,
): SessionHistoryMessage {
  const { message, requestId, response, reasoningSummary, steering } = JSON.parse(row.payload_json) as {
    message?: {
      id: string;
      runId: string;
      role: 'user' | 'assistant' | 'tool';
      content?: { type: string; text?: string }[];
      result?: {
        toolCallId: string;
        outcome: {
          status: ToolOutcome['status'];
          content?: { type: string; text?: string }[];
          data?: JsonValue;
          error?: { code: string; message?: string };
        };
      };
    };
    requestId?: string;
    response?: ModelResponse;
    reasoningSummary?: string;
    steering?: true;
  };
  const actor = JSON.parse(row.actor_json) as import('@saturn-universe/core').EventMetadata['actor'];
  const callId = message?.result?.toolCallId;
  const call = callId ? state.calls[callId] : undefined;
  const text = !message
    ? response
      ? modelReasoningSummary(response, reasoningSummary)
      : (reasoningSummary ?? '')
    : message.result
      ? [
          call?.call.toolName ?? 'tool',
          message.result.outcome.error?.code ?? message.result.outcome.status,
        ].join(' · ')
      : (message.content ?? [])
          .filter((part) => part.type === 'text')
          .map((part) => part.text ?? '')
          .join('\n');
  let toolFields: Pick<
    SessionHistoryMessage,
    'toolName' | 'toolStatus' | 'toolArguments' | 'toolOutput' | 'toolData' | 'error'
  > = {};
  if (message?.role === 'tool' && message.result && includeToolDetails) {
    const toolName = call?.call.toolName;
    const isBlockTool = Boolean(toolName && blockHistoryTools.has(toolName));
    const outcome = message.result.outcome;
    const rawOutput =
      outcome.status === 'success'
        ? (outcome.content ?? [])
            .map((part) => (part.type === 'text' ? (part.text ?? '') : `[${part.type}]`))
            .join('\n')
        : '';
    const toolOutput = rawOutput ? rawOutput.slice(0, isBlockTool ? 16_384 : 4_096) : undefined;
    const toolArguments =
      call?.call.arguments.kind === 'json'
        ? JSON.stringify(call.call.arguments.value).slice(0, 4_096)
        : undefined;
    const toolData =
      isBlockTool && outcome.status === 'success'
        ? toolName === 'web_search' && Array.isArray(outcome.data)
          ? { count: outcome.data.length }
          : outcome.data
        : undefined;
    const error =
      outcome.status !== 'success' && outcome.error
        ? {
            code: outcome.error.code,
            ...(outcome.error.message ? { message: outcome.error.message.slice(0, 512) } : {}),
          }
        : undefined;
    toolFields = {
      ...(toolName ? { toolName } : {}),
      toolStatus: outcome.status,
      ...(toolArguments ? { toolArguments } : {}),
      ...(toolOutput ? { toolOutput } : {}),
      ...(toolData !== undefined ? { toolData } : {}),
      ...(error ? { error } : {}),
    };
  }

  return {
    ...(message?.role === 'user' && 'memberId' in actor ? { actor } : {}),
    ...(message?.role === 'user' && steering === true ? { steering } : {}),
    id: message?.id ?? (response?.requestId ?? requestId)!,
    runId: message?.runId ?? row.run_id,
    role: message?.role ?? 'thinking',
    position,
    text,
    ...(requestId ? { requestId } : {}),
    ...(callId ? { toolCallId: callId } : {}),
    ...toolFields,
  };
}

const HISTORY_CHUNK_SIZE = 16_384;
const HISTORY_CACHE_BYTES = 32 * 1024 * 1024;
const HISTORY_CACHE_ENTRIES = 4;
type HistoryCacheEntry = { message: SessionHistoryMessage; bytes: number };
type HistoryCache = {
  generation: number;
  through: ProjectionState['through'];
  entries: Map<string, HistoryCacheEntry>;
  bytes: number;
};
// Storage workers own their connection. Reopening an archive or rebuilding projections must not
// reuse an old lookup, nor can a main-session lookup reuse a member's broader visibility.
const historyCaches = new WeakMap<Database, HistoryCache>();

function historyCache(db: Database, generation: number, through: ProjectionState['through']): HistoryCache {
  const current = historyCaches.get(db);
  if (current && current.generation === generation && current.through === through) return current;
  const cache = { generation, through, entries: new Map<string, HistoryCacheEntry>(), bytes: 0 };
  historyCaches.set(db, cache);
  return cache;
}

function readCachedHistory(cache: HistoryCache, key: string): SessionHistoryMessage | undefined {
  const hit = cache.entries.get(key);
  if (hit) {
    cache.entries.delete(key);
    cache.entries.set(key, hit);
  }
  return hit?.message;
}

function retainHistory(cache: HistoryCache, key: string, row: HistoryRow, message: SessionHistoryMessage) {
  if (message.text.length <= HISTORY_CHUNK_SIZE || message.role === 'tool') return;
  // Count UTF-16 source strings conservatively: slices returned by JSON.parse can retain their
  // backing string as well as the joined text. Never retain arbitrary structured tool output.
  const bytes =
    2 *
    (key.length + row.actor_json.length + row.run_id.length + row.payload_json.length + message.text.length);
  if (bytes > HISTORY_CACHE_BYTES) return;
  const old = cache.entries.get(key);
  if (old) {
    cache.entries.delete(key);
    cache.bytes -= old.bytes;
  }
  while (cache.entries.size >= HISTORY_CACHE_ENTRIES || cache.bytes + bytes > HISTORY_CACHE_BYTES) {
    const oldest = cache.entries.keys().next().value!;
    cache.bytes -= cache.entries.get(oldest)!.bytes;
    cache.entries.delete(oldest);
  }
  cache.entries.set(key, { message, bytes });
  cache.bytes += bytes;
}

function historyChunk(message: SessionHistoryMessage, offset: number): SessionHistoryMessage {
  const { text } = message;
  if (offset > text.length || (offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? '')))
    throw new RuntimeError('INVALID_CURSOR', 'Invalid message offset');
  let end = Math.min(text.length, offset + HISTORY_CHUNK_SIZE);
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]!)) end--;
  return { ...message, text: text.slice(offset, end), ...(end < text.length ? { nextOffset: end } : {}) };
}

const SESSION_PAGE_TARGET_BYTES = 256 * 1024;

function collectSessionPage<T extends { readonly position: string }>(
  rows: Iterable<Row>,
  limit: number,
  format: (row: Row) => T,
): { entries: T[]; nextPosition?: T['position'] } {
  const entries: T[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (entries.length >= limit) return { entries, nextPosition: entries.at(-1)!.position };
    const entry = format(row);
    const entryBytes = Buffer.byteLength(JSON.stringify(entry));
    // Return at least one row when available so the caller can advance.
    if (entries.length > 0 && bytes + entryBytes > SESSION_PAGE_TARGET_BYTES)
      return { entries, nextPosition: entries.at(-1)!.position };
    entries.push(entry);
    bytes += entryBytes;
  }
  return { entries };
}

export function readSessionHistory(
  db: Database,
  state: ProjectionState,
  generation: number,
  command: HistoryCommand,
): SessionHistoryPage | SessionHistoryMessage {
  const { sessionId, agentSessionId } = command;
  found(state.sessions[sessionId]);
  if (agentSessionId && teamMemberSession(state, agentSessionId).run.sessionId !== sessionId)
    throw new RuntimeError('NOT_FOUND', 'Team member unavailable in this session');
  const agent = agentSessionId ?? mainSession(db, generation, sessionId);
  const visible = agentSessionId
    ? "((e.event_type='message.user.added' AND json_extract(e.payload_json,'$.message.runtimeReminder') IS NULL) OR " +
      visibleHistory +
      ')'
    : visibleHistory;
  const cache = historyCache(db, generation, state.through);
  const keyFor = (position: string) =>
    JSON.stringify([sessionId, agent ?? null, Boolean(agentSessionId), position]);
  const fromRow = (row: HistoryRow, position: string, offset: number) => {
    const full = decodeHistoryMessage(row, position, offset === 0, state);
    const chunk = historyChunk(full, offset);
    if (full.text.length > HISTORY_CHUNK_SIZE) retainHistory(cache, keyFor(position), row, full);
    return chunk;
  };
  if (command.type === 'session.history.message') {
    const { position, offset } = command;
    const dbPosition = eventPositionCodec.toDatabase(position);
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new RuntimeError('INVALID_CURSOR', 'Invalid message offset');
    const full = readCachedHistory(cache, keyFor(position));
    if (full) return historyChunk(full, offset);
    // At most one row matches this position. Materialize before testing visibility, so SQLite
    // does not decompress the same payload once for the predicate and again for the result.
    const row = db
      .prepare(
        `WITH candidate AS MATERIALIZED (
           SELECT payload_json, run_id, actor_json, event_type FROM events_decoded
           WHERE position=? AND session_id=? AND agent_session_id=?
         ) SELECT payload_json, run_id, actor_json FROM candidate e WHERE ${visible}`,
      )
      .get(dbPosition, sessionId, agent ?? null, generation);
    return fromRow(found(row) as HistoryRow, position, offset);
  }
  const through = command.through ?? state.through;
  const snapshotEnd = eventPositionCodec.toDatabase(through);
  const pageEnd = command.before ? eventPositionCodec.toDatabase(command.before) : snapshotEnd;
  if (snapshotEnd > eventPositionCodec.toDatabase(state.through) || pageEnd > snapshotEnd)
    throw new RuntimeError('INVALID_CURSOR', 'Invalid session history cursor');
  // Stream candidates in cursor order. OFFSET prevents SQLite flattening
  // the decoded view and decompressing a payload for each visibility test.
  const rows = agent
    ? db
        .prepare(
          `SELECT e.position,e.payload_json,e.run_id,e.actor_json FROM (
            SELECT position,payload_json,run_id,actor_json,event_type FROM events_decoded
            WHERE agent_session_id=? AND session_id=? AND position ${command.before ? '<' : '<='} ?
              AND event_type IN ('message.user.added','message.assistant.added','tool.call.settled','model.responded','model.failed')
            ORDER BY position DESC LIMIT -1 OFFSET 0
          ) e WHERE ${visible} LIMIT ?`,
        )
        .safeIntegers()
        .iterate(agent, sessionId, pageEnd, generation, command.limit + 1)
    : [];
  const { entries: messages, nextPosition: nextBefore } = collectSessionPage(rows, command.limit, (row) => {
    return fromRow(row as HistoryRow, eventPositionCodec.fromDatabase(row.position as bigint), 0);
  });
  return { through, messages: messages.reverse(), ...(nextBefore ? { nextBefore } : {}) };
}

const previewSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function extractFirstMessageText(payloadJson: string): string | undefined {
  try {
    const parsed = JSON.parse(payloadJson) as {
      message?: { content?: readonly { type?: string; text?: string }[] };
    };
    const text = (parsed.message?.content ?? [])
      .filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text!.trim())
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return undefined;
    if (text.length <= 120) return text;
    const end = previewSegments.segment(text).containing(119)!.index;
    return text.slice(0, end) + '…';
  } catch {
    return undefined;
  }
}

export function readSessionList(
  db: ReadDatabase,
  state: ProjectionState | undefined,
  generation: number,
  command: Extract<HostCommand, { type: 'session.list' }>,
  sessionIds?: readonly string[],
  library = false,
): readonly SessionListItem[] {
  const { workspaceId } = command;
  const limit = Math.max(1, Math.min(command.limit ?? DEFAULT_SESSION_LIST_LIMIT, MAX_SESSION_LIST_LIMIT));
  const workspaceFilter = workspaceId ? ' AND s.workspace_id = ?' : '';
  const sessionFilter = sessionIds ? ' AND s.session_id IN (SELECT value FROM json_each(?))' : '';
  const join = library ? 'LEFT JOIN library.session_display d ON d.session_id=s.session_id' : '';
  const title = library ? 'COALESCE(d.title,s.title)' : 's.title';
  const folder = library ? "COALESCE(d.folder,'active')" : "'active'";
  const target = command.folder === 'all' ? undefined : command.folder;
  const folderFilter = target ? ' AND ' + folder + '=?' : '';
  const searchFilter = command.search ? ' AND instr(lower(' + title + '),lower(?))>0' : '';
  const parameters = [
    generation,
    ...(workspaceId ? [workspaceId] : []),
    ...(sessionIds ? [JSON.stringify(sessionIds)] : []),
    ...(target ? [target] : []),
    ...(command.search ? [command.search] : []),
    limit,
    command.offset ?? 0,
  ];
  const updated = sessionClocks.has(db)
    ? 'SELECT occurred_at FROM temp.archive_session_clock WHERE session_id=s.session_id'
    : 'SELECT MAX(e.occurred_at) FROM events e WHERE e.session_id = s.session_id';
  const sessionRows = db
    .prepare(
      `SELECT s.session_id, s.workspace_id, ${title} AS title, ${folder} AS folder, s.status, s.created_at,
         COALESCE((${updated}), s.created_at) AS updated_at
       FROM sessions s ${join}
       WHERE s.generation = ?${workspaceFilter}${sessionFilter}${folderFilter}${searchFilter}
       ORDER BY updated_at DESC, s.rowid DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...parameters);

  const countRunsStmt = db.prepare(
    'SELECT COUNT(*) AS count FROM runs WHERE generation = ? AND session_id = ?',
  );
  const latestRunStmt = db.prepare(
    `SELECT r.run_id, COALESCE(rs.status, r.status) AS status
     FROM runs r
     LEFT JOIN run_states rs ON rs.generation = r.generation AND rs.run_id = r.run_id
     WHERE r.generation = ? AND r.session_id = ?
     ORDER BY r.created_at DESC, r.rowid DESC
     LIMIT 1`,
  );
  const runModeStmt = db.prepare(
    `SELECT json_extract(config_json, '$.modeRef') AS mode_ref
     FROM run_agents
     WHERE generation = ? AND run_id = ? AND role = 'main'
     LIMIT 1`,
  );
  const bindingModeStmt = db.prepare(
    `SELECT a.mode_ref AS mode_ref
     FROM session_agent_bindings b
     JOIN agents a ON a.generation = b.generation AND a.agent_id = b.agent_id
     WHERE b.generation = ? AND b.session_id = ? AND b.role = 'main'
     LIMIT 1`,
  );
  // Seek to this session's first message via events_session_position.
  // Otherwise late sessions repeatedly scan user events from earlier sessions.
  const firstUserStmt = db.prepare(
    `SELECT e.payload_json
     FROM (
       SELECT run_id,payload_json FROM events_decoded
       WHERE session_id=? AND +event_type='message.user.added'
       ORDER BY position ASC LIMIT -1 OFFSET 0
     ) e WHERE EXISTS (
       SELECT 1 FROM runs r WHERE r.generation=? AND r.run_id=e.run_id
       AND r.input_message_id=json_extract(e.payload_json,'$.message.id')
     )
     LIMIT 1`,
  );

  const selectedMode = state
    ? undefined
    : db.prepare(
        `SELECT COALESCE(json_extract(payload_json,'$.modeRef'),json_extract(payload_json,'$.session.modeRef')) AS mode_ref
     FROM events_decoded WHERE session_id=? AND event_type IN ('session.created','session.mode.selected')
     ORDER BY position DESC LIMIT 1`,
      );
  return sessionRows.map((row) => {
    const id = String(row.session_id);
    const runCountRow = countRunsStmt.get(generation, id) as { count?: number | bigint } | undefined;
    const latestRun = latestRunStmt.get(generation, id) as { run_id?: string; status?: string } | undefined;
    const latestRunId = typeof latestRun?.run_id === 'string' ? latestRun.run_id : undefined;
    const latestRunStatus = typeof latestRun?.status === 'string' ? latestRun.status : undefined;
    const persistedMode = selectedMode?.get(id)?.mode_ref;
    const selectedModeRef =
      state?.sessions[id]?.modeRef ?? (typeof persistedMode === 'string' ? persistedMode : undefined);
    const runMode =
      !selectedModeRef && latestRunId
        ? (runModeStmt.get(generation, latestRunId) as { mode_ref?: string } | undefined)
        : undefined;
    const bindMode =
      !selectedModeRef && !runMode?.mode_ref
        ? (bindingModeStmt.get(generation, id) as { mode_ref?: string } | undefined)
        : undefined;
    const modeRef = selectedModeRef ?? runMode?.mode_ref ?? bindMode?.mode_ref;
    const firstUserRow = firstUserStmt.get(id, generation) as { payload_json?: string } | undefined;
    const firstUserMessage =
      typeof firstUserRow?.payload_json === 'string'
        ? extractFirstMessageText(firstUserRow.payload_json)
        : undefined;

    return {
      id,
      workspaceId: String(row.workspace_id),
      title: String(row.title),
      ...(command.folder ? { folder: row.folder as SessionListItem['folder'] } : {}),
      status: String(row.status),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      ...(modeRef ? { modeRef } : {}),
      ...(firstUserMessage ? { firstUserMessage } : {}),
      runCount: Number(runCountRow?.count ?? 0),
      ...(latestRunId ? { latestRunId } : {}),
      ...(latestRunStatus ? { latestRunStatus } : {}),
    };
  });
}

export function readSessionExport(
  db: Database,
  state: ProjectionState,
  generation: number,
  command: Extract<HostCommand, { type: 'session.export' }>,
): SessionExportPage & { readonly toolCredentials: readonly string[] } {
  const targetSessionId = state.sessions[command.sessionId]
    ? command.sessionId
    : teamMemberSession(state, command.sessionId).run.sessionId;
  found(state.sessions[targetSessionId]);

  const roleByAgentSession = new Map<string, { agentRole: 'main' | 'worker'; memberId?: string }>();
  const bindingRows = db
    .prepare(
      'SELECT agent_session_id, role FROM session_agent_bindings WHERE generation = ? AND session_id = ?',
    )
    .all(generation, targetSessionId);
  for (const row of bindingRows) {
    if (typeof row.agent_session_id === 'string' && row.role === 'main') {
      roleByAgentSession.set(row.agent_session_id, { agentRole: 'main', memberId: 'main' });
    }
  }
  const rolesByRun = new Map<string, typeof roleByAgentSession>();
  const runIds = state.indexes.runIdsBySession[targetSessionId] ?? [];
  for (const runId of runIds) {
    const roles: typeof roleByAgentSession = new Map();
    rolesByRun.set(runId, roles);
    const mainAgentSessionId = state.indexes.mainMembershipByRun[runId];
    if (mainAgentSessionId) {
      roles.set(mainAgentSessionId, { agentRole: 'main', memberId: 'main' });
    }
    const team = state.teams[runId];
    if (team) {
      for (const member of team.members) {
        roles.set(member.agentSessionId, {
          agentRole: member.id === 'main' ? 'main' : 'worker',
          memberId: member.id,
        });
      }
      if (team.plan?.plannerAgentSessionId && !roles.has(team.plan.plannerAgentSessionId)) {
        roles.set(team.plan.plannerAgentSessionId, {
          agentRole: 'worker',
          memberId: 'planner',
        });
      }
    }
    for (const search of state.searches[runId] ?? []) {
      for (const branch of search.branches) {
        roles.set(branch.agentSessionId, {
          agentRole: 'worker',
          memberId: branch.branchId,
        });
      }
    }
  }
  const runAgentRows = db
    .prepare(
      `SELECT ra.run_id, ra.agent_session_id, ra.role, json_extract(ra.config_json, '$.modeRef') AS mode_ref
       FROM run_agents ra
       JOIN runs r ON r.generation = ra.generation AND r.run_id = ra.run_id
       WHERE ra.generation = ? AND r.session_id = ?`,
    )
    .all(generation, targetSessionId);
  for (const row of runAgentRows) {
    const asId = typeof row.agent_session_id === 'string' ? row.agent_session_id : undefined;
    const runId = String(row.run_id);
    const roles = rolesByRun.get(runId) ?? new Map();
    if (!asId || roles.has(asId)) continue;
    rolesByRun.set(runId, roles);
    const isMain = row.role === 'main';
    roles.set(asId, {
      agentRole: isMain ? 'main' : 'worker',
      ...(isMain ? { memberId: 'main' } : row.mode_ref === 'planner@1' ? { memberId: 'planner' } : {}),
    });
  }

  const start = command.after === undefined ? 0n : eventPositionCodec.toDatabase(command.after);
  const through = command.through ?? state.through;
  const snapshotEnd = eventPositionCodec.toDatabase(through);
  if (
    command.through !== undefined &&
    (snapshotEnd > eventPositionCodec.toDatabase(state.through) || start > snapshotEnd)
  )
    throw new RuntimeError('INVALID_CURSOR', 'Invalid session export cursor');
  const limit = Math.max(
    1,
    Math.min(command.limit ?? DEFAULT_SESSION_EXPORT_LIMIT, MAX_SESSION_EXPORT_LIMIT),
  );
  const rows = db
    .prepare(
      `SELECT position, event_type, run_id, agent_id, agent_session_id, occurred_at, payload_json
       FROM events_decoded
       WHERE session_id = ? AND position > ? AND position <= ?
       ORDER BY position ASC
       LIMIT ?`,
    )
    .safeIntegers()
    .iterate(targetSessionId, start, snapshotEnd, limit + 1);

  const { entries: records, nextPosition: nextAfter } = collectSessionPage(
    rows,
    limit,
    (row): SessionExportRecord => {
      const agentSessionId = typeof row.agent_session_id === 'string' ? row.agent_session_id : undefined;
      const roleInfo = agentSessionId
        ? (rolesByRun.get(String(row.run_id))?.get(agentSessionId) ?? roleByAgentSession.get(agentSessionId))
        : undefined;
      return {
        position: eventPositionCodec.fromDatabase(row.position as bigint),
        ts: String(row.occurred_at),
        sessionId: targetSessionId,
        runId: typeof row.run_id === 'string' ? row.run_id : null,
        agentId: typeof row.agent_id === 'string' ? row.agent_id : (agentSessionId ?? null),
        agentRole: roleInfo?.agentRole ?? (agentSessionId ? 'worker' : 'main'),
        ...(roleInfo?.memberId ? { memberId: roleInfo.memberId } : {}),
        kind: String(row.event_type),
        payload: JSON.parse(String(row.payload_json)),
      };
    },
  );
  return {
    sessionId: targetSessionId,
    through,
    records,
    toolCredentials: readToolCredentials(db, 'session_id', targetSessionId),
    ...(nextAfter ? { nextAfter } : {}),
  };
}

function readToolCredentials(db: Database, scope: 'session_id' | 'run_id', id: string): string[] {
  return db
    .prepare(
      `SELECT json_extract(e.payload_json, '$.call.arguments.value.auth') AS auth
       FROM events_decoded e
       WHERE e.${scope} = ? AND e.event_type = 'tool.call.requested'
         AND json_type(e.payload_json, '$.call.arguments.value.auth') = 'object'`,
    )
    .all(id)
    .flatMap(({ auth }) => {
      if (typeof auth !== 'string') return [];
      const value = JSON.parse(auth) as { token?: unknown; cookie?: unknown; password?: unknown } | null;
      const cookie = value?.cookie;
      return [
        value?.token,
        value?.password,
        cookie,
        ...(typeof cookie === 'string'
          ? cookie.split(';').map((part) => part.slice(part.indexOf('=') + 1))
          : []),
      ].filter((secret): secret is string => typeof secret === 'string' && Boolean(secret.trim()));
    });
}
export function readAdmission(
  db: Database,
  state: ProjectionState,
  generation: number,
  command: RuntimeCommand,
): AdmissionSnapshot {
  const view: { [K in keyof AdmissionState]: Record<string, AdmissionState[K][string]> } = {
    streams: {},
    workspaces: state.workspaces,
    agents: {},
    sessions: {},
    agentSessions: {},
    runs: {},
    runStates: {},
    bindings: {},
    surfaces: {},
    turns: {},
  };
  const workspaceId =
    command.type === 'session.create'
      ? command.workspaceId
      : command.type === 'run.submit'
        ? command.input.workspaceId
        : undefined;
  if (workspaceId) {
    const key = streamKey({ kind: 'workspace', id: workspaceId });
    view.streams[key] = state.streams[key] ?? 0;
  }
  if (command.type === 'session.query' || command.type === 'run.submit') {
    const sessionId = command.type === 'session.query' ? command.sessionId : command.input.sessionId;
    const session = state.sessions[sessionId];
    if (session) view.sessions[sessionId] = session;
    if (command.type === 'run.submit') {
      const row = db
        .prepare(
          "SELECT agent_session_id FROM session_agent_bindings WHERE generation=? AND session_id=? AND role='main'",
        )
        .get(generation, sessionId);
      if (row) {
        const binding = state.bindings[`${sessionId}:${row.agent_session_id}`]!;
        view.bindings[`${sessionId}:${binding.agentSessionId}`] = binding;
        const key = streamKey({ kind: 'agent_session', id: binding.agentSessionId });
        view.streams[key] = state.streams[key] ?? 0;
        const latest = db
          .prepare(
            'SELECT turn_id FROM turns WHERE generation=? AND agent_session_id=? ORDER BY ordinal DESC LIMIT 1',
          )
          .get(generation, binding.agentSessionId);
        if (latest) {
          const turnId = String(latest.turn_id);
          const turn = state.turns[turnId];
          if (turn) view.turns[turnId] = turn;
        }
      }
    }
  }
  if (command.type === 'run.query') {
    const run = state.runStates[command.runId];
    if (run) view.runStates[command.runId] = run;
  }
  if (command.type === 'surface.query') {
    const surface = state.surfaces[command.agentSessionId];
    if (surface) {
      const { requests: _requests, requestedCallIds: _requestedCallIds, ...surfaceView } = surface;
      view.surfaces[command.agentSessionId] = surfaceView;
    }
  }
  return { generation, state: view };
}
function formatPlanSummary(plan: TeamPlanState): string | undefined {
  if (plan.decision !== 'single' || plan.fallback) return undefined;
  const sections: string[] = [];
  const summary = plan.summary?.trim();
  if (summary) sections.push(summary);
  if (plan.evidence?.length) {
    sections.push(['Evidence:', ...plan.evidence.map((item) => `- ${item}`)].join('\n'));
  }
  if (plan.executionSteps?.length) {
    sections.push(
      ['Execution steps:', ...plan.executionSteps.map((item, idx) => `${idx + 1}. ${item}`)].join('\n'),
    );
  }
  if (plan.verificationCriteria?.length) {
    sections.push(
      ['Verification criteria:', ...plan.verificationCriteria.map((item) => `- ${item}`)].join('\n'),
    );
  }
  return sections.length ? sections.join('\n\n') : undefined;
}

function extractLatestTodos(surface: SessionSurface | undefined): readonly TodoItem[] {
  if (!surface) return [];
  for (let i = surface.items.length - 1; i >= 0; i--) {
    const item = surface.items[i]!;
    if (!item.active || item.message.role !== 'tool') continue;
    const outcome = item.message.result.outcome;
    if (
      outcome.status !== 'success' ||
      !outcome.data ||
      typeof outcome.data !== 'object' ||
      Array.isArray(outcome.data)
    )
      continue;
    const data = outcome.data as Record<string, unknown>;
    if ((data.kind !== 'todo_write' && data.kind !== 'review_numeric_data') || !Array.isArray(data.todos))
      continue;
    return data.todos.filter(isTodoItem);
  }
  return [];
}

function isTodoItem(value: unknown): value is TodoItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === 'string' && typeof item.content === 'string' && isTodoStatus(item.status);
}

function found<T>(value: T | undefined): T {
  if (value === undefined) throw new RuntimeError('NOT_FOUND', 'projection entity not found');
  return value;
}
