import { it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

async function workspaceFixture(prefix: string) {
  const root = await mkdtemp(path.resolve('.tmp', prefix));
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n  - 'apps/*'\n");
  return root;
}

async function createBoundaryFixture() {
  const root = await workspaceFixture('boundaries-');
  for (const name of ['core', 'runtime', 'projections']) {
    await mkdir(path.join(root, 'packages', name, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'packages', name, 'package.json'),
      JSON.stringify({
        name: `@saturn-universe/${name}`,
        dependencies: name === 'core' ? {} : { '@saturn-universe/core': 'workspace:*' },
      }),
      'utf8',
    );
  }
  const check = () =>
    spawnSync(process.execPath, ['scripts/check-project-boundaries.mjs', root], { encoding: 'utf8' });
  return { root, check, file: path.join(root, 'packages/runtime/src/index.ts') };
}

it('builds and checks the projects selected by pnpm workspace patterns', async () => {
  const root = await mkdtemp(path.resolve('.tmp/workspace-patterns-'));
  await writeFile(
    path.join(root, 'pnpm-workspace.yaml'),
    "packages:\n  - 'feature packages/*'\n  - 'packages/*'\n  - '!packages/excluded'\n",
  );
  for (const [directory, name] of [
    ['feature packages/core', 'core'],
    ['packages/excluded', 'excluded'],
  ] as const) {
    await mkdir(path.join(root, directory, 'src'), { recursive: true });
    await writeFile(
      path.join(root, directory, 'package.json'),
      JSON.stringify({ name: `@saturn-universe/${name}` }),
    );
  }
  const compiler = path.join(root, 'node_modules/typescript/bin/tsc');
  await mkdir(path.dirname(compiler), { recursive: true });
  await writeFile(compiler, 'console.log(process.argv[3].split(/[\\\\/]/).at(-2));');

  const check = () =>
    spawnSync(process.execPath, ['scripts/check-project-boundaries.mjs', root], { encoding: 'utf8' });
  const allowed = check();
  expect(allowed.status, allowed.stderr).toBe(0);
  const build = spawnSync(process.execPath, [path.resolve('scripts/build.mjs')], {
    cwd: root,
    encoding: 'utf8',
  });
  expect(build.status, build.stderr).toBe(0);
  expect(build.stdout.trim().split(/\r?\n/)).toEqual(['core', 'Built 1 packages']);

  await writeFile(path.join(root, 'feature packages/core/src/index.ts'), 'export const clock = Date.now();');
  const rejected = check();
  expect(rejected.status).toBe(1);
  expect(rejected.stderr).toContain('nondeterministic replay source');
});

it.each([
  ["import type { Run } from '@saturn-universe/core';", 0],
  ["import type { X } from '@saturn-universe/projections';", 1],
  ["import type { X } from '../../projections/src/index.js';", 1],
  ["import type { X } from '@saturn-universe/core/src/internal.js';", 1],
  ["import fs from 'node:fs';", 1],
] as const)('checks runtime import boundaries for %s', async (source, status) => {
  const { file, check } = await createBoundaryFixture();
  await writeFile(file, source, 'utf8');
  expect(check().status).toBe(status);
});

it.each([
  ['Date.now()', 1],
  ['new Date(0)', 0],
] as const)('checks deterministic replay for %s', async (expression, status) => {
  const { root, check } = await createBoundaryFixture();
  await writeFile(
    path.join(root, 'packages/projections/src/index.ts'),
    'export const x = ' + expression + ';',
    'utf8',
  );
  expect(check().status).toBe(status);
});

it('rejects an invalid core manifest edge', async () => {
  const { root, check } = await createBoundaryFixture();
  await writeFile(
    path.join(root, 'packages/core/package.json'),
    JSON.stringify({
      name: '@saturn-universe/core',
      dependencies: { '@saturn-universe/runtime': 'workspace:*' },
    }),
    'utf8',
  );
  expect(check().status).toBe(1);
});

it('applies workspace import rules to import assignments and literal dynamic loads', async () => {
  const { file, check } = await createBoundaryFixture();
  await writeFile(
    file,
    [
      "import core = require('@saturn-universe/core');",
      'export const dynamic = import(`@saturn-universe/core`);',
      'export const required = require(`@saturn-universe/core`);',
    ].join('\n'),
  );
  const allowed = check();
  expect(allowed.status, allowed.stderr).toBe(0);
  for (const source of [
    "import projections = require('@saturn-universe/projections');",
    'export const dynamic = import(`@saturn-universe/projections`);',
    'export const required = require(`@saturn-universe/projections`);',
  ]) {
    await writeFile(file, source);
    const rejected = check();
    expect(rejected.status, source).toBe(1);
    expect(rejected.stderr).toContain('undeclared or forbidden dependency @saturn-universe/projections');
  }
});

it('rejects a workspace dependency cycle before starting the compiler', async () => {
  const root = await workspaceFixture('build-cycle-');
  for (const [name, dependency] of [
    ['core', '@saturn-universe/projections'],
    ['projections', '@saturn-universe/core'],
  ] as const) {
    const dir = path.join(root, 'packages', name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: `@saturn-universe/${name}`, dependencies: { [dependency]: 'workspace:*' } }),
    );
  }

  const result = spawnSync(process.execPath, [path.resolve('scripts/build.mjs')], {
    cwd: root,
    encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    '@saturn-universe/core -> @saturn-universe/projections -> @saturn-universe/core',
  );
});

