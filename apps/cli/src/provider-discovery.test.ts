import { describe, expect, it, vi } from 'vitest';
import { saturnUserAgent } from './version.js';
import { probeProviderEndpoint } from './provider-discovery.js';

const key = 'fixture-key';
const json = (data: unknown) => Response.json(data);

describe('provider endpoint discovery', () => {
  it.each(['go', 'zen'] as const)('reads the OpenCode %s catalog and maps model routes', async (catalog) => {
    const suffix = catalog === 'go' ? '/go' : '';
    const baseUrl = 'https://opencode.ai/inference' + suffix;
    const modelsUrl = 'https://opencode.ai/zen' + suffix + '/v1/models';
    const api = {
      'chat-completions': { base_url: baseUrl + '/openai/v1' },
      responses: { base_url: baseUrl + '/openai/v1' },
      messages: { base_url: baseUrl + '/anthropic/v1' },
      'generate-content': { base_url: baseUrl + '/google/v1beta' },
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      json({
        data: [
          {
            id: 'big-pickle',
            name: 'Big Pickle',
            recommended_api: 'chat-completions',
            api,
            limit: { context: 200000, output: 32000 },
            capabilities: {
              tools: { supported: true },
              reasoning: { supported: true },
              structured_output: true,
            },
            modalities: { input: ['text'], output: ['text'] },
            cost: { text: { input: { price: 0, cache: { read: 0 } }, output: { price: 0 } } },
          },
          {
            id: 'deepseek-v4.1-flash',
            recommended_api: 'responses',
            api,
            capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
            modalities: { input: ['text', 'image/png'] },
          },
          { id: 'claude-haiku-5-5', recommended_api: 'messages', api },
          {
            id: 'gemini-4-argon',
            recommended_api: 'interactions',
            api: { 'generate-content': api['generate-content'] },
          },
          ...['embeddings', 'images', 'videos', 'transcriptions', 'live', 'systemone'].map((name) => ({
            id: 'nonchat-' + name,
            recommended_api: name,
            api: { [name]: { base_url: baseUrl + '/openai/v1' } },
          })),
          {
            id: 'foreign-model',
            recommended_api: 'chat-completions',
            api: {
              'chat-completions': { base_url: 'https://another.example/v1' },
            },
          },
        ],
      }),
    );
    const result = await probeProviderEndpoint(baseUrl + '/openai/v1', key, {
      fetch,
    });
    expect(result.confidence).toBe('detected');
    expect(result.models).toMatchObject([
      {
        id: 'big-pickle',
        displayName: 'Big Pickle',
        protocol: 'openai-chat',
        baseUrl: baseUrl + '/openai/v1',
        contextWindow: 200000,
        maxOutputTokens: 32000,
        tools: true,
        reasoningModel: true,
        structuredOutput: true,
        images: false,
        priceSource: 'opencode',
        pricing: { inputPerMillion: 0, outputPerMillion: 0, cachedInputPerMillion: 0 },
      },
      {
        id: 'deepseek-v4.1-flash',
        protocol: 'openai-responses',
        baseUrl: baseUrl + '/openai/v1',
        reasoningModel: true,
        reasoningEfforts: ['low', 'high', 'max'],
        images: true,
      },
      { id: 'claude-haiku-5-5', protocol: 'anthropic', baseUrl: baseUrl + '/anthropic/v1' },
      { id: 'gemini-4-argon', protocol: 'gemini', baseUrl: baseUrl + '/google/v1beta' },
    ]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      modelsUrl,
      expect.objectContaining({
        headers: {
          Authorization: 'Bearer ' + key,
          'User-Agent': saturnUserAgent,
          'x-opencode-client': 'saturn',
        },
        redirect: 'error',
      }),
    );
  });

  it('lists OpenAI models without sending an inference request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      json({
        data: [
          { id: 'openai/gpt-5.4', context_length: 272000, top_provider: { max_completion_tokens: 32000 } },
          { id: key },
        ],
      }),
    );
    const result = await probeProviderEndpoint('https://relay.example/v1/', key, { fetch });
    expect(result).toEqual({
      protocol: 'openai-responses',
      confidence: 'inferred',
      models: [
        {
          id: 'openai/gpt-5.4',
          contextWindow: 272000,
          maxOutputTokens: 32000,
          reasoningEfforts: expect.arrayContaining(['high']),
          pricing: { inputPerMillion: 2.5, cachedInputPerMillion: 0.25, outputPerMillion: 15 },
        },
      ],
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://relay.example/v1/models',
      expect.objectContaining({
        headers: { Authorization: `Bearer ${key}`, 'User-Agent': saturnUserAgent },
        signal: expect.any(AbortSignal),
        redirect: 'error',
      }),
    );
  });

  it('detects Anthropic and prefers its token capacity data', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      json({
        data: [
          {
            id: 'claude-sonnet-4-5-20250929',
            display_name: 'Claude Sonnet',
            max_input_tokens: 150000,
            max_tokens: 12000,
          },
        ],
      }),
    );
    expect(await probeProviderEndpoint('https://api.anthropic.com/v1', key, { fetch })).toMatchObject({
      protocol: 'anthropic',
      confidence: 'detected',
      models: [
        {
          displayName: 'Claude Sonnet',
          contextWindow: 150000,
          maxOutputTokens: 12000,
          pricing: { outputPerMillion: 15 },
        },
      ],
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.anthropic.com/v1/models',
      expect.objectContaining({
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'User-Agent': saturnUserAgent },
      }),
    );
  });

  it('detects Gemini and filters out models without generateContent', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      json({
        models: [
          {
            name: 'models/gemini-4-argon',
            displayName: 'Gemini 4 Argon',
            inputTokenLimit: 100000,
            outputTokenLimit: 8192,
            supportedGenerationMethods: ['generateContent'],
          },
          { name: 'models/embedding', supportedGenerationMethods: ['embedContent'] },
        ],
      }),
    );
    expect(
      await probeProviderEndpoint('https://generativelanguage.googleapis.com/v1beta', key, { fetch }),
    ).toMatchObject({
      protocol: 'gemini',
      confidence: 'detected',
      models: [
        {
          id: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          contextWindow: 100000,
          maxOutputTokens: 8192,
          pricing: { inputPerMillion: 2 },
        },
      ],
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
      expect.objectContaining({
        headers: { 'x-goog-api-key': key, 'User-Agent': saturnUserAgent },
      }),
    );
  });

  it('tries the next protocol when a custom endpoint rejects Bearer auth', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(json({ data: [{ id: 'claude-opus-4-6' }] }));
    expect(await probeProviderEndpoint('https://relay.example/v1', key, { fetch })).toMatchObject({
      protocol: 'anthropic',
      confidence: 'detected',
      models: [{ id: 'claude-opus-4-6' }],
    });
  });

  it('retains model metadata from an OpenAI-compatible listing', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json({ models: [{ id: 'gateway/codex/gpt-5.3-codex' }] }));
    const result = await probeProviderEndpoint('https://relay.example', key, { fetch });
    expect(result).toMatchObject({
      protocol: 'openai-responses',
      confidence: 'inferred',
      models: [{ id: 'gateway/codex/gpt-5.3-codex', contextWindow: 400000, maxOutputTokens: 128000 }],
    });
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it('degrades gracefully after a network failure', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error(key));
    const result = await probeProviderEndpoint('https://api.deepseek.com/v1', key, { fetch });
    expect(result).toMatchObject({
      protocol: 'openai-chat',
      confidence: 'unknown',
      models: [],
      warning: expect.any(String),
    });
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it('uses a single 8 second timeout budget and stops probing on expiry', async () => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(abort.signal);
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      abort.abort(new DOMException(key, 'TimeoutError'));
      init?.signal?.throwIfAborted();
      throw new Error('Expected an aborted signal');
    });
    try {
      const result = await probeProviderEndpoint('https://relay.example', key, { fetch });
      expect(result).toMatchObject({ confidence: 'unknown', models: [] });
      expect(JSON.stringify(result)).not.toContain(key);
      expect(timeout).toHaveBeenCalledExactlyOnceWith(8000);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });
});
