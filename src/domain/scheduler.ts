import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../storage/db.js';
import { repositories, type Profile, type Reminder, type Store } from '../storage/repositories.js';
import { cycleFor, trackingFor, sourceMatches } from '../storage/episodes.js';
import { addDays, localTime } from './dates.js';
import type { EventBus } from './events.js';
import { evaluateClinicalSafety } from './safety.js';

import { isQuiet, outsideQuiet, wallTime } from './wall-time.js';
export { isQuiet } from './wall-time.js';

function schedule(
  store: Store,
  profileId: string,
  key: string,
  kind: Reminder['kind'],
  title: string,
  message: string,
  created: string,
  due = created,
) {
  const id = [profileId, kind, key].join(':');
  if (!store.reminders.get(id))
    store.reminders.create({
      id,
      profile_id: profileId,
      kind,
      title,
      message,
      due_at: due,
      status: 'scheduled',
      created_at: created,
      delivered_at: null,
    });
}

export function schedulePainCheck(
  store: Store,
  profileId: string,
  sourceId: string,
  loggedAt: string,
) {
  schedule(
    store,
    profileId,
    sourceId,
    'relief_checkin',
    'How are you feeling now?',
    'Did anything ease the pain? You can record what helped.',
    loggedAt,
    new Date(Date.parse(loggedAt) + 2 * 3600000).toISOString(),
  );
}

export function recurring(now: Date, store: Store, profile: Profile, through: string) {
  const { date } = localTime(now, profile.timezone);
  const plans = new Map<string, Reminder>();
  const timestamp = now.toISOString();
  const base = trackingFor(store, profile, date);
  const cycle = cycleFor(store, profile, date, base);
  if (!base.remindersEnabled) return plans;
  const episodeKey = base.episode ? base.episode.id + ':' + base.episode.revision + ':' : '';
  function add(
    day: string,
    time: string,
    key: string,
    kind: Reminder['kind'],
    title: string,
    message: string,
  ) {
    const id = [profile.id, kind, key].join(':');
    if (plans.has(id)) return;
    const due = outsideQuiet(profile, wallTime(day, time, profile.timezone));
    if (due > through) return;
    const resolved = localTime(new Date(due), profile.timezone);
    if (resolved.date !== day || (kind === 'hydration' && resolved.time >= '18:00')) return;
    plans.set(id, {
      id,
      profile_id: profile.id,
      kind,
      title,
      message,
      due_at: due,
      status: 'scheduled',
      created_at: timestamp,
      delivered_at: null,
    });
  }
  for (let offset = 0; offset <= 8; offset++) {
    const day = addDays(date, offset);
    const current = offset ? trackingFor(store, profile, day) : base;
    if (!current.remindersEnabled) continue;
    if (cycle && day >= addDays(cycle.nextPeriodDate, -2) && day <= cycle.nextPeriodDate)
      add(
        day,
        '07:00',
        cycle.nextPeriodDate,
        'period_upcoming',
        'Your period may be close',
        'Would you like to set aside your usual supplies?',
      );
    if (current.pregnancy) {
      const { estimatedDueDate, gestationalWeeks, milestone } = current.pregnancy;
      add(
        day,
        '07:00',
        episodeKey + estimatedDueDate + ':' + gestationalWeeks,
        'appointment_prep',
        'Planning for week ' + gestationalWeeks,
        milestone.question,
      );
    }
    if (current.prenatalEnabled)
      add(
        day,
        '09:00',
        episodeKey + day,
        'prenatal_vitamin',
        'A moment for your routine',
        'Check your prenatal plan with the instructions from your care team.',
      );
    add(
      day,
      '10:00',
      episodeKey + day,
      'hydration',
      'A little water break',
      'How about a few sips while you pause?',
    );
    add(
      day,
      '18:00',
      episodeKey + day,
      'gentle_checkin',
      'Time to wind down',
      'Would a few quiet minutes feel good?',
    );
  }
  return plans;
}

