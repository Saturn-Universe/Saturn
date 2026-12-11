import { RuntimeError } from '@saturn-universe/core';
import type { HostCommand, HostProtocolRequest, JsonValue } from '@saturn-universe/core';
import type { HostCommandResults, HostStatusSnapshot, ProtocolReply } from '@saturn-universe/protocol';
import { CommandQueue } from './ipc.js';

type Lane = 'reads' | 'progress' | 'mutations' | 'sideQuestions';
type QueuedCommand = Exclude<HostCommand['type'], 'host.status' | 'host.shutdown'>;

const commandLanes = {
  'context.query': 'reads',
  'run.model': 'reads',
  'run.progress': 'progress',
  'run.query': 'reads',
  'run.summary': 'reads',
  'run.timeline': 'reads',
  'session.export': 'reads',
  'session.history': 'reads',
  'session.history.message': 'reads',
  'session.list': 'reads',
  'session.query': 'reads',
  'session.usage': 'reads',
  'surface.query': 'reads',
  'team.inbox': 'reads',
  'team.query': 'reads',
  'workspace.query': 'reads',
  'run.cancel': 'mutations',
  'run.resume': 'mutations',
  'run.steer': 'mutations',
  'board.action': 'mutations',
  'agent.message': 'mutations',
  'agent.followup': 'mutations',
  'run.submit': 'mutations',
  'session.create': 'mutations',
  'session.mode.select': 'mutations',
  'surface.compact': 'mutations',
  'tool.approval.resolve': 'mutations',
  'operator.respond': 'mutations',
  'tool.reconcile': 'mutations',
  'workspace.create': 'mutations',
  'session.btw': 'sideQuestions',
} satisfies Record<QueuedCommand, Lane>;

export function createCommandDispatch({
  execute,
  epoch,
  status,
  prepareIdleShutdown,
  shutdown,
}: {
  execute(request: HostProtocolRequest, signal?: AbortSignal): Promise<JsonValue>;
  epoch: number;
  status(): HostStatusSnapshot;
  prepareIdleShutdown(): Promise<void>;
  shutdown(): void;
}) {
  const queues = {
    reads: new CommandQueue(),
    progress: new CommandQueue(),
    mutations: new CommandQueue(),
    sideQuestions: new CommandQueue(),
  } satisfies Record<Lane, CommandQueue>;
  const stop = new AbortController();
  let shutdownScheduled = false;
  function scheduleShutdown() {
    if (shutdownScheduled) return;
    shutdownScheduled = true;
    setImmediate(shutdown);
  }

  return {
    async submit(request: HostProtocolRequest, connection: AbortSignal): Promise<ProtocolReply> {
      const { requestId, command } = request;
      if (command.type === 'host.shutdown') {
        if (command.expectedEpoch !== undefined && command.expectedEpoch !== epoch)
          throw new RuntimeError('HOST_EPOCH_MISMATCH', 'Shutdown targets a different Host epoch');
        if (command.ifIdle) {
          await queues.mutations.submit(async () => {
            if (shutdownScheduled) return;
            await prepareIdleShutdown();
            scheduleShutdown();
          });
        } else scheduleShutdown();
        return {
          requestId,
          ok: true,
          result: { stopping: true } satisfies HostCommandResults['host.shutdown'],
        };
      }
      stop.signal.throwIfAborted();
      if (command.type === 'host.status') {
        return { requestId, ok: true, result: status() as unknown as JsonValue };
      }
      const lane = commandLanes[command.type];
      const signal = lane === 'mutations' ? undefined : AbortSignal.any([connection, stop.signal]);
      return queues[lane].submit(async () => {
        stop.signal.throwIfAborted();
        if (shutdownScheduled) throw new RuntimeError('HOST_CLOSING', 'Host is shutting down');
        signal?.throwIfAborted();
        return { requestId, ok: true, result: await execute(request, signal) };
      });
    },
    async close(): Promise<void> {
      stop.abort(new RuntimeError('HOST_CLOSING', 'Host is shutting down'));
      await Promise.all(Object.values(queues).map((queue) => queue.close()));
    },
  };
}
