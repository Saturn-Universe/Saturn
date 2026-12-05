import { describe, expect, it } from 'vitest';
import type {
  AgentExecutionScope,
  AgentId,
  AgentLoop,
  AgentResult,
  AgentSession,
  AgentSessionId,
  CommitReceipt,
  EventId,
  EventIntent,
  EventPosition,
  ExecutionEnvironment,
  MessageId,
  RunConfig,
  RunId,
  RunScope,
  RunState,
  RuntimeEvent,
  SearchTreeState,
  SessionId,
  SessionSurface,
  ToolCallId,
  Turn,
  TurnId,
  WorkspaceId,
  WorkspaceSnapshotPort,
} from '@saturn-universe/core';
import { driveSelectiveSearch, hasSearchBudget } from './search-loop.js';

const workspaceId = 'w-1' as WorkspaceId;
const sessionId = 's-1' as SessionId;
const runId = 'r-1' as RunId;
const mainAgentId = 'a-main' as AgentId;
const mainSessionId = 'as-main' as AgentSessionId;
const scope: RunScope = { kind: 'run', workspaceId, sessionId, runId };

function makeConfig(): RunConfig {
  return {
    modeRef: 'm1',
    planner: { mode: 'auto' },
    continuation: { enabled: true, maxTurns: 3 },
    search: { mode: 'selective', isolation: 'isolated', maxRollouts: 4, maxDepth: 2, concurrency: 2 },
    model: { providerId: 'p', modelId: 'm', profileRef: 'prof' },
    policyVersion: '1',
    toolSetVersion: '4',
    toolSnapshot: {
      version: '4',
      definitions: [
        {
          name: 'read_file',
          version: '1',
          description: 'read',
          inputSchema: { type: 'object' },
          source: { kind: 'builtin' },
          effects: 'read',
          supportsIdempotencyKey: false,
          supportsReconcile: false,
          concurrency: 'parallel',
          timeoutMs: 10000,
        },
        {
          name: 'edit_file',
          version: '2',
          description: 'edit',
          inputSchema: { type: 'object' },
          source: { kind: 'builtin' },
          effects: 'non_idempotent_write',
          supportsIdempotencyKey: false,
          supportsReconcile: false,
          concurrency: 'serial_per_run',
          timeoutMs: 10000,
        },
        {
          name: 'run_process',
          version: '1',
          description: 'run',
          inputSchema: { type: 'object' },
          source: { kind: 'builtin' },
          effects: 'non_idempotent_write',
          supportsIdempotencyKey: false,
          supportsReconcile: false,
          concurrency: 'serial_per_run',
          timeoutMs: 30000,
        },
        {
          name: 'explore_hypotheses',
          version: '1',
          description: 'explore',
          inputSchema: { type: 'object' },
          source: { kind: 'builtin' },
          effects: 'read',
          supportsIdempotencyKey: false,
          supportsReconcile: false,
          concurrency: 'serial_per_run',
          timeoutMs: 10000,
        },
      ],
    },
    contextExtensions: {
      mode: {
        ref: 'm1',
        instructions: 'main',
        allowedTools: ['read_file', 'edit_file', 'run_process', 'explore_hypotheses'],
      },
      skills: [],
    },
    limits: {
      maxModelAttempts: 40,
      maxToolCalls: 40,
      maxSteps: 40,
      maxTotalTokens: 100000,
      wallTimeMs: 60000,
      modelTimeoutMs: 10000,
      toolTimeoutMs: 10000,
      maxParallelTools: 2,
    },
    retry: { modelMaxAttemptsPerCall: 1, toolMaxAttemptsPerCall: 1, baseDelayMs: 10, maxDelayMs: 10 },
    responses: { storage: 'local_stateless' },
  };
}

