import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { MAX_RUN_PROGRESS_PAGE_SIZE } from '@saturn-universe/core';
import type {
  CommandId,
  EventPosition,
  HostCommand,
  RunId,
  RunProgressPage,
  SessionId,
  WorkspaceId,
} from '@saturn-universe/core';
import type { SessionUsageReport } from '@saturn-universe/protocol';
import { validHostCommandResult } from '@saturn-universe/protocol';
import { openSqliteStore } from '@saturn-universe/storage';
import { composeRuntime } from './composition.js';
import { defaultCapabilities } from './configuration.js';
import { formatProviderCatalog, parseProviderCatalog } from './provider-catalog.js';

const encode = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
const responseId = 'resp_fixture';
const created = encode({
  type: 'response.created',
  response: { id: responseId, model: 'fixed', created_at: 1 },
});
const message = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  phase: 'final_answer',
  content: [{ type: 'output_text', text: 'Complete', annotations: [] }],
};
const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-fixture-state' };
const addReasoning = encode({ type: 'response.output_item.added', output_index: 0, item: reasoning });
const summary = (delta: string) =>
  encode({
    type: 'response.reasoning_summary_text.delta',
    item_id: 'rs_1',
    output_index: 0,
    summary_index: 0,
    delta,
  });
const done = (item: object, output_index: number) =>
  encode({ type: 'response.output_item.done', output_index, item });
const completed = (...output: object[]) =>
  encode({
    type: 'response.completed',
    response: {
      id: responseId,
      status: 'completed',
      output,
      usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
    },
  });
const finishMessage = (output_index: number) =>
  [
    { type: 'response.output_item.added', output_index, item: { ...message, content: [] } },
    {
      type: 'response.output_text.delta',
      output_index,
      item_id: message.id,
      content_index: 0,
      delta: 'Complete',
    },
  ]
    .map(encode)
    .join('') + done(message, output_index);
const sse = (body: BodyInit) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });

