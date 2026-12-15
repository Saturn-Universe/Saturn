import { createHostLogger } from '../../apps/runtime-host/src/logger.js';
import { mkdtemp } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openSqliteStore } from '@saturn-universe/storage';
import type { SqliteStore } from '@saturn-universe/storage';
import { createCommandHandler, createRuntimeJournal } from '@saturn-universe/runtime';
import {
  createBuiltinProviders,
  createHistoryBuilder,
  createContextComposer,
} from '@saturn-universe/context';
import { responsesCodecs } from '@saturn-universe/model';
import { Registry, createToolExecutor, createCounterTool } from '@saturn-universe/tools';
import { slimModelRequest } from '@saturn-universe/core';
import type {
  ToolBinding,
  LoggerPort,
  ToolPermissionPolicy,
  ToolBatchInput,
  CommandId,
  WorkspaceId,
  SessionId,
  RunId,
  TurnId,
  AgentExecutionScope,
  ModelRequest,
  MessageId,
  StepId,
  ToolCall,
  ExecutionEnvironmentReader,
  RunConfig,
} from '@saturn-universe/core';
import { hash, config } from './event-fixtures.js';
import { inProcessModelFixture, nativeResponse, callItem, invocation } from './responses-fixtures.js';

interface ToolHarnessOptions {
  bindings?: readonly ToolBinding[];
  calls?: readonly { name: string; args: string }[];
  policy?: ToolPermissionPolicy;
  restrictAccess?: Parameters<typeof createToolExecutor>[0]['restrictAccess'];
  config?: RunConfig;
  counterHold?: boolean;
  artifactReader?: boolean;
  logger?: LoggerPort;
}

export async function toolHarness(options: ToolHarnessOptions = {}) {
  const root = await mkdtemp(path.resolve('.tmp/m2-tools-'));
  const store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: 'first' });
  try {
    return await prepareToolHarness(root, store, options);
  } catch (error) {
    await store.close();
    throw error;
  }
}

