import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT_PREFIX, modelConfiguration } from '@saturn-universe/core';
import type {
  ModelRequest,
  ModelStreamEvent,
  ProviderProfile,
  ResponsesInputItem,
} from '@saturn-universe/core';
import { createModelGateway, digest, ProviderRegistry } from './index.js';
import type { SdkProtocol } from './sdk-messages.js';

const apiKey = 'fixture-secret';
const modelIds = {
  'openai-chat': 'chat-fixture',
  anthropic: 'claude-sonnet-4-20250514',
  gemini: 'gemini-2.5-flash',
} as const;
const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
const geminiUsage = { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 };
const args = { city: 'Shanghai' };
const toolResult = { kind: 'success', value: 'Sunny' };
const tools = [
  {
    canonicalName: 'weather.lookup',
    wireName: 'weather',
    version: '1',
    description: 'Get the weather',
    inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
] as const;
const user: ResponsesInputItem = {
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text: 'Weather?' }],
};
const resultText = 'Sunny in Shanghai.';
const anthropicMessageStart = {
  type: 'message_start',
  message: {
    id: 'anthropic-1',
    model: modelIds.anthropic,
    type: 'message',
    role: 'assistant',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 0 },
  },
};

function sse(response: ServerResponse, values: readonly object[]) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(sseFrames(values) + 'data: [DONE]\n\n');
}

function sseFrames(values: readonly object[]) {
  return values.map((value) => `data: ${JSON.stringify(value)}\n\n`).join('');
}

function chatStream(response: ServerResponse) {
  function chunk(delta: object, finish_reason: string | null = null, extras = {}) {
    return {
      id: 'chat-1',
      model: modelIds['openai-chat'],
      choices: [{ index: 0, delta, finish_reason }],
      ...extras,
    };
  }
  sse(response, [
    chunk({ role: 'assistant', reasoning_content: 'Check the weather.' }),
    chunk({ content: 'Checking.' }),
    chunk({
      tool_calls: [
        {
          index: 0,
          id: 'call-weather',
          type: 'function',
          function: { name: 'weather', arguments: '{"city":' },
        },
      ],
    }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"Shanghai"}' } }] }),
    chunk({}, 'tool_calls', { usage }),
  ]);
}

function anthropicStream(response: ServerResponse) {
  const start = (index: number, content_block: object) => ({
    type: 'content_block_start',
    index,
    content_block,
  });
  const delta = (index: number, delta: object) => ({ type: 'content_block_delta', index, delta });
  const stop = (index: number) => ({ type: 'content_block_stop', index });
  sse(response, [
    anthropicMessageStart,
    start(0, { type: 'thinking', thinking: '', signature: '' }),
    delta(0, { type: 'thinking_delta', thinking: 'Check the weather.' }),
    delta(0, { type: 'signature_delta', signature: 'signed-thought' }),
    stop(0),
    start(1, { type: 'text', text: '' }),
    delta(1, { type: 'text_delta', text: 'Checking.' }),
    stop(1),
    start(2, { type: 'fallback', from: { model: 'overloaded-model' }, to: { model: modelIds.anthropic } }),
    stop(2),
    start(3, { type: 'tool_use', id: 'call-weather', name: 'weather', input: {} }),
    delta(3, { type: 'input_json_delta', partial_json: JSON.stringify(args) }),
    stop(3),
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 8 },
    },
    { type: 'message_stop' },
  ]);
}

function geminiStream(response: ServerResponse) {
  sse(response, [
    {
      responseId: 'gemini-1',
      candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'Check the weather.' }] } }],
    },
    {
      candidates: [{ content: { role: 'model', parts: [{ text: 'Checking.' }] } }],
    },
    {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ functionCall: { name: 'weather', args }, thoughtSignature: 'gemini-signature' }],
          },
          finishReason: 'STOP',
          groundingMetadata: {
            groundingChunks: [{ web: { uri: 'https://source.example/weather', title: 'Weather report' } }],
          },
        },
      ],
      usageMetadata: geminiUsage,
    },
  ]);
}

const responses = {
  'openai-chat': {
    stream: chatStream,
    text: {
      id: 'chat-2',
      choices: [{ index: 0, message: { role: 'assistant', content: resultText }, finish_reason: 'stop' }],
      usage,
    },
  },
  anthropic: {
    stream: anthropicStream,
    text: {
      id: 'anthropic-2',
      model: modelIds.anthropic,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: resultText }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 8 },
    },
  },
  gemini: {
    stream: geminiStream,
    text: {
      responseId: 'gemini-2',
      candidates: [{ content: { role: 'model', parts: [{ text: resultText }] }, finishReason: 'STOP' }],
      usageMetadata: geminiUsage,
    },
  },
};

