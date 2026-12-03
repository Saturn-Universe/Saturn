import type { ProjectionPayloadWriter } from './projection-payload.js';
import type { ProjectionState, ProjectionChanges, ProjectionCollection } from '@saturn-universe/projections';
import { coreProjectionName, coreProjectionVersion } from '@saturn-universe/projections';
import type { Database, SqlValue, Statement } from './driver.js';

const projectionWrites = new WeakMap<Database, Map<string, Statement>>();
export function writeProjectionRows(
  db: Database,
  s: ProjectionState,
  generation: number,
  payloads: ProjectionPayloadWriter,
  changes?: ProjectionChanges,
): void {
  const collections: { [Name in ProjectionCollection]: Record<string, ProjectionState[Name][string]> } = s;
  const rows = <Name extends ProjectionCollection>(name: Name): ProjectionState[Name][string][] => {
    const values = collections[name];
    return changes
      ? Array.from(changes[name], (key) => values[key]).filter((value) => value !== undefined)
      : Object.values(values);
  };
  let statements = projectionWrites.get(db);
  if (!statements) {
    statements = new Map();
    projectionWrites.set(db, statements);
  }
  const put = (table: string, columns: Record<string, SqlValue>) =>
    upsert(db, statements, table, { generation, ...columns });
  const statement = (sql: string) => {
    let query = statements.get(sql);
    if (!query) {
      query = db.prepare(sql);
      statements.set(sql, query);
    }
    return query;
  };
  const insert = (table: string, columns: Record<string, SqlValue>) => {
    const names = Object.keys(columns);
    statement(
      `INSERT INTO ${table}(generation,${names.join(',')}) VALUES(?,${names.map(() => '?').join(',')})`,
    ).run(generation, ...Object.values(columns));
  };
  const packedJson = (value: unknown) =>
    value === null || value === undefined ? null : payloads.store(value);
  for (const w of rows('workspaces'))
    put('workspaces', { workspace_id: w.id, root_uri: w.rootUri, status: w.status, created_at: w.createdAt });
  for (const a of rows('agents'))
    put('agents', {
      agent_id: a.id,
      workspace_id: a.workspaceId,
      role: a.role,
      default_scope: a.defaultScope,
      mode_ref: a.modeRef,
      created_at: a.createdAt,
    });
  for (const a of rows('sessions'))
    put('sessions', {
      session_id: a.id,
      workspace_id: a.workspaceId,
      title: a.title,
      status: a.status,
      created_at: a.createdAt,
    });
  for (const r of rows('runs'))
    put('runs', {
      run_id: r.id,
      workspace_id: r.workspaceId,
      session_id: r.sessionId,
      input_message_id: r.inputMessageId,
      working_directory_uri: r.workingDirectoryUri,
      status: r.status,
      created_at: r.createdAt,
    });
  for (const a of rows('agentSessions'))
    put('agent_sessions', {
      agent_session_id: a.id,
      workspace_id: a.workspaceId,
      agent_id: a.agentId,
      owner_kind: a.owner.scope,
      owner_session_id: a.owner.scope === 'project' ? null : a.owner.sessionId,
      owner_run_id: a.owner.scope === 'run' ? a.owner.runId : null,
      status: a.status,
      created_at: a.createdAt,
    });
  for (const b of rows('bindings'))
    put('session_agent_bindings', {
      session_id: b.sessionId,
      agent_id: b.agentId,
      agent_session_id: b.agentSessionId,
      role: b.role,
    });
  for (const m of rows('memberships'))
    put('run_agents', {
      run_id: m.runId,
      agent_session_id: m.agentSessionId,
      agent_id: m.agentId,
      role: m.role,
      config_json: JSON.stringify(m.config),
    });
  for (const agent_session_id of changes ? changes.occupancy : Object.keys(s.occupancy)) {
    const run_id = s.occupancy[agent_session_id];
    if (run_id === undefined)
      db.prepare('DELETE FROM agent_session_occupancy WHERE generation=? AND agent_session_id=?').run(
        generation,
        agent_session_id,
      );
    else put('agent_session_occupancy', { agent_session_id, run_id });
  }
  for (const t of rows('turns'))
    put('turns', {
      turn_id: t.id,
      agent_session_id: t.agentSessionId,
      run_id: t.runId,
      input_message_id: t.inputMessageId,
      ordinal: t.ordinal,
      status: t.status,
      terminal_json: json(s.terminal[t.id]),
    });
  for (const step of rows('steps'))
    put('steps', {
      step_id: step.id,
      turn_id: step.turnId,
      ordinal: step.ordinal,
      kind: step.kind,
      status: step.status,
      error_json: json(s.terminal[step.id]),
    });
  for (const r of rows('runStates'))
    put('run_states', {
      run_id: r.runId,
      status: r.status,
      pause_reason: r.pauseReason ?? null,
      last_run_seq: r.lastRunSeq,
      through_position: BigInt(r.throughPosition),
      model_attempts: r.modelAttempts,
      tool_calls_started: r.toolCallsStarted,
      steps_started: r.stepsStarted,
      reserved_tokens: r.reservedTokens,
      usage_json: JSON.stringify(r.chargedUsage),
      active_turn_ids_json: JSON.stringify(r.activeTurnIds),
      blocked_turn_ids_json: JSON.stringify(r.blockedTurnIds),
      unresolved_call_ids_json: JSON.stringify(r.unresolvedCallIds),
      deadline_at: r.deadlineAt ?? null,
    });
  for (const team of rows('teams')) put('teams', { run_id: team.runId, team_json: JSON.stringify(team) });
  // Deactivate replaced messages before inserting their replacement at the same active order.
  const messages = changes
    ? [...changes.messages.values()]
    : Object.values(s.surfaces).flatMap((surface) => surface.items);
  const resultIds = new Map<string, string>();
  for (const { message } of messages)
    if (message.role === 'tool') resultIds.set(message.result.toolCallId, message.id);
  for (const item of messages.sort((a, b) => Number(a.active) - Number(b.active))) {
    const m = item.message;
    put('session_messages', {
      message_id: m.id,
      agent_session_id: m.agentSessionId,
      run_id: m.runId,
      turn_id: m.turnId,
      role: m.role,
      source_event_id: item.sourceEventId,
      order_seq: item.orderSeq,
      order_part: item.orderPart,
      active: Number(item.active),
      superseded_by: item.supersededBy ?? null,
      message_json: payloads.store(m),
    });
  }
  for (const c of rows('calls')) {
    const resultMessageId = resultIds.get(c.call.id) ?? null;
    const result = packedJson(c.result);
    const updated =
      changes &&
      statement(`UPDATE tool_calls SET status=?,
      result_message_id=CASE WHEN ?='settled' THEN COALESCE(?,result_message_id) END,
      result_json=? WHERE generation=? AND tool_call_id=?`).run(
        c.status,
        c.status,
        resultMessageId,
        result,
        generation,
        c.call.id,
      ).changes;
    if (!updated)
      insert('tool_calls', {
        tool_call_id: c.call.id,
        agent_session_id: c.agentSessionId,
        run_id: c.runId,
        turn_id: c.turnId,
        assistant_message_id: c.call.assistantMessageId,
        provider_call_id: c.call.providerCallId,
        call_index: c.call.callIndex,
        execution_key: c.executionKey,
        policy_version: c.policyVersion,
        status: c.status,
        call_json: payloads.store(c.call),
        definition_json: packedJson(c.definition),
        result_message_id: resultMessageId,
        result_json: result,
      });
    for (const a of c.attempts) {
      if (changes && !changes.attempts.has(a.id)) continue;
      const fact = s.attempts[a.id]!;
      put('tool_executions', {
        attempt_id: a.id,
        tool_call_id: a.toolCallId,
        step_id: a.stepId,
        attempt_number: a.number,
        execution_key: a.executionKey,
        executor_instance_id: a.executorInstanceId,
        host_epoch: a.hostEpoch,
        started_at: a.startedAt,
        status: fact.status,
        observation_json: packedJson(fact.observation),
        retry_at: fact.retryAt ?? null,
      });
    }
  }
  for (const a of rows('approvals'))
    put('tool_approvals', {
      approval_id: a.request.approvalId,
      tool_call_id: a.request.toolCallId,
      status: !a.decision ? 'pending' : a.decision.approved ? 'approved' : 'denied',
      request_json: JSON.stringify(a.request),
      decision_json: json(a.decision),
      expires_at: a.request.expiresAt,
    });
  for (const m of rows('models')) {
    const mutable = {
      responded_event_id: m.respondedEventId ?? null,
      status: m.status,
      response_json: packedJson(m.response),
      assistant_message_id: m.assistantMessageId ?? null,
      failure_json: json(m.failure),
      charged_usage_json: json(m.chargedUsage),
      reserved_tokens: m.status === 'requested' ? m.request.budget.reservedTotalTokens : 0,
      retry_at: m.retryAt ?? null,
    };
    if (
      changes &&
      statement(`UPDATE model_requests SET ${Object.keys(mutable)
        .map((column) => `${column}=?`)
        .join(',')}
      WHERE generation=? AND request_id=?`).run(...Object.values(mutable), generation, m.request.id).changes
    )
      continue;
    insert('model_requests', {
      request_id: m.request.id,
      requested_event_id: m.requestedEventId,
      agent_session_id: m.request.agentSessionId,
      run_id: m.request.runId,
      turn_id: m.request.turnId,
      step_id: m.stepId,
      request_json: payloads.store(m.request),
      ...mutable,
    });
  }
  for (const scope_key of changes ? changes.streams : Object.keys(s.streams)) {
    const last_stream_seq = s.streams[scope_key]!;
    put('projection_checkpoints', {
      projection_name: coreProjectionName,
      scope_key,
      projection_version: coreProjectionVersion,
      last_stream_seq,
      last_position: BigInt(s.streamPositions[scope_key]!),
    });
  }
}
function json(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}
function upsert(
  db: Database,
  statements: Map<string, Statement>,
  table: string,
  values: Record<string, SqlValue>,
): void {
  const columns = Object.keys(values);
  const key = table + ':' + columns.join(',');
  let statement = statements.get(key);
  if (!statement) {
    statement = db.prepare(
      `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')}) ON CONFLICT DO UPDATE SET ${columns.map((key) => `${key}=excluded.${key}`).join(',')}`,
    );
    statements.set(key, statement);
  }
  statement.run(...Object.values(values));
}
