import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { compactToolSetVersion, RuntimeError } from '@saturn-universe/core';
import type {
  MessageId,
  RunConfig,
  RunId,
  ToolCallId,
  ToolContext,
  ToolDefinition,
  ToolExecution,
  ToolExecutionReader,
  TurnId,
} from '@saturn-universe/core';
import { defaultCapabilities } from './configuration.js';
import { loadHostConfiguration } from './host-configuration.js';
import { interactiveToolPolicies, legacyInteractiveToolPolicies, openHostTools } from './host-tools.js';
import { resolveActiveMode } from './modes.js';
import { createToolResultReader } from './tool-result.js';

it('enforces three-tier interactive policies, auto_approve_tools, and legacy policy compatibility', async () => {
  const root = await mkdtemp(path.resolve('.tmp/plugin-grants-'));
  const home = path.join(root, 'home');
  const env = { SATURN_HOME: home };
  await mkdir(home);
  await mkdir(path.join(root, '.saturn'));
  const workspaceFile = path.join(root, '.saturn', 'config.toml');
  const trustedFile = path.join(home, 'config.toml');
  const config = `version = 1
default_profile = 'fixture'
workspace_tools = true
[profiles.fixture]
provider_id = 'fixture'
model_id = 'fixed'
base_url = 'http://localhost/v1'
revision = '1'
codec_version = 1
credential_ref = 'env:FIXTURE'
[modes."default@1".plugins.fixture]
allowed_tools = ['lookup', 'search', 'update', 'approved_write']
read_only_tools = ['lookup', 'update']
auto_approve_tools = ['approved_write']
`;
  await writeFile(trustedFile, config);
  const fromUser = await loadHostConfiguration(root, undefined, env);
  await writeFile(workspaceFile, config);
  const fromWorkspace = await loadHostConfiguration(root, undefined, env);
  const explicit = await loadHostConfiguration(root, trustedFile, env);
  const [legacyDefaultV1, legacyFullV1] = legacyInteractiveToolPolicies;
  for (const loaded of [fromUser, fromWorkspace, explicit]) {
    const { pluginToolGrants } = resolveActiveMode(loaded.catalog);
    const tools = await openHostTools(
      root,
      { ...loaded.catalog!, ...pluginToolGrants },
      loaded.trustedMcp,
      JSON.stringify,
    );
    try {
      const cases = [
        // Unauthorized / unknown
        ['unknown', 'read', 'fixture', '1', 'deny'],
        ['lookup', 'read', 'other', '1', 'deny'],
        ['lookup', 'read', 'fixture', 'unknown-policy', 'deny'],
        // Legacy policy '1'
        ['lookup', 'read', 'fixture', '1', 'allow'],
        ['update', 'idempotent_write', 'fixture', '1', 'ask'],
        ['approved_write', 'non_idempotent_write', 'fixture', '1', 'ask'],
        // Strict (interactive-strict-v1) & historical interactive-default-v1
        ['lookup', 'read', 'fixture', interactiveToolPolicies.strict, 'allow'],
        ['search', 'read', 'fixture', interactiveToolPolicies.strict, 'ask'],
        ['approved_write', 'non_idempotent_write', 'fixture', interactiveToolPolicies.strict, 'ask'],
        ['update', 'non_idempotent_write', 'fixture', interactiveToolPolicies.strict, 'ask'],
        ['lookup', 'read', 'fixture', legacyDefaultV1, 'allow'],
        ['approved_write', 'non_idempotent_write', 'fixture', legacyDefaultV1, 'ask'],
        // Default (interactive-default-v2): read_only_tools & auto_approve_tools allow, other writes ask
        ['lookup', 'read', 'fixture', interactiveToolPolicies.default, 'allow'],
        ['approved_write', 'non_idempotent_write', 'fixture', interactiveToolPolicies.default, 'allow'],
        ['search', 'read', 'fixture', interactiveToolPolicies.default, 'ask'],
        ['update', 'non_idempotent_write', 'fixture', interactiveToolPolicies.default, 'ask'],
        // Historical interactive-full-v1: read_only_tools allow, non-read-only ask
        ['lookup', 'read', 'fixture', legacyFullV1, 'allow'],
        ['search', 'read', 'fixture', legacyFullV1, 'ask'],
        ['update', 'non_idempotent_write', 'fixture', legacyFullV1, 'ask'],
        // Full (interactive-full-v2): all allowed_tools auto-allow
        ['lookup', 'read', 'fixture', interactiveToolPolicies.full, 'allow'],
        ['search', 'read', 'fixture', interactiveToolPolicies.full, 'allow'],
        ['update', 'non_idempotent_write', 'fixture', interactiveToolPolicies.full, 'allow'],
        ['approved_write', 'non_idempotent_write', 'fixture', interactiveToolPolicies.full, 'allow'],
      ] as const;
      for (const [name, effects, sourceId, policyVersion, expected] of cases) {
        const definition: ToolDefinition = {
          name,
          effects,
          source: { kind: 'plugin', sourceId },
          version: '1',
          description: name,
          inputSchema: { type: 'object' },
          supportsIdempotencyKey: false,
          supportsReconcile: false,
          concurrency: 'parallel',
          timeoutMs: 1000,
        };
        const result = await tools.policy.evaluate({
          definition,
          policyVersion,
          argumentsHash: 'fixture',
          resources: [],
          toolCallId: 'call' as ToolCallId,
          runId: 'run' as RunId,
        });
        expect(result.decision).toBe(loaded.configSource === 'workspace' ? 'deny' : expected);
      }

      // Builtin workspace tools across strict / default / full / legacy policies
      const snapshot = await tools.registry.snapshot({ toolSetVersion: '8' } as RunConfig);
      const readFileDef = snapshot.definitions.find((d) => d.name === 'read_file')!;
      const writeFileDef = snapshot.definitions.find((d) => d.name === 'write_file')!;
      const runProcessDef = snapshot.definitions.find((d) => d.name === 'run_process')!;
      const shellDef = snapshot.definitions.find((d) => d.name === 'shell')!;
      const discovery = snapshot.definitions.filter(({ name }) => name === 'glob' || name === 'grep');
      expect(discovery).toHaveLength(2);
      const insideRes = [path.join(root, 'a.txt')];
      const outsideRes = ['outside_workspace:/tmp/outside.txt'];
      const wsCases: readonly (readonly [ToolDefinition, readonly string[], string, string])[] = [
        [readFileDef, insideRes, interactiveToolPolicies.strict, 'allow'],
        ...discovery.map(
          (definition) => [definition, insideRes, interactiveToolPolicies.strict, 'allow'] as const,
        ),
        [writeFileDef, insideRes, interactiveToolPolicies.strict, 'ask'],
        [runProcessDef, insideRes, interactiveToolPolicies.strict, 'ask'],
        [shellDef, insideRes, interactiveToolPolicies.strict, 'ask'],
        [readFileDef, outsideRes, interactiveToolPolicies.strict, 'ask'],
        [writeFileDef, insideRes, legacyDefaultV1, 'ask'],
        [readFileDef, insideRes, interactiveToolPolicies.default, 'allow'],
        [writeFileDef, insideRes, interactiveToolPolicies.default, 'allow'],
        [runProcessDef, insideRes, interactiveToolPolicies.default, 'allow'],
        [shellDef, insideRes, interactiveToolPolicies.default, 'allow'],
        [readFileDef, outsideRes, interactiveToolPolicies.default, 'ask'],
        [writeFileDef, outsideRes, interactiveToolPolicies.default, 'ask'],
        [writeFileDef, insideRes, legacyFullV1, 'allow'],
        [readFileDef, outsideRes, legacyFullV1, 'ask'],
        [readFileDef, outsideRes, interactiveToolPolicies.full, 'allow'],
        [writeFileDef, outsideRes, interactiveToolPolicies.full, 'allow'],
        [readFileDef, outsideRes, '1', 'deny'],
      ];
      for (const [definition, resources, policyVersion, expected] of wsCases) {
        const result = await tools.policy.evaluate({
          definition,
          policyVersion,
          argumentsHash: 'fixture',
          resources,
          toolCallId: 'call' as ToolCallId,
          runId: 'run' as RunId,
        });
        expect(result.decision).toBe(expected);
      }
    } finally {
      await tools.close();
    }
  }
});

