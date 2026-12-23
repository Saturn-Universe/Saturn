import { expect, it } from 'vitest';
import { canonicalJson } from '@saturn-universe/core';
import type {
  AgentId,
  AgentSessionId,
  EventDataMap,
  EventType,
  MessageId,
  RequestId,
  RunConfig,
  RunId,
  RuntimeEvent,
  SessionId,
  StepId,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { coreProjectionVersion, initialProjection, projectBatch, projectBatchWithChanges } from './index.js';
import type { ProjectionState } from './index.js';
import { projectTeamTurn } from './team.js';

const TS = '2026-01-01T00:00:00Z';

function makeRunConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    modeRef: 'm1',
    model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
    policyVersion: '1',
    toolSetVersion: '4',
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
    ...overrides,
  };
}

const defaultBinding = {
  profileId: 'p',
  profileRevision: '1',
  endpointFingerprint: 'fp',
  credentialScopeRef: 'cred',
  modelId: 'm',
  codecId: 'saturn-responses',
  codecVersion: 1,
  compatibilityKey: 'ck',
  capabilityDigest: 'cd',
};

function makeModelReq(
  id: RequestId,
  runId: RunId,
  agentSessionId: AgentSessionId,
  turnId: TurnId,
  surfaceSeq: number,
  config: RunConfig,
) {
  return {
    id,
    callGroupId: `cg-${id}`,
    attempt: 1,
    agentSessionId,
    runId,
    turnId,
    model: config.model,
    binding: defaultBinding,
    responses: {
      version: 1 as const,
      binding: defaultBinding,
      epochId: 'ep-1',
      decision: { kind: 'new' as const },
      fullInputDigest: canonicalJson([]),
      configurationDigest: 'cfg',
      replaySources: [],
      transport: { kind: 'local_replay' as const },
    },
    responsesOptions: config.responses,
    output: { kind: 'text' as const },
    maxOutputTokens: 100,
    budget: { estimatedInputTokens: 10, reservedTotalTokens: 110, accuracy: 'tokenizer' as const },
    context: { surfaceSeq, selectedMessageIds: [], assemblyHash: 'ah', providerVersions: {} },
  };
}

function makeModelResp(requestId: RequestId, responseId: string, text: string) {
  const outputItems = [
    {
      kind: 'message' as const,
      value: {
        type: 'message' as const,
        role: 'assistant' as const,
        id: `item-${responseId}`,
        content: [{ type: 'output_text', text }],
      },
    },
  ];
  return {
    requestId,
    providerResponseId: responseId,
    content: [{ type: 'text' as const, text }],
    toolCalls: [],
    turnDisposition: 'final' as const,
    finishReason: 'stop' as const,
    usage: { inputTokens: 10, outputTokens: 5, accuracy: 'reported' as const },
    continuation: {
      version: 1 as const,
      protocol: 'openai-responses' as const,
      binding: defaultBinding,
      epochId: 'ep-1',
      responseId,
      sourceRequestId: requestId,
      requestInputDigest: canonicalJson([]),
      configurationDigest: 'cfg',
      outputItems,
      outputDigest: canonicalJson(outputItems.map((i) => i.value)),
      providerMetadata: {},
      capture: { source: 'wire_json' as const, complete: true as const },
    },
  };
}

function fact<T extends EventType>(
  type: T,
  payload: EventDataMap[T],
  seq: number,
  options?: {
    scope?: RuntimeEvent<T>['scope'];
    stream?: RuntimeEvent<T>['stream'];
    streamSeq?: number;
  },
): RuntimeEvent<T> {
  return {
    type,
    payload,
    id: `event-${seq}`,
    eventVersion: 1,
    envelopeVersion: 1,
    scope: options?.scope ?? { kind: 'workspace', workspaceId: 'workspace' as WorkspaceId },
    stream: options?.stream ?? { kind: 'workspace', id: 'workspace' },
    streamSeq: options?.streamSeq ?? seq,
    position: String(seq),
    occurredAt: TS,
    recordedAt: TS,
    metadata: {
      actor: { kind: 'runtime', id: 'test' },
      correlationId: 'test',
      causationId: null,
      commandId: 'test',
      commandHash: 'test',
      commandEventIndex: 0,
      commandEventCount: 1,
    },
  } as RuntimeEvent<T>;
}

/**
 * Stateful sequence-tracking builder for projection scenarios.
 * Supports `.fork()` so branching assertions share an identical prefix without hand-numbering seqs.
 */
class ScenarioBuilder {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly runId: RunId;
  readonly config: RunConfig;
  private seq = 0;
  private streamSeqs = new Map<string, number>();

  constructor(options: { workspaceId?: WorkspaceId; sessionId: SessionId; runId: RunId; config: RunConfig }) {
    this.workspaceId = options.workspaceId ?? ('workspace' as WorkspaceId);
    this.sessionId = options.sessionId;
    this.runId = options.runId;
    this.config = options.config;
  }

  fork(): ScenarioBuilder {
    const copy = new ScenarioBuilder({
      workspaceId: this.workspaceId,
      sessionId: this.sessionId,
      runId: this.runId,
      config: this.config,
    });
    copy.seq = this.seq;
    copy.streamSeqs = new Map(this.streamSeqs);
    return copy;
  }

  private nextStreamSeq(kind: string, id: string): number {
    const key = `${kind}:${id}`;
    const next = (this.streamSeqs.get(key) ?? 0) + 1;
    this.streamSeqs.set(key, next);
    return next;
  }