async function mockServer(
  handler: (request: IncomingMessage, response: ServerResponse, index: number) => void,
) {
  const requests: { path: string | undefined; headers: IncomingMessage['headers']; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    const body: unknown = JSON.parse(await text(request));
    const index = requests.push({ path: request.url, headers: request.headers, body }) - 1;
    handler(request, response, index);
  });
  // Windows can allocate ephemeral ports (e.g. 6666) that fetch rejects before connecting.
  for (let attempt = 1; ; attempt++) {
    try {
      server.listen(process.platform === 'win32' ? randomInt(49152, 65536) : 0, '127.0.0.1');
      await once(server, 'listening');
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error;
    }
  }
  return {
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    [Symbol.asyncDispose]: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

async function fixture(
  protocol: SdkProtocol,
  baseURL: string,
  supportedEfforts: readonly string[] = ['low'],
  requestedEffort = 'low',
  transport?: typeof fetch,
  modelId: string = modelIds[protocol],
  promptCache?: ProviderProfile['promptCache'],
  policy: { reasoningTieBreak?: 'higher' | 'lower'; thinkingBudgets?: Record<string, number> } = {},
) {
  const model = { providerId: 'fixture', modelId, profileRef: 'fixture@1' };
  const registry = new ProviderRegistry();
  const profile: ProviderProfile = {
    id: 'fixture',
    revision: '1',
    protocol,
    baseURL,
    ...(promptCache !== undefined ? { promptCache } : {}),
    apiKeyRef: 'secret',
    headers: { 'x-custom': { kind: 'literal', value: 'saturn' } },
    credentialScopeRef: 'secret',
    codecId: 'saturn-responses',
    codecVersion: 2,
    models: {
      [model.modelId]: {
        contextWindow: 32768,
        maxOutputTokens: 16384,
        tools: true,
        parallelToolCalls: false,
        structuredOutput: true,
        streaming: true,
        images: true,
        files: false,
        responses: {
          store: 'unsupported',
          encryptedReasoning: 'not_emitted',
          encryptedContentInclude: 'not_needed',
          assistantPhase: 'not_emitted',
          reasoningModel: true,
          reasoningEfforts: supportedEfforts,
          ...policy,
          reasoningSummary: false,
          reasoningContexts: [],
          instructionPlacement: 'instructions',
          parallelToolCallsParameter: false,
          truncation: 'unsupported',
          metadataParameter: false,
        },
      },
    },
  };
  registry.register(profile);
  const gateway = createModelGateway(registry, { resolve: async () => apiKey }, transport);
  const { binding } = await gateway.describe(model);
  const instructions = 'Answer with local weather.';
  const reasoning = { effort: requestedEffort };
  const makeRequest = (
    fullInput: readonly ResponsesInputItem[] = [user],
    output: ModelRequest['output'] = { kind: 'text' },
  ): ModelRequest => ({
    id: 'request' as ModelRequest['id'],
    callGroupId: 'group',
    attempt: 1,
    agentSessionId: 'agent' as ModelRequest['agentSessionId'],
    runId: 'run' as ModelRequest['runId'],
    turnId: 'turn' as ModelRequest['turnId'],
    model,
    binding,
    messages: [],
    responses: {
      version: 1,
      binding,
      epochId: 'epoch',
      decision: { kind: 'new' },
      instructions,
      fullInput,
      fullInputDigest: digest(fullInput),
      replaySources: [],
      transport: { kind: 'local_replay' },
      configurationDigest: digest(
        modelConfiguration({ binding, instructions, placement: 'instructions', tools, output, reasoning }),
      ),
    },
    responsesOptions: { storage: 'local_stateless', reasoning },
    tools,
    output,
    maxOutputTokens: 4096,
    budget: { estimatedInputTokens: 12, reservedTotalTokens: 4108, accuracy: 'conservative_estimate' },
    context: { surfaceSeq: 0, selectedMessageIds: [], assemblyHash: 'assembly', providerVersions: {} },
  });
  return { gateway, makeRequest, options: { signal: new AbortController().signal, timeoutMs: 3000 } };
}

it.each(['openai-chat', 'anthropic'] as const)(
  'gates %s cache fields on a compatible endpoint and keeps streaming and generate in sync',
  async (protocol) => {
    await using server = await mockServer((_request, response, index) => {
      if (index === 1) {
        responses[protocol].stream(response);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify(
          protocol === 'anthropic'
            ? {
                ...responses.anthropic.text,
                usage: {
                  ...responses.anthropic.text.usage,
                  cache_read_input_tokens: 10,
                  cache_creation_input_tokens: 7,
                },
              }
            : responses[protocol].text,
        ),
      );
    });
    const plain = await fixture(protocol, server.baseURL);
    await plain.gateway.generate(plain.makeRequest(), plain.options);
    const enabled = await fixture(
      protocol,
      server.baseURL,
      ['low'],
      'low',
      undefined,
      modelIds[protocol],
      true,
    );
    const events: ModelStreamEvent[] = [];
    for await (const event of enabled.gateway.stream(enabled.makeRequest(), enabled.options))
      events.push(event);
    expect(events.some((event) => event.type === 'failed')).toBe(false);
    const result = await enabled.gateway.generate(enabled.makeRequest(), enabled.options);
    const cacheField = protocol === 'openai-chat' ? 'prompt_cache_key' : 'cache_control';
    expect(server.requests[0]?.body).not.toHaveProperty(cacheField);
    const cache = protocol === 'openai-chat' ? 'agent' : { type: 'ephemeral' };
    expect(server.requests[1]?.body).toHaveProperty(cacheField, cache);
    expect(server.requests[2]?.body).toHaveProperty(cacheField, cache);
    if (protocol === 'anthropic')
      expect(result.usage).toMatchObject({
        inputTokens: 29,
        cachedInputTokens: 10,
        cacheWriteInputTokens: 7,
      });
  },
);

it.each([
  [{}, 'high', 8192, 12000],
  [{ reasoningTieBreak: 'lower' }, 'low', 1024, 12000],
  [{ thinkingBudgets: { high: 6144 } }, 'high', 6144, 12000],
  [{ thinkingBudgets: { high: 6144 } }, 'high', 3840, 4096],
  [{}, 'high', 1024, 1100],
] as const)(
  'maps an Anthropic gateway tie with %j to %s and sends %i thinking tokens',
  async (policy, effort, budgetTokens, limit) => {
    await using server = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(responses.anthropic.text));
    });
    const { gateway, makeRequest, options } = await fixture(
      'anthropic',
      server.baseURL,
      ['low', 'high', 'max'],
      'medium',
      undefined,
      'glm-5.3-flash',
      undefined,
      policy,
    );
    const request = makeRequest();
    const result = await gateway.generate(
      {
        ...request,
        maxOutputTokens: limit,
        budget: { ...request.budget, reservedTotalTokens: limit + 12 },
      },
      options,
    );
    expect(server.requests[0]?.body).toMatchObject({
      thinking: { type: 'enabled', budget_tokens: budgetTokens },
      max_tokens: limit,
    });
    expect(result.continuation.providerMetadata.reasoning).toEqual({ effort, budgetTokens });
  },
);

