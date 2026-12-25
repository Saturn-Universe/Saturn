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
  admission,
  pool,
  codecVersion = 2,
  effort,
  waitForHeaders,
  longAttempt,
  fetchError,
  deadlineTimeoutMs,
}: {
  admission?: Parameters<typeof createModelGateway>[4];
  pool?: ProviderProfile['pool'];
  codecVersion?: 1 | 2;
  effort?: string;
  waitForHeaders?: boolean;
  longAttempt?: number;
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
  const gateway = createModelGateway(
    registry,
    {
      resolve: async (ref) => (ref === 'secondary' ? 'backup-private-key' : 'fixture-secret'),
    },
    undefined,
    undefined,
    admission,
  );
  const { binding } = await gateway.describe(testModel);
  const reasoning = effort ? { effort } : undefined;
  const request: ModelRequest = {
    id: 'request' as ModelRequest['id'],
    callGroupId: 'group',
    attempt: longAttempt ?? 1,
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
    budget: {
      estimatedInputTokens: longAttempt ? 500_000 : 20,
      reservedTotalTokens: longAttempt ? 500_128 : 148,
      accuracy: 'conservative_estimate',
    },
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
      ...(longAttempt && {
        purpose: 'main' as const,
        timeoutMs: 300_000,
        streamIdleTimeoutMs: 300_000,
        requestTotalTimeoutMs: 600_000,
      }),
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

it.each([true, false])(
  'bounds long first attempts even with keepalives (pending headers %s)',
  async (waitForHeaders) => {
    const f = await streamingFixture({ longAttempt: 1, waitForHeaders });
    if (!waitForHeaders) f.send(created);
    await vi.advanceTimersByTimeAsync(100_000);
    if (!waitForHeaders) f.send(': heartbeat\n\n' + summary(''));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(f.fetch.mock.calls[0]![1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await f.completion).toMatchObject({
      type: 'failed',
      error: {
        code: 'timeout',
        retryable: true,
        details: { timeoutKind: 'first_output', phase: waitForHeaders ? 'awaiting_headers' : 'stream_idle' },
      },
    });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(['retry', 'reasoning', 'high', 'tool'])('preserves the long stream budget for %s', async (kind) => {
  const f = await streamingFixture({
    longAttempt: kind === 'retry' ? 2 : 1,
    ...(kind === 'high' ? { effort: 'high' } : {}),
  });
  f.send(created);
  await vi.advanceTimersByTimeAsync(107_000);
  if (kind === 'reasoning') f.send(summary('visible'));
  if (kind === 'tool')
    f.send(
      frame({
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'function_call', id: 'item', call_id: 'call', name: 'read', arguments: '' },
      }),
    );
  await vi.advanceTimersByTimeAsync(14_000);
  expect(f.ended()).toBe(false);
  f.cancellation.abort();
  await f.completion;
  expect(vi.getTimerCount()).toBe(0);
});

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

it.each([
  ['ETIMEDOUT', 'connect', 'connect'],
  ['ECONNRESET', 'connect', 'connect'],
  ['ETIMEDOUT', 'read', 'awaiting_headers'],
  ['UND_ERR_CONNECT_TIMEOUT', undefined, 'connect'],
  ['UND_ERR_HEADERS_TIMEOUT', undefined, 'awaiting_headers'],
  ['EAI_AGAIN', 'getaddrinfo', 'dns'],
])('classifies %s from %s without leaking a destination', async (code, syscall, phase) => {
  const cause = Object.assign(new Error('socket at https://private/fixture-secret'), { code, syscall });
  const f = await streamingFixture({ fetchError: new TypeError('fetch failed', { cause }) });
  const failed = await f.completion;
  expect(failed).toMatchObject({
    type: 'failed',
    error: { code: 'transport', details: { phase, underlyingCode: code } },
  });
  expect(JSON.stringify(failed)).not.toMatch(/private|fixture-secret/);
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

it.each(['healthy', 'one-429', 'all-429', 'dns'])(
  'replays 31 workers and foreground traffic: %s',
  async (scenario) => {
    const f = await streamingFixture({ pool: { ...pool, strategy: 'round-robin', stickyPerSession: false } });
    f.cancellation.abort();
    await f.completion;
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const start = Date.now();
    let inFlight = 0,
      peak = 0,
      violations = 0,
      mainWait = -1;
    const wait: number[] = [];
    const active = [0, 0],
      peaks = [0, 0],
      recovery = [0, 0];
    f.fetch.mockImplementation(async (url) => {
      const key = String(url).includes('backup.example') ? 1 : 0;
      const now = Date.now() - start;
      const limited = scenario === 'all-429' || (scenario === 'one-429' && key === 0);
      if (limited && now > 0 && now < 40010) violations++;
      if (limited && now === 40010) recovery[key]!++;
      wait.push(now);
      peak = Math.max(peak, ++inFlight);
      peaks[key] = Math.max(peaks[key]!, ++active[key]!);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      active[key]!--;
      if (scenario === 'dns' && key === 0 && now < 10000)
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      if (limited && now < 40010)
        return Response.json(
          { error: { message: 'busy' } },
          { status: 429, headers: { 'retry-after': '40' } },
        );
      return Response.json({
        id: 'resp_1',
        model: 'fixed',
        created_at: 1,
        status: 'completed',
        output: [answer],
        usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
      });
    });
    const run = (i: number) =>
      f.gateway
        .execute(
          { ...f.request, agentSessionId: String(i) as ModelRequest['agentSessionId'] },
          {
            purpose: i === 31 ? 'main' : 'worker',
            signal: new AbortController().signal,
            timeoutMs: 50,
            requestTotalTimeoutMs: 60000,
            onDispatch: () => {
              if (i === 31) mainWait = Date.now() - start;
            },
          },
        )
        .then(
          () => 1,
          () => 0,
        );
    const result = Promise.all(Array.from({ length: 32 }, (_, i) => run(i)));
    await vi.advanceTimersByTimeAsync(60100);
    const success = (await result).filter(Boolean).length;
    const leaks = f.gateway.poolStatus(f.request.model)!.members.reduce((n, m) => n + m.inFlight, 0);
    const metrics = {
      scenario,
      peak,
      peaks,
      success,
      p95: wait[Math.ceil(wait.length * 0.95) - 1],
      mainWait,
      violations,
      recovery,
      leaks,
      elapsed: wait.at(-1)! + 10,
    };
    if (process.env.SATURN_MODEL_BENCH) console.log(JSON.stringify(metrics));
    expect(leaks).toBe(0);
    // Run this same fixture on the built pre-admission revision to verify the baseline.
    if (process.env.SATURN_MODEL_BENCH === 'baseline') {
      expect(peak).toBe(32);
      expect(peaks).toEqual([16, 16]);
      expect(success).toBe(scenario === 'healthy' ? 32 : scenario === 'all-429' ? 0 : 16);
      expect(wait.every((ms) => ms === 0)).toBe(true);
      return;
    }
    expect(violations).toBe(0);
    expect(peak).toBeLessThanOrEqual(4);
    expect(Math.max(...peaks)).toBeLessThanOrEqual(2);
    expect(mainWait).toBe(0);
    expect(success).toBe(scenario === 'healthy' ? 32 : scenario === 'all-429' ? 28 : 30);
    if (scenario === 'all-429') expect(recovery).toEqual([1, 1]);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('shares non-pool capacity with streams and removes cancelled, expired and speculative work', async () => {
  const f = await streamingFixture({ waitForHeaders: true, admission: { memberLimit: 2 } });
  const active = new AbortController();
  const opts = { signal: active.signal, timeoutMs: 100, requestTotalTimeoutMs: 400 };
  const held = f.gateway.generate(f.request, opts).catch((e) => e.error);
  const queued = vi.fn(),
    dispatched = vi.fn();
  const waiting = { ...opts, onQueued: queued, onDispatch: dispatched, streamIdleTimeoutMs: 5 };
  const abort = new AbortController();
  const cancelled = f.gateway.execute(f.request, { ...waiting, signal: abort.signal }).catch((e) => e.error);
  const expired = f.gateway.execute(f.request, { ...waiting, deadlineTimeoutMs: 15 }).catch((e) => e.error);
  await expect(f.gateway.execute(f.request, { ...waiting, purpose: 'prewarm' })).rejects.toMatchObject({
    error: { code: 'cancelled', outcomeUnknown: false },
  });
  await vi.advanceTimersByTimeAsync(10);
  abort.abort();
  expect(await cancelled).toMatchObject({ code: 'cancelled', details: { phase: 'queued' } });
  await vi.advanceTimersByTimeAsync(5);
  expect(await expired).toMatchObject({
    code: 'timeout',
    outcomeUnknown: false,
    details: { phase: 'queued', timeoutKind: 'deadline' },
  });
  expect(queued).toHaveBeenCalledTimes(2);
  expect(dispatched).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledTimes(2);
  active.abort();
  f.cancellation.abort();
  await Promise.all([held, f.completion]);
  expect(vi.getTimerCount()).toBe(0);
});

it('shares credential quota across profiles and probes DNS once per origin across distinct credentials', async () => {
  const f = await streamingFixture();
  f.cancellation.abort();
  await f.completion;
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const reg = new ProviderRegistry();
  const calls = vi.fn<typeof fetch>(async () => {
    throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
  });
  const run = (revision: string, apiKeyRef: string, baseURL = profile.baseURL) => {
    const model = { ...f.request.model, profileRef: 'fixture@' + revision };
    reg.register({
      ...profile,
      revision,
      apiKeyRef,
      baseURL,
      codecVersion: 2,
      models: {
        fixed: {
          ...profile.models.fixed!,
          streaming: true,
          responses: { ...profile.models.fixed!.responses, reasoningModel: true, reasoningSummary: true },
        },
      },
    });
    const gateway = createModelGateway(reg, { resolve: async () => 'test' }, calls, undefined, {
      memberLimit: 2,
    });
    const { binding } = reg.resolve(model);
    const request = {
      ...f.request,
      model,
      binding,
      responses: {
        ...f.request.responses,
        binding,
        configurationDigest: digest(
          modelConfiguration({
            binding,
            instructions: '',
            placement: 'instructions',
            tools: [],
            output: { kind: 'text' },
            reasoning: undefined,
          }),
        ),
      },
    };
    return gateway
      .execute(request, {
        signal: new AbortController().signal,
        timeoutMs: 100,
        requestTotalTimeoutMs: 30000,
      })
      .catch((e) => e.error);
  };
  const attempts = [run('3', 'a'), run('4', 'a'), run('5', 'a')];
  await vi.advanceTimersByTimeAsync(0);
  const blocked = run('6', 'b');
  const healthy = run('7', 'c', 'https://backup.example/v1');
  await vi.advanceTimersByTimeAsync(9999);
  expect(calls).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(10000);
  expect(calls).toHaveBeenCalledTimes(5);
  for (const error of await Promise.all([...attempts, blocked, healthy]))
    expect(error).toMatchObject({ details: { phase: 'dns' } });
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  [{}, 4],
  [{ memberLimit: 1, groupLimit: 1 }, 1],
  [{ memberLimit: 2 }, 1],
  [{ memberLimit: 4, groupLimit: 3 }, 2],
  [false, 5],
] as const)('keeps worker capacity under admission policy %j', async (admission, expected) => {
  const f = await streamingFixture({ admission, waitForHeaders: true });
  f.cancellation.abort();
  await f.completion;
  f.fetch.mockClear();
  const controller = new AbortController();
  const workers = Array.from({ length: 5 }, () =>
    f.gateway
      .execute(f.request, { signal: controller.signal, timeoutMs: 100, purpose: 'worker' })
      .catch((e) => e.error),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(f.fetch).toHaveBeenCalledTimes(expected);
  controller.abort();
  await Promise.all(workers);
  expect(vi.getTimerCount()).toBe(0);
});
it('shares standalone Retry-After across sessions and dispatches a single recovery probe', async () => {
  const f = await streamingFixture({});
  f.cancellation.abort();
  await f.completion;
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  f.fetch.mockClear();
  f.fetch.mockImplementationOnce(async () =>
    Response.json({ error: { message: 'busy' } }, { status: 429, headers: { 'retry-after': '15' } }),
  );
  f.fetch.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return Response.json({
      id: 'resp_1',
      model: 'fixed',
      created_at: 1,
      status: 'completed',
      output: [answer],
      usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
    });
  });
  const send = (session: string, deadlineTimeoutMs: number) =>
    f.gateway.execute(
      { ...f.request, agentSessionId: session as ModelRequest['agentSessionId'] },
      {
        signal: new AbortController().signal,
        timeoutMs: 100,
        requestTotalTimeoutMs: 30000,
        deadlineTimeoutMs,
      },
    );
  await expect(send('first', 30000)).rejects.toMatchObject({
    error: { code: 'rate_limit', retryAfterMs: 15000 },
  });
  await expect(send('short', 5000)).rejects.toMatchObject({
    error: { code: 'rate_limit', retryable: false, outcomeUnknown: false, details: { phase: 'queued' } },
  });
  const pending = Promise.all([send('second', 30000), send('third', 30000)]);
  await vi.advanceTimersByTimeAsync(14999);
  expect(f.fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(20);
  expect(await pending).toHaveLength(2);
  expect(f.fetch).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects invalid model admission limits before scheduling', () => {
  for (const value of [0, -1, 0.5, Infinity, NaN])
    expect(() =>
      createModelGateway(new ProviderRegistry(), { resolve: async () => '' }, undefined, undefined, {
        groupLimit: value,
      }),
    ).toThrow(RangeError);
});

it.each(['prewarm', 'worker'] as const)(
  'lets foreground probe after cooldown with a stuck %s',
  async (purpose) => {
    const f = await streamingFixture();
    f.cancellation.abort();
    await f.completion;
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    f.fetch.mockClear();
    f.fetch.mockImplementationOnce(async () => new Promise<Response>(() => {}));
    f.fetch.mockImplementationOnce(async () =>
      Response.json({ error: { message: 'busy' } }, { status: 429, headers: { 'retry-after': '5' } }),
    );
    f.fetch.mockImplementation(async () =>
      Response.json({
        id: 'resp_1',
        model: 'fixed',
        created_at: 1,
        status: 'completed',
        output: [answer],
        usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
      }),
    );
    const cancel = new AbortController();
    const options = { signal: cancel.signal, timeoutMs: 90_000, requestTotalTimeoutMs: 110_000 };
    const held = f.gateway.generate(f.request, { ...options, purpose }).catch((e) => e.error);
    await vi.advanceTimersByTimeAsync(0);
    const send = () => f.gateway.execute(f.request, { ...options, purpose: 'main' });
    await expect(send()).rejects.toMatchObject({ error: { code: 'rate_limit', retryAfterMs: 5000 } });
    const main = send();
    await vi.advanceTimersByTimeAsync(4999);
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.fetch.mock.calls[0]![1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.fetch).toHaveBeenCalledTimes(purpose === 'prewarm' ? 3 : 2);
    if (purpose === 'worker') await vi.advanceTimersByTimeAsync(85_000);
    await expect(held).resolves.toMatchObject({
      code: purpose === 'prewarm' ? 'cancelled' : 'timeout',
      outcomeUnknown: true,
    });
    await expect(main).resolves.toMatchObject({ finishReason: 'stop' });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(['recover', 'reduced', 'expire', 'abort'] as const)(
  'defers a large prewarm during credential recovery: %s',
  async (mode) => {
    const f = await streamingFixture(mode === 'reduced' ? { admission: { memberLimit: 2 } } : {});
    f.cancellation.abort();
    await f.completion;
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    f.fetch.mockClear();
    f.fetch.mockImplementationOnce(async () =>
      Response.json({ error: { message: 'busy' } }, { status: 429, headers: { 'retry-after': '5' } }),
    );
    f.fetch.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return Response.json({
        id: 'resp_1',
        model: 'fixed',
        created_at: 1,
        status: 'completed',
        output: [answer],
        usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
      });
    });
    const cancel = new AbortController();
    const opts = { signal: cancel.signal, timeoutMs: 90000, requestTotalTimeoutMs: 110000 };
    const main = () => f.gateway.execute(f.request, { ...opts, purpose: 'main' });
    await expect(main()).rejects.toMatchObject({ error: { code: 'rate_limit' } });
    const large = {
      ...f.request,
      budget: { ...f.request.budget, estimatedInputTokens: 85000, reservedTotalTokens: 85128 },
    };
    const onQueued = vi.fn(),
      onDispatch = vi.fn();
    const warm = f.gateway
      .generate(large, { ...opts, purpose: 'prewarm', onQueued, onDispatch })
      .catch((e) => e.error);
    await vi.advanceTimersByTimeAsync(5001);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(onQueued).toHaveBeenCalledOnce();
    if (mode === 'reduced') {
      const probe = main();
      await vi.advanceTimersByTimeAsync(100);
      await expect(probe).resolves.toMatchObject({ finishReason: 'stop' });
      expect(onDispatch).not.toHaveBeenCalled();
      const next = main();
      await vi.advanceTimersByTimeAsync(200);
      await expect(next).resolves.toMatchObject({ finishReason: 'stop' });
      expect(onDispatch).toHaveBeenCalledExactlyOnceWith({ queueMs: 5201 });
      await expect(warm).resolves.toMatchObject({ finishReason: 'stop' });
    } else if (mode === 'recover') {
      const probe = main();
      await vi.advanceTimersByTimeAsync(99);
      expect(f.fetch).toHaveBeenCalledTimes(2);
      expect(onDispatch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(101);
      expect(onDispatch).toHaveBeenCalledExactlyOnceWith({ queueMs: 5101 });
      await expect(probe).resolves.toMatchObject({ finishReason: 'stop' });
      await expect(warm).resolves.toMatchObject({ finishReason: 'stop' });
    } else {
      if (mode === 'abort') cancel.abort();
      else await vi.advanceTimersByTimeAsync(24999);
      await expect(warm).resolves.toMatchObject({ code: 'cancelled', outcomeUnknown: false });
      expect(onDispatch).not.toHaveBeenCalled();
    }
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  ['tokens per min (TPM)', 2],
  ['requests per minute', 1],
  ['concurrency limit exceeded', 1],
] as const)('keeps the probe exclusive after %s', async (unit, recovered) => {
  const f = await streamingFixture();
  f.cancellation.abort();
  await f.completion;
  vi.useRealTimers();
  vi.useFakeTimers();
  const router = new PoolRouter({ ...pool, members: [pool.members[0]!] });
  const main = { signal: new AbortController().signal, timeoutMs: 30_000 };
  const acquire = () => router.acquire(f.request, main, () => true, Date.now() + 30000);
  const failure = providerFailure(
    { error: { code: 'rate_limit_exceeded', message: 'Rate limit reached on ' + unit } },
    { status: 429, retry: '5' },
  );
  router.acquire(f.request, main, () => true).fail(failure, false);
  expect(acquire()).toBe(Date.now() + 5000);
  vi.advanceTimersByTime(5001);
  const probe = acquire();
  if (typeof probe !== 'object' || !('finish' in probe)) throw new Error('expected recovery probe');
  expect(acquire()).toBe(Infinity);
  probe.finish();
  const first = acquire();
  if (typeof first !== 'object' || !('finish' in first)) throw new Error('expected recovered route');
  const second = acquire();
  const admitted = typeof second === 'object' && 'finish' in second;
  expect(admitted ? 2 : 1).toBe(recovered);
  first.finish();
  if (admitted) second.finish();
});

it('uses token response headers only for prewarms, recomputing after foreground dispatch', async () => {
  const f = await streamingFixture();
  f.cancellation.abort();
  await f.completion;
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const reply = (left: number, reset: string) =>
    Response.json(
      {
        id: 'resp_1',
        model: 'fixed',
        created_at: 1,
        status: 'completed',
        output: [answer],
        usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
      },
      {
        headers: {
          'x-ratelimit-limit-tokens': '1000000',
          'x-ratelimit-remaining-tokens': String(left),
          'x-ratelimit-reset-tokens': reset,
        },
      },
    );
  f.fetch.mockClear();
  f.fetch.mockImplementationOnce(async () => reply(100000, '54s'));
  f.fetch.mockImplementation(async () => reply(0, '1m'));
  const options = { signal: new AbortController().signal, timeoutMs: 90000 };
  const main = () => f.gateway.execute(f.request, { ...options, purpose: 'main' });
  await main();
  const large = {
    ...f.request,
    budget: { ...f.request.budget, estimatedInputTokens: 100000, reservedTotalTokens: 100128 },
  };
  const onQueued = vi.fn(),
    onDispatch = vi.fn();
  const warm = f.gateway.generate(large, { ...options, purpose: 'prewarm', onQueued, onDispatch });
  await vi.advanceTimersByTimeAsync(1000);
  expect(onQueued).toHaveBeenCalledOnce();
  expect(f.fetch).toHaveBeenCalledTimes(1);
  await main();
  expect(f.fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(11999);
  expect(onDispatch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onDispatch).toHaveBeenCalledExactlyOnceWith({ queueMs: 13000 });
  await expect(warm).resolves.toMatchObject({ finishReason: 'stop' });
  expect(vi.getTimerCount()).toBe(0);
});

it('can prewarm on an idle alternate without changing foreground affinity', async () => {
  const f = await streamingFixture();
  f.cancellation.abort();
  await f.completion;
  const router = new PoolRouter(pool);
  const opts = { timeoutMs: 30000, signal: new AbortController().signal };
  const main = () => router.schedule(f.request, { ...opts, purpose: 'main' }, () => true, Date.now() + 30000);
  const first = await main();
  expect(first.member).toBe(1);
  first.observe(
    new Headers({
      'x-ratelimit-limit-tokens': '1000000',
      'x-ratelimit-remaining-tokens': '0',
      'x-ratelimit-reset-tokens': '1m',
    }),
  );
  first.finish();
  const large = {
    ...f.request,
    budget: { ...f.request.budget, estimatedInputTokens: 100000, reservedTotalTokens: 100128 },
  };
  const warm = await router.schedule(large, { ...opts, purpose: 'prewarm' }, () => true, Date.now() + 30000);
  expect(warm.member).toBe(2);
  warm.finish();
  const next = await main();
  expect(next.member).toBe(1);
  next.finish();
});
