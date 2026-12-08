import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  CommandId,
  HostCommand,
  ModelRef,
  RunId,
  SessionId,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { afterEach, expect, it, vi } from 'vitest';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import type { RequiredHostPlugin } from '../apps/runtime-host/src/cordis/required-host-plugin.js';
import * as envProbe from '../apps/runtime-host/src/env-probe.js';
import {
  formatProviderCatalog,
  parseProviderCatalog,
  resolveRunDefaults,
} from '../apps/runtime-host/src/provider-catalog.js';
import { callItem, streamingCapabilities, nativeResponse } from './fixtures/responses-fixtures.js';

const pluginId = 'reload-fixture';
const toolName = 'reload_read';
const profileId = 'plugin-profile';
const model = (version: string): ModelRef => ({
  providerId: profileId,
  modelId: 'fixed',
  profileRef: profileId + '@' + version,
});
const capabilities = { ...streamingCapabilities, streaming: false };
const toolReply = () => nativeResponse([callItem(toolName)]);
const generation = (version: string, status: 'active' | 'draining') => ({
  id: pluginId,
  version,
  kind: 'saturn-registrar',
  status,
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function fixture(
  reply: (index: number, body: Record<string, unknown>) => FixtureResponse | Promise<FixtureResponse>,
  { scoped = false, timeoutMs = 3000, unknown = false } = {},
) {
  const root = await mkdtemp(path.resolve('.tmp/hot-reload-'));
  const home = path.join(root, 'home');
  await mkdir(home);
  await writeFile(path.join(home, 'package.json'), '{}');
  const marker = path.join(home, 'lifecycle');
  const configFile = path.join(home, 'config.toml');
  const defaultProfile = {
    provider_id: 'fixture',
    revision: '1',
    codec_version: 1,
    base_url: 'http://reload.invalid/v1',
    model_id: 'fixed',
    credential_ref: 'env:SATURN_RELOAD_TEST_KEY',
    capabilities,
  };
  const pluginProfile = {
    id: profileId,
    protocol: 'openai-responses',
    baseURL: defaultProfile.base_url,
    apiKeyRef: defaultProfile.credential_ref,
    credentialScopeRef: 'reload-tests',
    headers: {},
    codecId: 'saturn-responses',
    codecVersion: 1,
    models: { fixed: capabilities },
  };
  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  vi.stubEnv('SATURN_RELOAD_TEST_KEY', 'test-only-key');
  vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
    platform: process.platform,
    arch: process.arch,
    pathSep: path.sep,
    workspaceRoot: root,
    availableReadonlyCommands: [],
    missingReadonlyCommands: [],
    availableRuntimes: [],
  });
  vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValue({
    workspaceEntries: [],
    isGitRepo: false,
  });
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body)) as Record<string, unknown>;
      requests.push(body);
      return Response.json(await reply(requests.length - 1, body));
    }),
  );

  async function configure(filename = configFile, enabled = true, entry = './index.mjs') {
    await writeFile(
      filename,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'default',
          profiles: { default: defaultProfile },
          modes: {
            'default@1': {
              ...(unknown ? { retry: { tool_outcome_policy: 'manual_review' } } : {}),
              plugins: {
                [pluginId]: {
                  enabled,
                  entry,
                  config: { marker, privateValue: 'private fixture config' },
                  allowed_tools: [toolName],
                },
              },
            },
            'reload-only@1': {
              instructions: 'Use the named fixture tool.',
              allowed_tools: [toolName],
              plugins: {
                [pluginId]: {
                  enabled,
                  entry,
                  config: { marker, privateValue: 'private fixture config' },
                  allowed_tools: [toolName],
                },
              },
            },
          },
          ...(scoped ? { workspace_tools: true } : {}),
        }),
      ),
    );
  }
  async function writePlugin(
    version: string,
    { toolVersion = version, fail = '', unknown = false, apiVersion = 1 } = {},
  ) {
    await writeFile(
      path.join(home, 'implementation.mjs'),
      [
        "import { appendFileSync } from 'node:fs';",
        'const version = ' + JSON.stringify(version) + ';',
        'export default {',
        '  id: ' +
          JSON.stringify(pluginId) +
          ", kind: 'saturn-registrar', version, apiVersion: " +
          apiVersion +
          ',',
        '  async setup(api, { marker }) {',
        '    const log = (event) => appendFileSync(marker, event + ":" + version + String.fromCharCode(10));',
        '    log("setup");',
        '    api.onDispose(() => log("first"));',
        '    api.registerTool(' +
          JSON.stringify({
            name: toolName,
            version: toolVersion,
            description: 'fixture tool v' + version,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            source: { kind: 'plugin', sourceId: pluginId },
            effects: unknown ? 'non_idempotent_write' : 'read',
            supportsIdempotencyKey: !unknown,
            supportsReconcile: false,
            concurrency: unknown ? 'serial_per_run' : 'parallel',
            timeoutMs: 1000,
          }) +
          ', { async invoke() {',
        '      log("invoke");',
        unknown
          ? '      return { outcome: { status: "error", error: { code: "UNKNOWN", message: "fixture unknown", retryable: false } }, effect: "unknown" };'
          : '      return { outcome: { status: "success", content: [{ type: "text", text: "result v" + version }] }, effect: "none" };',
        '    }}' + (scoped ? ', { scope: { kind: "role", roles: ["worker"] } }' : '') + ');',
        ...(scoped
          ? []
          : [
              '    api.registerModelProfile({ ...' +
                JSON.stringify(pluginProfile) +
                ', revision: version });',
            ]),
        '    api.registerContextProvider({ id: "reload-context", version, phase: "extensions", priority: 0, required: true, timeoutMs: 1000,',
        '      async collect() { return { providerId: "reload-context", version, background: [], tools: [], relevantTurnIds: [],',
        '        prompt: [{ id: "reload-prompt", source: "reload-context", priority: 0, authority: "configured_instruction", text: "prompt v" + version, required: true }]',
        '      }; }',
        '    }' + (scoped ? ', { scope: { kind: "role", roles: ["worker"] } }' : '') + ');',
        '    api.registerHook({ id: "format", formatToolResult() { return "formatted v" + version; } }' +
          (scoped ? ', { scope: { kind: "role", roles: ["worker"] } }' : '') +
          ');',
        '    api.onDispose(() => log("last"));',
        fail,
        '  }',
        '};',
      ].join('\n'),
    );
  }
  await writeFile(path.join(home, 'index.mjs'), 'export { default } from "./implementation.mjs";');
  await configure();
  await writePlugin('1', { unknown });
  const store = await openSqliteStore({ filename: path.join(root, 'runs.sqlite'), instanceId: randomUUID() });
  const diagnostics: string[] = [];
  let services!: Parameters<RequiredHostPlugin['apply']>[0];
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
  const send = (command: HostCommand) =>
    host!.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    });
  try {
    host = await composeRuntime(
      store,
      root,
      {
        hostPluginTimeoutMs: timeoutMs,
        hostPlugins: [
          {
            name: 'reload-fixture-observer',
            inject: ['saturnTools', 'saturnModel', 'saturnContext', 'saturnHooks'],
            apply(ctx) {
              services = ctx;
            },
          },
        ],
      },
      {
        write: (diagnostic) => diagnostics.push(diagnostic),
      },
    );
    const { workspaceId } = (await send({ type: 'workspace.create', rootUri: pathToFileURL(root).href })) as {
      workspaceId: WorkspaceId;
    };
    let nextSession = 0;
    async function submit(input: Partial<Extract<HostCommand, { type: 'run.submit' }>['input']> = {}) {
      const { sessionId } = (await send({
        type: 'session.create',
        workspaceId,
        title: 'reload ' + ++nextSession,
      })) as { sessionId: SessionId };
      return (await send({
        type: 'run.submit',
        input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Read once' }], ...input },
      })) as { runId: RunId; turnId: TurnId };
    }
    return {
      root,
      home,
      store,
      host,
      services,
      send,
      submit,
      writePlugin,
      configure,
      requests,
      diagnostics,
      log: async () => (await readFile(marker, 'utf8')).trim().split('\n'),
      state: (runId: RunId, status: string) =>
        expect.poll(async () => (await store.stateReader.run(runId)).status, { timeout: 8000 }).toBe(status),
      async approve(turnId: TurnId, resume = true) {
        const [call] = await store.toolReader.pending(turnId);
        const { approvalId } = call!.approval!.request;
        await send({
          type: 'tool.approval.resolve',
          resume,
          decision: {
            approvalId,
            toolCallId: call!.call.id,
            approved: true,
            reason: 'Fixture approved the call',
            decidedAt: new Date().toISOString(),
            decidedBy: 'test',
          },
        });
        return call!.call.id;
      },
      async close() {
        try {
          await host!.close();
        } finally {
          await store.close();
        }
      },
    };
  } catch (error) {
    try {
      await host?.close();
    } finally {
      await store.close();
    }
    throw error;
  }
}
type FixtureResponse = ReturnType<typeof nativeResponse>;

