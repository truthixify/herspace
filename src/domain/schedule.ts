import { careEnd, preference } from '../storage/inbox.js';
import { openNotice } from '../storage/notices.js';
import { outsideQuiet } from './wall-time.js';
import { randomUUID } from 'node:crypto';
import {
  actionableUntil,
  dueRegistrations,
  reconcileOccurrences,
  registerPending,
} from '../storage/occurrences.js';
import { fingerprint } from '../storage/preparation.js';
import { sourceMatches, trackingFor } from '../storage/episodes.js';
import { localTime } from './dates.js';
import { visitPrefix, liveVisit } from '../storage/appointments.js';
import { deviceCapacity, pendingReminders } from './reminder-plan.js';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import { schemas, type Store, type Profile, type Reminder } from '../storage/repositories.js';
import { candidates, dueCandidates, isQuiet } from './scheduler.js';
import type { EventBus } from './events.js';
import type { FutureReminder, ReminderSchedule } from './reminder-plan.js';

const item = z.object({
  id: z.string(),
  revision: z.int().positive(),
  kind: z.union([schemas.reminders.shape.kind, z.literal('care_timer')]),
  device: z.string().optional(),
  dueAt: z.iso.datetime(),
  status: z.enum(['scheduled', 'snoozed']),
  display: z.string(),
  marker: z.uuid().optional(),
  sourceRevision: z.int().positive().optional(),
});
const schema = z.object({
  revision: z.int().positive(),
  generatedAt: z.iso.datetime(),
  through: z.iso.datetime(),
  timeZone: z.string(),
  items: z.array(item),
  cancelledIds: z.array(z.string()),
});

export function lastSchedule(db: DatabaseSync, profileId: string): ReminderSchedule | null {
  const row = db
    .prepare('SELECT snapshot_json FROM schedule_snapshots WHERE profile_id=?')
    .get(profileId);
  return row ? schema.parse(JSON.parse(String(row.snapshot_json))) : null;
}
export const horizon = (now: Date) => new Date(now.getTime() + 7 * 86400000).toISOString();

export function scheduleFor(
  store: Store,
  profile: Profile,
  now: Date,
  events: EventBus,
  force = false,
  check?: () => void,
): ReminderSchedule {
  const db = store.reminders.connection();
  const result = transaction(db, () => {
    check?.();
    const previous = lastSchedule(db, profile.id);
    const byId = new Map(previous?.items.map((i) => [i.id, i]));
    const current = Number(
      db.prepare('SELECT revision FROM schedule_versions WHERE profile_id=?').get(profile.id)
        ?.revision ?? 0,
    );
    const generatedAt = now.toISOString();
    const through = horizon(now);
    const nextRevision = Math.max((previous?.revision ?? 0) + 1, current);
    const items: FutureReminder[] = [];
    let changed =
      force || !previous || previous.revision !== current || previous.timeZone !== profile.timezone;
    const source = db.prepare(
      'SELECT revision FROM entry_sources WHERE profile_id=? AND source_id=? AND removed_at IS NULL',
    );
    const painPrefix = profile.id + ':relief_checkin:';
    for (const entry of candidates(now, store, profile, through)) {
      if (
        entry.due_at <= generatedAt ||
        (entry.status !== 'scheduled' && entry.status !== 'snoozed')
      )
        continue;
      const before = byId.get(entry.id);
      const sourceRevision =
        entry.kind === 'relief_checkin'
          ? Number(source.get(profile.id, entry.id.slice(painPrefix.length))?.revision ?? 1)
          : entry.id.startsWith(profile.id + visitPrefix)
            ? Number(liveVisit(db, profile.id, entry.id, entry.due_at)?.revision ?? 1)
            : 1;
      const same =
        before?.marker &&
        before.status === entry.status &&
        before.dueAt === entry.due_at &&
        before.kind === entry.kind &&
        before.sourceRevision === sourceRevision;
      if (!same) changed = true;
      items.push({
        id: entry.id,
        kind: entry.kind,
        status: entry.status,
        dueAt: entry.due_at,
        display: 'You have a reminder.',
        revision: same ? before.revision : nextRevision,
        marker: same ? before.marker! : randomUUID(),
        sourceRevision,
      });
      byId.delete(entry.id);
    }
    const timer = careEnd(db, profile.id);
    const tracking = timer && trackingFor(store, profile, localTime(now, profile.timezone).date);
    if (
      timer &&
      tracking?.remindersEnabled &&
      sourceMatches(store, profile.id, timer.id, tracking, true) &&
      timer.dueAt > generatedAt &&
      timer.dueAt <= through &&
      outsideQuiet(profile, timer.dueAt) === timer.dueAt &&
      !openNotice(db, profile.id) &&
      preference(db, profile.id, 'care').enabled
    ) {
      const before = byId.get(timer.key);
      const same =
        before?.marker &&
        before.kind === 'care_timer' &&
        before.device === timer.device &&
        before.dueAt === timer.dueAt &&
        before.sourceRevision === timer.revision;
      if (!same) changed = true;
      items.push({
        id: timer.key,
        kind: 'care_timer',
        device: timer.device,
        dueAt: timer.dueAt,
        status: 'scheduled',
        display: 'You have a reminder.',
        revision: same ? before.revision : nextRevision,
        marker: same ? before.marker! : randomUUID(),
        sourceRevision: timer.revision,
      });
      byId.delete(timer.key);
      items.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id));
    }
    if (byId.size) changed = true;
    const cancelled = new Set([...(previous?.cancelledIds ?? []), ...byId.keys()]);
    for (const i of items) cancelled.delete(i.id);
    const revision = changed ? nextRevision : current;
    const snapshot = {
      revision,
      generatedAt,
      through,
      timeZone: profile.timezone,
      items,
      cancelledIds: [...cancelled].slice(-256),
    };
    if (changed) {
      reconcileOccurrences(db, profile.id, snapshot);
      db.prepare(
        'INSERT INTO schedule_versions(profile_id,revision) VALUES(?,?) ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision',
      ).run(profile.id, revision);
      db.prepare(
        'INSERT INTO schedule_snapshots VALUES(?,?) ON CONFLICT(profile_id) DO UPDATE SET snapshot_json=excluded.snapshot_json',
      ).run(profile.id, JSON.stringify(snapshot));
    }
    check?.();
    return { snapshot, changed };
  });
  if (result.changed)
    events.emit({
      type: 'schedule_changed',
      profileId: profile.id,
      revision: result.snapshot.revision,
    });
  return result.snapshot;
}

