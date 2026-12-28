import { z } from 'zod';
import { localTime } from '../../src/domain/dates.js';
import { guidanceKeys } from '../../src/domain/safety-rules.js';
import type { Capture } from '../../src/server/receipts.js';
const level = z.enum(['normal', 'caution', 'urgent']);
export const receiptSchema = z.object({
  clientEventId: z.string(),
  entryId: z.string().min(1),
  receivedAt: z.iso.datetime(),
  revision: z.int().positive(),
  replayed: z.boolean(),
});
const periodAck = z.object({
  receipt: receiptSchema,
  period: z.object({
    id: z.string().min(1),
    start_date: z.iso.date(),
    created_at: z.iso.datetime(),
  }),
});
export function confirmedPeriod(value: unknown, capture: Capture, payload: object) {
  const result = periodAck.safeParse(value);
  if (!result.success || !('start_date' in payload)) return false;
  const { receipt, period } = result.data;
  return (
    receipt.clientEventId === capture.clientEventId &&
    receipt.entryId === period.id &&
    period.start_date === payload.start_date &&
    period.created_at === capture.occurredAt
  );
}
const ack = z.object({
  receipt: receiptSchema,
  episodeId: z.string().min(1).nullable(),
  origin: z.enum(['web', 'ios', 'android']),
  timeZone: z.string().min(1),
  log: z.object({ id: z.string().min(1), created_at: z.iso.datetime(), log_date: z.iso.date() }),
  safetyLevel: level,
  memoryStatus: z.enum([
    'off',
    'pending',
    'sending',
    'retry',
    'uncertain',
    'complete',
    'failed',
    'cancelled',
  ]),
  safety: z.object({
    level,
    rulesVersion: z.string(),
    reasons: z.array(z.string()),
    guidance: z.enum(guidanceKeys).optional(),
    actionAdvice: z.array(z.string()),
    addToVisitBrief: z.boolean(),
    bannerTitle: z.string().optional(),
    bannerBody: z.string().optional(),
  }),
});

export type SavedLog = z.infer<typeof ack>;
export function confirmedLog(result: unknown, capture: Capture, payload: object) {
  const checked = ack.safeParse(result);
  if (!checked.success) return;
  const { log, receipt, safety, safetyLevel } = checked.data;
  const date =
    'log_date' in payload && payload.log_date
      ? payload.log_date
      : localTime(new Date(capture.occurredAt), capture.timeZone).date;
  if (
    checked.data.episodeId === (capture.episodeId ?? null) &&
    checked.data.origin === capture.origin &&
    checked.data.timeZone === capture.timeZone &&
    receipt.revision === 1 &&
    receipt.clientEventId === capture.clientEventId &&
    receipt.entryId === log.id &&
    safetyLevel === safety.level &&
    log.created_at === capture.occurredAt &&
    date === log.log_date
  )
    return checked.data;
}
const clock = z.object({
  receipt: receiptSchema,
  accepted: z.boolean(),
  existing: z.boolean(),
  memoryStatus: ack.shape.memoryStatus,
  safety: ack.shape.safety,
  session: z.object({
    id: z.string(),
    activity_id: z.string(),
    completed_at: z.iso.datetime().nullable(),
    pain_before: z.int().nullable(),
    pain_after: z.int().nullable(),
    helped: z.int().nullable(),
    notes: z.string(),
  }),
  timer: z.object({
    id: z.string(),
    revision: z.int().positive(),
    measuredAt: z.iso.datetime(),
    state: z.enum(['running', 'paused', 'stopped', 'cancelled', 'completed']),
    here: z.boolean(),
    durationMs: z.int().positive(),
    elapsedMs: z.int().nonnegative(),
  }),
});
export function confirmedCare(result: unknown, capture: Capture, payload: object) {
  const parsed = clock.safeParse(result);
  if (!parsed.success || !('action' in payload)) return false;
  const { receipt, session, timer, accepted, existing } = parsed.data;
  if (
    receipt.clientEventId !== capture.clientEventId ||
    receipt.entryId !== session.id ||
    session.id !== timer.id ||
    timer.elapsedMs > timer.durationMs
  )
    return false;
  if (existing) return !accepted && payload.action === 'start';
  if (!accepted || !timer.here) return false;
  if (payload.action === 'start')
    return (
      'activity_id' in payload &&
      payload.activity_id === session.activity_id &&
      timer.revision === 1 &&
      timer.state === 'running' &&
      ('pain_before' in payload ? payload.pain_before : null) === session.pain_before
    );
  if (
    !('id' in payload) ||
    payload.id !== timer.id ||
    !('revision' in payload) ||
    payload.revision !== timer.revision - 1
  )
    return false;
  switch (payload.action) {
    case 'complete':
      return (
        timer.state === 'completed' &&
        !!session.completed_at &&
        'pain_after' in payload &&
        payload.pain_after === session.pain_after &&
        'helped' in payload &&
        payload.helped === session.helped &&
        'notes' in payload &&
        payload.notes === session.notes
      );
    case 'cancel':
      return timer.state === 'cancelled' && !session.completed_at;
    case 'handoff':
      return ['paused', 'stopped'].includes(timer.state);
    case 'pause':
      return timer.state === 'paused';
    case 'resume':
      return timer.state === 'running';
    case 'stop':
      return timer.state === 'stopped';
    case 'extend':
      return ['running', 'paused'].includes(timer.state);
    default:
      return false;
  }
}
export function processing(status: SavedLog['memoryStatus']) {
  switch (status) {
    case 'pending':
    case 'sending':
      return 'Your optional memory update is in progress.';
    case 'retry':
      return 'Your optional memory update will be tried again.';
    case 'uncertain':
      return 'We couldn’t confirm the memory update yet.';
    case 'failed':
      return 'The memory update failed. Your entry is safe in History.';
    case 'cancelled':
      return 'The memory update was cancelled.';
    default:
      return '';
  }
}
