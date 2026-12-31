import type { DatabaseSync } from 'node:sqlite';
import { suspendCare } from './care.js';
import { invalidatePatterns } from './patterns.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { addDays, localTime } from '../domain/dates.js';
import { approvedRegions } from '../domain/weekly-review.js';
import { calculatePregnancy } from '../domain/pregnancy.js';
import { calculateCycle } from '../domain/cycle.js';
import type { DailyLog, Profile, Store } from './repositories.js';

export const outcome = z.enum(['birth', 'loss', 'other']);
export const support = z.enum(['quiet', 'recovery', 'postpartum']);
const optionalDate = z.iso.date().nullable();
export const episode = z.object({
  id: z.string(),
  profile_id: z.string(),
  status: z.enum(['active', 'paused', 'ended']),
  lmp_date: optionalDate,
  due_date: optionalDate,
  started_at: z.string(),
  updated_at: z.string(),
  revision: z.number().int(),
  reminders: z.number(),
  prenatal: z.number(),
  closed_at: z.string().nullable(),
  outcome: outcome.nullable(),
  end_date: optionalDate,
  support: support,
  cycle_since: optionalDate,
  content_locale: z.string().nullable().optional(),
});
export type Episode = z.infer<typeof episode>;

export function insertEpisode(
  db: DatabaseSync,
  profile: Pick<Profile, 'id' | 'due_date' | 'lmp_date'>,
  at: string,
  reminders = false,
  prenatal = false,
  locale?: string | null,
) {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO pregnancies(id,profile_id,status,lmp_date,due_date,started_at,updated_at,reminders,prenatal)
    VALUES(?,?,'active',?,?,?,?,?,?)`,
  ).run(
    id,
    profile.id,
    profile.lmp_date,
    profile.due_date,
    at,
    at,
    Number(reminders),
    Number(prenatal),
  );
  if (locale)
    db.prepare('UPDATE pregnancies SET content_locale=? WHERE profile_id=? AND id=?').run(
      locale,
      profile.id,
      id,
    );
  return id;
}

export function createEpisodes(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE pregnancies (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('active','paused','ended')), lmp_date TEXT, due_date TEXT,
      started_at TEXT NOT NULL, updated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      reminders INTEGER NOT NULL DEFAULT 0, prenatal INTEGER NOT NULL DEFAULT 0,
      closed_at TEXT, outcome TEXT, end_date TEXT, support TEXT NOT NULL DEFAULT 'quiet', cycle_since TEXT
    ) STRICT;
    CREATE UNIQUE INDEX current_episode ON pregnancies(profile_id) WHERE status!='ended';
    CREATE TABLE schedule_versions (profile_id TEXT PRIMARY KEY REFERENCES profile(id) ON DELETE CASCADE, revision INTEGER NOT NULL) STRICT;
    ALTER TABLE entry_sources ADD COLUMN episode_revision INTEGER;
    CREATE TRIGGER attach_episode AFTER INSERT ON entry_sources WHEN NEW.kind<>'period' BEGIN
      UPDATE entry_sources SET (episode_id,episode_revision)=(SELECT id,revision FROM pregnancies WHERE profile_id=NEW.profile_id AND status!='ended')
      WHERE profile_id=NEW.profile_id AND source_id=NEW.source_id;
    END;
  `);
  const query = z.object({
    id: z.string(),
    lmp_date: optionalDate,
    due_date: optionalDate,
    updated_at: z.string(),
  });
  for (const row of db.prepare("SELECT * FROM profile WHERE mode='pregnancy'").all()) {
    const profile = query.parse(row);
    const id = insertEpisode(
      db,
      profile,
      profile.updated_at,
      globalThis.__HERSPACE_DEV__ && profile.id === 'nadia',
      globalThis.__HERSPACE_DEV__ && profile.id === 'nadia',
    );
    const start = profile.due_date ? addDays(profile.due_date, -280) : profile.lmp_date;
    db.prepare(
      `UPDATE entry_sources SET episode_id=?,episode_revision=1 WHERE profile_id=? AND
      (kind IN ('log','movement','conversation','care') AND local_date>=? OR
      kind='care' AND source_id IN (SELECT id FROM relief_sessions WHERE profile_id=? AND phase_or_trimester LIKE 'Trimester %') AND ? IS NULL)`,
    ).run(id, profile.id, start, profile.id, start);
    if (!globalThis.__HERSPACE_DEV__ || profile.id !== 'nadia')
      db.prepare(
        "UPDATE reminders SET status='acknowledged' WHERE profile_id=? AND status!='acknowledged'",
      ).run(profile.id);
  }
}

