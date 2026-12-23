import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import path from 'node:path';
import { it, expect } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { HostCommand, RunId, WorkspaceId, SessionId } from '@saturn-universe/core';
import { ProviderRegistry } from '@saturn-universe/model';
import { openSqliteStore } from '@saturn-universe/storage';
import { decodeCommand } from '@saturn-universe/protocol';
import {
  parseProviderCatalog,
  parseProviderToml,
  selectProfile,
  profileModel,
  catalogRegistrations,
  formatProviderCatalog,
} from '../apps/runtime-host/src/provider-catalog.js';
import {
  loadHostConfiguration,
  loadProviderConfiguration,
  parseHostArguments,
} from '../apps/runtime-host/src/host-configuration.js';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import {
  callItem,
  modelFixture,
  nativeResponse,
  reasoningItem,
  textItem,
} from './fixtures/responses-fixtures.js';
import { spawn } from 'node:child_process';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { Sqlite } from '../packages/storage/src/driver.js';
import { saveProviderLogin } from '../apps/cli/src/auth-config.js';
import { runProviderCommand } from '../apps/cli/src/provider.js';
import {
  createWorkspaceSessionAndSubmit,
  sendHostCmd,
  waitForRunTerminal,
  writeFixtureCatalog,
} from './fixtures/host-harness.js';

const example = `version = 1
default_profile = "reasoning"

[profiles.deepseek]
provider_id = "example"
revision = "2"
codec_version = 2
base_url = "https://api.example.com/v1/"
model_id = "deepseek-flash"
credential_ref = "env:SATURN_PROVIDER_API_KEY"

[profiles.deepseek.capabilities]
contextWindow = 32000
maxOutputTokens = 4096
tools = true
parallelToolCalls = false
structuredOutput = false
streaming = true
images = false
files = false

[profiles.deepseek.capabilities.responses]
store = "supported"
encryptedReasoning = "required"
encryptedContentInclude = "supported"
assistantPhase = "supported"
reasoningModel = true
reasoningEfforts = []
reasoningSummary = false
reasoningContexts = []
instructionPlacement = "instructions"
parallelToolCallsParameter = false
truncation = "explicit_disabled"
metadataParameter = false

[profiles.qwen_local]
provider_id = "qwen-local"
revision = "1"
codec_version = 1
base_url = "http://127.0.0.1:8080/v1"
model_id = "qwen3.5-2b"
credential_ref = "env:SATURN_PROVIDER_API_KEY"

[profiles.qwen_local.capabilities]
contextWindow = 4096
maxOutputTokens = 512
tools = true
parallelToolCalls = false
structuredOutput = false
streaming = false
images = false
files = false

[profiles.qwen_local.capabilities.responses]
store = "supported"
encryptedReasoning = "not_emitted"
encryptedContentInclude = "not_needed"
assistantPhase = "not_emitted"
reasoningModel = false
reasoningEfforts = []
reasoningSummary = false
reasoningContexts = []
instructionPlacement = "instructions"
parallelToolCallsParameter = false
truncation = "explicit_disabled"
metadataParameter = false

[profiles.reasoning]
provider_id = "example-reasoning"
revision = "reasoning-1"
codec_version = 2
base_url = "https://api.example.com/v1"
model_id = "example-reasoning-model"
credential_ref = "env:SATURN_PROVIDER_REASONING_API_KEY"

[profiles.reasoning.capabilities]
contextWindow = 1050000
maxOutputTokens = 128000
tools = true
parallelToolCalls = true
structuredOutput = false
streaming = true
images = true
files = false

[profiles.reasoning.capabilities.responses]
store = "supported"
encryptedReasoning = "required"
encryptedContentInclude = "supported"
assistantPhase = "supported"
reasoningModel = true
reasoningEfforts = ["low", "medium", "high", "xhigh"]
reasoningSummary = false
reasoningContexts = []
instructionPlacement = "instructions"
parallelToolCallsParameter = false
truncation = "explicit_disabled"
metadataParameter = false

[task_profiles]
development = "reasoning"
functional_test = "reasoning"
performance_test = "reasoning"

[run_defaults]
mode_ref = "m4-c"
policy_version = "1"
tool_set_version = "1"
reasoning_effort = "high"
max_model_attempts = 4
max_tool_calls = 8
max_steps = 20
max_total_tokens = 2000000
subagent_wall_time_ms = 180000
model_timeout_ms = 120000
tool_timeout_ms = 10000
max_parallel_tools = 1
`;
const base = {
  provider_id: 'fixture',
  revision: '1',
  codec_version: 1,
  base_url: 'http://127.0.0.1:8080/v1',
  model_id: 'fixed',
  credential_ref: 'env:M4C_FIXTURE_KEY',
};
const document = () => ({ version: 1, default_profile: 'one', profiles: { one: { ...base } } });
const invalid = (value: unknown) =>
  expect(() => parseProviderCatalog(value)).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));

