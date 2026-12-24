import { canonicalJson, maxModelReasoningSummaryLength } from '@saturn-universe/core';
import { z } from 'zod';
import type {
  ModelRequest,
  ProtocolJsonObject,
  ProviderProfile,
  ModelCapabilities,
  ProviderBinding,
  ResponsesOutputItem,
  ModelStreamEvent,
  ModelFailureDetails,
  Usage,
} from '@saturn-universe/core';
import { GatewayError, unsupportedCapability } from './errors.js';
import { providerFailure, transportFailure } from './provider-errors.js';
import {
  hasEncryptedReasoning,
  isResponsesOutputItem,
  normalizeReasoning,
  reasoningSummaryParts,
  responsesCodecs,
} from './codec.js';

const tokens = z.number().int().nonnegative().safe();
const usageSchema = z.object({
  input_tokens: tokens,
  output_tokens: tokens,
  input_tokens_details: z.object({ cached_tokens: tokens.optional() }).nullish(),
  output_tokens_details: z.object({ reasoning_tokens: tokens.optional() }).nullish(),
});
const responseSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['completed', 'incomplete']),
  output: z.array(z.record(z.string(), z.json())),
  usage: usageSchema,
  incomplete_details: z.object({ reason: z.enum(['max_output_tokens', 'content_filter']) }).nullish(),
  model: z.string().optional(),
  service_tier: z.string().nullish(),
  reasoning: z.object({ context: z.string().optional() }).nullish(),
});
type NativeResponse = Omit<z.infer<typeof responseSchema>, 'output'> & {
  output: readonly ProtocolJsonObject[];
  outputItems: readonly ResponsesOutputItem[];
  reasoningSummary?: string;
  normalization?: { version: 2; removedPaths: string[]; reason: string };
};
export interface WireCapture {
  source: 'wire_json' | 'wire_sse';
  response?: NativeResponse;
  error?: GatewayError;
  usage?: Usage;
  sent: number;
  toolStarted?: boolean;
  outputCompleted?: boolean;
}
interface WireLifecycle {
  readonly promptCacheOnly: boolean;
  details(): ModelFailureDetails;
  onActivity(phase?: ModelFailureDetails['phase']): void;
}
export type WireProgress = Extract<
  ModelStreamEvent,
  { type: 'text_delta' | 'reasoning_summary_delta' | 'activity' }
>;
export const maxCaptureBytes = 32 * 1024 * 1024;
const maxTrackedTurnStates = 256;
const sessionTurnStates = new Map<string, string>();

function rememberTurnState(key: string, value: string): void {
  sessionTurnStates.delete(key);
  sessionTurnStates.set(key, value);
  if (sessionTurnStates.size > maxTrackedTurnStates) {
    const oldest = sessionTurnStates.keys().next().value;
    if (oldest !== undefined) sessionTurnStates.delete(oldest);
  }
}

