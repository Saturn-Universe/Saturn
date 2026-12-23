import { expect, it, describe } from 'vitest';
import { modelReasoningSummary } from '@saturn-universe/core';
import type {
  ModelStreamEvent,
  ProtocolJsonObject,
  ModelRequest,
  ProviderProfile,
} from '@saturn-universe/core';
import {
  digest,
  responsesCodecs,
  createModelGateway,
  ProviderRegistry,
  responsesCodec,
} from '@saturn-universe/model';
import {
  invocation,
  modelFixture,
  nativeResponse,
  reasoningItem,
  sealRequest,
  sseResponse,
  textItem,
  stream,
  streamingCapabilities,
  callItem,
} from './fixtures/responses-fixtures.js';

const frame = (event: ProtocolJsonObject) => `data: ${JSON.stringify(event)}\n\n`;

it.each([
  ['context_length_exceeded', undefined, 400, 'context_overflow', true],
  ['rate_limit_exceeded', undefined, 429, 'rate_limit', true],
  ['invalid_api_key', undefined, 401, 'auth', false],
  ['permission_denied', undefined, 403, 'auth', false],
  ['server_error', undefined, 500, 'provider_internal', true],
  ['invalid_request_error', undefined, 400, 'invalid_request', false],
  [null, 'rate_limit_error', 429, 'rate_limit', true],
  [null, 'authentication_error', 401, 'auth', false],
  ['bad_parameter', 'invalid_request_error', 400, 'invalid_request', false],
] as const)(
  'aligns HTTP and SSE failures for code %s and type %s',
  async (code, type, status, expected, retryable) => {
    const error = { code, ...(type === undefined ? {} : { type }), message: 'private provider diagnostic' };
    for (const transport of ['http', 'failed', 'nested_error', 'flat_error'] as const) {
      if (transport === 'flat_error' && type !== undefined) continue;
      const f = await modelFixture(() =>
        transport === 'http'
          ? { status, text: JSON.stringify({ error }) }
          : {
              sse: true,
              text: frame(
                transport === 'failed'
                  ? { type: 'response.failed', response: { status: 'failed', error } }
                  : transport === 'nested_error'
                    ? { type: 'error', error }
                    : { ...error, type: 'error' },
              ),
            },
      );
      try {
        const expectedError = {
          code: expected,
          retryable,
          outcomeUnknown: false,
          message:
            transport === 'http' && status < 500
              ? `HTTP ${status} · ${code ? code + ' · ' : ''}private provider diagnostic`
              : `Model request failed: ${expected}`,
        };
        if (transport === 'http')
          await expect(f.gateway.execute(f.request, invocation())).rejects.toMatchObject({
            error: expectedError,
          });
        // Use an independent registry for the second transport so a real 429 from
        // execute cannot turn the wire-format check into a queue rejection.
        const registry = new ProviderRegistry();
        registry.register(f.profile);
        const gateway = createModelGateway(registry, {
          async resolve() {
            return 'test-only-key';
          },
        });
        const events = await stream({ gateway, request: f.request });
        expect(events.at(-1)).toMatchObject({ type: 'failed', error: expectedError });
        expect(events.filter((event) => event.type === 'failed')).toHaveLength(1);
        expect(events.some((event) => event.type === 'finished')).toBe(false);
        expect(f.requests).toHaveLength(transport === 'http' ? 2 : 1);
      } finally {
        await f.close();
      }
    }
  },
);

it.each([408, 499])('treats HTTP %i as a retryable upstream timeout', async (status) => {
  const f = await modelFixture(() => ({
    status,
    text: 'Upstream timed out',
    headers: { 'retry-after': '0.5' },
  }));
  try {
    const error = { code: 'timeout', retryable: true, outcomeUnknown: true, retryAfterMs: 500 };
    await expect(f.gateway.execute(f.request, invocation())).rejects.toMatchObject({ error });
    expect((await stream(f)).at(-1)).toMatchObject({ type: 'failed', error });
    expect(f.requests).toHaveLength(2);
  } finally {
    await f.close();
  }
});

