import { afterEach, expect, it, vi } from 'vitest';
import { providerFailure } from './provider-errors.js';
import { PoolRouter } from './pool.js';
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
  pool,
  codecVersion = 2,
  effort,
  waitForHeaders,
  fetchError,
  deadlineTimeoutMs,
}: {
  pool?: ProviderProfile['pool'];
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
    ...(pool ? { pool } : {}),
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
  const gateway = createModelGateway(registry, {
    resolve: async (ref) => (ref === 'secondary' ? 'backup-private-key' : 'fixture-secret'),
  });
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
    gateway,
    request,
    fetch,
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
    const f = await streamingFixture({ codecVersion, ...(codecVersion === 2 ? { pool } : {}) });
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
        ...(codecVersion === 2 ? { poolMember: 1 } : {}),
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

const pool: NonNullable<ProviderProfile['pool']> = {
  strategy: 'priority',
  stickyPerSession: true,
  members: [
    {
      providerId: 'fixture',
      modelId: 'fixed',
      baseURL: profile.baseURL,
      apiKeyRef: profile.apiKeyRef,
      weight: 1,
    },
    {
      providerId: 'backup',
      modelId: 'remote',
      baseURL: 'https://backup.example/v1',
      apiKeyRef: 'secondary',
      weight: 1,
    },
  ],
};
it('never switches after a partial stream and never leaks turn state across members', async () => {
  const f = await streamingFixture({ pool, effort: 'high' });
  f.send(created + summary('visible'));
  await vi.advanceTimersByTimeAsync(110);
  expect(await f.completion).toMatchObject({
    type: 'failed',
    error: { pool: { member: 1, alternateAvailable: false, partialOutput: true } },
  });
  expect(f.fetch).toHaveBeenCalledTimes(1);
  const headers = new Headers(f.fetch.mock.calls[0]![1]!.headers);
  expect(headers.has('session_id')).toBe(false);
});
it('sends exactly once per attempt, redacts inactive keys and stops when all routes cool down', async () => {
  const f = await streamingFixture({ pool });
  f.cancellation.abort();
  await f.completion;
  const options = { signal: new AbortController().signal, timeoutMs: 500 };
  f.fetch.mockResolvedValueOnce(
    Response.json(
      { error: { message: 'throttled backup-private-key' } },
      { status: 429, headers: { 'retry-after': '12' } },
    ),
  );
  const failure = await f.gateway.execute(f.request, options).catch((e) => e);
  expect(failure.error).toMatchObject({
    code: 'rate_limit',
    retryAfterMs: 12000,
    pool: { member: 1, alternateAvailable: true },
  });
  expect(JSON.stringify(failure)).not.toContain('backup-private-key');
  expect(f.fetch).toHaveBeenCalledTimes(2);
  f.fetch.mockResolvedValueOnce(Response.json({ error: { message: 'invalid' } }, { status: 401 }));
  await expect(f.gateway.execute(f.request, { ...options, failedPoolMember: 1 })).rejects.toMatchObject({
    error: {
      code: 'auth',
      retryable: false,
      pool: { member: 2, alternateAvailable: false, retryAtMs: expect.any(Number) },
    },
  });
  const [url, init] = f.fetch.mock.calls[2]!;
  expect(String(url)).toBe('https://backup.example/v1/responses');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer backup-private-key');
  expect(JSON.parse(String(init?.body)).model).toBe('remote');
  await expect(f.gateway.execute(f.request, options)).rejects.toMatchObject({
    error: { code: 'rate_limit' },
  });
  expect(f.fetch).toHaveBeenCalledTimes(3);
  expect(f.gateway.poolStatus(f.request.model)).toMatchObject({
    active: 0,
    total: 2,
    failovers: 1,
    members: [
      { inFlight: 0, requests: 2 },
      { inFlight: 0, requests: 1 },
    ],
  });
});

it.each([
  ['round-robin', [1, 2, 1, 2, 1, 2]],
  ['weighted', [1, 2, 1, 1, 2, 1]],
  ['priority', [1, 1, 1, 1, 1, 1]],
  ['least-in-flight', [1, 2, 1, 2, 1, 2]],
] as const)('balances concurrent requests with %s', async (strategy, expected) => {
  const fixture = await streamingFixture();
  fixture.cancellation.abort();
  await fixture.completion;
  const router = new PoolRouter({
    ...pool,
    strategy,
    stickyPerSession: false,
    members: [{ ...pool.members[0]!, weight: 2 }, pool.members[1]!],
  });
  const leases = expected.map(() =>
    router.acquire(fixture.request, { timeoutMs: 100, signal: new AbortController().signal }, () => true),
  );
  expect(leases.map((l) => l.member)).toEqual(expected);
  for (const lease of leases) lease.finish({ inputTokens: 2, outputTokens: 1, accuracy: 'reported' });
  expect(router.status(() => true).members.reduce((n, s) => n + s.tokens, 0)).toBe(18);
});
it('preserves signed replay, drops throttled affinity, and excludes missing credentials', async () => {
  const fixture = await streamingFixture();
  fixture.cancellation.abort();
  await fixture.completion;
  const router = new PoolRouter({ ...pool, strategy: 'round-robin' });
  const options = { timeoutMs: 100, signal: new AbortController().signal };
  const available = () => true;
  const { request } = fixture;
  router.acquire(request, options, available).finish();
  const sticky = router.acquire(request, options, available);
  expect(sticky.member).toBe(1);
  const date = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    sticky.fail(new GatewayError('auth'), false);
    expect(router.status(available).members[0]?.cooldownUntil).toBe(301000);
    const signed = {
      ...request,
      responses: { ...request.responses, fullInput: [{ type: 'reasoning', encrypted_content: 'sealed' }] },
    };
    expect(() => router.acquire(signed, options, available)).toThrow(/continuation_unavailable/);
    const text = {
      ...request,
      responses: {
        ...request.responses,
        fullInput: [
          {
            type: 'message',
            content: [{ type: 'output_text', provider_options: { google: { thoughtSignature: 'signed' } } }],
          },
        ],
      },
    };
    expect(() => router.acquire(text, options, available)).toThrow(/continuation_unavailable/);
    expect(() => router.acquire(signed, { ...options, previousPoolMember: 1 }, available)).toThrow(
      /rate_limit/,
    );
    const next = router.acquire(request, options, available);
    expect(next.member).toBe(2);
    next.finish();
    date.mockReturnValue(301001);
    expect(router.status(available).active).toBe(2);
    expect(router.status((ref) => ref === 'secondary').active).toBe(1);
    expect(router.acquire(request, options, (ref) => ref === 'secondary').member).toBe(2);
  } finally {
    date.mockRestore();
  }
});

