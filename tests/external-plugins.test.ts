import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CommandId, HostCommand, RunId, SessionId, TurnId, WorkspaceId } from '@saturn-universe/core';
import { SATURN_PLUGIN_SDK_VERSION } from '@saturn-universe/plugin-sdk';
import { openSqliteStore } from '@saturn-universe/storage';
import { expect, it, vi } from 'vitest';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { fixtureProcessEnvironment } from './fixtures/fixture-server.js';
import { callItem, modelFixture, nativeResponse } from './fixtures/responses-fixtures.js';

const identity = { id: 'external-read', version: '1.2.0', kind: 'saturn-registrar' };
const tool = { name: 'external_lookup', version: '1', source: { kind: 'plugin', sourceId: identity.id } };
const contextProvider = { id: 'external-context', version: '1' };
const hook = { id: `plugin:${identity.id}:format`, version: identity.version };
const pluginSummary = [{ ...identity, status: 'active' }];
const config = { prompt: 'Prompt registered by the external plugin.', secret: 'fixture-private-config' };
const entry = './plugins/demo/lookup.mjs';
const release = process.env.SATURN_TEST_RELEASE;
const { fixtureEntrypoint, invokeCli } = await import(
  pathToFileURL(path.resolve('tests/fixtures/cli-process-fixture.mjs')).href
);
const { observeHost } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-observer.mjs')).href
);

