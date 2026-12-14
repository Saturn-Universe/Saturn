import { saturnHomeDir } from '@saturn-universe/protocol';
import type { PluginCommandRegistrar, PluginCommandUI } from '@saturn-universe/plugin-sdk';
import { loadHostConfiguration } from './host-configuration.js';
import { resolveActiveMode } from './modes.js';
import { loadModePlugins } from './cordis/plugin-loader.js';
import { commandCatalog } from './plugin-command-catalog.js';
import { commandInput, commandMessage, type CommandMessage } from './plugin-command-wire.js';

let busy = false;
async function ask(request: CommandMessage): Promise<string | null> {
  if (busy) throw new Error('Concurrent prompts');
  const parsed = commandMessage.parse(request);
  busy = true;
  try {
    return await new Promise((resolve, reject) => {
      process.once('message', (answer) =>
        answer === false
          ? resolve(null)
          : typeof answer === 'string'
            ? resolve(answer)
            : reject(new Error('Invalid answer')),
      );
      process.send!(parsed);
    });
  } finally {
    busy = false;
  }
}
const ui: PluginCommandUI = {
  input: (label) => ask({ kind: 'input', label }),
  select: (title, options, subtitle) => ask({ kind: 'select', title, options: [...options], subtitle }),
  confirm: async (title, subtitle) =>
    (await ask({
      kind: 'select',
      title,
      subtitle,
      options: [
        { id: 'cancel', label: '取消' },
        { id: 'ok', label: '确认' },
      ],
    })) === 'ok',
  async notify(text) {
    await ask({ kind: 'notify', text });
  },
  async page(title, text) {
    await ask({ kind: 'page', title, text });
  },
  async table(title, rows) {
    await ui.page(title, rows.map((row) => row.join('    ')).join('\n'));
  },
};
async function execute(input: unknown) {
  const { command, modeRef, args, root, configFile } = commandInput.parse(input);
  const config = await loadHostConfiguration(root, configFile);
  const { availableModes } = resolveActiveMode(config.catalog, modeRef);
  const matches = commandCatalog(availableModes, config).filter(
    (c) => c.name === command.name && (c.scope === 'workspace' || c.mode === modeRef),
  );
  const current = matches[0];
  if (
    matches.length !== 1 ||
    !current ||
    current.mode !== command.mode ||
    current.plugin !== command.plugin ||
    current.scope !== command.scope
  )
    throw new Error('Command unavailable');
  const mode = availableModes.find((m) => m.ref === current.mode)!;
  const [plugin] = await loadModePlugins(
    { ...mode, plugins: mode.plugins!.filter((p) => p.id === current.plugin) },
    config,
    { info() {}, error() {} },
  );
  if (!plugin || plugin.descriptor.kind !== 'saturn-registrar' || !plugin.descriptor.setupCommands)
    throw new Error('Missing command registrar');
  type Handler = Parameters<PluginCommandRegistrar['registerCommand']>[1];
  const handlers = new Map<string, Handler>();
  await plugin.descriptor.setupCommands(
    {
      registerCommand(name, handler) {
        if (handlers.has(name)) throw new Error('Duplicate command');
        handlers.set(name, handler);
      },
    },
    plugin.config,
  );
  const handler = handlers.get(current.name);
  if (!handler) throw new Error('Missing command');
  await handler({ ui, workspaceRoot: root, saturnHome: saturnHomeDir(), args, modeRef });
}
process.once('disconnect', () => process.exit(0));
process.once('message', (input) => {
  void execute(input).then(
    () => process.send!({ kind: 'done' }),
    () => process.send!({ kind: 'error' }),
  );
});
