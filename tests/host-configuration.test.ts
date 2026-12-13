import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openSqliteStore } from '@saturn-universe/storage';
import { discoverAgentSkills } from '@saturn-universe/protocol';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { loadHostConfiguration, parseHostArguments } from '../apps/runtime-host/src/host-configuration.js';
import { BUILTIN_MODES, resolveActiveMode, resolveModeToolLayers } from '../apps/runtime-host/src/modes.js';
import { loadModePlugins } from '../apps/runtime-host/src/cordis/plugin-loader.js';
import {
  formatProviderCatalog,
  parseProviderCatalog,
  parseProviderToml,
  profileModel,
  resolveRunDefaults,
  selectProfile,
} from '../apps/runtime-host/src/provider-catalog.js';

const catalog = parseProviderCatalog({
  version: 1,
  default_profile: 'default',
  profiles: Object.fromEntries(
    ['default', 'host', 'task'].map((name) => [
      name,
      {
        provider_id: name,
        revision: '1',
        codec_version: 1,
        base_url: 'http://127.0.0.1:50000/v1',
        model_id: 'fixture',
        credential_ref: 'env:AUDIT_HOST_SYNTHETIC_KEY',
      },
    ]),
  ),
  task_profiles: { review: 'task' },
});

afterEach(() => vi.unstubAllEnvs());

