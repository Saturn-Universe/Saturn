import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SessionListItem } from '@saturn-universe/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'smol-toml';
import { hostStatusFixture } from '../test-fixtures/host-status.js';
import * as client from './client.js';
import { CliError } from './cli-diagnostics.js';
import { renderReplHelp } from './renderer.js';
import { createReplHostConnection } from './repl-host.js';
import {
  handleSlashCommand,
  isImmediateSlashCommand,
  MORE_RESUME_SESSIONS,
  SLASH_COMMAND_HINTS,
} from './slash-commands.js';
import type { ReplHooks, ReplState } from './slash-commands.js';
import { resolvePaletteState } from './composer.js';
import { initUserConfig } from './user-config.js';

vi.mock('./client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./client.js')>();
  return {
    ...actual,
    request: vi.fn(),
  };
});

let testSaturnHome: string | undefined;

beforeEach(async () => {
  testSaturnHome = await mkdtemp(path.join(os.tmpdir(), 'saturn-slash-home-'));
  vi.stubEnv('SATURN_HOME', testSaturnHome);
});

afterEach(async () => {
  vi.clearAllMocks();
  vi.mocked(client.request).mockReset();
  vi.unstubAllEnvs();
  if (testSaturnHome) {
    await rm(testSaturnHome, { recursive: true, force: true });
    testSaturnHome = undefined;
  }
});

function createState(): ReplState {
  return {
    workdir: process.cwd(),
    skillRefs: [],
    permissionMode: 'default',
    runCursors: new Map<string, string>(),
  };
}

function createHooks() {
  const lines: string[] = [];
  const hooks: ReplHooks = {
    write: vi.fn(),
    writeLine: (line) => {
      lines.push(line);
    },
    submitAndFollow: vi.fn(),
    followRun: vi.fn(),
    ensureConnected: vi.fn(),
    refreshHostStatus: vi.fn(),
  };
  return { hooks, lines };
}

it('opens the Mode picker with the session Mode selected and applies only an explicit change', async () => {
  const state = createState();
  const first = { ref: 'default@1', displayName: 'Default', description: 'Basic' };
  const second = { ref: 'review@1', displayName: 'Review', description: 'Check changes' };
  const host = {
    owned: true,
    status: hostStatusFixture({ activeMode: first, availableModes: [first, second] }),
  };
  state.host = host;
  state.sessionId = 'session';
  state.sessionModeRef = second.ref;
  const { hooks, lines } = createHooks();
  hooks.ensureConnected = async () => host;
  hooks.promptChoice = async (prompt) => {
    expect(prompt.options[1]).toMatchObject({ current: true, id: second.ref, meta: second.description });
    return null;
  };
  await handleSlashCommand('/mode ', state, hooks);
  expect(client.request).not.toHaveBeenCalled();
  expect(lines).toEqual([]);
  hooks.promptChoice = async () => first.ref;
  hooks.isRunActive = () => true;
  await expect(handleSlashCommand('/mode', state, hooks)).rejects.toThrow('正在执行');
  expect(client.request).not.toHaveBeenCalled();
  hooks.isRunActive = () => false;
  vi.mocked(client.request).mockResolvedValueOnce({ requestId: 'mode', ok: true, result: { mode: first } });
  await handleSlashCommand('/mode', state, hooks);
  expect(state.sessionModeRef).toBe(first.ref);
  expect(client.request).toHaveBeenCalledTimes(1);
});

it('preserves read-only queries and never selects a Mode when discovery is empty or fails', async () => {
  const state = createState();
  const { hooks, lines } = createHooks();
  const host = { owned: true, status: hostStatusFixture({ availableModes: [] }) };
  hooks.ensureConnected = async () => host;
  hooks.promptChoice = vi.fn();
  hooks.browseResumeSessions = vi.fn();
  for (const command of ['/mode', '/effort', '/permission', '/session']) {
    const count = lines.length;
    await handleSlashCommand(command + ' --info', state, hooks);
    expect(lines.length).toBeGreaterThan(count);
  }
  await handleSlashCommand('/mode', state, hooks);
  expect(lines.at(-1)).toContain('未找到可用 Mode');
  hooks.ensureConnected = async () => {
    throw new Error('Host unavailable');
  };
  await expect(handleSlashCommand('/mode', state, hooks)).rejects.toThrow('Host unavailable');
  expect(hooks.promptChoice).not.toHaveBeenCalled();
  expect(hooks.browseResumeSessions).not.toHaveBeenCalled();
  expect(client.request).not.toHaveBeenCalled();
});

it('does not change settings on cancel or reselect and keeps worker effort independent', async () => {
  const state = createState();
  state.reasoningEffort = 'high';
  state.host = {
    owned: true,
    status: hostStatusFixture({ reasoningModel: true, reasoningEfforts: ['low', 'high', 'max'] }),
  };
  const { hooks } = createHooks();
  hooks.persistDefaults = vi.fn();
  hooks.promptChoice = async (prompt) => prompt.options.find((o) => o.current)?.id ?? null;
  for (const line of ['/permission ', '/effort ', '/effort worker '])
    await handleSlashCommand(line, state, hooks);
  expect(state.userMutatedDefaults).toBeUndefined();
  expect(hooks.persistDefaults).not.toHaveBeenCalled();
  hooks.promptChoice = async (prompt) => {
    expect(prompt.options.some((o) => o.id === 'medium')).toBe(false);
    return prompt.options.some((o) => o.id === 'worker') ? 'worker' : 'low';
  };
  await handleSlashCommand('/effort', state, hooks);
  expect(state.workerReasoningEffort).toBe('low');
  expect(state.reasoningEffort).toBe('high');
  hooks.promptChoice = async () => 'strict';
  await handleSlashCommand('/permission', state, hooks);
  expect(state.permissionMode).toBe('strict');
});

it('does not resume a paused run when opening /session or cancelling /attach', async () => {
  const state = createState();
  const { hooks } = createHooks();
  hooks.isPausedOrCheckpointedRun = () => true;
  hooks.browseResumeSessions = vi.fn(async () => null);
  hooks.retrySubmission = vi.fn();
  await handleSlashCommand('/session', state, hooks);
  expect(hooks.browseResumeSessions).toHaveBeenCalledOnce();
  expect(hooks.retrySubmission).not.toHaveBeenCalled();
  state.workspaceId = 'workspace';
  hooks.promptChoice = vi.fn(async () => null);
  vi.mocked(client.request).mockResolvedValueOnce({
    requestId: 'list',
    ok: true,
    result: [
      { id: 's', title: 'Review', latestRunId: 'run-a', latestRunStatus: 'running' },
      { id: 't', title: 'Finished', latestRunId: 'run-b', latestRunStatus: 'completed' },
    ],
  });
  await handleSlashCommand('/attach', state, hooks);
  expect(hooks.promptChoice).toHaveBeenCalledWith(
    expect.objectContaining({ options: [expect.objectContaining({ id: 'run-a' })] }),
  );
  expect(hooks.followRun).not.toHaveBeenCalled();
});

it('uses only the lightweight summary for /run', async () => {
  const signal = new AbortController().signal;
  const { hooks, lines } = createHooks();
  const state = { ...createState(), lastRunId: 'current-run' };
  const request = vi.mocked(client.request);
  request.mockResolvedValueOnce({
    requestId: 'summary',
    ok: true,
    result: { runId: 'current-run', status: 'completed' },
  });

  await expect(handleSlashCommand('/run', state, { ...hooks, signal })).resolves.toBe('continue');
  expect(request).toHaveBeenCalledExactlyOnceWith(
    state.workdir,
    { type: 'run.summary', runId: 'current-run' },
    expect.any(String),
    undefined,
    signal,
  );
  expect(lines).toEqual(['任务 current-run · completed']);
});

it('reports an older Host without requesting the full run details', async () => {
  const { hooks } = createHooks();
  const request = vi.mocked(client.request).mockRejectedValueOnce(new CliError('INVALID_COMMAND'));

  await expect(handleSlashCommand('/run older-run', createState(), hooks)).rejects.toThrow(
    '当前 Saturn Host 不支持任务摘要',
  );
  expect(request.mock.calls.map(([, command]) => command)).toEqual([
    { type: 'run.summary', runId: 'older-run' },
  ]);
});

it('validates configuration with the Host stopped and reports typos', async () => {
  const { hooks, lines } = createHooks();
  const state = { ...createState(), workdir: testSaturnHome! };
  vi.mocked(client.request).mockRejectedValue(new CliError('HOST_UNAVAILABLE'));
  await writeFile(path.join(testSaturnHome!, 'config.toml'), 'version = 1\n[providers\nfixture-secret');

  await expect(handleSlashCommand('/config check', state, hooks)).resolves.toBe('continue');
  expect(lines.join('\n')).toContain('配置检查失败');
  expect(lines.join('\n')).toContain('config.toml');
  expect(lines.join('\n')).not.toContain('fixture-secret');
  expect(hooks.ensureConnected).not.toHaveBeenCalled();
  await expect(handleSlashCommand('/config chcek', state, hooks)).rejects.toMatchObject({
    code: 'USAGE',
    detail: expect.stringContaining('/config check'),
  });
});

it.each([undefined, 'run-reconcile'])(
  'follows a reconciled Run once when the current follower is %s',
  async (following) => {
    const runId = 'run-reconcile';
    const toolCallId = 'call-reconcile';
    const state = { ...createState(), runCursors: new Map([[runId, '19']]) };
    const { hooks } = createHooks();
    hooks.getFollowedRunId = () => following;
    vi.mocked(client.request)
      .mockResolvedValueOnce({
        requestId: 'query',
        ok: true,
        result: { runId, tools: [{ call: { id: toolCallId }, status: 'outcome_unknown' }] },
      })
      .mockResolvedValueOnce({ requestId: 'decision', ok: true, result: { toolCallId, cursor: '42' } });

    await expect(
      handleSlashCommand(
        `/reconcile ${runId} --tool-call ${toolCallId} --abandon-unknown --reason "Checked the result"`,
        state,
        hooks,
      ),
    ).resolves.toBe('continue');
    if (following) expect(hooks.followRun).not.toHaveBeenCalled();
    else expect(hooks.followRun).toHaveBeenCalledExactlyOnceWith(runId, '19');
  },
);

it.each([
  ['/reconcile', 'run-followed'],
  ['/reconcile run-explicit', 'run-explicit'],
] as const)('uses the intended Run for %s while following', async (command, runId) => {
  const state = { ...createState(), lastRunId: 'run-saved' };
  const { hooks } = createHooks();
  hooks.getFollowedRunId = () => 'run-followed';
  hooks.promptChoice = vi.fn().mockResolvedValue('retry');
  vi.mocked(client.request)
    .mockResolvedValueOnce({
      requestId: 'query',
      ok: true,
      result: {
        runId,
        tools: [{ call: { id: 'call-1', toolName: 'write_file' }, status: 'outcome_unknown' }],
      },
    })
    .mockResolvedValueOnce({
      requestId: 'decision',
      ok: true,
      result: { toolCallId: 'call-1', cursor: '42' },
    });

  await expect(handleSlashCommand(command, state, hooks)).resolves.toBe('continue');
  expect(vi.mocked(client.request).mock.calls[0]?.[1]).toEqual({ type: 'run.query', runId });
  expect(hooks.followRun).not.toHaveBeenCalled();
  expect(state.lastRunId).toBe('run-saved');
});

