import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { symptomOptions } from '../domain/check-in.js';
import { localTime } from '../domain/dates.js';
import { reliefCatalog } from '../domain/relief-catalog.js';
import { bumpSchedule, trackingFor } from '../storage/episodes.js';
import { openNotice } from '../storage/notices.js';
import { HTTPError } from './http.js';
import type { Scope } from './actions.js';
import { verifyEpisode } from './pregnancies.js';
import { oncePerEvent, type Capture } from './receipts.js';

const query = z.strictObject({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  periodId: z.string().min(1).max(128).optional(),
});
const change = z.strictObject({ action: z.enum(['pin', 'dismiss', 'restore']) });
const preference = z.object({
  pattern_id: z.string(),
  decision: change.shape.action,
  event_id: z.string(),
});
const reference = z.object({
  id: z.string(),
  date: z.iso.date(),
  revision: z.int().positive(),
  occurredAt: z.iso.datetime(),
  timeZone: z.string(),
});
const observation = reference.extend({
  kind: z.enum(['log', 'care']),
  episodeRevision: z.int().nullable(),
  symptoms: z.string().nullable(),
  activity: z.string().nullable(),
  context: z.string().nullable(),
  completed: z.iso.datetime().nullable(),
  helped: z.int().min(-1).max(1).nullable(),
  timer: z.string().nullable(),
});
const period = reference.extend({ end: z.iso.date().nullable() });
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
type Source = z.infer<typeof observation>;
type Report =
  | 'Yes'
  | 'No'
  | 'Unsure'
  | 'Selected'
  | 'Other selections'
  | 'No rating'
  | 'No selections'
  | 'Cancelled'
  | 'Unfinished'
  | 'Earlier settings';
type Evidence = z.infer<typeof reference> & {
  kind: 'care' | 'log';
  report: Report;
  context: string | null;
  periodIds: string[];
};
type Group = { kind: 'symptom' | 'care'; key: string; title: string; sources: Evidence[] };
type Reader = Pick<Scope, 'db' | 'store' | 'profile' | 'now'>;

function filters(params: URLSearchParams) {
  if (params.size !== new Set(params.keys()).size)
    throw new HTTPError(422, 'Use one value per filter.');
  const range = query.parse(Object.fromEntries(params));
  if (range.from && range.to && range.from > range.to)
    throw new HTTPError(422, 'Choose an end date on or after the start.');
  return range;
}

const outcomes = new Set<Report>(['Yes', 'No', 'Unsure', 'Selected', 'Other selections']);
function evidence(row: Source, report: Report, periodIds: string[]): Evidence {
  return { ...reference.parse(row), kind: row.kind, report, context: row.context, periodIds };
}
function compare(group: Group) {
  const eligible = group.sources.filter((s) => outcomes.has(s.report));
  const numerator = eligible.filter((s) => s.report === 'Yes' || s.report === 'Selected').length;
  const missing = group.sources.filter(
    (s) => s.report === 'No rating' || s.report === 'No selections',
  ).length;
  const excluded = group.sources.length - eligible.length - missing;
  const dates = [...new Set(eligible.map((s) => s.date))];
  const exceptions = eligible
    .filter((s) => s.report !== 'Yes' && s.report !== 'Selected')
    .map((s) => s.id);
  const strength =
    eligible.length === 0
      ? ('missing' as const)
      : eligible.length === 1 || (group.kind === 'symptom' && numerator === 1)
        ? ('once' as const)
        : ('repeated' as const);
  return {
    numerator,
    denominator: eligible.length,
    exceptions,
    missing,
    excluded,
    dates,
    strength,
    from: dates.at(-1) ?? null,
    to: dates[0] ?? null,
  };
}