it('loads an explicit non-loopback model gateway from the environment without a TOML catalog', async () => {
  const root = await mkdtemp(path.resolve('.tmp/provider-env-route-'));
  const env = {
    SATURN_HOME: path.join(root, 'home'),
    SATURN_PROVIDER_BASE_URL: 'http://model-gateway.internal/v1/',
    SATURN_PROVIDER_PROTOCOL: 'openai-chat',
    SATURN_PROVIDER_MODEL: 'fixture-model',
    SATURN_PROVIDER_CREDENTIAL_REF: 'env:FIXTURE_GATEWAY_TOKEN',
  };
  const configured = await loadHostConfiguration(root, undefined, env);
  expect(configured.configSource).toBe('environment');
  expect(configured.catalog?.defaultProfile).toBe(configured.environmentProfile);
  const selected = selectProfile(configured.catalog!, {});
  expect(selected).toMatchObject({
    baseURL: 'http://model-gateway.internal/v1',
    modelId: 'fixture-model',
    protocol: 'openai-chat',
    credentialRef: 'env:FIXTURE_GATEWAY_TOKEN',
  });
  const changed = await loadHostConfiguration(root, undefined, {
    ...env,
    SATURN_PROVIDER_PROTOCOL: 'openai-responses',
  });
  expect(profileModel(selectProfile(changed.catalog!, {})).profileRef).not.toBe(
    profileModel(selected).profileRef,
  );
  await expect(
    loadHostConfiguration(root, undefined, { ...env, SATURN_PROVIDER_PROTOCOL: undefined }),
  ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
});

it('overlays a different origin without carrying over credentials and retains frozen profiles', async () => {
  const root = await mkdtemp(path.resolve('.tmp/provider-env-overlay-'));
  const home = path.join(root, 'home');
  await mkdir(path.join(root, '.saturn'));
  await writeFile(path.join(root, '.saturn', 'config.toml'), formatProviderCatalog(catalog));
  const configured = await loadHostConfiguration(root, undefined, {
    SATURN_HOME: home,
    SATURN_PROVIDER_PROFILE: 'host',
    SATURN_PROVIDER_BASE_URL: 'http://new-gateway.internal/v1',
  });
  expect(configured.configSource).toBe('workspace');
  expect(selectProfile(configured.catalog!, {})).toMatchObject({
    baseURL: 'http://new-gateway.internal/v1',
    modelId: 'fixture',
    protocol: 'openai-responses',
    credentialRef: 'env:SATURN_PROVIDER_API_KEY',
  });
  expect(selectProfile(configured.catalog!, { profile: 'host' })).toEqual(
    selectProfile(catalog, { profile: 'host' }),
  );
  expect(selectProfile(configured.catalog!, { taskProfile: 'review' })).toEqual(
    selectProfile(catalog, { taskProfile: 'review' }),
  );
});

async function modeBundleFixture(manifest: string) {
  const root = await mkdtemp(path.resolve('.tmp/mode-bundle-'));
  const home = path.join(root, 'home');
  const directory = path.join(home, 'modes', 'fixture');
  await mkdir(path.join(directory, 'prompts'), { recursive: true });
  await writeFile(path.join(directory, 'mode.toml'), manifest);
  return { root, home, directory, load: () => loadHostConfiguration(root, undefined, { SATURN_HOME: home }) };
}

it('expands prompt files for multiple Modes and lets user config override the expanded fields', async () => {
  const { directory, home, load } = await modeBundleFixture(`version = 1
[bundle]
schema_version = 1
name = "fixture"
version = "1.0.0-beta.1+docs"
min_saturn_version = "0.1.2-dev.9"
license = "MIT"
homepage = "https://example.com"
description = "Two Modes"
[modes."alpha@1".prompts]
instructions_file = "prompts/instructions.md"
[modes."alpha@1".prompts.core]
mode = "append"
text_file = "prompts/core.md"
[modes."alpha@1".prompts.execution_policy]
mode = "replace"
text_file = "prompts/policy.md"
[[modes."alpha@1".prompts.roles.main]]
id = "main-section"
text_file = "prompts/main.md"
[[modes."alpha@1".prompts.roles.planner]]
text_file = "prompts/planner.md"
[[modes."alpha@1".prompts.roles.worker]]
text_file = "prompts/worker.md"
[modes."beta@1".prompts]
instructions_file = "prompts/beta.md"
`);
  for (const name of ['instructions', 'core', 'policy', 'main', 'planner', 'worker', 'beta']) {
    await writeFile(path.join(directory, 'prompts', `${name}.md`), `# ${name}\n`);
  }
  const { catalog } = await load();
  expect(catalog?.modes?.['alpha@1']?.prompts).toEqual({
    instructions: '# instructions',
    core: { mode: 'append', text: '# core\n' },
    execution_policy: { mode: 'replace', text: '# policy\n' },
    roles: {
      main: [{ id: 'main-section', text: '# main\n' }],
      planner: [{ text: '# planner\n' }],
      worker: [{ text: '# worker\n' }],
    },
  });
  expect(catalog?.modes?.['beta@1']?.prompts?.instructions).toBe('# beta');

  const config = path.join(home, 'config.toml');
  await writeFile(
    config,
    `version = 1
[modes."alpha@1".prompts]
instructions = "User instructions"
[[modes."alpha@1".prompts.roles.worker]]
text = "User worker section"
`,
  );
  const overridden = (await load()).catalog?.modes?.['alpha@1']?.prompts;
  expect(overridden).toMatchObject({
    instructions: 'User instructions',
    core: { text: '# core\n' },
    roles: { main: [{ text: '# main\n' }], worker: [{ text: 'User worker section' }] },
  });
  await writeFile(
    config,
    'version = 1\n[modes."alpha@1".prompts]\ninstructions_file = "prompts/instructions.md"',
  );
  await expect(load()).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  await writeFile(
    config,
    'version = 1\n[[modes."alpha@1".prompts.roles.main]]\ntext_file = "prompts/main.md"',
  );
  await expect(load()).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
});

it.each([
  ['schema_version = 2', /bundle\.schema_version/],
  ['name = "../escape"', /bundle\.name/],
  ['version = "1.0"', /bundle\.version/],
  ['min_saturn_version = "latest"', /bundle\.min_saturn_version/],
  ['min_saturn_version = "999.0.0"', /Upgrade Saturn to 999\.0\.0/],
  ['unexpected = true', /bundle.*unexpected/],
])('rejects invalid Bundle metadata %s', async (metadata, message) => {
  const { load } = await modeBundleFixture(`[bundle]\n${metadata}\n[modes."fixture@1"]`);
  await expect(load()).rejects.toMatchObject({
    code: 'INVALID_CONFIG',
    message: expect.stringMatching(message),
  });
});

it.each([
  '[modes."fixture@1".prompts]\ninstructions = "inline"\ninstructions_file = "prompt.md"',
  '[modes."fixture@1"]\ninstructions = "inline"\n[modes."fixture@1".prompts]\ninstructions_file = "prompt.md"',
  '[modes."fixture@1".prompts.core]\nmode = "append"\ntext = "inline"\ntext_file = "prompt.md"',
  '[modes."fixture@1".prompts.execution_policy]\nmode = "append"\ntext = "inline"\ntext_file = "prompt.md"',
  '[[modes."fixture@1".prompts.roles.worker]]\ntext = "inline"\ntext_file = "prompt.md"',
])('rejects conflicting inline and external prompt fields', async (manifest) => {
  const { load } = await modeBundleFixture(manifest);
  await expect(load()).rejects.toMatchObject({
    code: 'INVALID_CONFIG',
    message: expect.stringMatching(/instructions_file|text_file/),
  });
});

it.each(['../outside.md', 'linked/prompt.md', 'hard.md', 'large.md', 'nul.md', 'bad-utf8.md'])(
  'rejects unsafe or invalid prompt file %s',
  async (reference) => {
    const { directory, home, load } = await modeBundleFixture(
      `[modes."fixture@1".prompts]\ninstructions_file = ${JSON.stringify(reference)}`,
    );
    const outside = path.join(home, 'modes', 'outside.md');
    await writeFile(outside, '# Outside');
    await writeFile(path.join(path.dirname(outside), 'prompt.md'), '# Outside');
    await symlink(path.dirname(outside), path.join(directory, 'linked'), 'junction');
    await link(outside, path.join(directory, 'hard.md'));
    await writeFile(path.join(directory, 'large.md'), '你'.repeat(6000));
    await writeFile(path.join(directory, 'nul.md'), 'null\0byte');
    await writeFile(path.join(directory, 'bad-utf8.md'), Buffer.from([0xc3, 0x28]));
    await expect(load()).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('instructions_file'),
    });
  },
);