it.each(['later', 'abandon', 'applied', 'retry'] as const)(
  'routes /resume at an unknown tool outcome to guided reconciliation (%s)',
  async (choice) => {
    const runId = 'run-reconcile';
    const toolCallId = 'call-reconcile';
    const state = { ...createState(), lastRunId: runId };
    const { hooks } = createHooks();
    hooks.promptChoice = vi.fn().mockResolvedValue(choice);
    const query = {
      requestId: 'query',
      ok: true as const,
      result: {
        runId,
        status: 'paused',
        pauseReason: 'tool_outcome_unknown',
        tools: [
          {
            call: { id: toolCallId, toolName: 'write_file' },
            status: 'outcome_unknown',
            ...(choice !== 'later' && {
              reconciliationPreview: {
                target: 'notes.txt',
                handle: 'original-process',
                stdout: 'First line',
              },
            }),
          },
        ],
      },
    };
    const request = vi.mocked(client.request);
    request.mockResolvedValueOnce(query).mockResolvedValueOnce(query);
    if (choice !== 'later')
      request.mockResolvedValueOnce({
        requestId: 'decision',
        ok: true,
        result: { toolCallId, cursor: '42' },
      });

    await expect(handleSlashCommand('/resume', state, hooks)).resolves.toBe('continue');
    expect(hooks.promptChoice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: expect.stringContaining('write_file'),
        details:
          choice === 'later'
            ? ['未保留可核对的句柄或输出']
            : ['目标 · notes.txt', '句柄 · original-process', '标准输出 · First line'],
        options: expect.arrayContaining([expect.objectContaining({ id: 'later' })]),
      }),
    );
    const commands = request.mock.calls.map(([, command]) => command);
    expect(commands).not.toContainEqual(expect.objectContaining({ type: 'run.resume' }));
    if (choice !== 'later') {
      expect(commands.at(-1)).toMatchObject({
        type: 'tool.reconcile',
        toolCallId,
        decision:
          choice === 'retry'
            ? { kind: 'not_applied' }
            : {
                kind: 'abandon_unknown',
                reason: expect.stringContaining(
                  choice === 'applied' ? 'confirmed that the operation took effect' : 'could not verify',
                ),
              },
      });
      expect(hooks.followRun).toHaveBeenCalledExactlyOnceWith(runId, '0');
    } else expect(commands).toHaveLength(2);
  },
);

it('loads and selects the eleventh session without dropping the first page', async () => {
  const state = { ...createState(), workspaceId: 'workspace-1' };
  const { hooks } = createHooks();
  const sessions = Array.from({ length: 11 }, (_, i) => ({ id: `session-${i + 1}` }));
  hooks.pickSession = vi.fn().mockResolvedValueOnce(MORE_RESUME_SESSIONS).mockResolvedValueOnce('session-11');
  const request = vi.mocked(client.request);
  request
    .mockResolvedValueOnce({ requestId: 'latest', ok: true, result: sessions.slice(0, 10) })
    .mockResolvedValueOnce({ requestId: 'older', ok: true, result: sessions.slice(10) })
    .mockResolvedValueOnce({ requestId: 'open', ok: true, result: { id: 'session-11' } });

  await expect(handleSlashCommand('/resume', state, hooks)).resolves.toBe('continue');
  expect(request.mock.calls.map(([, command]) => command)).toEqual([
    { type: 'session.list', workspaceId: 'workspace-1', limit: 10 },
    { type: 'session.list', workspaceId: 'workspace-1', limit: 10, offset: 10 },
    { type: 'session.query', sessionId: 'session-11' },
  ]);
  expect(hooks.pickSession).toHaveBeenNthCalledWith(2, sessions, {
    canLoadMore: false,
    focusedId: 'session-11',
  });
  expect(state.sessionId).toBe('session-11');
});

it.each([false, true])('aborts the resume list and ignores a late page (paging=%s)', async (paging) => {
  const state = { ...createState(), workspaceId: 'workspace-1' };
  const { hooks, lines } = createHooks();
  const controller = new AbortController();
  const request = vi.mocked(client.request);
  const sessions = Array.from({ length: 10 }, (_, i) => ({ id: `session-${i + 1}` }));
  let deliver!: () => void;
  let capturedSignal: AbortSignal | undefined;
  if (paging) request.mockResolvedValueOnce({ requestId: 'first', ok: true, result: sessions });
  request.mockImplementationOnce(
    (_root, command, _commandId, _timeout, signal) =>
      new Promise((resolve) => {
        capturedSignal = signal;
        expect(command).toEqual({
          type: 'session.list',
          workspaceId: 'workspace-1',
          limit: 10,
          ...(paging ? { offset: 10 } : {}),
        });
        deliver = () => resolve({ requestId: 'late', ok: true, result: [{ id: 'stale-session' }] });
      }),
  );
  let lateResult: Promise<unknown> | undefined;
  hooks.browseResumeSessions = async (load) => {
    if (paging) await expect(load(controller.signal)).resolves.toMatchObject({ sessions, canLoadMore: true });
    lateResult = load(controller.signal).catch((error) => error);
    await vi.waitFor(() => expect(capturedSignal).toBe(controller.signal));
    controller.abort();
    return null;
  };

  await expect(handleSlashCommand('/resume', state, hooks)).resolves.toBe('continue');
  expect(capturedSignal?.aborted).toBe(true);
  deliver();
  await expect(lateResult).resolves.toBe(controller.signal.reason);
  expect(request).toHaveBeenCalledTimes(paging ? 2 : 1);
  expect(lines).toEqual([]);
});

it('keeps a confirmed session selection independent of the closed resume picker', async () => {
  const state: ReplState = { ...createState(), workspaceId: 'workspace-1' };
  const { hooks } = createHooks();
  const controller = new AbortController();
  const request = vi.mocked(client.request);
  request
    .mockResolvedValueOnce({ requestId: 'list', ok: true, result: [{ id: 'selected' }] })
    .mockResolvedValueOnce({ requestId: 'open', ok: true, result: { id: 'selected' } });
  hooks.browseResumeSessions = async (load) => {
    await load(controller.signal);
    controller.abort();
    return { kind: 'selected', id: 'selected' };
  };

  await expect(handleSlashCommand('/resume', state, hooks)).resolves.toBe('continue');
  expect(state.sessionId).toBe('selected');
  expect(request).toHaveBeenNthCalledWith(
    2,
    state.workdir,
    { type: 'session.query', sessionId: 'selected' },
    expect.any(String),
    undefined,
    undefined,
  );
});

it('runs /update immediately and rejects update subcommands', async () => {
  const state = createState();
  const { hooks } = createHooks();
  hooks.requestUpdate = vi.fn(async () => {});
  expect(isImmediateSlashCommand('/update')).toBe(true);
  expect(SLASH_COMMAND_HINTS.find(({ command }) => command === '/update')?.takesArgs).toBe(false);
  await expect(handleSlashCommand('/update', state, hooks)).resolves.toBe('continue');
  await expect(handleSlashCommand('/update dismiss', state, hooks)).rejects.toThrow('用法：/update');
  await expect(handleSlashCommand('/update install', state, hooks)).rejects.toThrow('用法：/update');
  expect(hooks.requestUpdate).toHaveBeenCalledTimes(1);
});

describe('/mcp auth', () => {
  it.each(['user', 'project'] as const)(
    'updates the current %s HTTP service before restarting',
    async (scope) => {
      const workdir = testSaturnHome!;
      const configPath = path.join(workdir, scope === 'user' ? 'config.toml' : '.mcp.json');
      const base = 'https://example.invalid/token/sensitive-path?secret=sensitive-query';
      const entry = {
        url: base,
        headers: { authorization: 'Bearer old-token', 'X-API-KEY': 'old-custom-value' },
      };
      await writeFile(
        configPath,
        scope === 'user'
          ? `version = 1
[mcp_servers.fixture]
transport = "http"
url = "${base}"
[mcp_servers.fixture.headers]
authorization = "Bearer old-token"
X-API-KEY = "old-custom-value"
`
          : JSON.stringify({ metadata: 'retained', mcpServers: { fixture: { type: 'http', ...entry } } }),
      );
      const token = 'fixture-new-token';
      const state = { ...createState(), workdir };
      const { hooks, lines } = createHooks();
      const prompt = vi.fn().mockResolvedValue(token);
      const restart = vi.fn(async () => {
        const text = await readFile(configPath, 'utf8');
        if (scope === 'user') {
          expect(parse(text)).toMatchObject({
            mcp_servers: {
              fixture: {
                url: base,
                headers: { Authorization: `Bearer ${token}`, 'X-API-KEY': 'old-custom-value' },
              },
            },
          });
          expect(text).not.toContain('old-token');
        } else {
          expect(JSON.parse(text)).toEqual({
            metadata: 'retained',
            mcpServers: {
              fixture: {
                type: 'http',
                url: base,
                headers: { authorization: 'Bearer old-token', 'x-api-key': token },
              },
            },
          });
        }
        return hostStatusFixture({
          mcpServers: [{ id: 'fixture', scope, transport: 'http', discovery: 'ready', toolCount: 1 }],
        });
      });
      await expect(
        handleSlashCommand(
          scope === 'user' ? '/mcp auth fixture' : '/mcp auth fixture --header x-api-key',
          state,
          { ...hooks, promptMcpSecret: prompt, restartHost: restart },
        ),
      ).resolves.toBe('continue');
      expect(prompt).toHaveBeenCalledExactlyOnceWith(
        `fixture [${scope}] ${scope === 'user' ? 'Bearer Token' : 'x-api-key'}: `,
      );
      expect(restart).toHaveBeenCalledOnce();
      expect(lines).toEqual([`[${scope}] fixture (http) · ready · 1 tools`]);
      expect(hooks.submitAndFollow).not.toHaveBeenCalled();
    },
  );

  it('leaves the configuration and Host untouched when the credential prompt is cancelled', async () => {
    const workdir = testSaturnHome!;
    const configPath = path.join(workdir, 'config.toml');
    const config =
      'version = 1\n[mcp_servers.fixture]\ntransport = "http"\nurl = "https://example.invalid/mcp"\n';
    await writeFile(configPath, config);
    const { hooks, lines } = createHooks();
    const restartHost = vi.fn();
    await handleSlashCommand(
      '/mcp auth fixture',
      { ...createState(), workdir },
      {
        ...hooks,
        promptMcpSecret: async () => null,
        restartHost,
      },
    );
    expect(restartHost).not.toHaveBeenCalled();
    expect(await readFile(configPath, 'utf8')).toBe(config);
    expect(lines).toEqual(['已取消 MCP 授权。']);
  });

  it('renders the safe discovery result in list and show without implying zero tools', async () => {
    const workdir = testSaturnHome!;
    await writeFile(
      path.join(workdir, 'config.toml'),
      `version = 1
[mcp_servers.fixture]
transport = "http"
url = "https://example.invalid/auth/sensitive-path?secret=sensitive-query"
`,
    );
    const { hooks, lines } = createHooks();
    const status = hostStatusFixture({
      mcpServers: [
        {
          id: 'fixture',
          discovery: 'auth_required',
          scope: 'user',
          transport: 'http',
          toolCount: 0,
          error: 'server/discover · HTTP 401 · Bearer · invalid_token',
        },
      ],
    });
    const state = { ...createState(), workdir, host: { owned: false, status } };
    await handleSlashCommand('/mcp list', state, hooks);
    await handleSlashCommand('/mcp show fixture', state, hooks);
    expect(lines[0]).toContain('auth_required · server/discover · HTTP 401 · Bearer · invalid_token');
    expect(lines[1]).toContain('/auth/[redacted]?[redacted]');
    expect(lines.join(' ')).not.toMatch(/0 tools|sensitive-path|sensitive-query/);
  });
});