it('keeps legacy frozen process definitions available and exposes managed tools only in the new set', async () => {
  await mkdir('.tmp', { recursive: true });
  const root = await mkdtemp(path.resolve('.tmp/process-tool-versions-'));
  const tools = await openHostTools(root, { workspaceTools: true }, false, () => 'fixture');
  try {
    const snapshot = (version: string) => tools.registry.snapshot({ toolSetVersion: version } as RunConfig);
    const legacy = await snapshot('4');
    const current = await snapshot('5');
    const restricted = await snapshot('data-review');
    expect(restricted.definitions.map(({ name }) => name).sort()).toEqual([
      'review_numeric_data',
      'todo_write',
    ]);
    expect(current.definitions.some(({ name }) => name === 'review_numeric_data')).toBe(false);
    expect(tools.defaultVersion({ ...defaultCapabilities, tools: true })).toBe(compactToolSetVersion);
    const compact = await snapshot(compactToolSetVersion);
    expect(compact.definitions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'read_file', version: '6' }),
        expect.objectContaining({ name: 'write_file', version: '3' }),
      ]),
    );
    const latest = await snapshot('9');
    const phaseOne = await snapshot('7');
    const phaseOneVersions = {
      shell: '1',
      read_file: '3',
      run_process: '4',
      run_readonly_command: '4',
      start_process: '3',
    };
    for (const [name, version] of Object.entries(phaseOneVersions)) {
      const definitions = phaseOne.definitions.filter((definition) => definition.name === name);
      expect(definitions).toHaveLength(1);
      expect(definitions[0]?.version).toBe(version);
    }
    expect(phaseOne.definitions.map(({ name }) => name)).not.toContain('glob');
    expect(phaseOne.definitions.map(({ name }) => name)).not.toContain('grep');
    for (const [name, version] of Object.entries({
      read_file: '5',
      edit_file: '5',
      write_file: '2',
      glob: '1',
      grep: '2',
    })) {
      expect(latest.definitions.filter((definition) => definition.name === name)).toEqual([
        expect.objectContaining({ name, version }),
      ]);
    }
    expect(latest.definitions.find(({ name }) => name === 'shell')).toMatchObject({
      version: '3',
      timeoutMs: 300_000,
      inputSchema: {
        properties: {
          timeout_ms: { type: 'integer', minimum: 1 },
          yield_ms: { type: 'integer', minimum: 0 },
        },
      },
    });
    const { definition: legacyShell } = await tools.registry.resolve('shell', '2');
    expect(legacyShell).toMatchObject({
      inputSchema: { properties: { timeout_ms: { maximum: 300_000 }, yield_ms: { maximum: 30_000 } } },
    });
    expect(tools.registry.validateInput('shell', '3', { command: 'echo OK', yield_ms: 60_000 })).toBe(true);
    expect(tools.registry.validateInput('shell', '2', { command: 'echo OK', yield_ms: 60_000 })).toBe(false);
    expect(
      latest.definitions.filter(({ name }) =>
        ['search_files', 'run_process', 'start_process'].includes(name),
      ),
    ).toEqual([]);
    const historical = await snapshot('8');
    expect(historical.definitions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'shell', version: '1' }),
        expect.objectContaining({ name: 'grep', version: '1' }),
        expect.objectContaining({ name: 'run_process', version: '4' }),
      ]),
    );
    const optIn = await tools.registry.snapshot({
      ...({ toolSetVersion: '9' } as RunConfig),
      contextExtensions: {
        mode: {
          ref: 'fixture@1',
          instructions: '',
          allowedTools: ['search_files', 'run_process', 'start_process'],
        },
        skills: [],
      },
    });
    expect(optIn.definitions.map(({ name }) => name).sort()).toEqual([
      'run_process',
      'search_files',
      'start_process',
    ]);
    expect((await snapshot('6')).definitions.some(({ name }) => name === 'shell')).toBe(false);
    expect(legacy.definitions.some(({ name }) => name === 'start_process')).toBe(false);
    expect(legacy.definitions.find(({ name }) => name === 'run_process')).toMatchObject({
      version: '1',
      timeoutMs: 30000,
      supportsReconcile: false,
    });
    expect(legacy.definitions.find(({ name }) => name === 'run_process')).not.toHaveProperty('abortGraceMs');
    expect(current.definitions.find(({ name }) => name === 'run_process')).toMatchObject({
      version: '2',
      abortGraceMs: 5000,
    });
    expect(current.definitions.filter(({ name }) => name === 'run_process')).toHaveLength(1);
    for (const name of ['start_process', 'read_process', 'write_process', 'stop_process'])
      expect(current.definitions.some((definition) => definition.name === name)).toBe(true);
    expect(current.definitions.some((definition) => definition.name === 'spawn_team')).toBe(true);
    expect(current.definitions.some((definition) => definition.name === 'todo_write')).toBe(true);
    expect(current.definitions.some((definition) => definition.name === 'explore_hypotheses')).toBe(false);
    expect(legacy.definitions.some((definition) => definition.name === 'spawn_team')).toBe(true);
    expect(legacy.definitions.some((definition) => definition.name === 'todo_write')).toBe(true);
    expect(legacy.definitions.some((definition) => definition.name === 'explore_hypotheses')).toBe(false);
    const baseV1 = await snapshot('1');
    expect(baseV1.definitions.some((definition) => definition.name === 'spawn_team')).toBe(false);
    expect(baseV1.definitions.some((definition) => definition.name === 'todo_write')).toBe(false);
    const planner = await snapshot('planner');
    expect(planner.definitions.some(({ name }) => name === 'start_process')).toBe(false);
    expect(planner.definitions.some(({ name }) => name === 'shell')).toBe(false);
    expect((await tools.registry.resolve('run_process', '1')).definition).toEqual(
      legacy.definitions.find(({ name }) => name === 'run_process'),
    );
    const permissionFor = (
      definition: ToolDefinition,
      policyVersion: string = interactiveToolPolicies.strict,
      resources: readonly string[] = [],
    ) =>
      tools.policy.evaluate({
        definition,
        policyVersion,
        argumentsHash: 'fixture',
        resources,
        toolCallId: 'call' as ToolCallId,
        runId: 'run' as RunId,
      });
    for (const name of ['start_process', 'write_process', 'stop_process']) {
      const definition = current.definitions.find((item) => item.name === name)!;
      expect(await permissionFor(definition, interactiveToolPolicies.strict)).toMatchObject({
        decision: 'ask',
      });
      expect(await permissionFor(definition, interactiveToolPolicies.default)).toMatchObject({
        decision: 'allow',
      });
      expect(
        await permissionFor(definition, interactiveToolPolicies.default, ['outside_workspace:/tmp/x']),
      ).toMatchObject({ decision: 'ask' });
    }
    for (const name of ['read_process', 'spawn_team', 'todo_write']) {
      const definition = current.definitions.find((item) => item.name === name)!;
      expect(await permissionFor(definition, interactiveToolPolicies.strict)).toMatchObject({
        decision: 'allow',
      });
      expect(await permissionFor(definition, interactiveToolPolicies.default)).toMatchObject({
        decision: 'allow',
      });
    }
    const frozenWorker = await tools.freezeWorker(
      {
        modeRef: 'm1',
        policyVersion: interactiveToolPolicies.default,
        toolSetVersion: '5',
        limits: {
          maxModelAttempts: 10,
          maxToolCalls: 10,
          maxSteps: 10,
          maxTotalTokens: 10000,
          wallTimeMs: 60000,
          modelTimeoutMs: 10000,
          toolTimeoutMs: 10000,
          maxParallelTools: 2,
        },
        retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
        responses: { storage: 'local_stateless' },
      } as RunConfig,
      { members: [{ id: 'worker', parent: 'main', task: 'Work' }] },
    );
    expect(frozenWorker.toolSnapshot?.definitions.some((def) => def.name === 'spawn_team')).toBe(false);
    expect(frozenWorker.toolSnapshot?.definitions.some((def) => def.name === 'todo_write')).toBe(false);
    expect(frozenWorker.toolSnapshot?.definitions.some((def) => def.name === 'read_file')).toBe(true);
  } finally {
    await tools.close();
  }
});

