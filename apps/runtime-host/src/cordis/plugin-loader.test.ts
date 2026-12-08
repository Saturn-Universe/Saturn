import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { SATURN_PLUGIN_SDK_VERSION } from '@saturn-universe/plugin-sdk';
import { openSqliteStore } from '@saturn-universe/storage';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composeRuntime } from '../composition.js';
import * as envProbe from '../env-probe.js';
import { loadHostConfiguration } from '../host-configuration.js';
import { resolveActiveMode } from '../modes.js';
import { formatProviderCatalog, parseProviderCatalog } from '../provider-catalog.js';
import type { RawModeDefinition } from '../context-extensions.js';
import { startHostContext } from './host-context.js';
import { loadModePlugins, verifyPackageDependencies } from './plugin-loader.js';

const logger = { info: vi.fn(), error: vi.fn() };
const profile = {
  provider_id: 'fixture',
  revision: '1',
  codec_version: 1,
  base_url: 'http://localhost/v1',
  model_id: 'fixed',
  credential_ref: 'env:PLUGIN_LOADER_TEST_KEY',
};
let root: string;
let home: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let close: (() => Promise<void>) | undefined;

beforeEach(async () => {
  const directory = await mkdtemp(path.resolve('.tmp/plugin-loader-'));
  root = path.join(directory, 'workspace');
  home = path.join(directory, 'trusted 配置');
  await mkdir(path.join(root, '.saturn'), { recursive: true });
  await mkdir(home);
  await writeFile(path.join(home, 'package.json'), '{}');
  store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
  close = undefined;
  vi.clearAllMocks();
  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  vi.stubEnv('PLUGIN_LOADER_TEST_KEY', 'test-only-key');
  vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
    platform: process.platform,
    arch: process.arch,
    pathSep: path.sep,
    workspaceRoot: root,
    availableReadonlyCommands: [],
    missingReadonlyCommands: [],
    availableRuntimes: [],
  });
});

afterEach(async () => {
  try {
    await close?.();
  } finally {
    await store.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

async function configure(
  plugins: Exclude<RawModeDefinition['plugins'], readonly string[] | undefined>,
  directory = home,
) {
  const filename = path.join(directory, 'config.toml');
  const pluginIds = Object.keys(plugins ?? {});
  await writeFile(
    filename,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        profiles: { fixture: profile },
        ...(pluginIds.length ? { modes: { 'default@1': { plugins } } } : {}),
      }),
    ),
  );
  return filename;
}

function loadConfiguredModePlugins(configuration: Awaited<ReturnType<typeof loadHostConfiguration>>) {
  const { activeMode } = resolveActiveMode(configuration.catalog);
  return loadModePlugins(activeMode, configuration, logger);
}

function observeStorageCleanup(events: string[]) {
  const subscribe = store.subscribe.bind(store);
  vi.spyOn(store, 'subscribe').mockImplementation((listener) => {
    const unsubscribe = subscribe(listener);
    return () => {
      events.push('storage');
      unsubscribe();
    };
  });
}

function registrar(id: string, setup = '', versions = '') {
  return `export const plugin = {
    id: ${JSON.stringify(id)}, kind: 'saturn-registrar', version: '1.0.0', apiVersion: 1,
    ${versions}
    setup(api, config) { ${setup} }
  };`;
}

async function shareCordis(directory: string) {
  const hostManifest = createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json');
  const scope = path.join(directory, 'node_modules', '@deepseek-ai');
  await mkdir(scope, { recursive: true });
  await symlink(path.dirname(hostManifest), path.join(scope, 'cordis'), 'junction');
}

function directCordis(id: string, plugin: string, cordisSpecifier = '@deepseek-ai/cordis') {
  return `
    import { defineCordisPlugin } from '@saturn-universe/plugin-sdk';
    import { Context, Service } from ${JSON.stringify(cordisSpecifier)};
    import { appendFileSync } from 'node:fs';
    export default defineCordisPlugin({
      id: '${id}', version: '1.0.0', cordisVersion: '4.1.0', cordisContextClass: Context,
      plugin: ${plugin}
    });`;
}

