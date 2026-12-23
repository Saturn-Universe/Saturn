import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { HostStatusSnapshot, LiveAgentTelemetry } from '@saturn-universe/protocol';
import { hostStatusFixture } from '../test-fixtures/host-status.js';
import { CliError } from './cli-diagnostics.js';
import type { ManagedHost } from './host-launcher.js';
import { createReplHostConnection } from './repl-host.js';
import type { OrbitalTelemetryPatch, OrbitalTuiOptions, OrbitalViewModel } from './tui.js';
import { renderOrbitalFrame } from './tui.js';
import type { ProviderWizardDeps } from './tui-provider-wizard.js';
import type { LoadResumeSessions, ResumeSessionSelection } from './slash-commands.js';
import { renderConversationEvent, renderRunDetails, renderUsageCard } from './renderer.js';
import type { RenderProgressEvent } from './renderer.js';
import type { CliOutput } from './results.js';

async function withTempSaturnHome(prefix: string, fn: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(path.join(os.tmpdir(), prefix));
  vi.stubEnv('SATURN_HOME', home);
  try {
    await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

it('renders invalid team parent errors as configuration errors and keeps the original detail', () => {
  const entry = renderConversationEvent({
    type: 'tool.call.settled',
    position: '1',
    toolName: 'spawn_team',
    toolStatus: 'error',
    error: {
      code: 'INVALID_TEAM_CONFIG',
      diagnosticId: 'diagnostic',
      message: 'unknown parent owner for team member reviewer',
    },
  });
  expect(entry?.text).toBe('✕ spawn_team · 团队配置无效 · 成员 reviewer 引用了未定义的父级 owner');
  expect(entry?.tone).toBe('error');
  expect(entry?.text).not.toContain('diagnostic');
  expect(entry?.detail).toContain('INVALID_TEAM_CONFIG unknown parent owner for team member reviewer');
});

it('replaces a tool call with its Skill block and retains the arguments and full result in details', async () => {
  submissions = ['task', null];
  const body = 'manifest line\n'.repeat(1200) + 'MANIFEST_END';
  const args = '{"kind":"json","value":{"action":"load","skill":"docs"}}';
  mocks.attach.mockImplementationOnce(async (_root, _options, output) => {
    for (const event of [
      { position: '20', type: 'tool.call.requested', toolArguments: args },
      { position: '21', type: 'tool.call.started' },
      {
        position: '22',
        type: 'tool.call.settled',
        toolStatus: 'success',
        toolOutput: body,
        toolBlock: { kind: 'skill', action: 'load', skill: 'docs' },
      },
    ] as const)
      progress(output, { ...event, toolName: 'skill', toolCallId: 'skill-call' });
    return { cursor: '22', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
  const [entry] = setEntry.mock.calls.filter(([, key]) => key === 'tool:run-1:skill-call').at(-1)!;
  expect(entry).toMatchObject({ kind: 'skill', text: '◈ SKILL · 已加载 docs' });
  expect(entry.detail).toContain(args);
  expect(entry.detail).toContain(body);
});

it.each([
  ['security_record_fact', { kind: 'fact' }, '◆ LEDGER · 事实已写入'],
  ['security_record_hypothesis', { kind: 'hypothesis' }, '◇ LEDGER · 假设已写入'],
] as const)('renders %s without optional metadata', (toolName, toolBlock, text) => {
  expect(
    renderConversationEvent({
      position: '1',
      type: 'tool.call.settled',
      toolStatus: 'success',
      toolName,
      toolBlock,
      toolOutput: 'Recorded result',
    }),
  ).toMatchObject({ block: 'ledger', text, detail: expect.stringContaining('Recorded result') });
});

const mocks = vi.hoisted(() => ({
  attach: vi.fn(),
  ensureHost: vi.fn(),
  restartHost: vi.fn(),
  restartProviderHost: vi.fn(),
  stopHost: vi.fn(),
  send: vi.fn(),
  slash: vi.fn(),
  createTui: vi.fn(),
  prepareSelfUpdate: vi.fn(),
  installSelfUpdate: vi.fn(),
}));
vi.mock('./self-update.js', async (original) => ({
  ...(await original<typeof import('./self-update.js')>()),
  prepareSelfUpdate: mocks.prepareSelfUpdate,
  installSelfUpdate: mocks.installSelfUpdate,
}));
vi.mock('./attach.js', () => ({ attach: mocks.attach }));
vi.mock('./host-command.js', async (original) => ({
  ...(await original<typeof import('./host-command.js')>()),
  sendHostCommand: mocks.send,
}));
vi.mock('./host-launcher.js', async (original) => ({
  ...(await original<typeof import('./host-launcher.js')>()),
  ensureHost: mocks.ensureHost,
  restartHost: mocks.restartHost,
  restartProviderHost: mocks.restartProviderHost,
  stopHost: mocks.stopHost,
}));
vi.mock('./slash-commands.js', async (original) => ({
  ...(await original<typeof import('./slash-commands.js')>()),
  handleSlashCommand: mocks.slash,
  ensureWorkspaceId: vi.fn(async (state?: { workspaceId?: string }) => {
    if (state) state.workspaceId ??= 'ws';
    return 'ws';
  }),
  ensureSessionId: vi.fn(async (state?: { sessionId?: string }) => {
    if (state) state.sessionId ??= 'session';
    return state?.sessionId ?? 'session';
  }),
}));
vi.mock('./tui.js', async (original) => ({
  ...(await original<typeof import('./tui.js')>()),
  createOrbitalTui: mocks.createTui,
}));
import { formatResumeCommand, showTeamEvent, startRepl } from './repl.js';

let model: OrbitalViewModel;
let submissions: (string | null)[];
let snapshots: OrbitalViewModel[];
let selectSatelliteHandler: ((memberId: string) => void | Promise<void>) | undefined;
let detachHandler: (() => void) | undefined;
let exitHandler: (() => void) | undefined;
let interruptHandler: (() => void) | undefined;
let navigateCold: (line: string) => boolean;
let steerHandler: Parameters<import('./tui.js').OrbitalTui['onSteer']>[0] | undefined;
let immediateHandler: ((line: string) => void) | undefined;
let olderHistoryHandler: (() => void) | undefined;
const approval = vi.fn();
const promptChoice = vi.fn();
const promptSecret = vi.fn();
const promptResumeSession = vi.fn<(load: LoadResumeSessions) => Promise<ResumeSessionSelection>>();
const enterTui = vi.fn();
const leaveTui = vi.fn();
const appendEntry = vi.fn();
const restoreInput = vi.fn(() => true);
const setEntry = vi.fn();
const setBackgroundEntry = vi.fn();
const prependHistory = vi.fn();
const showHistoryPreview = vi.fn();
const rekeyEntry = vi.fn();
let stdinTty: PropertyDescriptor | undefined;
let stdoutTty: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.attach.mockReset();
  promptResumeSession.mockReset().mockImplementation(async (load) => {
    const page = await load(new AbortController().signal);
    if (page.kind === 'resume-run') return { kind: 'resume-run' };
    if (page.kind !== 'page') return null;
    return page.sessions[0] ? { kind: 'selected', id: page.sessions[0].id } : { kind: 'empty' };
  });
  stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  snapshots = [];
  submissions = ['task', null];
  mocks.ensureHost.mockResolvedValue({ owned: false, status: hostStatusFixture({ workspaceTools: true }) });
  mocks.send.mockImplementation(async (_root, command) =>
    command.type === 'run.submit'
      ? { runId: 'run-1' }
      : command.type === 'session.query'
        ? { id: command.sessionId, runCount: 1, turnCount: 1 }
        : command.type === 'session.history'
          ? { through: '0', messages: [] }
          : { workspaceTools: true },
  );
  mocks.createTui.mockImplementation((options: OrbitalTuiOptions) => {
    model = { ...options.initialModel, entries: [], scrollOffset: 0, buffer: '', cursor: 0, color: false };
    selectSatelliteHandler = undefined;
    detachHandler = undefined;
    exitHandler = undefined;
    interruptHandler = undefined;
    steerHandler = undefined;
    immediateHandler = undefined;
    olderHistoryHandler = undefined;
    return {
      enter: enterTui,
      leave: leaveTui,
      restartWelcomeAnimation() {},
      renderNow() {},
      appendEntry,
      restoreInput,
      setEntry,
      rekeyEntry,
      removeEntry() {},
      selectTimeline() {},
      timelineFor(key: string) {
        return {
          setEntry: (...args: unknown[]) => setBackgroundEntry(key, ...args),
          rekeyEntry() {},
          removeEntry() {},
        };
      },
      resetTimelines() {},
      clearEntries() {},
      showHistoryPreview,
      onDetach(handler: () => void) {
        detachHandler = handler;
      },
      onExit(handler: () => void) {
        exitHandler = handler;
      },
      onImmediateSubmission(handler: (line: string) => void) {
        immediateHandler = handler;
      },
      onSteer(handler: typeof steerHandler) {
        steerHandler = handler;
      },
      showSideQuestion() {},
      showInfoOverlay: vi.fn((_title: string, load: (signal: AbortSignal) => Promise<string>) => {
        void load(new AbortController().signal).then((text) => appendEntry('system', text));
      }),
      openProviderWizard: vi.fn(async () => ({ saved: false })),
      closeSideQuestion() {},
      onNavigation(handler: (line: string) => boolean) {
        navigateCold = handler;
      },
      onInterrupt(handler: () => void) {
        interruptHandler = handler;
      },
      promptResumeSession,
      promptChoice,
      promptSecret,
      onOlderHistory(handler: () => void) {
        olderHistoryHandler = handler;
      },
      onSelectSatellite(handler: (memberId: string) => void | Promise<void>) {
        selectSatelliteHandler = handler;
      },
      prependHistory,
      updateTelemetry(patch: OrbitalTelemetryPatch) {
        model = { ...model, ...patch };
        snapshots.push(model);
      },
      async waitForSubmission() {
        return submissions.shift() ?? null;
      },
      promptApproval: approval,
    };
  });
});
afterEach(() => {
  if (stdinTty) Object.defineProperty(process.stdin, 'isTTY', stdinTty);
  else Reflect.deleteProperty(process.stdin, 'isTTY');
  if (stdoutTty) Object.defineProperty(process.stdout, 'isTTY', stdoutTty);
  else Reflect.deleteProperty(process.stdout, 'isTTY');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('shows only the requested archived conversation before Host readiness and replaces it on startup', async () => {
  const boot = deferred<ManagedHost>();
  mocks.ensureHost.mockReturnValueOnce(boot.promise);
  submissions = ['  pending task  ', null];
  const repl = startRepl({ workdir: process.cwd(), sessionId: 'saved' });
  try {
    await vi.waitFor(() => expect(model.startupDraft).toBe('  pending task  '));
    const preview = mocks.ensureHost.mock.calls[0]![1].onStartupPreview;
    preview([
      { sessionId: 'other', messages: [{ role: 'user', text: 'not selected' }] },
      { sessionId: 'saved', messages: [{ role: 'assistant', text: 'saved reply' }] },
    ]);
    expect(showHistoryPreview).toHaveBeenCalledWith([
      expect.objectContaining({ kind: 'system' }),
      { kind: 'assistant', text: 'saved reply' },
    ]);
    expect(mocks.send).not.toHaveBeenCalled();
    boot.resolve({ owned: false, status: hostStatusFixture({}) });
    await repl;
    expect(showHistoryPreview).toHaveBeenLastCalledWith([]);
    expect(model.startupDraft).toBeUndefined();
    expect(mocks.send.mock.calls.filter(([, command]) => command.type === 'run.submit')).toHaveLength(1);
  } finally {
    boot.resolve({ owned: false, status: hostStatusFixture({}) });
    await repl;
  }
});

it('browses a read-only excerpt while a draft waits without switching or sending to another session', async () => {
  const boot = deferred<ManagedHost>();
  mocks.ensureHost.mockReturnValueOnce(boot.promise);
  submissions = ['draft with destination', null];
  const repl = startRepl({ workdir: process.cwd() });
  try {
    await vi.waitFor(() => expect(model.startupDraft).toBe('draft with destination'));
    mocks.ensureHost.mock.calls[0]![1].onStartupPreview([
      { sessionId: 'peek', messages: [{ role: 'assistant', text: 'archived answer' }] },
    ]);
    promptChoice.mockResolvedValueOnce('peek');
    expect(navigateCold('/resume')).toBe(true);
    await vi.waitFor(() =>
      expect(appendEntry).toHaveBeenCalledWith('system', expect.stringContaining('archived answer')),
    );
    expect(model.startupDraft).toBe('draft with destination');
    expect(model.startupSelection).toBeUndefined();
    expect(model.sessionId).toBeUndefined();
    interruptHandler!();
    await vi.waitFor(() => expect(restoreInput).toHaveBeenCalledWith('draft with destination'));
    expect(mocks.send).not.toHaveBeenCalled();
  } finally {
    boot.resolve({ owned: false, status: hostStatusFixture({}) });
    await repl;
  }
});

it('withdraws a cold startup draft without sending it or waiting for Host', async () => {
  const boot = deferred<ManagedHost>();
  mocks.ensureHost.mockReturnValueOnce(boot.promise);
  submissions = ['  preserve spaces  ', null];
  const repl = startRepl({ workdir: process.cwd() });
  try {
    await vi.waitFor(() => expect(model.startupDraft).toBe('  preserve spaces  '));
    interruptHandler!();
    await vi.waitFor(() => expect(restoreInput).toHaveBeenCalledWith('  preserve spaces  '));
    expect(model.startupDraft).toBeUndefined();
  } finally {
    boot.resolve({ owned: false, status: hostStatusFixture({}) });
    await repl;
  }
  expect(mocks.send).not.toHaveBeenCalled();
});

it('returns on confirmed exit without waiting for cold Host startup', async () => {
  const boot = deferred<ManagedHost>();
  const started = deferred<AbortSignal>();
  mocks.ensureHost.mockImplementationOnce((_root, _options, signal) => {
    started.resolve(signal);
    return boot.promise;
  });
  submissions = ['prompt before startup'];
  const repl = startRepl({ workdir: process.cwd() });
  try {
    const signal = await started.promise;
    exitHandler!();
    await repl;
    expect(signal.aborted).toBe(true);
    expect(leaveTui).toHaveBeenCalledOnce();
  } finally {
    boot.resolve({ owned: false, status: hostStatusFixture({}) });
  }
  expect(mocks.send).not.toHaveBeenCalled();
});

it('abandons final telemetry reads and queued commands on confirmed exit', async () => {
  let runEnded = false;
  const status = hostStatusFixture({});
  const hold = deferred<typeof status>();
  const refreshing = deferred<AbortSignal>();
  submissions = ['task', '/provider', '/provider'];
  mocks.attach.mockImplementationOnce(async () => {
    runEnded = true;
    return { cursor: '9', status: 'completed' };
  });
  mocks.send.mockImplementation(async (_root, command, options) => {
    if (command.type === 'run.submit') return { runId: 'run-1' };
    if (command.type === 'session.history') return { through: '0', messages: [] };
    if (command.type === 'session.query') return { id: command.sessionId };
    if (command.type === 'host.status' && runEnded) {
      refreshing.resolve(options.signal);
      return hold.promise;
    }
    return status;
  });
  const repl = startRepl({ workdir: process.cwd() });
  try {
    const signal = await refreshing.promise;
    expect(model.activeRun).toBe(false);
    exitHandler!();
    await repl;
    expect(signal.aborted).toBe(true);
    expect(leaveTui).toHaveBeenCalledOnce();
  } finally {
    hold.resolve(status);
  }
  expect(mocks.slash).not.toHaveBeenCalled();
  expect(mocks.send.mock.calls.map(([, command]) => command.type)).not.toContain('run.cancel');
});

it.each(['completed', 'detached'] as const)(
  'installs only after a scheduled Run has completed (%s)',
  async (outcome) => {
    const plan = { current: '1.0.0', target: '1.1.0' };
    const stopHostProcess = vi.fn();
    mocks.ensureHost.mockResolvedValue({
      owned: true,
      status: hostStatusFixture({}),
      stop: stopHostProcess,
    });
    mocks.prepareSelfUpdate.mockResolvedValueOnce(plan);
    mocks.slash.mockImplementationOnce(async (_line, _state, hooks) => {
      await hooks.requestUpdate();
      return 'continue';
    });
    promptChoice.mockResolvedValueOnce('install');
    let finishRun!: () => void;
    mocks.attach.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRun = () =>
            resolve(
              outcome === 'completed'
                ? { cursor: '1', status: 'completed' }
                : { cursor: '1', detached: true },
            );
        }),
    );
    const replDone = startRepl({ workdir: process.cwd() });
    await vi.waitFor(() => expect(finishRun).toBeTypeOf('function'));
    immediateHandler!('/update');
    await vi.waitFor(() => expect(model.statusHint).toBe('Run 结束后更新 Saturn。'));
    expect(promptChoice).toHaveBeenCalledWith(
      expect.objectContaining({
        subtitle: '1.0.0 → 1.1.0',
        options: [
          { id: 'install', label: '结束后更新' },
          { id: 'close', label: '关闭' },
        ],
      }),
    );
    expect(mocks.installSelfUpdate).not.toHaveBeenCalled();
    finishRun();
    await replDone;
    if (outcome === 'completed') {
      expect(mocks.installSelfUpdate).toHaveBeenCalledExactlyOnceWith(plan, expect.any(Function));
      expect(mocks.ensureHost).toHaveBeenCalledWith(
        process.cwd(),
        expect.objectContaining({ detach: true }),
        expect.any(AbortSignal),
      );
      expect(stopHostProcess).not.toHaveBeenCalled();
      expect(leaveTui.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.installSelfUpdate.mock.invocationCallOrder[0]!,
      );
    } else {
      expect(mocks.installSelfUpdate).not.toHaveBeenCalled();
      expect(appendEntry).toHaveBeenCalledWith('system', 'Run 尚未结束。任务完成后可重新运行 /update。');
    }
  },
);

it('keeps paused reason and commands visible while releasing input, then clears it on resume', async () => {
  submissions = ['task', '/usage', '/resume', null];
  mocks.attach
    .mockResolvedValueOnce({ cursor: '1', status: 'paused', pauseReason: 'tool_outcome_unknown' })
    .mockResolvedValueOnce({ cursor: '2', status: 'completed' });
  mocks.slash.mockImplementation(async (_line, _state, hooks) => {
    expect(model.activeRun).toBe(false);
    expect(model.satellites[0]?.status).toBe('paused');
    const frame = renderOrbitalFrame(model, 120, 25).lines.join('\n');
    expect(frame).toContain('工具操作结果待核对');
    expect(frame).not.toContain('/query');
    expect(frame).toContain('/reconcile');
    if (_line === '/usage') return 'continue';
    await hooks.followRun('run-1', '1');
    return 'continue';
  });
  await startRepl({ workdir: process.cwd() });
  expect(model.pauseReason).toBeUndefined();
  expect(model.activeRun).toBe(false);
  expect(model.satellites[0]?.status).toBe('idle');
  expect(snapshots.some((snapshot) => snapshot.activeRun && snapshot.pauseReason !== undefined)).toBe(false);
});

it('clears a previous pause when a new task starts', async () => {
  submissions = ['task', 'new task', null];
  mocks.attach
    .mockResolvedValueOnce({ cursor: '1', status: 'paused', pauseReason: 'tool_outcome_unknown' })
    .mockImplementationOnce(async () => {
      expect(model.pauseReason).toBeUndefined();
      expect(model.activeRun).toBe(true);
      expect(model.satellites[0]?.status).toBe('running');
      return { cursor: '2', status: 'completed' };
    });
  await startRepl({ workdir: process.cwd() });
  expect(mocks.attach).toHaveBeenCalledTimes(2);
  expect(model.pauseReason).toBeUndefined();
  expect(model.satellites[0]?.status).toBe('idle');
});

it('returns completed runs to idle without a paused label', async () => {
  mocks.attach.mockResolvedValue({ cursor: '1', status: 'completed' });
  await startRepl({ workdir: process.cwd() });
  expect(model.satellites[0]?.status).toBe('idle');
  expect(model.activeRun).toBe(false);
  expect(renderOrbitalFrame(model, 120, 25).lines.join('\n')).not.toContain('已暂停');
});

it('uses natural-language continue to recover an unconfirmed submission, then gives identical new input a fresh ID', async () => {
  const slash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.slash.mockImplementationOnce(slash.handleSlashCommand);
  const originalSend = mocks.send.getMockImplementation()!;
  const submissionIds: string[] = [];
  mocks.send.mockImplementation(async (...args) => {
    if (args[1].type !== 'run.submit') return originalSend(...args);
    expect(args[1].input.content).toEqual([{ type: 'text', text: 'task' }]);
    submissionIds.push(args[2].commandId);
    if (submissionIds.length <= 2) throw new CliError('HOST_DISCONNECTED');
    return { runId: submissionIds.length === 3 ? 'run-recovered' : 'run-new' };
  });
  mocks.attach.mockResolvedValue({ cursor: '1', status: 'completed' });
  submissions = ['task', '继续', 'task', null];
  await startRepl({ workdir: process.cwd() });
  expect(submissionIds).toEqual([submissionIds[0], submissionIds[0], submissionIds[0], expect.any(String)]);
  expect(submissionIds[3]).not.toBe(submissionIds[0]);
  expect(mocks.attach.mock.calls.map(([, args]) => args.runId)).toEqual(['run-recovered', 'run-new']);
});

function progress(output: (frame: CliOutput) => void, event: RenderProgressEvent) {
  output({
    ok: true,
    type: 'progress',
    result: { cursor: event.position, status: 'running', events: [event] },
  });
}

it('keeps an active agent running through failed steps and model retries', async () => {
  mocks.attach.mockImplementation(async (_root, _args, output) => {
    const error = { code: 'FIXTURE_FAILURE', diagnosticId: 'fixture' };
    progress(output, { position: '1', type: 'step.failed', memberId: 'main', error });
    progress(output, {
      position: '2',
      type: 'model.failed',
      memberId: 'main',
      requestId: 'failed-attempt',
      error: {
        code: 'transport',
        diagnosticId: 'fixture',
        phase: 'awaiting_headers',
        elapsedMs: 42,
        underlyingCode: 'ECONNRESET',
        causes: [{ message: 'fetch failed' }, { code: 'ECONNRESET', message: 'read ECONNRESET' }],
      },
    });
    expect(model.satellites[0]?.status).toBe('running');
    return { cursor: '2', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
  expect(model.satellites[0]?.status).toBe('idle');
  expect(setEntry).toHaveBeenCalledWith(
    expect.objectContaining({
      text: '',
      detail: expect.stringMatching(
        /transport \(ECONNRESET\).*awaiting_headers.*42ms.*fetch failed.*read ECONNRESET/,
      ),
    }),
    'event:run-1:2',
  );
});

it('keeps the failed Run status visible after tracking ends', async () => {
  mocks.attach.mockResolvedValue({ cursor: '1', status: 'failed' });
  await startRepl({ workdir: process.cwd() });
  expect(model.satellites[0]?.status).toBe('failed');
  expect(model.activeRun).toBe(false);
});

it('renders the same readable diagnostic in streamed and committed assistant text', async () => {
  const message = '工具返回 `PROGRAM_NOT_FOUND`，校验尚未完成。';
  const expected = '工具返回 “所需程序不可用”，校验尚未完成。';
  mocks.attach.mockImplementation(async (_root, _args, output: (frame: CliOutput) => void) => {
    output({
      ok: true,
      type: 'progress',
      result: { cursor: '0', status: 'running', draft: { requestId: 'r1', revision: 1, text: message } },
    });
    progress(output, {
      position: '1',
      type: 'message.assistant.added',
      memberId: 'main',
      requestId: 'r1',
      text: message,
    });
    return { cursor: '1', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
  const replies = setEntry.mock.calls.filter(([, key]) => key === 'assistant:r1');
  expect(replies.map(([entry]) => entry.text)).toEqual([expected, expected]);
});

it('upserts a single thinking block across live updates and settles it above the response', async () => {
  mocks.attach.mockImplementation(async (_root, _args, output: (frame: CliOutput) => void) => {
    const page = (reasoningSummary: string) =>
      output({
        ok: true,
        type: 'progress',
        result: {
          cursor: '1',
          status: 'running',
          liveAgents: {
            main: {
              memberId: 'main',
              agentSessionId: 'as' as LiveAgentTelemetry['agentSessionId'],
              phase: 'thinking',
              stepCount: 1,
              requestId: 'r1' as NonNullable<LiveAgentTelemetry['requestId']>,
              reasoningSummary,
            },
          },
        },
      });
    page('Checking');
    page('Checking evidence');
    page('Checking evidence');
    progress(output, { position: '2', type: 'model.responded', requestId: 'r1', text: 'Evidence checked.' });
    progress(output, {
      position: '3',
      type: 'message.assistant.added',
      requestId: 'r1',
      messageId: 'm1',
      text: 'Done',
    });
    return { cursor: '3', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
  const entries = setEntry.mock.calls.filter(
    ([entry]) => entry.kind === 'thinking' || entry.kind === 'assistant',
  );
  expect(entries).toEqual([
    [{ kind: 'thinking', text: 'Checking', streaming: true }, 'thinking:r1', 'assistant:r1'],
    [{ kind: 'thinking', text: 'Checking evidence', streaming: true }, 'thinking:r1', 'assistant:r1'],
    [{ kind: 'thinking', text: 'Evidence checked.', streaming: false }, 'thinking:r1', 'assistant:r1'],
    [{ kind: 'assistant', text: 'Done' }, 'message:m1'],
  ]);
});

it('does not reinsert the previous agent thinking block after switching views', async () => {
  const member = {
    id: 'worker',
    parentSessionId: 'session',
    agentSessionId: 'as-worker' as LiveAgentTelemetry['agentSessionId'],
  };
  let switched = false;
  mocks.slash.mockImplementation(async (line, state, hooks) => {
    if (line === '/session as-worker') {
      state.sessionId = member.agentSessionId;
      state.member = member;
      hooks.onSessionChanged?.({
        id: member.agentSessionId,
        member,
        latestRun: { id: 'run-1', status: 'running' },
      });
      switched = true;
    }
    return 'continue';
  });
  mocks.attach.mockImplementationOnce(async (_root, _options, output) => {
    const page = (worker: LiveAgentTelemetry) =>
      output({
        ok: true,
        type: 'progress',
        result: {
          runId: 'run-1',
          status: 'running',
          cursor: '1',
          through: '1',
          hasMore: false,
          events: [],
          pendingApprovals: [],
          liveAgents: {
            main: {
              memberId: 'main',
              agentSessionId: 'as-main',
              phase: 'thinking',
              stepCount: 1,
              requestId: 'main-request',
              reasoningSummary: 'Main session marker',
            },
            worker,
          },
        },
      } as never);

    page({
      memberId: 'worker',
      agentSessionId: member.agentSessionId,
      phase: 'idle',
      stepCount: 1,
    });
    expect(selectSatelliteHandler).toBeDefined();
    selectSatelliteHandler!('worker');
    await vi.waitFor(() => expect(switched).toBe(true));

    const before = setEntry.mock.calls.length;
    page({
      memberId: 'worker',
      agentSessionId: member.agentSessionId,
      phase: 'idle',
      stepCount: 1,
    });
    const updates = setEntry.mock.calls.slice(before);
    expect(
      updates.some(([entry, key]) => key === 'thinking:main-request' && entry.text === 'Main session marker'),
    ).toBe(false);
    return { cursor: '1', status: 'completed' };
  });

  await startRepl({ workdir: process.cwd() });
  expect(switched).toBe(true);
});

it('renders precise reported tokens and keeps unknown requests outside the cost estimate', () => {
  const total = {
    inputTokens: 643900,
    outputTokens: 45884,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    unknownUsageRequests: 3,
  };
  const card = renderUsageCard({
    total,
    main: total,
    subagent: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 },
    pricing: { inputPerMillion: 1, outputPerMillion: 10 },
  });
  expect(card).toMatch(/合计:.*Input 643,900.*Output 45,884.*用量未知 3 次请求/);
  expect(card).toContain('$1.103');
});

it('uses the worker turn state and leaves unresolved workers idle on detach', async () => {
  mocks.attach.mockImplementation(async (_root, _args, output) => {
    progress(output, { position: '1', type: 'turn.started', memberId: 'worker' });
    progress(output, {
      position: '2',
      type: 'message.assistant.added',
      memberId: 'worker',
      text: 'Checking',
    });
    expect(model.satellites.find(({ id }) => id === 'worker')?.status).toBe('running');
    progress(output, { position: '3', type: 'turn.completed', memberId: 'worker' });
    expect(model.satellites.find(({ id }) => id === 'worker')?.status).toBe('completed');
    progress(output, { position: '4', type: 'turn.started', memberId: 'other' });
    return { cursor: '4', detached: true };
  });
  await startRepl({ workdir: process.cwd() });
  expect(model.satellites.find(({ id }) => id === 'other')?.status).toBe('idle');
});

it('keeps a delegating worker visible across progress pages until its follow-up turn finishes', async () => {
  const statusOf = (id: string) => model.satellites.find((satellite) => satellite.id === id)?.status;
  mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
    progress(output, { position: '1', type: 'turn.started', memberId: 'reviewer' });
    progress(output, {
      position: '2',
      type: 'tool.call.settled',
      memberId: 'reviewer',
      toolName: 'spawn_team',
      toolStatus: 'success',
    });
    progress(output, { position: '3', type: 'turn.completed', memberId: 'reviewer' });
    expect(statusOf('reviewer')).toBe('delegating');

    progress(output, {
      position: '4',
      type: 'run.team.planned',
      decision: 'team',
      team: {
        members: [
          { id: 'docs', parent: 'reviewer', task: 'Review docs' },
          { id: 'tests', parent: 'reviewer', task: 'Review tests' },
        ],
      },
    });
    progress(output, { position: '5', type: 'turn.started', memberId: 'docs' });
    expect(statusOf('reviewer')).toBe('waiting_children');
    const frame = renderOrbitalFrame({ ...model, showSidebar: true }, 140, 28);
    const reviewer = frame.sidebarTargets.find(({ memberId }) => memberId === 'reviewer');
    expect(reviewer && frame.lines[reviewer.row - 1]).toContain('waiting on children');

    progress(output, { position: '6', type: 'turn.completed', memberId: 'docs' });
    expect(statusOf('docs')).toBe('completed');
    expect(statusOf('reviewer')).toBe('waiting_children');
    progress(output, { position: '7', type: 'turn.started', memberId: 'tests' });
    progress(output, { position: '8', type: 'turn.completed', memberId: 'tests' });
    progress(output, { position: '9', type: 'run.team.message.sent', from: 'tests', to: 'reviewer' });
    expect(statusOf('tests')).toBe('completed');
    expect(statusOf('reviewer')).toBe('waiting_children');

    progress(output, { position: '10', type: 'turn.started', memberId: 'reviewer' });
    expect(statusOf('reviewer')).toBe('running');
    progress(output, { position: '11', type: 'turn.completed', memberId: 'reviewer' });
    expect(statusOf('reviewer')).toBe('completed');
    return { cursor: '11', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
});

it.each(['rejected', 'not admitted'])('lets a worker finish when its delegation is %s', async (admission) => {
  const status = () => model.satellites.find(({ id }) => id === 'reviewer')?.status;
  mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
    progress(output, { position: '1', type: 'turn.started', memberId: 'reviewer' });
    progress(output, {
      position: '2',
      type: 'tool.call.settled',
      memberId: 'reviewer',
      toolName: 'spawn_team',
      toolStatus: 'success',
    });
    progress(output, { position: '3', type: 'turn.completed', memberId: 'reviewer' });
    expect(status()).toBe('delegating');
    if (admission === 'rejected') {
      progress(output, {
        position: '4',
        type: 'run.team.message.sent',
        from: '@runtime',
        to: 'reviewer',
        text: 'Team limit reached',
      });
      progress(output, { position: '5', type: 'turn.started', memberId: 'reviewer' });
      expect(status()).toBe('running');
      progress(output, { position: '6', type: 'turn.completed', memberId: 'reviewer' });
    } else {
      progress(output, { position: '6', type: 'run.team.message.sent', from: 'reviewer', to: 'main' });
    }
    expect(status()).toBe('completed');
    return { cursor: '6', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
});

it('restores a waiting parent and child from the team projection when attaching after the plan', async () => {
  submissions = ['/attach run-1 --after 4', null];
  mocks.slash.mockImplementationOnce(async (_line, _state, hooks) => {
    await hooks.followRun('run-1', '4');
    return 'continue';
  });
  const send = mocks.send.getMockImplementation()!;
  mocks.send.mockImplementation(async (root, command, options) => {
    if (command.type !== 'team.query') return send(root, command, options);
    return {
      runId: 'run-1',
      members: [
        { id: 'reviewer', parent: 'main', status: 'waiting' },
        { id: 'tests', parent: 'reviewer', status: 'running' },
      ],
      tasks: [{ memberId: 'tests', task: 'Review tests' }],
    };
  });
  mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
    expect(model.satellites).toEqual([
      { id: 'main', role: 'main', status: 'running' },
      expect.objectContaining({ id: 'reviewer', parentMemberId: 'main', status: 'waiting_children' }),
      expect.objectContaining({
        id: 'tests',
        parentMemberId: 'reviewer',
        task: 'Review tests',
        status: 'running',
      }),
    ]);
    progress(output, { position: '5', type: 'turn.completed', memberId: 'tests' });
    expect(model.satellites.find(({ id }) => id === 'reviewer')?.status).toBe('waiting_children');
    progress(output, { position: '6', type: 'turn.started', memberId: 'reviewer' });
    progress(output, { position: '7', type: 'turn.completed', memberId: 'reviewer' });
    expect(model.satellites.find(({ id }) => id === 'reviewer')?.status).toBe('completed');
    return { cursor: '7', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
});

it.each(['y', 'd'] as const)(
  'handles approval %s without mislabeling active approval as paused',
  async (decision) => {
    mocks.attach
      .mockResolvedValueOnce({ cursor: '1', status: 'paused', pauseReason: 'approval' })
      .mockResolvedValueOnce({ cursor: '2', status: 'completed' });
    mocks.send.mockImplementation(async (_root, command) =>
      command.type === 'run.submit'
        ? { runId: 'run-1' }
        : command.type === 'run.query'
          ? {
              tools: [
                {
                  call: { id: 'call-1', toolName: 'start_process' },
                  approval: { status: 'pending', request: { approvalId: 'approval-1' } },
                },
              ],
            }
          : {},
    );
    approval.mockImplementation(async () => {
      expect(model.pauseReason).toBeUndefined();
      return decision;
    });
    await startRepl({ workdir: process.cwd() });
    expect(model.activeRun).toBe(false);
    expect(model.pauseReason).toBe(decision === 'd' ? 'approval' : undefined);
    expect(model.satellites[0]?.status).toBe(decision === 'd' ? 'paused' : 'idle');
  },
);

it('queues member approval overlays while attach is running and updates the satellite on resume', async () => {
  const pending = {
    approvalId: 'approval-worker-a',
    toolCallId: 'call-worker-a',
    turnId: 'turn-worker-a',
    memberId: 'workerA',
    toolName: 'edit_file',
    resources: ['notes.txt'],
    reason: 'Allow file edit',
    expiresAt: '2026-11-25T00:00:00.000Z',
  };
  const second = {
    ...pending,
    approvalId: 'approval-worker-b',
    toolCallId: 'call-worker-b',
    turnId: 'turn-worker-b',
    memberId: 'workerB',
  };
  let choose!: (decision: 'y') => void;
  approval.mockImplementationOnce((item) => {
    const frame = renderOrbitalFrame({ ...model, approvalPrompt: item }, 120, 25).lines.join('\n');
    expect(frame).toContain('Approval Required [workerA]');
    expect(frame).toMatch(/◉ workerA +approval/);
    expect(frame).toMatch(/⠋ workerB +thinking/);
    expect(model.activeRun).toBe(true);
    return new Promise((resolve) => {
      choose = resolve;
    });
  });
  approval.mockResolvedValueOnce('n');
  mocks.attach.mockImplementation(async (_root, _args, output: (frame: CliOutput) => void) => {
    progress(output, { position: '1', type: 'turn.started', memberId: 'workerA' });
    progress(output, { position: '2', type: 'turn.started', memberId: 'workerB' });
    const page = (cursor: string, pendingApprovals: (typeof pending)[], events: RenderProgressEvent[] = []) =>
      output({ ok: true, type: 'progress', result: { cursor, status: 'running', pendingApprovals, events } });
    page('3', [pending], [{ position: '3', type: 'turn.paused', reason: 'approval', memberId: 'workerA' }]);
    page(
      '4',
      [pending, second],
      [{ position: '4', type: 'turn.paused', reason: 'approval', memberId: 'workerB' }],
    );
    expect(approval).toHaveBeenCalledTimes(1);
    choose('y');
    await vi.waitFor(() =>
      expect(
        mocks.send.mock.calls
          .filter(([, command]) => command.type === 'tool.approval.resolve')
          .map(([, command]) => command.decision),
      ).toMatchObject([
        { approvalId: pending.approvalId, approved: true },
        { approvalId: second.approvalId, approved: false },
      ]),
    );
    page('4', [pending, second]);
    page('5', [], [{ position: '5', type: 'turn.resumed', memberId: 'workerA' }]);
    expect(model.satellites.find(({ id }) => id === 'workerA')?.status).toBe('running');
    expect(approval).toHaveBeenCalledTimes(2);
    return { cursor: '5', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
  expect(mocks.attach).toHaveBeenCalledTimes(1);
});

it('shows actual settled outcomes, errors and invocation arguments in query details', () => {
  const output = renderRunDetails({
    tools: [
      {
        call: {
          id: 'call-1',
          toolName: 'run_process',
          arguments: { kind: 'json', value: { program: 'node', args: ['check.cjs'] } },
        },
        status: 'settled',
        result: {
          effect: 'unknown',
          outcome: { status: 'error', error: { code: 'TOOL_TIMEOUT', message: 'Timed out' } },
        },
      },
    ],
  });
  expect(output).toContain('run_process (settled)');
  expect(output).toContain('outcome=error effect=unknown');
  expect(output).toContain('TOOL_TIMEOUT Timed out');
  expect(output).toContain('check.cjs');
});

it('tracks turnCount, todos, spawn_team satellites, session hydration/reset, and prints resume command on exit', async () => {
  const stdoutWrites: string[] = [];
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdoutWrites.push(String(chunk));
    return true;
  });
  try {
    submissions = ['task', null];
    mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
      progress(output, { position: '1', type: 'turn.started', memberId: 'main', turnId: 't1' });
      progress(output, { position: '2', type: 'turn.started', memberId: 'main', turnId: 't1' });
      progress(output, { position: '3', type: 'turn.started', memberId: 'worker-a', turnId: 'tw1' });
      progress(output, {
        position: '4',
        type: 'tool.call.settled',
        memberId: 'main',
        toolName: 'todo_write',
        toolStatus: 'success',
        todos: [
          { id: '1', content: 'Inspect files', status: 'completed' },
          { id: '2', content: 'Patch bug', status: 'in_progress' },
        ],
      });
      progress(output, {
        position: '5',
        type: 'run.team.planned',
        memberId: 'main',
        decision: 'team',
        team: { members: [{ id: 'worker-a', parent: 'main', task: 'Run check' }] },
      });
      expect(model.todos).toHaveLength(2);
      expect(model.satellites.find((s) => s.id === 'worker-a')).toBeDefined();
      return { cursor: '5', status: 'completed' };
    });
    await startRepl({ workdir: process.cwd() });
    expect(model.turnCount).toBe(1);
    expect(model.runCount).toBe(1);
    expect(stdoutWrites.join('')).toContain('会话已保存，使用以下命令恢复会话：');
    expect(stdoutWrites.join('')).toContain('saturn --session session');

    // Resume hydrates from session.query
    mocks.send.mockImplementation(async (_root, command) =>
      command.type === 'session.query'
        ? {
            id: command.sessionId ?? 'sess-resumed',
            runCount: command.sessionId === 'sess-other' ? 2 : 4,
            turnCount: command.sessionId === 'sess-other' ? 5 : 9,
            todos: [{ id: 't1', content: 'Verify', status: 'pending' }],
          }
        : command.type === 'session.create'
          ? { sessionId: 'sess-new' }
          : command.type === 'session.history'
            ? { through: '0', messages: [] }
            : { workspaceTools: true },
    );
    mocks.slash.mockImplementation(async (line, state, hooks) => {
      await hooks.ensureConnected();
      if (line === '/new') {
        state.sessionId = 'sess-new';
        hooks.onSessionChanged?.({ id: 'sess-new', runCount: 0, turnCount: 0, todos: [] });
      } else if (line === '/session sess-other') {
        const session = await mocks.send(state.workdir, { type: 'session.query', sessionId: 'sess-other' });
        state.sessionId = 'sess-other';
        hooks.onSessionChanged?.({
          id: 'sess-other',
          runCount: session.runCount,
          turnCount: session.turnCount,
          todos: session.todos,
        });
      }
      return 'continue';
    });
    submissions = ['/usage', '/new', '/session sess-other', null];
    await startRepl({ workdir: process.cwd(), sessionId: 'sess-resumed' });
    // After /session sess-other: hydrated from session.query for sess-other
    expect(model.runCount).toBe(2);
    expect(model.turnCount).toBe(5);
    expect(model.todos).toEqual([{ id: 't1', content: 'Verify', status: 'pending' }]);
    // Verify initial hydration happened (4, 9) and /new reset to (0, 0, []) before /session sess-other
    expect(snapshots.some((s) => s.runCount === 4 && s.turnCount === 9)).toBe(true);
    expect(
      snapshots.some(
        (s) => s.sessionId === 'sess-new' && s.runCount === 0 && s.turnCount === 0 && s.todos.length === 0,
      ),
    ).toBe(true);
  } finally {
    writeSpy.mockRestore();
  }
});

it.each(['page', 'chunk'])(
  'restores the selected session despite a late %s from an earlier session',
  async (part) => {
    const oldMessage = { id: 'stale', runId: 'run-1', position: '1', role: 'assistant', text: 'old session' };
    let startOldRead!: (signal: AbortSignal) => void;
    const oldReadStarted = new Promise<AbortSignal>((resolve) => (startOldRead = resolve));
    let releaseOldRead!: () => void;
    const oldReadPending = new Promise<void>((resolve) => (releaseOldRead = resolve));
    mocks.send.mockImplementation(async (_root, command, options) => {
      if (command.type === 'session.history.message') {
        startOldRead(options.signal);
        await oldReadPending;
        return { ...oldMessage, text: ' continued' };
      }
      if (command.type === 'session.history') {
        if (command.sessionId === 'old') {
          if (part === 'page') {
            startOldRead(options.signal);
            await oldReadPending;
            return { through: '1', messages: [oldMessage] };
          }
          return { through: '1', messages: [{ ...oldMessage, nextOffset: oldMessage.text.length }] };
        }
        return {
          through: '120',
          messages: [{ id: 'a', runId: 'run-2', position: '120', role: 'assistant', text: '# Restored' }],
        };
      }
      if (command.type === 'session.query') return { id: command.sessionId, cursor: '1', runCount: 1 };
      return {};
    });
    const restoredEntry = { kind: 'assistant', text: '# Restored', key: 'message:a' };
    mocks.attach.mockResolvedValueOnce({ cursor: '120', status: 'paused', pauseReason: 'approval' });
    let oldReadAborted = false;
    mocks.slash.mockImplementationOnce(async (_line, state, hooks) => {
      const signal = await oldReadStarted;
      state.sessionId = 'restored';
      hooks.onSessionChanged?.({
        id: 'restored',
        cursor: '120',
        runCount: 2,
        stepCount: 116,
        mainTurn: { ordinal: 5, status: 'paused' },
        latestRun: { id: 'run-2', status: 'paused', pauseReason: 'approval' },
      });
      oldReadAborted = signal.aborted;
      releaseOldRead();
      await vi.waitFor(() => expect(prependHistory).toHaveBeenLastCalledWith([restoredEntry]));
      await vi.waitFor(() => expect(model.pauseReason).toBe('approval'));
      return 'continue';
    });
    submissions = ['/session restored', null];
    try {
      await startRepl({ workdir: process.cwd(), sessionId: 'old' });
      expect(oldReadAborted).toBe(true);
      expect(prependHistory).toHaveBeenCalledTimes(part === 'page' ? 1 : 2);
      expect(setEntry).not.toHaveBeenCalledWith(expect.anything(), 'message:stale');
      expect(model.stepCount).toBe(116);
      expect(model.pauseReason).toBe('approval');
    } finally {
      releaseOldRead();
    }
  },
);

it('waits for the member route before loading history when an older-page request arrives early', async () => {
  const member = { id: 'reviewer', parentSessionId: 'parent', agentSessionId: 'reviewer-session' };
  let releaseSummary!: () => void;
  const summaryPending = new Promise<void>((resolve) => (releaseSummary = resolve));
  let releaseWrongPage!: () => void;
  const wrongPagePending = new Promise<void>((resolve) => (releaseWrongPage = resolve));
  const requestedRoutes: { sessionId: string; agentSessionId?: string }[] = [];
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query') {
      await summaryPending;
      return { id: member.parentSessionId, member };
    }
    if (command.type === 'session.history') {
      requestedRoutes.push({
        sessionId: command.sessionId,
        ...(command.agentSessionId ? { agentSessionId: command.agentSessionId } : {}),
      });
      if (command.sessionId !== member.parentSessionId) {
        await wrongPagePending;
        throw new CliError('NOT_FOUND');
      }
      return {
        through: '1',
        messages: [{ id: 'assigned', runId: 'run-1', position: '1', role: 'user', text: 'Member task' }],
      };
    }
    return {};
  });
  mocks.slash.mockImplementationOnce(async (_line, _state, hooks) => {
    await hooks.ensureConnected();
    olderHistoryHandler?.();
    releaseSummary();
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseWrongPage();
    await new Promise<void>((resolve) => setImmediate(resolve));
    return 'exit';
  });
  submissions = ['/check', null];

  try {
    await startRepl({ workdir: process.cwd(), sessionId: member.agentSessionId });
    expect
      .soft(requestedRoutes)
      .toEqual([{ sessionId: member.parentSessionId, agentSessionId: member.agentSessionId }]);
    expect(prependHistory).toHaveBeenCalledExactlyOnceWith([
      { kind: 'user', text: 'Member task', key: 'message:assigned' },
    ]);
  } finally {
    releaseSummary();
    releaseWrongPage();
  }
});

it('can read history in a session created by the first submission', async () => {
  mocks.attach.mockImplementationOnce(async () => {
    expect(prependHistory).not.toHaveBeenCalled();
    olderHistoryHandler?.();
    olderHistoryHandler?.();
    await vi.waitFor(() => expect(prependHistory).toHaveBeenCalledExactlyOnceWith([]));
    return { cursor: '1', status: 'completed' };
  });

  await startRepl({ workdir: process.cwd() });

  const pages = mocks.send.mock.calls
    .map(([, command]) => command)
    .filter(({ type }) => type === 'session.history');
  expect(pages).toEqual([expect.objectContaining({ sessionId: 'session' })]);
});

it('shows and clears the Mode completion guard reason while following a Run', async () => {
  const render = () => renderOrbitalFrame(model, 80, 16).lines.join('\n');
  mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
    const result = { runId: 'run-1', cursor: '1', status: 'running', events: [] } as const;
    output({
      ok: true,
      type: 'progress',
      result: { ...result, completionGuardReason: 'Waiting for\nexternal review' },
    });
    expect(render()).toContain('等待完成条件 · Waiting for external review');
    output({ ok: true, type: 'progress', result });
    expect(render()).not.toContain('等待完成条件');
    return { cursor: '1', status: 'completed' };
  });

  await startRepl({ workdir: process.cwd() });
});

it('shows a blocked Worker request in the coordinator timeline', async () => {
  mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
    output({
      ok: true,
      type: 'progress',
      result: {
        runId: 'run-1',
        cursor: '1',
        status: 'running',
        events: [
          {
            type: 'turn.interrupted',
            position: '1',
            memberId: 'worker-a',
            reason: 'limit',
            limit: { resource: 'tokens', used: 0, max: 16000, required: 16385, scope: 'worker' },
          },
        ],
      },
    });
    return { cursor: '1', status: 'completed' };
  });

  await startRepl({ workdir: process.cwd() });

  expect(setEntry).toHaveBeenCalledWith(
    expect.objectContaining({ text: expect.stringContaining('模型请求未发送') }),
    'event:run-1:1',
  );
});

it.each(['progress poll', 'legacy approval lookup'])(
  'cancels the %s when exiting the terminal',
  async (read) => {
    let startObservation!: (signal: AbortSignal | undefined) => void;
    const observationStarted = new Promise<AbortSignal | undefined>(
      (resolve) => (startObservation = resolve),
    );
    let finishObservation!: () => void;
    const observationPending = new Promise<void>((resolve) => (finishObservation = resolve));
    async function waitForExit(signal?: AbortSignal) {
      startObservation(signal);
      signal?.addEventListener('abort', finishObservation, { once: true });
      await observationPending;
    }
    mocks.send.mockImplementation(async (_root, command, options) => {
      if (command.type === 'session.query')
        return { id: command.sessionId, latestRun: { id: 'run-1', status: 'running' } };
      if (command.type === 'session.history') return { through: '0', messages: [] };
      if (command.type === 'run.query') {
        await waitForExit(options?.signal);
        options?.signal?.throwIfAborted();
      }
      return {};
    });
    mocks.attach.mockImplementationOnce(async (_root, _args, _output, signal: AbortSignal) => {
      if (read === 'legacy approval lookup')
        return { cursor: '1', status: 'paused', pauseReason: 'approval' };
      await waitForExit(signal);
      return { cursor: '1', detached: true };
    });
    mocks.slash.mockImplementationOnce(async () => {
      await observationStarted;
      return 'exit';
    });
    submissions = ['/exit'];

    try {
      await startRepl({ workdir: process.cwd(), sessionId: 'saved' });
      expect((await observationStarted)?.aborted).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mocks.send.mock.calls.some(([, command]) => command.type === 'run.cancel')).toBe(false);
      expect(approval).not.toHaveBeenCalled();
      expect(setEntry).not.toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('[已分离]') }),
      );
    } finally {
      finishObservation();
    }
  },
);

it.each([
  { name: 'joining consecutive chunks', wrongMessage: false },
  { name: 'stopping at a mismatched message', wrongMessage: true },
])('loads session history by $name', async ({ wrongMessage }) => {
  const entry = { id: 'm1', runId: 'run-1', position: '1', role: 'user' } as const;
  const requestedOffsets: number[] = [];
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query') return { id: command.sessionId };
    if (command.type === 'session.history')
      return { through: '1', messages: [{ ...entry, text: '题😀:', nextOffset: 4 }] };
    if (command.type === 'session.history.message') {
      requestedOffsets.push(command.offset);
      return requestedOffsets.length === 1
        ? { ...entry, ...(wrongMessage ? { id: 'other-message' } : {}), text: 'two ', nextOffset: 8 }
        : { ...entry, text: 'end' };
    }
    return {};
  });
  mocks.slash.mockImplementationOnce(async () => {
    await vi.waitFor(() => {
      expect(
        setEntry.mock.calls.some(([, key]) => key === 'message:m1') ||
          appendEntry.mock.calls.some(([kind]) => kind === 'error'),
      ).toBe(true);
    });
    return 'continue';
  });
  submissions = ['/check', null];

  await startRepl({ workdir: process.cwd(), sessionId: 'saved' });

  expect(prependHistory).toHaveBeenCalledWith([{ kind: 'user', text: '题😀:', key: 'message:m1' }]);
  if (wrongMessage) {
    expect(requestedOffsets).toEqual([4]);
    expect(setEntry).not.toHaveBeenCalled();
    expect(appendEntry).toHaveBeenCalledWith('error', expect.stringContaining('INVALID_REPLY'));
  } else {
    expect(requestedOffsets).toEqual([4, 8]);
    expect(setEntry).toHaveBeenCalledWith({ kind: 'user', text: '题😀:two end' }, 'message:m1');
  }
});

