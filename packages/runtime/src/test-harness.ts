import { resolveEffectiveTeamConcurrency } from '@saturn-universe/core';
import type {
  AgentExecutionScope,
  AgentId,
  AgentInput,
  AgentResult,
  AgentSession,
  AgentSessionId,
  CommitReceipt,
  EventId,
  EventIntent,
  EventPosition,
  ExecutionEnvironment,
  MessageId,
  ModelAttemptState,
  RunConfig,
  RunId,
  RunState,
  RuntimeEvent,
  SearchTreeState,
  SessionId,
  SessionSurface,
  StepId,
  TeamState,
  ToolCallId,
  Turn,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { createRunLoop } from './run-loop.js';

export const TEST_WORKSPACE_ID = 'w-1' as WorkspaceId;
export const TEST_SESSION_ID = 's-1' as SessionId;
export const TEST_RUN_ID = 'r-1' as RunId;
export const TEST_MAIN_AGENT_ID = 'a-main' as AgentId;
export const TEST_MAIN_SESSION_ID = 'as-main' as AgentSessionId;
export const TEST_TS = '2026-01-01T00:00:00Z';

export const TEST_MAIN_ROUTE: AgentExecutionScope = {
  kind: 'agent_session',
  workspaceId: TEST_WORKSPACE_ID,
  sessionId: TEST_SESSION_ID,
  runId: TEST_RUN_ID,
  agentId: TEST_MAIN_AGENT_ID,
  agentSessionId: TEST_MAIN_SESSION_ID,
};

export function makeBaseRunConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    modeRef: 'm1',
    model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
    policyVersion: '1',
    toolSetVersion: '4',
    limits: {
      maxModelAttempts: 20,
      maxToolCalls: 20,
      maxSteps: 20,
      maxTotalTokens: 10000,
      wallTimeMs: 60000,
      modelTimeoutMs: 10000,
      toolTimeoutMs: 10000,
      maxParallelTools: 2,
    },
    retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
    responses: { storage: 'local_stateless' },
    continuation: { enabled: true, maxTurns: 3 },
    ...overrides,
  };
}

export function makeBaseRunState(overrides: Partial<RunState> = {}): RunState {
  return {
    runId: TEST_RUN_ID,
    status: 'created',
    lastRunSeq: 1,
    throughPosition: '1' as EventPosition,
    activeTurnIds: [],
    blockedTurnIds: [],
    unresolvedCallIds: [],
    modelAttempts: 1,
    toolCallsStarted: 0,
    stepsStarted: 1,
    chargedUsage: { inputTokens: 100, outputTokens: 50, accuracy: 'reported' },
    reservedTokens: 0,
    ...overrides,
  };
}

export function makeUserSurfaceItem(
  turnId: TurnId,
  messageId: MessageId,
  text: string,
  agentSessionId: AgentSessionId = TEST_MAIN_SESSION_ID,
  orderSeq = 1,
  sourceEventId = 'ev-init' as EventId,
): SessionSurface['items'][number] {
  return {
    sourceEventId,
    orderSeq,
    orderPart: 0,
    active: true,
    message: {
      id: messageId,
      agentSessionId,
      runId: TEST_RUN_ID,
      turnId,
      role: 'user',
      content: [{ type: 'text', text }],
    },
  };
}

export function createSurfaceReader(
  getItems: (agentSessionId: AgentSessionId) => SessionSurface['items'],
  defaultSessionId: AgentSessionId = TEST_MAIN_SESSION_ID,
) {
  return {
    async read(agentSessionId: AgentSessionId = defaultSessionId): Promise<SessionSurface> {
      const items = getItems(agentSessionId);
      return {
        agentSessionId,
        projectionVersion: 2,
        lastStreamSeq: Math.max(1, items.length),
        throughPosition: String(Math.max(1, items.length)) as EventPosition,
        generation: 1,
        groups: [],
        continuations: [],
        pendingRequestIds: [],
        items,
      };
    },
  };
}