it('revalidates the Cordis instance on reload and leaves the existing fiber in service', async () => {
  await shareCordis(home);
  const marker = path.join(home, 'hot-cordis');
  const lifecycle = `{
    inject: ['saturnHooks', 'saturnModel'],
    *apply(ctx, config) {
      ctx.saturnHooks.register({ id: 'direct-hook', version: config.revision }, {
        formatToolResult() { return config.revision; }
      });
      const { profile } = ctx.saturnModel.providers.resolve(ctx.saturnModel.defaultModel);
      ctx.saturnModel.providers.register({ ...profile, id: 'direct-profile', revision: config.revision });
      appendFileSync(config.marker, 'active\\n');
      yield () => appendFileSync(config.marker, 'dispose\\n');
    }
  }`;
  await writeFile(path.join(home, 'shared.mjs'), directCordis('direct', lifecycle));
  const config = { marker, revision: '1' };
  await configure({ direct: { enabled: true, entry: './shared.mjs', config } });
  let context!: Context;
  const host = await composeRuntime(store, root, {
    hostPlugins: [
      {
        name: 'capture-hooks',
        inject: ['saturnHooks', 'saturnModel'],
        apply(ctx) {
          context = ctx;
        },
      },
    ],
  });
  close = host.close;
  expect(await host.reloadPlugins()).toEqual([
    { id: 'direct', version: '1.0.0', kind: 'cordis', status: 'active' },
  ]);
  expect(await readFile(marker, 'utf8')).toBe('active\n');

  const nested = path.join(home, 'nested');
  const cordis = path.join(nested, 'node_modules', '@deepseek-ai', 'cordis');
  await mkdir(path.dirname(cordis), { recursive: true });
  const hostCordis = createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json');
  await cp(path.dirname(hostCordis), cordis, { recursive: true });
  await writeFile(
    path.join(nested, 'direct.mjs'),
    'throw Error("nested module ran");\n' + directCordis('direct', lifecycle),
  );
  await configure({ direct: { enabled: true, entry: './nested/direct.mjs', config } });
  await expect(host.reloadPlugin('direct')).rejects.toMatchObject({
    code: 'PLUGIN_CORDIS_INSTANCE_MISMATCH',
  });
  expect(host.status.plugins).toEqual([{ id: 'direct', version: '1.0.0', kind: 'cordis', status: 'active' }]);
  expect(await readFile(marker, 'utf8')).toBe('active\n');

  const upgrade = directCordis('direct', lifecycle.replace('active', 'next')).replace(
    "version: '1.0.0'",
    "version: '2.0.0'",
  );
  await writeFile(path.join(home, 'shared.mjs'), upgrade);
  await configure({ direct: { enabled: true, entry: './shared.mjs', config: { ...config, revision: '2' } } });
  expect(await host.reloadPlugin('direct')).toEqual([
    { id: 'direct', version: '2.0.0', kind: 'cordis', status: 'active' },
  ]);
  expect(await readFile(marker, 'utf8')).toBe('active\nnext\ndispose\n');
  expect(context.saturnHooks.list()).toEqual([{ id: 'direct-hook', version: '2' }]);
  expect(context.saturnModel.providers.listActive()).toContainEqual(
    expect.objectContaining({
      id: 'direct-profile',
      revision: '2',
    }),
  );
  expect(() =>
    context.saturnModel.providers.resolve({
      providerId: 'direct-profile',
      profileRef: 'direct-profile@1',
      modelId: 'fixed',
    }),
  ).toThrow();
  expect(() => context.saturnHooks.resolve({ id: 'direct-hook', version: '1' })).toThrow(
    'Hook direct-hook@1 is unavailable',
  );
  await host.close();
  expect(await readFile(marker, 'utf8')).toBe('active\nnext\ndispose\ndispose\n');
});

