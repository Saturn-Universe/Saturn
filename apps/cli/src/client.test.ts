import { Socket, connect } from 'node:net';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  encodeReply,
  encodeRunProgressLiveAgent,
  maxFrameBytes,
  parseRunProgressResult,
} from '@saturn-universe/protocol';
import type { ProtocolReply } from '@saturn-universe/protocol';
import { request } from './client.js';
import { CliError, formatCommandDiagnostic } from './cli-diagnostics.js';

vi.mock('node:net', async (original) => ({
  ...(await original<typeof import('node:net')>()),
  connect: vi.fn(),
}));

function openRequest(command: { type: string; [field: string]: unknown }, timeoutMs?: number) {
  const socket = new Socket();
  const write = vi.spyOn(socket, 'write').mockReturnValue(true);
  vi.spyOn(socket, 'end').mockReturnValue(socket);
  vi.mocked(connect).mockReturnValue(socket);
  const received = request(process.cwd(), command, 'command-1', timeoutMs);
  socket.emit('connect');
  const { requestId } = JSON.parse(String(write.mock.calls[0]?.[0])) as { requestId: string };
  return {
    socket,
    received,
    requestId,
    close() {
      socket.destroy();
      vi.restoreAllMocks();
    },
  };
}

it.each([25, 0])('clears the exchange timer after success with a timeout of %d ms', async (timeoutMs) => {
  vi.useFakeTimers();
  const { socket, received, requestId, close } = openRequest({ type: 'workspace.query' }, timeoutMs);
  try {
    if (timeoutMs === 0) await vi.advanceTimersByTimeAsync(60_000);
    const result = { requestId, ok: true as const, result: [] };
    socket.emit('data', encodeReply(result));
    await expect(received).resolves.toEqual(result);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    close();
    vi.useRealTimers();
  }
});