  emit<T extends EventType>(
    type: T,
    payload: EventDataMap[T],
    scope: RuntimeEvent<T>['scope'],
    stream: RuntimeEvent<T>['stream'],
  ): RuntimeEvent<T> {
    const seq = ++this.seq;
    const streamSeq = this.nextStreamSeq(stream.kind, stream.id);
    return fact(type, payload, seq, { scope, stream, streamSeq });
  }

  wsEvent<T extends EventType>(type: T, payload: EventDataMap[T]): RuntimeEvent<T> {
    return this.emit(
      type,
      payload,
      { kind: 'workspace', workspaceId: this.workspaceId } as RuntimeEvent<T>['scope'],
      { kind: 'workspace', id: this.workspaceId },
    );
  }

  sessionEvent<T extends EventType>(type: T, payload: EventDataMap[T]): RuntimeEvent<T> {
    return this.emit(
      type,
      payload,
      {
        kind: 'session',
        workspaceId: this.workspaceId,
        sessionId: this.sessionId,
      } as RuntimeEvent<T>['scope'],
      { kind: 'session', id: this.sessionId },
    );
  }

  runEvent<T extends EventType>(type: T, payload: EventDataMap[T]): RuntimeEvent<T> {
    return this.emit(
      type,
      payload,
      {
        kind: 'run',
        workspaceId: this.workspaceId,
        sessionId: this.sessionId,
        runId: this.runId,
      } as RuntimeEvent<T>['scope'],
      { kind: 'run', id: this.runId },
    );
  }

  agentEvent<T extends EventType>(
    agentId: AgentId,
    agentSessionId: AgentSessionId,
    type: T,
    payload: EventDataMap[T],
    inRun = true,
  ): RuntimeEvent<T> {
    const scope = (
      inRun
        ? {
            kind: 'agent_session' as const,
            workspaceId: this.workspaceId,
            sessionId: this.sessionId,
            runId: this.runId,
            agentId,
            agentSessionId,
          }
        : {
            kind: 'agent_session' as const,
            workspaceId: this.workspaceId,
            sessionId: this.sessionId,
            agentId,
            agentSessionId,
          }
    ) as RuntimeEvent<T>['scope'];
    return this.emit(type, payload, scope, { kind: 'agent_session', id: agentSessionId });
  }

  bootstrapWorkspaceAndSession(
    mainAgentId: AgentId,
    mainAgentSessionId: AgentSessionId,
    title = 'S',
  ): RuntimeEvent[] {
    return [
      this.wsEvent('workspace.created', {
        workspace: { id: this.workspaceId, rootUri: 'file:///fixture', status: 'open', createdAt: TS },
      }),
      this.wsEvent('agent.created', {
        agent: {
          id: mainAgentId,
          workspaceId: this.workspaceId,
          role: 'main',
          defaultScope: 'session',
          modeRef: this.config.modeRef,
          createdAt: TS,
        },
      }),
      this.sessionEvent('session.created', {
        session: { id: this.sessionId, workspaceId: this.workspaceId, title, status: 'open', createdAt: TS },
      }),
      this.agentEvent(
        mainAgentId,
        mainAgentSessionId,
        'agent_session.created',
        {
          agentSession: {
            id: mainAgentSessionId,
            workspaceId: this.workspaceId,
            agentId: mainAgentId,
            owner: { scope: 'session', sessionId: this.sessionId },
            status: 'open',
            createdAt: TS,
          },
        },
        false,
      ),
      this.sessionEvent('session.agent.bound', {
        binding: {
          sessionId: this.sessionId,
          agentId: mainAgentId,
          agentSessionId: mainAgentSessionId,
          role: 'main',
        },
      }),
    ];
  }

  createRunAndAttachMain(
    mainAgentId: AgentId,
    mainAgentSessionId: AgentSessionId,
    inputMessageId: MessageId,
  ): RuntimeEvent[] {
    return [
      this.runEvent('run.created', {
        runId: this.runId,
        inputMessageId,
        workingDirectoryUri: 'file:///fixture',
      }),
      this.runEvent('run.agent.attached', {
        membership: {
          runId: this.runId,
          agentId: mainAgentId,
          agentSessionId: mainAgentSessionId,
          role: 'main',
          config: this.config,
        },
      }),
    ];
  }

  attachRunAgent(options: {
    agentId: AgentId;
    agentSessionId: AgentSessionId;
    agentRole: 'main' | 'specialist' | 'worker';
    membershipRole?: 'worker' | 'main';
    modeRef?: string;
    teamMemberId?: string;
    searchBranchId?: string;
    branchWorkingDirectoryUri?: string;
    config?: RunConfig;
  }): RuntimeEvent[] {
    return [
      this.wsEvent('agent.created', {
        agent: {
          id: options.agentId,
          workspaceId: this.workspaceId,
          role: options.agentRole,
          defaultScope: 'run',
          modeRef: options.modeRef ?? this.config.modeRef,
          createdAt: TS,
        },
      }),
      this.agentEvent(options.agentId, options.agentSessionId, 'agent_session.created', {
        agentSession: {
          id: options.agentSessionId,
          workspaceId: this.workspaceId,
          agentId: options.agentId,
          owner: { scope: 'run', sessionId: this.sessionId, runId: this.runId },
          status: 'open',
          createdAt: TS,
        },
      }),
      this.runEvent('run.agent.attached', {
        membership: {
          runId: this.runId,
          agentId: options.agentId,
          agentSessionId: options.agentSessionId,
          role: options.membershipRole ?? 'worker',
          ...(options.teamMemberId ? { teamMemberId: options.teamMemberId } : {}),
          ...(options.searchBranchId ? { searchBranchId: options.searchBranchId } : {}),
          ...(options.branchWorkingDirectoryUri
            ? { branchWorkingDirectoryUri: options.branchWorkingDirectoryUri }
            : {}),
          config: options.config ?? this.config,
        },
      }),
    ];
  }