it('rejects a thinking budget without room for an answer before sending', async () => {
  const transport = vi.fn<typeof fetch>();
  const { gateway, makeRequest, options } = await fixture(
    'anthropic',
    'https://gateway.example/v1',
    ['low', 'high', 'max'],
    'medium',
    transport,
    'glm-5.3-flash',
  );
  const request = makeRequest();
  await expect(
    gateway.generate(
      {
        ...request,
        maxOutputTokens: 1024,
        budget: { ...request.budget, reservedTotalTokens: 1036 },
      },
      options,
    ),
  ).rejects.toMatchObject({ error: { code: 'unsupported_capability' } });
  expect(transport).not.toHaveBeenCalled();
});

it('marks the final Anthropic message block for a discovered compatible endpoint', async () => {
  await using server = await mockServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(responses.anthropic.text));
  });
  const { gateway, makeRequest, options } = await fixture(
    'anthropic',
    server.baseURL,
    ['low'],
    'low',
    undefined,
    modelIds.anthropic,
    'anthropic-messages',
  );
  await gateway.generate(makeRequest(), options);
  expect(server.requests[0]?.body).not.toHaveProperty('cache_control');
  expect(server.requests[0]?.body).toHaveProperty('system.0.cache_control', {
    type: 'ephemeral',
  });
  expect(server.requests[0]?.body).toHaveProperty('messages.0.content.0.cache_control', {
    type: 'ephemeral',
  });
});