it('describes native access and saved work on demand without granting permission', async () => {
  const state = { ...createState(), sessionId: 'test-session', workdir: testSaturnHome! };
  const { hooks, lines } = createHooks();
  vi.mocked(hooks.refreshHostStatus).mockResolvedValue(
    hostStatusFixture({
      sandbox: {
        backend: 'native',
        scope: 'per_run_and_worker',
        activeContainers: 0,
        fallbackActive: false,
        state: 'ready',
      },
    }),
  );
  for (const cmd of ['/permissions', '/sandbox', '/artifacts']) {
    expect(isImmediateSlashCommand(cmd)).toBe(true);
    await handleSlashCommand(cmd, state, hooks);
  }
  expect(lines[0]).toContain('不会自动写回');
  expect(lines[1]).not.toContain('运行中容器');
  expect(lines[2]).toContain('暂无已保存');
  expect(state.permissionMode).toBe('default');
  expect(hooks.ensureConnected).not.toHaveBeenCalled();
});

it('renders no-argument configuration, MCP, skill, and sandbox status directly', async () => {
  const status = hostStatusFixture({
    discoveredSkills: [],
    sandbox: {
      backend: 'docker',
      scope: 'per_run_and_worker',
      state: 'ready',
      activeContainers: 2,
      fallbackActive: false,
    },
  });
  const state = { ...createState(), workdir: testSaturnHome!, host: { owned: false, status } };
  const { hooks, lines } = createHooks();
  await handleSlashCommand('/config', state, hooks);
  await handleSlashCommand('/mcp', state, hooks);
  await handleSlashCommand('/skill', state, hooks);
  await handleSlashCommand('/sandbox', state, hooks);
  expect(lines).toEqual([
    expect.stringContaining('当前设置'),
    expect.stringContaining('MCP servers:'),
    'Discovered skills: (none)',
    expect.stringMatching(/Sandbox: docker \(ready\).*运行中容器 2/),
  ]);
});

it.each([
  ['done', { kind: 'external_complete' }],
  ['cancel', { kind: 'cancel' }],
  ['choice high', { kind: 'choice', optionId: 'high' }],
  ['text use test inputs', { kind: 'text', text: 'use test inputs' }],
])('sends /respond %s for the current run and resumes following it', async (action, response) => {
  const runId = 'operator-run';
  const requestId = 'operator-request';
  const state = { ...createState(), lastRunId: runId, runCursors: new Map([[runId, '19']]) };
  const { hooks } = createHooks();
  const request = vi.mocked(client.request);
  request.mockResolvedValueOnce({
    requestId,
    ok: true,
    result: { runId, requestId, cursor: '21', outcome: 'resolved' },
  });
  await expect(handleSlashCommand(`/respond ${requestId} ${action}`, state, hooks)).resolves.toBe('continue');
  expect(request.mock.calls.map(([, sent]) => sent)).toEqual([
    { type: 'operator.respond', runId, requestId, response },
  ]);
  expect(hooks.followRun).toHaveBeenCalledExactlyOnceWith(runId, '19');
});

it('responds immediately to the followed Run without starting another observer', async () => {
  const runId = 'attached-run';
  const requestId = 'operator-request';
  const state = { ...createState(), lastRunId: 'latest-run-in-session' };
  const { hooks, lines } = createHooks();
  hooks.getFollowedRunId = () => runId;
  hooks.onOperatorResponse = vi.fn();
  const request = vi.mocked(client.request);
  request.mockResolvedValueOnce({
    requestId,
    ok: true,
    result: { runId, requestId, cursor: '21', outcome: 'resolved' },
  });

  const command = `/respond ${requestId} cancel`;
  expect(isImmediateSlashCommand(command, true)).toBe(true);
  expect(isImmediateSlashCommand(command)).toBe(false);
  await expect(handleSlashCommand(command, state, hooks)).resolves.toBe('continue');
  expect(request.mock.calls.map(([, sent]) => sent)).toEqual([
    { type: 'operator.respond', runId, requestId, response: { kind: 'cancel' } },
  ]);
  expect(hooks.followRun).not.toHaveBeenCalled();
  expect(hooks.onOperatorResponse).toHaveBeenCalledExactlyOnceWith(runId, requestId);
  expect(lines).toEqual([`Operator response sent · ${requestId}`]);
});