it('measures the first reply frame independently of subsequent bytes', async () => {
  const { socket, received, requestId, close } = openRequest({ type: 'workspace.query' });
  try {
    const result = [{ id: 'workspace', extension: '' }];
    const envelopeBytes = Buffer.byteLength(encodeReply({ requestId, ok: true, result }));
    result[0]!.extension = 'x'.repeat(maxFrameBytes - envelopeBytes);
    const frame = encodeReply({ requestId, ok: true, result });
    expect(Buffer.byteLength(frame)).toBe(maxFrameBytes);

    socket.emit('data', frame + '\n');
    const reply = await received;
    expect(reply).toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

it('decodes a Host error once and preserves only the safe diagnostic', async () => {
  const { socket, received, requestId, close } = openRequest({ type: 'workspace.query' });
  try {
    const diagnosticId = '12345678-1234-1234-1234-123456789abc';
    socket.emit(
      'data',
      encodeReply({
        requestId,
        ok: false,
        error: {
          code: 'invalid code!',
          message: `private detail [diagnosticId: ${diagnosticId}]`,
          retryable: true,
        },
      }),
    );
    const reply = await received;
    expect(reply.ok).toBe(false);
    if (reply.ok) throw new Error('expected an IPC error');
    expect(reply.error).toBeInstanceOf(CliError);
    expect(reply.error).toMatchObject({
      code: 'RUN_FAILED',
      message: 'RUN_FAILED',
      diagnosticId,
      retryable: true,
    });
  } finally {
    close();
  }
});

it('does not expose arbitrary Host messages for an invalid transition', async () => {
  const { socket, received, requestId, close } = openRequest({ type: 'run.resume', runId: 'run-1' });
  try {
    const diagnosticId = '12345678-1234-1234-1234-123456789abc';
    socket.emit(
      'data',
      encodeReply({
        requestId,
        ok: false,
        error: {
          code: 'INVALID_TRANSITION',
          message: `invalid run transition: cancelled -> run.resumed, private detail [diagnosticId: ${diagnosticId}]`,
          retryable: false,
        },
      }),
    );
    const reply = await received;
    if (reply.ok) throw new Error('expected an IPC error');
    expect(reply.error).toMatchObject({ code: 'INVALID_TRANSITION', diagnosticId });
    expect(reply.error.commandDetail).toBeUndefined();
  } finally {
    close();
  }
});

const workspaceQueries: Extract<ProtocolReply, { ok: true }>['result'][] = [
  {},
  null,
  [{}],
  [{ id: '' }],
  [{ id: 7 }],
];

it.each([true, false])(
  'shows only a recognized compaction failure after a long request (%s)',
  async (safe) => {
    vi.useFakeTimers();
    const { socket, received, requestId, close } = openRequest({ type: 'surface.compact', runId: 'run-1' });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      const diagnosticId = '12345678-1234-1234-1234-123456789abc';
      const reason = safe ? 'incomplete_summary' : 'incomplete_summary; private/provider detail';
      socket.emit(
        'data',
        encodeReply({
          requestId,
          ok: false,
          error: {
            code: 'COMPACTION_FAILED',
            retryable: false,
            message: `Automatic compaction skipped: ${reason} [diagnosticId: ${diagnosticId}]`,
          },
        }),
      );
      const reply = await received;
      if (reply.ok) throw new Error('expected an IPC error');
      const rendered = formatCommandDiagnostic(reply.error);
      expect(rendered).toContain(diagnosticId);
      if (safe) {
        expect(reply.error.commandDetail).toEqual({ kind: 'compaction_failed', reason });
        expect(rendered).toContain('incomplete_summary');
        expect(rendered).toContain('saturn compact RUN_ID --summary');
      } else {
        expect(reply.error.commandDetail).toBeUndefined();
        expect(rendered).not.toContain('private/provider detail');
      }
    } finally {
      close();
      vi.useRealTimers();
    }
  },
);

it.each(workspaceQueries)('rejects a malformed workspace list %#', async (result) => {
  const { socket, received, requestId, close } = openRequest({ type: 'workspace.query' });
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([{ cursor: '1' }, { workspaceId: 'workspace', cursor: '1.5' }, { workspaceId: '', cursor: '1' }])(
  'rejects a malformed workspace creation receipt %#',
  async (result) => {
    const { socket, received, requestId, close } = openRequest({
      type: 'workspace.create',
      rootUri: 'file:///workspace',
    });
    try {
      socket.emit('data', encodeReply({ requestId, ok: true, result }));
      await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
    } finally {
      close();
    }
  },
);

it.each([
  { workspaceId: 'legacy' },
  { workspaceId: 'current', cursor: '9223372036854775806', extension: true },
])('preserves a compatible workspace creation receipt %#', async (result) => {
  const { socket, received, requestId, close } = openRequest({
    type: 'workspace.create',
    rootUri: 'file:///workspace',
  });
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const createSession = { type: 'session.create', workspaceId: 'workspace', title: 'Session' };

it.each([
  { workspaceId: 'workspace', cursor: '1' },
  { sessionId: 'session', cursor: '9223372036854775808' },
  { sessionId: 7 },
])('rejects a malformed session creation receipt %#', async (result) => {
  const { socket, received, requestId, close } = openRequest(createSession);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it('preserves a legacy session creation receipt with additional fields', async () => {
  const { socket, received, requestId, close } = openRequest(createSession);
  const result = { sessionId: 'legacy', extension: { retained: true } };
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const shutdown = { type: 'host.shutdown' };
const invalidShutdownReceipts: Extract<ProtocolReply, { ok: true }>['result'][] = [
  {},
  { stopping: false },
  { stopping: 'true' },
];

it.each(invalidShutdownReceipts)('rejects an invalid Host shutdown receipt %#', async (result) => {
  const { socket, received, requestId, close } = openRequest(shutdown);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it('preserves a Host shutdown receipt and its extension fields', async () => {
  const { socket, received, requestId, close } = openRequest(shutdown);
  try {
    const result = { stopping: true, extension: 'preserved' };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const submitRun = {
  type: 'run.submit',
  input: {
    workspaceId: 'workspace',
    sessionId: 'session',
    content: [{ type: 'text', text: 'Review notes' }],
  },
};
const resumeRun = { type: 'run.resume', runId: 'run-1' };
const cancelRun = { type: 'run.cancel', runId: 'run-1', reason: 'Cancelled by user' };
const runReceipt = { runId: 'run-1', cursor: '9007199254740993' };

it.each([
  [submitRun, { turnId: 'turn-1' }],
  [submitRun, { runId: 'run-1', turnId: '' }],
  [submitRun, { ...runReceipt, turnId: 'turn-1', cursor: 1 }],
  [resumeRun, { ...runReceipt, cursor: '1.0' }],
  [cancelRun, { ...runReceipt, runId: 'other' }],
  [cancelRun, { ...runReceipt, status: 1 }],
])('rejects an invalid run lifecycle receipt %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  [submitRun, { runId: 'run-1', turnId: 'turn-1', extension: true }],
  [resumeRun, { ...runReceipt, runId: 'replacement' }],
  [resumeRun, runReceipt],
  [cancelRun, { ...runReceipt, status: 'cancel_requested' }],
])('preserves a compatible run lifecycle receipt %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const steerRun = { type: 'run.steer', runId: 'run-1', content: 'Summarize progress' };
const sideQuestion = { type: 'session.btw', sessionId: 'session-1', question: 'What changed?' };

it.each([
  [steerRun, { runId: 'other', accepted: true }],
  [steerRun, { runId: 'run-1', accepted: false }],
  [steerRun, { runId: 'run-1' }],
  [sideQuestion, {}],
  [sideQuestion, { answer: ['Text'] }],
  [sideQuestion, { answer: ' \n ' }],
])('rejects an invalid immediate command result %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  [steerRun, { runId: 'run-1', accepted: true, extension: true }],
  [sideQuestion, { answer: ' First line\nSecond line', extension: true }],
])('preserves a compatible immediate command result %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const compactRequest = { type: 'surface.compact', runId: 'run-1' };
const compactReceipt = { ...runReceipt, compactionId: 'compaction-1', replacedCount: 2 };

it.each([
  {},
  { ...compactReceipt, runId: 'other' },
  { ...compactReceipt, compactionId: '' },
  { ...compactReceipt, replacedCount: 0 },
  { ...compactReceipt, replacedCount: 1.5 },
  { ...compactReceipt, cursor: '1.0' },
])('rejects an invalid surface compaction receipt %#', async (result) => {
  const { socket, received, requestId, close } = openRequest(compactRequest);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it('preserves a compatible surface compaction receipt', async () => {
  const { socket, received, requestId, close } = openRequest(compactRequest);
  try {
    const result = { ...compactReceipt, extension: true };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const approvalRequest = {
  type: 'tool.approval.resolve',
  decision: {
    approvalId: 'approval-1',
    toolCallId: 'tool-1',
    approved: false,
    decidedBy: 'cli',
    decidedAt: '2026-11-24T00:00:00.000Z',
    reason: 'Deferred write denied',
  },
};
const reconcileRequest = {
  type: 'tool.reconcile',
  toolCallId: 'tool-1',
  decision: { kind: 'not_applied', evidenceRef: 'empty-marker' },
};

it.each([
  [approvalRequest, { approvalId: 'other', cursor: runReceipt.cursor }],
  [approvalRequest, { approvalId: 'approval-1' }],
  [approvalRequest, { approvalId: 'approval-1', cursor: 7 }],
  [reconcileRequest, { toolCallId: 'other', cursor: runReceipt.cursor }],
  [reconcileRequest, { toolCallId: 'tool-1' }],
  [reconcileRequest, { toolCallId: 'tool-1', cursor: '9223372036854775808' }],
])('rejects an invalid tool mutation receipt %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  [approvalRequest, { approvalId: 'approval-1' }],
  [reconcileRequest, { toolCallId: 'tool-1' }],
])('preserves a compatible tool mutation receipt %#', async (command, identity) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    const result = { ...identity, cursor: runReceipt.cursor, extension: true };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const surfaceRequest = { type: 'surface.query', agentSessionId: 'agent-session-1' };
const contextRequest = { type: 'context.query', runId: 'run-1' };
const surfaceItem = {
  message: {
    id: 'message-1',
    runId: 'previous-run',
    agentSessionId: surfaceRequest.agentSessionId,
    turnId: 'turn-1',
    role: 'user',
    content: [{ type: 'text', text: 'Earlier notes' }],
  },
  sourceEventId: 'event-1',
  orderSeq: 3,
  orderPart: 0,
  active: true,
};
const surfaceReply = {
  agentSessionId: surfaceRequest.agentSessionId,
  throughPosition: runReceipt.cursor,
  lastStreamSeq: 3,
  items: [surfaceItem],
  groups: [],
};
const contextReply = {
  generation: 1,
  throughPosition: runReceipt.cursor,
  surfaceSeq: 3,
  pendingRequestIds: [],
  runState: { runId: contextRequest.runId, status: 'running', throughPosition: runReceipt.cursor },
};

it.each([
  [surfaceRequest, { ...surfaceReply, agentSessionId: 'other' }],
  [surfaceRequest, { ...surfaceReply, items: [{ ...surfaceItem, orderSeq: 4 }] }],
  [
    surfaceRequest,
    {
      ...surfaceReply,
      items: [{ ...surfaceItem, message: { ...surfaceItem.message, agentSessionId: 'other' } }],
    },
  ],
  [surfaceRequest, { ...surfaceReply, groups: [{ assistantMessageId: 'message-2', complete: true }] }],
  [contextRequest, { ...contextReply, runState: { ...contextReply.runState, runId: 'other' } }],
  [contextRequest, { ...contextReply, throughPosition: '9007199254740992' }],
  [contextRequest, { ...contextReply, surfaceSeq: -1 }],
  [
    contextRequest,
    { ...contextReply, activeRequest: { id: 'request-1', assemblyHash: '', selectedMessageIds: [] } },
  ],
])('rejects an invalid diagnostic snapshot %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  [surfaceRequest, { ...surfaceReply, extension: true }],
  [contextRequest, contextReply],
  [
    contextRequest,
    {
      ...contextReply,
      activeRequest: { id: 'request-1', assemblyHash: 'digest', selectedMessageIds: ['message-1'] },
      runState: { ...contextReply.runState, modelAttempts: 2 },
    },
  ],
])('preserves a compatible diagnostic snapshot %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const teamQuery = { type: 'team.query', runId: 'run-1' };
const mainMember = { id: 'main', parent: null, agentSessionId: 'main-agent', status: 'running' };
const teamBoard = {
  runId: teamQuery.runId,
  concurrency: 2,
  members: [mainMember],
  tasks: [{ memberId: 'reviewer', task: 'Review notes', status: 'waiting' }],
};
const report = {
  messageId: 'report-1',
  from: 'reviewer',
  to: 'main',
  text: 'Notes reviewed',
  sentAt: '2026-11-26T09:00:00.000Z',
};
const inboxRequest = { type: 'team.inbox', runId: teamQuery.runId, memberId: 'main' };

it.each([
  ['another run', { ...teamBoard, runId: 'other' }],
  ['a missing member session', { ...teamBoard, members: [{ ...mainMember, agentSessionId: '' }] }],
  [
    'duplicate member IDs',
    { ...teamBoard, members: [mainMember, { ...mainMember, agentSessionId: 'second' }] },
  ],
  ['invalid concurrency', { ...teamBoard, concurrency: 0 }],
  ['a malformed task', { ...teamBoard, tasks: [{ memberId: 'reviewer', task: false, status: 'waiting' }] }],
])('rejects a team query reply with %s', async (_name, result) => {
  const { socket, received, requestId, close } = openRequest(teamQuery);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  ['another run', { runId: 'other', inbox: [report] }],
  ['another recipient', { runId: teamQuery.runId, inbox: [{ ...report, to: 'other' }] }],
  ['a malformed report', { runId: teamQuery.runId, inbox: [{ ...report, text: 12 }] }],
])('rejects a team inbox reply with %s', async (_name, result) => {
  const { socket, received, requestId, close } = openRequest(inboxRequest);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  [teamQuery, teamBoard],
  [teamQuery, { ...teamBoard, sessionId: 'parent', inbox: [report], extension: true }],
  [inboxRequest, { runId: teamQuery.runId, inbox: [report] }],
  [
    { type: 'team.inbox', runId: teamQuery.runId },
    { runId: teamQuery.runId, inbox: [{ ...report, to: 'reviewer' }] },
  ],
])('preserves a compatible team result %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const runQuery = { type: 'run.query', runId: 'run-1' };
const runDetails = { runId: 'run-1', status: 'paused' };
const toolDetails = { call: { id: 'call-1', toolName: 'read_file' }, status: 'waiting_approval' };
const resolvedTool = {
  ...toolDetails,
  status: 'requested',
  approval: {
    status: 'approved',
    request: { approvalId: 'approval-1', toolCallId: 'call-1' },
    decision: { approvalId: 'approval-1', toolCallId: 'call-1', decidedAt: '2026-11-27T09:00:00.000Z' },
  },
};
const invalidRunDetails: Extract<ProtocolReply, { ok: true }>['result'][] = [
  { ...runDetails, runId: 'another-run' },
  { runId: 'run-1' },
  { ...runDetails, startedAt: 'not a date' },
  { ...runDetails, turns: [{ id: 'turn-1', status: 7 }] },
  { ...runDetails, steps: [{ id: 'step-1', status: 'running' }] },
  { ...runDetails, error: { code: 'RUN_FAILED', diagnosticId: 7 } },
  { ...runDetails, tools: [{ ...toolDetails, result: { effect: 'none' } }] },
  {
    ...runDetails,
    tools: [
      {
        ...toolDetails,
        approval: { status: 'pending', request: { approvalId: 'approval-1', resources: [7] } },
      },
    ],
  },
  {
    ...runDetails,
    tools: [
      {
        ...resolvedTool,
        approval: { ...resolvedTool.approval, request: { approvalId: 'approval-1', toolCallId: 'other' } },
      },
    ],
  },
  {
    ...runDetails,
    tools: [
      {
        ...resolvedTool,
        approval: {
          ...resolvedTool.approval,
          decision: { ...resolvedTool.approval.decision, approvalId: 'other' },
        },
      },
    ],
  },
  {
    ...runDetails,
    tools: [
      {
        ...resolvedTool,
        approval: {
          ...resolvedTool.approval,
          decision: { ...resolvedTool.approval.decision, toolCallId: 'other' },
        },
      },
    ],
  },
  { ...runDetails, tools: [toolDetails, toolDetails] },
  {
    ...runDetails,
    tools: [
      resolvedTool,
      {
        ...toolDetails,
        call: { ...toolDetails.call, id: 'call-2' },
        approval: { status: 'pending', request: { approvalId: 'approval-1', toolCallId: 'call-2' } },
      },
    ],
  },
];

it.each(invalidRunDetails)('rejects an invalid run query result %#', async (result) => {
  const { socket, received, requestId, close } = openRequest(runQuery);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

const compatibleRunDetails: Extract<ProtocolReply, { ok: true }>['result'][] = [
  runDetails,
  { ...runDetails, tools: [resolvedTool] },
  {
    ...runDetails,
    startedAt: '2026-01-02T03:04:05Z',
    pauseReason: 'approval',
    pluginBlock: { code: 'PLUGIN_VERSION_UNAVAILABLE', message: 'Plugin unavailable', extension: true },
    turns: [{ id: 'turn-1', status: 'paused', ordinal: 1 }],
    steps: [{ id: 'step-1', kind: 'tool', status: 'running' }],
    tools: [{ ...toolDetails, approval: { status: 'pending', request: { approvalId: 'approval-1' } } }],
    throughPosition: '9223372036854775806',
    extension: { retained: true },
  },
];

it.each(compatibleRunDetails)('preserves a compatible run query result %#', async (result) => {
  const { socket, received, requestId, close } = openRequest(runQuery);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const usageRequest = { type: 'session.usage', sessionId: 'member-session' };
const usageBucket = { inputTokens: 20, cachedInputTokens: 5, outputTokens: 10, reasoningTokens: 3 };
const legacyUsage = {
  sessionId: 'parent-session',
  main: usageBucket,
  subagent: usageBucket,
  total: { inputTokens: 40, cachedInputTokens: 10, outputTokens: 20, reasoningTokens: 6 },
};

it.each([
  { main: {} },
  { total: { ...usageBucket, inputTokens: '20' } },
  { latest: { ...usageBucket, outputTokensPerSec: '12.5' } },
  { pricing: { inputPerMillion: 1 } },
])('rejects malformed session usage that would reach the terminal %#', async (fields) => {
  const { socket, received, requestId, close } = openRequest(usageRequest);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result: { ...legacyUsage, ...fields } }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it('preserves parent-session usage with legacy counters and extension fields', async () => {
  const { socket, received, requestId, close } = openRequest(usageRequest);
  const result = { ...legacyUsage, latest: { ...usageBucket, outputTokensPerSec: 12.5 }, extension: true };
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const sessionListRequest = { type: 'session.list', workspaceId: 'workspace' };
const sessionListItem = {
  id: 'first',
  workspaceId: 'workspace',
  title: 'First',
  status: 'open',
  createdAt: '2026-11-26T09:00:00.000Z',
  updatedAt: '2026-11-26T10:00:00.000Z',
  runCount: 0,
};

it.each([
  ['non-list result', { sessions: [] }],
  ['non-numeric run count', [{ ...sessionListItem, runCount: '0' }]],
  ['missing session identity', [{ ...sessionListItem, id: '' }]],
  [
    'a session from another workspace',
    [sessionListItem, { ...sessionListItem, id: 'foreign', workspaceId: 'other' }],
  ],
])('rejects a scoped session list containing %s', async (_name, result) => {
  const { socket, received, requestId, close } = openRequest(sessionListRequest);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  [sessionListRequest, []],
  [sessionListRequest, [{ ...sessionListItem, extension: true }]],
  [{ type: 'session.list' }, [sessionListItem, { ...sessionListItem, id: 'second', workspaceId: 'other' }]],
  [
    { ...sessionListRequest, limit: 11 },
    Array.from({ length: 11 }, (_, index) => ({ ...sessionListItem, id: `session-${index}` })),
  ],
])('preserves a compatible session list response %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

it.each([
  ['explicit', { ...sessionListRequest, limit: 1 }, 2],
  ['default', sessionListRequest, 11],
])('rejects a session list above the %s page limit', async (_name, command, count) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    const result = Array.from({ length: count }, (_, index) => ({
      ...sessionListItem,
      id: `session-${index}`,
    }));
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

const historyPageRequest = {
  type: 'session.history',
  sessionId: 'session',
  through: '9223372036854775807',
  before: '9223372036854775806',
  limit: 2,
};
const historyMessage = {
  id: 'message',
  runId: 'run',
  position: '9223372036854775805',
  role: 'user',
  text: '题😀:',
};
const historyPage = {
  through: historyPageRequest.through,
  nextBefore: historyMessage.position,
  messages: [{ ...historyMessage, nextOffset: 4 }],
};

it.each([
  ['changed snapshot', { through: historyPageRequest.before }],
  [
    'repeated cursor',
    {
      nextBefore: historyPageRequest.before,
      messages: [{ ...historyMessage, position: historyPageRequest.before }],
    },
  ],
  ['invalid continuation cursor', { nextBefore: '1' }],
  ['duplicate positions', { messages: [historyMessage, historyMessage] }],
  ['invalid role', { messages: [{ ...historyMessage, role: 'system' }] }],
  ['incorrect UTF-16 offset', { messages: [{ ...historyMessage, nextOffset: 8 }] }],
])('rejects a history page with %s at the IPC boundary', async (_name, fields) => {
  const { socket, received, requestId, close } = openRequest(historyPageRequest);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result: { ...historyPage, ...fields } }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

const historyChunkRequest = {
  type: 'session.history.message',
  sessionId: 'session',
  position: historyMessage.position,
  offset: 4,
};

it.each([
  ['wrong message position', { position: '1' }],
  ['repeated offset', { nextOffset: 4 }],
  ['skipped offset', { nextOffset: 9 }],
])('rejects a history chunk with %s at the IPC boundary', async (_name, fields) => {
  const { socket, received, requestId, close } = openRequest(historyChunkRequest);
  try {
    const result = { ...historyMessage, text: 'two ', ...fields };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  [historyPageRequest, { ...historyPage, extension: true }],
  [historyChunkRequest, { ...historyMessage, text: 'two ', nextOffset: 8, extension: true }],
  [historyChunkRequest, { ...historyMessage, text: '' }],
])('accepts a compatible history response %#', async (command, result) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const exportRequest = {
  type: 'session.export',
  sessionId: 'member-alias',
  after: '9007199254740992',
  through: '9007199254740995',
};
const legacyExportRecord = {
  ts: '2026-11-26T10:00:01.000Z',
  sessionId: 'parent',
  runId: 'run',
  agentId: null,
  agentRole: 'main',
  kind: 'message.user.added',
  payload: { text: 'hello' },
};
const exportRecord = { ...legacyExportRecord, position: '9007199254740993' };
const exportPage = {
  sessionId: 'parent',
  through: exportRequest.through,
  records: [exportRecord],
  nextAfter: exportRecord.position,
};

it.each([
  ['foreign session data', { records: [{ ...exportRecord, sessionId: 'foreign' }] }],
  ['a repeated position', { records: [{ ...exportRecord, position: exportRequest.after }] }],
  ['an invalid position', { records: [{ ...exportRecord, position: '2.0' }] }],
  ['a missing snapshot position', { records: [legacyExportRecord] }],
  ['a changed snapshot', { through: '9007199254740994' }],
  ['data beyond the snapshot', { records: [{ ...exportRecord, position: '9007199254740996' }] }],
  ['an empty continuation', { records: [] }],
  ['a mismatched continuation', { nextAfter: '9007199254740994' }],
])('rejects a session export with %s at the IPC boundary', async (_name, fields) => {
  const { socket, received, requestId, close } = openRequest(exportRequest);
  try {
    const result = { ...exportPage, ...fields };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

const { through: _snapshot, ...firstExportRequest } = exportRequest;
it.each([
  ['a missing page snapshot', { sessionId: 'parent', records: [exportRecord] }],
  ['a record with no event position', { sessionId: 'parent', records: [legacyExportRecord] }],
])('rejects a first session export page with %s', async (_name, result) => {
  const { socket, received, requestId, close } = openRequest(firstExportRequest);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

function exportResultWithRecords(count: number) {
  const records = Array.from({ length: count }, (_, index) => ({
    ...exportRecord,
    position: String(BigInt(firstExportRequest.after) + BigInt(index + 1)),
  }));
  return { sessionId: 'parent', through: records.at(-1)!.position, records };
}

it.each([
  [exportRequest, exportPage],
  [firstExportRequest, exportPage],
  [{ ...firstExportRequest, limit: 201 }, exportResultWithRecords(201)],
])('accepts a positioned parent-session export and retains its extensions %#', async (command, page) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    const result = { ...page, extension: true };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

it.each([
  ['explicit', { ...firstExportRequest, limit: 1 }, 2],
  ['default', firstExportRequest, 201],
])('rejects a session export above the %s page limit', async (_name, command, count) => {
  const { socket, received, requestId, close } = openRequest(command);
  try {
    const result = exportResultWithRecords(count);
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

const progressRequest = { type: 'run.progress', runId: 'run', after: '9007199254740992', limit: 3 };
const latestProgressPosition = '9007199254740994';
const progressPage = {
  runId: 'run',
  status: 'running',
  cursor: latestProgressPosition,
  hasMore: false,
  events: [{ type: 'turn.started', position: '9007199254740993' }],
};

it.each([
  ['an unrelated run', { runId: 'other' }],
  ['a stalled cursor', { cursor: progressRequest.after, hasMore: true, events: [] }],
  ['an unfinished snapshot reported complete', { through: '9007199254740995' }],
  [
    'more events than the requested page size',
    {
      cursor: '9007199254740996',
      events: ['9007199254740993', '9007199254740994', '9007199254740995', '9007199254740996'].map(
        (position) => ({ type: 'turn.started', position }),
      ),
    },
  ],
  [
    'events out of order',
    { events: [{ type: 'turn.started', position: latestProgressPosition }, ...progressPage.events] },
  ],
])('rejects a progress reply with %s at the IPC boundary', async (_name, fields) => {
  const { socket, received, requestId, close } = openRequest(progressRequest);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result: { ...progressPage, ...fields } }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it('preserves progress event details and optional telemetry on a legacy page', async () => {
  const { socket, received, requestId, close } = openRequest(progressRequest);
  try {
    const result = {
      ...progressPage,
      events: [{ ...progressPage.events[0]!, occurredAt: '2026-11-26T09:00:00.000Z' }],
      liveAgents: { main: { label: 'main' } },
    };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const progressDraft = { requestId: 'request', revision: 1, text: 'Draft text' };
const progressAgent = {
  memberId: 'main',
  agentSessionId: 'session',
  phase: 'streaming',
  stepCount: 0,
  requestId: progressDraft.requestId,
};
const progressApproval = {
  approvalId: 'approval',
  toolCallId: 'call',
  turnId: 'turn',
  toolName: 'edit_file',
  resources: ['notes.txt'],
  reason: 'Update notes',
  expiresAt: '2026-11-27T09:00:00.000Z',
};

it.each<[string, Record<string, Extract<ProtocolReply, { ok: true }>['result']>]>([
  ['a nonnumeric draft revision', { draft: { ...progressDraft, revision: '1' } }],
  ['a fractional draft revision', { draft: { ...progressDraft, revision: 1.5 } }],
  ['a nontext draft', { draft: { ...progressDraft, text: [] } }],
  ['a nonnumeric retained metric', { telemetry: { main: { lastInputTokens: '100' } } }],
  ['a negative retained count', { telemetry: { main: { lastCachedInputTokens: -1 } } }],
  ['a fractional live count', { liveAgents: { main: { ...progressAgent, lastOutputTokens: 0.5 } } }],
  ['a nontext reasoning summary', { liveAgents: { main: { ...progressAgent, reasoningSummary: 12 } } }],
  ['an unknown live phase', { liveAgents: { main: { ...progressAgent, phase: 'unknown' } } }],
  [
    'a live activity contradicting the phase',
    { liveAgents: { main: { ...progressAgent, activity: 'compacting' } } },
  ],
  ['conflicting live member identities', { liveAgents: { reviewer: progressAgent } }],
  ['a nonarray approval snapshot', { pendingApprovals: progressApproval }],
  ['a nontext approval resource', { pendingApprovals: [{ ...progressApproval, resources: [12] }] }],
  ['an empty approval identity', { pendingApprovals: [{ ...progressApproval, approvalId: '' }] }],
  ['a nontext approval member', { pendingApprovals: [{ ...progressApproval, memberId: 2 }] }],
  [
    'a repeated approval ID',
    { pendingApprovals: [progressApproval, { ...progressApproval, toolCallId: 'other' }] },
  ],
  [
    'a repeated approval tool call',
    { pendingApprovals: [progressApproval, { ...progressApproval, approvalId: 'other' }] },
  ],
])('rejects a progress reply with %s at the IPC boundary', async (_name, fields) => {
  const { socket, received, requestId, close } = openRequest(progressRequest);
  try {
    const result = { ...progressPage, ...fields };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it('preserves partial live metrics, fractional rates, and progress extensions', async () => {
  const { socket, received, requestId, close } = openRequest(progressRequest);
  try {
    const result = {
      ...progressPage,
      through: progressPage.cursor,
      draft: { ...progressDraft, extension: true },
      liveAgents: { main: progressAgent, reviewer: { outputTokensPerSec: 12.5, extension: true } },
      telemetry: { main: { lastCachedInputTokens: 0, outputTokensPerSec: 7.25, extension: true } },
    };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

it('keeps progress readable by a dev.1 client and restores compaction on the current client', async () => {
  const { socket, received, requestId, close } = openRequest(progressRequest);
  try {
    const liveAgent = {
      ...progressAgent,
      agentSessionId: 'session' as never,
      requestId: 'request' as never,
      phase: 'compacting' as const,
      windowInputTokens: 615_936,
    };
    const wireAgent = { ...encodeRunProgressLiveAgent(liveAgent), extension: true };
    const oldAgent = z.object({
      phase: z.enum(['thinking', 'streaming', 'tool', 'waiting_approval', 'retrying', 'idle']).optional(),
    });
    expect(oldAgent.parse(wireAgent)).toEqual({ phase: 'thinking' });
    expect(wireAgent).toMatchObject({ phase: 'thinking', activity: 'compacting' });
    const result = {
      ...progressPage,
      events: [{ ...progressPage.events[0]!, text: 'Details preserved' }],
      liveAgents: { main: wireAgent, worker: { phase: 'thinking' as const } },
    };
    expect(parseRunProgressResult(result)?.liveAgents).toEqual({
      main: liveAgent,
      worker: { phase: 'thinking' },
    });
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({
      requestId,
      ok: true,
      result: { ...result, liveAgents: { ...result.liveAgents, main: { ...liveAgent, extension: true } } },
    });
  } finally {
    close();
  }
});

it.each([
  { pendingApprovals: [] },
  { pendingApprovals: [{ ...progressApproval, extension: true }] },
  {
    pendingApprovals: [
      progressApproval,
      { ...progressApproval, approvalId: 'approval-next', toolCallId: 'call-next', memberId: 'worker' },
    ],
  },
])('preserves a compatible approval snapshot %#', async ({ pendingApprovals }) => {
  const { socket, received, requestId, close } = openRequest(progressRequest);
  try {
    const result = { ...progressPage, pendingApprovals };
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const timelineRequest = { type: 'run.timeline', runId: 'run', after: '9007199254740992' };
const timelineEvent = { type: 'run.started', position: '9007199254740993' };
const timelinePage = {
  runId: 'run',
  status: 'running',
  events: [timelineEvent],
  nextAfter: timelineEvent.position,
};
const timelineEvents = Array.from({ length: 33 }, (_, index) => ({
  ...timelineEvent,
  position: (BigInt(timelineRequest.after) + BigInt(index + 1)).toString(),
}));

it.each([
  ['an unrelated run', { runId: 'other' }],
  ['a repeated event position', { events: [timelineEvent, timelineEvent] }],
  [
    'an event at the request cursor',
    {
      events: [{ ...timelineEvent, position: timelineRequest.after }],
      nextAfter: timelineRequest.after,
    },
  ],
  ['a continuation beyond the last event', { nextAfter: '9007199254740994' }],
  ['a continuation without events', { events: [] }],
  ['an invalid event list', { events: null }],
  ['an invalid continuation', { nextAfter: '1.0' }],
  ['a nontext plugin block code', { pluginBlock: { code: 7, message: 'Plugin unavailable' } }],
  ['more than 32 timeline events', { events: timelineEvents, nextAfter: timelineEvents.at(-1)!.position }],
])('rejects a timeline page with %s at the IPC boundary', async (_name, fields) => {
  const { socket, received, requestId, close } = openRequest(timelineRequest);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result: { ...timelinePage, ...fields } }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  { ...timelinePage, events: [{ ...timelineEvent, occurredAt: '2026-11-26T09:00:00.000Z' }] },
  { runId: 'run', status: 'completed', events: [] },
  { ...timelinePage, events: timelineEvents.slice(0, 32), nextAfter: timelineEvents[31]!.position },
  {
    ...timelinePage,
    pluginBlock: { code: 'PLUGIN_VERSION_UNAVAILABLE', message: 'Plugin unavailable', extension: true },
  },
])('preserves a compatible timeline page %#', async (result) => {
  const { socket, received, requestId, close } = openRequest(timelineRequest);
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

const runModelRequest = { type: 'run.model', runId: 'run' };

it.each([{ reasoningEffort: 'auto' }, { modelId: 42 }, { modelId: 'fixed', reasoningEffort: 3 }])(
  'rejects invalid run model display metadata %#',
  async (result) => {
    const { socket, received, requestId, close } = openRequest(runModelRequest);
    try {
      socket.emit('data', encodeReply({ requestId, ok: true, result }));
      await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
    } finally {
      close();
    }
  },
);

it.each([{ modelId: 'fixed' }, { modelId: 'fixed', reasoningEffort: 'auto', extension: true }])(
  'preserves compatible run model display metadata %#',
  async (result) => {
    const { socket, received, requestId, close } = openRequest(runModelRequest);
    try {
      socket.emit('data', encodeReply({ requestId, ok: true, result }));
      await expect(received).resolves.toEqual({ requestId, ok: true, result });
    } finally {
      close();
    }
  },
);

const activeHostMode = { ref: 'default@1', displayName: 'Default', description: 'Default mode' };
const currentHostStatus = {
  epoch: 1,
  cursor: '0',
  activeMode: activeHostMode,
  availableModes: [activeHostMode],
};
const malformedStatuses: Extract<ProtocolReply, { ok: true }>['result'][] = [
  {},
  { ...currentHostStatus, epoch: 'legacy-1' },
  { ...currentHostStatus, epoch: 0 },
  { ...currentHostStatus, epoch: true },
  { ...currentHostStatus, cursor: '1.5' },
  { ...currentHostStatus, profiles: ['incomplete'] },
  { ...currentHostStatus, activeMode: { ref: 'default@1' } },
  { epoch: 1, cursor: '0', activeMode: activeHostMode },
  { epoch: 1, cursor: '0', availableModes: [activeHostMode] },
  { epoch: 1, activeMode: activeHostMode, availableModes: [activeHostMode] },
  { ...currentHostStatus, availableModes: [] },
  { ...currentHostStatus, availableModes: [activeHostMode, activeHostMode] },
  { ...currentHostStatus, availableModes: [{ ...activeHostMode, ref: 'default@2' }] },
  { ...currentHostStatus, availableModes: [{ ...activeHostMode, displayName: 'Different' }] },
];

it.each(malformedStatuses)('rejects malformed successful Host status %#', async (result) => {
  const { socket, received, requestId, close } = openRequest({ type: 'host.status' });
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it('accepts a current Host status and preserves extensions', async () => {
  const { socket, received, requestId, close } = openRequest({ type: 'host.status' });
  const result = { ...currentHostStatus, profiles: [{ name: 'default' }], extension: true };
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});

it.each([
  {},
  { id: 'other' },
  { id: 'parent', member: { id: 'worker', parentSessionId: 'parent', agentSessionId: 'other' } },
  { id: 'other', member: { id: 'worker', parentSessionId: 'parent', agentSessionId: 'selected' } },
  { id: 'selected', cursor: '1.5' },
  { id: 'selected', latestRun: { status: 'running' } },
  { id: 'selected', todos: {} },
])('rejects a malformed or unrelated session summary %#', async (result) => {
  const { socket, received, requestId, close } = openRequest({
    type: 'session.query',
    sessionId: 'selected',
  });
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).rejects.toMatchObject({ code: 'INVALID_REPLY' });
  } finally {
    close();
  }
});

it.each([
  { id: 'selected', extension: { keep: true } },
  {
    id: 'parent',
    member: { id: 'worker', parentSessionId: 'parent', agentSessionId: 'selected' },
    cursor: '9223372036854775806',
    latestRun: { id: 'run-1', status: 'running' },
  },
])('accepts a compatible main or member session summary %#', async (result) => {
  const { socket, received, requestId, close } = openRequest({
    type: 'session.query',
    sessionId: 'selected',
  });
  try {
    socket.emit('data', encodeReply({ requestId, ok: true, result }));
    await expect(received).resolves.toEqual({ requestId, ok: true, result });
  } finally {
    close();
  }
});