function createSearchHarness(options: {
  workspace?: WorkspaceSnapshotPort;
  initialSearches?: SearchTreeState[];
  initialTokensUsed?: number;
  onBranchResume: (input: {
    branchId: string;
    prompt: string;
    config: RunConfig;
    workingDirectory: string;
    signal: AbortSignal;
  }) => Promise<{
    items: (turnId: TurnId, sessionId: AgentSessionId) => SessionSurface['items'];
    status?: AgentResult['status'];
  }>;
}) {
  let seq = 0;
  const baseConfig = makeConfig();
  const committed: { key: string; events: readonly EventIntent[] }[] = [];
  const attachedConfigs = new Map<string, RunConfig>();
  const environments = new Map<AgentSessionId, ExecutionEnvironment>([
    [
      mainSessionId,
      {
        route: {
          kind: 'agent_session',
          workspaceId,
          sessionId,
          runId,
          agentId: mainAgentId,
          agentSessionId: mainSessionId,
        },
        config: baseConfig,
        workingDirectory: 'F:\\w',
      },
    ],
  ]);
  const surfaces = new Map<AgentSessionId, SessionSurface['items']>([
    [
      mainSessionId,
      [
        {
          sourceEventId: 'e-u' as EventId,
          orderSeq: 1,
          orderPart: 0,
          active: true,
          message: {
            id: 'm-u' as MessageId,
            agentSessionId: mainSessionId,
            runId,
            turnId: 't-main' as TurnId,
            role: 'user',
            content: [{ type: 'text', text: 'Fix failing parser test' }],
          },
        },
      ],
    ],
  ]);
  const turns: Turn[] = [
    {
      id: 't-main' as TurnId,
      runId,
      agentSessionId: mainSessionId,
      inputMessageId: 'm-u' as MessageId,
      ordinal: 1,
      status: 'completed',
    },
  ];
  const searches: SearchTreeState[] = [...(options.initialSearches ?? [])];
  const branchIdsBySession = new Map<AgentSessionId, string>();
  const runState: RunState = {
    runId,
    status: 'running',
    lastRunSeq: 1,
    throughPosition: '1' as EventPosition,
    activeTurnIds: [],
    blockedTurnIds: [],
    unresolvedCallIds: [],
    modelAttempts: 2,
    toolCallsStarted: 1,
    stepsStarted: 2,
    chargedUsage: { inputTokens: options.initialTokensUsed ?? 500, outputTokens: 100, accuracy: 'reported' },
    reservedTokens: 0,
    deadlineAt: '2099-01-01T00:00:00Z',
  };

  const agent: AgentLoop = {
    async execute() {
      throw new Error('unexpected');
    },
    async resume(input, signal): Promise<AgentResult> {
      const env = environments.get(input.agentSessionId)!;
      const branchId = branchIdsBySession.get(input.agentSessionId) ?? 'b?';
      const userItem = (surfaces.get(input.agentSessionId) ?? []).find(
        (item) => item.message.turnId === input.turnId && item.message.role === 'user',
      );
      const prompt =
        userItem?.message.role === 'user'
          ? userItem.message.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n')
          : '';
      const outcome = await options.onBranchResume({
        branchId,
        prompt,
        config: env.config,
        workingDirectory: env.workingDirectory,
        signal,
      });
      if (signal.aborted || outcome.status === 'interrupted') {
        return {
          status: 'interrupted',
          turnId: input.turnId,
          reason: 'cancelled',
          unresolvedCallIds: [],
          usage: runState.chargedUsage,
        };
      }
      const items = outcome.items(input.turnId, input.agentSessionId);
      surfaces.set(input.agentSessionId, [...(surfaces.get(input.agentSessionId) ?? []), ...items]);
      return {
        status: 'completed',
        turnId: input.turnId,
        finalMessageId: items.at(-1)?.message.id ?? ('m-final' as MessageId),
        usage: { inputTokens: 20, outputTokens: 10, accuracy: 'reported' },
      };
    },
  };

  const deps = {
    agent,
    now: () => '2026-01-01T00:00:00Z',
    id: () => `id-${++seq}`,
    ...(options.workspace ? { workspace: options.workspace } : {}),
    environment: {
      async load(_runId: RunId, agentSessionId?: AgentSessionId) {
        return environments.get(agentSessionId ?? mainSessionId)!;
      },
    },
    state: {
      async run() {
        return runState;
      },
      async searches() {
        return searches;
      },
      async turn(id: TurnId) {
        return turns.find((t) => t.id === id)!;
      },
      async turns() {
        return turns;
      },
      async ownedAgentSessions(): Promise<readonly AgentSession[]> {
        return [];
      },
      async turnResult() {
        return null;
      },
      async steps() {
        return [];
      },
      async modelAttempts() {
        return [];
      },
      async pendingTools() {
        return [];
      },
    },
    surface: {
      async read(agentSessionId: AgentSessionId): Promise<SessionSurface> {
        return {
          agentSessionId,
          projectionVersion: 2,
          lastStreamSeq: 1,
          throughPosition: '1' as EventPosition,
          generation: 1,
          groups: [],
          continuations: [],
          pendingRequestIds: [],
          items: surfaces.get(agentSessionId) ?? [],
        };
      },
    },
    journal: {
      event(type: EventIntent['type'], eventScope: EventIntent['scope'], payload: EventIntent['payload']) {
        return {
          id: `ev-${++seq}` as EventId,
          type,
          eventVersion: 1,
          scope: eventScope,
          occurredAt: '2026-01-01T00:00:00Z',
          causationId: null,
          payload,
        } as EventIntent;
      },
      async receipt() {
        return null;
      },
      async append(key: string, events: readonly EventIntent[]) {
        committed.push({ key, events });
        for (const event of events) {
          if (event.type === 'run.agent.attached') {
            const m = event.payload.membership;
            if (m.searchBranchId) {
              branchIdsBySession.set(m.agentSessionId, m.searchBranchId);
              attachedConfigs.set(m.searchBranchId, m.config);
            }
            environments.set(m.agentSessionId, {
              route: {
                kind: 'agent_session',
                workspaceId,
                sessionId,
                runId,
                agentId: m.agentId,
                agentSessionId: m.agentSessionId,
              } as AgentExecutionScope,
              config: m.config,
              workingDirectory: m.branchWorkingDirectoryUri ?? 'F:\\w',
            });
          } else if (event.type === 'turn.queued') {
            turns.push({
              id: event.payload.turnId,
              runId,
              agentSessionId: (event.scope as AgentExecutionScope).agentSessionId,
              inputMessageId: event.payload.inputMessageId,
              ordinal: event.payload.ordinal,
              status: 'queued',
            });
          } else if (event.type === 'message.user.added') {
            const sid = event.payload.message.agentSessionId;
            surfaces.set(sid, [
              ...(surfaces.get(sid) ?? []),
              {
                sourceEventId: event.id,
                orderSeq: (surfaces.get(sid)?.length ?? 0) + 1,
                orderPart: 0,
                active: true,
                message: event.payload.message,
              },
            ]);
          } else if (event.type === 'run.search.started') {
            searches.push({
              searchId: event.payload.searchId,
              runId,
              trigger: event.payload.trigger,
              anchorAgentSessionId: event.payload.anchorAgentSessionId,
              goal: event.payload.goal,
              isolation: event.payload.isolation,
              maxRollouts: event.payload.maxRollouts,
              branchFactor: event.payload.branchFactor,
              maxDepth: event.payload.maxDepth,
              concurrency: event.payload.concurrency,
              status: 'running',
              branches: [],
              mergedReflections: [],
            });
          } else if (event.type === 'run.search.branch.created') {
            const tree = searches.find((s) => s.searchId === event.payload.searchId)!;
            const idx = searches.indexOf(tree);
            searches[idx] = {
              ...tree,
              branches: [
                ...tree.branches,
                {
                  branchId: event.payload.branchId,
                  parentBranchId: event.payload.parentBranchId,
                  depth: event.payload.depth,
                  mode: event.payload.mode,
                  hypothesis: event.payload.hypothesis,
                  strategy: event.payload.strategy,
                  agentSessionId: event.payload.agentSessionId,
                  workspaceKind: event.payload.workspaceKind,
                  ...(event.payload.degradedToReadonly ? { degradedToReadonly: true } : {}),
                  status: 'running',
                },
              ],
            };
          } else if (event.type === 'run.search.branch.evaluated') {
            const tree = searches.find((s) => s.searchId === event.payload.searchId)!;
            const idx = searches.indexOf(tree);
            searches[idx] = {
              ...tree,
              branches: tree.branches.map((b) =>
                b.branchId === event.payload.branchId
                  ? {
                      ...b,
                      status: event.payload.verdict,
                      softScore: event.payload.softScore,
                      combinedScore: event.payload.combinedScore,
                      summary: event.payload.summary,
                      ...(event.payload.hardScore !== undefined
                        ? { hardScore: event.payload.hardScore }
                        : {}),
                      ...(event.payload.reflection ? { reflection: event.payload.reflection } : {}),
                    }
                  : b,
              ),
            };
          } else if (event.type === 'run.search.converged') {
            const tree = searches.find((s) => s.searchId === event.payload.searchId)!;
            const idx = searches.indexOf(tree);
            searches[idx] = {
              ...tree,
              status: event.payload.outcome,
              winnerBranchId: event.payload.winnerBranchId,
              winnerSummary: event.payload.winnerSummary,
              mergedReflections: event.payload.mergedReflections,
              ...(event.payload.mergedFiles ? { mergedFiles: event.payload.mergedFiles } : {}),
            };
          }
        }
        return {
          commandId: key as CommitReceipt['commandId'],
          events: events as unknown as readonly RuntimeEvent[],
          lastPosition: '10' as EventPosition,
          deduplicated: false,
        };
      },
    },
  };

  return { deps, committed, searches, attachedConfigs, baseConfig };
}