it.each(['user', 'explicit'] as const)(
  'resolves %s entries beside their trusted config and loads modules in ID order',
  async (source) => {
    const marker = path.join(home, 'import-order');
    const mark = (id: string) =>
      `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(marker)}, '${id}');`;
    const installed = path.join(home, 'local package');
    await mkdir(installed);
    await writeFile(
      path.join(installed, 'package.json'),
      JSON.stringify({
        name: 'saturn-fixture-package',
        exports: { '.': { import: './start.mjs' } },
        peerDependencies: { '@saturn-universe/plugin-sdk': `^${SATURN_PLUGIN_SDK_VERSION}` },
      }),
    );
    await writeFile(path.join(installed, 'start.mjs'), mark('a') + registrar('alpha'));
    const absolute = path.join(home, 'z.mjs');
    await writeFile(absolute, mark('z') + registrar('zeta'));
    await writeFile(path.join(root, 'z.mjs'), mark('workspace') + registrar('zeta'));
    await writeFile(path.join(root, 'local package'), mark('workspace') + registrar('alpha'));
    const filename = await configure({
      zeta: { enabled: true, entry: absolute },
      disabled: { enabled: false, entry: './missing.mjs' },
      alpha: { enabled: true, entry: './local package' },
    });
    const configuration = await loadHostConfiguration(root, source === 'explicit' ? filename : undefined);
    expect(configuration).toMatchObject({ configSource: source, configPath: filename, trustedPlugins: true });
    const loaded = await loadConfiguredModePlugins(configuration);
    expect(loaded.map(({ descriptor }) => descriptor.id)).toEqual(['alpha', 'zeta']);
    expect(await readFile(marker, 'utf8')).toBe('az');
  },
);

it('rejects enabled workspace declarations before module execution and diagnoses disabled ones', async () => {
  const marker = path.join(root, 'untrusted-ran');
  const workspace = path.join(root, '.saturn');
  await writeFile(
    path.join(workspace, 'untrusted.mjs'),
    `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(marker)}, 'executed');
    ${registrar('untrusted')}
  `,
  );
  const entry = { enabled: true, entry: './untrusted.mjs', config: { secret: 'private-fixture-value' } };
  await configure({ untrusted: entry, ['__proto__']: { enabled: true, entry: './missing.mjs' } }, workspace);
  expect(await loadHostConfiguration(root)).toMatchObject({
    configSource: 'workspace',
    trustedPlugins: false,
  });
  const diagnostics: string[] = [];
  await expect(
    composeRuntime(store, root, {}, { write: (line) => diagnostics.push(line) }),
  ).rejects.toMatchObject({ code: 'PLUGIN_TRUST_REQUIRED' });
  expect(diagnostics.map((line) => JSON.parse(line))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'PLUGIN_TRUST_REQUIRED', pluginId: '__proto__', enabled: true }),
      expect.objectContaining({
        code: 'PLUGIN_TRUST_REQUIRED',
        configSource: 'workspace',
        pluginId: 'untrusted',
        enabled: true,
      }),
    ]),
  );
  expect(diagnostics.join('')).not.toContain('private-fixture-value');
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });

  await configure({ untrusted: { ...entry, enabled: false } }, workspace);
  await expect(loadConfiguredModePlugins(await loadHostConfiguration(root))).resolves.toEqual([]);
  expect(logger.error).toHaveBeenCalledWith(
    { code: 'PLUGIN_TRUST_REQUIRED', configSource: 'workspace', pluginId: 'untrusted', enabled: false },
    expect.any(String),
  );
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  ['PLUGIN_ID_MISMATCH', registrar('another-id')],
  ['PLUGIN_API_INCOMPATIBLE', registrar('example', '', 'apiVersion: 2,')],
  ['PLUGIN_SDK_INCOMPATIBLE', registrar('example', '', 'sdkVersion: "9.0.0",')],
  ['INVALID_PLUGIN_DESCRIPTOR', 'export default { id: "example" };'],
  ['PLUGIN_IMPORT_FAILED', 'throw Error("private plugin failure");'],
])('reports an invalid external module as %s', async (code, source) => {
  await writeFile(path.join(home, 'example.mjs'), source);
  await configure({ example: { enabled: true, entry: './example.mjs' } });
  await expect(loadConfiguredModePlugins(await loadHostConfiguration(root))).rejects.toMatchObject({ code });
});

