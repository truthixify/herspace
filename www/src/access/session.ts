import { guidanceKeys } from '../../../src/domain/safety-rules';
import { z } from 'zod';
import { managedSession } from '../../../src/managed/capabilities';
import type { State } from '../api';

export function confirmSession(value: unknown) {
  const parsed = managedSession.safeParse(value);
  if (!parsed.success)
    throw new Error(
      'The service could not confirm this account. Check your connection and try again.',
    );
  return parsed.data;
}
const check = z.object({
  mode: z.literal('live'),
  demo: z.literal(false),
  profile: z.object({ id: z.literal('owner') }),
  setup: z
    .object({
      goal: z.enum(['cycle', 'pregnancy', 'wellbeing']).nullable(),
      completedAt: z.iso.datetime(),
    })
    .nullable(),
  safetyNotice: z
    .object({
      id: z.uuid(),
      action: z.enum(guidanceKeys),
      message: z.string(),
      rulesVersion: z.string(),
    })
    .nullable(),
  syncedAt: z.iso.datetime(),
  consents: z
    .array(
      z.object({
        purpose: z.enum([
          'box',
          'voice',
          'memory',
          'model',
          'document-memory',
          'document-model',
          'audit',
        ]),
        fixture: z.literal(false),
        availability: z.enum(['unavailable', 'configured', 'degraded']),
        permission: z.enum(['undecided', 'declined', 'withdrawn', 'review', 'allowed']),
        status: z.enum(['unavailable', 'off', 'waiting', 'degraded', 'on']),
        enabled: z.boolean(),
        granted: z.boolean(),
      }),
    )
    .length(7)
    .refine((items) => new Set(items.map((i) => i.purpose)).size === 7),
  reminderSchedule: z.object({
    revision: z.int().positive(),
    items: z.array(z.object({ id: z.string() })),
  }),
  records: z.array(z.object({ id: z.string() })),
  conversations: z.array(z.object({ id: z.string() })),
  reminders: z.array(z.object({ id: z.string() })),
});
export function validateSpace(state: State, configured = false) {
  if (
    !state ||
    state.demo ||
    state.profile?.id !== 'owner' ||
    (!__HERSPACE_DEV__ && !check.safeParse(state).success) ||
    (configured && !state.setup)
  )
    throw new Error(
      'Your private space could not be confirmed. Try again before entering any information.',
    );
  return state;
}
