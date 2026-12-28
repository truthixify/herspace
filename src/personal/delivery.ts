import { currentAlerts } from '../server/alerts.js';
import { transaction } from '../storage/db.js';
import {
  type DeliveryItem,
  type DeliveryPage,
  deliveryPage,
  deliveryQuery,
} from '../domain/delivery.js';
import { addDays, localTime } from '../domain/dates.js';
import { lastSchedule } from '../domain/schedule.js';
import { outsideQuiet, wallTime } from '../domain/wall-time.js';
import { openNotice } from '../storage/notices.js';
import { registration } from '../storage/occurrences.js';
import { batchLimit } from '../storage/preparation.js';
import type { Store } from '../storage/repositories.js';

export function personalDelivery(
  store: Store,
  now: Date,
  raw: unknown,
  preparedCount: number,
  environment = 'owner',
): DeliveryPage {
  const query = deliveryQuery.parse(raw);
  const profile = store.profiles.get('owner');
  const empty = { items: [], next: null };
  if (!profile) return empty;
  const db = store.profiles.connection();
  const safetyNotice = openNotice(db, profile.id);
  if (safetyNotice) return empty;
  const { date } = localTime(now, profile.timezone);
  const wake = Date.parse(outsideQuiet(profile, now.toISOString()));
  if (wake > now.getTime()) return { items: [], next: wake };
  const next = lastSchedule(db, profile.id)?.items.find(
    (i) => !i.device || i.device === query.device,
  )?.dueAt;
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
  const { quiet_hours_start: start, quiet_hours_end: end, timezone } = profile;
  let quiet = Infinity;
  if (start !== end) {
    quiet = Date.parse(wallTime(date, start, timezone));
    if (quiet <= now.getTime()) quiet = Date.parse(wallTime(addDays(date, 1), start, timezone));
  }
  const items: DeliveryItem[] = [];
  const alerts = transaction(db, () =>
    currentAlerts(
      { store, db, profile, now },
      { device: query.device, environment, activity: query.activity },
    ),
  );
  for (const { item, occurrence } of alerts) {
    const { marker, revision, dueAt, expiresAt } = item;
    const due = Date.parse(dueAt);
    if (
      due < query.since ||
      (query.confirm && query.confirm !== marker) ||
      (query.after && marker <= query.after)
    )
      continue;
    const local = !!registration(db, profile.id, query.device, occurrence, dueAt, marker);
    items.push({ marker, revision, due, expires: Math.min(quiet, Date.parse(expiresAt)), local });
  }
  items.sort((a, b) => (a.marker < b.marker ? -1 : a.marker > b.marker ? 1 : 0));
  return deliveryPage.parse({
    items: items.slice(0, 32),
    after: items.length > 32 ? items[31]!.marker : undefined,
    next: Number.isFinite(recheck) ? recheck : null,
  });
}
