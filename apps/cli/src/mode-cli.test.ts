import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runModeCommand } from './mode-cli.js';
import { ThemeSession } from './theme-session.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdir: vi.fn(actual.mkdir) };
});

const execFileAsync = promisify(execFile);
const cli = new URL('../dist/index.js', import.meta.url);
const manifest = `
[bundle]
schema_version = 1
name = "review-bundle"
version = "1.2.3"

[modes."review@1".prompts]
instructions_file = "prompts/instructions.md"

[modes."review@1".sandbox]
backend = "host"

[modes."review@1".tools]
process_manager = true

[modes."review@1".tools.roles.worker]
denied_tools = ["start_process"]

[modes."review@1".plugins.local]
entry = "./plugin/index.mjs"

[modes."second@1"]
display_name = "Second Mode"
`;
const originalConfig = 'version = 1\n# User configuration\n';

let workdir: string;
let home: string;

beforeEach(async () => {
  workdir = await mkdtemp(path.join(os.tmpdir(), 'saturn-mode-cli-'));
  home = path.join(workdir, 'home');
  await mkdir(home);
  await writeFile(path.join(home, 'config.toml'), originalConfig);
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

async function run(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const output = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const diagnostic = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  try {
    const code = await runModeCommand(args, workdir, { ...process.env, SATURN_HOME: home });
    return { code, stdout, stderr };
  } finally {
    output.mockRestore();
    diagnostic.mockRestore();
  }
}

async function write(relative: string, text: string) {
  const filename = path.join(workdir, relative);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, text);
}

async function bundle(directory: string, modeToml = manifest) {
  await write(`${directory}/mode.toml`, modeToml);
  await write(`${directory}/prompts/instructions.md`, '# Review instructions\n');
  await write(`${directory}/plugin/index.mjs`, 'throw new Error("Static checks must never import plugins");');
  await write(
    `${directory}/skills/review/SKILL.md`,
    '---\nname: review\ndescription: Review changes\n---\nInspect the changes.\n',
  );
}

it('detects a second Cordis above SATURN_HOME without running the plugin', async () => {
  await bundle('home/modes/review');
  expect((await run('check')).code).toBe(0);
  const dir = 'node_modules/@deepseek-ai/cordis';
  await write(
    dir + '/package.json',
    JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0', exports: './index.js' }),
  );
  await write(dir + '/index.js', 'throw new Error("must not import")');
  const result = await run('check', '--json');
  expect(result.code).toBe(1);
  const diagnostic = JSON.parse(result.stdout).results[0].error;
  expect(diagnostic).toContain('PLUGIN_CORDIS_INSTANCE_MISMATCH');
  expect(diagnostic).toContain('SATURN_HOME');
  expect(diagnostic).toContain(path.join('node_modules', '@deepseek-ai', 'cordis', 'index.js'));
  expect((await run('check')).stderr).toContain('PLUGIN_CORDIS_INSTANCE_MISMATCH');
});

it('lists built-ins and installed bundles through the CLI with version, Mode refs, and Skills', async () => {
  await bundle('home/modes/installed-name');
  await mkdir(path.join(home, 'modes', 'no-manifest'));
  const { stdout } = await execFileAsync(process.execPath, [fileURLToPath(cli), 'mode', 'list', '--json'], {
    cwd: workdir,
    env: { ...process.env, SATURN_HOME: home },
    windowsHide: true,
  });
  expect(JSON.parse(stdout)).toEqual({
    ok: true,
    builtins: ['default@1'],
    bundles: [
      {
        directory: 'installed-name',
        version: '1.2.3',
        modeRefs: ['review@1', 'second@1'],
        skills: ['review'],
      },
    ],
    errors: [],
  });
  expect((await run('list')).stdout).toContain('[bundle] installed-name');
});

it('checks installed and local bundles offline and reports a non-blocking run_process warning', async () => {
  await bundle('home/modes/installed');
  await bundle('source', manifest.replace('["start_process"]', '["start_process", "run_process"]'));
  const installed = await run('check');
  expect(installed).toMatchObject({
    code: 0,
    stdout: expect.stringContaining('OK installed'),
    stderr: expect.stringMatching(/Warning: .*worker.*start_process.*run_process/),
  });
  expect(await run('check', 'source')).toMatchObject({
    code: 0,
    stdout: expect.stringContaining('OK source'),
    stderr: '',
  });
});

it.each([
  ['prompts/instructions.md', 'prompts/missing.md', 'instructions_file'],
  ['./plugin/index.mjs', './plugin/missing.mjs', 'plugins.local.entry'],
  ['schema_version = 1', 'schema_version = 2', 'bundle.schema_version'],
  ['schema_version = 1', 'min_saturn_version = "999.0.0"', 'Upgrade Saturn'],
  ['process_manager = true', 'process_manager = "yes"', 'tools.process_manager'],
])('reports from the CLI when %s becomes %s', async (from, to, error) => {
  await bundle('source', manifest.replace(from, to));
  expect(await run('check', 'source')).toMatchObject({ code: 1, stderr: expect.stringContaining(error) });
});

it('rejects an invalid Skill manifest', async () => {
  await bundle('source');
  await write('source/skills/review/SKILL.md', '---\nname: review\n---\nNo description.\n');
  expect(await run('check', 'source')).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('skills/review/SKILL.md'),
  });
});

