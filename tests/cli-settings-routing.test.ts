import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';

const exec = promisify(execFile);

async function fixture() {
  const root = await mkdtemp(path.resolve('.tmp/cli-settings-routing-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  await mkdir(home);
  await mkdir(path.join(workspace, '.saturn'), { recursive: true });
  const config = path.join(workspace, '.saturn', 'config.toml');
  await writeFile(config, 'version = 1\n[providers]\n');
  const env = fixtureProcessEnvironment({ ...process.env, SATURN_HOME: home, CI: 'true' });
  const cli = path.resolve('apps/cli/dist/index.js');
  return {
    workspace: await realpath(workspace),
    config,
    async run(...args: string[]) {
      try {
        const result = await exec(process.execPath, [cli, ...args], { env, cwd: root, timeout: 15000 });
        return { ...result, code: 0 };
      } catch (error) {
        const failure = error as { code?: number | string; stdout?: string; stderr?: string };
        if (typeof failure.code !== 'number' || failure.stdout === undefined || failure.stderr === undefined)
          throw error;
        return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
      }
    },
  };
}

it('resolves the same workspace before or after a CLI command and handles an existing positional workspace', async () => {
  const { workspace, run } = await fixture();
  const commands = [
    ['-C', workspace, 'config', 'check', '--json'],
    ['config', 'check', '-C', workspace, '--json'],
    ['workspace', 'config', 'check', '--json'],
  ];
  for (const args of commands) {
    const result = await run(...args);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      result: { workdir: workspace, availableModes: [expect.objectContaining({ ref: 'default@1' })] },
    });
  }
  const execResult = await run('exec', '--text=-C', '-C', workspace, '--json');
  expect(execResult.code).toBe(2);
  expect(JSON.parse(execResult.stdout)).toMatchObject({
    error: { code: 'USAGE', detail: expect.stringContaining('--permission-mode') },
  });
  const mcp = await run(
    'mcp',
    'add',
    '--scope=project',
    '--json',
    'fixture',
    '-C',
    workspace,
    '--',
    'echo',
    '-C',
    'literal',
  );
  expect(mcp.code, mcp.stdout + mcp.stderr).toBe(0);
  expect(JSON.parse(await readFile(path.join(workspace, '.mcp.json'), 'utf8'))).toMatchObject({
    mcpServers: { fixture: { command: 'echo', args: ['-C', 'literal'] } },
  });
}, 15_000);

it('resolves trailing help before dispatch without interpreting values or arguments following -- as help', async () => {
  const { run } = await fixture();
  const direct = await run('exec', '--help');
  expect(direct.code).toBe(0);
  expect(await run('exec', '--permission-mode', 'strict', '--help')).toEqual(direct);
  const json = await run('exec', '--permission-mode', 'strict', '--json', '-h');
  expect(json.code).toBe(0);
  const help = JSON.parse(json.stdout).result.help;
  expect(help).toContain('saturn exec');
  expect(await run('provider', 'add', '--name', 'fixture', '--no-probe', '--help')).toEqual(
    await run('provider', 'add', '--help'),
  );
  for (const args of [
    ['exec', '--text=--help'],
    ['exec', '--text', '--help'],
    ['exec', '--text', 'task', 'help'],
    ['exec', '--permission-mode', 'strict', '--', '--help'],
  ]) {
    const result = await run('--json', ...args);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'USAGE' } });
  }
}, 20000);

it('treats JSON flags after the delimiter as literal arguments', async () => {
  const { workspace, run } = await fixture();
  const checked = await run('-C', workspace, '--json', 'config', 'check');
  expect(checked.code, checked.stdout + checked.stderr).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({ ok: true, result: { workdir: workspace } });
  const typo = await run('-C', workspace, 'provder', '--', '--json');
  expect(typo).toMatchObject({ code: 2, stdout: '', stderr: expect.stringContaining('provider') });

  const added = await run(
    '-C',
    workspace,
    '--json',
    'mcp',
    'add',
    '--scope=project',
    'fixture',
    '--',
    'echo',
    '--json',
  );
  expect(added.code, added.stdout + added.stderr).toBe(0);
  expect(JSON.parse(added.stdout)).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(path.join(workspace, '.mcp.json'), 'utf8'))).toMatchObject({
    mcpServers: { fixture: { command: 'echo', args: ['--json'] } },
  });
});

it('suggests commands and exposes actionable local errors without echoing argument values', async () => {
  const { workspace, config, run } = await fixture();
  const typo = await run('provder', '--json');
  expect(typo.code).toBe(2);
  expect(JSON.parse(typo.stdout)).toMatchObject({
    error: { code: 'USAGE', detail: expect.stringContaining('provider') },
  });
  await writeFile(config, 'version = 1\n[providers\nconfig-secret-fixture');
  const invalid = await run('config', 'check', '-C', workspace, '--json');
  expect(invalid.code).toBe(1);
  expect(JSON.parse(invalid.stdout)).toMatchObject({
    error: { code: 'INVALID_CONFIG', detail: expect.stringContaining('config.toml') },
  });
  expect(invalid.stdout + invalid.stderr).not.toContain('config-secret-fixture');

  const invalidEnv = await run(
    'mcp',
    'add',
    '--json',
    '--env',
    'env-secret-fixture',
    'fixture',
    '--',
    'echo',
  );
  expect(invalidEnv.code).toBe(2);
  expect(JSON.parse(invalidEnv.stdout)).toMatchObject({
    error: { code: 'USAGE', detail: expect.stringContaining('KEY=VALUE') },
  });
  expect(invalidEnv.stdout + invalidEnv.stderr).not.toContain('env-secret-fixture');

  const missing = await run('skill', 'add', 'missing-skill', '-C', workspace, '--json');
  expect(missing.code).toBe(1);
  expect(JSON.parse(missing.stdout)).toMatchObject({
    error: { code: 'NOT_FOUND', detail: expect.stringContaining('missing-skill') },
  });
});
