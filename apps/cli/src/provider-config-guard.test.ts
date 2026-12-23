import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { runProviderCommand } from './provider.js';
import { preflightProviderWrite, saveProviderLogin } from './auth-config.js';
const valid = `version = 1
default_profile="test/demo"
[providers.test]
protocol="openai-chat"
base_url="https://example.invalid/v1"
credential_ref="env:FIXTURE_KEY"
models=["demo"]
`;
const badMode =
  valid +
  `
[modes."audit@1".sandbox]
backend="gvisor"
scope="per_run_and_worker"
image="example:1"
readonly_mounts=[{host_path="./private-sentinel",container_path="/wrong"}]
`;
let home: string, env: NodeJS.ProcessEnv, file: string, keys: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'saturn-config-guard-'));
  env = { SATURN_HOME: home };
  file = path.join(home, 'config.toml');
  keys = path.join(home, 'credentials.env');
  await writeFile(keys, 'FIXTURE_KEY=private-sentinel');
});
afterEach(() => rm(home, { recursive: true, force: true }));
it('lists providers but rejects a write before model discovery when a Mode is invalid', async () => {
  await writeFile(file, badMode);
  const output = vi.fn(),
    probe = vi.fn();
  const options = { env, root: home, writeLine: output, probe };
  await runProviderCommand(['list', '--json'], options);
  expect(output).toHaveBeenCalledWith(expect.stringContaining('test/demo'));
  expect(JSON.stringify(output.mock.calls)).not.toContain('private-sentinel');
  await expect(
    runProviderCommand(
      ['add', 'test', '--base-url', 'https://example.invalid/v1', '--api-key', 'new', '--models', 'demo'],
      options,
    ),
  ).rejects.toMatchObject({
    code: 'INVALID_CONFIG',
    configProblem: {
      source: 'user',
      field: 'modes."audit@1".sandbox.readonly_mounts[0].container_path',
      hint: expect.stringContaining('/readonly/'),
    },
  });
  expect(probe).not.toHaveBeenCalled();
  expect(await readFile(file, 'utf8')).toBe(badMode);
  expect(await readFile(keys, 'utf8')).toBe('FIXTURE_KEY=private-sentinel');
});
it.each([
  valid.replace('openai-chat', 'private-sentinel'),
  valid + '\nbad = [',
  'version=1\ndefault_profile="wrong"\n[providers]',
])('keeps malformed TOML and invalid provider routing fatal and redacted %#', async (text) => {
  await writeFile(file, text);
  const failure = await runProviderCommand(['list', '--json'], { env, root: home, writeLine: vi.fn() }).catch(
    (e) => e,
  );
  expect(failure).toMatchObject({ code: 'INVALID_CONFIG', configProblem: { source: 'user' } });
  expect(JSON.stringify(failure)).not.toContain('private-sentinel');
});
it('does not overwrite a concurrent config edit or change credentials', async () => {
  await writeFile(file, valid);
  const checkSnapshot = await preflightProviderWrite(env, home);
  await writeFile(file, valid + '\n# concurrent');
  await expect(
    saveProviderLogin(
      {
        providerId: 'another',
        baseUrl: 'https://example.invalid/v1',
        protocol: 'openai-chat',
        apiKey: 'new',
        models: ['demo'],
        discovered: [],
        checkSnapshot,
      },
      env,
      home,
    ),
  ).rejects.toThrow('已变更');
  expect(await readFile(file, 'utf8')).toBe(valid + '\n# concurrent');
  expect(await readFile(keys, 'utf8')).toBe('FIXTURE_KEY=private-sentinel');
});
it('rejects deleting a provider changed while its confirmation prompt is open', async () => {
  await writeFile(file, valid);
  const updated = valid.replace('example.invalid', 'other.invalid');
  const question = vi
    .fn()
    .mockResolvedValueOnce('5')
    .mockResolvedValueOnce('1')
    .mockImplementationOnce(async () => {
      await writeFile(file, updated);
      return 'y';
    });
  await expect(
    runProviderCommand([], { env, root: home, prompt: { question, close: vi.fn() }, writeLine: vi.fn() }),
  ).rejects.toThrow('已变更');
  expect(await readFile(file, 'utf8')).toBe(updated);
  expect(await readFile(keys, 'utf8')).toBe('FIXTURE_KEY=private-sentinel');
});