it('parses real TOML, reasoning default and compatibility profiles with conservative capabilities', () => {
  const catalog = parseProviderToml(example);
  expect(catalog.defaultProfile).toBe('reasoning');
  expect(catalog.profiles).toMatchObject([
    { name: 'deepseek', providerId: 'example', modelId: 'deepseek-flash', revision: '2', codecVersion: 2 },
    {
      name: 'qwen_local',
      providerId: 'qwen-local',
      modelId: 'qwen3.5-2b',
      revision: '1',
      codecVersion: 1,
      capabilities: { streaming: false, contextWindow: 4096 },
    },
    {
      name: 'reasoning',
      providerId: 'example-reasoning',
      modelId: 'example-reasoning-model',
      revision: 'reasoning-1',
      codecVersion: 2,
    },
  ]);
  expect(catalog.profiles.find((p) => p.name === 'reasoning')).toMatchObject({
    providerId: 'example-reasoning',
    modelId: 'example-reasoning-model',
    revision: 'reasoning-1',
    codecVersion: 2,
    credentialRef: 'env:SATURN_PROVIDER_REASONING_API_KEY',
    capabilities: {
      contextWindow: 1050000,
      maxOutputTokens: 128000,
      images: true,
      files: false,
      responses: { reasoningModel: true, encryptedReasoning: 'required' },
    },
  });
  expect(parseProviderToml(formatProviderCatalog(catalog))).toEqual(catalog);
});
it('resolves default, task and explicit selections with their defined priority', () => {
  const c = parseProviderToml(example);
  expect(selectProfile(c, {}).name).toBe('reasoning');
  expect(selectProfile(c, { taskProfile: 'functional_test' }).name).toBe('reasoning');
  expect(selectProfile(c, { taskProfile: 'development', entryProfile: 'qwen_local' }).name).toBe('reasoning');
  expect(selectProfile(c, { profile: 'deepseek', entryProfile: 'qwen_local' }).name).toBe('deepseek');
  expect(selectProfile(c, { model: profileModel(c.profiles[0]!), entryProfile: 'qwen_local' }).name).toBe(
    'deepseek',
  );
  expect(() => selectProfile(c, { profile: 'deepseek', taskProfile: 'functional_test' })).toThrowError(
    expect.objectContaining({ code: 'INVALID_CONFIG' }),
  );
  expect(() =>
    selectProfile(c, { model: profileModel(c.profiles[0]!), taskProfile: 'functional_test' }),
  ).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
});
it('registers every profile and groups multiple models of a Provider revision', () => {
  const catalog = parseProviderCatalog({
    ...document(),
    profiles: { one: base, two: { ...base, model_id: 'other' } },
  });
  const registry = new ProviderRegistry();
  for (const p of catalogRegistrations(catalog)) registry.register(p);
  for (const p of catalog.profiles) expect(registry.resolve(profileModel(p)).binding.modelId).toBe(p.modelId);
  expect(catalogRegistrations(catalog)).toHaveLength(1);
});
it('rejects model/profile mismatch and unknown profile or model', () => {
  const c = parseProviderToml(example);
  for (const selection of [
    { profile: 'missing' },
    { taskProfile: 'missing' },
    { taskProfile: 'missing', entryProfile: 'qwen_local' },
    { taskProfile: 'missing', profile: 'qwen_local' },
    { taskProfile: 'missing', model: profileModel(c.profiles[0]!) },
    { profile: 'qwen_local', model: profileModel(c.profiles[0]!) },
    { model: { providerId: 'unknown', profileRef: 'unknown@1', modelId: 'fixed' } },
  ])
    expect(() => selectProfile(c, selection)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG' }),
    );
});
it.each(['literal-secret', 'env:', 'env:A-B', 'file:secret', 'env:A\n'])(
  'rejects invalid credential reference %j',
  (credential_ref) => invalid({ ...document(), profiles: { one: { ...base, credential_ref } } }),
);
it.each(['api_key', 'Authorization', 'Cookie', 'secret', 'unknown'])(
  'rejects secret or unknown profile field %s without echoing its value',
  (field) => {
    const value = { ...document(), profiles: { one: { ...base, [field]: 'DO_NOT_ECHO_MARKER' } } };
    invalid(value);
    try {
      parseProviderCatalog(value);
    } catch (error) {
      expect(String(error)).not.toContain('DO_NOT_ECHO_MARKER');
    }
  },
);
it.each([
  'ftp://host',
  'https://name:password@host',
  'https://host?token=secret',
  'https://host/#secret',
  'https://host/v1/responses/',
  'https://host/%72esponses',
])('rejects unsafe endpoint %s', (base_url) =>
  invalid({ ...document(), profiles: { one: { ...base, base_url } } }),
);
it('rejects missing defaults, dangling tasks, unknown fields, empty model and incompatible codec revision', () => {
  for (const value of [
    { version: 1, profiles: { one: base } },
    { ...document(), default_profile: 'absent' },
    { ...document(), task_profiles: { test: 'absent' } },
    { ...document(), unknown: true },
    { ...document(), profiles: { one: { ...base, model_id: ' ' } } },
    { ...document(), profiles: { one: { ...base, codec_version: 2 } } },
    { ...document(), profiles: { one: { ...base, codec_version: 3 } } },
    { ...document(), profiles: { one: { ...base, capabilities: {} } } },
    { ...document(), run_defaults: { max_parallel_tools: 1000000 } },
  ])
    invalid(value);
});
it('rejects duplicate durable combinations, duplicate TOML names and conflicting revision bindings', () => {
  invalid({ ...document(), profiles: { one: base, two: base } });
  invalid({
    ...document(),
    profiles: { one: base, two: { ...base, model_id: 'other', base_url: 'https://other.test' } },
  });
  expect(() => parseProviderToml(example + '\n[profiles.deepseek]\n')).toThrowError(
    expect.objectContaining({ code: 'INVALID_CONFIG' }),
  );
});
it('loads explicit TOML before workspace defaults and refuses invalid selected files', async () => {
  const root = await mkdtemp(path.resolve('.tmp/m4-c-config-'));
  await mkdir(path.join(root, '.saturn'));
  const defaultFile = path.join(root, '.saturn/config.toml');
  await writeFile(defaultFile, example);
  expect((await loadHostConfiguration(root)).catalog?.defaultProfile).toBe('reasoning');
  const explicit = path.join(root, 'explicit.toml');
  await writeFile(explicit, 'version = 1\n[providers]\n[counter]\napproval = "ask"\n');
  expect(await loadHostConfiguration(root, explicit)).toMatchObject({
    configSource: 'explicit',
    configPath: explicit,
    catalog: { profiles: [], counter: { approval: 'ask' } },
  });
  await writeFile(defaultFile, 'version = "bad"');
  await expect(loadHostConfiguration(root)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  expect((await loadHostConfiguration(root, explicit)).catalog?.counter?.approval).toBe('ask');
});
it('parses Host configuration flags and defaults the workspace to cwd', () => {
  expect(parseHostArguments(['--config', 'config.toml', 'workspace', '--profile', 'one'])).toMatchObject({
    root: 'workspace',
    configFile: 'config.toml',
    profile: 'one',
  });
  expect(parseHostArguments([])).toEqual({ root: process.cwd() });
  for (const args of [
    ['root', '--config'],
    ['root', '--bad'],
    ['root', '--config', 'one.toml', '--config', 'two.toml'],
  ])
    expect(() => parseHostArguments(args)).toThrow();
});
it('accepts legacy full model and new missing-model/profile commands at protocol v1', () => {
  for (const selection of [
    {},
    { profile: 'qwen_local' },
    { taskProfile: 'functional_test' },
    { model: { providerId: 'fixture', modelId: 'fixed', profileRef: 'fixture@1' } },
  ]) {
    expect(
      decodeCommand(
        JSON.stringify({
          protocolVersion: 1,
          requestId: 'r',
          commandId: 'c',
          command: {
            type: 'run.submit',
            input: {
              workspaceId: 'w',
              sessionId: 's',
              content: [{ type: 'text', text: 'test' }],
              ...selection,
            },
          },
        }),
      ).command.type,
    ).toBe('run.submit');
  }
});

it('reloads defaults for new Runs without changing the original binding or editing .env', async () => {
  const fixture = await modelFixture();
  const root = await mkdtemp(path.resolve('.tmp/m4-c-host-'));
  const data = path.join(root, '.saturn');
  await mkdir(data);
  const file = path.join(data, 'config.toml');
  const envFile = path.join(root, '.env');
  await writeFile(
    envFile,
    'M4C_FIXTURE_KEY=synthetic-m4c-only\nSATURN_PROVIDER_MODEL=ignored-legacy-model\n',
  );
  const before = await readFile(envFile);
  const c = parseProviderCatalog({
    ...document(),
    profiles: {
      one: { ...base, base_url: fixture.baseURL, capabilities: fixture.profile.models.fixed },
      two: {
        ...base,
        provider_id: 'second',
        base_url: fixture.baseURL,
        capabilities: fixture.profile.models.fixed,
      },
    },
    task_profiles: { test: 'two' },
  });
  await writeFile(file, formatProviderCatalog(c));
  const store = await openSqliteStore({
    filename: path.join(data, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  let host = await composeRuntime(store, root);
  const send = (command: HostCommand) => sendHostCmd(host, command);
  const submit = async (workspaceId: WorkspaceId, profile?: string) => {
    const session = (await send({ type: 'session.create', workspaceId, title: 'profile test' })) as {
      sessionId: SessionId;
    };
    const run = (await send({
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId: session.sessionId,
        content: [{ type: 'text', text: 'OK' }],
        ...(profile ? { profile } : {}),
      },
    })) as { runId: RunId };
    expect((await waitForRunTerminal(store, run.runId, 2000)).status).toBe('completed');
    return (await store.environmentReader.load(run.runId)).config;
  };
  try {
    expect(host.status.configuredProfiles).toBe(2);
    const status = JSON.stringify(host.status);
    expect(status).not.toContain('synthetic-m4c-only');
    expect(status).not.toContain('credentialRef');
    expect(status).not.toContain('Authorization');
    const workspace = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    const first = await submit(workspace.workspaceId);
    expect(first.model.providerId).toBe('fixture');
    expect(first.providerBinding).toMatchObject({ profileRevision: '1', codecVersion: 1, modelId: 'fixed' });
    expect(first.providerBinding?.capabilityDigest).toBeTruthy();
    await writeFile(file, formatProviderCatalog({ ...c, defaultProfile: 'two' }));
    expect((await submit(workspace.workspaceId)).model.providerId).toBe('second');
    expect(first.model.providerId).toBe('fixture');
    expect((await submit(workspace.workspaceId, 'two')).model.providerId).toBe('second');
    await host.close();
    host = await composeRuntime(store, root);
    expect(host.status.defaultProfile).toBe('two');
    expect((await submit(workspace.workspaceId)).model.providerId).toBe('second');
    expect(await readFile(envFile)).toEqual(before);
    expect(host.status.driverFailures).toEqual([]);
  } finally {
    await host.close();
    await store.close();
    await fixture.close();
  }
}, 15000);

it('uses the same effective workspace and saved user Provider routes for tests and the next Host turn', async () => {
  const workspaceProvider = await modelFixture(() => ({ response: nativeResponse([textItem('OK')]) }));
  const addedProvider = await modelFixture(() => ({ response: nativeResponse([textItem('OK')]) }));
  const root = await mkdtemp(path.resolve('.tmp/provider-workspace-'));
  const home = path.join(root, 'saturn-home');
  const data = path.join(root, '.saturn');
  await mkdir(data);
  const configFile = path.join(data, 'config.toml');
  const workspaceConfig = formatProviderCatalog(
    parseProviderCatalog({
      version: 1,
      default_profile: 'fixture/fixed',
      providers: {
        fixture: {
          base_url: workspaceProvider.baseURL,
          credential_ref: 'env:WORKSPACE_FIXTURE_KEY',
          models: ['fixed'],
        },
      },
    }),
  );
  await writeFile(configFile, workspaceConfig);
  const previousHome = process.env.SATURN_HOME;
  process.env.SATURN_HOME = home;
  const env = { SATURN_HOME: home, WORKSPACE_FIXTURE_KEY: 'synthetic-workspace-fixture' };
  await writeFile(path.join(root, '.env'), 'WORKSPACE_FIXTURE_KEY=synthetic-workspace-fixture\n');
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
  const store = await openSqliteStore({
    filename: path.join(data, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  const args = {
    baseUrl: addedProvider.baseURL,
    protocol: 'openai-responses' as const,
    models: ['fixed'],
    discovered: [],
    defaultModel: 'fixed',
    apiKey: 'synthetic-added-fixture',
  };
  try {
    await saveProviderLogin({ ...args, providerId: 'fixture' }, env);
    await saveProviderLogin({ ...args, providerId: 'added-provider' }, env);
    for (const profile of ['fixture/fixed', 'added-provider/fixed']) {
      await runProviderCommand(['test', profile], { root, env, writeLine: () => {} });
    }
    const explicit = await loadHostConfiguration(root, configFile, env);
    expect(explicit.catalog?.profiles.map(({ name }) => name)).toEqual(['fixture/fixed']);
    const explicitUser = await loadProviderConfiguration(root, path.join(home, 'config.toml'), env);
    expect(explicitUser.configSource).toBe('explicit');
    expect(explicitUser.userProfileNames.has('added-provider/fixed')).toBe(true);
    await expect(
      runProviderCommand(['test', 'added-provider/fixed', '--config', configFile], {
        root,
        env,
        writeLine: () => {},
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    host = await composeRuntime(store, root);
    expect(host.status.defaultProfile).toBe('fixture/fixed');
    expect(host.status.profiles?.map(({ name }) => name)).toEqual(['fixture/fixed', 'added-provider/fixed']);
    const { runId } = await createWorkspaceSessionAndSubmit(host, root, {
      title: 'Existing workspace',
      prompt: 'Next turn',
      profile: 'added-provider/fixed',
    });
    expect((await waitForRunTerminal(store, runId, 5000)).status).toBe('completed');
    expect(workspaceProvider.requests.map((entry) => entry.headers.authorization)).toEqual([
      'Bearer synthetic-workspace-fixture',
    ]);
    expect(addedProvider.requests.map((entry) => entry.headers.authorization)).toEqual([
      'Bearer synthetic-added-fixture',
      'Bearer synthetic-added-fixture',
    ]);
    expect(await readFile(configFile, 'utf8')).toBe(workspaceConfig);
  } finally {
    if (previousHome === undefined) delete process.env.SATURN_HOME;
    else process.env.SATURN_HOME = previousHome;
    await host?.close();
    await store.close();
    await Promise.all([workspaceProvider.close(), addedProvider.close()]);
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

it.each([true, false])(
  'offers and delivers a built-in workspace image according to vision capability %s',
  async (images) => {
    const root = await mkdtemp(path.resolve('.tmp/host-workspace-image-'));
    const data = path.join(root, '.saturn');
    await mkdir(data);
    const image =
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGPUaDrBwMDAxMDAgKAAGyoBeJOJC8wAAAAASUVORK5CYII=';
    await writeFile(path.join(root, 'sample.png'), Buffer.from(image, 'base64'));
    await writeFile(path.join(root, '.env'), 'M4C_FIXTURE_KEY=synthetic-image-test\n');
    const fixture = await modelFixture((_body, index) => ({
      response: nativeResponse([
        index === 0 ? callItem('view_image', '{"path":"sample.png"}') : textItem('Done'),
      ]),
    }));
    await writeFixtureCatalog(path.join(data, 'config.toml'), fixture, {
      credentialEnv: 'M4C_FIXTURE_KEY',
      capabilityOverrides: { images },
    });
    const store = await openSqliteStore({
      filename: path.join(data, 'runtime.sqlite'),
      instanceId: randomUUID(),
    });
    const host = await composeRuntime(store, root);
    try {
      const { runId } = await createWorkspaceSessionAndSubmit(host, root, {
        title: 'Workspace image',
        prompt: 'Open sample.png',
      });
      expect((await waitForRunTerminal(store, runId, 5000)).status).toBe('completed');
      expect(fixture.requests).toHaveLength(2);
      const tools = fixture.requests[0]!.body.tools;
      const viewImage = expect.arrayContaining([expect.objectContaining({ name: 'view_image' })]);
      const items = fixture.requests[1]!.body.input as { type: string; output: unknown }[];
      const result = items.find(({ type }) => type === 'function_call_output');
      if (images) {
        expect(tools).toEqual(viewImage);
        expect(result?.output).toEqual(
          expect.arrayContaining([{ type: 'input_image', image_url: `data:image/png;base64,${image}` }]),
        );
      } else {
        expect(tools).not.toEqual(viewImage);
        expect(result?.output).toEqual(expect.any(String));
        expect(JSON.parse(result!.output as string)).toMatchObject({
          status: 'error',
          error: { code: 'TOOL_UNAVAILABLE' },
        });
        expect(fixture.requests[1]!.raw).not.toContain('data:image/png;base64,');
      }
    } finally {
      await host.close();
      await store.close();
      await fixture.close();
    }
  },
  20000,
);

const { observeHost, waitForRun } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-observer.mjs')).href
);
const { startHost, hostCommand, until, facts } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);

it('persists and replays opaque reasoning through the Host while removing private provider text', async () => {
  const privateText = 'synthetic-private-reasoning';
  const reasoning = reasoningItem();
  const fixture = await modelFixture((_body, index) => ({
    response: nativeResponse([
      { ...reasoning, content: [{ type: 'reasoning_text', text: privateText }] },
      index === 0 ? callItem('counter', '{"delta":1}') : textItem('Done'),
    ]),
  }));
  const root = await mkdtemp(path.resolve('.tmp/host-reasoning-'));
  const config = path.join(root, 'catalog.toml');
  await writeFile(
    config,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        profiles: {
          fixture: {
            ...base,
            revision: '2',
            codec_version: 2,
            base_url: fixture.baseURL,
            capabilities: fixture.profile.models.fixed,
          },
        },
        counter: { approval: 'allow' },
      }),
    ),
  );
  const env = { ...fixtureProcessEnvironment(), M4C_FIXTURE_KEY: 'synthetic-reasoning-key' };
  const host = startHost(root, config, env, new Set());
  try {
    await host.ready;
    const { workspaceId } = await hostCommand(root, {
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    });
    const { sessionId } = await hostCommand(root, {
      type: 'session.create',
      workspaceId,
      title: 'Reasoning replay',
    });
    const { runId } = await hostCommand(root, {
      type: 'run.submit',
      input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Count once' }] },
    });
    const result = await until(
      () => hostCommand(root, { type: 'run.query', runId }),
      (run: { status: string }) => ['completed', 'failed', 'cancelled'].includes(run.status),
    );
    expect(result).toMatchObject({ status: 'completed', modelAttempts: 2, toolCallsStarted: 1 });
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[1]!.body).toMatchObject({
      store: false,
      input: expect.arrayContaining([
        reasoning,
        expect.objectContaining({ type: 'function_call_output', call_id: 'call_1' }),
      ]),
    });
    expect(fixture.requests[1]!.raw).not.toContain(privateText);
    const recorded = facts(root);
    expect(JSON.stringify(recorded)).not.toContain(privateText);
    expect(JSON.stringify(recorded)).toContain(String(reasoning.encrypted_content));
    await hostCommand(root, { type: 'host.shutdown' });
    expect(await host.exited).toBe(0);
  } finally {
    if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill();
    await host.exited;
    await fixture.close();
  }
}, 30000);

it('isolates two credentials at two real HTTP endpoints and retains process priority over .env', async () => {
  const first = await modelFixture();
  const second = await modelFixture();
  const root = await mkdtemp(path.resolve('.tmp/m4c1-multi-'));
  await mkdir(path.join(root, '.saturn'));
  const config = path.join(root, '.saturn/config.toml');
  const names = ['SATURN_PROVIDER_REASONING_API_KEY', 'M4C1_OTHER_KEY'];
  const secrets = ['synthetic-first-' + randomUUID(), 'synthetic-second-' + randomUUID()];
  const catalog = parseProviderCatalog({
    version: 1,
    default_profile: 'one',
    profiles: Object.fromEntries(
      [first, second].map((f, i) => [
        i ? 'two' : 'one',
        {
          provider_id: i ? 'second' : 'first',
          revision: '1',
          codec_version: 1,
          base_url: f.baseURL,
          model_id: 'fixed',
          credential_ref: 'env:' + names[i],
          capabilities: f.profile.models.fixed,
        },
      ]),
    ),
  });
  await writeFile(config, formatProviderCatalog(catalog));
  const parent = { ...fixtureProcessEnvironment(), [names[0]!]: secrets[0]!, [names[1]!]: secrets[1]! };
  const env = parent;
  await writeFile(path.join(root, '.env'), names[0] + '=synthetic-file-value\n');
  const children = new Set();
  const host = startHost(root, config, env, children);
  try {
    await host.ready;
    const w = await hostCommand(root, { type: 'workspace.create', rootUri: pathToFileURL(root).href });
    await expect(
      hostCommand(root, { type: 'workspace.create', rootUri: pathToFileURL(root).href }),
    ).rejects.toMatchObject({
      message: 'INVALID_TRANSITION',
      diagnostic: {
        stage: 'protocol',
        safeErrorCode: 'INVALID_TRANSITION',
        diagnosticId: expect.any(String),
      },
    });
    const rejectedSession = await hostCommand(root, {
      type: 'session.create',
      workspaceId: w.workspaceId,
      title: 'transaction rejection',
    });
    const eventCount = facts(root).length;
    const database = new Sqlite(path.join(workspaceDataDir(root), 'runtime.sqlite'));
    const receiptsBefore = database.prepare('SELECT COUNT(*) n FROM command_receipts').get()!.n;
    database.exec(
      "CREATE TRIGGER reject_harness_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT,'synthetic persistence failure'); END",
    );
    try {
      await expect(
        hostCommand(root, {
          type: 'run.submit',
          input: {
            workspaceId: w.workspaceId,
            sessionId: rejectedSession.sessionId,
            content: [{ type: 'text', text: 'OK' }],
          },
        }),
      ).rejects.toMatchObject({
        message: 'STORAGE_UNAVAILABLE',
        diagnostic: { stage: 'protocol', safeErrorCode: 'STORAGE_UNAVAILABLE' },
      });
      expect(database.prepare('SELECT COUNT(*) n FROM command_receipts').get()!.n).toBe(receiptsBefore);
      expect(facts(root)).toHaveLength(eventCount);
    } finally {
      database.exec('DROP TRIGGER reject_harness_receipt');
      database.close();
    }
    for (const profile of ['one', 'two']) {
      const s = await hostCommand(root, {
        type: 'session.create',
        workspaceId: w.workspaceId,
        title: profile,
      });
      const r = await hostCommand(root, {
        type: 'run.submit',
        input: {
          workspaceId: w.workspaceId,
          sessionId: s.sessionId,
          profile,
          content: [{ type: 'text', text: 'OK' }],
        },
      });
      await until(
        () => hostCommand(root, { type: 'run.query', runId: r.runId }),
        (value: { status: string }) => value.status === 'completed',
      );
    }
    expect(first.requests[0]!.headers.authorization).toBe('Bearer ' + secrets[0]);
    expect(second.requests[0]!.headers.authorization).toBe('Bearer ' + secrets[1]);
    const status = await hostCommand(root, { type: 'host.status' });
    for (const secret of secrets) expect(JSON.stringify(status) + host.stderr).not.toContain(secret);
    await hostCommand(root, { type: 'host.shutdown' });
    expect(await host.exited).toBe(0);
    expect(children.size).toBe(0);
  } finally {
    if (host.child.exitCode === null && host.child.signalCode === null) {
      host.child.kill('SIGKILL');
      await host.exited;
    }
    await first.close();
    await second.close();
  }
}, 30000);

it('reports real spawn errors, early Host exit and startup timeout distinctly', async () => {
  const root = await mkdtemp(path.resolve('.tmp/m4c1-startup-'));
  const file = path.join(root, 'invalid.toml');
  await writeFile(file, 'not a catalog');
  const children = new Set();
  const host = startHost(root, file, fixtureProcessEnvironment(), children);
  await expect(host.ready).rejects.toMatchObject({
    message: 'HOST_EARLY_EXIT',
    diagnostic: { stage: 'startup', exitCode: 1, causeCode: 'INVALID_CONFIG' },
  });
  await host.exited;
  const missing = observeHost(
    spawn(path.join(root, 'missing-executable'), [], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }),
    children,
  );
  await expect(missing.ready).rejects.toMatchObject({
    message: 'HOST_SPAWN_ERROR',
    diagnostic: { osCode: 'ENOENT' },
  });
  await missing.exited;
  const waiting = observeHost(
    spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }),
    children,
    10,
  );
  await expect(waiting.ready).rejects.toMatchObject({
    message: 'HOST_START_TIMEOUT',
    diagnostic: { stage: 'startup', timeoutMs: 10 },
  });
  await waiting.exited;
  expect(children.size).toBe(0);
});

it('observes late real HTTP responses until the Run deadline, diagnoses checkpoint misses and preserves cancellation/timeout', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let issued!: () => void;
  const started = new Promise<void>((resolve) => {
    issued = resolve;
  });
  let block = false;
  let releaseBlocked!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releaseBlocked = resolve;
  });
  const f = await modelFixture(async () => {
    issued();
    await (block ? blocked : gate);
    return { response: nativeResponse([textItem('OK')]) };
  });
  const root = await mkdtemp(path.resolve('.tmp/m4c1-observation-'));
  const config = path.join(root, 'catalog.toml');
  await writeFile(
    config,
    formatProviderCatalog(
      parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: f.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:M4C1_TIMING_KEY',
            capabilities: f.profile.models.fixed,
          },
        },
        run_defaults: { wall_time_ms: 10000, model_timeout_ms: 4000 },
      }),
    ),
  );
  const env = { ...fixtureProcessEnvironment(), M4C1_TIMING_KEY: 'synthetic-timing' };
  const children = new Set();
  const host = startHost(root, config, env, children);
  const limits = { wallTimeMs: 10000, modelTimeoutMs: 4000 };
  try {
    await host.ready;
    const w = await hostCommand(root, { type: 'workspace.create', rootUri: pathToFileURL(root).href });
    const submit = async (timeout?: number) => {
      const s = await hostCommand(root, {
        type: 'session.create',
        workspaceId: w.workspaceId,
        title: 'timing',
      });
      return hostCommand(root, {
        type: 'run.submit',
        input: {
          workspaceId: w.workspaceId,
          sessionId: s.sessionId,
          content: [{ type: 'text', text: 'OK' }],
          ...(timeout
            ? {
                config: {
                  limits: {
                    maxModelAttempts: 1,
                    maxToolCalls: 1,
                    maxSteps: 5,
                    maxTotalTokens: 50000,
                    wallTimeMs: 10000,
                    modelTimeoutMs: timeout,
                    toolTimeoutMs: 1000,
                    maxParallelTools: 1,
                  },
                  retry: {
                    modelMaxAttemptsPerCall: 1,
                    toolMaxAttemptsPerCall: 1,
                    baseDelayMs: 10,
                    maxDelayMs: 10,
                  },
                },
              }
            : {}),
        },
      });
    };
    const first = await submit();
    await started;
    const query = () => hostCommand(root, { type: 'run.query', runId: first.runId });
    let finished = false;
    const pending = waitForRun({
      query,
      predicate: (v: { status: string }) => v.status === 'completed',
      host,
      limits,
      pollMs: 5,
    }).then((v: unknown) => {
      finished = true;
      return v;
    });
    // A scaled version of the old 35s/60s window: the response remains gated after the old observation interval.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(finished).toBe(false);
    release();
    expect(await pending).toMatchObject({ status: 'completed' });
    await expect(
      waitForRun({ query, read: () => [], predicate: () => false, host, limits, checkpoint: 'after-apply' }),
    ).rejects.toMatchObject({
      message: 'CHECKPOINT_NOT_REACHED',
      diagnostic: { runStatus: 'completed', checkpoint: 'after-apply' },
    });
    block = true;
    const timed = await submit(100);
    const timedState = await waitForRun({
      query: () => hostCommand(root, { type: 'run.query', runId: timed.runId }),
      predicate: (v: { status: string }) => v.status === 'failed',
      host,
      limits,
    });
    expect(timedState).toMatchObject({ status: 'failed', modelAttempts: 1, reservedTokens: 0 });
    expect(
      facts(root).findLast((e: { event_type: string }) => e.event_type === 'model.failed').payload.error.code,
    ).toBe('timeout');
    const cancelled = await submit();
    await until(
      () => f.requests.length,
      (n: number) => n === 3,
    );
    await hostCommand(root, { type: 'run.cancel', runId: cancelled.runId, reason: 'fixture cancellation' });
    const cancelledState = await waitForRun({
      query: () => hostCommand(root, { type: 'run.query', runId: cancelled.runId }),
      predicate: (v: { status: string }) => v.status === 'cancelled',
      host,
      limits,
    });
    expect(cancelledState).toMatchObject({ status: 'cancelled', reservedTokens: 0 });
    releaseBlocked();
    await hostCommand(root, { type: 'host.shutdown' });
    await host.exited;
    await expect(waitForRun({ query, predicate: () => false, host, limits })).rejects.toMatchObject({
      message: 'HOST_EARLY_EXIT',
      diagnostic: { stage: 'run', exitCode: 0 },
    });
  } finally {
    release();
    releaseBlocked();
    if (host.child.exitCode === null && host.child.signalCode === null) {
      host.child.kill('SIGKILL');
      await host.exited;
    }
    await f.close();
  }
}, 30000);

