import { z } from 'zod';
import { deliveryOutcomes, isEventPosition } from '@saturn-universe/core';
import type { EventPosition, ModelPricing, RunStopDetails } from '@saturn-universe/core';

export const memberActorSchema = z
  .strictObject({
    kind: z.literal('user'),
    id: z.string().min(1),
    memberId: z.string().min(1),
    deviceId: z.string().min(1),
    name: z.string().min(1).max(128),
    role: z.enum(['observer', 'collaborator', 'lead']),
  })
  .refine((value) => value.id === value.memberId);

export const deliveryOutcomeSchema = z.enum(deliveryOutcomes).optional();
export const runResultIdentity = { runId: z.string().min(1), status: z.string().min(1) };
export const eventPositionSchema = z
  .custom<string>(isEventPosition)
  .transform((value) => value as EventPosition);

export const runStopDetailsSchema = z.object({
  pauseReason: z.string().optional(),
  pluginBlock: z.object({ code: z.string(), message: z.string() }).optional(),
});

export type RunStopDetailsSchemaMatchesCore = Assert<
  Equal<Wire<z.output<typeof runStopDetailsSchema>>, Wire<RunStopDetails>>
>;

export const approvalIdentity = {
  approvalId: z.string().min(1),
  toolCallId: z.string().min(1),
};

export const approvalSummary = {
  approvalId: approvalIdentity.approvalId,
  resources: z.array(z.string()).readonly(),
  reason: z.string(),
  operator: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('text'), prompt: z.string() }),
      z.object({ kind: z.literal('external'), prompt: z.string() }),
      z.object({
        kind: z.literal('choice'),
        prompt: z.string(),
        options: z.array(z.object({ id: z.string(), label: z.string() })).readonly(),
      }),
    ])
    .optional(),
};

export function toolApprovalIdentitiesAreUnique(
  targets: readonly { readonly toolCallId: string; readonly approvalId?: string | undefined }[],
): boolean {
  const calls = new Set<string>();
  const approvals = new Set<string>();
  for (const { toolCallId, approvalId } of targets) {
    if (calls.has(toolCallId) || (approvalId !== undefined && approvals.has(approvalId))) return false;
    calls.add(toolCallId);
    if (approvalId !== undefined) approvals.add(approvalId);
  }
  return true;
}

export const modelDisplaySchema = z.object({
  modelId: z.string(),
  reasoningEffort: z.string().optional(),
});

export type ModelDisplay = Readonly<Wire<z.output<typeof modelDisplaySchema>>>;

export const modelPricingSchema = z.object({
  inputPerMillion: z.number(),
  cachedInputPerMillion: z.number().optional(),
  outputPerMillion: z.number(),
});

export type ModelPricingSchemaMatchesContract = Assert<
  Equal<Wire<z.output<typeof modelPricingSchema>>, Wire<ModelPricing>>
>;

// Compare normalized identity because mutual assignability misses extra optional keys.
export type Wire<T> = T extends string
  ? T
  : T extends readonly (infer V)[]
    ? Wire<V>[]
    : T extends object
      ? {
          -readonly [K in keyof T]: Wire<Exclude<T[K], undefined>>;
        }
      : T;
export type Assert<T extends true> = T;
export type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
