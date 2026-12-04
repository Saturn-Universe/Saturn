import { AsyncLocalStorage } from 'node:async_hooks';
import { RuntimeError, waitForOperation } from '@saturn-universe/core';
import type { LoggerPort, ToolHandler } from '@saturn-universe/core';

export type ContributionKey =
  | { kind: 'model'; ref: string }
  | { kind: 'tool' | 'context' | 'hook' | 'sandbox'; id: string; version: string; scopeKey?: string };
type Cleanup = () => void | Promise<void>;
type Registration = {
  deactivate: () => void;
  activate: () => void;
  release: (retired: boolean) => void;
};
type Entry = { key: ContributionKey; registration: Registration; enabled: boolean };

const generationSetup = new AsyncLocalStorage<PluginContributions>();

export const contributionVersion = (key: ContributionKey) =>
  key.kind === 'model'
    ? JSON.stringify([key.kind, key.ref])
    : JSON.stringify([key.kind, key.id, key.version]);
export const contributionIdentity = (key: ContributionKey) =>
  JSON.stringify([contributionVersion(key), 'scopeKey' in key ? key.scopeKey : undefined]);

export class PluginContributions {
  private readonly entries: Entry[] = [];
  private readonly cleanups: ((retired: boolean) => void | Promise<void>)[] = [];
  private readonly work = new Set<Promise<unknown>>();
  private collecting = true;
  private disposal?: Promise<void>;

  constructor(
    private readonly pluginId: string,
    private readonly logger: LoggerPort,
    private readonly checkConflict: (key: ContributionKey) => void,
    private readonly onIdle: () => void,
  ) {}

  get keys() {
    return this.entries.map(({ key }) => key);
  }

  get busy() {
    return this.work.size > 0;
  }

  setup<T>(apply: () => T): T {
    return generationSetup.run(this, apply);
  }

  seal() {
    this.collecting = false;
  }

  private requireSetup() {
    if (!this.collecting)
      throw new RuntimeError('PLUGIN_REGISTRAR_CLOSED', `Plugin ${this.pluginId} setup has ended`);
  }

  register(key: ContributionKey, register: () => Registration) {
    this.requireSetup();
    this.checkConflict(key);
    const registration = register();
    const entry = { key, registration, enabled: true };
    this.entries.push(entry);
    this.cleanups.push((retired) => {
      registration.deactivate();
      registration.release(retired);
    });
    registration.deactivate();
    return () => {
      entry.enabled = false;
      registration.deactivate();
    };
  }

  onDispose(cleanup: Cleanup) {
    this.requireSetup();
    this.cleanups.push(cleanup);
  }

  deactivate() {
    for (const { registration } of [...this.entries].reverse()) registration.deactivate();
  }

  activate() {
    for (const { enabled, registration } of this.entries) {
      if (enabled) registration.activate();
    }
  }

  dispose(retired: boolean) {
    this.seal();
    this.deactivate();
    return (this.disposal ??= Promise.resolve().then(async () => {
      for (const cleanup of this.cleanups.splice(0).reverse()) {
        try {
          await waitForOperation(AbortSignal.timeout(3000), () => cleanup(retired));
        } catch {
          this.logger.error(
            { pluginId: this.pluginId, code: 'PLUGIN_CLEANUP_FAILED' },
            'Plugin cleanup failed',
          );
        }
      }
    }));
  }

  async use<T>(execute: () => T | Promise<T>): Promise<T> {
    const task = Promise.resolve().then(execute);
    this.work.add(task);
    try {
      return await task;
    } finally {
      this.work.delete(task);
      if (!this.busy) this.onIdle();
    }
  }

  async waitForWork() {
    while (this.busy) await Promise.allSettled(this.work);
  }
}

export function registerPluginContribution(
  key: ContributionKey,
  register: (managed: boolean) => Registration,
) {
  const owner = generationSetup.getStore();
  return owner ? owner.register(key, () => register(true)) : register(false).deactivate;
}

export function trackPluginWork<Args extends unknown[], Result>(
  execute: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result>;
export function trackPluginWork<Args extends unknown[], Result>(
  execute: (...args: Args) => Result | Promise<Result>,
): (...args: Args) => Result | Promise<Result>;
export function trackPluginWork<Args extends unknown[], Result>(
  execute: (...args: Args) => Result | Promise<Result>,
): (...args: Args) => Result | Promise<Result> {
  const owner = generationSetup.getStore();
  return owner ? (...args) => owner.use(() => execute(...args)) : execute;
}

export function trackPluginTool(handler: ToolHandler): ToolHandler {
  if (!generationSetup.getStore()) return handler;
  return {
    invoke: trackPluginWork(handler.invoke.bind(handler)),
    ...(handler.resolveResources && {
      resolveResources: trackPluginWork(handler.resolveResources.bind(handler)),
    }),
    ...(handler.reconcile && { reconcile: trackPluginWork(handler.reconcile.bind(handler)) }),
  };
}
