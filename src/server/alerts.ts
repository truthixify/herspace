import { randomUUID } from 'node:crypto';
import { liveReminders } from '../agent/context.js';
import { localTime } from '../domain/dates.js';
import type {
  Category,
  InboxChoice,
  InboxItem,
  DeviceActivity,
  Destination,
} from '../domain/inbox.js';
import { trackingFor, cycleFor, sourceMatches } from '../storage/episodes.js';
import { liveVisit } from '../storage/appointments.js';
import { openNotice } from '../storage/notices.js';
import { careEnd, preference, reminderCategory } from '../storage/inbox.js';
import { fingerprint } from '../storage/preparation.js';
import type { Reminder } from '../storage/repositories.js';
import { patterns } from './patterns.js';
import type { Scope } from './actions.js';

type Reader = Pick<Scope, 'profile' | 'store' | 'now' | 'db'>;
export type Audience = { device: string; environment: string; activity?: DeviceActivity };
type Source = {
  key: string;
  category: Category;
  due: number;
  expires: number;
  version: unknown;
  title: string;
  actionLabel: string;
  destination: Destination;
  reminder?: string;
  device?: string;
  marker?: string;
  revision?: number;
};
export type Current = {
  item: InboxItem;
  destination: Destination;
  reminder?: string;
  occurrence: string;
};
const week = 7 * 86400000;
function reminderDestination(
  { profile, db, store, now }: Reader,
  r: Reminder,
  revision: number,
): Destination | undefined {
  const owner = profile.id;
  switch (reminderCategory(r)) {
    case 'period':
      return { kind: 'calendar' };
    case 'routine':
      return { kind: 'checkin' };
    case 'pregnancy':
      return { kind: 'episode' };
    case 'visit': {
      const row = liveVisit(db, owner, r.id, now.toISOString());
      if (row && row.revision === revision)
        return { kind: 'visit', id: String(row.id), version: revision };
      return;
    }
    case 'followup': {
      const id = r.id.slice((owner + ':relief_checkin:').length);
      const row = db
        .prepare(
          'SELECT kind FROM entry_sources WHERE profile_id=? AND source_id=? AND revision=? AND removed_at IS NULL',
        )
        .get(owner, id, revision);
      if (row?.kind !== 'log' && row?.kind !== 'conversation') return;
      if (
        !sourceMatches(
          store,
          owner,
          id,
          trackingFor(store, profile, localTime(now, profile.timezone).date),
          true,
        )
      )
        return;
      return { kind: row.kind, id, version: revision };
    }
  }
}
const links: Record<Destination['kind'], string> = {
  calendar: 'Open calendar',
  checkin: 'Open check-in',
  episode: 'View current pregnancy',
  devices: 'Check devices',
  sharing: 'Review sharing',
  log: 'Review check-in',
  conversation: 'Open conversation',
  visit: 'Review checklist',
  care: 'Continue session',
  report: 'Review report',
  brief: 'Review brief',
  export: 'Review export',
  removal: 'Verify receipt',
  pattern: 'Review dated entries',
};

