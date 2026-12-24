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
  readonly raw: number;
  readonly expires: number;
}

// Small prompts are dominated by framing. Keep short-lived numerical evidence only,
// never the prompt, binding, credential reference or provider response.
const MIN_CALIBRATION_INPUT = 4096;
const SAMPLE_TTL_MS = 30 * 60_000;

export class TokenEstimateCalibration {
  private readonly samples = new Map<string, CalibrationSample[]>();
  private readonly rejections = new Map<string, { raw: number; expires: number }>();

  constructor(
    private readonly hash: (value: unknown) => string,
    private readonly now = () => performance.now(),
  ) {}

  private recent(key: string) {
    const now = this.now();
    return (this.samples.get(key) ?? []).filter((sample) => sample.expires > now);
  }

  // A rejection bounds the usable prompt size but says nothing about the actual
  // token count. Keep replay estimates (which include prior usage) separate.
  observeOverflow(model: ModelRef, binding: ProviderBinding, append: boolean, raw: number) {
    if (!Number.isSafeInteger(raw) || raw < MIN_CALIBRATION_INPUT) return;
    const key = this.hash([model, binding, append]);
    const previous = this.rejections.get(key);
    const now = this.now();
    if (previous && previous.expires > now && previous.raw < raw) return;
    this.rejections.delete(key);
    if (this.rejections.size >= 64) this.rejections.delete(this.rejections.keys().next().value!);
    this.rejections.set(key, { raw, expires: now + SAMPLE_TTL_MS });
  }

  observeAcceptance(model: ModelRef, binding: ProviderBinding, append: boolean, raw: number) {
    const key = this.hash([model, binding, append]);
    const rejected = this.rejections.get(key);
    if (rejected && Number.isSafeInteger(raw) && raw >= rejected.raw) this.rejections.delete(key);
  }

  rejectionThreshold(model: ModelRef, binding: ProviderBinding, append: boolean): number {
    const rejected = this.rejections.get(this.hash([model, binding, append]));
    return rejected && rejected.expires > this.now() ? Math.floor(rejected.raw * 0.95) : Infinity;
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
    samples.push({ group, digest, ratio, raw: raw.inputTokens, expires: this.now() + SAMPLE_TTL_MS });
    this.samples.delete(key);
    if (this.samples.size >= 64) this.samples.delete(this.samples.keys().next().value!);
    this.samples.set(key, samples.slice(-9));
  }

  /** Capture one factor per planning pass so concurrent responses cannot change a retry budget. */
  adjustment(model: ModelRef, binding: ProviderBinding): (raw: number) => number {
    const samples = this.recent(this.hash([model, binding])).reverse();
    const median =
      samples.slice().sort((a, b) => a.ratio - b.ratio)[Math.floor((samples.length - 1) / 2)]?.ratio ?? 1;
    const factor = Math.min(samples.length < 3 ? 1.15 : 1.25, median);
    return (raw) => {
      if (raw < MIN_CALIBRATION_INPUT) return raw;
      // Short summaries can dominate the median while a long conversation grows.
      // Give the latest comparable report the same limited weight as a first sample.
      const recent = samples.find((sample) => sample.raw >= raw / 2 && sample.raw <= raw * 2);
      // Ignore rounding noise when a short summary reports its rounded reservation.
      const correction =
        recent && recent.ratio > factor + 1 / recent.raw
          ? Math.max(factor, Math.min(1.15, recent.ratio))
          : factor;
      return correction <= 1 ? raw : Math.ceil(raw * correction);
    };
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
    // On a verified append the provider already counted the entire prefix. Bound
    // drift on that measurement, while still charging the full output and suffix.
    const previous = replay.usage.inputTokens;
    const padded = Math.ceil(previous * 1.1);
    const prefix =
      replay.unchangedConfiguration && replay.usage.accuracy === 'reported'
        ? Math.min(padded, previous + 16_384)
        : padded;
    return (
      prefix +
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
