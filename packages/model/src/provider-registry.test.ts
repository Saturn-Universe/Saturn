import { afterEach, expect, it, vi } from 'vitest';
import { modelConfiguration } from '@saturn-universe/core';
import type { ModelRef, ModelRequest, ModelStreamEvent, ProviderProfile } from '@saturn-universe/core';
import { createModelGateway, digest, GatewayError, ProviderRegistry } from './index.js';

const profile: ProviderProfile = {
  id: 'fixture',
  revision: '1',
  protocol: 'openai-responses',
  baseURL: 'https://provider.example/v1',
  apiKeyRef: 'fixture-key',
  headers: {},
  credentialScopeRef: 'fixture-scope',
  codecId: 'saturn-responses',
  codecVersion: 1,
  models: {
    fixed: {
      contextWindow: 4096,
      maxOutputTokens: 256,
      tools: true,
      parallelToolCalls: false,
      structuredOutput: false,
      streaming: false,
      images: false,
      files: false,
      responses: {
        store: 'supported',
        encryptedReasoning: 'not_emitted',
        encryptedContentInclude: 'not_needed',
        assistantPhase: 'not_emitted',
        reasoningModel: false,
        reasoningEfforts: [],
        reasoningSummary: false,
        reasoningContexts: [],
        instructionPlacement: 'instructions',
        parallelToolCallsParameter: false,
        truncation: 'explicit_disabled',
        metadataParameter: false,
      },
    },
  },
};

const model: ModelRef = { providerId: 'fixture', modelId: 'fixed', profileRef: 'fixture@1' };

it('hides soft-deactivated revisions from admission and keeps the original binding resolvable', () => {
  const registry = new ProviderRegistry();
  const stop = registry.register(profile);
  const next = { ...profile, revision: '2' };
  registry.register(next);
  const original = registry.resolve(model);
  expect(original.capabilities).toEqual(profile.models.fixed);
  expect(registry.isActive(model.profileRef)).toBe(true);
  expect(registry.listActive()).toEqual([profile, next]);
  expect(registry.listActive()[0]).not.toBe(profile);

  stop();
  stop();
  expect(registry.isActive(model.profileRef)).toBe(false);
  expect(registry.listActive()).toEqual([next]);
  expect(registry.resolve(model)).toEqual(original);

  const mismatch = expect.objectContaining({ error: expect.objectContaining({ code: 'profile_mismatch' }) });
  const replacement = { ...profile, baseURL: 'https://replacement.example/v1' };
  expect(() => registry.register(replacement)).toThrowError(mismatch);
  expect(registry.release(model.profileRef)).toBe(true);
  expect(registry.release(model.profileRef)).toBe(false);
  expect(() => registry.resolve(model)).toThrowError(GatewayError);
  expect(() => registry.resolve(model)).toThrowError(mismatch);
  registry.register(replacement);
  stop();
  expect(registry.isActive(model.profileRef)).toBe(true);
  expect(registry.resolve(model).profile).toEqual(replacement);
  registry.deactivate(model.profileRef);
  expect(registry.isActive(model.profileRef)).toBe(false);
  expect(registry.listActive()).toEqual([next]);
});

const frame = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
const created = frame({
  type: 'response.created',
  response: { id: 'resp_1', model: 'fixed', created_at: 1 },
});
const answer = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'Done', annotations: [] }],
};
const summary = (delta: string) =>
  frame({
    type: 'response.reasoning_summary_text.delta',
    item_id: 'rs_1',
    output_index: 0,
    summary_index: 0,
    delta,
  });

