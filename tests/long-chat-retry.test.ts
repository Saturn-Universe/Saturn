import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { createModelGateway, ProviderRegistry } from '@saturn-universe/model';
import { capabilities, config } from './fixtures/event-fixtures.js';
import { modelFixture } from './fixtures/responses-fixtures.js';
import { runtimeHarness } from './fixtures/runtime-fixtures.js';

async function runChat(
  inputTokens: number,
  partial: boolean,
  connection = 'keep-alive',
  disconnects = 1,
  rejectJson = false,
) {
  const frame = (delta: object, finish_reason: string | null = null) =>
    'data: ' +
    JSON.stringify({ id: 'chat-test', model: 'fixed', choices: [{ index: 0, delta, finish_reason }] }) +
    '\n\n';
  const provider = await modelFixture((body, index) => {
    if (body.stream && index < disconnects)
      return {
        sse: true,
        headers: { connection },
        disconnect: true,
        chunks: (async function* () {
          yield frame(partial ? { role: 'assistant', content: 'unfinished' } : { role: 'assistant' });
          // Ensure the client has read the headers before the TCP reset.
          await delay(40);
        })(),
      };
    if (body.stream)
      return {
        sse: true,
        chunks: [frame({ role: 'assistant', content: 'done' }), frame({}, 'stop'), 'data: [DONE]\n\n'],
      };
    if (rejectJson) return { status: 503, text: '{"error":{"message":"temporarily unavailable"}}' };
    return {
      response: {
        id: 'chat-test',
        model: 'fixed',
        choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: inputTokens, completion_tokens: 1, total_tokens: inputTokens + 1 },
      },
    };
  });
  try {
    const registry = new ProviderRegistry();
    registry.register({
      ...provider.profile,
      protocol: 'openai-chat',
      codecVersion: 2,
      models: {
        fixed: {
          ...capabilities,
          contextWindow: 1_000_000,
          streaming: true,
          responses: {
            ...capabilities.responses,
            store: 'unsupported',
            encryptedReasoning: 'not_emitted',
            encryptedContentInclude: 'not_needed',
            assistantPhase: 'not_emitted',
            truncation: 'unsupported',
            parallelToolCallsParameter: false,
            reasoningModel: false,
            reasoningEfforts: [],
          },
        },
      },
    });
    const f = await runtimeHarness({
      providerGateway: createModelGateway(registry, { resolve: async () => 'fixture-key' }),
      tokenCounter: {
        async estimate() {
          return { inputTokens, accuracy: 'conservative_estimate' };
        },
      },
      config: { ...config, streamText: true, limits: { ...config.limits, maxTotalTokens: 5_000_000 } },
    });
    try {
      const start = performance.now();
      await f.runtime.loop.drive(f.task.runId, new AbortController().signal);
      const ms = performance.now() - start;
      const attempts = await f.store.stateReader.modelAttempts(f.task.turnId);
      const modes = provider.requests.map((r) => (r.body.stream === true ? 'stream' : 'json'));
      return { ms, attempts, modes, status: (await f.store.stateReader.run(f.task.runId)).status };
    } finally {
      await f.close();
    }
  } finally {
    await provider.close();
  }
}

it.each([
  [500_000, false, 'json', 'keep-alive'],
  [500_000, false, 'json', 'close'],
  [500_000, true, 'stream', 'keep-alive'],
  [4096, false, 'stream', 'keep-alive'],
] as const)(
  'retries %i estimated tokens with partial output %s via %s (%s)',
  async (tokens, partial, mode, connection) => {
    const { attempts, modes, status } = await runChat(tokens, partial, connection);
    expect(modes).toEqual(['stream', mode]);
    expect(status).toBe('completed');
    expect(attempts.map((a) => a.status)).toEqual(['failed', 'responded']);
    expect(attempts[0]).toMatchObject({ error: { code: 'transport', retryable: true } });
    expect(attempts[1]!.request).toMatchObject({
      retryOf: attempts[0]!.request.id,
      callGroupId: attempts[0]!.request.callGroupId,
      responses: attempts[0]!.request.responses,
    });
  },
);

it('spends only the existing retry slot on JSON and returns to streaming after a 503', async () => {
  const { attempts, modes, status } = await runChat(500_000, false, 'keep-alive', 1, true);
  expect(modes).toEqual(['stream', 'json', 'stream']);
  expect(attempts.map((a) => a.status)).toEqual(['failed', 'failed', 'responded']);
  expect(status).toBe('completed');
});

it.skipIf(process.env.SATURN_TRANSPORT_BENCH !== '1')(
  'measures two consecutive SSE socket drops with a healthy JSON path',
  async () => {
    const rows = [];
    for (let i = 0; i < 10; i++) {
      const { ms, modes, status } = await runChat(500_000, false, 'keep-alive', 2);
      expect(status).toBe('completed');
      rows.push({ ms: Math.round(ms), modes });
    }
    console.log(JSON.stringify({ bench: 'chat', rows }));
  },
  30_000,
);