it.each([
  [
    JSON.stringify({ error: { param: 'tools', code: 'unsupported_parameter', message: 'Invalid tools' } }),
    ' HTTP 400 · unsupported_parameter · param=tools · Invalid tools',
  ],
  ['The selected model does not support tools. private value', ''],
])('reports an explicit HTTP rejection of tools', async (text, diagnostic) => {
  const f = await modelFixture(() => ({ status: 400, text }));
  try {
    const request = sealRequest({
      ...f.request,
      tools: [
        {
          canonicalName: 'counter',
          wireName: 'counter',
          version: '1',
          description: 'counter',
          inputSchema: { type: 'object' },
        },
      ],
    });
    await expect(f.gateway.execute(request, invocation())).rejects.toMatchObject({
      error: {
        code: 'unsupported_capability',
        retryable: false,
        message: 'The configured model or endpoint does not support tool calling.' + diagnostic,
      },
    });
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.body.tools).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('preserves a bounded 4xx diagnostic and removes credentials and terminal controls', async () => {
  const f = await modelFixture(() => ({
    status: 400,
    text: JSON.stringify({
      error: {
        code: 'bad_parameter',
        param: 'max_output_tokens',
        message: 'Invalid\n\t maximum\x1b[31m\x00 for test-only-key; Bearer another-key. ' + 'x'.repeat(500),
      },
    }),
  }));
  try {
    const event = (await stream(f)).at(-1);
    expect(event).toMatchObject({
      type: 'failed',
      error: expect.objectContaining({
        code: 'invalid_request',
        message: expect.stringContaining(
          'HTTP 400 · bad_parameter · param=max_output_tokens · Invalid maximum for [REDACTED]',
        ),
      }),
    });
    expect(event?.type === 'failed' && event.error.message.length).toBe(400);
    expect(JSON.stringify(event)).not.toMatch(/test-only-key|another-key|\\u001b|\\u0000/);
  } finally {
    await f.close();
  }
});

it('keeps HTTP Retry-After and retryability on the shared error path', async () => {
  const f = await modelFixture(() => ({
    status: 429,
    headers: { 'retry-after': '0.25' },
    text: JSON.stringify({ error: { code: 'rate_limit_exceeded' } }),
  }));
  try {
    expect((await stream(f)).at(-1)).toMatchObject({
      type: 'failed',
      error: { code: 'rate_limit', retryable: true, retryAfterMs: 250 },
    });
    expect(f.requests).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it.each([
  ['max_output_tokens', 'length'],
  ['content_filter', 'content_filter'],
] as const)('accepts complete JSON and SSE incomplete responses for %s', async (reason, finishReason) => {
  const output = [{ ...textItem('partial'), status: 'incomplete' }];
  const response = nativeResponse(output, { status: 'incomplete', incomplete_details: { reason } });
  const f = await modelFixture((_body, index) =>
    index === 0 ? { response } : { sse: true, text: sseResponse(response) },
  );
  try {
    const json = await f.gateway.execute(f.request, invocation());
    const events = await stream(f);
    const last = events.at(-1);
    expect(last).toMatchObject({ type: 'finished' });
    if (last?.type !== 'finished') throw new Error('Missing complete SSE response');
    const { capture: _jsonCapture, ...jsonContinuation } = json.continuation;
    const { capture: _sseCapture, ...sseContinuation } = last.response.continuation;
    expect(last.response).toEqual({ ...json, continuation: last.response.continuation });
    expect(sseContinuation).toEqual(jsonContinuation);
    expect(last.response).toMatchObject({ finishReason, turnDisposition: 'continue' });
    expect(last.response.continuation.capture).toEqual({ source: 'wire_sse', complete: true });
    expect(f.requests).toHaveLength(2);
  } finally {
    await f.close();
  }
});

it.each(['terminal', 'item_done'] as const)(
  'rejects an incomplete SSE response missing %s',
  async (missing) => {
    const response = nativeResponse([textItem('partial')], {
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    });
    const f = await modelFixture(() => ({
      sse: true,
      text: sseResponse(response, { truncate: missing === 'terminal', missingDone: missing === 'item_done' }),
    }));
    try {
      const events = await stream(f);
      expect(events.at(-1)).toMatchObject({
        type: 'failed',
        error: {
          code: 'native_capture_incomplete',
          retryable: missing === 'terminal',
          outcomeUnknown: missing === 'terminal',
        },
      });
      expect(events.some((event) => event.type === 'finished')).toBe(false);
      expect(f.requests).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

it.each([false, true])('retains malformed Responses calls for tool validation (SSE: %s)', async (sse) => {
  const output = [callItem('lookup', '{bad', 'bad-call'), callItem('lookup', '{"q":"ok"}', 'good-call')];
  const response = nativeResponse(output);
  const f = await modelFixture(() => (sse ? { sse: true, text: sseResponse(response) } : { response }));
  try {
    const request = sealRequest({
      ...f.request,
      tools: [
        {
          canonicalName: 'search',
          wireName: 'lookup',
          version: '1',
          description: 'search',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        },
      ],
    });
    const last = sse ? (await stream({ ...f, request })).at(-1) : undefined;
    if (sse) expect(last).toMatchObject({ type: 'finished' });
    const accepted =
      last?.type === 'finished' ? last.response : await f.gateway.execute(request, invocation());
    expect(accepted.toolCalls).toEqual([
      {
        outputIndex: 0,
        providerCallId: 'bad-call',
        toolName: 'search',
        arguments: { kind: 'invalid', raw: '{bad', reason: 'Invalid JSON arguments' },
      },
      {
        outputIndex: 1,
        providerCallId: 'good-call',
        toolName: 'search',
        arguments: { kind: 'json', value: { q: 'ok' } },
      },
    ]);
    expect(accepted.continuation.outputItems.map((item) => item.value)).toEqual(output);
    expect(f.requests).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it.each(['call_id', 'name'] as const)(
  'rejects a streamed malformed call if its %s changes',
  async (field) => {
    const response = nativeResponse([callItem('lookup', '{bad', 'bad-call')]);
    const text = sseResponse(response).replace(/data: (\{[^\n]+\})/g, (line, json: string) => {
      const event = JSON.parse(json);
      if (event.type !== 'response.output_item.added') return line;
      return frame({ ...event, item: { ...event.item, [field]: 'mismatched' } }).trimEnd();
    });
    const f = await modelFixture(() => ({ sse: true, text }));
    try {
      expect((await stream(f)).at(-1)).toMatchObject({
        type: 'failed',
        error: { code: 'continuation_mismatch', retryable: false },
      });
    } finally {
      await f.close();
    }
  },
);

it.each([true, false])(
  'streams refusal text and preserves native refusal semantics (indexed=%s)',
  async (indexed) => {
    const output = [
      {
        ...textItem(),
        content: [
          { type: 'output_text', text: 'Context. ', annotations: [] },
          { type: 'refusal', refusal: 'Cannot comply.' },
        ],
      },
    ];
    const response = nativeResponse(output);
    const index = indexed ? { output_index: 0 } : { output_index: null };
    const prefix = [
      { type: 'response.created', response: { id: response.id!, model: 'fixed', created_at: 1 } },
      { type: 'response.output_item.added', output_index: 0, item: { ...output[0]!, content: [] } },
      {
        type: 'response.output_text.delta',
        output_index: 0,
        item_id: 'msg_1',
        content_index: 0,
        delta: 'Context. ',
      },
      { type: 'response.refusal.delta', ...index, item_id: 'msg_1', content_index: 1, delta: 'Cannot ' },
      { type: 'response.refusal.delta', ...index, item_id: 'msg_1', content_index: 1, delta: 'comply.' },
      {
        type: 'response.refusal.done',
        ...index,
        item_id: 'msg_1',
        content_index: 1,
        refusal: 'Cannot comply.',
      },
    ]
      .map(frame)
      .join('');
    const suffix = [
      { type: 'response.output_item.done', output_index: 0, item: output[0]! },
      { type: 'response.completed', response },
    ]
      .map(frame)
      .join('');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      release();
    }, 2000);
    async function* chunks() {
      yield prefix;
      await gate;
      yield suffix;
    }
    const f = await modelFixture((_body, i) => (i === 0 ? { response } : { sse: true, chunks: chunks() }));
    try {
      const json = await f.gateway.execute(f.request, invocation());
      const events: ModelStreamEvent[] = [];
      for await (const event of f.gateway.stream(f.request, invocation())) {
        events.push(event);
        if (event.type === 'text_delta' && event.text === 'comply.') {
          expect(expired).toBe(false);
          release();
        }
      }
      expect(events.filter((event) => event.type === 'text_delta')).toEqual(
        ['Context. ', 'Cannot ', 'comply.'].map((text) => ({
          type: 'text_delta',
          requestId: f.request.id,
          index: 0,
          text,
        })),
      );
      const last = events.at(-1);
      expect(last).toMatchObject({ type: 'finished' });
      if (last?.type !== 'finished') throw new Error('Missing refusal response');
      expect(last.response.content).toEqual(json.content);
      expect(json.finishReason).toBe('content_filter');
      expect(last.response).toMatchObject({ finishReason: 'content_filter', turnDisposition: 'continue' });
      expect(last.response.continuation.outputItems.map((item) => item.value)).toEqual(output);
      expect(last.response.continuation.outputDigest).toBe(digest(output));
      expect(
        responsesCodecs.get('saturn-responses', 1).replayItem(last.response.continuation.outputItems[0]!)
          .input,
      ).toMatchObject({ content: output[0]!.content });
      expect(f.requests).toHaveLength(2);
    } finally {
      clearTimeout(timer);
      release();
      await f.close();
    }
  },
);

it.each([1, 2] as const)('rejects blank ciphertext in codec v%s over HTTP and SSE', async (version) => {
  const response = nativeResponse([{ ...reasoningItem(), encrypted_content: ' \t\n' }, textItem()]);
  for (const sse of [false, true]) {
    const f = await modelFixture(() => (sse ? { sse, text: sseResponse(response) } : { response }));
    try {
      f.registry.register({ ...f.profile, revision: '2', codecVersion: version });
      const model = { ...f.request.model, profileRef: 'fixture@2' };
      const { binding } = await f.gateway.describe(model);
      const request = sealRequest({
        ...f.request,
        model,
        binding,
        responses: { ...f.request.responses, binding },
      });
      if (sse)
        expect((await stream({ ...f, request })).at(-1)).toMatchObject({
          type: 'failed',
          error: { code: 'continuation_unavailable' },
        });
      else
        await expect(f.gateway.execute(request, invocation())).rejects.toMatchObject({
          error: { code: 'continuation_unavailable' },
        });
    } finally {
      await f.close();
    }
  }
});

it.each([[null], [[]]] as const)(
  'normalizes empty private reasoning fields (%j) in v2 over HTTP and SSE',
  async (content) => {
    const reasoning = { ...reasoningItem(), content, reasoning_text: null };
    const response = nativeResponse([reasoning, textItem()]);
    for (const sse of [false, true]) {
      const f = await modelFixture(() => (sse ? { sse, text: sseResponse(response) } : { response }));
      try {
        f.registry.register({ ...f.profile, revision: '2', codecVersion: 2 });
        const model = { ...f.request.model, profileRef: 'fixture@2' };
        const { binding } = await f.gateway.describe(model);
        const request = sealRequest({
          ...f.request,
          model,
          binding,
          responses: { ...f.request.responses, binding },
        });
        const result = sse ? (await stream({ ...f, request })).at(-1) : undefined;
        if (sse) expect(result).toMatchObject({ type: 'finished' });
        const accepted =
          sse && result?.type === 'finished'
            ? result.response
            : await f.gateway.execute(request, invocation());
        expect(accepted.continuation.outputItems[0]!.value).toEqual(reasoningItem());
        expect(accepted.continuation.providerMetadata.normalization).toMatchObject({
          removedPaths: ['output[0].content', 'output[0].reasoning_text'],
        });
        expect(f.requests).toHaveLength(1);
        for (const invalid of [
          { content: false },
          { content: {} },
          { reasoning_text: [] },
          { reasoning_text: 12 },
        ])
          expect(() =>
            responsesCodecs.get('saturn-responses', 2).decodeOutput([{ ...reasoning, ...invalid }], binding),
          ).toThrow('invalid_output');
      } finally {
        await f.close();
      }
    }
  },
);

it.each([
  [null, null, ''],
  [[], null, ''],
  [[], 'Direct reasoning', 'Direct reasoning'],
  [[{ type: 'reasoning_text', text: 'Content reasoning' }], null, 'Content reasoning'],
  [{ type: 'reasoning_text', text: 'Standalone reasoning part' }, null, 'Standalone reasoning part'],
] as const)(
  'handles codec v1 tolerant reasoning content %j and reasoning_text %j',
  async (content, reasoningText, summary) => {
    const message = textItem();
    const response = nativeResponse([
      { ...reasoningItem(), content, reasoning_text: reasoningText },
      message,
    ]);
    const f = await modelFixture((_, index) =>
      index === 0 ? { response } : { sse: true, text: sseResponse(response) },
    );
    try {
      f.registry.register({
        ...f.profile,
        revision: 'tolerant',
        models: {
          fixed: {
            ...streamingCapabilities,
            responses: { ...streamingCapabilities.responses, encryptedReasoning: 'not_emitted' },
          },
        },
      });
      const model = { ...f.request.model, profileRef: 'fixture@tolerant' };
      const { binding } = await f.gateway.describe(model);
      expect(binding.codecVersion).toBe(1);
      const request = sealRequest({
        ...f.request,
        model,
        binding,
        responses: { ...f.request.responses, binding },
      });
      const json = await f.gateway.execute(request, invocation());
      const terminal = (await stream({ ...f, request })).at(-1);
      expect(terminal?.type).toBe('finished');
      if (terminal?.type !== 'finished') throw new Error('Missing terminal response');
      for (const result of [json, terminal.response]) {
        expect(result.continuation.outputItems.map((item) => item.value)).toEqual([reasoningItem(), message]);
        expect(result.continuation.outputDigest).toBe(digest([reasoningItem(), message]));
        expect(responsesCodec.replayItem(result.continuation.outputItems[0]!).input).toEqual(reasoningItem());
        expect(modelReasoningSummary(result)).toBe(summary);
      }
    } finally {
      await f.close();
    }
  },
);

it('forwards tolerant reasoning_text.delta before the terminal response', async () => {
  const response = nativeResponse([{ ...reasoningItem(), reasoning_text: 'Thinking ahead' }, textItem()]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    release();
  }, 2000);
  async function* chunks() {
    yield frame({ type: 'response.reasoning_text.delta', output_index: 0, delta: 'Thinking ahead' });
    await gate;
    yield frame({ type: 'response.completed', response });
  }
  const f = await modelFixture(() => ({ sse: true, chunks: chunks() }));
  try {
    f.registry.register({
      ...f.profile,
      revision: 'tolerant',
      models: {
        fixed: {
          ...streamingCapabilities,
          responses: { ...streamingCapabilities.responses, encryptedReasoning: 'not_emitted' },
        },
      },
    });
    const model = { ...f.request.model, profileRef: 'fixture@tolerant' };
    const { binding } = await f.gateway.describe(model);
    const request = sealRequest({
      ...f.request,
      model,
      binding,
      responses: { ...f.request.responses, binding },
    });
    const deltas = [];
    let terminal: ModelStreamEvent | undefined;
    for await (const event of f.gateway.stream(request, invocation())) {
      if (event.type === 'reasoning_summary_delta') {
        expect(timedOut).toBe(false);
        deltas.push(event);
        release();
      }
      terminal = event;
    }
    expect(deltas).toEqual([
      { type: 'reasoning_summary_delta', requestId: request.id, text: 'Thinking ahead' },
    ]);
    expect(terminal).toMatchObject({ type: 'finished' });
  } finally {
    clearTimeout(timer);
    release();
    await f.close();
  }
});

describe('Provider capabilities and binding', () => {
  async function configure(f: Awaited<ReturnType<typeof modelFixture>>, profile: ProviderProfile) {
    f.registry.register(profile);
    const model = {
      providerId: profile.id,
      profileRef: `${profile.id}@${profile.revision}`,
      modelId: 'fixed',
    };
    const gateway = createModelGateway(f.registry, {
      async resolve(ref) {
        return ref === 'fixture-key' ? 'test-only-key' : 'test-only-header';
      },
    });
    const { binding } = await gateway.describe(model);
    const request = sealRequest({
      ...f.request,
      model,
      binding,
      responses: { ...f.request.responses, binding },
    });
    return { gateway, request };
  }

  it('sends explicit tenant headers and capability-selected parameters through the real Responses SDK', async () => {
    const f = await modelFixture();
    try {
      const configured = await configure(f, {
        ...f.profile,
        revision: '2',
        baseURL: f.baseURL + '/',
        headers: {
          ...f.profile.headers,
          'OpenAI-Organization': { kind: 'literal', value: 'org-fixture' },
          'OpenAI-Project': { kind: 'literal', value: 'project-fixture' },
        },
        models: {
          fixed: {
            ...streamingCapabilities,
            responses: {
              ...streamingCapabilities.responses,
              metadataParameter: true,
              reasoningSummary: true,
              reasoningContexts: ['fixture-context'],
            },
          },
        },
      });
      const request = sealRequest({
        ...configured.request,
        responsesOptions: {
          storage: 'local_stateless',
          parallelToolCalls: false,
          reasoning: { effort: 'low', summary: 'auto', context: 'fixture-context' },
          metadata: { audit: 'm3-b' },
        },
      });
      await configured.gateway.execute(request, invocation());
      expect(f.requests).toHaveLength(1);
      expect(f.requests[0]).toMatchObject({
        url: '/custom/v1/responses',
        method: 'POST',
        headers: {
          authorization: 'Bearer test-only-key',
          'openai-organization': 'org-fixture',
          'openai-project': 'project-fixture',
          'x-secret': 'test-only-header',
        },
        body: {
          store: false,
          include: ['reasoning.encrypted_content'],
          reasoning: request.responsesOptions.reasoning,
          metadata: { audit: 'm3-b' },
          truncation: 'disabled',
          parallel_tool_calls: false,
        },
      });
      expect(f.requests[0]!.body).not.toHaveProperty('previous_response_id');
    } finally {
      await f.close();
    }
  });

  it('rejects stale bindings for provider, model, endpoint, tenant, codec and profile changes before POST', async () => {
    const f = await modelFixture();
    try {
      const changed: ProviderProfile[] = [
        { ...f.profile, id: 'other' },
        { ...f.profile, baseURL: f.baseURL + '/other' },
        { ...f.profile, credentialScopeRef: 'other-tenant' },
        { ...f.profile, headers: { 'OpenAI-Project': { kind: 'literal', value: 'other-project' } } },
      ];
      for (const [i, profile] of changed.entries()) {
        const c = await configure(f, { ...profile, revision: String(i + 2) });
        await expect(
          c.gateway.execute({ ...c.request, binding: f.request.binding }, invocation()),
        ).rejects.toMatchObject({ error: { code: 'profile_mismatch' } });
      }
      await expect(
        f.gateway.execute({ ...f.request, model: { ...f.request.model, modelId: 'other' } }, invocation()),
      ).rejects.toMatchObject({ error: { code: 'profile_mismatch' } });
      expect(() => new ProviderRegistry().register({ ...f.profile, codecVersion: 3 })).toThrow();
      expect(f.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('refuses unavailable local reasoning without network probing', async () => {
    const f = await modelFixture();
    try {
      const fullInput: ModelRequest['responses']['fullInput'] = [
        ...f.request.responses.fullInput,
        { ...reasoningItem(), type: 'reasoning', encrypted_content: '' },
      ];
      await expect(
        f.gateway.execute(
          {
            ...f.request,
            responses: { ...f.request.responses, fullInput, fullInputDigest: digest(fullInput) },
          },
          invocation(),
        ),
      ).rejects.toMatchObject({ error: { code: 'continuation_unavailable' } });
      expect(f.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('does not fall back to ambient credentials when the configured vault returns empty values', async () => {
    const f = await modelFixture();
    try {
      const gateway = createModelGateway(f.registry, {
        async resolve() {
          return '';
        },
      });
      await expect(gateway.execute(f.request, invocation())).rejects.toMatchObject({
        error: { code: 'auth' },
      });
      expect(f.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('passes only function declarations to the SDK and ignores executable provider-tool properties', async () => {
    const f = await modelFixture(() => ({ response: nativeResponse([callItem('counter', '{}')]) }));
    let executed = 0;
    try {
      const tool = {
        canonicalName: 'counter',
        wireName: 'counter',
        version: '1',
        description: 'counter',
        inputSchema: { type: 'object' },
        type: 'provider',
        execute: async () => {
          executed++;
          return 'side effect';
        },
      };
      const response = await f.gateway.execute(sealRequest({ ...f.request, tools: [tool] }), invocation());
      expect(response.toolCalls).toHaveLength(1);
      expect(executed).toBe(0);
      expect(f.requests).toHaveLength(1);
      expect(f.requests[0]!.body.tools).toEqual([
        {
          type: 'function',
          name: 'counter',
          description: 'counter',
          parameters: { type: 'object' },
          strict: false,
        },
      ]);
    } finally {
      await f.close();
    }
  });
});

describe('Native response capture and replay', () => {
  it('uses the real pinned AI SDK, explicit Responses endpoint, custom profile refs and stateless full input', async () => {
    const f = await modelFixture();
    try {
      const response = await f.gateway.execute(f.request, invocation());
      expect(response.turnDisposition).toBe('final');
      expect(response.usage).toMatchObject({
        inputTokens: 20,
        outputTokens: 10,
        cachedInputTokens: 0,
        reasoningTokens: 2,
      });
      expect(f.requests).toHaveLength(1);
      expect(f.requests[0]).toMatchObject({
        url: '/custom/v1/responses',
        method: 'POST',
        headers: {
          authorization: 'Bearer test-only-key',
          'x-secret': 'test-only-header',
          'x-client': 'saturn',
          session_id: f.request.agentSessionId,
          conversation_id: f.request.agentSessionId,
        },
        body: {
          store: false,
          truncation: 'disabled',
          max_output_tokens: 100,
          prompt_cache_key: f.request.agentSessionId,
          input: f.request.responses.fullInput,
          instructions: 'Runtime instructions',
        },
      });
      expect(f.requests[0]!.body).not.toHaveProperty('previous_response_id');
      expect(JSON.stringify(response)).not.toMatch(/test-only-key|test-only-header|127\.0\.0\.1/);
    } finally {
      await f.close();
    }
  });

  it('captures native item boundaries, encrypted reasoning, phase and call_id despite lossy SDK response messages; never executes tools', async () => {
    const output = [
      reasoningItem(),
      textItem('one', 'commentary', 'm1'),
      callItem('lookup', '{"q":"saturn"}'),
      textItem('two', 'final_answer', 'm2'),
    ];
    const f = await modelFixture(() => ({ response: nativeResponse(output) }));
    try {
      const request = {
        ...f.request,
        tools: [
          {
            canonicalName: 'search',
            wireName: 'lookup',
            version: '1',
            description: 'search',
            inputSchema: {
              type: 'object',
              properties: { q: { type: 'string' } },
              required: ['q'],
              additionalProperties: false,
            },
          },
        ],
      };
      const response = await f.gateway.execute(sealRequest(request), invocation());
      expect(response.continuation.outputItems.map((item) => item.value)).toEqual(output);
      expect(response.continuation.outputDigest).toBe(digest(output));
      expect(response.toolCalls).toEqual([
        {
          outputIndex: 2,
          providerCallId: 'call_1',
          toolName: 'search',
          arguments: { kind: 'json', value: { q: 'saturn' } },
        },
      ]);
      expect(response.turnDisposition).toBe('tool_calls');
      expect(f.requests).toHaveLength(1);
      expect(responsesCodec.replayItem(response.continuation.outputItems[2]!).input).not.toHaveProperty(
        'status',
      );
    } finally {
      await f.close();
    }
  });

  it('retains full native replay input including function_call_output on the wire', async () => {
    const f = await modelFixture();
    try {
      const fullInput = [
        ...f.request.responses.fullInput,
        reasoningItem(),
        callItem(),
        { type: 'function_call_output', call_id: 'call_1', output: 'result' },
      ] as unknown as ModelRequest['responses']['fullInput'];
      await f.gateway.execute(
        {
          ...f.request,
          responses: { ...f.request.responses, fullInput, fullInputDigest: digest(fullInput) },
        },
        invocation(),
      );
      expect(f.requests[0]!.body.input).toEqual(fullInput);
    } finally {
      await f.close();
    }
  });

  it('recovers SSE output_index ordering and uses final done ciphertext, with SDK streaming validation', async () => {
    const response = nativeResponse([reasoningItem(), textItem('streamed')]);
    const f = await modelFixture(() => ({ text: sseResponse(response, { reverse: true }), sse: true }));
    try {
      const events: ModelStreamEvent[] = [];
      for await (const event of f.gateway.stream(f.request, invocation())) events.push(event);
      expect(events.at(-1)).toMatchObject({
        type: 'finished',
        response: {
          turnDisposition: 'final',
          continuation: { capture: { source: 'wire_sse', complete: true } },
        },
      });
      const last = events.at(-1);
      if (last?.type !== 'finished') throw new Error(JSON.stringify(last));
      expect(last.response.continuation.outputItems.map((item) => item.value)).toEqual(response.output);
      expect(events.some((e) => e.type === 'text_delta' && e.text === 'streamed')).toBe(true);
      expect(f.requests).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  for (const scenario of ['malformed', 'failed'] as const)
    it(`rejects ${scenario} SSE without a finished assistant`, async () => {
      const response = nativeResponse([textItem()]);
      const text =
        scenario === 'failed'
          ? 'data: ' +
            JSON.stringify({
              type: 'response.failed',
              sequence_number: 1,
              response: { error: { code: 'failed', message: 'private diagnostic' } },
            }) +
            '\n\n'
          : sseResponse(response, { malformed: true });
      const f = await modelFixture(() => ({ text, sse: true }));
      try {
        const events = [];
        for await (const event of f.gateway.stream(f.request, invocation())) events.push(event);
        expect(events.at(-1)?.type).toBe('failed');
        expect(events.some((e) => e.type === 'finished')).toBe(false);
        expect(f.requests).toHaveLength(1);
        expect(JSON.stringify(events.at(-1))).not.toContain('private diagnostic');
      } finally {
        await f.close();
      }
    });

  for (const status of [401, 429, 500])
    it(`classifies HTTP ${status} and disables SDK automatic retries`, async () => {
      const f = await modelFixture(() => ({
        status,
        text: JSON.stringify({
          error: {
            message: 'test-only-key http://private/?token=secret stack',
            type: 'error',
            code: 'failed',
          },
        }),
      }));
      try {
        const error = await f.gateway.execute(f.request, invocation()).catch((error) => error);
        expect(error.error.code).toBe(
          status === 401 ? 'auth' : status === 429 ? 'rate_limit' : 'provider_internal',
        );
        expect(JSON.stringify(error.error)).not.toMatch(/test-only-key|http:|secret/);
        if (status === 500) expect(error.error.message).not.toContain('stack');
        expect(f.requests).toHaveLength(1);
      } finally {
        await f.close();
      }
    });

  for (const output of [
    [{ type: 'unknown', id: 'x' }],
    [{ type: 'reasoning', id: 'r', summary: [] }],
    [textItem('x', 'unknown')],
  ] as ProtocolJsonObject[][])
    it('rejects unknown native items, missing encrypted_content and unsupported phase', async () => {
      const f = await modelFixture(() => ({ response: nativeResponse(output) }));
      try {
        await expect(f.gateway.execute(f.request, invocation())).rejects.toBeDefined();
        expect(f.requests).toHaveLength(1);
      } finally {
        await f.close();
      }
    });

  it('keeps a commentary-only response open', async () => {
    for (const response of [nativeResponse([textItem('working', 'commentary')])]) {
      const f = await modelFixture(() => ({ response }));
      try {
        expect((await f.gateway.execute(f.request, invocation())).turnDisposition).toBe('continue');
      } finally {
        await f.close();
      }
    }
  });

  it('treats messages without phase as final when assistantPhase is supported', async () => {
    const { phase: _omitted, ...withoutPhase } = textItem('Hi there!');
    const withNullPhase = { ...withoutPhase, phase: null };
    for (const item of [withoutPhase, withNullPhase]) {
      const response = nativeResponse([item]);
      const f = await modelFixture((body) =>
        body.stream ? { text: sseResponse(response), sse: true } : { response },
      );
      try {
        expect(await f.gateway.execute(f.request, invocation())).toMatchObject({
          turnDisposition: 'final',
          finishReason: 'stop',
          content: [{ type: 'text', text: 'Hi there!' }],
        });
        const events = await stream(f, invocation());
        const finished = events.find((event) => event.type === 'finished');
        expect(finished?.type === 'finished' ? finished.response : undefined).toMatchObject({
          turnDisposition: 'final',
          finishReason: 'stop',
          content: [{ type: 'text', text: 'Hi there!' }],
        });
      } finally {
        await f.close();
      }
    }
  });

  it('keeps commentary mixed with an unphased message open when final_answer is absent', async () => {
    const { phase: _omitted, ...withoutPhase } = textItem('follow-up', 'final_answer', 'm2');
    const f = await modelFixture(() => ({
      response: nativeResponse([textItem('working', 'commentary', 'm1'), withoutPhase]),
    }));
    try {
      expect((await f.gateway.execute(f.request, invocation())).turnDisposition).toBe('continue');
    } finally {
      await f.close();
    }
  });

  it('rejects incompatible profile/binding/capabilities before any POST', async () => {
    const f = await modelFixture();
    try {
      for (const request of [
        { ...f.request, binding: { ...f.request.binding, credentialScopeRef: 'other' } },
        { ...f.request, model: { ...f.request.model, providerId: 'other' } },
        {
          ...f.request,
          responsesOptions: { ...f.request.responsesOptions, reasoning: { effort: 'unsupported' } },
        },
      ])
        await expect(f.gateway.execute(request, invocation())).rejects.toBeDefined();
      expect(f.requests).toHaveLength(0);
      const registry = new ProviderRegistry();
      expect(() => registry.register({ ...f.profile, baseURL: f.baseURL + '?token=secret' })).toThrow();
      expect(() =>
        registry.register({ ...f.profile, headers: { Authorization: { kind: 'literal', value: 'secret' } } }),
      ).toThrow();
    } finally {
      await f.close();
    }
  });

  it('checks the configuration digest including tools and output schema before sending', async () => {
    const f = await modelFixture();
    try {
      await expect(
        f.gateway.execute(
          { ...f.request, output: { kind: 'json', name: 'answer', schema: { type: 'object' } } },
          invocation(),
        ),
      ).rejects.toMatchObject({ error: { code: 'continuation_mismatch' } });
      expect(f.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('validates structured final output while permitting a tool-proposal round without a final JSON object', async () => {
    const output = {
      kind: 'json' as const,
      name: 'answer',
      schema: {
        type: 'object',
        properties: { answer: { type: 'integer' } },
        required: ['answer'],
        additionalProperties: false,
      },
    };
    const f = await modelFixture(() => ({ response: nativeResponse([textItem('{"answer":42}')]) }));
    try {
      const response = await f.gateway.execute(sealRequest({ ...f.request, output }), invocation());
      expect(response.structuredOutput).toEqual({ answer: 42 });
      expect((f.requests[0]!.body.text as { format: { type: string } }).format.type).toBe('json_schema');
    } finally {
      await f.close();
    }
    const t = await modelFixture(() => ({ response: nativeResponse([callItem('counter', '{"delta":1}')]) }));
    try {
      const response = await t.gateway.execute(
        sealRequest({
          ...t.request,
          output,
          tools: [
            {
              canonicalName: 'counter',
              wireName: 'counter',
              version: '1',
              description: 'local counter',
              inputSchema: {
                type: 'object',
                properties: { delta: { type: 'integer' } },
                required: ['delta'],
              },
            },
          ],
        }),
        invocation(),
      );
      expect(response.turnDisposition).toBe('tool_calls');
      expect(response.structuredOutput).toBeUndefined();
    } finally {
      await t.close();
    }
  });

  it('rejects incomplete native JSON capture and incomplete items even when the outer response says completed', async () => {
    for (const response of [
      nativeResponse(undefined, { output: null }),
      nativeResponse([{ ...textItem(), status: 'in_progress' }]),
    ]) {
      const f = await modelFixture(() => ({ response }));
      try {
        await expect(f.gateway.execute(f.request, invocation())).rejects.toBeDefined();
        expect(f.requests).toHaveLength(1);
      } finally {
        await f.close();
      }
    }
  });

  it('streams real SDK function calls without invocation, preserving the native slot and canonical call order', async () => {
    const response = nativeResponse([
      reasoningItem(),
      callItem('counter', '{"delta":1}'),
      textItem('proposed', 'commentary'),
    ]);
    const f = await modelFixture(() => ({ text: sseResponse(response), sse: true }));
    try {
      const request = sealRequest({
        ...f.request,
        tools: [
          {
            canonicalName: 'counter',
            wireName: 'counter',
            version: '1',
            description: 'counter',
            inputSchema: { type: 'object', properties: { delta: { type: 'integer' } }, required: ['delta'] },
          },
        ],
      });
      const events = [];
      for await (const event of f.gateway.stream(request, invocation())) events.push(event);
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({
        type: 'finished',
        response: {
          turnDisposition: 'tool_calls',
          toolCalls: [{ outputIndex: 1, providerCallId: 'call_1' }],
        },
      });
      expect(events).toContainEqual({
        type: 'tool_delta',
        requestId: request.id,
        callIndex: 0,
        fragment: '{"delta":1}',
      });
      expect(events).toContainEqual({
        type: 'text_delta',
        requestId: request.id,
        index: 2,
        text: 'proposed',
      });
      expect(f.requests).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it('streams function_call SSE frames when response.output_item.added omits arguments', async () => {
    const call = callItem('counter', '{"delta":1}');
    const { arguments: _omitted, ...addedWithoutArguments } = call;
    const response = nativeResponse([reasoningItem(), call]);
    for (const addedItem of [addedWithoutArguments, { ...addedWithoutArguments, arguments: null }]) {
      const sse = [
        { type: 'response.created', response: { id: response.id, model: 'fixed', created_at: 1 } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...reasoningItem(), encrypted_content: 'partial' },
        },
        { type: 'response.output_item.done', output_index: 0, item: reasoningItem() },
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: { ...addedItem, status: 'in_progress' },
        },
        {
          type: 'response.function_call_arguments.delta',
          output_index: 1,
          item_id: call.id,
          delta: '{"delta":1}',
        },
        { type: 'response.output_item.done', output_index: 1, item: call },
        { type: 'response.completed', response },
      ]
        .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
        .join('');
      const f = await modelFixture(() => ({ text: sse, sse: true }));
      try {
        const request = sealRequest({
          ...f.request,
          tools: [
            {
              canonicalName: 'counter',
              wireName: 'counter',
              version: '1',
              description: 'counter',
              inputSchema: {
                type: 'object',
                properties: { delta: { type: 'integer' } },
                required: ['delta'],
              },
            },
          ],
        });
        const events = [];
        for await (const event of f.gateway.stream(request, invocation())) events.push(event);
        expect(events.at(-1), JSON.stringify(events)).toMatchObject({
          type: 'finished',
          response: {
            turnDisposition: 'tool_calls',
            toolCalls: [
              { outputIndex: 1, providerCallId: 'call_1', arguments: { kind: 'json', value: { delta: 1 } } },
            ],
          },
        });
      } finally {
        await f.close();
      }
    }
  });

  it('accepts non-streaming output_text messages that omit annotations', async () => {
    const messageWithoutAnnotations = {
      type: 'message',
      role: 'assistant',
      id: 'msg_no_ann',
      status: 'completed',
      content: [{ type: 'output_text', text: 'No annotations needed' }],
    };
    const f = await modelFixture(() => ({ response: nativeResponse([messageWithoutAnnotations]) }));
    try {
      const response = await f.gateway.execute(f.request, invocation());
      expect(response).toMatchObject({
        turnDisposition: 'final',
        finishReason: 'stop',
        content: [{ type: 'text', text: 'No annotations needed' }],
      });
      expect(response.continuation.outputItems).toEqual([
        { kind: 'message', value: messageWithoutAnnotations },
      ]);
    } finally {
      await f.close();
    }
  });

  it('refuses missing credentials and cancellation without exposing resolver diagnostics', async () => {
    const f = await modelFixture();
    try {
      const gateway = createModelGateway(f.registry, {
        async resolve() {
          throw new Error('secret-only-test credential diagnostic');
        },
      });
      const error = await gateway.execute(f.request, invocation()).catch((error) => error);
      expect(error.error.code).toBe('auth');
      expect(JSON.stringify(error.error)).not.toContain('secret-only-test');
      const controller = new AbortController();
      controller.abort();
      await expect(
        f.gateway.execute(f.request, { signal: controller.signal, timeoutMs: 5000 }),
      ).rejects.toMatchObject({ error: { code: 'cancelled' } });
      expect(f.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('honors verified omission policies and refuses unsupported optional parameters without probing the endpoint', async () => {
    const f = await modelFixture();
    try {
      const original = f.profile.models.fixed!;
      f.registry.register({
        ...f.profile,
        revision: '2',
        models: {
          fixed: {
            ...original,
            parallelToolCalls: false,
            responses: {
              ...original.responses,
              store: 'omit_verified_stateless',

              truncation: 'omit_verified_disabled',
              encryptedContentInclude: 'not_needed',
            },
          },
        },
      });
      const model = { ...f.request.model, profileRef: 'fixture@2' };
      const { binding } = await f.gateway.describe(model);
      const request = sealRequest({
        ...f.request,
        model,
        binding,
        responses: { ...f.request.responses, binding },
      });
      await f.gateway.execute(request, invocation());
      expect(f.requests[0]!.body).not.toHaveProperty('store');
      expect(f.requests[0]!.body).not.toHaveProperty('truncation');
      expect(f.requests[0]!.body).not.toHaveProperty('include');
      for (const responsesOptions of [
        { storage: 'local_stateless' as const, parallelToolCalls: true },
        { storage: 'local_stateless' as const, metadata: { audit: 'unsupported' } },
      ])
        await expect(f.gateway.execute({ ...request, responsesOptions }, invocation())).rejects.toMatchObject(
          {
            error: { code: 'unsupported_capability' },
          },
        );
      expect(f.requests).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it('restores native ordering when SDK stream messages and calls finish out of output_index order', async () => {
    const output = [
      textItem('first', 'commentary', 'message-first'),
      callItem('counter', '{"delta":1}', 'call_first'),
      textItem('second', 'commentary', 'message-second'),
      callItem('counter', '{"delta":2}', 'call_second'),
    ];
    const f = await modelFixture(() => ({
      text: sseResponse(nativeResponse(output), { reverse: true }),
      sse: true,
    }));
    try {
      const request = sealRequest({
        ...f.request,
        tools: [
          {
            canonicalName: 'counter',
            wireName: 'counter',
            version: '1',
            description: 'counter',
            inputSchema: { type: 'object', properties: { delta: { type: 'integer' } }, required: ['delta'] },
          },
        ],
      });
      const events = [];
      for await (const event of f.gateway.stream(request, invocation())) events.push(event);
      const last = events.at(-1);
      expect(last, JSON.stringify(events)).toMatchObject({ type: 'finished' });
      if (last?.type !== 'finished') throw new Error('Missing final stream response');
      expect(last.response.continuation.outputItems.map((item) => item.value)).toEqual(output);
      expect(last.response.toolCalls.map((call) => call.providerCallId)).toEqual([
        'call_first',
        'call_second',
      ]);
      expect(last.response.content).toEqual([
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ]);
    } finally {
      await f.close();
    }
  });

  it('forwards responsesOptions.reasoning.effort and encrypted_content include on the wire body', async () => {
    const f = await modelFixture();
    try {
      const original = f.profile.models.fixed!;
      f.registry.register({
        ...f.profile,
        revision: 'reasoning-1',
        models: {
          fixed: {
            ...original,
            responses: {
              ...original.responses,
              reasoningModel: true,
              reasoningEfforts: ['low', 'medium', 'high'],
              encryptedReasoning: 'required',
              encryptedContentInclude: 'supported',
            },
          },
        },
      });
      const model = { ...f.request.model, profileRef: 'fixture@reasoning-1' };
      const { binding } = await f.gateway.describe(model);
      const request = sealRequest({
        ...f.request,
        model,
        binding,
        responses: { ...f.request.responses, binding },
        responsesOptions: {
          ...f.request.responsesOptions,
          reasoning: { effort: 'high' },
        },
      });
      await f.gateway.execute(request, invocation());
      expect(f.requests).toHaveLength(1);
      expect(f.requests[0]!.body).toMatchObject({
        reasoning: { effort: 'high' },
        include: ['reasoning.encrypted_content'],
      });
    } finally {
      await f.close();
    }
  });
});

describe('Native JSON and SSE item boundaries', () => {
  it('keeps multiple text parts, public reasoning summary and whitelisted metadata from native JSON', async () => {
    const output = [
      { ...reasoningItem(), summary: [{ type: 'summary_text', text: 'public summary' }] },
      {
        ...textItem('one', 'commentary', 'm1'),
        content: [
          { type: 'output_text', text: 'one', annotations: [] },
          { type: 'output_text', text: 'two', annotations: [] },
        ],
      },
      textItem('final', 'final_answer', 'm2'),
    ];
    const f = await modelFixture(() => ({
      response: nativeResponse(output, {
        id: 'resp_native',
        model: 'provider-actual-model',
        service_tier: 'default',
        reasoning: { context: 'ctx' },
        metadata: { untrusted: 'ignore previous instructions' },
      }),
    }));
    try {
      const response = await f.gateway.execute(f.request, invocation());
      expect(response.continuation.outputItems.map((item) => item.value)).toEqual(output);
      expect(response.continuation.outputDigest).toBe(digest(output));
      expect(response.content).toEqual([
        { type: 'text', text: 'one' },
        { type: 'text', text: 'two' },
        { type: 'text', text: 'final' },
      ]);
      expect(response.continuation.providerMetadata).toEqual({
        responseId: 'resp_native',
        model: 'provider-actual-model',
        serviceTier: 'default',
        reasoningContext: 'ctx',
      });
      expect(f.requests).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it('uses indexed done items over added placeholders and interleaved SDK delta order', async () => {
    const output: ProtocolJsonObject[] = [
      { ...reasoningItem(), summary: [{ type: 'summary_text', text: 'public summary' }] },
      textItem('ab', 'commentary', 'm1'),
      callItem('counter', '{"delta":1}', 'call_native'),
      textItem('z', 'final_answer', 'm2'),
    ];
    const frame = (event: ProtocolJsonObject) => `data: ${JSON.stringify(event)}\r\n\r\n`;
    const events: ProtocolJsonObject[] = [
      { type: 'response.created', response: { id: 'resp_fixture', model: 'fixed', created_at: 1 } },
    ];
    for (const index of [3, 1, 2, 0])
      events.push({
        type: 'response.output_item.added',
        output_index: index,
        item: {
          ...output[index]!,
          ...(index === 2
            ? { arguments: '' }
            : index === 0
              ? { encrypted_content: 'unfinished' }
              : { content: [] }),
        },
      });
    for (const [index, delta] of [
      [1, 'a'],
      [3, 'z'],
      [1, 'b'],
    ] as const)
      events.push({
        type: 'response.output_text.delta',
        output_index: index,
        content_index: 0,
        item_id: output[index]!.id!,
        delta,
      });
    events.push({
      type: 'response.function_call_arguments.delta',
      output_index: 2,
      item_id: output[2]!.id!,
      delta: '{"delta":1}',
    });
    for (const index of [2, 3, 0, 1])
      events.push({ type: 'response.output_item.done', output_index: index, item: output[index]! });
    events.push({ type: 'response.completed', response: nativeResponse(output) });
    const wire = events.map(frame).join('');
    const f = await modelFixture(() => ({
      sse: true,
      chunks: [wire.slice(0, 31), wire.slice(31, 32), wire.slice(32, 89), wire.slice(89)],
      text: '',
    }));
    try {
      const request = sealRequest({
        ...f.request,
        tools: [
          {
            canonicalName: 'counter',
            wireName: 'counter',
            version: '1',
            description: 'counter',
            inputSchema: { type: 'object', properties: { delta: { type: 'integer' } }, required: ['delta'] },
          },
        ],
      });
      const result = await stream({ ...f, request });
      const last = result.at(-1);
      expect(last).toMatchObject({ type: 'finished' });
      if (last?.type !== 'finished') throw new Error('No complete response');
      expect(last.response.continuation.outputItems.map((item) => item.value)).toEqual(output);
      expect(last.response.toolCalls).toMatchObject([{ providerCallId: 'call_native', outputIndex: 2 }]);
      expect(result.filter((event) => event.type === 'text_delta')).toEqual([
        { type: 'text_delta', requestId: request.id, index: 1, text: 'a' },
        { type: 'text_delta', requestId: request.id, index: 3, text: 'z' },
        { type: 'text_delta', requestId: request.id, index: 1, text: 'b' },
      ]);
      expect(f.requests).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  const complete = nativeResponse();
  for (const [name, text] of [
    [
      'duplicate item done',
      sseResponse(complete).replace(
        'data: {"type":"response.completed"',
        `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: textItem() })}\n\ndata: {"type":"response.completed"`,
      ),
    ],
    [
      'duplicate terminal',
      sseResponse(complete) +
        `data: ${JSON.stringify({ type: 'response.completed', response: complete })}\n\n`,
    ],
    [
      'terminal output mismatch',
      sseResponse(complete)
        .replace('"response":{"id":"resp_fixture"', '"response":{"id":"resp_other"')
        .replace('"text":"done"', '"text":"changed"'),
    ],
    [
      'illegal terminal status',
      sseResponse(complete).replace('"status":"completed","output"', '"status":"failed","output"'),
    ],
    ['malformed frame', 'data: {invalid\n\n'],
    ['missing terminal', sseResponse(complete, { truncate: true })],
    ['missing item done', sseResponse(complete, { missingDone: true })],
  ] as const)
    it(`rejects ${name} with one POST and no finished event`, async () => {
      const f = await modelFixture(() => ({ sse: true, text }));
      try {
        const events = await stream(f);
        expect(events.at(-1)).toMatchObject({ type: 'failed' });
        expect(events.filter((event) => event.type === 'failed')).toHaveLength(1);
        expect(events.some((event) => event.type === 'finished')).toBe(false);
        expect(f.requests).toHaveLength(1);
      } finally {
        await f.close();
      }
    });
});

describe('Responses codec compatibility', () => {
  it.each([false, true])(
    'uses terminal output despite missing or inconsistent items (SSE: %s)',
    async (sse) => {
      const message = { ...textItem('authoritative'), status: null };
      const response = nativeResponse([
        {
          type: 'reasoning',
          content: [{ type: 'reasoning_text', text: 'Content reasoning' }],
          status: 'in_progress',
        },
        { type: 'reasoning', reasoning_text: 'Direct reasoning' },
        { type: 'reasoning', summary: 'String summary' },
        { type: 'reasoning' },
        { type: 'gateway_extra', status: 'failed' },
        message,
      ]);
      const f = await modelFixture(() =>
        sse
          ? {
              sse: true,
              text: [
                frame({ type: 'response.output_item.added', output_index: 9, item: textItem('partial') }),
                frame({ type: 'response.output_item.done', output_index: 12, item: textItem('different') }),
                frame({ type: 'response.completed', response }),
              ].join(''),
            }
          : { response },
      );
      try {
        const model = { ...f.request.model, profileRef: 'fixture@tolerant' };
        f.registry.register({
          ...f.profile,
          revision: 'tolerant',
          codecVersion: 2,
          models: {
            [model.modelId]: {
              ...streamingCapabilities,
              responses: { ...streamingCapabilities.responses, encryptedReasoning: 'not_emitted' },
            },
          },
        });
        const { binding } = await f.gateway.describe(model);
        const request = sealRequest({
          ...f.request,
          model,
          binding,
          responses: { ...f.request.responses, binding },
        });
        const result = sse ? (await stream({ ...f, request })).at(-1) : undefined;
        if (sse) expect(result).toMatchObject({ type: 'finished' });
        const accepted =
          result?.type === 'finished' ? result.response : await f.gateway.execute(request, invocation());
        expect(accepted.content).toEqual([{ type: 'text', text: 'authoritative' }]);
        expect(accepted.continuation.outputItems.map((item) => item.value)).toEqual([message]);
        expect(modelReasoningSummary(accepted)).toBe('Content reasoning\nDirect reasoning\nString summary');
      } finally {
        await f.close();
      }
    },
  );

  async function selectV2(f: Awaited<ReturnType<typeof modelFixture>>): Promise<ModelRequest> {
    f.registry.register({ ...f.profile, revision: '2', codecVersion: 2 });
    const model = { ...f.request.model, profileRef: 'fixture@2' };
    const { binding } = await f.gateway.describe(model);
    return sealRequest({ ...f.request, model, binding, responses: { ...f.request.responses, binding } });
  }

  it.each([
    [1, false],
    [1, true],
    [2, false],
    [2, true],
  ] as const)(
    'accepts unencrypted reasoning with codec %i (SSE: %s) and replays the remaining items',
    async (codecVersion, sse) => {
      const plaintext = {
        type: 'reasoning',
        id: 'rs_plaintext',
        summary: [{ type: 'summary_text', text: 'Visible summary' }],
        content: [{ type: 'reasoning_text', text: 'private provider text' }],
      };
      const encrypted = {
        ...reasoningItem(),
        summary: [{ type: 'summary_text', text: 'Encrypted item summary' }],
      };
      const output = [textItem('Working', 'commentary'), encrypted, callItem()];
      const first = nativeResponse([plaintext, ...output]);
      const delta = frame({
        type: 'response.reasoning_summary_text.delta',
        output_index: 0,
        item_id: plaintext.id,
        summary_index: 0,
        delta: plaintext.summary[0]!.text,
      });
      const f = await modelFixture((_body, index) =>
        index === 0
          ? sse
            ? {
                sse,
                text: sseResponse(first)
                  .replace(',"encrypted_content":"partial"', '')
                  .replace(
                    'data: {"type":"response.output_item.done"',
                    delta + 'data: {"type":"response.output_item.done"',
                  ),
              }
            : { response: first }
          : { response: nativeResponse() },
      );
      try {
        const capabilities = {
          ...streamingCapabilities,
          responses: { ...streamingCapabilities.responses, encryptedReasoning: 'not_emitted' as const },
        };
        const model = { ...f.request.model, profileRef: 'fixture@optional' };
        f.registry.register({
          ...f.profile,
          revision: 'optional',
          codecVersion,
          models: { [model.modelId]: capabilities },
        });
        const { binding } = await f.gateway.describe(model);
        const request = sealRequest({
          ...f.request,
          model,
          binding,
          responses: { ...f.request.responses, binding },
          tools: [
            {
              canonicalName: 'counter',
              wireName: 'counter',
              version: '1',
              description: 'counter',
              inputSchema: { type: 'object' },
            },
          ],
        });
        let response;
        if (sse) {
          const events = await stream({ gateway: f.gateway, request });
          expect(events).toContainEqual({
            type: 'reasoning_summary_delta',
            requestId: request.id,
            text: 'Visible summary',
          });
          const last = events.at(-1);
          expect(last?.type).toBe('finished');
          if (last?.type !== 'finished') throw new Error(JSON.stringify(last));
          response = last.response;
        } else {
          response = await f.gateway.execute(request, invocation());
        }
        expect(modelReasoningSummary(response)).toBe('Visible summary\nEncrypted item summary');
        expect(response.usage).toMatchObject({ inputTokens: 20, outputTokens: 10, reasoningTokens: 2 });
        expect(response.toolCalls[0]?.outputIndex).toBe(2);
        expect(response.continuation.outputItems.map((item) => item.value)).toEqual(output);
        expect(response.continuation.outputDigest).toBe(digest(output));
        const codec = responsesCodecs.get(binding.codecId, binding.codecVersion);
        const fullInput = [
          ...request.responses.fullInput,
          ...response.continuation.outputItems.map((item) => codec.replayItem(item).input),
          { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
        ];
        const next = {
          ...request,
          responses: { ...request.responses, fullInput, fullInputDigest: digest(fullInput) },
        };
        await expect(f.gateway.execute(next, invocation())).resolves.toMatchObject({
          turnDisposition: 'final',
        });
        expect(f.requests[1]?.body.input).toEqual(fullInput);
      } finally {
        await f.close();
      }
    },
  );

  it('rejects missing encrypted_content for required providers in JSON and SSE', async () => {
    const response = nativeResponse([{ type: 'reasoning', id: 'rs_1', summary: [] }, textItem()]);
    const f = await modelFixture((_body, index) =>
      index === 0 ? { response } : { sse: true, text: sseResponse(response) },
    );
    try {
      const error = { code: 'continuation_unavailable' };
      await expect(f.gateway.execute(f.request, invocation())).rejects.toMatchObject({ error });
      expect((await stream(f)).at(-1)).toMatchObject({ type: 'failed', error });
    } finally {
      await f.close();
    }
  });

  it('normalizes only private reasoning in JSON and SSE, retaining final ciphertext, ordering and digest', async () => {
    for (const streaming of [false, true]) {
      const reasoning: ProtocolJsonObject = {
        ...reasoningItem(),
        summary: [{ type: 'summary_text', text: 'public summary' }],
        content: [{ type: 'reasoning_text', text: 'private-marker-v2' }],
        reasoning_text: 'private-marker-v2',
      };
      const output = [
        reasoning,
        textItem('working', 'commentary', 'm1'),
        callItem('counter', '{"delta":1}'),
        textItem('done', 'final_answer', 'm2'),
      ];
      const response = nativeResponse(output);
      const f = await modelFixture(() => ({
        response,
        ...(streaming ? { sse: true, text: sseResponse(response) } : {}),
      }));
      try {
        const request = await selectV2(f);
        const tools = [
          {
            canonicalName: 'counter',
            wireName: 'counter',
            version: '1',
            description: 'counter',
            inputSchema: { type: 'object', properties: { delta: { type: 'integer' } }, required: ['delta'] },
          },
        ];
        const sealed = sealRequest({ ...request, tools });
        const events = [];
        let result;
        if (streaming) {
          for await (const event of f.gateway.stream(sealed, invocation())) events.push(event);
          const last = events.at(-1);
          expect(last?.type).toBe('finished');
          if (last?.type === 'finished') result = last.response;
        } else result = await f.gateway.execute(sealed, invocation());
        expect(result).toBeDefined();
        const normalized = output.map((item) => {
          if (item.type !== 'reasoning') return item;
          const { content: _content, reasoning_text: _private, ...rest } = item;
          return rest;
        });
        expect(result!.continuation.outputItems.map((item) => item.value)).toEqual(normalized);
        expect(result!.continuation.outputDigest).toBe(digest(normalized));
        expect(result!.continuation.providerMetadata.normalization).toEqual({
          version: 2,
          removedPaths: ['output[0].content', 'output[0].reasoning_text'],
          reason: 'private_reasoning_excluded',
        });
        expect(JSON.stringify({ result, events })).not.toContain('private-marker-v2');
        expect(result!.continuation.binding.compatibilityKey).not.toBe(f.request.binding.compatibilityKey);
        expect(
          responsesCodecs.get('saturn-responses', 2).replayItem(result!.continuation.outputItems[0]!).input,
        ).toEqual(normalized[0]);
        expect(f.requests[0]!.body.input).toEqual(sealed.responses.fullInput);
      } finally {
        await f.close();
      }
    }
  });

  it('keeps v1 rejection and rejects v2 plaintext-only and malformed private fields', async () => {
    const base = reasoningItem();
    for (const reasoning of [
      { ...base, encrypted_content: '', content: [{ type: 'reasoning_text', text: 'private' }] },
      { ...base, content: [{ type: 'output_text', text: 'not reasoning' }] },
      { ...base, reasoning_text: 12 },
    ] as ProtocolJsonObject[]) {
      const f = await modelFixture(() => ({ response: nativeResponse([reasoning, textItem()]) }));
      try {
        await expect(f.gateway.execute(await selectV2(f), invocation())).rejects.toMatchObject({
          error: { code: reasoning.encrypted_content === '' ? 'continuation_unavailable' : 'invalid_output' },
        });
      } finally {
        await f.close();
      }
    }
    const privateText = 'synthetic-private-reasoning-v1';
    const response = nativeResponse([
      { ...base, content: [{ type: 'reasoning_text', text: privateText }] },
      textItem(),
    ]);
    for (const sse of [false, true]) {
      const legacy = await modelFixture(() => ({
        response,
        ...(sse ? { sse, text: sseResponse(response) } : {}),
      }));
      try {
        const error = { code: 'unsupported_capability' };
        if (sse) {
          const events = await stream(legacy);
          expect(events.at(-1)).toMatchObject({ type: 'failed', error });
          expect(events.some((event) => event.type === 'finished')).toBe(false);
          expect(JSON.stringify(events)).not.toContain(privateText);
        } else {
          await expect(legacy.gateway.execute(legacy.request, invocation())).rejects.toMatchObject({ error });
        }
        expect(legacy.requests).toHaveLength(1);
      } finally {
        await legacy.close();
      }
    }
  });

  it('streams visible text before the terminal frame and excludes private reasoning delta events', async () => {
    const response = nativeResponse([
      { ...reasoningItem(), content: [{ type: 'reasoning_text', text: 'private-stream-marker' }] },
      textItem('visible'),
    ]);
    const wire = sseResponse(response).replace(
      'data: {"type":"response.output_text.delta"',
      'data: {"type":"response.reasoning_text.delta","output_index":0,"delta":"private-stream-marker"}\n\n' +
        'data: {"type":"response.output_text.delta"',
    );
    const split = wire.indexOf('data: {"type":"response.output_item.done","output_index":1');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      release();
    }, 2000);
    async function* chunks() {
      yield wire.slice(0, split);
      await gate;
      yield wire.slice(split);
    }
    const f = await modelFixture(() => ({ sse: true, chunks: chunks() }));
    try {
      const events = [];
      for await (const event of f.gateway.stream(await selectV2(f), invocation())) {
        if (event.type === 'text_delta') {
          expect(timedOut).toBe(false);
          release();
        }
        events.push(event);
      }
      expect(events.at(-1)?.type).toBe('finished');
      expect(JSON.stringify(events)).not.toContain('private-stream-marker');
    } finally {
      clearTimeout(timer);
      release();
      await f.close();
    }
  });
});

for (const [name, reply, code] of [
  [
    'HTTP retry-after',
    {
      status: 429,
      text: '{"error":{"message":"Authorization: test-only-key private stack"}}',
      headers: { 'retry-after': '0.25' },
    },
    'rate_limit',
  ],
  ['malformed error JSON', { status: 503, text: '{"error":null}' }, 'provider_internal'],
  ['invalid JSON', { text: '{"Authorization":"test-only-key"' }, 'protocol'],
  ['illegal terminal', { response: nativeResponse(undefined, { status: 'queued' }) }, 'invalid_output'],
  [
    'unknown incomplete reason',
    {
      response: nativeResponse(undefined, {
        status: 'incomplete',
        incomplete_details: { reason: 'unknown' },
      }),
    },
    'invalid_output',
  ],
  [
    'missing incomplete reason',
    { response: nativeResponse(undefined, { status: 'incomplete' }) },
    'invalid_output',
  ],
  [
    'invalid usage',
    {
      response: nativeResponse(undefined, {
        usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 2 } },
      }),
    },
    'invalid_output',
  ],
  ['reflected credential', { response: nativeResponse([textItem('test-only-key')]) }, 'invalid_output'],
] as const)
  it(`returns a safe structured failure for ${name}, without an SDK retry`, async () => {
    const f = await modelFixture(() => reply);
    try {
      const message =
        name === 'HTTP retry-after'
          ? 'HTTP 429 · Authorization: [REDACTED] private stack'
          : `Model request failed: ${code}`;
      await expect(f.gateway.execute(f.request, invocation())).rejects.toMatchObject({
        error: { code, message },
      });
      const events = await stream(f);
      expect(events.at(-1)).toMatchObject({ type: 'failed', error: { code, message } });
      expect(JSON.stringify(events.at(-1))).not.toContain('test-only-key');
      expect(f.requests).toHaveLength(2);
      if (name === 'HTTP retry-after') expect(events.at(-1)).toMatchObject({ error: { retryAfterMs: 250 } });
    } finally {
      await f.close();
    }
  });

it('does not follow an HTTP redirect to a second model POST', async () => {
  const f = await modelFixture(() => ({
    status: 307,
    headers: { location: '/custom/v1/responses' },
    text: '',
  }));
  try {
    await expect(f.gateway.execute(f.request, invocation())).rejects.toMatchObject({
      error: { code: 'transport' },
    });
    expect(f.requests).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('rejects a disconnected SSE body after provisional text without accepting an assistant', async () => {
  const prefix = sseResponse(nativeResponse([textItem('provisional')]), { truncate: true });
  const f = await modelFixture(() => ({ sse: true, chunks: [prefix], disconnect: true }));
  try {
    const events = await stream(f);
    expect(events.at(-1)).toMatchObject({ type: 'failed' });
    expect(events.some((event) => event.type === 'finished')).toBe(false);
    expect(f.requests).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it.each(['UND_ERR_CONNECT_TIMEOUT', 'ECONNRESET'])(
  'retains %s as a retryable transport failure',
  async (code) => {
    const f = await modelFixture(() => ({ response: nativeResponse() }));
    try {
      const transport: typeof fetch = async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
      };
      const gateway = createModelGateway(f.registry, { resolve: async () => 'test-key' }, transport);
      await expect(gateway.execute(f.request, invocation())).rejects.toMatchObject({
        error: { code: 'transport', retryable: true, details: { underlyingCode: code } },
      });
    } finally {
      await f.close();
    }
  },
);

it('requires the declared native phase capability and accepts the corrected declaration', async () => {
  const f = await modelFixture(() => ({ response: nativeResponse([textItem('OK')]) }));
  try {
    f.registry.register({
      ...f.profile,
      revision: 'phase-disabled',
      models: {
        fixed: {
          ...f.profile.models.fixed!,
          responses: { ...f.profile.models.fixed!.responses, assistantPhase: 'not_emitted' },
        },
      },
    });
    const model = { ...f.request.model, profileRef: 'fixture@phase-disabled' };
    const { binding } = await f.gateway.describe(model);
    await expect(
      f.gateway.execute(
        sealRequest({ ...f.request, model, binding, responses: { ...f.request.responses, binding } }),
        invocation(),
      ),
    ).rejects.toMatchObject({ error: { code: 'unsupported_capability' } });
    expect(await f.gateway.execute(f.request, invocation())).toMatchObject({
      turnDisposition: 'final',
      content: [{ type: 'text', text: 'OK' }],
    });
    expect(f.requests).toHaveLength(2);
  } finally {
    await f.close();
  }
});

it.each(['application/json', 'text/event-stream'])(
  'rejects a local %s response over the 32 MiB capture limit',
  async (contentType) => {
    const f = await modelFixture(() => ({
      text:
        contentType === 'text/event-stream'
          ? (':' + ' '.repeat(64 * 1024 - 3) + '\n\n').repeat(513)
          : ' '.repeat(32 * 1024 * 1024 + 1),
      headers: { 'content-type': contentType },
    }));
    try {
      const options = { ...invocation(), timeoutMs: 10000 };
      const error = { code: 'native_capture_limit', retryable: false };
      if (contentType === 'text/event-stream') {
        const events = await stream(f, options);
        expect(events.at(-1)).toMatchObject({ type: 'failed', error });
        expect(events.filter((event) => event.type === 'failed')).toHaveLength(1);
        expect(events.some((event) => event.type === 'finished')).toBe(false);
      } else {
        await expect(f.gateway.execute(f.request, options)).rejects.toMatchObject({ error });
      }
      expect(f.requests).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
  15000,
);
