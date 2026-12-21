import { z } from 'zod';
import type { ModelCapabilities } from '@saturn-universe/core';

const positive = z.number().int().positive().safe();
export const thinkingBudgetsSchema = z.record(
  z.string().regex(/^(minimal|low|medium|high|xhigh|max)$/),
  positive.min(1024),
);
const responseCapabilities = z
  .strictObject({
    store: z.enum(['supported', 'omit_verified_stateless', 'unsupported']),
    encryptedReasoning: z.enum(['required', 'not_emitted']),
    encryptedContentInclude: z.enum(['supported', 'not_needed', 'unsupported']),
    assistantPhase: z.enum(['supported', 'not_emitted']),
    reasoningModel: z.boolean(),
    reasoningEfforts: z.array(z.string()),
    reasoningTieBreak: z.enum(['higher', 'lower']).optional(),
    thinkingBudgets: thinkingBudgetsSchema.optional(),
    reasoningSummary: z.boolean(),
    reasoningContexts: z.array(z.string()),
    instructionPlacement: z.enum(['instructions', 'developer_item', 'system_item']),
    parallelToolCallsParameter: z.boolean(),
    truncation: z.enum(['explicit_disabled', 'omit_verified_disabled', 'unsupported']),
    metadataParameter: z.boolean(),
  })
  .transform(({ reasoningTieBreak, thinkingBudgets, ...options }) => ({
    ...options,
    ...(reasoningTieBreak ? { reasoningTieBreak } : {}),
    ...(thinkingBudgets ? { thinkingBudgets } : {}),
  }));
export const capabilities = z.strictObject({
  contextWindow: positive,
  maxOutputTokens: positive,
  tools: z.boolean(),
  parallelToolCalls: z.boolean(),
  structuredOutput: z.boolean(),
  streaming: z.boolean(),
  images: z.boolean(),
  files: z.boolean(),
  responses: responseCapabilities,
});

export const defaultCapabilities: ModelCapabilities = {
  contextWindow: 128000,
  maxOutputTokens: 16384,
  tools: true,
  parallelToolCalls: true,
  structuredOutput: false,
  streaming: true,
  images: false,
  files: false,
  responses: {
    store: 'supported',
    encryptedReasoning: 'not_emitted',
    encryptedContentInclude: 'not_needed',
    assistantPhase: 'supported',
    reasoningModel: false,
    reasoningEfforts: [],
    reasoningSummary: false,
    reasoningContexts: [],
    instructionPlacement: 'instructions',
    parallelToolCallsParameter: false,
    truncation: 'explicit_disabled',
    metadataParameter: false,
  },
};