it('independently rejects a second Cordis instance even when the descriptor reports the Host constructor', async () => {
  const fake = path.join(home, 'node_modules', '@deepseek-ai', 'cordis');
  await mkdir(fake, { recursive: true });
  await writeFile(path.join(fake, 'package.json'), JSON.stringify({ type: 'module', main: './index.js' }));
  await writeFile(path.join(fake, 'index.js'), 'export class Context {}');
  const marker = path.join(home, 'mounted');
  await writeFile(
    path.join(home, 'direct.mjs'),
    directCordis(
      'direct',
      `() => { appendFileSync(${JSON.stringify(marker)}, 'mounted'); }`,
      pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/cordis')).href,
    ),
  );
  await configure({ direct: { enabled: true, entry: './direct.mjs' } });
  await expect(composeRuntime(store, root)).rejects.toMatchObject({
    code: 'PLUGIN_CORDIS_INSTANCE_MISMATCH',
  });
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  ['@saturn-universe/plugin-sdk', '^1.0.0', 'PLUGIN_SDK_INCOMPATIBLE'],
  ['@deepseek-ai/cordis', '>=5.0.0', 'PLUGIN_CORDIS_INCOMPATIBLE'],
])('checks the declared %s package range', async (dependency, range, code) => {
  await shareCordis(home);
  await writeFile(
    path.join(home, 'package.json'),
    JSON.stringify({ peerDependencies: { [dependency]: range } }),
  );
  await writeFile(path.join(home, 'direct.mjs'), directCordis('direct', '() => {}'));
  await configure({ direct: { enabled: true, entry: './direct.mjs' } });
  await expect(loadConfiguredModePlugins(await loadHostConfiguration(root))).rejects.toMatchObject({ code });
});

it('accepts a compatible SDK prerelease and ignores development-only package ranges', async () => {
  const [major, minor] = SATURN_PLUGIN_SDK_VERSION.split('.');
  await writeFile(
    path.join(home, 'package.json'),
    JSON.stringify({
      peerDependencies: { '@saturn-universe/plugin-sdk': `^${major}.${minor}.0` },
      devDependencies: { '@saturn-universe/plugin-sdk': '^99.0.0', '@deepseek-ai/cordis': '^99.0.0' },
    }),
  );
  await writeFile(path.join(home, 'example.mjs'), registrar('example'));
  await configure({ example: { enabled: true, entry: './example.mjs' } });
  expect(await loadConfiguredModePlugins(await loadHostConfiguration(root))).toHaveLength(1);
});

it('limits package metadata lookup to rootDirectory and checks explicit directoryManifest', async () => {
  const bundleRoot = path.join(home, 'bundle');
  const pluginEntry = path.join(bundleRoot, 'plugin', 'index.mjs');
  const pkgPluginDir = path.join(bundleRoot, 'pkg-plugin');
  await mkdir(path.dirname(pluginEntry), { recursive: true });
  await mkdir(pkgPluginDir, { recursive: true });
  await writeFile(pluginEntry, registrar('local'));
  await writeFile(path.join(home, 'package.json'), '{broken');

  await expect(
    verifyPackageDependencies('local', pluginEntry, undefined, bundleRoot),
  ).resolves.toBeUndefined();

  await writeFile(path.join(bundleRoot, 'package.json'), '{broken');
  await expect(verifyPackageDependencies('local', pluginEntry, undefined, bundleRoot)).rejects.toMatchObject({
    code: 'PLUGIN_PACKAGE_INVALID',
  });

  const pkgManifest = path.join(pkgPluginDir, 'package.json');
  await writeFile(
    pkgManifest,
    JSON.stringify({ name: 'pkg-plugin', dependencies: { '@saturn-universe/plugin-sdk': '^99.0.0' } }),
  );
  await expect(
    verifyPackageDependencies('pkg', path.join(pkgPluginDir, 'entry.mjs'), pkgManifest, bundleRoot),
  ).rejects.toMatchObject({ code: 'PLUGIN_SDK_INCOMPATIBLE' });
});

it.each([
  ['import "./private-missing-module.mjs";', /could not be resolved/],
  ['export default {', /invalid JavaScript syntax/],
  ['throw new Error("private-fixture-value");', /module initialization failed/],
] as const)(
  'identifies plugin import failures without revealing module contents',
  async (source, message) => {
    await writeFile(path.join(home, 'example.mjs'), source);
    await configure({ example: { enabled: true, entry: './example.mjs' } });
    const loaded = loadConfiguredModePlugins(await loadHostConfiguration(root));
    await expect(loaded).rejects.toMatchObject({
      code: 'PLUGIN_IMPORT_FAILED',
      message: expect.stringMatching(message),
    });
    await expect(loaded).rejects.not.toThrow(/private-(missing-module|fixture-value)/);
  },
);

