import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { saturnHomeDir } from '@saturn-universe/protocol';
import type { PluginCommandSummary } from '@saturn-universe/protocol';
import type { OrbitalTui } from './tui.js';
import { SLASH_COMMAND_NAMES } from './slash-commands.js';

// Includes hidden commands and compatibility aliases that do not appear in completion.
const reserved = new Set([
  ...SLASH_COMMAND_NAMES,
  '/run',
  '/quit',
  '/shortcuts',
  '/theme',
  '/board',
  '/session',
]);
export function visiblePluginCommands(
  catalog: readonly PluginCommandSummary[] | undefined,
  modeRef: string | undefined,
) {
  const commands = (catalog ?? []).filter(
    (c) => !reserved.has('/' + c.name) && (c.scope === 'workspace' || c.mode === modeRef),
  );
  const names = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { name } of commands) {
    if (names.has(name)) ambiguous.add(name);
    names.add(name);
  }
  return commands.filter(({ name }) => !ambiguous.has(name));
}
export function pluginCommandHints(commands: readonly PluginCommandSummary[]) {
  return commands.map((c) => ({
    command: '/' + c.name,
    summary: c.description + ' · ' + c.plugin,
    submitWithoutArgs: true,
  }));
}

// Mode install/remove atomically changes entries under the user Modes directory.
// Watch only those entries and the home config. Never scan from the paint loop.
export function observePluginCommands(
  root: string,
  config: string | undefined,
  signal: AbortSignal,
  changed: (commands: readonly PluginCommandSummary[]) => void,
) {
  const home = saturnHomeDir();
  let version = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let modes: FSWatcher | undefined;
  function refresh() {
    const generation = ++version;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void import('@saturn-universe/runtime-host')
        .then((api) => api.discoverPluginCommands(root, config))
        .catch(() => [])
        .then((items) => {
          if (!signal.aborted && generation === version) changed(items);
        });
    }, 200);
    timer.unref();
  }
  function listen(dir: string, onChange: (name: string | null) => void) {
    try {
      const watcher = watch(dir, { signal, persistent: false }, (_, file) => onChange(file));
      watcher.on('error', () => watcher.close());
      return watcher;
    } catch {
      return undefined;
    }
  }
  function bind() {
    modes?.close();
    modes = listen(path.join(home, 'modes'), refresh);
  }
  bind();
  listen(home, (file) => {
    if (!file || file === 'modes') bind();
    if (!file || file === 'modes' || file === 'config.toml') refresh();
  });
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return refresh;
}

export async function runPluginCommand(
  tui: OrbitalTui,
  command: PluginCommandSummary,
  line: string,
  root: string,
  modeRef: string,
  configFile: string | undefined,
  signal: AbortSignal,
) {
  const prefix = '/' + command.name + ' · ';
  const cancel = new AbortController();
  const interrupted = () => cancel.abort();
  let overlay: AbortSignal | undefined;
  const timer = setTimeout(() => {
    tui.showInfoOverlay(prefix + command.plugin, async (current) => {
      overlay = current;
      current.addEventListener('abort', interrupted, { once: true });
      return '正在打开插件…';
    });
  }, 250);
  const clear = () => {
    clearTimeout(timer);
    if (!overlay) return;
    overlay.removeEventListener('abort', interrupted);
    if (!overlay.aborted) tui.closeSideQuestion();
    overlay = undefined;
  };
  try {
    const { executePluginCommand } = await import('@saturn-universe/runtime-host');
    await executePluginCommand(
      { command, root, modeRef, configFile, args: line.slice(command.name.length + 1).trim() },
      async (request) => {
        clear();
        if (signal.aborted || cancel.signal.aborted) return null;
        switch (request.kind) {
          case 'select':
            return tui.promptChoice({
              page: true,
              title: prefix + request.title,
              ...(request.subtitle ? { subtitle: request.subtitle } : {}),
              options: request.options.map(({ id, label, meta, current }) => ({
                id,
                label,
                ...(meta ? { meta } : {}),
                ...(current ? { current } : {}),
              })),
            });
          case 'input':
            return tui.promptSecret(prefix + request.label, true);
          case 'page':
            tui.showInfoOverlay(prefix + request.title, async () => request.text);
            break;
          case 'notify':
            tui.appendEntry('system', prefix + request.text);
            break;
        }
        return null;
      },
      AbortSignal.any([signal, cancel.signal]),
    );
  } catch (error) {
    if (!cancel.signal.aborted) throw error;
  } finally {
    clear();
  }
}