it('keeps historical tool request order when pinning sets 1–6, Planner and Team', async () => {
  const root = await mkdtemp(path.resolve('.tmp/bound-tool-order-'));
  const tools = await openHostTools(root, { workspaceTools: true }, false, JSON.stringify);
  try {
    const { registry } = tools;
    for (const toolSetVersion of ['1', '2', '3', '4', '5', '6', '7', 'planner']) {
      const legacy = { toolSetVersion } as RunConfig;
      const frozen = tools.freeze(legacy);
      const config = { ...legacy, ...frozen };
      expect(await registry.specs(config)).toEqual(await registry.specs(legacy));
      expect(frozen.pluginBindings.tools.map(({ name }) => name)).toEqual(
        (await registry.snapshot(legacy)).definitions.map(({ name }) => name),
      );
      await registry.verifyBound(config);
      if (toolSetVersion !== 'planner') expect(frozen.toolSnapshot).toBeUndefined();
    }
    const legacy = { toolSetVersion: '6' } as RunConfig;
    const team = { members: [{ id: 'helper', parent: 'main', task: 'Review the fixtures' }] };
    const historicalWorker = await tools.freezeWorker(legacy, team);
    const boundWorker = await tools.freezeWorker({ ...legacy, ...tools.freeze(legacy) }, team);
    expect(await registry.specs(boundWorker)).toEqual(await registry.specs(historicalWorker));
    const staticTeam = { ...legacy, team, ...tools.freeze({ ...legacy, team }) };
    expect((await registry.specs(staticTeam)).map(({ wireName }) => wireName)).toEqual(
      (await registry.specs(legacy)).map(({ wireName }) => wireName),
    );
    await registry.verifyBound(staticTeam);
  } finally {
    await tools.close();
  }
});

