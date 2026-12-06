import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { createProcessManager } from '@saturn-universe/tools';
import type { ProcessManager, ProcessManagerOptions } from '@saturn-universe/tools';
import { registerToolGuidance } from './tool-guidance.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    saturnProcessManager?: ProcessManager;
  }
}

function processGuidance(visible: ReadonlySet<string>): string {
  const handles = ['read_process', 'write_process', 'stop_process'].filter((tool) => visible.has(tool));
  const commands: string[] = [];
  if (visible.has('run_process'))
    commands.push('Use run_process only for synchronous commands of 30 seconds or less.');
  if (visible.has('start_process'))
    commands.push(
      'Use start_process to obtain a handle for long-running commands, services, or interactive processes.',
    );
  if (handles.length) commands.push(`Manage process handles with ${handles.join(', ')}.`);
  if (!commands.length) return '';
  if (visible.has('stop_process')) commands.push('Clean up processes when finished using stop_process.');
  else if (visible.has('start_process'))
    commands.push('Start only processes you can clean up when finished.');
  return [
    `Process lifecycle: ${commands.join(' ')}`,
    'A timeout or unknown result does not prove the process stopped. Check any existing handle and actual side effects before retrying. Never launch a blind duplicate.',
  ].join('\n');
}

export function createProcessManagerPlugin(
  root: string,
  options: Omit<ProcessManagerOptions, 'directory'>,
  shared?: ProcessManager,
) {
  return {
    name: 'process-manager',
    apply(ctx: Context) {
      const manager =
        shared ??
        createProcessManager({
          ...options,
          directory: path.join(workspaceDataDir(root), 'processes'),
        });
      if (!shared) ctx.effect(() => () => manager.close());
      ctx.provide('saturnProcessManager', manager);
      registerToolGuidance(ctx, 'process-tool-guidance', -20, processGuidance);
    },
  };
}
