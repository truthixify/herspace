import { createHash } from 'node:crypto';
import { z } from 'zod';
import { localTime } from '../domain/dates.js';
import { HTTPError } from '../server/http.js';
import { dateRange, referenceId, labels, type Reference } from '../domain/visits.js';
import { episode } from '../storage/episodes.js';
import { sourceSchema } from '../storage/history.js';
import type { Profile, Store } from '../storage/repositories.js';
import { formatBiomarker } from './pdf-extractor.js';
import { sourceInfo } from './import.js';
import { reviewFor } from './review.js';

export type Context = { store: Store; profile: Profile; now: Date };
export type Choice = { ref: Reference; date: string; line: string; episodeId: string | null };
type Range = z.infer<typeof dateRange>;
function combine(parts: (string | null | false | undefined)[]) {
  return parts
    .filter(Boolean)
    .join(' · ')
    .replace(/[\r\n\t]+/g, ' ');
}
export function catalog({ store, profile }: Context, range: Range) {
  const db = store.profiles.connection(),
    owner = profile.id;
  const rows = db
    .prepare(
      `SELECT s.* FROM entry_sources s
    WHERE s.profile_id=? AND s.removed_at IS NULL AND s.local_date BETWEEN ? AND ?
    AND (s.kind IN ('log','movement','period','care') OR (s.kind='report' AND EXISTS (
      SELECT 1 FROM report_reviews r WHERE r.profile_id=s.profile_id AND r.source_id=s.source_id AND r.revision=s.revision)))
    ORDER BY local_date DESC,occurred_at DESC,source_id`,
    )
    .all(owner, range.from, range.to);
  const items: Choice[] = [];
  for (const row of rows) {
    const {
      source_id: id,
      kind,
      local_date: date,
      revision,
      episode_id: episodeId,
    } = sourceSchema.parse(row);
    if (kind === 'log' || kind === 'movement') {
      const log = store.logs.get(id);
      if (!log || log.profile_id !== owner) continue;
      const line = combine([
        log.pain_level !== null && 'Pain ' + log.pain_level + '/10',
        log.symptoms_json.map((symptom) => symptom.replaceAll('_', ' ')).join(', '),
        log.mood,
        log.energy_level !== null && 'Energy ' + log.energy_level + '/5',
        log.sleep_hours !== null && 'Sleep ' + log.sleep_hours + ' h',
        log.hydration_glasses !== null && 'Water ' + log.hydration_glasses + ' glasses',
        log.fetal_kicks !== null && log.fetal_kicks + ' reported movements',
        log.cravings && 'Cravings — ' + log.cravings,
        log.free_text,
      ]);
      if (line) items.push({ ref: { id, kind, revision }, date, line, episodeId });
    } else if (kind === 'period') {
      const p = store.periods.get(id);
      if (p?.profile_id === owner)
        items.push({
          ref: { id, kind, revision },
          date,
          episodeId,
          line: combine([
            'Period started',
            p.end_date && 'ended ' + p.end_date,
            p.flow_intensity + ' flow',
            p.notes,
          ]),
        });
    } else if (kind === 'care') {
      const c = store.sessions.get(id);
      if (c?.profile_id !== owner || !c.completed_at) continue;
      items.push({
        ref: { id, kind, revision },
        date,
        episodeId,
        line: combine([
          c.activity_title,
          c.helped !== null &&
            (c.helped === 1 ? 'helped' : c.helped === 0 ? 'unsure' : 'did not help'),
          c.pain_before !== null && 'Pain before ' + c.pain_before + '/10',
          c.pain_after !== null && 'Pain after ' + c.pain_after + '/10',
          c.notes,
        ]),
      });
    } else if (kind === 'report') {
      const report = store.records.get(id);
      if (
        !report ||
        report.profile_id !== owner ||
        report.record_kind === 'visit_brief' ||
        sourceInfo(store, report)?.superseded
      )
        continue;
      const review = reviewFor(store, report);
      for (const d of review.decisions) {
        if (d.action === 'exclude') continue;
        const value = d.action === 'confirm' ? report.biomarkers_json[d.index] : d.result;
        if (value)
          items.push({
            ref: { kind, id, revision, field: d.index, version: review.sourceVersion },
            date,
            episodeId,
            line: combine([
              formatBiomarker(value),
              report.filename + ' v' + review.sourceVersion,
              d.action === 'amend' && 'owner amended',
            ]),
          });
      }
    }
  }
  for (const row of db
    .prepare('SELECT * FROM pregnancies WHERE profile_id=? ORDER BY started_at DESC,id')
    .all(owner)) {
    const p = episode.parse(row);
    const date = p.lmp_date ?? localTime(new Date(p.started_at), profile.timezone).date;
    if (date > range.to || (p.end_date && p.end_date < range.from)) continue;
    items.push({
      ref: { kind: 'episode', id: p.id, revision: p.revision },
      episodeId: p.id,
      date,
      line: combine([
        p.lmp_date ? 'Last period' : 'Tracking began',
        p.due_date && 'Estimated due date ' + p.due_date,
        p.status === 'ended'
          ? combine([p.end_date && 'Ended ' + p.end_date, p.outcome])
          : 'Tracking ' + p.status,
      ]),
    });
  }
  items.sort((a, b) => b.date.localeCompare(a.date));
  const stamp = createHash('sha256')
    .update(JSON.stringify([owner, range, items]))
    .digest('hex');
  return { items, stamp };
}

export function selectedEntries(items: Choice[], selected: Reference[]) {
  const byKey = new Map(items.map((row) => [referenceId(row.ref), row]));
  return selected.map((ref, index) => {
    const found = byKey.get(referenceId(ref));
    if (!found)
      throw new HTTPError(
        409,
        labels[ref.kind] +
          ' (selection ' +
          (index + 1) +
          ', revision ' +
          ref.revision +
          ') changed, was removed or falls outside your dates. Compare the latest entries and choose again.',
      );
    return found;
  });
}
const filters = dateRange.safeExtend({
  offset: z.coerce.number().int().nonnegative().default(0),
  stamp: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export function briefSources(context: Context, params: URLSearchParams) {
  const { from, to, offset, stamp } = filters.parse(Object.fromEntries(params));
  const result = catalog(context, { from, to });
  if ((offset && !stamp) || (stamp && stamp !== result.stamp))
    throw new HTTPError(409, 'The list changed. Reload to compare your choices.');
  const page = result.items.slice(offset, offset + 60);
  const next = offset + page.length;
  return {
    items: page,
    stamp: result.stamp,
    total: result.items.length,
    next: next < result.items.length ? next : null,
  };
}
