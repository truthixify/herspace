import { z } from 'zod';

const proof = z.string().regex(/^[\w-]{43}$/);
const hash = z.string().regex(/^[\da-f]{64}$/);
const principal = z.strictObject({ job: z.uuid(), device: z.uuid(), session: z.uuid() });
const channel = z.enum(['web', 'ios', 'android']);
export const boxAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('status'), principal }),
  z.strictObject({ type: z.literal('start'), principal, terms: hash }),
  z.strictObject({ type: z.literal('open'), ticket: proof }),
  z.strictObject({
    type: z.literal('callback'),
    state: proof,
    browser: proof,
    code: z
      .string()
      .regex(/^[\w.~-]{1,2048}$/)
      .optional(),
  }),
  z.strictObject({ type: z.literal('finish'), principal, reply: proof }),
  z.strictObject({ type: z.literal('connect'), principal, confirmation: proof }),
  z.strictObject({ type: z.literal('disconnect'), principal }),
  z.strictObject({ type: z.literal('cancel'), principal }),
]);
export type BoxAction = z.infer<typeof boxAction>;
export type BoxPrincipal = z.infer<typeof principal>;
export const boxResult = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('status'),
    terms: hash,
    retention: z.string(),
    removal: z.string(),
    linked: z.boolean(),
    pendingDisconnect: z.boolean(),
  }),
  z.strictObject({ type: z.literal('start'), ticket: proof }),
  z.strictObject({ type: z.literal('open'), destination: z.url(), browser: proof }),
  z.strictObject({ type: z.literal('callback'), reply: proof, client: channel }),
  z.strictObject({
    type: z.literal('finish'),
    account: z.string().regex(/^\d{1,32}$/),
    confirmation: proof,
  }),
  z.strictObject({ type: z.literal('connect'), verified: z.literal(true) }),
  z.strictObject({ type: z.literal('disconnect'), verified: z.literal(true) }),
  z.strictObject({ type: z.literal('cancel') }),
  z.strictObject({
    type: z.literal('failure'),
    reason: z.enum([
      'unavailable',
      'mismatch',
      'expired',
      'cancelled',
      'changed',
      'unconfirmed',
      'busy',
    ]),
  }),
]);
export type BoxResult = z.infer<typeof boxResult>;
