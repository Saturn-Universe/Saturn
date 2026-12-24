import { createAnthropic, type AnthropicLanguageModelOptions } from '@ai-sdk/anthropic';
import { getModelCapabilities as anthropicCapabilities } from '@ai-sdk/anthropic/internal';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, jsonSchema, Output, stepCountIs } from 'ai';
import type { ContentPart, FinishReason, LanguageModelUsage, TextStreamPart, ToolSet } from 'ai';
import { z } from 'zod';
import {
  geminiModelPath,
  reasoningLevels,
  resolveReasoningEffort,
  resolveThinkingBudget,
  subscriptionGateway,
} from '@saturn-universe/core';
import type {
  JsonValue,
  ModelCapabilities,
  ModelFailureDetails,
  ModelInvocationOptions,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ProviderProfile,
  ResponsesOutputItem,
  Usage,
} from '@saturn-universe/core';
import { decodeToolCalls, digest } from './codec.js';
import { GatewayError, unsupportedCapability } from './errors.js';
import { parseJson, replayOptions, sdkMessages, type SdkProtocol } from './sdk-messages.js';
import { providerFailure, transportFailure } from './provider-errors.js';
import { maxCaptureBytes, observeBody, readBounded } from './wire.js';

interface Connection {
  protocol: SdkProtocol;
  baseURL: string;
  promptCache?: ProviderProfile['promptCache'];
  apiKey: string;
  headers: Record<string, string>;
  secrets: readonly string[];
}
interface RequestLifecycle {
  signal: AbortSignal;
  details(): ModelFailureDetails;
  onActivity(phase?: ModelFailureDetails['phase']): void;
}
export interface SdkCapture {
  reasoning?: { effort: string; budgetTokens?: number };
  error?: GatewayError;
  chatError?: 'sse_error' | 'sse_timeout';
  httpStatus?: number;
  chatCommitted?: boolean;
  retryHeader?: string;
  usage?: Usage;
}

// Inspect the parsed chat frame before the SDK strips usage from errors or buffers
// tool arguments. Never retain the raw frame, message or provider-controlled codes.
function observeChatChunk(capture: SdkCapture, value: unknown) {
  if (!value || typeof value !== 'object') return;
  if ('usage' in value && value.usage !== null && value.usage !== undefined) {
    capture.chatCommitted = true;
    const usage = z
      .object({
        prompt_tokens: z.number().int().nonnegative().safe(),
        completion_tokens: z.number().int().nonnegative().safe(),
      })
      .safeParse(value.usage);
    if (usage.success)
      capture.usage = {
        inputTokens: usage.data.prompt_tokens,
        outputTokens: usage.data.completion_tokens,
        accuracy: 'reported',
      };
  }
  if ('error' in value && value.error && typeof value.error === 'object') {
    const error = value.error;
    const message =
      'message' in error && typeof error.message === 'string' ? error.message.slice(0, 512) : '';
    capture.chatError = /timed?[_ -]?out|deadline exceeded/i.test(message) ? 'sse_timeout' : 'sse_error';
    if ('usage' in error && error.usage !== null && error.usage !== undefined) capture.chatCommitted = true;
  }
  if ('choices' in value && Array.isArray(value.choices)) {
    for (const choice of value.choices) {
      if (
        (choice?.finish_reason !== null && choice?.finish_reason !== undefined) ||
        choice?.delta?.tool_calls?.length ||
        choice?.delta?.function_call
      )
        capture.chatCommitted = true;
    }
  }
}

function endpoint(connection: Connection, modelId: string, streaming: boolean): URL {
  const baseURL = connection.baseURL.replace(/\/$/, '');
  if (connection.protocol === 'openai-chat') return new URL(baseURL + '/chat/completions');
  if (connection.protocol === 'anthropic') return new URL(baseURL + '/messages');
  const path = geminiModelPath(modelId);
  if (path === undefined) throw new GatewayError('invalid_request');
  return new URL(baseURL + '/' + path + (streaming ? ':streamGenerateContent?alt=sse' : ':generateContent'));
}

