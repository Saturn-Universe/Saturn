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
  let closed = false;
  let activeFollow: AbortController | undefined;

  function detach(): boolean {
    if (!activeFollow || activeFollow.signal.aborted) return false;
    activeFollow.abort();
    return true;
  }

  return {
    get active() {
      return activeFollow !== undefined;
    },
    detach,
    close() {
      closed = true;
      detach();
    },
    async follow({ runId, after, interactiveProgress, approvals, onReconnect, onPage }: FollowOptions) {
      if (closed) return;
      let cursor = after;
      let lastPosition = -1n;
      let recovered = false;
      const controller = new AbortController();
      const { signal } = controller;
      const aborted = new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      activeFollow = controller;
      try {
        while (!signal.aborted) {
          const resolvedBeforeAttach = approvals.resolved;
          let reportedError = false;
          const result = await attach(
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
            signal,
          );

          cursor = result.cursor;
          runCursors.set(runId, cursor);
          const outcome = { ...result, reportedError };
          if (result.detached || result.status !== 'paused') return outcome;
          if (signal.aborted) break;

          try {
            await Promise.race([approvals.finishPause(runId, result.pauseReason, signal), aborted]);
          } catch (error) {
            if (!signal.aborted) throw error;
          }
          if (signal.aborted) break;
          if (approvals.resolved <= resolvedBeforeAttach) return outcome;
          await Promise.race([delay(20), aborted]);
        }
        return { cursor, detached: true, reportedError: false };
      } finally {
        if (activeFollow === controller) activeFollow = undefined;
      }
    },
  };
}