export function createStateReader(options: {
  getRunState: () => RunState;
  getTeamState?: () => TeamState | null;
  getSearches?: () => SearchTreeState[];
  turns: Turn[];
  turnResults?: Map<TurnId, AgentResult>;
  defaultTurnResult?: () => AgentResult | null;
  modelAttemptsByTurn?: Map<TurnId, ModelAttemptState[]>;
  onRunRead?: () => void;
}) {
  return {
    async run() {
      options.onRunRead?.();
      return options.getRunState();
    },
    ...(options.getTeamState
      ? {
          async team() {
            return options.getTeamState!();
          },
        }
      : {}),
    ...(options.getSearches
      ? {
          async searches() {
            return options.getSearches!();
          },
        }
      : {}),
    async turn(id: TurnId) {
      return options.turns.find((t) => t.id === id)!;
    },
    async turns() {
      return options.turns;
    },
    async ownedAgentSessions(): Promise<readonly AgentSession[]> {
      return [];
    },
    async turnResult(id: TurnId) {
      return options.turnResults?.get(id) ?? options.defaultTurnResult?.() ?? null;
    },
    async steps() {
      return [];
    },
    async modelAttempts(id: TurnId) {
      return options.modelAttemptsByTurn?.get(id) ?? [];
    },
    async pendingTools() {
      return [];
    },
  };
}

export function createJournal(
  nextEventId: () => EventId,
  onAppend: (key: string, events: readonly EventIntent[]) => void,
  lastPosition = '10' as EventPosition,
) {
  const committed: { key: string; events: readonly EventIntent[] }[] = [];
  return {
    committed,
    journal: {
      event(type: EventIntent['type'], eventScope: EventIntent['scope'], payload: EventIntent['payload']) {
        return {
          id: nextEventId(),
          type,
          eventVersion: 1,
          scope: eventScope,
          occurredAt: TEST_TS,
          causationId: null,
          payload,
        } as EventIntent;
      },
      async receipt() {
        return null;
      },
      async append(key: string, events: readonly EventIntent[]) {
        committed.push({ key, events });
        onAppend(key, events);
        return {
          commandId: key as CommitReceipt['commandId'],
          events: events as unknown as readonly RuntimeEvent[],
          lastPosition,
          deduplicated: false,
        };
      },
    },
  };
}

export const unusedLoopDeps = {
  commit: {
    async commit() {
      throw new Error('unused');
    },
  },
  reader: {
    async snapshot() {
      throw new Error('unused');
    },
  },
  receipt: async () => null,
  hash: () => 'h',
  now: () => TEST_TS,
  epoch: 1,
  rootUri: 'file:///w',
  tools: {
    async read() {
      throw new Error('unused');
    },
    async pending() {
      return [];
    },
    async approval() {
      throw new Error('unused');
    },
  },
} as const;

export function makeSpawnTeamSurfaceItems(
  turnId: TurnId,
  options: {
    reason: string;
    members: { id: string; parent: string; task: string; workSubpath?: string }[];
    concurrency?: number;
    finalMessageId?: MessageId;
    includeAssistantCall?: boolean;
  },
): SessionSurface['items'][number][] {
  const callId = `tc-spawn-${turnId}` as ToolCallId;
  const asstId = `m-spawn-a-${turnId}` as MessageId;
  const finalId = options.finalMessageId ?? (`m-spawn-final-${turnId}` as MessageId);
  const team = {
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    members: options.members,
  };
  const items: SessionSurface['items'][number][] = [];
  if (options.includeAssistantCall !== false) {
    items.push({
      sourceEventId: `ev-s1-${turnId}` as EventId,
      orderSeq: 2,
      orderPart: 0,
      active: true,
      message: {
        id: asstId,
        agentSessionId: TEST_MAIN_SESSION_ID,
        runId: TEST_RUN_ID,
        turnId,
        role: 'assistant',
        content: [],
        toolCalls: [
          {
            id: callId,
            assistantMessageId: asstId,
            providerCallId: 'pc-spawn',
            callIndex: 0,
            toolName: 'spawn_team',
            toolVersion: '1',
            arguments: { kind: 'json', value: { reason: options.reason, members: options.members } },
          },
        ],
      },
    });
  }
  items.push({
    sourceEventId: `ev-s2-${turnId}` as EventId,
    orderSeq: 2,
    orderPart: 1,
    active: true,
    message: {
      id: `m-spawn-t-${turnId}` as MessageId,
      agentSessionId: TEST_MAIN_SESSION_ID,
      runId: TEST_RUN_ID,
      turnId,
      role: 'tool',
      result: {
        toolCallId: callId,
        effect: 'none',
        outcome: {
          status: 'success',
          content: [{ type: 'text', text: 'spawned' }],
          data: { kind: 'spawn_team', reason: options.reason, team },
        },
      },
    },
  });
  if (options.includeAssistantCall !== false) {
    items.push({
      sourceEventId: `ev-s3-${turnId}` as EventId,
      orderSeq: 3,
      orderPart: 0,
      active: true,
      message: {
        id: finalId,
        agentSessionId: TEST_MAIN_SESSION_ID,
        runId: TEST_RUN_ID,
        turnId,
        role: 'assistant',
        content: [{ type: 'text', text: 'Spawning team now.' }],
        toolCalls: [],
      },
    });
  }
  return items;
}

