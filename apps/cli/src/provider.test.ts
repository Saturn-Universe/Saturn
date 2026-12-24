import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { parse } from 'smol-toml';
import * as clack from '@clack/prompts';
import { resolveCredentialMap } from '@saturn-universe/protocol';
import { parseProviderToml } from '@saturn-universe/runtime-host';
import { saturnUserAgent } from './version.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectProviderPresets, runProviderCommand, testModel, testModelVision } from './provider.js';
import { probeProviderEndpoint } from './provider-discovery.js';
import { syncUserConfigDefaults } from './user-config.js';
import { listenLoopbackFixture } from '../test-fixtures/loopback-port.js';

vi.mock('@clack/prompts', { spy: true });

let home: string;
let root: string;
let env: NodeJS.ProcessEnv;
let configPath: string;
let credentialPath: string;
const secret = 'sk-fixture-credential-keep-private';

const legacy = `version = 1
default_profile = "old"
[profiles.old]
provider_id = "legacy"
revision = "1"
codec_version = 1
base_url = "https://legacy.example/v1"
model_id = "old-model"
credential_ref = "env:LEGACY_KEY"
[run_defaults]
max_total_tokens = 123
[modes."review@1"]
instructions = "Review the output"
[modes."review@1".plugins."example.reader"]
entry = "./reader.mjs"
[modes."review@1".plugins."example.reader".config]
details = { labels = ["one", "two"], active = true }
`;

beforeEach(async () => {
  // Keep automatic catalog lookup hermetic, including manual IDs and wizard fallback.
  const request = globalThis.fetch;
  vi.stubGlobal('fetch', ((url, init) =>
    String(url).startsWith('https://models.dev/')
      ? Promise.resolve(Response.json({}))
      : request(url, init)) as typeof fetch);
  home = await mkdtemp(path.join(os.tmpdir(), 'saturn-auth-'));
  root = path.join(home, 'workspace');
  await mkdir(root);
  env = { SATURN_HOME: home };
  configPath = path.join(home, 'config.toml');
  credentialPath = path.join(home, 'credentials.env');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

it.each([
  ['zhipu-coding', 'https://open.bigmodel.cn/api/coding/paas/v4', 512000],
  ['zhipu', 'https://open.bigmodel.cn/api/paas/v4', 1000000],
  ['zai-coding', 'https://api.z.ai/api/coding/paas/v4', 512000],
  ['zai', 'https://api.z.ai/api/paas/v4', 1000000],
] as const)('adds %s offline without any network calls', async (id, url, context) => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  await run('add', id, '--offline', '--api-key', secret);
  expect(request).not.toHaveBeenCalled();
  const config = await readFile(configPath, 'utf8');
  expect(config).not.toContain(secret);
  expect(parse(config)).toMatchObject({
    default_profile: id + '/glm-5.4',
    providers: {
      [id]: {
        base_url: url,
        protocol: 'openai-chat',
        model_overrides: {
          'glm-5.4': {
            context_window: context,
            max_output_tokens: 131072,
            images: true,
            reasoning_efforts: ['low', 'high', 'max'],
            default_reasoning_effort: 'max',
            tie_break: 'higher',
            metadata_sources: { images: 'builtin' },
          },
        },
      },
    },
  });
  expect(parseProviderToml(config).profiles[0]?.capabilities?.responses.reasoningTieBreak).toBe('higher');
  request.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OK' } }] }));
  await run('test', id + '/glm-5.4');
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[0]).toBe(url + '/chat/completions');
  expect(new Headers(request.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer ' + secret);
  expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
    model: 'glm-5.4',
    max_tokens: 4096,
  });
});

function run(...args: string[]) {
  const lines: string[] = [];
  return runProviderCommand(args, { env, root, writeLine: (line) => lines.push(line) }).then(() =>
    lines.join('\n'),
  );
}

