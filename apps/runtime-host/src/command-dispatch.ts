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
  idle,
}: {
  execute(request: HostProtocolRequest, signal?: AbortSignal): Promise<JsonValue>;
  epoch: number;
  status(): HostStatusSnapshot | Promise<HostStatusSnapshot>;
  prepareIdleShutdown(stillIdle?: () => boolean): Promise<void>;
  shutdown(): void;
  idle?: {
    timeoutMs?: number | undefined;
    ownsEpoch(epoch: number): boolean;
    blocker(): Promise<HostStatusSnapshot['idleBlocker']>;
    checkpoint(): Promise<NonNullable<HostStatusSnapshot['idleWal']>>;
    failed(error: unknown): void;
  };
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

  const clients = new Set<AbortSignal>();
  let executing = 0;
  let activityGeneration = 0;
  let lastActivityAt = new Date().toISOString();
  let idleWal: HostStatusSnapshot['idleWal'];
  let maintenance: NodeJS.Timeout | undefined;
  function localBlocker() {
    if (shutdownScheduled || stop.signal.aborted) return 'closing';
    if (terminals.size) return 'terminal';
    if (executing || clients.size) return 'client';
    return;
  }
  function activity() {
    lastActivityAt = new Date().toISOString();
    const ticket = ++activityGeneration;
    clearTimeout(maintenance);
    if (!idle || localBlocker()) return;
    const { timeoutMs, ownsEpoch, blocker, checkpoint, failed } = idle;
    const eligible = () => ticket === activityGeneration && !localBlocker() && ownsEpoch(epoch);
    // A terminal event may precede async process cleanup. Retry while that
    // cleanup runs, but never poll an idle or paused database.
    const inspect = async () => {
      if (!eligible()) return;
      const reason = await blocker();
      if (!eligible()) return;
      if (reason === 'work') {
        maintenance = setTimeout(check, 1500).unref();
        return;
      }
      if (reason) return;
      try {
        idleWal = await checkpoint();
      } catch (error) {
        failed(error);
      }
      if (!eligible() || !timeoutMs) return;
      const expire = async () => {
        if (!eligible()) return;
        await prepareIdleShutdown(eligible);
        if (eligible()) scheduleShutdown();
      };
      maintenance = setTimeout(() => {
        void queues.mutations.submit(expire).catch((error: unknown) => {
          if (!eligible()) return;
          if (error instanceof RuntimeError && ['HOST_ACTIVE_RUNS', 'HOST_BUSY'].includes(error.code))
            activity();
          else failed(error);
        });
      }, timeoutMs).unref();
    };
    const check = () => void inspect().catch(failed);
    maintenance = setTimeout(check, Math.min(1000, timeoutMs ?? 1000)).unref();
  }

  // Explicit TUI exit policy is independent of the opt-in inactivity timeout.
  // Connection loss only releases the lease and starts ordinary idle detection.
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
      activity();
      connection.addEventListener(
        'abort',
        () => {
          if (terminals.delete(connection)) activity();
        },
        { once: true },
      );
      return;
    }
    if (!terminals.delete(connection)) return;
    activity();
    if (terminals.size || !policy) return;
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
    clearTimeout(maintenance);
    setImmediate(shutdown);
  }

  return {
    activity,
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
              const ticket = activityGeneration;
              const eligible = () =>
                !localBlocker() &&
                ticket === activityGeneration &&
                !connection.aborted &&
                (!idle || idle.ownsEpoch(epoch));
              if (!eligible()) throw new RuntimeError('HOST_BUSY', 'Host has an attached terminal');
              // This overload checks recoverable Runs as well as active work
              // and rechecks the terminal set just before stopping admission.
              await prepareIdleShutdown(eligible);
              if (!eligible()) throw new RuntimeError('HOST_BUSY', 'Host became active');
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
        // Register before awaiting the provider refresh to invalidate an
        // in-progress automatic shutdown as soon as the open frame arrives.
        if (command.tui === 'open') terminal('open', connection, undefined);
        const snapshot = await status();
        if (command.tui) {
          if (shutdownScheduled) throw new RuntimeError('HOST_CLOSING', 'Host is shutting down');
          if (command.tui === 'exit') terminal('exit', connection, snapshot.exitPolicy);
        }
        const reason = localBlocker() ?? (await idle?.blocker());
        return {
          requestId,
          ok: true,
          result: {
            ...snapshot,
            terminalCount: terminals.size,
            lastActivityAt,
            ...(reason && { idleBlocker: reason }),
            ...(idleWal && { idleWal }),
          } as unknown as JsonValue,
        };
      }
      if (shutdownScheduled) throw new RuntimeError('HOST_CLOSING', 'Host is shutting down');
      if (!clients.has(connection) && !connection.aborted) {
        clients.add(connection);
        connection.addEventListener(
          'abort',
          () => {
            clients.delete(connection);
            activity();
          },
          { once: true },
        );
      }
      executing++;
      activity();
      const lane = commandLanes[command.type];
      const signal = lane === 'mutations' ? undefined : AbortSignal.any([connection, stop.signal]);
      return queues[lane]
        .submit(async () => {
          stop.signal.throwIfAborted();
          if (shutdownScheduled) throw new RuntimeError('HOST_CLOSING', 'Host is shutting down');
          signal?.throwIfAborted();
          return { requestId, ok: true as const, result: await execute(request, signal) };
        })
        .finally(() => {
          executing--;
          activity();
        });
    },
    async close(): Promise<void> {
      clearTimeout(idleTimer);
      clearTimeout(maintenance);
      stop.abort(new RuntimeError('HOST_CLOSING', 'Host is shutting down'));
      await Promise.all(Object.values(queues).map((queue) => queue.close()));
    },
  };
}