  queueTurn(
    agentId: AgentId,
    agentSessionId: AgentSessionId,
    turnId: TurnId,
    ordinal: number,
    messageId: MessageId,
    text: string,
    options?: { steering?: true },
  ): RuntimeEvent[] {
    return [
      this.agentEvent(agentId, agentSessionId, 'turn.queued', { turnId, ordinal, inputMessageId: messageId }),
      this.userMessage(agentId, agentSessionId, turnId, messageId, text, options),
    ];
  }

  userMessage(
    agentId: AgentId,
    agentSessionId: AgentSessionId,
    turnId: TurnId,
    messageId: MessageId,
    text: string,
    options?: { steering?: true },
  ): RuntimeEvent {
    return this.agentEvent(agentId, agentSessionId, 'message.user.added', {
      ...(options?.steering !== undefined ? { steering: options.steering } : {}),
      message: {
        id: messageId,
        agentSessionId,
        runId: this.runId,
        turnId,
        role: 'user',
        content: [{ type: 'text', text }],
      },
    });
  }

  startTurn(agentId: AgentId, agentSessionId: AgentSessionId, turnId: TurnId): RuntimeEvent {
    return this.agentEvent(agentId, agentSessionId, 'turn.started', { turnId, startedAt: TS });
  }

  completeModelTurn(options: {
    agentId: AgentId;
    agentSessionId: AgentSessionId;
    turnId: TurnId;
    stepId: StepId;
    requestId: RequestId;
    assistantId: MessageId;
    responseId: string;
    text: string;
    surfaceSeq: number;
    usage?: { inputTokens: number; outputTokens: number; accuracy: 'reported' };
  }): RuntimeEvent[] {
    const { agentId, agentSessionId, turnId, stepId, requestId, assistantId, responseId, text, surfaceSeq } =
      options;
    return [
      this.agentEvent(agentId, agentSessionId, 'step.started', {
        step: { id: stepId, turnId, ordinal: 1, kind: 'model', status: 'running' },
      }),
      this.agentEvent(agentId, agentSessionId, 'model.requested', {
        stepId,
        request: makeModelReq(requestId, this.runId, agentSessionId, turnId, surfaceSeq, this.config),
      }),
      this.agentEvent(agentId, agentSessionId, 'model.responded', {
        stepId,
        response: makeModelResp(requestId, responseId, text),
      }),
      this.agentEvent(agentId, agentSessionId, 'message.assistant.added', {
        requestId,
        message: {
          id: assistantId,
          agentSessionId,
          runId: this.runId,
          turnId,
          role: 'assistant',
          content: [{ type: 'text', text }],
          toolCalls: [],
        },
      }),
      this.agentEvent(agentId, agentSessionId, 'step.completed', { stepId }),
      this.agentEvent(agentId, agentSessionId, 'turn.completed', {
        turnId,
        finalMessageId: assistantId,
        usage: options.usage ?? { inputTokens: 10, outputTokens: 5, accuracy: 'reported' },
      }),
    ];
  }
}

function apply(state: ProjectionState, events: readonly RuntimeEvent[]): ProjectionState {
  return projectBatch(state, events, canonicalJson);
}

it('copies only dictionaries touched by actual events and keeps unchanged index dictionaries shared', () => {
  const initial = initialProjection();
  const created = projectBatchWithChanges(
    initial,
    [
      fact(
        'workspace.created',
        {
          workspace: {
            id: 'workspace' as WorkspaceId,
            rootUri: 'file:///fixture',
            status: 'open',
            createdAt: TS,
          },
        },
        1,
      ),
    ],
    canonicalJson,
  );
  expect(created.state.workspaces).not.toBe(initial.workspaces);
  expect(created.state.calls).toBe(initial.calls);
  expect(created.state.steps).toBe(initial.steps);
  expect(created.state.indexes.runIdsBySession).toBe(initial.indexes.runIdsBySession);
  expect([...created.changes.workspaces]).toEqual(['workspace']);
  expect([...created.changes.steps]).toEqual([]);
  const { through: _through, indexes: _indexes, ...collections } = initial;
  expect(Object.keys(created.changes)).toEqual([...Object.keys(collections), 'messages']);
  expect(initial.workspaces).toEqual({});
});

it('supports frozen previous maps and never mutates them when a later event fails', () => {
  const initial = initialProjection();
  Object.freeze(initial.workspaces);
  const creation = fact(
    'workspace.created',
    {
      workspace: {
        id: 'workspace' as WorkspaceId,
        rootUri: 'file:///fixture',
        status: 'open',
        createdAt: TS,
      },
    },
    1,
  );
  const duplicate = { ...creation, id: 'event-2', streamSeq: 2, position: '2' } as RuntimeEvent;
  const before = canonicalJson(initial);
  expect(() => projectBatchWithChanges(initial, [creation, duplicate], canonicalJson)).toThrow();
  expect(canonicalJson(initial)).toBe(before);
});

