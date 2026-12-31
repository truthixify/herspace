import { reviewOf } from '../storage/turns.js';
import { appointments, appointment, retireVisit } from '../storage/appointments.js';
import { careRecord } from '../storage/care.js';
import {
  declinedAnswers,
  deviceScreen,
  type DeviceScreen,
  checkAnswers,
  observationText,
  observationLabel,
  hasObservation,
} from '../domain/check-in.js';
import { periodSafety } from '../domain/period.js';
import { openNotice, requireReading } from '../storage/notices.js';
import { sharedSources, type RemovalLedger } from '../access/removals.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { localTime } from '../domain/dates.js';
import {
  sourceMatches,
  trackingFor,
  applyCheckInContext,
  reconcilePeriodReminders,
} from '../storage/episodes.js';
import { transaction } from '../storage/db.js';
import {
  findSource,
  kinds,
  retireRevision,
  sourceSchema,
  excludeBox,
  unconfirmedBoxBytes,
  unconfirmedBoxName,
  type Source,
} from '../storage/history.js';
import { schemas, type Store, type DailyLog } from '../storage/repositories.js';
import { evaluateClinicalSafety, guidance, guidanceKeys, type Safety } from '../domain/safety.js';
import { schedulePainCheck } from '../domain/scheduler.js';
import type { EventBus } from '../domain/events.js';
import { oncePerEvent } from './receipts.js';
import {
  enqueueMemory,
  committedMemory,
  memoryStatus as currentMemoryStatus,
  type JobContext,
} from '../agent/jobs.js';
import { recordView } from '../vault/review.js';
import { checkRevision } from './pregnancies.js';
import { HTTPError } from './http.js';

type Scope = JobContext & { events: EventBus };
const filters = z.strictObject({
  on: z.iso.date().optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  kind: kinds.optional(),
  episodeId: z.union([z.uuid(), z.literal('cycle')]).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(1024)
    .optional(),
});
const cursor = z.strictObject({
  scope: z.string(),
  date: z.iso.date(),
  time: z.string(),
  id: z.string(),
  through: z.int().nonnegative(),
});
const fingerprint = (owner: string, value: object) =>
  createHash('sha256')
    .update(JSON.stringify([owner, value]))
    .digest('base64url');

function readSource(store: Store, source: Source) {
  const id = source.source_id;
  switch (source.kind) {
    case 'appointment':
      return appointments(store.profiles.connection(), source.profile_id, id)[0];
    case 'period':
      return store.periods.get(id);
    case 'log':
    case 'movement':
      return store.logs.get(id);
    case 'care':
      return store.sessions.get(id);
    case 'conversation':
      return store.conversations.get(id);
    case 'report':
      return store.records.get(id);
  }
}
function item(store: Store, source: Source, row = readSource(store, source)) {
  if (!row || row.profile_id !== source.profile_id) throw new HTTPError(404, 'Entry unavailable.');
  const value = 'record_kind' in row ? recordView(store, row) : row;
  const report = 'record_kind' in value ? value : null;
  const turn =
    source.kind === 'conversation'
      ? reviewOf(store.profiles.connection(), source.profile_id, row.id)
      : null;
  const units =
    source.kind === 'movement' || source.kind === 'log'
      ? {
          pain_level: '/10',
          energy_level: '/5',
          sleep_hours: 'hours',
          hydration_glasses: 'glasses',
          fetal_kicks: 'movements',
        }
      : source.kind === 'care'
        ? { pain_before: '/10', pain_after: '/10' }
        : {};
  return {
    id: row.id,
    kind: source.kind,
    revision: source.revision,
    localDate: source.local_date,
    occurredAt: source.occurred_at,
    receivedAt: source.received_at,
    timeZone: source.time_zone,
    origin: source.origin,
    episodeId: source.episode_id,
    evidence: report ? 'document' : 'reported',
    timer:
      source.kind === 'care'
        ? careRecord(store.profiles.connection(), source.profile_id, source.source_id)
        : null,
    review: turn?.revision === source.revision ? turn : null,
    reviewStatus: report?.reviewStatus ?? 'none',
    units,
    recordUrl: report ? '/api/vault/records?id=' + encodeURIComponent(row.id) : null,
    value,
  };
}
export type HistoryItem = ReturnType<typeof item>;

