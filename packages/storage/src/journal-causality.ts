import { terminalRunEventTypes } from '@saturn-universe/core';
import type { EventId, EventIntent, EventType, RuntimeEvent } from '@saturn-universe/core';
import type { Row, Statement } from './driver.js';

type JournalEvent = EventIntent | RuntimeEvent;
const columns = {
  runId: 'run_id',
  turnId: 'turn_id',
  stepId: 'step_id',
  callId: 'call_id',
  attemptId: 'attempt_id',
  requestId: 'request_id',
  approvalId: 'approval_id',
  messageId: 'message_id',
  toolStepId: 'tool_step_id',
} as const;
type Field = keyof typeof columns;
const fields = Object.keys(columns) as Field[];
const turnFields = ['stepId', 'callId', 'requestId', 'attemptId'] as const;
type TurnField = (typeof turnFields)[number];
type CausalFact = Readonly<Record<Field, string | undefined>> & {
  readonly id: EventId;
  readonly type: EventType;
  readonly runId: string;
  readonly correlationId: string;
  readonly position: bigint;
};

// The Run-level codes are the fixed prefix used by the schema's partial index.
// Append new codes at the end of causeTypes to preserve stored values.
const runCauseTypes = [
  'run.created',
  'run.started',
  'run.paused',
  'run.cancel_requested',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'turn.started',
  'turn.resumed',
  'turn.completed',
  'turn.failed',
  'turn.interrupted',
  'tool.approval.resolved',
  'tool.call.requested',
  'tool.call.started',
  'tool.call.reconciled',
] as const satisfies readonly EventType[];
const causeTypes = [
  ...runCauseTypes,
  'turn.queued',
  'turn.paused',
  'step.failed',
  'message.user.added',
  'message.assistant.added',
  'model.requested',
  'model.responded',
  'model.failed',
  'tool.approval.requested',
  'tool.call.completed',
  'tool.call.failed',
  'tool.call.denied',
  'tool.call.rejected',
  'tool.call.outcome_unknown',
  'tool.call.settled',
  'run.team.message.sent',
  'run.team.member.stop_requested',
] as const satisfies readonly EventType[];
type CauseType = (typeof causeTypes)[number];
const codeByType = new Map<EventType, number>(causeTypes.map((type, code) => [type, code + 1]));
const runKindFilter = `event_kind IN (${runCauseTypes.map((type) => codeByType.get(type)).join(',')})`;

export const causalIndexMigration = `
CREATE TABLE causal_facts (
  position INTEGER PRIMARY KEY REFERENCES events(position),
  event_kind INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  ${fields
    .slice(1)
    .map((field) => `${columns[field]} TEXT`)
    .join(',\n  ')}
) STRICT;
CREATE INDEX causal_run ON causal_facts(run_id,event_kind,position DESC) WHERE ${runKindFilter};
${fields
  .slice(1)
  .map((field) => {
    const column = columns[field];
    return `CREATE INDEX causal_${column} ON causal_facts(run_id,${column},event_kind,position DESC) WHERE ${column} IS NOT NULL AND event_kind>0;`;
  })
  .join('\n')}
${turnFields
  .map((field) => {
    const column = columns[field];
    return `CREATE INDEX causal_turn_for_${column} ON causal_facts(run_id,${column},position DESC) WHERE turn_id IS NOT NULL AND ${column} IS NOT NULL;`;
  })
  .join('\n')}
`;

function newer(current: CausalFact | undefined, candidate: CausalFact | undefined) {
  return candidate && (!current || candidate.position > current.position) ? candidate : current;
}

function causalKey(runId: string, field: Field, id: string, type?: EventType) {
  return JSON.stringify([runId, field, id, type]);
}

function* factKeys(fact: CausalFact) {
  for (const field of fields) {
    const id = fact[field];
    if (id !== undefined) yield causalKey(fact.runId, field, id, fact.type);
  }
  if (!fact.turnId) return;
  for (const field of turnFields) {
    const id = fact[field];
    if (id !== undefined) yield causalKey(fact.runId, field, id);
  }
}