it('projects dynamic planner runs for both single and team decisions', () => {
  expect(coreProjectionVersion).toBe(12);
  const mainAgentId = 'agent-main' as AgentId;
  const mainAs = 'as-main' as AgentSessionId;
  const plannerAgentId = 'agent-planner' as AgentId;
  const plannerAs = 'as-planner' as AgentSessionId;
  const runId = 'run-1' as RunId;
  const mainTurnId = 'turn-main' as TurnId;
  const mainMsgId = 'msg-main' as MessageId;
  const plannerTurnId = 'turn-planner' as TurnId;
  const plannerMsgId = 'msg-planner' as MessageId;

  const baseConfig = makeRunConfig({
    toolSetVersion: '1',
    planner: { mode: 'auto', maxMembers: 4, concurrency: 2 },
  });
  const b = new ScenarioBuilder({ sessionId: 'session' as SessionId, runId, config: baseConfig });

  let state = apply(initialProjection(), b.bootstrapWorkspaceAndSession(mainAgentId, mainAs, 'S'));
  state = apply(state, [
    ...b.createRunAndAttachMain(mainAgentId, mainAs, mainMsgId),
    ...b.attachRunAgent({
      agentId: plannerAgentId,
      agentSessionId: plannerAs,
      agentRole: 'specialist',
      modeRef: 'planner@1',
      config: { ...baseConfig, modeRef: 'planner@1' },
    }),
    ...b.queueTurn(mainAgentId, mainAs, mainTurnId, 1, mainMsgId, 'hi'),
    b.runEvent('run.started', { startedAt: '2026-01-01T00:00:01Z' }),
    ...b.queueTurn(plannerAgentId, plannerAs, plannerTurnId, 1, plannerMsgId, 'plan'),
  ]);

  // Team decision attaches workers atomically with run.team.planned
  const team = { members: [{ id: 'w1', parent: 'main', task: 'work 1' }], concurrency: 2 };
  const { planner: _planner, ...restConfig } = baseConfig;
  const teamBranch = b.fork();
  const withTeam = apply(state, [
    teamBranch.runEvent('run.team.planned', {
      plannerAgentSessionId: plannerAs,
      decision: 'team',
      reason: 'Parallelizable',
      summary: 'Summary',
      team,
    }),
    ...teamBranch.attachRunAgent({
      agentId: 'agent-w1' as AgentId,
      agentSessionId: 'as-w1' as AgentSessionId,
      agentRole: 'worker',
      teamMemberId: 'w1',
      config: { ...restConfig, team },
    }),
  ]);
  expect(withTeam.teams[runId]?.members).toHaveLength(2);
  expect(withTeam.teams[runId]?.members[0]).toMatchObject({
    id: 'main',
    turnId: mainTurnId,
    status: 'queued',
  });
  expect(withTeam.teams[runId]?.plan).toMatchObject({
    plannerAgentSessionId: plannerAs,
    decision: 'team',
    reason: 'Parallelizable',
    summary: 'Summary',
  });

  // Single decision creates a 1-member team with mainMember preserving mainTurn
  const singleBranch = b.fork();
  const withSingle = apply(state, [
    singleBranch.runEvent('run.team.planned', {
      plannerAgentSessionId: plannerAs,
      decision: 'single',
      reason: 'Simple',
      summary: 'Just do it',
    }),
  ]);
  expect(withSingle.teams[runId]?.members).toHaveLength(1);
  expect(withSingle.teams[runId]?.tasks).toEqual([]);
  expect(withSingle.teams[runId]?.plan?.summary).toBe('Just do it');

  // Main turn can start on single plan without error
  const afterMainStart = apply(withSingle, [singleBranch.startTurn(mainAgentId, mainAs, mainTurnId)]);
  expect(afterMainStart.teams[runId]?.members[0]?.status).toBe('running');

  // Structured planner fields and fallback flag are projected onto TeamPlanState
  const structuredBranch = b.fork();
  const withStructuredSingle = apply(state, [
    structuredBranch.runEvent('run.team.planned', {
      plannerAgentSessionId: plannerAs,
      decision: 'single',
      reason: 'Researched workspace',
      summary: 'Fix parser',
      fallback: false,
      evidence: ['  packages/core/src/index.ts:10  '],
      executionSteps: ['Edit index.ts', 'Run vitest'],
      verificationCriteria: ['vitest passes'],
    }),
  ]);
  expect(withStructuredSingle.teams[runId]?.plan).toMatchObject({
    decision: 'single',
    fallback: false,
    evidence: ['packages/core/src/index.ts:10'],
    executionSteps: ['Edit index.ts', 'Run vitest'],
    verificationCriteria: ['vitest passes'],
  });

  // Fallback cannot be set on team decision
  const invalidFallbackBranch = b.fork();
  expect(() =>
    apply(state, [
      invalidFallbackBranch.runEvent('run.team.planned', {
        plannerAgentSessionId: plannerAs,
        decision: 'team',
        reason: 'Invalid fallback',
        fallback: true,
        team,
      }),
    ]),
  ).toThrow(/fallback plan must be single/);

  // Main turn in single-plan run can complete and then accept a durable continuation turn
  let continued = apply(
    afterMainStart,
    singleBranch.completeModelTurn({
      agentId: mainAgentId,
      agentSessionId: mainAs,
      turnId: mainTurnId,
      stepId: 'step-1' as StepId,
      requestId: 'req-1' as RequestId,
      assistantId: 'msg-asst-1' as MessageId,
      responseId: 'resp-1',
      text: 'partial',
      surfaceSeq: 4,
    }),
  );
  expect(continued.teams[runId]?.members[0]?.status).toBe('completed');

  const contTurnId = 'turn-main-2' as TurnId;
  continued = apply(continued, [
    ...singleBranch.queueTurn(
      mainAgentId,
      mainAs,
      contTurnId,
      2,
      'msg-main-2' as MessageId,
      'Verify your fix',
    ),
    singleBranch.startTurn(mainAgentId, mainAs, contTurnId),
    ...singleBranch.completeModelTurn({
      agentId: mainAgentId,
      agentSessionId: mainAs,
      turnId: contTurnId,
      stepId: 'step-2' as StepId,
      requestId: 'req-2' as RequestId,
      assistantId: 'msg-asst-2' as MessageId,
      responseId: 'resp-2',
      text: 'verified',
      surfaceSeq: 13,
      usage: { inputTokens: 20, outputTokens: 10, accuracy: 'reported' },
    }),
  ]);
  expect(continued.teams[runId]?.members[0]).toMatchObject({
    id: 'main',
    turnId: contTurnId,
    status: 'completed',
  });
});