describe('selecting an approval within the current run', () => {
  const runId = 'run-approval';
  const pending = [
    {
      call: { id: 'call-first' },
      approval: { status: 'pending', request: { approvalId: 'approval-first' } },
    },
    { call: { id: 'call-next' }, approval: { status: 'pending', request: { approvalId: 'approval-next' } } },
  ];

  it.each([
    { command: '/approve', approvalId: 'approval-first', toolCallId: 'call-first', deferred: false },
    {
      command: '/approve --approval approval-next',
      approvalId: 'approval-next',
      toolCallId: 'call-next',
      deferred: false,
    },
    {
      command: '/approve --tool-call call-next',
      approvalId: 'approval-next',
      toolCallId: 'call-next',
      deferred: false,
    },
    {
      command: '/deny --approval approval-next --tool-call call-next --defer-resume',
      approvalId: 'approval-next',
      toolCallId: 'call-next',
      deferred: true,
    },
  ])('selects the matched pair for $command', async ({ command, approvalId, toolCallId, deferred }) => {
    const state = { ...createState(), lastRunId: runId, runCursors: new Map([[runId, '19']]) };
    const { hooks, lines } = createHooks();
    const request = vi.mocked(client.request);
    request
      .mockResolvedValueOnce({ requestId: 'query', ok: true, result: { runId, tools: pending } })
      .mockResolvedValueOnce({ requestId: 'decision', ok: true, result: { approvalId, cursor: '42' } });
    const approved = command.startsWith('/approve');

    await expect(handleSlashCommand(command, state, hooks)).resolves.toBe('continue');
    expect(request.mock.calls.map(([, sent]) => sent)).toEqual([
      { type: 'run.query', runId },
      {
        type: 'tool.approval.resolve',
        ...(deferred ? { resume: false } : {}),
        decision: {
          approvalId,
          toolCallId,
          approved,
          decidedAt: expect.any(String),
          decidedBy: 'cli',
          reason: approved ? 'Approved from CLI' : 'Denied from CLI',
        },
      },
    ]);
    expect(lines).toEqual([`${approved ? 'Approved' : 'Denied'} ${approvalId} (${toolCallId}).`]);
    if (deferred) expect(hooks.followRun).not.toHaveBeenCalled();
    else expect(hooks.followRun).toHaveBeenCalledExactlyOnceWith(runId, '19');
  });

  it.each([
    '/approve --approval approval-other --tool-call call-other',
    '/approve --approval approval-next --tool-call call-first',
    '/approve --approval approval-other',
  ])('rejects an unmatched approval for %s before sending a decision', async (command) => {
    const state = { ...createState(), lastRunId: runId };
    const { hooks, lines } = createHooks();
    const request = vi.mocked(client.request);
    request.mockResolvedValue({ requestId: 'query', ok: true, result: { runId, tools: pending } });
    try {
      await expect(handleSlashCommand(command, state, hooks)).rejects.toMatchObject({
        code: 'INVALID_COMMAND',
      });
      expect(request.mock.calls.map(([, sent]) => sent)).toEqual([{ type: 'run.query', runId }]);
      expect(hooks.followRun).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    } finally {
      request.mockReset();
    }
  });

  it('reports an empty pending list when no target was specified', async () => {
    const state = { ...createState(), lastRunId: runId };
    const { hooks, lines } = createHooks();
    const request = vi.mocked(client.request);
    request.mockResolvedValueOnce({ requestId: 'query', ok: true, result: { runId, tools: [] } });

    await expect(handleSlashCommand('/deny', state, hooks)).resolves.toBe('continue');
    expect(lines).toEqual([`No pending approval found on run ${runId}.`]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(hooks.followRun).not.toHaveBeenCalled();
  });

  it('rejects an additional run ID before connecting', async () => {
    const state = { ...createState(), lastRunId: runId };
    const { hooks } = createHooks();
    await expect(handleSlashCommand('/approve run-one run-two', state, hooks)).rejects.toMatchObject({
      code: 'USAGE',
    });
    expect(hooks.ensureConnected).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalled();
  });
});

it('renders a team board when the Host reply omits inbox and planner details', async () => {
  const state: ReplState = { ...createState(), lastRunId: 'run-1' };
  const { hooks, lines } = createHooks();
  const request = vi.mocked(client.request).mockResolvedValueOnce({
    requestId: 'team',
    ok: true,
    result: {
      runId: state.lastRunId!,
      concurrency: 2,
      members: [{ id: 'main', parent: null, agentSessionId: 'main-agent', status: 'running' }],
      tasks: [],
    },
  });
  try {
    await expect(handleSlashCommand('/team', state, hooks)).resolves.toBe('continue');
    expect(lines.join('\n')).toContain('Run run-1 | concurrency=2');
    expect(lines.join('\n')).toContain('main');
    expect(request.mock.calls.map(([, command]) => command)).toEqual([
      { type: 'team.query', runId: 'run-1' },
    ]);
  } finally {
    request.mockReset();
  }
});

it('switches to the parent session when an older team query omits the session ID', async () => {
  const state: ReplState = {
    ...createState(),
    lastRunId: 'run-1',
    sessionId: 'worker-session',
    member: { id: 'worker', agentSessionId: 'worker-session', parentSessionId: 'parent' },
  };
  const { hooks } = createHooks();
  hooks.checkSessionSwitch = vi.fn();
  const { signal } = new AbortController();
  hooks.getNavigationSignal = () => signal;
  const request = vi
    .mocked(client.request)
    .mockResolvedValueOnce({
      requestId: 'team',
      ok: true,
      result: {
        runId: 'run-1',
        concurrency: 2,
        members: [{ id: 'main', parent: null, agentSessionId: 'main-agent', status: 'running' }],
        tasks: [],
      },
    })
    .mockResolvedValueOnce({
      requestId: 'session',
      ok: true,
      result: { id: 'parent', latestRun: { id: 'run-1', status: 'running' } },
    });
  try {
    await expect(handleSlashCommand('/team --member main', state, hooks)).resolves.toBe('continue');
    expect(state.sessionId).toBe('parent');
    expect(state.member).toBeUndefined();
    expect(hooks.ensureConnected).toHaveBeenCalledTimes(1);
    expect(hooks.checkSessionSwitch).toHaveBeenCalledWith(expect.objectContaining({ id: 'parent' }));
    expect(request.mock.calls.map(([, command, , , usedSignal]) => [command, usedSignal])).toEqual([
      [{ type: 'team.query', runId: 'run-1' }, signal],
      [{ type: 'session.query', sessionId: 'parent' }, signal],
    ]);
  } finally {
    request.mockReset();
  }
});

describe('/shutdown', () => {
  it('confirms an attached Host is offline before clearing the connection', async () => {
    const state: ReplState = {
      ...createState(),
      host: { owned: false, status: hostStatusFixture({ epoch: 1 }) },
    };
    const { hooks, lines } = createHooks();
    const request = vi.mocked(client.request);
    request
      .mockResolvedValueOnce({ requestId: 'shutdown', ok: true, result: { stopping: true } })
      .mockRejectedValueOnce(new CliError('HOST_DISCONNECTED'))
      .mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE'));
    try {
      expect(await handleSlashCommand('/shutdown', state, hooks)).toBe('continue');
      expect(request.mock.calls.map(([, command]) => command)).toEqual([
        { type: 'host.shutdown', expectedEpoch: 1 },
        { type: 'host.status' },
        { type: 'host.status' },
      ]);
      expect(state.host).toBeUndefined();
      expect(lines).toEqual(['Host stopped.']);
    } finally {
      request.mockReset();
    }
  });

  it('keeps the unavailable diagnostic when there is no local Host', async () => {
    const state = createState();
    const { hooks, lines } = createHooks();
    const request = vi.mocked(client.request).mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE'));
    try {
      await expect(handleSlashCommand('/shutdown', state, hooks)).rejects.toMatchObject({
        code: 'HOST_UNAVAILABLE',
      });
      expect(lines).toEqual([]);
    } finally {
      request.mockReset();
    }
  });
});

it('registers and validates /btw and /steer and passes literal text through their immediate paths', async () => {
  const state: ReplState = {
    ...createState(),
    sessionId: 'satellite-session',
    member: { id: 'worker', parentSessionId: 'main-session', agentSessionId: 'satellite-session' },
  };
  const { hooks, lines } = createHooks();
  const steer = vi.fn(async () => {});
  const show = vi.fn<(question: string, ask: (signal?: AbortSignal) => Promise<string>) => void>();
  hooks.steer = steer;
  hooks.showSideQuestion = show;
  hooks.isRunActive = () => true;
  for (const command of ['/btw', '/steer']) {
    expect(isImmediateSlashCommand(command)).toBe(true);
    await handleSlashCommand(command + '   ', state, hooks);
  }
  expect(SLASH_COMMAND_HINTS.find((hint) => hint.command === '/btw')?.takesArgs).toBe(true);
  expect(SLASH_COMMAND_HINTS.some((hint) => hint.command === '/steer')).toBe(false);
  expect(renderReplHelp()).toContain('/btw');
  expect(isImmediateSlashCommand('/usage')).toBe(true);
  expect(isImmediateSlashCommand('/help')).toBe(true);
  expect(isImmediateSlashCommand('/config check')).toBe(true);
  expect(isImmediateSlashCommand('/config init')).toBe(false);
  expect(isImmediateSlashCommand('/mcp list')).toBe(true);
  expect(isImmediateSlashCommand('/mcp trust')).toBe(false);
  expect(isImmediateSlashCommand('/skill list')).toBe(true);
  expect(isImmediateSlashCommand('/skill toggle demo')).toBe(false);
  expect(isImmediateSlashCommand('/update')).toBe(true);
  expect(lines).toEqual(['Usage: /btw <question>', 'Usage: /steer <message>']);
  expect(show).not.toHaveBeenCalled();
  expect(steer).not.toHaveBeenCalled();
  expect(isImmediateSlashCommand('/btw-extra question')).toBe(false);

  const question = "What's in C:\\temp?";
  const request = vi
    .mocked(client.request)
    .mockResolvedValue({ ok: true, result: { answer: 'resolved' }, requestId: '1' });
  await handleSlashCommand('/BTW ' + question, state, hooks);
  expect(show).toHaveBeenCalledWith(question, expect.any(Function));
  const signal = new AbortController().signal;
  await expect(show.mock.calls[0]![1](signal)).resolves.toBe('resolved');
  expect(request).toHaveBeenCalledWith(
    state.workdir,
    {
      type: 'session.btw',
      sessionId: 'main-session',
      agentSessionId: 'satellite-session',
      question,
    },
    expect.any(String),
    undefined,
    signal,
  );

  await handleSlashCommand('/steer Keep "quoted" text\nsecond line', state, hooks);
  expect(steer).toHaveBeenCalledWith('Keep "quoted" text\nsecond line');
  expect(hooks.submitAndFollow).not.toHaveBeenCalled();
  expect(hooks.followRun).not.toHaveBeenCalled();
});

describe('/permission slash command', () => {
  it('supports viewing and switching between strict, default, and full modes', async () => {
    const state = createState();
    const { hooks, lines } = createHooks();

    expect(await handleSlashCommand('/permission', state, hooks)).toBe('continue');
    expect(lines.at(-1)).toBe('Permission mode: default');

    expect(await handleSlashCommand('/permission strict', state, hooks)).toBe('continue');
    expect(state.permissionMode).toBe('strict');
    expect(lines.at(-1)).toContain('Permission mode: strict (new runs)');

    expect(await handleSlashCommand('/permission full', state, hooks)).toBe('continue');
    expect(state.permissionMode).toBe('full');
    expect(lines.at(-1)).toContain('Permission mode: full (new runs)');

    expect(await handleSlashCommand('/permission default', state, hooks)).toBe('continue');
    expect(state.permissionMode).toBe('default');
    expect(lines.at(-1)).toContain('Permission mode: default (new runs)');

    expect(await handleSlashCommand('/permission invalid', state, hooks)).toBe('continue');
    expect(state.permissionMode).toBe('default');
    expect(lines.at(-1)).toBe('Usage: /permission [strict|default|full]');
  });

  it('exposes strict, default, and full argument options in slash command hints', () => {
    const hint = SLASH_COMMAND_HINTS.find((item) => item.command === '/permission');
    expect(hint?.summary).toContain('strict|default|full');
    const options = hint?.argOptions?.([], { permissionMode: 'strict', skillRefs: [] }) ?? [];
    expect(options.map((opt) => opt.value)).toEqual(['strict', 'default', 'full']);
    expect(options.find((opt) => opt.value === 'strict')?.current).toBe(true);
  });
});

describe('/resume slash command', () => {
  const uuid = '66bf646c-0570-4ae5-9d3b-9cc28e560311';

  it('opens a persisted session addressed by UUID without resuming a run', async () => {
    const request = vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'read',
      ok: true,
      result: { id: uuid, latestRun: { id: 'last-run', status: 'completed' } },
    });
    const state = createState();
    const { hooks } = createHooks();
    hooks.onSessionChanged = vi.fn();

    expect(await handleSlashCommand('/resume ' + uuid, state, hooks)).toBe('continue');
    expect(state).toMatchObject({ sessionId: uuid, lastRunId: 'last-run', hasRunHistory: true });
    expect(hooks.onSessionChanged).toHaveBeenCalledWith(expect.objectContaining({ id: uuid }));
    expect(hooks.followRun).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([, command]) => command)).toEqual([
      { type: 'session.query', sessionId: uuid },
    ]);
  });

  it('resumes an unfamiliar run ID after the Host confirms there is no matching session', async () => {
    const request = vi
      .mocked(client.request)
      .mockResolvedValueOnce({
        requestId: 'read',
        ok: false,
        error: new CliError('NOT_FOUND'),
      })
      .mockResolvedValueOnce({ requestId: 'run', ok: true, result: { runId: uuid, status: 'failed' } })
      .mockResolvedValueOnce({ requestId: 'resume', ok: true, result: { runId: 'continuation' } });
    const state = createState();
    state.runCursors.set('continuation', '12');
    const { hooks } = createHooks();

    expect(await handleSlashCommand('/resume ' + uuid, state, hooks)).toBe('continue');
    expect(state.lastRunId).toBe('continuation');
    expect(hooks.followRun).toHaveBeenCalledExactlyOnceWith('continuation', '12');
    expect(request.mock.calls.map(([, command]) => command)).toEqual([
      { type: 'session.query', sessionId: uuid },
      { type: 'run.query', runId: uuid },
      { type: 'run.resume', runId: uuid },
    ]);
  });

  it('keeps the current session when the switch hook rejects a valid target', async () => {
    const request = vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'read',
      ok: true,
      result: { id: 'target' },
    });
    const state = { ...createState(), sessionId: 'original' };
    const { hooks } = createHooks();
    const rejection = new CliError('NOT_FOUND');
    hooks.checkSessionSwitch = () => {
      throw rejection;
    };

    await expect(handleSlashCommand('/resume target', state, hooks)).rejects.toBe(rejection);
    expect(state.sessionId).toBe('original');
    expect(request.mock.calls.map(([, command]) => command)).toEqual([
      { type: 'session.query', sessionId: 'target' },
    ]);
  });

  it('updates state.lastRunId on resume so a second bare /resume targets Run 2 instead of Run 1', async () => {
    const resumed = new Set<string>();
    const sentRunIds: string[] = [];
    const requestMock = vi.mocked(client.request);
    requestMock.mockImplementation(async (_root, command) => {
      const cmd = command as { type: string; runId: string };
      if (cmd.type === 'run.query')
        return { requestId: 'query', ok: true, result: { runId: cmd.runId, status: 'failed' } };
      expect(cmd.type).toBe('run.resume');
      sentRunIds.push(cmd.runId);
      if (resumed.has(cmd.runId)) {
        return {
          requestId: 'req-err',
          ok: false,
          error: new CliError('CHECKPOINT_ALREADY_RESUMED'),
        };
      }
      resumed.add(cmd.runId);
      const nextRunId = cmd.runId === 'run-1' ? 'run-2' : cmd.runId === 'run-2' ? 'run-3' : 'run-other';
      return {
        requestId: `req-${nextRunId}`,
        ok: true,
        result: { runId: nextRunId, cursor: '10' },
      };
    });

    const state = createState();
    state.lastRunId = 'run-1';
    const { hooks } = createHooks();
    const followed: string[] = [];
    hooks.followRun = vi.fn(async (runId: string) => {
      followed.push(runId);
    });

    // Run 1 failed -> first /resume starts Run 2
    expect(await handleSlashCommand('/resume', state, hooks)).toBe('continue');
    expect(state.lastRunId).toBe('run-2');

    // Run 2 failed -> second bare /resume must resume Run 2 (not Run 1) and start Run 3
    expect(await handleSlashCommand('/resume', state, hooks)).toBe('continue');
    expect(state.lastRunId).toBe('run-3');
    expect(sentRunIds).toEqual(['run-1', 'run-2']);
    expect(followed).toEqual(['run-2', 'run-3']);
  });
});

describe('/session slash command', () => {
  it('switches sessions cleanly without emitting "Switched to session" noise', async () => {
    vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'req-sess',
      ok: true,
      result: {
        id: 'sess-target',
        runCount: 2,
        turnCount: 3,
        latestRun: { id: 'run-9', status: 'completed' },
      },
    });
    const state = createState();
    const { hooks, lines } = createHooks();
    const changed = vi.fn();
    hooks.onSessionChanged = changed;

    expect(await handleSlashCommand('/session sess-target', state, hooks)).toBe('continue');
    expect(state.sessionId).toBe('sess-target');
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-target' }));
    expect(lines.join('\n')).not.toContain('Switched to session');
  });
});

describe('starter user config template', () => {
  it('does not hardcode max_total_tokens = 2000000 so main runs default to unlimited (0)', async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'saturn-cli-config-'));
    try {
      const result = await initUserConfig(true, { SATURN_HOME: tmpHome });
      const content = await readFile(result.configPath, 'utf8');
      expect(content).not.toMatch(/^\s*max_total_tokens\s*=\s*2000000\b/m);
      expect(content).toMatch(/^\s*#\s*max_total_tokens\s*=\s*0\b/m);
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });
});