export function createTrackingRevisions(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE schedule_versions ADD COLUMN tracking_revision INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE schedule_versions ADD COLUMN tracking_since TEXT;
    ALTER TABLE entry_sources ADD COLUMN tracking_revision INTEGER NOT NULL DEFAULT 0;
    CREATE TRIGGER assign_tracking AFTER INSERT ON entry_sources
    WHEN NEW.kind IN ('log','care','conversation','movement') BEGIN
      UPDATE entry_sources SET tracking_revision=coalesce((
        SELECT tracking_revision FROM schedule_versions WHERE profile_id=NEW.profile_id
        AND (tracking_since IS NULL OR NEW.occurred_at>=tracking_since)
      ),0) WHERE profile_id=NEW.profile_id AND source_id=NEW.source_id;
    END;
    CREATE TRIGGER earlier_capture AFTER UPDATE OF occurred_at ON entry_sources
    WHEN NEW.occurred_at<>OLD.occurred_at AND NEW.occurred_at<(
      SELECT tracking_since FROM schedule_versions WHERE profile_id=NEW.profile_id
    ) BEGIN
      UPDATE entry_sources SET tracking_revision=0
      WHERE profile_id=NEW.profile_id AND source_id=NEW.source_id;
    END;
  `);

  // Older databases recorded the last explicit choice but no identity for a non-pregnancy timeline.
  for (const row of db
    .prepare('SELECT id,cycle_hold,cycle_confirmed_at,updated_at FROM profile')
    .all()) {
    const owner = String(row.id);
    const previous = latestEpisode(db, owner);
    if (previous && previous.status !== 'ended') continue;
    const since = [previous?.updated_at, row.cycle_confirmed_at, row.cycle_hold && row.updated_at]
      .filter((value): value is string => typeof value === 'string')
      .sort()
      .at(-1);
    if (!since) continue;
    db.prepare(
      `UPDATE entry_sources SET tracking_revision=1 WHERE profile_id=? AND episode_id IS NULL
     AND occurred_at>=? AND kind IN ('log','care','conversation','movement')`,
    ).run(owner, since);
    advanceTracking(db, owner, since);
  }
}

export function latestEpisode(db: DatabaseSync, profileId: string) {
  const row = db
    .prepare('SELECT * FROM pregnancies WHERE profile_id=? ORDER BY rowid DESC LIMIT 1')
    .get(profileId);
  return row ? episode.parse(row) : null;
}
export function trackingFor(store: Store, profile: Profile, date: string) {
  const db = store.profiles.connection();
  const episode = latestEpisode(db, profile.id);
  const closed = episode?.status === 'ended';
  const inPregnancy = episode ? !closed : profile.mode === 'pregnancy';
  const estimated = inPregnancy ? calculatePregnancy(episode ?? profile, date) : null;
  const weeklyLocales = approvedRegions(date);
  const weekly =
    !!globalThis.__HERSPACE_DEV__ ||
    (!!episode?.content_locale && weeklyLocales.includes(episode.content_locale));
  const beyond = !!estimated && estimated.gestationalDays > 300;
  const status =
    episode?.status === 'paused'
      ? ('paused' as const)
      : inPregnancy
        ? beyond
          ? ('beyond-range' as const)
          : estimated
            ? ('active' as const)
            : ('undated' as const)
        : closed && !episode.cycle_since
          ? episode.support === 'quiet'
            ? ('quiet' as const)
            : ('recovery' as const)
          : profile.tracking_preference === 'wellbeing'
            ? ('wellbeing' as const)
            : ('cycle' as const);
  const recent =
    closed &&
    db
      .prepare("SELECT end_date,closed_at FROM pregnancies WHERE profile_id=? AND status='ended'")
      .all(profile.id)
      .some((row) => {
        const end =
          typeof row.end_date === 'string'
            ? row.end_date
            : localTime(new Date(String(row.closed_at)), profile.timezone).date;
        const anniversary = new Date(end);
        anniversary.setUTCFullYear(anniversary.getUTCFullYear() + 1);
        return date <= anniversary.toISOString().slice(0, 10);
      });
  const cycleOnHold = !!profile.cycle_hold && !inPregnancy;
  const cycleEnabled = status === 'cycle' && !cycleOnHold;
  const reported =
    !inPregnancy &&
    db
      .prepare(
        `
    SELECT l.pregnancy_context FROM daily_logs l
    JOIN entry_sources s ON s.source_id=l.id AND s.profile_id=l.profile_id
    WHERE l.profile_id=? AND l.log_date=? AND l.pregnancy_context IS NOT NULL
      AND s.episode_id IS NULL AND s.removed_at IS NULL
    ORDER BY l.created_at DESC, l.rowid DESC LIMIT 1
  `,
      )
      .get(profile.id, date)?.pregnancy_context;
  // A check-in can widen today's safety screen. Only a tracked episode supplies pregnancy prompts.
  const pregnancyContext = inPregnancy
    ? ('current' as const)
    : cycleOnHold || reported === 'uncertain' || reported === 'current'
      ? ('uncertain' as const)
      : recent || reported === 'recent'
        ? ('recent' as const)
        : null;
  const currentOrRecentPregnancy = pregnancyContext !== null;
  const configured =
    globalThis.__HERSPACE_DEV__ ||
    !!db.prepare('SELECT 1 FROM profile_setup WHERE profile_id=?').get(profile.id);
  const remindersEnabled =
    configured &&
    (!episode || !!episode.reminders) &&
    !['paused', 'beyond-range', 'quiet'].includes(status);
  const revisions = db
    .prepare('SELECT revision,tracking_revision FROM schedule_versions WHERE profile_id=?')
    .get(profile.id);
  return {
    episode,
    status,
    currentOrRecentPregnancy,
    pregnancyContext,
    cycleEnabled,
    remindersEnabled,
    scheduleRevision: Number(revisions?.revision ?? 0),
    trackingRevision: Number(revisions?.tracking_revision ?? 0),
    episodeId: inPregnancy ? (episode?.id ?? null) : null,
    weeklyLocales,
    pregnancy:
      status === 'active' && estimated
        ? { ...estimated, milestone: weekly ? estimated.milestone : null }
        : null,
    prenatalEnabled: remindersEnabled && inPregnancy && (!episode || !!episode.prenatal),
  };
}

export type Tracking = ReturnType<typeof trackingFor>;
export function cycleFor(store: Store, profile: Profile, date: string, tracking: Tracking) {
  if (!tracking.cycleEnabled) return null;
  const since = tracking.episode?.cycle_since;
  const periods = store.periods
    .list({ profile_id: profile.id })
    .filter((p) => !since || p.start_date >= since);
  return calculateCycle(
    {
      ...profile,
      last_period_start:
        since && (profile.last_period_start ?? '') < since ? null : profile.last_period_start,
    },
    periods,
    date,
  );
}

export function sourceMatches(
  store: Store,
  profileId: string,
  id: string,
  tracking: Tracking,
  requireRevision = false,
) {
  const row = store.profiles
    .connection()
    .prepare(
      'SELECT kind,episode_id,episode_revision,tracking_revision,removed_at FROM entry_sources WHERE profile_id=? AND source_id=?',
    )
    .get(profileId, id);
  return (
    !!row &&
    !row.removed_at &&
    row.episode_id === tracking.episodeId &&
    (!requireRevision ||
      (row.episode_id
        ? row.episode_revision === tracking.episode?.revision
        : row.kind === 'report' ||
          row.kind === 'period' ||
          row.kind === 'appointment' ||
          row.tracking_revision === tracking.trackingRevision))
  );
}

export function bumpSchedule(db: DatabaseSync, profileId: string) {
  db.prepare(
    'INSERT INTO schedule_versions(profile_id,revision) VALUES(?,1) ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1',
  ).run(profileId);
}

export function advanceTracking(db: DatabaseSync, owner: string, at: string, source?: string) {
  const result = db
    .prepare(
      `
    INSERT INTO schedule_versions(profile_id,revision,tracking_revision,tracking_since) VALUES(?,1,1,?)
    ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1,
    tracking_revision=tracking_revision+1, tracking_since=excluded.tracking_since
    RETURNING tracking_revision
  `,
    )
    .get(owner, at);
  if (!result) throw new Error('Tracking revision unavailable.');
  invalidatePatterns(db, owner);
  if (source)
    db.prepare(
      'UPDATE entry_sources SET tracking_revision=? WHERE profile_id=? AND source_id=?',
    ).run(Number(result.tracking_revision), owner, source);
  db.prepare(
    `UPDATE reminders SET status='acknowledged'
    WHERE profile_id=? AND kind='relief_checkin' AND status<>'acknowledged'
    AND NOT EXISTS (SELECT 1 FROM entry_sources s WHERE s.profile_id=reminders.profile_id
      AND s.source_id=substr(reminders.id,length(reminders.profile_id||':relief_checkin:')+1)
      AND s.episode_id IS NULL AND s.tracking_revision=? AND s.removed_at IS NULL)`,
  ).run(owner, Number(result.tracking_revision));
}

export function applyCheckInContext(
  store: Store,
  profile: Profile,
  now: Date,
  previous: Tracking,
  entry: Pick<DailyLog, 'id' | 'pregnancy_context' | 'log_date'>,
  timeZone: string,
  occurredAt?: string,
): false | 'estimates' | 'care' {
  if (previous.status !== 'cycle' && previous.status !== 'wellbeing') return false;
  // A phone can reconnect on a later day. A backfilled entry and an older
  // decision superseded by explicit resumption must not change today's plan.
  const recorded = occurredAt ? new Date(occurredAt) : now;
  const superseded =
    !!occurredAt &&
    !!profile.cycle_confirmed_at &&
    recorded.getTime() <= Date.parse(profile.cycle_confirmed_at);
  const hold =
    (entry.pregnancy_context === 'current' || entry.pregnancy_context === 'uncertain') &&
    entry.log_date === localTime(recorded, timeZone).date &&
    !superseded;
  if (hold) {
    store.profiles.update(profile.id, { cycle_hold: randomUUID(), updated_at: now.toISOString() });
    reconcilePeriodReminders(store, profile.id, now);
  } else if (
    previous.pregnancyContext ===
    trackingFor(store, profile, localTime(now, profile.timezone).date).pregnancyContext
  ) {
    return false;
  }
  const db = store.profiles.connection();
  suspendCare(db, profile.id, now);
  if (hold && profile.cycle_hold) bumpSchedule(db, profile.id);
  else {
    // An older report can widen the safety screen without becoming a current source of advice.
    const current = !superseded && sourceMatches(store, profile.id, entry.id, previous, true);
    advanceTracking(db, profile.id, now.toISOString(), current ? entry.id : undefined);
  }
  return hold || profile.cycle_hold ? 'estimates' : 'care';
}

export function reconcilePeriodReminders(store: Store, owner: string, now: Date) {
  const profile = store.profiles.get(owner)!;
  const date = localTime(now, profile.timezone).date;
  const cycle = cycleFor(store, profile, date, trackingFor(store, profile, date));
  const keep = cycle ? owner + ':period_upcoming:' + cycle.nextPeriodDate : '';
  store.profiles
    .connection()
    .prepare(
      "UPDATE reminders SET status='acknowledged' WHERE profile_id=? AND kind='period_upcoming' AND id<>? AND status<>'acknowledged'",
    )
    .run(owner, keep);
}