it('projects run.search.* lifecycle and ignores search branch turns in team projection', () => {
  const mainAgentId = 'agent-main' as AgentId;
  const mainAs = 'as-main' as AgentSessionId;
  const branchAgentId = 'agent-b1' as AgentId;
  const branchAs = 'as-b1' as AgentSessionId;
  const runId = 'run-search' as RunId;
  const mainMsgId = 'msg-main' as MessageId;

  const b = new ScenarioBuilder({
    sessionId: 'session' as SessionId,
    runId,
    config: makeRunConfig({ search: { mode: 'selective', isolation: 'isolated' } }),
  });

  const state = apply(initialProjection(), [
    ...b.bootstrapWorkspaceAndSession(mainAgentId, mainAs, 'Search'),
    ...b.createRunAndAttachMain(mainAgentId, mainAs, mainMsgId),
    ...b.queueTurn(mainAgentId, mainAs, 'turn-main' as TurnId, 1, mainMsgId, 'fix bug'),
    b.runEvent('run.started', { startedAt: '2026-01-01T00:00:01Z' }),
    b.runEvent('run.search.started', {
      searchId: 'main-b1',
      trigger: 'consecutive_failures',
      anchorAgentSessionId: mainAs,
      goal: 'fix bug',
      isolation: 'isolated',
      maxRollouts: 4,
      branchFactor: 2,
      maxDepth: 2,
      concurrency: 2,
    }),
    ...b.attachRunAgent({
      agentId: branchAgentId,
      agentSessionId: branchAs,
      agentRole: 'specialist',
      searchBranchId: 'b1',
      branchWorkingDirectoryUri: 'file:///fixture/.saturn/branches/main-b1/b1',
    }),
    ...b.queueTurn(branchAgentId, branchAs, 'turn-b1' as TurnId, 1, 'msg-b1' as MessageId, 'hypothesis 1'),
    b.runEvent('run.search.branch.created', {
      searchId: 'main-b1',
      branchId: 'b1',
      parentBranchId: null,
      depth: 1,
      mode: 'wider',
      hypothesis: 'Check parser off-by-one',
      strategy: 'Inspect parser.ts',
      agentSessionId: branchAs,
      workspaceKind: 'shallow_copy',
    }),
    b.runEvent('run.search.branch.evaluated', {
      searchId: 'main-b1',
      branchId: 'b1',
      hardScore: 1,
      softScore: 0.9,
      combinedScore: 0.97,
      verdict: 'solved',
      summary: 'Fixed parser and all tests pass',
    }),
    b.runEvent('run.search.converged', {
      searchId: 'main-b1',
      winnerBranchId: 'b1',
      outcome: 'solved',
      winnerSummary: 'Fixed parser and all tests pass',
      mergedReflections: [],
      mergedFiles: ['src/parser.ts'],
    }),
  ]);

  expect(state.searches[runId]).toHaveLength(1);
  expect(state.searches[runId]![0]).toMatchObject({
    searchId: 'main-b1',
    status: 'solved',
    winnerBranchId: 'b1',
    mergedFiles: ['src/parser.ts'],
  });
  expect(state.searches[runId]![0]!.branches[0]).toMatchObject({
    branchId: 'b1',
    status: 'solved',
    combinedScore: 0.97,
  });
});

