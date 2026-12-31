import { reminderFilter } from '../storage/inbox.js';
import { liveVisit, visitPrefix } from '../storage/appointments.js';
import { observationText } from './check-in.js';
import { openNotice } from '../storage/notices.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  fingerprint,
  occurrence,
  claimPreparation,
  reconcilePreparation,
  type Candidate,
} from '../storage/preparation.js';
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
  const visits = store.profiles
    .connection()
    .prepare(
      `SELECT occurrence,remind_at,starts_at FROM appointments
    WHERE profile_id=? AND cancelled_at IS NULL AND remind_at<=? AND starts_at>?`,
    )
    .all(profile.id, through, timestamp);
  for (const visit of visits) {
    const id = profile.id + visitPrefix + visit.occurrence;
    const due = outsideQuiet(profile, String(visit.remind_at));
    if (due > through || due >= String(visit.starts_at)) continue;
    plans.set(id, {
      id,
      profile_id: profile.id,
      kind: 'appointment_prep',
      title: 'Prepare for your visit',
      message: 'Open your private checklist.',
      due_at: due,
      status: 'scheduled',
      created_at: timestamp,
      delivered_at: null,
    });
  }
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
    if (current.pregnancy?.milestone) {
      const { estimatedDueDate, gestationalWeeks } = current.pregnancy;
      add(
        day,
        '07:00',
        episodeKey + estimatedDueDate + ':' + gestationalWeeks,
        'appointment_prep',
        'Planning for week ' + gestationalWeeks,
        current.pregnancy.milestone.question,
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
  if (!tracking.remindersEnabled || openNotice(store.profiles.connection(), profile.id)) return [];
  const items = recurring(now, store, profile, through);
  for (const row of store.reminders.list({ profile_id: profile.id })) {
    if (row.status === 'scheduled' || row.status === 'snoozed') {
      const due_at = outsideQuiet(profile, row.due_at);
      const routine = ['hydration', 'gentle_checkin', 'prenatal_vitamin'].includes(row.kind);
      const crossesDay =
        routine &&
        localTime(new Date(row.due_at), profile.timezone).date !==
          localTime(new Date(due_at), profile.timezone).date;
      const ineligible =
        crossesDay ||
        (row.kind === 'period_upcoming'
          ? !items.has(row.id)
          : row.kind === 'appointment_prep'
            ? row.id.startsWith(profile.id + visitPrefix)
              ? !liveVisit(
                  store.profiles.connection(),
                  profile.id,
                  row.id,
                  due_at > now.toISOString() ? due_at : now.toISOString(),
                )
              : !tracking.pregnancy?.milestone
            : row.kind === 'prenatal_vitamin'
              ? !tracking.prenatalEnabled
              : false);
      if (ineligible) {
        items.delete(row.id);
        continue;
      }
      if (due_at <= through) items.set(row.id, { ...row, due_at });
      else items.delete(row.id);
    } else items.delete(row.id);
  }
  const allowed = reminderFilter(store.profiles.connection(), profile.id);
  return [...items.values()]
    .filter(allowed)
    .sort((a, b) => a.due_at.localeCompare(b.due_at) || a.id.localeCompare(b.id));
}

function planDay(now: Date, store: Store, profile: Profile, db: DatabaseSync): Candidate[] {
  const { date } = localTime(now, profile.timezone);
  const tracking = trackingFor(store, profile, date);
  if (!tracking.remindersEnabled || openNotice(store.profiles.connection(), profile.id)) return [];

  const recent = db
    .prepare(
      `SELECT id FROM daily_logs WHERE profile_id=? AND pain_level>=6 AND created_at>? AND log_date BETWEEN ? AND ?
    AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.id=? || ':relief_checkin:' || daily_logs.id)`,
    )
    .all(
      profile.id,
      new Date(now.getTime() - 26 * 3600000).toISOString(),
      addDays(date, -1),
      date,
      profile.id,
    );
  for (const row of recent) {
    const log = store.logs.get(String(row.id));
    if (!log) continue;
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
      pregnancyContext: log.pregnancy_context,
      painLevel: log.pain_level,
      symptoms: log.symptoms_json,
      text: observationText(log),
    });
    if (
      safety.level !== 'urgent' &&
      store.conversations.get('checkin-' + log.id)?.safety_level !== 'urgent'
    )
      schedulePainCheck(store, profile.id, log.id, log.created_at);
  }
  return dueCandidates(now, store, profile, tracking, true);
}

