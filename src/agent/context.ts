import { reminderFilter } from '../storage/inbox.js';
import { calendarAnswerCurrent } from '../connectors/llm.js';
import { cautionAdvice } from '../domain/safety-rules.js';
import { actionableUntil } from '../storage/occurrences.js';
import { reviewOf } from '../storage/turns.js';
import { assistanceFor } from '../storage/assistance.js';
import { lookupEvidence } from '../storage/citations.js';
import { liveVisit, visitPrefix } from '../storage/appointments.js';
import { clockView, readTimer } from '../storage/care.js';
import { hasObservation } from '../domain/check-in.js';
import { openNotice } from '../storage/notices.js';
import { findSource } from '../storage/history.js';
import { recordView } from '../vault/review.js';
import { cycleFor, trackingFor, sourceMatches } from '../storage/episodes.js';
import { localTime } from '../domain/dates.js';
import { recommendReliefActivities, mayRecommend } from '../domain/relief-catalog.js';
import type { Profile, Store } from '../storage/repositories.js';

export function contextFor(
  store: Store,
  profile: Profile,
  now: Date,
  extraSymptoms: string[] = [],
) {
  const { date, time } = localTime(now, profile.timezone);
  const scope = { profile_id: profile.id };
  const tracking = trackingFor(store, profile, date);
  const cycle = cycleFor(store, profile, date, tracking);
  const pregnancy = tracking.pregnancy;
  const logs = store.logs
    .list({ ...scope, log_date: date })
    .filter((log) => sourceMatches(store, profile.id, log.id, tracking))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const todayLog =
    logs.find(
      (log) =>
        log.fetal_kicks === null ||
        log.declined_json?.length ||
        hasObservation({ ...log, symptoms: log.symptoms_json, fetal_kicks: null }),
    ) ?? null;
  const recentSessions = store.sessions.list(scope);
  const currentSessions = recentSessions.filter((s) =>
    sourceMatches(store, profile.id, s.id, tracking, true),
  );
  const relevant = todayLog && sourceMatches(store, profile.id, todayLog.id, tracking, true);
  const symptoms = [...extraSymptoms, ...(relevant ? todayLog.symptoms_json : [])];
  const safetyNotice = openNotice(store.profiles.connection(), profile.id);
  const conservative =
    tracking.currentOrRecentPregnancy ||
    tracking.status === 'recovery' ||
    tracking.status === 'quiet' ||
    logs.some((log) => !!log.pregnancy_context);
  const care = safetyNotice
    ? []
    : recommendReliefActivities({
        ...(tracking.pregnancyContext === 'current'
          ? { mode: 'pregnancy' as const, trimester: pregnancy?.trimester ?? null }
          : { mode: 'cycle' as const, phase: cycle?.phase, conservative }),
        sessions: currentSessions,
        symptoms,
      });
  const records = store.records.list(scope).map((r) => recordView(store, r));
  // With no dates, symptoms or history, lead with a general activity from the eligible list.
  if (tracking.status === 'wellbeing' && !symptoms.length && !currentSessions.length) {
    care.sort((a, b) => Number(b.id === 'slow-breath') - Number(a.id === 'slow-breath'));
  }
  return {
    profile,
    safetyNotice,
    date,
    time,
    cycle,
    ...tracking,
    trackingStatus: tracking.status,
    trackingPrompt:
      tracking.status === 'beyond-range'
        ? 'Review your dates or choose how you’d like to track.'
        : tracking.status === 'undated'
          ? 'Add dates whenever you’re ready.'
          : tracking.status === 'paused'
            ? 'Updates are paused.'
            : tracking.status === 'quiet'
              ? 'Take the time you need.'
              : tracking.status === 'recovery'
                ? 'You can check in at your own pace.'
                : tracking.status === 'wellbeing'
                  ? 'Everyday wellbeing · Check in at your own pace.'
                  : !tracking.cycleEnabled && tracking.status === 'cycle'
                    ? 'Cycle estimates and period reminders are paused. Review your preferences in Vault.'
                    : null,
    todayLog,
    kicksToday: logs.reduce((n, log) => n + (log.fetal_kicks ?? 0), 0),
    currentSessionIds: currentSessions.slice(0, 20).map((s) => s.id),
    recentSessions: recentSessions.slice(0, 20),
    records,
    care,
    suggestions: ['paused', 'quiet', 'beyond-range'].includes(tracking.status)
      ? []
      : care.filter(mayRecommend).slice(0, 3),
  };
}
export type CompanionContext = ReturnType<typeof contextFor>;