it.each([
  { globalTimeout: 7_200_000, modeSettings: '', expected: 7_200_000 },
  {
    globalTimeout: 150_000,
    modeSettings: '\n[modes."default@1".limits]\ntool_timeout_ms = 7_200_000',
    expected: 7_200_000,
  },
  {
    globalTimeout: 7_200_000,
    modeSettings: '\n[modes."default@1".limits]\ntool_timeout_ms = 120_000',
    expected: 120_000,
  },
])(
  'resolves the selected mode tool timeout to $expected ms with global timeout $globalTimeout ms',
  async ({ globalTimeout, modeSettings, expected }) => {
    const root = await mkdtemp(path.resolve('.tmp/tool-timeout-config-'));
    const filename = path.join(root, 'config.toml');
    await writeFile(
      filename,
      `${formatProviderCatalog(catalog)}\n[run_defaults]\ntool_timeout_ms = ${globalTimeout}\n${modeSettings}\n`,
    );
    const { catalog: loaded } = await loadHostConfiguration(root, filename, {
      SATURN_HOME: path.join(root, 'home'),
    });
    const { activeMode, modeBudget } = resolveActiveMode(loaded);
    const limits = resolveRunDefaults(profileModel(loaded!.profiles[0]!), loaded?.runDefaults, {
      modeBudget,
    }).limits;
    expect(activeMode.limits?.toolTimeoutMs).toBe(modeSettings ? expected : undefined);
    expect(limits.toolTimeoutMs).toBe(expected);
    expect(limits.shellTimeoutMs).toBeUndefined();
  },
);

