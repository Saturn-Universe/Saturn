import { RuntimeError } from '@saturn-universe/core';
import type { JsonSchema, JsonValue, OperatorPrompt, ToolBinding } from '@saturn-universe/core';
import { z } from 'zod';

export const askOperatorToolName = 'ask_operator';
const operatorPrompt = z.strictObject({
  kind: z.enum(['text', 'external', 'choice']),
  prompt: z.string().trim().min(1).max(4000),
  options: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
        label: z.string().trim().min(1).max(256),
      }),
    )
    .min(2)
    .max(12)
    .optional()
    .describe('Options with unique IDs, required for choice requests.'),
});
const { $schema: _draft, ...inputSchema } = z.toJSONSchema(operatorPrompt);

export function readOperatorPrompt(value: JsonValue): OperatorPrompt | undefined {
  const parsed = operatorPrompt.safeParse(value);
  if (!parsed.success) return undefined;
  const { kind, prompt, options } = parsed.data;
  if (kind !== 'choice') return options === undefined ? { kind, prompt } : undefined;
  if (!options || new Set(options.map(({ id }) => id)).size !== options.length) return undefined;
  return { kind, prompt, options };
}

export function createAskOperatorTool(): ToolBinding {
  return {
    definition: {
      name: askOperatorToolName,
      version: '1',
      description:
        'Pause this Agent for an operator response. Use text for clarification, choice for selecting an option, or external to ask the operator to complete an action outside Saturn and confirm completion. Do not request credentials or verification codes.',
      inputSchema: inputSchema as JsonSchema,
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 5000,
    },
    handler: {
      async invoke() {
        throw new RuntimeError('OPERATOR_RESPONSE_REQUIRED', 'The Host must supply an operator response');
      },
    },
  };
}