it.each([
  'https://api.openkodo.ai/v1',
  'https://api.commandcode.ai/provider/v1',
  'https://amr-link.open-design.ai/v1',
])('keeps subscription cache signals stable across turns at %s', async (baseURL) => {
  for (const protocol of ['openai-chat', 'anthropic'] as const) {
    const sent: { headers: Headers; body: unknown }[] = [];
    const chat = protocol === 'openai-chat';
    const transport: typeof fetch = async (url, init) => {
      expect(String(url)).toBe(baseURL + (chat ? '/chat/completions' : '/messages'));
      sent.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return Response.json(
        chat
          ? {
              ...responses['openai-chat'].text,
              usage: { ...usage, prompt_tokens_details: { cached_tokens: 10 } },
            }
          : {
              ...responses.anthropic.text,
              usage: { ...responses.anthropic.text.usage, cache_read_input_tokens: 10 },
            },
      );
    };
    const { gateway, makeRequest, options } = await fixture(
      protocol,
      baseURL,
      undefined,
      undefined,
      transport,
    );
    await gateway.generate(makeRequest(), options);
    const next = makeRequest([
      user,
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sunny.' }] },
      user,
    ]);
    const result = await gateway.generate(next, options);
    expect(result.usage?.cachedInputTokens).toBe(10);
    await gateway.generate(next, { ...options, promptCacheOnly: true });
    const disabled = await fixture(protocol, baseURL, undefined, undefined, transport, undefined, false);
    await disabled.gateway.generate(disabled.makeRequest(), disabled.options);
    expect(sent).toHaveLength(4);
    for (const [index, { headers, body }] of sent.entries()) {
      expect(headers.get(chat ? 'authorization' : 'x-api-key')).toBe(chat ? 'Bearer ' + apiKey : apiKey);
      expect(headers.get('session_id')).toBe(index < 2 ? 'agent' : null);
      expect(headers.get('conversation_id')).toBe(index < 2 ? 'agent' : null);
      if (index === 3) {
        expect(body).not.toHaveProperty(chat ? 'prompt_cache_key' : 'system.0.cache_control');
      } else if (chat) {
        expect(body).toHaveProperty('prompt_cache_key', 'agent');
      } else {
        expect(headers.get('anthropic-version')).toBeTruthy();
        expect(body).toHaveProperty('system.0.cache_control.type', 'ephemeral');
        expect(body).toHaveProperty(
          'messages.' + (index === 0 ? 0 : 2) + '.content.0.cache_control.type',
          'ephemeral',
        );
      }
    }
  }
});

it.each(['inference/go/openai', 'zen/go'])('keeps the OpenCode Go session stable on %s', async (route) => {
  const sent: Headers[] = [];
  const transport: typeof fetch = async (_input, init) => {
    sent.push(new Headers(init?.headers));
    return Response.json(responses['openai-chat'].text);
  };
  const { gateway, makeRequest, options } = await fixture(
    'openai-chat',
    `https://opencode.ai/${route}/v1`,
    undefined,
    undefined,
    transport,
  );
  const first = makeRequest();
  const next = { ...makeRequest(), agentSessionId: 'other-agent' as ModelRequest['agentSessionId'] };
  await gateway.generate(first, options);
  await gateway.generate({ ...first, attempt: 2 }, { ...options, promptCacheOnly: true });
  await gateway.generate(next, options);
  expect(sent.map((headers) => headers.get('x-opencode-session'))).toEqual([
    first.agentSessionId,
    first.agentSessionId,
    next.agentSessionId,
  ]);
  expect(sent.map((headers) => headers.get('user-agent'))).toEqual([
    expect.stringMatching(/^saturn\//),
    expect.stringMatching(/^saturn\//),
    expect.stringMatching(/^saturn\//),
  ]);
});

it.each([
  { name: 'unlisted', raw: '{}', toolName: 'unlisted', arguments: { kind: 'json', value: {} } },
  {
    name: 'weather',
    raw: '{"city":',
    toolName: 'weather.lookup',
    arguments: { kind: 'invalid', raw: '{"city":' },
  },
])('preserves the invalid $name call in JSON and streamed chat responses', async (sample) => {
  const call = { id: 'call-1', type: 'function', function: { name: sample.name, arguments: sample.raw } };
  await using server = await mockServer((_request, response, index) => {
    if (index === 0) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'chat-1',
          usage,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: null, tool_calls: [call] },
              finish_reason: 'tool_calls',
            },
          ],
        }),
      );
    } else {
      sse(response, [
        {
          id: 'chat-1',
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: null }],
        },
        { id: 'chat-1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage },
      ]);
    }
  });
  const { gateway, makeRequest, options } = await fixture('openai-chat', server.baseURL);
  const expected = {
    turnDisposition: 'tool_calls',
    toolCalls: [{ providerCallId: call.id, toolName: sample.toolName, arguments: sample.arguments }],
    continuation: {
      outputItems: [{ kind: 'function_call', value: { call_id: call.id, arguments: sample.raw } }],
    },
  };
  expect(await gateway.execute(makeRequest(), options)).toMatchObject(expected);
  const events: ModelStreamEvent[] = [];
  for await (const event of gateway.stream(makeRequest(), options)) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: 'finished', response: expected });
});