it('exposes only default@1 before external packages are discovered', () => {
  expect(BUILTIN_MODES.map(({ ref }) => ref)).toEqual(['default@1']);
});

it('allows 100 worker responses in default mode and respects configured global and mode limits', () => {
  const model = profileModel(catalog.profiles[0]!);
  const { modeBudget } = resolveActiveMode(catalog);
  expect(resolveRunDefaults(model, undefined, { modeBudget }).limits.subagentMaxModelAttempts).toBe(100);
  const defaults = { subagent_max_model_attempts: 7 };
  expect(resolveRunDefaults(model, defaults, { modeBudget }).limits.subagentMaxModelAttempts).toBe(7);
  const overridden = resolveActiveMode({
    ...catalog,
    modes: { 'default@1': { limits: { subagent_max_model_attempts: 0 } } },
  });
  expect(resolveRunDefaults(model, defaults, overridden).limits.subagentMaxModelAttempts).toBe(0);
});

it('discovers sorted Mode packages and loads their local or legacy plugin entries', async () => {
  const root = await mkdtemp(path.resolve('.tmp/discovered-mode-'));
  const home = path.join(root, 'home');
  const env = { SATURN_HOME: home };
  const write = async (relative: string, text: string) => {
    const filename = path.join(home, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, text);
  };
  const plugin = (version: string) => `export default {
    id: 'example', version: '${version}', kind: 'saturn-registrar', apiVersion: 1, setup() {}
  };`;
  await write('package.json', '{}');
  await write(
    'modes/z-legacy/mode.toml',
    `[modes."legacy@1".plugins.example]\nentry = "./modes/z-legacy/plugin/index.mjs"`,
  );
  await write('modes/z-legacy/plugin/index.mjs', plugin('2.0.0'));
  await write('modes/z-legacy/modes/z-legacy/plugin/index.mjs', plugin('3.0.0'));
  await write('modes/a-local/mode.toml', `[modes."local@1".plugins.example]\nentry = "./plugin/index.mjs"`);
  await write('modes/a-local/plugin/index.mjs', plugin('1.0.0'));
  await write(
    'modes/a-local/skills/example/SKILL.md',
    '---\nname: example\ndescription: Example skill\n---\nInstructions.',
  );
  await mkdir(path.join(home, 'modes', 'no-manifest'));
  await mkdir(path.join(root, 'outside'));
  await writeFile(path.join(root, 'outside', 'mode.toml'), '[modes."outside@1"]');
  await symlink(path.join(root, 'outside'), path.join(home, 'modes', 'linked'), 'junction');

  const configuration = await loadHostConfiguration(root, undefined, env);
  expect(configuration.configSource).toBe('none');
  expect(Object.keys(configuration.catalog?.modes ?? {})).toEqual(['local@1', 'legacy@1']);
  const load = (name: string) =>
    loadModePlugins(resolveActiveMode(configuration.catalog, name).activeMode, configuration, {
      info: vi.fn(),
      error: vi.fn(),
    });
  await expect(load('local')).resolves.toMatchObject([{ descriptor: { version: '1.0.0' } }]);
  await expect(load('legacy')).resolves.toMatchObject([{ descriptor: { version: '3.0.0' } }]);
  await unlink(path.join(home, 'modes/z-legacy/modes/z-legacy/plugin/index.mjs'));
  await expect(load('legacy')).resolves.toMatchObject([{ descriptor: { version: '2.0.0' } }]);

  await expect(discoverAgentSkills(root, { env })).resolves.toContainEqual(
    expect.objectContaining({ name: 'example', scope: 'user', source: 'user:.saturn/modes/a-local/skills' }),
  );

  await writeFile(path.join(root, 'outside/index.mjs'), plugin('4.0.0'));
  await symlink(path.join(root, 'outside'), path.join(home, 'modes/a-local/linked-plugin'), 'junction');
  await write(
    'modes/a-local/mode.toml',
    `[modes."local@1".plugins.example]\nentry = "./linked-plugin/index.mjs"`,
  );
  const escaped = await loadHostConfiguration(root, undefined, env);
  await expect(
    loadModePlugins(resolveActiveMode(escaped.catalog, 'local').activeMode, escaped, {
      info: vi.fn(),
      error: vi.fn(),
    }),
  ).rejects.toMatchObject({ code: 'PLUGIN_ENTRY_INVALID' });
});

