import { listDeliveries, verifyDelivery } from '@saturn-universe/storage/deliverables';
import { workspaceDataDir } from '@saturn-universe/storage/workspace-paths';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RuntimeError } from '@saturn-universe/core';
import type {
  AgentId,
  AgentSessionId,
  AttemptId,
  CommandId,
  HostCommand,
  RunId,
  SessionId,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { SATURN_PLUGIN_SDK_VERSION } from '@saturn-universe/plugin-sdk';
import type {
  ContainerInspectState,
  ContainerRunner,
  ContainerStartSpec,
  ManagedContainerInfo,
  ManagedNetworkInfo,
  TargetContainerStartSpec,
} from '@saturn-universe/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import { createSandboxTargetToolBindings } from '../apps/runtime-host/src/cordis/tools/sandbox-target-tools-plugin.js';
import * as envProbe from '../apps/runtime-host/src/env-probe.js';
import { loadModeConfiguration } from '../apps/runtime-host/src/mode-configuration.js';
import { BUILTIN_MODES, resolveActiveMode } from '../apps/runtime-host/src/modes.js';
import { parseProviderToml } from '../apps/runtime-host/src/provider-catalog.js';
import { createSandboxManager } from '../apps/runtime-host/src/sandbox-manager.js';
import { resolveSessionPaths } from '../apps/runtime-host/src/session-paths.js';
import { ProcessOutput } from '../packages/tools/src/process-output.js';
import { callItem, modelFixture, nativeResponse } from './fixtures/responses-fixtures.js';

vi.setConfig({ testTimeout: 30000 });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function createMockRunner(
  options: {
    runtimeOk?: boolean;
    runtimeReason?: string;
    hasImage?: boolean;
    orphans?: ManagedContainerInfo[];
    orphanNetworks?: ManagedNetworkInfo[];
    probeJson?: string;
    stoppedMembers?: ReadonlySet<string>;
    targetInspectState?: ContainerInspectState;
    targetLogs?: string;
    onExec?: (spec: { containerId: string; command: readonly string[]; hostWorkDir?: string }) => Promise<{
      stdout?: string;
      stderr?: string;
      exitCode?: number;
    }>;
  } = {},
) {
  const started: Array<{ containerId: string; spec: ContainerStartSpec }> = [];
  const startedTargets: Array<{ containerId: string; spec: TargetContainerStartSpec }> = [];
  const createdNetworks: Array<{ name: string; labels: Readonly<Record<string, string>> }> = [];
  const connectedNetworks: Array<{ networkName: string; containerId: string }> = [];
  const disconnectedNetworks: Array<{ networkName: string; containerId: string }> = [];
  const removedNetworks: string[] = [];
  const removed: string[] = [];
  const operations: string[] = [];
  const execCalls: Array<{ containerId: string; command: readonly string[]; workdir: string }> = [];
  let seq = 0;

  const runner: ContainerRunner = {
    async checkRuntime() {
      if (options.runtimeOk === false) {
        return { ok: false, reason: options.runtimeReason ?? 'Docker daemon is not running' };
      }
      return { ok: true };
    },
    async hasImage() {
      return options.hasImage ?? true;
    },
    async listManagedContainers() {
      return options.orphans ?? [];
    },
    async listManagedNetworks() {
      return options.orphanNetworks ?? [];
    },
    async createInternalNetwork(name, labels) {
      createdNetworks.push({ name, labels });
      operations.push(`network.create:${name}`);
    },
    async connectNetwork(networkName, containerId) {
      connectedNetworks.push({ networkName, containerId });
      operations.push(`network.connect:${networkName}:${containerId}`);
    },
    async disconnectNetwork(networkName, containerId) {
      disconnectedNetworks.push({ networkName, containerId });
      operations.push(`network.disconnect:${networkName}:${containerId}`);
    },
    async removeNetwork(networkName) {
      removedNetworks.push(networkName);
      operations.push(`network.remove:${networkName}`);
    },
    async startContainer(spec) {
      seq += 1;
      const containerId = `mock-cid-${seq}-${spec.memberId}`;
      started.push({ containerId, spec });
      operations.push(`container.start:${containerId}`);
      return { containerId };
    },
    async startTargetContainer(spec) {
      seq += 1;
      const containerId = `mock-target-cid-${seq}-${spec.targetName}`;
      startedTargets.push({ containerId, spec });
      operations.push(`target.start:${containerId}`);
      return { containerId };
    },
    async inspectContainerState(containerId) {
      if (options.stoppedMembers?.has(containerId))
        return { exists: !removed.includes(containerId), running: false, status: 'exited', exitCode: 137 };
      return (
        (containerId.startsWith('mock-target-') ? options.targetInspectState : undefined) ?? {
          exists: true,
          running: true,
          status: 'running',
        }
      );
    },
    async getContainerLogs(_containerId, logOpts) {
      const text = options.targetLogs ?? 'listening on 0.0.0.0:9999\n';
      return {
        logs: logOpts?.tailLines ? text : text,
        truncated: false,
      };
    },
    async execInContainer(execOpts) {
      execCalls.push({
        containerId: execOpts.containerId,
        command: execOpts.command,
        workdir: execOpts.workdir,
      });
      const entry = started.find((s) => s.containerId === execOpts.containerId);
      const res = (await options.onExec?.({
        containerId: execOpts.containerId,
        command: execOpts.command,
        ...(entry ? { hostWorkDir: entry.spec.workDirHost } : {}),
      })) ?? { stdout: `ran:${execOpts.command.join(' ')}`, exitCode: 0 };
      if (res.stdout) await execOpts.onStdout(Buffer.from(res.stdout));
      if (res.stderr) await execOpts.onStderr(Buffer.from(res.stderr));
      return { launched: true, exitCode: res.exitCode ?? 0, signal: null };
    },
    async execCaptureBuffer(_containerId, command) {
      if (command[0] === '/usr/local/bin/saturn-sandbox-probe') {
        return {
          exitCode: 0,
          stdout: Buffer.from(
            options.probeJson ??
              '{"os":"Linux","arch":"x86_64","workspaceWritable":true,"networkDisabled":true}',
          ),
          stderr: Buffer.alloc(0),
          truncated: false,
        };
      }
      return { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('not found'), truncated: false };
    },
    spawnExec() {
      return new EventEmitter() as unknown as ChildProcess;
    },
    async removeContainer(containerId) {
      removed.push(containerId);
      operations.push(`container.remove:${containerId}`);
    },
    buildExecProcessInput(containerId, workdir, input) {
      return {
        program: 'docker',
        args: ['exec', '-i', '-w', workdir, containerId, input.program, ...input.args],
        cwd: process.cwd(),
      };
    },
  };

  return {
    runner,
    started,
    startedTargets,
    createdNetworks,
    connectedNetworks,
    disconnectedNetworks,
    removedNetworks,
    removed,
    operations,
    execCalls,
  };
}

function environmentText(body: Record<string, unknown>): string {
  const inputs = body.input as { role?: string; content?: { text?: string }[] }[];
  return inputs
    .filter((item) => item.role === 'user')
    .flatMap((item) => item.content ?? [])
    .map((part) => part.text ?? '')
    .filter((text) => text.startsWith('背景数据：'))
    .join('\n');
}

function fixtureCapabilitiesToml(caps: {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly responses: {
    readonly store: string;
    readonly encryptedReasoning: string;
    readonly encryptedContentInclude: string;
    readonly assistantPhase: string;
    readonly reasoningModel: boolean;
    readonly reasoningEfforts: readonly string[];
    readonly reasoningSummary: boolean;
    readonly reasoningContexts: readonly string[];
    readonly instructionPlacement: string;
    readonly parallelToolCallsParameter: boolean;
    readonly truncation: string;
    readonly metadataParameter: boolean;
  };
}) {
  return `[profiles.fixture.capabilities]
contextWindow = ${caps.contextWindow}
maxOutputTokens = ${caps.maxOutputTokens}
tools = true
parallelToolCalls = true
structuredOutput = false
streaming = false
images = false
files = false

[profiles.fixture.capabilities.responses]
store = "${caps.responses.store}"
encryptedReasoning = "${caps.responses.encryptedReasoning}"
encryptedContentInclude = "${caps.responses.encryptedContentInclude}"
assistantPhase = "${caps.responses.assistantPhase}"
reasoningModel = ${caps.responses.reasoningModel}
reasoningEfforts = ${JSON.stringify(caps.responses.reasoningEfforts)}
reasoningSummary = ${caps.responses.reasoningSummary}
reasoningContexts = ${JSON.stringify(caps.responses.reasoningContexts)}
instructionPlacement = "${caps.responses.instructionPlacement}"
parallelToolCallsParameter = ${caps.responses.parallelToolCallsParameter}
truncation = "${caps.responses.truncation}"
metadataParameter = ${caps.responses.metadataParameter}`;
}

const containerMode = {
  ref: 'container@1',
  displayName: 'Container fixture',
  description: 'Test isolated worker execution',
  sandbox: {
    backend: 'docker',
    scope: 'per_run_and_worker',
    image: 'saturn-sandbox:latest',
    network: 'bridge',
    fallbackPolicy: 'fail_closed',
    allowTargetServices: true,
    workerAllowTargetServices: true,
    maxTargetsPerRun: 2,
    maxConcurrentContainers: 16,
    allowedTargetCapabilities: ['SYS_CHROOT'],
  },
  team: { asyncCoordinator: true },
} as const;

const containerModeToml = `
[modes."container@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
image = "saturn-sandbox:latest"
network = "bridge"
fallback_policy = "fail_closed"
allow_target_services = true
worker_allow_target_services = true
max_targets_per_run = 2
max_concurrent_containers = 16
allowed_target_capabilities = ["SYS_CHROOT"]
`;

async function createSandboxHarness(
  respond: Parameters<typeof modelFixture>[0],
  {
    mode = 'container@1',
    tomlOverride,
    allowUnsafeSandboxFallback = false,
    runner,
  }: {
    mode?: string;
    tomlOverride?: string;
    allowUnsafeSandboxFallback?: boolean;
    runner?: ContainerRunner;
  } = {},
) {
  const directory = await mkdtemp(path.resolve('.tmp/sandbox-layer-'));
  const root = path.join(directory, 'workspace');
  const home = path.join(directory, 'saturn-home');
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(root, 'target.txt'), 'initial workspace content\n', 'utf8');
  await writeFile(path.join(root, '.env'), 'SECRET_SHOULD_NOT_ENTER_SANDBOX=1\n', 'utf8');

  vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
    platform: process.platform,
    arch: process.arch,
    pathSep: path.sep,
    workspaceRoot: root,
    availableReadonlyCommands: [],
    missingReadonlyCommands: [],
    availableRuntimes: [],
    isGitRepo: false,
  });
  vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValue({
    workspaceEntries: ['target.txt'],
    isGitRepo: false,
  });

  vi.stubEnv('SATURN_HOME', home);
  vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
  vi.stubEnv('SATURN_SANDBOX_TEST_KEY', 'fixture-only-key');

  const fixture = await modelFixture(respond);
  const configFile = path.join(home, 'config.toml');
  const capsToml = fixtureCapabilitiesToml(fixture.profile.models.fixed!);
  const baseToml = `
version = 1
default_profile = "fixture"
workspace_tools = true

[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "${fixture.baseURL}"
model_id = "fixed"
credential_ref = "env:SATURN_SANDBOX_TEST_KEY"

${capsToml}
`;
  await writeFile(
    configFile,
    tomlOverride
      ? tomlOverride.replace('__BASE_URL__', fixture.baseURL).replace('__CAPS_TOML__', capsToml)
      : baseToml + (mode === containerMode.ref ? containerModeToml : ''),
    'utf8',
  );

  let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
  let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;

  async function start() {
    store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: randomUUID() });
    host = await composeRuntime(store, root, {
      configFile,
      mode,
      ...(allowUnsafeSandboxFallback ? { allowUnsafeSandboxFallback: true } : {}),
      ...(runner ? { sandboxRunner: runner } : {}),
    });
    await host.recover();
  }

  async function stop() {
    try {
      await host?.close();
    } finally {
      host = undefined;
      await store?.close();
      store = undefined;
    }
  }

  function send(command: HostCommand) {
    return host!.handle({
      protocolVersion: 1,
      requestId: randomUUID(),
      commandId: randomUUID() as CommandId,
      command,
    });
  }

  async function createWorkspaceAndSession() {
    const { workspaceId } = (await send({
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    })) as { workspaceId: WorkspaceId };
    const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'Sandbox test' })) as {
      sessionId: SessionId;
    };
    return { workspaceId, sessionId };
  }

  return {
    root,
    home,
    configFile,
    fixture,
    start,
    stop,
    send,
    createWorkspaceAndSession,
    get host() {
      return host!;
    },
    get store() {
      return store!;
    },
    waitFor: (runId: RunId, status: string, timeout = 10_000) =>
      expect.poll(async () => (await store!.stateReader.run(runId)).status, { timeout }).toBe(status),
    async close() {
      try {
        await stop();
      } finally {
        await fixture.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

describe('Sandbox Execution Layer integration', () => {
  it('uses the directory scope when a Mode overrides its container backend with Host', async () => {
    const root = await mkdtemp(path.resolve('.tmp/host-mode-override-'));
    try {
      const base = parseProviderToml(`version = 1
[modes."managed@1".sandbox]
backend = "docker"
network = "strict_proxy"
strict_proxy = { allowed_destinations = ["example.test:443"] }
resources = { gpu_device = 0 }
`);
      const override = parseProviderToml(`version = 1
[modes."managed@1".sandbox]
backend = "host"
`);
      const { modes } = await loadModeConfiguration({ SATURN_HOME: root }, [
        { modes: base.modes },
        { modes: override.modes },
      ]);
      const { activeMode } = resolveActiveMode({ ...override, modes: modes ?? {} }, 'managed@1');
      expect(activeMode.sandbox).toEqual({ backend: 'host', scope: 'per_run_and_worker' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('binds Host workers to session assets first and rejects escaping assignments', async () => {
    const directory = await mkdtemp(path.resolve('.tmp/host-scope-'));
    const root = path.join(await realpath(directory), 'workspace');
    await mkdir(root);
    const outside = path.join(path.dirname(root), 'outside');
    const { assetsDir } = resolveSessionPaths(root, 'session-a');
    const assetsTask = path.join(assetsDir, 'task-a');
    const workspaceTask = path.join(root, 'task-b');
    const workspaceShadow = path.join(root, 'task-a');
    await Promise.all(
      [assetsTask, workspaceTask, workspaceShadow, outside].map((item) => mkdir(item, { recursive: true })),
    );
    const runner = createMockRunner({ runtimeOk: false }).runner;
    const runtimeCheck = vi.spyOn(runner, 'checkRuntime');
    const manager = createSandboxManager({
      root,
      mode: { ...containerMode, sandbox: { ...containerMode.sandbox, backend: 'host' } },
      runner,
      logger: { info() {}, error() {} },
    });
    const runId = 'run-a' as RunId;
    const parentId = 'agent-parent' as AgentSessionId;
    const childId = 'agent-child' as AgentSessionId;
    const bind = (
      agentSessionId: AgentSessionId,
      extras: { workSubpath?: string; parentAgentSessionId?: AgentSessionId },
    ) =>
      manager.ensureWorkerSandbox({
        runId,
        sessionId: 'session-a',
        agentSessionId,
        memberId: agentSessionId,
        ...extras,
      });
    const resolve = (agentSessionId: AgentSessionId) =>
      manager.executionBackend.resolveContext(root, { runId, agentSessionId });
    try {
      await manager.activate();
      expect(runtimeCheck).not.toHaveBeenCalled();
      expect(manager.isTargetServicesEnabled()).toBe(false);
      await bind(parentId, { workSubpath: 'task-a' });
      await bind(childId, { parentAgentSessionId: parentId });
      const workerTwo = 'agent-two' as AgentSessionId;
      await bind(workerTwo, { workSubpath: 'task-b' });
      expect(resolve(parentId)).toMatchObject({
        kind: 'host',
        effectiveRoot: assetsTask,
        hostWorkspaceRoot: root,
      });
      expect(resolve(childId).effectiveRoot).toBe(assetsTask);
      expect(resolve(workerTwo).effectiveRoot).toBe(workspaceTask);
      expect(resolve('agent-main' as AgentSessionId).effectiveRoot).toBe(root);
      expect(manager.getProbeContext(runId, childId)).toEqual({
        backend: 'host',
        hostWorkspaceRoot: assetsTask,
        workSubpath: 'task-a',
      });

      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      await symlink(outside, path.join(assetsDir, 'task-b'), linkType);
      await expect(bind('agent-escape' as AgentSessionId, { workSubpath: 'task-b' })).rejects.toMatchObject({
        code: 'SANDBOX_SYMLINK_ESCAPE',
      });
      await rename(assetsTask, path.join(assetsDir, 'old-task-a'));
      await symlink(outside, assetsTask, linkType);
      expect(() => resolve(childId)).toThrow('The assigned Host worker directory has moved');
    } finally {
      await manager.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'overlaps independent Host shells in external Session assets and follows yielded processes',
    async () => {
      const ids = Array.from({ length: 5 }, (_, i) => 'doc-' + i);
      const started = new Set<string>();
      const finished = new Set<string>();
      let poll = 0;
      const f = await createSandboxHarness(
        (body) => {
          const id = /Bound workSubpath: (doc-\d+)/u.exec(environmentText(body))?.[1];
          if (!id) return { response: nativeResponse() };
          if (!started.has(id)) {
            started.add(id);
            // The barrier can be crossed only by five live shells. Bound it so regressions fail promptly.
            const command = [
              'date +%s%N > start',
              'for i in $(seq 1 100); do set -- ../doc-*/start; [ "$#" -eq 5 ] && break; sleep 0.05; done',
              ...(id === 'doc-4' ? ['sleep 0.5'] : []),
              'tr a-z A-Z < input.txt > output.txt',
              'date +%s%N > end',
            ].join('\n');
            return {
              delayMs: 800,
              response: nativeResponse([
                callItem(
                  'shell',
                  JSON.stringify({ command, ...(id === 'doc-4' ? { yield_ms: 0 } : {}) }),
                  id,
                ),
              ]),
            };
          }
          const inputs = body.input as { type: string; output?: string }[];
          const last = inputs.filter(({ type }) => type === 'function_call_output').at(-1)?.output ?? '';
          const handle = /Process (\S+): running/u.exec(last)?.[1];
          if (handle)
            return {
              response: nativeResponse([
                callItem(
                  'read_process',
                  JSON.stringify({ process_id: handle, wait_ms: 1000 }),
                  'poll-' + poll++,
                ),
              ]),
            };
          if (/Process exit: 0|: exited \(exit code 0/u.test(last)) finished.add(id);
          return { response: nativeResponse() };
        },
        { mode: 'default@1' },
      );
      try {
        await writeFile(
          f.configFile,
          (await readFile(f.configFile, 'utf8')) +
            `
[run_defaults]
max_parallel_tools = 4
[modes."default@1".team]
max_concurrency = 5
[modes."default@1".sandbox]
backend = "host"
scope = "per_run_and_worker"
`,
        );
        await f.start();
        const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
        const { assetsDir } = resolveSessionPaths(f.root, sessionId);
        for (const id of ids) {
          await mkdir(path.join(assetsDir, id), { recursive: true });
          await writeFile(path.join(assetsDir, id, 'input.txt'), id);
        }
        const { runId } = (await f.send({
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            permissionMode: 'full',
            config: {
              team: {
                concurrency: 5,
                members: ids.map((id) => ({ id, parent: 'main', task: 'Convert input', workSubpath: id })),
              },
            },
            content: [{ type: 'text', text: 'Convert all inputs' }],
          },
        })) as { runId: RunId };
        await f.waitFor(runId, 'completed', 20_000);
        const times = await Promise.all(
          ids.map(async (id) => {
            const read = (file: string) => readFile(path.join(assetsDir, id, file), 'utf8');
            expect(await read('output.txt')).toBe(id.toUpperCase());
            return { start: BigInt(await read('start')), end: BigInt(await read('end')) };
          }),
        );
        expect(times.every(({ start }) => times.every(({ end }) => start < end))).toBe(true);
        expect(finished).toEqual(new Set(ids));
        expect(poll).toBeGreaterThan(0);
      } finally {
        await f.close();
      }
    },
  );

  it('uses the resolved Host Worker directory for tool calls and the environment prompt', async () => {
    let root = '';
    const workerToolOutputs: string[] = [];
    let didMainWrite = false;
    let didMainCheck = false;
    const workerSteps = [
      ['read_file', { path: 'input.txt' }],
      ['write_file', { path: 'output.txt', content: 'worker output' }],
      ['shell', { command: process.platform === 'win32' ? '(Get-Location).Path' : 'pwd' }],
      ['read_file', { path: 'MAIN_FILE' }],
      ['read_file', { path: 'redirect/input.txt' }],
    ] as const;
    const f = await createSandboxHarness(
      (body) => {
        const inputs = body.input as { type: string; call_id?: string; output?: string }[];
        if (environmentText(body).includes('Bound workSubpath: task-a')) {
          const last = inputs
            .filter(({ type, call_id }) => type === 'function_call_output' && call_id?.startsWith('scoped'))
            .at(-1);
          if (last?.output) workerToolOutputs.push(last.output);
          const step = workerSteps[workerToolOutputs.length];
          if (!step) return { response: nativeResponse() };
          const args =
            'path' in step[1] && step[1].path === 'MAIN_FILE'
              ? { path: path.join(root, 'target.txt') }
              : step[1];
          return {
            response: nativeResponse([
              callItem(step[0], JSON.stringify(args), `scoped-${workerToolOutputs.length}`),
            ]),
          };
        }
        if (!didMainWrite) {
          didMainWrite = true;
          return {
            response: nativeResponse([
              callItem(
                'write_file',
                JSON.stringify({ path: 'main-output.txt', content: 'main output' }),
                'main-write',
              ),
            ]),
          };
        }
        if (!didMainCheck) {
          didMainCheck = true;
          const command =
            process.platform === 'win32'
              ? "if ((Get-Content -Raw main-output.txt) -ne 'main output') { exit 1 }"
              : 'test "$(cat main-output.txt)" = "main output"';
          return {
            response: nativeResponse([callItem('shell', JSON.stringify({ command }), 'verify-main-write')]),
          };
        }
        return { response: nativeResponse() };
      },
      { mode: 'default@1' },
    );
    try {
      const config = await readFile(f.configFile, 'utf8');
      await writeFile(
        f.configFile,
        config +
          `
[modes."default@1".sandbox]
backend = "host"
scope = "per_run_and_worker"
allow_target_services = true
`,
      );
      await f.start();
      root = await realpath(f.root);
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const taskDir = path.join(resolveSessionPaths(root, sessionId).assetsDir, 'task-a');
      const shadow = path.join(root, 'task-a');
      await Promise.all([taskDir, shadow].map((item) => mkdir(item, { recursive: true })));
      await writeFile(path.join(taskDir, 'input.txt'), 'session-only input');
      await writeFile(path.join(shadow, 'input.txt'), 'workspace input');
      await symlink(
        shadow,
        path.join(taskDir, 'redirect'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          config: {
            team: {
              members: [
                { id: 'worker', parent: 'main', task: 'Work in the scoped directory', workSubpath: 'task-a' },
              ],
            },
          },
          content: [{ type: 'text', text: 'Write in Main and Worker directories' }],
        },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');
      expect(workerToolOutputs).toHaveLength(5);
      expect(workerToolOutputs[0]).toContain('session-only input');
      expect(workerToolOutputs[2]?.replaceAll('\\\\', '\\')).toContain(taskDir);
      expect(workerToolOutputs[3]).toContain('WORKSPACE_PATH_INVALID');
      expect(workerToolOutputs[4]).toContain('SANDBOX_SYMLINK_ESCAPE');
      await expect(readFile(path.join(taskDir, 'output.txt'), 'utf8')).resolves.toBe('worker output');
      await expect(readFile(path.join(root, 'main-output.txt'), 'utf8')).resolves.toBe('main output');
      const scoped = f.fixture.requests.find(({ body }) =>
        environmentText(body).includes('Bound workSubpath: task-a'),
      )!;
      expect(environmentText(scoped.body)).toContain(`Workspace root: ${taskDir}`);
      expect(environmentText(scoped.body)).not.toContain('UNSAFE HOST FALLBACK ACTIVE');
      expect(vi.mocked(envProbe.collectWorkspaceSnapshot)).toHaveBeenCalledWith(taskDir);
      expect(
        (scoped.body.tools as { name: string }[]).some(({ name }) => name.startsWith('sandbox_target_')),
      ).toBe(false);
    } finally {
      await f.close();
    }
  });

  it('defines only the built-in default@1 and parses container sandbox config', () => {
    const byRef = new Map(BUILTIN_MODES.map((m) => [m.ref, m]));
    expect([...byRef.keys()]).toEqual(['default@1']);
    expect(byRef.get('default@1')?.sandbox).toMatchObject({ backend: 'host', scope: 'none' });
    const parsed = parseProviderToml(`
version = 1
default_profile = "fixture"
[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "https://example.invalid/v1"
model_id = "fixed"
credential_ref = "env:KEY"

[modes."audit@1".sandbox]
backend = "gvisor"
scope = "per_run_and_worker"
image = "custom-audit:1.0"
network = "none"
cap_add = ["SYS_PTRACE"]
readonly_mounts = [{ host_path = "./inputs", container_path = "/readonly/inputs" }]
resources = { cpus = 2, memory_mb = 1024, pids_limit = 128, disk_soft_limit_mb = 512 }
retention = { mode = "on_success" }
fallback_policy = "fail_closed"

[modes."repro@1".sandbox]
backend = "sysbox"
scope = "per_run_and_worker"
image = "saturn-sandbox:latest"
network = "internal"
fallback_policy = "fail_closed"
`);
    expect(parsed.modes?.['audit@1']?.sandbox).toMatchObject({
      backend: 'gvisor',
      image: 'custom-audit:1.0',
      retention: { mode: 'on_success' },
    });
    expect(parsed.modes?.['repro@1']?.sandbox).toMatchObject({
      backend: 'sysbox',
      network: 'internal',
      fallback_policy: 'fail_closed',
    });
  });

  it('grants the configured GPU only to the main Docker sandbox and requires the device backend', async () => {
    const parse = (backend: string, device: string) =>
      parseProviderToml(
        `version = 1\n[modes."batch@1".sandbox]\nbackend = "${backend}"\nresources = { gpu_device = ${device} }\n`,
      );
    const { activeMode } = resolveActiveMode(parse('docker', '0'), 'batch@1');
    expect(activeMode.sandbox?.resources?.gpuDevice).toBe(0);
    expect(() => parse('docker', '-1')).toThrow();
    expect(() => resolveActiveMode(parse('gvisor', '0'), 'batch@1')).toThrow(/Docker/);
    const fake = createMockRunner();
    const probe = vi.fn<NonNullable<ContainerRunner['checkGpu']>>().mockResolvedValue({ ok: true });
    fake.runner.checkGpu = probe;
    const root = await mkdtemp(path.resolve('.tmp/gpu-scope-'));
    const manager = createSandboxManager({
      root,
      mode: activeMode,
      runner: fake.runner,
      logger: { info: vi.fn(), error: vi.fn() },
    });
    try {
      await manager.activate();
      const run = 'gpu-run' as RunId;
      const main = 'main-session' as AgentSessionId;
      const worker = 'worker-session' as AgentSessionId;
      await manager.ensureMainSandbox(run, main, 'session');
      await manager.ensureWorkerSandbox({
        runId: run,
        agentSessionId: worker,
        memberId: 'worker',
        sessionId: 'session',
      });
      expect(fake.started.map((s) => s.spec.resources?.gpuDevice)).toEqual([0, undefined]);
      expect(() => manager.jobSandbox(run, worker, 'session')).toThrow();
      expect(() => manager.jobSandbox(run, main, 'other')).toThrow();
      expect(probe).toHaveBeenCalledWith('saturn-sandbox:latest', 0, undefined);
      const missing = createMockRunner();
      missing.runner.checkGpu = async () => ({ ok: false, reason: 'No GPU available' });
      const unavailable = createSandboxManager({
        root,
        mode: activeMode,
        runner: missing.runner,
        allowUnsafeFallback: true,
        logger: { info: vi.fn(), error: vi.fn() },
      });
      try {
        await expect(unavailable.activate()).rejects.toMatchObject({ code: 'SANDBOX_GPU_UNAVAILABLE' });
        expect(missing.started).toHaveLength(0);
      } finally {
        await unavailable.dispose();
      }
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('persists a resource blocker across Host restart and resumes only after revalidation', async () => {
    const stub = createMockRunner();
    let calls = 0;
    const f = await createSandboxHarness(
      () => {
        calls++;
        return { response: nativeResponse() };
      },
      { runner: stub.runner },
    );
    try {
      const data = path.join(f.home, 'approved');
      await writeFile(
        f.configFile,
        (await readFile(f.configFile, 'utf8')) +
          '\n[modes."container@1".plugins.samples]\nentry = "./samples.mjs"\n',
      );
      await writeFile(
        path.join(f.home, 'package.json'),
        JSON.stringify({
          name: 'samples',
          type: 'module',
          private: true,
          peerDependencies: { '@saturn-universe/plugin-sdk': SATURN_PLUGIN_SDK_VERSION },
        }),
      );
      await writeFile(
        path.join(f.home, 'samples.mjs'),
        `
        export default {id:'samples',kind:'saturn-registrar',apiVersion:1,version:'1',setup(api){
          api.registerRunResource({id:'samples',kind:'readonly-dataset',containerPath:'/readonly/examples',
            authorize:()=>true, resolve:()=>${JSON.stringify(data)}});
        }};`,
      );
      await f.start();
      const ids = await f.createWorkspaceAndSession();
      const submit = async () => {
        const { runId } = (await f.send({
          type: 'run.submit',
          input: { ...ids, content: [{ type: 'text', text: 'fixture' }] },
        })) as { runId: RunId };
        await expect
          .poll(async () => (await f.store.stateReader.run(runId)).pluginBlock?.code)
          .toBe('RUN_RESOURCE_UNAVAILABLE');
        return runId;
      };
      const cancelled = await submit();
      await f.send({ type: 'run.cancel', runId: cancelled, reason: 'cancel fixture' });
      await f.waitFor(cancelled, 'cancelled');
      const runId = await submit();
      await f.stop();
      await f.start();
      expect((await f.store.stateReader.run(runId)).pluginBlock).toMatchObject({
        code: 'RUN_RESOURCE_UNAVAILABLE',
      });
      expect(calls).toBe(0);
      expect(stub.started).toHaveLength(0);
      await mkdir(data);
      await f.send({ type: 'run.resume', runId });
      await f.waitFor(runId, 'completed');
      expect((await f.store.stateReader.run(runId)).pluginBlock).toBeUndefined();
      expect(calls).toBe(1);
    } finally {
      await f.close();
    }
  });

  it('resolves a trusted Mode plugin鈥檚 sandbox settings separately for each Run', async () => {
    const stub = createMockRunner();
    const f = await createSandboxHarness(() => ({ response: nativeResponse() }), { runner: stub.runner });
    try {
      const config = (await readFile(f.configFile, 'utf8')).split('[modes."container@1".sandbox]')[0]!;
      await writeFile(
        f.configFile,
        config +
          `
[modes."container@1".sandbox]
backend = "docker"
network = "proxy"
proxy_url = "http://host.docker.internal:8888"
extra_hosts = { "host.docker.internal" = "host-gateway" }
[modes."container@1".plugins.proxy]
entry = "./proxy.mjs"
`,
      );
      await writeFile(
        path.join(f.home, 'package.json'),
        JSON.stringify({
          name: 'proxy-fixture',
          type: 'module',
          private: true,
          peerDependencies: { '@saturn-universe/plugin-sdk': SATURN_PLUGIN_SDK_VERSION },
        }),
      );
      await writeFile(
        path.join(f.home, 'proxy.mjs'),
        `
export default { id: 'proxy', kind: 'saturn-registrar', apiVersion: 1, version: '1',
  setup(api) {
    api.registerRunResource({
      id: 'samples', kind: 'readonly-dataset', containerPath: '/readonly/samples',
      authorize({ role }) { return role === 'main'; },
      resolve() { return ${JSON.stringify(path.join(f.home, 'samples'))}; }
    });
    api.registerSandboxConfigProvider({
      id: 'network', scope: 'run',
      resolve({ runId }) { return { env: { ACTIVE_SANDBOX_RUN: runId } }; }
    });
  }
};`,
      );
      await mkdir(path.join(f.home, 'samples'));
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      for (const request of ['first run', 'next run']) {
        const { runId } = (await f.send({
          type: 'run.submit',
          input: { workspaceId, sessionId, content: [{ type: 'text', text: request }] },
        })) as { runId: RunId };
        await f.waitFor(runId, 'completed');
        expect(stub.started.find(({ spec }) => spec.runId === runId)?.spec).toMatchObject({
          proxyUrl: 'http://host.docker.internal:8888',
          extraHosts: { 'host.docker.internal': 'host-gateway' },
          env: { ACTIVE_SANDBOX_RUN: runId },
          readonlyMounts: [
            { hostPath: await realpath(path.join(f.home, 'samples')), containerPath: '/readonly/samples' },
          ],
        });
      }
    } finally {
      await f.close();
    }
  });

  it.runIf(process.env.SATURN_TEST_GPU_IMAGE)(
    'runs a registered offline GPU job through the Host and retains its output after cleanup',
    async () => {
      let first = true;
      const f = await createSandboxHarness(() => {
        if (!first) return { response: nativeResponse() };
        first = false;
        return { response: nativeResponse([callItem('device_report', '{}', 'gpu-report')]) };
      });
      try {
        await writeFile(
          path.join(f.home, 'package.json'),
          JSON.stringify({ name: 'device-report-fixture', type: 'module', private: true }),
        );
        await writeFile(
          path.join(f.home, 'report.mjs'),
          `
export default { id: 'report', kind: 'saturn-registrar', apiVersion: 1, version: '1',
  setup(api) {
    const job = api.defineSandboxJob({ id: 'device', program: '/bin/sh',
      args: ['-c', 'nvidia-smi --query-gpu=index,name --format=csv,noheader > device.txt'],
      outputs: [{ path: 'device.txt', maxBytes: 4096 }] });
    api.registerTool({ name: 'device_report', version: '1', description: 'Record the visible GPU',
      source: {kind:'plugin',sourceId:'report'}, effects: 'non_idempotent_write',
      inputSchema:{type:'object',additionalProperties:false}, supportsIdempotencyKey:true,
      supportsReconcile:false, concurrency:'serial_per_run', timeoutMs:20000 }, {
      async invoke(_,ctx) {
        const {handle}=await job.start(ctx);
        while (['starting','running'].includes((await job.read(ctx,handle)).status)) await new Promise(r=>setTimeout(r,100));
        return { effect:'applied',outcome:{status:'success',content:[{type:'text',text:handle}]} };
      }
    });
  }
};`,
        );
        const config = (await readFile(f.configFile, 'utf8')).split('[modes."container@1".sandbox]')[0]!;
        await writeFile(
          f.configFile,
          config +
            `
[modes."container@1".sandbox]
backend = "docker"
image = ${JSON.stringify(process.env.SATURN_TEST_GPU_IMAGE)}
network = "none"
resources = { gpu_device = 0 }
retention = { mode = "on_success" }
[modes."container@1".tools]
process_manager = true
workspace_tools = false
[modes."container@1".plugins.report]
enabled = true
entry = "./report.mjs"
allowed_tools = ["device_report"]
`,
        );
        await f.start();
        const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
        const { runId } = (await f.send({
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            permissionMode: 'full',
            content: [{ type: 'text', text: 'Record the visible device.' }],
          },
        })) as { runId: RunId };
        await f.waitFor(runId, 'completed', 30000);
        await f.stop();
        const jobs = path.join(workspaceDataDir(f.root), 'sessions', sessionId, 'plugins', 'report', 'jobs');
        const [handle] = await readdir(jobs);
        const report = path.join(jobs, handle!);
        expect(await readFile(path.join(report, 'files', 'device.txt'), 'utf8')).toMatch(/^0, .+/);
        expect(JSON.parse(await readFile(path.join(report, 'manifest.json'), 'utf8'))).toMatchObject({
          runId,
        });
      } finally {
        await f.close();
      }
    },
    60000,
  );

  it.each([0, 1])(
    'recovers a registered main job with exit code %s across a Host restart before delivery',
    async (exitCode) => {
      const stub = createMockRunner();
      const f = await createSandboxHarness(
        (_body, index) => ({
          response:
            index < 2 ? nativeResponse([callItem('job_report', '{}', `report-${index}`)]) : nativeResponse(),
        }),
        { mode: 'report-mode@1', runner: stub.runner },
      );
      try {
        const startJob = vi
          .spyOn(stub.runner, 'buildExecProcessInput')
          .mockImplementation((id, _workdir, input) => {
            const { spec } = stub.started.find(({ containerId }) => id === containerId)!;
            const output = path.join(spec.workDirHost, input.args[3]!, 'report.txt');
            return {
              program: process.execPath,
              args: [
                '-e',
                [
                  'const fs = require("node:fs");',
                  'fs.mkdirSync(require("node:path").dirname(process.argv[1]), { recursive: true });',
                  'fs.writeFileSync(process.argv[1], "sandbox report");',
                  'process.exit(Number(process.argv[2]));',
                ].join(' '),
                output,
                String(exitCode),
              ],
              cwd: f.root,
              stopCommand: { program: process.execPath, args: ['-e', ''], cwd: f.root },
            };
          });
        vi.spyOn(stub.runner, 'spawnExec').mockImplementation((id, command, _workdir, signal) => {
          const { spec } = stub.started.find(({ containerId }) => id === containerId)!;
          const output = path.join(spec.workDirHost, ...command.at(-1)!.split('/').slice(2));
          return spawn(
            process.execPath,
            ['-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]));', output],
            {
              cwd: f.root,
              signal,
              windowsHide: true,
            },
          );
        });
        await writeFile(
          path.join(f.home, 'package.json'),
          JSON.stringify({
            name: 'registered-job-fixture',
            type: 'module',
            private: true,
            peerDependencies: { '@saturn-universe/plugin-sdk': SATURN_PLUGIN_SDK_VERSION },
          }),
        );
        await writeFile(
          path.join(f.home, 'report.mjs'),
          `
export default { id: 'report', kind: 'saturn-registrar', apiVersion: 1, version: '1',
  setup(api) {
    const job = api.defineSandboxJob({ id: 'report', program: '/usr/bin/report',
      outputs: [{ path: 'report.txt', maxBytes: 4096 }] });
    api.registerTool({ name: 'job_report', version: '1', description: 'Build a fixture report',
      source: { kind: 'plugin', sourceId: 'report' }, effects: 'non_idempotent_write',
      inputSchema: { type: 'object', additionalProperties: false }, supportsIdempotencyKey: true,
      supportsReconcile: false, concurrency: 'serial_per_run', timeoutMs: 10000 }, {
      async invoke(_, ctx) {
        const { handle } = await job.start(ctx);
        let state;
        do {
          await new Promise(resolve => setTimeout(resolve, 40));
          state = await job.read(ctx, handle);
        } while (['starting', 'running'].includes(state.status));
        return { effect: 'applied', outcome: { status: 'success', content: [{ type: 'text', text: handle }] } };
      }
    });
  }
};`,
        );
        await writeFile(
          f.configFile,
          (await readFile(f.configFile, 'utf8')) +
            `
[modes."report-mode@1".sandbox]
backend = "docker"
image = "saturn-sandbox:latest"
network = "none"
retention = { mode = "on_success" }
[modes."report-mode@1".tools]
process_manager = true
workspace_tools = false
[modes."report-mode@1".plugins.report]
enabled = true
entry = "./report.mjs"
allowed_tools = ["job_report"]
`,
        );
        await f.start();
        const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
        const { runId, turnId } = (await f.send({
          type: 'run.submit',
          input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Build a fixture report.' }] },
        })) as { runId: RunId; turnId: TurnId };
        async function approve(approved: boolean) {
          const [pending] = await f.store.toolReader.pending(turnId);
          await f.send({
            type: 'tool.approval.resolve',
            resume: true,
            decision: {
              approvalId: pending!.approval!.request.approvalId,
              toolCallId: pending!.call.id,
              approved,
              decidedAt: new Date().toISOString(),
              decidedBy: 'test',
              reason: 'Select only the first report',
            },
          });
        }
        await f.waitFor(runId, 'paused');
        await approve(true);
        await expect.poll(() => f.fixture.requests.length).toBe(2);
        await f.waitFor(runId, 'paused');
        const workDir = stub.started[0]!.spec.workDirHost;
        const [jobDirectory] = (await readdir(workDir)).filter((name) => name.startsWith('.saturn-job-'));
        const unpublished = path.join(workDir, jobDirectory!, 'report.txt');
        expect(await readFile(unpublished, 'utf8')).toBe('sandbox report');
        await f.stop();
        await f.start();
        await expect.poll(() => stub.started.length).toBe(2);
        expect(stub.started[1]!.spec.workDirHost).toBe(workDir);
        expect(await readFile(unpublished, 'utf8')).toBe('sandbox report');
        await approve(false);
        await f.waitFor(runId, exitCode === 0 ? 'completed' : 'failed');
        expect(startJob).toHaveBeenCalledTimes(1);
        const jobs = path.join(workspaceDataDir(f.root), 'sessions', sessionId, 'plugins', 'report', 'jobs');
        if (exitCode === 0) {
          const [job] = await readdir(jobs);
          expect(await readFile(path.join(jobs, job!, 'files', 'report.txt'), 'utf8')).toBe('sandbox report');
          await expect
            .poll(async () =>
              access(unpublished).then(
                () => true,
                () => false,
              ),
            )
            .toBe(false);
        } else {
          const result = await f.send({ type: 'run.query', runId });
          expect(result).toMatchObject({ error: { code: 'JOB_EXPORT_FAILED' } });
          expect(await readFile(unpublished, 'utf8')).toBe('sandbox report');
          await expect(access(jobs)).rejects.toMatchObject({ code: 'ENOENT' });
        }
      } finally {
        await f.close();
      }
    },
  );

  it('enforces fail-closed onActivate preflight, cleans orphan containers, and supports explicit unsafe fallback', async () => {
    const missingDaemon = createMockRunner({
      runtimeOk: false,
      runtimeReason: 'No Docker daemon',
      orphans: [{ id: 'old-container', name: 'old-container', labels: {} }],
      orphanNetworks: [{ id: 'old-network', name: 'old-network', labels: {} }],
    });
    const f1 = await createSandboxHarness(() => ({ response: nativeResponse() }), {
      mode: 'container@1',
      runner: missingDaemon.runner,
    });
    try {
      await expect(f1.start()).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
      expect(missingDaemon.removed).toEqual([]);
      expect(missingDaemon.removedNetworks).toEqual([]);
    } finally {
      await f1.close();
    }

    const missingImage = createMockRunner({
      runtimeOk: true,
      hasImage: false,
      orphans: [{ id: 'orphan-123', name: 'saturn-orphan', labels: { 'saturn.managed': 'true' } }],
    });
    const f2 = await createSandboxHarness(() => ({ response: nativeResponse() }), {
      mode: 'container@1',
      runner: missingImage.runner,
    });
    try {
      await expect(f2.start()).rejects.toMatchObject({ code: 'SANDBOX_IMAGE_MISSING' });
      expect(missingImage.removed).toContain('orphan-123');
    } finally {
      await f2.close();
    }

    // With explicit --allow-unsafe-sandbox-fallback, Host starts and reports fallbackActive
    const fallbackRunner = createMockRunner({ runtimeOk: false });
    const f3 = await createSandboxHarness(() => ({ response: nativeResponse() }), {
      mode: 'container@1',
      allowUnsafeSandboxFallback: true,
      runner: fallbackRunner.runner,
    });
    try {
      await f3.start();
      expect(f3.host.status.sandbox).toMatchObject({
        backend: 'docker',
        state: 'fallback_host',
        fallbackActive: true,
        activeContainers: 0,
      });
    } finally {
      await f3.close();
    }
  });

  it('routes main and worker tools into isolated containers and cleans up on completion', async () => {
    const mock = createMockRunner();
    let mainStep = 0;
    let roStep = 0;
    let rwStep = 0;
    const toml = `
version = 1
default_profile = "fixture"
workspace_tools = true

[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "__BASE_URL__"
model_id = "fixed"
credential_ref = "env:SATURN_SANDBOX_TEST_KEY"

__CAPS_TOML__

${containerModeToml}
[[modes."container@1".prompts.roles.worker]]
text = "SANDBOX_WORKER_FIXTURE"
`;

    const f = await createSandboxHarness(
      (body) => {
        const inputText = JSON.stringify(body.input);
        const isWorker = String(body.instructions).includes('SANDBOX_WORKER_FIXTURE');
        const outputs = (body.input as Array<{ type: string; call_id?: string; output?: string }>).filter(
          (i) => i.type === 'function_call_output',
        );

        if (isWorker) {
          if (inputText.includes('AUDIT_ONLY')) {
            if (roStep === 0) {
              roStep++;
              return {
                response: nativeResponse([
                  callItem(
                    'write_file',
                    JSON.stringify({ path: 'should-fail.txt', content: 'x' }),
                    'ro-write',
                  ),
                  callItem('read_file', JSON.stringify({ path: 'target.txt' }), 'ro-read'),
                ]),
              };
            }
            return { response: nativeResponse() };
          }
          if (inputText.includes('BUILD_FIXTURE') && rwStep === 0) {
            rwStep++;
            return {
              response: nativeResponse([
                callItem('shell', JSON.stringify({ command: 'touch worker_marker' }), 'rw-shell'),
              ]),
            };
          }
          return { response: nativeResponse() };
        }

        if (mainStep === 0) {
          mainStep++;
          return {
            response: nativeResponse([
              callItem('shell', JSON.stringify({ command: 'echo main_probe' }), 'main-shell'),
            ]),
          };
        }
        if (mainStep === 1 && outputs.some((o) => o.call_id === 'main-shell')) {
          mainStep++;
          return {
            response: nativeResponse([
              callItem(
                'spawn_team',
                JSON.stringify({
                  reason: 'Parallel review and build',
                  members: [
                    {
                      id: 'auditor',
                      parent: 'main',
                      workSubpath: 'chal-a',
                      task: 'AUDIT_ONLY inspect files',
                      sandboxProfile: 'readonly',
                    },
                    {
                      id: 'builder',
                      parent: 'main',
                      workSubpath: 'chal-a',
                      task: 'BUILD_FIXTURE',
                      sandboxProfile: 'default',
                    },
                  ],
                }),
                'spawn-workers',
              ),
            ]),
          };
        }
        return { response: nativeResponse() };
      },
      { mode: 'container@1', tomlOverride: toml, runner: mock.runner },
    );

    try {
      await mkdir(path.join(f.root, 'chal-a'), { recursive: true });
      await writeFile(path.join(f.root, 'chal-a', 'target.txt'), 'challenge target\n', 'utf8');
      await writeFile(path.join(f.root, 'chal-a', '.env'), 'SECRET_SHOULD_NOT_ENTER_SANDBOX=1\n', 'utf8');
      await f.start();
      expect(f.host.status.sandbox).toMatchObject({
        backend: 'docker',
        state: 'ready',
        fallbackActive: false,
      });

      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Audit target' }],
        },
      })) as { runId: RunId };

      await f.waitFor(runId, 'completed', 30_000);

      // Main + 2 workers = 3 isolated containers started and all 3 force-removed on completion
      expect(mock.started).toHaveLength(3);
      const mainContainer = mock.started.find((s) => s.spec.memberId === 'main')!;
      const auditorContainer = mock.started.find((s) => s.spec.memberId === 'auditor')!;
      const builderContainer = mock.started.find((s) => s.spec.memberId === 'builder')!;

      expect(mainContainer.spec.workDirReadOnly).toBe(false);
      expect(auditorContainer.spec.workDirReadOnly).toBe(true);
      expect(auditorContainer.spec.network).toBe('none');
      expect(builderContainer.spec.workDirReadOnly).toBe(false);

      // .saturn and .env must NOT exist inside sandbox workDir
      await expect(access(path.join(mainContainer.spec.workDirHost, '.saturn'))).rejects.toThrow();
      await expect(access(path.join(mainContainer.spec.workDirHost, '.env'))).rejects.toThrow();
      await expect(access(path.join(builderContainer.spec.workDirHost, '.saturn'))).rejects.toThrow();
      await expect(access(path.join(builderContainer.spec.workDirHost, '.env'))).rejects.toThrow();
      await expect(
        access(path.join(builderContainer.spec.workDirHost, 'target.txt')),
      ).resolves.toBeUndefined();

      // Environment context enriched with Sandbox probe, container workdir, boundaries, and no readonly command list
      const mainInstructions = environmentText(f.fixture.requests[0]!.body);
      expect(mainInstructions).toContain('Workspace root: /workspace');
      expect(mainInstructions).not.toContain(`Workspace root: ${f.root}`);
      expect(mainInstructions).not.toContain('Available read-only commands:');
      expect(mainInstructions).toContain('Sandbox: backend=docker');
      expect(mainInstructions).toContain('Sandbox probe:');
      expect(mainInstructions).toContain('Sandbox boundaries:');

      // Commands routed to separate containers by agentSessionId
      expect(mock.execCalls).toContainEqual({
        containerId: mainContainer.containerId,
        command: ['/bin/sh', '-c', 'echo main_probe'],
        workdir: '/workspace',
      });
      expect(mock.execCalls).toContainEqual({
        containerId: builderContainer.containerId,
        command: ['/bin/sh', '-c', 'touch worker_marker'],
        workdir: '/workspace',
      });

      // The read-only worker can read files in its assigned directory.
      const details = await f.store.runDetails(runId);
      const roWrite = details.tools.find((t) => t.call.providerCallId === 'ro-write');
      expect(roWrite?.result?.outcome).toMatchObject({
        status: 'denied',
        error: { code: 'SANDBOX_READONLY' },
      });
      const roRead = details.tools.find((t) => t.call.providerCallId === 'ro-read');
      expect(roRead?.result?.outcome.status).toBe('success');

      // Run completion is committed before the Host finishes sandbox teardown.
      await expect
        .poll(() => mock.removed)
        .toEqual(
          expect.arrayContaining([
            mainContainer.containerId,
            auditorContainer.containerId,
            builderContainer.containerId,
          ]),
        );
      const mainMetaFile = path.join(
        workspaceDataDir(f.root),
        'sessions',
        sessionId,
        'sandboxes',
        runId,
        'main',
        'meta.json',
      );
      await expect
        .poll(async () => JSON.parse(await readFile(mainMetaFile, 'utf8')).status)
        .toBe('completed');
    } finally {
      await f.close();
    }
  }, 60_000);

  it('enforces disk soft-limit guard', async () => {
    const mock = createMockRunner({
      async onExec(spec) {
        if (spec.hostWorkDir) {
          // Exceed 1 MiB soft limit
          await writeFile(path.join(spec.hostWorkDir, 'big.bin'), Buffer.alloc(1.5 * 1024 * 1024));
        }
        return { stdout: 'wrote big file', exitCode: 0 };
      },
    });
    const toml = `
version = 1
default_profile = "fixture"
workspace_tools = true
[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "__BASE_URL__"
model_id = "fixed"
credential_ref = "env:SATURN_SANDBOX_TEST_KEY"

__CAPS_TOML__

[modes."quota@1".tools]
workspace_tools = true
permission_mode = "full"

[modes."quota@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
image = "saturn-sandbox:latest"
network = "none"
resources = { disk_soft_limit_mb = 1 }
retention = { mode = "always" }
fallback_policy = "fail_closed"
`;
    let called = false;
    const f = await createSandboxHarness(
      () => {
        if (!called) {
          called = true;
          return {
            response: nativeResponse([callItem('shell', JSON.stringify({ command: 'dd' }), 'quota-call')]),
          };
        }
        return { response: nativeResponse() };
      },
      { mode: 'quota@1', tomlOverride: toml, runner: mock.runner },
    );
    try {
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const { runId } = (await f.send({
        type: 'run.submit',
        input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Trigger disk limit' }] },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');

      const details = await f.store.runDetails(runId);
      const call = details.tools.find((t) => t.call.providerCallId === 'quota-call');
      expect(call?.result?.outcome).toMatchObject({
        status: 'error',
        error: { code: 'SANDBOX_DISK_LIMIT_EXCEEDED' },
      });
      expect(mock.removed).toContain(mock.started[0]!.containerId);
    } finally {
      await f.close();
    }
  });

  it('tears down active sandbox containers on run cancellation and Host shutdown', async () => {
    const mock = createMockRunner();
    let releaseFirstRun!: () => void;
    let firstTurnEntered!: () => void;
    const firstRunEntered = new Promise<void>((resolve) => {
      firstTurnEntered = resolve;
    });
    const firstTurnHold = new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    });

    let releaseSecondRun!: () => void;
    let secondTurnEntered!: () => void;
    const secondRunEntered = new Promise<void>((resolve) => {
      secondTurnEntered = resolve;
    });
    const secondTurnHold = new Promise<void>((resolve) => {
      releaseSecondRun = resolve;
    });

    let callIndex = 0;
    const f = await createSandboxHarness(
      async () => {
        callIndex += 1;
        if (callIndex === 1) {
          firstTurnEntered();
          await firstTurnHold;
          return { response: nativeResponse() };
        }
        secondTurnEntered();
        await secondTurnHold;
        return { response: nativeResponse() };
      },
      { mode: 'container@1', runner: mock.runner },
    );
    try {
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();

      // 1. Run cancellation removes active container
      const { runId: run1 } = (await f.send({
        type: 'run.submit',
        input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Cancel me' }] },
      })) as { runId: RunId };
      await firstRunEntered;
      expect(mock.started.length).toBeGreaterThanOrEqual(1);
      const cid1 = mock.started[0]!.containerId;
      await f.send({ type: 'run.cancel', runId: run1, reason: 'user cancelled' });
      releaseFirstRun();
      await f.waitFor(run1, 'cancelled');
      await expect.poll(() => mock.removed).toContain(cid1);

      // 2. Host shutdown (dispose) force-removes active container
      await f.send({
        type: 'run.submit',
        input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Shutdown during run' }] },
      });
      await secondRunEntered;
      await expect.poll(() => mock.started.length).toBeGreaterThanOrEqual(2);
      const cid2 = mock.started[1]!.containerId;
      releaseSecondRun();
      await f.stop();
      expect(mock.removed).toContain(cid2);
    } finally {
      releaseFirstRun?.();
      releaseSecondRun?.();
      await f.close();
    }
  });

  it('exposes sandbox_target_* only in configured container mode and hides them in default@1 and unsafe fallback', async () => {
    const secMock = createMockRunner();
    const sec = await createSandboxHarness(() => ({ response: nativeResponse() }), {
      mode: 'container@1',
      runner: secMock.runner,
    });
    try {
      await sec.start();
      const { workspaceId, sessionId } = await sec.createWorkspaceAndSession();
      const { runId } = (await sec.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'List tools' }],
        },
      })) as { runId: RunId };
      await sec.waitFor(runId, 'completed');
      const req = sec.fixture.requests[0]!.body;
      const toolNames = ((req.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(toolNames).toEqual(
        expect.arrayContaining(['sandbox_target_up', 'sandbox_target_down', 'sandbox_target_logs']),
      );
      expect(environmentText(req)).toContain('Sandbox boundaries:');
      expect(environmentText(req)).toContain('sandbox_target_up');
    } finally {
      await sec.close();
    }

    const def = await createSandboxHarness(() => ({ response: nativeResponse() }), { mode: 'default@1' });
    try {
      await def.start();
      const { workspaceId, sessionId } = await def.createWorkspaceAndSession();
      const { runId } = (await def.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Default' }],
        },
      })) as { runId: RunId };
      await def.waitFor(runId, 'completed');
      const toolNames = ((def.fixture.requests[0]!.body.tools as { name: string }[]) ?? []).map(
        (t) => t.name,
      );
      expect(toolNames).not.toContain('sandbox_target_up');
      expect(toolNames).not.toContain('sandbox_target_down');
      expect(toolNames).not.toContain('sandbox_target_logs');
    } finally {
      await def.close();
    }

    const fbMock = createMockRunner({ runtimeOk: false });
    const fb = await createSandboxHarness(() => ({ response: nativeResponse() }), {
      mode: 'container@1',
      allowUnsafeSandboxFallback: true,
      runner: fbMock.runner,
    });
    try {
      await fb.start();
      const { workspaceId, sessionId } = await fb.createWorkspaceAndSession();
      const { runId } = (await fb.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Fallback' }],
        },
      })) as { runId: RunId };
      await fb.waitFor(runId, 'completed');
      const toolNames = ((fb.fixture.requests[0]!.body.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(toolNames).not.toContain('sandbox_target_up');
      expect(toolNames).not.toContain('sandbox_target_down');
      expect(toolNames).not.toContain('sandbox_target_logs');
    } finally {
      await fb.close();
    }
  });

  it('manages isolated --internal network, target lifecycle, guardrails, and teardownRun cleanup', async () => {
    const mock = createMockRunner({ targetLogs: 'socat listening on 9999\n' });
    let step = 0;
    const f = await createSandboxHarness(
      () => {
        step += 1;
        if (step === 1) {
          return {
            response: nativeResponse([
              callItem(
                'sandbox_target_up',
                JSON.stringify({
                  name: 'chal_srv',
                  command: 'socat TCP-LISTEN:9999,reuseaddr,fork EXEC:/workspace/chal',
                  port: 9999,
                  capabilities: ['SYS_CHROOT'],
                  seedFiles: { '/flag': 'flag{LOCAL_TARGET_TEST}' },
                }),
                'up-1',
              ),
              callItem(
                'sandbox_target_up',
                JSON.stringify({
                  name: 'bad_cap',
                  command: 'sleep 10',
                  port: 9001,
                  capabilities: ['SYS_ADMIN'],
                }),
                'bad-cap',
              ),
              callItem(
                'sandbox_target_up',
                JSON.stringify({
                  name: 'bad_seed',
                  command: 'sleep 10',
                  port: 9002,
                  seedFiles: { '/etc/passwd': 'root:x:0:0::/:/bin/sh' },
                }),
                'bad-seed',
              ),
              callItem(
                'sandbox_target_up',
                JSON.stringify({
                  name: 'bad_trav',
                  command: 'sleep 10',
                  port: 9003,
                  seedFiles: { '/../flag': 'nope' },
                }),
                'bad-trav',
              ),
            ]),
          };
        }
        if (step === 2) {
          return {
            response: nativeResponse([
              callItem('sandbox_target_logs', JSON.stringify({ name: 'chal_srv', tailLines: 20 }), 'logs-1'),
              callItem(
                'sandbox_target_up',
                JSON.stringify({
                  name: 'chal_srv',
                  command: 'sleep 10',
                  port: 9004,
                }),
                'dup-name',
              ),
              callItem(
                'sandbox_target_up',
                JSON.stringify({
                  name: 'second_svc',
                  command: 'python3 -m http.server 8080',
                  port: 8080,
                }),
                'up-2',
              ),
            ]),
          };
        }
        if (step === 3) {
          return {
            response: nativeResponse([
              callItem(
                'sandbox_target_up',
                JSON.stringify({
                  name: 'third_svc',
                  command: 'sleep 10',
                  port: 8081,
                }),
                'over-limit',
              ),
              callItem('sandbox_target_down', JSON.stringify({ name: 'chal_srv' }), 'down-1'),
            ]),
          };
        }
        return { response: nativeResponse() };
      },
      { mode: 'container@1', runner: mock.runner },
    );

    try {
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const { runId } = (await f.send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          permissionMode: 'full',
          content: [{ type: 'text', text: 'Verify target channel' }],
        },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');

      const details = await f.store.runDetails(runId);
      const byCall = new Map(details.tools.map((t) => [t.call.providerCallId, t.result?.outcome]));

      const up1 = byCall.get('up-1')!;
      expect(up1.status).toBe('success');
      if (up1.status === 'success') {
        expect(up1.data).toMatchObject({
          name: 'chal_srv',
          host: 'chal_srv',
          port: 9999,
          status: 'running',
          initialLogs: 'socat listening on 9999\n',
        });
      }

      // Network created --internal and main sandbox connected
      expect(mock.createdNetworks).toHaveLength(1);
      const netName = mock.createdNetworks[0]!.name;
      expect(netName).toMatch(/^saturn-net-/);
      expect(mock.createdNetworks[0]!.labels).toMatchObject({
        'saturn.managed': 'true',
        'saturn.run_id': runId,
      });
      const mainCid = mock.started[0]!.containerId;
      expect(mock.connectedNetworks).toEqual([{ networkName: netName, containerId: mainCid }]);
      const idxNetCreate = mock.operations.indexOf(`network.create:${netName}`);
      const idxNetConnect = mock.operations.indexOf(`network.connect:${netName}:${mainCid}`);
      expect(idxNetCreate).toBeGreaterThan(-1);
      expect(idxNetConnect).toBeGreaterThan(idxNetCreate);

      // Target container spec checks: isolated snapshot workDir, SYS_CHROOT, :ro seed mount
      expect(mock.startedTargets).toHaveLength(2);
      const target1 = mock.startedTargets[0]!;
      expect(target1.spec.networkName).toBe(netName);
      expect(target1.spec.networkAlias).toBe('chal_srv');
      expect(target1.spec.capAdd).toEqual(['SYS_CHROOT']);
      expect(target1.spec.workDirHost).not.toBe(f.root);
      expect(target1.spec.workDirHost).not.toBe(mock.started[0]!.spec.workDirHost);
      expect(target1.spec.seedMounts).toHaveLength(1);
      expect(target1.spec.seedMounts![0]!.containerPath).toBe('/flag');

      // Guardrail rejections
      expect(byCall.get('bad-cap')).toMatchObject({
        status: 'error',
        error: { code: 'SANDBOX_TARGET_CAPABILITY_DENIED' },
      });
      expect(byCall.get('bad-seed')).toMatchObject({
        status: 'error',
        error: { code: 'SANDBOX_TARGET_SEED_PATH_INVALID' },
      });
      expect(byCall.get('bad-trav')).toMatchObject({
        status: 'error',
        error: { code: 'SANDBOX_TARGET_SEED_PATH_INVALID' },
      });
      expect(byCall.get('dup-name')).toMatchObject({
        status: 'error',
        error: { code: 'SANDBOX_TARGET_ALREADY_EXISTS' },
      });
      expect(byCall.get('over-limit')).toMatchObject({
        status: 'error',
        error: { code: 'SANDBOX_TARGET_LIMIT_EXCEEDED' },
      });

      // Logs & explicit down
      expect(byCall.get('logs-1')).toMatchObject({
        status: 'success',
        data: { name: 'chal_srv', logs: 'socat listening on 9999\n', truncated: false },
      });
      expect(byCall.get('down-1')).toMatchObject({
        status: 'success',
        data: { name: 'chal_srv', status: 'stopped' },
      });
      await expect(access(path.dirname(target1.spec.seedMounts![0]!.hostPath))).rejects.toThrow();

      // Observe the last teardown operation before checking the order of the whole sequence.
      await expect.poll(() => mock.removed).toContain(mainCid);
      const target2Cid = mock.startedTargets[1]!.containerId;
      const idxTarget2Rm = mock.operations.indexOf(`container.remove:${target2Cid}`);
      const idxDisconnect = mock.operations.indexOf(`network.disconnect:${netName}:${mainCid}`);
      const idxNetRm = mock.operations.indexOf(`network.remove:${netName}`);
      const idxMainRm = mock.operations.indexOf(`container.remove:${mainCid}`);
      expect(idxTarget2Rm).toBeGreaterThan(-1);
      expect(idxDisconnect).toBeGreaterThan(idxTarget2Rm);
      expect(idxNetRm).toBeGreaterThan(idxDisconnect);
      expect(idxMainRm).toBeGreaterThan(idxNetRm);
    } finally {
      await f.close();
    }
  });

  it('returns SANDBOX_TARGET_DISABLED when target tools are invoked with disabled sandbox manager', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/sandbox-disabled-'));
    try {
      const defaultMode = BUILTIN_MODES.find((m) => m.ref === 'default@1')!;
      const manager = createSandboxManager({
        root: dir,
        mode: defaultMode,
        logger: { info: () => {}, error: () => {} },
      });
      await manager.activate();
      const [up, down, logs] = createSandboxTargetToolBindings(manager);
      const ctx = {
        workspaceId: 'ws-1' as WorkspaceId,
        sessionId: 'sess-1' as SessionId,
        runId: 'run-1' as RunId,
        agentId: 'agent-1' as AgentId,
        agentSessionId: 'agent-sess-1' as AgentSessionId,
        turnId: 'turn-1' as TurnId,
        attemptId: 'att-1' as AttemptId,
        executionKey: 'exec-1',
        workingDirectory: dir,
        signal: new AbortController().signal,
        logger: { info: () => {}, error: () => {} },
      };
      expect(await up!.handler.invoke({ command: 'sleep 1', port: 9999 }, ctx)).toMatchObject({
        effect: 'none',
        outcome: { status: 'error', error: { code: 'SANDBOX_TARGET_DISABLED' } },
      });
      expect(await down!.handler.invoke({}, ctx)).toMatchObject({
        effect: 'none',
        outcome: { status: 'error', error: { code: 'SANDBOX_TARGET_DISABLED' } },
      });
      expect(await logs!.handler.invoke({}, ctx)).toMatchObject({
        effect: 'none',
        outcome: { status: 'error', error: { code: 'SANDBOX_TARGET_DISABLED' } },
      });
      await manager.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('supports heavy sandbox bridge network, readonlyMounts without snapshot copy, and optional KVM fallback diagnostics', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/sandbox-heavy-'));
    try {
      const workspaceDir = path.join(dir, 'workspace');
      const readonlySrc = path.join(dir, 'external-kernel-src');
      await mkdir(workspaceDir, { recursive: true });
      await mkdir(readonlySrc, { recursive: true });
      await writeFile(path.join(workspaceDir, 'init.c'), 'int main(){return 0;}\n', 'utf8');
      await writeFile(path.join(readonlySrc, 'Makefile'), 'all:\n\techo ok\n', 'utf8');

      const parsed = parseProviderToml(`
version = 1
default_profile = "fixture"
[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "https://example.invalid/v1"
model_id = "fixed"
credential_ref = "env:KEY"

[modes."security-heavy@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
image = "saturn-sandbox:latest"
network = "bridge"
kvm = true
readonly_mounts = [{ host_path = "${readonlySrc.replaceAll('\\', '\\\\')}", container_path = "/readonly/kernel-src" }]
resources = { cpus = 4, memory_mb = 8192, pids_limit = 512, disk_soft_limit_mb = 8192 }
fallback_policy = "fail_closed"
`);
      const heavyMode = parsed.modes!['security-heavy@1']!;
      const modeDef = {
        ref: 'security-heavy@1',
        displayName: 'Heavy',
        description: 'Heavy',
        sandbox: {
          backend: 'docker' as const,
          scope: 'per_run_and_worker' as const,
          image: heavyMode.sandbox!.image!,
          network: heavyMode.sandbox!.network!,
          kvm: heavyMode.sandbox!.kvm!,
          readonlyMounts: heavyMode.sandbox!.readonly_mounts!.map((m) => ({
            hostPath: m.host_path,
            containerPath: m.container_path,
          })),
          resources: { cpus: 4, memoryMb: 8192, pidsLimit: 512, diskSoftLimitMb: 8192 },
          fallbackPolicy: 'fail_closed' as const,
        },
      };

      const infoLogs: Array<{ meta: unknown; msg: string }> = [];
      const mockNoKvm = createMockRunner();
      const mgrNoKvm = createSandboxManager({
        root: workspaceDir,
        mode: modeDef,
        logger: {
          info: (meta, msg) => infoLogs.push({ meta, msg }),
          error: () => {},
        },
        runner: mockNoKvm.runner,
        checkKvmAvailable: () => false,
      });
      await mgrNoKvm.activate();
      await mgrNoKvm.ensureMainSandbox('run-heavy-1' as RunId, 'sess-heavy-1' as AgentSessionId);
      expect(mockNoKvm.started[0]!.spec.network).toBe('bridge');
      expect(mockNoKvm.started[0]!.spec.kvm).toBeUndefined();
      expect(mockNoKvm.started[0]!.spec.readonlyMounts).toEqual([
        { hostPath: path.resolve(readonlySrc), containerPath: '/readonly/kernel-src' },
      ]);
      // readonlyMounts are mounted directly as :ro and NOT copied into workspace snapshot workDir
      await expect(access(path.join(mockNoKvm.started[0]!.spec.workDirHost, 'Makefile'))).rejects.toThrow();
      await expect(
        access(path.join(mockNoKvm.started[0]!.spec.workDirHost, 'init.c')),
      ).resolves.toBeUndefined();
      expect(
        infoLogs.some(
          (entry) => (entry.meta as { code?: string } | undefined)?.code === 'SANDBOX_KVM_UNAVAILABLE',
        ),
      ).toBe(true);
      expect(mgrNoKvm.getProbeContext('run-heavy-1' as RunId)).toMatchObject({
        network: 'bridge',
        image: 'saturn-sandbox:latest',
      });
      expect(mgrNoKvm.getProbeContext('run-heavy-1' as RunId)?.kvmActive).toBeUndefined();
      await mgrNoKvm.dispose();

      const mockWithKvm = createMockRunner();
      const mgrWithKvm = createSandboxManager({
        root: workspaceDir,
        mode: modeDef,
        logger: { info: () => {}, error: () => {} },
        runner: mockWithKvm.runner,
        checkKvmAvailable: () => true,
      });
      await mgrWithKvm.activate();
      await mgrWithKvm.ensureMainSandbox('run-heavy-2' as RunId, 'sess-heavy-2' as AgentSessionId);
      expect(mockWithKvm.started[0]!.spec.kvm).toBe(true);
      expect(mgrWithKvm.getProbeContext('run-heavy-2' as RunId)?.kvmActive).toBe(true);
      await mgrWithKvm.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('isolates worker snapshots via workSubpath, inherits parent subpath at depth 2, and rejects traversal', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/sandbox-subpath-'));
    try {
      const workspaceDir = path.join(dir, 'workspace');
      await mkdir(path.join(workspaceDir, 'svc-a'), { recursive: true });
      await mkdir(path.join(workspaceDir, 'svc-b'), { recursive: true });
      await writeFile(path.join(workspaceDir, 'svc-a', 'a.txt'), 'service a\n', 'utf8');
      await writeFile(path.join(workspaceDir, 'svc-b', 'b.txt'), 'service b\n', 'utf8');

      const mock = createMockRunner();
      const mgr = createSandboxManager({
        root: workspaceDir,
        mode: {
          ...containerMode,
          sandbox: {
            ...containerMode.sandbox!,
            fallbackPolicy: 'fail_closed',
          },
        },
        logger: { info: () => {}, error: () => {} },
        runner: mock.runner,
      });
      await mgr.activate();

      const runId = 'run-subpath-1' as RunId;
      await mgr.ensureMainSandbox(runId, 'as_main_subpath' as AgentSessionId);
      const asA = 'as_worker_a' as AgentSessionId;
      await mgr.ensureWorkerSandbox({
        runId,
        memberId: 'w-a',
        agentSessionId: asA,
        workSubpath: 'svc-a',
      });
      const workerSpec = mock.started[1]!.spec;
      await expect(access(path.join(workerSpec.workDirHost, 'a.txt'))).resolves.toBeUndefined();
      await expect(access(path.join(workerSpec.workDirHost, 'b.txt'))).rejects.toThrow();

      await expect(
        mgr.ensureWorkerSandbox({
          runId,
          memberId: 'w-bad',
          agentSessionId: 'as_worker_bad' as AgentSessionId,
          workSubpath: '../escape',
        }),
      ).rejects.toMatchObject({ code: 'SANDBOX_CONFIG_INVALID' });

      const asLeaf = 'as_worker_a_leaf' as AgentSessionId;
      await mgr.ensureWorkerSandbox({
        runId,
        memberId: 'w-a-leaf',
        agentSessionId: asLeaf,
        parentAgentSessionId: asA,
      });
      const leafSpec = mock.started[2]!.spec;
      await expect(access(path.join(leafSpec.workDirHost, 'a.txt'))).resolves.toBeUndefined();
      await expect(access(path.join(leafSpec.workDirHost, 'b.txt'))).rejects.toThrow();

      await mgr.ensureWorkerSandbox({
        runId,
        memberId: 'w-new',
        agentSessionId: 'as_worker_new' as AgentSessionId,
        workSubpath: 'new-service',
      });
      await expect(access(path.join(workspaceDir, 'new-service'))).resolves.toBeUndefined();

      await writeFile(path.join(workspaceDir, 'not-a-directory'), 'file\n', 'utf8');
      await expect(
        mgr.ensureWorkerSandbox({
          runId,
          memberId: 'w-file',
          agentSessionId: 'as_worker_file' as AgentSessionId,
          workSubpath: 'not-a-directory',
        }),
      ).rejects.toMatchObject({ code: 'SANDBOX_CONFIG_INVALID' });
      await expect(
        mgr.ensureWorkerSandbox({
          runId,
          memberId: 'w-absolute',
          agentSessionId: 'as_worker_absolute' as AgentSessionId,
          workSubpath: path.join(workspaceDir, 'absolute'),
        }),
      ).rejects.toMatchObject({ code: 'SANDBOX_CONFIG_INVALID' });

      await mgr.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('isolates target services per_member across workers and enforces workerAllowTargetServices', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/sandbox-per-member-'));
    try {
      const workspaceDir = path.join(dir, 'workspace');
      await mkdir(path.join(workspaceDir, 'chal-1'), { recursive: true });
      await writeFile(path.join(workspaceDir, 'chal-1', 'app.txt'), 'ok\n', 'utf8');

      // 1. workerAllowTargetServices = false rejects worker startTarget
      const mockDenied = createMockRunner();
      const mgrDenied = createSandboxManager({
        root: workspaceDir,
        mode: {
          ...containerMode,
          sandbox: {
            ...containerMode.sandbox!,
            allowTargetServices: true,
            workerAllowTargetServices: false,
          },
        },
        logger: { info: () => {}, error: () => {} },
        runner: mockDenied.runner,
      });
      await mgrDenied.activate();
      const deniedRun = 'run-target-denied' as RunId;
      const deniedWorker = 'as_denied_w1' as AgentSessionId;
      await mgrDenied.ensureMainSandbox(deniedRun, 'as_denied_main' as AgentSessionId);
      await mgrDenied.ensureWorkerSandbox({
        runId: deniedRun,
        memberId: 'w1',
        agentSessionId: deniedWorker,
        workSubpath: 'chal-1',
      });
      await expect(
        mgrDenied.startTarget({
          runId: deniedRun,
          agentSessionId: deniedWorker,
          name: 'target',
          command: 'python3 -m http.server 8080',
          port: 8080,
          readyTimeoutMs: 2000,
        }),
      ).rejects.toMatchObject({ code: 'SANDBOX_TARGET_DISABLED' });
      await mgrDenied.dispose();

      // 2. workerAllowTargetServices = true isolates targets and --internal networks per_member
      const mock = createMockRunner();
      const mgr = createSandboxManager({
        root: workspaceDir,
        mode: {
          ...containerMode,
          sandbox: {
            ...containerMode.sandbox!,
            allowTargetServices: true,
            workerAllowTargetServices: true,
            maxTargetsPerRun: 4,
            maxConcurrentContainers: 10,
          },
        },
        logger: { info: () => {}, error: () => {} },
        runner: mock.runner,
      });
      await mgr.activate();
      const runId = 'run-per-member' as RunId;
      const as1 = 'as_worker_1' as AgentSessionId;
      const as2 = 'as_worker_2' as AgentSessionId;
      await mgr.ensureMainSandbox(runId, 'as_main_pm' as AgentSessionId);
      await mgr.ensureWorkerSandbox({ runId, memberId: 'w1', agentSessionId: as1, workSubpath: 'chal-1' });
      await mgr.ensureWorkerSandbox({ runId, memberId: 'w2', agentSessionId: as2, workSubpath: 'chal-1' });

      const t1 = await mgr.startTarget({
        runId,
        agentSessionId: as1,
        name: 'target',
        command: 'python3 -m http.server 8080',
        port: 8080,
        readyTimeoutMs: 2000,
      });
      const t2 = await mgr.startTarget({
        runId,
        agentSessionId: as2,
        name: 'target',
        command: 'python3 -m http.server 8080',
        port: 8080,
        readyTimeoutMs: 2000,
      });

      expect(mock.createdNetworks).toHaveLength(2);
      const net1 = mock.createdNetworks[0]!.name;
      const net2 = mock.createdNetworks[1]!.name;
      expect(net1).not.toBe(net2);
      expect(t1.targetId).not.toBe(t2.targetId);
      expect(t1.network).toBe(net1);
      expect(t2.network).toBe(net2);
      const w1Cid = mock.started[1]!.containerId;
      const w2Cid = mock.started[2]!.containerId;
      expect(mock.connectedNetworks).toEqual(
        expect.arrayContaining([
          { networkName: net1, containerId: w1Cid },
          { networkName: net2, containerId: w2Cid },
        ]),
      );
      expect(mock.connectedNetworks.some((c) => c.containerId === w1Cid && c.networkName === net2)).toBe(
        false,
      );

      await mgr.stopTarget(runId, 'target', as1);
      await expect(mgr.getTargetLogs(runId, 'target', 20, as1)).rejects.toMatchObject({
        code: 'SANDBOX_TARGET_NOT_FOUND',
      });
      await expect(mgr.getTargetLogs(runId, 'target', 20, as2)).resolves.toMatchObject({
        logs: expect.any(String),
      });
      await mgr.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('excludes nested dependency and build caches from Run, Worker, and Target snapshots before counting disk usage', async () => {
    const root = await mkdtemp(path.resolve('.tmp/sandbox-snapshot-exclude-'));
    const mock = createMockRunner();
    const manager = createSandboxManager({
      root,
      mode: { ...containerMode, sandbox: { ...containerMode.sandbox, resources: { diskSoftLimitMb: 1 } } },
      logger: { info: () => {}, error: () => {} },
      runner: mock.runner,
    });
    try {
      const project = path.join(root, 'project');
      for (const directory of ['node_modules', '.venv', 'target']) {
        await mkdir(path.join(project, 'nested', directory), { recursive: true });
        await writeFile(path.join(project, 'nested', directory, 'heavy.bin'), Buffer.alloc(2 * 1024 * 1024));
      }
      await writeFile(path.join(project, 'source.txt'), 'keep');
      await writeFile(path.join(project, 'target'), 'same-named file stays');
      await writeFile(path.join(project, '.env.local'), 'example-secret');
      await manager.activate();
      const runId = 'cache-run' as RunId;
      const main = 'cache-main' as AgentSessionId;
      const worker = 'cache-worker' as AgentSessionId;
      await manager.ensureMainSandbox(runId, main);
      await manager.ensureWorkerSandbox({
        runId,
        memberId: 'worker',
        agentSessionId: worker,
        workSubpath: 'project',
      });
      const workerDir = mock.started[1]!.spec.workDirHost;
      await mkdir(path.join(workerDir, 'node_modules'));
      await writeFile(path.join(workerDir, 'node_modules', 'installed.bin'), Buffer.alloc(2 * 1024 * 1024));
      await manager.startTarget({
        runId,
        agentSessionId: worker,
        name: 'target',
        command: 'serve',
        port: 8080,
      });
      const mainDir = path.join(mock.started[0]!.spec.workDirHost, 'project');
      const targetDir = mock.startedTargets[0]!.spec.workDirHost;
      const sandboxRoot = path.join(await realpath(root), '.saturn', 'sandboxes');
      for (const workDir of [mock.started[0]!.spec.workDirHost, workerDir, targetDir]) {
        expect(workDir.startsWith(sandboxRoot + path.sep)).toBe(true);
        await expect(readFile(path.join(path.dirname(workDir), '.gitignore'), 'utf8')).resolves.toBe('*\n');
        await expect(access(path.join(workDir, '.saturn'))).rejects.toMatchObject({ code: 'ENOENT' });
      }
      for (const workDir of [mainDir, workerDir, targetDir]) {
        await expect(readFile(path.join(workDir, 'source.txt'), 'utf8')).resolves.toBe('keep');
        await expect(readFile(path.join(workDir, 'target'), 'utf8')).resolves.toBe('same-named file stays');
        await expect(access(path.join(workDir, '.env.local'))).rejects.toThrow();
        for (const directory of ['node_modules', '.venv', 'target']) {
          await expect(access(path.join(workDir, 'nested', directory))).rejects.toThrow();
        }
      }
      await expect(access(path.join(targetDir, 'node_modules'))).rejects.toThrow();
      await writeFile(path.join(project, 'source.txt'), 'updated after initial snapshot');
      await expect(
        manager.syncMainWorkspaceSubpaths(runId, ['project', 'project/nested/target']),
      ).resolves.toEqual({
        synced: ['project'],
        skipped: ['project/nested/target'],
        partial: false,
      });
      await expect(readFile(path.join(mainDir, 'source.txt'), 'utf8')).resolves.toBe(
        'updated after initial snapshot',
      );
      await expect(access(path.join(mainDir, 'nested', 'node_modules'))).rejects.toThrow();
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses the original data directory when the project sandbox directory is redirected', async () => {
    const root = await mkdtemp(path.resolve('.tmp/sandbox-work-junction-'));
    const other = await mkdtemp(path.resolve('.tmp/sandbox-work-junction-target-'));
    const mock = createMockRunner();
    const makeManager = () =>
      createSandboxManager({
        root,
        mode: {
          ...containerMode,
          sandbox: { ...containerMode.sandbox, network: 'none', allowTargetServices: false },
        },
        logger: { info: () => {}, error: () => {} },
        runner: mock.runner,
      });
    const manager = makeManager();
    const runId = 'fallback-run' as RunId;
    const agentSessionId = 'fallback-main' as AgentSessionId;
    const memberDir = path.join(workspaceDataDir(root), 'sandboxes', runId, 'main');
    const legacyWorkDir = path.join(memberDir, 'work');
    const dotSaturn = path.join(root, '.saturn');
    const reopened = makeManager();
    try {
      await symlink(other, dotSaturn, 'junction');
      await manager.activate();
      await manager.ensureMainSandbox(runId, agentSessionId);
      expect(mock.started[0]?.spec.workDirHost).toBe(legacyWorkDir);
      expect(await readdir(other)).toEqual([]);
      const meta = JSON.parse(await readFile(path.join(memberDir, 'meta.json'), 'utf8'));
      expect(meta).toHaveProperty('workDir', legacyWorkDir);
      expect(meta).not.toHaveProperty('workLocation');
      await writeFile(path.join(legacyWorkDir, 'retained.txt'), 'previous allocation');
      await manager.dispose();
      await rm(dotSaturn);

      await reopened.activate();
      await reopened.ensureMainSandbox(runId, agentSessionId, undefined, undefined, {
        preserveJobOutputs: true,
      });
      expect(mock.started[1]?.spec.workDirHost).toBe(legacyWorkDir);
      await expect(readFile(path.join(legacyWorkDir, 'retained.txt'), 'utf8')).resolves.toBe(
        'previous allocation',
      );
    } finally {
      await manager.dispose();
      await reopened.dispose();
      await rm(root, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
    }
  });

  it('reopens a recorded project work directory with a CRLF .gitignore', async () => {
    const root = await mkdtemp(path.resolve('.tmp/sandbox-work-crlf-'));
    const mock = createMockRunner();
    const makeManager = () =>
      createSandboxManager({
        root,
        mode: {
          ...containerMode,
          sandbox: { ...containerMode.sandbox, network: 'none', allowTargetServices: false },
        },
        logger: { info: () => {}, error: () => {} },
        runner: mock.runner,
      });
    const manager = makeManager();
    const reopened = makeManager();
    const runId = 'crlf-run' as RunId;
    const agentSessionId = 'crlf-main' as AgentSessionId;
    try {
      await manager.activate();
      await manager.ensureMainSandbox(runId, agentSessionId);
      const workDir = mock.started[0]!.spec.workDirHost;
      expect(workDir.startsWith(path.join(await realpath(root), '.saturn', 'sandboxes') + path.sep)).toBe(
        true,
      );
      const ignorePath = path.join(path.dirname(workDir), '.gitignore');
      await writeFile(ignorePath, '*\r\n');
      await writeFile(path.join(workDir, 'retained.txt'), 'previous output');
      await manager.dispose();

      await reopened.activate();
      await reopened.ensureMainSandbox(runId, agentSessionId, undefined, undefined, {
        preserveJobOutputs: true,
      });
      expect(mock.started[1]?.spec.workDirHost).toBe(workDir);
      await expect(readFile(ignorePath, 'utf8')).resolves.toBe('*\r\n');
      await expect(readFile(path.join(workDir, 'retained.txt'), 'utf8')).resolves.toBe('previous output');
    } finally {
      await manager.dispose();
      await reopened.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    'Drive has not been shared',
    'Filesharing has been cancelled',
    'invalid volume specification',
    'invalid bind source',
    'Mounts denied',
    'permission denied',
  ])('retries an initial project bind mount rejection reported as %s', async (message) => {
    const root = await mkdtemp(path.resolve('.tmp/sandbox-work-bind-'));
    const mock = createMockRunner();
    const log = vi.fn();
    const manager = createSandboxManager({
      root,
      mode: containerMode,
      logger: { info: log, error: () => {} },
      runner: mock.runner,
    });
    const { startContainer, startTargetContainer } = mock.runner;
    const runId = 'bind-run' as RunId;
    const agentSessionId = 'bind-main' as AgentSessionId;
    try {
      const project = path.join(await realpath(root), '.saturn', 'sandboxes') + path.sep;
      const refused: string[] = [];
      const rejectMount = (workDir: string, code: string) => {
        if (!workDir.startsWith(project)) return;
        refused.push(workDir);
        throw new RuntimeError(code, message);
      };
      vi.spyOn(mock.runner, 'startContainer').mockImplementation(async (spec) => {
        rejectMount(spec.workDirHost, 'SANDBOX_START_FAILED');
        return startContainer(spec);
      });
      vi.spyOn(mock.runner, 'startTargetContainer').mockImplementation(async (spec) => {
        rejectMount(spec.workDirHost, 'SANDBOX_TARGET_START_FAILED');
        return startTargetContainer!(spec);
      });
      await writeFile(path.join(root, 'source.txt'), 'copied to both fallbacks');
      await manager.activate();
      await manager.ensureMainSandbox(runId, agentSessionId);
      await manager.startTarget({ runId, name: 'server', command: 'serve', port: 8080 });
      expect(refused).toHaveLength(2);
      for (const workDir of refused) await expect(access(workDir)).rejects.toMatchObject({ code: 'ENOENT' });
      const runDir = path.join(workspaceDataDir(root), 'sandboxes', runId);
      expect(mock.started[0]?.spec.workDirHost).toBe(path.join(runDir, 'main', 'work'));
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'SANDBOX_WORK_DIR_FALLBACK',
          projectWorkDir: refused[0],
          workDir: mock.started[0]?.spec.workDirHost,
          reason: message,
        }),
        expect.any(String),
      );
      expect(mock.startedTargets[0]?.spec.workDirHost).toBe(
        path.join(runDir, 'targets', 'main', 'server', 'work'),
      );
      for (const { spec } of [...mock.started, ...mock.startedTargets]) {
        await expect(readFile(path.join(spec.workDirHost, 'source.txt'), 'utf8')).resolves.toBe(
          'copied to both fallbacks',
        );
      }
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('removes an unrecorded project copy when a newly started target exits', async () => {
    const root = await mkdtemp(path.resolve('.tmp/sandbox-target-unrecorded-'));
    const mock = createMockRunner({ targetInspectState: { exists: true, running: false, status: 'exited' } });
    const manager = createSandboxManager({
      root,
      mode: containerMode,
      logger: { info: () => {}, error: () => {} },
      runner: mock.runner,
    });
    const runId = 'target-exit-run' as RunId;
    try {
      await manager.activate();
      await manager.ensureMainSandbox(runId, 'target-exit-main' as AgentSessionId);
      await expect(
        manager.startTarget({ runId, name: 'server', command: 'serve', port: 8080 }),
      ).rejects.toMatchObject({
        code: 'SANDBOX_TARGET_EXITED',
      });
      const target = mock.startedTargets[0]!;
      expect(mock.removed).toContain(target.containerId);
      await expect(access(path.dirname(target.spec.workDirHost))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(mock.started[0]!.spec.workDirHost)).resolves.toBeUndefined();
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([{ snapshotExclude: [] }, { snapshotExclude: ['custom-cache'] }])(
    'replaces the default snapshot exclude list with $snapshotExclude',
    async ({ snapshotExclude }) => {
      const root = await mkdtemp(path.resolve('.tmp/sandbox-snapshot-override-'));
      const mock = createMockRunner();
      const manager = createSandboxManager({
        root,
        mode: { ...containerMode, sandbox: { ...containerMode.sandbox, snapshotExclude } },
        logger: { info: () => {}, error: () => {} },
        runner: mock.runner,
      });
      try {
        for (const directory of ['node_modules', '.venv', 'target', 'custom-cache', '.saturn']) {
          await mkdir(path.join(root, directory));
          await writeFile(path.join(root, directory, 'fixture.txt'), directory);
        }
        await manager.activate();
        await manager.ensureMainSandbox('explicit-snapshot' as RunId, 'cache-mode-main' as AgentSessionId);
        const workDir = mock.started[0]!.spec.workDirHost;
        for (const directory of ['node_modules', '.venv', 'target']) {
          await expect(readFile(path.join(workDir, directory, 'fixture.txt'), 'utf8')).resolves.toBe(
            directory,
          );
        }
        await expect(access(path.join(workDir, '.saturn'))).rejects.toThrow();
        if (snapshotExclude.length)
          await expect(access(path.join(workDir, 'custom-cache'))).rejects.toThrow();
        else
          await expect(readFile(path.join(workDir, 'custom-cache', 'fixture.txt'), 'utf8')).resolves.toBe(
            'custom-cache',
          );
      } finally {
        await manager.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('preserves safe relative snapshot links and skips links to protected or external files', async ({
    skip,
  }) => {
    const directory = await mkdtemp(path.resolve('.tmp/sandbox-snapshot-links-'));
    const root = path.join(directory, 'workspace');
    const mock = createMockRunner();
    await mkdir(root);
    const manager = createSandboxManager({
      root,
      mode: containerMode,
      logger: { info: () => {}, error: () => {} },
      runner: mock.runner,
    });
    try {
      await writeFile(path.join(root, 'document.txt'), 'public');
      await writeFile(path.join(root, '.env.local'), 'secret');
      await writeFile(path.join(directory, 'outside.txt'), 'outside');
      try {
        await symlink('document.txt', path.join(root, 'document-link'), 'file');
      } catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip();
        throw error;
      }
      await symlink('.env.local', path.join(root, 'secret-link'), 'file');
      await symlink('../outside.txt', path.join(root, 'outside-link'), 'file');
      await manager.activate();
      await manager.ensureMainSandbox('snapshot-links' as RunId, 'link-main' as AgentSessionId);
      const workDir = mock.started[0]!.spec.workDirHost;
      await expect(readFile(path.join(workDir, 'document-link'), 'utf8')).resolves.toBe('public');
      expect(await readdir(workDir)).not.toEqual(expect.arrayContaining(['secret-link']));
      expect(await readdir(workDir)).not.toEqual(expect.arrayContaining(['outside-link']));
    } finally {
      await manager.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.runIf(process.env.SATURN_TEST_NATIVE_SANDBOX === '1')(
    'publishes a native Host Run to its own workspace without editing the source',
    async () => {
      let step = 0;
      const f = await createSandboxHarness(
        () => {
          if (++step === 2) {
            const command =
              process.platform === 'win32'
                ? "if ((Get-Content -Raw native-result.txt) -ne 'saved') {exit 1}"
                : 'test "$(cat native-result.txt)" = saved';
            return {
              response: nativeResponse([callItem('shell', JSON.stringify({ command }), 'native-check')]),
            };
          }
          if (step > 2) return { response: nativeResponse() };
          return {
            response: nativeResponse([
              callItem(
                'write_file',
                JSON.stringify({ path: 'native-result.txt', content: 'saved' }),
                'native-write',
              ),
            ]),
          };
        },
        { mode: 'default@1' },
      );
      try {
        await writeFile(
          f.configFile,
          (await readFile(f.configFile, 'utf8')) +
            '\n[modes."default@1".sandbox]\nbackend="native"\nnetwork="none"\n',
        );
        await f.start();
        const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
        const { runId } = (await f.send({
          type: 'run.submit',
          input: {
            workspaceId,
            sessionId,
            permissionMode: 'full',
            content: [{ type: 'text', text: 'Write a test output' }],
          },
        })) as { runId: RunId };
        await f.waitFor(runId, 'completed');
        expect(environmentText(f.fixture.requests[0]!.body)).toContain('Native sandbox');
        await expect(access(path.join(f.root, 'native-result.txt'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        const data = workspaceDataDir(f.root);
        await expect
          .poll(async () => (await listDeliveries(data).next()).value, { timeout: 5000 })
          .toMatchObject({ runId, sessionId, status: 'completed', files: [{ name: 'native-result.txt' }] });
      } finally {
        await f.close();
      }
    },
  );

  it('rejects unsupported native settings and routes container features only to Docker', async () => {
    const options = {
      root: process.cwd(),
      logger: { info: () => {}, error: () => {} },
      runner: createMockRunner().runner,
    };
    for (const sandbox of [
      { backend: 'native', scope: 'per_run_and_worker', network: 'bridge' },
      { backend: 'auto', scope: 'per_run_and_worker', fallbackPolicy: 'allow_host_fallback' },
      { backend: 'native', scope: 'none' },
    ] as const) {
      expect(() => createSandboxManager({ ...options, mode: { ...containerMode, sandbox } })).toThrow(
        RuntimeError,
      );
    }
    const manager = createSandboxManager({
      ...options,
      mode: { ...containerMode, sandbox: { ...containerMode.sandbox, backend: 'auto' } },
    });
    try {
      expect(manager.status().backend).toBe('docker');
    } finally {
      await manager.dispose();
    }
  });

  it('saves changed outputs before on-success cleanup without copying untouched inputs', async () => {
    const root = await mkdtemp(path.resolve('.tmp/delivery-workspace-'));
    const mock = createMockRunner();
    const manager = createSandboxManager({
      root,
      mode: {
        ...containerMode,
        team: { asyncCoordinator: false },
        sandbox: { ...containerMode.sandbox, retention: { mode: 'on_success' } },
      },
      logger: { info: () => {}, error: () => {} },
      runner: mock.runner,
    });
    const run = 'checked-run' as RunId;
    try {
      await writeFile(path.join(root, 'input.txt'), 'unchanged');
      await manager.activate();
      await manager.ensureMainSandbox(run, 'main-agent' as AgentSessionId);
      const work = mock.started[0]!.spec.workDirHost;
      await writeFile(path.join(work, 'result.bin'), Buffer.from([1, 2, 0, 4]));
      await manager.teardownRun(run, 'completed');
      await expect(access(work)).rejects.toMatchObject({ code: 'ENOENT' });
      const data = workspaceDataDir(root);
      const records = [];
      for await (const receipt of listDeliveries(data)) records.push(receipt);
      expect(records).toHaveLength(1);
      expect(records[0]!.files.map((f) => f.name)).toEqual(['result.bin']);
      const dest = path.join(root, 'copy');
      await verifyDelivery(data, records[0]!.id, dest);
      expect(await readFile(path.join(dest, 'result.bin'))).toEqual(Buffer.from([1, 2, 0, 4]));
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retains an unverified output even after a restart and an expired TTL', async () => {
    const root = await mkdtemp(path.resolve('.tmp/delivery-hold-'));
    const mock = createMockRunner();
    const makeManager = () =>
      createSandboxManager({
        root,
        mode: {
          ...containerMode,
          sandbox: {
            ...containerMode.sandbox,
            outputs: ['reports'],
            retention: { mode: 'ttl', ttlHours: 1 },
          },
        },
        logger: { info: () => {}, error: () => {} },
        runner: mock.runner,
      });
    const run = 'pending-run' as RunId;
    const manager = makeManager();
    const restarted = makeManager();
    try {
      await manager.activate();
      await manager.ensureMainSandbox(run, 'first' as AgentSessionId);
      const work = mock.started[0]!.spec.workDirHost;
      await mkdir(path.join(work, 'reports'));
      await writeFile(path.join(work, 'reports', '.env'), 'must remain private');
      await expect(manager.teardownRun(run, 'cancelled')).rejects.toMatchObject({
        code: 'ARTIFACT_SAVE_FAILED',
      });
      const metaPath = path.join(workspaceDataDir(root), 'sandboxes', run, 'main', 'meta.json');
      const meta = JSON.parse(await readFile(metaPath, 'utf8'));
      expect(meta.outputState).toEqual('pending');
      await writeFile(metaPath, JSON.stringify({ ...meta, expiresAt: '2000-01-01T00:00:00Z' }));
      await manager.dispose();
      await restarted.activate();
      await expect(readFile(path.join(work, 'reports', '.env'), 'utf8')).resolves.toEqual(
        'must remain private',
      );
      expect((await listDeliveries(workspaceDataDir(root)).next()).done).toBe(true);
    } finally {
      await manager.dispose();
      await restarted.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retains every finalized sandbox until its recorded TTL and removes expired directories', async () => {
    const root = await mkdtemp(path.resolve('.tmp/sandbox-retention-expiry-'));
    const mock = createMockRunner();
    const makeManager = () =>
      createSandboxManager({
        root,
        mode: {
          ...containerMode,
          sandbox: { ...containerMode.sandbox, retention: { mode: 'ttl', ttlHours: 1 } },
        },
        logger: { info: () => {}, error: () => {} },
        runner: mock.runner,
      });
    const manager = makeManager();
    try {
      await writeFile(path.join(root, 'source.txt'), 'retain');
      await manager.activate();
      for (let index = 0; index < 4; index++) {
        const runId = `ttl-run-${index}` as RunId;
        await manager.ensureMainSandbox(runId, `ttl-main-${index}` as AgentSessionId);
        await manager.teardownRun(runId, 'completed');
      }
    } finally {
      await manager.dispose();
    }
    const reloaded = makeManager();
    try {
      for (const [index, { spec }] of mock.started.entries()) {
        await expect(readFile(path.join(spec.workDirHost, 'source.txt'), 'utf8')).resolves.toBe('retain');
        const metaPath = path.join(
          workspaceDataDir(root),
          'sandboxes',
          `ttl-run-${index}`,
          'main',
          'meta.json',
        );
        const meta = JSON.parse(await readFile(metaPath, 'utf8')) as {
          expiresAt: string;
          updatedAt: string;
          workDir: string;
        };
        expect(Date.parse(meta.expiresAt) - Date.parse(meta.updatedAt)).toBe(3600000);
        expect(meta.workDir).toBe(spec.workDirHost);
      }
      const expired = path.dirname(mock.started[0]!.spec.workDirHost);
      const metaPath = path.join(workspaceDataDir(root), 'sandboxes', 'ttl-run-0', 'main', 'meta.json');
      const meta = JSON.parse(await readFile(metaPath, 'utf8')) as object;
      await writeFile(metaPath, JSON.stringify({ ...meta, expiresAt: '2000-01-01T00:00:00.000Z' }));
      await reloaded.activate();
      await expect
        .poll(() =>
          access(metaPath).then(
            () => true,
            () => false,
          ),
        )
        .toBe(false);
      await expect(access(expired)).rejects.toMatchObject({ code: 'ENOENT' });
      for (const { spec } of mock.started.slice(1)) {
        await expect(access(spec.workDirHost)).resolves.toBeUndefined();
      }
    } finally {
      await reloaded.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects Run resources when the sandbox can fall back to Host execution', async () => {
    const root = await mkdtemp(path.resolve('.tmp/run-resource-fallback-'));
    const manager = createSandboxManager({
      root,
      mode: containerMode,
      logger: { info: vi.fn(), error: vi.fn() },
      runner: createMockRunner().runner,
      allowUnsafeFallback: true,
    });
    try {
      expect(() =>
        manager.registerRunResource('fixtures', '1', {
          id: 'samples',
          kind: 'readonly-dataset',
          containerPath: '/readonly/samples',
          authorize: () => true,
          resolve: () => root,
        }),
      ).toThrow(/fail-closed/);
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('shares a dataset only with authorized consumers and checks grants on container replacement', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/run-resource-'));
    const root = path.join(dir, 'workspace');
    const data = path.join(dir, 'samples');
    await mkdir(root);
    await mkdir(data);
    const stoppedMembers = new Set<string>();
    const mock = createMockRunner({ stoppedMembers });
    const createManager = () =>
      createSandboxManager({
        root,
        mode: { ...containerMode, team: { asyncCoordinator: false } },
        logger: { info: vi.fn(), error: vi.fn() },
        runner: mock.runner,
      });
    let manager = createManager();
    const runId = 'dataset-run' as RunId;
    const other = 'different-run' as RunId;
    const agentSessionId = 'dataset-main' as AgentSessionId;
    const resolve = vi.fn(() => data);
    let approved = true;
    const register = () =>
      manager.registerRunResource('fixtures', '1', {
        id: 'samples',
        kind: 'readonly-dataset',
        containerPath: '/readonly/samples',
        authorize: (input) =>
          approved && input.runId === runId && (input.role === 'main' || input.sandboxProfile === 'readonly'),
        resolve,
      });
    try {
      await manager.activate();
      register();
      await manager.ensureMainSandbox(runId, agentSessionId);
      const original = mock.started[0]!;
      const mount = { hostPath: await realpath(data), containerPath: '/readonly/samples' };
      expect(original.spec.readonlyMounts).toEqual([mount]);
      const worker = (name: string, sandboxProfile: 'build' | 'readonly') =>
        manager.ensureWorkerSandbox({
          runId,
          memberId: name,
          sandboxProfile,
          agentSessionId: name as AgentSessionId,
        });
      await worker('allowed', 'readonly');
      await worker('denied', 'build');
      await manager.ensureMainSandbox(other, 'other-main' as AgentSessionId);
      expect(mock.started[1]!.spec.readonlyMounts).toEqual([mount]);
      expect(mock.started[1]!.spec.workDirHost).not.toEqual(original.spec.workDirHost);
      expect(mock.started[2]!.spec.readonlyMounts ?? []).toEqual([]);
      expect(mock.started[3]!.spec.readonlyMounts ?? []).toEqual([]);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(() => manager.executionBackend.resolveContext(root, { runId: other, agentSessionId })).toThrow(
        /does not belong/,
      );
      const start = () =>
        manager.executionBackend.wrapStartProcess!(
          { program: 'echo', args: [], cwd: original.spec.workDirHost },
          { runId, agentSessionId },
        );
      stoppedMembers.add(original.containerId);
      approved = false;
      await expect(start()).rejects.toMatchObject({ code: 'RUN_RESOURCE_UNAVAILABLE' });
      expect(mock.started).toHaveLength(4);
      approved = true;
      await start();
      expect(mock.started[4]!.spec.readonlyMounts).toEqual([mount]);
      await rename(data, data + '-old');
      await mkdir(data);
      await expect(start()).rejects.toMatchObject({ code: 'RUN_RESOURCE_UNAVAILABLE' });
      await expect(worker('late', 'readonly')).rejects.toMatchObject({ code: 'RUN_RESOURCE_UNAVAILABLE' });
      expect(mock.started).toHaveLength(5);
      await Promise.all([manager.teardownRun(runId), manager.teardownRun(runId)]);
      await manager.dispose();
      manager = createManager();
      await manager.activate();
      register();
      await manager.ensureMainSandbox(runId, agentSessionId);
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      await manager.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('replaces an OOM container once and mounts the original workspace', async () => {
    const root = await mkdtemp(path.resolve('.tmp/sandbox-oom-recovery-'));
    const stoppedMembers = new Set<string>();
    const mock = createMockRunner({ stoppedMembers });
    const manager = createSandboxManager({
      root,
      mode: containerMode,
      logger: { info: () => {}, error: () => {} },
      runner: mock.runner,
    });
    const runId = 'oom-run' as RunId;
    const agentSessionId = 'oom-main' as AgentSessionId;
    try {
      await writeFile(path.join(root, 'source.txt'), 'original snapshot');
      await manager.activate();
      await manager.ensureMainSandbox(runId, agentSessionId);
      const original = mock.started[0]!;
      const work = original.spec.workDirHost;
      await writeFile(path.join(work, 'generated.txt'), 'kept after OOM');
      await writeFile(path.join(root, 'source.txt'), 'host changed');
      stoppedMembers.add(original.containerId);
      const outcomes = await Promise.all(
        ['one', 'two'].map((key) =>
          manager.executionBackend.wrapStartProcess!(
            { program: 'echo', args: [key], cwd: work },
            { runId, agentSessionId },
          ),
        ),
      );
      expect(mock.started).toHaveLength(2);
      for (const result of outcomes) {
        expect(result.args).toContain(mock.started[1]?.containerId);
      }
      expect(mock.started[1]?.spec.workDirHost).toBe(work);
      await expect(readFile(path.join(work, 'generated.txt'), 'utf8')).resolves.toBe('kept after OOM');
      await expect(readFile(path.join(work, 'source.txt'), 'utf8')).resolves.toBe('original snapshot');
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('cancels only the queued Worker being torn down before a container slot becomes available', async () => {
    const root = await mkdtemp(path.resolve('.tmp/sandbox-worker-queued-stop-'));
    const mock = createMockRunner();
    const manager = createSandboxManager({
      root,
      mode: { ...containerMode, sandbox: { ...containerMode.sandbox, maxConcurrentContainers: 1 } },
      logger: { info: () => {}, error: () => {} },
      runner: mock.runner,
    });
    const runId = 'queued' as RunId;
    const main = 'slot-main' as AgentSessionId;
    const stopped = 'slot-stopped' as AgentSessionId;
    try {
      await mkdir(path.join(root, 'project'));
      await manager.activate();
      await manager.ensureMainSandbox(runId, main);
      const waiting = manager.ensureWorkerSandbox({
        runId,
        memberId: 'stopped',
        agentSessionId: stopped,
        workSubpath: 'project',
      });
      const rejected = expect(waiting).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
      const sibling = manager.ensureWorkerSandbox({
        runId,
        memberId: 'sibling',
        agentSessionId: 'slot-sibling' as AgentSessionId,
        workSubpath: 'project',
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await manager.teardownWorker(runId, stopped, 'interrupted');
      await rejected;
      expect(mock.started.map(({ spec }) => spec.memberId)).toEqual(['main']);
      await manager.teardownWorker(runId, main, 'completed');
      await sibling;
      expect(mock.started.map(({ spec }) => spec.memberId)).toEqual(['main', 'sibling']);
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('cleans sibling containers and networks even when one target removal fails', async () => {
    const root = await mkdtemp(path.resolve('.tmp/sandbox-removal-isolation-'));
    const mock = createMockRunner();
    let failedId: string | undefined;
    const manager = createSandboxManager({
      root,
      mode: { ...containerMode, sandbox: { ...containerMode.sandbox, allowTargetServices: true } },
      logger: { info: () => {}, error: () => {} },
      runner: {
        ...mock.runner,
        async removeContainer(id) {
          if (id === failedId) throw new Error('injected remove failure');
          return mock.runner.removeContainer(id);
        },
      },
    });
    try {
      await manager.activate();
      const runId = 'clean-partial' as RunId;
      const agentSessionId = 'cleanup-main' as AgentSessionId;
      await manager.ensureMainSandbox(runId, agentSessionId);
      const first = await manager.startTarget({
        runId,
        agentSessionId,
        name: 'first',
        command: 'serve',
        port: 8080,
      });
      const second = await manager.startTarget({
        runId,
        agentSessionId,
        name: 'second',
        command: 'serve',
        port: 8081,
      });
      failedId = first.targetId;
      await expect(manager.teardownRun(runId, 'completed')).resolves.toBeUndefined();
      expect(mock.removed).toEqual(expect.arrayContaining([second.targetId, mock.started[0]!.containerId]));
      expect(mock.removed).not.toContain(first.targetId);
      expect(mock.removedNetworks).toContain(mock.createdNetworks[0]!.name);
      expect(manager.status().activeContainers).toBe(1);
      failedId = undefined;
      await manager.dispose();
      expect(mock.removed).toContain(first.targetId);
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('queues target and worker slots in order and cascades cleanup in teardownWorker', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/sandbox-pool-cascade-'));
    try {
      const workspaceDir = path.join(dir, 'workspace');
      await mkdir(path.join(workspaceDir, 'chal-1'), { recursive: true });
      await writeFile(path.join(workspaceDir, 'chal-1', 'app.txt'), 'ok\n', 'utf8');

      const mockCap = createMockRunner();
      const mgrCap = createSandboxManager({
        root: workspaceDir,
        mode: {
          ...containerMode,
          sandbox: {
            ...containerMode.sandbox!,
            allowTargetServices: true,
            workerAllowTargetServices: true,
            maxConcurrentContainers: 3,
          },
        },
        logger: { info: () => {}, error: () => {} },
        runner: mockCap.runner,
      });
      await mgrCap.activate();
      const capRun = 'run-cap-1' as RunId;
      const capW1 = 'as_cap_w1' as AgentSessionId;
      await mgrCap.ensureMainSandbox(capRun, 'as_cap_main' as AgentSessionId);
      await mgrCap.ensureWorkerSandbox({
        runId: capRun,
        memberId: 'w1',
        agentSessionId: capW1,
        workSubpath: 'chal-1',
      });
      await mgrCap.ensureWorkerSandbox({
        runId: capRun,
        memberId: 'leaf1',
        agentSessionId: 'as_cap_leaf' as AgentSessionId,
        parentAgentSessionId: capW1,
      });
      expect(mgrCap.status().activeContainers).toBe(3);
      const waitingTarget = mgrCap.startTarget({
        runId: capRun,
        agentSessionId: capW1,
        name: 'target',
        command: 'python3 -m http.server 8080',
        port: 8080,
        readyTimeoutMs: 2000,
      });
      const waitingWorker = mgrCap.ensureWorkerSandbox({
        runId: capRun,
        memberId: 'w2',
        agentSessionId: 'as_cap_w2' as AgentSessionId,
        workSubpath: 'chal-1',
      });
      await mgrCap.teardownWorker(capRun, 'as_cap_leaf' as AgentSessionId, 'completed');
      await expect(waitingTarget).resolves.toMatchObject({ status: 'running' });
      expect(mockCap.started).toHaveLength(3);
      expect(mgrCap.status().activeContainers).toBe(3);
      await mgrCap.stopTarget(capRun, 'target', capW1);
      await waitingWorker;
      expect(mockCap.started.at(-1)?.spec.memberId).toBe('w2');
      expect(mgrCap.status().activeContainers).toBe(3);
      await mgrCap.dispose();

      // 2. teardownWorker cascades cleanup across depth-2 children, member targets, and internal networks
      const mockCascade = createMockRunner();
      const mgrCascade = createSandboxManager({
        root: workspaceDir,
        mode: {
          ...containerMode,
          sandbox: {
            ...containerMode.sandbox!,
            allowTargetServices: true,
            workerAllowTargetServices: true,
            maxConcurrentContainers: 6,
          },
        },
        logger: { info: () => {}, error: () => {} },
        runner: mockCascade.runner,
      });
      await mgrCascade.activate();
      const runId = 'run-cascade-1' as RunId;
      const w1Session = 'as_cas_w1' as AgentSessionId;
      const leafSession = 'as_cas_leaf' as AgentSessionId;
      await mgrCascade.ensureMainSandbox(runId, 'as_cas_main' as AgentSessionId);
      await mgrCascade.ensureWorkerSandbox({
        runId,
        memberId: 'w1',
        agentSessionId: w1Session,
        workSubpath: 'chal-1',
      });
      const w1Target = await mgrCascade.startTarget({
        runId,
        agentSessionId: w1Session,
        name: 't1',
        command: 'python3 -m http.server 8081',
        port: 8081,
        readyTimeoutMs: 2000,
      });
      await mgrCascade.ensureWorkerSandbox({
        runId,
        memberId: 'leaf1',
        agentSessionId: leafSession,
        parentAgentSessionId: w1Session,
      });
      const leafTarget = await mgrCascade.startTarget({
        runId,
        agentSessionId: leafSession,
        name: 't2',
        command: 'python3 -m http.server 8082',
        port: 8082,
        readyTimeoutMs: 2000,
      });
      expect(mgrCascade.status().activeContainers).toBe(5);

      await mgrCascade.teardownWorker(runId, w1Session, 'completed');
      expect(mgrCascade.status().activeContainers).toBe(1);
      expect(mockCascade.removed).toEqual(
        expect.arrayContaining([
          mockCascade.started[1]!.containerId,
          mockCascade.started[2]!.containerId,
          mockCascade.startedTargets[0]!.containerId,
          mockCascade.startedTargets[1]!.containerId,
        ]),
      );
      expect(mockCascade.removedNetworks).toEqual(
        expect.arrayContaining([mockCascade.createdNetworks[0]!.name, mockCascade.createdNetworks[1]!.name]),
      );
      expect(w1Target.targetId).not.toBe(leafTarget.targetId);
      await mgrCascade.dispose();

      // 3. Option B per-session sandbox isolation: an async coordinator snapshots its session assets directory
      const sessionRoot = path.join(dir, 'isolated-session-ws');
      await mkdir(sessionRoot, { recursive: true });
      const sessADir = path.join(workspaceDataDir(sessionRoot), 'sessions', 'sess-alpha', 'assets', 'chal-1');
      const sessBDir = path.join(workspaceDataDir(sessionRoot), 'sessions', 'sess-beta', 'assets', 'chal-1');
      await mkdir(sessADir, { recursive: true });
      await mkdir(sessBDir, { recursive: true });
      await writeFile(path.join(sessionRoot, 'root-unrelated.txt'), 'do-not-copy', 'utf8');
      await writeFile(path.join(sessADir, 'flag.txt'), 'alpha-secret', 'utf8');
      await writeFile(path.join(sessBDir, 'flag.txt'), 'beta-secret', 'utf8');

      const mockSess = createMockRunner();
      const mgrSess = createSandboxManager({
        root: sessionRoot,
        mode: containerMode,
        logger: { info: () => {}, error: () => {} },
        runner: mockSess.runner,
      });
      await mgrSess.activate();

      const runA = 'run-sess-a' as RunId;
      const runB = 'run-sess-b' as RunId;
      const mainA = 'as_main_a' as AgentSessionId;
      const wA = 'as_worker_a' as AgentSessionId;
      const wB = 'as_worker_b' as AgentSessionId;
      await mgrSess.ensureMainSandbox(runA, mainA, 'sess-alpha');
      await mgrSess.ensureWorkerSandbox({
        runId: runA,
        sessionId: 'sess-alpha',
        memberId: 'wA',
        agentSessionId: wA,
        workSubpath: 'chal-1',
      });
      await mgrSess.ensureWorkerSandbox({
        runId: runB,
        sessionId: 'sess-beta',
        memberId: 'wB',
        agentSessionId: wB,
        workSubpath: 'chal-1',
      });

      expect(mgrSess.isAgentIsolated(runA, wA)).toBe(true);
      expect(mgrSess.isAgentIsolated(runA, mainA)).toBe(true);

      const mainASpec = mockSess.started[0]!.spec;
      expect(mainASpec.workDirHost).toContain(path.join(await realpath(sessionRoot), '.saturn', 'sandboxes'));
      await expect(
        access(
          path.join(
            workspaceDataDir(sessionRoot),
            'sessions',
            'sess-alpha',
            'sandboxes',
            runA,
            'main',
            'meta.json',
          ),
        ),
      ).resolves.toBeUndefined();
      await expect(access(path.join(mainASpec.workDirHost, 'root-unrelated.txt'))).rejects.toThrow();
      expect(await readFile(path.join(mainASpec.workDirHost, 'chal-1', 'flag.txt'), 'utf8')).toBe(
        'alpha-secret',
      );

      const wASpec = mockSess.started[1]!.spec;
      const wBSpec = mockSess.started[2]!.spec;
      expect(await readFile(path.join(wASpec.workDirHost, 'flag.txt'), 'utf8')).toBe('alpha-secret');
      expect(await readFile(path.join(wBSpec.workDirHost, 'flag.txt'), 'utf8')).toBe('beta-secret');

      // Worker workSubpath created inside main's sandbox workDir (e.g. external CLI downloads) resolves without existing on host root
      const mainExternalChal = path.join(mainASpec.workDirHost, 'external-chal');
      await mkdir(mainExternalChal, { recursive: true });
      await writeFile(path.join(mainExternalChal, 'task.py'), 'print("ok")\n', 'utf8');
      const wExt = 'as_worker_ext' as AgentSessionId;
      await mgrSess.ensureWorkerSandbox({
        runId: runA,
        sessionId: 'sess-alpha',
        memberId: 'wExt',
        agentSessionId: wExt,
        workSubpath: 'external-chal',
      });
      const wExtSpec = mockSess.started[3]!.spec;
      expect(await readFile(path.join(wExtSpec.workDirHost, 'task.py'), 'utf8')).toBe('print("ok")\n');

      await mgrSess.teardownRun(runA, 'completed');
      expect(mgrSess.isAgentIsolated(runA, wA)).toBe(false);
      await mgrSess.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('warns at 80% disk usage, never falls back to host on quota exceed, and auto-recovers container once cleaned', async () => {
    let execCount = 0;
    const execStartedCounts: number[] = [];
    const mock = createMockRunner({
      async onExec(spec) {
        execCount += 1;
        execStartedCounts.push(mock.started.length);
        if (spec.hostWorkDir) {
          if (execCount === 1) {
            // ~4.1 MiB + runtime.sqlite against 5 MiB soft limit -> >80% soft warning, container stays alive
            await writeFile(path.join(spec.hostWorkDir, 'stage1.bin'), Buffer.alloc(4200 * 1024));
            return { stdout: 'stage1 ok', exitCode: 0 };
          }
          if (execCount === 2) {
            // Exceed 5 MiB soft limit -> container terminated
            await writeFile(path.join(spec.hostWorkDir, 'stage2.bin'), Buffer.alloc(1200 * 1024));
            return { stdout: 'stage2 wrote big', exitCode: 0 };
          }
          // Third command runs inside a RECOVERED container and cleans up stage2.bin
          await rm(path.join(spec.hostWorkDir, 'stage2.bin'), { force: true });
          return { stdout: 'cleaned inside recovered container', exitCode: 0 };
        }
        return { stdout: 'unexpected host execution', exitCode: 0 };
      },
    });
    const toml = `
version = 1
default_profile = "fixture"
workspace_tools = true
[profiles.fixture]
provider_id = "fixture"
revision = "1"
codec_version = 1
base_url = "__BASE_URL__"
model_id = "fixed"
credential_ref = "env:SATURN_SANDBOX_TEST_KEY"

__CAPS_TOML__

[modes."quota-rec@1".tools]
workspace_tools = true
permission_mode = "full"

[modes."quota-rec@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
image = "saturn-sandbox:latest"
network = "none"
resources = { disk_soft_limit_mb = 5 }
retention = { mode = "always" }
fallback_policy = "fail_closed"
`;
    let turnStep = 0;
    const f = await createSandboxHarness(
      () => {
        turnStep += 1;
        if (turnStep === 1) {
          return {
            response: nativeResponse([callItem('shell', JSON.stringify({ command: 'stage1' }), 'q-warn')]),
          };
        }
        if (turnStep === 2) {
          return {
            response: nativeResponse([callItem('shell', JSON.stringify({ command: 'stage2' }), 'q-exceed')]),
          };
        }
        if (turnStep === 3) {
          return {
            response: nativeResponse([
              callItem('shell', JSON.stringify({ command: 'rm stage2.bin' }), 'q-recover'),
            ]),
          };
        }
        return { response: nativeResponse() };
      },
      { mode: 'quota-rec@1', tomlOverride: toml, runner: mock.runner },
    );
    try {
      await f.start();
      const { workspaceId, sessionId } = await f.createWorkspaceAndSession();
      const { runId } = (await f.send({
        type: 'run.submit',
        input: { workspaceId, sessionId, content: [{ type: 'text', text: 'Test disk warn & recovery' }] },
      })) as { runId: RunId };
      await f.waitFor(runId, 'completed');

      const details = await f.store.runDetails(runId);
      const warnCall = details.tools.find((t) => t.call.providerCallId === 'q-warn');
      expect(warnCall?.result?.outcome.status).toBe('success');
      expect(JSON.stringify(warnCall?.result?.outcome)).toContain('[SANDBOX DISK WARNING]');
      expect(execStartedCounts).toEqual([1, 1, 2]);

      const exceedCall = details.tools.find((t) => t.call.providerCallId === 'q-exceed');
      expect(exceedCall?.result?.outcome).toMatchObject({
        status: 'error',
        error: { code: 'SANDBOX_DISK_LIMIT_EXCEEDED' },
      });
      expect(mock.removed).toContain(mock.started[0]!.containerId);

      // Recovery started a 2nd container instead of falling back to host!
      const recoverCall = details.tools.find((t) => t.call.providerCallId === 'q-recover');
      expect(mock.started).toHaveLength(2);
      expect(recoverCall?.result?.outcome.status).toBe('success');
      expect(JSON.stringify(recoverCall?.result?.outcome)).toContain('cleaned inside recovered container');
    } finally {
      await f.close();
    }
  });

  it('keeps quota-exceeded sessions fail-closed until host cleanup permits remounting', async () => {
    const dir = await mkdtemp(path.resolve('.tmp/sandbox-quota-fallback-'));
    const base = containerMode;
    const mode = {
      ...base,
      sandbox: {
        ...base.sandbox!,
        resources: { diskSoftLimitMb: 1 },
        fallbackPolicy: 'fail_closed' as const,
      },
    };
    const mock = createMockRunner({
      async onExec(spec) {
        await writeFile(path.join(spec.hostWorkDir!, 'overflow.bin'), Buffer.alloc(2 * 1024 * 1024));
        return { stdout: 'overflow', exitCode: 0 };
      },
    });
    const manager = createSandboxManager({
      root: dir,
      mode,
      allowUnsafeFallback: true,
      runner: mock.runner,
      logger: { info() {}, error() {} },
    });
    const runId = 'quota-fallback-run' as RunId;
    const agentSessionId = 'quota-fallback-session' as AgentSessionId;
    const target = { runId, agentSessionId };

    try {
      await manager.activate();
      await manager.ensureMainSandbox(runId, agentSessionId);
      const backend = manager.executionBackend;
      const context = backend.resolveContext(dir, target);
      for (let attempt = 0; attempt < 3; attempt++) {
        const command = {
          program: 'overflow',
          args: [],
          cwd: context.effectiveRoot,
          timeoutMs: 1000,
          signal: new AbortController().signal,
          output: new ProcessOutput(context.effectiveRoot, ['quota-fallback', String(attempt)]),
          effect: 'applied' as const,
        } as unknown as Parameters<typeof backend.runCommand>[0];
        await expect(backend.runCommand(command, target)).rejects.toMatchObject({
          code: 'SANDBOX_DISK_LIMIT_EXCEEDED',
        });
      }
      const wrapProcess = () =>
        backend.wrapStartProcess!(
          { program: 'node', args: ['--version'], cwd: context.effectiveRoot },
          target,
        );
      await expect(wrapProcess()).rejects.toMatchObject({
        code: 'SANDBOX_DISK_LIMIT_EXCEEDED',
        message: expect.stringContaining(JSON.stringify(context.effectiveRoot)),
      });
      expect(mock.started).toHaveLength(3);

      await rm(path.join(context.effectiveRoot, 'overflow.bin'));
      await expect(wrapProcess()).resolves.toMatchObject({
        program: 'docker',
        args: expect.arrayContaining(['mock-cid-4-main']),
      });
      expect(mock.started[3]?.spec.workDirHost).toBe(context.effectiveRoot);
    } finally {
      await manager.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it('activates a second sandbox Mode without reaping the first Mode鈥檚 active container', async () => {
  const mock = createMockRunner();
  const list = vi.spyOn(mock.runner, 'listManagedContainers');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await createSandboxHarness(
    async (_, index) => {
      if (index === 0) await gate;
      return { response: nativeResponse() };
    },
    { mode: 'default@1', runner: mock.runner },
  );
  try {
    const config = await readFile(f.configFile, 'utf8');
    await writeFile(
      f.configFile,
      config +
        `
[modes."default@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
image = "fixture-alpha:1"
[modes."review@1".sandbox]
backend = "docker"
scope = "per_run_and_worker"
image = "fixture-beta:1"
`,
    );
    await f.start();
    const current = await f.createWorkspaceAndSession();
    const other = (await f.send({
      type: 'session.create',
      workspaceId: current.workspaceId,
      title: 'Other sandbox',
    })) as { sessionId: SessionId };
    const submit = (sessionId: SessionId) =>
      f.send({
        type: 'run.submit',
        input: {
          workspaceId: current.workspaceId,
          sessionId,
          content: [{ type: 'text', text: 'Read only' }],
        },
      }) as Promise<{ runId: RunId }>;
    const { runId: first } = await submit(current.sessionId);
    await expect.poll(() => f.fixture.requests.length).toBe(1);
    expect(mock.started[0]?.spec.image).toBe('fixture-alpha:1');
    const firstContainer = mock.started[0]!.containerId;
    list.mockResolvedValue([{ id: firstContainer, name: 'fixture', labels: {} }]);

    await f.send({ type: 'session.mode.select', sessionId: other.sessionId, modeRef: 'review' });
    const { runId: second } = await submit(other.sessionId);
    await f.waitFor(second, 'completed');
    expect(mock.started[1]?.spec.image).toBe('fixture-beta:1');
    expect(list).toHaveBeenCalledTimes(1);
    expect(mock.removed).not.toContain(firstContainer);
    release();
    await f.waitFor(first, 'completed');
  } finally {
    release();
    await f.close();
  }
});
