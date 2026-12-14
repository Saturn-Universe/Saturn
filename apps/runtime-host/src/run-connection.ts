import { randomUUID } from 'node:crypto';
import { RuntimeError, waitForOperation } from '@saturn-universe/core';
import type { RunId, LoggerPort } from '@saturn-universe/core';
import type {
  RunConnectionContext,
  RunConnectionProvider,
  RunResourceConsumer,
} from '@saturn-universe/plugin-sdk';
import type { ContainerRunner } from '@saturn-universe/tools';
import { registerPluginContribution, trackPluginWork } from './cordis/plugin-contributions.js';

type State = {
  provider: RunConnectionProvider;
  context: Omit<RunConnectionContext, 'signal'>;
  lifetime: AbortController;
  ready: Promise<void>;
  closed?: Promise<void>;
};

function unavailable() {
  return new RuntimeError(
    'RUN_RESOURCE_UNAVAILABLE',
    'Approved service unavailable. Restore the approved connection and resume.',
  );
}

// Only the existing per-member strict proxy can join this isolated service network.
export function createRunConnection(
  runner: ContainerRunner,
  workspaceHash: string,
  logger: LoggerPort,
  timeoutMs = 10_000,
) {
  const active = new Map<RunConnectionProvider, string>();
  const runs = new Map<RunId, State>();
  function register(pluginId: string, version: string, provider: RunConnectionProvider) {
    if (
      typeof provider.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(provider.id) ||
      [provider.authorize, provider.open, provider.release, provider.check].some(
        (fn) => typeof fn !== 'function',
      ) ||
      !runner.createInternalNetwork ||
      !runner.removeNetwork
    )
      throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid approved connection provider');
    const entry: RunConnectionProvider = {
      kind: 'approved-connection',
      id: provider.id,
      authorize: trackPluginWork((input: RunResourceConsumer) =>
        waitForOperation(input.signal, () => provider.authorize(input)),
      ),
      open: trackPluginWork((input: RunConnectionContext) =>
        waitForOperation(input.signal, () => provider.open(input)),
      ),
      check: trackPluginWork((input: RunConnectionContext) =>
        waitForOperation(input.signal, () => provider.check(input)),
      ),
      release: trackPluginWork((input: RunConnectionContext) =>
        waitForOperation(input.signal, () => provider.release(input)),
      ),
    };
    const key = JSON.stringify([pluginId, version, entry.id, entry.kind]);
    return registerPluginContribution({ kind: 'sandbox', id: 'approved-connection', version }, (managed) => {
      const activate = () => {
        active.set(entry, key);
      };
      const deactivate = () => {
        active.delete(entry);
      };
      if (!managed) activate();
      return { activate, deactivate, release: deactivate };
    });
  }
  function close(state: State) {
    state.lifetime.abort();
    return (state.closed ??= (async () => {
      const failed = () =>
        logger.error(
          { code: 'RUN_CONNECTION_CLEANUP_FAILED' },
          'Could not release the approved service connection',
        );
      await state.provider
        .release({ ...state.context, signal: AbortSignal.timeout(timeoutMs) })
        .catch(failed);
      await runner.removeNetwork!(state.context.networkName).catch(failed);
    })());
  }
  function acquire(provider: RunConnectionProvider, consumer: RunResourceConsumer) {
    const { runId, sessionId } = consumer;
    const existing = runs.get(runId);
    if (existing) {
      if (existing.provider !== provider || existing.context.sessionId !== sessionId) throw unavailable();
      return existing;
    }
    const networkName = 'saturn-service-' + randomUUID();
    const context = { runId, networkName, ...(sessionId !== undefined ? { sessionId } : {}) };
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]);
    const ready = Promise.resolve()
      .then(async () => {
        await runner.createInternalNetwork!(
          networkName,
          {
            'saturn.managed': 'true',
            'saturn.workspace': workspaceHash,
            'saturn.run': runId,
            'saturn.role': 'run-service',
          },
          { isolated: true },
        );
        await provider.open({ ...context, signal });
        signal.throwIfAborted();
      })
      .catch(async () => {
        await close(state);
        if (runs.get(runId) === state) runs.delete(runId);
        throw unavailable();
      });
    const state: State = { provider, context, lifetime, ready };
    runs.set(runId, state);
    return state;
  }
  async function grant(consumer: RunResourceConsumer) {
    if (!active.size) return;
    if (active.size !== 1)
      throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Only one approved connection is supported per Mode');
    const provider = [...active.keys()][0]!;
    const signal = AbortSignal.any([consumer.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      if (consumer.role === 'worker' && consumer.sandboxProfile === 'readonly') return;
      if ((await provider.authorize({ ...consumer, signal })) !== true) return;
      signal.throwIfAborted();
      const state = acquire(provider, consumer);
      await waitForOperation(signal, () => state.ready);
      return {
        networkName: state.context.networkName,
        async check(caller: AbortSignal) {
          const signal = AbortSignal.any([caller, state.lifetime.signal, AbortSignal.timeout(timeoutMs)]);
          try {
            if (
              !active.has(provider) ||
              (await provider.authorize({ ...consumer, signal })) !== true ||
              (await provider.check({ ...state.context, signal })) !== true
            )
              throw unavailable();
          } catch {
            caller.throwIfAborted();
            throw unavailable();
          }
        },
      };
    } catch {
      consumer.signal.throwIfAborted();
      throw unavailable();
    }
  }
  async function release(runId: RunId) {
    const state = runs.get(runId);
    if (!state) return;
    state.lifetime.abort();
    await state.ready.catch(() => {});
    await close(state);
    if (runs.get(runId) === state) runs.delete(runId);
  }
  return {
    register,
    grant,
    bindings: () => [...active.values()],
    get enabled() {
      return active.size > 0;
    },
    cancel(runId: RunId) {
      runs.get(runId)?.lifetime.abort();
    },
    release,
    async dispose() {
      await Promise.all([...runs.keys()].map(release));
    },
  };
}