it.each([
  { name: 'first', before: undefined },
  { name: 'older', before: '7' },
])('retries the same $name history page when a message chunk fails to load', async ({ before }) => {
  const message = { id: 'older', runId: 'run-older', position: '4', role: 'user' } as const;
  const requests: { through: string | undefined; before: string | undefined }[] = [];
  let chunkAttempts = 0;
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query') return { id: command.sessionId };
    if (command.type === 'session.history.message') {
      if (++chunkAttempts === 1) throw new Error('temporary disconnect');
      return { ...message, text: 'again' };
    }
    if (command.type === 'session.history') {
      requests.push({ through: command.through, before: command.before });
      if (command.before === before)
        return { through: '10', nextBefore: '4', messages: [{ ...message, text: 'read ', nextOffset: 5 }] };
      if (command.before === undefined)
        return {
          through: '10',
          nextBefore: '7',
          messages: [{ id: 'latest', runId: 'run-latest', position: '7', role: 'user', text: 'newest' }],
        };
      return { through: '10', messages: [] };
    }
    return {};
  });
  mocks.slash.mockImplementationOnce(async () => {
    if (before !== undefined) {
      await vi.waitFor(() => expect(prependHistory).toHaveBeenCalledTimes(1));
      olderHistoryHandler?.();
    }
    await vi.waitFor(() =>
      expect(appendEntry).toHaveBeenCalledWith('error', expect.stringContaining('历史加载失败')),
    );
    olderHistoryHandler?.();
    await vi.waitFor(() => expect(setEntry).toHaveBeenCalled());
    return 'continue';
  });
  submissions = ['/check', null];

  await startRepl({ workdir: process.cwd(), sessionId: 'saved' });

  expect(requests[0]).toEqual({ through: undefined, before: undefined });
  expect(requests.slice(1)).toEqual(
    Array.from({ length: before === undefined ? 1 : 2 }, () => ({ through: '10', before })),
  );
  expect(chunkAttempts).toBe(2);
  expect(setEntry).toHaveBeenCalledWith({ kind: 'user', text: 'read again' }, 'message:older');
});