export function urgentLogReceipt(scope: Scope, id: string) {
  const entry = historyEntry(scope, 'log', id);
  const warning = scope.store.conversations.get('checkin-' + id);
  const action = guidanceKeys.find((key) => guidance[key] === warning?.reply_text);
  const receipts = scope.db
    .prepare(
      `SELECT event_id FROM write_receipts
       WHERE profile_id=? AND source_id=? AND operation='log' AND source_revision=1
       AND removed=0 AND received_at=? LIMIT 2`,
    )
    .all(scope.profile.id, id, entry.receivedAt);
  if (
    entry.revision !== 1 ||
    receipts.length !== 1 ||
    !warning ||
    warning.profile_id !== scope.profile.id ||
    warning.created_at !== entry.occurredAt ||
    warning.safety_level !== 'urgent' ||
    !action ||
    currentMemoryStatus(scope, id, 1) !== 'off'
  )
    throw new HTTPError(404, 'The original urgent check-in could not be confirmed.');
  return {
    ...entry,
    urgentReceipt: { clientEventId: receipts[0]!.event_id, action, memoryStatus: 'off' },
  };
}

function sourceFor({ db, profile }: Pick<Scope, 'db' | 'profile'>, kind: string, id: string) {
  const source = findSource(db, profile.id, id);
  if (!source || source.kind !== kind || id.startsWith('checkin-'))
    throw new HTTPError(404, 'Entry unavailable.');
  return source;
}
export function historyEntry(
  scope: Pick<Scope, 'db' | 'store' | 'profile'>,
  kind: string,
  id: string,
  version?: string | null,
) {
  const source = sourceFor(scope, kind, id);
  if (version == null) return item(scope.store, source);
  if (!/^[1-9][0-9]{0,8}$/.test(version)) throw new HTTPError(422, 'Choose a recorded version.');
  const revision = Number(version);
  if (revision === source.revision) return item(scope.store, source);
  const record = scope.db
    .prepare(
      'SELECT snapshot_json FROM entry_versions WHERE profile_id=? AND source_id=? AND revision=?',
    )
    .get(scope.profile.id, id, revision);
  if (
    !record ||
    revision > source.revision ||
    !['period', 'log', 'movement', 'care', 'appointment', 'conversation'].includes(kind)
  )
    throw new HTTPError(404, 'Version unavailable.');
  const prior = z
    .object({ source: sourceSchema, value: z.unknown() })
    .parse(JSON.parse(String(record.snapshot_json)));
  if (
    prior.source.profile_id !== scope.profile.id ||
    prior.source.source_id !== id ||
    prior.source.kind !== kind ||
    prior.source.revision !== revision
  )
    throw new HTTPError(404, 'Version unavailable.');
  const schema =
    kind === 'conversation'
      ? schemas.conversations
      : kind === 'appointment'
        ? appointment
        : kind === 'period'
          ? schemas.cycle_periods
          : kind === 'care'
            ? schemas.relief_sessions
            : schemas.daily_logs;
  const row = schema.parse(prior.value);
  if (row.id !== id || row.profile_id !== scope.profile.id)
    throw new HTTPError(404, 'Version unavailable.');
  return item(scope.store, prior.source, row);
}
export function history(
  { db, store, profile }: Pick<Scope, 'db' | 'store' | 'profile'>,
  query: URLSearchParams,
  environment = profile.id,
) {
  const { limit, cursor: key, ...range } = filters.parse(Object.fromEntries(query));
  if (range.from && range.to && range.from > range.to)
    throw new HTTPError(422, 'Check the date range.');
  const scope = fingerprint(environment, { owner: profile.id, ...range });
  let position: z.infer<typeof cursor> | undefined;
  if (key) {
    try {
      position = cursor.parse(JSON.parse(Buffer.from(key, 'base64url').toString('utf8')));
    } catch {
      throw new HTTPError(400, 'This page is unavailable. Begin at the latest entry.');
    }
    if (position.scope !== scope) throw new HTTPError(400, 'Choose a new page for this filter.');
  }
  const through =
    position?.through ??
    Number(
      db.prepare('SELECT max(rowid) n FROM entry_sources WHERE profile_id=?').get(profile.id)?.n ??
        0,
    );
  const clauses = [
    'profile_id=?',
    'removed_at IS NULL',
    "source_id NOT LIKE 'checkin-%'",
    'rowid<=?',
  ];
  const params: (string | number)[] = [profile.id, through];
  if (range.from) {
    clauses.push('local_date>=?');
    params.push(range.from);
  }
  if (range.to) {
    clauses.push('local_date<=?');
    params.push(range.to);
  }
  if (range.kind) {
    clauses.push('kind=?');
    params.push(range.kind);
  }
  if (range.episodeId === 'cycle') clauses.push('episode_id IS NULL');
  else if (range.episodeId) {
    clauses.push('episode_id=?');
    params.push(range.episodeId);
  }
  const days = db
    .prepare(
      'SELECT local_date AS date, count(*) AS count FROM entry_sources WHERE ' +
        clauses.join(' AND ') +
        ' GROUP BY local_date ORDER BY local_date DESC',
    )
    .all(...params)
    .map((r) => ({ date: String(r.date), count: Number(r.count) }));
  if (range.on) {
    clauses.push('local_date=?');
    params.push(range.on);
  }
  if (position) {
    clauses.push('(local_date,occurred_at,source_id)<(?,?,?)');
    params.push(position.date, position.time, position.id);
  }
  const rows = db
    .prepare(
      'SELECT * FROM entry_sources WHERE ' +
        clauses.join(' AND ') +
        ' ORDER BY local_date DESC,occurred_at DESC,source_id DESC LIMIT ?',
    )
    .all(...params, limit + 1)
    .map((row) => sourceSchema.parse(row));
  const items = rows.slice(0, limit).map((row) => item(store, row));
  const last = items.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? Buffer.from(
          JSON.stringify({
            scope,
            date: last.localDate,
            time: last.occurredAt,
            id: last.id,
            through,
          }),
        ).toString('base64url')
      : null;
  const episodes = db
    .prepare(
      'SELECT id, status, started_at AS startedAt FROM pregnancies WHERE profile_id=? ORDER BY rowid DESC',
    )
    .all(profile.id)
    .map((row) => ({
      id: String(row.id),
      status: String(row.status),
      startedAt: String(row.startedAt),
    }));
  return { items, days, nextCursor, episodes };
}
const notes = z.string().max(4000);
const period = schemas.cycle_periods
  .omit({ id: true, profile_id: true, created_at: true })
  .extend({ notes })
  .partial()
  .strict();
