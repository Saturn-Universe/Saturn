import { describe, expect, it } from 'vitest';
import {
  acceptsModelResponse,
  DEFAULT_MODE_REF,
  eventPositionCodec,
  isTerminalRunEventType,
  isTerminalRunStatus,
  matchesModeSelector,
  ownerAllowsRoute,
  plannerMemberId,
  resolveModeSelector,
  streamsRequiredForCommit,
  teamConcurrency,
  toolAbortGraceIssue,
  transitionRun,
  validatePlannerConfig,
  validateTeamConfig,
  resolveEffectiveTeamConcurrency,
  type AgentResult,
  type AgentExecutionScope,
  type AgentSessionId,
  type MessageId,
  type RunCompletionContext,
  type RunCompletionPolicy,
  type RunId,
  type RunState,
  type SessionId,
  type TurnId,
} from './index.js';

describe('mode selection', () => {
  const modes = [
    { ref: DEFAULT_MODE_REF },
    { ref: 'review@2' },
    { ref: 'review@10' },
    { ref: 'review-tools@20' },
    { ref: 'preview@alpha' },
    { ref: 'preview@beta' },
    { ref: 'm4-c@2' },
  ] as const;

  it.each([
    ['review@2', 'review@2'],
    ['review', 'review@10'],
    ['preview', 'preview@beta'],
    ['default', DEFAULT_MODE_REF],
    ['m4-c', DEFAULT_MODE_REF],
    ['m4-c@2', 'm4-c@2'],
    ['review@3', undefined],
    ['unknown', undefined],
  ])('resolves selector %s to %s', (selector, expected) => {
    expect(resolveModeSelector(selector, modes)?.ref).toBe(expected);
  });

  it('matches the selected catalog entry against the active mode', () => {
    expect(matchesModeSelector('review', 'review@2', modes)).toBe(false);
    expect(matchesModeSelector('review', 'review@10', modes)).toBe(true);
    expect(matchesModeSelector('review@2', 'review@2', modes)).toBe(true);
    expect(matchesModeSelector('review@2', 'review@2', [])).toBe(false);
    expect(matchesModeSelector('review@3', 'review@2', modes)).toBe(false);
    expect(matchesModeSelector('m4-c', DEFAULT_MODE_REF, modes)).toBe(true);
  });
});

describe('event positions', () => {
  it('round trips exact signed int64 values', () => {
    for (const value of ['0', '9007199254740993', '9223372036854775807']) {
      expect(
        eventPositionCodec.fromDatabase(eventPositionCodec.toDatabase(eventPositionCodec.parse(value))),
      ).toBe(value);
    }
  });
  it('rejects non-canonical and out-of-range values', () => {
    for (const value of ['', '-1', '+1', '00', '1.0', '1e2', '9223372036854775808']) {
      expect(() => eventPositionCodec.parse(value)).toThrow();
    }
    expect(() => eventPositionCodec.fromDatabase(-1n)).toThrow();
    expect(() => eventPositionCodec.parse(1)).toThrow();
  });
});

it('deduplicates commit streams and requires a Run guard only for scoped agent events', () => {
  const route = {
    kind: 'agent_session',
    workspaceId: 'workspace',
    sessionId: 'session',
    agentId: 'agent',
    agentSessionId: 'agent:scoped',
    runId: 'run',
  } as AgentExecutionScope;
  const { runId, ...sessionRoute } = route;
  const streams = streamsRequiredForCommit([
    { scope: route },
    { scope: { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId } },
    { scope: route },
    { scope: { ...sessionRoute, agentSessionId: 'agent:session' as AgentSessionId } },
  ]);
  expect([...streams]).toEqual([
    ['agent_session:agent:scoped', { kind: 'agent_session', id: 'agent:scoped' }],
    ['run:run', { kind: 'run', id: 'run' }],
    ['agent_session:agent:session', { kind: 'agent_session', id: 'agent:session' }],
  ]);
});

