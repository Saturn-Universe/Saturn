import type {
  JsonValue,
  ModelRef,
  ProviderBinding,
  ResponsesHistoryPlan,
  ResponsesInputItem,
  TokenCounter,
  TokenEstimate,
  Usage,
} from './contracts.js';
import { RuntimeError } from './diagnostics.js';

const CONSERVATIVE_MARGIN = 1.12;
const ASCII_BYTES_PER_TOKEN = 3.4;
const NON_ASCII_TOKENS_PER_CODEPOINT = 1.3;
// Compressed image size is unrelated to the provider's vision token count.
const IMAGE_TOKEN_RESERVE = 4096;

interface CalibrationSample {
  readonly group: string;
  readonly digest: string;
  readonly ratio: number;
  readonly expires: number;
}

// Small prompts are dominated by framing. Keep short-lived numerical evidence only,
// never the prompt, binding, credential reference or provider response.
const MIN_CALIBRATION_INPUT = 4096;
const SAMPLE_TTL_MS = 30 * 60_000;

export class TokenEstimateCalibration {
  private readonly samples = new Map<string, CalibrationSample[]>();

  constructor(
    private readonly hash: (value: unknown) => string,
    private readonly now = () => performance.now(),
  ) {}

  private recent(key: string) {
    const now = this.now();
    return (this.samples.get(key) ?? []).filter((sample) => sample.expires > now);
  }

  observe(
    model: ModelRef,
    binding: ProviderBinding,
    group: string,
    digest: string,
    raw: TokenEstimate,
    usage: Usage,
  ) {
    if (
      raw.accuracy !== 'conservative_estimate' ||
      usage.accuracy !== 'reported' ||
      !group ||
      !digest ||
      !Number.isSafeInteger(raw.inputTokens) ||
      raw.inputTokens < MIN_CALIBRATION_INPUT ||
      !Number.isSafeInteger(usage.inputTokens) ||
      usage.inputTokens <= 0 ||
      (usage.cachedInputTokens !== undefined &&
        (!Number.isSafeInteger(usage.cachedInputTokens) ||
          usage.cachedInputTokens < 0 ||
          usage.cachedInputTokens > usage.inputTokens))
    )
      return;
    // Cached input is already included. Discard implausible partial or cumulative reports.
    const ratio = usage.inputTokens / raw.inputTokens;
    if (ratio < 0.5 || ratio > 1.75) return;
    const key = this.hash([model, binding]);
    const samples = this.recent(key);
    if (samples.some((sample) => sample.group === group || sample.digest === digest)) return;
    samples.push({ group, digest, ratio, expires: this.now() + SAMPLE_TTL_MS });
    this.samples.delete(key);
    if (this.samples.size >= 64) this.samples.delete(this.samples.keys().next().value!);
    this.samples.set(key, samples.slice(-9));
  }

  /** Capture one factor per planning pass so concurrent responses cannot change a retry budget. */
  adjustment(model: ModelRef, binding: ProviderBinding): (raw: number) => number {
    const samples = this.recent(this.hash([model, binding])).sort((a, b) => a.ratio - b.ratio);
    const median = samples[Math.floor((samples.length - 1) / 2)]?.ratio ?? 1;
    const factor = Math.min(samples.length < 3 ? 1.15 : 1.25, median);
    return (raw) => (raw < MIN_CALIBRATION_INPUT || factor <= 1 ? raw : Math.ceil(raw * factor));
  }
}

export function estimateStringTokens(text: string, padding = 0.5): number {
  let asciiBytes = 0;
  let nonAsciiCodepoints = 0;
  for (const character of text) {
    if (character.charCodeAt(0) < 0x80) asciiBytes++;
    else nonAsciiCodepoints++;
  }
  const raw =
    asciiBytes / ASCII_BYTES_PER_TOKEN + nonAsciiCodepoints * NON_ASCII_TOKENS_PER_CODEPOINT + padding;
  return Math.max(1, Math.ceil(raw * CONSERVATIVE_MARGIN));
}

// Charge logical fields and framing without charging opaque IDs or encrypted blobs.
function visibleTokens(value: JsonValue, chargeImages = false): number {
  if (typeof value === 'string') return estimateStringTokens(value);
  if (value === null || typeof value !== 'object') return estimateStringTokens(String(value));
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

export function estimateResponsesInputTokens({
  responses,
  tools,
  replay,
  opaqueReasoningBounds,
}: Pick<Parameters<TokenCounter['estimate']>[0], 'tools' | 'replay' | 'opaqueReasoningBounds'> & {
  readonly responses: Pick<ResponsesHistoryPlan, 'instructions' | 'fullInput'>;
}): number {
  const items = responses.fullInput;
  if (replay) {
    const replayedOutput = items.slice(replay.outputStart, replay.inputCount);
    const framing = replayedOutput.length * 10;
    const visibleOutput = replayedOutput.reduce((sum, item) => sum + itemTokens(item), 0);
    // Previous reported input includes the unchanged instructions and tool schemas.
    return (
      Math.ceil(replay.usage.inputTokens * 1.1) +
      Math.max(replay.usage.outputTokens + framing, visibleOutput) +
      32 +
      items.slice(replay.inputCount).reduce((sum, item) => sum + itemTokens(item), 0)
    );
  }

  let inputTokens =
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
  return inputTokens;
}
