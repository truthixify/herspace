import { suspendCare } from '../storage/care.js';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { localTime, daysBetween } from '../domain/dates.js';
import type { EventBus } from '../domain/events.js';
import { approvedRegions } from '../domain/weekly-review.js';
import { transaction } from '../storage/db.js';
import {
  trackingFor,
  advanceTracking,
  latestEpisode,
  insertEpisode,
  outcome,
  support,
  type Episode,
} from '../storage/episodes.js';
import type { Profile, Store } from '../storage/repositories.js';
import { HTTPError } from './http.js';
import { oncePerEvent, type Capture } from './receipts.js';

interface Context {
  db: DatabaseSync;
  profile: Profile;
  now: Date;
  store: Store;
  events: EventBus;
}
const dateFields = {
  lmpDate: z.iso.date().nullable().default(null),
  dueDate: z.iso.date().nullable().default(null),
};
const preferences = {
  contentLocale: z
    .string()
    .regex(/^en-[A-Z]{2}$/)
    .nullable()
    .optional(),
  reminders: z.boolean().default(false),
  prenatal: z.boolean().default(false),
};
const start = z.strictObject({ ...dateFields, ...preferences });
const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('dates'), ...dateFields }),
  z.strictObject({ action: z.literal('pause') }),
  z.strictObject({ action: z.literal('resume'), ...preferences }),
  z.strictObject({ action: z.literal('preferences'), ...preferences }),
  z.strictObject({
    action: z.literal('end'),
    outcome: outcome.nullable().default(null),
    endDate: z.iso.date().nullable().default(null),
    support: support.default('quiet'),
    reminders: z.boolean().default(false),
  }),
  z.strictObject({ action: z.literal('support'), support, reminders: z.boolean().default(false) }),
  z.strictObject({ action: z.literal('cycle'), reminders: z.boolean().default(false) }),
]);

export function checkRevision(revision: number, supplied: string | undefined) {
  if (supplied !== '"' + revision + '"' && supplied !== String(revision))
    throw new HTTPError(
      412,
      'This has changed. Refresh to review the latest version before saving.',
    );
}

export function pregnancyDates(
  input: { lmpDate: string | null; dueDate: string | null },
  today: string,
) {
  if (
    (input.lmpDate && input.lmpDate > today) ||
    (input.dueDate && daysBetween(today, input.dueDate) > 280)
  )
    throw new HTTPError(422, 'Check these dates. You can also leave them blank.');
  return { lmp_date: input.lmpDate, due_date: input.dueDate };
}

function invalidate({ db, profile, now }: Context) {
  suspendCare(db, profile.id, now);
  db.prepare(
    "UPDATE reminders SET status='acknowledged' WHERE profile_id=? AND status!='acknowledged'",
  ).run(profile.id);
  db.prepare(
    "UPDATE provider_jobs SET status='cancelled',next_at=NULL WHERE profile_id=? AND status IN ('retry','pending','sending','uncertain') AND source_id IN (SELECT source_id FROM entry_sources WHERE profile_id=? AND kind!='report')",
  ).run(profile.id, profile.id);
  advanceTracking(db, profile.id, now.toISOString());
}

function saveChanges(context: Context, previous: Episode, patch: Partial<Episode>) {
  const { store, profile, now, db } = context;
  const next = { ...previous, ...patch, updated_at: now.toISOString() };
  db.prepare(
    `UPDATE pregnancies SET status=?, lmp_date=?,due_date=?,updated_at=?,revision=revision+1,
    content_locale=?,reminders=?,prenatal=?,closed_at=?,outcome=?,end_date=?,support=?,cycle_since=? WHERE id=? AND profile_id=?`,
  ).run(
    next.status,
    next.lmp_date,
    next.due_date,
    next.updated_at,
    next.content_locale ?? null,
    next.reminders,
    next.prenatal,
    next.closed_at,
    next.outcome,
    next.end_date,
    next.support,
    next.cycle_since,
    next.id,
    profile.id,
  );
  const ended = next.status === 'ended';
  store.profiles.update(profile.id, {
    mode: ended ? 'cycle' : 'pregnancy',
    ...(ended && next.cycle_since
      ? {
          tracking_preference: 'cycle' as const,
          cycle_hold: null,
          cycle_confirmed_at: next.updated_at,
        }
      : {}),
    lmp_date: ended ? null : next.lmp_date,
    due_date: ended ? null : next.due_date,
    updated_at: next.updated_at,
  });
  invalidate(context);
}

function approvedLocale(value: string | null | undefined, day: string) {
  if (value && !approvedRegions(day).includes(value))
    throw new HTTPError(422, 'Weekly guidance is unavailable for this region.');
  return value ?? null;
}
export function startPregnancy(context: Context, body: unknown, capture?: Capture) {
  const { db, profile, now, store, events } = context;
  if (!capture || capture.episodeId)
    throw new HTTPError(422, 'Use a new event ID to begin tracking.');
  const data = start.parse(body);
  const result = oncePerEvent(
    context,
    'pregnancy',
    data,
    capture,
    () => {
      const current = latestEpisode(db, profile.id);
      if (current && current.status !== 'ended')
        throw new HTTPError(409, 'You are already tracking a pregnancy.');
      const values = pregnancyDates(data, localTime(now, profile.timezone).date);
      const updated = store.profiles.update(profile.id, {
        mode: 'pregnancy',
        ...values,
        updated_at: now.toISOString(),
      });
      const id = insertEpisode(
        db,
        updated,
        now.toISOString(),
        data.reminders,
        data.reminders && data.prenatal,
        approvedLocale(data.contentLocale, localTime(now, profile.timezone).date),
      );
      invalidate(context);
      return { id, value: updated };
    },
    (id) => {
      const current = latestEpisode(db, profile.id);
      return current?.id === id && current.revision === 1
        ? store.profiles.get(profile.id)
        : undefined;
    },
  );
  if (!result.receipt.replayed) events.emit({ type: 'tracking_changed', profileId: profile.id });
  return result;
}