function makeBranchVerifyItems(
  turnId: TurnId,
  sessionId: AgentSessionId,
  opts: {
    edit?: boolean;
    exitCode: number | null;
    summaryText: string;
    toolName?: string;
    processStatus?: string;
  },
): SessionSurface['items'] {
  const items: SessionSurface['items'][number][] = [];
  let seq = 2;
  if (opts.edit) {
    const cid = `tc-e-${turnId}` as ToolCallId;
    const aid = `ma-e-${turnId}` as MessageId;
    items.push(
      {
        sourceEventId: `ev-${seq}` as EventId,
        orderSeq: seq,
        orderPart: 0,
        active: true,
        message: {
          id: aid,
          agentSessionId: sessionId,
          runId,
          turnId,
          role: 'assistant',
          content: [],
          toolCalls: [
            {
              id: cid,
              assistantMessageId: aid,
              providerCallId: `pc-${seq}`,
              callIndex: 0,
              toolName: 'edit_file',
              toolVersion: '2',
              arguments: { kind: 'json', value: { path: 'src/parser.ts' } },
            },
          ],
        },
      },
      {
        sourceEventId: `ev-t-${seq}` as EventId,
        orderSeq: seq,
        orderPart: 1,
        active: true,
        message: {
          id: `mt-e-${turnId}` as MessageId,
          agentSessionId: sessionId,
          runId,
          turnId,
          role: 'tool',
          result: {
            toolCallId: cid,
            effect: 'applied',
            outcome: { status: 'success', content: [{ type: 'text', text: 'patched' }] },
          },
        },
      },
    );
    seq += 1;
  }
  const vcid = `tc-v-${turnId}` as ToolCallId;
  const vaid = `ma-v-${turnId}` as MessageId;
  items.push(
    {
      sourceEventId: `ev-${seq}` as EventId,
      orderSeq: seq,
      orderPart: 0,
      active: true,
      message: {
        id: vaid,
        agentSessionId: sessionId,
        runId,
        turnId,
        role: 'assistant',
        content: [],
        toolCalls: [
          {
            id: vcid,
            assistantMessageId: vaid,
            providerCallId: `pc-${seq}`,
            callIndex: 0,
            toolName: opts.toolName ?? 'run_process',
            toolVersion: '1',
            arguments: { kind: 'json', value: { program: 'pnpm', args: ['test'], cwd: '.' } },
          },
        ],
      },
    },
    {
      sourceEventId: `ev-t-${seq}` as EventId,
      orderSeq: seq,
      orderPart: 1,
      active: true,
      message: {
        id: `mt-v-${turnId}` as MessageId,
        agentSessionId: sessionId,
        runId,
        turnId,
        role: 'tool',
        result: {
          toolCallId: vcid,
          effect: 'none',
          outcome: {
            status: 'success',
            content: [{ type: 'text', text: opts.exitCode === 0 ? 'all tests passed' : '1 failed' }],
            data:
              opts.toolName === 'read_process' ||
              opts.toolName === 'start_process' ||
              (opts.toolName === 'shell' && opts.processStatus)
                ? {
                    process_id: 'test-process',
                    status: opts.processStatus ?? 'exited',
                    exit_code: opts.exitCode,
                  }
                : { exitCode: opts.exitCode },
          },
        },
      },
    },
    {
      sourceEventId: `ev-f-${seq + 1}` as EventId,
      orderSeq: seq + 1,
      orderPart: 0,
      active: true,
      message: {
        id: `mf-${turnId}` as MessageId,
        agentSessionId: sessionId,
        runId,
        turnId,
        role: 'assistant',
        content: [{ type: 'text', text: opts.summaryText }],
        toolCalls: [],
      },
    },
  );
  return items;
}