it('uses exact cached metadata offline, surfaces missing keys, and respects overrides on the next test', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    Response.json({
      vendor: {
        models: {
          'custom-thinking': {
            limit: { context: 1048576, output: 131072 },
            reasoning: true,
            reasoning_efforts: ['low', 'high', 'max'],
            modalities: { input: ['text', 'image'] },
          },
        },
      },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  try {
    const add = (name: string, ...flags: string[]) =>
      run(
        'add',
        name,
        '--base-url',
        'https://relay.example/v1',
        '--api-key',
        secret,
        '--protocol',
        'anthropic',
        '--model',
        'custom-thinking',
        ...flags,
      );
    const warning = await add('first', '--no-probe');
    expect(warning).toContain('[providers.first.model_overrides."custom-thinking"]');
    expect(warning).toContain('context_window');
    expect(fetch).not.toHaveBeenCalled();
    await add('second', '--no-probe', '--online');
    await add('third', '--offline');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://models.dev/api.json']);
    expect(JSON.stringify(fetch.mock.calls)).not.toContain(secret);
    const entries = JSON.parse(await run('list', '--json')).result;
    expect(entries).toContainEqual(
      expect.objectContaining({
        id: 'third',
        contextWindow: 1048576,
        maxOutputTokens: 131072,
        reasoningModel: true,
        reasoningEfforts: ['low', 'high', 'max'],
        images: true,
        metadataSources: expect.objectContaining({
          contextWindow: 'models.dev',
          reasoningModel: 'models.dev',
        }),
      }),
    );
    await writeFile(
      configPath,
      (await readFile(configPath, 'utf8')) +
        '\n[providers.first.model_overrides."custom-thinking"]\nreasoning_model = true\nmax_output_tokens = 2048\n',
    );
    await add('first', '--no-probe');
    fetch.mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: 'OK' }] }));
    await run('test', 'first/custom-thinking');
    expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).max_tokens).toBe(2048);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('limits reasoning-only retries to one and requires visible text', async () => {
  const hidden = { content: [{ type: 'thinking', thinking: 'private' }], stop_reason: 'max_tokens' };
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(hidden));
  vi.stubGlobal('fetch', fetch);
  try {
    const test = () => testModel('https://fixture.invalid', secret, 'unknown', 'anthropic');
    await expect(test()).rejects.toThrow('推理耗尽了 max_tokens');
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).max_tokens)).toEqual([
      128, 4096,
    ]);
    fetch.mockResolvedValueOnce(Response.json({ ...hidden, stop_reason: 'end_turn' }));
    await expect(test()).rejects.toThrow('有效的对话响应');
    expect(fetch).toHaveBeenCalledTimes(3);
    fetch
      .mockResolvedValueOnce(
        Response.json({ choices: [{ finish_reason: 'length', message: { reasoning_content: 'private' } }] }),
      )
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OK' } }] }));
    await testModel('https://fixture.invalid', secret, 'unknown', 'openai-chat', undefined, {
      reasoningModel: true,
    });
    expect(fetch.mock.calls.slice(-2).map(([, init]) => JSON.parse(String(init?.body)).max_tokens)).toEqual([
      4096, 8192,
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('uses the first configured pool member without exposing credentials and protects references', async () => {
  await writeFile(
    configPath,
    `version = 1
default_profile = "primary/demo"
[providers.primary]
base_url = "https://primary.example/v1"
credential_refs = ["env:EMPTY_KEY","env:WORKING_KEY"]
models = ["demo"]
[providers.backup]
base_url = "https://backup.example/v1"
credential_ref = "env:BACKUP_KEY"
models = ["demo"]
[model_pools.shared]
members = [{profile = "primary/demo"}, {profile = "backup/demo"}]
`,
  );
  env.WORKING_KEY = secret;
  const output = await run('list', '--json');
  expect(output).not.toMatch(/EMPTY_KEY|WORKING_KEY|BACKUP_KEY/);
  expect(output).not.toContain(secret);
  const rows = JSON.parse(output).result;
  expect(rows).toContainEqual(
    expect.objectContaining({ profile: 'primary/demo', configured: true, pool: { total: 2, configured: 1 } }),
  );
  expect(rows).toContainEqual(
    expect.objectContaining({
      profile: 'pool/shared',
      configured: true,
      removable: false,
      pool: { total: 3, configured: 1 },
    }),
  );
  await run('use', 'pool/shared');
  const testModel = vi.fn();
  await runProviderCommand(['test', 'pool/shared'], { env, root, testModel, writeLine: vi.fn() });
  expect(testModel.mock.calls[0]?.slice(0, 3)).toEqual(['https://primary.example/v1', secret, 'demo']);
  await run('rename', 'primary', 'updated');
  const saved = await readFile(configPath, 'utf8');
  expect(parse(saved)).toMatchObject({
    default_profile: 'pool/shared',
    model_pools: { shared: { members: [{ profile: 'updated/demo' }, { profile: 'backup/demo' }] } },
  });
  await expect(run('remove', 'updated')).rejects.toThrow('模型池');
  expect(await readFile(configPath, 'utf8')).toBe(saved);
  delete env.WORKING_KEY;
  await expect(run('use', 'pool/shared')).rejects.toThrow('可用的模型');
});

function loginArgs(id: string, key = secret): string[] {
  return [
    'add',
    '--provider',
    id,
    '--base-url',
    'https://relay.example/v1',
    '--api-key',
    key,
    '--models',
    'gpt-5.4,custom/model',
    '--no-probe',
  ];
}

describe('saturn provider', () => {
  it('logs in without a TTY and preserves unrelated TOML and dotenv entries', async () => {
    await writeFile(configPath, legacy);
    await writeFile(
      credentialPath,
      '# existing entry\r\nexport RETAINED_KEY="another-secret"\r\nSATURN_PROVIDER_OPENAI_API_KEY=stale-secret\r\n',
    );
    const probe = vi.fn<typeof probeProviderEndpoint>().mockResolvedValue({
      protocol: 'openai-responses',
      confidence: 'detected',
      models: [
        { id: 'gpt-5.4', contextWindow: 272000 },
        { id: 'custom/model', maxOutputTokens: 8000 },
      ],
    });
    const writeLine = vi.fn();
    await runProviderCommand(
      [
        'add',
        'openai',
        '--api-key',
        secret,
        '--models',
        'gpt-5.4,custom/model',
        '--default',
        'openai/gpt-5.4',
      ],
      { env, root, probe, testModel: vi.fn(), prices: async (_, models) => models, writeLine },
    );
    expect(probe).not.toHaveBeenCalled();
    expect(JSON.stringify(writeLine.mock.calls)).not.toContain(secret);
    const text = await readFile(configPath, 'utf8');
    expect(text).not.toContain(secret);
    expect(parse(text)).toEqual({
      ...parse(legacy),
      default_profile: 'openai/gpt-5.4',
      providers: {
        openai: {
          base_url: 'https://api.openai.com/v1',
          protocol: 'openai-responses',
          credential_ref: 'env:SATURN_PROVIDER_OPENAI_API_KEY',
          models: ['gpt-5.4', 'custom/model'],
        },
      },
    });
    expect(await readFile(credentialPath, 'utf8')).toBe(
      `# existing entry\r\nexport RETAINED_KEY="another-secret"\r\nSATURN_PROVIDER_OPENAI_API_KEY=${secret}\r\n`,
    );
    expect(await readdir(home)).toEqual([
      '.config-write.lock',
      'config.toml',
      'credentials.env',
      'workspace',
    ]);
    expect((await stat(path.join(home, '.config-write.lock'))).size).toBe(0);
    if (process.platform !== 'win32') expect((await stat(credentialPath)).mode & 0o777).toBe(0o600);
    const credentials = await resolveCredentialMap(root, env);
    expect(credentials.values.get('SATURN_PROVIDER_OPENAI_API_KEY')).toBe(secret);
    expect(credentials.secrets).toContain(secret);
  });

  it('lists layered and legacy configurations and reports credentials without revealing them', async () => {
    await writeFile(configPath, legacy);
    await writeFile(
      path.join(home, 'credentials.toml'),
      'version = 1\n[credentials]\nLEGACY_KEY = "legacy-secret"\n',
    );
    await run(...loginArgs('relay'), '--default', 'gpt-5.4');
    const output = await run('list');
    expect(output).toContain('old · 已配置');
    expect(output).toContain('部分模型参数未知');
    expect(JSON.parse(await run('list', '--json')).result).toContainEqual(
      expect.objectContaining({
        profile: 'old',
        contextWindow: 128000,
        maxOutputTokens: 16384,
        reasoningModel: false,
        reasoningEfforts: [],
        images: false,
        metadataSources: expect.objectContaining({ contextWindow: 'default' }),
      }),
    );
    expect(output).toContain('relay/gpt-5.4 · 当前默认 · 已配置');
    expect(output).not.toContain(secret);
    expect(output).not.toContain('legacy-secret');
    await run('remove', 'relay', '--keep-config');
    expect(await run('list')).toContain('relay/gpt-5.4 · 当前默认 · 缺少密钥');
  });

  it('adds a named preset and renames the provider without changing its credential file', async () => {
    await run('add', 'openai', '--name', 'primary', '--api-key', secret, '--models', 'demo', '--no-probe');
    const before = await readFile(credentialPath, 'utf8');
    await writeFile(
      configPath,
      (await readFile(configPath, 'utf8')) + '\n[task_profiles]\nplan = "primary/demo"\n',
    );
    await run('rename', 'primary', 'renamed');
    expect(await readFile(credentialPath, 'utf8')).toBe(before);
    const config = parse(await readFile(configPath, 'utf8'));
    expect(config).toMatchObject({
      default_profile: 'renamed/demo',
      task_profiles: { plan: 'renamed/demo' },
      providers: {
        renamed: {
          base_url: 'https://api.openai.com/v1',
          credential_ref: 'env:SATURN_PROVIDER_PRIMARY_API_KEY',
        },
      },
    });
    expect(config.providers).not.toHaveProperty('primary');
  });

  it('keeps config byte-for-byte with --keep-config and repairs references on removal', async () => {
    await writeFile(configPath, legacy);
    await run(...loginArgs('relay'), '--default', 'custom/model');
    const config =
      (await readFile(configPath, 'utf8')) +
      '\n[task_profiles]\nplan = "relay/custom/model"\nreview = "old"\n';
    await writeFile(configPath, config);
    const credential = await readFile(credentialPath, 'utf8');
    await writeFile(credentialPath, `  export   ${credential}`);
    await run('remove', 'relay', '--keep-config');
    expect(await readFile(configPath, 'utf8')).toBe(config);
    expect(await readFile(credentialPath, 'utf8')).toBe('');
    await run('remove', 'relay');
    expect(parse(await readFile(configPath, 'utf8'))).toEqual({
      ...parse(legacy),
      providers: {},
      task_profiles: { review: 'old' },
    });
  });

  it.each(['zhipu', 'zhipu-public'])(
    'removes %s without breaking another provider sharing its credential',
    async (id) => {
      const other = id === 'zhipu' ? 'zhipu-public' : 'zhipu';
      const managed = 'SATURN_PROVIDER_ZHIPU_API_KEY';
      const credential = managed + '=' + secret + '\n';
      await writeFile(credentialPath, credential);
      await writeFile(
        configPath,
        `version = 1
default_profile = "zhipu/glm-5.3-flash"
[providers.zhipu]
protocol = "openai-chat"
base_url = "https://open.bigmodel.cn/api/coding/paas/v4"
credential_ref = "env:${managed}"
models = ["glm-5.3-flash", "glm-5.4"]
[providers.zhipu-public]
protocol = "openai-chat"
base_url = "https://open.bigmodel.cn/api/paas/v4"
credential_ref = "env:${managed}"
models = ["glm-5.3-flash"]
[task_profiles]
work = "${id}/glm-5.3-flash"
review = "${other}/glm-5.3-flash"
`,
      );
      await expect(run('remove', id, '--keep-config')).rejects.toThrow();
      expect(await run('remove', id)).toContain('已删除服务');
      const saved = parse(await readFile(configPath, 'utf8'));
      expect(saved.providers).not.toHaveProperty(id);
      expect(saved.default_profile).toBe(other + '/glm-5.3-flash');
      expect(saved.task_profiles).toEqual({ review: other + '/glm-5.3-flash' });
      expect(await readFile(credentialPath, 'utf8')).toBe(credential);
      const rows = JSON.parse(await run('list', '--json')).result;
      expect(rows).toContainEqual(
        expect.objectContaining({ profile: other + '/glm-5.3-flash', configured: true }),
      );
      await run('remove', other);
      expect(await readFile(credentialPath, 'utf8')).toBe('');
    },
  );

  it('protects a managed credential used by a secondary key in a pool', async () => {
    await run(...loginArgs('relay'));
    const before = await readFile(credentialPath, 'utf8');
    await writeFile(
      configPath,
      (await readFile(configPath, 'utf8')) +
        `
[providers.backup]
base_url = "https://backup.example/v1"
credential_refs = ["env:OTHER_KEY","env:SATURN_PROVIDER_RELAY_API_KEY"]
models = ["demo"]
`,
    );
    await run('remove', 'relay');
    expect(await readFile(credentialPath, 'utf8')).toBe(before);
    expect(JSON.parse(await run('list', '--json')).result[0].configured).toBe(true);
  });

  it('retains unrelated sections after removing the last provider', async () => {
    await run(...loginArgs('relay'));
    await run('remove', 'relay');
    expect(parse(await readFile(configPath, 'utf8'))).toEqual({ version: 1, providers: {} });
    expect(await run('list')).toBe('还没有 AI 服务。运行 saturn provider add 开始设置。');
  });

  it('preserves existing overrides and the default during subsequent noninteractive logins', async () => {
    await run(...loginArgs('one'));
    await writeFile(
      configPath,
      (await readFile(configPath, 'utf8')) +
        '\n[providers.one.model_overrides."gpt-5.4"]\ncontext_window = 42000\n',
    );
    await run(...loginArgs('one', 'rotated-fixture'));
    await run(...loginArgs('two', 'second-fixture'));
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      default_profile: 'one/gpt-5.4',
      providers: { one: { model_overrides: { 'gpt-5.4': { context_window: 42000 } } }, two: {} },
    });
    expect(await readFile(credentialPath, 'utf8')).not.toContain(secret);
  });

  it('serializes concurrent writers without losing another provider or credential', async () => {
    await Promise.all([run(...loginArgs('one')), run(...loginArgs('two', 'second-fixture'))]);
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({ providers: { one: {}, two: {} } });
    const credentials = await resolveCredentialMap(root, env);
    expect(credentials.values.get('SATURN_PROVIDER_ONE_API_KEY')).toBe(secret);
    expect(credentials.values.get('SATURN_PROVIDER_TWO_API_KEY')).toBe('second-fixture');
  });

  it('serializes provider login and ordinary settings updates through the same config lock', async () => {
    await writeFile(configPath, legacy);
    const lock = new DatabaseSync(path.join(home, '.config-write.lock'));
    try {
      lock.exec('BEGIN IMMEDIATE');
      await expect(run(...loginArgs('relay'))).rejects.toMatchObject({
        detail: 'Another auth update is in progress in SATURN_HOME.',
        code: 'INVALID_CONFIG',
      });
      expect(await readFile(configPath, 'utf8')).toBe(legacy);
      await expect(stat(credentialPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      lock.close();
    }

    await Promise.all([
      run(...loginArgs('relay')),
      syncUserConfigDefaults({ reasoningEffort: 'high' }, { env }),
    ]);
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: { relay: {} },
      run_defaults: { max_total_tokens: 123, reasoning_effort: 'high' },
    });
    expect((await resolveCredentialMap(root, env)).values.get('SATURN_PROVIDER_RELAY_API_KEY')).toBe(secret);
  }, 10_000);

  it('rejects profile collisions before writing either file', async () => {
    const existing = legacy
      .replaceAll('"old"', '"relay/gpt-5.4"')
      .replace('[profiles.old]', '[profiles."relay/gpt-5.4"]');
    await writeFile(configPath, existing);
    await expect(run(...loginArgs('relay'))).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect(await readFile(configPath, 'utf8')).toBe(existing);
    await expect(stat(credentialPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('saves only the chosen model using a hidden key', async () => {
    const question = vi
      .fn()
      .mockResolvedValueOnce('15')
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('https://relay.example/v1')
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce(secret)
      .mockResolvedValueOnce('2');
    const close = vi.fn();
    const writeLine = vi.fn();
    const probe = vi.fn<typeof probeProviderEndpoint>().mockResolvedValue({
      protocol: 'openai-responses',
      confidence: 'detected',
      models: [
        { id: 'doubao-seedream-5-5-261028' },
        { id: 'gpt-5.4', contextWindow: 1048576, textOutput: true },
        { id: 'fixture-vector', textOutput: false },
        {
          id: 'custom/model',
          contextWindow: 272000,
          reasoningModel: true,
          reasoningEfforts: ['low', 'medium', 'high'],
          defaultReasoningEffort: 'medium',
          referencePricing: { source: 'upstream', pricing: { inputPerMillion: 0.3, outputPerMillion: 1.2 } },
        },
      ],
    });
    await runProviderCommand(['add'], {
      env,
      root,
      probe,
      prices: async (_, models) => models,
      testModel: vi.fn(),
      prompt: { question, close },
      writeLine,
    });
    expect(question.mock.calls).toEqual([
      ['编号: '],
      ['编号: '],
      ['EndPoint: '],
      ['Enter provider name [relay-example]: '],
      ['API Key: ', true],
      [expect.stringContaining('搜索')],
    ]);
    expect(writeLine.mock.calls.slice(0, 17).flat()).toEqual([
      'Provider',
      '  1. OpenAI',
      '  2. Anthropic',
      '  3. Google Gemini',
      '  4. DeepSeek',
      '  5. OpenRouter',
      '  6. OpenCode Go Subscription',
      '  7. OpenCode Zen',
      '  8. OpenKodo Subscription',
      '  9. Command Code Subscription',
      '  10. OpenDesign Subscription',
      '  11. 智谱 GLM Coding Plan · 国内订阅',
      '  12. 智谱 GLM · 国内按量',
      '  13. Z.AI GLM Coding Plan · 海外订阅',
      '  14. Z.AI GLM · 海外按量',
      '  15. Custom',
      'Protocol',
    ]);
    expect(probe).toHaveBeenCalledWith('https://relay.example/v1', secret, {
      preferredProtocol: 'openai-chat',
    });
    expect(close).toHaveBeenCalledOnce();
    const output = JSON.stringify(writeLine.mock.calls);
    expect(output).toContain('gpt-5.4');
    expect(output).toContain('custom/model');
    expect(output).toContain('1M');
    expect(output).toContain('上游参考价 $0.3/$1.2 · models.dev/upstream');
    expect(output).not.toMatch(/seedream|fixture-vector|暂不支持|视觉输入/);
    expect(output).not.toContain(secret);
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      default_profile: 'relay-example/custom/model',
      providers: {
        'relay-example': {
          protocol: 'openai-chat',
          models: ['custom/model'],
          model_overrides: {
            'custom/model': {
              context_window: 272000,
              reasoning_model: true,
              reasoning_efforts: ['low', 'medium', 'high'],
              default_reasoning_effort: 'medium',
            },
          },
        },
      },
    });
    const savedConfig = await readFile(configPath, 'utf8');
    expect(savedConfig).not.toMatch(/input_per_million|gpt-5\.4/);
  });

  it('uses --protocol without showing the Custom protocol prompt', async () => {
    const question = vi
      .fn()
      .mockResolvedValueOnce('http://127.0.0.1:1234/v1')
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce(secret);
    const writeLine = vi.fn();
    await runProviderCommand(['add', 'custom', '--protocol', 'gemini', '--models', 'custom-model'], {
      env,
      root,
      prompt: { question, close: vi.fn() },
      writeLine,
    });
    expect(question.mock.calls).toEqual([
      ['EndPoint: '],
      ['Enter provider name [custom-1]: '],
      ['API Key（按 Enter 跳过）：', true],
    ]);
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: { 'custom-1': { protocol: 'gemini', models: ['custom-model'] } },
    });
  });

  it('tests the selected model at its override endpoint', async () => {
    await writeFile(
      configPath,
      `version = 1
default_profile = "relay/fast"
[providers.relay]
base_url = "https://relay.example/v1"
protocol = "openai-chat"
credential_ref = "env:RELAY_KEY"
[providers.relay.models.fast]
base_url = "https://messages.example/v1/"
protocol = "anthropic"
[providers.relay.models.regular]
`,
    );
    const testModel = vi.fn().mockResolvedValue(undefined);
    await runProviderCommand(['test', 'relay/fast'], {
      env: { ...env, RELAY_KEY: secret },
      root,
      testModel,
      writeLine: vi.fn(),
    });
    expect(testModel).toHaveBeenCalledWith(
      'https://messages.example/v1',
      secret,
      'fast',
      'anthropic',
      undefined,
      expect.objectContaining({ reasoningModel: false }),
    );
    const testVision = vi.fn<typeof testModelVision>().mockResolvedValue({ status: 'verified' });
    const writeLine = vi.fn();
    await runProviderCommand(['test', 'relay/fast', '--vision', '--json'], {
      env: { ...env, RELAY_KEY: secret },
      root,
      testVision,
      writeLine,
    });
    expect(testVision).toHaveBeenCalledWith(
      'https://messages.example/v1',
      secret,
      'fast',
      'anthropic',
      expect.objectContaining({ reasoningModel: false }),
    );
    expect(JSON.parse(writeLine.mock.calls[0]![0])).toMatchObject({
      result: { vision: { status: 'verified' } },
    });
  });

  it('saves native OpenCode metadata and preserves manual model overrides on rediscovery', async () => {
    await writeFile(
      configPath,
      `version = 1
default_profile = "opencode-go/deepseek-v4.1-flash"
[providers.opencode-go]
protocol = "openai-chat"
base_url = "https://opencode.ai/inference/go/openai/v1"
credential_ref = "env:OPENCODE_API_KEY"
[providers.opencode-go.models."deepseek-v4.1-flash"]
max_output_tokens = 12000
[providers.opencode-go.models."deepseek-v4.1-flash".pricing]
output_per_million = 1.25
`,
    );
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      Response.json({
        data: [
          {
            id: 'deepseek-v4.1-flash',
            recommended_api: 'chat-completions',
            api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
            limit: { context: 1000000, output: 384000 },
            capabilities: {
              tools: { supported: true },
              reasoning: { supported: true, effort: ['low', 'high', 'max'] },
              structured_output: true,
            },
            modalities: { input: ['text', 'image/png'] },
            cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
          },
        ],
      }),
    );
    const prices = vi.fn();
    const options = {
      env: { ...env, OPENCODE_API_KEY: secret },
      root,
      prices,
      probe: ((url, key, options) =>
        probeProviderEndpoint(url, key, { ...options, fetch })) satisfies typeof probeProviderEndpoint,
      writeLine: vi.fn(),
    };
    await runProviderCommand(['add', 'opencode-go', '--models', 'deepseek-v4.1-flash'], options);
    await runProviderCommand(['add', 'opencode-zen', '--models', 'big-pickle', '--no-probe'], options);
    expect(fetch).toHaveBeenCalledOnce();
    expect(prices).not.toHaveBeenCalled();
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: {
        'opencode-go': {
          credential_ref: 'env:OPENCODE_API_KEY',
          models: {
            'deepseek-v4.1-flash': {
              protocol: 'openai-chat',
              base_url: 'https://opencode.ai/inference/go/openai/v1',
              context_window: 1000000,
              max_output_tokens: 12000,
              tools: true,
              reasoning_model: true,
              reasoning_efforts: ['low', 'high', 'max'],
              structured_output: true,
              images: true,
              pricing: { input_per_million: 0.15, cached_input_per_million: 0.003, output_per_million: 1.25 },
            },
          },
        },
        'opencode-zen': { credential_ref: 'env:OPENCODE_API_KEY', models: ['big-pickle'] },
      },
    });
    await expect(stat(credentialPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['openkodo', 'https://api.openkodo.ai/v1', 'OPENKODO_API_KEY'],
    ['command-code', 'https://api.commandcode.ai/provider/v1', 'CMD_API_KEY'],
    ['opendesign', 'https://amr-link.open-design.ai/v1', 'OPENDESIGN_API_KEY'],
  ])('loads %s subscription routes after a config reload', async (id, endpoint, key) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        data: [
          { id: 'claude-sonnet-5', context_length: 1000000 },
          { id: 'gpt-6.2-sol', supported_endpoints: ['/chat/completions', '/responses'] },
          { id: 'deepseek/deepseek-v4-flash' },
          { id: 'other', supported_endpoints: ['/v1/messages'] },
          { id: 'kling-3.0', architecture: { output_modalities: ['text'] } },
          { id: 'unsupported', supported_endpoints: ['/images/generations'] },
        ],
      }),
    );
    await runProviderCommand(
      ['add', id, '--models', 'claude-sonnet-5,gpt-6.2-sol,deepseek/deepseek-v4-flash,other'],
      {
        env: { ...env, [key]: secret },
        root,
        writeLine: vi.fn(),
        prices: async (_, models) => models,
        probe: async (url, token, options) => {
          const result = await probeProviderEndpoint(url, token, { ...options, fetch });
          expect(result.models.map((model) => model.id)).not.toContain('unsupported');
          if (id === 'openkodo') expect(result.models.map((model) => model.id)).not.toContain('kling-3.0');
          return result;
        },
      },
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      endpoint + '/models',
      expect.objectContaining({
        redirect: 'error',
        headers: expect.objectContaining({ Authorization: 'Bearer ' + secret }),
      }),
    );
    const config = await readFile(configPath, 'utf8');
    expect(config).not.toContain(secret);
    const { profiles } = parseProviderToml(config);
    expect(profiles.map((p) => p.protocol)).toEqual([
      'anthropic',
      'openai-responses',
      'openai-chat',
      'anthropic',
    ]);
    expect(profiles.every((p) => p.baseURL === endpoint && p.credentialRef === 'env:' + key)).toBe(true);
    expect(profiles[0]?.capabilities?.contextWindow).toBe(1000000);
  });

  it('routes manual subscription IDs offline and respects an explicit protocol', async () => {
    const probe = vi.fn();
    const options = {
      env: { ...env, COMMAND_CODE_API_KEY: secret, COROUTER_API_KEY: secret },
      root,
      probe,
      writeLine: vi.fn(),
    };
    await runProviderCommand(
      ['add', 'command-code', '--no-probe', '--models', 'claude-sonnet-5,gpt-6.2-sol'],
      options,
    );
    await runProviderCommand(
      ['add', 'opendesign', '--no-probe', '--model', 'gpt-6.2-sol', '--protocol', 'openai-chat'],
      options,
    );
    expect(probe).not.toHaveBeenCalled();
    const { profiles } = parseProviderToml(await readFile(configPath, 'utf8'));
    expect(profiles.map((p) => p.protocol)).toEqual(['anthropic', 'openai-responses', 'openai-chat']);
  });

  it('stops on subscription authentication failure without retrying other credentials', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 401 }));
    const result = await probeProviderEndpoint('https://amr-link.open-design.ai/v1', secret, { fetch });
    expect(result).toMatchObject({ authFailed: true, models: [] });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('preserves manual capabilities, limits and prices when provider add rediscovers a model', async () => {
    await run(...loginArgs('relay'));
    await writeFile(
      configPath,
      (await readFile(configPath, 'utf8')) +
        '\n[providers.relay.model_overrides."gpt-5.4"]\nreasoning_model = true\n' +
        'reasoning_efforts = ["low", "max"]\ndefault_reasoning_effort = "max"\n' +
        'context_window = 42000\nimages = false\n' +
        '[providers.relay.model_overrides."gpt-5.4".pricing]\ninput_per_million = 1\noutput_per_million = 2\n',
    );
    const probe = vi.fn<typeof probeProviderEndpoint>().mockResolvedValue({
      protocol: 'openai-responses',
      confidence: 'detected',
      models: [
        {
          id: 'gpt-5.4',
          contextWindow: 1048576,
          contextSource: 'codex-catalog',
          images: true,
          parallelToolCalls: true,
          referencePricing: { source: 'openai', pricing: { inputPerMillion: 3, outputPerMillion: 4 } },
          reasoningModel: true,
          reasoningEfforts: ['low', 'medium', 'high'],
          defaultReasoningEffort: 'medium',
        },
      ],
    });
    await runProviderCommand(['add', 'relay', '--base-url', 'https://example.invalid/v1'], {
      env,
      root,
      probe,
      prices: async (_, models) => models,
      prompt: { question: vi.fn().mockResolvedValue(secret), chooseMany: async () => [0], close() {} },
      writeLine: () => {},
    });
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: {
        relay: {
          model_overrides: {
            'gpt-5.4': {
              context_window: 42000,
              images: false,
              parallel_tool_calls: true,
              pricing: { input_per_million: 1, output_per_million: 2 },
              reasoning_model: true,
              reasoning_efforts: ['low', 'max'],
              default_reasoning_effort: 'max',
            },
          },
        },
      },
    });
  });

  it('records automatic cache evidence for the selected provider model without an extra prompt', async () => {
    const baseUrl = 'https://api.anthropic.com/v1';
    const prices = vi
      .fn<typeof import('./provider-pricing.js').enrichPrices>()
      .mockImplementation(async (_, models) =>
        models.map((model) => ({
          ...model,
          promptCacheAuto: { baseUrl, protocol: 'anthropic', mode: 'anthropic-messages' },
        })),
      );
    const probe = vi.fn<typeof probeProviderEndpoint>();
    await runProviderCommand(['add', 'anthropic', '--api-key', secret, '--models', 'claude-fable-5'], {
      env,
      root,
      prices,
      probe,
      writeLine: () => {},
    });
    expect(probe).not.toHaveBeenCalled();
    expect(prices).toHaveBeenCalledExactlyOnceWith(
      baseUrl,
      [{ id: 'claude-fable-5' }],
      undefined,
      undefined,
      'anthropic',
    );
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: {
        anthropic: {
          model_overrides: {
            'claude-fable-5': {
              prompt_cache_auto: { base_url: baseUrl, protocol: 'anthropic', mode: 'anthropic-messages' },
            },
          },
        },
      },
    });
  });

  it('writes only checked models and keeps the first checked model as the default', async () => {
    const probe = vi.fn<typeof probeProviderEndpoint>().mockResolvedValue({
      protocol: 'openai-responses',
      confidence: 'detected',
      models: [
        { id: 'first', contextWindow: 32000 },
        { id: 'unselected', contextWindow: 64000 },
        { id: 'third', contextWindow: 272000 },
      ],
    });
    const chooseMany = vi.fn().mockResolvedValue([2, 0]);
    const question = vi.fn().mockResolvedValue(secret);
    const testModel = vi.fn().mockResolvedValue(undefined);
    await runProviderCommand(['add', 'relay', '--base-url', 'https://example.invalid/v1'], {
      env,
      root,
      probe,
      prices: async (_, models) => models,
      testModel,
      prompt: { question, chooseMany, close() {} },
      writeLine: () => {},
    });
    const config = parse(await readFile(configPath, 'utf8'));
    expect(config).toMatchObject({
      default_profile: 'relay/third',
      providers: {
        relay: {
          models: ['third', 'first'],
          model_overrides: {
            first: { context_window: 32000 },
            third: { context_window: 272000 },
          },
        },
      },
    });
    expect(JSON.stringify(config)).not.toContain('unselected');
    expect(testModel).not.toHaveBeenCalled();
  });

  it('verifies a text reply before reporting that the model works', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ status: 'completed', output: [] }))
      .mockResolvedValueOnce(
        Response.json({
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
        }),
      );
    vi.stubGlobal('fetch', request);
    try {
      await expect(testModel('https://fixture.invalid/v1', secret, 'demo')).rejects.toThrow();
      await expect(testModel('https://fixture.invalid/v1', secret, 'demo')).resolves.toBeUndefined();
      expect(request.mock.calls[1]?.[0]).toBe('https://fixture.invalid/v1/responses');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('gives each standalone OpenCode Go model test its own session', async () => {
    const request = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ message: { content: 'OK' } }] }),
    );
    const url = 'https://opencode.ai/inference/go/openai/v1';
    vi.stubGlobal('fetch', request);
    try {
      await testModel(url, secret, 'deepseek-v4.1-flash', 'openai-chat');
      await testModel(url, secret, 'deepseek-v4.1-flash', 'openai-chat');
      const [first, second] = request.mock.calls.map(([, init]) => new Headers(init?.headers));
      expect(first?.get('user-agent')).toBe(saturnUserAgent);
      expect(first?.get('x-opencode-client')).toBe('saturn');
      expect(first?.get('x-opencode-session')).toMatch(
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/,
      );
      expect(second?.get('x-opencode-session')).not.toBe(first?.get('x-opencode-session'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('verifies the actual visual answer instead of accepting any successful reply', async () => {
    const colors = new Map([
      ['225,30,40', 'red'],
      ['25,162,67', 'green'],
      ['20,95,230', 'blue'],
      ['248,216,36', 'yellow'],
      ['152,55,192', 'purple'],
      ['253,131,25', 'orange'],
    ]);
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const png = Buffer.from(body.input[0].content[1].image_url.split(',')[1], 'base64');
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      const width = png.readUInt32BE(16);
      const bytes = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
      const answer = Array.from({ length: 6 }, (_, index) => {
        const offset = (18 + 72 * Math.floor(index / 3)) * (width * 3 + 1) + (19 + 72 * (index % 3)) * 3 + 1;
        return colors.get(bytes.subarray(offset, offset + 3).join(','));
      }).join(' ');
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: answer }] }],
      });
    });
    vi.stubGlobal('fetch', request);
    try {
      await expect(testModelVision('https://fixture.invalid/v1', secret, 'demo')).resolves.toEqual({
        status: 'verified',
      });
      request.mockResolvedValueOnce(
        Response.json({ error: { message: 'This model does not support image inputs.' } }, { status: 400 }),
      );
      await expect(testModelVision('https://fixture.invalid/v1', secret, 'demo')).resolves.toEqual({
        status: 'unsupported',
      });
      request.mockResolvedValueOnce(
        Response.json({ error: { message: 'Invalid request' } }, { status: 400 }),
      );
      await expect(testModelVision('https://fixture.invalid/v1', secret, 'demo')).resolves.toEqual({
        status: 'unknown',
        reason: 'rejected',
      });
      request.mockResolvedValueOnce(
        Response.json({ error: { message: 'This model does not support image inputs.' } }, { status: 403 }),
      );
      await expect(testModelVision('https://fixture.invalid/v1', secret, 'demo')).resolves.toEqual({
        status: 'unknown',
        reason: 'authentication',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    {
      protocol: 'openai-chat',
      path: '/chat/completions',
      headers: { authorization: 'Bearer ' + secret },
      body: { model: 'demo', messages: [{ role: 'user', content: 'Reply OK.' }] },
      interim: { choices: [{ message: { reasoning_content: 'Thinking' } }] },
      reply: { choices: [{ message: { content: 'OK' } }] },
    },
    {
      protocol: 'anthropic',
      path: '/messages',
      headers: { 'x-api-key': secret, 'anthropic-version': '2023-06-01' },
      body: { model: 'demo', messages: [{ role: 'user', content: 'Reply OK.' }] },
      interim: { content: [{ type: 'thinking', thinking: 'Thinking' }] },
      reply: { content: [{ type: 'text', text: 'OK' }] },
    },
    {
      protocol: 'gemini',
      path: '/models/demo:generateContent',
      headers: { 'x-goog-api-key': secret },
      body: { contents: [{ role: 'user', parts: [{ text: 'Reply OK.' }] }] },
      interim: { candidates: [{ content: { parts: [{ thought: true, text: 'Thinking' }] } }] },
      reply: { candidates: [{ content: { parts: [{ text: 'OK' }] } }] },
    },
  ])(
    'saves, uses, and tests a configured $protocol provider',
    async ({ protocol, path, headers, body, interim, reply }) => {
      await run(
        'add',
        'relay',
        '--base-url',
        'https://relay.example/v1',
        '--protocol',
        protocol,
        '--models',
        'demo',
        '--api-key',
        secret,
        '--no-probe',
      );
      expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
        providers: { relay: { protocol } },
      });
      expect(await run('list')).toContain('relay/demo · 当前默认 · 已配置');
      expect(await run('use', 'relay/demo')).toContain('已设置默认模型');
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(interim))
        .mockResolvedValueOnce(Response.json(reply));
      vi.stubGlobal('fetch', request);
      try {
        await expect(run('test', 'relay/demo')).rejects.toMatchObject({
          code: 'INVALID_CONFIG',
          detail: '模型没有返回有效的对话响应，请更换模型或检查服务地址。',
        });
        expect(await run('test', 'relay/demo')).toContain('模型连接测试通过');
        const [url, sent] = request.mock.calls[1]!;
        expect(url).toBe('https://relay.example/v1' + path);
        expect(sent).toMatchObject({ method: 'POST', redirect: 'error' });
        const actualHeaders = new Headers(sent?.headers);
        expect(actualHeaders.get('user-agent')).toBe(saturnUserAgent);
        expect(actualHeaders.has('x-opencode-session')).toBe(false);
        for (const [name, value] of Object.entries(headers)) expect(actualHeaders.get(name)).toBe(value);
        expect(JSON.parse(String(sent?.body))).toMatchObject(body);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('retains an environment reference without copying its secret', async () => {
    env.TENANT_KEY = secret;
    await run('add', 'openai', '--credential-ref', 'env:TENANT_KEY', '--models', 'demo', '--no-probe');
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: { openai: { credential_ref: 'env:TENANT_KEY' } },
    });
    await expect(stat(credentialPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['openai', 'OPENAI_API_KEY'],
    ['anthropic', 'ANTHROPIC_API_KEY'],
    ['google', 'GEMINI_API_KEY'],
    ['deepseek', 'DEEPSEEK_API_KEY'],
    ['openrouter', 'OPENROUTER_API_KEY'],
  ])('reuses the standard environment key for %s without copying the secret', async (provider, apiKey) => {
    env[apiKey] = secret;
    expect(await inspectProviderPresets(root, env)).toContainEqual(
      expect.objectContaining({ preset: expect.objectContaining({ id: provider }), envKey: apiKey }),
    );
    await run('add', provider, '--model', 'demo', '--no-probe');
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: {
        [provider]: { credential_ref: `env:${apiKey}` },
      },
    });
    await expect(stat(credentialPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('prefers the Saturn preset key unless an explicit reference is supplied', async () => {
    env.OPENAI_API_KEY = 'standard-fixture';
    env.SATURN_PROVIDER_OPENAI_API_KEY = 'saturn-fixture';
    env.EXPLICIT_KEY = 'explicit-fixture';
    await run('add', 'openai', '--model', 'demo', '--no-probe');
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: {
        openai: { credential_ref: 'env:SATURN_PROVIDER_OPENAI_API_KEY' },
      },
    });
    await run('add', 'openai', '--model', 'demo', '--no-probe', '--credential-ref', 'env:EXPLICIT_KEY');
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: {
        openai: { credential_ref: 'env:EXPLICIT_KEY' },
      },
    });
  });

  it('adds and tests a local Ollama model without an authorization header or credential file', async () => {
    await run(
      'add',
      '--name',
      'ollama',
      '--base-url',
      'http://127.0.0.1:11434/v1',
      '--protocol',
      'openai-chat',
      '--model',
      'llama3',
      '--no-auth',
      '--no-probe',
    );
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: {
        ollama: { credential_ref: 'none' },
      },
    });
    await expect(stat(credentialPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await run('list')).toContain('ollama/llama3 · 当前默认 · 已配置');
    await run('use', 'ollama/llama3');
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ choices: [{ message: { content: 'OK' } }] }));
    vi.stubGlobal('fetch', fetch);
    try {
      await run('test', 'ollama/llama3');
      expect(fetch.mock.calls[0]![0]).toBe('http://127.0.0.1:11434/v1/chat/completions');
      expect(new Headers(fetch.mock.calls[0]![1]?.headers).has('authorization')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
    await expect(run('add', 'openai', '--model', 'demo', '--no-auth', '--no-probe')).rejects.toMatchObject({
      code: 'USAGE',
      detail: expect.stringContaining('loopback'),
    });
  });

  it('uses partial flags to prompt only for missing fields and reports missing noninteractive flags', async () => {
    const question = vi.fn().mockResolvedValue(secret);
    await runProviderCommand(
      [
        'add',
        'relay',
        '--base-url',
        'https://relay.example/v1',
        '--protocol',
        'anthropic',
        '--model',
        'demo',
        '--no-probe',
      ],
      {
        env,
        root,
        prompt: { question, close() {} },
        writeLine() {},
      },
    );
    expect(question.mock.calls).toEqual([['API Key: ', true]]);
    await expect(run('add', '--protocol', 'anthropic', '--no-probe')).rejects.toMatchObject({
      code: 'USAGE',
      detail: expect.stringMatching(/--name.*--base-url.*--model/),
    });
  });

  it('reports discovery authentication failure instead of offering a manual model', async () => {
    const probe = vi.fn<typeof probeProviderEndpoint>().mockResolvedValue({
      protocol: 'openai-responses',
      confidence: 'unknown',
      models: [],
      authFailed: true,
    });
    await expect(
      runProviderCommand(['add', 'openai', '--api-key', secret], { env, root, probe, writeLine() {} }),
    ).rejects.toMatchObject({ detail: expect.stringContaining('鉴权失败') });
    await expect(stat(configPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('redacted provider menu entries', () => {
    const model = 'workbuddy-ai/deepseek-v4.1-flash';
    const ids = ['hiddenalpha', 'hiddenbeta'];
    beforeEach(async () => {
      await writeFile(
        configPath,
        `version = 1
default_profile = "hiddenalpha/${model}"
` +
          ids
            .map(
              (id, index) => `[providers.${id}]
base_url = "http://127.0.0.1:${index + 1}/v1"
protocol = "openai-chat"
models = ["${model}"${index === 0 ? ', "extra"' : ''}]
credential_ref = "env:SATURN_PROVIDER_${id.toUpperCase()}_API_KEY"
`,
            )
            .join(''),
      );
      await writeFile(
        credentialPath,
        ids.map((id) => `SATURN_PROVIDER_${id.toUpperCase()}_API_KEY=${id}\n`).join(''),
      );
    });

    it('keeps identical display names separate and confirms only the selected provider', async () => {
      const config = await readFile(configPath, 'utf8');
      const credentials = await readFile(credentialPath, 'utf8');
      const output = [await run('list', '--json')];
      for (const answer of ['n', 'y']) {
        const choices = [4, 1];
        await runProviderCommand([], {
          env,
          root,
          writeLine: (line) => output.push(line),
          prompt: {
            async choose(title, items) {
              output.push(JSON.stringify(items));
              if (title === '选择服务') {
                expect(items).toHaveLength(2);
                expect(items[0]!.label).not.toEqual(items[1]!.label);
                expect(items[1]!.label).toContain(model);
              }
              return choices.shift()!;
            },
            async question(label) {
              output.push(label);
              expect(label).toContain('[redacted]');
              expect(label).toContain(model);
              return answer;
            },
            close() {},
          },
        });
        expect(output.join('\n')).not.toMatch(/hiddenalpha|hiddenbeta/i);
        if (answer === 'n') {
          expect(await readFile(configPath, 'utf8')).toBe(config);
          expect(await readFile(credentialPath, 'utf8')).toBe(credentials);
        }
      }
      expect(Object.keys(parse(await readFile(configPath, 'utf8')).providers as object)).toEqual([
        'hiddenalpha',
      ]);
      expect(await readFile(credentialPath, 'utf8')).toBe(
        'SATURN_PROVIDER_HIDDENALPHA_API_KEY=hiddenalpha\n',
      );
    });

    it('edits the selected provider without printing a credential name derived from its ID', async () => {
      const output: string[] = [];
      const answers = ['4', '2', 'http://127.0.0.1:2/v1', '2', secret];
      await runProviderCommand([], {
        env,
        root,
        writeLine: (line) => output.push(line),
        prompt: {
          question: async (label) => {
            output.push(label);
            return answers.shift()!;
          },
          chooseMany: async () => [0],
          close() {},
        },
        probe: async () => ({
          protocol: 'openai-chat',
          confidence: 'detected',
          models: [{ id: 'replacement' }],
        }),
        prices: async (_, models) => models,
      });
      expect(output.join('\n')).not.toMatch(/hiddenalpha|hiddenbeta/i);
      expect(parse(await readFile(configPath, 'utf8')).providers).toMatchObject({
        hiddenalpha: { models: [model, 'extra'] },
        hiddenbeta: { models: ['replacement'] },
      });
    });

    it('uses the selected profile for testing and switching without displaying its raw name', async () => {
      const testModel = vi.fn().mockResolvedValue(undefined);
      const output: string[] = [];
      for (const action of ['test', 'use']) {
        await runProviderCommand([action], {
          env,
          root,
          testModel,
          writeLine: (line) => output.push(line),
          prompt: { question: async () => '3', close() {} },
        });
      }
      expect(testModel.mock.calls[0]?.slice(0, 3)).toEqual(['http://127.0.0.1:2/v1', 'hiddenbeta', model]);
      expect(parse(await readFile(configPath, 'utf8')).default_profile).toBe('hiddenbeta/' + model);
      expect(output.join('\n')).not.toMatch(/hiddenalpha|hiddenbeta/i);
    });
  });

  it('lets the edit menu replace a stored preset key with a manually entered key', async () => {
    await run('add', 'openai', '--model', 'demo', '--no-probe', '--api-key', 'stale-fixture');
    const probe = vi.fn<typeof probeProviderEndpoint>().mockResolvedValue({
      protocol: 'openai-responses',
      confidence: 'detected',
      models: [{ id: 'demo' }],
    });
    const question = vi
      .fn()
      .mockResolvedValueOnce('4')
      .mockResolvedValueOnce('1')
      .mockResolvedValueOnce('2')
      .mockResolvedValueOnce(secret);
    await runProviderCommand([], {
      env,
      root,
      probe,
      prices: async (_, models) => models,
      prompt: { question, chooseMany: async () => [0], close() {} },
      writeLine() {},
    });
    expect(probe).toHaveBeenCalledExactlyOnceWith('https://api.openai.com/v1', secret, expect.anything());
    expect(question).toHaveBeenLastCalledWith('API Key: ', true);
    expect((await resolveCredentialMap(root, env)).values.get('SATURN_PROVIDER_OPENAI_API_KEY')).toBe(secret);
  });

  it('removes the credential named by a renamed provider and frees the old name', async () => {
    await run(...loginArgs('old'));
    await run('rename', 'old', 'renamed');
    await run('remove', 'renamed');
    expect(await readFile(credentialPath, 'utf8')).toBe('');
    await expect(run(...loginArgs('old'))).resolves.toContain('已保存');
  });

  it('uses actual references when saving and removing credential-free providers on renamed IDs', async () => {
    await run(...loginArgs('source-id'));
    await run('rename', 'source-id', 'destination-id');
    for (const id of ['source-id', 'destination_id']) {
      await run(
        'add',
        '--name',
        id,
        '--base-url',
        'http://127.0.0.1:11434/v1',
        '--no-auth',
        '--model',
        'demo',
        '--no-probe',
      );
    }
    await expect(
      run(
        'add',
        'openai',
        '--credential-ref',
        'env:SATURN_PROVIDER_SOURCE_ID_API_KEY',
        '--model',
        'demo',
        '--no-probe',
      ),
    ).rejects.toMatchObject({ detail: expect.stringContaining('another provider') });
    await run('remove', 'destination-id');
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: { 'source-id': { credential_ref: 'none' }, destination_id: { credential_ref: 'none' } },
    });
    expect(await readFile(credentialPath, 'utf8')).toBe('');
  });

  it.each([
    { name: 'uses the proxy', overrides: {}, proxied: true },
    { name: 'honors NO_PROXY', overrides: { NO_PROXY: '127.0.0.1' }, proxied: false },
    { name: 'honors explicit opt-out', overrides: { NODE_USE_ENV_PROXY: '0' }, proxied: false },
  ])(
    'tests a configured provider when the CLI $name',
    async ({ overrides, proxied }) => {
      const requests: string[] = [];
      const tunneled = new WeakSet();
      await using server = createServer(async (request, response) => {
        const target = request.url ?? '/';
        const viaProxy = !target.startsWith('/') || tunneled.has(request.socket);
        requests.push(
          `${viaProxy ? 'proxy' : 'direct'} ${request.method} ${new URL(target, 'http://127.0.0.1').pathname}`,
        );
        response.setHeader('Content-Type', 'application/json');
        response.setHeader('Connection', 'close');
        response.end(
          JSON.stringify({
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
          }),
        );
      });
      server.on('connect', (_request, socket, head) => {
        // Answer the tunnel request, then serve the provider on that same connection.
        tunneled.add(socket);
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) socket.unshift(head);
        server.emit('connection', socket);
      });
      const { port } = await listenLoopbackFixture(server);
      const endpoint = `http://127.0.0.1:${port}`;
      const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
      const childEnv = Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !/^(?:https?_proxy|no_proxy|node_options|node_use_env_proxy)$/i.test(name),
        ),
      );
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          entry,
          'provider',
          'add',
          'relay',
          '--base-url',
          endpoint,
          '--api-key',
          secret,
          '--models',
          'demo',
          '--json',
        ],
        { cwd: root, env: { ...childEnv, ...env, HTTP_PROXY: endpoint, ...overrides }, timeout: 20_000 },
      );
      expect(JSON.parse(stdout).result).toMatchObject({ provider: 'relay', models: ['demo'], tested: false });
      expect(requests).toEqual([]);
      const tested = await promisify(execFile)(
        process.execPath,
        [entry, 'provider', 'test', 'relay/demo', '--json'],
        { cwd: root, env: { ...childEnv, ...env, HTTP_PROXY: endpoint, ...overrides }, timeout: 20_000 },
      );
      expect(JSON.parse(tested.stdout).result).toMatchObject({ tested: true });
      expect(requests).toEqual([`${proxied ? 'proxy' : 'direct'} POST /responses`]);
    },
    25_000,
  );

  function execute(...args: string[]) {
    const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
    return execFileSync(process.execPath, [entry, ...args], {
      env: { ...process.env, ...env },
      cwd: root,
      encoding: 'utf8',
    });
  }

  it('shares help across aliases and preserves MCP command arguments', () => {
    const help = execute('--help');
    expect(help).toContain('saturn mcp');
    expect(help).toContain('saturn config');
    expect(help).not.toContain('command-id');
    expect(execute('help')).toBe(help);
    expect(execute('-h')).toBe(help);
    expect(execute('help', 'provider')).toBe(execute('provider', '--help'));
    expect(execute('help', 'mcp')).toBe(execute('mcp', '--help'));
    expect(execute('help', 'mcp', 'add')).toBe(execute('-C', root, 'mcp', 'add', '-h'));
    expect(JSON.parse(execute('--json', 'mcp', 'add', '--help')).result.help).toBe(
      execute('mcp', 'add', '--help').trimEnd(),
    );
    expect(execute('mcp', 'add', 'test-command', 'test-program', '--help')).toContain('Added MCP server');
    expect(execute('mcp', 'get', 'test-command', '--json')).toContain('--help');
    expect(execute('--advanced-help')).toContain('--command-id');
  }, 30_000);

  it('routes provider commands before workspace commands', () => {
    expect(execute('provider', ...loginArgs('routed'))).toContain('已保存 AI 服务');
    const list = execute('-C', root, 'provider', 'list');
    expect(list).toContain('routed');
    expect(JSON.parse(execute('--json', 'provider', 'list')).result).toHaveLength(2);
    expect(execute('provider', 'use', 'routed/custom/model')).toContain('已设置默认模型');
    expect(list).not.toContain(secret);
    expect(execute('provider', 'remove', 'routed')).toContain('已删除服务');
  }, 30_000);
});

