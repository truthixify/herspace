import { z } from 'zod';
import { declinedAnswers, cravings } from '../../src/domain/check-in.js';
import { pregnancyContext, trackingStatus } from '../../src/domain/tracking.js';
import { localTime } from '../../src/domain/dates.js';
import { guidanceKeys, urgentAssessment } from '../../src/domain/safety-rules.js';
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
  safety: z.object({ level }).optional(),
  period: z.object({
    id: z.string().min(1),
    start_date: z.iso.date(),
    end_date: z.iso.date().nullable(),
    flow_intensity: z.enum(['spotting', 'light', 'medium', 'heavy']),
    notes: z.string(),
    created_at: z.iso.datetime(),
  }),
});
export function confirmedPeriod(value: unknown, capture: Capture, payload: object) {
  const result = periodAck.safeParse(value);
  if (!result.success || !('start_date' in payload)) return false;
  const { receipt, period, safety } = result.data;
  return (
    confirmsMinimum(payload, safety) &&
    receipt.clientEventId === capture.clientEventId &&
    receipt.entryId === period.id &&
    receipt.revision === 1 &&
    period.start_date === payload.start_date &&
    period.end_date === ('end_date' in payload ? payload.end_date : null) &&
    'flow_intensity' in payload &&
    period.flow_intensity === payload.flow_intensity &&
    period.notes === ('notes' in payload ? payload.notes : '') &&
    period.created_at === capture.occurredAt
  );
}
const ack = z.object({
  receipt: receiptSchema,
  episodeId: z.string().min(1).nullable(),
  origin: z.enum(['web', 'ios', 'android']),
  timeZone: z.string().min(1),
  log: z.object({
    id: z.string().min(1),
    created_at: z.iso.datetime(),
    log_date: z.iso.date(),
    pregnancy_context: pregnancyContext.nullable().optional(),
    mood: z.string().nullable(),
    energy_level: z.int().nullable(),
    pain_level: z.int().nullable(),
    hydration_glasses: z.int().nullable(),
    sleep_hours: z.number().nullable(),
    cravings: cravings.optional(),
    fetal_kicks: z.int().nullable(),
    free_text: z.string(),
    declined_json: declinedAnswers.optional(),
    symptoms_json: z.array(z.string()),
  }),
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

const previousAck = ack.omit({ origin: true, timeZone: true });
const storedCapture = z.object({
  kind: z.enum(['log', 'movement']),
  id: z.uuid(),
  revision: z.literal(1),
  localDate: z.iso.date(),
  occurredAt: z.iso.datetime(),
  receivedAt: z.iso.datetime(),
  episodeId: ack.shape.episodeId,
  timeZone: ack.shape.timeZone,
  origin: ack.shape.origin,
});
const storedUrgent = storedCapture.extend({
  kind: z.literal('log'),
  value: ack.shape.log,
  urgentReceipt: z.object({
    clientEventId: z.string(),
    action: z.enum(guidanceKeys),
    memoryStatus: z.literal('off'),
  }),
});

// Older private services only returned capture metadata through the saved history entry.
export async function completeLogReceipt<T>(
  result: T,
  request: object,
  read: (path: string) => Promise<unknown>,
): Promise<T> {
  if (!result || typeof result !== 'object' || !('clientEventId' in request)) return result;
  const disputed =
    'minimumLevel' in request &&
    request.minimumLevel === 'urgent' &&
    'safetyLevel' in result &&
    result.safetyLevel !== 'urgent';
  const hasOrigin = 'origin' in result;
  const hasZone = 'timeZone' in result;
  if (hasOrigin !== hasZone || (hasOrigin && !disputed)) return result;
  const parsed = previousAck.safeParse(result);
  if (!parsed.success) return result;
  const { receipt, log, episodeId } = parsed.data;
  if (
    !z.uuid().safeParse(log.id).success ||
    receipt.entryId !== log.id ||
    receipt.revision !== 1 ||
    receipt.clientEventId !== request.clientEventId
  )
    return result;
  if (disputed) {
    const { safety, safetyLevel, memoryStatus } = parsed.data;
    if (
      safety.level !== safetyLevel ||
      memoryStatus !== 'off' ||
      !confirmsObservations(log, request)
    )
      return result;
    // Only a separate read of the original event and its stored emergency action can resolve this.
    const proof = storedUrgent.safeParse(await read('history/log/' + log.id + '?urgentReceipt=1'));
    if (!proof.success) return result;
    const row = proof.data;
    if (
      row.id !== log.id ||
      row.value.id !== log.id ||
      row.urgentReceipt.clientEventId !== receipt.clientEventId ||
      row.episodeId !== episodeId ||
      row.occurredAt !== log.created_at ||
      row.value.created_at !== log.created_at ||
      row.localDate !== log.log_date ||
      row.value.log_date !== log.log_date ||
      row.receivedAt !== receipt.receivedAt ||
      !confirmsObservations(row.value, request) ||
      ('origin' in result && result.origin !== row.origin) ||
      ('timeZone' in result && result.timeZone !== row.timeZone)
    )
      return result;
    const confirmed = urgentAssessment(row.urgentReceipt.action);
    return {
      ...result,
      origin: row.origin,
      timeZone: row.timeZone,
      safety: confirmed,
      safetyLevel: confirmed.level,
    };
  }
  const kinds =
    'fetal_kicks' in request && request.fetal_kicks != null ? ['log', 'movement'] : ['log'];
  for (const kind of kinds) {
    const row = await read('history/' + kind + '/' + log.id);
    if (row === undefined) continue;
    const source = storedCapture.safeParse(row);
    if (!source.success) return result;
    const entry = source.data;
    if (
      entry.kind !== kind ||
      entry.id !== log.id ||
      entry.episodeId !== episodeId ||
      entry.occurredAt !== log.created_at ||
      entry.localDate !== log.log_date ||
      entry.receivedAt !== receipt.receivedAt
    )
      return result;
    return { ...result, origin: entry.origin, timeZone: entry.timeZone };
  }
  return result;
}

export type SavedLog = z.infer<typeof ack>;

export function confirmsMinimum(payload: object, safety?: { level: string } | null) {
  if (!('minimumLevel' in payload)) return true;
  return (
    safety?.level === 'urgent' ||
    payload.minimumLevel === 'normal' ||
    (payload.minimumLevel === 'caution' && safety?.level === 'caution')
  );
}

function confirmsAssessment(
  payload: object,
  { safety, memoryStatus }: Pick<SavedLog, 'safety' | 'memoryStatus'>,
) {
  return confirmsMinimum(payload, safety) && (safety.level !== 'urgent' || memoryStatus === 'off');
}

const observations = ack.shape.log
  .omit({ id: true, created_at: true, log_date: true, declined_json: true, symptoms_json: true })
  .partial()
  .extend({
    declined: declinedAnswers.default([]),
    symptoms: z.array(z.string().trim()).default([]),
  });

function confirmsObservations(log: SavedLog['log'], payload: object) {
  const parsed = observations.safeParse(payload);
  if (!parsed.success) return false;
  const sent = parsed.data;
  for (const key of [
    'mood',
    'pain_level',
    'energy_level',
    'hydration_glasses',
    'sleep_hours',
    'fetal_kicks',
    'cravings',
    'pregnancy_context',
  ] as const) {
    if ((log[key] ?? null) !== (sent[key] ?? null)) return false;
  }
  const skipped = log.declined_json ?? [];
  const symptoms = [...new Set(sent.symptoms)].sort();
  return (
    log.free_text === (sent.free_text ?? '') &&
    skipped.length === sent.declined.length &&
    skipped.every((name) => sent.declined.includes(name)) &&
    symptoms.length === log.symptoms_json.length &&
    symptoms.every((name, i) => name === log.symptoms_json[i])
  );
}

export function confirmedLog(result: unknown, capture: Capture, payload: object) {
  const checked = ack.safeParse(result);
  if (!checked.success) return;
  const { log, receipt, safety, safetyLevel } = checked.data;
  if (!confirmsAssessment(payload, checked.data) || !confirmsObservations(log, payload)) return;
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
    phase_or_trimester: z.string().min(1),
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
    timer.elapsedMs > timer.durationMs ||
    !confirmsAssessment(payload, parsed.data)
  )
    return false;
  if (existing) return !accepted && payload.action === 'start';
  if (!accepted || !timer.here) return false;
  if (payload.action === 'start')
    return (
      'activity_id' in payload &&
      payload.activity_id === session.activity_id &&
      (!('excludeCyclePhase' in payload) ||
        !payload.excludeCyclePhase ||
        trackingStatus.safeParse(session.phase_or_trimester).success) &&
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