export function candidates(now: Date, store: Store, profile: Profile, through: string) {
  const { date } = localTime(now, profile.timezone);
  const tracking = trackingFor(store, profile, date);
  if (!tracking.remindersEnabled) return [];
  const items = recurring(now, store, profile, through);
  for (const row of store.reminders.list({ profile_id: profile.id })) {
    if (row.status === 'scheduled' || row.status === 'snoozed') {
      const ineligible =
        row.kind === 'period_upcoming'
          ? !items.has(row.id)
          : row.kind === 'appointment_prep'
            ? !tracking.pregnancy
            : row.kind === 'prenatal_vitamin'
              ? !tracking.prenatalEnabled
              : false;
      if (ineligible) {
        items.delete(row.id);
        continue;
      }
      const due_at = outsideQuiet(profile, row.due_at);
      if (due_at <= through) items.set(row.id, { ...row, due_at });
      else items.delete(row.id);
    } else items.delete(row.id);
  }
  return [...items.values()].sort(
    (a, b) => a.due_at.localeCompare(b.due_at) || a.id.localeCompare(b.id),
  );
}

function planDay(now: Date, store: Store, profile: Profile, db: DatabaseSync) {
  const { date, time } = localTime(now, profile.timezone);
  const scope = { profile_id: profile.id };
  const timestamp = now.toISOString();
  const tracking = trackingFor(store, profile, date);
  if (!tracking.remindersEnabled) return [];

  for (const log of store.logs.list(scope)) {
    if ((log.pain_level ?? 0) < 6 || log.log_date < addDays(date, -1) || log.log_date > date)
      continue;
    if (!sourceMatches(store, profile.id, log.id, tracking, true)) continue;
    const metadata = db
      .prepare('SELECT received_at,time_zone FROM entry_sources WHERE source_id=? AND profile_id=?')
      .get(log.id, profile.id);
    if (
      metadata &&
      (Date.parse(String(metadata.received_at)) >= Date.parse(log.created_at) + 7200000 ||
        localTime(new Date(log.created_at), String(metadata.time_zone)).date !== log.log_date)
    )
      continue;
    const safety = evaluateClinicalSafety({
      mode: profile.mode,
      currentOrRecentPregnancy: tracking.currentOrRecentPregnancy,
      painLevel: log.pain_level,
      symptoms: log.symptoms_json,
      text: log.free_text,
    });
    if (
      safety.level !== 'urgent' &&
      store.conversations.get('checkin-' + log.id)?.safety_level !== 'urgent'
    )
      schedulePainCheck(store, profile.id, log.id, log.created_at);
  }
  if (isQuiet(profile, time)) return [];
  const delivered: Reminder[] = [];
  for (const reminder of candidates(now, store, profile, timestamp)) {
    if (reminder.due_at > timestamp) continue;
    const stored = store.reminders.get(reminder.id);
    if (!stored && reminder.kind === 'hydration' && time >= '18:00') continue;
    if (now.getTime() - Date.parse(reminder.due_at) > 86400000) {
      if (stored) store.reminders.update(reminder.id, { status: 'acknowledged' });
      continue;
    }
    const patch = {
      status: 'delivered' as const,
      delivered_at: timestamp,
      due_at: reminder.due_at,
    };
    delivered.push(
      stored
        ? store.reminders.update(reminder.id, patch)
        : store.reminders.create({ ...reminder, ...patch }),
    );
  }
  return delivered;
}

export function runSchedulerTick(
  now: Date,
  db: DatabaseSync,
  eventBus: EventBus,
  profileId?: string,
) {
  const store = repositories(db);
  const due = transaction(db, () =>
    store.profiles
      .list(profileId ? { id: profileId } : {})
      .flatMap((profile) => planDay(now, store, profile, db)),
  );
  // Subscribers must only see reminders that survived the transaction.
  for (const reminder of due)
    eventBus.emit({ profileId: reminder.profile_id, type: 'reminder_due', reminder });
  return due;
}
