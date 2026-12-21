import { it, expect, describe } from 'vitest';
import {
  decodeCommand,
  decodeReply,
  encodeReply,
  maxFrameBytes,
  validHostCommandResult,
} from '@saturn-universe/protocol';
import { config } from './fixtures/event-fixtures.js';
import { RuntimeError, validateArtifactRef } from '@saturn-universe/core';
import { readFile } from 'node:fs/promises';

it('validates local protocol input and replies without treating unsupported commands as successful execution', () => {
  const envelope = { protocolVersion: 1, requestId: 'request', commandId: 'command' };
  expect(
    decodeCommand(JSON.stringify({ ...envelope, command: { type: 'workspace.query' } })).command.type,
  ).toBe('workspace.query');
  for (const command of [
    { type: 'unknown' },
    { type: 'run.submit', input: { workspaceId: 'w', sessionId: 's', content: [], config } },
    {
      type: 'run.submit',
      input: {
        workspaceId: 'w',
        sessionId: 's',
        content: [{ type: 'text', text: 'x' }],
        config: { ...config, limits: { ...config.limits, maxSteps: -1 } },
      },
    },
    { type: 'tool.approval.resolve', decision: 'yes' },
  ])
    expect(() => decodeCommand(JSON.stringify({ ...envelope, command }))).toThrow('invalid');
  expect(() =>
    decodeCommand(JSON.stringify({ ...envelope, protocolVersion: 2, command: { type: 'workspace.query' } })),
  ).toThrow('version');
  const failure = {
    requestId: 'request',
    ok: false as const,
    error: { code: 'UNSUPPORTED', message: 'M1 does not execute run.resume', retryable: false },
  };
  expect(decodeReply(encodeReply(failure))).toEqual(failure);
  expect(() => decodeReply('{"requestId":"request","ok":true}')).toThrow('invalid Host reply');
});

const envelope = { protocolVersion: 1, requestId: 'request', commandId: 'command' };
const artifact = {
  artifactId: `sha256:${'a'.repeat(64)}`,
  sha256: 'a'.repeat(64),
  mediaType: 'image/png',
  byteLength: 0,
};
const submit = (content: unknown = [{ type: 'text', text: 'hello' }]) => ({
  type: 'run.submit',
  input: { workspaceId: 'w', sessionId: 's', content, config },
});
const decode = (command: unknown) => decodeCommand(JSON.stringify({ ...envelope, command }));

function rejects(action: () => unknown, code: string) {
  expect(action).toThrow(RuntimeError);
  expect(action).toThrow(expect.objectContaining({ code }));
}

