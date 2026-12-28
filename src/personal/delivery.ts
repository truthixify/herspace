import { liveReminders } from '../agent/context.js';
import {
  type DeliveryItem,
  type DeliveryPage,
  deliveryPage,
  deliveryQuery,
} from '../domain/delivery.js';
import { addDays, localTime } from '../domain/dates.js';
import { lastSchedule } from '../domain/schedule.js';
import { outsideQuiet, wallTime } from '../domain/wall-time.js';
import { cycleFor, trackingFor } from '../storage/episodes.js';
import { openNotice } from '../storage/notices.js';
import { registration } from '../storage/occurrences.js';
import { batchLimit, fingerprint } from '../storage/preparation.js';
import type { Store } from '../storage/repositories.js';

export function personalDelivery(
  store: Store,
  now: Date,
  raw: unknown,
  preparedCount: number,
): DeliveryPage {
  const query = deliveryQuery.parse(raw);
  const profile = store.profiles.get('owner');
  const empty = { items: [], next: null };
  if (!profile) return empty;
  const db = store.profiles.connection();
  const safetyNotice = openNotice(db, profile.id);
  if (safetyNotice) return empty;
  const { date } = localTime(now, profile.timezone);
  const tracking = trackingFor(store, profile, date);
  if (!tracking.remindersEnabled) return empty;
  const wake = Date.parse(outsideQuiet(profile, now.toISOString()));
  if (wake > now.getTime()) return { items: [], next: wake };
  const next = lastSchedule(db, profile.id)?.items[0]?.dueAt;
  const leased = db
    .prepare(
      "SELECT min(lease_until) AS due FROM preparations WHERE profile_id=? AND status='leased'",
    )
    .get(profile.id);
  const recheck = Math.min(
    next ? Date.parse(next) : Infinity,
    preparedCount >= batchLimit ? now.getTime() + 2000 : Infinity,
    leased?.due ? Math.max(now.getTime() + 1000, Number(leased.due)) : Infinity,
  );
  const context = { ...tracking, safetyNotice, cycle: cycleFor(store, profile, date, tracking) };
  const prepared = db.prepare(`SELECT operation,source_revision,expires FROM preparations
    WHERE profile_id=? AND occurrence=? AND due=? AND status='prepared' AND expires>? ORDER BY reconciled DESC LIMIT 1`);
  const scheduled = db.prepare(`SELECT marker,revision FROM schedule_occurrences
    WHERE profile_id=? AND occurrence=? AND due_at=? AND (ending IS NULL OR ending='due') ORDER BY revision DESC LIMIT 1`);
  const { quiet_hours_start: start, quiet_hours_end: end, timezone } = profile;
  let quiet = Infinity;
  if (start !== end) {
    quiet = Date.parse(wallTime(date, start, timezone));
    if (quiet <= now.getTime()) quiet = Date.parse(wallTime(addDays(date, 1), start, timezone));
  }
  const items: DeliveryItem[] = [];
  for (const r of liveReminders(store, profile, now, context)) {
    const due = Date.parse(r.due_at);
    if (due < query.since || due > now.getTime()) continue;
    const key = fingerprint(profile.id, r.id);
    const proof = prepared.get(profile.id, key, due, now.getTime());
    if (!proof) continue;
    const slot = scheduled.get(profile.id, key, r.due_at);
    const marker = String(slot?.marker ?? proof.operation);
    if ((query.confirm && query.confirm !== marker) || (query.after && marker <= query.after))
      continue;
    const local = !!slot && !!registration(db, profile.id, query.device, key, r.due_at, marker);
    items.push({
      marker,
      revision: Number(slot?.revision ?? proof.source_revision),
      due,
      expires: Math.min(quiet, Number(proof.expires)),
      local,
    });
  }
  items.sort((a, b) => (a.marker < b.marker ? -1 : a.marker > b.marker ? 1 : 0));
  return deliveryPage.parse({
    items: items.slice(0, 32),
    after: items.length > 32 ? items[31]!.marker : undefined,
    next: Number.isFinite(recheck) ? recheck : null,
  });
}
