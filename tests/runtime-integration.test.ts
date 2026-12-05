import { it, expect } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { openSqliteStore } from '@saturn-universe/storage';
import { createCommandHandler } from '@saturn-universe/runtime';
import { createHistoryBuilder } from '@saturn-universe/context';
import type {
  CommandId,
  SessionId,
  WorkspaceId,
  AgentExecutionScope,
  StepId,
  TurnId,
  MessageId,
  ToolMessage,
  AgentId,
  AgentSessionId,
  RunId,
} from '@saturn-universe/core';
import { COMPACTION_SUMMARY_MARKER, slimModelRequest } from '@saturn-universe/core';
import {
  hash,
  time,
  config,
  binding,
  capabilities,
  codec,
  event,
  command,
  modelPair,
  toolDefinition,
} from './fixtures/event-fixtures.js';

async function setup() {
  const root = await mkdtemp(path.resolve('.tmp/lifecycle-'));
  const store = await openSqliteStore({
    filename: path.join(root, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  const handler = createCommandHandler({
    commit: store,
    reader: store,
    receipt: (id, h) => store.receipt(id, h),
    hash,
    id: randomUUID,
    now: () => time,
    epoch: store.epoch,
    rootUri: root,
  });
  const w = (await handler.handle(randomUUID() as CommandId, {
    type: 'workspace.create',
    rootUri: root,
  })) as { workspaceId: WorkspaceId };
  const s = (await handler.handle(randomUUID() as CommandId, {
    type: 'session.create',
    workspaceId: w.workspaceId,
    title: 'main',
  })) as { sessionId: SessionId };
  const submit = () =>
    handler.handle(randomUUID() as CommandId, {
      type: 'run.submit',
      input: {
        workspaceId: w.workspaceId,
        sessionId: s.sessionId,
        content: [{ type: 'text', text: 'read both' }],
        config,
      },
    }) as Promise<{ runId: RunId; turnId: TurnId }>;
  return { root, store, handler, w, s, submit };
}
const builder = createHistoryBuilder({
  hash,
  counter: {
    async estimate() {
      return { inputTokens: 20, accuracy: 'conservative_estimate' };
    },
  },
  codecs: {
    get() {
      return codec;
    },
  },
});

it('archives Session-owned streams in the same batch and then archives an idle Workspace', async () => {
  const f = await setup();
  const { store } = f;
  try {
    const main = Object.values((await store.snapshot()).state.bindings)[0]!;
    const scope = {
      kind: 'agent_session' as const,
      workspaceId: f.w.workspaceId,
      sessionId: f.s.sessionId,
      agentId: main.agentId,
      agentSessionId: main.agentSessionId,
    };
    await expect(
      command(store, [
        event(
          'session.archived',
          { kind: 'session', workspaceId: f.w.workspaceId, sessionId: f.s.sessionId },
          { reason: 'done' },
        ),
      ]),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
    await command(store, [
      event(
        'session.archived',
        { kind: 'session', workspaceId: f.w.workspaceId, sessionId: f.s.sessionId },
        { reason: 'done' },
      ),
      event('agent_session.archived', scope, { reason: 'session_archived' }),
    ]);
    await command(store, [
      event('workspace.archived', { kind: 'workspace', workspaceId: f.w.workspaceId }, { reason: 'done' }),
    ]);
    const snapshot = await store.snapshot();
    expect(snapshot.state.sessions[f.s.sessionId]!.status).toBe('archived');
    await store.rebuild();
    expect((await store.snapshot()).state).toEqual(snapshot.state);
  } finally {
    await store.close();
  }
});

it('records failed model attempts, releases reservations, retries the frozen plan and completes Turn and Run separately', async () => {
  const f = await setup();
  const { store } = f;
  try {
    const task = await f.submit();
    const main = Object.values((await store.snapshot()).state.bindings)[0]!;
    const route: AgentExecutionScope = {
      kind: 'agent_session',
      workspaceId: f.w.workspaceId,
      sessionId: f.s.sessionId,
      runId: task.runId,
      agentId: main.agentId,
      agentSessionId: main.agentSessionId,
    };
    const rs = {
      kind: 'run' as const,
      workspaceId: f.w.workspaceId,
      sessionId: f.s.sessionId,
      runId: task.runId,
    };
    await command(store, [
      event('run.started', rs, { startedAt: time }),
      event('turn.started', route, { turnId: task.turnId, startedAt: time }),
    ]);
    const built = await builder.build({
      surface: await store.surfaceReader.read(main.agentSessionId),
      model: config.model,
      binding,
      capabilities,
      responsesPolicy: config.responses,
      systemPrompt: 'core',
      tools: [],
      background: [],
      budget: { contextWindow: 32000, maxInputTokens: 30000, outputReserve: 100, safetyMargin: 64 },
      selection: { requiredTurnId: task.turnId, relevantTurnIds: [], keepRecentTurns: 8 },
    });
    if (built.status !== 'ready') throw new Error('fixture cannot build');
    const firstStep = randomUUID() as StepId;
    const first = modelPair(route, task.turnId, built.responses, false);
    const start = (stepId: StepId, ordinal: number, request: import('@saturn-universe/core').ModelRequest) =>
      command(store, [
        event('step.started', route, {
          step: { id: stepId, turnId: task.turnId, ordinal, kind: 'model', status: 'running' },
        }),
        event('model.requested', route, { stepId, request: slimModelRequest(request) }),
      ]);
    await start(firstStep, 1, {
      ...first.request,
      messages: built.messages,
      context: { ...first.request.context, surfaceSeq: built.surfaceSeq },
    });
    expect((await store.stateReader.run(task.runId)).reservedTokens).toBe(120);
    const error = {
      code: 'transport' as const,
      message: 'fixture network loss',
      retryable: true,
      outcomeUnknown: true,
    };
    await command(store, [
      event('model.failed', route, {
        stepId: firstStep,
        requestId: first.request.id,
        error,
        chargedUsage: { inputTokens: 5, outputTokens: 0, accuracy: 'estimated' },
      }),
      event('step.failed', route, {
        stepId: firstStep,
        error: { code: 'transport', message: 'fixture network loss', retryable: true },
      }),
    ]);
    expect(await store.stateReader.run(task.runId)).toMatchObject({
      reservedTokens: 0,
      unknownUsageRequests: 1,
      unknownUsageTokens: 5,
      chargedUsage: { inputTokens: 0, outputTokens: 0, accuracy: 'reported' },
    });
    const secondStep = randomUUID() as StepId;
    const second = modelPair(route, task.turnId, built.responses, false);
    await start(secondStep, 2, {
      ...second.request,
      callGroupId: first.request.callGroupId,
      attempt: 2,
      retryOf: first.request.id,
      messages: built.messages,
      context: {
        ...second.request.context,
        surfaceSeq: (await store.surfaceReader.read(main.agentSessionId)).lastStreamSeq,
      },
    });
    await command(store, [
      event('model.responded', route, { stepId: secondStep, response: second.response }),
      event('message.assistant.added', route, { requestId: second.request.id, message: second.assistant }),
      event('step.completed', route, { stepId: secondStep }),
    ]);
    const usage = (await store.stateReader.run(task.runId)).chargedUsage;
    expect(usage).toMatchObject({ inputTokens: 20, outputTokens: 10, accuracy: 'reported' });
    await command(store, [
      event('turn.completed', route, { turnId: task.turnId, finalMessageId: second.assistant.id, usage }),
    ]);
    expect((await store.stateReader.run(task.runId)).status).toBe('running');
    await command(store, [event('run.completed', rs, { resultMessageId: second.assistant.id, usage })]);
    expect((await store.stateReader.run(task.runId)).status).toBe('completed');
    expect(await store.stateReader.turnResult(task.turnId)).toMatchObject({
      status: 'completed',
      finalMessageId: second.assistant.id,
    });
    expect((await store.stateReader.steps(task.turnId)).map((step) => step.status)).toEqual([
      'failed',
      'completed',
    ]);
    expect((await store.stateReader.modelAttempts(task.turnId)).map((attempt) => attempt.status)).toEqual([
      'failed',
      'responded',
    ]);
    const previous = await store.snapshot();
    await store.rebuild();
    expect((await store.snapshot()).state).toEqual(previous.state);
  } finally {
    await store.close();
  }
});

it('creates a project-owned stream without a Session and routes it across Sessions without changing its owner', async () => {
  const f = await setup();
  const { store } = f;
  try {
    const agentId = randomUUID() as AgentId;
    const agentSessionId = randomUUID() as AgentSessionId;
    const workspaceId = f.w.workspaceId;
    await command(store, [
      event(
        'agent.created',
        { kind: 'workspace', workspaceId },
        {
          agent: {
            id: agentId,
            workspaceId,
            role: 'specialist',
            defaultScope: 'project',
            modeRef: 'm1',
            createdAt: time,
          },
        },
      ),
      event(
        'agent_session.created',
        { kind: 'agent_session', workspaceId, agentId, agentSessionId },
        {
          agentSession: {
            id: agentSessionId,
            agentId,
            workspaceId,
            owner: { scope: 'project' },
            status: 'open',
            createdAt: time,
          },
        },
      ),
    ]);
    const original = (await store.snapshot()).state.agentSessions[agentSessionId];
    const first = await f.submit();
    const other = (await f.handler.handle(randomUUID() as CommandId, {
      type: 'session.create',
      workspaceId,
      title: 'Other',
    })) as { sessionId: SessionId };
    const second = (await f.handler.handle(randomUUID() as CommandId, {
      type: 'run.submit',
      input: {
        workspaceId,
        sessionId: other.sessionId,
        content: [{ type: 'text', text: 'separate main' }],
        config,
      },
    })) as { runId: RunId; turnId: TurnId };
    const bind = (sessionId: SessionId) =>
      event(
        'session.agent.bound',
        { kind: 'session', workspaceId, sessionId },
        { binding: { sessionId, agentId, agentSessionId, role: 'participant' } },
      );
    await command(store, [bind(f.s.sessionId), bind(other.sessionId)]);
    const route = (runId: RunId, sessionId: SessionId): AgentExecutionScope => ({
      kind: 'agent_session',
      workspaceId,
      sessionId,
      runId,
      agentId,
      agentSessionId,
    });
    const attach = (runId: RunId, sessionId: SessionId) =>
      event(
        'run.agent.attached',
        { kind: 'run', workspaceId, sessionId, runId },
        { membership: { runId, agentId, agentSessionId, role: 'worker', config } },
      );
    await command(store, [attach(first.runId, f.s.sessionId)]);
    await expect(command(store, [attach(second.runId, other.sessionId)])).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });
    const projectTurn = randomUUID() as TurnId;
    const inputId = randomUUID() as MessageId;
    await command(store, [
      event('turn.queued', route(first.runId, f.s.sessionId), {
        turnId: projectTurn,
        ordinal: 1,
        inputMessageId: inputId,
      }),
      event('message.user.added', route(first.runId, f.s.sessionId), {
        message: {
          id: inputId,
          agentSessionId,
          runId: first.runId,
          turnId: projectTurn,
          role: 'user',
          content: [{ type: 'text', text: 'explicit specialist input' }],
        },
      }),
    ]);
    const state = (await store.snapshot()).state;
    const main = Object.values(state.bindings).find(
      (b) => b.sessionId === f.s.sessionId && b.role === 'main',
    )!;
    const rs = { kind: 'run' as const, workspaceId, sessionId: f.s.sessionId, runId: first.runId };
    await command(store, [
      event('run.started', rs, { startedAt: time }),
      event('turn.failed', route(first.runId, f.s.sessionId), {
        turnId: projectTurn,
        error: { code: 'TEST', message: 'end', retryable: false },
        usage: state.runStates[first.runId]!.chargedUsage,
      }),
      event(
        'turn.failed',
        { ...route(first.runId, f.s.sessionId), agentId: main.agentId, agentSessionId: main.agentSessionId },
        {
          turnId: first.turnId,
          error: { code: 'TEST', message: 'end', retryable: false },
          usage: state.runStates[first.runId]!.chargedUsage,
        },
      ),
      event('run.failed', rs, {
        error: { code: 'TEST', message: 'end', retryable: false },
        usage: state.runStates[first.runId]!.chargedUsage,
      }),
    ]);
    await command(store, [attach(second.runId, other.sessionId)]);
    expect((await store.snapshot()).state.agentSessions[agentSessionId]).toEqual(original);
    expect((await store.surfaceReader.read(agentSessionId)).items.map((item) => item.message.id)).toEqual([
      inputId,
    ]);
    const before = await store.snapshot();
    await store.rebuild();
    expect((await store.snapshot()).state).toEqual(before.state);
  } finally {
    await store.close();
  }
});

it('creates Session before Run, admits atomically, preserves main across Runs, and isolates Agent histories', async () => {
  const f = await setup();
  const { store } = f;
  try {
    expect(Object.keys((await store.snapshot()).state.runs)).toHaveLength(0);
    const first = await f.submit();
    let { state } = await store.snapshot();
    const main = Object.values(state.bindings)[0]!;
    const route: AgentExecutionScope = {
      kind: 'agent_session',
      workspaceId: f.w.workspaceId,
      sessionId: f.s.sessionId,
      runId: first.runId,
      agentId: main.agentId,
      agentSessionId: main.agentSessionId,
    };
    await expect(f.submit()).rejects.toMatchObject({
      code: 'SESSION_BUSY',
      message: `Active Run ${first.runId}`,
    });
    expect(Object.keys((await store.snapshot()).state.runs)).toHaveLength(1);
    await command(store, [
      event(
        'run.started',
        { kind: 'run', workspaceId: f.w.workspaceId, sessionId: f.s.sessionId, runId: first.runId },
        { startedAt: time },
      ),
      event('turn.started', route, { turnId: first.turnId, startedAt: time }),
    ]);
    const workerAgent = randomUUID() as AgentId;
    const workerStream = randomUUID() as AgentSessionId;
    await command(store, [
      event(
        'agent.created',
        { kind: 'workspace', workspaceId: f.w.workspaceId },
        {
          agent: {
            id: workerAgent,
            workspaceId: f.w.workspaceId,
            role: 'worker',
            defaultScope: 'run',
            modeRef: 'm1',
            createdAt: time,
          },
        },
      ),
      event(
        'agent_session.created',
        { ...route, agentId: workerAgent, agentSessionId: workerStream },
        {
          agentSession: {
            id: workerStream,
            workspaceId: f.w.workspaceId,
            agentId: workerAgent,
            owner: { scope: 'run', sessionId: f.s.sessionId, runId: first.runId },
            status: 'open',
            createdAt: time,
          },
        },
      ),
      event(
        'run.agent.attached',
        { kind: 'run', workspaceId: f.w.workspaceId, sessionId: f.s.sessionId, runId: first.runId },
        {
          membership: {
            runId: first.runId,
            agentId: workerAgent,
            agentSessionId: workerStream,
            role: 'worker',
            config,
          },
        },
      ),
    ]);
    expect((await store.surfaceReader.read(workerStream)).items).toEqual([]);
    const rs = {
      kind: 'run' as const,
      workspaceId: f.w.workspaceId,
      sessionId: f.s.sessionId,
      runId: first.runId,
    };
    await expect(
      command(store, [
        event('turn.failed', route, {
          turnId: first.turnId,
          error: { code: 'TEST', message: 'stop', retryable: false },
          usage: state.runStates[first.runId]!.chargedUsage,
        }),
        event('run.failed', rs, {
          error: { code: 'TEST', message: 'stop', retryable: false },
          usage: state.runStates[first.runId]!.chargedUsage,
        }),
      ]),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
    await command(store, [
      event('turn.failed', route, {
        turnId: first.turnId,
        error: { code: 'TEST', message: 'stop', retryable: false },
        usage: state.runStates[first.runId]!.chargedUsage,
      }),
      event('run.failed', rs, {
        error: { code: 'TEST', message: 'stop', retryable: false },
        usage: state.runStates[first.runId]!.chargedUsage,
      }),
      event(
        'agent_session.archived',
        { ...route, agentId: workerAgent, agentSessionId: workerStream },
        { reason: 'run_ended' },
      ),
    ]);
    const second = await f.submit();
    state = (await store.snapshot()).state;
    expect(state.agentSessions[main.agentSessionId]!.status).toBe('open');
    expect(state.agentSessions[workerStream]!.status).toBe('archived');
    expect(state.surfaces[main.agentSessionId]!.items.map((item) => item.message.runId)).toEqual([
      first.runId,
      second.runId,
    ]);
    expect(state.turns[second.turnId]!.ordinal).toBe(2);
    const before = await store.snapshot();
    await store.rebuild();
    expect((await store.snapshot()).state).toEqual(before.state);
  } finally {
    await store.close();
  }
});

it('projects native model facts, approvals, attempts, unknown/reconciliation, ordered settlements, cancellation and compaction', async () => {
  const f = await setup();
  const { store } = f;
  try {
    const task = await f.submit();
    let snapshot = await store.snapshot();
    const main = Object.values(snapshot.state.bindings)[0]!;
    const route: AgentExecutionScope = {
      kind: 'agent_session',
      workspaceId: f.w.workspaceId,
      sessionId: f.s.sessionId,
      runId: task.runId,
      agentId: main.agentId,
      agentSessionId: main.agentSessionId,
    };
    const rs = {
      kind: 'run' as const,
      workspaceId: f.w.workspaceId,
      sessionId: f.s.sessionId,
      runId: task.runId,
    };
    await command(store, [
      event('run.started', rs, { startedAt: time }),
      event('turn.started', route, { turnId: task.turnId, startedAt: time }),
    ]);
    const build = await builder.build({
      surface: await store.surfaceReader.read(main.agentSessionId),
      model: config.model,
      binding,
      capabilities,
      responsesPolicy: config.responses,
      systemPrompt: 'core',
      tools: [],
      background: [],
      budget: { contextWindow: 32000, maxInputTokens: 30000, outputReserve: 100, safetyMargin: 64 },
      selection: { requiredTurnId: task.turnId, relevantTurnIds: [], keepRecentTurns: 8 },
    });
    if (build.status !== 'ready') throw new Error('fixture cannot build');
    const stepId = randomUUID() as StepId;
    const pair = modelPair(route, task.turnId, build.responses, true);
    await command(store, [
      event('step.started', route, {
        step: { id: stepId, turnId: task.turnId, ordinal: 1, kind: 'model', status: 'running' },
      }),
      event('model.requested', route, {
        stepId,
        request: slimModelRequest({
          ...pair.request,
          messages: build.messages,
          context: {
            ...pair.request.context,
            surfaceSeq: build.surfaceSeq,
            selectedMessageIds: build.selectedMessageIds,
          },
        }),
      }),
    ]);
    await command(store, [
      event('model.responded', route, { stepId, response: pair.response }),
      event('message.assistant.added', route, { message: pair.assistant, requestId: pair.request.id }),
      ...pair.assistant.toolCalls.map((call) =>
        event('tool.call.requested', route, {
          turnId: task.turnId,
          call,
          executionKey: call.id,
          policyVersion: '1',
          definition: toolDefinition,
        }),
      ),
      event('step.completed', route, { stepId }),
    ]);
    const callA = pair.assistant.toolCalls[0]!;
    const approvalId = randomUUID() as import('@saturn-universe/core').ApprovalId;
    await command(store, [
      event('tool.approval.requested', route, {
        request: {
          approvalId,
          toolCallId: callA.id,
          argumentsHash: hash(callA.arguments),
          toolVersion: '1',
          policyVersion: '1',
          reason: 'fixture',
          resources: [],
          expiresAt: '2026-11-10T00:15:00Z',
        },
      }),
      event('turn.paused', route, { turnId: task.turnId, reason: 'approval' }),
      event('run.paused', rs, { reason: 'approval', blockedTurnId: task.turnId }),
    ]);
    await command(store, [
      event('tool.approval.resolved', route, {
        decision: {
          approvalId,
          toolCallId: callA.id,
          approved: true,
          decidedAt: time,
          decidedBy: 'test',
          reason: 'fixture',
        },
      }),
      event('turn.resumed', route, { turnId: task.turnId, reason: 'approval' }),
      event('run.resumed', rs, { reason: 'approval' }),
    ]);
    const attempts = [];
    for (const [i, call] of pair.assistant.toolCalls.entries()) {
      const stepId = randomUUID() as StepId;
      const attempt = {
        id: randomUUID() as import('@saturn-universe/core').AttemptId,
        toolCallId: call.id,
        stepId,
        number: 1,
        executionKey: call.id,
        executorInstanceId: 'fixture',
        hostEpoch: store.epoch,
        startedAt: time,
      };
      attempts.push(attempt);
      await command(store, [
        event('step.started', route, {
          step: { id: stepId, turnId: task.turnId, ordinal: i + 2, kind: 'tool', status: 'running' },
        }),
        event('tool.call.started', route, { attempt }),
      ]);
    }
    const result = (index: number): ToolMessage => ({
      id: randomUUID() as MessageId,
      agentSessionId: main.agentSessionId,
      runId: task.runId,
      turnId: task.turnId,
      role: 'tool',
      result: {
        toolCallId: pair.assistant.toolCalls[index]!.id,
        effect: 'none',
        outcome: { status: 'success', content: [{ type: 'text', text: index === 0 ? 'alpha' : 'beta' }] },
      },
    });
    const b = result(1);
    await command(store, [
      event('tool.call.completed', route, { attemptId: attempts[1]!.id, result: b.result }),
      event('tool.call.settled', route, { message: b }),
      event('step.completed', route, { stepId: attempts[1]!.stepId }),
    ]);
    expect(
      (
        await builder.build({
          surface: await store.surfaceReader.read(main.agentSessionId),
          model: config.model,
          binding,
          capabilities,
          responsesPolicy: config.responses,
          systemPrompt: 'core',
          tools: [],
          background: [],
          budget: { contextWindow: 32000, maxInputTokens: 30000, outputReserve: 100, safetyMargin: 64 },
          selection: { requiredTurnId: task.turnId, relevantTurnIds: [], keepRecentTurns: 8 },
        })
      ).status,
    ).toBe('blocked');
    await command(store, [
      event('tool.call.outcome_unknown', route, {
        toolCallId: callA.id,
        attemptId: attempts[0]!.id,
        reason: 'process lost',
      }),
      event('turn.paused', route, { turnId: task.turnId, reason: 'tool_outcome_unknown' }),
      event('run.paused', rs, { reason: 'tool_outcome_unknown', blockedTurnId: task.turnId }),
    ]);
    const a = result(0);
    await expect(command(store, [event('tool.call.settled', route, { message: a })])).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });
    await command(store, [
      event('tool.call.reconciled', route, {
        toolCallId: callA.id,
        attemptId: attempts[0]!.id,
        decision: { kind: 'completed', result: a.result, evidenceRef: 'fixture' },
      }),
      event('tool.call.settled', route, { message: a }),
      event('step.completed', route, { stepId: attempts[0]!.stepId }),
      event('turn.resumed', route, { turnId: task.turnId, reason: 'reconciled' }),
      event('run.resumed', rs, { reason: 'reconciled' }),
    ]);
    const surface = await store.surfaceReader.read(main.agentSessionId);
    expect(surface.items.map((item) => item.message.id)).toEqual([
      surface.items[0]!.message.id,
      pair.assistant.id,
      a.id,
      b.id,
    ]);
    const next = await builder.build({
      surface,
      model: config.model,
      binding,
      capabilities,
      responsesPolicy: config.responses,
      systemPrompt: 'core',
      tools: [],
      background: [],
      budget: { contextWindow: 32000, maxInputTokens: 30000, outputReserve: 100, safetyMargin: 64 },
      selection: { requiredTurnId: task.turnId, relevantTurnIds: [], keepRecentTurns: 8 },
    });
    if (next.status !== 'ready') throw new Error('native build failed');
    expect(next.responses.fullInput.map((item) => item.type)).toEqual([
      'message',
      'reasoning',
      'message',
      'function_call',
      'function_call',
      'function_call_output',
      'function_call_output',
    ]);
    expect(
      next.responses.fullInput
        .filter((item) => item.type === 'function_call_output')
        .map((item) => item.call_id),
    ).toEqual(['call_0', 'call_1']);
    expect(next.responses.fullInput[1]!.encrypted_content).toBe('opaque-ciphertext');
    expect(next.responses.fullInput[2]!.phase).toBe('commentary');
    expect(next.responses.decision.kind).toBe('append');
    await command(store, [event('run.cancel_requested', rs, { reason: 'test' })]);
    const head = await store.head();
    await expect(
      command(store, [
        event('message.assistant.added', route, {
          requestId: pair.request.id,
          message: { ...pair.assistant, id: randomUUID() as MessageId },
        }),
      ]),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
    expect(await store.head()).toBe(head);
    await command(store, [
      event('turn.interrupted', route, {
        turnId: task.turnId,
        reason: 'cancelled',
        usage: (await store.snapshot()).state.runStates[task.runId]!.chargedUsage,
        unresolvedCallIds: [],
      }),
      event('run.cancelled', rs, { reason: 'test', unresolvedCallIds: [] }),
    ]);
    const summary = {
      id: randomUUID() as MessageId,
      agentSessionId: main.agentSessionId,
      runId: task.runId,
      turnId: task.turnId,
      role: 'user' as const,
      content: [{ type: 'text' as const, text: `${COMPACTION_SUMMARY_MARKER}：读取了两个文件` }],
    };
    await command(store, [
      event(
        'surface.compacted',
        {
          kind: 'agent_session',
          workspaceId: f.w.workspaceId,
          sessionId: f.s.sessionId,
          agentId: main.agentId,
          agentSessionId: main.agentSessionId,
        },
        {
          compaction: {
            id: randomUUID(),
            expectedSurfaceSeq: (await store.surfaceReader.read(main.agentSessionId)).lastStreamSeq,
            replacedMessageIds: surface.items.map((item) => item.message.id),
            replacement: summary,
            sourceDigest: hash(surface.items.map((item) => item.message)),
          },
        },
      ),
    ]);
    const second = await f.submit();
    const compacted = await store.surfaceReader.read(main.agentSessionId);
    const reset = await builder.build({
      surface: compacted,
      model: config.model,
      binding,
      capabilities,
      responsesPolicy: config.responses,
      systemPrompt: 'core',
      tools: [],
      background: [],
      budget: { contextWindow: 32000, maxInputTokens: 30000, outputReserve: 100, safetyMargin: 64 },
      selection: { requiredTurnId: second.turnId, relevantTurnIds: [], keepRecentTurns: 8 },
    });
    expect(reset.status === 'ready' && reset.responses.decision).toMatchObject({
      kind: 'reset',
      reason: 'compacted',
    });
    expect(
      reset.status === 'ready' && reset.responses.fullInput.some((item) => item.type === 'reasoning'),
    ).toBe(false);
    snapshot = await store.snapshot();
    await store.rebuild();
    expect((await store.snapshot()).state).toEqual(snapshot.state);
    const backup = path.join(f.root, 'backup.sqlite');
    await store.backup(backup);
    expect(JSON.parse(await readFile(backup + '.manifest.json', 'utf8')).artifactCoverage).toBe(
      'no_artifacts_referenced',
    );
    const restore = await openSqliteStore({ filename: backup, instanceId: 'restored' });
    try {
      expect((await restore.snapshot()).state).toEqual(snapshot.state);
    } finally {
      await restore.close();
    }
  } finally {
    await store.close();
  }
}, 20000);
