import type { ConsentLedger } from '../domain/consent.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { contextFor } from '../agent/context.js';
import { logMemory, outcomeMemory, remember } from '../agent/memory.js';
import { alertUrgent } from '../agent/orchestrator.js';
import type { PineconeMemoryClient } from '../connectors/pinecone.js';
import type { WorkOSAccess } from '../connectors/workos.js';
import { localTime } from '../domain/dates.js';
import type { EventBus } from '../domain/events.js';
import { calculatePregnancy } from '../domain/pregnancy.js';
import { evaluateClinicalSafety } from '../domain/safety.js';
import { schedulePainCheck } from '../domain/scheduler.js';
import { transaction } from '../storage/db.js';
import { schemas, pain, type Store, type Profile } from '../storage/repositories.js';
import { HTTPError } from './http.js';

interface Scope {
  consent: ConsentLedger;
  store: Store;
  db: DatabaseSync;
  events: EventBus;
  memory: PineconeMemoryClient;
  access: WorkOSAccess;
  profile: Profile;
  now: Date;
}
const notes = z.string().max(4000).default('');
const patchSchema = schemas.profile
  .omit({ id: true, created_at: true, updated_at: true })
  .extend({ display_name: z.string().trim().min(1).max(64) })
  .partial()
  .strict();
export function changeProfile({ profile, store, now, access }: Scope, body: unknown) {
  const patch = patchSchema.parse(body);
  const updated = { ...profile, ...patch, updated_at: now.toISOString() };
  const { date } = localTime(now, updated.timezone);
  if (updated.last_period_start && updated.last_period_start > date)
    throw new HTTPError(400, 'Check the period start date.');
  if (patch.lmp_date && patch.due_date === undefined) updated.due_date = null;
  if (updated.mode === 'pregnancy') {
    if (!updated.lmp_date && !updated.due_date) updated.lmp_date = updated.last_period_start;
    const pregnancy = calculatePregnancy(updated, date);
    if (!pregnancy || pregnancy.gestationalDays > 300)
      throw new HTTPError(400, 'Enter a current last period or due date.');
  }
  store.profiles.update(profile.id, updated);
  if (updated.mode !== profile.mode) void access.audit('mode.switched', now).catch(() => undefined);
  return updated;
}

const periodSchema = schemas.cycle_periods
  .pick({ start_date: true, flow_intensity: true, end_date: true })
  .extend({ end_date: z.iso.date().nullable().default(null), notes })
  .strict();
export function savePeriod({ store, profile, db, now }: Scope, body: unknown) {
  const data = periodSchema.parse(body);
  const today = localTime(now, profile.timezone).date;
  if (
    data.start_date > today ||
    (data.end_date && (data.end_date < data.start_date || data.end_date > today))
  )
    throw new HTTPError(400, 'Check the period dates.');
  const scope = { profile_id: profile.id };
  const existing = store.periods.list({ ...scope, start_date: data.start_date })[0];
  return transaction(db, () => {
    const period = existing
      ? store.periods.update(existing.id, data)
      : store.periods.create({
          ...data,
          ...scope,
          id: randomUUID(),
          created_at: now.toISOString(),
        });
    const current =
      profile.last_period_start && profile.last_period_start >= data.start_date
        ? profile
        : store.profiles.update(profile.id, {
            last_period_start: data.start_date,
            updated_at: now.toISOString(),
          });
    return { period, cycle: contextFor(store, current, now).cycle };
  });
}

const logSchema = schemas.daily_logs
  .omit({ id: true, profile_id: true, created_at: true, symptoms_json: true })
  .partial()
  .extend({
    currentOrRecentPregnancy: z.boolean().optional(),
    minimumLevel: z.enum(['normal', 'caution', 'urgent']).optional(),
    symptoms: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
    free_text: notes,
  })
  .strict();