it('keeps the submitted prompt and a later steering message distinct across history pages', async () => {
  const prompt = { id: 'original', runId: 'same-run', position: '3', role: 'user', text: 'First prompt' };
  const steering = { id: 'follow-up', runId: 'same-run', position: '5', role: 'user', steering: true };
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query') return { id: command.sessionId };
    if (command.type === 'session.history.message') return { ...steering, text: 'detail' };
    if (command.type === 'session.history') {
      if (command.before === '5') return { through: '5', messages: [prompt] };
      return { through: '5', nextBefore: '5', messages: [{ ...steering, text: 'Later ', nextOffset: 6 }] };
    }
    return {};
  });
  mocks.slash.mockImplementationOnce(async () => {
    await vi.waitFor(() => expect(setEntry).toHaveBeenCalled());
    olderHistoryHandler?.();
    await vi.waitFor(() => expect(prependHistory).toHaveBeenCalledTimes(2));
    return 'continue';
  });
  submissions = ['/check', null];

  await startRepl({ workdir: process.cwd(), sessionId: 'saved' });

  expect
    .soft(prependHistory)
    .toHaveBeenNthCalledWith(1, [{ kind: 'user', text: '[steer] Later ', key: 'message:follow-up' }]);
  expect
    .soft(prependHistory)
    .toHaveBeenNthCalledWith(2, [{ kind: 'user', text: 'First prompt', key: 'message:original' }]);
  expect(setEntry).toHaveBeenCalledWith({ kind: 'user', text: '[steer] Later detail' }, 'message:follow-up');
});

it('binds the submitted prompt preview to its committed message identity', async () => {
  submissions = ['A full prompt', null];
  mocks.attach.mockImplementationOnce(async (_root, _options, output) => {
    progress(output, {
      position: '1',
      type: 'message.user.added',
      memberId: 'main',
      messageId: 'original',
      text: 'A full…',
    });
    progress(output, {
      position: '2',
      type: 'message.user.added',
      memberId: 'main',
      messageId: 'follow-up',
      text: 'Another thought',
      steering: true,
    });
    return { cursor: '2', status: 'completed' };
  });

  await startRepl({ workdir: process.cwd() });

  expect(setEntry).toHaveBeenCalledWith({ kind: 'user', text: 'A full prompt' }, 'input:run-1');
  expect(rekeyEntry).toHaveBeenCalledExactlyOnceWith('input:run-1', 'message:original');
  expect(setEntry).toHaveBeenCalledWith(
    { kind: 'user', text: '[steer] Another thought' },
    'message:follow-up',
  );
});

it('formats resume commands based on workdir vs cwd', () => {
  expect(formatResumeCommand('/workspace/app', 'sess-1', '/workspace/app')).toBe('saturn --session sess-1');
  expect(formatResumeCommand('/workspace/other app', 'sess-1', '/workspace/app')).toBe(
    `saturn -C "${process.platform === 'win32' ? '/workspace/other app' : '/workspace/other app'}" --session sess-1`,
  );
  if (process.platform === 'win32') {
    expect(formatResumeCommand('d:\\workspace', 'sess-2', 'D:\\workspace')).toBe('saturn --session sess-2');
    expect(formatResumeCommand('D:\\My Workspace\\app', 'sess-2', 'D:\\workspace')).toBe(
      'saturn -C "D:\\My Workspace\\app" --session sess-2',
    );
  }
});

