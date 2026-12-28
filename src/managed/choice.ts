import { z } from 'zod';

export const choice = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('export'), format: z.enum(['text', 'json']) }),
  z.strictObject({
    type: z.literal('entry'),
    id: z.uuid(),
    revision: z.int().positive(),
    cleanup: z.boolean(),
  }),
  z.strictObject({ type: z.literal('memory') }),
  z.strictObject({ type: z.literal('retry'), cleanup: z.literal(true) }),
  z.strictObject({ type: z.literal('closure'), cleanup: z.boolean() }),
  z.strictObject({
    type: z.literal('endpoint'),
    target: z
      .string()
      .max(253)
      .regex(/^https:\/\/[a-z\d.-]+\.[a-z]{2,}$/),
  }),
]);
export type Choice = z.infer<typeof choice>;
export const choicePurpose = (value: Choice) =>
  value.type === 'entry' || value.type === 'memory' ? 'remove' : value.type;
export const choiceBytes = (operation: string, value: Choice) =>
  JSON.stringify([operation, choice.parse(value)]);