export function patterns(
  { db, store, profile, now }: Reader,
  params: URLSearchParams,
  environment: string,
) {
  const owner = profile.id;
  const range = filters(params);
  const today = localTime(now, profile.timezone).date;
  const tracking = trackingFor(store, profile, today);
  const blocked = openNotice(db, owner)
    ? 'urgent'
    : ['quiet', 'paused', 'beyond-range'].includes(tracking.status)
      ? 'tracking'
      : null;
  const since = tracking.status === 'recovery' ? tracking.episode?.closed_at : null;
  const cycleSince = tracking.status === 'cycle' ? tracking.episode?.cycle_since : null;
  const lower = cycleSince ?? '';
  const periods =
    !blocked && tracking.cycleEnabled
      ? z.array(period).parse(
          db
            .prepare(
              `
   SELECT s.source_id id,s.local_date date,s.revision,s.occurred_at occurredAt,s.time_zone timeZone,p.end_date AS "end"
   FROM entry_sources s JOIN cycle_periods p ON p.profile_id=s.profile_id AND p.id=s.source_id
   WHERE s.profile_id=? AND s.kind='period' AND s.removed_at IS NULL AND s.local_date>=?
   ORDER BY s.local_date DESC,s.source_id`,
            )
            .all(owner, lower),
        )
      : [];
  const selected = periods.find((row) => row.id === range.periodId);
  if (!blocked && range.periodId && !selected)
    throw new HTTPError(404, 'This period is no longer available for comparison.');
  const from = [lower, range.from ?? '', selected?.date ?? ''].sort().at(-1)!;
  // A saved local day can be tomorrow after travelling west across the date line.
  const to =
    [range.to, selected?.end ?? selected?.date].filter((v): v is string => !!v).sort()[0] ?? null;
  const rows = blocked
    ? []
    : z.array(observation).parse(
        db
          .prepare(
            `
   SELECT s.source_id id,s.local_date date,s.revision,s.occurred_at occurredAt,s.time_zone timeZone,s.kind,
     s.episode_revision episodeRevision,l.symptoms_json symptoms,r.activity_id activity,r.phase_or_trimester context,
     r.completed_at completed,r.helped,t.state timer
   FROM entry_sources s
     LEFT JOIN daily_logs l ON s.kind='log' AND l.id=s.source_id AND l.profile_id=s.profile_id
     LEFT JOIN relief_sessions r ON s.kind='care' AND r.id=s.source_id AND r.profile_id=s.profile_id
     LEFT JOIN care_timers t ON t.session_id=r.id AND t.profile_id=s.profile_id
   WHERE s.profile_id=? AND s.removed_at IS NULL AND s.episode_id IS ?
     AND (s.episode_id IS NOT NULL OR s.tracking_revision=?)
     AND s.local_date>=? AND (? IS NULL OR s.local_date<=?) AND s.occurred_at>=? AND (l.id IS NOT NULL OR r.id IS NOT NULL)
   ORDER BY s.local_date DESC,s.occurred_at DESC,s.source_id DESC
 `,
          )
          .all(owner, tracking.episodeId, tracking.trackingRevision, from, to, to, since ?? ''),
      );
  const groups = new Map<string, Group>();
  const logs: { row: Source; tags: string[]; periodIds: string[]; comparable: boolean }[] = [];
  const names = new Map(
    symptomOptions.map((title) => [title.toLowerCase().replaceAll(' ', '_'), title]),
  );
  const topics = new Set<string>();
  const comparable = (row: Source) =>
    !tracking.episodeId || tracking.episode?.revision === row.episodeRevision;
  for (const row of rows) {
    const periodIds = periods
      .filter((p) => p.date <= row.date && row.date <= (p.end ?? p.date))
      .map((p) => p.id);
    if (row.kind === 'log') {
      const tags = z
        .array(z.string())
        .parse(JSON.parse(row.symptoms ?? '[]'))
        .filter((tag) => names.has(tag));
      if (comparable(row)) for (const tag of tags) topics.add(tag);
      logs.push({ row, tags, periodIds, comparable: comparable(row) });
      continue;
    }
    const activity = reliefCatalog.find((a) => a.id === row.activity);
    if (!activity) continue;
    const key = 'care/' + activity.id;
    if (!groups.has(key))
      groups.set(key, { kind: 'care', key, title: activity.title, sources: [] });
    const report: Report = !comparable(row)
      ? 'Earlier settings'
      : row.timer === 'cancelled'
        ? 'Cancelled'
        : !row.completed
          ? 'Unfinished'
          : row.helped === null
            ? 'No rating'
            : row.helped === 1
              ? 'Yes'
              : row.helped === -1
                ? 'No'
                : 'Unsure';
    groups.get(key)!.sources.push(evidence(row, report, periodIds));
  }
  for (const tag of topics) {
    const key = 'symptom/' + tag;
    const sources = logs.map(({ row, tags, periodIds, comparable }) =>
      evidence(
        row,
        !comparable
          ? 'Earlier settings'
          : !tags.length
            ? 'No selections'
            : tags.includes(tag)
              ? 'Selected'
              : 'Other selections',
        periodIds,
      ),
    );
    groups.set(key, { key, title: names.get(tag)!, kind: 'symptom', sources });
  }
  const choices = new Map(
    z
      .array(preference)
      .parse(
        db
          .prepare('SELECT pattern_id,decision,event_id FROM pattern_choices WHERE profile_id=?')
          .all(owner),
      )
      .map((p) => [p.pattern_id, p]),
  );
  const items = Array.from(groups.values())
    .map((group) => {
      const id = digest([
        'pattern:1',
        environment,
        owner,
        tracking.status,
        tracking.episode?.id,
        cycleSince,
        ...(!tracking.episodeId && tracking.trackingRevision ? [tracking.trackingRevision] : []),
        group.key,
      ]);
      const prior = choices.get(id);
      const decision = prior?.decision ?? 'restore';
      const counts = compare(group);
      const pinned = decision === 'pin' && counts.strength === 'repeated';
      const context = periods.filter((p) => group.sources.some((s) => s.periodIds.includes(p.id)));
      const revision = digest([
        id,
        prior?.event_id,
        range,
        group.sources,
        context,
        tracking.episode?.revision,
      ]);
      return {
        id,
        revision,
        kind: group.kind,
        title: group.title,
        ...counts,
        pinned,
        dismissed: decision === 'dismiss',
        sources: group.sources,
      };
    })
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        b.sources[0]!.date.localeCompare(a.sources[0]!.date) ||
        a.id.localeCompare(b.id),
    );
  return {
    range,
    blocked,
    episodeId: tracking.episodeId,
    trackingStatus: tracking.status,
    periods,
    entries: rows.length,
    items: items.filter((item) => !item.dismissed),
    dismissed: items.filter((item) => item.dismissed),
  };
}