it('publishes v2 for a new Run while an approved v1 call and its Run keep the original implementation', async () => {
  const f = await fixture((index) => (index < 2 ? toolReply() : nativeResponse()));
  try {
    expect(f.host.status.plugins).toEqual([generation('1', 'active')]);
    const a = await f.submit({ model: model('1'), permissionMode: 'default' });
    await f.state(a.runId, 'paused');
    const call = await f.approve(a.turnId, false);
    expect(await f.store.toolReader.read(call)).toMatchObject({ approval: { status: 'approved' } });
    await f.writePlugin('2');
    expect(await f.host.reloadPlugins()).toEqual([generation('2', 'active'), generation('1', 'draining')]);
    expect(await f.log()).toEqual(['setup:1', 'setup:2']);
    const b = await f.submit({ model: model('2'), permissionMode: 'full' });
    await f.state(b.runId, 'completed');
    expect((await f.store.environmentReader.load(b.runId)).config.pluginBindings).toMatchObject({
      modelProvider: { profileRef: model('2').profileRef },
      tools: expect.arrayContaining([expect.objectContaining({ name: toolName, version: '2' })]),
    });
    expect(f.requests[1]?.instructions).toEqual(expect.stringContaining('prompt v2'));
    expect(JSON.stringify(f.requests[2]?.input)).toContain('formatted v2');

    await f.send({ type: 'run.resume', runId: a.runId });
    await f.state(a.runId, 'completed');
    expect(await f.store.toolReader.read(call)).toMatchObject({
      status: 'settled',
      result: { outcome: { content: [{ text: 'result v1' }] } },
    });
    expect(JSON.stringify(f.requests[3]?.input)).toContain('formatted v1');
    await expect.poll(() => f.host.pluginGenerations()).toEqual([generation('2', 'active')]);
    expect(await f.log()).toEqual(['setup:1', 'setup:2', 'invoke:2', 'invoke:1', 'last:1', 'first:1']);
    expect(f.diagnostics.some((line) => line.includes('PLUGIN_GENERATION_RELEASED'))).toBe(true);
    await expect(f.services.saturnTools.registry.resolve(toolName, '1')).rejects.toMatchObject({
      code: 'TOOL_UNAVAILABLE',
    });
    expect(() => f.services.saturnModel.providers.resolve(model('1'))).toThrow();
    expect(() => f.services.saturnContext.resolveProvider('reload-context', '1')).toThrow(
      'Context provider reload-context@1 is unavailable',
    );
    expect(() =>
      f.services.saturnHooks.resolve({ id: 'plugin:reload-fixture:format', version: '1' }),
    ).toThrow('Hook plugin:reload-fixture:format@1 is unavailable');
    await expect(f.submit({ model: model('1') })).rejects.toMatchObject({ code: 'PLUGIN_INACTIVE' });
  } finally {
    await f.close();
  }
});