export function devicePlan(plan: ReminderSchedule, device?: string): ReminderSchedule {
  return {
    ...plan,
    items: plan.items
      .filter((i) => !i.device || i.device === device)
      .map(({ device: _, ...item }) => item),
    cancelledIds: plan.cancelledIds.filter((id) => !id.includes(':timer:')),
  };
}

export function finishingDeliveries(
  store: Store,
  profile: Profile,
  device: string,
  now: Date,
  active: Reminder[],
): NonNullable<ReminderSchedule['inFlight']> {
  const db = store.profiles.connection();
  const { date, time } = localTime(now, profile.timezone);
  if (isQuiet(profile, time)) return [];
  const rows = dueRegistrations(db, profile.id, device, now);
  if (!rows.length) return [];
  const tracking = trackingFor(store, profile, date);
  if (!tracking.remindersEnabled || openNotice(db, profile.id)) return [];
  const current = new Map<string, { kind: FutureReminder['kind']; expiresAt: string }>();
  const remember = (
    r: { id: string; kind: FutureReminder['kind']; due_at: string },
    expires: number,
  ) => {
    if (expires > now.getTime())
      current.set(fingerprint(profile.id, r.id) + '|' + r.due_at, {
        kind: r.kind,
        expiresAt: new Date(expires).toISOString(),
      });
  };
  // The phone can reach the due instant before the service's next dispatch.
  for (const entry of dueCandidates(now, store, profile, tracking))
    remember(entry.reminder, entry.expires);
  for (const r of active) remember(r, actionableUntil(db, profile.id, r.id, r.due_at));
  const timer = careEnd(db, profile.id);
  if (timer && timer.device === device && timer.dueAt <= now.toISOString()) {
    const care = preference(db, profile.id, 'care');
    if (
      care.enabled &&
      care.changed <= Date.parse(timer.dueAt) &&
      sourceMatches(store, profile.id, timer.id, tracking, true)
    )
      remember({ id: timer.key, kind: 'care_timer', due_at: timer.dueAt }, timer.expires);
  }
  return rows.flatMap((row) => {
    const matched = current.get(String(row.occurrence) + '|' + String(row.due_at));
    return matched ? [{ marker: String(row.marker), ...matched }] : [];
  });
}
export function recordDevicePlan(
  db: DatabaseSync,
  profileId: string,
  device: string,
  now: Date,
  revision: number,
  permission: 'granted' | 'denied' | 'unavailable',
  registered?: string[],
) {
  return transaction(db, () => {
    const latest = lastSchedule(db, profileId);
    if (!latest || latest.revision !== revision) return false;
    const expected = new Set(
      pendingReminders(devicePlan(latest, device), now.getTime())
        .slice(0, deviceCapacity)
        .map((i) => i.marker),
    );
    if (
      registered &&
      (new Set(registered).size !== registered.length ||
        registered.some((m) => permission !== 'granted' || !expected.has(m)))
    )
      return false;
    const accepted =
      db
        .prepare(
          `INSERT INTO device_schedules VALUES(?,?,?,?,?) ON CONFLICT(profile_id,device_id)
      DO UPDATE SET revision=excluded.revision,permission=excluded.permission,updated_at=excluded.updated_at
      WHERE device_schedules.permission!='revoked' AND device_schedules.revision<=excluded.revision`,
        )
        .run(profileId, device, revision, permission, now.toISOString()).changes === 1;
    if (accepted) registerPending(db, profileId, device, now.toISOString(), registered ?? []);
    return accepted;
  });
}