export async function saveLog(scope: Scope, body: unknown) {
  const { store, profile, now, memory, events, db } = scope;
  const data = logSchema.parse(body);
  const today = localTime(now, profile.timezone).date;
  const log_date = data.log_date ?? today;
  if (log_date > today) throw new HTTPError(400, 'Check the log date.');
  if (data.fetal_kicks != null && profile.mode !== 'pregnancy')
    throw new HTTPError(400, 'Movement tracking requires Pregnancy Mode.');
  const safety = evaluateClinicalSafety({
    mode: profile.mode,
    text: data.free_text,
    currentOrRecentPregnancy: data.currentOrRecentPregnancy,
    minimumLevel: data.minimumLevel,
    symptoms: data.symptoms,
    painLevel: data.pain_level,
  });
  const id = randomUUID();
  const created_at = now.toISOString();
  const log = transaction(db, () => {
    const entry = store.logs.create({
      id,
      profile_id: profile.id,
      log_date,
      mood: data.mood ?? null,
      energy_level: data.energy_level ?? null,
      pain_level: data.pain_level ?? null,
      sleep_hours: data.sleep_hours ?? null,
      hydration_glasses: data.hydration_glasses ?? null,
      symptoms_json: [...new Set(data.symptoms)],
      fetal_kicks: data.fetal_kicks ?? null,
      free_text: data.free_text,
      created_at,
    });
    if (safety.level !== 'normal')
      store.conversations.create({
        id: 'checkin-' + id,
        profile_id: profile.id,
        role: 'companion',
        input_mode: 'text',
        transcript:
          data.free_text ||
          data.symptoms.map((s) => s.replaceAll('_', ' ')).join(', ') ||
          `Pain ${data.pain_level}/10`,
        reply_text: safety.bannerBody ?? safety.actionAdvice.join(' '),
        safety_level: safety.level,
        created_at,
        audio_available: 0,
        cited_memory_ids_json: [],
        cited_record_ids_json: [],
        suggested_activities_json: [],
      });
    if (safety.level !== 'urgent' && (entry.pain_level ?? 0) >= 6 && log_date === today)
      schedulePainCheck(store, profile.id, id, created_at);
    return entry;
  });
  if (safety.level === 'urgent') alertUrgent(scope, profile.id, safety);
  events.emit({ type: 'log_saved', id, profileId: profile.id });
  const memorySynced =
    safety.level !== 'urgent' &&
    scope.consent.allows('memory') &&
    (await remember(memory, logMemory(log, profile.mode === 'pregnancy')));
  return { log, safety, safetyLevel: safety.level, memorySynced };
}

const sessionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), activity_id: z.string(), pain_before: pain }),
  z.strictObject({
    action: z.literal('complete'),
    id: z.string(),
    pain_after: pain,
    helped: schemas.relief_sessions.shape.helped.unwrap(),
    notes,
  }),
]);
export async function reliefSession(
  { store, profile, now, memory, consent }: Scope,
  body: unknown,
) {
  const data = sessionSchema.parse(body);
  const { care, pregnancy, cycle } = contextFor(store, profile, now);
  if (data.action === 'start') {
    const activity = care.find((a) => a.id === data.activity_id);
    if (!activity) throw new HTTPError(400, 'This activity is unavailable in your current mode.');
    const session = store.sessions.create({
      id: randomUUID(),
      profile_id: profile.id,
      activity_id: activity.id,
      activity_title: activity.title,
      phase_or_trimester: pregnancy
        ? 'Trimester ' + pregnancy.trimester
        : (cycle?.phase ?? 'cycle'),
      started_at: now.toISOString(),
      completed_at: null,
      pain_before: data.pain_before,
      pain_after: null,
      helped: null,
      notes: '',
    });
    return { session };
  }
  const session = store.sessions.get(data.id);
  if (!session || session.profile_id !== profile.id)
    throw new HTTPError(404, 'Session unavailable.');
  if (session.completed_at) throw new HTTPError(409, 'This session is already complete.');
  if (!care.some((a) => a.id === session.activity_id))
    throw new HTTPError(400, 'The activity is no longer available in this mode.');
  const complete = store.sessions.update(data.id, {
    pain_after: data.pain_after,
    helped: data.helped,
    notes: data.notes,
    completed_at: now.toISOString(),
  });
  return {
    session: complete,
    memorySynced: consent.allows('memory') && (await remember(memory, outcomeMemory(complete))),
  };
}

export function acknowledge({ store, profile, now }: Scope, id: string, body: unknown) {
  const { snoozeMinutes } = z
    .strictObject({ snoozeMinutes: z.int().min(1).max(1440).optional() })
    .parse(body);
  const reminder = store.reminders.get(id);
  if (!reminder || reminder.profile_id !== profile.id)
    throw new HTTPError(404, 'Reminder unavailable.');
  return store.reminders.update(
    id,
    snoozeMinutes
      ? {
          status: 'snoozed',
          due_at: new Date(now.getTime() + snoozeMinutes * 60000).toISOString(),
          delivered_at: null,
        }
      : { status: 'acknowledged' },
  );
}
