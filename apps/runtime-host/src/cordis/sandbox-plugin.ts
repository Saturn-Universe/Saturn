import type { Context } from '@deepseek-ai/cordis';
import type { ModeDefinition } from '@saturn-universe/core';
import type { ContainerRunner } from '@saturn-universe/tools';
import { createSandboxManager } from '../sandbox-manager.js';
import type { SandboxManager, WorkspaceSandboxCleanup } from '../sandbox-manager.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    saturnSandbox?: SandboxManager;
  }
}

export interface SandboxPluginOptions {
  readonly allowUnsafeFallback?: boolean;
  readonly runner?: ContainerRunner;
  readonly cleanupOrphans?: WorkspaceSandboxCleanup;
}

export function createSandboxPlugin(
  root: string,
  activeMode: ModeDefinition,
  options: SandboxPluginOptions = {},
) {
  return {
    name: 'sandbox',
    inject: ['saturnPluginHost'],
    async apply(ctx: Context, startupSignal: AbortSignal) {
      const manager = createSandboxManager({
        root,
        mode: activeMode,
        logger: ctx.saturnPluginHost.logger,
        ...(options.allowUnsafeFallback ? { allowUnsafeFallback: true } : {}),
        ...(options.runner ? { runner: options.runner } : {}),
        ...(options.cleanupOrphans ? { cleanupOrphans: options.cleanupOrphans } : {}),
      });
      const started = performance.now();
      await manager.activate(startupSignal);
      ctx.saturnPluginHost.logger.info(
        { mode: activeMode.ref, sandboxActivationMs: Math.round(performance.now() - started) },
        'Sandbox activated',
      );
      ctx.effect(() => async () => {
        await manager.dispose();
      });
      ctx.provide('saturnSandbox', manager);
    },
  };
}
