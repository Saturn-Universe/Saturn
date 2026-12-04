import { AsyncLocalStorage } from 'node:async_hooks';
import { RuntimeError } from '@saturn-universe/core';
import type { RunId } from '@saturn-universe/core';

export function createPluginRunScope() {
  const storage = new AsyncLocalStorage<{ runId: RunId; active: boolean; signal?: AbortSignal }>();
  return {
    async run<T>(runId: RunId, execute: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
      const scope = { runId, active: true, ...(signal ? { signal } : {}) };
      try {
        return await storage.run(scope, execute);
      } finally {
        scope.active = false;
      }
    },
    requireRun(requestedRunId?: RunId): RunId {
      const scope = storage.getStore();
      if (
        !scope?.active ||
        scope.signal?.aborted ||
        (requestedRunId !== undefined && requestedRunId !== scope.runId)
      )
        throw new RuntimeError(
          'PLUGIN_RUN_SCOPE_REQUIRED',
          'This plugin operation is available only for the current Run callback',
        );
      return scope.runId;
    },
  };
}
