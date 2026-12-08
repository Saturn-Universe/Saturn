import { RuntimeError } from '@saturn-universe/core';
import type { RuntimeJournal, EventIntent, EventId, CommandId, JournalWriter } from '@saturn-universe/core';
import type { CommandDependencies } from './command-dependencies.js';

type JournalDependencies = CommandDependencies & { reader: CommandDependencies['reader'] & JournalWriter };

export function createRuntimeJournal(d: JournalDependencies): RuntimeJournal {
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
    async append(key, events, turnId, command, actor = { kind: 'runtime', id: 'saturn' }) {
      const commandHash = d.hash(command ?? defaultCommand(events));
      try {
        return await d.reader.appendJournal({
          commandId: key as CommandId,
          commandHash,
          actor,
          hostEpoch: d.epoch,
          events,
          ...(turnId === undefined ? {} : { turnId }),
        });
      } catch (error) {
        if (!(error instanceof RuntimeError) || error.code !== 'VERSION_CONFLICT') throw error;
        const committed = await d.receipt(key, commandHash);
        if (committed) return committed;
        throw error;
      }
    },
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
