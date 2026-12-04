import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { attach } from './attach.js';
import { CliError, safeCode } from './cli-diagnostics.js';
import type { RenderProgressEvent } from './renderer.js';
import type { CliResult } from './results.js';

interface FollowOptions {
  readonly runId: string;
  readonly after: string;
  readonly interactiveProgress?: true;
  readonly approvals: {
    readonly resolved: number;
    observe(snapshot: CliResult['pendingApprovals']): void;
    finishPause(runId: string, reason: string | undefined, signal: AbortSignal): Promise<void>;
  };
  onReconnect(message: string): void;
  // A view can report a diagnostic from this page and avoid a redundant run query on failure.
  onPage(page: CliResult, events: readonly RenderProgressEvent[]): boolean;
}

export function createReplRunObserver(
  workdir: string,
  runCursors: Map<string, string>,
  recoverLocalHost?: (code: string, signal: AbortSignal) => Promise<void>,
) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let activeAttempt: AbortController | undefined;

  function detach(): boolean {
    if (!activeAttempt || activeAttempt.signal.aborted) return false;
    activeAttempt.abort();
    return true;
  }

  return {
    get active() {
      return activeAttempt !== undefined;
    },
    detach,
    close() {
      lifetime.abort();
      detach();
    },
    async follow({ runId, after, interactiveProgress, approvals, onReconnect, onPage }: FollowOptions) {
      let cursor = after;
      let lastPosition = -1n;
      let recovered = false;
      while (!signal.aborted) {
        const resolvedBeforeAttach = approvals.resolved;
        const attempt = new AbortController();
        activeAttempt = attempt;
        let reportedError = false;
        let result: Awaited<ReturnType<typeof attach>>;
        try {
          result = await attach(
            workdir,
            {
              runId,
              ...(interactiveProgress ? { interactiveProgress } : {}),
              initialPollMs: 16,
              ...(recoverLocalHost && {
                async recoverLocalHost(code, recoverySignal) {
                  if (recovered) throw new CliError(code);
                  recovered = true;
                  await recoverLocalHost(code, recoverySignal);
                },
              }),
              values: { after: cursor, 'poll-ms': '100', 'timeout-ms': '0', reconnect: true },
              commandId: randomUUID(),
            },
            (frame) => {
              if (signal.aborted) return;
              if (!frame.ok) {
                onReconnect(
                  `[Reconnecting] ${safeCode(frame.error.code)} (cursor=${frame.cursor ?? cursor})`,
                );
                return;
              }
              const page = frame.result;
              const events = (page.events ?? []).filter((event) => {
                const position = BigInt(event.position);
                if (position <= lastPosition) return false;
                lastPosition = position;
                return true;
              });
              if (onPage(page, events)) reportedError = true;
              if (page.cursor !== undefined) runCursors.set(runId, page.cursor);
              approvals.observe(page.pendingApprovals);
            },
            attempt.signal,
          );
        } finally {
          activeAttempt = undefined;
        }

        cursor = result.cursor;
        runCursors.set(runId, cursor);
        const outcome = { ...result, reportedError };
        if (result.detached || result.status !== 'paused') return outcome;
        if (signal.aborted) return;

        try {
          await approvals.finishPause(runId, result.pauseReason, signal);
        } catch (error) {
          if (!signal.aborted) throw error;
          return;
        }
        if (approvals.resolved <= resolvedBeforeAttach) return outcome;
        if (!signal.aborted) await delay(20);
      }
    },
  };
}
