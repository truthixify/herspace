import { noteEntry } from '../qualification/activity.js';
import { actionableUntil } from '../storage/occurrences.js';
import { liveVisit, visitPrefix } from '../storage/appointments.js';
import { outsideQuiet } from '../domain/wall-time.js';
import { invalidatePatterns } from '../storage/patterns.js';
import {
  declinedAnswers,
  deviceScreen,
  checkAnswers,
  observationText,
  observationLabel,
  hasObservation,
} from '../domain/check-in.js';
import { periodSafety } from '../domain/period.js';
import { openNotice, requireReading } from '../storage/notices.js';
import { transaction } from '../storage/db.js';
import {
  trackingFor,
  advanceTracking,
  sourceMatches,
  applyCheckInContext,
  reconcilePeriodReminders,
} from '../storage/episodes.js';
import { updatePreviewTracking, verifyEpisode, originalMovement } from './pregnancies.js';
import type { ConsentLedger } from '../domain/consent.js';
import { suspendCare } from '../storage/care.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { contextFor } from '../agent/context.js';
import { enqueueMemory, committedMemory } from '../agent/jobs.js';
import { oncePerEvent, type Capture } from './receipts.js';
import { alertUrgent } from '../agent/orchestrator.js';
import type { PineconeMemoryClient } from '../connectors/pinecone.js';
import type { WorkOSAccess } from '../connectors/workos.js';
import { localTime } from '../domain/dates.js';
import type { EventBus } from '../domain/events.js';
import { calculatePregnancy } from '../domain/pregnancy.js';
import { evaluateClinicalSafety } from '../domain/safety.js';
import { horizon } from '../domain/schedule.js';
import { candidates, schedulePainCheck } from '../domain/scheduler.js';
import { schemas, type Store, type Profile } from '../storage/repositories.js';
import { HTTPError } from './http.js';