it('projects dynamic spawn_team from main without attaching the completed trigger turn', () => {
  const mainAgentId = 'a-dyn-main' as AgentId;
  const mainAs = 'as-dyn-main' as AgentSessionId;
  const workerAgentId = 'a-dyn-w1' as AgentId;
  const workerAs = 'as-dyn-w1' as AgentSessionId;
  const runId = 'r-dyn' as RunId;
  const turn1Id = 't-dyn-1' as TurnId;
  const msg1Id = 'm-dyn-1' as MessageId;
  const workerTurnId = 't-dyn-w1' as TurnId;
  const workerMsgId = 'm-dyn-w1' as MessageId;
  const turn2Id = 't-dyn-2' as TurnId;
  const msg2Id = 'm-dyn-2' as MessageId;

  const baseConfig = makeRunConfig();
  const teamConfig = { members: [{ id: 'w1', parent: 'main', task: 'Do W1' }] };
  const b = new ScenarioBuilder({ sessionId: 's-dyn' as SessionId, runId, config: baseConfig });

  const afterSpawn = apply(initialProjection(), [
    ...b.bootstrapWorkspaceAndSession(mainAgentId, mainAs, 'Dynamic team'),
    ...b.createRunAndAttachMain(mainAgentId, mainAs, msg1Id),
    ...b.queueTurn(mainAgentId, mainAs, turn1Id, 1, msg1Id, 'do work'),
    b.runEvent('run.started', { startedAt: '2026-01-01T00:00:01Z' }),
    b.startTurn(mainAgentId, mainAs, turn1Id),
    ...b.completeModelTurn({
      agentId: mainAgentId,
      agentSessionId: mainAs,
      turnId: turn1Id,
      stepId: 'step-dyn-1' as StepId,
      requestId: 'req-dyn-1' as RequestId,
      assistantId: 'asst-dyn-1' as MessageId,
      responseId: 'r1',
      text: 'spawning',
      surfaceSeq: 4,
    }),
    b.runEvent('run.team.planned', {
      plannerAgentSessionId: mainAs,
      decision: 'team',
      reason: 'Dynamic split',
      team: teamConfig,
    }),
    ...b.attachRunAgent({
      agentId: workerAgentId,
      agentSessionId: workerAs,
      agentRole: 'worker',
      teamMemberId: 'w1',
      config: { ...baseConfig, team: teamConfig, workerSoftCheckpointMs: 300000 },
    }),
  ]);

  expect(afterSpawn.teams[runId]?.members[0]).toEqual({
    id: 'main',
    parent: null,
    agentSessionId: mainAs,
    status: 'waiting',
  });
  expect(afterSpawn.teams[runId]?.members[1]).toEqual({
    id: 'w1',
    parent: 'main',
    agentSessionId: workerAs,
    status: 'waiting',
  });

  const completeBranch = b.fork();
  const completed = apply(afterSpawn, [
    ...completeBranch.queueTurn(workerAgentId, workerAs, workerTurnId, 1, workerMsgId, 'Do W1'),
    completeBranch.startTurn(workerAgentId, workerAs, workerTurnId),
    ...completeBranch.completeModelTurn({
      agentId: workerAgentId,
      agentSessionId: workerAs,
      turnId: workerTurnId,
      stepId: 'step-dyn-w1' as StepId,
      requestId: 'req-dyn-w1' as RequestId,
      assistantId: 'asst-dyn-w1' as MessageId,
      responseId: 'rw1',
      text: 'w1 done',
      surfaceSeq: 4,
    }),
    completeBranch.runEvent('run.team.message.sent', {
      messageId: 'tm-1',
      from: 'w1',
      to: 'main',
      text: 'w1 done',
    }),
    completeBranch.runEvent('run.team.message.read', { messageId: 'tm-1', memberId: 'main' }),
    ...completeBranch.queueTurn(mainAgentId, mainAs, turn2Id, 2, msg2Id, 'synthesize'),
    completeBranch.startTurn(mainAgentId, mainAs, turn2Id),
    ...completeBranch.completeModelTurn({
      agentId: mainAgentId,
      agentSessionId: mainAs,
      turnId: turn2Id,
      stepId: 'step-dyn-2' as StepId,
      requestId: 'req-dyn-2' as RequestId,
      assistantId: 'asst-dyn-2' as MessageId,
      responseId: 'r2',
      text: 'final',
      surfaceSeq: 13,
    }),
  ]);
  expect(completed.teams[runId]?.members[0]).toMatchObject({
    id: 'main',
    turnId: turn2Id,
    status: 'completed',
  });

  // Projection invariants for soft-checkpoint mid-turn reminders (must set steering: true)
  // and freshly queued coordinator wake turns (must NOT set steering: true).
  const steeringBranch = b.fork();
  const workerRunning = apply(afterSpawn, [
    ...steeringBranch.queueTurn(workerAgentId, workerAs, workerTurnId, 1, workerMsgId, 'Do W1'),
    steeringBranch.startTurn(workerAgentId, workerAs, workerTurnId),
  ]);

  expect(() =>
    apply(workerRunning, [
      steeringBranch
        .fork()
        .userMessage(
          workerAgentId,
          workerAs,
          workerTurnId,
          'msg-soft-bad' as MessageId,
          '[Soft Checkpoint · 15m elapsed]',
        ),
    ]),
  ).toThrow('input does not match turn');

  const withSoftCheckpoint = apply(workerRunning, [
    steeringBranch
      .fork()
      .userMessage(
        workerAgentId,
        workerAs,
        workerTurnId,
        'msg-soft-ok' as MessageId,
        '[Soft Checkpoint · 15m elapsed]',
        { steering: true },
      ),
  ]);
  expect(withSoftCheckpoint.surfaces[workerAs]?.items.at(-1)?.message.role).toBe('user');
  const checkpoints = steeringBranch.fork();
  const reminder = checkpoints.userMessage(
    workerAgentId,
    workerAs,
    workerTurnId,
    'checkpoint' as MessageId,
    'checkpoint',
    { steering: true },
  );
  if (reminder.type !== 'message.user.added') throw new Error('unexpected event');
  const saved = apply(workerRunning, [
    {
      ...reminder,
      payload: {
        ...reminder.payload,
        steeringSource: 'system',
        checkpointLevel: 2,
        message: { ...reminder.payload.message, runtimeReminder: 'worker_checkpoint' },
      },
    },
  ]);
  expect(saved.turns[workerTurnId]?.workerProgress?.checkpointLevel).toBe(2);
  const report = (id: string) =>
    checkpoints.runEvent('run.team.message.sent', {
      messageId: 'notify:' + id,
      from: 'w1',
      to: 'main',
      text: 'new artifact',
    });
  const refreshed = apply(saved, [report('first')]);
  expect(refreshed.turns[workerTurnId]?.workerProgress?.checkpointLevel).toBe(0);
  const duplicate = apply(refreshed, [{ ...report('duplicate'), occurredAt: '2026-01-01T00:50:00Z' }]);
  expect(duplicate.turns[workerTurnId]?.workerProgress).toEqual(
    refreshed.turns[workerTurnId]?.workerProgress,
  );

  expect(() =>
    apply(
      workerRunning,
      steeringBranch.fork().queueTurn(mainAgentId, mainAs, turn2Id, 2, msg2Id, '[User Steering Directive]', {
        steering: true,
      }),
    ),
  ).toThrow('input does not match turn');

  const wokeMain = apply(
    workerRunning,
    steeringBranch.fork().queueTurn(mainAgentId, mainAs, turn2Id, 2, msg2Id, '[User Steering Directive]'),
  );
  expect(wokeMain.turns[turn2Id]?.status).toBe('queued');
});