export function decidePattern(
  scope: Scope,
  environment: string,
  params: URLSearchParams,
  id: string,
  body: unknown,
  capture: Capture | undefined,
  match: string | undefined,
) {
  if (!capture) throw new HTTPError(422, 'Include the original review action.');
  const { db, profile, events, now } = scope;
  const owner = profile.id;
  const action = change.parse(body).action;
  const range = filters(params);
  const result = oncePerEvent(
    scope,
    'pattern',
    { action, id, range, match },
    capture,
    () => {
      verifyEpisode(scope, capture);
      const view = patterns(scope, params, environment);
      const item = [...view.items, ...view.dismissed].find((item) => item.id === id);
      if (!item) throw new HTTPError(404, 'This summary is unavailable. Review your history.');
      if (match !== '"' + item.revision + '"')
        throw new HTTPError(412, 'The evidence changed. Review the latest entries.');
      if (action === 'pin' && item.strength !== 'repeated')
        throw new HTTPError(409, 'There are too few comparable observations to pin.');
      db.prepare(
        `INSERT INTO pattern_choices VALUES(?,?,?,?,?,?) ON CONFLICT(profile_id,pattern_id) DO UPDATE SET
     decision=excluded.decision,event_id=excluded.event_id,changed_at=excluded.changed_at,review_id=excluded.review_id`,
      ).run(
        owner,
        id,
        action,
        capture.clientEventId,
        now.toISOString(),
        action === 'pin' ? randomUUID() : null,
      );
      db.prepare('DELETE FROM pattern_sources WHERE profile_id=? AND pattern_id=?').run(owner, id);
      if (action === 'pin') {
        const link = db.prepare('INSERT INTO pattern_sources VALUES(?,?,?)');
        for (const source of new Set(item.sources.flatMap((s) => [s.id, ...s.periodIds])))
          link.run(owner, id, source);
      }
      bumpSchedule(db, owner);
      return { id, value: action };
    },
    (key) => {
      const row = db
        .prepare('SELECT event_id FROM pattern_choices WHERE profile_id=? AND pattern_id=?')
        .get(owner, key);
      return row?.event_id === capture.clientEventId ? action : undefined;
    },
  );
  if (!result.receipt.replayed) events.emit({ type: 'history_changed', profileId: owner });
  return { id, decision: result.value, receipt: result.receipt };
}