it.each(['socket disconnect', 'EOF without a finish frame'] as const)(
  'preserves partial chat progress without accepting a tool call after %s',
  async (ending) => {
    const partialText = 'Checking the weather.';
    const fragment = JSON.stringify(args);
    const frames = sseFrames([
      {
        id: 'interrupted-chat',
        choices: [{ index: 0, delta: { role: 'assistant', content: partialText }, finish_reason: null }],
      },
      {
        id: 'interrupted-chat',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'unfinished-call',
                  type: 'function',
                  function: { name: 'weather', arguments: fragment },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
    ]);
    let disconnect: (() => void) | undefined;
    await using server = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      disconnect = () => response.destroy();
      if (ending === 'socket disconnect') response.write(frames);
      else response.end(frames);
    });
    const { gateway, makeRequest, options } = await fixture('openai-chat', server.baseURL);
    const events: ModelStreamEvent[] = [];
    for await (const event of gateway.stream(makeRequest(), options)) {
      events.push(event);
      // Wait until the client observed the arguments before dropping the connection.
      if (ending === 'socket disconnect' && event.type === 'activity' && event.stage === 'tool-input-delta')
        disconnect?.();
    }
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', text: partialText }));
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'activity', stage: 'tool-input-delta', bytes: fragment.length }),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'failed',
      error: {
        ...(ending === 'socket disconnect'
          ? { code: 'transport', retryable: true, outcomeUnknown: true }
          : { code: 'protocol', retryable: false }),
        details: { phase: 'stream_idle' },
      },
    });
    expect(
      events.filter(({ type }) => type === 'finished' || type === 'tool_delta' || type === 'usage'),
    ).toEqual([]);
    expect(server.requests).toHaveLength(1);
  },
);

it.each([
  { type: 'file', part: { inlineData: { mimeType: 'image/png', data: 'YQ==' } } },
  { type: 'reasoning-file', part: { thought: true, inlineData: { mimeType: 'image/png', data: 'YQ==' } } },
])('reports the unsupported SDK part type $type without publishing tool calls', async ({ type, part }) => {
  const candidate = {
    content: {
      role: 'model',
      parts: [{ functionCall: { name: 'weather', args } }, part],
    },
    finishReason: 'STOP',
  };
  const body = { ...responses.gemini.text, candidates: [candidate] };
  const expected = {
    code: 'unsupported_item',
    retryable: false,
    message: `Unsupported SDK response part: part.type=${type}`,
  };
  await using server = await mockServer((_request, response, index) => {
    if (index) sse(response, [body]);
    else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    }
  });
  const { gateway, makeRequest, options } = await fixture('gemini', server.baseURL);
  await expect(gateway.execute(makeRequest(), options)).rejects.toMatchObject({ error: expected });
  // The adapter exposes provisional activity only. Call deltas become executable after a finished response.
  const events: ModelStreamEvent[] = [];
  for await (const event of gateway.stream(makeRequest(), options)) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: 'failed', error: expected });
  expect(events.filter(({ type }) => type === 'finished' || type === 'tool_delta')).toEqual([]);
});

it('rejects an Anthropic provider-executed call that names a local tool', async () => {
  const call = {
    type: 'mcp_tool_use',
    id: 'server-weather',
    name: 'weather',
    input: args,
    server_name: 'private-' + apiKey,
  };
  await using server = await mockServer((_request, response, index) => {
    if (index) {
      sse(response, [
        anthropicMessageStart,
        { type: 'content_block_start', index: 0, content_block: { ...call, input: {} } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 8 },
        },
        { type: 'message_stop' },
      ]);
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ...responses.anthropic.text, content: [call] }));
    }
  });
  const { gateway, makeRequest, options } = await fixture('anthropic', server.baseURL);
  const expected = {
    code: 'unsupported_item',
    retryable: false,
    message: 'Unsupported SDK response part: part.type=tool-call (providerExecuted=true)',
  };
  await expect(gateway.execute(makeRequest(), options)).rejects.toMatchObject({ error: expected });
  const events: ModelStreamEvent[] = [];
  for await (const event of gateway.stream(makeRequest(), options)) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: 'failed', error: expected });
  expect(events.filter(({ type }) => type === 'finished' || type === 'tool_delta')).toEqual([]);
  expect(JSON.stringify(events)).not.toContain(apiKey);
});