it('preserves high-water team concurrency in asyncCoordinator incremental backfill waves while rejecting > ceiling', () => {
  const mainAgentId = 'ag-async-main' as AgentId;
  const mainAs = 'as-async-main' as AgentSessionId;
  const runId = 'run-async-conc' as RunId;
  const turn1Id = 'turn-async-1' as TurnId;
  const turn2Id = 'turn-async-2' as TurnId;
  const msg1Id = 'msg-async-1' as MessageId;
  const msg2Id = 'msg-async-2' as MessageId;

  const asyncConfig = makeRunConfig({
    modeRef: 'review@1',
    teamAsyncCoordinator: true,
    teamMaxConcurrency: 5,
  });
  const b = new ScenarioBuilder({ sessionId: 'sess-async-conc' as SessionId, runId, config: asyncConfig });

  const wave1Team = { members: [{ id: 'w1', parent: 'main', task: 'Solve A' }], concurrency: 5 };
  const wave2TeamReported = { members: [{ id: 'w2', parent: 'main', task: 'Solve B' }], concurrency: 2 };
  const wave3TeamTooHigh = { members: [{ id: 'w3', parent: 'main', task: 'Solve C' }], concurrency: 6 };

  const afterWave1 = apply(initialProjection(), [
    ...b.bootstrapWorkspaceAndSession(mainAgentId, mainAs, 'Async conc'),
    ...b.createRunAndAttachMain(mainAgentId, mainAs, msg1Id),
    ...b.queueTurn(mainAgentId, mainAs, turn1Id, 1, msg1Id, 'start'),
    b.runEvent('run.started', { startedAt: '2026-01-01T00:00:01Z' }),
    b.startTurn(mainAgentId, mainAs, turn1Id),
    ...b.completeModelTurn({
      agentId: mainAgentId,
      agentSessionId: mainAs,
      turnId: turn1Id,
      stepId: 'step-async-1' as StepId,
      requestId: 'req-async-1' as RequestId,
      assistantId: 'asst-async-1' as MessageId,
      responseId: 'r1',
      text: 'wave 1',
      surfaceSeq: 4,
    }),
    b.runEvent('run.team.planned', {
      plannerAgentSessionId: mainAs,
      decision: 'team',
      reason: 'Wave 1',
      team: wave1Team,
    }),
    ...b.attachRunAgent({
      agentId: 'ag-async-w1' as AgentId,
      agentSessionId: 'as-async-w1' as AgentSessionId,
      agentRole: 'worker',
      teamMemberId: 'w1',
      config: { ...asyncConfig, team: wave1Team, agentDepth: 1 },
    }),
  ]);
  expect(afterWave1.teams[runId]?.concurrency).toBe(5);

  const afterTurn2 = apply(afterWave1, [
    ...b.queueTurn(mainAgentId, mainAs, turn2Id, 2, msg2Id, 'backfill'),
    b.startTurn(mainAgentId, mainAs, turn2Id),
    ...b.completeModelTurn({
      agentId: mainAgentId,
      agentSessionId: mainAs,
      turnId: turn2Id,
      stepId: 'step-async-2' as StepId,
      requestId: 'req-async-2' as RequestId,
      assistantId: 'asst-async-2' as MessageId,
      responseId: 'r2',
      text: 'wave 2',
      surfaceSeq: 13,
    }),
  ]);

  const wave2Branch = b.fork();
  const afterWave2 = apply(afterTurn2, [
    wave2Branch.runEvent('run.team.planned', {
      plannerAgentSessionId: mainAs,
      decision: 'team',
      reason: 'Backfill wave 2 with smaller concurrency',
      team: wave2TeamReported,
    }),
    ...wave2Branch.attachRunAgent({
      agentId: 'ag-async-w2' as AgentId,
      agentSessionId: 'as-async-w2' as AgentSessionId,
      agentRole: 'worker',
      teamMemberId: 'w2',
      config: { ...asyncConfig, team: wave2TeamReported, agentDepth: 1 },
    }),
  ]);
  expect(afterWave2.teams[runId]?.concurrency).toBe(5);
  expect(afterWave2.teams[runId]?.members.map((m) => m.id)).toEqual(['main', 'w1', 'w2']);

  const wave3Branch = b.fork();
  expect(() =>
    apply(afterTurn2, [
      wave3Branch.runEvent('run.team.planned', {
        plannerAgentSessionId: mainAs,
        decision: 'team',
        reason: 'Wave 3',
        team: { members: wave3TeamTooHigh.members, concurrency: 5 },
      }),
      ...wave3Branch.attachRunAgent({
        agentId: 'ag-async-w3' as AgentId,
        agentSessionId: 'as-async-w3' as AgentSessionId,
        agentRole: 'worker',
        teamMemberId: 'w3',
        config: { ...asyncConfig, team: wave3TeamTooHigh, agentDepth: 1 },
      }),
    ]),
  ).toThrow('invalid team worker membership');
});