async function prepareToolHarness(root: string, initialStore: SqliteStore, options: ToolHarnessOptions) {
  let store = initialStore;
  let now = Date.parse('2026-11-10T05:00:00Z');
  const clock = {
    now: () => new Date(now).toISOString(),
    async delay(ms: number, signal: AbortSignal) {
      signal.throwIfAborted();
      now += ms;
    },
  };
  const counter = createCounterTool(path.join(root, 'counter'), {
    holdAfterApply: options.counterHold ?? false,
  });
  const registry = new Registry();
  for (const binding of options.bindings ?? [counter]) registry.register(binding.definition, binding.handler);
  const model = await inProcessModelFixture(
    nativeResponse(
      (options.calls ?? [{ name: 'counter', args: '{"delta":1}' }]).map((call, index) =>
        callItem(call.name, call.args, `call_${index}`),
      ),
    ),
  );
  const runConfig = options.config ?? {
    ...config,
    retry: { ...config.retry, baseDelayMs: 1, maxDelayMs: 2 },
  };
  const deps = () => ({
    commit: store,
    reader: store,
    receipt: (id: string, h: string) => store.receipt(id, h),
    hash,
    id: randomUUID,
    now: clock.now,
    epoch: store.epoch,
    rootUri: pathToFileURL(root).href,
    stateReader: store.stateReader,
  });
  let journal = createRuntimeJournal(deps());
  const handler = createCommandHandler(deps());
  const w = (await handler.handle(randomUUID() as CommandId, {
    type: 'workspace.create',
    rootUri: pathToFileURL(root).href,
  })) as { workspaceId: WorkspaceId };
  const s = (await handler.handle(randomUUID() as CommandId, {
    type: 'session.create',
    workspaceId: w.workspaceId,
    title: 'tools',
  })) as { sessionId: SessionId };
  const task = (await handler.handle(randomUUID() as CommandId, {
    type: 'run.submit',
    input: {
      workspaceId: w.workspaceId,
      sessionId: s.sessionId,
      content: [{ type: 'text', text: 'Use the tools' }],
      config: runConfig,
    },
  })) as { runId: RunId; turnId: TurnId };
  const main = Object.values((await store.snapshot()).state.bindings)[0]!;
  const route: AgentExecutionScope = {
    kind: 'agent_session',
    workspaceId: w.workspaceId,
    sessionId: s.sessionId,
    runId: task.runId,
    agentId: main.agentId,
    agentSessionId: main.agentSessionId,
  };
  const runScope = {
    kind: 'run' as const,
    workspaceId: w.workspaceId,
    sessionId: s.sessionId,
    runId: task.runId,
  };
  await journal.append('start', [
    journal.event('run.started', runScope, { startedAt: clock.now() }),
    journal.event('turn.started', route, { turnId: task.turnId, startedAt: clock.now() }),
  ]);
  const composer = createContextComposer({
    reader: store.contextReader,
    describe: model.gateway,
    hash,
    builder: createHistoryBuilder({
      hash,
      codecs: responsesCodecs,
      counter: {
        async estimate() {
          return { inputTokens: 20, accuracy: 'conservative_estimate' };
        },
      },
    }),
    providers: createBuiltinProviders(await registry.specs(runConfig)),
    desiredOutputTokens: 100,
  });
  const assembly = await composer.assemble({
    ...route,
    turnId: task.turnId,
    config: runConfig,
    signal: new AbortController().signal,
  });
  const request: ModelRequest = {
    ...model.request,
    id: randomUUID() as ModelRequest['id'],
    runId: task.runId,
    turnId: task.turnId,
    agentSessionId: route.agentSessionId,
    binding: assembly.binding,
    messages: assembly.messages,
    responses: assembly.responses,
    tools: assembly.tools,
    context: {
      surfaceSeq: assembly.surfaceSeq,
      selectedMessageIds: assembly.selectedMessageIds,
      assemblyHash: assembly.assemblyHash,
      providerVersions: assembly.providerVersions,
    },
  };
  const stepId = randomUUID() as StepId;
  await journal.append(
    'model-start',
    [
      journal.event('step.started', route, {
        step: { id: stepId, turnId: task.turnId, ordinal: 0, kind: 'model', status: 'running' },
      }),
      journal.event('model.requested', route, { stepId, request: slimModelRequest(request) }),
    ],
    task.turnId,
  );
  const response = await model.gateway.execute(request, invocation());
  const assistantId = randomUUID() as MessageId;
  const definitions = (await registry.snapshot(runConfig)).definitions;
  const toolCalls: ToolCall[] = response.toolCalls.map((call, callIndex) => ({
    id: randomUUID() as ToolCall['id'],
    assistantMessageId: assistantId,
    providerCallId: call.providerCallId,
    callIndex,
    toolName: call.toolName,
    toolVersion: definitions.find((def) => def.name === call.toolName)?.version ?? 'unresolved',
    arguments: call.arguments,
  }));
  await journal.append('model-response', [
    journal.event('model.responded', route, { stepId, response }),
    journal.event('message.assistant.added', route, {
      requestId: request.id,
      message: {
        id: assistantId,
        agentSessionId: route.agentSessionId,
        runId: task.runId,
        turnId: task.turnId,
        role: 'assistant',
        content: response.content,
        toolCalls,
      },
    }),
    ...toolCalls.map((call) =>
      journal.event('tool.call.requested', route, {
        turnId: task.turnId,
        call,
        executionKey: `saturn:${w.workspaceId}:${call.id}`,
        policyVersion: runConfig.policyVersion,
        definition: definitions.find((def) => def.name === call.toolName) ?? null,
      }),
    ),
    journal.event('step.completed', route, { stepId }),
  ]);
  const environment: ExecutionEnvironmentReader = {
    async load() {
      return { route, config: runConfig, workingDirectory: root };
    },
  };
  const makeExecutor = () =>
    createToolExecutor({
      logger: options.logger ?? createHostLogger(['test-only-key', 'test-only-header']),
      registry,
      reader: store.toolReader,
      ...(options.artifactReader === false ? {} : { artifactReader: store.artifactStore }),
      state: store.stateReader,
      environment,
      journal,
      ...(options.restrictAccess ? { restrictAccess: options.restrictAccess } : {}),
      policy: options.policy ?? {
        async evaluate() {
          return { decision: 'allow' };
        },
      },
      clock,
      hash,
      id: randomUUID,
      epoch: store.epoch,
      instanceId: 'executor-' + store.epoch,
    });
  let executor = makeExecutor();
  const controller = new AbortController();
  const input: ToolBatchInput = {
    runId: task.runId,
    turnId: task.turnId,
    agentSessionId: route.agentSessionId,
    assistantMessageId: assistantId,
    signal: controller.signal,
  };
  return {
    root,
    registry,
    model,
    clock,
    environment,
    route,
    runScope,
    task,
    input,
    controller,
    toolCalls,
    get store() {
      return store;
    },
    get journal() {
      return journal;
    },
    get executor() {
      return executor;
    },
    advance(ms: number) {
      now += ms;
    },
    async reopen() {
      await store.close();
      store = await openSqliteStore({ filename: path.join(root, 'runtime.sqlite'), instanceId: 'second' });
      journal = createRuntimeJournal(deps());
      executor = makeExecutor();
    },
    async resume() {
      await journal.append('resume-' + (await store.head()), [
        journal.event('turn.resumed', route, { turnId: task.turnId, reason: 'user' }),
        journal.event('run.resumed', runScope, { reason: 'user' }),
      ]);
    },
    async close() {
      await store.close();
    },
  };
}