it('waits for shared Cordis startup and disposes mixed external fibers before built-ins', async () => {
  await shareCordis(home);
  const marker = path.join(home, 'lifecycle');
  const events: string[] = [];
  observeStorageCleanup(events);
  await writeFile(
    path.join(home, 'first.mjs'),
    `import { appendFileSync } from 'node:fs'; ${registrar(
      'first',
      `
    appendFileSync(config.marker, 'first ready\\n');
    api.onDispose(() => appendFileSync(config.marker, 'first disposed\\n'));
  `,
    )}`,
  );
  await writeFile(
    path.join(home, 'second.mjs'),
    directCordis(
      'second',
      `{
    inject: ['saturnStorage', 'saturnTools', 'saturnModel', 'saturnContext'],
    async apply(ctx, config) {
      if (!ctx.saturnStorage.store || !ctx.saturnTools || !ctx.saturnModel || !ctx.saturnContext) throw Error('Missing services');
      await new Promise(resolve => setTimeout(resolve, 25));
      appendFileSync(config.marker, 'second ready\\n');
      ctx.effect(() => async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
        if (!ctx.saturnStorage.store || !ctx.saturnContext) throw Error('Services closed too early');
        appendFileSync(config.marker, 'second disposed\\n');
      });
    }
  }`,
    ),
  );
  const config = { marker };
  await configure({
    second: { enabled: true, entry: './second.mjs', config },
    first: { enabled: true, entry: './first.mjs', config },
  });
  const runtime = await composeRuntime(store, root, {
    hostPlugins: [
      {
        name: 'built-in-observer',
        apply(ctx) {
          ctx.effect(() => async () => {
            events.push(await readFile(marker, 'utf8'));
          });
        },
      },
    ],
  });
  close = runtime.close;
  expect(await readFile(marker, 'utf8')).toBe('first ready\nsecond ready\n');
  expect(runtime.status.plugins).toEqual([
    { id: 'first', version: '1.0.0', kind: 'saturn-registrar', status: 'active' },
    { id: 'second', version: '1.0.0', kind: 'cordis', status: 'active' },
  ]);
  await runtime.close();
  expect(events).toEqual(['first ready\nsecond ready\nsecond disposed\nfirst disposed\n', 'storage']);
});

it('releases earlier registrar registrations when a later setup throws', async () => {
  const marker = path.join(home, 'rollback-order');
  const events: string[] = [];
  observeStorageCleanup(events);
  await writeFile(
    path.join(home, 'first.mjs'),
    `import { appendFileSync } from 'node:fs'; ${registrar(
      'first',
      `
    api.registerTool({
      name: 'first_read', version: '1', description: 'Read a fixture value',
      inputSchema: { type: 'object' }, source: { kind: 'plugin', sourceId: 'first' },
      effects: 'read', supportsIdempotencyKey: true, supportsReconcile: false,
      concurrency: 'parallel', timeoutMs: 1000,
    }, { invoke: async () => ({ effect: 'none', outcome: { status: 'success', content: [] } }) });
    api.registerHook({ id: 'format', formatToolResult: (_, text) => text });
    api.onDispose(() => appendFileSync(config.marker, 'first disposed\\n'));
    appendFileSync(config.marker, 'first registered\\n');
  `,
    )}`,
  );
  await writeFile(
    path.join(home, 'second.mjs'),
    `import { appendFileSync } from 'node:fs'; ${registrar(
      'second',
      `
    api.onDispose(() => appendFileSync(config.marker, 'second disposed\\n'));
    throw Error('Registrar setup failed');
  `,
    )}`,
  );
  const config = { marker };
  await configure({
    second: { enabled: true, entry: './second.mjs', config },
    first: { enabled: true, entry: './first.mjs', config },
  });
  let registry!: Context['saturnTools']['registry'];
  let hooks!: Context['saturnHooks'];
  await expect(
    composeRuntime(store, root, {
      hostPlugins: [
        {
          name: 'capture-registries',
          inject: ['saturnTools', 'saturnHooks'],
          apply(ctx) {
            registry = ctx.saturnTools.registry;
            hooks = ctx.saturnHooks;
            ctx.effect(() => async () => {
              events.push(await readFile(marker, 'utf8'));
            });
          },
        },
      ],
    }),
  ).rejects.toThrow('Registrar setup failed');
  expect(events).toEqual(['first registered\nsecond disposed\nfirst disposed\n', 'storage']);
  await expect(registry.resolve('first_read', '1')).rejects.toMatchObject({ code: 'TOOL_UNAVAILABLE' });
  expect(() => hooks.resolve({ id: 'plugin:first:format', version: '1.0.0' })).toThrow(
    expect.objectContaining({ code: 'PLUGIN_VERSION_UNAVAILABLE' }),
  );
});