describe('/effort, /usage, bare /compact, and removed commands', () => {
  it('supports /effort view, validated switching, worker override, cache hint, and palette completion', async () => {
    const state = createState();
    state.host = {
      owned: true,
      status: hostStatusFixture({
        epoch: 1,
        defaultProfile: 'p',
        profiles: [
          {
            name: 'p',
            modelId: 'gpt-5',
            ready: true,
            reasoningModel: true,
            reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          },
        ],
      }),
    };
    const { hooks, lines } = createHooks();

    // View without args
    expect(await handleSlashCommand('/effort', state, hooks)).toBe('continue');
    expect(lines.at(-1)).toContain('low, medium, high, xhigh');

    // Switch valid level (no run history yet -> no cache invalidation warning)
    expect(await handleSlashCommand('/effort high', state, hooks)).toBe('continue');
    expect(state.reasoningEffort).toBe('high');
    expect(lines.at(-1)).toContain('已切换思考强度为 high');
    expect(lines.at(-1)).not.toContain('提示词缓存失效');

    // Switch again when session already has run history -> displays cache invalidation hint
    state.lastRunId = 'run-1';
    expect(await handleSlashCommand('/effort medium', state, hooks)).toBe('continue');
    expect(state.reasoningEffort).toBe('medium');
    expect(lines.at(-1)).toContain('已切换思考强度为 medium');
    expect(lines.at(-1)).toContain('提示词缓存失效');

    // Worker override
    expect(await handleSlashCommand('/effort worker low', state, hooks)).toBe('continue');
    expect(state.workerReasoningEffort).toBe('low');

    // Disable with off
    expect(await handleSlashCommand('/effort off', state, hooks)).toBe('continue');
    expect(state.reasoningEffort).toBe('off');

    // Reject unsupported effort level
    await expect(handleSlashCommand('/effort ultra', state, hooks)).rejects.toThrow('不支持思考强度');
    expect(state.reasoningEffort).toBe('off');

    // Palette completion options
    const hint = SLASH_COMMAND_HINTS.find((item) => item.command === '/effort');
    const options =
      hint?.argOptions?.([], {
        permissionMode: 'default',
        skillRefs: [],
        reasoningEffort: 'medium',
        availableReasoningEfforts: ['low', 'medium', 'high'],
      }) ?? [];
    expect(options.map((opt) => opt.value)).toEqual(
      expect.arrayContaining(['low', 'medium', 'high', 'off', 'worker']),
    );
    expect(options.find((opt) => opt.value === 'medium')?.current).toBe(true);
  });

  it('renders /usage card with context occupancy, token breakdown, tok/s, configured/reference pricing, and unconfigured notice', async () => {
    const requestMock = vi.mocked(client.request);
    const makeUsageResponse = (
      modelId: string,
      pricing?: { inputPerMillion: number; cachedInputPerMillion?: number; outputPerMillion: number },
    ) => ({
      requestId: 'req-usage',
      ok: true as const,
      result: {
        sessionId: 'sess-1',
        model: { providerId: 'p', modelId, profileRef: 'p@2' },
        contextWindow: 275_000,
        ...(pricing ? { pricing } : {}),
        latest: {
          inputTokens: 120_000,
          cachedInputTokens: 108_000,
          outputTokens: 3_000,
          reasoningTokens: 500,
          outputTokensPerSec: 72.4,
        },
        main: {
          inputTokens: 200_000,
          cachedInputTokens: 180_000,
          outputTokens: 10_000,
          reasoningTokens: 2_000,
          requests: 4,
        },
        subagent: {
          inputTokens: 50_000,
          cachedInputTokens: 20_000,
          outputTokens: 4_000,
          reasoningTokens: 500,
          requests: 2,
        },
        total: {
          inputTokens: 250_000,
          cachedInputTokens: 200_000,
          outputTokens: 14_000,
          reasoningTokens: 2_500,
          requests: 6,
        },
        avgOutputTokensPerSec: 64.2,
      },
    });

    const state = createState();
    state.sessionId = 'sess-1';
    const { hooks, lines } = createHooks();

    // Case 1: explicit config [pricing]
    requestMock.mockResolvedValueOnce(
      makeUsageResponse('custom-model-x', {
        inputPerMillion: 2,
        cachedInputPerMillion: 0.5,
        outputPerMillion: 8,
      }),
    );
    expect(await handleSlashCommand('/usage', state, hooks)).toBe('continue');
    const configuredCard = lines.at(-1) ?? '';
    expect(configuredCard).toContain('123k / 275k (44.7%)');
    expect(configuredCard).toContain('80.0%');
    expect(configuredCard).toContain('72.4 tok/s');
    expect(configuredCard).toContain('64.2 tok/s');
    expect(configuredCard).toContain('$');
    expect(configuredCard).toContain('config.toml 单价');

    // Case 2: built-in reference pricing table (gpt-5)
    requestMock.mockResolvedValueOnce(makeUsageResponse('gpt-5'));
    expect(await handleSlashCommand('/usage', state, hooks)).toBe('continue');
    const refCard = lines.at(-1) ?? '';
    expect(refCard).toContain('$');
    expect(refCard).toContain('参考单价');

    // Case 3: unknown model with no configured pricing -> explicit notice, never fabricate price
    requestMock.mockResolvedValueOnce(makeUsageResponse('totally-unknown-internal-model-999'));
    expect(await handleSlashCommand('/usage', state, hooks)).toBe('continue');
    const unpricedCard = lines.at(-1) ?? '';
    expect(unpricedCard).toContain('未配置单价（可在 config.toml 添加 pricing）');
    expect(unpricedCard).not.toContain('$');
  });

  it('removes /status, /inbox, /query from commands, hints, and help, and supports bare /compact', async () => {
    const state = createState();
    state.lastRunId = 'run-1';
    const { hooks, lines } = createHooks();

    for (const removed of ['/status', '/inbox', '/query']) {
      lines.length = 0;
      expect(await handleSlashCommand(removed, state, hooks)).toBe('continue');
      expect(lines.at(-1)).toContain('Unknown command:');
    }
    for (const cmd of ['/status', '/inbox', '/query']) {
      expect(SLASH_COMMAND_HINTS.some((hint) => hint.command === cmd)).toBe(false);
    }
    const help = renderReplHelp();
    expect(help).toContain('/effort');
    expect(help).toContain('/usage');
    expect(help).not.toMatch(/\/status\b/);
    expect(help).not.toMatch(/\/inbox\b/);
    expect(help).not.toMatch(/\/query\b/);

    // Bare /compact dispatches surface.compact without throughTurnId/summary
    const requestMock = vi.mocked(client.request);
    requestMock.mockResolvedValueOnce({
      requestId: 'req-compact',
      ok: true,
      result: { runId: 'run-1', compactionId: 'compaction-1', replacedCount: 6, cursor: '12' },
    });
    expect(await handleSlashCommand('/compact', state, hooks)).toBe('continue');
    expect(lines.at(-1)).toBe('Compaction compaction-1 replaced=6');
    expect(requestMock).toHaveBeenCalledWith(
      state.workdir,
      { type: 'surface.compact', runId: 'run-1' },
      expect.any(String),
      undefined,
      undefined,
    );
  });
});

describe('/compact arguments', () => {
  it('reports retained history when there is no current run or eligible prefix', async () => {
    const state = createState();
    const { hooks, lines } = createHooks();
    await expect(handleSlashCommand('/compact', state, hooks)).resolves.toBe('continue');
    expect(hooks.ensureConnected).not.toHaveBeenCalled();

    state.lastRunId = 'run-recent';
    vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'short-history',
      ok: false,
      error: new CliError('COMPACTION_FAILED', 'short-history', false, {
        kind: 'compaction_failed',
        reason: 'no_safe_prefix',
      }),
    });
    await expect(handleSlashCommand('/compact', state, hooks)).resolves.toBe('continue');
    expect(lines).toEqual(Array(2).fill('暂无可压缩的历史，已保留最近对话。'));
  });

  it.each([
    new CliError('INVALID_COMMAND'),
    new CliError('COMPACTION_FAILED', 'summary-failed', false, {
      kind: 'compaction_failed',
      reason: 'summary_call_failed',
    }),
  ])('keeps compaction command failures actionable (%s)', async (error) => {
    const state = { ...createState(), lastRunId: 'run-recent' };
    const { hooks, lines } = createHooks();
    vi.mocked(client.request).mockResolvedValueOnce({ requestId: 'compact-failure', ok: false, error });
    await expect(handleSlashCommand('/compact', state, hooks)).rejects.toBe(error);
    expect(lines).toEqual([]);
  });

  it.each([
    { text: 'run-target', runId: 'run-target', fields: {} },
    { text: 'turn-1', runId: 'run-recent', fields: { throughTurnId: 'turn-1' } },
    { text: '--through-turn turn-1', runId: 'run-recent', fields: { throughTurnId: 'turn-1' } },
    { text: '--through-turn=turn-1', runId: 'run-recent', fields: { throughTurnId: 'turn-1' } },
    { text: '--summary "Retained notes"', runId: 'run-recent', fields: { summary: 'Retained notes' } },
    {
      text: 'run-target --through-turn turn-1 --summary "Retained notes"',
      runId: 'run-target',
      fields: { throughTurnId: 'turn-1', summary: 'Retained notes' },
    },
    {
      text: 'turn-1 Retained notes',
      runId: 'run-recent',
      fields: { throughTurnId: 'turn-1', summary: 'Retained notes' },
    },
  ])('dispatches /compact $text', async ({ text, runId, fields }) => {
    const state = { ...createState(), lastRunId: 'run-recent' };
    const { hooks } = createHooks();
    const request = vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'compact',
      ok: true,
      result: { runId, compactionId: 'compaction-1', cursor: '4', replacedCount: 2 },
    });

    await expect(handleSlashCommand(`/compact ${text}`, state, hooks)).resolves.toBe('continue');
    expect(request).toHaveBeenCalledExactlyOnceWith(
      state.workdir,
      { type: 'surface.compact', runId, ...fields },
      expect.any(String),
      undefined,
      undefined,
    );
  });

  it.each(['run-target extra --summary notes', '--through-turn=', '--summary "  "', 'turn-1 "  "'])(
    'rejects ambiguous or empty arguments in /compact %s before connecting',
    async (text) => {
      const state = { ...createState(), lastRunId: 'run-recent' };
      const { hooks } = createHooks();
      await expect(handleSlashCommand(`/compact ${text}`, state, hooks)).rejects.toThrow(/Usage:|USAGE/);
      expect(hooks.ensureConnected).not.toHaveBeenCalled();
    },
  );
});

