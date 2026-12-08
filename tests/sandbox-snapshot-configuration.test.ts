import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { loadHostConfiguration } from '../apps/runtime-host/src/host-configuration.js';
import { resolveActiveMode } from '../apps/runtime-host/src/modes.js';
import { formatProviderCatalog, parseProviderToml } from '../apps/runtime-host/src/provider-catalog.js';

const modes = `
[modes."inherit@1".sandbox]
backend = "docker"

[modes."empty@1".sandbox]
backend = "docker"
snapshot_exclude = []

[modes."override@1".sandbox]
backend = "docker"
snapshot_exclude = ["custom-cache"]
`;

it('layers sandbox snapshot exclusion from user and workspace config with explicit Mode overrides', async () => {
  const directory = await mkdtemp(path.resolve('.tmp/snapshot-config-'));
  const home = path.join(directory, 'user');
  const workspace = path.join(directory, 'workspace');
  const workspaceConfig = path.join(workspace, '.saturn', 'config.toml');
  await mkdir(home);
  await mkdir(path.dirname(workspaceConfig), { recursive: true });
  const starter = 'version = 1\n[providers]\n';
  await writeFile(path.join(home, 'config.toml'), starter + '[sandbox]\nsnapshot_exclude = [".cache"]\n');
  await writeFile(workspaceConfig, starter + modes);

  const inherited = await loadHostConfiguration(workspace, undefined, { SATURN_HOME: home });
  const exclusion = (ref: string) =>
    resolveActiveMode(inherited.catalog, ref).activeMode.sandbox?.snapshotExclude;
  expect(exclusion('inherit@1')).toEqual(['.cache']);
  expect(exclusion('empty@1')).toEqual([]);
  expect(exclusion('override@1')).toEqual(['custom-cache']);

  await writeFile(workspaceConfig, starter + '[sandbox]\nsnapshot_exclude = []\n' + modes);
  const cleared = await loadHostConfiguration(workspace, undefined, { SATURN_HOME: home });
  expect(resolveActiveMode(cleared.catalog, 'inherit@1').activeMode.sandbox?.snapshotExclude).toEqual([]);
  expect(parseProviderToml(formatProviderCatalog(cleared.catalog!)).sandboxSnapshotExclude).toEqual([]);
});

it.each(['..', '../outside', 'cache/nested', 'cache\\nested'])(
  'rejects path-like snapshot exclusion %s in both configuration scopes',
  (entry) => {
    const exclude = `snapshot_exclude = ${JSON.stringify([entry])}\n`;
    expect(() => parseProviderToml('version = 1\n[providers]\n[sandbox]\n' + exclude)).toThrow();
    expect(() =>
      parseProviderToml(
        'version = 1\n[providers]\n[modes."sandbox@1".sandbox]\nbackend = "docker"\n' + exclude,
      ),
    ).toThrow();
  },
);
