import { RuntimeError } from '@saturn-universe/core';
import type { JsonValue, ResponsesInputItem, TokenCounter } from '@saturn-universe/core';

const CONSERVATIVE_MARGIN = 1.12;
const ASCII_BYTES_PER_TOKEN = 3.4;
const NON_ASCII_TOKENS_PER_CODEPOINT = 1.3;
// Provider-specific vision tokenizers are unavailable here. The tool input size limit
// acts on bytes separately; compressed image data has no relation to language tokens.
const IMAGE_TOKEN_RESERVE = 4096;

export function estimateStringTokens(text: string, padding = 0.5): number {
  let asciiBytes = 0;
  let nonAsciiCodepoints = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    if (code < 0x80) {
      asciiBytes++;
      i++;
    } else {
      nonAsciiCodepoints++;
      i += code > 0xffff ? 2 : 1;
    }
  }
  const raw =
    asciiBytes / ASCII_BYTES_PER_TOKEN + nonAsciiCodepoints * NON_ASCII_TOKENS_PER_CODEPOINT + padding;
  return Math.max(1, Math.ceil(raw * CONSERVATIVE_MARGIN));
}

// Calibrated BPE-aware estimator with conservative margin. Charges logical fields and
// framing without 1-byte-per-token inflation or charging opaque IDs / encrypted blobs.
function visibleTokens(value: JsonValue, chargeImages = false): number {
  if (typeof value === 'string') return estimateStringTokens(value);
  if (value === null || typeof value !== 'object')
    return Math.max(1, Math.ceil((String(value).length / ASCII_BYTES_PER_TOKEN + 0.5) * CONSERVATIVE_MARGIN));
  if (Array.isArray(value))
    return 1 + value.reduce((sum, entry) => sum + visibleTokens(entry, chargeImages), 0);
  if (
    chargeImages &&
    'type' in value &&
    value.type === 'input_image' &&
    'image_url' in value &&
    typeof value.image_url === 'string'
  )
    return IMAGE_TOKEN_RESERVE;
  return (
    1 +
    Object.entries(value).reduce(
      (sum, [key, entry]) => sum + estimateStringTokens(key, 0) + visibleTokens(entry, chargeImages),
      0,
    )
  );
}

function itemTokens(item: ResponsesInputItem): number {
  const { id: _id, call_id: _callId, encrypted_content: _encrypted, ...visible } = item;
  return 10 + visibleTokens(visible, true);
}

export const responsesTokenCounter: TokenCounter = {
  async estimate({ responses, tools, replay, opaqueReasoningBounds }) {
    const items = responses.fullInput;
    let inputTokens: number;
    if (replay) {
      const replayedOutput = items.slice(replay.outputStart, replay.inputCount);
      const framing = replayedOutput.length * 10;
      const visibleOutput = replayedOutput.reduce((sum, item) => sum + itemTokens(item), 0);
      // The previous reported input includes the unchanged instructions and tool schemas.
      inputTokens =
        Math.ceil(replay.usage.inputTokens * 1.1) +
        Math.max(replay.usage.outputTokens + framing, visibleOutput) +
        32;
      for (const item of items.slice(replay.inputCount)) inputTokens += itemTokens(item);
    } else {
      inputTokens =
        32 +
        (responses.instructions ? estimateStringTokens(responses.instructions) : 0) +
        visibleTokens(
          tools.map((tool) => ({
            name: tool.wireName,
            description: tool.description,
            parameters: tool.inputSchema,
          })),
        );
      for (const [index, item] of items.entries()) {
        inputTokens += itemTokens(item) + (opaqueReasoningBounds?.get(index) ?? 0);
        if (
          item.type === 'reasoning' &&
          typeof item.encrypted_content === 'string' &&
          !opaqueReasoningBounds?.has(index)
        )
          throw new RuntimeError('UNESTIMABLE_CONTINUATION', '原生推理续接缺少可用的历史用量');
      }
    }
    return { inputTokens, accuracy: 'conservative_estimate' };
  },
};