it('quarantines depleted accounts without changing the legacy error classification', async () => {
  const fixture = await streamingFixture();
  fixture.cancellation.abort();
  await fixture.completion;
  const router = new PoolRouter(pool);
  const lease = router.acquire(
    fixture.request,
    { signal: new AbortController().signal, timeoutMs: 500 },
    () => true,
  );
  const failure = providerFailure({ error: { type: 'insufficient_balance' } }, { status: 402 });
  expect(failure.error.code).toBe('invalid_request');
  const start = Date.now();
  const error = lease.fail(failure.withObservation(undefined, undefined), false);
  expect(error.error).toMatchObject({ code: 'rate_limit', pool: { alternateAvailable: true } });
  expect(router.status(() => true).members[0]?.cooldownUntil).toBeGreaterThanOrEqual(start + 300000);
});

it('waits for the earliest healthy route after parallel throttle and server failures', async () => {
  const f = await streamingFixture({
    pool: { ...pool, strategy: 'least-in-flight', stickyPerSession: false },
  });
  const options = { signal: new AbortController().signal, timeoutMs: 500 };
  const date = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    f.fetch.mockResolvedValueOnce(Response.json({ error: { message: 'busy' } }, { status: 503 }));
    await expect(f.gateway.execute(f.request, options)).rejects.toMatchObject({
      error: { code: 'provider_internal', pool: { member: 2, alternateAvailable: true } },
    });
    f.send(created + frame({ type: 'error', code: 'rate_limit_exceeded', message: 'busy' }));
    f.finish();
    expect(await f.completion).toMatchObject({
      type: 'failed',
      error: { code: 'rate_limit', pool: { member: 1, retryAtMs: 3000, alternateAvailable: false } },
    });
    await expect(f.gateway.execute(f.request, options)).rejects.toMatchObject({
      error: { retryAfterMs: 2000 },
    });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    date.mockReturnValue(3000);
    f.fetch.mockResolvedValueOnce(
      Response.json({ error: { message: 'busy' } }, { status: 429, headers: { 'retry-after': '1' } }),
    );
    await expect(f.gateway.execute(f.request, options)).rejects.toMatchObject({
      error: { pool: { member: 2, retryAtMs: 4000 } },
    });
    expect(f.fetch).toHaveBeenCalledTimes(3);
  } finally {
    date.mockRestore();
  }
});
it('does not retry after a streamed function call has begun', async () => {
  const f = await streamingFixture({ pool });
  f.send(
    created +
      frame({
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '' },
      }),
  );
  await vi.advanceTimersByTimeAsync(110);
  expect(await f.completion).toMatchObject({
    type: 'failed',
    error: { retryable: false, pool: { member: 1, alternateAvailable: false, partialOutput: true } },
  });
  expect(f.fetch).toHaveBeenCalledTimes(1);
});