describe('protocol entry contracts', () => {
  it.each(['', '{', '{"secret":oops}', 'not JSON'])('converts invalid JSON %j to a safe error', (text) => {
    rejects(() => decodeReply(text), 'INVALID_REPLY');
    expect(() => decodeReply(text)).toThrow('invalid Host reply');
    rejects(() => decodeCommand(text), 'INVALID_COMMAND');
  });

  it('checks replies, nested JSON and strict fields', () => {
    const replies = [
      { requestId: 'r', ok: true as const, result: { nested: [null, true, { text: 'x' }] } },
      { requestId: 'r', ok: false as const, error: { code: 'FAILED', message: 'safe', retryable: false } },
    ];
    for (const reply of replies) expect(decodeReply(encodeReply(reply))).toEqual(reply);
    for (const value of [
      null,
      [],
      {},
      { requestId: 'r', ok: true },
      { ...replies[0], extra: 1 },
      { requestId: 'r', ok: false, error: { code: 'FAILED', message: 'x', retryable: 'no' } },
    ]) {
      rejects(() => decodeReply(JSON.stringify(value)), 'INVALID_REPLY');
    }
  });

  const commands = [
    { type: 'workspace.create', rootUri: 'file:///workspace' },
    { type: 'session.create', workspaceId: 'w', title: 'title' },
    { type: 'session.update', sessionId: 's', folder: 'removed', title: 'My chat' },
    { type: 'session.list', folder: 'all', search: 'chat' },
    { type: 'session.list', modeRef: 'ctf@1', offset: 30, limit: 30 },
    { type: 'workspace.query' },
    { type: 'session.query', sessionId: 's' },
    { type: 'run.query', runId: 'r' },
    { type: 'run.summary', runId: 'r' },
    { type: 'surface.query', agentSessionId: 'a' },
    { type: 'context.query', runId: 'r' },
    { type: 'host.status' },
    { type: 'host.shutdown' },
    submit(),
    { type: 'run.cancel', runId: 'r', reason: '' },
    { type: 'run.resume', runId: 'r' },
    {
      type: 'tool.approval.resolve',
      decision: {
        approvalId: 'a',
        toolCallId: 't',
        approved: true,
        decidedBy: 'user',
        decidedAt: '2026-11-10T00:00:00Z',
        reason: '',
      },
    },
    { type: 'tool.reconcile', toolCallId: 't', decision: { kind: 'not_applied', evidenceRef: 'e' } },
    {
      type: 'tool.reconcile',
      toolCallId: 't',
      decision: { kind: 'abandon_unknown', acceptedBy: 'u', reason: '' },
    },
    {
      type: 'tool.reconcile',
      toolCallId: 't',
      decision: {
        kind: 'completed',
        evidenceRef: 'e',
        result: {
          toolCallId: 't',
          effect: 'applied',
          outcome: { status: 'success', content: [], data: { nested: [1] } },
        },
      },
    },
  ];
  it.each(commands)('decodes $type and rejects extra fields', (command) => {
    expect(decode(command).command).toEqual(command);
    rejects(() => decode({ ...command, extra: true }), 'INVALID_COMMAND');
    // Every branch has a discriminator; required fields are checked separately below.
    rejects(() => decode({ ...command, type: 'unsupported' }), 'INVALID_COMMAND');
  });

  it('validates the run summary status, run identity and compact result shape', () => {
    const { command } = decode({ type: 'run.summary', runId: 'r' });
    expect(validHostCommandResult(command, { runId: 'r', status: 'completed' })).toBe(true);
    for (const invalid of [
      { runId: 'different', status: 'completed' },
      { runId: 'r', status: 'unknown' },
      { runId: 'r', status: 'completed', tools: [] },
    ]) {
      expect(validHostCommandResult(command, invalid)).toBe(false);
    }
    rejects(() => decode({ type: 'run.summary', runId: '' }), 'INVALID_COMMAND');
  });

  it('rejects missing, invalid and oversized command data', () => {
    for (const command of [
      { type: 'workspace.create', rootUri: '' },
      { type: 'session.create', workspaceId: '', title: 'x' },
      { type: 'session.list', modeRef: 'bad mode' },
      { type: 'session.update', sessionId: 's' },
      { type: 'session.update', sessionId: 's', folder: 'deleted' },
      { type: 'session.update', sessionId: 's', title: '   ' },
      { type: 'session.query' },
      { type: 'run.query', runId: '' },
      { type: 'surface.query' },
      { type: 'context.query' },
      { type: 'run.cancel', runId: 'r' },
      { type: 'run.resume' },
      submit([]),
      {
        ...submit(),
        input: { ...submit().input, config: { ...config, limits: { ...config.limits, maxSteps: -1 } } },
      },
      {
        ...submit(),
        input: { ...submit().input, config: { ...config, limits: { ...config.limits, modelTimeoutMs: 0 } } },
      },
      { type: 'tool.approval.resolve', decision: {} },
      { type: 'tool.reconcile', toolCallId: 't', decision: { kind: 'not_applied' } },
    ])
      rejects(() => decode(command), 'INVALID_COMMAND');
    rejects(
      () =>
        decodeCommand(
          JSON.stringify({ ...envelope, protocolVersion: 2, command: { type: 'workspace.query' } }),
        ),
      'INVALID_COMMAND',
    );
    rejects(() => decodeCommand(' '.repeat(maxFrameBytes + 1)), 'INVALID_COMMAND');
  });

  it('preserves optional fields and open JSON only where declared', () => {
    const command = submit([
      { type: 'image', artifact, alt: 'alt' },
      { type: 'file', artifact, name: 'file.png' },
    ]);
    command.input = {
      ...command.input,
      config: {
        ...config,
        responses: { ...config.responses, extensionOptions: { nested: { x: [1, true] } } },
      },
    };
    expect(decode(command).command).toEqual(command);
    const unlimitedSubmit = {
      ...submit(),
      input: {
        ...submit().input,
        permissionMode: 'strict' as const,
        config: {
          ...config,
          limits: {
            ...config.limits,
            maxModelAttempts: 0,
            maxToolCalls: 0,
            maxSteps: 0,
            maxTotalTokens: 0,
            subagentMaxModelAttempts: 0,
          },
        },
      },
    };
    expect(decode(unlimitedSubmit).command).toEqual(unlimitedSubmit);
    rejects(
      () => decode(submit([{ type: 'image', artifact: { ...artifact, extra: 1 } }])),
      'INVALID_COMMAND',
    );
  });

  it('matches Core ArtifactRef runtime rules at the protocol boundary', () => {
    expect(validateArtifactRef(artifact)).toEqual(artifact);
    expect(decode(submit([{ type: 'image', artifact }])).command.type).toBe('run.submit');
    const invalid = [
      { artifactId: 'bad' },
      { sha256: 'b'.repeat(64) },
      { mediaType: 'image/ png' },
      { mediaType: ' image/png' },
      { mediaType: 'image/png\t' },
      { mediaType: '' },
      { mediaType: 'x'.repeat(201) },
      { byteLength: -1 },
      { byteLength: 0.5 },
      { byteLength: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const patch of invalid) {
      const value = { ...artifact, ...patch };
      rejects(() => validateArtifactRef(value), 'ARTIFACT_REF_INVALID');
      rejects(() => decode(submit([{ type: 'image', artifact: value }])), 'INVALID_COMMAND');
    }
  });
});

it('accepts the runtime command examples through the actual protocol boundary', async () => {
  const commands: Record<string, unknown>[] = JSON.parse(
    await readFile('tests/fixtures/runtime-commands.json', 'utf8'),
  );
  expect(commands.length).toBeGreaterThan(10);
  for (const input of commands) {
    const wire = input.protocolVersion
      ? input
      : { protocolVersion: 1, requestId: 'example', commandId: 'example', command: input };
    expect(() => decodeCommand(JSON.stringify(wire))).not.toThrow();
  }
});
