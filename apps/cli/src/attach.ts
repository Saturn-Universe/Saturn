import { setTimeout as delay } from 'node:timers/promises';
import { isTerminalRunStatus } from '@saturn-universe/protocol';
import type { RunProgressPage, TerminalRunStatus } from '@saturn-universe/protocol';
import { MAX_HOST_REQUEST_TIMEOUT_MS, type HostTarget } from './client.js';
import { CliError, isHostConnectionError } from './cli-diagnostics.js';
import { integer, runProgressCommand } from './commands.js';
import type { RunProgressArguments } from './commands.js';
import { sendHostCommand } from './host-command.js';
import type { CliOutput } from './results.js';

export async function attach(
  root: HostTarget,
  args: RunProgressArguments & {
    readonly initialPollMs?: number;
    readonly followPaused?: boolean;
    readonly recoverLocalHost?: (code: string, signal: AbortSignal) => Promise<void>;
  },
  output: (frame: CliOutput) => void,
  signal: AbortSignal,
): Promise<{
  cursor: string;
  status?: TerminalRunStatus | 'paused';
  pauseReason?: string;
  deliveryOutcome?: RunProgressPage['deliveryOutcome'];
  completionWarning?: RunProgressPage['completionWarning'];
  detached?: boolean;
}> {
  const pollMs = integer(args.values['poll-ms'], 250, 60000);
  let nextPollMs = Math.min(args.initialPollMs ?? pollMs, pollMs);
  const rawTimeout = args.values['timeout-ms'];
  const unlimited = rawTimeout === '0';
  const timeoutMs = unlimited ? Infinity : integer(rawTimeout, 300000, 2147483647);
  const deadline = unlimited ? Infinity : performance.now() + timeoutMs;
  const observation = unlimited ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const finished = () => observation.aborted || performance.now() >= deadline;
  let cursor = String(args.values.after ?? '0');
  let last = '';
  let lastStream = '';
  const recover = typeof root === 'string' ? args.recoverLocalHost : undefined;
  let connectionFailures = 0;
  let attemptedStorageRecovery = false;
  let retryDelayMs = pollMs;
  while (!finished()) {
    const requestTimeout = Math.min(
      MAX_HOST_REQUEST_TIMEOUT_MS,
      Math.max(1, Math.ceil(deadline - performance.now())),
    );
    try {
      const page = await sendHostCommand(root, runProgressCommand(args, cursor), {
        commandId: args.commandId,
        timeoutMs: requestTimeout,
        signal: observation,
      });
      if (finished()) break;
      connectionFailures = 0;
      attemptedStorageRecovery = false;
      retryDelayMs = pollMs;
      cursor = page.cursor;
      const marker = JSON.stringify([
        cursor,
        page.status,
        page.pauseReason,
        page.completionGuardReason,
        page.completionWarning,
        page.pluginBlock?.code,
        page.pluginBlock?.message,
        page.draft?.requestId,
        page.draft?.revision,
        page.pendingApprovals?.map(({ approvalId }) => approvalId),
        ...(args.interactiveProgress ? [page.liveAgents ?? {}, page.telemetry ?? {}] : []),
      ]);
      // Only fresh text resets the backoff. Telemetry and stale drafts must not
      // keep a quiet Host at the interactive refresh rate.
      if (args.interactiveProgress && args.initialPollMs) {
        const stream = JSON.stringify([
          page.draft?.requestId,
          page.draft?.revision,
          ...Object.values(page.liveAgents ?? {}).flatMap((agent) =>
            agent.phase === 'thinking' && agent.reasoningSummary
              ? [agent.requestId, agent.reasoningSummary]
              : [],
          ),
        ]);
        if (stream !== lastStream) nextPollMs = Math.min(args.initialPollMs, pollMs);
        lastStream = stream;
      }
      if (page.events.length || marker !== last) output({ ok: true, type: 'progress', result: page });
      last = marker;
      if (!page.hasMore && !args.followPaused && page.pluginBlock)
        return { cursor, status: 'paused', pauseReason: page.pluginBlock.code };
      if (
        !page.hasMore &&
        ((!args.followPaused && page.status === 'paused') || isTerminalRunStatus(page.status))
      )
        return {
          cursor,
          status: page.status,
          ...(page.pauseReason ? { pauseReason: page.pauseReason } : {}),
          ...(page.deliveryOutcome ? { deliveryOutcome: page.deliveryOutcome } : {}),
          ...(page.completionWarning ? { completionWarning: page.completionWarning } : {}),
        };
      if (page.hasMore) continue;
    } catch (error) {
      if (finished()) break;
      const storageFailed = error instanceof CliError && error.code === 'STORAGE_UNAVAILABLE';
      if (!(args.values.reconnect && (reconnectable(error) || (recover && storageFailed)))) throw error;
      nextPollMs = retryDelayMs;
      retryDelayMs = Math.max(pollMs, Math.min(5000, retryDelayMs * 2));
      if (last !== error.code)
        output({
          ok: false,
          type: 'reconnecting',
          cursor,
          error: { code: error.code, diagnosticId: error.diagnosticId, retryable: error.retryable },
        });
      last = error.code;
      if (recover && (storageFailed || isHostConnectionError(error.code))) {
        connectionFailures++;
        if (storageFailed || error.code === 'HOST_UNAVAILABLE' || connectionFailures >= 3) {
          if (storageFailed && attemptedStorageRecovery) throw error;
          connectionFailures = 0;
          try {
            await recover(error.code, observation);
            if (storageFailed) attemptedStorageRecovery = true;
          } catch (recoveryError) {
            if (finished()) break;
            if (
              !reconnectable(recoveryError) &&
              !(recoveryError instanceof CliError && recoveryError.code === 'WORKSPACE_OWNED')
            )
              throw recoveryError;
          }
        }
      }
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(nextPollMs, remaining), undefined, { signal: observation }).catch(() => {});
    nextPollMs = Math.min(pollMs, nextPollMs * 2);
  }
  if (!signal.aborted) throw new CliError('HOST_TIMEOUT');
  return { cursor, detached: true };
}

function reconnectable(error: unknown): error is CliError {
  return (
    error instanceof CliError &&
    (isHostConnectionError(error.code) ||
      (error.retryable && ['HOST_BUSY', 'STORAGE_BUSY'].includes(error.code)))
  );
}