async function streamingFixture({
  codecVersion = 2,
  effort,
  waitForHeaders,
  fetchError,
  deadlineTimeoutMs,
}: {
  codecVersion?: 1 | 2;
  effort?: string;
  waitForHeaders?: boolean;
  fetchError?: Error;
  deadlineTimeoutMs?: number;
} = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const registry = new ProviderRegistry();
  const testModel = { ...model, profileRef: 'fixture@2' };
  const base = profile.models.fixed!;
  registry.register({
    ...profile,
    codecVersion,
    revision: '2',
    models: {
      fixed: {
        ...base,
        streaming: true,
        responses: { ...base.responses, reasoningModel: true, reasoningSummary: true },
      },
    },
  });
  const gateway = createModelGateway(registry, { resolve: async () => 'fixture-secret' });
  const { binding } = await gateway.describe(testModel);
  const reasoning = effort ? { effort } : undefined;
  const request: ModelRequest = {
    id: 'request' as ModelRequest['id'],
    callGroupId: 'group',
    attempt: 1,
    agentSessionId: 'as' as ModelRequest['agentSessionId'],
    runId: 'run' as ModelRequest['runId'],
    turnId: 'turn' as ModelRequest['turnId'],
    model: testModel,
    binding,
    messages: [],
    responses: {
      version: 1,
      binding,
      epochId: 'epoch',
      decision: { kind: 'new' },
      instructions: '',
      fullInput: [],
      fullInputDigest: digest([]),
      replaySources: [],
      transport: { kind: 'local_replay' },
      configurationDigest: digest(
        modelConfiguration({
          binding,
          instructions: '',
          placement: 'instructions',
          tools: [],
          output: { kind: 'text' },
          reasoning,
        }),
      ),
    },
    responsesOptions: { storage: 'local_stateless', ...(reasoning && { reasoning }) },
    tools: [],
    output: { kind: 'text' },
    maxOutputTokens: 128,
    budget: { estimatedInputTokens: 20, reservedTotalTokens: 148, accuracy: 'conservative_estimate' },
    context: { surfaceSeq: 0, selectedMessageIds: [], assemblyHash: 'assembly', providerVersions: {} },
  };
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let ended = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    if (fetchError) throw fetchError;
    if (waitForHeaders) return new Promise<Response>(() => {});
    return new Response(
      new ReadableStream({
        start(controller) {
          body = controller;
          init?.signal?.addEventListener(
            'abort',
            () => {
              if (!ended) {
                ended = true;
                controller.error(init.signal?.reason);
              }
            },
            { once: true },
          );
        },
        cancel() {
          ended = true;
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  vi.stubGlobal('fetch', fetch);
  const cancellation = new AbortController();
  const events: ModelStreamEvent[] = [];
  const completion = (async () => {
    for await (const event of gateway.stream(request, {
      signal: cancellation.signal,
      timeoutMs: 100,
      streamIdleTimeoutMs: 100,
      ...(effort ? {} : { requestTotalTimeoutMs: 350 }),
      ...(deadlineTimeoutMs === undefined ? {} : { deadlineTimeoutMs }),
    }))
      events.push(event);
    return events.at(-1);
  })();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
  expect(headers.get('user-agent')).toMatch(/^saturn\//);
  expect(headers.has('x-opencode-session')).toBe(false);
  return {
    events,
    completion,
    cancellation,
    execute: () => gateway.execute(request, { signal: cancellation.signal, timeoutMs: 100 }),
    send(text: string) {
      body.enqueue(new TextEncoder().encode(text));
    },
    finish() {
      ended = true;
      body.close();
    },
    fail(error: Error) {
      ended = true;
      body.error(error);
    },
    ended: () => ended,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([1, 2] as const)(
  'streams activity, both reasoning delta types, and text with tolerant Responses codec v%s',
  async (codecVersion) => {
    const f = await streamingFixture({ codecVersion });
    const reasoning = {
      type: 'reasoning',
      id: 'rs_1',
      summary: [],
      encrypted_content: 'opaque-fixture-state',
    };
    f.send(created + frame({ type: 'response.output_item.added', output_index: 0, item: reasoning }));
    await vi.advanceTimersByTimeAsync(65);
    f.send(': upstream heartbeat\n\n');
    await vi.advanceTimersByTimeAsync(65);
    f.send(
      frame({
        type: 'response.reasoning_text.delta',
        output_index: 0,
        item_id: 'rs_1',
        delta: 'Checking ',
      }),
    );
    await vi.advanceTimersByTimeAsync(65);
    f.send(summary('the evidence'));
    await vi.advanceTimersByTimeAsync(65);
    expect(f.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'activity', stage: 'heartbeat' }),
        expect.objectContaining({ type: 'activity', stage: 'response.output_item.added' }),
        {
          type: 'activity',
          requestId: 'request',
          stage: 'response.reasoning_text.delta',
          bytes: expect.any(Number),
        },
      ]),
    );
    expect(f.events.filter((event) => event.type === 'reasoning_summary_delta')).toEqual([
      { type: 'reasoning_summary_delta', requestId: 'request', text: 'Checking ' },
      { type: 'reasoning_summary_delta', requestId: 'request', text: 'the evidence' },
    ]);
    const completedReasoning = {
      ...reasoning,
      summary: [{ type: 'summary_text', text: 'Checking the evidence' }],
    };
    f.send(
      [
        { type: 'response.output_item.done', output_index: 0, item: completedReasoning },
        { type: 'response.output_item.added', output_index: 1, item: { ...answer, content: [] } },
        {
          type: 'response.output_text.delta',
          output_index: 1,
          item_id: 'msg_1',
          content_index: 0,
          delta: 'Done',
        },
        { type: 'response.output_item.done', output_index: 1, item: answer },
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            created_at: 1,
            status: 'completed',
            output: [completedReasoning, answer],
            usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
          },
        },
      ]
        .map(frame)
        .join(''),
    );
    f.finish();
    expect(await f.completion).toMatchObject({
      type: 'finished',
      response: {
        content: [{ type: 'text', text: 'Done' }],
        finishReason: 'stop',
        continuation: { outputItems: [{ value: completedReasoning }, { value: answer }] },
      },
    });
    expect(f.events.filter((event) => event.type === 'text_delta')).toEqual([
      { type: 'text_delta', requestId: 'request', index: 1, text: 'Done' },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('aborts a silent stream at the idle limit and clears the total timer', async () => {
  const f = await streamingFixture();
  f.send(created);
  await vi.advanceTimersByTimeAsync(99);
  expect(f.ended()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await expect(f.completion).resolves.toMatchObject({
    type: 'failed',
    error: {
      code: 'timeout',
      retryable: true,
      message: 'Model stream idle timeout',
      details: { phase: 'stream_idle', timeoutKind: 'idle' },
    },
  });
  expect(f.ended()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([true, false])('classifies an idle timeout while headers are pending: %s', async (waitForHeaders) => {
  const f = await streamingFixture({ waitForHeaders });
  if (!waitForHeaders) {
    await vi.advanceTimersByTimeAsync(75);
    f.send(': heartbeat before first valid frame\n\n');
  }
  await vi.advanceTimersByTimeAsync(waitForHeaders ? 100 : 25);
  expect(await f.completion).toMatchObject({
    type: 'failed',
    error: {
      code: 'timeout',
      details: {
        phase: waitForHeaders ? 'awaiting_headers' : 'awaiting_first_frame',
        timeoutKind: 'idle',
        elapsedMs: expect.any(Number),
      },
    },
  });
});

it('preserves the original nested fetch cause and exposes only filtered transport details', async () => {
  const reset = Object.assign(new Error('read ECONNRESET at https://private/fixture-secret'), {
    code: 'ECONNRESET',
  });
  const socket = Object.assign(new Error('other side closed Bearer fixture-secret', { cause: reset }), {
    code: 'UND_ERR_SOCKET',
  });
  const cause = new TypeError('fetch failed', { cause: socket });
  const f = await streamingFixture({ fetchError: cause });
  const details = {
    phase: 'awaiting_headers',
    elapsedMs: expect.any(Number),
    underlyingCode: 'ECONNRESET',
    causes: [
      { message: 'fetch failed' },
      { code: 'UND_ERR_SOCKET', message: 'other side closed' },
      { code: 'ECONNRESET', message: 'read ECONNRESET' },
    ],
  };
  const failed = await f.completion;
  expect(failed).toMatchObject({ type: 'failed', error: { code: 'transport', details } });
  expect(JSON.stringify(failed)).not.toMatch(/fixture-secret|https:\/\/private/);
  await expect(f.execute()).rejects.toMatchObject({ cause, error: { code: 'transport', details } });
});

it('retains a body transport failure after the first frame', async () => {
  const f = await streamingFixture();
  f.send(created);
  await vi.advanceTimersByTimeAsync(0);
  f.fail(
    new TypeError('terminated', {
      cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    }),
  );
  expect(await f.completion).toMatchObject({
    type: 'failed',
    error: {
      code: 'transport',
      details: {
        phase: 'stream_idle',
        underlyingCode: 'ECONNRESET',
      },
    },
  });
});

it('reports a provider failure with usage before the SDK can discard it', async () => {
  const f = await streamingFixture();
  f.send(
    frame({
      type: 'response.failed',
      response: { error: { code: 'server_error' }, usage: { input_tokens: 19, output_tokens: 3 } },
    }),
  );
  expect(await f.completion).toMatchObject({
    type: 'failed',
    error: {
      code: 'provider_internal',
      usage: {
        accuracy: 'reported',
        inputTokens: 19,
        outputTokens: 3,
      },
    },
  });
});

it('enforces the Run or Turn deadline independently of an active stream', async () => {
  const f = await streamingFixture({ deadlineTimeoutMs: 150 });
  f.send(created);
  await vi.advanceTimersByTimeAsync(75);
  f.send(': heartbeat\n\n');
  await vi.advanceTimersByTimeAsync(75);
  expect(await f.completion).toMatchObject({
    type: 'failed',
    error: { code: 'timeout', retryable: false, details: { phase: 'stream_idle', timeoutKind: 'deadline' } },
  });
  expect(vi.getTimerCount()).toBe(0);
});

it('aborts an active stream at the total limit and clears the idle timer', async () => {
  const f = await streamingFixture();
  f.send(created);
  for (let i = 0; i < 5; i++) {
    f.send('event: ping\ndata: {}\n\n');
    await vi.advanceTimersByTimeAsync(65);
    expect(f.ended()).toBe(false);
  }
  await vi.advanceTimersByTimeAsync(25);
  await expect(f.completion).resolves.toMatchObject({
    type: 'failed',
    error: { code: 'timeout', message: 'Model request total timeout' },
  });
  expect(f.ended()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('uses a longer implicit total for max reasoning and clears both timers on caller cancellation', async () => {
  const f = await streamingFixture({ effort: 'max' });
  f.send(created);
  f.send(': heartbeat\n\n');
  await vi.advanceTimersByTimeAsync(80);
  f.send(': heartbeat\n\n');
  await vi.advanceTimersByTimeAsync(80);
  expect(f.ended()).toBe(false);
  f.cancellation.abort();
  await expect(f.completion).resolves.toMatchObject({ type: 'failed', error: { code: 'cancelled' } });
  expect(vi.getTimerCount()).toBe(0);
});
