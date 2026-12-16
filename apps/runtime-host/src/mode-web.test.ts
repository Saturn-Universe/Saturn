import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { parseHostStatusResult } from '@saturn-universe/protocol';
import { loadModeConfiguration, readModeBundle } from './mode-configuration.js';
import { resolveActiveMode } from './modes.js';
import { parseProviderCatalog, parseProviderToml } from './provider-catalog.js';

const ref = 'demo@1';
const chat = { id: 'chat', label: '对话', component: 'conversation' };
const mode = { ref, displayName: 'Demo', description: 'A demo' };
const status = (webWorkspace: unknown) => {
  const activeMode = { ...mode, webWorkspace };
  return parseHostStatusResult({ epoch: 1, cursor: '0', activeMode, availableModes: [activeMode] });
};

test('Mode bundles inherit web views across settings overrides and ignore malformed layers', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'saturn-web-mode-'));
  try {
    await writeFile(
      path.join(directory, 'mode.toml'),
      `[modes."demo@1".web]
version = 1
views = [
  { id = "chat", label = "对话", component = "conversation" },
  { id = "extra", label = "Other", component = "future" },
]
settings = {default_view = "chat", compact = true}
`,
    );
    const bundle = await readModeBundle(directory);
    expect(bundle).toBeDefined();
    const override = parseProviderToml('version = 1\n[modes."demo@1".web.settings]\ncompact = false');
    const invalid = parseProviderToml('version = 1\n[modes."demo@1".web]\nscript = "invalid"');
    const { modes } = await loadModeConfiguration({ SATURN_HOME: directory }, [
      { modes: bundle?.modes },
      { modes: override.modes },
      { modes: invalid.modes },
    ]);
    const { activeMode, availableModes } = resolveActiveMode({ ...override, modes: modes! }, ref);
    expect(activeMode.webWorkspace).toEqual({
      version: 1,
      views: [chat],
      settings: { defaultView: 'chat', compact: false },
    });
    expect(availableModes.find((m) => m.ref === ref)?.webWorkspace).toEqual(activeMode.webWorkspace);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('status strips future components and unavailable defaults', () => {
  const parsed = status({
    version: 1,
    views: [chat, { ...chat, id: 'other', component: 'future' }],
    settings: { defaultView: 'other', compact: true },
  });
  expect(parsed?.activeMode.webWorkspace).toEqual({ version: 1, views: [chat], settings: { compact: true } });
  expect(parsed?.availableModes[0]).toEqual(parsed?.activeMode);
});

test.each([
  { version: 2, views: [chat] },
  { version: 1, views: [] },
  { version: 1, views: [chat, chat] },
  { version: 1, views: Array.from({ length: 13 }, (_, i) => ({ ...chat, id: 'view' + i })) },
  { version: 1, views: [{ ...chat, id: 'a'.repeat(49) }] },
  { version: 1, views: [{ ...chat, label: 'a'.repeat(65) }] },
  { version: 1, views: [{ ...chat, label: 'chat\n' }] },
  { version: 1, views: [{ ...chat, label: 'a\u202eb' }] },
  { version: 1, views: [{ ...chat, component: 'unknown' }] },
  { version: 1, views: [{ ...chat, url: 'not-allowed' }] },
  { version: 1, views: [chat], settings: { compact: 'yes' } },
  { version: 1, views: [chat], script: 'not-allowed' },
])('invalid workspace #%# leaves the Mode usable', (web) => {
  const catalog = parseProviderCatalog({ version: 1, modes: { [ref]: { web, display_name: 'Demo' } } });
  const { activeMode } = resolveActiveMode(catalog, ref);
  expect(activeMode.displayName).toBe('Demo');
  expect(activeMode.webWorkspace).toBeUndefined();
  const parsed = status(web);
  expect(parsed?.activeMode).toEqual(mode);
  expect(parsed?.availableModes).toEqual([mode]);
});