it('uses teamMaxConcurrency ceiling in projectTeamTurn under asyncCoordinator while enforcing the ceiling', () => {
  const state = initialProjection();
  const runId = 'run-proj-cap' as RunId;
  const mainAs = 'as-main' as AgentSessionId;
  const workerSessions = ['as-w1', 'as-w2', 'as-h1', 'as-h2'] as AgentSessionId[];
  state.indexes.mainMembershipByRun[runId] = mainAs;
  state.memberships[`${runId}:${mainAs}`] = {
    runId,
    agentId: 'ag-main' as AgentId,
    agentSessionId: mainAs,
    role: 'main',
    config: makeRunConfig({ modeRef: 'review@1', teamAsyncCoordinator: true, teamMaxConcurrency: 3 }),
  };
  // Persisted team.concurrency is 2, while asyncCoordinator allows up to teamMaxConcurrency (3) non-main workers.
  state.teams[runId] = {
    runId,
    concurrency: 2,
    members: [
      { id: 'main', parent: null, agentSessionId: mainAs, status: 'completed', turnId: 't-main' as TurnId },
      {
        id: 'w1',
        parent: 'main',
        agentSessionId: workerSessions[0]!,
        status: 'running',
        turnId: 't-w1' as TurnId,
      },
      {
        id: 'w2',
        parent: 'main',
        agentSessionId: workerSessions[1]!,
        status: 'completed',
        turnId: 't-w2' as TurnId,
      },
      {
        id: 'h1',
        parent: 'w2',
        agentSessionId: workerSessions[2]!,
        status: 'running',
        turnId: 't-h1' as TurnId,
      },
      {
        id: 'h2',
        parent: 'w2',
        agentSessionId: workerSessions[3]!,
        status: 'queued',
        turnId: 't-h2' as TurnId,
      },
    ],
    tasks: [],
    inbox: [],
  };

  const turnStarted = (turnId: TurnId, agentSessionId: AgentSessionId, seq: number) =>
    fact('turn.started', { turnId, startedAt: TS }, seq, {
      scope: {
        kind: 'agent_session',
        workspaceId: 'w' as WorkspaceId,
        sessionId: 's' as SessionId,
        agentId: 'a' as AgentId,
        agentSessionId,
        runId,
      },
      stream: { kind: 'agent_session', id: agentSessionId },
      streamSeq: 1,
    });

  // Starting 3rd concurrent worker (h2) succeeds even though team.concurrency is 2 (3 <= teamMaxConcurrency=3).
  expect(() =>
    projectTeamTurn(
      state,
      {
        id: 't-h2' as TurnId,
        runId,
        agentSessionId: workerSessions[3]!,
        inputMessageId: 'm-h2' as MessageId,
        ordinal: 1,
        status: 'running',
      },
      turnStarted('t-h2' as TurnId, workerSessions[3]!, 10),
    ),
  ).not.toThrow();

  // Attempting to start a 4th concurrent worker exceeds teamMaxConcurrency=3.
  const overflowSession = 'as-h3' as AgentSessionId;
  state.teams[runId] = {
    ...state.teams[runId]!,
    members: [
      ...state.teams[runId]!.members,
      { id: 'h3', parent: 'w2', agentSessionId: overflowSession, status: 'queued', turnId: 't-h3' as TurnId },
    ],
  };
  expect(() =>
    projectTeamTurn(
      state,
      {
        id: 't-h3' as TurnId,
        runId,
        agentSessionId: overflowSession,
        inputMessageId: 'm-h3' as MessageId,
        ordinal: 1,
        status: 'running',
      },
      turnStarted('t-h3' as TurnId, overflowSession, 11),
    ),
  ).toThrow('team concurrency exceeded');
});

it('replays a session mode selection and rejects a selection with an active Run', () => {
  const workspaceId = 'workspace' as WorkspaceId;
  const sessionId = 'session' as SessionId;
  const runId = 'run' as RunId;
  const state = initialProjection();
  state.workspaces[workspaceId] = {
    id: workspaceId,
    rootUri: 'file:///fixture',
    status: 'open',
    createdAt: TS,
  };
  state.sessions[sessionId] = { id: sessionId, workspaceId, title: 'Fixture', status: 'open', createdAt: TS };
  const selection = fact('session.mode.selected', { modeRef: 'beta@1' }, 1, {
    scope: { kind: 'session', workspaceId, sessionId },
    stream: { kind: 'session', id: sessionId },
  });
  expect(projectBatch(state, [selection], canonicalJson).sessions[sessionId]?.modeRef).toBe('beta@1');
  expect(state.sessions[sessionId]?.modeRef).toBeUndefined();

  state.runs[runId] = {
    id: runId,
    workspaceId,
    sessionId,
    createdAt: TS,
    status: 'created',
    inputMessageId: 'message' as MessageId,
    workingDirectoryUri: 'file:///fixture',
  };
  state.indexes.runIdsBySession[sessionId] = [runId];
  expect(() => projectBatch(state, [selection], canonicalJson)).toThrow('session has active work');
  expect(state.sessions[sessionId]?.modeRef).toBeUndefined();
});
