import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { canonicalJson } from '@saturn-universe/core';
import type {
  AgentId,
  AgentSessionId,
  CommandId,
  EventId,
  EventIntent,
  MessageId,
  RunConfig,
  RunId,
  RunProgressPage,
  SessionId,
  TurnId,
  WorkspaceId,
} from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { createLiveText, runProgress } from '../apps/runtime-host/src/progress.js';

const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

it('replays historical planner and run.search.* events cleanly in SQLite projections', async () => {
  const dir = await mkdtemp(path.resolve('.tmp/v01-history-replay-'));
  const store = await openSqliteStore({
    filename: path.join(dir, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  try {
    const workspaceId = 'w-hist' as WorkspaceId;
    const sessionId = 's-hist' as SessionId;
    const mainAgentId = 'a-hist-main' as AgentId;
    const mainAgentSessionId = 'as-hist-main' as AgentSessionId;
    const plannerAgentId = 'a-hist-plan' as AgentId;
    const plannerAgentSessionId = 'as-hist-plan' as AgentSessionId;
    const branchAgentId = 'a-hist-b1' as AgentId;
    const branchAgentSessionId = 'as-hist-b1' as AgentSessionId;
    const runId = 'r-hist' as RunId;
    const turnId = 't-hist' as TurnId;
    const msgId = 'm-hist' as MessageId;
    const time = '2026-11-10T00:00:00.000Z';

    const cfg: RunConfig = {
      modeRef: 'm1',
      planner: { mode: 'auto', search: { mode: 'selective', isolation: 'readonly' } },
      search: { mode: 'selective', isolation: 'isolated' },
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
    };

    const makeEvent = <T extends EventIntent['type']>(
      type: T,
      scope: EventIntent['scope'],
      payload: Extract<EventIntent, { type: T }>['payload'],
    ): EventIntent =>
      ({
        id: randomUUID() as EventId,
        type,
        eventVersion: 1,
        scope,
        occurredAt: time,
        causationId: null,
        payload,
      }) as EventIntent;

    const sessionScope = { kind: 'session' as const, workspaceId, sessionId };
    const runScope = { kind: 'run' as const, workspaceId, sessionId, runId };
    const mainScope = {
      kind: 'agent_session' as const,
      workspaceId,
      sessionId,
      agentId: mainAgentId,
      agentSessionId: mainAgentSessionId,
    };

    await store.commit({
      commandId: randomUUID() as CommandId,
      commandHash: hash('hist'),
      correlationId: 'test',
      actor: { kind: 'user', id: 'test' },
      hostEpoch: store.epoch,
      expected: [
        { stream: { kind: 'workspace', id: workspaceId }, lastSeq: 0 },
        { stream: { kind: 'session', id: sessionId }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: mainAgentSessionId }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: plannerAgentSessionId }, lastSeq: 0 },
        { stream: { kind: 'agent_session', id: branchAgentSessionId }, lastSeq: 0 },
        { stream: { kind: 'run', id: runId }, lastSeq: 0 },
      ],
      events: [
        makeEvent(
          'workspace.created',
          { kind: 'workspace', workspaceId },
          {
            workspace: { id: workspaceId, rootUri: pathToFileURL(dir).href, status: 'open', createdAt: time },
          },
        ),
        makeEvent(
          'agent.created',
          { kind: 'workspace', workspaceId },
          {
            agent: {
              id: mainAgentId,
              workspaceId,
              role: 'main',
              defaultScope: 'session',
              modeRef: 'm1',
              createdAt: time,
            },
          },
        ),
        makeEvent('session.created', sessionScope, {
          session: { id: sessionId, workspaceId, title: 'Hist', status: 'open', createdAt: time },
        }),
        makeEvent('agent_session.created', mainScope, {
          agentSession: {
            id: mainAgentSessionId,
            workspaceId,
            agentId: mainAgentId,
            owner: { scope: 'session', sessionId },
            status: 'open',
            createdAt: time,
          },
        }),
        makeEvent('session.agent.bound', sessionScope, {
          binding: { sessionId, agentId: mainAgentId, agentSessionId: mainAgentSessionId, role: 'main' },
        }),
        makeEvent('run.created', runScope, {
          runId,
          inputMessageId: msgId,
          workingDirectoryUri: pathToFileURL(dir).href,
        }),
        makeEvent('run.agent.attached', runScope, {
          membership: {
            runId,
            agentId: mainAgentId,
            agentSessionId: mainAgentSessionId,
            role: 'main',
            config: cfg,
          },
        }),
        makeEvent(
          'agent.created',
          { kind: 'workspace', workspaceId },
          {
            agent: {
              id: plannerAgentId,
              workspaceId,
              role: 'specialist',
              defaultScope: 'run',
              modeRef: 'planner@1',
              createdAt: time,
            },
          },
        ),
        makeEvent(
          'agent_session.created',
          {
            kind: 'agent_session',
            workspaceId,
            sessionId,
            runId,
            agentId: plannerAgentId,
            agentSessionId: plannerAgentSessionId,
          },
          {
            agentSession: {
              id: plannerAgentSessionId,
              workspaceId,
              agentId: plannerAgentId,
              owner: { scope: 'run', sessionId, runId },
              status: 'open',
              createdAt: time,
            },
          },
        ),
        makeEvent('run.agent.attached', runScope, {
          membership: {
            runId,
            agentId: plannerAgentId,
            agentSessionId: plannerAgentSessionId,
            role: 'worker',
            config: { ...cfg, modeRef: 'planner@1' },
          },
        }),
        makeEvent('turn.queued', { ...mainScope, runId }, { turnId, ordinal: 1, inputMessageId: msgId }),
        makeEvent(
          'message.user.added',
          { ...mainScope, runId },
          {
            message: {
              id: msgId,
              agentSessionId: mainAgentSessionId,
              runId,
              turnId,
              role: 'user',
              content: [{ type: 'text', text: 'historical prompt' }],
            },
          },
        ),
        makeEvent('run.started', runScope, { startedAt: time }),
      ],
    });

    const live = createLiveText();
    const progress = async (reader = store) =>
      (await runProgress(
        reader,
        {
          type: 'run.progress',
          runId,
          after: await reader.head(),
          limit: 100,
        },
        live,
      )) as unknown as RunProgressPage;
    live.update(
      {
        ...runScope,
        agentId: plannerAgentId,
        agentSessionId: plannerAgentSessionId,
        turnId,
        inputMessageId: msgId,
      },
      { phase: 'thinking' },
    );
    live.update(
      {
        ...runScope,
        agentId: branchAgentId,
        agentSessionId: branchAgentSessionId,
        turnId,
        inputMessageId: msgId,
      },
      { phase: 'thinking' },
    );
    const before = await progress();
    expect(before.liveAgents?.planner?.agentSessionId).toBe(plannerAgentSessionId);
    expect(before.liveAgents?.b1).toBeUndefined();
    const cached = await store.progressState(runId);
    expect((await store.progressState(runId, cached.members?.revision)).members).toBeUndefined();

    await store.commit({
      commandId: randomUUID() as CommandId,
      commandHash: hash('hist-plan-search'),
      correlationId: 'test',
      actor: { kind: 'user', id: 'test' },
      hostEpoch: store.epoch,
      expected: [
        { stream: { kind: 'workspace', id: workspaceId }, lastSeq: 3 },
        { stream: { kind: 'agent_session', id: branchAgentSessionId }, lastSeq: 0 },
        { stream: { kind: 'run', id: runId }, lastSeq: 4 },
      ],
      events: [
        makeEvent('run.team.planned', runScope, {
          plannerAgentSessionId,
          decision: 'single',
          reason: 'Historical single plan',
          fallback: false,
        }),
        makeEvent('run.search.started', runScope, {
          searchId: 'main-b1',
          trigger: 'consecutive_failures',
          anchorAgentSessionId: mainAgentSessionId,
          goal: 'Historical search',
          isolation: 'readonly',
          maxRollouts: 2,
          branchFactor: 2,
          maxDepth: 1,
          concurrency: 2,
        }),
        makeEvent(
          'agent.created',
          { kind: 'workspace', workspaceId },
          {
            agent: {
              id: branchAgentId,
              workspaceId,
              role: 'specialist',
              defaultScope: 'run',
              modeRef: 'm1',
              createdAt: time,
            },
          },
        ),
        makeEvent(
          'agent_session.created',
          {
            kind: 'agent_session',
            workspaceId,
            sessionId,
            runId,
            agentId: branchAgentId,
            agentSessionId: branchAgentSessionId,
          },
          {
            agentSession: {
              id: branchAgentSessionId,
              workspaceId,
              agentId: branchAgentId,
              owner: { scope: 'run', sessionId, runId },
              status: 'open',
              createdAt: time,
            },
          },
        ),
        makeEvent('run.agent.attached', runScope, {
          membership: {
            runId,
            agentId: branchAgentId,
            agentSessionId: branchAgentSessionId,
            role: 'worker',
            searchBranchId: 'b1',
            config: cfg,
          },
        }),
        makeEvent('run.search.branch.created', runScope, {
          searchId: 'main-b1',
          branchId: 'b1',
          parentBranchId: null,
          depth: 1,
          mode: 'wider',
          hypothesis: 'Try A',
          strategy: 'Inspect',
          agentSessionId: branchAgentSessionId,
          workspaceKind: 'shared_readonly',
          degradedToReadonly: true,
        }),
        makeEvent('run.search.branch.evaluated', runScope, {
          searchId: 'main-b1',
          branchId: 'b1',
          softScore: 0.9,
          combinedScore: 0.9,
          verdict: 'solved',
          summary: 'Solved',
        }),
        makeEvent('run.search.converged', runScope, {
          searchId: 'main-b1',
          winnerBranchId: 'b1',
          outcome: 'solved',
          winnerSummary: 'Solved',
          mergedReflections: [],
        }),
      ],
    });

    expect((await progress()).liveAgents?.b1?.agentSessionId).toBe(branchAgentSessionId);
    await store.rebuild();
    const team = await store.stateReader.team!(runId);
    expect(team?.plan?.decision).toBe('single');
    const searches = await store.stateReader.searches!(runId);
    expect(searches).toHaveLength(1);
    expect(searches[0]?.status).toBe('solved');
    await store.close();
    const reopened = await openSqliteStore({
      filename: path.join(dir, 'runtime.sqlite'),
      instanceId: randomUUID(),
    });
    try {
      expect((await progress(reopened)).liveAgents?.b1?.agentSessionId).toBe(branchAgentSessionId);
    } finally {
      await reopened.close();
    }
  } finally {
    await store.close();
  }
});