it('keeps admission-time worker bindings through attachment and execution after reload', async () => {
  const started = gate();
  const unblock = gate();
  const workerStarted = gate();
  const unblockWorker = gate();
  let requestedWorkerTool = false;
  const f = await fixture(
    async (index, body) => {
      if (index === 0) {
        started.resolve();
        await unblock.promise;
        return nativeResponse([
          callItem(
            'spawn_team',
            JSON.stringify({
              reason: 'Check old worker bindings',
              members: [{ id: 'helper', parent: 'main', task: 'Read once' }],
            }),
            'spawn',
          ),
        ]);
      }
      if (!requestedWorkerTool && (body.tools as { name: string }[]).some(({ name }) => name === toolName)) {
        requestedWorkerTool = true;
        workerStarted.resolve();
        await unblockWorker.promise;
        return toolReply();
      }
      return nativeResponse();
    },
    { scoped: true },
  );
  try {
    const a = await f.submit({ permissionMode: 'full' });
    await expect.poll(() => f.requests.length).toBe(1);
    await started.promise;
    const { config } = await f.store.environmentReader.load(a.runId);
    expect(config.pluginBindings?.tools.some(({ name }) => name === toolName)).toBe(false);
    expect(config.pluginBindings?.derived).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'worker',
          bindings: expect.objectContaining({
            tools: expect.arrayContaining([
              expect.objectContaining({ name: toolName, version: '1', scopeKey: 'role:worker' }),
            ]),
          }),
        }),
      ]),
    );
    await f.writePlugin('2');
    expect(await f.host.reloadPlugin(pluginId)).toEqual([
      generation('2', 'active'),
      generation('1', 'draining'),
    ]);
    expect(await f.log()).toEqual(['setup:1', 'setup:2']);
    unblock.resolve();
    await expect.poll(async () => (await f.store.stateReader.ownedAgentSessions(a.runId)).length).toBe(1);
    const [worker] = await f.store.stateReader.ownedAgentSessions(a.runId);
    expect((await f.store.environmentReader.load(a.runId, worker!.id)).config.pluginBindings?.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: toolName, version: '1' })]),
    );
    await expect.poll(() => requestedWorkerTool).toBe(true);
    await workerStarted.promise;
    expect(await f.host.drainPlugins()).toEqual([generation('2', 'active'), generation('1', 'draining')]);
    unblockWorker.resolve();
    await f.state(a.runId, 'completed');
    await expect.poll(() => f.host.pluginGenerations()).toEqual([generation('2', 'active')]);
    expect(await f.log()).toContain('invoke:1');
  } finally {
    unblock.resolve();
    unblockWorker.resolve();
    await f.close();
  }
});

