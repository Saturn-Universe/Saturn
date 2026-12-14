import type { ModeDefinition } from '@saturn-universe/core';
import type { PluginCommandSummary } from '@saturn-universe/protocol';
import { resolveActiveMode } from './modes.js';
import { loadHostConfiguration } from './host-configuration.js';

export async function discoverPluginCommands(root: string, configFile?: string) {
  const config = await loadHostConfiguration(root, configFile);
  return commandCatalog(resolveActiveMode(config.catalog).availableModes, config);
}

export function commandCatalog(
  modes: readonly ModeDefinition[],
  config: Pick<Awaited<ReturnType<typeof loadHostConfiguration>>, 'modePluginSources'>,
) {
  const commands: PluginCommandSummary[] = [];
  for (const mode of modes) {
    const sources = config.modePluginSources?.get(mode.ref);
    for (const binding of mode.plugins ?? []) {
      const source = sources?.get(binding.id);
      if (!source?.bundled || !binding.entry || binding.enabled === false) continue;
      for (const cmd of source.commands ?? [])
        if (cmd.plugin === binding.id && cmd.mode === mode.ref) commands.push(cmd);
    }
  }
  // Never silently resolve a collision by the installation order.
  return commands.length <= 128 ? commands : [];
}