it.each(['throw', 'stall', 'stall effect', 'stall class', 'missing injection'] as const)(
  'rolls back mounted fibers when a direct Cordis plugin cannot start (%s)',
  async (mode) => {
    await shareCordis(home);
    const marker = path.join(home, 'rollback-order');
    const events: string[] = [];
    observeStorageCleanup(events);
    const lifecycle = (id: string) =>
      `ctx.effect(() => () => appendFileSync(config.marker, '${id} disposed\\n'));`;
    const activate = {
      throw: 'throw Error("Cordis apply failed");',
      stall: 'await new Promise(() => {});',
      'stall effect': 'await ctx.effect(() => new Promise(() => {}));',
      'stall class': '',
      'missing injection': 'throw Error("Unexpected activation");',
    }[mode];
    await writeFile(
      path.join(home, 'first.mjs'),
      directCordis('first', `(ctx, config) => { ${lifecycle('first')} }`),
    );
    const second =
      mode === 'stall class'
        ? `class Second {
      constructor(ctx, config) { ${lifecycle('second')} }
      async [Service.init]() { await new Promise(() => {}); }
    }`
        : `{
      ${mode === 'missing injection' ? 'inject: ["fixtureMissing"],' : ''}
      async apply(ctx, config) {
        ${lifecycle('second')}
        ${activate}
      }
    }`;
    await writeFile(path.join(home, 'second.mjs'), directCordis('second', second));
    const config = { marker };
    await configure({
      first: { enabled: true, entry: './first.mjs', config },
      second: { enabled: true, entry: './second.mjs', config },
    });
    const externalPlugins = await loadConfiguredModePlugins(await loadHostConfiguration(root));
    const startup = startHostContext(store, root, { externalPlugins, timeoutMs: 350, logger });
    if (mode === 'throw') await expect(startup).rejects.toThrow('Cordis apply failed');
    else
      await expect(startup).rejects.toMatchObject({
        code: 'HOST_PLUGIN_STARTUP_TIMEOUT',
        message: expect.stringContaining('cordis-plugin:second'),
      });
    expect(await readFile(marker, 'utf8')).toBe(
      `${mode === 'missing injection' ? '' : 'second disposed\n'}first disposed\n`,
    );
    expect(events).toEqual(['storage']);
  },
);

it('auto-fills omitted tool metadata in registerTool while rejecting mismatched explicit source', async () => {
  await writeFile(
    path.join(home, 'auto.mjs'),
    registrar(
      'auto',
      `api.registerTool(
        {
          name: 'auto_tool',
          description: 'Auto metadata tool',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          effects: 'read',
          concurrency: 'parallel',
          timeoutMs: 1000,
        },
        { async invoke() { return { effect: 'none', outcome: { status: 'success', content: [] } }; } },
      );`,
    ),
  );
  await writeFile(
    path.join(home, 'bad-source.mjs'),
    registrar(
      'bad-source',
      `api.registerTool(
        {
          name: 'bad_tool',
          description: 'Wrong source',
          source: { kind: 'plugin', sourceId: 'other' },
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          effects: 'read',
          concurrency: 'parallel',
          timeoutMs: 1000,
        },
        { async invoke() { return { effect: 'none', outcome: { status: 'success', content: [] } }; } },
      );`,
    ),
  );

  await configure({
    auto: { enabled: true, entry: './auto.mjs', allowed_tools: ['auto_tool'] },
  });
  let registry!: Context['saturnTools']['registry'];
  const runtime = await composeRuntime(store, root, {
    hostPlugins: [
      {
        name: 'capture-auto-registry',
        inject: ['saturnTools'],
        apply(ctx) {
          registry = ctx.saturnTools.registry;
        },
      },
    ],
  });
  const resolved = await registry.resolve('auto_tool', '1.0.0');
  expect(resolved.definition.source).toEqual({ kind: 'plugin', sourceId: 'auto' });
  expect(resolved.definition.supportsIdempotencyKey).toBe(false);
  expect(resolved.definition.supportsReconcile).toBe(false);
  await runtime.close();

  await configure({
    'bad-source': { enabled: true, entry: './bad-source.mjs', allowed_tools: ['bad_tool'] },
  });
  await expect(composeRuntime(store, root, {})).rejects.toMatchObject({
    code: 'INVALID_PLUGIN_TOOL_SOURCE',
  });
});
