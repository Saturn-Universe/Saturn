import { describe, expect, it } from 'vitest';
import { decodeCommand, IpcFrameReader, parsePlannerConfig } from './index.js';

it('reads newline-delimited frames individually and measures their UTF-8 bodies', () => {
  const reader = new IpcFrameReader(3);
  reader.append('文');
  expect(reader.take()).toBeUndefined();
  reader.append('\nabc\nxy');
  expect(reader.take()).toBe('文');
  expect(reader.take()).toBe('abc');
  expect(reader.take()).toBeUndefined();
  reader.append('z\n');
  expect(reader.take()).toBe('xyz');
  reader.append('文a');
  expect(reader.take()).toBeNull();
});

it('decodes only canonical decimal event positions in the signed 64-bit range', () => {
  const decodeAfter = (after: unknown) =>
    decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'req-1',
        commandId: 'cmd-1',
        command: { type: 'run.timeline', runId: 'run-1', after },
      }),
    ).command;

  for (const after of ['0', '9007199254740993', '9223372036854775807']) {
    expect(decodeAfter(after)).toMatchObject({ after });
  }
  for (const after of [
    1,
    null,
    '',
    '01',
    '-1',
    '1.0',
    '1\n',
    '9223372036854775808',
    '10000000000000000000',
  ]) {
    expect(() => decodeAfter(after)).toThrow(expect.objectContaining({ code: 'INVALID_COMMAND' }));
  }
});

it('decodes session export requests with and without a snapshot boundary', () => {
  const decodeExport = (fields: Record<string, unknown>) =>
    decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'export-request',
        commandId: 'export',
        command: { type: 'session.export', sessionId: 'session-1', after: '10', ...fields },
      }),
    ).command;

  expect(decodeExport({})).not.toHaveProperty('through');
  expect(decodeExport({ through: '9007199254740993' })).toMatchObject({ through: '9007199254740993' });
  expect(() => decodeExport({ through: '2.5' })).toThrow(
    expect.objectContaining({ code: 'INVALID_COMMAND' }),
  );
});

it('keeps the published progress request limit between 1 and 128 events', () => {
  const decodeProgress = (limit: number) =>
    decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'req-1',
        commandId: 'cmd-1',
        command: { type: 'run.progress', runId: 'run-1', after: '0', limit },
      }),
    ).command;
  for (const limit of [1, 128]) expect(decodeProgress(limit)).toMatchObject({ limit });
  for (const limit of [0, 129]) {
    expect(() => decodeProgress(limit)).toThrow(expect.objectContaining({ code: 'INVALID_COMMAND' }));
  }
});

describe('protocol planner schemas', () => {
  it('parses valid planner configs and rejects invalid ones', () => {
    expect(parsePlannerConfig({ mode: 'auto', maxMembers: 4, concurrency: 2 })).toEqual({
      mode: 'auto',
      maxMembers: 4,
      concurrency: 2,
    });
    expect(parsePlannerConfig({ mode: 'auto', maxMembers: 16 }).maxMembers).toBe(16);
    expect(() => parsePlannerConfig({ mode: 'auto', maxMembers: 0 })).toThrow(
      expect.objectContaining({ code: 'INVALID_TEAM_CONFIG' }),
    );
  });

  it('decodes run.submit with planner and teamPreset fields', () => {
    const command = decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'req-1',
        commandId: 'cmd-1',
        command: {
          type: 'run.submit',
          input: {
            workspaceId: 'w-1',
            sessionId: 's-1',
            content: [{ type: 'text', text: 'hello' }],
            planner: { mode: 'force_team', maxMembers: 3, concurrency: 2 },
            teamPreset: 'review-pair',
          },
        },
      }),
    );
    expect(command.command.type).toBe('run.submit');
    if (command.command.type === 'run.submit') {
      expect(command.command.input.planner).toEqual({ mode: 'force_team', maxMembers: 3, concurrency: 2 });
      expect(command.command.input.teamPreset).toBe('review-pair');
    }
  });

  it('decodes run.submit with config.continuation', () => {
    const command = decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'req-2',
        commandId: 'cmd-2',
        command: {
          type: 'run.submit',
          input: {
            workspaceId: 'w-1',
            sessionId: 's-1',
            content: [{ type: 'text', text: 'hello' }],
            config: {
              continuation: { enabled: true, maxTurns: 3 },
            },
          },
        },
      }),
    );
    expect(command.command.type).toBe('run.submit');
    if (command.command.type === 'run.submit') {
      expect(command.command.input.config?.continuation).toEqual({ enabled: true, maxTurns: 3 });
    }
  });

  it('decodes run.submit with planner.search and config.search', () => {
    const command = decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'req-3',
        commandId: 'cmd-3',
        command: {
          type: 'run.submit',
          input: {
            workspaceId: 'w-1',
            sessionId: 's-1',
            content: [{ type: 'text', text: 'hello' }],
            planner: {
              mode: 'auto',
              search: {
                mode: 'selective',
                isolation: 'readonly',
                triggers: ['planning_phase', 'model_fork'],
              },
            },
            config: {
              search: {
                mode: 'selective',
                isolation: 'isolated',
                maxRollouts: 6,
                maxBudgetRatio: 0.4,
              },
            },
          },
        },
      }),
    );
    expect(command.command.type).toBe('run.submit');
    if (command.command.type === 'run.submit') {
      expect(command.command.input.planner?.search?.mode).toBe('selective');
      expect(command.command.input.config?.search?.maxRollouts).toBe(6);
    }
  });

  it('decodes run.submit with top-level and config teamHint', () => {
    const command = decodeCommand(
      JSON.stringify({
        protocolVersion: 1,
        requestId: 'req-4',
        commandId: 'cmd-4',
        command: {
          type: 'run.submit',
          input: {
            workspaceId: 'w-1',
            sessionId: 's-1',
            content: [{ type: 'text', text: 'hello' }],
            teamHint: { force: true, maxMembers: 4, concurrency: 2 },
            config: {
              teamHint: { force: false, maxMembers: 6, concurrency: 3 },
            },
          },
        },
      }),
    );
    expect(command.command.type).toBe('run.submit');
    if (command.command.type === 'run.submit') {
      expect(command.command.input.teamHint).toEqual({ force: true, maxMembers: 4, concurrency: 2 });
      expect(command.command.input.config?.teamHint).toEqual({ force: false, maxMembers: 6, concurrency: 3 });
    }
  });
});