it(
  'publishes concurrent team telemetry and persists reasoning summaries when requests settle',
  { timeout: 20000 },
  async () => {
    const root = await mkdtemp(path.resolve('.tmp/host-live-agents-'));
    const configFile = path.join(root, 'config.toml');
    vi.stubEnv('SATURN_HOME', root);
    vi.stubEnv('SATURN_PROVIDER_PROFILE', undefined);
    vi.stubEnv('PROGRESS_FIXTURE_KEY', 'synthetic-progress-key');
    const capabilities = {
      ...defaultCapabilities,
      contextWindow: 272_000,
      maxOutputTokens: 10_000,
      tools: true,
      responses: {
        ...defaultCapabilities.responses,
        reasoningModel: true,
        reasoningEfforts: ['max', 'medium'],
        reasoningSummary: true,
      },
    };
    await writeFile(
      configFile,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'fixture',
          run_defaults: { reasoning_effort: 'max', worker_reasoning_effort: 'medium' },
          profiles: {
            fixture: {
              provider_id: 'fixture',
              revision: '2',
              codec_version: 2,
              base_url: 'https://fixture.invalid/v1',
              model_id: 'fixed',
              credential_ref: 'env:PROGRESS_FIXTURE_KEY',
              capabilities,
            },
          },
          modes: {
            'default@1': {
              compaction: { threshold_ratio: 0.8, headroom_ratio: 0 },
              plugins: {
                telemetry_fixture: {
                  enabled: false,
                  allowed_tools: ['inspect_fixture'],
                  read_only_tools: ['inspect_fixture'],
                },
              },
            },
          },
        }),
      ),
    );
    const store = await openSqliteStore({
      filename: path.join(root, 'runtime.sqlite'),
      instanceId: randomUUID(),
    });
    const tool = {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'inspect_fixture',
      arguments: '{}',
      status: 'completed',
    };
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let thinkingStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let finishThinking: (() => void) | undefined;
    let tries = 0;
    const efforts = new Map<string, string>();
    const encoder = new TextEncoder();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        const { input, instructions, reasoning: requestReasoning } = JSON.parse(String(init?.body));
        if (typeof instructions === 'string' && instructions.includes('strict completion verifier')) {
          const text = JSON.stringify({
            goalAchieved: true,
            isGenuineExternalBlocker: false,
            missingCriteria: [],
            nextConcreteAction: '',
          });
          return Response.json({
            id: 'resp_review',
            object: 'response',
            model: 'fixed',
            created_at: 1,
            status: 'completed',
            output: [{ ...message, content: [{ type: 'output_text', text, annotations: [] }] }],
            usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
          });
        }
        const prompt = JSON.stringify(input);
        if (prompt.includes('TELEMETRY_THINK_TASK') && !prompt.includes('TELEMETRY_ROOT_TASK')) {
          efforts.set('think', requestReasoning?.effort);
          if (++tries === 1) return Response.json({ error: { code: 'server_error' } }, { status: 500 });
          return sse(
            new ReadableStream<Uint8Array>({
              start(controller) {
                thinkingStream = controller;
                controller.enqueue(
                  encoder.encode(created + addReasoning + summary('Reviewing the evidence')),
                );
                finishThinking = () => {
                  controller.enqueue(
                    encoder.encode(done(reasoning, 0) + finishMessage(1) + completed(reasoning, message)),
                  );
                  controller.close();
                  finishThinking = undefined;
                };
              },
            }),
          );
        }
        if (prompt.includes('TELEMETRY_TOOL_TASK') && !prompt.includes('TELEMETRY_ROOT_TASK')) {
          efforts.set('work', requestReasoning?.effort);
          if (!input.some((item: { type: string }) => item.type === 'function_call_output'))
            return sse(
              created +
                encode({
                  type: 'response.output_item.added',
                  output_index: 0,
                  item: { ...tool, arguments: '' },
                }) +
                encode({
                  type: 'response.function_call_arguments.delta',
                  output_index: 0,
                  item_id: tool.id,
                  delta: '{}',
                }) +
                done(tool, 0) +
                completed(tool),
            );
        } else efforts.set('main', requestReasoning?.effort);
        return sse(created + finishMessage(0) + completed(message));
      }),
    );
    let host: Awaited<ReturnType<typeof composeRuntime>> | undefined;
    try {
      host = await composeRuntime(store, root, {
        configFile,
        hostPlugins: [
          {
            name: 'telemetry-tool',
            inject: ['saturnTools'],
            apply(ctx) {
              ctx.saturnTools.registerTool(
                {
                  name: tool.name,
                  version: '1',
                  description: 'Wait for the telemetry test to observe this tool.',
                  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                  source: { kind: 'plugin', sourceId: 'telemetry_fixture' },
                  effects: 'read',
                  supportsIdempotencyKey: false,
                  supportsReconcile: false,
                  concurrency: 'parallel',
                  timeoutMs: 15000,
                },
                {
                  async invoke() {
                    await toolGate;
                    return { effect: 'none', outcome: { status: 'success', content: [] } };
                  },
                },
                [ctx.saturnTools.defaultVersion({ ...defaultCapabilities, tools: true })],
              );
            },
          },
        ],
      });
      const send = (command: HostCommand) =>
        host!.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID() as CommandId,
          command,
        });
      const { workspaceId } = (await send({
        type: 'workspace.create',
        rootUri: pathToFileURL(root).href,
      })) as {
        workspaceId: WorkspaceId;
      };
      const { sessionId } = (await send({ type: 'session.create', workspaceId, title: 'Live team' })) as {
        sessionId: SessionId;
      };
      const queryUsage = async () => {
        const query = { type: 'session.usage', sessionId } as const;
        const result = await send(query);
        expect(validHostCommandResult(query, result)).toBe(true);
        return result as unknown as SessionUsageReport;
      };
      expect(await queryUsage()).toMatchObject({
        contextWindow: 272_000,
        autoCompaction: { enabled: true, thresholdTokens: 217_600 },
      });
      const { runId } = (await send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          content: [{ type: 'text', text: 'TELEMETRY_ROOT_TASK' }],
          config: {
            streamText: true,
            compaction: { thresholdRatio: 0.95, headroomRatio: 0.1, maxHeadroomTokens: 40_000 },
            team: {
              concurrency: 2,
              members: [
                { id: 'think', parent: 'main', task: 'TELEMETRY_THINK_TASK' },
                { id: 'work', parent: 'main', task: 'TELEMETRY_TOOL_TASK' },
              ],
            },
          },
        },
      })) as { runId: RunId };
      const progress = async (after = '0' as EventPosition) => {
        const command = {
          type: 'run.progress',
          runId,
          after,
          limit: MAX_RUN_PROGRESS_PAGE_SIZE,
          interactive: true,
        } as const;
        const result = await send(command);
        expect(validHostCommandResult(command, result)).toBe(true);
        return result as unknown as RunProgressPage;
      };
      await expect
        .poll(async () => (await progress()).liveAgents, { timeout: 8000 })
        .toMatchObject({
          main: { memberId: 'main', agentSessionId: expect.any(String), phase: 'idle' },
          think: {
            memberId: 'think',
            agentSessionId: expect.any(String),
            phase: 'thinking',
            retryAttempt: 2,
            requestId: expect.any(String),
            stepCount: 2,
            requestStartedAt: expect.any(String),
            reasoningSummary: 'Reviewing the evidence',
          },
          work: {
            memberId: 'work',
            agentSessionId: expect.any(String),
            phase: 'tool',
            currentTool: tool.name,
            stepCount: 2,
          },
        });
      const { cursor, liveAgents } = await progress();
      expect(new Set(Object.values(liveAgents ?? {}).map(({ agentSessionId }) => agentSessionId)).size).toBe(
        3,
      );
      const thinkAgent = liveAgents?.think;
      if (!thinkAgent?.agentSessionId || !thinkAgent.requestId)
        throw new Error('Missing thinking agent identity');
      thinkingStream!.enqueue(encoder.encode(summary(' and recording the result')));
      await expect
        .poll(() => progress(cursor))
        .toMatchObject({
          cursor,
          events: [],
          liveAgents: {
            think: { reasoningSummary: 'Reviewing the evidence and recording the result' },
          },
        });
      expect(efforts).toEqual(
        new Map([
          ['think', 'medium'],
          ['work', 'medium'],
        ]),
      );
      finishThinking!();
      releaseTool();
      await expect
        .poll(() => progress(), { timeout: 8000 })
        .toMatchObject({ status: 'completed', liveAgents: {} });
      expect((await store.stateReader.team?.(runId))?.members).toEqual(
        expect.arrayContaining(
          ['main', 'think', 'work'].map((id) => expect.objectContaining({ id, status: 'completed' })),
        ),
      );
      expect(efforts.get('main')).toBe('max');
      const finalProgress = await progress();
      expect(finalProgress.telemetry?.main).toMatchObject({
        contextWindow: capabilities.contextWindow,
        lastInputTokens: 20,
        lastOutputTokens: 10,
      });
      const usage = await queryUsage();
      expect(usage.sessionId).toBe(sessionId);
      expect(usage.contextWindow).toBe(capabilities.contextWindow);
      expect(usage.autoCompaction).toEqual({ enabled: true, thresholdTokens: 235_743 });
      expect(usage.latestCompaction).toBeUndefined();
      expect(usage.main.inputTokens).toBeGreaterThanOrEqual(20);
      expect(usage.main.outputTokens).toBeGreaterThanOrEqual(10);
      expect(usage.subagent.requests).toBeGreaterThanOrEqual(2);
      expect(usage.total.inputTokens).toBe(usage.main.inputTokens + usage.subagent.inputTokens);
      expect(usage.total.outputTokens).toBe(usage.main.outputTokens + usage.subagent.outputTokens);
      expect(usage.latest).toMatchObject({
        inputTokens: 20,
        outputTokens: 10,
        windowInputTokens: 261_936,
        estimatedInputTokens: expect.any(Number),
      });
      const { requestId, agentSessionId } = thinkAgent;
      const text = 'Reviewing the evidence and recording the result';
      expect((await progress()).events).toContainEqual(
        expect.objectContaining({ type: 'model.responded', requestId, text }),
      );
      const history = await send({
        type: 'session.history',
        sessionId,
        agentSessionId,
        limit: 40,
      });
      expect(history).toMatchObject({
        messages: [
          expect.objectContaining({ role: 'user' }),
          expect.objectContaining({ id: requestId, role: 'thinking', text }),
          expect.objectContaining({ role: 'assistant', text: 'Complete' }),
        ],
      });
      const { route } = await store.environmentReader.load(runId);
      const active = (await store.surfaceReader.read(route.agentSessionId)).items.filter(
        (item) => item.active,
      );
      const receipt = await send({
        type: 'surface.compact',
        runId,
        throughTurnId: active.at(-1)!.message.turnId,
        summary: 'Recorded the team responses.',
      });
      expect(receipt).toMatchObject({ replacedCount: active.length });
      expect((await queryUsage()).latestCompaction).toEqual({
        completedAt: expect.any(String),
        trigger: 'manual',
        replacedCount: active.length,
      });
      await send({
        type: 'run.submit',
        input: {
          workspaceId,
          sessionId,
          content: [{ type: 'text', text: 'Finish the review.' }],
          config: { compaction: { enabled: false } },
        },
      });
      expect((await queryUsage()).autoCompaction).toEqual({ enabled: false });
    } finally {
      releaseTool();
      finishThinking?.();
      try {
        await host?.close();
      } finally {
        await store.close();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }
  },
);
