import { z } from 'zod';
import { namedTimeZone } from './time-zone.js';

const date = z.iso.date().refine((day) => day >= '1900-01-01' && day < '9999-12-31');
const hour = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const text = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^\p{Cc}\p{Cf}]*$/u);
const zone = namedTimeZone.refine((zone) => !/^[+-]/.test(zone));
export const dateRange = z
  .strictObject({ from: date, to: date })
  .refine((range) => range.from <= range.to);
export const questions = z.array(text).max(30);
const identity = { id: z.string().min(1).max(128), revision: z.int().positive() };
const reference = z.discriminatedUnion('kind', [
  z.strictObject({ ...identity, kind: z.enum(['log', 'movement', 'period', 'care', 'episode']) }),
  z.strictObject({
    ...identity,
    kind: z.literal('report'),
    field: z.int().nonnegative(),
    version: z.int().positive(),
  }),
]);
export type Reference = z.infer<typeof reference>;
export function referenceId(ref: Reference) {
  return JSON.stringify([
    ref.kind,
    ref.id,
    ref.revision,
    ...(ref.kind === 'report' ? [ref.version, ref.field] : []),
  ]);
}
export const references = z
  .array(reference)
  .max(300)
  .refine((rows) => new Set(rows.map(referenceId)).size === rows.length);
export const plan = z.strictObject({
  title: text.max(120),
  date,
  time: hour.nullable(),
  zone,
  checklist: z.array(z.strictObject({ text, done: z.boolean() })).max(30),
  questions,
  reminder: z.strictObject({ date, time: hour }).nullable(),
  range: dateRange,
  selected: references,
  includeAppointment: z.boolean(),
});
export const appointment = plan.extend({
  id: z.uuid(),
  profile_id: z.string(),
  revision: z.int().positive(),
  startsAt: z.iso.datetime(),
  remindAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  cancelledAt: z.iso.datetime().nullable(),
});
export type Plan = z.infer<typeof plan>;
export type Appointment = z.infer<typeof appointment>;
export const visitPrefix = ':appointment_prep:visit:';
export const labels = {
  period: 'Period',
  episode: 'Pregnancy history',
  log: 'Check-in',
  movement: 'Movement',
  care: 'Care',
  report: 'Reviewed result',
};