it('resolves two independent numeric acceptance failures and records both checklist revisions', async () => {
  const root = await mkdtemp(path.resolve('.tmp/data-review-'));
  const tools = await openHostTools(root, { workspaceTools: true }, false, () => 'fixture');
  try {
    const { handler } = await tools.registry.resolve('review_numeric_data', '1');
    const input = { values: [-2, 1.2, 2.8], rules: ['non_negative', 'integers', 'unique'] };
    expect(tools.registry.validateInput('review_numeric_data', '1', input)).toBe(true);
    const context = { signal: new AbortController().signal } as ToolContext;
    const result = await handler.invoke(input, context);
    expect(result).toMatchObject({
      effect: 'none',
      outcome: {
        status: 'success',
        data: {
          values: [0, 1, 3],
          checks: [{ failures: 0 }, { failures: 0 }, { failures: 0 }],
          rounds: [
            {
              round: 1,
              evidence: { rule: 'non_negative', failures: 1 },
              selected: 'clamp',
              todos: [{ status: 'completed' }, { status: 'pending' }, { status: 'completed' }],
            },
            {
              round: 2,
              evidence: { rule: 'integers', failures: 2 },
              selected: 'round',
              todos: [{ status: 'completed' }, { status: 'completed' }, { status: 'completed' }],
            },
          ],
        },
      },
    });
    expect(await handler.invoke(input, context)).toEqual(result);
    await expect(handler.invoke(input, { signal: AbortSignal.abort() } as ToolContext)).rejects.toThrow();
  } finally {
    await tools.close();
  }
});

