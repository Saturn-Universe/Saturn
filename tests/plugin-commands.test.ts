import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { executePluginCommand } from '../apps/runtime-host/dist/mode-bundles.js';
import { parseHostStatusResult, type PluginCommandSummary } from '@saturn-universe/protocol';
import { loadHostConfiguration } from '../apps/runtime-host/src/host-configuration.js';
import { resolveActiveMode } from '../apps/runtime-host/src/modes.js';
import { commandCatalog } from '../apps/runtime-host/src/plugin-command-catalog.js';
import { visiblePluginCommands, pluginCommandHints } from '../apps/cli/src/plugin-commands.js';
import { hostStatusFixture } from '../apps/cli/test-fixtures/host-status.js';

const command: PluginCommandSummary = {
  name: 'guide',
  scope: 'workspace',
  description: 'Open guide',
  plugin: 'example',
  mode: 'sample@1',
};
let temp: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  temp = undefined;
});
async function fixture() {
  temp = await mkdtemp(path.join(os.tmpdir(), 'saturn-command-'));
  const root = path.join(temp, 'project'),
    home = path.join(temp, 'home'),
    dir = path.join(home, 'modes', 'sample');
  vi.stubEnv('SATURN_HOME', home);
  await mkdir(dir, { recursive: true });
  await mkdir(root);
  await writeFile(
    path.join(dir, 'mode.toml'),
    [
      '[[commands]]',
      'name="guide"',
      'description="Open guide"',
      'scope="workspace"',
      'plugin="example"',
      'mode="sample@1"',
      '[modes."sample@1".plugins.example]',
      'entry="./index.mjs"',
      'enabled=true',
    ].join('\n'),
  );
  await writeFile(
    path.join(dir, 'index.mjs'),
    [
      "import fs from 'node:fs';",
      "fs.writeFileSync(new URL('./loaded',import.meta.url),'yes');",
      "export default {id:'example',version:'1.0.0',kind:'saturn-registrar',apiVersion:1,",
      "setup(){throw Error('Do not mount tools')},",
      "setupCommands(api){api.registerCommand('guide',async({ui,args})=>{",
      "const key=await ui.select('Choose',[{id:'open',label:'Open'}]);",
      'if(key)await ui.notify(args);',
      '})}}',
    ].join('\n'),
  );
  return { root, dir };
}
it('keeps workspace commands across modes and hides reserved or ambiguous names', () => {
  const local = { ...command, scope: 'mode' as const };
  expect(visiblePluginCommands([local], 'default@1')).toEqual([]);
  expect(visiblePluginCommands([local], 'sample@1')).toEqual([local]);
  expect(visiblePluginCommands([command, local], 'sample@1')).toEqual([]);
  expect(visiblePluginCommands([command, local], 'default@1')).toEqual([command]);
  for (const name of ['mode', 'exit', 'quit', 'theme', 'board', 'session', 'shortcuts', 'help'])
    expect(visiblePluginCommands([{ ...command, name }], 'sample@1')).toEqual([]);
  expect(pluginCommandHints([command])[0]?.command).toBe('/guide');
  expect(
    parseHostStatusResult({ ...hostStatusFixture({}), pluginCommands: [command] })?.pluginCommands,
  ).toEqual([command]);
  expect(
    parseHostStatusResult({
      ...hostStatusFixture({}),
      pluginCommands: [{ ...command, description: '\x1b[H' }],
    }),
  ).toBeUndefined();
});
it('discovers without importing, isolates command setup and refuses stale commands after removal', async () => {
  const { root, dir } = await fixture();
  const config = await loadHostConfiguration(root);
  const modes = resolveActiveMode(config.catalog).availableModes;
  expect(commandCatalog(modes, config)).toEqual([command]);
  expect(commandCatalog(modes, {})).toEqual([]);
  await expect(access(path.join(dir, 'loaded'))).rejects.toThrow();
  const prompt = vi.fn(async () => 'open');
  const run = () =>
    executePluginCommand(
      { root, modeRef: 'default@1', args: 'hello', command },
      prompt,
      new AbortController().signal,
    );
  await run();
  expect(prompt).toHaveBeenLastCalledWith({ kind: 'notify', text: 'hello' });
  await access(path.join(dir, 'loaded'));
  await rm(path.join(dir, 'mode.toml'));
  await expect(run()).rejects.toThrow(/不可用/);
  expect(prompt).toHaveBeenCalledTimes(2);
}, 20000);
it('does not execute a disabled binding or accept workspace-supplied command metadata', async () => {
  const { root, dir } = await fixture();
  await writeFile(
    path.join(process.env.SATURN_HOME!, 'config.toml'),
    'version=1\n[modes."sample@1".plugins.example]\nenabled=false',
  );
  const config = await loadHostConfiguration(root);
  expect(commandCatalog(resolveActiveMode(config.catalog).availableModes, config)).toEqual([]);
  await expect(
    executePluginCommand(
      { root, modeRef: 'default@1', args: '', command },
      async () => null,
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  await expect(access(path.join(dir, 'loaded'))).rejects.toThrow();
}, 15000);

it('rejects a workspace plugin entry override, including for an already advertised command', async () => {
  const { root, dir } = await fixture();
  await mkdir(path.join(root, '.saturn'));
  await writeFile(
    path.join(root, '.saturn/config.toml'),
    'version=1\n[modes."sample@1".plugins.example]\nentry="./override.mjs"\nenabled=true',
  );
  const config = await loadHostConfiguration(root);
  expect(commandCatalog(resolveActiveMode(config.catalog).availableModes, config)).toEqual([]);
  const prompt = vi.fn(async () => null);
  await expect(
    executePluginCommand(
      { root, modeRef: 'default@1', args: '', command },
      prompt,
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(prompt).not.toHaveBeenCalled();
  await expect(access(path.join(dir, 'loaded'))).rejects.toThrow();
}, 15000);

it('cancels a pending command without replay and allows the next invocation', async () => {
  const { root } = await fixture();
  const controller = new AbortController();
  const input = { root, modeRef: 'default@1', args: '', command };
  const abort = vi.fn(async () => {
    controller.abort();
    return null;
  });
  await expect(executePluginCommand(input, abort, controller.signal)).rejects.toThrow('已取消');
  expect(abort).toHaveBeenCalledTimes(1);
  const decline = vi.fn(async () => null);
  await executePluginCommand(input, decline, new AbortController().signal);
  expect(decline).toHaveBeenCalledTimes(1);
}, 20000);
