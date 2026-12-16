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
  'session.queue': 'mutations',
  'session.update': 'mutations',
  'run.withdraw': 'mutations',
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
  status(): HostStatusSnapshot | Promise<HostStatusSnapshot>;
  prepareIdleShutdown(stillIdle?: () => boolean): Promise<void>;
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
  const terminals = new Set<AbortSignal>();
  let generation = 0;
  let idleTimer: NodeJS.Timeout | undefined;

  // Only an explicit exit on the registered connection can arm shutdown.
  // Connection loss or switching Hosts just releases this terminal's lease.
  function terminal(
    action: 'open' | 'exit',
    connection: AbortSignal,
    policy: HostStatusSnapshot['exitPolicy'],
  ) {
    if (connection.aborted || shutdownScheduled) return;
    if (action === 'open') {
      if (terminals.has(connection)) return;
      generation++;
      clearTimeout(idleTimer);
      terminals.add(connection);
      connection.addEventListener('abort', () => terminals.delete(connection), { once: true });
      return;
    }
    if (!terminals.delete(connection) || terminals.size || !policy) return;
    const ticket = ++generation;
    const eligible = () =>
      !stop.signal.aborted && !shutdownScheduled && generation === ticket && !terminals.size;
    function check() {
      if (!eligible()) return;
      void queues.mutations
        .submit(async () => {
          if (!eligible()) return;
          if (policy === 'if_idle') await prepareIdleShutdown(eligible);
          if (eligible()) scheduleShutdown();
        })
        .catch((error: unknown) => {
          if (
            eligible() &&
            error instanceof RuntimeError &&
            ['HOST_ACTIVE_RUNS', 'HOST_BUSY'].includes(error.code)
          )
            idleTimer = setTimeout(check, 1000);
        });
    }
    idleTimer = setTimeout(check, 100);
  }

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
        const managed = command.unattendedPid !== undefined;
        if (
          managed &&
          (!command.ifIdle || command.unattendedPid !== process.pid || command.expectedEpoch !== epoch)
        )
          throw new RuntimeError('HOST_EPOCH_MISMATCH', 'Different Host instance');
        if (command.ifIdle) {
          await queues.mutations.submit(async () => {
            if (shutdownScheduled) return;
            if (managed) {
              const eligible = () => !terminals.size && !connection.aborted && !stop.signal.aborted;
              if (!eligible()) throw new RuntimeError('HOST_BUSY', 'Host has an attached terminal');
              // This overload checks recoverable Runs as well as active work
              // and rechecks the terminal set just before stopping admission.
              await prepareIdleShutdown(eligible);
            } else await prepareIdleShutdown();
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
        const snapshot = await status();
        if (command.tui) {
          if (shutdownScheduled) throw new RuntimeError('HOST_CLOSING', 'Host is shutting down');
          terminal(command.tui, connection, snapshot.exitPolicy);
        }
        return {
          requestId,
          ok: true,
          result: { ...snapshot, terminalCount: terminals.size } as unknown as JsonValue,
        };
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
      clearTimeout(idleTimer);
      stop.abort(new RuntimeError('HOST_CLOSING', 'Host is shutting down'));
      await Promise.all(Object.values(queues).map((queue) => queue.close()));
    },
  };
}
