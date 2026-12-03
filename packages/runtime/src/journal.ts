import {
  eventPositionCodec,
  isTerminalRunEventType,
  RuntimeError,
  streamsRequiredForCommit,
  terminalRunEventTypes,
} from '@saturn-universe/core';
import type {
  RuntimeJournal,
  EventIntent,
  EventId,
  CommandId,
  TurnId,
  RuntimeStateReader,
  RuntimeEvent,
  JournalReader,
  JournalAppendSnapshot,
} from '@saturn-universe/core';
import type { CommandDependencies } from './command-dependencies.js';
type JournalEvent = EventIntent | RuntimeEvent;
type JournalDependencies = CommandDependencies & {
  stateReader: RuntimeStateReader;
  reader: CommandDependencies['reader'] & JournalReader;
};
interface CausalFact {
  readonly id: EventId;
  readonly type: JournalEvent['type'];
  readonly runId: string | undefined;
  readonly turnId: string | undefined;
  readonly stepId: string | undefined;
  readonly callId: string | undefined;
  readonly attemptId: string | undefined;
  readonly requestId: string | undefined;
  readonly approvalId: string | undefined;
  readonly messageId: string | undefined;
  readonly correlationId: string;
}

export class CausationIndex {
  readonly facts = new Map<string, CausalFact>();
  through = eventPositionCodec.parse('0');
  terminal = false;

  add(event: RuntimeEvent): void {
    if (isTerminalRunEventType(event.type)) this.terminal = true;
    const fact = causalFact(event, event.metadata.correlationId, () => [...this.facts.values()]);
    // Only the latest fact for each type/entity is needed to infer the next cause.
    const entity =
      fact.attemptId ??
      fact.requestId ??
      fact.callId ??
      fact.stepId ??
      fact.turnId ??
      fact.messageId ??
      fact.runId ??
      fact.id;
    const key = `${fact.type}:${entity}`;
    this.facts.delete(key);
    this.facts.set(key, fact);
    while (this.facts.size > 4096) this.facts.delete(this.facts.keys().next().value!);
    if (BigInt(event.position) > BigInt(this.through)) this.through = event.position;
  }
}