it('distinguishes invalid result cursors without revealing calls from other agent sessions', async () => {
  const context = { agentSessionId: 'reader', signal: new AbortController().signal } as ToolContext;
  const toolCallId = 'sample-call' as ToolCallId;
  const ownCall: ToolExecution = {
    runId: 'run' as RunId,
    turnId: 'turn' as TurnId,
    agentSessionId: context.agentSessionId,
    call: {
      id: toolCallId,
      assistantMessageId: 'message' as MessageId,
      providerCallId: 'provider-call',
      callIndex: 0,
      toolName: 'fixture',
      toolVersion: '1',
      arguments: { kind: 'json', value: {} },
    },
    definition: null,
    status: 'settled',
    executionKey: 'fixture',
    attempts: [],
    result: {
      toolCallId,
      effect: 'none',
      outcome: { status: 'success', content: [{ type: 'text', text: '标题\r\n第一行\r\n尾行' }] },
    },
  };
  const reader: ToolExecutionReader = {
    read: vi
      .fn<ToolExecutionReader['read']>()
      .mockResolvedValueOnce(ownCall)
      .mockResolvedValueOnce(ownCall)
      .mockResolvedValueOnce({ ...ownCall, agentSessionId: 'other-agent' as ToolContext['agentSessionId'] })
      .mockRejectedValueOnce(new RuntimeError('NOT_FOUND', 'missing')),
    approval: vi.fn(),
    pending: vi.fn(),
  };
  const { handler } = createToolResultReader(reader);
  const input = { tool_call_id: toolCallId, line_offset: 1, line_count: 1 };
  await expect(handler.invoke({ ...input, max_bytes: 3 }, context)).resolves.toMatchObject({
    outcome: { status: 'success', data: { next_window_byte_offset: 3, next_byte_offset: 11 } },
  });
  await expect(handler.invoke({ ...input, byte_offset: 1 }, context)).resolves.toMatchObject({
    outcome: {
      status: 'success',
      content: [{ type: 'text', text: '第一行' }],
      data: { actual_byte_offset: 0, next_byte_offset: 19 },
    },
  });
  const foreign = await handler.invoke(input, context);
  expect(foreign).toMatchObject({ outcome: { status: 'error', error: { code: 'NOT_FOUND' } } });
  await expect(handler.invoke(input, context)).resolves.toEqual(foreign);
});