describe('/mode slash command', () => {
  const defaultMode = {
    ref: 'default@1',
    displayName: '通用开发模式',
    description: '通用编程与工程任务模式',
  };
  const securityMode = {
    ref: 'security@1',
    displayName: '通用安全任务模式',
    description: '安全分析与验证模式',
  };

  it('displays active mode, available modes, and palette metadata with displayName and description', async () => {
    const state = createState();
    state.activeMode = defaultMode;
    state.modeRef = defaultMode.ref;
    state.host = {
      owned: true,
      status: hostStatusFixture({
        epoch: 1,
        activeMode: defaultMode,
        availableModes: [defaultMode, securityMode],
      }),
    };
    const { hooks, lines } = createHooks();
    hooks.ensureConnected = vi.fn(async () => state.host!);

    expect(await handleSlashCommand('/mode', state, hooks)).toBe('continue');
    expect(lines.join('\n')).toContain('通用开发模式 (default@1)');
    expect(lines.join('\n')).toContain('security@1 — 通用安全任务模式: 安全分析与验证模式');

    const palette = resolvePaletteState('/mode ', SLASH_COMMAND_HINTS, {
      skillRefs: [],
      activeMode: defaultMode,
      modeRef: defaultMode.ref,
      availableModes: [defaultMode, securityMode],
    });
    expect(palette?.kind).toBe('args');
    if (palette?.kind === 'args') {
      expect(palette.currentLabel).toBe('通用开发模式 (default@1)');
      expect(palette.options).toEqual([
        { value: 'default@1', summary: '通用开发模式 — 通用编程与工程任务模式', current: true },
        { value: 'security@1', summary: '通用安全任务模式 — 安全分析与验证模式', current: false },
      ]);
    }
  });

  it('resolves short names and versioned refs, resolves the workspace default and switches an existing session in place', async () => {
    const state = createState();
    state.activeMode = defaultMode;
    state.modeRef = defaultMode.ref;
    state.host = {
      owned: true,
      status: hostStatusFixture({
        epoch: 1,
        activeMode: defaultMode,
        availableModes: [defaultMode, securityMode],
      }),
    };
    const { hooks, lines } = createHooks();
    const switchMode = vi.fn(async (target: string) =>
      hostStatusFixture({
        epoch: 2,
        activeMode: target === 'security@1' ? securityMode : defaultMode,
        availableModes: [defaultMode, securityMode],
      }),
    );
    hooks.switchMode = switchMode;

    expect(await handleSlashCommand('/mode security', state, hooks)).toBe('continue');
    expect(switchMode).toHaveBeenCalledWith('security@1');
    expect(state.activeMode).toEqual(securityMode);
    expect(state.modeRef).toBe('security@1');
    expect(lines.at(-1)).toContain('已切换至模式: 通用安全任务模式 (security@1)');

    // Switching to already-active mode does not restart Host
    switchMode.mockClear();
    expect(await handleSlashCommand('/mode security@1', state, hooks)).toBe('continue');
    expect(switchMode).not.toHaveBeenCalled();
    expect(lines.at(-1)).toContain('当前已处于模式: 通用安全任务模式 (security@1)');

    state.sessionId = 'sess-keep';
    vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'select-mode',
      ok: true,
      result: { mode: defaultMode },
    });
    expect(await handleSlashCommand('/mode default', state, hooks)).toBe('continue');
    expect(switchMode).not.toHaveBeenCalled();
    expect(state.sessionId).toBe('sess-keep');
    expect(state.sessionModeRef).toBe(defaultMode.ref);
    expect(state.activeMode).toEqual(defaultMode);
  });

  it('blocks /mode switching when a Run is active or paused on Host', async () => {
    const state = createState();
    state.activeMode = defaultMode;
    state.modeRef = defaultMode.ref;
    const { hooks } = createHooks();
    hooks.isRunActive = () => true;
    hooks.switchMode = vi.fn();

    await expect(handleSlashCommand('/mode security', state, hooks)).rejects.toThrow('正在执行的任务');
    expect(hooks.switchMode).not.toHaveBeenCalled();

    hooks.isRunActive = () => false;
    state.lastRunId = 'run-active';
    vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'req-run',
      ok: true,
      result: { status: 'running' },
    });
    await expect(handleSlashCommand('/mode security', state, hooks)).rejects.toThrow('正在执行的任务');
    expect(hooks.switchMode).not.toHaveBeenCalled();
  });
});