it('opens a member by its session ID and follows only its events while keeping team approvals visible', async () => {
  submissions = ['/check', null];
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query')
      return {
        id: 'parent',
        member: { id: 'writer', parentSessionId: 'parent', agentSessionId: 'writer-session' },
        latestRun: { id: 'run-1', status: 'running' },
      };
    if (command.type === 'session.history')
      return {
        through: '1',
        messages: [
          { role: 'user', runId: 'run-1', id: 'assignment', position: '1', text: 'Write the README' },
          {
            role: 'user',
            runId: 'run-1',
            id: 'writer-steer',
            position: '2',
            text: 'Add an example',
            steering: true,
          },
        ],
      };
    if (command.type === 'run.query')
      return {
        tools: [
          {
            memberId: 'reviewer',
            call: { id: 'review-call', toolName: 'edit_file' },
            approval: { status: 'pending', request: { approvalId: 'approval-1' } },
          },
        ],
      };
    return {};
  });
  mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
    progress(output, {
      position: '2',
      type: 'message.assistant.added',
      memberId: 'main',
      agentSessionId: 'main-session',
      messageId: 'main-message',
      text: 'main only',
    });
    const event = {
      position: '3',
      type: 'message.assistant.added',
      memberId: 'writer',
      agentSessionId: 'writer-session',
      messageId: 'writer-message',
      text: 'writer only',
    };
    progress(output, event);
    progress(output, event);
    const steering = {
      position: '4',
      type: 'message.user.added',
      memberId: 'writer',
      agentSessionId: 'writer-session',
      messageId: 'writer-steer',
      text: 'Add an example',
      steering: true,
    };
    progress(output, steering);
    progress(output, steering);
    return { cursor: '4', status: 'paused', pauseReason: 'approval' };
  });
  approval.mockResolvedValueOnce('d');
  mocks.slash.mockImplementationOnce(async () => {
    await vi.waitFor(() => expect(approval).toHaveBeenCalled());
    return 'continue';
  });
  await startRepl({ workdir: process.cwd(), sessionId: 'writer-session' });
  expect(mocks.send).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      type: 'session.history',
      sessionId: 'parent',
      agentSessionId: 'writer-session',
    }),
    { signal: expect.any(AbortSignal) },
  );
  expect(prependHistory).toHaveBeenCalledWith([
    { kind: 'user', text: 'Write the README', key: 'message:assignment' },
    { kind: 'user', text: '[steer] Add an example', key: 'message:writer-steer' },
  ]);
  expect(setEntry.mock.calls.filter(([, key]) => key === 'message:writer-steer')).toEqual([
    [{ kind: 'user', text: '[steer] Add an example' }, 'message:writer-steer'],
  ]);
  expect(setEntry.mock.calls.filter(([, key]) => key === 'message:writer-message')).toHaveLength(1);
  expect(setEntry.mock.calls.some(([, key]) => key === 'message:main-message')).toBe(false);
  expect(approval).toHaveBeenCalledWith(
    expect.objectContaining({ memberId: 'reviewer', toolCallId: 'review-call' }),
    expect.any(AbortSignal),
  );
});

it('renders shell exits as command activity and shows stderr for a non-zero exit', () => {
  const event = {
    type: 'tool.call.settled',
    position: '10',
    toolName: 'shell',
    toolTarget: 'Run the checks',
    toolStatus: 'success',
  } as const;
  expect(renderConversationEvent({ ...event, exitCode: 0 })).toMatchObject({
    text: '',
    activity: 'command',
    detail: expect.stringContaining('Run the checks · exit 0'),
  });
  expect(
    renderConversationEvent({
      ...event,
      exitCode: 7,
      toolOutput:
        'Process exit: 7\nOutput truncated (70000 bytes, 3 lines).\nstdout:\nchecking\nstderr:\ncheck failed',
    }),
  ).toMatchObject({
    tone: 'warn',
    text: '› Run the checks · exit 7\n  check failed',
  });
  expect(
    renderConversationEvent({
      ...event,
      toolStatus: 'error',
      exitSignal: 'SIGKILL',
      error: { code: 'TIMEOUT', diagnosticId: 'fixture', message: 'Process timed out' },
    }),
  ).toMatchObject({ tone: 'error', text: '✕ shell · 工具执行超时' });
});

it('deduplicates toolCallId to a single slot and distinguishes non-zero command exit (warn) from true tool errors (error)', async () => {
  // Unit checks on renderConversationEvent 3-tier classification
  const nonZeroCmd = renderConversationEvent({
    type: 'tool.call.settled',
    position: '10',
    toolCallId: 'tc-cmd-1',
    toolName: 'run_process',
    toolTarget: 'pnpm test',
    toolStatus: 'error',
    exitCode: 1,
    error: {
      code: 'TOOL_EXECUTION_FAILED',
      diagnosticId: 'diag-hidden-123',
      message: 'AssertionError: expected 1 to be 2\n    at stack line 2',
    },
  });
  expect(nonZeroCmd?.tone).toBe('warn');
  expect(nonZeroCmd?.text).toContain('› pnpm test · exit 1');
  expect(nonZeroCmd?.text).toContain('AssertionError: expected 1 to be 2');
  expect(nonZeroCmd?.text).not.toContain('diag-hidden-123');
  expect(nonZeroCmd?.text).not.toContain('tc-cmd-1');

  const trueError = renderConversationEvent({
    type: 'tool.call.settled',
    position: '11',
    toolCallId: 'tc-err-1',
    toolName: 'edit_file',
    toolStatus: 'denied',
    error: {
      code: 'POLICY_DENIED',
      diagnosticId: 'diag-secret-999',
      message: '{"raw":"json"} permission denied',
    },
  });
  expect(trueError?.tone).toBe('error');
  expect(trueError?.text).toBe('✕ edit_file · 权限策略拒绝了这项操作');
  expect(trueError?.text).not.toContain('diag-secret-999');
  expect(trueError?.text).not.toContain('tc-err-1');
  expect(trueError?.text).not.toContain('{"raw":"json"}');
  expect(trueError?.detail).toContain('POLICY_DENIED');

  for (const code of ['PERMISSION_DENIED', 'POLICY_DENIED']) {
    const denied = (message: string) =>
      renderConversationEvent({
        type: 'tool.call.settled',
        position: '12',
        toolCallId: 'tc-denied',
        toolName: 'spawn_team',
        toolStatus: 'denied',
        error: { code, diagnosticId: 'diag-hidden', message },
      })?.text;
    expect(denied('\x1b[31mWorker quota reached (4/4)\x1b[0m diagnosticId=hidden\nstack')).toBe(
      '✕ spawn_team · 策略拒绝 · Worker quota reached (4/4)',
    );
    for (const message of ['', 'Permission denied', 'Authorization: Bearer example', 'api_key=test'])
      expect(denied(message)).toBe('✕ spawn_team · 权限策略拒绝了这项操作');
  }

  // Integration check in startRepl: failed + settled for the same toolCallId overwrite one slot
  submissions = ['task', null];
  mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
    progress(output, {
      position: '20',
      type: 'tool.call.failed',
      toolCallId: 'call-dup-1',
      toolName: 'edit_file',
      error: { code: 'TOOL_TIMEOUT', diagnosticId: 'diag-1', message: 'timed out' },
    });
    progress(output, {
      position: '21',
      type: 'tool.call.settled',
      toolCallId: 'call-dup-1',
      toolName: 'edit_file',
      toolStatus: 'error',
      error: { code: 'TOOL_TIMEOUT', diagnosticId: 'diag-1', message: 'timed out' },
    });
    progress(output, {
      position: '22',
      type: 'tool.call.settled',
      toolCallId: 'call-cmd-1',
      toolName: 'run_readonly_command',
      toolTarget: 'rg foo',
      toolStatus: 'error',
      exitCode: 1,
    });
    return { cursor: '22', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
  const dupCalls = setEntry.mock.calls.filter(([, key]) => key === 'tool:run-1:call-dup-1');
  expect(dupCalls.length).toBeGreaterThanOrEqual(1);
  // Final entry for call-dup-1 uses the settled true-error format (red tone)
  const finalDup = dupCalls.at(-1)?.[0] as { kind: string; tone?: string; text: string };
  expect(finalDup.kind).toBe('error');
  expect(finalDup.tone).toBe('error');
  expect(finalDup.text).toContain('✕ edit_file');
  // Non-zero command uses kind='tool' and tone='warn' (NOT red error)
  const cmdCall = setEntry.mock.calls.find(([, key]) => key === 'tool:run-1:call-cmd-1')?.[0] as {
    kind: string;
    tone?: string;
    text: string;
  };
  expect(cmdCall.kind).toBe('tool');
  expect(cmdCall.tone).toBe('warn');
  expect(cmdCall.text).toContain('› rg foo · exit 1');
});

it('switches active satellite view via tui.onSelectSatellite and returns to main', async () => {
  submissions = ['task', '/check', null];
  const navigated: string[] = [];
  mocks.attach.mockImplementationOnce(async () => ({ cursor: '1', status: 'completed' }));
  mocks.slash.mockImplementation(async (line, state) => {
    if (line === '/check') {
      expect(selectSatelliteHandler).toBeDefined();
      selectSatelliteHandler!('reviewer');
      await vi.waitFor(() => expect(navigated).toContain('/team run-1 --member reviewer'));
      await new Promise((r) => setTimeout(r, 0));
      state.member = { id: 'reviewer', parentSessionId: 'session', agentSessionId: 'reviewer-as' };
      selectSatelliteHandler!('main');
      await vi.waitFor(() => expect(navigated).toContain('/session session'));
      return 'continue';
    }
    navigated.push(line);
    return 'continue';
  });
  await startRepl({ workdir: process.cwd() });
  expect(navigated).toEqual(['/team run-1 --member reviewer', '/session session']);
});

it('publishes a Board link outside the transcript and keeps the parent URL while viewing members', async () => {
  const boardUrl = 'http://localhost:4000/';
  const main = 'main-session';
  const member = { id: 'reviewer', parentSessionId: main, agentSessionId: 'reviewer-session' };
  mocks.ensureHost.mockResolvedValue({ owned: false, status: hostStatusFixture({ boardUrl }) });
  submissions = ['/check', null];
  mocks.slash.mockImplementationOnce(async (_line, state, hooks) => {
    expect(model.boardUrl).toBe(boardUrl);
    for (const current of [main, member.agentSessionId, main, member.agentSessionId, main, 'second']) {
      state.sessionId = current;
      state.member = current === member.agentSessionId ? member : undefined;
      await hooks.onSessionChanged?.({ id: current, ...(state.member ? { member: state.member } : {}) });
      expect(model.boardUrl).toBe(`${boardUrl}?session=${state.member?.parentSessionId ?? current}`);
    }
    return 'continue';
  });

  await startRepl({ workdir: process.cwd() });
  expect(appendEntry.mock.calls.some(([, text]) => String(text).startsWith('Board:'))).toBe(false);
});

it('publishes a late Board from host.status without adding a transcript entry', async () => {
  const boardUrl = 'http://localhost:4000/';
  const pending = hostStatusFixture({ boardPending: true });
  mocks.ensureHost.mockResolvedValue({ owned: false, status: pending });
  mocks.send.mockResolvedValue(hostStatusFixture({ boardUrl, boardPending: false }));
  submissions = ['/check', null];
  mocks.slash.mockImplementationOnce(async () => {
    expect(model.boardUrl).toBeUndefined();
    vi.advanceTimersByTime(4000);
    await vi.waitFor(() => expect(model.boardUrl).toBe(boardUrl));
    return 'continue';
  });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await startRepl({ workdir: process.cwd() });
    expect(appendEntry.mock.calls.some(([, text]) => String(text).startsWith('Board:'))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps usage telemetry with its own member across navigation and partial progress pages', async () => {
  const member = { id: 'reviewer', parentSessionId: 'session', agentSessionId: 'reviewer-session' };
  mocks.slash.mockImplementation(async (_line, state, hooks) => {
    state.sessionId = member.agentSessionId;
    state.member = member;
    hooks.onSessionChanged?.({ id: member.agentSessionId, member });
    return 'continue';
  });

  const footers: string[] = [];
  const captureFooter = () => {
    const { lines } = renderOrbitalFrame({ ...model, showDetails: true }, 120, 18);
    footers.push(lines.find((line) => line.includes('CTX ') && line.includes('CACHE ')) ?? '');
  };
  const main = {
    memberId: 'main',
    agentSessionId: 'main-session',
    phase: 'idle',
    stepCount: 1,
    contextWindow: 20_000,
    lastInputTokens: 6_000,
    lastOutputTokens: 4_000,
    lastCachedInputTokens: 4_500,
    outputTokensPerSec: 37,
  } as const;
  const reviewer = {
    memberId: member.id,
    agentSessionId: member.agentSessionId,
    phase: 'idle',
    stepCount: 1,
    contextWindow: 10_000,
  } as const;
  mocks.attach.mockImplementationOnce(async (_root, _options, output) => {
    output({ ok: true, type: 'progress', result: { cursor: '1', liveAgents: { main, reviewer } } });
    captureFooter();

    selectSatelliteHandler!('reviewer');
    await vi.waitFor(() => {
      expect(model.teamMember).toBe('reviewer');
      expect(model.statusHint).toBeUndefined();
    });
    captureFooter();

    output({
      ok: true,
      type: 'progress',
      result: {
        cursor: '2',
        liveAgents: { main, reviewer },
        telemetry: {
          reviewer: {
            contextWindow: 50_000,
            lastInputTokens: 1_500,
            lastOutputTokens: 500,
            outputTokensPerSec: 11,
          },
        },
      },
    });
    captureFooter();

    output({ ok: true, type: 'progress', result: { cursor: '3', liveAgents: { main } } });
    captureFooter();
    return { cursor: '3', status: 'completed' };
  });
  await startRepl({ workdir: process.cwd() });
  expect(footers).toHaveLength(4);
  expect(footers[0]).toContain('50%');
  expect(footers[0]).toContain('37 t/s');
  expect(footers[1]).toContain('TPS --');
  expect(footers[1]).not.toContain('CACHE ▓');
  expect(footers[2]).toContain('20%');
  expect(footers[2]).toContain('11 t/s');
  expect(footers[3]).toBe(footers[2]);
});

it('starts Host with the requested default and switches an existing session live via /mode', async () => {
  const defaultMode = {
    ref: 'default@1',
    displayName: '通用开发模式',
    description: 'Default mode',
  };
  const securityMode = {
    ref: 'security@1',
    displayName: '通用安全任务模式',
    description: 'Security mode',
  };
  const availableModes = [defaultMode, securityMode];

  mocks.ensureHost.mockResolvedValueOnce({
    owned: true,
    status: hostStatusFixture({
      epoch: 1,
      workspaceTools: true,
      activeMode: defaultMode,
      availableModes,
    }),
    stop: vi.fn(),
  });
  mocks.send.mockImplementation(async (_workdir, command) => {
    if (command.type === 'session.mode.select')
      return { sessionId: 'sess-preserved', mode: securityMode, cursor: '1' };
    return undefined;
  });

  await withTempSaturnHome('saturn-repl-mode-', async () => {
    const actualSlash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
    mocks.slash.mockImplementation(async (line, state, hooks) => {
      state.sessionId ??= 'sess-preserved';
      return actualSlash.handleSlashCommand(line, state, hooks);
    });

    submissions = ['/mode security', null];
    await startRepl({ workdir: process.cwd(), modeRef: 'default' });

    expect(mocks.ensureHost).toHaveBeenCalledWith(
      process.cwd(),
      { mode: 'default', detach: true, onStartupPreview: expect.any(Function) },
      expect.any(AbortSignal),
    );
    expect(mocks.restartHost).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledWith(process.cwd(), {
      type: 'session.mode.select',
      sessionId: 'sess-preserved',
      modeRef: 'security',
    });
    expect(model.activeMode).toEqual(securityMode);
    expect(model.modeRef).toBe('security@1');
    expect(renderOrbitalFrame(model, 120, 25).lines.join('\n')).toContain('通用安全任务模式 (security@1)');
  });
});

async function runPipedInput(commands: readonly string[], modeRef?: string): Promise<string> {
  const input = new PassThrough();
  const stdinMock = vi
    .spyOn(process, 'stdin', 'get')
    .mockReturnValue(input as unknown as typeof process.stdin);
  const stdoutMock = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    input.write(commands.join('\n') + '\n');
    await startRepl({ workdir: process.cwd(), modeRef });
    return stdoutMock.mock.calls.map(([chunk]) => String(chunk)).join('');
  } finally {
    stdinMock.mockRestore();
    stdoutMock.mockRestore();
    input.destroy();
  }
}

it.each(
  (['TTY', 'piped'] as const).flatMap((kind) =>
    (['completed', 'failed', 'cancelled'] as const).map((status) => ({ kind, status })),
  ),
)('reports time through a $status run in $kind', async ({ kind, status }) => {
  mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
    for (const event of [
      { type: 'run.started', position: '1', occurredAt: '2026-11-25T00:00:00Z' },
      { type: 'run.paused', position: '2', occurredAt: '2026-11-25T00:00:04Z' },
      { type: `run.${status}`, position: '3', occurredAt: '2026-11-25T00:00:08Z' },
      { type: 'agent_session.archived', position: '4', occurredAt: '2026-11-25T00:00:12Z' },
    ])
      progress(output, event);
    return { cursor: '4', status };
  });
  mocks.slash.mockResolvedValueOnce('exit');

  if (kind === 'piped') {
    const rendered = await runPipedInput(['task', '/exit']);
    expect(rendered.match(/任务用时 [^\n]+/g)).toEqual(['任务用时 8s']);
  } else {
    submissions = ['task', '/exit'];
    await startRepl({ workdir: process.cwd() });
    expect(setEntry.mock.calls.filter(([, key]) => key === 'duration:run-1')).toEqual([
      [{ kind: 'system', text: '任务用时 8s' }, 'duration:run-1'],
    ]);
  }
});

it.each(['TTY', 'piped'] as const)('resumes from the paused cursor after approval in %s', async (kind) => {
  const message = { type: 'message.assistant.added', memberId: 'main' } as const;
  const pending = {
    approvalId: 'approval-1',
    toolCallId: 'call-1',
    turnId: 'turn-1',
    toolName: 'edit_file',
    resources: ['notes.txt'],
    expiresAt: '2026-11-25T00:00:00.000Z',
    reason: 'Allow edit',
  };
  const lastMessage = '9007199254740995';
  const pausedAt = '9007199254740996';
  const completedAt = '9007199254740997';
  mocks.attach
    .mockImplementationOnce(async (_root, _args, output) => {
      progress(output, { ...message, position: lastMessage, messageId: 'first', text: 'Before approval' });
      output({
        ok: true,
        type: 'progress',
        result: { cursor: pausedAt, status: 'paused', pendingApprovals: [pending], events: [] },
      });
      return { cursor: pausedAt, status: 'paused', pauseReason: 'approval' };
    })
    .mockImplementationOnce(async (_root, _args, output) => {
      progress(output, { ...message, position: lastMessage, messageId: 'replay', text: 'Replayed message' });
      progress(output, { ...message, position: completedAt, messageId: 'last', text: 'After approval' });
      return { cursor: completedAt, status: 'completed' };
    });
  const latestCursor = vi.fn();
  mocks.slash.mockImplementationOnce(async (_line, state) => {
    latestCursor(state.runCursors.get('run-1'));
    return 'exit';
  });

  let rendered: string;
  if (kind === 'piped') {
    rendered = await runPipedInput(['task', 'y', '/exit']);
  } else {
    approval.mockResolvedValueOnce('y');
    submissions = ['task', '/exit'];
    await startRepl({ workdir: process.cwd() });
    rendered = setEntry.mock.calls.map(([entry]) => entry.text).join('\n');
  }

  const requests = mocks.attach.mock.calls.map(([, args]) => args);
  expect(requests.map(({ values }) => values.after)).toEqual(['0', pausedAt]);
  expect(requests.map(({ interactiveProgress }) => interactiveProgress)).toEqual(
    kind === 'TTY' ? [true, true] : [undefined, undefined],
  );
  expect(latestCursor).toHaveBeenCalledExactlyOnceWith(completedAt);
  expect(
    mocks.send.mock.calls.filter(([, command]) => command.type === 'tool.approval.resolve'),
  ).toHaveLength(1);
  expect(rendered).toContain('Before approval');
  expect(rendered).toContain('After approval');
  expect(rendered).not.toContain('Replayed message');
});