it('allows omitted tool cleanup grace and whole milliseconds from zero to five seconds', () => {
  for (const value of [undefined, 0, 5000]) expect(toolAbortGraceIssue(value)).toBeUndefined();
  for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
    expect(toolAbortGraceIssue(value)).toBe('invalid-count');
  expect(toolAbortGraceIssue(5001)).toBe('above-limit');
});

describe('team configuration', () => {
  const member = (id: string, parent = 'main') => ({ id, parent, task: `Task for ${id}` });

  it('accepts large unordered rooted trees within the depth limit', () => {
    const members = [
      member('leaf', 'parent'),
      member('parent'),
      ...Array.from({ length: 256 }, (_, index) => member(`worker-${index}`)),
    ];
    const team = { members };
    expect(() => validateTeamConfig(team)).not.toThrow();
    expect(teamConcurrency(team)).toBe(4);
    expect(resolveEffectiveTeamConcurrency(undefined)).toBe(4);
    const limits = { teamDefaultConcurrency: 3, teamMaxConcurrency: 5 };
    expect(resolveEffectiveTeamConcurrency(undefined, limits)).toBe(3);
    expect(resolveEffectiveTeamConcurrency(2, limits)).toBe(2);
    expect(resolveEffectiveTeamConcurrency(8, limits)).toBe(5);
    expect(teamConcurrency({ ...team, concurrency: 2 })).toBe(2);
    expect(() => validateTeamConfig({ members, concurrency: 64 })).not.toThrow();
  });

  it.each([
    { members: [member('main')] },
    { members: [member('same'), member('same')] },
    { members: [member('missing', 'unknown')] },
    { members: [member('a', 'b'), member('b', 'a')] },
    { members: [member('a'), member('b', 'a'), member('c', 'b')] },
    { members: [member('invalid id')] },
    { members: [{ ...member('empty'), task: '  ' }] },
    { members: [], concurrency: 0 },
    { members: [], concurrency: 1.5 },
    { members: [], concurrency: Number.MAX_SAFE_INTEGER + 1 },
  ])('rejects invalid roots, ancestry, member fields and concurrency (%j)', (team) => {
    expect(() => validateTeamConfig(team)).toThrow(expect.objectContaining({ code: 'INVALID_TEAM_CONFIG' }));
  });
});

describe('planner configuration', () => {
  it('accepts valid auto and force_team configs within bounds', () => {
    expect(plannerMemberId).toBe('planner');
    expect(() => validatePlannerConfig({ mode: 'auto' })).not.toThrow();
    expect(() =>
      validatePlannerConfig({ mode: 'force_team', maxMembers: 300, concurrency: 64 }),
    ).not.toThrow();
  });

  it.each([
    null,
    {},
    { mode: 'manual' },
    { mode: 'auto', maxMembers: 0 },
    { mode: 'auto', maxMembers: 1.5 },
    { mode: 'auto', concurrency: 0 },
    { mode: 'auto', concurrency: '2' },
  ])('rejects invalid planner config (%j)', (planner) => {
    expect(() => validatePlannerConfig(planner)).toThrow(
      expect.objectContaining({ code: 'INVALID_TEAM_CONFIG' }),
    );
  });
});

