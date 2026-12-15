import { z } from 'zod';
import {
  approvalIdentity,
  approvalSummary,
  deliveryOutcomeSchema,
  runResultIdentity,
  memberActorSchema,
  runStopDetailsSchema,
  toolApprovalIdentitiesAreUnique,
} from './wire-shapes.js';

const toolError = z.object({ code: z.string(), message: z.string() });
const previewText = z.string().max(240).optional();
const reconciliationPreview = z.strictObject({
  target: previewText,
  reason: previewText,
  reference: previewText,
  handle: previewText,
  error: previewText,
  stdout: previewText,
  stderr: previewText,
  output: previewText,
});

export type ToolReconciliationPreview = Readonly<z.output<typeof reconciliationPreview>>;

const toolDetails = z
  .object({
    call: z.object({
      id: approvalIdentity.toolCallId,
      toolName: z.string(),
      arguments: z.unknown().optional(),
    }),
    status: z.string(),
    memberId: z.string().optional(),
    reconciliationPreview: reconciliationPreview.optional(),
    result: z
      .object({
        effect: z.string().optional(),
        outcome: z.object({ status: z.string(), error: toolError.optional() }),
      })
      .optional(),
    lastFailure: z.object({ error: toolError }).optional(),
    approval: z
      .object({
        status: z.string(),
        request: z
          .object({ ...approvalSummary, toolCallId: approvalIdentity.toolCallId })
          .partial({ resources: true, reason: true, toolCallId: true }),
        decision: z
          .object({
            ...approvalIdentity,
            decidedAt: z.string(),
            approved: z.boolean().optional(),
            decidedBy: z.string().optional(),
          })
          .partial({ approvalId: true, toolCallId: true })
          .optional(),
      })
      .optional(),
  })
  .refine(({ call, approval }) => {
    if (!approval) return true;
    const { request, decision } = approval;
    return (
      (request.toolCallId === undefined || request.toolCallId === call.id) &&
      (decision?.toolCallId === undefined || decision.toolCallId === call.id) &&
      (decision?.approvalId === undefined || decision.approvalId === request.approvalId)
    );
  });

const runQueryResult = z.object({
  ...runResultIdentity,
  deliveryOutcome: deliveryOutcomeSchema,
  deliveries: z
    .array(
      z.object({
        agentSessionId: z.string(),
        memberId: z.string(),
        commandId: z.string(),
        status: z.enum(['accepted', 'delivered', 'undelivered']),
        actor: z.union([memberActorSchema, z.object({ kind: z.string(), id: z.string() })]),
      }),
    )
    .readonly()
    .optional(),
  ...runStopDetailsSchema.shape,
  startedAt: z
    .string()
    .refine((value) => Number.isFinite(Date.parse(value)))
    .optional(),
  error: z.object({ code: z.string(), diagnosticId: z.string(), message: z.string().optional() }).optional(),
  turns: z
    .array(z.object({ id: z.string(), status: z.string() }))
    .readonly()
    .optional(),
  steps: z
    .array(z.object({ id: z.string(), kind: z.string(), status: z.string() }))
    .readonly()
    .optional(),
  tools: z
    .array(toolDetails)
    .refine((tools) =>
      toolApprovalIdentitiesAreUnique(
        tools.map(({ call, approval }) => ({
          toolCallId: call.id,
          approvalId: approval?.request.approvalId,
        })),
      ),
    )
    .readonly()
    .optional(),
});

export type RunQueryResult = Readonly<z.output<typeof runQueryResult>>;

export function validRunQueryResult(value: unknown, runId: string): boolean {
  const result = runQueryResult.safeParse(value);
  return result.success && result.data.runId === runId;
}
