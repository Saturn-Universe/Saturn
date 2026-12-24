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
  failure?: {
    error: Record<string, unknown>;
    usage?: object;
    chunks?: object[];
    retry?: string;
    status?: number;
    prompt?: string;
  },
) {
  const frame = (delta: object, finish_reason: string | null = null) =>
    'data: ' +
    JSON.stringify({ id: 'chat-test', model: 'fixed', choices: [{ index: 0, delta, finish_reason }] }) +
    '\n\n';
  const provider = await modelFixture((body, index) => {
    if (body.stream && index < disconnects && failure) {
      const { error, usage, chunks, retry } = failure;
      if (failure.status) return { status: failure.status, text: JSON.stringify({ error }) };
      return {
        sse: true,
        ...(retry ? { headers: { 'retry-after': retry } } : {}),
        chunks: [
          ': keepalive\n\n',
          frame(partial ? { content: 'unfinished' } : { role: 'assistant' }),
          ...(chunks ?? []).map((chunk) => frame(chunk)),
          'data: ' + JSON.stringify({ error, usage }) + '\n\n',
          'data: [DONE]\n\n',
        ],
      };
    }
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
      ...(failure?.prompt ? { prompt: failure.prompt } : {}),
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
      const bytes = provider.requests.map((r) => Buffer.byteLength(JSON.stringify(r.body)));
      return { ms, attempts, modes, bytes, status: (await f.store.stateReader.run(f.task.runId)).status };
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

it.each([502, 503, 504])('distinguishes HTTP %i from an error frame', async (code) => {
  const { attempts, modes, status } = await runChat(500_000, false, 'keep-alive', 1, false, {
    status: code,
    error: { message: 'gateway unavailable' },
  });
  expect(status).toBe('completed');
  expect(modes).toEqual(['stream', code === 503 ? 'stream' : 'json']);
  expect(attempts[0]).toMatchObject({ error: { code: 'provider_internal', providerCode: 'http_' + code } });
});

const upstream = { message: 'upstream timeout fixture-key', type: 'server_error', code: 'internal_error' };

it.skipIf(process.env.SATURN_TRANSPORT_BENCH !== '1')(
  'measures pre-output provider errors on identical large requests',
  async () => {
    // The harness advances retry backoff on a virtual clock. Measure real local
    // serialization, loopback traffic and journal work separately from backoff.
    const prompt = 'event=42 file=queue.cjs status=ok item=13\n'.repeat(36_000);
    const rows = [];
    for (let i = 0; i < 6; i++) {
      for (const [failures, reject] of [
        [0, false],
        [1, false],
        [2, false],
        [1, true],
      ] as const) {
        const { ms, modes, bytes, status } = await runChat(500_000, false, 'keep-alive', failures, reject, {
          error: upstream,
          prompt,
        });
        expect(status).toBe('completed');
        expect(bytes.every((n) => n > 1_400_000)).toBe(true);
        if (i > 0) rows.push({ failures, reject, ms: Math.round(ms), modes, bytes });
      }
    }
    console.log(JSON.stringify({ bench: 'chat-stream-error', rows }));
  },
  120_000,
);

it.each([
  { name: 'remote timeout', partial: false, response: { error: upstream }, mode: 'json' },
  {
    name: 'server error',
    partial: false,
    response: { error: { type: 'server_error', message: 'failed' } },
    mode: 'json',
  },
  { name: 'partial text', partial: true, response: { error: upstream }, mode: 'stream' },
  {
    name: 'reasoning',
    partial: false,
    response: { error: upstream, chunks: [{ reasoning_content: 'working' }] },
    mode: 'stream',
  },
  {
    name: 'tool arguments',
    partial: false,
    response: {
      error: upstream,
      chunks: [
        {
          tool_calls: [
            { index: 0, id: 'x', type: 'function', function: { name: 'weather', arguments: '{' } },
          ],
        },
      ],
    },
    mode: 'stream',
  },
  {
    name: 'usage',
    partial: false,
    response: { error: upstream, usage: { prompt_tokens: 500_000, completion_tokens: 1 } },
    mode: 'stream',
  },
  {
    name: 'throttled',
    partial: false,
    response: { error: { type: 'rate_limit_error', message: 'rate limited' }, retry: '0.05' },
    mode: 'stream',
  },
])('handles a provider error in HTTP 200 SSE with $name', async ({ name, partial, response, mode }) => {
  const { attempts, modes, status } = await runChat(500_000, partial, 'keep-alive', 1, false, response);
  expect(modes).toEqual(['stream', mode]);
  expect(status).toBe('completed');
  expect(attempts[0]).toMatchObject({
    status: 'failed',
    error: {
      code: name === 'throttled' ? 'rate_limit' : 'provider_internal',
      providerCode: name === 'server error' || name === 'throttled' ? 'sse_error' : 'sse_timeout',
      ...(name === 'throttled' ? { retryAfterMs: 50 } : {}),
      details: { phase: 'stream_idle' },
    },
  });
  expect(JSON.stringify(attempts[0])).not.toContain('fixture-key');
  expect(attempts[1]!.request).toMatchObject({
    retryOf: attempts[0]!.request.id,
    callGroupId: attempts[0]!.request.callGroupId,
    responses: attempts[0]!.request.responses,
  });
});

it('keeps short requests streaming and limits a long provider fallback to one attempt', async () => {
  expect((await runChat(1024, false, 'keep-alive', 1, false, { error: upstream })).modes).toEqual([
    'stream',
    'stream',
  ]);
  expect((await runChat(500_000, false, 'keep-alive', 1, true, { error: upstream })).modes).toEqual([
    'stream',
    'json',
    'stream',
  ]);
});