it('discovers local Mode themes by ref, follows only by opt-in, and removes them with the bundle', async () => {
  await bundle('source', manifest + '\n[modes."review@1".tui]\ntheme = "amber"\n');
  await write('source/themes/amber.toml', 'version = 1\n[dark]\naccent = "#da9211"\n');
  expect(await run('install', 'source')).toMatchObject({ code: 0 });
  const env = { SATURN_HOME: home };
  const local = new ThemeSession(env, false, 'review@1', 'dark');
  expect(local.ids).toContain('review@1/amber');
  expect(local.current.id).toBe('saturn');
  local.command('review@1/amber', true);
  expect(local.current.palette.paint('\x1b[1;33m')).toContain('38;2;218;146;17');
  await write('home/tui.toml', 'follow_mode_theme = true\n');
  const follow = new ThemeSession(env, false, 'default@1');
  follow.follow('review@1');
  expect(follow.current.id).toBe('review@1/amber');
  follow.follow('default@1');
  expect(follow.current.id).toBe('saturn');
  follow.follow('review@1');
  await follow.command('--save', true);
  follow.follow('default@1');
  expect(follow.current.id).toBe('review@1/amber');
  follow.command('reset', true);
  follow.follow('review@1');
  expect(follow.current.id).toBe('saturn');
  expect(await run('remove', 'review-bundle')).toMatchObject({ code: 0 });
  expect(new ThemeSession(env, false).ids).toEqual(['saturn']);
});

it('reports broken bundled colors without blocking a valid Mode', async () => {
  await bundle('source', manifest + '\n[modes."review@1".tui]\ntheme = "bad"\n');
  await write('source/themes/bad.toml', 'version = 1\n[dark]\nbackground = "wrong"\n');
  const result = await run('check', 'source');
  expect(result.code).toBe(0);
  expect(result.stderr).toContain('review@1.tui.theme');
  expect(result.stderr).toContain('dark.background');
});

it('checks, installs, replaces, and recognizes an in-place installation', async () => {
  await bundle('source');
  for (const excluded of ['.git', 'node_modules', '.saturn', '.tmp']) {
    await write(`source/${excluded}/ignored`, 'omit');
  }
  const installed = await run('install', 'source');
  expect(installed).toMatchObject({
    code: 0,
    stdout: expect.stringMatching(/review@1.*plugins: local=\.\/plugin\/index\.mjs.*sandbox\.backend: host/),
  });
  const target = path.join(home, 'modes', 'review-bundle');
  expect((await readdir(target)).sort()).toEqual(['mode.toml', 'plugin', 'prompts', 'skills']);
  await write('source/prompts/instructions.md', '# Updated instructions\n');
  expect(await run('install', 'source')).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('--force'),
  });
  expect(await run('install', 'source', '--force')).toMatchObject({ code: 0 });
  expect(await run('install', target, '--force')).toMatchObject({
    code: 0,
    stdout: expect.stringContaining('Checked existing Mode bundle'),
  });
  expect(await readFile(path.join(target, 'prompts', 'instructions.md'), 'utf8')).toBe(
    '# Updated instructions\n',
  );
  expect(await run('install', 'source', '--name', 'Local-copy')).toMatchObject({ code: 0 });
  expect(await readdir(path.join(home, 'modes'))).toEqual(
    expect.arrayContaining(['Local-copy', 'review-bundle']),
  );
  expect(await readFile(path.join(home, 'config.toml'), 'utf8')).toBe(originalConfig);
});