export function modifyPregnancy(
  context: Context,
  id: string,
  body: unknown,
  expected: string | undefined,
) {
  const { db, profile, now, events, store } = context;
  const data = change.parse(body);
  const today = localTime(now, profile.timezone).date;
  const updated = transaction(db, () => {
    const current = latestEpisode(db, profile.id);
    if (!current || current.id !== id) throw new HTTPError(404, 'Tracking period unavailable.');
    checkRevision(current.revision, expected);
    const active = current.status === 'active';
    const ended = current.status === 'ended';
    const invalid = () =>
      new HTTPError(409, 'Review your current tracking preferences before making this change.');
    switch (data.action) {
      case 'dates':
        if (ended) throw invalid();
        saveChanges(context, current, pregnancyDates(data, today));
        break;
      case 'pause':
        if (!active) throw invalid();
        saveChanges(context, current, { status: 'paused', reminders: 0, prenatal: 0 });
        break;
      case 'resume':
      case 'preferences':
        if (data.action === 'resume' ? current.status !== 'paused' : !active) throw invalid();
        saveChanges(context, current, {
          status: 'active',
          content_locale: approvedLocale(data.contentLocale, today),
          reminders: Number(data.reminders),
          prenatal: Number(data.reminders && data.prenatal),
        });
        break;
      case 'end':
        if (ended) throw invalid();
        if (data.endDate && data.endDate > today)
          throw new HTTPError(422, 'Choose today or an earlier date, or leave the date blank.');
        saveChanges(context, current, {
          status: 'ended',
          outcome: data.outcome,
          end_date: data.endDate,
          closed_at: now.toISOString(),
          support: data.support,
          reminders: Number(data.support !== 'quiet' && data.reminders),
          prenatal: 0,
        });
        break;
      case 'support':
        if (!ended) throw invalid();
        saveChanges(context, current, {
          cycle_since: null,
          support: data.support,
          reminders: Number(data.support !== 'quiet' && data.reminders),
        });
        break;
      case 'cycle':
        if (!ended) throw invalid();
        saveChanges(context, current, {
          cycle_since: current.cycle_since ?? current.end_date ?? today,
          reminders: Number(data.reminders),
          support: 'quiet',
        });
        break;
    }
    return store.profiles.get(profile.id)!;
  });
  events.emit({ type: 'tracking_changed', profileId: profile.id });
  return updated;
}

export function updatePreviewTracking(context: Context, updated: Profile) {
  const { db, profile, now } = context;
  const current = latestEpisode(db, profile.id);
  if (updated.mode === 'pregnancy') {
    if (current && current.status !== 'ended')
      saveChanges(context, current, { lmp_date: updated.lmp_date, due_date: updated.due_date });
    else {
      insertEpisode(db, updated, now.toISOString(), true, true);
      invalidate(context);
    }
  } else if (current && current.status !== 'ended') {
    const date = localTime(now, updated.timezone).date;
    saveChanges(context, current, {
      status: 'ended',
      closed_at: now.toISOString(),
      cycle_since: updated.last_period_start ?? date,
      reminders: 1,
      prenatal: 0,
    });
    updated.lmp_date = null;
    updated.due_date = null;
  }
}

export function verifyEpisode(
  { db, profile, now, store }: Pick<Context, 'db' | 'profile' | 'now' | 'store'>,
  capture: Capture | undefined,
  movement = false,
) {
  const current = latestEpisode(db, profile.id);
  const id = current && current.status !== 'ended' ? current.id : null;
  if (capture && (capture.episodeId ?? null) !== id)
    throw new HTTPError(
      409,
      'Tracking has changed. Review this entry in its original context before saving.',
    );
  if (
    movement &&
    trackingFor(store, profile, localTime(now, profile.timezone).date).status === 'beyond-range'
  )
    throw new HTTPError(409, 'Review your dates before logging a movement.');
  if (movement && (!id || current?.status !== 'active'))
    throw new HTTPError(400, 'Movement tracking requires an active pregnancy.');
}

export function originalMovement(context: Pick<Context, 'profile' | 'db'>, capture?: Capture) {
  if (!capture?.episodeId || capture.origin === 'web')
    throw new HTTPError(409, 'Review this movement on the phone that saved it.');
  const row = context.db
    .prepare(
      "SELECT id,revision,started_at,closed_at,end_date FROM pregnancies WHERE profile_id=? AND id=? AND status='ended'",
    )
    .get(context.profile.id, capture.episodeId);
  if (
    !row ||
    !row.closed_at ||
    String(row.started_at) > capture.occurredAt ||
    String(row.closed_at) < capture.occurredAt ||
    (row.end_date &&
      String(row.end_date) < localTime(new Date(capture.occurredAt), capture.timeZone).date)
  )
    throw new HTTPError(
      409,
      'The original timeline could not be confirmed for this time. The movement has not been added.',
    );
  return { id: capture.episodeId, revision: Number(row.revision) };
}
