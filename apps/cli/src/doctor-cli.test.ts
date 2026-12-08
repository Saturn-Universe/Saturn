import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runDoctorCommand } from './doctor-cli.js';

const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(() => {}, { [promisify.custom]: exec }) };
});

const config = `version = 1
default_profile = "example/model"

[providers.example]
base_url = "https://example.invalid/v1"
protocol = "openai-responses"
credential_ref = "env:EXAMPLE_API_KEY"
models = ["model"]
`;
const secret = 'doctor-test-secret';
let workdir: string;
let home: string;

beforeEach(async () => {
  workdir = await mkdtemp(path.join(os.tmpdir(), 'saturn-doctor-'));
  home = path.join(workdir, 'home');
  exec.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

async function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  let stdout = '';
  const output = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  try {
    const code = await runDoctorCommand(args, workdir, { ...env, SATURN_HOME: home });
    return { code, stdout };
  } finally {
    output.mockRestore();
  }
}

async function write(relative: string, contents: string) {
  const filename = path.join(home, relative);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, contents);
}

it('reports five healthy checks and resolves an environment credential without printing it', async () => {
  await write('config.toml', config);
  await write('modes/healthy/mode.toml', '[modes."review@1"]\ndisplay_name = "Review"\n');
  const { code, stdout } = await run([], { EXAMPLE_API_KEY: secret });
  expect(code).toBe(0);
  expect(stdout.match(/^\[OK\]/gm)).toHaveLength(5);
  expect(stdout).toContain(
    'Default profile example/model, model model. Credential available from environment.',
  );
  expect(stdout).toContain('1 installed, 1 healthy, 0 with warnings, 0 invalid.');
  expect(stdout).not.toContain(secret);
  expect(exec).toHaveBeenNthCalledWith(
    1,
    'docker',
    ['--version'],
    expect.objectContaining({ timeout: 2_000 }),
  );
  expect(exec).toHaveBeenNthCalledWith(2, 'docker', ['info'], expect.objectContaining({ timeout: 5_000 }));
  expect(await readdir(workdir)).toEqual(['home']);
});

it('warns about missing configuration and Docker without creating state', async () => {
  exec.mockRejectedValueOnce(new Error('Docker not installed'));
  const { code, stdout } = await run([]);
  expect(code).toBe(0);
  expect(stdout).toContain('[WARNING] Docker');
  expect(stdout).toContain(
    `[WARNING] User config and default Provider · ${path.join(home, 'config.toml')} is missing.`,
  );
  expect(exec).toHaveBeenCalledTimes(1);
  expect(await readdir(workdir)).toEqual([]);
});

it('uses the credential store and redacts matching profile and model text', async () => {
  await write(
    'config.toml',
    config.replaceAll('"model"', `"${secret}"`).replace('example/model', `example/${secret}`),
  );
  await write('credentials.toml', `version = 1\n[credentials]\nEXAMPLE_API_KEY = "${secret}"\n`);
  exec
    .mockResolvedValueOnce({ stdout: '', stderr: '' })
    .mockRejectedValueOnce(new Error('Daemon unreachable'));
  const { code, stdout } = await run(['--json']);
  expect(code).toBe(0);
  expect(stdout).not.toContain(secret);
  expect(JSON.parse(stdout)).toMatchObject({
    ok: true,
    checks: expect.arrayContaining([
      expect.objectContaining({
        id: 'docker',
        status: 'warning',
        details: { cliAvailable: true, daemonAvailable: false },
      }),
      expect.objectContaining({
        id: 'config',
        status: 'ok',
        details: {
          config: 'parsed',
          path: path.join(home, 'config.toml'),
          profile: '[redacted]',
          model: '[redacted]',
          credentialConfigured: true,
          credentialSource: 'file',
        },
      }),
    ]),
  });
});

it('returns exit 1 and machine-readable results through the built CLI when checks fail', async () => {
  await write('config.toml', `default_profile = "${secret}\n`);
  await write('modes/broken/mode.toml', 'invalid [');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'doctor', '--json'], {
    cwd: workdir,
    env: { ...env, SATURN_HOME: home, PATH: workdir },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8_000,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('');
  expect(result.stdout).not.toContain(secret);
  const report = JSON.parse(result.stdout);
  expect(report.ok).toBe(false);
  expect(report.checks.map(({ id }: { id: string }) => id)).toEqual([
    'node',
    'sqlite',
    'docker',
    'config',
    'modes',
  ]);
  expect(report.checks[3]).toMatchObject({ status: 'error', details: { config: 'invalid' } });
  expect(report.checks[4]).toMatchObject({
    status: 'error',
    details: { total: 1, healthy: 0, warnings: 0, errors: 1 },
  });
  expect(await readdir(workdir)).toEqual(['home']);
});

it('checks the workspace Provider and identifies its missing credential by variable name', async () => {
  const folder = path.join(workdir, '.saturn');
  await mkdir(folder);
  await writeFile(path.join(folder, 'config.toml'), config);
  const { code, stdout } = await run(['--json']);
  expect(code).toBe(0);
  expect(JSON.parse(stdout).checks).toContainEqual(
    expect.objectContaining({
      id: 'config',
      status: 'warning',
      message: expect.stringContaining('EXAMPLE_API_KEY'),
      details: expect.objectContaining({
        path: path.join(folder, 'config.toml'),
        credentialConfigured: false,
      }),
    }),
  );
});