async function setup(processScenario = false, isolated = false) {
  const directory = await mkdtemp(
    processScenario ? path.join(tmpdir(), 'saturn-ep-') : path.resolve('.tmp/external-plugins-'),
  );
  const root = path.join(directory, 'workspace');
  const home = path.join(directory, 'saturn-home');
  const pluginRoot = path.dirname(path.resolve(home, entry));
  await mkdir(root);
  await mkdir(pluginRoot, { recursive: true });
  await writeFile(
    path.join(pluginRoot, 'package.json'),
    JSON.stringify(
      processScenario
        ? {}
        : { peerDependencies: { '@saturn-universe/plugin-sdk': `^${SATURN_PLUGIN_SDK_VERSION}` } },
    ),
  );
  if (isolated)
    await writeFile(
      path.join(pluginRoot, 'isolated.mjs'),
      `
    export default { async invoke(){
      if (process.env.SATURN_EXTERNAL_PLUGIN_TEST_KEY) throw new Error('Host key present');
      return {effect:'none',outcome:{status:'success',content:[{type:'text',text:'raw fixture value'}]}};
    }};
  `,
    );
  await writeFile(
    path.resolve(home, entry),
    `
    ${processScenario ? '' : "import { defineSaturnPlugin } from '@saturn-universe/plugin-sdk';"}
    export default ${processScenario ? '' : 'defineSaturnPlugin('}{
      ...${JSON.stringify(identity)}, apiVersion: 1,
      setup(api, config) {
        api.registerTool({
          ...${JSON.stringify(tool)}, description: 'Read a fixture value',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          effects: 'read', supportsIdempotencyKey: true, supportsReconcile: false,
          concurrency: 'parallel', timeoutMs: ${isolated ? 5000 : 1000},
        }, ${
          isolated
            ? "api.defineIsolatedTool({entry:new URL('./isolated.mjs',import.meta.url).href,timeoutMs:4000})"
            : `{ invoke: async () => ({
          effect: 'none', outcome: { status: 'success', content: [{ type: 'text', text: 'raw fixture value' }] },
        }) }`
        });
        api.registerContextProvider({
          ...${JSON.stringify(contextProvider)}, phase: 'extensions', priority: 0, timeoutMs: 1000, required: true,
          async collect() {
            return {
              providerId: this.id, version: this.version, background: [], tools: [], relevantTurnIds: [],
              prompt: [{ id: this.id, source: this.id, priority: 0, authority: 'configured_instruction', text: config.prompt, required: true }],
            };
          },
        });
        api.registerHook({
          id: 'format',
          formatToolResult: (_, text) => text.replace('raw fixture value', 'formatted fixture value'),
        });
      },
    }${processScenario ? '' : ')'};
  `,
  );
  const fixture = await modelFixture((_, index) => ({
    response: nativeResponse(index === 0 ? [callItem(tool.name)] : undefined),
  }));
  const configFile = path.join(home, 'config.toml');
  async function configure(enabled?: boolean, filename = configFile, pluginEntry = entry) {
    await writeFile(
      filename,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'fixture',
          profiles: {
            fixture: {
              provider_id: 'fixture',
              revision: '1',
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: 'fixed',
              credential_ref: 'env:SATURN_EXTERNAL_PLUGIN_TEST_KEY',
              capabilities: { ...fixture.profile.models.fixed, streaming: false },
            },
          },
          ...(enabled === undefined
            ? {}
            : {
                modes: {
                  'default@1': {
                    plugins: {
                      [identity.id]: {
                        enabled,
                        entry: pluginEntry,
                        config,
                        allowed_tools: [tool.name],
                      },
                    },
                  },
                },
              }),
        }),
      ),
    );
  }
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
  let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
  async function stop() {
    try {
      await host?.close();
    } finally {
      host = undefined;
      await store?.close();
      store = undefined;
    }
  }
  async function start() {
    store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
    host = await composeRuntime(store, root, { configFile });
    await host.recover();
  }
  function send(command: HostCommand) {
    return host!.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    });
  }
  async function submit() {
    const { workspaceId } = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'External plugin' })) as {
      sessionId: SessionId;
    };
    return (await send({
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId,
        permissionMode: 'default',
        content: [{ type: 'text', text: 'Look up a value.' }],
      },
    })) as { runId: RunId; turnId: TurnId };
  }
  return {
    root,
    home,
    directory,
    pluginRoot,
    configFile,
    fixture,
    configure,
    start,
    stop,
    send,
    submit,
    get store() {
      return store!;
    },
    get status() {
      return host!.status;
    },
    waitFor: (runId: RunId, status: string) =>
      expect.poll(async () => (await store!.stateReader.run(runId)).status, { timeout: 8000 }).toBe(status),
    async close() {
      try {
        await stop();
      } finally {
        vi.unstubAllEnvs();
        await fixture.close();
        if (processScenario) await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

it.skipIf(Boolean(release)).each(['approve', 'restart', 'isolated'] as const)(
  'persists external tool, context and hook bindings through %s',
  async (action) => {
    const f = await setup(false, action === 'isolated');
    try {
      vi.stubEnv('SATURN_HOME', f.home);
      vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
      vi.stubEnv('SATURN_EXTERNAL_PLUGIN_TEST_KEY', 'fixture-only-key');
      await f.configure(true);
      await f.start();
      expect(f.status.plugins).toEqual(pluginSummary);
      expect(JSON.stringify(f.status)).not.toContain(config.secret);
      const { runId, turnId } = await f.submit();
      await f.waitFor(runId, 'paused');
      const [call] = await f.store.toolReader.pending(turnId);
      expect(call?.approval?.status).toBe('pending');
      expect(f.fixture.requests).toHaveLength(1);
      const { config: runConfig } = await f.store.environmentReader.load(runId);
      expect(runConfig.pluginBindings).toMatchObject({
        tools: expect.arrayContaining([expect.objectContaining(tool)]),
        contextProviders: expect.arrayContaining([contextProvider]),
        hooks: [hook],
      });
      expect(f.fixture.requests[0]?.body).toMatchObject({
        instructions: expect.stringContaining(config.prompt),
        tools: expect.arrayContaining([expect.objectContaining({ name: tool.name })]),
      });
      if (action === 'restart') {
        await f.stop();
        await f.configure(false);
        await f.start();
        expect(f.status.plugins).toEqual([]);
        await expect
          .poll(async () => (await f.store.stateReader.run(runId)).pluginBlock)
          .toMatchObject({
            code: 'PLUGIN_VERSION_UNAVAILABLE',
            message: expect.stringContaining(`${tool.name}@${tool.version}`),
          });
        expect(await f.store.toolReader.read(call!.call.id)).toEqual(call);
        expect((await f.store.environmentReader.load(runId)).config.pluginBindings).toEqual(
          runConfig.pluginBindings,
        );
        await expect(f.send({ type: 'run.resume', runId })).rejects.toMatchObject({
          code: 'PLUGIN_VERSION_UNAVAILABLE',
        });
        expect(f.fixture.requests).toHaveLength(1);
        return;
      }
      await f.send({
        type: 'tool.approval.resolve',
        decision: {
          approvalId: call!.approval!.request.approvalId,
          toolCallId: call!.call.id,
          approved: true,
          decidedBy: 'test',
          decidedAt: new Date().toISOString(),
          reason: 'Approved the configured external read',
        },
      });
      await f.waitFor(runId, 'completed');
      expect(await f.store.toolReader.read(call!.call.id)).toMatchObject({
        status: 'settled',
        approval: { status: 'approved' },
        result: {
          effect: 'none',
          outcome: { status: 'success', content: [{ type: 'text', text: 'raw fixture value' }] },
        },
      });
      expect(f.fixture.requests).toHaveLength(2);
      expect(f.fixture.requests[1]!.body.input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'function_call_output',
            output: expect.stringContaining('formatted fixture value'),
          }),
        ]),
      );
    } finally {
      await f.close();
    }
  },
  20000,
);