export function dashboard(store: Store, profile: Profile, now: Date, device = '') {
  const scope = { profile_id: profile.id };
  const context = contextFor(store, profile, now);
  const reminders = liveReminders(store, profile, now, context);
  const reminderVisits: Record<string, string> = {};
  for (const r of reminders) {
    const visit = liveVisit(store.profiles.connection(), profile.id, r.id, now.toISOString());
    if (visit) reminderVisits[r.id] = String(visit.id);
  }
  const conversations = store.conversations
    .list(scope, 24)
    .reverse()
    .map((c) => {
      const matching = sourceMatches(store, profile.id, c.id, context, true);
      const checkIn = c.id.startsWith('checkin-');
      if (matching) {
        const review = reviewOf(store.profiles.connection(), profile.id, c.id);
        const lookup = lookupEvidence(store, profile.id, c.id);
        if (
          checkIn ||
          lookup ||
          (review && !['original', 'answered'].includes(review.stage)) ||
          calendarAnswerCurrent(context, c.transcript, c.reply_text, c.safety_level)
        )
          return {
            ...c,
            earlierRevision: null,
            review,
            assistance: assistanceFor(store.profiles.connection(), profile.id, c.id),
            lookup,
          };
      }
      const reason = matching
        ? 'Your estimate has changed.'
        : 'This reply used earlier tracking settings.';
      const previous = reason + ' Open History to review it.';
      return {
        ...c,
        earlierRevision:
          c.safety_level !== 'urgent' && !checkIn
            ? (findSource(store.profiles.connection(), profile.id, c.id)?.revision ?? null)
            : null,
        audio_available: 0,
        reply_text:
          c.safety_level === 'urgent'
            ? c.reply_text
            : c.safety_level === 'caution'
              ? checkIn
                ? cautionAdvice
                : cautionAdvice + ' ' + previous
              : previous,
        review: null,
        assistance: null,
        cited_record_ids_json: [],
        lookup: null,
        suggested_activities_json: [],
        cited_memory_ids_json: [],
      };
    });
  const sourceDates: Record<string, string> = {};
  for (const message of conversations)
    for (const id of message.cited_memory_ids_json) {
      const source = findSource(store.profiles.connection(), profile.id, id);
      if (source) sourceDates[id] = source.local_date;
    }
  const timer = context.safetyNotice ? null : readTimer(store.profiles.connection(), profile.id);
  const session = timer ? store.sessions.get(timer.session_id) : undefined;
  const activeCare =
    timer && session?.profile_id === profile.id
      ? {
          session,
          timer: clockView(timer, now, device),
          eligible:
            sourceMatches(store, profile.id, session.id, context, true) &&
            context.care.some((a) => a.id === session.activity_id),
        }
      : null;
  return { ...context, activeCare, reminders, reminderVisits, conversations, sourceDates };
}

export function liveReminders(
  store: Store,
  profile: Profile,
  now: Date,
  context: Pick<
    CompanionContext,
    'safetyNotice' | 'remindersEnabled' | 'pregnancy' | 'prenatalEnabled' | 'cycle'
  >,
) {
  const scope = { profile_id: profile.id };
  const allowed = reminderFilter(store.profiles.connection(), profile.id);
  return store.reminders
    .list({ ...scope, status: 'delivered' })
    .filter(
      (r) =>
        allowed(r) &&
        !context.safetyNotice &&
        context.remindersEnabled &&
        now.getTime() < actionableUntil(store.profiles.connection(), profile.id, r.id, r.due_at) &&
        (r.kind === 'appointment_prep'
          ? r.id.startsWith(profile.id + visitPrefix)
            ? !!liveVisit(store.profiles.connection(), profile.id, r.id, now.toISOString())
            : !!context.pregnancy?.milestone
          : r.kind === 'prenatal_vitamin'
            ? context.prenatalEnabled
            : r.kind === 'period_upcoming'
              ? !!context.cycle &&
                r.id === profile.id + ':period_upcoming:' + context.cycle.nextPeriodDate
              : true),
    );
}