it('validates summary profile names and rejects injected run bindings', () => {
  invalid({ ...document(), host: { summary_fallback_profile: 'missing' } });
  expect(() =>
    decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID(),
        command: {
          type: 'run.submit',
          input: {
            workspaceId: 'ws',
            sessionId: 'session',
            content: [{ type: 'text', text: 'task' }],
            config: { summaryFallback: {} },
          },
        },
      }),
    ),
  ).toThrow();
});

it.each(['workspace', 'explicit', 'user', 'untrusted-key'] as const)(
  'freezes only trusted summary fallback bindings (%s)',
  async (source) => {
    const root = await mkdtemp(path.resolve('.tmp/summary-route-'));
    const data = path.join(root, '.saturn');
    const home = path.join(root, 'user');
    await Promise.all([mkdir(data), mkdir(home)]);
    const fixture = await modelFixture();
    const original = process.env.SATURN_HOME;
    process.env.SATURN_HOME = home;
    const store = await openSqliteStore({
      filename: path.join(data, 'runtime.sqlite'),
      instanceId: randomUUID(),
    });
    let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
    try {
      const file = path.join(source === 'workspace' ? data : home, 'config.toml');
      const one = { ...base, base_url: fixture.baseURL, capabilities: fixture.profile.models.fixed };
      const two = { ...one, provider_id: 'alternate', credential_ref: 'env:SATURN_TEST_SUMMARY_KEY' };
      const catalog = parseProviderCatalog({
        version: 1,
        default_profile: 'one',
        profiles: { one, two },
        host: { summary_fallback_profile: 'two' },
      });
      const toml = formatProviderCatalog(catalog);
      expect(parseProviderToml(toml).summaryFallbackProfile).toBe('two');
      await writeFile(file, toml);
      await writeFile(
        path.join(root, '.env'),
        'M4C_FIXTURE_KEY=fixture-main\nSATURN_TEST_SUMMARY_KEY=workspace-override\n',
      );
      if (source !== 'untrusted-key')
        await writeFile(path.join(home, '.env'), 'SATURN_TEST_SUMMARY_KEY=trusted-credential\n');
      const options = source === 'explicit' ? { configFile: file } : {};
      host = await composeRuntime(store, root, options);
      const task = await createWorkspaceSessionAndSubmit(host, root, {
        title: 'summary policy',
        prompt: 'OK',
      });
      expect((await waitForRunTerminal(store, task.runId)).status).toBe('completed');
      const frozen = (await store.environmentReader.load(task.runId)).config;
      expect(frozen.model.providerId).toBe('fixture');
      if (source === 'workspace' || source === 'untrusted-key')
        expect(frozen.summaryFallback).toBeUndefined();
      else {
        expect(frozen.summaryFallback).toMatchObject({
          model: { providerSnapshot: frozen.model.providerSnapshot, providerId: 'alternate' },
          binding: { profileId: 'alternate' },
        });
        expect(frozen.summaryFallback?.binding).not.toEqual(frozen.providerBinding);
        const secondary = (await sendHostCmd(host, {
          type: 'session.create',
          workspaceId: task.workspaceId,
          title: 'secondary',
        })) as { sessionId: SessionId };
        const { runId } = (await sendHostCmd(host, {
          type: 'run.submit',
          input: {
            workspaceId: task.workspaceId,
            sessionId: secondary.sessionId,
            profile: 'two',
            content: [{ type: 'text', text: 'OK' }],
          },
        })) as { runId: RunId };
        expect((await waitForRunTerminal(store, runId)).status).toBe('completed');
        expect(fixture.requests.at(-1)?.headers.authorization).toBe('Bearer trusted-credential');
      }
      expect(JSON.stringify(frozen)).not.toContain('trusted-credential');
    } finally {
      if (original === undefined) delete process.env.SATURN_HOME;
      else process.env.SATURN_HOME = original;
      await host?.close();
      await store.close();
      await fixture.close();
    }
  },
  20000,
);