type Fixture = Awaited<ReturnType<typeof setup>>;

function launchHost(f: Fixture, root = f.root) {
  const env = fixtureProcessEnvironment({
    ...process.env,
    NODE_PATH: undefined,
    SATURN_HOME: f.home,
    SATURN_EXTERNAL_PLUGIN_TEST_KEY: 'fixture-only-key',
  });
  const child = spawn(process.execPath, [...fixtureEntrypoint('host', env), root], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const host = observeHost(child, new Set());
  return {
    host,
    async ready() {
      await host.ready.catch((error: Error) => {
        throw new Error(host.stderr.trim() || error.message, { cause: error });
      });
    },
    async cli(...args: string[]) {
      const result = await invokeCli(root, args, env, true, root);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.frames.at(-1)).toMatchObject({ ok: true });
      return result.frames.at(-1).result;
    },
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await host.exited;
    },
  };
}

async function diagnostics(root: string, home: string) {
  const contents = await readFile(
    path.join(workspaceDataDir(root, { SATURN_HOME: home }), 'host-diagnostics.jsonl'),
    'utf8',
  );
  return contents
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

async function hostReadyMs(root: string, home: string): Promise<number> {
  const ready = (await diagnostics(root, home)).filter((record) => record.msg === 'Host ready');
  expect(ready).toHaveLength(1);
  const { hostReadyMs } = ready[0];
  expect(Number.isInteger(hostReadyMs)).toBe(true);
  expect(hostReadyMs).toBeGreaterThan(0);
  return hostReadyMs;
}

it('cold starts with and without a dependency-free external registrar and approves its tool via CLI', async () => {
  const f = await setup(true);
  try {
    await f.configure();
    const baselineRoot = path.join(f.directory, 'baseline');
    await mkdir(baselineRoot);
    const baseline = launchHost(f, baselineRoot);
    try {
      await baseline.ready();
      expect((await baseline.cli('status')).plugins).toEqual([]);
      await baseline.cli('shutdown');
      expect(await baseline.host.exited).toBe(0);
    } finally {
      await baseline.close();
    }

    await f.configure(true);
    const trusted = launchHost(f);
    try {
      await trusted.ready();
      const status = await trusted.cli('status');
      expect(status).toMatchObject({
        configSource: 'user',
        plugins: pluginSummary,
      });
      expect(JSON.stringify(status)).not.toContain(config.secret);
      expect(JSON.stringify(status)).not.toContain('lookup.mjs');

      const { runId } = await trusted.cli('submit', '--text', 'Look up a value.');
      const attach = () =>
        trusted.cli('attach', runId, '--reconnect', '--poll-ms', '30', '--timeout-ms', '20000');
      expect(await attach()).toMatchObject({ status: 'paused', pauseReason: 'approval' });
      const [pending] = (await trusted.cli('query', runId)).tools;
      expect(pending).toMatchObject({ approval: { status: 'pending' } });
      expect(f.fixture.requests).toHaveLength(1);
      expect(f.fixture.requests[0]!.body.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: tool.name })]),
      );
      expect(JSON.stringify(f.fixture.requests[0]!.body)).toContain(config.prompt);
      await trusted.cli(
        'approval',
        runId,
        '--tool-call',
        pending.call.id,
        '--approval',
        pending.approval.request.approvalId,
        '--approve',
      );
      expect(await attach()).toMatchObject({ status: 'completed' });
      expect((await trusted.cli('query', runId)).tools).toEqual([
        expect.objectContaining({
          status: 'settled',
          approval: expect.objectContaining({
            status: 'approved',
            decision: expect.objectContaining({ approved: true }),
          }),
          result: expect.objectContaining({
            outcome: { status: 'success', content: [{ type: 'text', text: 'raw fixture value' }] },
          }),
        }),
      ]);
      expect(f.fixture.requests).toHaveLength(2);
      expect(JSON.stringify(f.fixture.requests[1]!.body.input)).toContain('formatted fixture value');
      await trusted.cli('shutdown');
      expect(await trusted.host.exited).toBe(0);

      const timings = {
        baseline: await hostReadyMs(baselineRoot, f.home),
        trustedExternalPlugin: await hostReadyMs(f.root, f.home),
      };
      const report = process.env.SATURN_TEST_HOST_READY_REPORT;
      if (report) await writeFile(report, JSON.stringify(timings));
    } finally {
      await trusted.close();
    }
  } finally {
    await f.close();
  }
}, 60000);

