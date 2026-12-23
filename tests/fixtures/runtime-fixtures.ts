import { createHostLogger } from '../../apps/runtime-host/src/logger.js';
import { mkdtemp } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openSqliteStore } from '@saturn-universe/storage';
import {
  createCommandHandler,
  createRuntimeJournal,
  createAgentLoop,
  createRunLoop,
} from '@saturn-universe/runtime';
import {
  createContextComposer,
  createHistoryBuilder,
  createBuiltinProviders,
} from '@saturn-universe/context';
import { responsesCodecs } from '@saturn-universe/model';
import { createToolExecutor, createCounterTool, Registry } from '@saturn-universe/tools';
import type {
  CommandId,
  WorkspaceId,
  SessionId,
  ExecutionEnvironmentReader,
  AgentInput,
  ToolPermissionPolicy,
  RunConfig,
  RuntimeClock,
  ModelGateway,
  RuntimeHooks,
  ToolBinding,
  TokenCounter,
} from '@saturn-universe/core';
import { modelFixture } from './responses-fixtures.js';
import { config, hash } from './event-fixtures.js';

export async function runtimeHarness(
  options: {
    model?: Parameters<typeof modelFixture>[0];
    admission?: false;
    policy?: ToolPermissionPolicy;
    config?: RunConfig;
    clock?: RuntimeClock;
    gateway?: (gateway: ModelGateway) => ModelGateway;
    providerGateway?: ModelGateway;
    desiredOutputTokens?: number;
    prompt?: string;
    hooks?: RuntimeHooks;
    tokenCounter?: TokenCounter;
    bindings?: readonly ToolBinding[];
  } = {},
) {
  const root = await mkdtemp(path.resolve('.tmp/m2-runtime-'));
  const fixture = await modelFixture(options.model, options.admission);
  let now = Date.parse('2026-11-10T06:00:00Z');
  const clock = options.clock ?? {
    now: () => new Date(now).toISOString(),
    async delay(ms: number, signal: AbortSignal) {
      signal.throwIfAborted();
      now += ms;
    },
  };
  let store = await openSqliteStore({
    filename: path.join(root, 'runtime.sqlite'),
    instanceId: randomUUID(),
  });
  const registry = new Registry();
  const counter = createCounterTool(path.join(root, 'counter'));
  registry.register(counter.definition, counter.handler);
  for (const { definition, handler } of options.bindings ?? []) registry.register(definition, handler);
  const runConfig = options.config ?? {
    ...config,
    retry: { ...config.retry, baseDelayMs: 1, maxDelayMs: 2 },
  };
  const contextTools = await registry.specs(runConfig);
  const environment: ExecutionEnvironmentReader = {
    async load(runId, agentSessionId) {
      const result = await store.environmentReader.load(runId, agentSessionId);
      return { ...result, workingDirectory: root };
    },
  };
  function compose() {
    const deps = {
      commit: store,
      reader: store,
      receipt: (id: string, h: string) => store.receipt(id, h),
      hash,
      id: randomUUID,
      now: clock.now,
      epoch: store.epoch,
      rootUri: pathToFileURL(root).href,
      stateReader: store.stateReader,
    };
    const handler = createCommandHandler(deps);
    const journal = createRuntimeJournal(deps);
    const composer = createContextComposer({
      reader: store.contextReader,
      describe: options.providerGateway ?? fixture.gateway,
      hash,
      builder: createHistoryBuilder({
        hash,
        codecs: responsesCodecs,
        counter: options.tokenCounter ?? {
          async estimate() {
            return { inputTokens: 20, accuracy: 'conservative_estimate' };
          },
        },
      }),
      providers: createBuiltinProviders(contextTools),
      desiredOutputTokens: options.desiredOutputTokens ?? 100,
    });
    const executor = createToolExecutor({
      logger: createHostLogger(['test-only-key', 'test-only-header']),
      registry,
      reader: store.toolReader,
      artifactReader: store.artifactStore,
      state: store.stateReader,
      environment,
      journal,
      ...(options.hooks && { hooks: () => options.hooks! }),
      policy: options.policy ?? {
        async evaluate() {
          return { decision: 'allow' };
        },
      },
      clock,
      hash,
      id: randomUUID,
      epoch: store.epoch,
      instanceId: 'instance-' + store.epoch,
    });
    const agent = createAgentLoop({
      logger: createHostLogger(['test-only-key', 'test-only-header']),
      environment,
      state: store.stateReader,
      surface: store.surfaceReader,
      journal,
      clock,
      composer,
      ...(options.hooks && { hooks: () => options.hooks! }),
      gateway: options.providerGateway ?? options.gateway?.(fixture.gateway) ?? fixture.gateway,
      executor,
      registry,
      hash,
      id: randomUUID,
    });
    const loop = createRunLoop({
      ...deps,
      journal,
      state: store.stateReader,
      environment,
      agent,
      tools: store.toolReader,
      settleWorkerUnknown: executor.settleUnknown,
      surface: store.surfaceReader,
    });
    return { deps, handler, journal, composer, executor, agent, loop };
  }
  let runtime = compose();
  const w = (await runtime.handler.handle(randomUUID() as CommandId, {
    type: 'workspace.create',
    rootUri: pathToFileURL(root).href,
  })) as { workspaceId: WorkspaceId };
  const s = (await runtime.handler.handle(randomUUID() as CommandId, {
    type: 'session.create',
    workspaceId: w.workspaceId,
    title: 'runtime',
  })) as { sessionId: SessionId };
  const submit = () =>
    runtime.loop.submit({
      commandId: randomUUID() as CommandId,
      workspaceId: w.workspaceId,
      sessionId: s.sessionId,
      content: [{ type: 'text', text: options.prompt ?? 'Run task' }],
      config: runConfig,
    });
  const task = await submit();
  async function input(runId = task.runId, turnId = task.turnId): Promise<AgentInput> {
    const { route } = await environment.load(runId);
    return { ...route, turnId, inputMessageId: (await store.stateReader.turn(turnId)).inputMessageId };
  }
  return {
    root,
    fixture,
    clock,
    registry,
    environment,
    task,
    submit,
    input,
    advance(ms: number) {
      now += ms;
    },
    get store() {
      return store;
    },
    get runtime() {
      return runtime;
    },
    async reopen() {
      await store.close();
      store = await openSqliteStore({
        filename: path.join(root, 'runtime.sqlite'),
        instanceId: randomUUID(),
      });
      runtime = compose();
    },
    async close() {
      await store.close();
      await fixture.close();
    },
  };
}
