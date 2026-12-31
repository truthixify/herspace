import { z } from 'zod';

export const removalReceipt = z.strictObject({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  activeBy: z.iso.datetime(),
  backupsBy: z.iso.datetime(),
  activeAt: z.iso.datetime().nullable(),
  active: z.enum(['retained', 'blocked', 'pending', 'removed']),
  activeOverdue: z.boolean(),
  memory: z.enum([
    'not-shared',
    'awaiting-approval',
    'pending',
    'processing',
    'blocked',
    'verified-removed',
  ]),
  backups: z.enum(['not-requested', 'suppressed', 'expiry-unverified', 'verified-expired']),
  box: z.literal('owner-controlled'),
  downloads: z.literal('owner-controlled'),
  otherProviders: z.literal('check-retention'),
  devices: z.enum(['not-requested', 'clear-on-contact']),
});

export function canRetire(
  result: z.infer<typeof removalReceipt>,
  operation: string,
  created: number,
) {
  return (
    result.id === operation &&
    Date.parse(result.createdAt) === created &&
    result.active === 'removed' &&
    result.activeAt !== null &&
    Date.parse(result.activeAt) >= created &&
    result.devices === 'clear-on-contact' &&
    result.backups !== 'not-requested' &&
    (result.memory === 'not-shared' || result.memory === 'verified-removed')
  );
}

export const protectionRevision = z.strictObject({
  generation: z.uuid(),
  revision: z.int().nonnegative(),
});
export const registerPage = z.strictObject({
  position: protectionRevision,
  next: z.int().nonnegative(),
  entries: z
    .array(
      z.strictObject({
        operation: z.string().regex(/^[a-f0-9]{64}$/),
        version: z.int().positive(),
        receipt: removalReceipt,
      }),
    )
    .max(16),
});