it('keeps a terminal Run’s unknown tool version until reconciliation commits', async () => {
  const f = await fixture(() => toolReply(), { unknown: true });
  try {
    const a = await f.submit({ permissionMode: 'default' });
    await f.state(a.runId, 'paused');
    const callId = await f.approve(a.turnId);
    await expect.poll(async () => (await f.store.toolReader.read(callId)).status).toBe('outcome_unknown');
    await f.state(a.runId, 'paused');
    await f.send({ type: 'run.cancel', runId: a.runId, reason: 'Stop while the tool outcome is unknown' });
    await f.state(a.runId, 'cancelled');
    await f.writePlugin('2');
    expect(await f.host.reloadPlugin(pluginId)).toEqual([
      generation('2', 'active'),
      generation('1', 'draining'),
    ]);
    expect(await f.log()).toEqual(['setup:1', 'invoke:1', 'setup:2']);
    await f.send({
      type: 'tool.reconcile',
      toolCallId: callId,
      decision: { kind: 'not_applied', evidenceRef: 'local fixture verified no side effect' },
    });
    expect((await f.store.toolReader.read(callId)).status).toBe('settled');
    await expect.poll(() => f.host.pluginGenerations()).toEqual([generation('2', 'active')]);
    expect(await f.log()).toEqual(['setup:1', 'invoke:1', 'setup:2', 'last:1', 'first:1']);
  } finally {
    await f.close();
  }
});

it('retains an unconsumed checkpoint and then transfers its dependency to the continuation', async () => {
  const f = await fixture((index) => (index === 0 ? toolReply() : nativeResponse()));
  try {
    const { limits } = resolveRunDefaults(model('1'));
    const a = await f.submit({
      model: model('1'),
      permissionMode: 'full',
      config: { limits: { ...limits, maxModelAttempts: 1 } },
    });
    await f.state(a.runId, 'failed');
    expect((await f.store.receipt('run:' + a.runId + ':terminal'))?.events[0]).toMatchObject({
      type: 'run.failed',
      payload: { error: { checkpoint: { sourceRunId: a.runId } } },
    });
    await f.writePlugin('2');
    await f.host.reloadPlugin(pluginId);
    expect(await f.host.drainPlugins()).toEqual([generation('2', 'active'), generation('1', 'draining')]);
    expect(await f.log()).not.toContain('last:1');
    const next = (await f.send({ type: 'run.resume', runId: a.runId })) as { runId: RunId };
    expect((await f.store.environmentReader.load(next.runId)).config).toMatchObject({
      checkpoint: { sourceRunId: a.runId },
      model: model('1'),
    });
    await f.state(next.runId, 'completed');
    await expect.poll(() => f.host.pluginGenerations()).toEqual([generation('2', 'active')]);
  } finally {
    await f.close();
  }
});