it('rejects a workspace config before executing its external plugin', async () => {
  const f = await setup(true);
  const marker = path.join(f.directory, 'untrusted-ran');
  const workspaceConfig = path.join(f.root, '.saturn');
  try {
    await mkdir(workspaceConfig);
    await writeFile(
      path.join(workspaceConfig, 'untrusted.mjs'),
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(marker)}, 'executed');
      export default { ...${JSON.stringify(identity)}, apiVersion: 1, setup() {} };
    `,
    );
    await f.configure(true, path.join(workspaceConfig, 'config.toml'), './untrusted.mjs');
    const { host, close } = launchHost(f);
    try {
      await expect(host.ready).rejects.toThrow('HOST_EARLY_EXIT');
      expect(await host.exited).toBe(1);
      expect(JSON.parse(host.stderr.trim().split('\n').at(-1)!)).toMatchObject({
        error: 'PLUGIN_TRUST_REQUIRED',
      });
      expect(await diagnostics(f.root, f.home)).toContainEqual(
        expect.objectContaining({
          code: 'PLUGIN_TRUST_REQUIRED',
          configSource: 'workspace',
          pluginId: identity.id,
        }),
      );
      await expect(readFile(marker)).rejects.toHaveProperty('code', 'ENOENT');
    } finally {
      await close();
    }
  } finally {
    await f.close();
  }
}, 20000);

it('shares linked SDK and Cordis packages and refuses a nested Cordis copy', async () => {
  const f = await setup(true);
  const nodeModules = await realpath(path.resolve(release ?? '.', 'node_modules'));
  const sdk = path.join(nodeModules, '@saturn-universe/plugin-sdk');
  const cordis = release
    ? path.join(nodeModules, '@deepseek-ai/cordis')
    : path.dirname(
        createRequire(path.resolve('apps/runtime-host/package.json')).resolve(
          '@deepseek-ai/cordis/package.json',
        ),
      );
  const marker = path.join(f.directory, 'direct-import');
  const direct = `
    import { writeFileSync } from 'node:fs';
    import { Context } from '@deepseek-ai/cordis';
    import { defineCordisPlugin, SATURN_PLUGIN_SDK_VERSION, SUPPORTED_CORDIS_VERSION } from '@saturn-universe/plugin-sdk';
    writeFileSync(${JSON.stringify(marker)}, 'imported');
    export default defineCordisPlugin({
      id: ${JSON.stringify(identity.id)}, version: ${JSON.stringify(identity.version)},
      sdkVersion: SATURN_PLUGIN_SDK_VERSION, cordisVersion: SUPPORTED_CORDIS_VERSION,
      cordisContextClass: Context, plugin: { apply() {} },
    });
  `;
  try {
    for (const [name, target] of [
      ['@saturn-universe/plugin-sdk', sdk],
      ['@deepseek-ai/cordis', cordis],
    ] as const) {
      const link = path.join(f.pluginRoot, 'node_modules', name);
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(target, link, 'junction');
    }
    await writeFile(path.join(f.pluginRoot, 'direct.mjs'), direct);
    await f.configure(true, f.configFile, './plugins/demo/direct.mjs');
    const shared = launchHost(f);
    try {
      await shared.ready();
      expect((await shared.cli('status')).plugins).toEqual([{ ...pluginSummary[0], kind: 'cordis' }]);
      expect(await readFile(marker, 'utf8')).toBe('imported');
      await shared.cli('shutdown');
      expect(await shared.host.exited).toBe(0);
    } finally {
      await shared.close();
    }

    await rm(marker);
    const nested = path.join(f.pluginRoot, 'nested');
    const copy = path.join(nested, 'node_modules/@deepseek-ai/cordis');
    await mkdir(path.dirname(copy), { recursive: true });
    await cp(cordis, copy, { recursive: true });
    await writeFile(path.join(nested, 'direct.mjs'), direct);
    await f.configure(true, f.configFile, './plugins/demo/nested/direct.mjs');
    const duplicate = launchHost(f);
    try {
      await expect(duplicate.host.ready).rejects.toThrow('HOST_EARLY_EXIT');
      expect(await duplicate.host.exited).toBe(1);
      expect(JSON.parse(duplicate.host.stderr.trim().split('\n').at(-1)!)).toMatchObject({
        error: 'PLUGIN_CORDIS_INSTANCE_MISMATCH',
      });
      await expect(readFile(marker)).rejects.toHaveProperty('code', 'ENOENT');
    } finally {
      await duplicate.close();
    }
  } finally {
    await f.close();
  }
}, 30000);
