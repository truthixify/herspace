import { insertEpisode } from '../storage/episodes.js';
import type { DatabaseSync } from 'node:sqlite';
import { addDays, localTime } from '../domain/dates.js';
import { transaction } from '../storage/db.js';
import { repositories, type Profile } from '../storage/repositories.js';

export type Persona = 'amara' | 'nadia';
export type Owner = Persona | 'owner';

export function ensureProfile(db: DatabaseSync, id: Owner, now: Date) {
  const store = repositories(db);
  const current = store.profiles.get(id);
  if (current) return current;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { date } = localTime(now, timezone);
  const created_at = now.toISOString();
  const pregnancy = id === 'nadia';
  const profile: Profile = {
    id,
    display_name: id === 'amara' ? 'Amara' : pregnancy ? 'Nadia' : 'Friend',
    mode: pregnancy ? 'pregnancy' : 'cycle',
    timezone,
    average_cycle_length: 28,
    average_period_length: 5,
    last_period_start: id === 'owner' ? null : addDays(date, pregnancy ? -129 : -1),
    lmp_date: pregnancy ? addDays(date, -129) : null,
    due_date: null,
    voice_enabled: 1,
    quiet_hours_start: '22:00',
    quiet_hours_end: '07:00',
    created_at,
    updated_at: created_at,
  };
  return transaction(db, () => {
    store.profiles.create(profile);
    if (pregnancy) insertEpisode(db, profile, created_at, true, true);
    if (id === 'owner') return profile;
    for (let i = 3; i >= 0; i--) {
      const start_date = addDays(profile.last_period_start!, -28 * i);
      store.periods.create({
        id: `${id}-period-${i}`,
        profile_id: id,
        start_date,
        end_date: !i && !pregnancy ? null : addDays(start_date, 4),
        flow_intensity: i % 2 ? 'light' : 'medium',
        notes: '',
        created_at: start_date + 'T08:00:00.000Z',
      });
    }
    const offsets = pregnancy ? [42, 35, 28, 21, 14, 7, 2] : [84, 82, 55, 53, 35, 28, 26, 10, 4, 1];
    for (const days of offsets) {
      const log_date = addDays(date, -days);
      store.logs.create({
        id: `${id}-log-${days}`,
        profile_id: id,
        log_date,
        mood: days % 2 ? 'sensitive' : 'calm',
        energy_level: 2 + (days % 3),
        pain_level: pregnancy ? 2 + (days % 2) : days === 1 ? 5 : days === 55 ? 7 : 3 + (days % 3),
        sleep_hours: 6.5 + (days % 3),
        hydration_glasses: 4 + (days % 4),
        symptoms_json: pregnancy
          ? days > 20
            ? ['nausea', 'fatigue']
            : ['lower_back_pain']
          : days === 10 || days === 4
            ? ['fatigue', 'bloating']
            : ['cramps', 'lower_back_pain'],
        fetal_kicks: pregnancy && days <= 7 ? 2 : null,
        free_text: pregnancy && days === 14 ? 'Ask about the anatomy scan.' : '',
        created_at: log_date + 'T09:00:00.000Z',
      });
    }
    for (const [index, days] of (pregnancy ? [28, 7] : [84, 56, 28]).entries()) {
      const dateOfCare = addDays(date, -days);
      const heat = !pregnancy && index !== 2;
      store.sessions.create({
        id: `${id}-relief-${days}`,
        profile_id: id,
        activity_id: pregnancy ? 'side-rest' : heat ? 'heat-wrap' : 'back-release',
        activity_title: pregnancy
          ? 'Side-lying hip release'
          : heat
            ? 'A warm wrap for cramps'
            : 'Lower-back release',
        phase_or_trimester: pregnancy ? 'Trimester 2' : 'menstrual',
        started_at: dateOfCare + 'T10:00:00.000Z',
        completed_at: dateOfCare + (heat ? 'T10:10:00.000Z' : 'T10:05:00.000Z'),
        pain_before: pregnancy ? 4 : 7,
        pain_after: pregnancy ? 2 : 3,
        helped: 1,
        notes: pregnancy
          ? 'Pillow support felt good for my hips.'
          : 'Heat and gentle stretching eased my lower back cramps.',
      });
    }
    const kind = pregnancy ? 'prenatal_vitamin' : 'hydration';
    store.reminders.create({
      id: [id, kind, date].join(':'),
      profile_id: id,
      kind,
      title: pregnancy ? 'A moment for your routine' : 'A little water break',
      message: pregnancy
        ? 'Check your prenatal plan for today.'
        : 'Take a few sips and see how you feel.',
      due_at: created_at,
      created_at,
      delivered_at: created_at,
      status: 'delivered',
    });
    return profile;
  });
}
