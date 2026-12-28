import { calculateCycle } from '../domain/cycle.js';
import { calculatePregnancy } from '../domain/pregnancy.js';
import { localTime } from '../domain/dates.js';
import { recommendReliefActivities } from '../domain/relief-catalog.js';
import type { Profile, Store } from '../storage/repositories.js';

export function contextFor(
  store: Store,
  profile: Profile,
  now: Date,
  extraSymptoms: string[] = [],
) {
  const { date, time } = localTime(now, profile.timezone);
  const scope = { profile_id: profile.id };
  const cycle = calculateCycle(profile, store.periods.list(scope), date);
  const pregnancy = profile.mode === 'pregnancy' ? calculatePregnancy(profile, date) : null;
  const logs = store.logs
    .list({ ...scope, log_date: date })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const todayLog =
    logs.find(
      (log) =>
        log.fetal_kicks === null ||
        log.symptoms_json.length > 0 ||
        log.free_text.trim() ||
        [log.mood, log.pain_level, log.sleep_hours, log.hydration_glasses, log.energy_level].some(
          (value) => value !== null,
        ),
    ) ??
    logs[0] ??
    null;
  const recentSessions = store.sessions.list(scope);
  const symptoms = [...extraSymptoms, ...(todayLog?.symptoms_json ?? [])];
  const care = recommendReliefActivities({
    ...(profile.mode === 'pregnancy'
      ? { mode: 'pregnancy' as const, trimester: pregnancy?.trimester ?? 1 }
      : { mode: 'cycle' as const, phase: cycle?.phase }),
    sessions: recentSessions,
    symptoms,
  });
  const records = store.records
    .list(scope)
    .map(
      ({
        id,
        filename,
        record_kind,
        recorded_date,
        biomarkers_json,
        summary,
        pinecone_synced,
      }) => ({
        id,
        filename,
        record_kind,
        recorded_date,
        biomarkers_json,
        summary,
        pinecone_synced,
      }),
    );
  return {
    profile,
    date,
    time,
    cycle,
    pregnancy,
    todayLog,
    kicksToday: logs.reduce((n, log) => n + (log.fetal_kicks ?? 0), 0),
    recentSessions: recentSessions.slice(0, 20),
    records,
    care,
    suggestions: care.slice(0, 3),
  };
}
export type CompanionContext = ReturnType<typeof contextFor>;

export function dashboard(store: Store, profile: Profile, now: Date) {
  const scope = { profile_id: profile.id };
  const reminders = store.reminders
    .list({ ...scope, status: 'delivered' })
    .filter((r) =>
      profile.mode === 'pregnancy'
        ? r.kind !== 'period_upcoming'
        : r.kind !== 'prenatal_vitamin' && r.kind !== 'appointment_prep',
    );
  const conversations = store.conversations.list(scope, 24).reverse();
  return { ...contextFor(store, profile, now), reminders, conversations };
}