it.each(['TTY', 'piped'] as const)(
  'reuses the last accepted launch options after a failed switch in %s',
  async (kind) => {
    const startupHost = { owned: false, status: hostStatusFixture({ epoch: 1, workspaceTools: true }) };
    const replacement = { owned: false, status: hostStatusFixture({ epoch: 2, workspaceTools: true }) };
    mocks.ensureHost.mockResolvedValueOnce(startupHost).mockResolvedValueOnce(replacement);
    mocks.restartHost.mockRejectedValueOnce(new Error('Replacement did not start'));
    mocks.attach.mockResolvedValueOnce({ cursor: '1', status: 'completed' });
    mocks.slash
      .mockImplementationOnce(async (_line, _state, hooks) => {
        await hooks.switchMode('alternate@1');
        return 'continue';
      })
      .mockResolvedValueOnce('exit');

    const commands = ['/mode alternate', 'next task', '/exit'];
    if (kind === 'piped') {
      mocks.send.mockRejectedValueOnce(new CliError('HOST_UNAVAILABLE'));
      await runPipedInput(commands, 'default');
    } else {
      submissions = commands;
      await startRepl({ workdir: process.cwd(), modeRef: 'default' });
    }

    const detach = { detach: true };
    expect(mocks.restartHost).toHaveBeenCalledExactlyOnceWith(process.cwd(), startupHost, {
      mode: 'alternate@1',
      ...detach,
    });
    expect(mocks.ensureHost).toHaveBeenNthCalledWith(
      2,
      process.cwd(),
      { mode: 'default', ...detach },
      ...(kind === 'TTY' ? [expect.any(AbortSignal)] : []),
    );
    expect(mocks.attach).toHaveBeenCalledTimes(1);
  },
);

it('uses the replacement Host mode after reloading configuration in the piped REPL', async () => {
  const previousMode = { ref: 'default@1', displayName: 'Default', description: '' };
  const activeMode = { ref: 'alternate@1', displayName: 'Alternate', description: '' };
  const startupHost = {
    owned: false,
    status: hostStatusFixture({ epoch: 1, workspaceTools: true, activeMode: previousMode }),
  };
  const replacement = {
    owned: false,
    status: hostStatusFixture({ epoch: 2, workspaceTools: true, activeMode }),
  };
  const modeAfterReload = vi.fn();
  mocks.ensureHost.mockResolvedValueOnce(startupHost);
  mocks.restartHost.mockResolvedValueOnce(replacement);
  mocks.slash.mockImplementationOnce(async (_line, state, hooks) => {
    await hooks.restartHost();
    modeAfterReload(state.activeMode, state.modeRef);
    return 'exit';
  });

  await runPipedInput(['/mcp trust']);

  expect(mocks.restartHost).toHaveBeenCalledExactlyOnceWith(process.cwd(), startupHost, { detach: true });
  expect(modeAfterReload).toHaveBeenCalledExactlyOnceWith(activeMode, activeMode.ref);
});

it('launches a new Host for the first submission after shutting down the startup Host', async () => {
  const startupHost = {
    owned: true,
    status: hostStatusFixture({ epoch: 1, workspaceTools: true }),
    stop: vi.fn(),
  };
  const replacement = {
    owned: true,
    status: hostStatusFixture({ epoch: 2, workspaceTools: true }),
    stop: vi.fn(),
  };
  mocks.ensureHost.mockResolvedValueOnce(startupHost).mockResolvedValueOnce(replacement);
  mocks.attach.mockResolvedValueOnce({ cursor: '1', status: 'completed' });
  const { handleSlashCommand } =
    await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.slash.mockImplementationOnce(handleSlashCommand);
  submissions = ['/shutdown', 'next task', null];

  await startRepl({ workdir: process.cwd() });

  expect(mocks.stopHost).toHaveBeenCalledExactlyOnceWith(process.cwd(), startupHost);
  expect(mocks.ensureHost).toHaveBeenCalledTimes(2);
  expect(mocks.attach).toHaveBeenCalledTimes(1);
  expect(replacement.stop).not.toHaveBeenCalled();
});

it('retries a failed startup for a command already waiting for Host', async () => {
  let failStartup!: () => void;
  const startup = new Promise<ManagedHost>((_resolve, reject) => {
    failStartup = () => reject(new Error('Startup failed'));
  });
  const replacement = { owned: false, status: hostStatusFixture({ epoch: 2, workspaceTools: true }) };
  const commandHost = vi.fn();
  mocks.ensureHost.mockReturnValueOnce(startup).mockResolvedValueOnce(replacement);
  mocks.slash.mockImplementationOnce(async (_line, _state, hooks) => {
    const connected = hooks.ensureConnected();
    failStartup();
    commandHost(await connected);
    return 'exit';
  });
  submissions = ['/config check', null];

  await startRepl({ workdir: process.cwd() });

  expect(mocks.ensureHost).toHaveBeenCalledTimes(2);
  expect(commandHost).toHaveBeenCalledExactlyOnceWith(replacement);
  expect(appendEntry).toHaveBeenCalledWith('error', 'Error: Startup failed');
  expect(model.hostPhase).toBe('attached');
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it('shows and clears the resume wait, reporting a failed launch once without retrying it', async () => {
  const launch = deferred<ManagedHost>();
  mocks.ensureHost.mockReturnValueOnce(launch.promise);
  const slash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.slash.mockImplementationOnce(slash.handleSlashCommand);
  submissions = ['/resume explicit-id', null];
  const done = startRepl({ workdir: process.cwd() });
  try {
    await vi.waitFor(() => expect(model.statusHint).toBe('正在启动 Saturn，随后恢复会话'));
  } finally {
    launch.reject(new Error('Startup failed'));
    await done;
  }
  expect(model.statusHint).toBeUndefined();
  expect(appendEntry.mock.calls.filter(([kind]) => kind === 'error')).toEqual([
    ['error', 'Error: Startup failed'],
  ]);
  expect(mocks.ensureHost).toHaveBeenCalledOnce();
  expect(mocks.send).not.toHaveBeenCalled();
});

it('waits for the restored session summary before routing a cold bare /resume to its paused run', async () => {
  const launch = deferred<ManagedHost>();
  const summary = deferred<{ id: string; latestRun: { id: string; status: string } }>();
  const history = deferred<{ through: string; messages: [] }>();
  mocks.ensureHost.mockReturnValueOnce(launch.promise);
  const slash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.slash.mockImplementationOnce(slash.handleSlashCommand);
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query') return summary.promise;
    if (command.type === 'session.history') return history.promise;
    if (command.type === 'run.resume') return { runId: 'paused-run' };
    return hostStatusFixture({});
  });
  mocks.attach.mockResolvedValueOnce({ cursor: '1', status: 'completed' });
  submissions = ['/resume', null];
  const done = startRepl({ workdir: process.cwd(), sessionId: 'saved' });
  try {
    await vi.waitFor(() => expect(promptResumeSession).toHaveBeenCalledOnce());
    launch.resolve({ owned: false, status: hostStatusFixture({}) });
    await vi.waitFor(() =>
      expect(mocks.send.mock.calls.some(([, cmd]) => cmd.type === 'session.query')).toBe(true),
    );
    summary.resolve({ id: 'saved', latestRun: { id: 'paused-run', status: 'paused' } });
    await vi.waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith(process.cwd(), { type: 'run.resume', runId: 'paused-run' }),
    );
  } finally {
    launch.resolve({ owned: false, status: hostStatusFixture({}) });
    summary.resolve({ id: 'saved', latestRun: { id: 'paused-run', status: 'paused' } });
    history.resolve({ through: '0', messages: [] });
    await done;
  }
  expect(mocks.send).toHaveBeenCalledWith(process.cwd(), { type: 'run.resume', runId: 'paused-run' });
  expect(mocks.send.mock.calls.some(([, cmd]) => cmd.type === 'session.list')).toBe(false);
});

it('returns from a cold resume picker on cancellation while the shared Host continues to start', async () => {
  const launch = deferred<ManagedHost>();
  const nextSlash = deferred<void>();
  const picker = new AbortController();
  const slash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.ensureHost.mockReturnValueOnce(launch.promise);
  promptResumeSession.mockImplementationOnce(async (load) => {
    try {
      await load(picker.signal);
      throw new Error('The picker finished before cancellation');
    } catch (error) {
      if (error !== picker.signal.reason) throw error;
      return null;
    }
  });
  const next = vi.fn(async () => {
    await nextSlash.promise;
    return 'continue';
  });
  mocks.slash.mockImplementationOnce(slash.handleSlashCommand).mockImplementationOnce(next);
  submissions = ['/resume', '/help', null];
  const done = startRepl({ workdir: process.cwd(), sessionId: 'saved' });
  try {
    await vi.waitFor(() => expect(promptResumeSession).toHaveBeenCalledOnce());
    picker.abort();
    await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
    launch.resolve({ owned: false, status: hostStatusFixture({}) });
    await vi.waitFor(() => expect(model.hostPhase).toBe('attached'));
    expect(mocks.ensureHost).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls.some(([, command]) => command.type === 'session.list')).toBe(false);
  } finally {
    launch.resolve({ owned: false, status: hostStatusFixture({}) });
    nextSlash.resolve();
    await done;
  }
});

it('leaves inherited reasoning defaults for the Host to resolve at submission', async () => {
  mocks.ensureHost.mockResolvedValueOnce({
    owned: true,
    status: hostStatusFixture({
      epoch: 1,
      workspaceTools: true,
      defaultProfile: 'p1',
      profiles: [{ name: 'p1', modelId: 'gpt-5', ready: true, reasoningModel: true }],
      runDefaults: {
        permissionMode: 'strict',
        reasoningEffort: 'medium',
        workerReasoningEffort: 'low',
        modeRef: 'default@1',
      },
    }),
    stop: vi.fn(),
  });
  mocks.attach.mockResolvedValueOnce({ cursor: '1', status: 'completed' });
  submissions = ['hello defaults', null];
  await startRepl({ workdir: process.cwd() });

  const submitCall = mocks.send.mock.calls.find(
    ([, command]) => (command as { type?: string }).type === 'run.submit',
  );
  expect(submitCall?.[1]).toMatchObject({
    type: 'run.submit',
    input: {
      permissionMode: 'strict',
      config: {
        streamText: true,
      },
    },
  });
  expect(submitCall?.[1].input.config).not.toHaveProperty('responses');
  expect(submitCall?.[1].input.config).not.toHaveProperty('workerReasoningEffort');
});

it('sends reasoning explicitly selected in the session', async () => {
  await withTempSaturnHome('saturn-repl-effort-', async () => {
    const { handleSlashCommand } =
      await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
    mocks.slash.mockImplementationOnce(handleSlashCommand).mockImplementationOnce(handleSlashCommand);
    mocks.ensureHost.mockResolvedValue({
      owned: false,
      status: hostStatusFixture({
        defaultProfile: 'p1',
        profiles: [{ name: 'p1', ready: true, reasoningModel: true, reasoningEfforts: ['low', 'medium'] }],
      }),
    });
    mocks.attach.mockResolvedValueOnce({ cursor: '1', status: 'completed' });
    submissions = ['/effort off', '/effort worker medium', 'use explicit reasoning', null];
    await startRepl({ workdir: process.cwd() });
    const submission = mocks.send.mock.calls.find(([, command]) => command.type === 'run.submit')?.[1];
    expect(submission).toMatchObject({
      input: { config: { responses: { storage: 'local_stateless' }, workerReasoningEffort: 'medium' } },
    });
    expect(submission).toHaveProperty('input.config.responses.reasoning.effort', 'off');
  });
});

it('lets the Host resolve reasoning after choosing default in the model effort picker', async () => {
  await withTempSaturnHome('saturn-repl-model-', async () => {
    const actualSlash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
    mocks.slash.mockImplementationOnce(actualSlash.handleSlashCommand);
    mocks.ensureHost.mockResolvedValue({
      owned: false,
      status: hostStatusFixture({
        defaultProfile: 'p1',
        runDefaults: { reasoningEffort: 'medium' },
        profiles: [
          { name: 'p1', reasoningEffort: 'medium', ready: true },
          {
            name: 'p2',
            reasoningModel: true,
            ready: true,
            reasoningEfforts: ['low', 'medium'],
            reasoningEffort: 'medium',
            defaultReasoningEffort: 'low',
          },
        ],
      }),
    });
    promptChoice.mockResolvedValueOnce('p2').mockResolvedValueOnce('default');
    mocks.attach.mockResolvedValueOnce({ cursor: '1', status: 'completed' });
    submissions = ['/model', 'use the model default', null];
    await startRepl({ workdir: process.cwd() });
    expect(promptChoice).toHaveBeenCalledTimes(2);
    expect(mocks.send.mock.calls.find(([, command]) => command.type === 'run.submit')?.[1]).toMatchObject({
      input: { profile: 'p2', config: expect.not.objectContaining({ responses: expect.anything() }) },
    });
  });
});

it('runs the status commands and restarts after MCP auth without leaving the TUI', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'saturn-repl-mcp-'));
  vi.stubEnv('SATURN_HOME', home);
  try {
    const configPath = path.join(home, 'config.toml');
    await writeFile(
      configPath,
      'version = 1\n[mcp_servers.fixture]\ntransport = "http"\nurl = "https://example.invalid/mcp"\n',
    );
    const actualSlash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
    const commands = ['/mcp', '/config', '/skill', '/sandbox', '/mcp auth fixture'];
    for (const command of commands) {
      mocks.slash.mockImplementationOnce(async (input, state, hooks) => {
        expect(input).toBe(command);
        expect(leaveTui).not.toHaveBeenCalled();
        return actualSlash.handleSlashCommand(input, state, hooks);
      });
    }
    const status = hostStatusFixture({
      discoveredSkills: [],
      sandbox: {
        backend: 'host',
        scope: 'none',
        state: 'disabled',
        activeContainers: 0,
        fallbackActive: false,
      },
      mcpServers: [{ id: 'fixture', scope: 'user', discovery: 'auth_required', toolCount: 0 }],
    });
    mocks.ensureHost.mockResolvedValueOnce({ owned: false, status });
    mocks.send.mockResolvedValue(status);
    const token = 'fixture-secret-from-overlay';
    promptSecret.mockImplementationOnce(async () => {
      expect(leaveTui).not.toHaveBeenCalled();
      return token;
    });
    mocks.restartHost.mockImplementationOnce(async () => {
      expect(leaveTui).not.toHaveBeenCalled();
      expect(await readFile(configPath, 'utf8')).toContain(`Bearer ${token}`);
      return {
        owned: false,
        status: hostStatusFixture({
          epoch: 2,
          mcpServers: [{ id: 'fixture', scope: 'user', discovery: 'ready', toolCount: 2 }],
        }),
      };
    });
    submissions = [...commands, null];
    await startRepl({ workdir: home });
    expect(promptSecret).toHaveBeenCalledExactlyOnceWith('fixture [user] Bearer Token: ');
    expect(enterTui).toHaveBeenCalledOnce();
    expect(leaveTui).toHaveBeenCalledOnce();
    for (const output of [
      'MCP servers:',
      '当前设置',
      'Discovered skills:',
      'Sandbox: host',
      'fixture (http) · ready · 2 tools',
    ]) {
      expect(appendEntry).toHaveBeenCalledWith('system', expect.stringContaining(output));
    }
    expect(JSON.stringify(appendEntry.mock.calls)).not.toContain(token);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it('refreshes sandbox.activeContainers via host.status during active runs and returns to 0 on teardown', async () => {
  const dockerSandbox = (activeContainers: number) => ({
    backend: 'docker' as const,
    scope: 'per_run_and_worker' as const,
    state: 'ready' as const,
    activeContainers,
    fallbackActive: false,
  });
  let hostContainers = 0;
  mocks.ensureHost.mockResolvedValueOnce({
    owned: true,
    status: hostStatusFixture({
      epoch: 1,
      workspaceTools: true,
      sandbox: dockerSandbox(0),
    }),
    stop: vi.fn(),
  });
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'run.submit') return { runId: 'run-sb' };
    if (command.type === 'session.query') return { id: command.sessionId, runCount: 1, turnCount: 1 };
    if (command.type === 'session.history') return { through: '0', messages: [] };
    if (command.type === 'host.status')
      return hostStatusFixture({ epoch: 1, workspaceTools: true, sandbox: dockerSandbox(hostContainers) });
    return { workspaceTools: true };
  });
  mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
    hostContainers = 1;
    progress(output, { position: '1', type: 'run.started' });
    await vi.waitFor(() => expect(model.sandbox?.activeContainers).toBe(1));
    expect(renderOrbitalFrame({ ...model, showSidebar: true }, 120, 22).lines.join('\n')).toContain(
      'docker · 1 container',
    );

    hostContainers = 2;
    progress(output, { position: '2', type: 'turn.started', memberId: 'worker-1' });
    await vi.waitFor(() => expect(model.sandbox?.activeContainers).toBe(2));
    expect(renderOrbitalFrame({ ...model, showSidebar: true }, 120, 22).lines.join('\n')).toContain(
      'docker · 2 containers',
    );

    hostContainers = 0;
    return { cursor: '2', status: 'completed' };
  });

  submissions = ['sandbox task', null];
  await startRepl({ workdir: process.cwd() });
  expect(model.sandbox?.activeContainers).toBe(0);
  expect(renderOrbitalFrame({ ...model, showSidebar: true }, 120, 22).lines.join('\n')).toContain(
    'docker · 0 containers',
  );
});

it('replays ledger, skill, and web blocks uniformly in subagent history without switching noise', async () => {
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query') {
      return {
        id: 'parent',
        member: { id: 'worker-1', parentSessionId: 'parent', agentSessionId: 'worker-sess' },
        latestRun: { id: 'run-1', status: 'completed' },
      };
    }
    if (command.type === 'session.history') {
      return {
        through: '5',
        messages: [
          {
            id: 't1',
            runId: 'run-1',
            position: '1',
            role: 'tool',
            toolCallId: 'c1',
            toolName: 'security_record_fact',
            toolStatus: 'success',
            toolData: { id: 'F-9', category: 'auth' },
            toolOutput: '{"id":"F-9"}',
            text: 'security_record_fact · success',
          },
          {
            id: 't2',
            runId: 'run-1',
            position: '2',
            role: 'tool',
            toolCallId: 'c2',
            toolName: 'skill',
            toolStatus: 'success',
            toolArguments: JSON.stringify({ action: 'load', skill: 'ssrf-check' }),
            toolOutput: '# SSRF',
            text: 'skill · success',
          },
          {
            id: 't3',
            runId: 'run-1',
            position: '3',
            role: 'tool',
            toolCallId: 'c3',
            toolName: 'web_search',
            toolStatus: 'success',
            toolArguments: JSON.stringify({ query: 'oauth pkce' }),
            toolData: { count: 4 },
            toolOutput: '[{"url":"https://a.test"}]',
            text: 'web_search · success',
          },
          {
            id: 't4',
            runId: 'run-1',
            position: '4',
            role: 'tool',
            toolCallId: 'c4',
            toolName: 'web_fetch',
            toolStatus: 'error',
            toolArguments: JSON.stringify({ url: 'https://api.example.test/v1' }),
            error: { code: 'WEB_FETCH_FAILED', message: 'HTTP 403' },
            text: 'web_fetch · WEB_FETCH_FAILED',
          },
        ],
      };
    }
    return { workspaceTools: true };
  });

  submissions = ['/check', null];
  mocks.slash.mockImplementationOnce(async () => {
    await vi.waitFor(() => expect(prependHistory).toHaveBeenCalledTimes(1));
    return 'continue';
  });
  await startRepl({ workdir: process.cwd(), sessionId: 'worker-sess' });

  expect(prependHistory).toHaveBeenCalledWith([
    expect.objectContaining({ kind: 'ledger', text: '◆ LEDGER · 事实已写入 (F-9 · auth)' }),
    expect.objectContaining({ kind: 'skill', text: '◈ SKILL · 已加载 ssrf-check' }),
    expect.objectContaining({ kind: 'web', text: '⊕ SEARCH · oauth pkce (4 条结果)' }),
    expect.objectContaining({ kind: 'web', tone: 'error', text: '✕ FETCH · api.example.test · HTTP 403' }),
  ]);
  expect(appendEntry).not.toHaveBeenCalledWith('system', expect.stringContaining('Switched to session'));
});