function timed(scope: Reader) {
  const { db, store, profile, now } = scope;
  const result: Source[] = [];
  const owner = profile.id;
  const date = localTime(now, profile.timezone).date;
  const tracking = trackingFor(store, profile, date);
  const context = {
    ...tracking,
    safetyNotice: openNotice(db, owner),
    cycle: cycleFor(store, profile, date, tracking),
  };
  if (context.safetyNotice) return result;
  const prepared = db.prepare(`SELECT operation,source_revision,expires FROM preparations
    WHERE profile_id=? AND occurrence=? AND due=? AND status='prepared' AND expires>? ORDER BY reconciled DESC LIMIT 1`);
  const scheduled = db.prepare(`SELECT marker,revision FROM schedule_occurrences
    WHERE profile_id=? AND occurrence=? AND due_at=? AND (ending IS NULL OR ending='due') ORDER BY revision DESC LIMIT 1`);
  for (const r of liveReminders(store, profile, now, context)) {
    const due = Date.parse(r.due_at),
      key = fingerprint(owner, r.id);
    const proof = prepared.get(owner, key, due, now.getTime());
    if (!proof) continue;
    const destination = reminderDestination(scope, r, Number(proof.source_revision));
    if (!destination) continue;
    const slot = scheduled.get(owner, key, r.due_at);
    result.push({
      key: r.id,
      reminder: r.id,
      version: proof.operation,
      category: reminderCategory(r),
      due,
      expires: Number(proof.expires),
      title: r.title,
      destination,
      actionLabel: links[destination.kind],
      marker: String(slot?.marker ?? proof.operation),
      revision: Number(slot?.revision ?? proof.source_revision),
    });
  }
  const timer = careEnd(db, owner);
  if (
    timer &&
    timer.dueAt <= now.toISOString() &&
    sourceMatches(store, owner, timer.id, tracking, true)
  ) {
    const due = Date.parse(timer.dueAt);
    const slot = scheduled.get(owner, fingerprint(owner, timer.key), timer.dueAt);
    result.push({
      key: timer.key,
      device: timer.device,
      version: timer.revision,
      category: 'care',
      due,
      expires: timer.expires,
      title: 'Your care interval has ended',
      destination: { kind: 'care', id: timer.id, version: timer.revision },
      actionLabel: links.care,
      marker: slot ? String(slot.marker) : undefined,
      revision: Number(slot?.revision ?? timer.revision),
    });
  }
  return result;
}
function records({ db, profile, now }: Reader, environment: string) {
  const result: Source[] = [];
  const since = new Date(now.getTime() - week).toISOString();
  for (const row of db
    .prepare(
      `SELECT s.source_id AS id,s.revision,s.received_at,m.record_kind,
 (SELECT max(e.version) FROM report_extractions e WHERE e.profile_id=s.profile_id AND e.source_id=s.source_id) AS version
 FROM entry_sources s JOIN medical_records m ON m.profile_id=s.profile_id AND m.id=s.source_id
 WHERE s.profile_id=? AND s.kind='report' AND s.received_at>? AND s.removed_at IS NULL
 AND coalesce((SELECT b.superseded_at FROM box_sources b WHERE b.profile_id=s.profile_id AND b.source_id=s.source_id ORDER BY b.version DESC LIMIT 1),'')=''
 AND (m.record_kind!='visit_brief' OR EXISTS(SELECT 1 FROM brief_files f WHERE f.profile_id=s.profile_id AND f.source_id=s.source_id AND f.outdated=0 AND f.pdf IS NOT NULL))
 AND NOT EXISTS(SELECT 1 FROM report_reviews v WHERE v.profile_id=s.profile_id AND v.source_id=s.source_id AND v.revision=s.revision)`,
    )
    .all(profile.id, since)) {
    const id = String(row.id),
      kind = row.record_kind === 'visit_brief' ? 'brief' : 'report',
      due = Date.parse(String(row.received_at));
    result.push({
      key: kind + ':' + id,
      category: 'records',
      version: [row.revision, row.version],
      due,
      expires: due + week,
      title: kind === 'brief' ? 'Your visit brief is ready' : 'A report is ready for review',
      destination: { kind, id, version: Number(row.revision) },
      actionLabel: links[kind],
    });
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='exports'").get()) {
    for (const row of db
      .prepare(
        "SELECT id,created,expires,device FROM exports WHERE environment=? AND status='ready' AND expires>?",
      )
      .all(environment, now.getTime())) {
      const id = String(row.id);
      result.push({
        key: 'export:' + id,
        version: id,
        category: 'records',
        device: String(row.device),
        due: Number(row.created),
        expires: Number(row.expires),
        title: 'Your export is ready',
        destination: { kind: 'export', id },
        actionLabel: links.export,
      });
    }
  }
  return result;
}
function access({ db, profile, now }: Reader, { environment, activity }: Audience) {
  const items: Source[] = [];
  if (activity) {
    items.push({
      key: 'access:devices',
      category: 'access',
      version: activity.revision,
      due: activity.at,
      expires: activity.at + week,
      title: 'Your signed-in devices changed',
      destination: { kind: 'devices' },
      actionLabel: links.devices,
    });
  }
  const change = db
    .prepare(
      `SELECT e.id,e.effective_at FROM consent_events e WHERE e.profile_id=?
 AND (e.granted=1 OR EXISTS(SELECT 1 FROM consent_events p WHERE p.profile_id=e.profile_id AND p.purpose=e.purpose AND p.id<e.id))
 ORDER BY e.id DESC LIMIT 1`,
    )
    .get(profile.id);
  if (change) {
    const due = Date.parse(String(change.effective_at));
    items.push({
      key: 'access:consents',
      category: 'access',
      version: change.id,
      due,
      expires: due + week,
      title: 'Your sharing choices changed',
      destination: { kind: 'sharing' },
      actionLabel: links.sharing,
    });
  }
  if (
    db
      .prepare(
        "SELECT 1 FROM pragma_table_list WHERE type='table' AND name='removals' AND schema IN ('main','rights')",
      )
      .get()
  ) {
    for (const row of db
      .prepare(
        `SELECT id,created,active,active_at,memory FROM removals WHERE environment=? AND kind!='closure'
   AND coalesce(active_at,created)>?`,
      )
      .all(environment, now.getTime() - week)) {
      const id = String(row.id),
        due = Number(row.active_at ?? row.created);
      items.push({
        key: 'removal:' + id,
        version: [row.active, row.memory],
        category: 'access',
        due,
        expires: due + week,
        title: 'Your removal status is available',
        destination: { kind: 'removal', id },
        actionLabel: links.removal,
      });
    }
  }
  return items;
}
function pinned(scope: Reader, environment: string) {
  const result: Source[] = [];
  const choices = new Map(
    scope.db
      .prepare(
        `SELECT pattern_id,changed_at,review_id FROM pattern_choices
 WHERE profile_id=? AND decision='pin' AND review_id IS NOT NULL`,
      )
      .all(scope.profile.id)
      .map((row) => [String(row.pattern_id), row]),
  );
  if (!choices.size) return result;
  for (const item of patterns(scope, new URLSearchParams(), environment).items) {
    const current = choices.get(item.id);
    if (!item.pinned || item.strength !== 'repeated' || !current) continue;
    const due = Date.parse(String(current.changed_at));
    result.push({
      key: 'pattern:' + item.id,
      version: [current.review_id, item.revision],
      category: 'patterns',
      due,
      expires: due + week,
      title: 'A pinned pattern is ready to review',
      destination: { kind: 'pattern', id: item.id },
      actionLabel: links.pattern,
    });
  }
  return result;
}
export function currentAlerts(scope: Reader, audience: Audience) {
  const { profile, now, db } = scope;
  const owner = profile.id,
    at = now.getTime();
  const available: Current[] = [];
  const sources = timed(scope);
  if (preference(db, owner, 'access').enabled) sources.push(...access(scope, audience));
  if (!openNotice(db, owner)) {
    if (preference(db, owner, 'records').enabled)
      sources.push(...records(scope, audience.environment));
    if (preference(db, owner, 'patterns').enabled)
      sources.push(...pinned(scope, audience.environment));
  }
  const read = db.prepare('SELECT * FROM inbox_items WHERE profile_id=? AND logical=?');
  const save =
    db.prepare(`INSERT INTO inbox_items(profile_id,id,logical,revision,marker,signature,audience,due,expires) VALUES(?,?,?,?,?,?,?,?,?)
 ON CONFLICT(profile_id,logical) DO UPDATE SET revision=excluded.revision,marker=excluded.marker,signature=excluded.signature,
 audience=excluded.audience,due=excluded.due,expires=excluded.expires,opened=NULL,retired=NULL`);
  const active = new Map<Category, ReturnType<typeof preference>>();
  db.prepare('DELETE FROM inbox_items WHERE profile_id=? AND expires<=?').run(owner, at - week);
  for (const source of sources) {
    if (source.device && source.device !== audience.device) continue;
    const option = active.get(source.category) ?? preference(db, owner, source.category);
    active.set(source.category, option);
    const due = source.category === 'patterns' ? Math.max(option.changed, source.due) : source.due;
    if (!option.enabled || due < option.changed || due > at || source.expires <= at) continue;
    const logical = fingerprint(owner, source.key);
    const signature = fingerprint(
      logical,
      source.version,
      source.marker,
      source.due,
      source.device,
    );
    const old = read.get(owner, logical);
    if (source.category === 'access' && old && Number(old.due) > source.due) continue;
    const same = old?.signature === signature;
    if (same && old.retired !== null) continue;
    const id = old ? String(old.id) : randomUUID();
    const revision = same
      ? Number(old.revision)
      : Math.max(Number(old?.revision ?? 0) + 1, source.revision ?? 1);
    const marker = same ? String(old.marker) : (source.marker ?? randomUUID());
    if (!same)
      save.run(
        owner,
        id,
        logical,
        revision,
        marker,
        signature,
        source.device ?? null,
        due,
        source.expires,
      );
    const actions: InboxChoice[] = source.reminder
      ? ['open', 'acknowledge', 'snooze']
      : ['open', 'dismiss'];
    const item: InboxItem = {
      id,
      marker,
      revision,
      category: source.category,
      title: source.title,
      actionLabel: source.actionLabel,
      dueAt: new Date(due).toISOString(),
      expiresAt: new Date(source.expires).toISOString(),
      actions,
      openedAt: same && old.opened !== null ? new Date(Number(old.opened)).toISOString() : null,
    };
    available.push({
      item,
      occurrence: logical,
      reminder: source.reminder,
      destination: source.destination,
    });
  }
  return available.sort(
    (a, b) => b.item.dueAt.localeCompare(a.item.dueAt) || a.item.id.localeCompare(b.item.id),
  );
}