export function createRuntimeJournal(d: JournalDependencies): RuntimeJournal {
  let tail = Promise.resolve();
  const indexes = new Map<string, CausationIndex>();
  return {
    event(type, scope, payload, causationId = null) {
      return {
        id: d.id() as EventId,
        type,
        eventVersion: 1,
        scope,
        payload,
        occurredAt: d.now(),
        causationId,
      } as EventIntent;
    },
    receipt(key, command) {
      return d.receipt(key, d.hash(command));
    },
    append(key, build, turnId?: TurnId, command?: unknown, actor = { kind: 'runtime', id: 'saturn' }) {
      const work = tail.then(async () => {
        const step =
          typeof build === 'function' && turnId
            ? { turnId, ordinal: await d.reader.nextStepOrdinal(turnId) }
            : undefined;
        const built = typeof build === 'function' ? build(step?.ordinal ?? 1) : build;
        const commandHash = d.hash(command ?? defaultCommand(built));
        const previous = await d.receipt(key, commandHash);
        if (previous) return previous;
        const streams = streamsRequiredForCommit(built);
        const runIds = [
          ...new Set(
            built.flatMap((event) =>
              'runId' in event.scope && event.scope.runId ? [event.scope.runId] : [],
            ),
          ),
        ];
        let snapshot: JournalAppendSnapshot;
        try {
          snapshot = await d.reader.readJournalAppendSnapshot(
            [...streams.values()],
            runIds.map((runId) => ({ runId, after: indexes.get(runId)?.through })),
            step,
          );
        } catch (error) {
          if (error instanceof RuntimeError && error.code === 'VERSION_CONFLICT') {
            // The same command may have won the race before the snapshot was read.
            const concurrentReceipt = await d.receipt(key, commandHash);
            if (concurrentReceipt) return concurrentReceipt;
          }
          throw error;
        }
        const { expected, tails } = snapshot;
        const facts: CausalFact[] = [];
        for (const { runId, events } of tails) {
          const index = indexes.get(runId) ?? new CausationIndex();
          for (const event of events) index.add(event);
          indexes.delete(runId);
          indexes.set(runId, index);
          facts.push(...index.facts.values());
        }
        const explicitIds = built.flatMap((event) =>
          event.causationId && !facts.some((fact) => fact.id === event.causationId)
            ? [event.causationId]
            : [],
        );
        if (explicitIds.length) {
          for (const event of await d.reader.readForRuns([], explicitIds))
            facts.push(causalFact(event, event.metadata.correlationId));
        }
        const events: EventIntent[] = [];
        const readFacts = () => facts;
        let correlation = key;
        for (const event of built) {
          let fact = causalFact(event, correlation, readFacts);
          const cause = event.causationId
            ? facts.find((fact) => fact.id === event.causationId)
            : findCause(event, fact, facts);
          if (cause) {
            correlation = cause.correlationId;
            fact = { ...fact, correlationId: correlation };
          }
          events.push(event.causationId ? event : { ...event, causationId: cause?.id ?? null });
          facts.push(fact);
        }
        try {
          const receipt = await d.commit.commit({
            commandId: key as CommandId,
            commandHash,
            correlationId: correlation,
            actor,
            hostEpoch: d.epoch,
            events,
            expected,
          });
          for (const event of receipt.events) {
            const runId = runIdOf(event);
            if (runId) indexes.get(runId)?.add(event);
          }
          for (const [runId, index] of indexes) if (index.terminal) indexes.delete(runId);
          while (indexes.size > 64) indexes.delete(indexes.keys().next().value!);
          return receipt;
        } catch (error) {
          for (const runId of runIds) indexes.delete(runId);
          throw error;
        }
      });
      tail = work.then(
        () => undefined,
        () => undefined,
      );
      return work;
    },
  };
}

function causalFact(
  event: JournalEvent,
  correlationId: string,
  readFacts?: () => readonly CausalFact[],
): CausalFact {
  const runId = runIdOf(event);
  const stepId = stepIdOf(event);
  const callId = toolCallIdOf(event);
  const requestId = requestIdOf(event);
  const attemptId = attemptIdOf(event);
  let turnId = turnIdOf(event);
  if (
    turnId === undefined &&
    readFacts &&
    (stepId !== undefined || callId !== undefined || requestId !== undefined || attemptId !== undefined)
  ) {
    turnId = lastMatch(
      readFacts(),
      (fact) =>
        fact.runId === runId &&
        fact.turnId !== undefined &&
        ((stepId !== undefined && fact.stepId === stepId) ||
          (callId !== undefined && fact.callId === callId) ||
          (requestId !== undefined && fact.requestId === requestId) ||
          (attemptId !== undefined && fact.attemptId === attemptId)),
    )?.turnId;
  }
  return {
    id: event.id,
    type: event.type,
    runId,
    turnId,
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

function defaultCommand(events: readonly EventIntent[]): unknown {
  const generated = new Map<string, string>();
  const identify = (value: string) => {
    if (!generated.has(value)) generated.set(value, `generated:${generated.size}`);
  };
  for (const event of events) {
    switch (event.type) {
      case 'step.started':
        identify(event.payload.step.id);
        break;
      case 'model.requested':
        identify(event.payload.request.id);
        if (event.payload.request.attempt === 1) identify(event.payload.request.callGroupId);
        break;
      case 'message.user.added':
      case 'message.assistant.added':
      case 'tool.call.settled':
        identify(event.payload.message.id);
        if (event.payload.message.role === 'assistant')
          for (const call of event.payload.message.toolCalls) identify(call.id);
        break;
      case 'tool.call.requested':
        identify(event.payload.call.id);
        break;
      case 'tool.call.started':
        identify(event.payload.attempt.id);
        break;
      case 'tool.approval.requested':
        identify(event.payload.request.approvalId);
        break;
    }
  }
  const normalize = (value: unknown): unknown => {
    if (typeof value === 'string') return generated.get(value) ?? value;
    if (Array.isArray(value)) return value.map(normalize);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) => {
        // Adapter/user JSON is semantic input, including any IDs or timestamps it contains.
        if (
          [
            'arguments',
            'content',
            'data',
            'structuredOutput',
            'responses',
            'inputSchema',
            'outputSchema',
          ].includes(key)
        )
          return [[key, item]];
        if (key === 'executionKey' && typeof item === 'string')
          return [
            [
              key,
              item
                .split(':')
                .map((part) => generated.get(part) ?? part)
                .join(':'),
            ],
          ];
        if (
          [
            'startedAt',
            'createdAt',
            'decidedAt',
            'retryAt',
            'expiresAt',
            'executorInstanceId',
            'hostEpoch',
          ].includes(key)
        )
          return [];
        if (key === 'ordinal') return [];
        return [[key, normalize(item)]];
      }),
    );
  };
  return events.map(({ type, scope, payload }) => ({ type, scope, payload: normalize(payload) }));
}

