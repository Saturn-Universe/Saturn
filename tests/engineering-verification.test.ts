import path from 'node:path';
import { createHash } from 'node:crypto';
import { pythonExecutable } from '../scripts/python-executable.mjs';
import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, copyFile, mkdir, symlink, unlink } from 'node:fs/promises';

const env = { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
const python = pythonExecutable();

it('prunes removed compiler output after a successful build and keeps prior output on errors', async () => {
  const root = await mkdtemp(path.resolve('.tmp/build-outputs-'));
  const workspace = path.join(root, 'packages', 'fixture');
  const source = path.join(workspace, 'src');
  const dist = path.join(workspace, 'dist');
  await mkdir(path.join(root, 'scripts'));
  await mkdir(path.join(root, 'node_modules'));
  await mkdir(path.join(source, 'nested'), { recursive: true });
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
  for (const script of ['build.mjs', 'workspace-packages.mjs']) {
    await copyFile(path.join('scripts', script), path.join(root, 'scripts', script));
  }
  await symlink(
    path.resolve('node_modules/typescript'),
    path.join(root, 'node_modules/typescript'),
    'junction',
  );
  await writeFile(
    path.join(workspace, 'package.json'),
    JSON.stringify({ name: '@saturn-universe/fixture', type: 'module' }),
  );
  await writeFile(
    path.join(workspace, 'tsconfig.build.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        rootDir: 'src',
        outDir: 'dist',
        declaration: true,
        types: [],
      },
      include: ['src/**/*.ts'],
    }),
  );
  const input = path.join(source, 'index.ts');
  const removed = path.join(source, 'nested', 'removed.ts');
  const manifest = path.join(root, 'build-outputs.json');
  const run = (receipt?: string) =>
    spawnSync(process.execPath, ['scripts/build.mjs'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...env, SATURN_RELEASE_BUILD_MANIFEST: receipt },
    });
  await writeFile(input, 'export const value: number = 1;\n');
  await writeFile(removed, 'export const obsolete = true;\n');
  const first = run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  const original = await readFile(path.join(dist, 'index.js'), 'utf8');
  expect(await readFile(path.join(dist, 'nested', 'removed.d.ts'), 'utf8')).toContain('obsolete');
  const asset = path.join(dist, 'asset.txt');
  await writeFile(asset, 'preserve');
  await writeFile(path.join(dist, '.env'), 'exclude');
  const external = path.join(root, 'external');
  await mkdir(external);
  await writeFile(path.join(external, 'external.js'), 'preserve');
  await symlink(external, path.join(dist, 'linked'), 'junction');
  await unlink(removed);

  await writeFile(input, 'export const value: number = "wrong";\n');
  const failed = run(manifest);
  expect(failed.status).not.toBe(0);
  expect(failed.stdout).toContain('TS2322');
  expect(await readFile(path.join(dist, 'index.js'), 'utf8')).toBe(original);
  expect(await readFile(path.join(dist, 'nested', 'removed.js'), 'utf8')).toContain('obsolete');
  await expect(readFile(manifest)).rejects.toMatchObject({ code: 'ENOENT' });

  await mkdir(path.join(workspace, 'types'));
  await writeFile(path.join(workspace, 'types/evidence.d.ts'), 'export type Evidence = string;\n');
  await writeFile(path.join(source, 'helper.mts'), 'export const helper = true;\n');
  await writeFile(
    input,
    "export const value: number = 2;\nexport { helper } from './helper.mjs';\nexport type { Evidence } from '../types/evidence.js';\n",
  );
  const rebuilt = run(manifest);
  expect(rebuilt.status, rebuilt.stdout + rebuilt.stderr).toBe(0);
  expect(await readFile(path.join(dist, 'index.js'), 'utf8')).toContain('value = 2');
  expect(await readFile(path.join(dist, 'index.d.ts'), 'utf8')).toContain('value');
  await expect(readFile(path.join(dist, 'nested', 'removed.js'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(path.join(dist, 'nested', 'removed.d.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(asset, 'utf8')).toBe('preserve');
  expect(await readFile(path.join(external, 'external.js'), 'utf8')).toBe('preserve');
  const outputs = Object.fromEntries(
    await Promise.all(
      ['index.js', 'index.d.ts', 'asset.txt', 'helper.mjs', 'helper.d.mts'].map(async (filename) => [
        filename,
        createHash('sha256')
          .update(await readFile(path.join(dist, filename)))
          .digest('hex'),
      ]),
    ),
  );
  expect(JSON.parse(await readFile(manifest, 'utf8'))).toEqual({
    inputs: [
      'packages/fixture/src/helper.mts',
      'packages/fixture/src/index.ts',
      'packages/fixture/types/evidence.d.ts',
    ],
    outputs: { '@saturn-universe/fixture': outputs },
  });
}, 15_000);

it('copies only the build manifest files and rejects changed output bytes', async () => {
  const root = await mkdtemp(path.resolve('.tmp/release-manifest-'));
  const program = [
    'import hashlib, json, runpy, sys',
    'from pathlib import Path',
    'from zipfile import ZipFile',
    "add = runpy.run_path('scripts/package-release.py')['add_local_package']",
    'root = Path(sys.argv[1])',
    "dist = root / 'dist'",
    'dist.mkdir()',
    "(root / 'package.json').write_text('{}', encoding='utf-8')",
    "compiled = b'export const value = 1;\\n'",
    "output = dist / 'index.js'",
    'output.write_bytes(compiled)',
    "(dist / 'late.js').write_bytes(b'added afterwards')",
    "manifest = {'index.js': hashlib.sha256(compiled).hexdigest()}",
    "destination = Path('node_modules/@saturn-universe/fixture')",
    "with ZipFile(root / 'valid.zip', 'x') as archive:",
    '    add(archive, root, destination, manifest)',
    "with ZipFile(root / 'valid.zip') as archive:",
    '    print(json.dumps(archive.namelist()))',
    "output.write_bytes(b'changed after build')",
    'try:',
    "    with ZipFile(root / 'invalid.zip', 'x') as archive:",
    '        add(archive, root, destination, manifest)',
    'except RuntimeError as error:',
    '    print(json.dumps(str(error)))',
    'else:',
    "    raise AssertionError('changed output was accepted')",
  ].join('\n');
  const result = spawnSync(python, ['-B', '-c', program, root], { env, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  const [files, error] = result.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  expect(files).toEqual([
    'node_modules/@saturn-universe/fixture/package.json',
    'node_modules/@saturn-universe/fixture/dist/index.js',
  ]);
  expect(error).toContain('Build output changed');
});

it('fingerprints workspace source inputs outside the original TypeScript glob', async () => {
  const workspace = await mkdtemp(path.resolve('.tmp/release-sources-'));
  const program = [
    'import json, runpy, sys',
    'from pathlib import Path',
    "release = runpy.run_path('scripts/package-release.py')",
    "digest = release['source_digest']",
    "sources = lambda: release['release_source_files']({workspace})",
    'workspace = Path(sys.argv[1])',
    "paths = ('src/helper.mts', 'types/ambient.d.ts', 'src/dist/feature.cts', 'test/backup.sqlite',",
    "         'dist/index.js', 'node_modules/dep/index.d.ts', 'test/backup.sqlite-wal', 'test/backup.sqlite-shm')",
    'changes = {}',
    'for name in paths:',
    '    filename = workspace / name',
    '    filename.parent.mkdir(parents=True, exist_ok=True)',
    "    filename.write_text('export {};', encoding='utf-8')",
    '    before = digest(sources())',
    "    filename.write_text('export const changed = true;', encoding='utf-8')",
    '    changes[name] = digest(sources()) != before',
    "database = workspace / 'test/backup.sqlite'",
    "database.write_bytes(b'SQLite format 3\\0\\r\\n')",
    'before = digest(sources())',
    "database.write_bytes(b'SQLite format 3\\0\\n')",
    'binary_changes = digest(sources()) != before',
    "required = (workspace / 'src/helper.mts').relative_to(release['ROOT']).as_posix()",
    "release['require_source_inputs']([required], sources())",
    "untracked = (workspace / 'dist/index.js').relative_to(release['ROOT']).as_posix()",
    'try:',
    "    release['require_source_inputs']([untracked], sources())",
    'except RuntimeError as error:',
    '    rejected = untracked in str(error)',
    'else:',
    '    rejected = False',
    'print(json.dumps(dict(changes=changes, binary_changes=binary_changes, rejected=rejected)))',
  ].join('\n');
  const result = spawnSync(python, ['-B', '-c', program, workspace], { env, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    changes: {
      'src/helper.mts': true,
      'types/ambient.d.ts': true,
      'src/dist/feature.cts': true,
      'test/backup.sqlite': true,
      'dist/index.js': false,
      'node_modules/dep/index.d.ts': false,
      'test/backup.sqlite-wal': false,
      'test/backup.sqlite-shm': false,
    },
    binary_changes: true,
    rejected: true,
  });
});

it('reads plugin compatibility from the staged archive and resolves its packaged imports', async () => {
  const root = await mkdtemp(path.resolve('.tmp/release-plugin-metadata-'));
  const program = [
    'import json, runpy, sys',
    'from pathlib import Path',
    'from zipfile import ZipFile',
    "metadata = runpy.run_path('scripts/package-release.py')['plugin_runtime_metadata']",
    'root, node = Path(sys.argv[1]), sys.argv[2]',
    "versions = {'@saturn-universe/plugin-sdk': '0.1.0', '@deepseek-ai/cordis': '4.1.0', 'import-meta-resolve': '1.0.0', 'semver': '7.0.0'}",
    "installed = {Path('node_modules') / name: root / 'missing-workspace' / name for name in versions}",
    "with ZipFile(root / 'staged.zip', 'x') as archive:",
    '    for package, version in versions.items():',
    "        filename = (Path('node_modules') / package / 'package.json').as_posix()",
    "        entry = './dist/compat.js' if package == '@saturn-universe/plugin-sdk' else './index.js'",
    "        spec = root / 'package.json'",
    "        spec.write_text(json.dumps({'name': package, 'version': version, 'type': 'module', 'exports': entry}), encoding='utf-8')",
    '        archive.write(spec, filename)',
    `    archive.writestr('node_modules/semver/index.js', 'export const apiVersion = 3;')`,
    `    archive.writestr('node_modules/@saturn-universe/plugin-sdk/dist/compat.js', "export {apiVersion as SATURN_PLUGIN_API_VERSION} from 'semver'; export const SATURN_PLUGIN_SDK_VERSION = '0.1.0', SUPPORTED_CORDIS_VERSION = '4.1.0';")`,
    "with ZipFile(root / 'staged.zip', 'a') as archive:",
    "    print(json.dumps(metadata(archive, installed, node, root / 'runtime')))",
  ].join('\n');
  const result = spawnSync(python, ['-B', '-c', program, root, process.execPath], { env, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    pluginApiVersion: 3,
    pluginSdkVersion: '0.1.0',
    cordisVersion: '4.1.0',
  });
});

it('dispatches the full, workspace, and clean-install checks from one runner', async () => {
  const root = await mkdtemp(path.resolve('.tmp/verify-runner-'));
  const checks = [
    'scripts/check-project-boundaries.mjs',
    'scripts/build.mjs',
    'scripts/typecheck.mjs',
    'scripts/lint.mjs',
    'node_modules/vitest/vitest.mjs',
    'scripts/native-sqlite-smoke.cjs',
  ];
  for (const check of checks) {
    const entry = path.join(root, check);
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(
      entry,
      `console.log(JSON.stringify([${JSON.stringify(check)}, ...process.argv.slice(2)]));
if (process.env.SATURN_VERIFY_FIXTURE_FAILURE === ${JSON.stringify(check)}) process.exit(23);
if (process.env.SATURN_RELEASE_BUILD_MANIFEST) {
  if (${JSON.stringify(check)} !== 'scripts/build.mjs') process.exit(24);
  console.log('release manifest=' + process.env.SATURN_RELEASE_BUILD_MANIFEST);
}`,
    );
  }
  const script = path.join(root, 'scripts/verify-all.mjs');
  await copyFile('scripts/verify-all.mjs', script);
  const run = (args: string[], failure?: string, manifest?: string) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      env: { ...env, SATURN_VERIFY_FIXTURE_FAILURE: failure, SATURN_RELEASE_BUILD_MANIFEST: manifest },
      encoding: 'utf8',
    });
    const steps = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith('['))
      .map((line) => JSON.parse(line) as string[]);
    return { ...result, steps };
  };
  const full = run([]);
  expect(full.status, full.stderr).toBe(0);
  expect(full.steps.map(([check]) => check)).toEqual(checks);
  const workspace = run(['--workspace']);
  expect(workspace.status, workspace.stderr).toBe(0);
  expect(workspace.steps).toEqual(full.steps.slice(0, 4));
  const manifest = path.join(root, 'build-outputs.json');
  const release = run(['--all'], undefined, manifest);
  expect(release.status, release.stderr).toBe(0);
  expect(release.steps).toEqual(full.steps);
  expect(release.stdout.split(/\r?\n/).filter((line) => line.startsWith('release manifest='))).toEqual([
    `release manifest=${manifest}`,
  ]);
  const clean = run(['--clean-install']);
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.steps).toEqual([
    full.steps[1],
    full.steps[2],
    full.steps[0],
    [checks[4], 'run', 'tests/host-cli.test.ts'],
  ]);

  const file = 'fixture with spaces.test.ts';
  const test = run(['test', file]);
  expect(test.status, test.stderr).toBe(0);
  expect(test.stdout.trim()).toBe(JSON.stringify([checks[4], 'run', file]));
  const failed = run(['--workspace'], checks[1]);
  expect(failed.status).toBe(23);
  expect(failed.steps).toEqual(full.steps.slice(0, 2));
  const unknown = run(['--workspce']);
  expect(unknown.status).toBe(2);
  expect(unknown.steps).toEqual([]);
});