describe('/model', () => {
  it('only routes read-only model inspection immediately during a run', () => {
    for (const args of ['--info', 'example/demo --info', '--info example/demo']) {
      expect(isImmediateSlashCommand('/model ' + args, true)).toBe(true);
    }
    for (const args of ['', 'example/demo', '--save', '--info --save', 'example/demo --info --save']) {
      expect(isImmediateSlashCommand('/model ' + args, true)).toBe(false);
    }
  });

  it.each(['zhipu/glm-5.3-flash --info', '--info zhipu-public/glm-5.3-flash'])(
    'inspects %s without switching or saving the active profile',
    async (args) => {
      const { hooks, lines } = createHooks();
      const state = createState();
      state.profile = 'active/demo';
      state.reasoningEffort = 'high';
      state.host = {
        owned: true,
        status: hostStatusFixture({
          profiles: [
            { name: 'active/demo', contextWindow: 128000 },
            { name: 'zhipu/glm-5.3-flash', contextWindow: 512000 },
            { name: 'zhipu-public/glm-5.3-flash', contextWindow: 1000000, ready: false },
          ],
        }),
      };
      hooks.promptChoice = vi.fn();
      hooks.persistDefaults = vi.fn();
      await handleSlashCommand('/model ' + args, state, hooks);
      const name = args.replace('--info', '').trim();
      expect(lines[0]).toContain(name);
      expect(lines[0]).toContain(name.startsWith('zhipu/') ? '512000' : '1000000');
      expect(lines[0]).not.toContain('active/demo');
      expect(state.profile).toBe('active/demo');
      expect(state.reasoningEffort).toBe('high');
      expect(state.userMutatedDefaults).toBeUndefined();
      expect(hooks.promptChoice).not.toHaveBeenCalled();
      expect(hooks.persistDefaults).not.toHaveBeenCalled();
    },
  );

  it('never falls back to the active model or writes defaults for invalid inspection requests', async () => {
    const { hooks, lines } = createHooks();
    const state = createState();
    state.host = {
      owned: true,
      status: hostStatusFixture({ defaultProfile: 'a', profiles: [{ name: 'a' }] }),
    };
    hooks.persistDefaults = vi.fn();
    await expect(handleSlashCommand('/model missing --info', state, hooks)).rejects.toThrow('未知模型配置');
    for (const args of ['a b --info', 'a --info --save', '--info --info']) {
      await expect(handleSlashCommand('/model ' + args, state, hooks)).rejects.toThrow('Usage');
    }
    expect(hooks.persistDefaults).not.toHaveBeenCalled();
    expect(state.profile).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it('shows the active model limits, sources and budget without changing the default', async () => {
    const { hooks, lines } = createHooks();
    const state = createState();
    state.host = {
      owned: true,
      status: hostStatusFixture({
        defaultProfile: 'provider/demo',
        profiles: [
          {
            name: 'provider/demo',
            maxOutputTokens: 131072,
            contextWindow: 512000,
            reasoningModel: true,
            reasoningEfforts: ['low', 'high', 'max'],
            requestedEffort: 'medium',
            reasoningEffort: 'high',
            thinkingBudget: 8192,
            metadataSources: {
              contextWindow: 'builtin',
              maxOutputTokens: 'gateway',
              images: 'default',
              reasoningModel: 'override',
              reasoningEfforts: 'models.dev',
            },
          },
        ],
      }),
    };
    await handleSlashCommand('/model --info', state, hooks);
    for (const detail of [
      '512000 (builtin)',
      '131072 (gateway)',
      'medium → high',
      '8192 tokens',
      'low, high, max (models.dev)',
    ])
      expect(lines.join('\n')).toContain(detail);
    expect(state.profile).toBeUndefined();
  });
  it.each([
    { target: 'reasoning', chosen: 'high', expected: 'high', savedEffort: 'high', prompts: 2 },
    { target: 'reasoning', chosen: 'default', expected: 'low', savedEffort: undefined, prompts: 2 },
    { target: 'plain', chosen: null, expected: null, savedEffort: undefined, prompts: 1 },
  ])(
    'applies $target after $prompts steps with effort $chosen (session-local by default, persisted with --save)',
    async ({ target, chosen, expected, savedEffort, prompts }) => {
      const configPath = path.join(testSaturnHome!, 'config.toml');
      await writeFile(
        configPath,
        'version = 1\ndefault_profile = "initial"\n[run_defaults]\nreasoning_effort = "medium"\n',
      );
      const state: ReplState = {
        ...createState(),
        reasoningEffort: 'medium',
        host: {
          owned: true,
          status: hostStatusFixture({
            defaultProfile: 'initial',
            profiles: [
              { name: 'initial', ready: true },
              {
                name: 'reasoning',
                ready: true,
                protocol: 'anthropic',
                contextWindow: 1_048_576,
                reasoningModel: true,
                reasoningEfforts: ['low', 'medium', 'high'],
                reasoningEffort: 'medium',
                defaultReasoningEffort: 'low',
              },
              { name: 'plain', ready: true, protocol: 'gemini', reasoningModel: false },
              { name: 'chat', ready: true, protocol: 'openai-chat' },
              { name: 'unavailable', ready: false, protocol: 'gemini' },
            ],
          }),
        },
      };
      const { hooks } = createHooks();
      const promptChoice = vi
        .fn<NonNullable<ReplHooks['promptChoice']>>()
        .mockResolvedValueOnce(target)
        .mockImplementationOnce(async () => {
          expect(state.profile).toBeUndefined();
          expect(parse(await readFile(configPath, 'utf8')).default_profile).toBe('initial');
          return chosen;
        });
      await handleSlashCommand('/model', state, { ...hooks, promptChoice });
      expect(promptChoice).toHaveBeenCalledTimes(prompts);
      expect(promptChoice.mock.calls[0]?.[0].options).toEqual([
        expect.objectContaining({ id: 'initial', current: true }),
        expect.objectContaining({ id: 'reasoning', meta: expect.stringContaining('1M') }),
        expect.objectContaining({ id: 'plain' }),
        expect.objectContaining({ id: 'chat' }),
      ]);
      expect(
        promptChoice.mock.calls[0]?.[0].options.every((option) => !option.meta?.includes('暂不可用')),
      ).toBe(true);
      if (prompts === 2) {
        const options = promptChoice.mock.calls[1]?.[0].options;
        expect(options?.map(({ id }) => id)).toEqual(['low', 'medium', 'high', 'off', 'default']);
        expect(options?.[0]).toMatchObject({ id: 'low', current: true });
      }
      expect(state.profile).toBe(target);
      expect(state.reasoningEffort ?? state.profileDefaultReasoningEffort).toBe(expected);
      // Session-local by default: global config remains unchanged
      expect(parse(await readFile(configPath, 'utf8')).default_profile).toBe('initial');

      // Explicit --save persists to ~/.saturn/config.toml
      const savePrompt = vi
        .fn<NonNullable<ReplHooks['promptChoice']>>()
        .mockResolvedValueOnce(target)
        .mockResolvedValueOnce(chosen);
      await handleSlashCommand('/model --save', state, { ...hooks, promptChoice: savePrompt });
      const saved = parse(await readFile(configPath, 'utf8'));
      expect(saved.default_profile).toBe(target);
      expect((saved.run_defaults as Record<string, unknown> | undefined)?.reasoning_effort).toBe(savedEffort);
    },
  );

  it('cancels the model switch cleanly when Esc is pressed on step 2 and rejects unknown profiles', async () => {
    const state: ReplState = {
      ...createState(),
      host: {
        owned: true,
        status: hostStatusFixture({
          defaultProfile: 'initial',
          profiles: [
            { name: 'initial', ready: true },
            {
              name: 'reasoning',
              ready: true,
              reasoningModel: true,
              reasoningEfforts: ['low', 'high'],
            },
          ],
        }),
      },
    };
    const { hooks, lines } = createHooks();
    const promptChoice = vi
      .fn<NonNullable<ReplHooks['promptChoice']>>()
      .mockResolvedValueOnce('reasoning')
      .mockResolvedValueOnce(null);
    await handleSlashCommand('/model', state, { ...hooks, promptChoice });
    expect(state.profile).toBeUndefined();
    expect(lines.at(-1)).toContain('已取消模型切换');

    await expect(handleSlashCommand('/model nonexistent', state, hooks)).rejects.toThrow(/未知模型配置/);
    expect(state.profile).toBeUndefined();
  });

  it('accepts an explicit profile directly and opens the interactive wizard for /provider', async () => {
    const state = createState();
    const { hooks } = createHooks();
    const promptChoice = vi.fn();
    const openProviderWizard = vi.fn().mockResolvedValue({ saved: false });
    await handleSlashCommand('/model direct', state, { ...hooks, promptChoice, openProviderWizard });
    await handleSlashCommand('/provider', state, { ...hooks, promptChoice, openProviderWizard });
    expect(state.profile).toBe('direct');
    expect(promptChoice).not.toHaveBeenCalled();
    expect(openProviderWizard).toHaveBeenCalledTimes(1);
    expect(SLASH_COMMAND_HINTS.some(({ command }) => command === '/provider')).toBe(true);
  });
});

describe('global config sync, /skill, and /mcp slash commands', () => {
  it('syncs /permission, /effort, /effort worker, /profile, and /mode atomically to ~/.saturn/config.toml and warns on workspace override', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'saturn-sync-test-'));
    try {
      const workspaceDir = path.join(tmpRoot, 'ws');
      const { mkdir, writeFile } = await import('node:fs/promises');
      await mkdir(path.join(workspaceDir, '.saturn'), { recursive: true });
      const userCfgPath = path.join(testSaturnHome!, 'config.toml');

      const defaultMode = { ref: 'default@1', displayName: '默认', description: 'd' };
      const securityMode = { ref: 'security@1', displayName: '安全', description: 's' };
      const state: ReplState = {
        workdir: workspaceDir,
        activeMode: defaultMode,
        modeRef: 'default@1',
        skillRefs: [],
        permissionMode: 'default',
        runCursors: new Map(),
        host: {
          owned: true,
          status: hostStatusFixture({
            epoch: 1,
            defaultProfile: 'p1',
            activeMode: defaultMode,
            availableModes: [defaultMode, securityMode],
            profiles: [
              {
                name: 'p1',
                modelId: 'gpt-5',
                ready: true,
                reasoningModel: true,
                reasoningEfforts: ['low', 'medium', 'high'],
              },
              { name: 'p2', modelId: 'gpt-5-mini', ready: true },
            ],
          }),
        },
      };
      const { hooks, lines } = createHooks();
      hooks.switchMode = vi.fn(async () =>
        hostStatusFixture({
          epoch: 2,
          activeMode: securityMode,
          availableModes: [defaultMode, securityMode],
        }),
      );

      // Default changes stay session-local without writing ~/.saturn/config.toml
      await handleSlashCommand('/permission strict', state, hooks);
      await handleSlashCommand('/effort high', state, hooks);
      await handleSlashCommand('/effort worker low', state, hooks);
      await handleSlashCommand('/model p2', state, hooks);
      await handleSlashCommand('/mode security', state, hooks);
      expect(lines.at(-1)).toContain('仅当前会话生效');
      await expect(readFile(userCfgPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

      // Explicit --save atomically syncs to ~/.saturn/config.toml
      await handleSlashCommand('/permission strict --save', state, hooks);
      await handleSlashCommand('/effort high --save', state, hooks);
      await handleSlashCommand('/effort worker low --save', state, hooks);
      await handleSlashCommand('/model p2 --save', state, hooks);
      await handleSlashCommand('/mode security --save', state, hooks);

      const { parse } = await import('smol-toml');
      const saved = parse(await readFile(userCfgPath, 'utf8')) as {
        default_profile?: string;
        run_defaults?: Record<string, unknown>;
      };
      expect(saved.default_profile).toBe('p2');
      expect(saved.run_defaults).toMatchObject({
        permission_mode: 'strict',
        reasoning_effort: 'high',
        worker_reasoning_effort: 'low',
        mode_ref: 'security@1',
      });

      // Resetting with default/clear + --save removes override keys cleanly
      await handleSlashCommand('/effort default --save', state, hooks);
      await handleSlashCommand('/effort worker default --save', state, hooks);
      await handleSlashCommand('/model default --save', state, hooks);
      const afterReset = parse(await readFile(userCfgPath, 'utf8')) as {
        default_profile?: string;
        run_defaults?: Record<string, unknown>;
      };
      expect(afterReset.default_profile).toBeUndefined();
      expect(afterReset.run_defaults?.reasoning_effort).toBeUndefined();
      expect(afterReset.run_defaults?.worker_reasoning_effort).toBeUndefined();

      // Workspace .saturn/config.toml triggers concise override notice without mutating workspace file
      const wsTomlPath = path.join(workspaceDir, '.saturn', 'config.toml');
      await writeFile(wsTomlPath, 'version = 1\n', 'utf8');
      await handleSlashCommand('/permission full --save', state, hooks);
      expect(lines.at(-1)).toContain('当前工作区存在 .saturn/config.toml');
      expect(await readFile(wsTomlPath, 'utf8')).toBe('version = 1\n');
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('lists, inspects, and toggles auto-discovered skills via /skill', async () => {
    const state = createState();
    state.host = {
      owned: true,
      status: hostStatusFixture({
        epoch: 1,
        discoveredSkills: [
          {
            name: 'repo-guide',
            description: 'Repository coding guide',
            scope: 'project',
            source: 'project:.saturn/skills',
            resources: ['references/style.md'],
          },
        ],
      }),
    };
    const { hooks, lines } = createHooks();

    await handleSlashCommand('/skill list', state, hooks);
    expect(lines.at(-1)).toContain('[project] repo-guide');

    await handleSlashCommand('/skill show repo-guide', state, hooks);
    expect(lines.at(-1)).toContain('references/style.md');

    await handleSlashCommand('/skill disable repo-guide', state, hooks);
    expect(state.disabledSkills).toEqual(['repo-guide']);

    await handleSlashCommand('/skill toggle repo-guide', state, hooks);
    expect(state.disabledSkills).toEqual([]);

    // Backward compatibility with legacy name@version
    await handleSlashCommand('/skill add legacy@1', state, hooks);
    expect(state.skillRefs).toEqual(['legacy@1']);
  });

  it('inspects MCP servers and manages project .mcp.json trust via /mcp', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'saturn-mcp-slash-'));
    try {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(
        path.join(tmpRoot, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            demo: { type: 'streamable-http', url: 'https://example.com/mcp' },
          },
        }),
        'utf8',
      );
      const state = createState();
      state.workdir = tmpRoot;
      state.host = {
        owned: true,
        status: hostStatusFixture({
          epoch: 1,
          mcpServers: [
            {
              id: 'demo',
              scope: 'project',
              transport: 'http',
              discovery: 'pending_trust',
              toolCount: 0,
              error: 'Project .mcp.json server disabled until workspace is trusted (/mcp trust)',
            },
          ],
        }),
      };
      const { hooks, lines } = createHooks();
      hooks.restartHost = vi.fn(async () =>
        hostStatusFixture({
          epoch: 2,
          mcpServers: [
            {
              id: 'demo',
              scope: 'project' as const,
              transport: 'http' as const,
              discovery: 'ready' as const,
              toolCount: 3,
            },
          ],
        }),
      );

      await handleSlashCommand('/mcp', state, hooks);
      expect(lines.at(-1)).toContain('demo');
      expect(lines.at(-1)).toContain('pending_trust');
      expect(lines.at(-1)).toContain('/mcp trust');

      await handleSlashCommand('/mcp show demo', state, hooks);
      expect(lines.at(-1)).toContain('https://example.com/mcp');

      await handleSlashCommand('/mcp trust', state, hooks);
      expect(hooks.restartHost).toHaveBeenCalledOnce();
      expect(lines.at(-1)).toContain('ready · 3 tools');

      await handleSlashCommand('/mcp untrust', state, hooks);
      expect(hooks.restartHost).toHaveBeenCalledTimes(2);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('/export and interactive /resume slash commands', () => {
  it('pages through cold session snapshots before the Host accepts commands', async () => {
    const state = createState();
    const { hooks } = createHooks();
    const page = Array.from({ length: 10 }, (_, i) => ({
      id: 'saved-' + i,
      workspaceId: 'workspace',
      title: 'test',
      status: 'open',
      runCount: 0,
      createdAt: '2026-11-01T00:00:00Z',
      updatedAt: '2026-11-01T00:00:00Z',
    }));
    hooks.prepareResume = vi.fn(async (preview, _signal, offset) =>
      preview ? (offset ? [] : page) : undefined,
    );
    const signal = new AbortController().signal;
    hooks.browseResumeSessions = async (load) => {
      expect(await load(signal)).toMatchObject({ kind: 'page', canLoadMore: true });
      expect(await load(signal)).toMatchObject({ kind: 'page', canLoadMore: false, sessions: page });
      return null;
    };
    await handleSlashCommand('/resume', state, hooks);
    expect(hooks.prepareResume).toHaveBeenNthCalledWith(2, true, signal, 10);
    expect(hooks.ensureConnected).not.toHaveBeenCalled();
  });

  it('opens a cold preview without IPC and revalidates the selection with the Host', async () => {
    const state = createState();
    const { hooks } = createHooks();
    const item = {
      id: 'saved',
      workspaceId: 'workspace',
      title: 'Saved',
      status: 'open',
      runCount: 0,
      createdAt: '2026-11-26T00:00:00Z',
      updatedAt: '2026-11-26T00:00:00Z',
    };
    hooks.previewSession = vi.fn();
    hooks.prepareResume = vi.fn(async (previewList) => (previewList ? [item] : undefined));
    hooks.pickSession = vi.fn(async (sessions) => {
      expect(sessions).toEqual([item]);
      expect(client.request).not.toHaveBeenCalled();
      expect(hooks.ensureConnected).not.toHaveBeenCalled();
      return item.id;
    });
    vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'read',
      ok: true,
      result: { id: 'saved', runCount: 0 },
    });
    await handleSlashCommand('/resume', state, hooks);
    expect(hooks.previewSession).toHaveBeenCalledWith('saved');
    expect(vi.mocked(hooks.previewSession).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(hooks.prepareResume).mock.invocationCallOrder[1]!,
    );
    expect(hooks.prepareResume).toHaveBeenNthCalledWith(2, false);
    expect(vi.mocked(client.request).mock.calls.map(([, command]) => command)).toEqual([
      { type: 'session.query', sessionId: 'saved' },
    ]);
    expect(state.sessionId).toBe('saved');
  });

  it('leaves the session picker unopened when the IPC list request fails', async () => {
    vi.mocked(client.request).mockRejectedValueOnce(new CliError('INVALID_REPLY'));
    const state = { ...createState(), workspaceId: 'ws-1' };
    const { hooks, lines } = createHooks();
    hooks.pickSession = vi.fn(async () => null);

    await expect(handleSlashCommand('/resume', state, hooks)).rejects.toMatchObject({
      code: 'INVALID_REPLY',
    });
    expect(hooks.pickSession).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('exports the active session to default or custom JSONL path via /export', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'saturn-cmd-export-'));
    try {
      const requestMock = vi.mocked(client.request);
      requestMock.mockResolvedValueOnce({
        requestId: 'req-exp',
        ok: true,
        result: {
          sessionId: 'sess-12345678',
          records: [
            {
              position: '1',
              ts: '2026-11-26T10:00:00.000Z',
              sessionId: 'sess-12345678',
              runId: 'run-1',
              agentId: 'main',
              agentRole: 'main',
              kind: 'message.user.added',
              payload: { text: 'hello' },
            },
          ],
        },
      });
      const state = createState();
      state.workdir = tmpRoot;
      state.sessionId = 'sess-12345678';
      const { hooks, lines } = createHooks();

      expect(await handleSlashCommand('/export custom/session.jsonl', state, hooks)).toBe('continue');
      expect(lines.at(-1)).toContain('1 条记录');
      const content = await readFile(path.join(tmpRoot, 'custom', 'session.jsonl'), 'utf8');
      expect(content).toContain('"kind":"message.user.added"');
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports interactive /resume session picker and direct /resume <sessionId> restore', async () => {
    const requestMock = vi.mocked(client.request);
    requestMock.mockImplementation(async (_root, command) => {
      const cmd = command as { type: string; sessionId?: string };
      if (cmd.type === 'workspace.query') {
        return { requestId: 'r1', ok: true, result: [{ id: 'ws-1' }] };
      }
      if (cmd.type === 'session.list') {
        return {
          requestId: 'r2',
          ok: true,
          result: [
            {
              id: 'sess-picked',
              workspaceId: 'ws-1',
              title: 'Picked',
              status: 'open',
              createdAt: '2026-11-26T09:00:00.000Z',
              updatedAt: '2026-11-26T10:00:00.000Z',
              modeRef: 'default@1',
              firstUserMessage: 'Fix auth',
              runCount: 1,
              latestRunStatus: 'completed',
            },
          ] satisfies readonly SessionListItem[],
        };
      }
      if (cmd.type === 'session.query') {
        return {
          requestId: 'r3',
          ok: true,
          result: {
            id: cmd.sessionId ?? 'sess-picked',
            runCount: 1,
            turnCount: 2,
            latestRun: { id: 'run-p', status: 'completed' },
          },
        };
      }
      return { requestId: 'r0', ok: true, result: {} };
    });

    const state = createState();
    const { hooks, lines } = createHooks();
    const changed = vi.fn();
    hooks.onSessionChanged = changed;
    hooks.pickSession = vi.fn(async (sessions) => sessions[0]!.id);

    expect(await handleSlashCommand('/resume', state, hooks)).toBe('continue');
    expect(requestMock).toHaveBeenCalledWith(
      state.workdir,
      { type: 'session.list', workspaceId: 'ws-1', limit: 10 },
      expect.any(String),
      undefined,
      undefined,
    );
    expect(hooks.pickSession).toHaveBeenCalledOnce();
    expect(state.sessionId).toBe('sess-picked');
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-picked' }));
    expect(lines.join('\n')).not.toContain('Switched to session');

    expect(await handleSlashCommand('/resume sess-direct', state, hooks)).toBe('continue');
    expect(state.sessionId).toBe('sess-direct');
  });
});

it.each([true, false])('starts an empty new session with a TUI hook (%s)', async (tui) => {
  const state = { ...createState(), workspaceId: 'workspace', sessionId: 'previous' };
  const { hooks, lines } = createHooks();
  hooks.onSessionChanged = vi.fn();
  if (tui) hooks.onNewSession = vi.fn(() => expect(state.sessionId).toBe('created'));
  vi.mocked(client.request).mockResolvedValueOnce({
    requestId: 'req-new',
    ok: true,
    result: { sessionId: 'created' },
  });

  expect(await handleSlashCommand('/new', state, hooks)).toBe('continue');
  expect(hooks.onSessionChanged).toHaveBeenCalledWith(expect.objectContaining({ id: 'created' }));
  if (tui) expect(hooks.onNewSession).toHaveBeenCalledOnce();
  expect(lines).toEqual(tui ? [] : ['Session created']);
});

describe('/board slash command', () => {
  it.each([
    [
      'http://127.0.0.1:41234/?filter=all#runs',
      'http://127.0.0.1:41234/?filter=all&session=main-session#runs',
    ],
    ['http://127.0.0.1:41234/?sessionId=plugin', 'http://127.0.0.1:41234/?sessionId=plugin'],
  ])('formats %s for the parent session', async (boardUrl, expected) => {
    const state = createState();
    state.sessionId = 'worker-session';
    state.member = { id: 'worker', agentSessionId: 'worker-session', parentSessionId: 'main-session' };
    state.host = { owned: true, status: hostStatusFixture({ boardUrl }) };
    const { hooks, lines } = createHooks();
    hooks.ensureConnected = vi.fn(async () => state.host!);

    await handleSlashCommand('/board', state, hooks);
    expect(lines).toEqual([`Board: ${expected}`]);
  });

  it.each([true, false])('only announces the switched Mode Board in the piped REPL (TUI %s)', async (tui) => {
    const first = { ref: 'default@1', displayName: 'Default', description: '' };
    const second = { ref: 'review@1', displayName: 'Review', description: '' };
    const state = createState();
    state.activeMode = first;
    state.host = {
      owned: true,
      status: hostStatusFixture({ activeMode: first, availableModes: [first, second] }),
    };
    const { hooks, lines } = createHooks();
    hooks.boardInStatus = tui;
    hooks.switchMode = vi.fn(async () =>
      hostStatusFixture({ activeMode: second, boardUrl: 'http://localhost:4000' }),
    );

    await handleSlashCommand('/mode review', state, hooks);
    expect(lines[0]).toContain('Review');
    expect(lines.slice(1)).toEqual(tui ? [] : ['Board: http://localhost:4000']);
  });

  it('prints the active boardUrl from host status or refreshes host.status when absent', async () => {
    const state = createState();
    state.host = {
      owned: true,
      status: hostStatusFixture({
        epoch: 1,
        activeMode: { ref: 'review@1', displayName: 'Review', description: '' },
        boardUrl: 'http://127.0.0.1:41234',
      }),
    };
    const { hooks, lines } = createHooks();
    hooks.ensureConnected = vi.fn(async () => state.host!);
    hooks.refreshHostStatus = createReplHostConnection(state, {}).refreshSnapshot;

    expect(await handleSlashCommand('/board', state, hooks)).toBe('continue');
    expect(lines.at(-1)).toBe('Board: http://127.0.0.1:41234');

    // Refresh via host.status when cached status lacks boardUrl
    state.host = {
      owned: true,
      status: hostStatusFixture({
        epoch: 1,
        activeMode: { ref: 'review@1', displayName: 'Review', description: '' },
      }),
    };
    vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'req-board',
      ok: true,
      result: hostStatusFixture({
        epoch: 2,
        activeMode: { ref: 'review@1', displayName: 'Review', description: '' },
        boardUrl: 'http://127.0.0.1:49999',
      }),
    });
    expect(await handleSlashCommand('/board', state, hooks)).toBe('continue');
    expect(lines.at(-1)).toBe('Board: http://127.0.0.1:49999');
  });

  it('explains inactive mode or missing boardUrl and registers /board in hints and help', async () => {
    const state = createState();
    state.host = {
      owned: true,
      status: hostStatusFixture({
        epoch: 1,
        activeMode: { ref: 'default@1', displayName: '通用开发模式', description: '' },
      }),
    };
    const { hooks, lines } = createHooks();
    hooks.ensureConnected = vi.fn(async () => state.host!);
    hooks.refreshHostStatus = createReplHostConnection(state, {}).refreshSnapshot;
    vi.mocked(client.request).mockResolvedValue({
      requestId: 'req-status',
      ok: true,
      result: hostStatusFixture({
        epoch: 1,
        activeMode: { ref: 'default@1', displayName: '通用开发模式', description: '' },
      }),
    });

    expect(await handleSlashCommand('/board', state, hooks)).toBe('continue');
    expect(lines.at(-1)).toContain('default@1');

    state.host = {
      owned: true,
      status: hostStatusFixture({
        epoch: 1,
        activeMode: { ref: 'review@1', displayName: 'Review', description: '' },
      }),
    };
    vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'req-status-review',
      ok: true,
      result: hostStatusFixture({
        epoch: 1,
        activeMode: { ref: 'review@1', displayName: 'Review', description: '' },
      }),
    });
    expect(await handleSlashCommand('/board', state, hooks)).toBe('continue');
    expect(lines.at(-1)).toContain('没有可用的插件看板 WebUI 地址');

    expect(SLASH_COMMAND_HINTS.some((item) => item.command === '/board')).toBe(false);
    expect(SLASH_COMMAND_HINTS.some((item) => item.command === '/profile')).toBe(false);
    expect(SLASH_COMMAND_HINTS.some((item) => item.command === '/pwd')).toBe(false);
  });

  it('routes read-only /usage through showInfoOverlay immediately without polluting the timeline', async () => {
    const state: ReplState = {
      ...createState(),
      sessionId: 'sess-live',
      host: { owned: true, status: hostStatusFixture({ modelId: 'gpt-5', contextWindow: 128_000 }) },
    };
    const { hooks, lines } = createHooks();
    const overlays: { title: string; text: string }[] = [];
    hooks.showInfoOverlay = (title, load) => {
      void load().then((text) => overlays.push({ title, text }));
    };
    vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'req-usage-1',
      ok: true,
      result: {
        modelId: 'gpt-5',
        contextWindow: 128_000,
        main: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 200, reasoningTokens: 0 },
        subagent: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
        total: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 200, reasoningTokens: 0 },
      },
    });
    expect(await handleSlashCommand('/usage', state, hooks)).toBe('continue');
    await vi.waitFor(() => expect(overlays).toHaveLength(1));
    expect(overlays[0]?.title).toBe('用量统计');
    expect(overlays[0]?.text).toContain('gpt-5');
    expect(lines).toEqual([]);
  });
});