export function makeWorkerEnv(
  agentId: AgentId,
  agentSessionId: AgentSessionId,
  config: RunConfig,
): ExecutionEnvironment {
  return {
    route: {
      kind: 'agent_session',
      workspaceId: TEST_WORKSPACE_ID,
      sessionId: TEST_SESSION_ID,
      runId: TEST_RUN_ID,
      agentId,
      agentSessionId,
    },
    config: { ...config, agentDepth: 1 },
    workingDirectory: 'file:///w',
  };
}

export interface TeamHarnessContext {
  config: RunConfig;
  turns: Turn[];
  surfaceItems: SessionSurface['items'][number][];
  envs: Map<AgentSessionId, ExecutionEnvironment>;
  turnResults: Map<TurnId, AgentResult>;
  modelAttemptsByTurn: Map<TurnId, ModelAttemptState[]>;
  getRunState: () => RunState;
  setRunState: (next: RunState) => void;
  getTeamState: () => TeamState | null;
  setTeamState: (next: TeamState | null) => void;
  completeTurn: (input: AgentInput, text: string, finalId?: MessageId) => AgentResult;
}

export function createTeamLoopHarness(options: {
  config?: Partial<RunConfig>;
  initialRunState?: Partial<RunState>;
  initialTurns?: Turn[];
  initialTeamState?: TeamState | null;
  initialWorkerEnvs?: [AgentSessionId, AgentId][];
  initialTurnResults?: [TurnId, AgentResult][];
  defaultTurnResult?: () => AgentResult | null;
  userPrompt?: string;
  onWorkerStart?: Parameters<typeof createRunLoop>[0]['onWorkerStart'];
  onWorkerComplete?: Parameters<typeof createRunLoop>[0]['onWorkerComplete'];
  steer?: NonNullable<Parameters<typeof createRunLoop>[0]['agent']['steer']>;
  mapQueuedTurnId?: (key: string, turnId: TurnId) => TurnId;
  onResume: (input: AgentInput, signal: AbortSignal, ctx: TeamHarnessContext) => Promise<AgentResult>;
}) {
  let seq = 0;
  const config = makeBaseRunConfig(options.config);
  const turns: Turn[] = options.initialTurns
    ? [...options.initialTurns]
    : [
        {
          id: 't-1' as TurnId,
          runId: TEST_RUN_ID,
          agentSessionId: TEST_MAIN_SESSION_ID,
          inputMessageId: 'm-1' as MessageId,
          ordinal: 1,
          status: 'queued',
        },
      ];
  let runState = makeBaseRunState({
    activeTurnIds: turns.filter((t) => t.status === 'queued' || t.status === 'running').map((t) => t.id),
    ...options.initialRunState,
  });
  let teamState: TeamState | null = options.initialTeamState ?? null;
  const surfaceItems: SessionSurface['items'][number][] = options.userPrompt
    ? [makeUserSurfaceItem('t-1' as TurnId, 'm-1' as MessageId, options.userPrompt)]
    : [];
  const envs = new Map<AgentSessionId, ExecutionEnvironment>([
    [TEST_MAIN_SESSION_ID, { route: TEST_MAIN_ROUTE, config, workingDirectory: 'file:///w' }],
    ...(options.initialWorkerEnvs ?? []).map(
      ([asId, agId]) => [asId, makeWorkerEnv(agId, asId, config)] as [AgentSessionId, ExecutionEnvironment],
    ),
  ]);
  const turnResults = new Map<TurnId, AgentResult>(options.initialTurnResults ?? []);
  const modelAttemptsByTurn = new Map<TurnId, ModelAttemptState[]>();

  const completeTurn = (
    input: AgentInput,
    text: string,
    finalId = `m-final-${input.turnId}` as MessageId,
  ): AgentResult => {
    modelAttemptsByTurn.set(input.turnId, [
      {
        status: 'responded',
        stepId: `step-${input.turnId}` as StepId,
        request: {} as never,
        response: {} as never,
        assistant: {
          id: finalId,
          agentSessionId: input.agentSessionId,
          runId: TEST_RUN_ID,
          turnId: input.turnId,
          role: 'assistant',
          content: [{ type: 'text', text }],
          toolCalls: [],
        },
      },
    ]);
    const idx = turns.findIndex((t) => t.id === input.turnId);
    if (idx >= 0) turns[idx] = { ...turns[idx]!, status: 'completed' };
    if (teamState) {
      teamState = {
        ...teamState,
        members: teamState.members.map((m) =>
          m.agentSessionId === input.agentSessionId ? { ...m, turnId: input.turnId, status: 'completed' } : m,
        ),
        tasks: teamState.tasks.map((t) =>
          teamState?.members.find((m) => m.id === t.memberId)?.agentSessionId === input.agentSessionId
            ? { ...t, turnId: input.turnId, status: 'completed', resultMessageId: finalId }
            : t,
        ),
      };
    }
    const res: AgentResult = {
      status: 'completed',
      turnId: input.turnId,
      finalMessageId: finalId,
      usage: runState.chargedUsage,
    };
    turnResults.set(input.turnId, res);
    return res;
  };

  const ctx: TeamHarnessContext = {
    config,
    turns,
    surfaceItems,
    envs,
    turnResults,
    modelAttemptsByTurn,
    getRunState: () => runState,
    setRunState: (next) => {
      runState = next;
    },
    getTeamState: () => teamState,
    setTeamState: (next) => {
      teamState = next;
    },
    completeTurn,
  };

  const { committed, journal } = createJournal(
    () => `ev-${++seq}` as EventId,
    (key, events) => {
      for (const event of events) {
        if (event.type === 'run.started') {
          runState = { ...runState, status: 'running', deadlineAt: '2099-01-01T00:00:00Z' };
        } else if (event.type === 'run.completed') {
          runState = { ...runState, status: 'completed' };
        } else if (event.type === 'run.delivery.accepted') {
          runState = {
            ...runState,
            deliveries: [
              ...(runState.deliveries ?? []),
              {
                ...event.payload,
                actor: { kind: 'user', id: 'local' },
                position: '20' as EventPosition,
                status: 'accepted',
              },
            ],
          };
        } else if (event.type === 'run.team.planned' && event.payload.team) {
          const t = event.payload.team;
          if (teamState) {
            const requested = resolveEffectiveTeamConcurrency(t.concurrency, config);
            const nextConcurrency = resolveEffectiveTeamConcurrency(
              Math.max(teamState.concurrency, requested),
              config,
            );
            teamState = {
              ...teamState,
              concurrency: nextConcurrency,
              tasks: [
                ...teamState.tasks,
                ...t.members.map(({ id, task, workSubpath }) => ({
                  memberId: id,
                  task,
                  status: 'waiting' as const,
                  ...(workSubpath ? { workSubpath } : {}),
                })),
              ],
              plan: {
                plannerAgentSessionId: event.payload.plannerAgentSessionId,
                decision: event.payload.decision,
                reason: event.payload.reason,
                plannedAt: event.occurredAt,
              },
            };
          } else {
            teamState = {
              runId: TEST_RUN_ID,
              concurrency: t.concurrency ?? 4,
              members: [
                { id: 'main', parent: null, agentSessionId: TEST_MAIN_SESSION_ID, status: 'waiting' },
              ],
              tasks: t.members.map((m) => ({
                memberId: m.id,
                task: m.task,
                status: 'waiting',
                ...(m.workSubpath ? { workSubpath: m.workSubpath } : {}),
              })),
              inbox: [],
              plan: {
                plannerAgentSessionId: event.payload.plannerAgentSessionId,
                decision: event.payload.decision,
                reason: event.payload.reason,
                plannedAt: TEST_TS,
              },
            };
          }
        } else if (event.type === 'run.agent.attached') {
          const m = event.payload.membership;
          envs.set(m.agentSessionId, {
            route: {
              kind: 'agent_session',
              workspaceId: TEST_WORKSPACE_ID,
              sessionId: TEST_SESSION_ID,
              runId: TEST_RUN_ID,
              agentId: m.agentId,
              agentSessionId: m.agentSessionId,
            },
            config: m.config,
            workingDirectory: 'file:///w',
          });
          if (teamState && m.teamMemberId) {
            teamState = {
              ...teamState,
              members: [
                ...teamState.members,
                { id: m.teamMemberId, parent: 'main', agentSessionId: m.agentSessionId, status: 'waiting' },
              ],
            };
          }
        } else if (event.type === 'turn.queued') {
          const asId = (event.scope as AgentExecutionScope).agentSessionId;
          const tId = options.mapQueuedTurnId
            ? options.mapQueuedTurnId(key, event.payload.turnId)
            : event.payload.turnId;
          turns.push({
            id: tId,
            runId: TEST_RUN_ID,
            agentSessionId: asId,
            inputMessageId: event.payload.inputMessageId,
            ordinal: event.payload.ordinal,
            status: 'queued',
          });
          if (teamState) {
            teamState = {
              ...teamState,
              members: teamState.members.map((m) =>
                m.agentSessionId === asId ? { ...m, turnId: tId, status: 'queued' } : m,
              ),
            };
          }
        } else if (event.type === 'turn.failed') {
          const scopeTurnId = event.payload.turnId;
          const asId = (event.scope as AgentExecutionScope).agentSessionId;
          turns.forEach((t, index) => {
            if (t.id === scopeTurnId) turns[index] = { ...t, status: 'failed' };
          });
          turnResults.set(scopeTurnId, {
            status: 'failed',
            turnId: scopeTurnId,
            error: event.payload.error,
            usage: runState.chargedUsage,
          });
          if (teamState) {
            teamState = {
              ...teamState,
              members: teamState.members.map((m) =>
                m.agentSessionId === asId ? { ...m, status: 'failed' } : m,
              ),
              tasks: teamState.tasks.map((t) =>
                teamState?.members.find((m) => m.id === t.memberId)?.agentSessionId === asId
                  ? { ...t, status: 'failed' }
                  : t,
              ),
            };
          }
        } else if (event.type === 'run.team.message.sent' && teamState) {
          teamState = { ...teamState, inbox: [...teamState.inbox, { ...event.payload, sentAt: TEST_TS }] };
        } else if (event.type === 'run.team.message.read' && teamState) {
          teamState = {
            ...teamState,
            inbox: teamState.inbox.map((m) =>
              m.messageId === event.payload.messageId ? { ...m, readAt: TEST_TS } : m,
            ),
          };
        } else if (
          event.type === 'message.user.added' &&
          event.payload.message.agentSessionId === TEST_MAIN_SESSION_ID
        ) {
          surfaceItems.push({
            sourceEventId: event.id,
            orderSeq: surfaceItems.length + 1,
            orderPart: 0,
            active: true,
            message: event.payload.message,
          });
        }
      }
    },
    '20' as EventPosition,
  );

  const loop = createRunLoop({
    ...unusedLoopDeps,
    id: () => `id-${++seq}`,
    ...(options.onWorkerStart ? { onWorkerStart: options.onWorkerStart } : {}),
    ...(options.onWorkerComplete ? { onWorkerComplete: options.onWorkerComplete } : {}),
    environment: {
      async load(_runId, targetSessionId) {
        return envs.get(targetSessionId ?? TEST_MAIN_SESSION_ID)!;
      },
    },
    state: createStateReader({
      getRunState: () => runState,
      getTeamState: () => teamState,
      turns,
      turnResults,
      ...(options.defaultTurnResult ? { defaultTurnResult: options.defaultTurnResult } : {}),
      modelAttemptsByTurn,
    }),
    surface: createSurfaceReader((asId) => (asId === TEST_MAIN_SESSION_ID ? surfaceItems : [])),
    agent: {
      ...(options.steer ? { steer: options.steer } : {}),
      async execute() {
        throw new Error('unexpected execute');
      },
      resume: (input, signal) => options.onResume(input, signal, ctx),
    },
    journal,
  });

  return { loop, committed, turns, getRunState: () => runState, getTeamState: () => teamState };
}