function factFromRow(row: Row | undefined): CausalFact | undefined {
  if (!row) return undefined;
  return {
    id: row.event_id as EventId,
    type: row.event_type as EventType,
    position: row.position as bigint,
    correlationId: String(row.correlation_id),
    runId: String(row.run_id ?? ''),
    turnId: (row.turn_id as string | undefined) ?? undefined,
    stepId: (row.step_id as string | undefined) ?? undefined,
    callId: (row.call_id as string | undefined) ?? undefined,
    requestId: (row.request_id as string | undefined) ?? undefined,
    attemptId: (row.attempt_id as string | undefined) ?? undefined,
    approvalId: (row.approval_id as string | undefined) ?? undefined,
    messageId: (row.message_id as string | undefined) ?? undefined,
    toolStepId: (row.tool_step_id as string | undefined) ?? undefined,
  };
}

export class CausalIndex {
  private readonly recent = new Map<string, CausalFact>();

  constructor(
    private readonly statement: (sql: string) => Statement,
    private readonly archivedThrough?: () => bigint | undefined,
    private readonly columnar?: () => boolean,
  ) {}

  private remember(key: string, fact: CausalFact) {
    this.recent.delete(key);
    this.recent.set(key, fact);
    if (this.recent.size > 4096) this.recent.delete(this.recent.keys().next().value!);
    return fact;
  }

  publish(facts: readonly CausalFact[]) {
    for (const fact of facts) for (const key of factKeys(fact)) this.remember(key, fact);
  }

  clearCache() {
    this.recent.clear();
  }

  byId(id: EventId) {
    return factFromRow(
      this.statement(
        `SELECT c.*,e.position,e.run_id,e.event_type,e.event_id,e.correlation_id
      FROM ${this.columnar?.() ? 'events_decoded' : 'events'} e LEFT JOIN ${this.columnar?.() ? 'archive_causes' : 'causal_facts'} c USING(position) WHERE e.event_id=?`,
      )
        .safeIntegers()
        .get(id),
    );
  }

  latest(runId: string, field: Field, id: string, type?: CauseType, useCache = false) {
    const key = useCache ? causalKey(runId, field, id, type) : undefined;
    const hot = key === undefined ? undefined : this.recent.get(key);
    if (hot) return hot;
    const entity = field === 'runId' ? '' : ` AND ${columns[field]}=?`;
    const match =
      type === undefined
        ? ' AND turn_id IS NOT NULL'
        : ` AND event_kind=? AND ${field === 'runId' ? runKindFilter : 'event_kind>0'}`;
    const args = [runId, ...(entity ? [id] : []), ...(type === undefined ? [] : [codeByType.get(type)!])];
    // Compacted runs are terminal. New runs only need the tail indexes. Check
    // presence using events_run_position so even a historical run referenced
    // by a later command still searches its full causal history.
    const cutoff = this.archivedThrough?.();
    const tail =
      cutoff !== undefined &&
      !this.statement('SELECT 1 FROM events WHERE run_id=? AND position<=? LIMIT 1').get(runId, cutoff)
        ? ' AND position>' + cutoff
        : '';
    const durable = factFromRow(
      this.statement(
        `SELECT c.*,e.event_type,e.event_id,e.correlation_id FROM (
        SELECT * FROM ${!tail && this.columnar?.() ? 'archive_causes' : 'causal_facts'} WHERE run_id=?${entity}${match}${tail} ORDER BY position DESC LIMIT 1
      ) c JOIN ${this.columnar?.() ? 'events_decoded' : 'events'} e USING(position)`,
      )
        .safeIntegers()
        .get(...args),
    );
    return key !== undefined && durable ? this.remember(key, durable) : durable;
  }

  private insert(fact: CausalFact) {
    if (!fact.runId) return;
    const kind = codeByType.get(fact.type) ?? 0;
    if (!kind && !(fact.turnId && turnFields.some((field) => fact[field] !== undefined))) return;
    this.statement(
      `INSERT INTO causal_facts(position,event_kind,${Object.values(columns).join(',')})
      VALUES(${Array(fields.length + 2)
        .fill('?')
        .join(',')})`,
    ).run(fact.position, kind, ...fields.map((field) => fact[field] ?? null));
  }

  record(event: RuntimeEvent, derived?: CausalFact): CausalFact | undefined {
    if (!runIdOf(event)) return;
    const correlationId = event.metadata.correlationId;
    const fact = derived
      ? { ...derived, correlationId }
      : causalFact(event, BigInt(event.position), correlationId, new CausalBatch(this, []));
    this.insert(fact);
    return fact;
  }

