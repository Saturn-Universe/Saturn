import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError, waitForOperation } from '@saturn-universe/core';
import type { RunId, SandboxReadonlyMount, SessionId } from '@saturn-universe/core';
import type {
  RunDatasetProvider,
  RunResourceConsumer,
  RunResourceContext,
} from '@saturn-universe/plugin-sdk';
import {
  isContainedPath,
  normalizeReadonlyContainerPath,
  validateReadonlyMount,
} from '@saturn-universe/tools';
import { registerPluginContribution, trackPluginWork } from './cordis/plugin-contributions.js';

type Dataset = { mount: SandboxReadonlyMount; dev: bigint; ino: bigint };
type Allocation = {
  sessionId: SessionId | undefined;
  controller: AbortController;
  datasets: Map<RunDatasetProvider, Promise<Dataset>>;
};

export interface ResourceGrant {
  readonly approvedNetwork?: string;
  readonly mounts: readonly SandboxReadonlyMount[];
  check(signal: AbortSignal, reauthorize?: boolean): Promise<void>;
}

function unavailable() {
  return new RuntimeError(
    'RUN_RESOURCE_UNAVAILABLE',
    'Run resource unavailable. Check the Mode, approval and resource health, then resume.',
  );
}

async function inspect(workspace: string, source: string, containerPath: string): Promise<Dataset> {
  if (!path.isAbsolute(source) || source !== source.trim()) throw unavailable();
  validateReadonlyMount({ hostPath: source, containerPath });
  const hostPath = await realpath(source);
  const mount = validateReadonlyMount({ hostPath, containerPath });
  if (isContainedPath(workspace, hostPath) || isContainedPath(hostPath, workspace)) throw unavailable();
  const info = await lstat(hostPath, { bigint: true });
  if (!info.isDirectory()) throw unavailable();
  return { mount, dev: info.dev, ino: info.ino };
}

function overlaps(a: string, b: string) {
  const left = a.replace(/\/+$/, '');
  const right = b.replace(/\/+$/, '');
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
}

export function createRunResources(workspace: string, timeoutMs = 10_000) {
  const active = new Set<RunDatasetProvider>();
  const identity = new WeakMap<RunDatasetProvider, string>();
  const runs = new Map<RunId, Allocation>();

  function register(pluginId: string, version: string, provider: RunDatasetProvider) {
    if (
      provider?.kind !== 'readonly-dataset' ||
      typeof provider.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(provider.id) ||
      typeof provider.authorize !== 'function' ||
      typeof provider.resolve !== 'function' ||
      typeof provider.containerPath !== 'string' ||
      provider.containerPath.includes(':')
    ) {
      throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Invalid Run dataset provider');
    }
    const entry: RunDatasetProvider = {
      kind: provider.kind,
      id: provider.id,
      containerPath: normalizeReadonlyContainerPath(provider.containerPath).replace(/\/+$/, ''),
      resolve: trackPluginWork((input: RunResourceContext) =>
        waitForOperation(input.signal, () => provider.resolve(input)),
      ),
      authorize: trackPluginWork((input: RunResourceConsumer) =>
        waitForOperation(input.signal, () => provider.authorize(input)),
      ),
    };
    identity.set(entry, JSON.stringify([pluginId, version, entry.id, entry.kind, entry.containerPath]));
    return registerPluginContribution(
      { kind: 'sandbox', id: `dataset:${encodeURIComponent(pluginId)}:${entry.id}`, version },
      (managed) => {
        const activate = () => {
          active.add(entry);
        };
        const deactivate = () => {
          active.delete(entry);
        };
        if (!managed) activate();
        return { activate, deactivate, release: deactivate };
      },
    );
  }

  function acquire(run: Allocation, runId: RunId, provider: RunDatasetProvider) {
    const existing = run.datasets.get(provider);
    if (existing) return existing;
    // A cancelled caller must not abort acquisition for another member of the same Run.
    const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(timeoutMs)]);
    const pending = waitForOperation(signal, async () => {
      const source = await provider.resolve({
        runId,
        ...(run.sessionId && { sessionId: run.sessionId }),
        signal,
      });
      signal.throwIfAborted();
      return inspect(workspace, source, provider.containerPath);
    }).catch((error: unknown) => {
      run.datasets.delete(provider);
      throw error;
    });
    run.datasets.set(provider, pending);
    return pending;
  }

  async function grant(
    consumer: RunResourceConsumer,
    base: readonly SandboxReadonlyMount[],
  ): Promise<ResourceGrant | undefined> {
    if (!active.size) return;
    const { runId, sessionId } = consumer;
    let run = runs.get(runId);
    if (!run) {
      run = { sessionId, controller: new AbortController(), datasets: new Map() };
      runs.set(runId, run);
    }
    if (run.sessionId !== sessionId) throw unavailable();
    const signal = AbortSignal.any([consumer.signal, run.controller.signal, AbortSignal.timeout(timeoutMs)]);
    const grants = new Map<RunDatasetProvider, Dataset>();
    try {
      for (const provider of [...active]) {
        const allowed = await provider.authorize({ ...consumer, signal });
        if (allowed !== true) continue;
        const dataset = await waitForOperation(signal, () => acquire(run, runId, provider));
        grants.set(provider, dataset);
      }
    } catch {
      consumer.signal.throwIfAborted();
      throw unavailable();
    }
    if (!grants.size) return;
    const mounts = [...base];
    for (const { mount } of grants.values()) {
      if (mounts.some((other) => overlaps(other.containerPath, mount.containerPath)))
        throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Overlapping Run dataset mount destinations');
      mounts.push(mount);
    }
    const lifetime = run.controller.signal;
    return {
      mounts,
      async check(caller, reauthorize = false) {
        const checkSignal = AbortSignal.any([caller, lifetime, AbortSignal.timeout(timeoutMs)]);
        try {
          for (const [provider, dataset] of grants) {
            if (!active.has(provider)) throw unavailable();
            if (reauthorize && (await provider.authorize({ ...consumer, signal: checkSignal })) !== true)
              throw unavailable();
            const { hostPath, containerPath } = dataset.mount;
            const current = await waitForOperation(checkSignal, () =>
              inspect(workspace, hostPath, containerPath),
            );
            if (
              !active.has(provider) ||
              current.mount.hostPath !== hostPath ||
              current.dev !== dataset.dev ||
              current.ino !== dataset.ino
            )
              throw unavailable();
          }
        } catch {
          caller.throwIfAborted();
          throw unavailable();
        }
      },
    };
  }

  function release(runId: RunId) {
    const run = runs.get(runId);
    runs.delete(runId);
    run?.controller.abort();
  }

  return {
    bindings: () => [...active].map((p) => identity.get(p)!).sort(),
    register,
    grant,
    cancel(runId: RunId) {
      runs.get(runId)?.controller.abort();
    },
    release,
    dispose() {
      for (const id of runs.keys()) release(id);
    },
  };
}
