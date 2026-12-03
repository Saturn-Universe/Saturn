import { createHash } from 'node:crypto';
import { canonicalJson } from '@saturn-universe/core';
import { z } from 'zod';
import type {
  ContentPart,
  JsonValue,
  ModelRequest,
  ModelToolCall,
  ModelCapabilities,
  ProtocolJsonObject,
  ResponsesCodec,
  ResponsesInputItem,
  ResponsesOutputItem,
} from '@saturn-universe/core';
import { GatewayError, unsupportedCapability } from './errors.js';

export const digest = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');

const reasoningItemSchema = z.object({
  type: z.literal('reasoning'),
  id: z.string().min(1),
  summary: z.array(z.object({ type: z.literal('summary_text'), text: z.string() }).passthrough()),
});

export function isResponsesOutputItem(value: ProtocolJsonObject): boolean {
  return value.type === 'message' || value.type === 'reasoning' || value.type === 'function_call';
}

export function reasoningSummaryParts(value: ProtocolJsonObject, includePlaintext: boolean): string[] {
  const texts = (source: JsonValue | undefined): string[] =>
    (Array.isArray(source) ? source : [source]).flatMap((part) => {
      const text = typeof part === 'object' && part !== null && 'text' in part ? part.text : part;
      return typeof text === 'string' && text.trim() ? [text] : [];
    });
  const summary = texts(value.summary);
  if (summary.length || !includePlaintext) return summary;
  const content = texts(value.content);
  return content.length ? content : texts(value.reasoning_text);
}

export function hasEncryptedReasoning(value: ProtocolJsonObject): boolean {
  return typeof value.encrypted_content === 'string' && Boolean(value.encrypted_content.trim());
}

const item = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('message'),
      id: z.string().min(1),
      role: z.literal('assistant'),
      phase: z.enum(['commentary', 'final_answer']).nullish(),
      content: z.array(
        z.discriminatedUnion('type', [
          z.object({ type: z.literal('output_text'), text: z.string() }).passthrough(),
          z.object({ type: z.literal('refusal'), refusal: z.string() }).passthrough(),
        ]),
      ),
    })
    .passthrough(),
  reasoningItemSchema.extend({ encrypted_content: z.string().min(1) }).passthrough(),
  z
    .object({
      type: z.literal('function_call'),
      id: z.string().min(1),
      call_id: z.string().min(1),
      name: z.string().min(1),
      arguments: z.string(),
    })
    .passthrough(),
]);

export const responsesCodec: ResponsesCodec = {
  id: 'saturn-responses',
  version: 1,
  decodeOutput(items) {
    return items.map((value) => {
      if (!isResponsesOutputItem(value)) throw new GatewayError('unsupported_item');
      if (value.type === 'reasoning' && 'content' in value)
        throw unsupportedCapability('Responses codec v1 does not accept reasoning content.');
      if (value.type === 'reasoning' && 'reasoning_text' in value)
        throw unsupportedCapability(
          'Responses codec v1 does not accept reasoning items with reasoning_text.',
        );
      if (value.type === 'reasoning' && !hasEncryptedReasoning(value))
        throw new GatewayError('continuation_unavailable');
      if (!item.safeParse(value).success) throw new GatewayError('invalid_output');
      return { kind: value.type, value: structuredClone(value) } as ResponsesOutputItem;
    });
  },
  encodePart(part: ContentPart, bytes: Uint8Array, capabilities: ModelCapabilities): ResponsesInputItem {
    if (part.type === 'image') {
      if (!capabilities.images) throw unsupportedCapability('The provider does not support images.');
      return {
        type: 'input_image',
        image_url: `data:${part.artifact.mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
      };
    }
    if (part.type !== 'file') throw unsupportedCapability('Unsupported content part type for attachment.');
    if (!capabilities.files) throw unsupportedCapability('The provider does not support files.');
    return {
      type: 'input_file',
      file_data: `data:${part.artifact.mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
      filename: part.name,
    };
  },
  replayItem(output) {
    const input = { ...output.value };
    const removedOutputOnlyPaths: string[] = [];
    for (const key of ['status', 'created_by', 'parsed'])
      if (key in input) {
        delete input[key];
        removedOutputOnlyPaths.push(key);
      }
    return { input: input as import('@saturn-universe/core').ResponsesInputItem, removedOutputOnlyPaths };
  },
};

export const responsesCodecs = {
  get(id: string, version: number): ResponsesCodec {
    if (id !== responsesCodec.id) throw unsupportedCapability('Unsupported Responses codecId.');
    if (![1, 2].includes(version)) throw unsupportedCapability('Unsupported Responses codecVersion.');
    return version === 1 ? responsesCodec : responsesCodecV2;
  },
};

const privateReasoningFields = z.object({
  content: z.array(z.object({ type: z.literal('reasoning_text'), text: z.string() }).strict()).nullish(),
  reasoning_text: z.string().nullish(),
});

export function normalizeReasoning<T extends ProtocolJsonObject>(
  value: T,
  strict = true,
): {
  value: T;
  removed: string[];
} {
  if (value.type !== 'reasoning') return { value, removed: [] };
  const removed = ['content', 'reasoning_text'].filter((key) => key in value);
  if (!removed.length) return { value, removed };
  if (strict && !privateReasoningFields.safeParse(value).success) throw new GatewayError('invalid_output');
  const normalized: Record<string, JsonValue> = { ...value };
  for (const key of removed) delete normalized[key];
  return { value: normalized as T, removed };
}

export const responsesCodecV2: ResponsesCodec = {
  ...responsesCodec,
  version: 2,
  decodeOutput(items, binding) {
    if (items.some((value) => value.type === 'reasoning' && !hasEncryptedReasoning(value)))
      throw new GatewayError('continuation_unavailable');
    return responsesCodec.decodeOutput(
      items.map((value) => normalizeReasoning(value).value),
      binding,
    );
  },
};

export function decodeToolCalls(
  request: ModelRequest,
  outputItems: readonly ResponsesOutputItem[],
): ModelToolCall[] {
  const toolCalls: ModelToolCall[] = outputItems.flatMap((item, outputIndex) => {
    if (item.kind !== 'function_call') return [];
    const name =
      request.tools.find((tool) => tool.wireName === item.value.name)?.canonicalName ?? item.value.name;
    let args: ModelToolCall['arguments'];
    try {
      args = { kind: 'json', value: JSON.parse(item.value.arguments) as JsonValue };
    } catch {
      args = { kind: 'invalid', raw: item.value.arguments, reason: 'Invalid JSON arguments' };
    }
    return [{ outputIndex, providerCallId: item.value.call_id, toolName: name, arguments: args }];
  });
  if (new Set(toolCalls.map((call) => call.providerCallId)).size !== toolCalls.length)
    throw new GatewayError('invalid_output');
  return toolCalls;
}