const checkIn = schemas.daily_logs
  .omit({ id: true, profile_id: true, created_at: true, symptoms_json: true, declined_json: true })
  .extend({
    declined: declinedAnswers,
    free_text: notes,
    symptoms: z.array(z.string().trim().min(1).max(64)).max(32),
  })
  .partial()
  .strict();
const movement = z.strictObject({
  log_date: z.iso.date().optional(),
  fetal_kicks: z.int().positive().optional(),
});
const care = schemas.relief_sessions
  .pick({ pain_before: true, pain_after: true, helped: true })
  .extend({ notes })
  .partial()
  .strict();
type RemovalScope = Pick<Scope, 'store' | 'profile' | 'now' | 'db'>;
function refreshLastPeriod({ store, profile, now }: RemovalScope, original: string) {
  const latest = store.periods.list({ profile_id: profile.id }).map((p) => p.start_date);
  if (profile.last_period_start && profile.last_period_start !== original)
    latest.push(profile.last_period_start);
  store.profiles.update(profile.id, {
    last_period_start: latest.sort().at(-1) ?? null,
    updated_at: now.toISOString(),
  });
  reconcilePeriodReminders(store, profile.id, now);
}
function removeSafetyNote(scope: RemovalScope, id: string) {
  const note = findSource(scope.db, scope.profile.id, 'checkin-' + id);
  if (!note) return;
  retireRevision(scope.db, note, scope.now, null);
  scope.store.conversations.delete(note.source_id);
}
function reassess(scope: Scope, source: Source, entry: DailyLog, screen: DeviceScreen) {
  const { store, profile, db, now } = scope;
  const tracking = trackingFor(store, profile, localTime(now, profile.timezone).date);
  const safety = evaluateClinicalSafety({
    mode: profile.mode,
    currentOrRecentPregnancy:
      !!source.episode_id || tracking.currentOrRecentPregnancy || screen.currentOrRecentPregnancy,
    minimumLevel: screen.minimumLevel,
    pregnancyContext: entry.pregnancy_context,
    symptoms: entry.symptoms_json,
    painLevel: entry.pain_level,
    text: observationText(entry),
  });
  if (!scope.consent.demonstration) requireReading(db, profile.id, safety, now);
  removeSafetyNote(scope, entry.id);
  if (safety.level !== 'normal') {
    const id = 'checkin-' + entry.id;
    store.conversations.create({
      id,
      profile_id: profile.id,
      role: 'companion',
      input_mode: 'text',
      transcript: observationLabel(entry, entry.symptoms_json),
      reply_text: safety.bannerBody ?? safety.actionAdvice.join(' '),
      safety_level: safety.level,
      created_at: entry.created_at,
      audio_available: 0,
      cited_memory_ids_json: [],
      cited_record_ids_json: [],
      suggested_activities_json: [],
    });
    db.prepare(
      'UPDATE entry_sources SET episode_id=?,episode_revision=?,local_date=?,time_zone=? WHERE profile_id=? AND source_id=?',
    ).run(
      source.episode_id,
      source.episode_revision,
      entry.log_date,
      source.time_zone,
      profile.id,
      id,
    );
  }
  const reminderId = profile.id + ':relief_checkin:' + entry.id;
  if (
    !openNotice(db, profile.id) &&
    tracking.remindersEnabled &&
    sourceMatches(store, profile.id, entry.id, tracking, true) &&
    safety.level !== 'urgent' &&
    (entry.pain_level ?? 0) >= 6 &&
    entry.log_date === localTime(new Date(entry.created_at), source.time_zone).date &&
    Date.parse(entry.created_at) + 7200000 > now.getTime()
  ) {
    store.reminders.delete(reminderId);
    schedulePainCheck(store, profile.id, entry.id, entry.created_at);
  }
  return safety;
}
export function removeSource(scope: RemovalScope, source: Source) {
  const { store, profile, db, now } = scope;
  const id = source.source_id;
  switch (source.kind) {
    case 'report': {
      const record = store.records.get(id)!;
      const brief = db
        .prepare(
          'SELECT markdown_id,destination FROM brief_files WHERE profile_id=? AND source_id=?',
        )
        .get(profile.id, id);
      if (brief?.destination === 'sending')
        throw new HTTPError(
          409,
          'An upload is in progress. Review its status before removing the brief.',
        );
      if (!record.box_file_id.startsWith('local-')) excludeBox(db, profile.id, record.box_file_id);
      if (brief?.markdown_id) excludeBox(db, profile.id, String(brief.markdown_id));
      if (brief) {
        const unknown = db
          .prepare(
            'SELECT account,part,bytes,transfer_sha1 FROM box_brief_parts WHERE profile_id=? AND source_id=? AND sent_at IS NOT NULL AND file_id IS NULL',
          )
          .all(profile.id, id);
        for (const entry of unknown) {
          const name =
            entry.part === 'pdf' ? record.filename : record.filename.replace(/\.pdf$/, '.md');
          excludeBox(db, profile.id, unconfirmedBoxName(String(entry.account), name));
          if (entry.transfer_sha1)
            excludeBox(
              db,
              profile.id,
              unconfirmedBoxBytes(
                String(entry.account),
                String(entry.transfer_sha1),
                Number(entry.bytes),
              ),
            );
        }
      }
      store.records.delete(id);
      break;
    }
    case 'log':
    case 'movement':
      removeSafetyNote(scope, id);
      store.logs.delete(id);
      break;
    case 'conversation':
      store.conversations.delete(id);
      break;
    case 'period':
      store.periods.delete(id);
      refreshLastPeriod(scope, source.local_date);
      break;
    case 'appointment':
      retireVisit(db, source.profile_id, id);
      break;
    case 'care':
      store.sessions.delete(id);
      break;
  }
  return retireRevision(db, source, now, null);
}
export async function changeHistory(
  scope: Scope,
  kind: string,
  id: string,
  body: unknown,
  expected: string | undefined,
  deleting = false,
  rights?: { ledger: RemovalLedger; environment: string; operation?: string },
  correctionId?: string | string[],
) {
  const { store, db, profile, now, events } = scope;
  let contextChanged: ReturnType<typeof applyCheckInContext> = false;
  const apply = () => {
    const source = sourceFor(scope, kind, id);
    checkRevision(source.revision, expected);
    const existing = readSource(store, source);
    if (!existing || existing.profile_id !== profile.id)
      throw new HTTPError(404, 'Entry unavailable.');
    if (deleting) {
      const confirm = z
        .strictObject({ confirm: z.literal(true), cleanup: z.boolean().default(false) })
        .parse(body);
      const shared = sharedSources(db).includes(id);
      const boxIds: string[] = [];
      if ('box_file_id' in existing) {
        if (!existing.box_file_id.startsWith('local-')) boxIds.push(existing.box_file_id);
        const extra = db
          .prepare('SELECT markdown_id FROM brief_files WHERE profile_id=? AND source_id=?')
          .get(profile.id, id);
        if (extra?.markdown_id) boxIds.push(String(extra.markdown_id));
      }
      const cleanup = removeSource(scope, source);
      const receipt = rights?.ledger.entry(
        rights.environment,
        {
          source: id,
          shared,
          boxIds,
          cleanup: confirm.cleanup,
        },
        rights?.operation,
      );
      return { item: null, safety: null, cleanup, index: false, receipt };
    }
    const { currentOrRecentPregnancy, minimumLevel, ...data } = deviceScreen
      .catchall(z.unknown())
      .parse(body);
    if (Object.keys(data).length === 0) throw new HTTPError(422, 'Choose something to correct.');
    const today = localTime(now, source.time_zone).date;
    const previous = db
      .prepare('SELECT * FROM provider_jobs WHERE profile_id=? AND source_id=? AND revision=?')
      .get(profile.id, id, source.revision);
    let localDate = source.local_date;
    let safety: Safety | null = null;
    let revisedLog: DailyLog | undefined;
    if ('start_date' in existing) {
      const updated = { ...existing, ...period.parse(data) };
      if (
        updated.start_date > today ||
        (updated.end_date && (updated.end_date < updated.start_date || updated.end_date > today))
      )
        throw new HTTPError(422, 'Check your period dates.');
      if (
        store.periods
          .list({ profile_id: profile.id, start_date: updated.start_date })
          .some((p) => p.id !== id)
      )
        throw new HTTPError(409, 'There is already a period on this date.');
      localDate = updated.start_date;
      safety = periodSafety(
        updated.flow_intensity,
        updated.notes,
        trackingFor(store, profile, localTime(now, profile.timezone).date)
          .currentOrRecentPregnancy || !!currentOrRecentPregnancy,
        minimumLevel,
      );
      if (!scope.consent.demonstration) requireReading(db, profile.id, safety, now);
      store.periods.update(id, updated);
      refreshLastPeriod(scope, existing.start_date);
    } else if ('log_date' in existing) {
      const { symptoms, declined, ...fields } =
        source.kind === 'movement' ? checkIn.parse(movement.parse(data)) : checkIn.parse(data);
      if (fields.fetal_kicks != null && !source.episode_id)
        throw new HTTPError(409, 'Movement history belongs to its original pregnancy.');
      localDate = fields.log_date ?? localDate;
      if (localDate > today) throw new HTTPError(422, 'Choose today or an earlier date.');
      const issue = checkAnswers({
        ...existing,
        ...fields,
        symptoms: symptoms ?? existing.symptoms_json,
        declined: declined ?? existing.declined_json,
      });
      if (issue) throw new HTTPError(422, issue);
      const before =
        !source.episode_id && ('pregnancy_context' in fields || 'log_date' in fields)
          ? trackingFor(store, profile, localTime(now, profile.timezone).date)
          : null;
      revisedLog = store.logs.update(id, {
        ...fields,
        ...(declined ? { declined_json: declined.sort() } : {}),
        ...(symptoms ? { symptoms_json: [...new Set(symptoms)].sort() } : {}),
      });
      if (
        before &&
        (existing.pregnancy_context !== revisedLog.pregnancy_context ||
          existing.log_date !== revisedLog.log_date)
      )
        contextChanged = applyCheckInContext(
          store,
          profile,
          now,
          before,
          revisedLog,
          source.time_zone,
        );
    } else if ('activity_id' in existing) {
      const updates = care.parse(data);
      if (!existing.completed_at && ('pain_after' in updates || 'helped' in updates))
        throw new HTTPError(409, 'Finish the session first.');
      const revised = store.sessions.update(id, updates);
      safety = evaluateClinicalSafety({
        mode: profile.mode,
        currentOrRecentPregnancy:
          !!source.episode_id ||
          trackingFor(store, profile, localTime(now, profile.timezone).date)
            .currentOrRecentPregnancy ||
          currentOrRecentPregnancy,
        minimumLevel,
        painLevel: Math.max(revised.pain_before ?? -1, revised.pain_after ?? -1),
        text: revised.notes,
      });
      if (!scope.consent.demonstration) requireReading(db, profile.id, safety, now);
      db.prepare(
        "UPDATE care_timers SET revision=revision+1 WHERE profile_id=? AND session_id=? AND state IN ('running','paused','stopped')",
      ).run(profile.id, id);
    } else
      throw new HTTPError(
        422,
        'Review a report separately. Original reports and conversations cannot be rewritten.',
      );
    const cleanup = retireRevision(db, source, now, existing, localDate);
    if (revisedLog)
      safety = reassess(scope, source, revisedLog, { currentOrRecentPregnancy, minimumLevel });
    const index =
      (!revisedLog || hasObservation({ ...revisedLog, symptoms: revisedLog.symptoms_json })) &&
      !openNotice(db, profile.id) &&
      !!previous &&
      previous.grant_id === scope.consent.grant('memory') &&
      previous.status !== 'cancelled' &&
      safety?.level !== 'urgent' &&
      sourceMatches(
        store,
        profile.id,
        id,
        trackingFor(store, profile, localTime(now, profile.timezone).date),
        true,
      );
    if (index) enqueueMemory(scope, id, source.occurred_at);
    return { item: item(store, findSource(db, profile.id, id)!), safety, cleanup, index };
  };
  if (
    correctionId !== undefined &&
    (typeof correctionId !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(correctionId))
  )
    throw new HTTPError(422, 'Use the same operation ID when retrying this correction.');
  const { value: changed, receipt } =
    !deleting && correctionId
      ? oncePerEvent<ReturnType<typeof apply>>(
          scope,
          'correction',
          { kind, id, expected, body },
          { clientEventId: correctionId },
          () => ({ id, value: apply() }),
          (entry) => {
            const saved = historyEntry(scope, kind, entry);
            const pending = db
              .prepare(
                "SELECT 1 FROM derivative_cleanup WHERE profile_id=? AND source_id=? AND revision=? AND status='pending'",
              )
              .get(profile.id, entry, saved.revision - 1);
            return {
              item: saved,
              safety: null,
              cleanup: pending ? 'pending' : 'none',
              index: false,
            };
          },
        )
      : { value: transaction(db, apply), receipt: undefined };
  if (changed.safety?.level === 'urgent')
    events.emit({ type: 'safety_alert', profileId: profile.id, safety: changed.safety });
  if (!receipt?.replayed)
    events.emit({
      type: 'history_changed',
      profileId: profile.id,
      ...(kind === 'period' ? { datesChanged: true } : {}),
    });
  if (contextChanged)
    events.emit({ type: 'tracking_changed', profileId: profile.id, withdraw: contextChanged });
  let removal;
  if (rights && changed.receipt) {
    rights.ledger.active(rights.environment, changed.receipt, true);
    removal = await rights.ledger.deliver(rights.environment, changed.receipt);
  }
  const memoryStatus = receipt?.replayed
    ? currentMemoryStatus(scope, id, receipt.revision)
    : changed.index
      ? await committedMemory(scope, id)
      : 'off';
  return {
    ...(receipt ? { receipt } : {}),
    item: changed.item,
    safety: changed.safety,
    removed: changed.item === null,
    cleanup: changed.cleanup,
    removal,
    memoryStatus,
  };
}