function sdkFetch(
  url: URL,
  lifecycle: RequestLifecycle,
  transport: typeof fetch,
  capture: SdkCapture,
  secrets: readonly string[],
  hasTools: boolean,
): typeof fetch {
  let sent = false;
  const failTransport = (error: unknown) => {
    if (lifecycle.signal.aborted) return lifecycle.signal.reason;
    capture.error = transportFailure(error, lifecycle.details(), secrets);
    return capture.error;
  };
  return async (input, init) => {
    if (sent || init?.method !== 'POST' || new URL(String(input)).href !== url.href)
      throw new GatewayError('protocol');
    sent = true;
    let response: Response;
    try {
      response = await transport(input, { ...init, signal: lifecycle.signal, redirect: 'error' });
    } catch (error) {
      throw failTransport(error);
    }
    lifecycle.signal.throwIfAborted();
    lifecycle.onActivity('awaiting_first_frame');
    let bytes = 0;
    const body = response.body
      ? observeBody(response.body, failTransport).pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              bytes += chunk.byteLength;
              if (bytes > maxCaptureBytes) {
                capture.error = new GatewayError('invalid_output');
                throw capture.error;
              }
              lifecycle.onActivity('stream_idle');
              controller.enqueue(chunk);
            },
          }),
        )
      : null;
    if (!response.ok) {
      const raw = await readBounded(body).catch((error: unknown) => {
        if (lifecycle.signal.aborted || capture.error) throw error;
        return '';
      });
      const value = parseJson(raw) ?? raw;
      const status = response.status;
      capture.httpStatus = status;
      capture.error = providerFailure(value, {
        status,
        retry: response.headers.get('retry-after'),
        secrets,
        hasTools,
      });
      throw capture.error;
    }
    const retry = response.headers.get('retry-after');
    if (retry !== null) capture.retryHeader = retry;
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

const reasoningEfforts = z.enum(reasoningLevels);

export function resolveAnthropicThinkingBudget(
  modelId: string,
  effort: string,
  maxOutputTokens: number,
  overrides?: Readonly<Record<string, number>>,
): number | undefined {
  const caps = anthropicCapabilities(modelId);
  if (caps.supportsAdaptiveThinking || caps.rejectsBudgetThinking) return undefined;
  return resolveThinkingBudget(effort, maxOutputTokens, overrides);
}