export function createWireBridge(
  request: ModelRequest,
  profile: ProviderProfile,
  capabilities: ModelCapabilities,
  signal: AbortSignal,
  capture: WireCapture,
  secrets: readonly string[],
  lifecycle: WireLifecycle,
  transport: typeof fetch,
  onProgress?: (event: WireProgress) => void,
): typeof fetch {
  return async (url, init) => {
    if (
      String(url) !== profile.baseURL.replace(/\/$/, '') + '/responses' ||
      init?.method !== 'POST' ||
      capture.sent
    )
      throw new GatewayError('protocol');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const plan = request.responses;
    if (body.model !== request.model.modelId) throw new GatewayError('profile_mismatch');
    body.input = plan.fullInput;
    delete body.instructions;
    if (plan.instructions !== undefined) body.instructions = plan.instructions;
    delete body.store;
    if (capabilities.responses.store === 'supported') body.store = false;
    delete body.truncation;
    if (capabilities.responses.truncation === 'explicit_disabled') body.truncation = 'disabled';
    delete body.reasoning;
    if (request.responsesOptions.reasoning) body.reasoning = request.responsesOptions.reasoning;
    delete body.include;
    if (
      capabilities.responses.encryptedContentInclude === 'supported' &&
      capabilities.responses.encryptedReasoning === 'required'
    )
      body.include = ['reasoning.encrypted_content'];
    delete body.parallel_tool_calls;
    if (request.responsesOptions.parallelToolCalls !== undefined)
      body.parallel_tool_calls = request.responsesOptions.parallelToolCalls;
    delete body.metadata;
    if (request.responsesOptions.metadata) body.metadata = request.responsesOptions.metadata;
    body.max_output_tokens = request.maxOutputTokens;
    const cacheKey = request.agentSessionId;
    if (cacheKey) body.prompt_cache_key = cacheKey;
    if (request.temperature !== undefined && body.temperature !== request.temperature)
      throw unsupportedCapability('The Responses adapter did not preserve temperature.');
    if (
      canonicalJson(body.tools ?? []) !==
      canonicalJson(
        request.tools.map((tool) => ({
          type: 'function',
          name: tool.wireName,
          description: tool.description,
          parameters: tool.inputSchema,
          strict: false,
        })),
      )
    )
      throw new GatewayError('protocol');
    const headers = new Headers(init.headers);
    const turnStateKey = `${profile.id}:${cacheKey}`;
    if (lifecycle.promptCacheOnly) {
      headers.delete('session_id');
      headers.delete('conversation_id');
      headers.delete('x-codex-turn-state');
    } else if (cacheKey) {
      if (!headers.has('session_id')) headers.set('session_id', cacheKey);
      if (!headers.has('conversation_id')) headers.set('conversation_id', cacheKey);
      const turnState = sessionTurnStates.get(turnStateKey);
      if (turnState && !headers.has('x-codex-turn-state')) headers.set('x-codex-turn-state', turnState);
    }
    capture.sent++;
    const failTransport = (error: unknown) => {
      if (signal.aborted) return signal.reason;
      capture.error = transportFailure(error, lifecycle.details(), secrets);
      return capture.error;
    };
    let response: Response;
    try {
      response = await transport(url, {
        ...init,
        headers,
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
      });
    } catch (error) {
      throw failTransport(error);
    }
    signal.throwIfAborted();
    lifecycle.onActivity('awaiting_first_frame');
    const responseTurnState = response.headers.get('x-codex-turn-state');
    if (!lifecycle.promptCacheOnly && cacheKey && responseTurnState?.trim()) {
      rememberTurnState(turnStateKey, responseTurnState.trim());
    }
    const bodyStream = response.body ? observeBody(response.body, failTransport) : null;
    if (!response.ok) {
      const status = response.status;
      const data: unknown = await readBounded(bodyStream)
        .then((text): unknown => {
          try {
            return JSON.parse(text);
          } catch {
            return text;
          }
        })
        .catch((error: unknown) => {
          if (signal.aborted || capture.error) throw error;
          return undefined;
        });
      captureUsage(capture, data);
      capture.error = providerFailure(data, {
        status,
        retry: response.headers.get('retry-after'),
        secrets,
        hasTools: Array.isArray(body.tools) && body.tools.length > 0,
      });
      throw capture.error;
    }
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      if (!bodyStream) throw new GatewayError('native_capture_incomplete', true, true);
      capture.source = 'wire_sse';
      return new Response(
        bodyStream.pipeThrough(captureSse(capture, request, capabilities, secrets, lifecycle, onProgress)),
        {
          headers: response.headers,
          status: response.status,
        },
      );
    }
    capture.source = 'wire_json';
    const text = await readBounded(bodyStream);
    let value: unknown;
    try {
      value = parseWireJson(text, secrets, (json) => captureUsage(capture, json));
      capture.response = decodeResponse(value, request.binding, capabilities.responses.encryptedReasoning);
    } catch (error) {
      if (error instanceof GatewayError) capture.error = error;
      throw error;
    }
    const sdkOutput = normalizeSdkOutput(capture.response.output);
    const sdkNeedsRewrite =
      request.binding.codecVersion !== 1 ||
      capture.response.status === 'incomplete' ||
      capabilities.responses.encryptedReasoning !== 'required' ||
      sdkOutput.some((item, index) => item !== capture.response!.output[index]);
    return new Response(
      sdkNeedsRewrite ? JSON.stringify({ ...(value as Record<string, unknown>), output: sdkOutput }) : text,
      {
        headers: response.headers,
        status: response.status,
      },
    );
  };
}

export function observeBody(body: ReadableStream<Uint8Array>, failTransport: (error: unknown) => unknown) {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const part = await reader.read();
          if (part.done) {
            reader.releaseLock();
            controller.close();
          } else controller.enqueue(part.value);
        } catch (error) {
          reader.releaseLock();
          controller.error(failTransport(error));
        }
      },
      async cancel(reason: unknown) {
        try {
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    },
    { highWaterMark: 0 },
  );
}

