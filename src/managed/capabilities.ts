import { z } from 'zod';
export const enrollment = z
  .object({
    from: z.iso.datetime(),
    until: z.iso.datetime(),
    support: z.email().max(254),
    revision: z.string().regex(/^[\w.-]{1,40}$/),
    fundedBy: z.literal('operator'),
    userCostCents: z.literal(0),
    open: z.boolean(),
    places: z.int().nonnegative(),
  })
  .refine((o) => Date.parse(o.from) < Date.parse(o.until));
const common = {
  surface: z.literal('managed'),
  synthetic: z.literal(false),
  sample: z.never().optional(),
};
export const signedOut = z.object({
  ...common,
  authenticated: z.literal(false),
  next: z.enum(['verify', 'unavailable']),
  enrollment: enrollment.nullable(),
  capabilities: z.object({ verify: z.boolean(), enroll: z.boolean(), reconnect: z.boolean() }),
});
export const deviceDetails = z.object({
  authenticated: z.literal(true),
  deviceId: z.uuid(),
  scope: z.uuid(),
  expiresAt: z.iso.datetime(),
  renewUntil: z.iso.datetime().optional(),
  serviceUntil: z.iso.datetime().optional(),
});
export const offlinePolicy = z
  .strictObject({
    checkedAt: z.iso.datetime(),
    until: z.iso.datetime(),
    minutes: z.int().min(1).max(720),
  })
  .refine(({ checkedAt, until, minutes }) => {
    const difference = Date.parse(until) - Date.parse(checkedAt);
    return difference > 0 && difference <= minutes * 60000;
  });
export type OfflinePolicy = z.infer<typeof offlinePolicy>;
export const signedIn = deviceDetails.extend({
  offline: offlinePolicy.optional(),
  ...common,
  next: z.literal('open'),
  capabilities: z.object({
    verify: z.boolean(),
    devices: z.literal(true),
    personal: z.literal(true),
    setup: z.literal(true),
  }),
});
export const managedSession = z
  .discriminatedUnion('authenticated', [signedOut, signedIn])
  .refine((v) => {
    if (v.authenticated)
      return (
        Date.parse(v.expiresAt) > Date.now() &&
        (!v.renewUntil || Date.parse(v.expiresAt) <= Date.parse(v.renewUntil)) &&
        (!v.serviceUntil ||
          Date.parse(v.renewUntil ?? v.expiresAt) <= Date.parse(v.serviceUntil)) &&
        (!v.offline || Date.parse(v.offline.until) <= Date.parse(v.expiresAt))
      );
    const c = v.capabilities;
    return (
      (!c.enroll || !!(c.verify && v.enrollment?.open && v.enrollment.places > 0)) &&
      (!c.reconnect || c.verify) &&
      (v.next === 'verify') === (c.enroll || c.reconnect)
    );
  });
export type PublicAccess = z.infer<typeof signedOut>;
export type OwnerSession = z.infer<typeof signedIn>;
const reply = { reference: z.uuid() };
export const allocationStatus = z.discriminatedUnion('status', [
  z.object({ ...reply, status: z.literal('pending') }),
  z.object({ ...reply, status: z.literal('retryable'), retryAfterSeconds: z.int().nonnegative() }),
  z.object({
    ...reply,
    status: z.literal('unavailable'),
    reason: z.enum(['capacity', 'closed', 'unavailable']),
    enrollment: enrollment.refine((offer) => offer.open && offer.places > 0).optional(),
  }),
  z.object({
    ...reply,
    status: z.literal('ready'),
    pairingToken: z.string().regex(/^[\w-]{43}$/),
    pairingExpiresAt: z.iso.datetime(),
  }),
]);