export function dueCandidates(
  now: Date,
  store: Store,
  profile: Profile,
  tracking: ReturnType<typeof trackingFor>,
  prune = false,
): Candidate[] {
  const db = store.profiles.connection();
  const { time } = localTime(now, profile.timezone);
  const timestamp = now.toISOString();
  if (!tracking.remindersEnabled || isQuiet(profile, time) || openNotice(db, profile.id)) return [];
  const due: Candidate[] = [];
  const permission = fingerprint(
    'private-reminders',
    profile.timezone,
    profile.quiet_hours_start,
    profile.quiet_hours_end,
    profile.mode,
    tracking.episode?.id,
    tracking.episode?.revision,
    tracking.remindersEnabled,
    tracking.prenatalEnabled,
  );
  for (const reminder of candidates(now, store, profile, timestamp)) {
    if (reminder.due_at > timestamp) continue;
    const stored = store.reminders.get(reminder.id);
    if (!stored && reminder.kind === 'hydration' && time >= '18:00') continue;
    let revision = tracking.episode?.revision ?? 1;
    let scope = permission;
    if (reminder.kind === 'period_upcoming') {
      const source = db
        .prepare(
          "SELECT source_id,revision FROM entry_sources WHERE profile_id=? AND kind='period' AND removed_at IS NULL AND local_date>=? ORDER BY local_date DESC,occurred_at DESC,source_id DESC LIMIT 1",
        )
        .get(profile.id, tracking.episode?.cycle_since ?? '');
      revision = Number(source?.revision ?? revision);
      scope = fingerprint(
        permission,
        source?.source_id,
        profile.last_period_start,
        profile.average_cycle_length,
        profile.average_period_length,
      );
    }
    const stamp = Date.parse(reminder.due_at);
    let expires = stamp + 86400000;
    if (reminder.id.startsWith(profile.id + visitPrefix)) {
      const visit = liveVisit(db, profile.id, reminder.id, timestamp);
      if (!visit) continue;
      revision = Number(visit.revision);
      scope = fingerprint(permission, reminder.id);
      expires = Math.min(expires, Date.parse(String(visit.starts_at)));
    } else if (reminder.kind === 'relief_checkin') {
      const id = reminder.id.slice((profile.id + ':relief_checkin:').length);
      const source = db
        .prepare('SELECT revision,removed_at FROM entry_sources WHERE profile_id=? AND source_id=?')
        .get(profile.id, id);
      const log = store.logs.get(id);
      const turn = store.conversations.get(log ? 'checkin-' + id : id);
      if (
        !source ||
        source.removed_at ||
        turn?.safety_level === 'urgent' ||
        (!log && !turn) ||
        !sourceMatches(store, profile.id, id, tracking, true) ||
        (log &&
          ((log.pain_level ?? 0) < 6 ||
            evaluateClinicalSafety({
              mode: profile.mode,
              currentOrRecentPregnancy: tracking.currentOrRecentPregnancy,
              pregnancyContext: log.pregnancy_context,
              painLevel: log.pain_level,
              symptoms: log.symptoms_json,
              text: observationText(log),
            }).level === 'urgent'))
      ) {
        if (prune && stored) store.reminders.delete(reminder.id);
        continue;
      }
      revision = Number(source.revision);
      if (reminder.status !== 'snoozed')
        expires = Math.min(expires, Date.parse(reminder.created_at) + 26 * 3600000);
    } else if (['hydration', 'gentle_checkin', 'prenatal_vitamin'].includes(reminder.kind)) {
      const day = localTime(new Date(stamp), profile.timezone).date;
      const boundary =
        reminder.kind === 'hydration' && reminder.status !== 'snoozed'
          ? wallTime(day, '18:00', profile.timezone)
          : wallTime(addDays(day, 1), '00:00', profile.timezone);
      expires = Math.min(expires, Date.parse(boundary));
    }
    due.push(occurrence(reminder, revision, scope, expires));
  }
  return due;
}

export type PreparationContext = {
  run?: string;
  check: () => void;
  clock: () => Date;
};

export function runSchedulerTick(
  now: Date,
  db: DatabaseSync,
  eventBus: EventBus,
  profileId?: string,
  context?: PreparationContext,
) {
  const store = repositories(db);
  const batches = transaction(db, () => {
    context?.check();
    db.prepare('DELETE FROM brief_previews WHERE expires_at<=?').run(now.toISOString());
    db.prepare('DELETE FROM box_sections WHERE expires<=?').run(now.toISOString());
    const profiles = store.profiles.list(profileId ? { id: profileId } : {});
    return profiles.map((profile) => {
      const candidates = planDay(now, store, profile, db);
      const batch = claimPreparation(db, candidates, now.getTime(), profile.id, context?.run);
      if (context?.run && batch.expired)
        db.prepare('UPDATE wake_runs SET expired=expired+? WHERE id=?').run(
          batch.expired,
          context.run,
        );
      return { id: profile.id, ...batch };
    });
  });
  if (!batches.some((b) => b.leases.size)) return [];
  const due = transaction(db, () => {
    context?.check();
    const prepared: Reminder[] = [];
    const observed = context?.clock() ?? now;
    const timestamp = observed.toISOString();
    for (const { id, leases } of batches) {
      if (!leases.size) continue;
      const profile = store.profiles.get(id);
      const pending = profile ? planDay(observed, store, profile, db) : [];
      const at = context?.clock().getTime() ?? observed.getTime();
      for (const reminder of reconcilePreparation(db, leases, pending, at)) {
        const patch = {
          status: 'delivered' as const,
          delivered_at: timestamp,
          due_at: reminder.due_at,
        };
        const stored = store.reminders.get(reminder.id);
        prepared.push(
          stored
            ? store.reminders.update(reminder.id, patch)
            : store.reminders.create({ ...reminder, ...patch }),
        );
      }
    }
    context?.check();
    if (context?.run)
      db.prepare('UPDATE wake_runs SET prepared=? WHERE id=?').run(prepared.length, context.run);
    return prepared;
  });
  // Subscribers must only see reminders that survived the transaction.
  for (const reminder of due)
    eventBus.emit({ profileId: reminder.profile_id, type: 'reminder_due', reminder });
  return due;
}