export interface Scope {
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
  .omit({
    id: true,
    created_at: true,
    updated_at: true,
    cycle_hold: true,
    cycle_confirmed_at: true,
  })
  .extend({
    display_name: z.string().trim().min(1).max(64),
    tracking_preference: z.enum(['cycle', 'wellbeing']),
    resume_estimates: z.uuid(),
  })
  .partial()
  .strict();
export function changeProfile(scope: Scope, body: unknown) {
  const { profile, store, now, access, db, consent, events } = scope;
  const { resume_estimates, ...patch } = patchSchema.parse(body);
  if (
    resume_estimates &&
    (resume_estimates !== profile.cycle_hold || patch.tracking_preference !== 'cycle')
  )
    throw new HTTPError(
      409,
      'Your preferences changed. Review them before restarting cycle estimates.',
    );
  const updated = { ...profile, ...patch, updated_at: now.toISOString() };
  if (resume_estimates) updated.cycle_hold = null;
  const { date } = localTime(now, updated.timezone);
  const tracking = trackingFor(store, profile, date);
  const previous = tracking.status;
  const preferenceChanged =
    !!resume_estimates ||
    (patch.tracking_preference !== undefined && patch.tracking_preference !== previous);
  if (patch.tracking_preference === 'cycle' && updated.cycle_hold)
    throw new HTTPError(409, 'Confirm that you want to resume cycle estimates.');
  if (preferenceChanged) updated.cycle_confirmed_at = updated.updated_at;
  if (patch.tracking_preference && previous !== 'cycle' && previous !== 'wellbeing')
    throw new HTTPError(
      409,
      'Review your current tracking settings before changing this preference.',
    );
  if (
    'last_period_start' in patch &&
    (!tracking.cycleEnabled || patch.tracking_preference === 'wellbeing')
  )
    throw new HTTPError(409, 'Cycle estimates are paused. Past periods are still in History.');
  if (patch.last_period_start && patch.last_period_start > date)
    throw new HTTPError(400, 'Check the period start date.');
  if (patch.lmp_date && patch.due_date === undefined) updated.due_date = null;
  const change =
    patch.mode !== undefined || patch.lmp_date !== undefined || patch.due_date !== undefined;
  if (change && (!globalThis.__HERSPACE_DEV__ || !consent.demonstration))
    throw new HTTPError(409, 'Use pregnancy tracking to change these settings.');
  if (change && updated.mode === 'pregnancy') {
    if (!updated.lmp_date && !updated.due_date) updated.lmp_date = updated.last_period_start;
    const pregnancy = calculatePregnancy(updated, date);
    if (!pregnancy || pregnancy.gestationalDays > 300)
      throw new HTTPError(400, 'Enter a current last period or due date.');
  }
  const timelineChanged =
    !change &&
    (preferenceChanged ||
      updated.timezone !== profile.timezone ||
      updated.last_period_start !== profile.last_period_start ||
      updated.average_cycle_length !== profile.average_cycle_length ||
      updated.average_period_length !== profile.average_period_length);
  transaction(db, () => {
    if (globalThis.__HERSPACE_DEV__ && change) updatePreviewTracking(scope, updated);
    store.profiles.update(profile.id, updated);
    if (timelineChanged) reconcilePeriodReminders(store, profile.id, now);
    if (preferenceChanged) {
      suspendCare(db, profile.id, now);
      advanceTracking(db, profile.id, updated.updated_at);
    }
  });
  if (timelineChanged || updated.voice_enabled !== profile.voice_enabled)
    events.emit({
      type: 'history_changed',
      profileId: profile.id,
      ...(timelineChanged && !preferenceChanged ? { datesChanged: true } : {}),
    });
  if (change || preferenceChanged) events.emit({ type: 'tracking_changed', profileId: profile.id });
  if (globalThis.__HERSPACE_DEV__ && updated.mode !== profile.mode)
    void access.audit('mode.switched', now).catch(() => undefined);
  return updated;
}

const periodSchema = schemas.cycle_periods
  .pick({ start_date: true, flow_intensity: true, end_date: true })
  .extend({ end_date: z.iso.date().nullable().default(null), notes, ...deviceScreen.shape })
  .strict();
export function savePeriod(context: Scope, body: unknown, capture?: Capture) {
  const { store, profile, now } = context;
  const request = periodSchema.parse(body);
  const { currentOrRecentPregnancy, minimumLevel, ...data } = request;
  if (capture?.episodeId) throw new HTTPError(409, 'Period dates belong to cycle history.');
  const today = localTime(
    new Date(capture?.occurredAt ?? now),
    capture?.timeZone ?? profile.timezone,
  ).date;
  if (
    data.start_date > today ||
    (data.end_date && (data.end_date < data.start_date || data.end_date > today))
  )
    throw new HTTPError(400, 'Check the period dates.');
  const scope = { profile_id: profile.id };
  const tracking = trackingFor(store, profile, localTime(now, profile.timezone).date);
  const safety = periodSafety(
    data.flow_intensity,
    data.notes,
    tracking.currentOrRecentPregnancy || !!currentOrRecentPregnancy,
    minimumLevel,
  );
  const existing = store.periods.list({ ...scope, start_date: data.start_date })[0];
  const { value: period, receipt } = oncePerEvent(
    context,
    'period',
    request,
    capture,
    () => {
      if (!tracking.cycleEnabled)
        throw new HTTPError(
          409,
          'Period tracking is paused. Record bleeding or spotting in a check-in.',
        );
      if (existing)
        throw new HTTPError(409, 'This period is already recorded. Review it in your history.');
      const period = store.periods.create({
        ...data,
        ...scope,
        id: randomUUID(),
        created_at: capture?.occurredAt ?? now.toISOString(),
      });
      if (!profile.last_period_start || profile.last_period_start < data.start_date)
        store.profiles.update(profile.id, {
          last_period_start: data.start_date,
          updated_at: now.toISOString(),
        });
      if (!context.consent.demonstration)
        requireReading(context.db, profile.id, safety, context.now);
      invalidatePatterns(context.db, profile.id);
      reconcilePeriodReminders(store, profile.id, now);
      return { id: period.id, value: period };
    },
    (id) => store.periods.get(id),
  );
  if (!receipt.replayed)
    context.events.emit({ type: 'history_changed', profileId: profile.id, datesChanged: true });
  if (!receipt.replayed && safety.level === 'urgent') alertUrgent(context, profile.id, safety);
  return {
    period,
    receipt,
    safety,
    cycle: contextFor(store, store.profiles.get(profile.id)!, now).cycle,
  };
}

const logSchema = schemas.daily_logs
  .omit({ id: true, profile_id: true, created_at: true, symptoms_json: true, declined_json: true })
  .partial()
  .extend({
    declined: declinedAnswers.optional(),
    ...deviceScreen.shape,
    symptoms: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
    free_text: notes,
  })
  .strict();
export async function saveLog(scope: Scope, body: unknown, capture?: Capture) {
  const { store, profile, now, events } = scope;
  const resolving = z
    .strictObject({ fetal_kicks: z.literal(1), resolution: z.literal('original') })
    .safeParse(body);
  const data = logSchema.parse(
    resolving.success ? { fetal_kicks: resolving.data.fetal_kicks } : body,
  );
  data.symptoms = [...new Set(data.symptoms)].sort();
  if (data.declined) data.declined.sort();
  const issue = checkAnswers(data);
  if (issue) throw new HTTPError(422, issue);
  const created_at = capture?.occurredAt ?? now.toISOString();
  const capturedDay = localTime(new Date(created_at), capture?.timeZone ?? profile.timezone).date;
  const log_date = data.log_date ?? capturedDay;
  if (log_date > capturedDay) throw new HTTPError(400, 'Check the log date.');
  const tracking = trackingFor(store, profile, localTime(now, profile.timezone).date);
  const safety = evaluateClinicalSafety({
    mode: profile.mode,
    text: observationText(data),
    currentOrRecentPregnancy: tracking.currentOrRecentPregnancy || data.currentOrRecentPregnancy,
    pregnancyContext: data.pregnancy_context,
    minimumLevel: data.minimumLevel,
    symptoms: data.symptoms,
    painLevel: data.pain_level,
  });
  let contextChanged: ReturnType<typeof applyCheckInContext> = false;
  const { value: log, receipt } = oncePerEvent(
    scope,
    'log',
    data,
    capture,
    () => {
      invalidatePatterns(scope.db, profile.id);
      const original = resolving.success ? originalMovement(scope, capture) : null;
      if (!original) verifyEpisode(scope, capture, data.fetal_kicks != null);
      const id = randomUUID();
      const entry = store.logs.create({
        id,
        profile_id: profile.id,
        log_date,
        mood: data.mood ?? null,
        energy_level: data.energy_level ?? null,
        pain_level: data.pain_level ?? null,
        sleep_hours: data.sleep_hours ?? null,
        hydration_glasses: data.hydration_glasses ?? null,
        symptoms_json: data.symptoms,
        pregnancy_context: data.pregnancy_context ?? null,
        declined_json: data.declined ?? [],
        cravings: data.cravings ?? null,
        fetal_kicks: data.fetal_kicks ?? null,
        free_text: data.free_text,
        created_at,
      });
      contextChanged =
        !!entry.pregnancy_context &&
        applyCheckInContext(
          store,
          profile,
          now,
          tracking,
          entry,
          capture?.timeZone ?? profile.timezone,
          capture?.occurredAt,
        );
      if (original) {
        const linked = scope.db
          .prepare(
            "UPDATE entry_sources SET episode_id=?,episode_revision=? WHERE profile_id=? AND source_id=? AND kind='movement'",
          )
          .run(original.id, original.revision, profile.id, id);
        if (linked.changes !== 1)
          throw new HTTPError(409, 'Couldn’t confirm this movement’s original timeline.');
        return { id, value: entry };
      }
      if (entry.fetal_kicks !== null && (entry.declined_json?.length || entry.cravings))
        scope.db
          .prepare("UPDATE entry_sources SET kind='log' WHERE profile_id=? AND source_id=?")
          .run(profile.id, id);
      if (safety.level !== 'normal')
        store.conversations.create({
          id: 'checkin-' + id,
          profile_id: profile.id,
          role: 'companion',
          input_mode: 'text',
          transcript: observationLabel(data, data.symptoms),
          reply_text: safety.bannerBody ?? safety.actionAdvice.join(' '),
          safety_level: safety.level,
          created_at,
          audio_available: 0,
          cited_memory_ids_json: [],
          cited_record_ids_json: [],
          suggested_activities_json: [],
        });
      if (!scope.consent.demonstration) requireReading(scope.db, profile.id, safety, now);
      if (safety.level !== 'urgent' && !openNotice(scope.db, profile.id)) {
        if (
          tracking.remindersEnabled &&
          (entry.pain_level ?? 0) >= 6 &&
          log_date === capturedDay &&
          Date.parse(created_at) + 7200000 > now.getTime() &&
          sourceMatches(
            store,
            profile.id,
            id,
            contextChanged
              ? trackingFor(
                  store,
                  store.profiles.get(profile.id)!,
                  localTime(now, profile.timezone).date,
                )
              : tracking,
            true,
          )
        )
          schedulePainCheck(store, profile.id, id, created_at);
        if (hasObservation(data)) enqueueMemory(scope, id, created_at);
      }
      noteEntry(scope.db, id, () =>
        scope.consent.list().every((item) => item.permission === 'declined' && !item.enabled),
      );
      return { id, value: entry };
    },
    (id) => store.logs.get(id),
  );
  const recorded = store.conversations.get('checkin-' + log.id);
  if (receipt.replayed && recorded?.safety_level === 'urgent' && safety.level !== 'urgent') {
    safety.level = 'urgent';
    safety.bannerTitle = 'Please get urgent help now';
    safety.bannerBody = recorded.reply_text;
    safety.actionAdvice = [recorded.reply_text];
    safety.addToVisitBrief = false;
  }
  if (!receipt.replayed) {
    if (safety.level === 'urgent') alertUrgent(scope, profile.id, safety);
    events.emit({ type: 'log_saved', id: log.id, profileId: profile.id });
    if (contextChanged)
      events.emit({ type: 'tracking_changed', profileId: profile.id, withdraw: contextChanged });
  }
  const source = scope.db
    .prepare(
      'SELECT episode_id, origin, time_zone FROM entry_sources WHERE profile_id=? AND source_id=?',
    )
    .get(profile.id, log.id);
  const episodeId = source?.episode_id ?? null;
  const memoryStatus =
    safety.level === 'urgent' || resolving.success || episodeId !== tracking.episodeId
      ? 'off'
      : await committedMemory(scope, log.id);
  return {
    log,
    episodeId,
    ...(capture && source ? { origin: source.origin, timeZone: source.time_zone } : {}),
    safety,
    safetyLevel: safety.level,
    memorySynced: memoryStatus === 'complete',
    memoryStatus,
    receipt,
  };
}

export function applyAcknowledgement(
  scope: Scope,
  id: string,
  snoozeMinutes: number | undefined,
  capture?: Capture,
) {
  const { store, profile, now } = scope;
  const saved = store.reminders.get(id);
  const requestedAt =
    Date.parse(capture?.occurredAt ?? now.toISOString()) + (snoozeMinutes ?? 0) * 60000;
  const intended = new Date(requestedAt).toISOString();
  const reminder =
    saved ?? candidates(now, store, profile, horizon(now)).find((entry) => entry.id === id);
  if (!reminder || reminder.profile_id !== profile.id)
    throw new HTTPError(404, 'Reminder unavailable.');

  if (
    reminder.status === 'delivered' &&
    now.getTime() >= actionableUntil(scope.db, profile.id, reminder.id, reminder.due_at)
  )
    throw new HTTPError(409, 'That reminder has expired. Refresh your schedule.');
  if (snoozeMinutes && requestedAt <= now.getTime())
    throw new HTTPError(409, 'That snooze time has passed. Choose a new time.');
  if (
    snoozeMinutes &&
    id.startsWith(profile.id + visitPrefix) &&
    !liveVisit(scope.db, profile.id, id, outsideQuiet(profile, intended))
  )
    throw new HTTPError(409, 'Choose a reminder before the visit or dismiss it.');
  if (!saved) store.reminders.create(reminder);
  if (reminder.status === 'acknowledged' && snoozeMinutes)
    throw new HTTPError(409, 'This reminder is no longer active.');
  return {
    id,
    value: store.reminders.update(
      id,
      snoozeMinutes
        ? {
            status: 'snoozed',
            due_at: intended,
            delivered_at: null,
          }
        : { status: 'acknowledged' },
    ),
  };
}
export function acknowledge(scope: Scope, id: string, body: unknown, capture?: Capture) {
  const { snoozeMinutes } = z
    .strictObject({ snoozeMinutes: z.int().min(1).max(1440).optional() })
    .parse(body);
  const { value } = oncePerEvent(
    scope,
    'reminder',
    { id, snoozeMinutes },
    capture,
    () => applyAcknowledgement(scope, id, snoozeMinutes, capture),
    (source) => scope.store.reminders.get(source),
  );
  return value;
}