export function createSdkSettings(
  request: ModelRequest,
  connection: Connection,
  capabilities: ModelCapabilities,
  lifecycle: RequestLifecycle,
  transport: typeof fetch,
  capture: SdkCapture,
  invocation: ModelInvocationOptions,
  streaming: boolean,
): Parameters<typeof generateText>[0] {
  const { protocol, baseURL, apiKey, secrets } = connection;
  const url = new URL(baseURL);
  const nativeEndpoint =
    (protocol === 'anthropic' && url.origin === 'https://api.anthropic.com') ||
    (protocol === 'openai-chat' && url.origin === 'https://api.openai.com');
  const gateway = subscriptionGateway(baseURL);
  const promptCache =
    connection.promptCache ??
    (gateway && protocol === 'anthropic'
      ? 'anthropic-messages'
      : nativeEndpoint || (gateway !== undefined && protocol === 'openai-chat'));
  const prompt = sdkMessages(request, protocol);
  let sdkPrompt: {
    system?:
      | string
      | {
          role: 'system';
          content: string;
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } };
        };
    messages: typeof prompt.messages;
  } = prompt;
  if (protocol === 'anthropic' && promptCache === 'anthropic-messages') {
    const messages = [...prompt.messages];
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!;
      if (message.role !== 'user' && message.role !== 'tool') continue;
      messages[index] = {
        ...message,
        providerOptions: {
          ...message.providerOptions,
          anthropic: { ...message.providerOptions?.anthropic, cacheControl: { type: 'ephemeral' } },
        },
      };
      break;
    }
    sdkPrompt = {
      system: prompt.system
        ? {
            role: 'system',
            content: prompt.system,
            providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
          }
        : prompt.system,
      messages,
    };
  }
  const modelId = request.model.modelId;
  const headers = new Headers(connection.headers);
  if (gateway && promptCache && !invocation.promptCacheOnly) {
    if (!headers.has('session_id')) headers.set('session_id', request.agentSessionId);
    if (!headers.has('conversation_id')) headers.set('conversation_id', request.agentSessionId);
  }
  if (invocation.promptCacheOnly) {
    headers.delete('session_id');
    headers.delete('conversation_id');
    headers.delete('x-codex-turn-state');
  }
  const provider = {
    baseURL: url.href.replace(/\/$/, ''),
    apiKey,
    headers: Object.fromEntries(headers),
    fetch: sdkFetch(
      endpoint(connection, modelId, streaming),
      lifecycle,
      transport,
      capture,
      secrets,
      request.tools.length > 0,
    ),
  };
  const effort = resolveReasoningEffort(
    request.responsesOptions.reasoning?.effort,
    capabilities.responses.reasoningEfforts,
    capabilities.responses.reasoningTieBreak ?? (protocol === 'anthropic' ? 'higher' : 'lower'),
  );
  if (request.responsesOptions.reasoning?.effort && effort === undefined)
    throw unsupportedCapability('The SDK adapter cannot map the requested reasoning.effort.');
  const parallel = request.responsesOptions.parallelToolCalls;
  const mappedEffort = reasoningEfforts.safeParse(effort);
  if (effort !== undefined && protocol !== 'openai-chat' && !mappedEffort.success)
    throw unsupportedCapability('The SDK adapter cannot map the requested reasoning.effort.');
  let maxOutputTokens = request.maxOutputTokens;
  let thinking: AnthropicLanguageModelOptions['thinking'];
  if (mappedEffort.success) capture.reasoning = { effort: mappedEffort.data };
  if (protocol === 'anthropic' && mappedEffort.success) {
    const budgetTokens = resolveAnthropicThinkingBudget(
      modelId,
      mappedEffort.data,
      maxOutputTokens,
      capabilities.responses.thinkingBudgets,
    );
    if (budgetTokens !== undefined) {
      if (!Number.isSafeInteger(budgetTokens) || budgetTokens < 1024)
        throw unsupportedCapability(
          'maxOutputTokens is too low for the requested Anthropic reasoning.effort.',
        );
      thinking = { type: 'enabled', budgetTokens };
      capture.reasoning = { effort: mappedEffort.data, budgetTokens };
      // The Anthropic adapter adds thinking tokens to the visible output limit.
      maxOutputTokens -= budgetTokens;
    }
  }
  const model =
    protocol === 'openai-chat'
      ? createOpenAICompatible({
          ...provider,
          name: 'saturn',
          includeUsage: true,
          metadataExtractor: {
            extractMetadata: async () => undefined,
            createStreamExtractor: () => ({
              processChunk: (value) => observeChatChunk(capture, value),
              buildMetadata: () => undefined,
            }),
          },
          supportsStructuredOutputs: capabilities.structuredOutput,
        }).chatModel(modelId)
      : protocol === 'anthropic'
        ? createAnthropic(provider).languageModel(modelId)
        : createGoogleGenerativeAI(provider).languageModel(modelId);
  const providerOptions =
    protocol === 'openai-chat'
      ? {
          saturn: {
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
            ...(parallel === undefined ? {} : { parallel_tool_calls: parallel }),
            ...(promptCache === true ? { prompt_cache_key: request.agentSessionId } : {}),
          },
        }
      : protocol === 'anthropic'
        ? {
            anthropic: {
              ...(thinking ? { thinking } : {}),
              ...(parallel === undefined ? {} : { disableParallelToolUse: !parallel }),
              ...(promptCache === true ? { cacheControl: { type: 'ephemeral' as const } } : {}),
            },
          }
        : capabilities.responses.reasoningModel
          ? { google: { thinkingConfig: { includeThoughts: effort !== 'none' } } }
          : {};

  return {
    model,
    ...sdkPrompt,
    tools: Object.fromEntries(
      request.tools.map((tool) => [
        tool.wireName,
        { description: tool.description, inputSchema: jsonSchema(tool.inputSchema), strict: false },
      ]),
    ),
    maxRetries: 0,
    stopWhen: stepCountIs(1),
    abortSignal: lifecycle.signal,
    maxOutputTokens,
    providerOptions,
    ...(mappedEffort.success && protocol !== 'openai-chat' && !thinking
      ? { reasoning: mappedEffort.data }
      : {}),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.output.kind === 'json'
      ? { output: Output.object({ schema: jsonSchema(request.output.schema), name: request.output.name }) }
      : {}),
  };
}