it('merges user overrides into discovered fields and retains the original plugin entry source', async () => {
  const root = await mkdtemp(path.resolve('.tmp/discovered-mode-overrides-'));
  const home = path.join(root, 'home');
  const modeDir = path.join(home, 'modes', 'custom');
  await mkdir(modeDir, { recursive: true });
  await writeFile(path.join(home, 'package.json'), '{}');
  await writeFile(
    path.join(modeDir, 'mode.toml'),
    `
[modes."default@1"]
display_name = "Bundled default"
instructions = "Use the package workflow."
[modes."default@1".tools]
workspace_tools = false
builtin_agent_tools = false
[modes."default@1".plugins.example]
entry = "./plugin.mjs"
[modes."default@1".plugins.example.config]
keep = 1
level = 1
`,
  );
  await writeFile(
    path.join(modeDir, 'plugin.mjs'),
    `export default {
    id: 'example', version: '1.0.0', kind: 'saturn-registrar', apiVersion: 1, setup() {}
  };`,
  );
  await writeFile(
    path.join(home, 'config.toml'),
    `version = 1
[modes."default@1".tools]
workspace_tools = true
[modes."default@1".plugins.example.config]
level = 2
`,
  );
  const logger = { info: vi.fn(), error: vi.fn() };
  const load = async () => {
    const configuration = await loadHostConfiguration(root, undefined, { SATURN_HOME: home });
    const { activeMode } = resolveActiveMode(configuration.catalog);
    expect(activeMode).toMatchObject({
      ref: 'default@1',
      builtin: true,
      displayName: 'Bundled default',
      prompts: { instructions: 'Use the package workflow.' },
      tools: { workspaceTools: true, builtinAgentTools: false },
    });
    return loadModePlugins(activeMode, configuration, logger);
  };
  await expect(load()).resolves.toMatchObject([
    { descriptor: { id: 'example' }, config: { keep: 1, level: 2 } },
  ]);

  await mkdir(path.join(root, '.saturn'));
  await writeFile(path.join(root, '.saturn/config.toml'), 'version = 1\n[providers]\n');
  await expect(load()).resolves.toMatchObject([
    { descriptor: { id: 'example' }, config: { keep: 1, level: 2 } },
  ]);
  await writeFile(
    path.join(root, '.saturn/config.toml'),
    `version = 1
[modes."default@1".plugins.example.config]
level = 3
`,
  );
  await expect(load()).rejects.toMatchObject({ code: 'PLUGIN_TRUST_REQUIRED' });
});

it.each([
  ['', true],
  ['workspace_tools = false', false],
  ['workspace_tools = true\n[modes."default@1".tools]\nworkspace_tools = false', false],
  ['workspace_tools = false\n[modes."default@1".tools]\nworkspace_tools = true', true],
] as const)('resolves workspace tools for default@1 with configuration %j', (settings, enabled) => {
  const config = parseProviderToml(`version = 1\n${settings}\n[providers]\n`);
  const { activeMode } = resolveActiveMode(config);
  expect(resolveModeToolLayers(activeMode, config.workspaceTools)).toMatchObject({
    workspaceTools: enabled,
    processManager: enabled,
  });
});