it('maps unsupported chat effort and preserves reasoning across successive tool calls', async () => {
  await using server = await mockServer((_request, response, index) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        ...responses['openai-chat'].text,
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              ...(index === 0 ? { reasoning: 'First thought' } : { reasoning_content: 'Next thought' }),
              tool_calls: [
                {
                  id: 'weather-' + index,
                  type: 'function',
                  function: { name: 'weather', arguments: JSON.stringify(args) },
                },
              ],
            },
          },
        ],
      }),
    );
  });
  const { gateway, makeRequest, options } = await fixture(
    'openai-chat',
    server.baseURL,
    ['max', 'high', 'low'],
    'medium',
  );
  const fullInput: ResponsesInputItem[] = [user];
  for (let i = 0; i < 3; i++) {
    const response = await gateway.execute(makeRequest(fullInput), options);
    const call = response.toolCalls[0]!;
    fullInput.push(...response.continuation.outputItems.map((item) => item.value as ResponsesInputItem), {
      type: 'function_call_output',
      call_id: call.providerCallId,
      output: JSON.stringify(toolResult),
    });
  }
  expect(server.requests.map((request) => request.body)).toMatchObject(
    Array.from({ length: 3 }, () => ({ reasoning_effort: 'low' })),
  );
  expect(server.requests[2]?.body).toMatchObject({
    messages: [
      { role: 'system' },
      { role: 'user' },
      { role: 'assistant', reasoning_content: 'First thought', tool_calls: [{ id: 'weather-0' }] },
      { role: 'tool', tool_call_id: 'weather-0' },
      { role: 'assistant', reasoning_content: 'Next thought', tool_calls: [{ id: 'weather-1' }] },
      { role: 'tool', tool_call_id: 'weather-1' },
    ],
  });
});

it('preserves the outgoing Chat Completions message prefix when background is appended', async () => {
  await using server = await mockServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(responses['openai-chat'].text));
  });
  const { gateway, makeRequest, options } = await fixture('openai-chat', server.baseURL);
  const firstUpdate = BACKGROUND_CONTEXT_PREFIX + 'Initial plugin summary';
  const nextUpdate = BACKGROUND_CONTEXT_PREFIX + 'Updated plugin summary';
  const firstInput: ResponsesInputItem[] = [
    user,
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: firstUpdate }] },
  ];
  const first = await gateway.generate(makeRequest(firstInput), options);
  await gateway.generate(
    makeRequest([
      ...firstInput,
      ...first.continuation.outputItems.map(({ value }) => value as ResponsesInputItem),
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What about tomorrow?' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: nextUpdate }] },
    ]),
    options,
  );
  const firstMessages = [
    { role: 'system', content: 'Answer with local weather.' },
    { role: 'user', content: 'Weather?' },
    { role: 'user', content: firstUpdate },
  ];
  expect(server.requests[0]?.body).toMatchObject({ messages: firstMessages });
  expect(server.requests[1]).toMatchObject({
    path: '/v1/chat/completions',
    body: {
      messages: [
        ...firstMessages,
        { role: 'assistant', content: resultText },
        { role: 'user', content: 'What about tomorrow?' },
        { role: 'user', content: nextUpdate },
      ],
    },
  });
});