describe('driveSelectiveSearch', () => {
  it('attaches the frozen search view and applies readonly filtering to its selected tools', async () => {
    const h = createSearchHarness({
      async onBranchResume() {
        return {
          items: (turnId, sid) =>
            makeBranchVerifyItems(turnId, sid, { exitCode: 0, summaryText: 'Verified' }),
        };
      },
    });
    const [reader, editor] = h.baseConfig.toolSnapshot!.definitions;
    const toolSnapshot = { version: '4', definitions: [reader!, editor!] };
    const primary = { tools: [], contextProviders: [{ id: 'main', version: '1' }], hooks: [] };
    const search = {
      tools: toolSnapshot.definitions.map(({ name, version, source }) => ({ name, version, source })),
      contextProviders: [{ id: 'search', version: '1', scopeKey: 'role:search' }],
      hooks: [{ id: 'search-hook', version: '1', scopeKey: 'role:search' }],
    };
    await driveSelectiveSearch(
      h.deps,
      scope,
      {
        searchId: 'scoped-search',
        trigger: 'consecutive_failures',
        phase: 'execution',
        anchorAgentSessionId: mainSessionId,
        anchorTurnId: 't-main' as TurnId,
        goal: 'Verify tests',
        isolation: 'readonly',
        searchConfig: { ...h.baseConfig.search!, maxRollouts: 1, maxDepth: 1 },
        baseConfig: {
          ...h.baseConfig,
          pluginBindings: { ...primary, derived: [{ role: 'search', bindings: search, toolSnapshot }] },
        },
        rootWorkingDirectory: 'F:\\w',
        rootWorkingDirectoryUri: 'file:///F:/w',
        initialHypotheses: [{ id: 'h1', summary: 'Read test status', strategy: 'Inspect process' }],
      },
      new AbortController().signal,
    );
    const [attached] = [...h.attachedConfigs.values()];
    expect(attached!.pluginBindings).toEqual({ ...search, tools: search.tools.slice(0, 1) });
    expect(attached!.toolSnapshot?.definitions).toEqual([reader]);
  });

  for (const observation of [
    { toolName: 'read_process', processStatus: 'exited', exitCode: 0, expectedScore: 0.9 },
    { toolName: 'read_process', processStatus: 'exited', exitCode: 1, expectedScore: 0.15 },
    { toolName: 'read_process', processStatus: 'exited', exitCode: null, expectedScore: 0.15 },
    { toolName: 'read_process', processStatus: 'running', exitCode: null, expectedScore: 0.65 },
    { toolName: 'read_process', processStatus: 'running', exitCode: 0, expectedScore: 0.65 },
    { toolName: 'start_process', processStatus: 'running', exitCode: 0, expectedScore: 0.35 },
    { toolName: 'shell', processStatus: 'running', exitCode: 0, expectedScore: 0.35 },
    { toolName: 'shell', processStatus: 'exited', exitCode: 0, expectedScore: 0.9 },
    { toolName: 'shell', processStatus: 'exited', exitCode: 1, expectedScore: 0.15 },
  ])
    it(`scores ${observation.toolName} ${observation.processStatus}/${observation.exitCode} from observed process state`, async () => {
      const h = createSearchHarness({
        async onBranchResume() {
          return {
            items: (turnId, sid) =>
              makeBranchVerifyItems(turnId, sid, {
                ...observation,
                summaryText: 'Solved and verified: all tests pass after inspecting process output.',
              }),
          };
        },
      });
      const result = await driveSelectiveSearch(
        h.deps,
        scope,
        {
          searchId: 'managed-process-score',
          trigger: 'consecutive_failures',
          phase: 'execution',
          anchorAgentSessionId: mainSessionId,
          anchorTurnId: 't-main' as TurnId,
          goal: 'Verify tests',
          isolation: 'readonly',
          searchConfig: { ...h.baseConfig.search!, maxRollouts: 1, maxDepth: 1 },
          baseConfig: h.baseConfig,
          rootWorkingDirectory: 'F:\\w',
          rootWorkingDirectoryUri: 'file:///F:/w',
          initialHypotheses: [{ id: 'h1', summary: 'Read test status', strategy: 'Inspect process' }],
        },
        new AbortController().signal,
      );
      const evaluation = h.committed
        .flatMap((commit) => commit.events)
        .find((event) => event.type === 'run.search.branch.evaluated');
      expect(evaluation?.payload).toMatchObject({ hardScore: observation.expectedScore });
      expect(result.outcome === 'solved').toBe(
        (observation.toolName === 'read_process' || observation.toolName === 'shell') &&
          observation.processStatus === 'exited' &&
          observation.exitCode === 0,
      );
    });
  it('supports race-to-pass early stop across waves, merges winner workspace, and cleans up all branch dirs', async () => {
    const merged: string[] = [];
    const cleaned: string[] = [];
    const branchesRun: string[] = [];
    const workspace: WorkspaceSnapshotPort = {
      async createBranchWorkspace({ searchId, branchId }) {
        return {
          searchId,
          branchId,
          kind: 'shallow_copy',
          workingDirectory: `F:\\w\\.saturn\\branches\\${searchId}\\${branchId}`,
        };
      },
      async mergeBranchWorkspace(handle) {
        merged.push(handle.workingDirectory);
        return { mergedFiles: ['src/parser.ts'] };
      },
      async cleanupBranchWorkspace(handle) {
        cleaned.push(handle.workingDirectory);
      },
    };

    const h = createSearchHarness({
      workspace,
      async onBranchResume({ branchId, config }) {
        branchesRun.push(branchId);
        // Branch config must strip recursive search/planner meta-tools.
        expect(config.search).toBeUndefined();
        expect(config.planner).toBeUndefined();
        expect(config.contextExtensions?.mode?.allowedTools).not.toContain('explore_hypotheses');

        if (branchId === 'b1') {
          return {
            items: (turnId, sid) =>
              makeBranchVerifyItems(turnId, sid, {
                edit: true,
                exitCode: 0,
                summaryText: 'Solved and verified: all tests pass after fixing parser bound.',
              }),
          };
        }
        return {
          items: (turnId, sid) =>
            makeBranchVerifyItems(turnId, sid, {
              edit: false,
              exitCode: 1,
              summaryText: 'Hypothesis failed.',
            }),
        };
      },
    });

    const result = await driveSelectiveSearch(
      h.deps,
      scope,
      {
        searchId: 'main-b1',
        trigger: 'consecutive_failures',
        phase: 'execution',
        anchorAgentSessionId: mainSessionId,
        anchorTurnId: 't-main' as TurnId,
        goal: 'Fix failing parser test',
        isolation: 'isolated',
        searchConfig: h.baseConfig.search!,
        baseConfig: h.baseConfig,
        rootWorkingDirectory: 'F:\\w',
        rootWorkingDirectoryUri: 'file:///F:/w',
        initialHypotheses: [
          { id: 'h1', summary: 'Fix off-by-one', strategy: 'Patch <= to <' },
          { id: 'h2', summary: 'Rewrite tokenizer', strategy: 'Replace lexer' },
          { id: 'h3', summary: 'Third hypothesis skipped after wave 1 solves', strategy: 'Unused' },
        ],
      },
      new AbortController().signal,
    );

    expect(branchesRun).toEqual(['b1', 'b2']);
    expect(result.outcome).toBe('solved');
    expect(result.winnerBranchId).toBe('b1');
    expect(result.mergedFiles).toEqual(['src/parser.ts']);
    expect(merged).toEqual(['F:\\w\\.saturn\\branches\\main-b1\\b1']);
    expect(cleaned).toHaveLength(2);
  });

  it('prunes failed branches with reflections, goes wider with reflections, and degrades safely on size limit', async () => {
    const promptsSeen: string[] = [];
    const workspace: WorkspaceSnapshotPort = {
      async createBranchWorkspace({ searchId, branchId }) {
        return {
          searchId,
          branchId,
          kind: 'shared_readonly',
          workingDirectory: 'F:\\w',
          degradedToReadonly: true,
          degradeReason: 'SIZE_LIMIT_EXCEEDED',
        };
      },
      async mergeBranchWorkspace() {
        throw new Error('must not merge degraded readonly branch');
      },
      async cleanupBranchWorkspace() {},
    };

    const h = createSearchHarness({
      workspace,
      async onBranchResume({ branchId, prompt, config }) {
        promptsSeen.push(prompt);
        // Write tools stripped when degradedToReadonly is true.
        expect(config.contextExtensions?.mode?.allowedTools).toEqual(['read_file']);
        expect(config.toolSnapshot?.definitions.map((d) => d.name)).toEqual(['read_file']);

        if (branchId === 'b1' || branchId === 'b2') {
          return {
            items: (turnId, sid) =>
              makeBranchVerifyItems(turnId, sid, {
                exitCode: 1,
                summaryText: `Dead end in ${branchId}: hypothesis failed.`,
              }),
          };
        }
        return {
          items: (turnId, sid) =>
            makeBranchVerifyItems(turnId, sid, {
              exitCode: 0,
              summaryText: 'Confirmed root cause in alternative wider branch; verified.',
            }),
        };
      },
    });

    const result = await driveSelectiveSearch(
      h.deps,
      scope,
      {
        searchId: 'main-b2',
        trigger: 'stagnation',
        phase: 'execution',
        anchorAgentSessionId: mainSessionId,
        anchorTurnId: 't-main' as TurnId,
        goal: 'Find failing invariant',
        isolation: 'isolated',
        searchConfig: {
          mode: 'selective',
          isolation: 'isolated',
          maxRollouts: 3,
          branchFactor: 2,
          concurrency: 2,
        },
        baseConfig: h.baseConfig,
        rootWorkingDirectory: 'F:\\w',
        rootWorkingDirectoryUri: 'file:///F:/w',
        initialHypotheses: [
          { id: 'h1', summary: 'Check cache', strategy: 'Inspect cache' },
          { id: 'h2', summary: 'Check config', strategy: 'Inspect config' },
        ],
      },
      new AbortController().signal,
    );

    expect(result.degradedToReadonly).toBe(true);
    expect(result.outcome).toBe('solved');
    expect(result.winnerBranchId).toBe('b3');
    expect(result.mergedReflections.length).toBeGreaterThanOrEqual(2);
    expect(promptsSeen[2]).toContain('Dead ends / reflections');
  });

  it('returns cached SearchExecutionResult without re-running on recovery if already converged', async () => {
    const convergedTree: SearchTreeState = {
      searchId: 'main-b1',
      runId,
      trigger: 'consecutive_failures',
      anchorAgentSessionId: mainSessionId,
      goal: 'Fix bug',
      isolation: 'readonly',
      maxRollouts: 4,
      branchFactor: 2,
      maxDepth: 2,
      concurrency: 2,
      status: 'solved',
      branches: [
        {
          branchId: 'b1',
          parentBranchId: null,
          depth: 1,
          mode: 'wider',
          hypothesis: 'Fix parser',
          strategy: 'Patch parser',
          agentSessionId: 'as-b1' as AgentSessionId,
          workspaceKind: 'shared_readonly',
          status: 'solved',
          combinedScore: 0.95,
          summary: 'Verified fix',
        },
      ],
      winnerBranchId: 'b1',
      winnerSummary: 'Verified fix',
      mergedReflections: [],
      mergedFiles: ['src/parser.ts'],
    };

    const h = createSearchHarness({
      initialSearches: [convergedTree],
      async onBranchResume() {
        throw new Error('must not resume converged search');
      },
    });

    const result = await driveSelectiveSearch(
      h.deps,
      scope,
      {
        searchId: 'main-b1',
        trigger: 'consecutive_failures',
        phase: 'execution',
        anchorAgentSessionId: mainSessionId,
        anchorTurnId: 't-main' as TurnId,
        goal: 'Fix bug',
        isolation: 'readonly',
        searchConfig: h.baseConfig.search!,
        baseConfig: h.baseConfig,
        rootWorkingDirectory: 'F:\\w',
        rootWorkingDirectoryUri: 'file:///F:/w',
        initialHypotheses: [],
      },
      new AbortController().signal,
    );

    expect(result.outcome).toBe('solved');
    expect(result.winnerBranchId).toBe('b1');
    expect(h.committed).toHaveLength(0);
  });

  it('allows search under unlimited Run limits (0) without NaN while bounding branches by maxRollouts and maxBranchSteps', async () => {
    const unlimitedConfig: RunConfig = {
      ...makeConfig(),
      limits: {
        ...makeConfig().limits,
        maxModelAttempts: 0,
        maxToolCalls: 0,
        maxSteps: 0,
        maxTotalTokens: 0,
      },
    };
    const runState: RunState = {
      runId,
      status: 'running',
      lastRunSeq: 1,
      throughPosition: '1' as EventPosition,
      activeTurnIds: [],
      blockedTurnIds: [],
      unresolvedCallIds: [],
      modelAttempts: 120,
      toolCallsStarted: 200,
      stepsStarted: 300,
      chargedUsage: { inputTokens: 2_000_000, outputTokens: 500_000, accuracy: 'reported' },
      reservedTokens: 0,
    };
    expect(hasSearchBudget(runState, 2_500_000, unlimitedConfig, 0.4, Date.now())).toBe(true);

    const attachedConfigs: RunConfig[] = [];
    const h = createSearchHarness({
      async onBranchResume({ branchId, config }) {
        attachedConfigs.push(config);
        return {
          items: (turnId, sid) =>
            makeBranchVerifyItems(turnId, sid, {
              exitCode: 0,
              summaryText: `Branch ${branchId} verified root cause.`,
            }),
        };
      },
    });
    const result = await driveSelectiveSearch(
      h.deps,
      scope,
      {
        searchId: 'unlimited-search',
        trigger: 'stagnation',
        phase: 'execution',
        anchorAgentSessionId: mainSessionId,
        anchorTurnId: 't-main' as TurnId,
        goal: 'Find root cause',
        isolation: 'readonly',
        searchConfig: {
          mode: 'selective',
          maxRollouts: 2,
          branchFactor: 2,
          maxBranchSteps: 5,
          concurrency: 2,
        },
        baseConfig: unlimitedConfig,
        rootWorkingDirectory: 'F:\\w',
        rootWorkingDirectoryUri: 'file:///F:/w',
        initialHypotheses: [
          { id: 'h1', summary: 'Hyp 1', strategy: 'Check 1' },
          { id: 'h2', summary: 'Hyp 2', strategy: 'Check 2' },
        ],
      },
      new AbortController().signal,
    );
    expect(result.branchSummaries).toHaveLength(2);
    for (const cfg of attachedConfigs) {
      expect(cfg.limits.maxSteps).toBeGreaterThan(0);
      expect(cfg.limits.maxModelAttempts).toBeGreaterThan(0);
      expect(Number.isFinite(cfg.limits.maxSteps)).toBe(true);
      expect(Number.isFinite(cfg.limits.maxModelAttempts)).toBe(true);
    }
  });
});
