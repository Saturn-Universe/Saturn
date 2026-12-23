import { RuntimeError } from '@saturn-universe/core';
import type { AutoCompactionOptions, RetryPolicy } from '@saturn-universe/core';
import { z } from 'zod';

const positive = z.number().int().positive().safe();
const nonnegative = z.number().int().nonnegative().safe();
const ratio = z.number().gt(0).lte(1);
const emptyRatio = z.number().gte(0).lte(1);

export const modeRetrySchema = z
  .strictObject({
    model_max_attempts_per_call: positive.optional(),
    tool_max_attempts_per_call: positive.optional(),
    tool_outcome_policy: z.enum(['agent_first', 'manual_review']).optional(),
    base_delay_ms: positive.optional(),
    max_delay_ms: positive.optional(),
    transport_base_delay_ms: positive.optional(),
    transport_max_delay_ms: positive.optional(),
  })
  .refine(
    ({ base_delay_ms, max_delay_ms }) =>
      base_delay_ms === undefined || max_delay_ms === undefined || base_delay_ms <= max_delay_ms,
  );

export const modeCompactionSchema = z.strictObject({
  enabled: z.boolean().optional(),
  threshold_ratio: ratio.optional(),
  threshold_tokens: positive.optional(),
  prewarm: z.boolean().optional(),
  max_headroom_tokens: nonnegative.optional(),
  headroom_ratio: emptyRatio.optional(),
  min_recent_steps: nonnegative.optional(),
  tail_window_ratio: emptyRatio.optional(),
  preflight_window_ratio: ratio.optional(),
  max_halvings: nonnegative.optional(),
  min_prefix_chars: nonnegative.optional(),
  summary_timeout_ms: positive.optional(),
});

export function readModeRetry(raw: z.output<typeof modeRetrySchema>): Partial<RetryPolicy> {
  const {
    model_max_attempts_per_call,
    tool_max_attempts_per_call,
    tool_outcome_policy,
    base_delay_ms,
    max_delay_ms,
    transport_base_delay_ms,
    transport_max_delay_ms,
  } = raw;
  return {
    ...(model_max_attempts_per_call !== undefined
      ? { modelMaxAttemptsPerCall: model_max_attempts_per_call }
      : {}),
    ...(tool_max_attempts_per_call !== undefined
      ? { toolMaxAttemptsPerCall: tool_max_attempts_per_call }
      : {}),
    ...(tool_outcome_policy === undefined ? {} : { toolOutcomePolicy: tool_outcome_policy }),
    ...(base_delay_ms !== undefined ? { baseDelayMs: base_delay_ms } : {}),
    ...(max_delay_ms !== undefined ? { maxDelayMs: max_delay_ms } : {}),
    ...(transport_base_delay_ms !== undefined ? { transportBaseDelayMs: transport_base_delay_ms } : {}),
    ...(transport_max_delay_ms !== undefined ? { transportMaxDelayMs: transport_max_delay_ms } : {}),
  };
}

export function resolveRetryPolicy(
  mode?: Partial<RetryPolicy>,
  explicit?: Partial<RetryPolicy>,
): RetryPolicy {
  const retry: RetryPolicy = {
    modelMaxAttemptsPerCall: 7,
    toolMaxAttemptsPerCall: 3,
    toolOutcomePolicy: 'agent_first',
    baseDelayMs: 2000,
    maxDelayMs: 5000,
    ...mode,
    ...explicit,
  };
  const { toolOutcomePolicy: outcomePolicy, ...policy } = retry;
  if (
    (outcomePolicy !== 'agent_first' && outcomePolicy !== 'manual_review') ||
    Object.values(policy).some((value) => !Number.isSafeInteger(value) || value < 1) ||
    policy.baseDelayMs > policy.maxDelayMs ||
    (policy.transportBaseDelayMs ?? 2_000) > (policy.transportMaxDelayMs ?? 30_000)
  ) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      'Retry values must be positive integers and base delay must not exceed max delay',
    );
  }
  return retry;
}

export function readModeCompaction(raw: z.output<typeof modeCompactionSchema>): AutoCompactionOptions {
  return {
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    ...(raw.threshold_ratio !== undefined ? { thresholdRatio: raw.threshold_ratio } : {}),
    ...(raw.prewarm !== undefined ? { prewarm: raw.prewarm } : {}),
    ...(raw.threshold_tokens !== undefined ? { thresholdTokens: raw.threshold_tokens } : {}),
    ...(raw.max_headroom_tokens !== undefined ? { maxHeadroomTokens: raw.max_headroom_tokens } : {}),
    ...(raw.headroom_ratio !== undefined ? { headroomRatio: raw.headroom_ratio } : {}),
    ...(raw.min_recent_steps !== undefined ? { minRecentSteps: raw.min_recent_steps } : {}),
    ...(raw.tail_window_ratio !== undefined ? { tailWindowRatio: raw.tail_window_ratio } : {}),
    ...(raw.preflight_window_ratio !== undefined ? { preflightWindowRatio: raw.preflight_window_ratio } : {}),
    ...(raw.max_halvings !== undefined ? { maxHalvings: raw.max_halvings } : {}),
    ...(raw.min_prefix_chars !== undefined ? { minPrefixChars: raw.min_prefix_chars } : {}),
    ...(raw.summary_timeout_ms !== undefined ? { summaryTimeoutMs: raw.summary_timeout_ms } : {}),
  };
}
