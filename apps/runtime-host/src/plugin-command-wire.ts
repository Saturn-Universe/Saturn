import { z } from 'zod';
import { pluginCommandSchema } from '@saturn-universe/protocol';

const line = z
  .string()
  .max(1024)
  .regex(/^[^\p{Cc}\p{Cf}]*$/u);
const body = z
  .string()
  .max(64000)
  .regex(/^[^\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}]*$/u);
export const commandInput = z.strictObject({
  command: pluginCommandSchema,
  modeRef: line,
  args: line,
  root: z.string(),
  configFile: z.string().optional(),
});
export type CommandInput = z.input<typeof commandInput>;
export const commandMessage = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('select'),
    title: line,
    subtitle: line.optional(),
    options: z
      .array(
        z.strictObject({
          id: line.min(1),
          label: line,
          meta: line.optional(),
          current: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(128),
  }),
  z.strictObject({ kind: z.literal('input'), label: line }),
  z.strictObject({ kind: z.literal('page'), title: line, text: body }),
  z.strictObject({ kind: z.literal('notify'), text: body }),
  z.strictObject({ kind: z.literal('done') }),
  z.strictObject({ kind: z.literal('error') }),
]);
export type CommandMessage = z.infer<typeof commandMessage>;
export type PluginPrompt = Exclude<CommandMessage, { kind: 'done' | 'error' }>;