it('withdraws keyboard steering before dispatch and never cancels an in-flight Host command', async () => {
  let finish!: () => void;
  mocks.attach.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ cursor: '1', status: 'completed' });
      }),
  );
  const done = startRepl({ workdir: process.cwd() });
  await vi.waitFor(() => expect(finish).toBeDefined());
  try {
    const before = new AbortController();
    before.abort();
    const cancelled = steerHandler!('withdraw', before.signal);
    await expect(cancelled).resolves.toBe(false);
    expect(mocks.send.mock.calls.map(([, command]) => command.type)).not.toContain('run.steer');
    const after = new AbortController();
    const send = mocks.send.getMockImplementation()!;
    mocks.send.mockImplementation(async (root, command, ...rest) => {
      if (command.type === 'run.steer') return { runId: 'run-1', accepted: true };
      if (command.type === 'run.withdraw') return { withdrawn: true };
      return send(root, command, ...rest);
    });
    const recall = await steerHandler!('still pending', new AbortController().signal);
    expect(typeof recall).toBe('function');
    if (typeof recall === 'function') await expect(recall()).resolves.toBe(true);
    const id = mocks.send.mock.calls.find(([, cmd]) => cmd.type === 'run.steer')?.[2]?.commandId;
    expect(id).toBeTruthy();
    expect(mocks.send).toHaveBeenCalledWith(expect.any(String), {
      type: 'run.withdraw',
      runId: 'run-1',
      steeringId: id,
    });
    mocks.send.mockImplementation(async (root, command, ...rest) => {
      if (command.type === 'run.steer') {
        after.abort();
        throw new CliError('HOST_DISCONNECTED');
      }
      return send(root, command, ...rest);
    });
    await expect(steerHandler!('sent', after.signal)).resolves.toBe('unknown');
    expect(after.signal.aborted).toBe(true);
    expect(mocks.send.mock.calls.map(([, command]) => command.type)).not.toContain('run.cancel');
  } finally {
    finish();
    await done;
  }
});

it('cancels the active run via single Esc soft interrupt and drains queued messages in order', async () => {
  const submittedTexts: string[] = [];
  let releaseFirstRun: (() => void) | undefined;
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'run.submit') {
      const idx = submittedTexts.length + 1;
      const text = (command.input as { content: { text: string }[] }).content[0]!.text;
      submittedTexts.push(text);
      return { runId: `run-${idx}` };
    }
    if (command.type === 'session.query') return { id: command.sessionId, runCount: 1, turnCount: 1 };
    if (command.type === 'session.history') return { through: '0', messages: [] };
    return { workspaceTools: true };
  });
  mocks.attach
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirstRun = () => resolve({ cursor: '1', status: 'cancelled' });
        }),
    )
    .mockResolvedValueOnce({ cursor: '2', status: 'completed' });

  submissions = ['first', 'queued-second', null];
  const replDone = startRepl({ workdir: process.cwd() });

  await vi.waitFor(() => expect(submittedTexts).toEqual(['first']));
  expect(interruptHandler).toBeDefined();
  interruptHandler!();
  await vi.waitFor(() =>
    expect(mocks.send).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ type: 'run.cancel', runId: 'run-1' }),
    ),
  );
  releaseFirstRun!();
  await replDone;
  expect(submittedTexts).toEqual(['first', 'queued-second']);
});

it('passes promptResumeSession and paused-run state to /resume in TTY mode', async () => {
  mocks.slash.mockImplementationOnce(async (_line, state, hooks) => {
    expect(hooks.isPausedOrCheckpointedRun?.()).toBe(false);
    const chosen = await hooks.browseResumeSessions?.(async () => ({
      kind: 'page',
      canLoadMore: false,
      sessions: [
        {
          id: 'sess-recent',
          workspaceId: 'ws',
          title: 'Recent',
          status: 'open',
          createdAt: '2026-11-26T10:00:00.000Z',
          updatedAt: '2026-11-26T10:00:00.000Z',
          runCount: 1,
        },
      ],
    }));
    expect(chosen).toEqual({ kind: 'selected', id: 'sess-recent' });
    if (chosen?.kind === 'selected') state.sessionId = chosen.id;
    return 'continue';
  });
  submissions = ['/resume', null];
  await startRepl({ workdir: process.cwd() });
});

it('looks up sessions for /resume after a previously paused Run is cancelled', async () => {
  const slash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.slash.mockImplementation(slash.handleSlashCommand);
  let status = 'paused';
  let finishCancelled: (() => void) | undefined;
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'run.submit') return { runId: 'run-1' };
    if (command.type === 'run.resume') {
      if (status === 'cancelled') throw new CliError('INVALID_TRANSITION');
      status = 'running';
      return { runId: 'run-1' };
    }
    if (command.type === 'run.cancel') {
      status = 'cancelled';
      finishCancelled?.();
      return { runId: 'run-1' };
    }
    if (command.type === 'session.list') return [];
    if (command.type === 'session.query')
      return { id: command.sessionId, runCount: 1, latestRun: { id: 'run-1', status } };
    if (command.type === 'session.history') return { through: '0', messages: [] };
    return { workspaceTools: true };
  });
  mocks.attach
    .mockResolvedValueOnce({ cursor: '1', status: 'paused', pauseReason: 'approval' })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCancelled = () => resolve({ cursor: '2', status: 'cancelled' });
        }),
    );
  submissions = ['task', '/resume', '/resume', null];
  const replDone = startRepl({ workdir: process.cwd() });
  await vi.waitFor(() => expect(finishCancelled).toBeTypeOf('function'));
  interruptHandler!();
  await replDone;
  expect(mocks.send.mock.calls.filter(([, command]) => command.type === 'run.resume')).toHaveLength(1);
  expect(mocks.send).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ type: 'session.list' }),
    { signal: expect.any(AbortSignal) },
  );
  expect(appendEntry).not.toHaveBeenCalledWith('error', expect.stringContaining('INVALID_TRANSITION'));
});

it('shows the cancellation path for a Run blocked by unavailable plugin versions', async () => {
  mocks.attach.mockResolvedValueOnce({
    cursor: '1',
    status: 'paused',
    pauseReason: 'PLUGIN_VERSION_UNAVAILABLE',
  });
  await startRepl({ workdir: process.cwd() });
  expect(setEntry).toHaveBeenCalledWith(
    expect.objectContaining({ detail: expect.stringContaining('/cancel 结束任务') }),
  );
  const frame = renderOrbitalFrame(model, 120, 25).lines.join('\n');
  expect(frame).toContain('/cancel');
  expect(frame).not.toContain('/reconcile');
});

it('stops offering Run resume once /cancel is accepted for a plugin-blocked Run', async () => {
  const slash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.slash.mockImplementation(slash.handleSlashCommand);
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'run.submit' || command.type === 'run.cancel') return { runId: 'run-1' };
    if (command.type === 'session.list') return [];
    if (command.type === 'session.query')
      return { id: command.sessionId, runCount: 1, latestRun: { id: 'run-1', status: 'paused' } };
    if (command.type === 'session.history') return { through: '0', messages: [] };
    return { workspaceTools: true };
  });
  mocks.attach.mockResolvedValueOnce({
    cursor: '1',
    status: 'paused',
    pauseReason: 'PLUGIN_VERSION_UNAVAILABLE',
  });
  submissions = ['task', '/cancel', '/resume', null];
  await startRepl({ workdir: process.cwd() });
  expect(model.pauseReason).toBeUndefined();
  expect(mocks.send.mock.calls.some(([, command]) => command.type === 'run.resume')).toBe(false);
  expect(mocks.send.mock.calls.some(([, command]) => command.type === 'session.list')).toBe(true);
});

it('auto-follows an active running Run when restoring a main session via --session', async () => {
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query') {
      return {
        id: 'main-live',
        runCount: 2,
        turnCount: 3,
        latestRun: { id: 'run-live-1', status: 'running' },
      };
    }
    if (command.type === 'session.history') {
      return { through: '10', messages: [] };
    }
    return { workspaceTools: true };
  });
  mocks.attach.mockResolvedValueOnce({ cursor: '12', status: 'completed' });
  mocks.slash.mockImplementationOnce(async (_line, _state, hooks) => {
    await hooks.ensureConnected();
    await vi.waitFor(() => {
      expect(mocks.attach).toHaveBeenCalledWith(
        process.cwd(),
        expect.objectContaining({ runId: 'run-live-1' }),
        expect.any(Function),
        expect.any(AbortSignal),
      );
    });
    return 'continue';
  });

  submissions = ['/usage', null];
  await startRepl({ workdir: process.cwd(), sessionId: 'main-live' });
  expect(mocks.attach).toHaveBeenCalledTimes(1);
});

it('auto-follows an ordinary paused run when reopening a session and resumes it on natural-language input', async () => {
  const slash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  const originalSend = mocks.send.getMockImplementation()!;
  mocks.send.mockImplementation(async (...args) => {
    const [, command] = args;
    if (command.type === 'session.query')
      return {
        id: command.sessionId,
        latestRun: { id: 'run-1', status: 'paused', pauseReason: 'recovery_review' },
      };
    if (command.type === 'run.query')
      return { runId: 'run-1', status: 'paused', pauseReason: 'recovery_review' };
    if (command.type === 'run.resume') return { runId: 'run-1' };
    return originalSend(...args);
  });
  mocks.attach
    .mockResolvedValueOnce({ cursor: '4', status: 'paused', pauseReason: 'recovery_review' })
    .mockResolvedValueOnce({ cursor: '8', status: 'completed' });
  mocks.slash
    .mockImplementationOnce(async (_line, _state, hooks) => {
      await hooks.ensureConnected();
      await vi.waitFor(() => expect(mocks.attach).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(model.pauseReason).toBe('recovery_review'));
      await vi.waitFor(() => expect(model.activeRun).toBe(false));
      return 'continue';
    })
    .mockImplementationOnce(slash.handleSlashCommand);
  submissions = ['/usage', '请继续', null];
  await startRepl({ workdir: process.cwd(), sessionId: 'saved' });
  expect(mocks.attach.mock.calls.map(([, args]) => [args.runId, args.values.after])).toEqual([
    ['run-1', '0'],
    ['run-1', '4'],
  ]);
  expect(mocks.send.mock.calls.filter(([, command]) => command.type === 'run.resume')).toHaveLength(1);
  expect(mocks.send.mock.calls.some(([, command]) => command.type === 'run.submit')).toBe(false);
});

it('reattaches to the same Run and restores input after a paused Run resumes in another client', async () => {
  const originalSend = mocks.send.getMockImplementation()!;
  let resumed = false;
  mocks.send.mockImplementation(async (...args) => {
    if (args[1].type === 'run.submit' && resumed)
      throw new CliError('SESSION_BUSY', undefined, true, { kind: 'session_busy', activeRunId: 'run-1' });
    return originalSend(...args);
  });
  mocks.attach
    .mockResolvedValueOnce({ cursor: '5', status: 'paused', pauseReason: 'approval' })
    .mockImplementationOnce(async (_root, args) => {
      expect(args).toMatchObject({ runId: 'run-1', values: { after: '5' } });
      expect(restoreInput).toHaveBeenCalledExactlyOnceWith('updated connection');
      expect(model.activeRun).toBe(true);
      return { cursor: '6', status: 'completed' };
    });
  mocks.slash.mockImplementationOnce(async () => {
    resumed = true;
    return 'continue';
  });
  submissions = ['task', '/usage', 'updated connection', null];

  await startRepl({ workdir: process.cwd() });

  expect(mocks.attach).toHaveBeenCalledTimes(2);
  expect(mocks.send.mock.calls.map(([, command]) => command.type)).not.toContain('run.steer');
  expect(mocks.send.mock.calls.map(([, command]) => command.type)).not.toContain('run.resume');
  expect(appendEntry).toHaveBeenCalledWith('system', expect.stringContaining('Ctrl+Enter'));
  expect(appendEntry).not.toHaveBeenCalledWith('error', expect.anything());
});

const pendingOperatorRequest = {
  approvalId: 'operator-request-1',
  toolCallId: 'operator-call-1',
  turnId: 'operator-turn-1',
  toolName: 'ask_operator',
  memberId: 'main',
  expiresAt: '2099-01-01T00:00:00.000Z',
  reason: 'Await input',
  resources: [],
  operator: { kind: 'choice', prompt: 'Which fruit?', options: [{ id: 'pear', label: 'Pear' }] },
} as const;

it('restores the operator request and response instructions when reopening a paused main session', async () => {
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query')
      return {
        id: command.sessionId,
        latestRun: { id: 'paused-run', status: 'paused', pauseReason: 'approval' },
      };
    if (command.type === 'session.history') return { through: '0', messages: [] };
    if (command.type === 'run.progress')
      return { status: 'paused', pauseReason: 'approval', pendingApprovals: [pendingOperatorRequest] };
    return {};
  });
  submissions = ['/usage', null];
  mocks.slash.mockImplementationOnce(async (_line, _state, hooks) => {
    await hooks.ensureConnected();
    await vi.waitFor(() => expect(model.pauseReason).toBe('operator'));
    expect(model.operatorRequests).toEqual([
      expect.objectContaining({ text: expect.stringContaining('Which fruit?\n  pear  Pear') }),
    ]);
    expect(model.operatorRequests?.[0]?.text).toContain('/respond operator-request-1 choice <option>');
    return 'continue';
  });

  await startRepl({ workdir: process.cwd(), sessionId: 'saved-paused' });
  expect(mocks.attach).not.toHaveBeenCalled();
  expect(approval).not.toHaveBeenCalled();
});

it('keeps the original observer across a pause while an immediate operator response is in flight', async () => {
  const original = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.slash.mockImplementationOnce(original.handleSlashCommand);
  const originalSend = mocks.send.getMockImplementation()!;
  let releaseResponse!: () => void;
  const responsePending = new Promise<void>((resolve) => (releaseResponse = resolve));
  mocks.send.mockImplementation(async (...args) => {
    if (args[1].type === 'operator.respond') {
      await responsePending;
      return {
        runId: 'run-1',
        requestId: pendingOperatorRequest.approvalId,
        outcome: 'resolved',
        cursor: '2',
      };
    }
    return originalSend(...args);
  });
  mocks.attach
    .mockImplementationOnce(async (_root, _args, output) => {
      output({
        ok: true,
        type: 'progress',
        result: { cursor: '1', pendingApprovals: [pendingOperatorRequest] },
      });
      expect(model.operatorRequests?.[0]?.text).toContain('operator-request-1');
      immediateHandler!('/respond operator-request-1 choice pear');
      setImmediate(releaseResponse);
      return { cursor: '1', status: 'paused', pauseReason: 'approval' };
    })
    .mockImplementationOnce(async (_root, args, output) => {
      expect(args.values.after).toBe('1');
      expect(model.operatorRequests).toEqual([]);
      output({ ok: true, type: 'progress', result: { cursor: '3', pendingApprovals: [] } });
      return { cursor: '3', status: 'completed' };
    });

  await startRepl({ workdir: process.cwd() });
  expect(mocks.attach).toHaveBeenCalledTimes(2);
  expect(mocks.send.mock.calls.map(([, command]) => command)).toContainEqual({
    type: 'operator.respond',
    runId: 'run-1',
    requestId: 'operator-request-1',
    response: { kind: 'choice', optionId: 'pear' },
  });
  expect(appendEntry).toHaveBeenCalledWith('system', 'Operator response sent · operator-request-1');
});

it.each([false, true])(
  'reconciles a team member during a follow with a concurrent Run pause of %s',
  async (runPauses) => {
    const original = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
    mocks.slash
      .mockImplementationOnce(original.handleSlashCommand)
      .mockImplementationOnce(original.handleSlashCommand);
    const originalSend = mocks.send.getMockImplementation()!;
    let choose!: (selection: string) => void;
    promptChoice.mockImplementationOnce(() => new Promise<string>((resolve) => (choose = resolve)));
    let acknowledge!: () => void;
    const pending = new Promise<void>((resolve) => (acknowledge = resolve));
    mocks.send.mockImplementation(async (...args) => {
      const [, command] = args;
      if (command.type === 'run.query') {
        return {
          runId: command.runId,
          status: 'running',
          tools: [
            {
              call: { id: 'call-worker', toolName: 'write_file' },
              status: 'outcome_unknown',
              memberId: 'workerA',
            },
          ],
        };
      }
      if (command.type === 'tool.reconcile') {
        await pending;
        return { toolCallId: command.toolCallId, cursor: '6' };
      }
      return originalSend(...args);
    });
    const reconciled = (output: (frame: CliOutput) => void) => {
      progress(output, {
        position: '6',
        type: 'tool.call.reconciled',
        toolCallId: 'call-worker',
        memberId: 'workerA',
      });
      expect(model.reconciliationPending).toBe(false);
      return { cursor: '6', status: 'completed' };
    };
    mocks.attach.mockImplementationOnce(async (_root, _args, output) => {
      progress(output, { position: '1', type: 'turn.started', memberId: 'workerA' });
      progress(output, { position: '2', type: 'turn.started', memberId: 'workerB' });
      progress(output, {
        position: '3',
        type: 'tool.call.outcome_unknown',
        toolCallId: 'call-worker',
        memberId: 'workerA',
      });
      progress(output, {
        position: '4',
        type: 'turn.paused',
        reason: 'tool_outcome_unknown',
        memberId: 'workerA',
      });
      expect(model.activeRun).toBe(true);
      expect(model.satellites.find(({ id }) => id === 'workerB')?.status).toBe('running');
      expect(renderOrbitalFrame(model, 100, 22).lines.join('\n')).toContain(
        '/reconcile · 工具操作结果待核对',
      );

      immediateHandler!('/reconcile');
      immediateHandler!('/reconcile');
      await vi.waitFor(() =>
        expect(promptChoice).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ title: '核对工具操作 · workerA / write_file' }),
        ),
      );
      choose('retry');
      await vi.waitFor(() =>
        expect(mocks.send).toHaveBeenCalledWith(
          process.cwd(),
          expect.objectContaining({ type: 'tool.reconcile', toolCallId: 'call-worker' }),
        ),
      );
      if (runPauses) {
        setImmediate(acknowledge);
        return { cursor: '4', status: 'paused', pauseReason: 'tool_outcome_unknown' };
      }
      acknowledge();
      return reconciled(output);
    });
    if (runPauses) {
      mocks.attach.mockImplementationOnce(async (_root, args, output) => {
        expect(args.values.after).toBe('4');
        expect(model.activeRun).toBe(true);
        expect(model.pauseReason).toBeUndefined();
        return reconciled(output);
      });
    }
    await startRepl({ workdir: process.cwd() });
    expect(mocks.attach).toHaveBeenCalledTimes(runPauses ? 2 : 1);
    expect(promptChoice).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls.filter(([, command]) => command.type === 'tool.reconcile')).toHaveLength(1);
  },
);