function findCause(
  event: EventIntent,
  current: CausalFact,
  facts: readonly CausalFact[],
): CausalFact | undefined {
  const latest = (types: readonly CausalFact['type'][], predicate: (fact: CausalFact) => boolean) =>
    lastMatch(facts, (fact) => types.includes(fact.type) && predicate(fact));
  const { runId: run, turnId: turn, stepId: step, callId: call } = current;
  const sameRun = (fact: CausalFact) => fact.runId === run;
  const sameTurn = (fact: CausalFact) => turn !== undefined && fact.turnId === turn;
  const sameStep = (fact: CausalFact) => step !== undefined && fact.stepId === step;
  const sameCall = (fact: CausalFact) => call !== undefined && fact.callId === call;
  switch (event.type) {
    case 'run.started':
      return latest(['run.created'], sameRun);
    case 'turn.started':
      return latest(['turn.queued'], sameTurn);
    case 'model.requested':
      return (
        (event.payload.request.retryOf
          ? latest(['model.failed'], (fact) => fact.requestId === event.payload.request.retryOf)
          : undefined) ??
        latest(['message.user.added', 'tool.call.settled'], sameTurn) ??
        latest(['turn.started'], sameTurn)
      );
    case 'model.responded':
      return latest(['model.requested'], sameStep);
    case 'model.failed':
      return latest(['model.requested'], (fact) => fact.requestId === event.payload.requestId);
    case 'message.assistant.added': {
      const request = latest(['model.requested'], (fact) => fact.requestId === event.payload.requestId);
      return request ? latest(['model.responded'], (fact) => fact.stepId === request.stepId) : undefined;
    }
    case 'tool.call.requested':
      return latest(
        ['message.assistant.added'],
        (fact) => fact.messageId === event.payload.call.assistantMessageId,
      );
    case 'tool.approval.requested':
      return latest(['tool.call.requested'], sameCall);
    case 'tool.approval.resolved':
      return latest(
        ['tool.approval.requested'],
        (fact) => fact.approvalId === event.payload.decision.approvalId,
      );
    case 'tool.call.started':
      return (
        latest(['tool.call.failed'], sameCall) ??
        latest(['tool.call.reconciled'], sameCall) ??
        latest(['tool.approval.resolved'], sameCall) ??
        latest(['tool.call.requested'], sameCall)
      );
    case 'tool.call.completed':
    case 'tool.call.failed':
    case 'tool.call.outcome_unknown':
      return latest(['tool.call.started'], (fact) => fact.attemptId === event.payload.attemptId);
    case 'tool.call.reconciled':
      return latest(['tool.call.outcome_unknown'], (fact) => fact.attemptId === event.payload.attemptId);
    case 'tool.call.rejected':
    case 'tool.call.denied':
      return latest(['tool.approval.resolved'], sameCall) ?? latest(['tool.call.requested'], sameCall);
    case 'tool.call.settled':
      return (
        latest(
          [
            'tool.call.completed',
            'tool.call.failed',
            'tool.call.denied',
            'tool.call.rejected',
            'tool.call.reconciled',
          ],
          sameCall,
        ) ?? latest(['tool.call.requested'], sameCall)
      );
    case 'step.started':
      return event.payload.step.kind === 'model'
        ? latest(['message.user.added', 'tool.call.settled'], sameTurn)
        : latest(['tool.call.requested'], sameTurn);
    case 'step.completed':
    case 'step.failed':
    case 'step.interrupted': {
      const modelType = event.type === 'step.completed' ? 'model.responded' : 'model.failed';
      const toolTypes: CausalFact['type'][] =
        event.type === 'step.completed'
          ? ['tool.call.completed', 'tool.call.failed']
          : event.type === 'step.failed'
            ? ['tool.call.failed']
            : ['tool.call.outcome_unknown'];
      return (
        latest([modelType], sameStep) ??
        latest(toolTypes, (fact) => {
          const started = latest(
            ['tool.call.started'],
            (candidate) => candidate.attemptId === fact.attemptId,
          );
          return started?.stepId === step;
        })
      );
    }
    case 'turn.paused':
      return latest(['tool.approval.requested', 'tool.call.outcome_unknown'], sameTurn);
    case 'run.paused':
      return latest(['turn.paused'], (fact) => fact.turnId === event.payload.blockedTurnId);
    case 'turn.resumed':
      return latest(['tool.approval.resolved', 'tool.call.reconciled', 'run.paused'], sameRun);
    case 'run.resumed':
      return latest(
        ['turn.resumed', 'tool.approval.resolved', 'tool.call.reconciled', 'run.paused'],
        sameRun,
      );
    case 'turn.completed':
      return (
        latest(['message.assistant.added'], (fact) => fact.messageId === event.payload.finalMessageId) ??
        latest(['model.responded'], sameTurn)
      );
    case 'run.team.planned':
      return latest(['turn.completed'], sameRun) ?? latest(['run.started'], sameRun);
    case 'run.team.member.stop_requested':
      return latest(['turn.started', 'turn.resumed'], sameTurn);
    case 'run.team.message.sent':
      return (
        latest(['turn.completed'], (fact) => fact.messageId === event.payload.messageId && sameRun(fact)) ??
        latest(['tool.call.started', 'tool.call.requested'], sameRun) ??
        latest(['turn.started', 'run.started'], sameRun)
      );
    case 'run.team.message.read':
      return latest(
        ['run.team.message.sent'],
        (fact) => fact.messageId === event.payload.messageId && sameRun(fact),
      );
    case 'turn.interrupted':
      if (event.payload.stoppedByMain) return latest(['run.team.member.stop_requested'], sameTurn);
      return (
        latest(['model.failed', 'tool.call.outcome_unknown'], sameTurn) ??
        latest(['run.cancel_requested'], sameRun)
      );
    case 'turn.failed':
      return latest(['model.failed', 'step.failed'], sameTurn);
    case 'run.completed':
      return latest(['turn.completed'], sameRun);
    case 'run.failed':
      return latest(['turn.failed', 'turn.interrupted'], sameRun);
    case 'run.cancelled':
      return latest(['run.cancel_requested', 'turn.interrupted'], sameRun);
    case 'agent_session.archived':
      return latest(terminalRunEventTypes, sameRun);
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
function stepIdOf(event: JournalEvent | undefined): string | undefined {
  if (!event) return undefined;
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
function lastMatch<T>(values: readonly T[], predicate: (value: T) => boolean): T | undefined {
  for (let index = values.length - 1; index >= 0; index--)
    if (predicate(values[index]!)) return values[index];
  return undefined;
}