describe('#123 slash command ergonomics', () => {
  it('marks /cancel as immediate while following a run and targets the followed run', async () => {
    expect(isImmediateSlashCommand('/cancel', true)).toBe(true);
    expect(isImmediateSlashCommand('/cancel stop now', true)).toBe(true);
    expect(isImmediateSlashCommand('/cancel', false)).toBe(false);

    const state = { ...createState(), lastRunId: 'run-old' };
    const { hooks } = createHooks();
    hooks.getFollowedRunId = () => 'run-live';
    const request = vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'req-cancel',
      ok: true,
      result: { runId: 'run-live', status: 'cancelling' },
    });
    expect(await handleSlashCommand('/cancel stop now', state, hooks)).toBe('continue');
    expect(request).toHaveBeenCalledWith(
      state.workdir,
      { type: 'run.cancel', runId: 'run-live', reason: 'stop now' },
      expect.any(String),
      undefined,
      undefined,
    );
  });

  it('treats natural-language /compact arguments as summary instead of throughTurnId', async () => {
    const state = { ...createState(), lastRunId: 'run-recent' };
    const { hooks } = createHooks();
    const request = vi.mocked(client.request).mockResolvedValueOnce({
      requestId: 'req-compact-nl',
      ok: true,
      result: { runId: 'run-recent', compactionId: 'c-1', cursor: '5', replacedCount: 3 },
    });
    expect(await handleSlashCommand('/compact 保留接口定义与报错堆栈', state, hooks)).toBe('continue');
    expect(request).toHaveBeenCalledWith(
      state.workdir,
      { type: 'surface.compact', runId: 'run-recent', summary: '保留接口定义与报错堆栈' },
      expect.any(String),
      undefined,
      undefined,
    );
  });

  it('does not treat /team run-tests as a runId query and surfaces descriptive --file errors', async () => {
    const state = { ...createState(), lastRunId: 'run-1' };
    const { hooks } = createHooks();
    const submitAndFollow = vi.fn(async () => {});
    await handleSlashCommand('/team run-tests', state, { ...hooks, submitAndFollow });
    expect(submitAndFollow).toHaveBeenCalledWith({
      text: 'run-tests',
      teamHint: { force: true },
    });

    await expect(
      handleSlashCommand('/team --file nonexistent-team.json audit', state, { ...hooks, submitAndFollow }),
    ).rejects.toThrow(/无法读取团队配置文件/);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'saturn-team-file-'));
    try {
      const badJson = path.join(tmpDir, 'bad.json');
      await writeFile(badJson, '{not-json', 'utf8');
      await expect(
        handleSlashCommand('/team --file bad.json audit', { ...state, workdir: tmpDir }, hooks),
      ).rejects.toThrow(/不是合法 JSON/);

      const badSchema = path.join(tmpDir, 'schema.json');
      await writeFile(badSchema, JSON.stringify({ members: 'invalid' }), 'utf8');
      await expect(
        handleSlashCommand('/team --file schema.json audit', { ...state, workdir: tmpDir }, hooks),
      ).rejects.toThrow(/格式校验失败/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('provides descriptive usage for malformed /respond and demotes /respond from index 0 in hints', async () => {
    expect(SLASH_COMMAND_HINTS[0]?.command).not.toBe('/respond');
    expect(SLASH_COMMAND_HINTS.some((hint) => hint.command === '/sandbox')).toBe(true);
    expect(SLASH_COMMAND_HINTS.some((hint) => hint.command === '/attach')).toBe(true);
    const state = { ...createState(), lastRunId: 'run-1' };
    const { hooks } = createHooks();
    await expect(handleSlashCommand('/respond', state, hooks)).rejects.toThrow(/\/respond <requestId>/);
  });
});