it('propagates a real child exit code and disables smoke through descendant processes', async () => {
  const output = await mkdtemp(path.resolve('.tmp/m4-a-process-'));
  const program = [
    "import sys, pathlib; sys.path.insert(0, 'scripts')",
    'from verify import run_check, finish, acceptance_environment',
    'evidence=pathlib.Path(sys.argv[1]); results={"checks":[]}',
    'env=acceptance_environment({**__import__("os").environ,"SATURN_ENABLE_REAL_PROVIDER_SMOKE":"1"})',
    'code=run_check("child", [sys.argv[2], "-e", sys.argv[3]], pathlib.Path.cwd(), env, evidence, results)',
    'finish(evidence, results, code)',
    'raise SystemExit(code)',
  ].join('\n');
  const child = `const {spawnSync}=require('node:child_process');
console.log('smoke='+process.env.SATURN_ENABLE_REAL_PROVIDER_SMOKE);
const nested=spawnSync(process.execPath,['-e',"console.log('nested='+process.env.SATURN_ENABLE_REAL_PROVIDER_SMOKE);process.exit(23)"],{stdio:'inherit'});
process.exit(nested.status);`;
  const result = spawnSync(python, ['-B', '-c', program, output, process.execPath, child], {
    env,
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(23);
  expect(await readFile(path.join(output, 'child.log'), 'utf8')).toBe('smoke=0\nnested=0\n');
  const recorded = JSON.parse(await readFile(path.join(output, 'results.json'), 'utf8'));
  expect(recorded).toMatchObject({ status: 'FAILED', exitCode: 23, checks: [{ exitCode: 23 }] });
  expect(Date.parse(recorded.finishedAt)).not.toBeNaN();
});

it('records real subprocess startup failure and returns nonzero', async () => {
  const output = await mkdtemp(path.resolve('.tmp/m4-a-start-'));
  const program = [
    "import sys,pathlib,os; sys.path.insert(0,'scripts')",
    'from verify import run_check,finish',
    'p=pathlib.Path(sys.argv[1]); r={"checks":[]}',
    'code=run_check("missing",[str(p/"not-an-executable")],pathlib.Path.cwd(),os.environ,p,r)',
    'finish(p,r,code)',
    'raise SystemExit(code)',
  ].join('\n');
  const result = spawnSync(python, ['-B', '-c', program, output], { env, encoding: 'utf8' });
  expect(result.status).toBe(1);
  const recorded = JSON.parse(await readFile(path.join(output, 'results.json'), 'utf8'));
  expect(recorded).toMatchObject({ exitCode: 1, checks: [{ error: 'FileNotFoundError' }] });
});

it('rejects bad tools, preserves occupied output and exposes its CLI options', async () => {
  const output = await mkdtemp(path.resolve('.tmp/m4-a-cli-'));
  const invalid = spawnSync(
    python,
    [
      '-B',
      'scripts/verify.py',
      '--node',
      path.join(output, 'missing-node'),
      '--output',
      path.join(output, 'new'),
    ],
    { env: { ...env, SATURN_ENABLE_REAL_PROVIDER_SMOKE: '1' }, encoding: 'utf8' },
  );
  expect(invalid.status).toBe(1);
  expect(JSON.parse(await readFile(path.join(output, 'new/results.json'), 'utf8'))).toMatchObject({
    realProviderSmoke: '0',
    status: 'FAILED',
  });
  expect(await readFile(path.join(output, 'new/toolchain.log'), 'utf8')).toContain('No supported node');
  const preserved = await readFile(path.join(output, 'new/results.json'), 'utf8');
  const occupied = spawnSync(python, ['-B', 'scripts/verify.py', '--output', path.join(output, 'new')], {
    env,
    encoding: 'utf8',
  });
  expect(occupied.status).not.toBe(0);
  expect(occupied.stderr).toContain('new or empty evidence directory');
  expect(await readFile(path.join(output, 'new/results.json'), 'utf8')).toBe(preserved);
  const file = path.join(output, 'file');
  await writeFile(file, 'preserve');
  expect(spawnSync(python, ['-B', 'scripts/verify.py', '--output', file], { env }).status).not.toBe(0);
  expect(await readFile(file, 'utf8')).toBe('preserve');
  const wrongPnpm = spawnSync(
    python,
    [
      '-B',
      'scripts/verify.py',
      '--node',
      process.execPath,
      '--pnpm',
      python,
      '--output',
      path.join(output, 'wrong-pnpm'),
    ],
    { env, encoding: 'utf8' },
  );
  expect(wrongPnpm.status).toBe(1);
  expect(await readFile(path.join(output, 'wrong-pnpm/toolchain.log'), 'utf8')).toContain(
    'No supported pnpm',
  );
  const help = spawnSync(python, ['-B', 'scripts/verify.py', '--help'], { env, encoding: 'utf8' });
  expect(help.status).toBe(0);
  for (const option of ['--node', '--pnpm', '--output', '--online']) expect(help.stdout).toContain(option);
});

it('excludes nested caches from explicit lint roots and still rejects source violations', async () => {
  const root = await mkdtemp(path.resolve('.tmp/m3-a2-lint-'));
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
  for (const folder of [
    '.tmp',
    'packages/example/.tmp',
    'packages/example/node_modules',
    'packages/example/dist',
    'scripts/coverage',
  ]) {
    await mkdir(path.join(root, folder), { recursive: true });
    await writeFile(path.join(root, folder, 'ignored.ts'), 'debugger;\n');
  }
  await writeFile(
    path.join(root, 'packages/example/package.json'),
    JSON.stringify({ name: '@saturn-universe/example' }, null, 2) + '\n',
  );
  await writeFile(path.join(root, 'packages/example/source.ts'), 'export const value = 1;\n');
  const run = () => spawnSync(process.execPath, ['scripts/lint.mjs', root], { env, encoding: 'utf8' });
  expect(run().status).toBe(0);
  await writeFile(path.join(root, 'packages/example/source.ts'), 'debugger;\n');
  const failed = run();
  expect(failed.status).not.toBe(0);
  expect(failed.stderr).toContain('source.ts: debugger statement');
});

it('checks, formats, and tests only the declared workspace projects', async () => {
  const root = await mkdtemp(path.resolve('.tmp/verification-projects-'));
  const included = 'feature [packages]/core';
  const excluded = 'packages/excluded';
  await writeFile(
    path.join(root, 'pnpm-workspace.yaml'),
    "packages:\n  - 'feature */*'\n  - 'packages/*'\n  - '!packages/excluded'\n",
  );
  await mkdir(path.join(root, 'scripts'));
  for (const file of [
    'package.json',
    '.prettierrc.json',
    'tsconfig.base.json',
    'vitest.config.ts',
    'scripts/verify-all.mjs',
    'scripts/typecheck.mjs',
    'scripts/workspace-packages.mjs',
    'scripts/workspace-packages.d.mts',
  ]) {
    await copyFile(file, path.join(root, file));
  }
  await symlink(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction');
  await mkdir(path.join(root, 'tests/fixtures'), { recursive: true });
  await writeFile(path.join(root, 'tests/fixtures/test-setup.ts'), 'export {};\n');
  for (const [directory, name] of [
    [included, 'core'],
    [excluded, 'excluded'],
  ] as const) {
    await mkdir(path.join(root, directory), { recursive: true });
    await writeFile(
      path.join(root, directory, 'package.json'),
      JSON.stringify({ name: `@saturn-universe/${name}` }),
    );
    await writeFile(path.join(root, directory, 'contract.ts'), "export const value: number = 'bad';\n");
  }

  const run = (...args: string[]) => spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8' });
  const typecheck = run('scripts/verify-all.mjs', 'typecheck', '--pretty', 'false');
  expect.soft(typecheck.status).not.toBe(0);
  expect.soft(typecheck.stdout).toContain(`${included}/contract.ts`);
  expect.soft(typecheck.stdout).not.toContain('packages/excluded/contract.ts');

  await writeFile(path.join(root, included, 'contract.ts'), 'debugger;\n');
  const lint = run(path.resolve('scripts/lint.mjs'), root);
  expect.soft(lint.status).not.toBe(0);
  expect.soft(lint.stderr).toContain('contract.ts: debugger statement');

  const unformatted = 'export const count=1;\n';
  await writeFile(path.join(root, included, 'contract.ts'), unformatted);
  await writeFile(path.join(root, excluded, 'contract.ts'), unformatted);
  const format = run(path.resolve('scripts/lint.mjs'), '--write', root);
  expect.soft(format.status, format.stderr).toBe(0);
  expect
    .soft(await readFile(path.join(root, included, 'contract.ts'), 'utf8'))
    .toBe('export const count = 1;\n');
  expect.soft(await readFile(path.join(root, excluded, 'contract.ts'), 'utf8')).toBe(unformatted);

  await writeFile(
    path.join(root, included, 'selected.test.ts'),
    "import { it } from 'vitest';\nit('found', () => {});\n",
  );
  await writeFile(path.join(root, excluded, 'excluded.test.ts'), "throw new Error('excluded project');\n");
  const tests = run('scripts/verify-all.mjs', 'test', '--reporter', 'verbose', '--maxWorkers', '1');
  expect.soft(tests.status, tests.stderr).toBe(0);
  expect.soft(tests.stdout).toContain('selected.test.ts');
  expect.soft(tests.stdout).not.toContain('excluded.test.ts');
}, 30_000);

it('checks generated consistency without repairing or overwriting stale source output', async () => {
  const root = await mkdtemp(path.resolve('.tmp/m3-a2-generated-'));
  const names = [
    'packages/core/src/contracts.ts',
    'packages/storage/src/schema.ts',
    'scripts/generate-validation.mjs',
    'scripts/verify-generated.py',
  ];
  for (const name of names) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await copyFile(name, path.join(root, name));
  }
  const consistent = spawnSync(
    pythonExecutable(),
    ['-B', path.join(root, 'scripts/verify-generated.py'), '--node', process.execPath],
    { cwd: root, env, encoding: 'utf8' },
  );
  expect(consistent.status, consistent.stdout + consistent.stderr).toBe(0);
  const target = path.join(root, 'packages/storage/src/schema.ts');
  const stale = (await readFile(target, 'utf8')) + '// deliberately stale fixture\n';
  await writeFile(target, stale);
  const result = spawnSync(
    pythonExecutable(),
    ['-B', path.join(root, 'scripts/verify-generated.py'), '--node', process.execPath],
    { cwd: root, env, encoding: 'utf8' },
  );
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Generated files are stale (working tree unchanged)');
  expect(await readFile(target, 'utf8')).toBe(stale);
}, 30_000);