it('shows detaching immediately and returns to input before background status refresh completes', async () => {
  const originalSend = mocks.send.getMockImplementation()!;
  let refreshOutstanding = false;
  mocks.send.mockImplementation(async (...args) => {
    if (args[1].type === 'session.query' && model.statusHint === undefined && model.activeRun === false) {
      refreshOutstanding = true;
      await new Promise<void>((resolve) =>
        args[2]?.signal?.addEventListener('abort', () => resolve(), { once: true }),
      );
    }
    return originalSend(...args);
  });
  mocks.attach.mockImplementationOnce(async (_root, _args, _output, signal: AbortSignal) => {
    detachHandler!();
    expect(model.detaching).toBe(true);
    expect(signal.aborted).toBe(true);
    return { cursor: '1', detached: true };
  });

  await startRepl({ workdir: process.cwd() });
  expect(refreshOutstanding).toBe(true);
  expect(setEntry).toHaveBeenCalledWith(
    expect.objectContaining({ text: expect.stringContaining('[已分离]') }),
  );
  expect(model.detaching).toBe(false);
});

it('discards a status response from the previous Host after reloading the connection', async () => {
  const sandbox = {
    backend: 'docker' as const,
    scope: 'per_run_and_worker' as const,
    state: 'ready' as const,
    activeContainers: 0,
    fallbackActive: false,
  };
  const previousMode = { ref: 'default@1', displayName: 'Previous', description: '' };
  const nextMode = { ref: 'alternate@1', displayName: 'Replacement', description: '' };
  const previousStatus = hostStatusFixture({
    epoch: 1,
    workspaceTools: true,
    activeMode: previousMode,
    sandbox,
  });
  const nextStatus = hostStatusFixture({ epoch: 2, workspaceTools: true, activeMode: nextMode, sandbox });
  const startupHost = { owned: false, status: previousStatus };
  mocks.ensureHost.mockResolvedValueOnce(startupHost);
  mocks.restartHost.mockResolvedValueOnce({ owned: false, status: nextStatus });
  mocks.attach.mockResolvedValueOnce({ cursor: '1', status: 'completed' });

  let finalStatusStarted!: () => void;
  const statusStarted = new Promise<void>((resolve) => (finalStatusStarted = resolve));
  let releaseStatus!: () => void;
  const oldResponse = new Promise<void>((resolve) => (releaseStatus = resolve));
  let statusRequests = 0;
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'session.query')
      return { id: command.sessionId, latestRun: { id: 'restored-run', status: 'running' } };
    if (command.type === 'session.history') return { through: '1', messages: [] };
    if (command.type === 'host.status') {
      if (++statusRequests === 1) return previousStatus;
      finalStatusStarted();
      await oldResponse;
      return { ...previousStatus, sandbox: { ...sandbox, activeContainers: 7 } };
    }
    return {};
  });
  mocks.slash.mockImplementationOnce(async (_line, _state, hooks) => {
    await statusStarted;
    await hooks.restartHost();
    releaseStatus();
    await new Promise<void>((resolve) => setImmediate(resolve));
    return 'exit';
  });

  submissions = ['/mcp trust', null];
  try {
    await startRepl({ workdir: process.cwd(), sessionId: 'restored-session' });
    expect(mocks.restartHost).toHaveBeenCalledExactlyOnceWith(process.cwd(), startupHost, { detach: true });
    expect.soft(model.activeMode).toEqual(nextMode);
    expect(model.sandbox?.activeContainers).toBe(0);
  } finally {
    releaseStatus();
  }
});

it('keeps the Host epoch and launch options after a failed provider reload and adopts the ready profile on retry', async () => {
  const old = { owned: false, status: hostStatusFixture({ epoch: 1 }) };
  const profile = 'openrouter/new-model';
  const replacement = {
    owned: true,
    status: hostStatusFixture({
      epoch: 2,
      selectedProfile: 'same-binding-alias',
      profiles: [
        { name: 'same-binding-alias', ready: true },
        { name: profile, ready: true },
      ],
    }),
  };
  const state = { workdir: process.cwd(), host: old };
  const connection = createReplHostConnection(state, { taskProfile: 'old-task', detach: true });
  mocks.restartProviderHost
    .mockRejectedValueOnce(new CliError('INVALID_CONFIG'))
    .mockResolvedValueOnce(replacement);

  await expect(connection.reloadProvider(profile)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  expect(state.host).toBe(old);
  await connection.launch();
  expect(mocks.ensureHost).toHaveBeenLastCalledWith(state.workdir, { taskProfile: 'old-task', detach: true });

  await expect(connection.reloadProvider(profile)).resolves.toBe(replacement);
  expect(mocks.restartProviderHost.mock.calls).toEqual([
    [state.workdir, old, { profile, detach: true }],
    [state.workdir, old, { profile, detach: true }],
  ]);
  expect(state.host).toBe(replacement);
  await connection.launch();
  expect(mocks.ensureHost).toHaveBeenLastCalledWith(state.workdir, { profile, detach: true });
});

it('keeps the last Host snapshot in the TUI when provider reload fails', async () => {
  await withTempSaturnHome('saturn-provider-repl-', async (home) => {
    const profile = 'openai/new-model';
    const startupHost = { owned: false, status: hostStatusFixture({ epoch: 1 }) };
    const replacement = {
      owned: true,
      status: hostStatusFixture({
        epoch: 2,
        selectedProfile: profile,
        profiles: [{ name: profile, ready: true }],
      }),
    };
    const reloadError = new CliError('INVALID_CONFIG');
    await writeFile(
      path.join(home, 'config.toml'),
      `version = 1
default_profile = "${profile}"
[providers.openai]
base_url = "https://api.openai.com/v1"
protocol = "openai-responses"
credential_ref = "env:OPENAI_API_KEY"
models = ["new-model"]
`,
    );
    mocks.ensureHost.mockResolvedValueOnce(startupHost);
    mocks.restartProviderHost.mockRejectedValueOnce(reloadError).mockResolvedValueOnce(replacement);
    mocks.slash.mockImplementationOnce(async (_line, state, hooks) => {
      const tui = mocks.createTui.mock.results.at(-1)!.value;
      tui.openProviderWizard.mockImplementationOnce(async (deps: ProviderWizardDeps) => {
        const result = { provider: 'openai', defaultModel: 'new-model', defaultProfile: profile };
        await expect(deps.onSavedReload!(result)).rejects.toBe(reloadError);
        expect(state.host).toBe(startupHost);
        await expect(deps.onSavedReload!(result)).resolves.toBeUndefined();
        return { saved: true, ...result };
      });
      await hooks.openProviderWizard();
      expect(state.host).toBe(replacement);
      expect(state.profile).toBe(profile);
      return 'exit';
    });
    submissions = ['/provider'];
    await startRepl({ workdir: home, profile: 'openai/removed-model' });
  });
});

it.each(['success', 'failure'] as const)(
  'keeps a new prompt behind the background provider save and reload (%s)',
  async (outcome) => {
    await withTempSaturnHome('saturn-provider-submit-', async (home) => {
      const profile = 'openai/new-model';
      const provider = { provider: 'openai', defaultModel: 'new-model', defaultProfile: profile };
      const startup = hostStatusFixture({
        epoch: 1,
        selectedProfile: 'openai/old-model',
        profiles: [{ name: 'openai/old-model', ready: true }],
      });
      const replacement = {
        owned: true,
        status: hostStatusFixture({
          epoch: 2,
          selectedProfile: profile,
          profiles: [{ name: profile, ready: true }],
        }),
      };
      const inputRead = deferred<void>();
      const reloadStarted = deferred<void>();
      const saving = deferred<void>();
      const reload = deferred<ManagedHost>();
      mocks.ensureHost.mockResolvedValueOnce({ owned: false, status: startup });
      mocks.attach.mockResolvedValue({ cursor: '1', status: 'completed' });
      mocks.restartProviderHost.mockImplementationOnce(() => {
        reloadStarted.resolve();
        return reload.promise;
      });
      submissions = ['/provider', 'first prompt', null];
      mocks.slash.mockImplementationOnce(async (_line, _state, hooks) => {
        const tui = mocks.createTui.mock.results.at(-1)!.value;
        const read = tui.waitForSubmission;
        tui.waitForSubmission = async () => {
          const value = await read();
          if (value === 'first prompt') inputRead.resolve();
          return value;
        };
        tui.openProviderWizard.mockImplementationOnce(async (deps: ProviderWizardDeps) => {
          const transition = deps.runTransition!(async () => {
            await saving.promise;
            await writeFile(
              path.join(home, 'config.toml'),
              `version = 1
default_profile = "${profile}"
[providers.openai]
base_url = "https://api.openai.com/v1"
protocol = "openai-responses"
credential_ref = "env:OPENAI_API_KEY"
models = ["new-model"]
`,
            );
            try {
              await deps.onSavedReload!(provider);
              return { saved: true, ...provider, reloadState: 'active' };
            } catch {
              return { saved: true, ...provider, reloadState: 'failed' };
            }
          });
          void transition.then(deps.onBackgroundResult!);
          return { saved: false, pending: true };
        });
        expect(await hooks.openProviderWizard()).toEqual({ saved: false, pending: true });
        return 'continue';
      });
      const received = () => mocks.send.mock.calls.filter(([, command]) => command.type === 'run.submit');
      const repl = startRepl({ workdir: home, profile: startup.selectedProfile });

      await inputRead.promise;
      expect(received()).toHaveLength(0);
      expect(mocks.restartProviderHost).not.toHaveBeenCalled();
      saving.resolve();
      await reloadStarted.promise;
      expect(received()).toHaveLength(0);
      if (outcome === 'success') reload.resolve(replacement);
      else reload.reject(new CliError('INVALID_CONFIG'));
      await repl;

      if (outcome === 'success') {
        expect(received()).toHaveLength(1);
        expect(received()[0]?.[1].input).toMatchObject({ profile });
      } else {
        expect(received()).toHaveLength(0);
        expect(restoreInput).toHaveBeenCalledWith('first prompt');
        expect(appendEntry).toHaveBeenCalledWith('error', expect.stringContaining('Host 重新加载失败'));
      }
    });
  },
);

it('serializes accepted provider transitions and waits before changing profiles', async () => {
  const first = deferred<void>();
  const second = deferred<void>();
  const firstOperation = vi.fn(async () => {
    await first.promise;
    return { saved: true };
  });
  const secondOperation = vi.fn(async () => {
    await second.promise;
    return { saved: true };
  });
  mocks.slash.mockImplementationOnce(async (_line, _state, hooks) => {
    const tui = mocks.createTui.mock.results.at(-1)!.value;
    let firstTransition: ReturnType<NonNullable<ProviderWizardDeps['runTransition']>> | undefined;
    let secondTransition: ReturnType<NonNullable<ProviderWizardDeps['runTransition']>> | undefined;
    tui.openProviderWizard
      .mockImplementationOnce(async (deps: ProviderWizardDeps) => {
        firstTransition = deps.runTransition!(firstOperation);
        return { saved: false, pending: true };
      })
      .mockImplementationOnce(async (deps: ProviderWizardDeps) => {
        secondTransition = deps.runTransition!(secondOperation);
        return { saved: false, pending: true };
      });
    await hooks.openProviderWizard();
    await hooks.openProviderWizard();
    const ready = vi.fn();
    const waiting = hooks.waitForProviderTransition().then(ready);
    expect(firstOperation).toHaveBeenCalledOnce();
    expect(secondOperation).not.toHaveBeenCalled();
    first.resolve();
    await firstTransition;
    expect(secondOperation).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    second.resolve();
    await secondTransition;
    await waiting;
    expect(ready).toHaveBeenCalledOnce();
    return 'continue';
  });
  submissions = ['/provider', null];
  await startRepl({ workdir: process.cwd() });
});

it('defers a connection status update to the newest pending probe', async () => {
  const initial: HostStatusSnapshot = hostStatusFixture({ epoch: 1, workspaceTools: true });
  const state = { workdir: process.cwd(), host: { owned: false, status: initial } };
  const connection = createReplHostConnection(state, {});
  let settleEarlier!: (status: typeof initial) => void;
  const earlierResponse = new Promise<typeof initial>((resolve) => (settleEarlier = resolve));
  let settleLatest!: (status: typeof initial) => void;
  const latestResponse = new Promise<typeof initial>((resolve) => (settleLatest = resolve));
  mocks.send.mockReturnValueOnce(earlierResponse).mockReturnValueOnce(latestResponse);

  const earlier = connection.refreshStatus();
  const latest = connection.refreshSnapshot();
  settleEarlier({ ...initial, workspaceTools: false });
  await expect(earlier).resolves.toBeUndefined();
  expect(state.host.status).toEqual(initial);

  const updated = hostStatusFixture({ ...initial, epoch: 2 });
  settleLatest(updated);
  await expect(latest).resolves.toEqual(updated);
  expect(state.host.status).toEqual(updated);
});

it('finishes loading the selected session when satellite navigation fails', async () => {
  let historyStarted!: (signal: AbortSignal) => void;
  const inFlight = new Promise<AbortSignal>((resolve) => (historyStarted = resolve));
  let releaseHistory!: () => void;
  const historyGate = new Promise<void>((resolve) => (releaseHistory = resolve));
  mocks.send.mockImplementation(async (_root, command, options) => {
    if (command.type === 'session.query') {
      return { id: command.sessionId, latestRun: { id: 'run-current', status: 'completed' } };
    }
    if (command.type === 'session.history') {
      historyStarted(options.signal);
      await historyGate;
      return {
        through: '2',
        messages: [{ id: 'prior-message', runId: 'run-current', position: '2', role: 'user', text: 'Saved' }],
      };
    }
    return {};
  });

  let abortedByNavigation: boolean | undefined;
  mocks.slash
    .mockImplementationOnce(async (_line, _state, hooks) => {
      await hooks.ensureConnected();
      const signal = await inFlight;
      selectSatelliteHandler!('missing');
      expect(signal.aborted).toBe(true);
      expect(model.pendingSatellite).toBe('missing');
      await vi.waitFor(() =>
        expect(appendEntry).toHaveBeenCalledWith('error', expect.stringContaining('Missing member')),
      );
      abortedByNavigation = signal.aborted;
      releaseHistory();
      await new Promise((resolve) => setImmediate(resolve));
      return 'continue';
    })
    .mockRejectedValueOnce(new Error('Missing member'));
  submissions = ['/check', null];
  try {
    await startRepl({ workdir: process.cwd(), sessionId: 'selected' });
    expect(abortedByNavigation).toBe(true);
    expect(mocks.send.mock.calls.filter(([, cmd]) => cmd.type === 'session.history')).toHaveLength(2);
    expect(model.pendingSatellite).toBeUndefined();
    expect(prependHistory).toHaveBeenCalledWith([
      { kind: 'user', key: 'message:prior-message', text: 'Saved' },
    ]);
  } finally {
    releaseHistory();
  }
});

it('supersedes an in-flight satellite switch and uses liveAgents agentSessionId directly while tools run', async () => {
  const navigated: { line: string; signal: AbortSignal | undefined }[] = [];
  let releaseFirstNav!: () => void;

  let navCall = 0;
  mocks.slash.mockImplementation(async (line, _state, hooks) => {
    navCall += 1;
    const signal = hooks.getNavigationSignal?.();
    navigated.push({ line, signal });
    if (navCall === 1) {
      await new Promise<void>((r) => {
        releaseFirstNav = r;
      });
    }
    return 'continue';
  });

  mocks.attach.mockImplementationOnce(async (_root, _opts, output) => {
    output({
      ok: true,
      type: 'progress',
      result: {
        runId: 'run-nav-1',
        status: 'running',
        cursor: '5',
        through: '5',
        hasMore: false,
        events: [],
        pendingApprovals: [],
        liveAgents: {
          w1: {
            memberId: 'w1',
            agentSessionId: 'as-w1',
            phase: 'tool',
            currentTool: 'run_process',
            stepCount: 3,
          },
          w2: {
            memberId: 'w2',
            agentSessionId: 'as-w2',
            phase: 'thinking',
            stepCount: 2,
          },
        },
      },
    } as never);

    expect(selectSatelliteHandler).toBeDefined();
    selectSatelliteHandler!('w1');
    await vi.waitFor(() => expect(navigated).toHaveLength(1));
    const firstSignal = navigated[0]!.signal;
    expect(firstSignal?.aborted).toBe(false);

    // Clicking w2 while w1 navigation is still pending must supersede w1 instead of dropping the click.
    selectSatelliteHandler!('w2');
    await vi.waitFor(() => expect(navigated).toHaveLength(2));
    expect(firstSignal?.aborted).toBe(true);
    expect(navigated[1]!.signal?.aborted).toBe(false);
    releaseFirstNav();
    return { cursor: '5', status: 'completed' };
  });

  submissions = ['task', null];
  await startRepl({ workdir: process.cwd() });
  expect(navigated.map((entry) => entry.line)).toEqual(['/session as-w1', '/session as-w2']);
  expect(mocks.send).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ type: 'team.query' }),
  );
});