  resolve(intents: readonly EventIntent[], correlation: string, after: bigint, useCache = true) {
    const runs = [...new Set(intents.map(runIdOf).filter((run): run is string => Boolean(run)))];
    const lookup = new CausalBatch(this, runs, useCache);
    for (const { causationId } of intents) if (causationId) lookup.loadExplicit(causationId);
    const facts: CausalFact[] = [];
    const events = intents.map((event, index) => {
      const fact = causalFact(event, after + BigInt(index + 1), correlation, lookup);
      const cause = event.causationId ? lookup.byId(event.causationId) : findCause(event, fact, lookup);
      correlation = cause?.correlationId ?? correlation;
      const derived = { ...fact, correlationId: correlation };
      facts.push(derived);
      lookup.add(derived);
      return event.causationId ? event : { ...event, causationId: cause?.id ?? null };
    });
    return { events, facts, correlationId: correlation };
  }
}

// Only earlier events of this command are visible here. Durable lookups use
// indexed identities and event types, never the decoded event history.
class CausalBatch {
  private readonly pending = new Map<string, CausalFact>();
  private readonly ids = new Map<EventId, CausalFact | undefined>();
  private readonly candidateRuns: Set<string>;

  constructor(
    private readonly index: CausalIndex,
    private readonly runs: readonly string[],
    private readonly useCache = false,
  ) {
    this.candidateRuns = new Set(runs);
  }

  byId(id: EventId) {
    return this.ids.get(id);
  }

  loadExplicit(id: EventId) {
    if (this.ids.has(id)) return;
    const fact = this.index.byId(id);
    this.ids.set(id, fact);
    if (fact && !this.runs.includes(fact.runId)) this.add(fact);
  }

  add(fact: CausalFact) {
    this.ids.set(fact.id, fact);
    this.candidateRuns.add(fact.runId);
    for (const key of factKeys(fact)) {
      this.pending.set(key, newer(this.pending.get(key), fact)!);
    }
  }

  latest(types: readonly CauseType[], field: Field, id: string | undefined, runId?: string) {
    if (id === undefined) return undefined;
    let best: CausalFact | undefined;
    for (const run of runId === undefined ? this.candidateRuns : [runId]) {
      for (const type of types) {
        const local = this.pending.get(causalKey(run, field, id, type));
        const durable =
          !run || (runId === undefined && !this.runs.includes(run)) || local
            ? undefined
            : this.index.latest(run, field, id, type, this.useCache);
        best = newer(best, local ?? durable);
      }
    }
    return best;
  }

  latestTurn(run: string, dimensions: readonly (readonly [TurnField, string | undefined])[]) {
    let best: CausalFact | undefined;
    for (const [field, id] of dimensions) {
      if (id === undefined) continue;
      best = newer(
        best,
        this.pending.get(causalKey(run, field, id)) ??
          (run ? this.index.latest(run, field, id, undefined, this.useCache) : undefined),
      );
    }
    return best?.turnId;
  }
}

function causalFact(
  event: JournalEvent,
  position: bigint,
  correlationId: string,
  lookup: CausalBatch,
): CausalFact {
  const runId = runIdOf(event) ?? '';
  const stepId = stepIdOf(event);
  const callId = toolCallIdOf(event);
  const requestId = requestIdOf(event);
  const attemptId = attemptIdOf(event);
  const dimensions = [
    ['stepId', stepId],
    ['callId', callId],
    ['requestId', requestId],
    ['attemptId', attemptId],
  ] as const;
  const needsToolStep =
    event.type === 'tool.call.completed' ||
    event.type === 'tool.call.failed' ||
    event.type === 'tool.call.outcome_unknown';
  return {
    position,
    toolStepId: needsToolStep
      ? lookup.latest(['tool.call.started'], 'attemptId', attemptId, runId)?.stepId
      : undefined,
    id: event.id,
    type: event.type,
    runId,
    turnId: turnIdOf(event) ?? lookup.latestTurn(runId, dimensions),
    stepId,
    callId,
    attemptId,
    requestId,
    correlationId,
    approvalId:
      event.type === 'tool.approval.requested'
        ? event.payload.request.approvalId
        : event.type === 'tool.approval.resolved'
          ? event.payload.decision.approvalId
          : undefined,
    messageId:
      event.type === 'message.user.added' ||
      event.type === 'message.assistant.added' ||
      event.type === 'tool.call.settled'
        ? event.payload.message.id
        : event.type === 'turn.completed'
          ? event.payload.finalMessageId
          : event.type === 'run.team.message.sent' || event.type === 'run.team.message.read'
            ? event.payload.messageId
            : undefined,
  };
}

