import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../storage/db.js';
import { repositories, type Profile, type Reminder, type Store } from '../storage/repositories.js';
import { cycleFor, trackingFor, sourceMatches } from '../storage/episodes.js';
import { addDays, localTime } from './dates.js';
import type { EventBus } from './events.js';
import { evaluateClinicalSafety } from './safety.js';

export function isQuiet(profile: Profile, time: string) {
  const { quiet_hours_start: start, quiet_hours_end: end } = profile;
  return start <= end ? time >= start && time < end : time >= start || time < end;
}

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

function planDay(now: Date, store: Store, profile: Profile, db: DatabaseSync) {
  const { date, time } = localTime(now, profile.timezone);
  const scope = { profile_id: profile.id };
  const timestamp = now.toISOString();
  const quiet = isQuiet(profile, time);
  const tracking = trackingFor(store, profile, date);
  if (!tracking.remindersEnabled) return [];
  const episodeKey = tracking.episode
    ? tracking.episode.id + ':' + tracking.episode.revision + ':'
    : '';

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

  if (quiet) return [];
  if (tracking.status === 'cycle') {
    const cycle = cycleFor(store, profile, date, tracking);
    if (cycle && cycle.daysUntilNextPeriod <= 2 && !cycle.daysOverdue) {
      schedule(
        store,
        profile.id,
        cycle.nextPeriodDate,
        'period_upcoming',
        'Your period may be close',
        'Would you like to set aside your usual supplies?',
        timestamp,
      );
    }
  } else {
    const pregnancy = tracking.pregnancy;
    if (pregnancy) {
      schedule(
        store,
        profile.id,
        episodeKey + `${pregnancy.estimatedDueDate}:${pregnancy.gestationalWeeks}`,
        'appointment_prep',
        `Welcome to week ${pregnancy.gestationalWeeks}`,
        pregnancy.milestone.question,
        timestamp,
      );
    }
    if (tracking.prenatalEnabled && time >= '09:00')
      schedule(
        store,
        profile.id,
        episodeKey + date,
        'prenatal_vitamin',
        'A moment for your routine',
        'Check your prenatal plan with the instructions from your care team.',
        timestamp,
      );
  }
  if (time >= '10:00' && time < '18:00')
    schedule(
      store,
      profile.id,
      episodeKey + date,
      'hydration',
      'A little water break',
      'How about a few sips while you pause?',
      timestamp,
    );
  if (time >= '18:00')
    schedule(
      store,
      profile.id,
      episodeKey + date,
      'gentle_checkin',
      'Time to wind down',
      'Would a few quiet minutes feel good?',
      timestamp,
    );

  const delivered: Reminder[] = [];
  for (const reminder of store.reminders.list(scope)) {
    if (!['scheduled', 'snoozed'].includes(reminder.status) || reminder.due_at > timestamp)
      continue;
    const wrongMode =
      profile.mode === 'cycle'
        ? ['appointment_prep', 'prenatal_vitamin'].includes(reminder.kind)
        : reminder.kind === 'period_upcoming';
    if (wrongMode || now.getTime() - Date.parse(reminder.due_at) > 86400000) {
      store.reminders.update(reminder.id, { status: 'acknowledged' });
      continue;
    }
    delivered.push(
      store.reminders.update(reminder.id, { status: 'delivered', delivered_at: timestamp }),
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