interface SdkResponse {
  text: string;
  content: readonly ContentPart<ToolSet>[];
  usage: LanguageModelUsage;
  response: { id: string };
  finishReason: FinishReason;
}

function checkSecrets(value: string, secrets: readonly string[]): void {
  if (secrets.some((secret) => value.includes(secret))) throw new GatewayError('invalid_output');
}

export function sdkStreamProgress(
  request: ModelRequest,
  secrets: readonly string[],
  publish: (event: ModelStreamEvent) => void,
) {
  let textIndex = 0;
  const indices = new Map<string, number>();
  const recent = new Map<string, string>();
  const retain = Math.max(0, ...secrets.map((secret) => secret.length - 1));
  return (part: TextStreamPart<ToolSet>) => {
    const requestId = request.id;
    if (part.type === 'text-start') indices.set(part.id, textIndex++);
    if (part.type === 'text-delta' || part.type === 'reasoning-delta') {
      const deltaKey = part.type + ':' + part.id;
      const window = (recent.get(deltaKey) ?? '') + part.text;
      checkSecrets(window, secrets);
      if (retain > 0) recent.set(deltaKey, window.slice(-retain));
      publish(
        part.type === 'text-delta'
          ? { type: 'text_delta', requestId, index: indices.get(part.id) ?? 0, text: part.text }
          : { type: 'reasoning_summary_delta', requestId, text: part.text },
      );
    }
    if (part.type === 'tool-input-delta' || part.type === 'tool-call' || part.type === 'start-step')
      publish({
        type: 'activity',
        requestId,
        stage: part.type,
        bytes: part.type === 'tool-input-delta' ? part.delta.length : 0,
      });
  };
}