function findCause(event: EventIntent, current: CausalFact, lookup: CausalBatch): CausalFact | undefined {
  const latest = (types: readonly CauseType[], field: Field, id?: string, runId?: string) =>
    lookup.latest(types, field, id, runId);
  const { runId: run, turnId: turn, stepId: step, callId: call } = current;
  const sameRun = (types: readonly (typeof runCauseTypes)[number][]) => latest(types, 'runId', run, run);
  const sameTurn = (types: readonly CauseType[]) => latest(types, 'turnId', turn);
  const sameStep = (types: readonly CauseType[]) => latest(types, 'stepId', step);
  const sameCall = (types: readonly CauseType[]) => latest(types, 'callId', call);
  switch (event.type) {
    case 'run.started':
      return sameRun(['run.created']);
    case 'turn.started':
      return sameTurn(['turn.queued']);
    case 'compaction.started':
    case 'compaction.attempt':
    case 'compaction.completed':
    case 'compaction.failed':
      return sameTurn(['turn.started']);
    case 'model.requested':
      return (
        (event.payload.request.retryOf
          ? latest(['model.failed'], 'requestId', event.payload.request.retryOf)
          : undefined) ??
        sameTurn(['message.user.added', 'tool.call.settled']) ??
        sameTurn(['turn.started'])
      );
    case 'model.responded':
      return sameStep(['model.requested']);
    case 'model.failed':
      return latest(['model.requested'], 'requestId', event.payload.requestId);
    case 'message.assistant.added': {
      const request = latest(['model.requested'], 'requestId', event.payload.requestId);
      return request ? latest(['model.responded'], 'stepId', request.stepId) : undefined;
    }
    case 'tool.call.requested':
      return latest(['message.assistant.added'], 'messageId', event.payload.call.assistantMessageId);
    case 'tool.approval.requested':
      return sameCall(['tool.call.requested']);
    case 'tool.approval.resolved':
      return latest(['tool.approval.requested'], 'approvalId', event.payload.decision.approvalId);
    case 'tool.call.started':
      return (
        sameCall(['tool.call.failed']) ??
        sameCall(['tool.call.reconciled']) ??
        sameCall(['tool.approval.resolved']) ??
        sameCall(['tool.call.requested'])
      );
    case 'tool.call.completed':
    case 'tool.call.failed':
    case 'tool.call.outcome_unknown':
      return latest(['tool.call.started'], 'attemptId', event.payload.attemptId);
    case 'tool.call.reconciled':
      return latest(['tool.call.outcome_unknown'], 'attemptId', event.payload.attemptId);
    case 'tool.call.rejected':
    case 'tool.call.denied':
      return sameCall(['tool.approval.resolved']) ?? sameCall(['tool.call.requested']);
    case 'tool.call.settled':
      if (event.payload.message.result.unknownDisposition) return sameCall(['tool.call.outcome_unknown']);
      return (
        sameCall([
          'tool.call.completed',
          'tool.call.failed',
          'tool.call.denied',
          'tool.call.rejected',
          'tool.call.reconciled',
        ]) ?? sameCall(['tool.call.requested'])
      );
    case 'step.started':
      return event.payload.step.kind === 'model'
        ? sameTurn(['message.user.added', 'tool.call.settled'])
        : sameTurn(['tool.call.requested']);
    case 'step.completed':
    case 'step.failed':
    case 'step.interrupted': {
      const modelType = event.type === 'step.completed' ? 'model.responded' : 'model.failed';
      const toolTypes: CauseType[] =
        event.type === 'step.completed'
          ? ['tool.call.completed', 'tool.call.failed']
          : event.type === 'step.failed'
            ? ['tool.call.failed']
            : ['tool.call.outcome_unknown'];
      return sameStep([modelType]) ?? latest(toolTypes, 'toolStepId', step);
    }
    case 'turn.paused':
      return sameTurn(['tool.approval.requested', 'tool.call.outcome_unknown']);
    case 'run.paused':
      return latest(['turn.paused'], 'turnId', event.payload.blockedTurnId);
    case 'turn.resumed':
      return sameRun(['tool.approval.resolved', 'tool.call.reconciled', 'run.paused']);
    case 'run.resumed':
      return sameRun(['turn.resumed', 'tool.approval.resolved', 'tool.call.reconciled', 'run.paused']);
    case 'turn.completed':
      return (
        latest(['message.assistant.added'], 'messageId', event.payload.finalMessageId) ??
        sameTurn(['model.responded'])
      );
    case 'run.team.planned':
      return sameRun(['turn.completed']) ?? sameRun(['run.started']);
    case 'run.team.member.stop_requested':
      return sameTurn(['turn.started', 'turn.resumed']);
    case 'run.team.message.sent':
      return (
        latest(['turn.completed'], 'messageId', event.payload.messageId, run) ??
        sameRun(['tool.call.started', 'tool.call.requested']) ??
        sameRun(['turn.started', 'run.started'])
      );
    case 'run.team.message.read':
      return latest(['run.team.message.sent'], 'messageId', event.payload.messageId, run);
    case 'turn.interrupted':
      if (event.payload.stoppedByMain) return sameTurn(['run.team.member.stop_requested']);
      return sameTurn(['model.failed', 'tool.call.outcome_unknown']) ?? sameRun(['run.cancel_requested']);
    case 'turn.failed':
      return sameTurn(['model.failed', 'step.failed']);
    case 'run.completed':
      return sameRun(['turn.completed']);
    case 'run.failed':
      return sameRun(['turn.failed', 'turn.interrupted']);
    case 'run.cancelled':
      return sameRun(['run.cancel_requested', 'turn.interrupted']);
    case 'agent_session.archived':
      return sameRun(terminalRunEventTypes);
    default:
      return undefined;
  }
}
function toolCallIdOf(event: JournalEvent): string | undefined {
  switch (event.type) {
    case 'tool.call.requested':
      return event.payload.call.id;
    case 'tool.call.rejected':
    case 'tool.call.denied':
    case 'tool.call.outcome_unknown':
    case 'tool.call.reconciled':
    case 'tool.call.failed':
      return event.payload.toolCallId;
    case 'tool.call.started':
      return event.payload.attempt.toolCallId;
    case 'tool.call.completed':
      return event.payload.result.toolCallId;
    case 'tool.call.settled':
      return event.payload.message.result.toolCallId;
    case 'tool.approval.requested':
      return event.payload.request.toolCallId;
    case 'tool.approval.resolved':
      return event.payload.decision.toolCallId;
    default:
      return undefined;
  }
}
function turnIdOf(event: JournalEvent): string | undefined {
  switch (event.type) {
    case 'compaction.started':
    case 'compaction.attempt':
    case 'compaction.completed':
    case 'compaction.failed':
    case 'turn.queued':
    case 'turn.started':
    case 'turn.paused':
    case 'turn.resumed':
    case 'turn.completed':
    case 'turn.failed':
    case 'turn.interrupted':
    case 'run.team.member.stop_requested':
      return event.payload.turnId;
    case 'model.requested':
      return event.payload.request.turnId;
    case 'tool.call.requested':
      return event.payload.turnId;
    case 'message.user.added':
    case 'message.assistant.added':
    case 'tool.call.settled':
      return event.payload.message.turnId;
    case 'step.started':
      return event.payload.step.turnId;
    default:
      return undefined;
  }
}
function stepIdOf(event: JournalEvent): string | undefined {
  switch (event.type) {
    case 'model.requested':
    case 'model.responded':
    case 'model.failed':
      return event.payload.stepId;
    case 'step.started':
      return event.payload.step.id;
    case 'step.completed':
    case 'step.failed':
    case 'step.interrupted':
      return event.payload.stepId;
    case 'tool.call.started':
      return event.payload.attempt.stepId;
    default:
      return undefined;
  }
}
function requestIdOf(event: JournalEvent): string | undefined {
  switch (event.type) {
    case 'model.requested':
      return event.payload.request.id;
    case 'model.responded':
      return event.payload.response.requestId;
    case 'model.failed':
    case 'message.assistant.added':
      return event.payload.requestId;
    default:
      return undefined;
  }
}
function attemptIdOf(event: JournalEvent): string | undefined {
  switch (event.type) {
    case 'tool.call.started':
      return event.payload.attempt.id;
    case 'tool.call.completed':
    case 'tool.call.failed':
    case 'tool.call.outcome_unknown':
    case 'tool.call.reconciled':
      return event.payload.attemptId;
    default:
      return undefined;
  }
}
function runIdOf(event: JournalEvent): string | undefined {
  return 'runId' in event.scope ? event.scope.runId : undefined;
}