it('rejects a bad install before changing modes and preserves an existing bundle on failed force', async () => {
  await bundle('bad', manifest.replace('prompts/instructions.md', '../outside.md'));
  expect(await run('install', 'bad')).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('instructions_file'),
  });
  expect(await readdir(home)).toEqual(['config.toml']);
  await bundle('home/modes/review-bundle');
  expect(await run('install', 'bad', '--force')).toMatchObject({ code: 1 });
  expect(await readFile(path.join(home, 'modes', 'review-bundle', 'mode.toml'), 'utf8')).toBe(manifest);
});

it('preserves a recent legacy writer and recovers an expired empty lock', async () => {
  await bundle('source');
  const lock = path.join(home, 'modes', '.mode-write-review-bundle');
  await mkdir(lock, { recursive: true });
  expect(await run('install', 'source')).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('Another update is in progress'),
  });
  expect(await readdir(lock)).toEqual([]);
  const old = new Date(Date.now() - 30 * 60_000);
  await utimes(lock, old, old);
  expect(await run('install', 'source')).toMatchObject({ code: 0 });
  await expect(readdir(lock)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('releases a Mode transaction when marker creation fails', async () => {
  await bundle('source');
  const { mkdir: mkdirActual } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const transaction = path.join(home, 'modes', '.mode-write-review-bundle');
  const failMarker = (directory: Parameters<typeof mkdir>[0], options?: Parameters<typeof mkdir>[1]) => {
    if (typeof directory === 'string' && path.basename(directory) === '.saturn-mode-target-review-bundle')
      return Promise.reject(Object.assign(new Error('Cannot create marker'), { code: 'EACCES' }));
    return mkdirActual(directory, options);
  };
  vi.mocked(mkdir).mockImplementation(failMarker);
  try {
    expect(await run('install', 'source')).toMatchObject({ code: 1 });
    await expect(readdir(transaction)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.mocked(mkdir).mockImplementation(mkdirActual);
  }
  expect(await run('install', 'source')).toMatchObject({ code: 0 });
});

it('keeps a live transaction fenced and restores the old bundle after the writer dies mid-replacement', async () => {
  await bundle('source');
  await bundle('home/modes/Custom');
  await write('home/modes/Custom/prompts/instructions.md', '# Previous installation\n');
  const target = path.join(home, 'modes', 'Custom');
  const transaction = path.join(home, 'modes', '.mode-write-custom');
  const backup = path.join(transaction, 'previous');
  const lockRoot = path.join(home, '.mode-locks');
  await mkdir(lockRoot);
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { DatabaseSync } from 'node:sqlite';
    import { mkdirSync, renameSync } from 'node:fs';
    const lock = new DatabaseSync(${JSON.stringify(path.join(lockRoot, 'custom.sqlite'))});
    lock.exec('BEGIN IMMEDIATE');
    mkdirSync(${JSON.stringify(path.join(transaction, '.saturn-mode-target-Custom'))}, { recursive: true });
    renameSync(${JSON.stringify(target)}, ${JSON.stringify(backup)});
    console.log('ready');
    setInterval(() => {}, 1_000);
  `,
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const exited = once(child, 'exit');
  try {
    await Promise.race([
      once(child.stdout!, 'data'),
      exited.then(([code]) => {
        throw new Error(`Fixture writer exited early (${code}).`);
      }),
    ]);
    expect(await run('install', 'source', '--name', 'Custom', '--force')).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Another update is in progress'),
    });
    await expect(readFile(path.join(backup, 'prompts', 'instructions.md'), 'utf8')).resolves.toBe(
      '# Previous installation\n',
    );
    await expect(readdir(target)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  expect(await run('install', 'source', '--name', 'Custom')).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('--force'),
  });
  await expect(readFile(path.join(target, 'prompts', 'instructions.md'), 'utf8')).resolves.toBe(
    '# Previous installation\n',
  );
  await expect(readdir(transaction)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await run('install', 'source', '--name', 'Custom', '--force')).toMatchObject({ code: 0 });
}, 12_000);

// Eight Git setup processes and four real clones can exceed 5s on a busy Windows runner.
it('installs a shallow Git checkout from the default branch, a branch, or a tag', async () => {
  await bundle('source');
  const source = path.join(workdir, 'source');
  const bare = path.join(workdir, 'mode-repo.git');
  const git = (...args: string[]) =>
    execFileAsync(
      'git',
      [
        '-c',
        'user.name=Saturn Test',
        '-c',
        'user.email=saturn@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: source, windowsHide: true },
    );
  await git('init', '--initial-branch=main');
  await git('add', '.');
  await git('commit', '-m', 'Named bundle');
  await git('tag', 'v1');
  await git('branch', 'stable');
  await write('source/mode.toml', manifest.replace('name = "review-bundle"\n', ''));
  await write('source/prompts/instructions.md', '# Default branch\n');
  await git('add', '.');
  await git('commit', '-m', 'Nameless bundle');
  await git('clone', '--bare', '.', bare);

  const url = pathToFileURL(bare).href;
  expect(await run('install', url)).toMatchObject({ code: 0 });
  const instructions = await readFile(path.join(home, 'modes/mode-repo/prompts/instructions.md'), 'utf8');
  expect(instructions.replaceAll('\r\n', '\n')).toBe('# Default branch\n');
  expect(await run('install', url, '--ref', 'v1')).toMatchObject({ code: 0 });
  expect(await run('install', url, '--ref', 'stable', '--name', 'branch-bundle')).toMatchObject({ code: 0 });
  expect(await run('install', url, '--ref', 'missing', '--name', 'review-bundle', '--force')).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('Could not clone the Mode repository'),
  });
  expect((await readdir(path.join(home, 'modes'))).sort()).toEqual([
    'branch-bundle',
    'mode-repo',
    'review-bundle',
  ]);
  for (const name of ['branch-bundle', 'review-bundle']) {
    const target = path.join(home, 'modes', name);
    const installed = await readFile(path.join(target, 'mode.toml'), 'utf8');
    expect(installed.replaceAll('\r\n', '\n')).toBe(manifest);
    expect((await readdir(target)).sort()).toEqual(['mode.toml', 'plugin', 'prompts', 'skills']);
  }
  expect(await readFile(path.join(home, 'config.toml'), 'utf8')).toBe(originalConfig);
}, 30_000);

it('removes a bundle safely and rejects traversal and linked destinations', async () => {
  await bundle('home/modes/installed');
  await bundle('outside');
  await symlink(path.join(workdir, 'outside'), path.join(home, 'modes', 'linked'), 'junction');
  expect(await run('remove', '../outside')).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('Invalid Mode directory name'),
  });
  expect(await run('remove', 'linked')).toMatchObject({ code: 1, stderr: expect.stringContaining('linked') });
  expect(await run('install', 'outside', '--name', 'linked', '--force')).toMatchObject({ code: 1 });
  expect(await run('remove', 'installed')).toMatchObject({
    code: 0,
    stdout: expect.stringContaining('Removed Mode bundle'),
  });
  expect(await readdir(path.join(home, 'modes'))).toEqual(['linked']);
  expect(await readFile(path.join(workdir, 'outside', 'mode.toml'), 'utf8')).toBe(manifest);
  expect(await readFile(path.join(home, 'config.toml'), 'utf8')).toBe(originalConfig);
});

it.each(['source', 'cli'])('keeps the %s scaffold aligned with the notes quickstart', async (kind) => {
  const [plugin, tool, reply] =
    kind === 'cli'
      ? ['notes_helper', 'notes_helper_status', 'notes ready.']
      : ['notes', 'notes_status', 'notes Mode is ready.'];
  if (kind === 'cli') expect((await run('create', 'notes')).code).toBe(0);
  else
    await execFileAsync(
      process.execPath,
      [
        fileURLToPath(new URL('../../../scripts/create-mode.mjs', import.meta.url)),
        'notes',
        '--output',
        'notes',
      ],
      { cwd: workdir, windowsHide: true },
    );
  const dir = path.join(workdir, 'notes');
  expect((await run('check', 'notes')).code).toBe(0);
  const entry = await readFile(path.join(dir, 'plugin/index.mjs'), 'utf8');
  const descriptor = (await import(/* @vite-ignore */ 'data:text/javascript,' + encodeURIComponent(entry)))
    .default;
  expect(descriptor.id).toBe(plugin);
  const registerTool = vi.fn();
  await descriptor.setup({ registerTool });
  expect(registerTool.mock.calls[0]![0].name).toBe(tool);
  const handler = registerTool.mock.calls[0]![1];
  expect(await handler.invoke()).toMatchObject({ outcome: { content: [{ text: reply }] } });
});

it('creates, checks, shows, and removes Mode bundles via create/show/rm and --json flags', async () => {
  const created = await run('create', 'code-audit', '--json');
  expect(created.code).toBe(0);
  const createdJson = JSON.parse(created.stdout) as { ok: boolean; name: string; modeRef: string };
  expect(createdJson).toMatchObject({ ok: true, name: 'code-audit', modeRef: 'code-audit@1' });

  const checked = await run('check', 'code-audit', '--json');
  expect(checked.code).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({
    ok: true,
    results: [expect.objectContaining({ ok: true })],
  });

  await write('code-audit/node_modules/pkg/index.js', 'module.exports = {};');
  const installed = await run('install', 'code-audit');
  expect(installed).toMatchObject({
    code: 0,
    stderr: expect.stringContaining('node_modules was excluded'),
  });

  const shownBuiltin = await run('show', 'default', '--json');
  expect(shownBuiltin.code).toBe(0);
  expect(JSON.parse(shownBuiltin.stdout)).toMatchObject({ ok: true, kind: 'builtin', ref: 'default@1' });

  const shownBundle = await run('show', 'code-audit@1', '--json');
  expect(shownBundle.code).toBe(0);
  expect(JSON.parse(shownBundle.stdout)).toMatchObject({
    ok: true,
    kind: 'bundle',
    directory: 'code-audit',
    modeRefs: ['code-audit@1'],
    skills: ['code-audit-guide'],
  });

  const removed = await run('rm', 'code-audit', '--json');
  expect(removed.code).toBe(0);
  expect(JSON.parse(removed.stdout)).toEqual({ ok: true, removed: 'code-audit' });
});

it('detects incompatible SDK ranges, strict_proxy+host warnings, and invalid github: refs statically', async () => {
  await bundle(
    'strict-host',
    manifest.replace(
      '[modes."review@1".sandbox]\nbackend = "host"',
      '[modes."review@1".sandbox]\nbackend = "host"\nnetwork = "strict_proxy"',
    ),
  );
  const strictWarn = await run('check', 'strict-host');
  expect(strictWarn).toMatchObject({
    code: 0,
    stderr: expect.stringContaining('strict_proxy'),
  });

  await bundle('bad-sdk');
  await write(
    'bad-sdk/package.json',
    JSON.stringify({ name: 'bad-sdk', dependencies: { '@saturn-universe/plugin-sdk': '^99.0.0' } }),
  );
  expect(await run('check', 'bad-sdk')).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('plugin-sdk'),
  });

  await expect(run('install', 'github:-evil/repo')).rejects.toMatchObject({ code: 'USAGE' });
});

it('ignores broken ancestor package.json outside a Mode bundle without a package manifest', async () => {
  await bundle('source', manifest.replace('["start_process"]', '["start_process", "run_process"]'));
  await write('package.json', '{broken');
  expect(await run('check', 'source')).toMatchObject({
    code: 0,
    stdout: expect.stringContaining('OK source'),
    stderr: '',
  });
});