it.each([true, false])(
  'deactivates immediately for admission with an outstanding Run = %s',
  async (outstanding) => {
    const f = await fixture((index) => (outstanding && index === 0 ? toolReply() : nativeResponse()));
    try {
      const a = outstanding ? await f.submit({ permissionMode: 'default' }) : undefined;
      if (a) await f.state(a.runId, 'paused');
      expect(await f.host.deactivatePlugin(pluginId)).toEqual(a ? [generation('1', 'draining')] : []);
      expect(await f.log()).toEqual(a ? ['setup:1'] : ['setup:1', 'last:1', 'first:1']);
      await expect(f.submit({ model: model('1') })).rejects.toMatchObject({ code: 'PLUGIN_INACTIVE' });
      await expect(f.submit({ config: { modeRef: 'reload-only@1' } })).rejects.toMatchObject({
        code: 'MODE_MISMATCH',
      });
      const b = await f.submit();
      await f.state(b.runId, 'completed');
      expect(
        (await f.store.environmentReader.load(b.runId)).config.pluginBindings?.tools.some(
          ({ name }) => name === toolName,
        ),
      ).toBe(false);
      if (a) {
        await f.approve(a.turnId);
        await f.state(a.runId, 'completed');
        await expect.poll(() => f.host.pluginGenerations()).toEqual([]);
        expect(await f.log()).toContain('invoke:1');
      }
    } finally {
      await f.close();
    }
  },
);

it.each([
  [{ fail: 'throw Error("fixture setup failed");' }, 'fixture setup failed'],
  [{ fail: 'await new Promise(() => {});' }, 'HOST_PLUGIN_STARTUP_TIMEOUT'],
  [{ toolVersion: '1' }, 'PLUGIN_VERSION_CONFLICT'],
  [{ apiVersion: 2 }, 'PLUGIN_API_INCOMPATIBLE'],
] as const)('rolls back a failed upgrade and leaves v1 available (%j)', async (options, failure) => {
  const f = await fixture((index) => (index === 0 ? toolReply() : nativeResponse()), { timeoutMs: 950 });
  try {
    const a = await f.submit({ model: model('1'), permissionMode: 'default' });
    await f.state(a.runId, 'paused');
    await f.writePlugin('2', options);
    const reload = f.host.reloadPlugin(pluginId);
    if (failure === 'fixture setup failed') await expect(reload).rejects.toThrow(failure);
    else await expect(reload).rejects.toMatchObject({ code: failure });
    expect(f.host.status.plugins).toEqual([generation('1', 'active')]);
    expect(await f.log()).not.toContain('last:1');
    if ('fail' in options) expect(await f.log()).toEqual(['setup:1', 'setup:2', 'last:2', 'first:2']);
    await f.approve(a.turnId);
    await f.state(a.runId, 'completed');
    const b = await f.submit({ model: model('1') });
    await f.state(b.runId, 'completed');
    expect((await f.store.environmentReader.load(b.runId)).config.pluginBindings).toMatchObject({
      tools: expect.arrayContaining([expect.objectContaining({ name: toolName, version: '1' })]),
      contextProviders: expect.arrayContaining([
        expect.objectContaining({ id: 'reload-context', version: '1' }),
      ]),
      hooks: [expect.objectContaining({ version: '1' })],
    });
    expect(await f.log()).toContain('invoke:1');
  } finally {
    await f.close();
  }
});

it('rejects a newly selected workspace configuration before importing its executable entry', async () => {
  const f = await fixture(() => nativeResponse());
  try {
    const workspace = path.join(f.root, '.saturn');
    await mkdir(workspace);
    await writeFile(path.join(workspace, 'never.mjs'), 'throw Error("workspace code was imported");');
    await f.configure(path.join(workspace, 'config.toml'), true, './never.mjs');
    await expect(f.host.reloadPlugins()).rejects.toMatchObject({ code: 'PLUGIN_TRUST_REQUIRED' });
    expect(f.host.status.plugins).toEqual([generation('1', 'active')]);
  } finally {
    await f.close();
  }
});

it('releases active and draining stacks once in reverse order on close', async () => {
  const f = await fixture(() => toolReply());
  try {
    const a = await f.submit({ permissionMode: 'default' });
    await f.state(a.runId, 'paused');
    await f.writePlugin('2');
    await f.host.reloadPlugin(pluginId);
    expect(f.host.status.plugins).toEqual([generation('2', 'active'), generation('1', 'draining')]);
    await Promise.all([f.host.close(), f.host.close()]);
    expect(await f.log()).toEqual(['setup:1', 'setup:2', 'last:2', 'first:2', 'last:1', 'first:1']);
    expect(f.host.status.plugins).toEqual([]);
  } finally {
    await f.close();
  }
});