function captureUsage(capture: WireCapture, value: unknown): void {
  if (!value || typeof value !== 'object' || !('usage' in value)) return;
  const decoded = usageSchema.safeParse(value.usage);
  if (!decoded.success) return;
  const raw = decoded.data;
  const cached = raw.input_tokens_details?.cached_tokens;
  const reasoning = raw.output_tokens_details?.reasoning_tokens;
  capture.usage = {
    inputTokens: raw.input_tokens,
    outputTokens: raw.output_tokens,
    accuracy: 'reported',
    ...(cached !== undefined && cached <= raw.input_tokens ? { cachedInputTokens: cached } : {}),
    ...(reasoning !== undefined && reasoning <= raw.output_tokens ? { reasoningTokens: reasoning } : {}),
  };
}

function normalizeSdkOutput(output: readonly ProtocolJsonObject[]): ProtocolJsonObject[] {
  return output.map((item) => {
    if (item.type !== 'message' || !Array.isArray(item.content)) return item;
    let changed = false;
    const content = item.content.map((part) => {
      if (
        part &&
        typeof part === 'object' &&
        !Array.isArray(part) &&
        part.type === 'output_text' &&
        (part.annotations === undefined || part.annotations === null)
      ) {
        changed = true;
        return { ...part, annotations: [] };
      }
      return part;
    });
    return changed ? { ...item, content } : item;
  });
}

export async function readBounded(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) throw new GatewayError('native_capture_incomplete');
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxCaptureBytes) throw new GatewayError('native_capture_limit');
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function parseWireJson(
  text: string,
  secrets: readonly string[],
  observe?: (value: unknown) => void,
  allowErrorFrames = false,
): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new GatewayError('protocol');
  }
  observe?.(value);
  if (
    allowErrorFrames &&
    value &&
    typeof value === 'object' &&
    'type' in value &&
    (value.type === 'response.failed' || value.type === 'error')
  )
    return value;
  // Reflected authentication must never become a persisted model response.
  if (secrets.some((secret) => secret && JSON.stringify(value).includes(secret)))
    throw new GatewayError('invalid_output');
  return value;
}

function decodeResponse(
  value: unknown,
  binding: ProviderBinding,
  encryptedReasoning: ModelCapabilities['responses']['encryptedReasoning'],
  streamedItems?: ReadonlyMap<number, ProtocolJsonObject>,
): NativeResponse {
  const decoded = responseSchema.safeParse(value);
  if (!decoded.success) throw new GatewayError('invalid_output');
  const raw = decoded.data;
  if (raw.status === 'incomplete' && !raw.incomplete_details) throw new GatewayError('invalid_output');
  if (
    (raw.usage.input_tokens_details?.cached_tokens ?? 0) > raw.usage.input_tokens ||
    (raw.usage.output_tokens_details?.reasoning_tokens ?? 0) > raw.usage.output_tokens
  )
    throw new GatewayError('invalid_output');
  const strict = encryptedReasoning === 'required';
  const providerOutput =
    raw.status === 'incomplete' && raw.incomplete_details?.reason === 'content_filter' ? [] : raw.output;
  const retained = providerOutput
    .map((value, index) => ({ value, index }))
    .filter(
      ({ value, index }) =>
        raw.status !== 'incomplete' ||
        value.type !== 'function_call' ||
        (value.status === 'completed' &&
          typeof value.arguments === 'string' &&
          validJson(value.arguments) &&
          (!streamedItems || canonicalJson(streamedItems.get(index)) === canonicalJson(value))),
    )
    .filter(
      ({ value }) =>
        strict ||
        (isResponsesOutputItem(value) && (value.type !== 'reasoning' || hasEncryptedReasoning(value))),
    );
  const omittedReasoning =
    !strict && raw.output.some((value) => value.type === 'reasoning' && !hasEncryptedReasoning(value));
  const removedPaths: string[] = [];
  const codec = responsesCodecs.get(binding.codecId, binding.codecVersion);
  const strictOutputItems = strict
    ? codec.decodeOutput(
        retained.map(({ value }) => value),
        binding,
      )
    : undefined;
  const output = retained.map(({ value, index }) => {
    if (strict && binding.codecVersion === 1) return value;
    const normalized = normalizeReasoning(value, strict);
    removedPaths.push(...normalized.removed.map((key) => `output[${index}].${key}`));
    return normalized.value;
  });
  const outputItems = strictOutputItems ?? codec.decodeOutput(output, binding);
  if (
    raw.status === 'completed' &&
    output.some(
      (item) =>
        (item.type === 'message' || item.type === 'function_call') &&
        item.status !== null &&
        item.status !== undefined &&
        item.status !== 'completed',
    )
  )
    throw new GatewayError('native_capture_incomplete');
  const reasoningSummary =
    omittedReasoning || removedPaths.length > 0
      ? providerOutput
          .flatMap((value) => (value.type === 'reasoning' ? reasoningSummaryParts(value, !strict) : []))
          .join('\n')
          .slice(0, maxModelReasoningSummaryLength)
      : undefined;
  return {
    ...raw,
    output,
    outputItems,
    ...(reasoningSummary?.trim() ? { reasoningSummary } : {}),
    ...(binding.codecVersion === 2
      ? { normalization: { version: 2 as const, removedPaths, reason: 'private_reasoning_excluded' } }
      : {}),
  };
}