describe('provider add TTY wizard', () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stopSpinner = vi.fn();
  let stdoutTty: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    // Exercise the fallback wizard independently of the test runner's terminal size.
    vi.stubEnv('TERM', 'dumb');
    stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
    vi.mocked(clack.intro).mockImplementation(() => {});
    vi.mocked(clack.outro).mockImplementation(() => {});
    vi.mocked(clack.cancel).mockImplementation(() => {});
    vi.mocked(clack.password).mockResolvedValue(secret);
    vi.mocked(clack.spinner).mockReturnValue({
      start: vi.fn(),
      stop: stopSpinner,
      clear: vi.fn(),
      cancel: vi.fn(),
      error: vi.fn(),
      message: vi.fn(),
      isCancelled: false,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (stdoutTty) Object.defineProperty(process.stdout, 'isTTY', stdoutTty);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
    vi.restoreAllMocks();
  });

  it('runs Custom steps in order and shows the model protocol and capabilities', async () => {
    const select = vi.mocked(clack.select).mockResolvedValueOnce('custom').mockResolvedValueOnce('gemini');
    const text = vi
      .mocked(clack.text)
      .mockResolvedValueOnce('https://relay.example/v1beta')
      .mockResolvedValueOnce('my-relay');
    const autocomplete = vi.mocked(clack.autocompleteMultiselect).mockResolvedValueOnce(['demo']);
    const probe = vi.fn<typeof probeProviderEndpoint>().mockResolvedValue({
      protocol: 'gemini',
      confidence: 'detected',
      models: [{ id: 'demo', contextWindow: 128000, reasoningModel: true }],
    });

    await runProviderCommand(['add'], { env, root, probe, prices: async (_, models) => models });

    expect(select.mock.calls[0]?.[0]).toMatchObject({
      message: '选择服务商',
      options: [
        { label: 'OpenAI' },
        { label: 'Anthropic' },
        { label: 'Google Gemini' },
        { label: 'DeepSeek' },
        { label: 'OpenRouter' },
        { label: 'OpenCode Go Subscription' },
        { label: 'OpenCode Zen' },
        { label: 'OpenKodo Subscription' },
        { label: 'Command Code Subscription' },
        { label: 'OpenDesign Subscription' },
        { label: '智谱 GLM Coding Plan · 国内订阅' },
        { label: '智谱 GLM · 国内按量' },
        { label: 'Z.AI GLM Coding Plan · 海外订阅' },
        { label: 'Z.AI GLM · 海外按量' },
        { label: 'Custom' },
      ],
    });
    expect(select.mock.calls[1]?.[0]).toMatchObject({
      message: '选择协议',
      initialValue: 'openai-chat',
      options: [
        { label: 'openai-chat', hint: '推荐' },
        { label: 'openai-responses' },
        { label: 'anthropic' },
        { label: 'gemini' },
      ],
    });
    expect(text).toHaveBeenCalledWith(
      expect.objectContaining({
        message: '接口地址',
        placeholder: 'https://api.example.com/v1beta',
      }),
    );
    expect(clack.password).toHaveBeenCalledWith(expect.objectContaining({ message: 'API 密钥' }));
    expect(probe).toHaveBeenCalledWith('https://relay.example/v1beta', secret, {
      preferredProtocol: 'gemini',
      signal: expect.any(AbortSignal),
    });
    expect(autocomplete).toHaveBeenCalledWith({
      message: '选择模型',
      required: true,
      placeholder: '搜索模型',
      options: [
        { value: 'demo', label: 'demo', hint: 'gemini · 128k 上下文 · 视觉未知 · reasoning · 价格未知' },
      ],
    });
    const order = [
      select.mock.invocationCallOrder[0],
      select.mock.invocationCallOrder[1],
      text.mock.invocationCallOrder[0],
      text.mock.invocationCallOrder[1],
      vi.mocked(clack.password).mock.invocationCallOrder[0],
      vi.mocked(clack.spinner).mock.invocationCallOrder[0],
      probe.mock.invocationCallOrder[0],
      stopSpinner.mock.invocationCallOrder[0],
      autocomplete.mock.invocationCallOrder[0],
    ].map((step) => step!);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(clack.outro).toHaveBeenCalledWith(expect.stringContaining(configPath));
    expect(text).toHaveBeenCalledWith(
      expect.objectContaining({ message: '服务名称', defaultValue: 'relay-example' }),
    );
    expect(clack.outro).toHaveBeenCalledWith(expect.stringContaining('my-relay/demo'));
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      default_profile: 'my-relay/demo',
      providers: { 'my-relay': { protocol: 'gemini' } },
    });
  });

  it.each(['escape', 'ctrl-c'])(
    'cancels model discovery on %s without writing configuration',
    async (key) => {
      await writeFile(configPath, legacy);
      const credentials = 'RETAINED_KEY=existing-value\n';
      await writeFile(credentialPath, credentials);
      vi.mocked(clack.select).mockResolvedValueOnce('openai');
      const probe = vi.fn<typeof probeProviderEndpoint>().mockImplementation(async (_url, _key, options) => {
        expect(clack.settings.aliases.get('escape')).toBeUndefined();
        expect(clack.settings.aliases.get('\x03')).toBeUndefined();
        input.emit('keypress', '', key === 'escape' ? { name: 'escape' } : { ctrl: true, name: 'c' });
        options?.signal?.throwIfAborted();
        throw new Error('Expected model discovery to be aborted');
      });

      await runProviderCommand(['add'], { env, root, probe });

      expect(probe.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
      expect(clack.settings.aliases.get('escape')).toBe('cancel');
      expect(clack.settings.aliases.get('\x03')).toBe('cancel');
      expect(clack.cancel).toHaveBeenCalledWith('已取消设置。');
      expect(clack.outro).not.toHaveBeenCalled();
      expect(await readFile(configPath, 'utf8')).toBe(legacy);
      expect(await readFile(credentialPath, 'utf8')).toBe(credentials);
    },
  );

  it('handles cancellation from a Clack prompt before saving', async () => {
    vi.mocked(clack.select).mockResolvedValueOnce('openai');
    vi.mocked(clack.password).mockResolvedValueOnce(clack.CANCEL_SYMBOL);

    await runProviderCommand(['add'], { env, root });

    expect(clack.cancel).toHaveBeenCalledOnce();
    expect(clack.spinner).not.toHaveBeenCalled();
    await expect(stat(configPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(credentialPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['empty', 'failed'])('accepts a manual model ID when discovery is %s', async (kind) => {
    vi.mocked(clack.select).mockResolvedValueOnce('deepseek');
    vi.mocked(clack.text).mockResolvedValueOnce('manual-model');
    const probe = vi.fn<typeof probeProviderEndpoint>().mockResolvedValue({
      protocol: 'openai-chat',
      confidence: 'unknown',
      models: [],
    });
    if (kind === 'failed') probe.mockRejectedValueOnce(new Error('Provider unavailable'));

    await runProviderCommand(['add'], { env, root, probe });

    expect(clack.text).toHaveBeenCalledWith(
      expect.objectContaining({ message: '模型 ID（多个用逗号分隔）' }),
    );
    expect(clack.autocompleteMultiselect).not.toHaveBeenCalled();
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      default_profile: 'deepseek/manual-model',
    });
  });

  it.each([
    ['opencode-go', 'https://opencode.ai/zen/go/v1/models', 'https://opencode.ai/inference/go', 'anthropic'],
    ['opencode-zen', 'https://opencode.ai/zen/v1/models', 'https://opencode.ai/inference', 'gemini'],
  ] as const)(
    'selects a model from the %s catalog using its native route',
    async (id, catalog, endpoint, protocol) => {
      vi.mocked(clack.select).mockResolvedValueOnce(id).mockResolvedValueOnce(true);
      vi.mocked(clack.autocompleteMultiselect).mockResolvedValueOnce(['fixture-model']);
      const anthropic = protocol === 'anthropic';
      const api = anthropic ? 'messages' : 'generate-content';
      const baseUrl = `${endpoint}/${anthropic ? 'anthropic/v1' : 'google/v1beta'}`;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
        Response.json({
          data: [{ id: 'fixture-model', recommended_api: api, api: { [api]: { base_url: baseUrl } } }],
        }),
      );

      await runProviderCommand(['add'], {
        env: { ...env, OPENCODE_API_KEY: secret },
        root,
        probe: (url, key, options) => probeProviderEndpoint(url, key, { ...options, fetch }),
      });

      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        catalog,
        expect.objectContaining({
          headers: {
            Authorization: `Bearer ${secret}`,
            'User-Agent': saturnUserAgent,
            'x-opencode-client': 'saturn',
          },
        }),
      );
      expect(clack.password).not.toHaveBeenCalled();
      expect(clack.autocompleteMultiselect).toHaveBeenCalledWith(
        expect.objectContaining({
          options: [
            {
              value: 'fixture-model',
              label: 'fixture-model',
              hint: `${protocol} · 上下文未知 · 视觉未知 · 价格未知`,
            },
          ],
        }),
      );
      expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
        default_profile: `${id}/fixture-model`,
        providers: {
          [id]: {
            credential_ref: 'env:OPENCODE_API_KEY',
            models: { 'fixture-model': { protocol, base_url: baseUrl } },
          },
        },
      });
    },
  );

  it.each(['process', 'workspace'] as const)(
    'uses a replacement after the explicitly reused %s key returns an auth failure',
    async (source) => {
      const oldKey = 'expired-fixture';
      const variable = 'SATURN_PROVIDER_OPENAI_API_KEY';
      if (source === 'process') env[variable] = oldKey;
      else await writeFile(path.join(root, '.env'), `${variable}=${oldKey}\n`);
      await run('add', 'openai', '--credential-ref', `env:${variable}`, '--model', 'demo', '--no-probe');
      const select = vi.mocked(clack.select).mockResolvedValueOnce(true);
      vi.mocked(clack.autocompleteMultiselect).mockResolvedValueOnce(['demo']);
      const probe = vi
        .fn<typeof probeProviderEndpoint>()
        .mockResolvedValueOnce({
          protocol: 'openai-responses',
          confidence: 'unknown',
          models: [],
          authFailed: true,
        })
        .mockResolvedValueOnce({
          protocol: 'openai-responses',
          confidence: 'detected',
          models: [{ id: 'demo' }],
        });

      await runProviderCommand(['add', 'openai'], { env, root, probe, prices: async (_, models) => models });

      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.arrayContaining([expect.objectContaining({ label: `使用现有凭据 $${variable}` })]),
        }),
      );
      expect(clack.password).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('鉴权失败') }),
      );
      expect(probe.mock.calls.map(([, key]) => key)).toEqual([oldKey, secret]);
      const ref = 'SATURN_PROVIDER_OPENAI_LOCAL_1_API_KEY';
      expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
        providers: { openai: { credential_ref: `env:${ref}` } },
      });
      const credentials = (await resolveCredentialMap(root, env)).values;
      expect(credentials.get(ref)).toBe(secret);
      expect(credentials.get(variable)).toBe(oldKey);
    },
  );

  it('skips a preset key already referenced by the original provider when saving a named alias', async () => {
    env.OPENAI_API_KEY = 'original-fixture';
    await run('add', 'openai', '--credential-ref', 'env:OPENAI_API_KEY', '--model', 'demo', '--no-probe');
    await run('add', 'openai', '--name', 'second', '--model', 'demo', '--no-probe');

    expect(clack.select).not.toHaveBeenCalled();
    expect(clack.password).toHaveBeenCalledOnce();
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: {
        openai: { credential_ref: 'env:OPENAI_API_KEY' },
        second: { credential_ref: 'env:SATURN_PROVIDER_SECOND_API_KEY' },
      },
    });
    expect((await resolveCredentialMap(root, env)).values.get('SATURN_PROVIDER_SECOND_API_KEY')).toBe(secret);
  });

  it('keeps flag-based commands non-interactive on a TTY', async () => {
    await run('add', '--provider=openai', '--api-key=' + secret, '--model=demo');
    expect(clack.intro).not.toHaveBeenCalled();
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({ default_profile: 'openai/demo' });
  });

  it('supplements missing arguments on a TTY even when the protocol is supplied', async () => {
    await run('add', 'openai', '--protocol', 'openai-chat', '--model', 'demo', '--no-probe');
    expect(clack.intro).toHaveBeenCalledOnce();
    expect(clack.password).toHaveBeenCalledOnce();
    expect(clack.select).not.toHaveBeenCalled();
    expect(clack.text).not.toHaveBeenCalled();
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      providers: { openai: { protocol: 'openai-chat', models: ['demo'] } },
    });
  });

  it('lets the TTY wizard skip credentials on a loopback endpoint', async () => {
    vi.mocked(clack.select).mockResolvedValueOnce(true);
    await run(
      'add',
      '--name',
      'ollama',
      '--base-url',
      'http://[::1]:11434/v1',
      '--protocol',
      'openai-chat',
      '--model',
      'llama3',
      '--no-probe',
    );
    expect(clack.select).toHaveBeenCalledWith(expect.objectContaining({ message: '本机端点的凭据方式' }));
    expect(clack.password).not.toHaveBeenCalled();
    expect(await readFile(configPath, 'utf8')).toContain('credential_ref = "none"');
  });

  it('reports line/column diagnostics for malformed config.toml without echoing file contents', async () => {
    await writeFile(configPath, 'version = 1\nsecret_sentinel = "do-not-echo"\nbroken = [\n');
    await expect(run('remove', 'openai')).rejects.toMatchObject({
      detail: expect.stringMatching(/第 \d+ 行第 \d+ 列.*TOML 语法/),
    });
    await expect(run('remove', 'openai')).rejects.not.toMatchObject({
      detail: expect.stringContaining('do-not-echo'),
    });
  });
});