export function acceptSdkResponse(
  request: ModelRequest,
  protocol: SdkProtocol,
  sdk: SdkResponse,
  secrets: readonly string[],
  capture: SdkCapture,
): ModelResponse {
  const id = sdk.response.id;
  checkSecrets(id, secrets);
  checkSecrets(sdk.text, secrets);
  const outputItems: ResponsesOutputItem[] = [];
  const invalidClientCalls = new Map<string, string>();
  for (const part of sdk.content) {
    const itemId = id + ':' + outputItems.length;
    const replay = replayOptions(protocol, 'providerMetadata' in part ? part.providerMetadata : undefined);
    const metadata = replay ? { provider_options: replay } : {};
    switch (part.type) {
      case 'text':
        outputItems.push({
          kind: 'message',
          value: {
            type: 'message',
            role: 'assistant',
            id: itemId,
            content: [{ type: 'output_text', text: part.text, ...metadata }],
          },
        });
        break;
      case 'reasoning':
        outputItems.push({
          kind: 'reasoning',
          value: {
            type: 'reasoning',
            id: itemId,
            summary: [{ type: 'summary_text', text: part.text }],
            ...metadata,
          },
        });
        break;
      case 'tool-call':
        if (part.providerExecuted)
          throw new GatewayError(
            'unsupported_item',
            false,
            false,
            undefined,
            'Unsupported SDK response part: part.type=tool-call (providerExecuted=true)',
          );
        if (part.invalid) invalidClientCalls.set(part.toolCallId, part.toolName);
        outputItems.push({
          kind: 'function_call',
          value: {
            type: 'function_call',
            id: itemId,
            call_id: part.toolCallId,
            name: part.toolName,
            arguments:
              part.invalid && typeof part.input === 'string' ? part.input : JSON.stringify(part.input ?? {}),
            ...metadata,
          },
        });
        break;
      case 'source':
      case 'custom':
        break;
      default:
        // The SDK appends a tool-error for an invalid call. Saturn reports that call's error during execution.
        if (
          part.type === 'tool-error' &&
          part.dynamic &&
          !part.providerExecuted &&
          invalidClientCalls.get(part.toolCallId) === part.toolName
        ) {
          invalidClientCalls.delete(part.toolCallId);
          break;
        }
        checkSecrets(part.type, secrets);
        throw new GatewayError(
          'unsupported_item',
          false,
          false,
          undefined,
          `Unsupported SDK response part: part.type=${part.type}`,
        );
    }
  }
  JSON.stringify(outputItems, (key, value: unknown) => {
    checkSecrets(key, secrets);
    if (typeof value === 'string') checkSecrets(value, secrets);
    return value;
  });
  if (sdk.finishReason === 'error' || sdk.finishReason === 'interrupted') throw new GatewayError('protocol');
  const toolCalls = decodeToolCalls(request, outputItems);
  if (sdk.finishReason === 'tool-calls' && !toolCalls.length) throw new GatewayError('invalid_output');
  const finishReason =
    sdk.finishReason === 'length'
      ? 'length'
      : sdk.finishReason === 'content-filter'
        ? 'content_filter'
        : toolCalls.length
          ? 'tool_calls'
          : 'stop';
  const turnDisposition = toolCalls.length
    ? 'tool_calls'
    : sdk.finishReason === 'stop' && sdk.text.trim()
      ? 'final'
      : 'continue';
  let structuredOutput: JsonValue | undefined;
  if (request.output.kind === 'json' && turnDisposition === 'final') {
    const parsed = z.json().safeParse(parseJson(sdk.text));
    if (!parsed.success || !z.fromJSONSchema(request.output.schema).safeParse(parsed.data).success)
      throw new GatewayError('invalid_output');
    structuredOutput = parsed.data;
  }
  const usage = sdk.usage;
  const tokenCount = z.number().int().nonnegative().safe();
  const input = tokenCount.safeParse(usage.inputTokens).data;
  const output = tokenCount.safeParse(usage.outputTokens).data;
  const cached = tokenCount.safeParse(usage.inputTokenDetails.cacheReadTokens).data;
  const cacheWrite = tokenCount.safeParse(usage.inputTokenDetails.cacheWriteTokens).data;
  const reasoning = tokenCount.safeParse(usage.outputTokenDetails.reasoningTokens).data;
  return {
    requestId: request.id,
    providerResponseId: id,
    content: sdk.content.flatMap((part) =>
      part.type === 'text' ? [{ type: 'text' as const, text: part.text }] : [],
    ),
    toolCalls,
    ...(structuredOutput === undefined ? {} : { structuredOutput }),
    turnDisposition,
    finishReason,
    usage: {
      inputTokens: input ?? request.budget.estimatedInputTokens,
      outputTokens: output ?? request.maxOutputTokens,
      accuracy: input === undefined || output === undefined ? 'estimated' : 'reported',
      ...(cached !== undefined && input !== undefined && cached <= input
        ? { cachedInputTokens: cached }
        : {}),
      ...(cacheWrite !== undefined && input !== undefined && cacheWrite + (cached ?? 0) <= input
        ? { cacheWriteInputTokens: cacheWrite }
        : {}),
      ...(reasoning !== undefined && output !== undefined && reasoning <= output
        ? { reasoningTokens: reasoning }
        : {}),
    },
    continuation: {
      version: 1,
      protocol,
      binding: request.binding,
      epochId: request.responses.epochId,
      responseId: id,
      sourceRequestId: request.id,
      requestInputDigest: request.responses.fullInputDigest,
      configurationDigest: request.responses.configurationDigest,
      outputItems,
      outputDigest: digest(outputItems.map((item) => item.value)),
      providerMetadata: { responseId: id, ...(capture.reasoning ? { reasoning: capture.reasoning } : {}) },
      capture: { source: 'sdk', complete: true },
    },
  };
}