describe.each(['openai-chat', 'anthropic', 'gemini'] as const)('%s adapter over HTTP', (protocol) => {
  it('classifies context overflow and tool rejection with safe diagnostics', async () => {
    const providerError = {
      code: 'InvalidParameter',
      message: 'maximum context length exceeded at https://relay.example for ' + apiKey,
    };
    await using server = await mockServer((_request, response, index) => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          error: index === 0 ? providerError : { message: 'This model does not support tools.' },
        }),
      );
    });
    const { gateway, makeRequest, options } = await fixture(protocol, server.baseURL);
    await expect(gateway.execute(makeRequest(), options)).rejects.toMatchObject({
      error: {
        code: 'context_overflow',
        retryable: true,
        message: 'HTTP 400 · InvalidParameter · maximum context length exceeded at [REDACTED] for [REDACTED]',
      },
    });
    const events: ModelStreamEvent[] = [];
    for await (const event of gateway.stream(makeRequest(), options)) events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: 'failed',
      error: {
        code: 'unsupported_capability',
        message: expect.stringContaining('HTTP 400 · This model does not support tools.'),
      },
    });
    expect(server.requests).toHaveLength(2);
  });

  it('recognizes an overflow error sent inside an SSE response', async () => {
    const message = 'The input is too long. Rejected key ' + apiKey;
    const error =
      protocol === 'gemini'
        ? { error: { code: 400, status: 'INVALID_ARGUMENT', message } }
        : protocol === 'anthropic'
          ? { type: 'error', error: { type: 'invalid_request_error', message } }
          : { error: { type: 'invalid_request_error', message } };
    await using server = await mockServer((_request, response) => sse(response, [error]));
    const { gateway, makeRequest, options } = await fixture(protocol, server.baseURL);
    const events: ModelStreamEvent[] = [];
    for await (const event of gateway.stream(makeRequest(), options)) events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: 'failed',
      error: { code: 'context_overflow', retryable: true },
    });
    expect(JSON.stringify(events)).not.toContain(apiKey);
  });

  it('streams reasoning, text and tools then replays tool results for a non-streaming completion', async () => {
    await using server = await mockServer((_request, response, index) => {
      if (!index) responses[protocol].stream(response);
      else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(responses[protocol].text));
      }
    });
    const { gateway, makeRequest, options } = await fixture(protocol, server.baseURL);
    const events: ModelStreamEvent[] = [];
    for await (const event of gateway.stream(makeRequest(), options)) events.push(event);
    expect(events.find((event) => event.type === 'failed')).toBeUndefined();
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'reasoning_summary_delta', text: 'Check the weather.' }),
    );
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', text: 'Checking.' }));
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool_delta', fragment: JSON.stringify(args) }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'usage',
        usage: expect.objectContaining({ inputTokens: 12, outputTokens: 8, accuracy: 'reported' }),
      }),
    );
    const finished = events.at(-1);
    if (finished?.type !== 'finished') throw new Error('Expected streamed response');
    expect(finished.response).toMatchObject({
      turnDisposition: 'tool_calls',
      finishReason: 'tool_calls',
      continuation: { protocol, capture: { source: 'sdk', complete: true } },
      toolCalls: [{ toolName: 'weather.lookup', arguments: { kind: 'json', value: args } }],
    });
    expect(finished.response.continuation.outputItems.map(({ kind }) => kind)).toEqual([
      'reasoning',
      'message',
      'function_call',
    ]);
    const call = finished.response.toolCalls[0]!;
    const followUp = makeRequest([
      user,
      ...finished.response.continuation.outputItems.map((item) => item.value as ResponsesInputItem),
      { type: 'function_call_output', call_id: call.providerCallId, output: JSON.stringify(toolResult) },
    ]);
    expect(await gateway.generate(followUp, options)).toMatchObject({
      turnDisposition: 'final',
      finishReason: 'stop',
      content: [{ type: 'text', text: resultText }],
    });
    expect(server.requests).toHaveLength(2);
    const [first, replay] = server.requests;
    expect(first!.headers['x-custom']).toBe('saturn');
    for (const { headers } of server.requests) {
      expect(headers['user-agent']).toMatch(/^saturn\//);
      expect(headers['x-opencode-session']).toBeUndefined();
    }
    switch (protocol) {
      case 'openai-chat':
        expect(first).toMatchObject({
          path: '/v1/chat/completions',
          headers: { authorization: 'Bearer ' + apiKey },
          body: {
            reasoning_effort: 'low',
            max_tokens: 4096,
            stream: true,
            messages: [
              { role: 'system', content: 'Answer with local weather.' },
              { role: 'user', content: 'Weather?' },
            ],
          },
        });
        expect(replay).toMatchObject({
          path: '/v1/chat/completions',
          body: {
            messages: expect.arrayContaining([
              expect.objectContaining({
                role: 'assistant',
                reasoning_content: 'Check the weather.',
                tool_calls: [
                  {
                    id: call.providerCallId,
                    type: 'function',
                    function: { name: 'weather', arguments: JSON.stringify(args) },
                  },
                ],
              }),
              { role: 'tool', tool_call_id: call.providerCallId, content: JSON.stringify(toolResult) },
            ]),
          },
        });
        break;
      case 'anthropic':
        expect(first).toMatchObject({
          path: '/v1/messages',
          headers: { 'x-api-key': apiKey },
          body: {
            max_tokens: 4096,
            thinking: { type: 'enabled', budget_tokens: 1024 },
            stream: true,
            system: [{ type: 'text', text: 'Answer with local weather.' }],
          },
        });
        expect(replay).toMatchObject({
          path: '/v1/messages',
          body: {
            messages: [
              { role: 'user' },
              {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: 'Check the weather.', signature: 'signed-thought' },
                  { type: 'text', text: 'Checking.' },
                  { type: 'tool_use', id: call.providerCallId, name: 'weather', input: args },
                ],
              },
              { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.providerCallId }] },
            ],
          },
        });
        expect(JSON.stringify(replay!.body)).toContain('Sunny');
        break;
      case 'gemini':
        expect(first).toMatchObject({
          path: '/v1/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
          headers: { 'x-goog-api-key': apiKey },
          body: {
            generationConfig: {
              maxOutputTokens: 4096,
              thinkingConfig: { includeThoughts: true, thinkingBudget: expect.any(Number) },
            },
            systemInstruction: { parts: [{ text: 'Answer with local weather.' }] },
          },
        });
        expect(replay).toMatchObject({
          path: '/v1/models/gemini-2.5-flash:generateContent',
          body: {
            contents: [
              { role: 'user' },
              {
                role: 'model',
                parts: [
                  { text: 'Checking.' },
                  { functionCall: { name: 'weather', args }, thoughtSignature: 'gemini-signature' },
                ],
              },
              {
                role: 'user',
                parts: [{ functionResponse: { name: 'weather', response: { content: toolResult } } }],
              },
            ],
          },
        });
        break;
    }
  });
});