function validJson(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

const eventSchema = z.object({
  type: z.string(),
  output_index: z.number().int().nonnegative().safe().nullish(),
  item_id: z.string().optional(),
  delta: z.string().optional(),
  item: z.record(z.string(), z.json()).optional(),
  response: z.unknown().optional(),
});
function captureSse(
  capture: WireCapture,
  request: ModelRequest,
  capabilities: ModelCapabilities,
  secrets: readonly string[],
  lifecycle: WireLifecycle,
  onProgress?: (event: WireProgress) => void,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let bytes = 0;
  let terminal = false;
  let receivedFrame = false;
  const done = new Map<number, ProtocolJsonObject>();
  const added = new Map<number, string>();
  const addedCalls = new Map<number, { name: string; callId: string }>();
  const reasoningIndices = new Set<number>();
  const binding = request.binding;
  const strict = capabilities.responses.encryptedReasoning === 'required';
  const requestId = request.id;
  function activity(stage: string, text: string) {
    onProgress?.({ type: 'activity', requestId, stage, bytes: Buffer.byteLength(text) });
  }
  function frame(text: string): string {
    const lines = text.split('\n');
    const heartbeat = lines.some((line) => /^event:\s*(?:ping|heartbeat)\s*$/.test(line));
    if (heartbeat) {
      if (!terminal) {
        if (receivedFrame) lifecycle.onActivity();
        activity('heartbeat', text);
      }
      return '';
    }
    const data = lines
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') {
      if (!terminal && lines.some((line) => line.startsWith(':'))) {
        if (receivedFrame) lifecycle.onActivity();
        activity('heartbeat', text);
      }
      return text + '\n\n';
    }
    const original = parseWireJson(
      data,
      secrets,
      (json) => {
        if (json && typeof json === 'object' && 'response' in json) captureUsage(capture, json.response);
        captureUsage(capture, json);
      },
      true,
    ) as Record<string, unknown>;
    const decoded = eventSchema.safeParse(original);
    if (!decoded.success) throw new GatewayError('protocol');
    const event = decoded.data;
    if (terminal) throw new GatewayError('protocol');
    if (event.item?.type === 'function_call' || event.type.startsWith('response.function_call_arguments.'))
      capture.toolStarted = true;
    // Some endpoints send a complete reasoning/message item without deltas.
    if (event.type === 'response.output_item.done' && event.item) capture.outputCompleted = true;
    receivedFrame = true;
    lifecycle.onActivity('stream_idle');
    if (
      event.type === 'response.output_item.added' ||
      event.type === 'response.function_call_arguments.delta' ||
      (event.type === 'response.reasoning_text.delta' && !!event.delta) ||
      event.type === 'response.in_progress' ||
      event.type === 'response.created'
    )
      activity(event.type, data);
    if (
      event.delta !== undefined &&
      (event.type === 'response.reasoning_summary_text.delta' ||
        (!strict && event.type === 'response.reasoning_text.delta'))
    )
      onProgress?.({ type: 'reasoning_summary_delta', requestId, text: event.delta });
    if (strict && binding.codecVersion === 2) {
      if (event.item?.type === 'reasoning' && typeof event.output_index === 'number')
        reasoningIndices.add(event.output_index);
      if (
        event.type.startsWith('response.reasoning_text.') ||
        (event.type.startsWith('response.content_part.') &&
          typeof event.output_index === 'number' &&
          reasoningIndices.has(event.output_index))
      )
        return '';
      if (event.item) {
        event.item = normalizeReasoning(event.item).value;
        original.item = event.item;
      }
    }
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      const index = event.output_index ?? [...added].find(([, id]) => id === event.item_id)?.[0];
      if (index !== undefined && event.delta !== undefined)
        onProgress?.({ type: 'text_delta', requestId, index, text: event.delta });
      else if (strict) throw new GatewayError('protocol');
    }
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      const index = event.output_index;
      const value = event.item;
      if (!strict) {
        if (
          event.type.endsWith('.added') &&
          index !== null &&
          index !== undefined &&
          typeof value?.id === 'string'
        )
          added.set(index, value.id);
        return '';
      }
      if (index === undefined || index === null || !value || typeof value.id !== 'string')
        throw new GatewayError('protocol');
      if (event.type.endsWith('.added')) {
        if (added.has(index)) throw new GatewayError('protocol');
        added.set(index, value.id);
        if (value.type === 'function_call') {
          if (typeof value.name !== 'string' || typeof value.call_id !== 'string')
            throw new GatewayError('protocol');
          addedCalls.set(index, { name: value.name, callId: value.call_id });
          if (value.arguments === undefined || value.arguments === null)
            original.item = { ...value, arguments: '' };
        }
      } else {
        if (done.has(index) || added.get(index) !== value.id) throw new GatewayError('protocol');
        const call = addedCalls.get(index);
        if (
          (value.type === 'function_call' || call) &&
          (value.type !== 'function_call' ||
            !call ||
            call.name !== value.name ||
            call.callId !== value.call_id)
        )
          throw new GatewayError('continuation_mismatch');
        done.set(index, value);
      }
    }
    if (event.type === 'response.failed' || event.type === 'error')
      throw providerFailure(event.type === 'response.failed' ? event.response : original, {
        secrets,
        hasTools: request.tools.length > 0,
      });
    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      const response = decodeResponse(
        event.response,
        binding,
        capabilities.responses.encryptedReasoning,
        strict ? done : undefined,
      );
      const output = [...done.entries()].sort(([a], [b]) => a - b);
      const missingRetainedItem =
        strict &&
        response.status === 'incomplete' &&
        response.output.some(
          (item) =>
            item.status !== 'in_progress' &&
            item.status !== 'incomplete' &&
            !output.some(([, value]) => value.id === item.id && canonicalJson(value) === canonicalJson(item)),
        );
      if (
        response.status !== (event.type === 'response.completed' ? 'completed' : 'incomplete') ||
        missingRetainedItem ||
        (strict &&
          response.status === 'completed' &&
          (added.size !== done.size ||
            output.some(([index], i) => index !== i) ||
            canonicalJson(response.output) !== canonicalJson(output.map(([, value]) => value))))
      )
        throw new GatewayError('native_capture_incomplete');
      capture.response = response;
      original.response = { ...(event.response as Record<string, unknown>), output: response.output };
      terminal = true;
    }
    // In tolerant mode, Saturn publishes progress and reads output from the terminal response.
    // The SDK only needs the terminal event to finish its stream.
    return strict || terminal ? `data: ${JSON.stringify(original)}\n\n` : '';
  }
  return new TransformStream({
    transform(chunk, controller) {
      try {
        bytes += chunk.byteLength;
        if (bytes > maxCaptureBytes) throw new GatewayError('native_capture_limit');
        buffer += decoder.decode(chunk, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const output = frame(buffer.slice(0, end));
          if (output) controller.enqueue(new TextEncoder().encode(output));
          buffer = buffer.slice(end + 2);
        }
      } catch (error) {
        capture.error = error instanceof GatewayError ? error : new GatewayError('protocol');
        controller.error(capture.error);
      }
    },
    flush(controller) {
      try {
        buffer += decoder.decode();
        const output = buffer.trim() && frame(buffer);
        if (output) controller.enqueue(new TextEncoder().encode(output));
        if (!terminal) throw new GatewayError('native_capture_incomplete', true, true);
      } catch (error) {
        capture.error = error instanceof GatewayError ? error : new GatewayError('protocol');
        controller.error(capture.error);
      }
    },
  });
}