it('drops live worker thinking entries when switching to main or another worker and filters unattributed session events', async () => {
  const workerA = {
    id: 'worker-a',
    parentSessionId: 'session',
    agentSessionId: 'as-worker-a' as LiveAgentTelemetry['agentSessionId'],
  };
  const workerB = {
    id: 'worker-b',
    parentSessionId: 'session',
    agentSessionId: 'as-worker-b' as LiveAgentTelemetry['agentSessionId'],
  };

  expect(
    showTeamEvent({ position: '1', type: 'model.responded', requestId: 'r-anon', text: 'Leaked' }, workerA),
  ).toBe(false);
  expect(
    showTeamEvent({ position: '2', type: 'message.assistant.added', text: 'Unattributed reply' }, workerA),
  ).toBe(false);
  expect(
    showTeamEvent(
      { position: '3', type: 'tool.call.requested', toolName: 'shell', toolCallId: 'tc-1' },
      workerA,
    ),
  ).toBe(false);
  expect(
    showTeamEvent(
      { position: '4', type: 'model.responded', agentSessionId: 'as-other', text: 'Wrong session' },
      workerA,
    ),
  ).toBe(false);
  expect(
    showTeamEvent(
      {
        position: '5',
        type: 'model.responded',
        agentSessionId: workerA.agentSessionId,
        text: 'Own thinking',
      },
      workerA,
    ),
  ).toBe(true);
  expect(
    showTeamEvent(
      {
        position: '6',
        type: 'tool.call.requested',
        memberId: workerA.id,
        toolName: 'shell',
        toolCallId: 'tc-2',
      },
      workerA,
    ),
  ).toBe(true);
  expect(showTeamEvent({ position: '7', type: 'tool.approval.requested', toolName: 'shell' }, workerA)).toBe(
    true,
  );
  expect(showTeamEvent({ position: '8', type: 'run.failed' }, workerA)).toBe(true);

  let currentView: 'main' | 'worker-a' | 'worker-b' = 'main';
  mocks.slash.mockImplementation(async (line, state, hooks) => {
    if (line === '/session as-worker-a') {
      state.sessionId = workerA.agentSessionId;
      state.member = workerA;
      hooks.onSessionChanged?.({
        id: workerA.agentSessionId,
        member: workerA,
        latestRun: { id: 'run-1', status: 'running' },
      });
      currentView = 'worker-a';
    } else if (line === '/session as-worker-b') {
      state.sessionId = workerB.agentSessionId;
      state.member = workerB;
      hooks.onSessionChanged?.({
        id: workerB.agentSessionId,
        member: workerB,
        latestRun: { id: 'run-1', status: 'running' },
      });
      currentView = 'worker-b';
    } else if (line === '/session session') {
      state.sessionId = 'session';
      state.member = undefined;
      hooks.onSessionChanged?.({
        id: 'session',
        latestRun: { id: 'run-1', status: 'running' },
      });
      currentView = 'main';
    }
    return 'continue';
  });

  let afterSwitchToMain = 0;
  mocks.attach.mockImplementationOnce(async (_root, _options, output) => {
    const emitAgents = (agents: Record<string, LiveAgentTelemetry>, events: RenderProgressEvent[] = []) =>
      output({
        ok: true,
        type: 'progress',
        result: {
          runId: 'run-1',
          status: 'running',
          cursor: '1',
          through: '1',
          hasMore: false,
          events,
          pendingApprovals: [],
          liveAgents: agents,
        },
      } as never);

    emitAgents({
      main: {
        memberId: 'main',
        agentSessionId: 'as-main' as LiveAgentTelemetry['agentSessionId'],
        phase: 'idle',
        stepCount: 1,
      },
      'worker-a': {
        memberId: 'worker-a',
        agentSessionId: workerA.agentSessionId,
        phase: 'thinking',
        stepCount: 1,
        requestId: 'req-worker-a' as NonNullable<LiveAgentTelemetry['requestId']>,
        reasoningSummary: 'Worker A secret thinking',
      },
      'worker-b': {
        memberId: 'worker-b',
        agentSessionId: workerB.agentSessionId,
        phase: 'idle',
        stepCount: 1,
      },
    });

    selectSatelliteHandler!('worker-a');
    await vi.waitFor(() => expect(currentView).toBe('worker-a'));

    emitAgents({
      main: {
        memberId: 'main',
        agentSessionId: 'as-main' as LiveAgentTelemetry['agentSessionId'],
        phase: 'idle',
        stepCount: 1,
      },
      'worker-a': {
        memberId: 'worker-a',
        agentSessionId: workerA.agentSessionId,
        phase: 'thinking',
        stepCount: 1,
        requestId: 'req-worker-a' as NonNullable<LiveAgentTelemetry['requestId']>,
        reasoningSummary: 'Worker A secret thinking',
      },
      'worker-b': {
        memberId: 'worker-b',
        agentSessionId: workerB.agentSessionId,
        phase: 'idle',
        stepCount: 1,
      },
    });
    expect(setEntry).toHaveBeenCalledWith(
      { kind: 'thinking', text: 'Worker A secret thinking', streaming: true },
      'thinking:req-worker-a',
      'assistant:req-worker-a',
    );

    // Switch worker-a -> worker-b while worker-a is still streaming thinking
    selectSatelliteHandler!('worker-b');
    await vi.waitFor(() => expect(currentView).toBe('worker-b'));

    const afterSwitchToB = setEntry.mock.calls.length;
    emitAgents(
      {
        main: {
          memberId: 'main',
          agentSessionId: 'as-main' as LiveAgentTelemetry['agentSessionId'],
          phase: 'idle',
          stepCount: 1,
        },
        'worker-a': {
          memberId: 'worker-a',
          agentSessionId: workerA.agentSessionId,
          phase: 'thinking',
          stepCount: 1,
          requestId: 'req-worker-a' as NonNullable<LiveAgentTelemetry['requestId']>,
          reasoningSummary: 'Worker A secret thinking',
        },
        'worker-b': {
          memberId: 'worker-b',
          agentSessionId: workerB.agentSessionId,
          phase: 'thinking',
          stepCount: 2,
          requestId: 'req-worker-b' as NonNullable<LiveAgentTelemetry['requestId']>,
          reasoningSummary: 'Worker B own thinking',
        },
      },
      [{ position: '2', type: 'model.responded', requestId: 'req-anon', text: 'Unattributed main thinking' }],
    );
    const updatesOnB = setEntry.mock.calls.slice(afterSwitchToB);
    expect(updatesOnB.some(([, key]) => key === 'thinking:req-worker-a')).toBe(false);
    expect(updatesOnB.some(([entry]) => entry.text === 'Worker A secret thinking')).toBe(false);
    expect(updatesOnB.some(([entry]) => entry.text === 'Unattributed main thinking')).toBe(false);
    expect(setBackgroundEntry).toHaveBeenCalledWith(
      'main',
      { kind: 'thinking', text: 'Unattributed main thinking', streaming: false },
      'thinking:req-anon',
      'assistant:req-anon',
    );
    expect(updatesOnB).toContainEqual([
      { kind: 'thinking', text: 'Worker B own thinking', streaming: true },
      'thinking:req-worker-b',
      'assistant:req-worker-b',
    ]);

    // Switch worker-b -> main while worker-b is streaming thinking; run ends immediately after
    selectSatelliteHandler!('main');
    await vi.waitFor(() => expect(currentView).toBe('main'));
    afterSwitchToMain = setEntry.mock.calls.length;
    emitAgents({}, [
      {
        position: '3',
        type: 'model.responded',
        agentSessionId: workerB.agentSessionId,
        requestId: 'req-worker-b',
        text: 'Worker B finished thinking',
      },
    ]);
    expect(setBackgroundEntry).toHaveBeenCalledWith(
      workerB.agentSessionId,
      { kind: 'thinking', text: 'Worker B finished thinking', streaming: false },
      'thinking:req-worker-b',
      'assistant:req-worker-b',
    );
    return { cursor: '3', status: 'completed' };
  });

  await startRepl({ workdir: process.cwd() });
  const finalThinkingOnMain = setEntry.mock.calls
    .slice(afterSwitchToMain)
    .filter(([entry, key]) => entry.kind === 'thinking' && key === 'thinking:req-worker-b');
  expect(finalThinkingOnMain).toEqual([]);
});

it('returns to main while Host summary queries are stalled and refreshes counts in the background', async () => {
  const commands = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.slash.mockImplementation(commands.handleSlashCommand);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  let stalled = false;
  let selected: OrbitalViewModel | undefined;
  let worker: string | undefined;
  let refreshed: number | undefined;
  mocks.send.mockImplementation(async (_root, command) => {
    if (command.type === 'run.submit') return { runId: 'run-1' };
    if (command.type === 'session.history') return { through: '5', messages: [] };
    if (command.type === 'session.query') {
      const delayed = stalled;
      if (delayed) await blocked;
      return {
        id: command.sessionId,
        cursor: delayed ? '6' : '5',
        latestRun: { id: 'run-1', status: 'running' },
        stepCount: command.sessionId === 'as-a' ? 2 : delayed ? 18 : 17,
      };
    }
    return hostStatusFixture({});
  });
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  mocks.attach.mockImplementationOnce(async (_root, _opts, output) => {
    output({
      ok: true,
      type: 'progress',
      result: {
        runId: 'run-1',
        status: 'running',
        cursor: '5',
        hasMore: false,
        events: [],
        liveAgents: { a: { memberId: 'a', agentSessionId: 'as-a', phase: 'tool' } },
      },
    });
    await tick();
    stalled = true;
    selectSatelliteHandler!('a');
    await tick();
    worker = model.teamMember;
    selectSatelliteHandler!('main');
    await tick();
    selected = { ...model };
    release();
    await tick();
    refreshed = model.stepCount;
    return { cursor: '6', status: 'completed' };
  });
  try {
    await startRepl({ workdir: process.cwd() });
    expect(worker).toBe('a');
    expect(selected?.sessionId).toBe('session');
    expect(selected?.pendingSatellite).toBeUndefined();
    expect(selected?.teamMember).toBeUndefined();
    expect(selected?.stepCount).toBe(17);
    expect(refreshed).toBe(18);
  } finally {
    release();
  }
});

it('opens a live member before history, retains its loaded pages, and pauses superseded reads', async () => {
  const commands = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
  mocks.slash.mockImplementation(commands.handleSlashCommand);
  let releaseHistory!: () => void;
  const delayed = new Promise<void>((resolve) => (releaseHistory = resolve));
  let bSignal: AbortSignal | undefined;
  let visits = 0;
  const stableText = '历史内容'.repeat(800);
  const pageCalls: { limit: number; through?: string; before?: string }[] = [];
  mocks.send.mockImplementation(async (_root, command, options) => {
    if (command.type === 'run.submit') return { runId: 'run-1' };
    if (command.type === 'session.query')
      return { id: command.sessionId, cursor: '90', latestRun: { id: 'run-1', status: 'running' } };
    if (command.type !== 'session.history') return hostStatusFixture({});
    if (command.agentSessionId === 'as-b') {
      bSignal = options.signal;
      await delayed;
    }
    if (command.agentSessionId === 'as-a') {
      pageCalls.push(command);
      if (!command.before) visits++;
    }
    return {
      through: '90',
      nextBefore: command.before ? undefined : '50',
      messages: [
        {
          id: 'message-' + command.agentSessionId,
          role: 'user',
          runId: 'run-1',
          position: '50',
          text: command.agentSessionId + '-visit-' + visits,
        },
        {
          id: 'stable-' + command.agentSessionId,
          role: 'assistant',
          runId: 'run-1',
          position: '51',
          text: stableText,
        },
        {
          id: 'large-' + command.agentSessionId,
          role: 'assistant',
          runId: 'run-1',
          position: '52',
          text: stableText.repeat(3),
        },
      ],
    };
  });
  let earlySummary: boolean | undefined;
  let finalMember: string | undefined;
  mocks.attach.mockImplementationOnce(async (_root, _opts, output) => {
    output({
      ok: true,
      type: 'progress',
      result: {
        runId: 'run-1',
        status: 'running',
        cursor: '1',
        hasMore: false,
        events: [],
        liveAgents: {
          a: { memberId: 'a', agentSessionId: 'as-a', phase: 'thinking', reasoningSummary: 'Live A' },
          b: { memberId: 'b', agentSessionId: 'as-b', phase: 'tool', currentTool: 'read_file' },
        },
      },
    });
    selectSatelliteHandler!('a');
    await new Promise((resolve) => setImmediate(resolve));
    olderHistoryHandler!();
    await new Promise((resolve) => setImmediate(resolve));
    selectSatelliteHandler!('b');
    await new Promise((resolve) => setImmediate(resolve));
    earlySummary = mocks.send.mock.calls.some(
      ([, cmd]) => cmd.type === 'session.query' && cmd.sessionId === 'as-b',
    );
    selectSatelliteHandler!('a');
    await new Promise((resolve) => setImmediate(resolve));
    releaseHistory();
    await new Promise((resolve) => setImmediate(resolve));
    finalMember = model.teamMember;
    return { cursor: '90', status: 'completed' };
  });
  try {
    await startRepl({ workdir: process.cwd() });
    expect(finalMember).toBe('a');
    expect(bSignal?.aborted).toBe(true);
    expect(earlySummary).toBe(false);
    expect(pageCalls).toMatchObject([{ limit: 8 }, { limit: 40, before: '50', through: '90' }]);
    expect(showHistoryPreview.mock.calls.map(([page]) => page[0]?.text)).toEqual(['Live A', 'read_file']);
    expect(
      prependHistory.mock.calls.flatMap(([page]) => page.map((entry: { text: string }) => entry.text)),
    ).not.toContain('as-b-visit-2');
    expect(visits).toBe(1);
    const firstPage = prependHistory.mock.calls.find(([page]) => page[0]?.text === 'as-a-visit-1')?.[0];
    expect(firstPage?.[1].text).toBe(stableText);
    expect(firstPage?.[2].text).toBe(stableText.repeat(3));
  } finally {
    releaseHistory();
  }
});

it.skipIf(!process.env.SATURN_NAV_BENCH)(
  'benchmarks ten active satellite views through terminal writes',
  async () => {
    const realTui = await vi.importActual<typeof import('./tui.js')>('./tui.js');
    const realSlash = await vi.importActual<typeof import('./slash-commands.js')>('./slash-commands.js');
    mocks.slash.mockImplementation(realSlash.handleSlashCommand);
    const latency = Number(process.env.SATURN_NAV_BENCH_DELAY ?? 0);
    const ids = Array.from({ length: 10 }, (_, index) => 'worker-' + index);
    const samples: { kind: string; first: number; history: number }[] = [];
    let target = '';
    let stamp = '';
    let started = 0;
    let first = 0;
    let history = 0;
    let lastFrame = '';
    const screenRows = new Map<number, string>();
    let workerHistoryReads = 0;
    const descriptors = ['columns', 'rows'].map((key) =>
      Object.getOwnPropertyDescriptor(process.stdout, key),
    );
    const raw = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');
    Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value() {} });
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 150 });
    Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 40 });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lastFrame = String(chunk);
      // A write may update only a few rows. Their cursor addresses are absolute.
      for (const [, row, content] of lastFrame.matchAll(/\x1b\[(\d+);1H(.*?)(?=\x1b\[\d+;\d+H|$)/gs)) {
        if (content) screenRows.set(Number(row), content);
      }
      if (target && (lastFrame.includes('LIVE-' + target) || lastFrame.includes('HISTORY-' + target))) {
        first ||= performance.now() - started;
        if (stamp && lastFrame.includes(stamp)) history ||= performance.now() - started;
      }
      return true;
    });
    mocks.createTui.mockImplementation((options: OrbitalTuiOptions) => {
      const tui = realTui.createOrbitalTui(options);
      return {
        ...tui,
        waitForSubmission: async () => submissions.shift() ?? null,
      };
    });
    mocks.send.mockImplementation(async (_root, command) => {
      if (command.type === 'run.submit') return { runId: 'run-1' };
      if (command.type.startsWith('session.') && latency)
        await new Promise((resolve) => setTimeout(resolve, latency));
      if (command.type === 'session.query') {
        const id = command.sessionId.replace(/^as-/, '');
        return {
          id: command.sessionId,
          latestRun: { id: 'run-1', status: 'running' },
          ...(id === 'session'
            ? {}
            : { member: { id, agentSessionId: command.sessionId, parentSessionId: 'session' } }),
        };
      }
      if (command.type === 'session.history') {
        const id = command.agentSessionId?.slice(3);
        if (id) workerHistoryReads++;
        return {
          through: '100',
          messages: id
            ? [
                ...Array.from({ length: 39 }, (_, i) => ({
                  id: id + '-prior-' + i,
                  runId: 'run-1',
                  position: String(i + 1),
                  role: i % 2 ? 'thinking' : 'assistant',
                  text: ('历史消息 ' + i + ' · checking the project files. ').repeat(8),
                })),
                {
                  id: 'message-' + id,
                  runId: 'run-1',
                  position: '40',
                  role: 'user',
                  text: 'HISTORY-' + id + '.',
                },
              ].slice(-command.limit)
            : [],
          ...(id && command.limit < 40 ? { nextBefore: String(41 - command.limit) } : {}),
        };
      }
      return hostStatusFixture({});
    });
    let failure: unknown;
    mocks.attach.mockImplementationOnce(async (_root, _options, output) => {
      let tick = 0;
      const emit = () => {
        tick++;
        output({
          ok: true,
          type: 'progress',
          result: {
            runId: 'run-1',
            status: 'running',
            cursor: String(tick),
            through: String(tick),
            hasMore: false,
            events: [],
            pendingApprovals: [],
            liveAgents: Object.fromEntries(
              ids.map((id) => [
                id,
                {
                  memberId: id,
                  agentSessionId: 'as-' + id,
                  phase: 'thinking',
                  requestId: 'req-' + id,
                  reasoningSummary: 'LIVE-' + id + ' sample ' + tick,
                },
              ]),
            ),
          },
        });
      };
      emit();
      await new Promise((resolve) => setImmediate(resolve));
      const ticker = setInterval(emit, 40);
      try {
        for (const kind of ['cold', 'warm', 'warm']) {
          for (const id of ids) {
            target = id;
            stamp = 'HISTORY-' + id + '.';
            first = history = 0;
            // The compact sidebar marks thinking workers with ◌ instead of a tree branch.
            const row =
              [...screenRows].find(([, line]) => /[├└]─|◌/.test(line) && line.includes(id))?.[0] ?? 0;
            expect(row, 'visible satellite ' + id).toBeGreaterThan(0);
            started = performance.now();
            process.stdin.emit('data', `\x1b[<0;120;${row}M\x1b[<0;120;${row}m`);
            while (!history && performance.now() - started < 2000)
              await new Promise((resolve) => setTimeout(resolve, 1));
            expect(history, lastFrame).toBeGreaterThan(0);
            samples.push({ kind, first, history });
          }
        }
      } catch (error) {
        failure = error;
      } finally {
        clearInterval(ticker);
      }
      return { status: 'completed', cursor: String(tick) };
    });
    try {
      await startRepl({ workdir: process.cwd() });
      if (failure) throw failure;
      expect(samples).toHaveLength(30);
      expect(workerHistoryReads).toBe(ids.length);
    } finally {
      stdout.mockRestore();
      for (const [i, key] of ['columns', 'rows'].entries()) {
        if (descriptors[i]) Object.defineProperty(process.stdout, key, descriptors[i]!);
        else Reflect.deleteProperty(process.stdout, key);
      }
      if (raw) Object.defineProperty(process.stdin, 'setRawMode', raw);
      else Reflect.deleteProperty(process.stdin, 'setRawMode');
    }
    for (const kind of ['cold', 'warm']) {
      for (const metric of ['first', 'history'] as const) {
        const times = samples
          .filter((s) => s.kind === kind)
          .map((s) => s[metric])
          .sort((a, b) => a - b);
        console.info(
          `NAV delay=${latency}ms ${kind} ${metric} n=${times.length} p50=${times[Math.ceil(times.length * 0.5) - 1]!.toFixed(2)} p95=${times[Math.ceil(times.length * 0.95) - 1]!.toFixed(2)} ms`,
        );
      }
    }
  },
  30000,
);

it('preserves leading, embedded, and trailing TAB bytes in the actual run.submit payload', async () => {
  mocks.attach.mockResolvedValue({ cursor: '1', status: 'completed' });
  const prompt = '\techo A\tB\n\techo next\t';
  submissions = ['  \t ', prompt, null];
  await startRepl({ workdir: process.cwd() });
  const texts = mocks.send.mock.calls.flatMap(([, command]) =>
    command.type === 'run.submit' ? [command.input.content[0]?.text] : [],
  );
  expect(texts).toEqual([prompt]);
});

it('submits natural-language "继续" as a normal prompt when no run is paused or unconfirmed', async () => {
  mocks.attach.mockResolvedValue({ cursor: '1', status: 'completed' });
  submissions = ['第一步', '继续', null];
  await startRepl({ workdir: process.cwd() });
  const submittedTexts = mocks.send.mock.calls
    .filter(([, command]) => command.type === 'run.submit')
    .map(([, command]) => (command.type === 'run.submit' ? command.input.content[0]?.text : undefined));
  expect(submittedTexts).toEqual(['第一步', '继续']);
  expect(mocks.slash).not.toHaveBeenCalled();
});