it.each(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const)(
  'builds a workspace dependency declared in %s before its consumer',
  async (section) => {
    const root = await workspaceFixture('build-order-');
    for (const name of ['context', 'core']) {
      const dir = path.join(root, 'packages', name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: `@saturn-universe/${name}`,
          ...(name === 'context' ? { [section]: { '@saturn-universe/core': 'workspace:*' } } : {}),
        }),
      );
    }
    const compiler = path.join(root, 'node_modules/typescript/bin/tsc');
    await mkdir(path.dirname(compiler), { recursive: true });
    await writeFile(compiler, 'console.log(process.argv[3].split(/[\\\\/]/).at(-2));');

    const check = spawnSync(process.execPath, ['scripts/check-project-boundaries.mjs', root], {
      encoding: 'utf8',
    });
    expect(check.status, check.stderr).toBe(0);
    const build = spawnSync(process.execPath, [path.resolve('scripts/build.mjs')], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(build.status, build.stderr).toBe(0);
    expect(build.stdout.trim().split(/\r?\n/)).toEqual(['core', 'context', 'Built 2 packages']);
  },
);

it.each([
  ['apps', 'cli'],
  ['apps', 'web-gateway'],
  ['packages', 'core'],
  ['packages', 'runtime'],
  ['packages', 'storage'],
] as const)('rejects source cycles through literal dynamic imports in %s/%s', async (group, name) => {
  const root = await workspaceFixture('source-boundaries-');
  const dir = path.join(root, group, name);
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: `@saturn-universe/${name}`, type: 'module' }),
  );
  const entry = path.join(dir, 'src/index.ts');
  const feature = path.join(dir, 'src/feature.ts');
  await writeFile(entry, "export const load = () => import('./feature.js');\n");
  await writeFile(feature, 'export const feature = true;\n');
  const check = () =>
    spawnSync(process.execPath, ['scripts/check-project-boundaries.mjs', root], { encoding: 'utf8' });
  const allowed = check();
  expect(allowed.status, allowed.stderr).toBe(0);

  await writeFile(feature, "export { load } from './index.js';\n");
  const rejected = check();
  expect(rejected.status).toBe(1);
  expect(rejected.stderr).toContain('dependency cycle at');
  expect(rejected.stderr).toContain('feature.ts');
  expect(rejected.stderr).toContain('index.ts');
});

it('rejects a runtime source cycle listed in an old baseline', async () => {
  const { root, file, check } = await createBoundaryFixture();
  const feature = path.join(path.dirname(file), 'feature.ts');
  await writeFile(
    path.join(root, 'packages/runtime/source-cycle-baseline.json'),
    JSON.stringify(['src/index.ts -> src/feature.ts', 'src/feature.ts -> src/index.ts']),
  );
  await writeFile(file, "export { feature } from './feature.js';\n");
  await writeFile(feature, "import './index.js';\nexport const feature = true;\n");
  const rejected = check();
  expect(rejected.status).toBe(1);
  expect(rejected.stderr).toContain('dependency cycle at');
  expect(rejected.stderr).toContain('feature.ts');
  expect(rejected.stderr).toContain('index.ts');
});

it('accepts an exported entry point and rejects a private file in the same dependency', async () => {
  const { root, file, check } = await createBoundaryFixture();
  await writeFile(
    path.join(root, 'packages/core/package.json'),
    JSON.stringify({
      name: '@saturn-universe/core',
      exports: { './entry': './dist/entry.js' },
    }),
  );
  await writeFile(file, "import '@saturn-universe/core/entry';\n");
  const allowed = check();
  expect(allowed.status, allowed.stderr).toBe(0);
  await writeFile(file, "import '@saturn-universe/core/dist/entry.js';\n");
  expect(check().stderr).toContain('private or unknown package import');
});

it('keeps the Web gateway on the protocol side of the Host boundary', async () => {
  const root = await workspaceFixture('web-boundaries-');
  const forbidden = ['runtime-host', 'storage', 'runtime', 'model', 'tools', 'context', 'plugin-sdk'];
  const packages = ['core', 'protocol', ...forbidden, 'web-gateway', 'cli'];
  const directory = (name: string) =>
    path.join(root, ['web-gateway', 'cli', 'runtime-host'].includes(name) ? 'apps' : 'packages', name);
  const manifest = async (name: string, dependencies: string[] = []) => {
    const dir = directory(name);
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: '@saturn-universe/' + name,
        dependencies: Object.fromEntries(dependencies.map((dep) => [dep, 'workspace:*'])),
      }),
    );
  };
  await Promise.all(
    packages.map((name) =>
      manifest(
        name,
        name === 'cli'
          ? ['@saturn-universe/web-gateway']
          : name === 'web-gateway'
            ? ['@saturn-universe/core', '@saturn-universe/protocol']
            : [],
      ),
    ),
  );
  const gatewaySource = path.join(directory('web-gateway'), 'src/index.ts');
  await writeFile(gatewaySource, "import type { X } from '@saturn-universe/protocol';");
  const check = () =>
    spawnSync(process.execPath, ['scripts/check-project-boundaries.mjs', root], { encoding: 'utf8' });
  const allowed = check();
  expect(allowed.status, allowed.stderr).toBe(0);
  for (const name of forbidden) {
    await manifest('web-gateway', ['@saturn-universe/protocol', '@saturn-universe/' + name]);
    expect(check().stderr).toContain('forbidden dependency @saturn-universe/' + name);
  }
  await manifest('web-gateway', ['@saturn-universe/protocol']);
  await writeFile(gatewaySource, "import '@deepseek-ai/cordis';");
  expect(check().stderr).toContain('forbidden Cordis import');
  await writeFile(gatewaySource, "import '../../runtime-host/src/index.js';");
  expect(check().stderr).toContain('cross-package relative import');
}, 30_000);