it.each([
  ['openai-chat', modelIds['openai-chat']],
  ['anthropic', modelIds.anthropic],
  ['gemini', modelIds.gemini],
  ['gemini', 'gemini-3-flash-preview'],
] as const)('sends %s %s tool images without splitting parallel tool replies', async (protocol, modelId) => {
  await using server = await mockServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(responses[protocol].text));
  });
  const { gateway, makeRequest, options } = await fixture(
    protocol,
    server.baseURL,
    undefined,
    undefined,
    undefined,
    modelId,
  );
  const imageData = 'aW1hZ2U=';
  const imageUrl = `data:image/png;base64,${imageData}`;
  const request = makeRequest([
    user,
    ...['call-image', 'call-text'].map((call_id) => ({
      type: 'function_call',
      id: 'fc-' + call_id,
      call_id,
      name: 'weather',
      arguments: JSON.stringify(args),
      ...(modelId.startsWith('gemini-3')
        ? { provider_options: { google: { thoughtSignature: `signature-${call_id}` } } }
        : {}),
    })),
    {
      type: 'function_call_output',
      call_id: 'call-image',
      output: [
        { type: 'input_text', text: 'Radar map' },
        { type: 'input_image', image_url: imageUrl },
      ],
    },
    { type: 'function_call_output', call_id: 'call-text', output: 'Regional bulletin' },
  ]);
  await gateway.generate(request, options);
  const { body } = server.requests[0]!;
  const inlineData = { mimeType: 'image/png', data: imageData };
  if (protocol === 'openai-chat') {
    expect(body).toMatchObject({
      messages: [
        { role: 'system' },
        { role: 'user' },
        { role: 'assistant', tool_calls: [{ id: 'call-image' }, { id: 'call-text' }] },
        { role: 'tool', tool_call_id: 'call-image', content: 'Radar map' },
        { role: 'tool', tool_call_id: 'call-text', content: 'Regional bulletin' },
        {
          role: 'user',
          content: [
            { type: 'text', text: expect.stringContaining('call-image') },
            { type: 'image_url', image_url: { url: imageUrl } },
          ],
        },
      ],
    });
  } else if (protocol === 'anthropic') {
    expect(body).toMatchObject({
      messages: [
        { role: 'user' },
        { role: 'assistant' },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-image',
              content: [
                { type: 'text', text: 'Radar map' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } },
              ],
            },
            { type: 'tool_result', tool_use_id: 'call-text' },
          ],
        },
      ],
    });
  } else if (modelId.startsWith('gemini-3')) {
    expect(body).toMatchObject({
      contents: [
        { role: 'user' },
        { role: 'model' },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-image',
                response: { content: 'Radar map' },
                parts: [{ inlineData }],
              },
            },
            { functionResponse: { id: 'call-text' } },
          ],
        },
      ],
    });
  } else {
    expect(body).toMatchObject({
      contents: [
        { role: 'user' },
        { role: 'model' },
        {
          role: 'user',
          parts: [
            { functionResponse: { response: { content: 'Radar map' } } },
            { inlineData },
            { text: expect.any(String) },
            { functionResponse: { response: { content: 'Regional bulletin' } } },
          ],
        },
      ],
    });
  }
});

it('switches a silent long Chat stream to JSON on its first retry only', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const transport: typeof fetch = async (_, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
              once: true,
            });
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const { gateway, makeRequest, options } = await fixture(
      'openai-chat',
      'https://example.test/v1',
      ['low'],
      'low',
      transport,
    );
    const request = makeRequest();
    const events: ModelStreamEvent[] = [];
    const finish = (async () => {
      for await (const event of gateway.stream(
        {
          ...request,
          budget: { ...request.budget, estimatedInputTokens: 500_000, reservedTotalTokens: 504_096 },
        },
        { ...options, purpose: 'main', timeoutMs: 300_000 },
      ))
        events.push(event);
    })();
    await vi.advanceTimersByTimeAsync(120_000);
    await finish;
    expect(events.at(-1)).toMatchObject({
      type: 'failed',
      error: { code: 'timeout', retryWithoutStreaming: true, details: { timeoutKind: 'first_output' } },
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
