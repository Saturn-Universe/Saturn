import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { CliError } from './cli-diagnostics.js';
import type { RemoteHostTransport } from './remote-http.js';
import { formatDelivery, remoteApprovalSelection, runRemoteRepl } from './remote-repl.js';

const { attach, send, connect, createTui } = vi.hoisted(() => ({
  attach: vi.fn(),
  send: vi.fn(),
  connect: vi.fn(),
  createTui: vi.fn(),
}));
vi.mock('./attach.js', () => ({ attach }));
vi.mock('./host-command.js', () => ({ sendHostCommand: send }));
vi.mock('./repl-host.js', () => ({ connectRemoteHost: connect }));
vi.mock('./tui.js', () => ({ createOrbitalTui: createTui }));
vi.mock('./update-notifier.js', () => ({ watchUpdateNotice: () => undefined }));

const transport = {} as RemoteHostTransport;

function connectAsLead() {
  connect.mockResolvedValue({
    info: {
      member: { name: 'Ada', role: 'lead' },
      workspace: { name: 'Demo', workspaceId: 'workspace' },
      capabilities: ['run.submit', 'tool.approval.resolve'],
    },
    status: { activeMode: { ref: 'default@1' } },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('appends a submitted Run to the open timeline and renders typed entries and actionable approval details once', async () => {
  connectAsLead();
  const stdin = Readable.from([]) as unknown as typeof process.stdin;
  Object.defineProperty(stdin, 'isTTY', { value: true });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin);
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  const approval = {
    approvalId: 'approval-id',
    toolCallId: 'call-id',
    toolName: 'shell',
    memberId: 'reviewer',
    reason: 'write the report',
    resources: ['docs/report.md'],
  };
  const page = {
    status: 'running',
    cursor: '8',
    liveAgents: { main: { phase: 'idle' } },
    pendingApprovals: [approval, { ...approval, approvalId: 'minimal-approval', reason: '', resources: [] }],
    events: [
      { type: 'message.user.added', position: '5', text: 'New input', messageId: 'input' },
      { type: 'model.responded', position: '6', text: 'Reasoning', requestId: 'request' },
      { type: 'message.assistant.added', position: '7', text: '**New reply**', messageId: 'reply' },
      {
        type: 'tool.call.settled',
        position: '8',
        toolCallId: 'tool',
        toolName: 'shell',
        toolStatus: 'success',
        toolOutput: 'tool details',
      },
    ],
  };
  const tui = {
    enter: vi.fn(),
    leave: vi.fn(),
    onOlderHistory: vi.fn(),
    onDetach: vi.fn(),
    waitForSubmission: vi
      .fn()
      .mockResolvedValueOnce('/open missing')
      .mockResolvedValueOnce('New input')
      .mockResolvedValueOnce('/approve approval-id --reason "reviewed the exact path"')
      .mockImplementationOnce(async () => {
        expect(tui.clearEntries).toHaveBeenCalledTimes(1);
        tui.updateTelemetry.mockClear();
        return '/open finished';
      })
      .mockResolvedValueOnce('/exit'),
    appendEntry: vi.fn(),
    updateTelemetry: vi.fn(),
    clearEntries: vi.fn(),
    prependHistory: vi.fn(),
    setEntry: vi.fn(),
    promptApproval: vi.fn().mockResolvedValue('d'),
  };
  createTui.mockReturnValue(tui);
  attach.mockImplementation(async (_transport, _options, output, signal) => {
    output({ ok: true, result: page });
    output({ ok: true, result: page });
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    return { cursor: page.cursor, detached: true };
  });
  send.mockImplementation(async (_transport, command) => {
    switch (command.type) {
      case 'session.query':
        if (command.sessionId === 'missing') throw new CliError('INVALID_TARGET');
        return { id: command.sessionId, latestRun: { id: 'old-run', status: 'completed' } };
      case 'team.query':
        return { members: [] };
      case 'session.history':
        if (command.sessionId === 'finished') return { through: '9', messages: [] };
        return {
          through: '4',
          messages: [
            { role: 'assistant', runId: 'old-run', id: 'past', position: '4', text: '**Old reply**' },
          ],
        };
      case 'run.submit':
        return { runId: 'internal-run-id' };
      case 'tool.approval.resolve':
        return { outcome: 'resolved', approved: true, decidedBy: 'Ada' };
      default:
        throw new Error(command.type);
    }
  });

  try {
    await runRemoteRepl(transport, 'session');
  } finally {
    if (descriptor) Object.defineProperty(process.stdout, 'isTTY', descriptor);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }

  expect(tui.clearEntries).toHaveBeenCalledTimes(2);
  expect(tui.updateTelemetry).toHaveBeenCalledWith({ liveAgents: undefined });
  expect(tui.prependHistory).toHaveBeenNthCalledWith(1, [
    { kind: 'assistant', text: '**Old reply**', key: 'message:past' },
  ]);
  expect(tui.setEntry.mock.calls.map(([entry]) => entry.kind)).toEqual([
    'user',
    'thinking',
    'assistant',
    'tool',
    'approval',
    'approval',
  ]);
  expect(tui.setEntry).toHaveBeenCalledWith(
    expect.objectContaining({ detail: expect.stringContaining('tool details') }),
    'tool:internal-run-id:tool',
  );
  const approvalText = '待审批 · reviewer · shell · approval-id\n理由 write the report\n资源 docs/report.md';
  expect(tui.setEntry).toHaveBeenCalledWith(
    { kind: 'approval', text: approvalText, detail: approvalText },
    'approval:approval-id',
  );
  expect(tui.setEntry).toHaveBeenCalledWith(
    { kind: 'approval', text: '待审批 · reviewer · shell · minimal-approval' },
    'approval:minimal-approval',
  );
  expect(tui.promptApproval).toHaveBeenCalledWith(approval, expect.any(AbortSignal));
  expect(send).toHaveBeenCalledWith(transport, {
    type: 'tool.approval.resolve',
    decision: {
      approvalId: 'approval-id',
      toolCallId: 'call-id',
      approved: true,
      reason: 'reviewed the exact path',
    },
  });
  expect(tui.appendEntry.mock.calls.map(([, line]) => line).join('\n')).not.toContain('internal-run-id');
});

it('cancels a superseded remote member lookup and keeps the latest target', async () => {
  connectAsLead();
  const stdin = Readable.from([]) as unknown as typeof process.stdin;
  Object.defineProperty(stdin, 'isTTY', { value: true });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin);
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  let choose!: (id: string) => void;
  let blocked: AbortSignal | undefined;
  const tui = {
    enter: vi.fn(),
    leave: vi.fn(),
    onOlderHistory: vi.fn(),
    onDetach: vi.fn(),
    onSelectSatellite: (handler: typeof choose) => {
      choose = handler;
    },
    updateTelemetry: vi.fn(),
    appendEntry: vi.fn(),
    clearEntries: vi.fn(),
    prependHistory: vi.fn(),
    waitForSubmission: async () => {
      choose('slow');
      expect(blocked?.aborted).toBe(false);
      choose('fast');
      expect(blocked?.aborted).toBe(true);
      await vi.waitFor(() =>
        expect(tui.updateTelemetry).toHaveBeenCalledWith(expect.objectContaining({ teamMember: 'fast' })),
      );
      return '/exit';
    },
  };
  createTui.mockReturnValue(tui);
  let queries = 0;
  send.mockImplementation(async (_transport, command, options) => {
    if (command.type === 'session.query') {
      if (++queries === 2) {
        const signal: AbortSignal = options.signal;
        blocked = signal;
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        );
      }
      return { id: 'session', latestRun: { id: 'run', status: 'completed' } };
    }
    if (command.type === 'team.query') return { members: [{ id: 'fast', agentSessionId: 'worker' }] };
    if (command.type === 'session.history') return { through: '0', messages: [] };
    throw new Error(command.type);
  });
  try {
    await runRemoteRepl(transport, 'session');
    expect(tui.updateTelemetry).not.toHaveBeenCalledWith(expect.objectContaining({ teamMember: 'slow' }));
    expect(tui.updateTelemetry).toHaveBeenCalledWith({ pendingSatellite: undefined });
  } finally {
    if (descriptor) Object.defineProperty(process.stdout, 'isTTY', descriptor);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
});

it('finishes a chunked message before printing later messages to a non-interactive terminal', async () => {
  connectAsLead();
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(
    Readable.from(['/exit\n']) as unknown as typeof process.stdin,
  );
  const writes = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  send.mockImplementation(async (_transport, command) => {
    const first = { role: 'assistant', runId: 'run', id: 'first', position: '1', text: 'first-' };
    switch (command.type) {
      case 'session.query':
        return { id: 'session' };
      case 'session.history':
        return {
          through: '2',
          messages: [
            { ...first, nextOffset: 6 },
            { ...first, id: 'second', position: '2', text: 'second' },
          ],
        };
      case 'session.history.message':
        return { ...first, text: 'tail' };
      default:
        throw new Error(command.type);
    }
  });
  const output = await runRemoteRepl(transport, 'session').then(() =>
    writes.mock.calls.map(([line]) => String(line)).join(''),
  );
  writes.mockRestore();
  expect(output).toContain('[assistant] first-tail\n[assistant] second\n');
});

it('requires an explicit target for multiple approvals and omits delivery identifiers in the transcript', () => {
  expect(remoteApprovalSelection(['--reason', 'verified path'], ['one'])).toEqual({
    approvalId: 'one',
    reason: 'verified path',
  });
  expect(() => remoteApprovalSelection([], ['one', 'two'])).toThrow('请指定审批 ID');
  expect(() => remoteApprovalSelection(['one', '--reason'], ['one'])).toThrow('--reason');
  expect(
    formatDelivery(
      {
        runId: 'run' as Parameters<typeof formatDelivery>[0]['runId'],
        accepted: true,
        memberId: 'reviewer',
        agentSessionId: 'agent-id',
        commandId: 'command-id',
        status: 'delivered',
      },
      false,
    ),
  ).toBe('已送达 · reviewer');
});