it('validates task selection independently and places it before the Host default', () => {
  expect(selectProfile(catalog, { entryProfile: 'host', taskProfile: 'review' }).name).toBe('task');
  expect(() => selectProfile(catalog, { profile: 'default', taskProfile: 'review' })).toThrowError(
    expect.objectContaining({ code: 'INVALID_CONFIG' }),
  );
  expect(() => selectProfile(catalog, { entryProfile: 'missing', taskProfile: 'review' })).toThrowError(
    expect.objectContaining({ code: 'INVALID_CONFIG' }),
  );
  for (const selection of [
    {},
    { entryProfile: 'host' },
    { profile: 'host' },
    { model: profileModel(catalog.profiles[0]!) },
  ]) {
    for (const taskProfile of ['missing', 'toString', '__proto__']) {
      expect(() => selectProfile(catalog, { ...selection, taskProfile })).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG' }),
      );
    }
  }
});

it('resolves large team and container limits from a Mode', () => {
  const config = parseProviderToml(`version = 1
[modes."large@1".team]
max_concurrency = 64
max_active_depth1 = 64
[modes."large@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
max_targets_per_run = 32
max_concurrent_containers = 128
`);
  expect(resolveActiveMode(config, 'large').activeMode).toMatchObject({
    team: { maxConcurrency: 64, maxActiveDepth1: 64 },
    sandbox: { maxTargetsPerRun: 32, maxConcurrentContainers: 128 },
  });
});

it('ignores missing default configuration and refuses a missing explicit TOML file', async () => {
  const root = await mkdtemp(path.resolve('.tmp/audit-host-config-'));
  const missing = path.join(root, 'missing.toml');
  expect((await loadHostConfiguration(root)).catalog).toBeUndefined();
  await expect(loadHostConfiguration(root, missing)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  await mkdir(path.join(root, '.saturn'));
  await writeFile(path.join(root, '.saturn/config.toml'), formatProviderCatalog(catalog));
  await expect(loadHostConfiguration(root, missing)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
});

it('rejects a valid retired Host JSON file even when passed explicitly', async () => {
  const root = await mkdtemp(path.resolve('.tmp/audit-host-config-'));
  const filename = path.join(root, 'runtime.json');
  await writeFile(filename, JSON.stringify({ version: 1, counter: { approval: 'ask' } }));
  await expect(loadHostConfiguration(root, filename)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
});

it('rejects a second positional argument even when it names a TOML file', () => {
  expect(() => parseHostArguments(['workspace', 'runtime.toml'])).toThrowError(
    expect.objectContaining({ code: 'INVALID_CONFIG' }),
  );
});

it.each([
  [
    'a retired Provider identity',
    'SATURN_PROVIDER_BASE_URL=https://example.test/v1\nSATURN_PROVIDER_MODEL=fixed\n',
  ],
  ['only a named credential', ''],
])('starts without a configured model when the workspace .env supplies %s', async (_, identity) => {
  const root = await mkdtemp(path.resolve('.tmp/provider-env-no-profile-'));
  vi.stubEnv('SATURN_HOME', path.join(root, 'home'));
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  await writeFile(path.join(root, '.env'), identity + 'SATURN_PROVIDER_API_KEY=fixture-env-key\n');
  const store = await openSqliteStore({
    filename: path.join(root, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
  try {
    host = await composeRuntime(store, root);
    expect(host.status).toMatchObject({ configuredProfiles: 0, configSource: 'none' });
    expect(host.status).not.toHaveProperty('modelId');
    expect(JSON.stringify(host.status)).not.toContain('fixture-env-key');
  } finally {
    await host?.close();
    await store.close();
  }
});

it.each(['keep_alive', 'if_idle', 'shutdown'] as const)(
  'round-trips the %s host exit policy',
  (exitPolicy) => {
    const parsed = parseProviderCatalog({ version: 1, host: { exit_policy: exitPolicy } });
    expect(parsed.exitPolicy).toBe(exitPolicy);
    expect(parseProviderToml(formatProviderCatalog(parsed)).exitPolicy).toBe(exitPolicy);
  },
);