describe('owner and execution state', () => {
  const sessionId = 's1' as SessionId;
  const runId = 'r1' as RunId;
  it('preserves ownership when routing', () => {
    expect(ownerAllowsRoute({ scope: 'run', sessionId, runId }, { sessionId, runId })).toBe(true);
    expect(ownerAllowsRoute({ scope: 'run', sessionId, runId }, { sessionId })).toBe(false);
    expect(ownerAllowsRoute({ scope: 'session', sessionId }, { sessionId: 's2' as SessionId })).toBe(false);
    expect(ownerAllowsRoute({ scope: 'project' }, { sessionId: 's2' as SessionId, runId })).toBe(true);
  });
  it('rejects responses after cancellation while allowing paused responses', () => {
    expect(acceptsModelResponse('paused')).toBe(true);
    expect(acceptsModelResponse('cancelling')).toBe(false);
    expect(acceptsModelResponse('cancelled')).toBe(false);
  });
  it('distinguishes final Runs from pauses and outstanding cancellation', () => {
    const values = [
      'created',
      'running',
      'paused',
      'cancelling',
      'completed',
      'failed',
      'cancelled',
      'interrupted',
    ];
    expect(values.filter(isTerminalRunStatus)).toEqual(['completed', 'failed', 'cancelled']);
  });
  it('classifies the durable events that end a Run', () => {
    const types = [
      'run.paused',
      'run.cancel_requested',
      'turn.completed',
      'model.failed',
      'run.completed',
      'run.failed',
      'run.cancelled',
    ];
    expect(types.filter(isTerminalRunEventType)).toEqual(['run.completed', 'run.failed', 'run.cancelled']);
  });
  it('enforces run transitions and prevents terminal runs from restarting', () => {
    expect(transitionRun('created', 'run.started')).toBe('running');
    expect(transitionRun('running', 'run.paused')).toBe('paused');
    expect(transitionRun('paused', 'run.resumed')).toBe('running');
    expect(transitionRun('paused', 'run.cancel_requested')).toBe('cancelling');
    expect(transitionRun('cancelling', 'run.cancelled')).toBe('cancelled');
    expect(transitionRun('running', 'run.completed')).toBe('completed');
    expect(transitionRun('created', 'run.failed')).toBe('failed');
    expect(transitionRun('paused', 'run.failed')).toBe('failed');
    expect(transitionRun('cancelling', 'run.failed')).toBe('failed');
    expect(() => transitionRun('cancelling', 'run.completed')).toThrow();
    expect(() => transitionRun('completed', 'run.started')).toThrow();
  });
});

describe('completion policy contract compatibility', () => {
  it('supports both legacy sync 2-arg policies and async rich 3-arg policies', async () => {
    const legacyPolicy: RunCompletionPolicy = {
      decide(state, result) {
        if (state.status === 'cancelling') return 'cancel';
        return result.status === 'completed' ? 'complete' : 'fail';
      },
    };
    const richPolicy: RunCompletionPolicy = {
      async decide(_state, _result, context?: RunCompletionContext) {
        if (context && context.continuationTurnsUsed < context.maxContinuationTurns) {
          return { kind: 'continue', reason: 'verify', input: 'Run verification tests' };
        }
        return { kind: 'complete' };
      },
    };
    const state = {
      runId: 'r1' as RunId,
      status: 'running',
      lastRunSeq: 1,
      throughPosition: '1',
      activeTurnIds: [],
      blockedTurnIds: [],
      unresolvedCallIds: [],
      modelAttempts: 1,
      toolCallsStarted: 0,
      stepsStarted: 1,
      chargedUsage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
      reservedTokens: 0,
    } as unknown as RunState;
    const result: AgentResult = {
      status: 'completed',
      turnId: 't1' as TurnId,
      finalMessageId: 'm1' as MessageId,
      usage: state.chargedUsage,
    };
    expect(legacyPolicy.decide(state, result)).toBe('complete');
    await expect(
      richPolicy.decide(state, result, {
        runId: 'r1' as RunId,
        agentSessionId: 'as1' as AgentSessionId,
        turnId: 't1' as TurnId,
        continuationTurnsUsed: 0,
        maxContinuationTurns: 3,
        config: {
          modeRef: 'm1',
          model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
          policyVersion: '1',
          toolSetVersion: '1',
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
          continuation: { enabled: true, maxTurns: 3 },
        },
      }),
    ).resolves.toEqual({ kind: 'continue', reason: 'verify', input: 'Run verification tests' });
  });
});
