import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { maxFrameBytes, type HostCommandResults } from '@saturn-universe/protocol';
import { beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import { CliError } from './cli-diagnostics.js';
import { request, serializeCommandBody } from './client.js';
import { argumentsFor, execute } from './commands.js';
import { requestedHelp, help } from './cli-help.js';
import { stripWorkspaceFlag } from './subcommand-options.js';
import { sendHostCommand } from './host-command.js';
import { ensureWorkspaceId, handleSlashCommand } from './slash-commands.js';
import type { ReplHooks, ReplState } from './slash-commands.js';

vi.mock('./client.js', async (original) => ({
  ...(await original<typeof import('./client.js')>()),
  request: vi.fn(),
}));

it.each(['--version', '-v'])(
  'prints the package version for saturn %s without creating state',
  async (flag) => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'saturn-version-'));
    try {
      const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
      const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
      const result = await promisify(execFile)(process.execPath, [cli, flag], {
        cwd,
        env: { ...process.env, SATURN_HOME: path.join(cwd, 'home') },
        windowsHide: true,
      });
      expect(result).toEqual({ stdout: manifest.version + '\n', stderr: '' });
      expect(await readdir(cwd)).toEqual([]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

const mockedRequest = vi.mocked(request);
const runId = 'run-1';
const firstPosition = '9007199254740992';
const firstEvent = { type: 'run.started', position: firstPosition };
const finalEvent = { type: 'run.completed', position: '9007199254740994' };

beforeEach(() => {
  mockedRequest.mockReset();
  mockedRequest
    .mockResolvedValue({
      requestId: 'request',
      ok: true,
      result: { runId, status: 'completed', events: [finalEvent] },
    })
    .mockResolvedValueOnce({
      requestId: 'request',
      ok: true,
      result: { runId, status: 'running', events: [firstEvent], nextAfter: firstPosition },
    });
});

it('honors the exact encoded submission body limit including explicit IDs and options', async () => {
  const args = argumentsFor([
    'submit',
    '--text',
    'x',
    '--session',
    'saved-session',
    '--command-id',
    'fixed-command',
    '--profile',
    'fixture/model',
    '--permission-mode',
    'strict',
  ]);
  const root = process.cwd();
  function prime() {
    mockedRequest.mockReset();
    mockedRequest.mockResolvedValueOnce({ requestId: 'fixture', ok: true, result: [{ id: 'workspace' }] });
    mockedRequest.mockResolvedValueOnce({ requestId: 'fixture', ok: true, result: { runId } });
  }
  prime();
  await execute(root, args);
  const [, command] = mockedRequest.mock.calls[1]!;
  const available = maxFrameBytes - Buffer.byteLength(serializeCommandBody(command, args.commandId)) + 1;
  prime();
  await expect(execute(root, { ...args, prompt: 'a'.repeat(available) })).resolves.toMatchObject({
    sessionId: 'saved-session',
  });
  prime();
  await expect(execute(root, { ...args, prompt: 'a'.repeat(available + 1) })).rejects.toMatchObject({
    code: 'USAGE',
  });
  expect(mockedRequest.mock.calls.map(([, command]) => command)).toEqual([{ type: 'workspace.query' }]);
});

it('preserves the command ID, timeout, cancellation and Host diagnostics', async () => {
  const error = new CliError('HOST_STOPPING', '12345678-1234-1234-1234-123456789abc', true);
  mockedRequest.mockReset();
  mockedRequest.mockResolvedValueOnce({
    requestId: 'request',
    ok: false,
    error,
  });
  const root = process.cwd();
  const { signal } = new AbortController();

  await expect(
    execute(root, argumentsFor(['status', '--command-id', 'status-check']), 5000, signal),
  ).rejects.toBe(error);
  expect(mockedRequest).toHaveBeenCalledExactlyOnceWith(
    root,
    { type: 'host.status' },
    'status-check',
    5000,
    signal,
  );
});

it('derives the sender input and result from the same Host command', () => {
  type Query = Parameters<typeof sendHostCommand<'run.query'>>[1];
  type Command = Parameters<typeof sendHostCommand>[1];
  expectTypeOf<{ type: 'run.query'; runId: string }>().toExtend<Query>();
  expectTypeOf<{ type: 'run.query' }>().not.toExtend<Query>();
  expectTypeOf<{ type: 'run.query'; runId: number }>().not.toExtend<Query>();
  expectTypeOf<{ type: 'run.unregistered' }>().not.toExtend<Command>();
  expectTypeOf<Awaited<ReturnType<typeof sendHostCommand<'run.query'>>>>().toEqualTypeOf<
    HostCommandResults['run.query']
  >();
});

it.each([
  { flags: [], fields: {} },
  { flags: ['--through-turn', 'turn-1'], fields: { throughTurnId: 'turn-1' } },
  { flags: ['--summary', 'Retained notes'], fields: { summary: 'Retained notes' } },
  {
    flags: ['--through-turn', 'turn-1', '--summary', 'Retained notes'],
    fields: { throughTurnId: 'turn-1', summary: 'Retained notes' },
  },
])('dispatches compact with independent options $flags', async ({ flags, fields }) => {
  const receipt = { runId, compactionId: 'compaction-1', cursor: '4', replacedCount: 2 };
  mockedRequest.mockReset();
  mockedRequest.mockResolvedValueOnce({ requestId: 'request', ok: true, result: receipt });

  const root = process.cwd();
  const args = argumentsFor(['compact', runId, ...flags, '--command-id', 'compact-once']);
  await expect(execute(root, args)).resolves.toEqual(receipt);
  expect(mockedRequest).toHaveBeenCalledExactlyOnceWith(
    root,
    { type: 'surface.compact', runId, ...fields },
    'compact-once',
    undefined,
    undefined,
  );
});

it.each([
  ['--through-turn', ''],
  ['--summary', '  '],
])('reports usage when compact is given an empty %s', (option, value) => {
  expect(() => argumentsFor(['compact', runId, option, value])).toThrow(
    expect.objectContaining({ code: 'USAGE' }),
  );
});

it('reports a short history as a successful compaction no-op', async () => {
  mockedRequest.mockReset();
  mockedRequest.mockResolvedValueOnce({
    requestId: 'short-history',
    ok: false,
    error: new CliError('COMPACTION_FAILED', 'short-history', false, {
      kind: 'compaction_failed',
      reason: 'no_safe_prefix',
    }),
  });
  await expect(execute(process.cwd(), argumentsFor(['compact', runId]))).resolves.toEqual({
    runId,
    compacted: false,
    reason: 'no_safe_prefix',
  });
});

const toolCallId = 'call-1';
const recoveredResult = {
  toolCallId,
  effect: 'applied',
  outcome: { status: 'success', content: [{ type: 'text', text: 'Found the saved note' }] },
};

function reconciliationRepl(root: string) {
  const state: ReplState = {
    workdir: root,
    lastRunId: runId,
    skillRefs: [],
    permissionMode: 'default',
    runCursors: new Map(),
  };
  const hooks: ReplHooks = {
    write: vi.fn(),
    writeLine: vi.fn(),
    submitAndFollow: vi.fn(),
    followRun: vi.fn(),
    ensureConnected: vi.fn(),
    refreshHostStatus: vi.fn(),
  };
  return {
    hooks,
    reconcile: (flags: string[]) =>
      handleSlashCommand(`/reconcile ${flags.map((flag) => JSON.stringify(flag)).join(' ')}`, state, hooks),
  };
}

it.each([
  {
    mode: 'not applied',
    flags: ['--not-applied', '--evidence', 'empty marker'],
    decision: { kind: 'not_applied', evidenceRef: 'empty marker' },
  },
  {
    mode: 'completed',
    flags: ['--completed', '--evidence', 'saved note', '--result-json', JSON.stringify(recoveredResult)],
    decision: { kind: 'completed', evidenceRef: 'saved note', result: recoveredResult },
  },
  {
    mode: 'abandon unknown with default actor',
    flags: ['--abandon-unknown', '--reason', 'Outcome remains unknown'],
    decision: { kind: 'abandon_unknown', acceptedBy: 'cli', reason: 'Outcome remains unknown' },
  },
  {
    mode: 'abandon unknown with named actor',
    flags: ['--abandon-unknown', '--reason', 'Outcome remains unknown', '--decided-by', 'operator'],
    decision: { kind: 'abandon_unknown', acceptedBy: 'operator', reason: 'Outcome remains unknown' },
  },
])('dispatches the same $mode decision through CLI and REPL', async ({ flags, decision }) => {
  const root = process.cwd();
  const receipt = { toolCallId, cursor: firstPosition };
  const lookup = { type: 'run.query', runId };
  const mutation = { type: 'tool.reconcile', toolCallId, decision };
  const args = ['--tool-call', toolCallId, ...flags];
  mockedRequest.mockReset();
  mockedRequest.mockImplementation(async (_root, command) => ({
    requestId: 'request',
    ok: true,
    result:
      (command as { type: string }).type === 'run.query'
        ? { tools: [{ call: { id: toolCallId } }] }
        : receipt,
  }));

  const { signal } = new AbortController();
  await expect(
    execute(root, argumentsFor(['reconcile', runId, ...args, '--command-id', 'check-once']), 5000, signal),
  ).resolves.toEqual(receipt);
  expect(mockedRequest.mock.calls).toEqual([
    [root, lookup, 'check-once', 5000, signal],
    [root, mutation, 'check-once', 5000, signal],
  ]);

  mockedRequest.mockClear();
  const repl = reconciliationRepl(root);
  await expect(repl.reconcile(args)).resolves.toBe('continue');
  expect(mockedRequest.mock.calls.map(([, command]) => command)).toEqual([lookup, mutation]);
  expect(repl.hooks.writeLine).toHaveBeenCalledWith(`Reconciled tool call ${toolCallId}.`);
});

it.each([
  { mode: 'conflicting decisions', flags: ['--not-applied', '--completed', '--evidence', 'marker'] },
  { mode: 'missing evidence', flags: ['--not-applied'] },
  { mode: 'unexpected result', flags: ['--not-applied', '--evidence', 'marker', '--result-json', '{}'] },
  { mode: 'unexpected empty actor', flags: ['--not-applied', '--evidence', 'marker', '--decided-by', ''] },
  {
    mode: 'unexpected evidence',
    flags: ['--abandon-unknown', '--reason', 'unknown', '--evidence', 'marker'],
  },
  { mode: 'invalid JSON', flags: ['--completed', '--evidence', 'marker', '--result-json', '{'] },
])('rejects $mode before either entry point sends a request', async ({ flags }) => {
  const root = process.cwd();
  const args = ['--tool-call', toolCallId, ...flags];
  await expect(async () => execute(root, argumentsFor(['reconcile', runId, ...args]))).rejects.toMatchObject({
    code: 'USAGE',
  });
  const repl = reconciliationRepl(root);
  await expect(repl.reconcile(args)).rejects.toThrow();
  expect(repl.hooks.ensureConnected).not.toHaveBeenCalled();
  expect(mockedRequest).not.toHaveBeenCalled();
});

it('rejects an extra REPL run argument before connecting', async () => {
  const repl = reconciliationRepl(process.cwd());
  await expect(
    repl.reconcile([runId, 'extra', '--tool-call', toolCallId, '--not-applied', '--evidence', 'marker']),
  ).rejects.toThrow();
  expect(repl.hooks.ensureConnected).not.toHaveBeenCalled();
});

it('checks tool ownership before dispatching a reconciliation mutation in either entry point', async () => {
  const root = process.cwd();
  const args = ['--tool-call', toolCallId, '--not-applied', '--evidence', 'empty marker'];
  mockedRequest.mockReset();
  mockedRequest.mockResolvedValue({
    requestId: 'request',
    ok: true,
    result: { tools: [{ call: { id: 'another-call' } }] },
  });
  await expect(execute(root, argumentsFor(['reconcile', runId, ...args]))).rejects.toMatchObject({
    code: 'INVALID_COMMAND',
  });
  await expect(reconciliationRepl(root).reconcile(args)).rejects.toMatchObject({ code: 'INVALID_COMMAND' });
  expect(mockedRequest.mock.calls.map(([, command]) => command)).toEqual([
    { type: 'run.query', runId },
    { type: 'run.query', runId },
  ]);
});

it('rejects malformed tool results in either entry point before looking up the run', async () => {
  const root = process.cwd();
  const flags = ['--tool-call', toolCallId, '--completed', '--evidence', 'marker', '--result-json', '{}'];
  await expect(execute(root, argumentsFor(['reconcile', runId, ...flags]))).rejects.toMatchObject({
    code: 'INVALID_COMMAND',
  });
  const repl = reconciliationRepl(root);
  await expect(repl.reconcile(flags)).rejects.toMatchObject({ code: 'INVALID_COMMAND' });
  expect(repl.hooks.ensureConnected).not.toHaveBeenCalled();
  expect(mockedRequest).not.toHaveBeenCalled();
});

it.each([undefined, '2026-11-29T00:01:00.000Z'])(
  'uses the recorded approval time on retry unless explicitly overridden with %s',
  async (override) => {
    const root = process.cwd();
    const approvalId = 'approval-1';
    const decidedAt = '2026-11-29T00:00:00.000Z';
    const receipt = { approvalId, cursor: firstPosition };
    mockedRequest.mockReset();
    mockedRequest
      .mockResolvedValueOnce({
        requestId: 'query',
        ok: true,
        result: {
          runId,
          tools: [
            {
              call: { id: toolCallId },
              approval: { status: 'approved', request: { approvalId }, decision: { decidedAt } },
            },
          ],
        },
      })
      .mockResolvedValueOnce({ requestId: 'decision', ok: true, result: receipt });
    const args = argumentsFor([
      'approval',
      runId,
      '--approve',
      '--approval',
      approvalId,
      '--tool-call',
      toolCallId,
      '--command-id',
      'approve-once',
      '--defer-resume',
      '--decided-by',
      'operator',
      ...(override ? ['--decided-at', override] : []),
    ]);
    await expect(execute(root, args)).resolves.toEqual(receipt);
    expect(mockedRequest.mock.calls).toEqual([
      [root, { type: 'run.query', runId }, 'approve-once', undefined, undefined],
      [
        root,
        {
          type: 'tool.approval.resolve',
          resume: false,
          decision: {
            approvalId,
            toolCallId,
            approved: true,
            decidedAt: override ?? decidedAt,
            decidedBy: 'operator',
            reason: 'Approved from CLI',
          },
        },
        'approve-once',
        undefined,
        undefined,
      ],
    ]);
  },
);

it('shares workspace creation identity across init and the REPL while preserving the init receipt', async () => {
  const root = path.resolve('workspace fixture');
  const receipt = { workspaceId: 'ws-test', cursor: '1' };
  const state: ReplState = { workdir: root, skillRefs: [], permissionMode: 'default', runCursors: new Map() };
  mockedRequest.mockReset();
  mockedRequest.mockImplementation(async (_root, command) => ({
    requestId: 'request',
    ok: true,
    result: (command as { type: string }).type === 'workspace.query' ? [] : receipt,
  }));

  await expect(execute(root, argumentsFor(['init', '--command-id', 'init-read']))).resolves.toEqual(receipt);
  await expect(ensureWorkspaceId(state)).resolves.toBe(receipt.workspaceId);
  expect(state.workspaceId).toBe(receipt.workspaceId);

  const creation = { type: 'workspace.create', rootUri: pathToFileURL(root).href };
  const creationId = `cli:workspace:${createHash('sha256').update(root).digest('hex')}`;
  expect(mockedRequest.mock.calls.map(([, command, id]) => [command, id])).toEqual([
    [{ type: 'workspace.query' }, 'init-read'],
    [creation, creationId],
    [{ type: 'workspace.query' }, expect.any(String)],
    [creation, creationId],
  ]);

  await expect(ensureWorkspaceId(state)).resolves.toBe(receipt.workspaceId);
  expect(mockedRequest).toHaveBeenCalledTimes(4);
});

it('returns the existing workspace ID from init without creating a second workspace', async () => {
  mockedRequest.mockReset();
  mockedRequest.mockResolvedValueOnce({
    requestId: 'request',
    ok: true,
    result: [{ id: 'ws-existing', rootUri: 'file:///existing' }],
  });

  await expect(execute(process.cwd(), argumentsFor(['init']))).resolves.toEqual({
    workspaceId: 'ws-existing',
  });
  expect(mockedRequest).toHaveBeenCalledTimes(1);
});

it('collects a timeline across increasing 64-bit event positions', async () => {
  const middleEvent = { type: 'turn.started', position: '9007199254740993' };
  mockedRequest.mockResolvedValueOnce({
    requestId: 'request',
    ok: true,
    result: { runId, status: 'running', events: [middleEvent], nextAfter: middleEvent.position },
  });

  const result = await execute(process.cwd(), argumentsFor(['query', runId, '--timeline']));

  expect(result).toEqual({ runId, status: 'completed', events: [firstEvent, middleEvent, finalEvent] });
  expect(mockedRequest.mock.calls.map(([, command]) => command)).toEqual([
    { type: 'run.timeline', runId, after: '0' },
    { type: 'run.timeline', runId, after: firstPosition },
    { type: 'run.timeline', runId, after: middleEvent.position },
  ]);
});

it('stops collecting the timeline when IPC rejects a continuation page', async () => {
  mockedRequest.mockRejectedValueOnce(new CliError('INVALID_REPLY'));
  await expect(execute(process.cwd(), argumentsFor(['query', runId, '--timeline']))).rejects.toMatchObject({
    code: 'INVALID_REPLY',
  });
  expect(mockedRequest).toHaveBeenCalledTimes(2);
});

it('keeps the primary workspace separate from additional Web roots', () => {
  const { workspace, rest } = stripWorkspaceFlag([
    '--workspace',
    'primary',
    'web',
    '--workspace',
    'a',
    '--workspace=b',
  ]);
  expect(workspace).toBe('primary');
  expect(argumentsFor(rest).values.workspace).toEqual(['a', 'b']);
  expect(
    stripWorkspaceFlag(['--json', 'web', '-C', 'main', '--workspace', 'org', '--workspace=docs']),
  ).toEqual({
    workspace: 'main',
    rest: ['--json', 'web', '--workspace', 'org', '--workspace=docs'],
  });
  expect(stripWorkspaceFlag(['status', '--workspace=current'])).toEqual({
    workspace: 'current',
    rest: ['status'],
  });
});

it('keeps Web gateway help visible alongside host management', () => {
  expect(help).toMatch(/\bweb\b/);
  expect(requestedHelp(['web', '--org-mode', '--open', '--help'])).toContain('saturn web org init');
  const web = requestedHelp(['web', '--help']);
  expect(requestedHelp(['help', 'web'])).toEqual(web);
  for (const note of [
    'saturn init --start-host',
    '--workspace DIR',
    '--public-origin',
    'saturn shutdown web',
  ])
    expect(web).toContain(note);
  expect(requestedHelp(['shutdown', 'web', '--help'])).toContain('saturn shutdown web');
});
