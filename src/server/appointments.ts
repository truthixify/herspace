import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { JobContext } from '../agent/jobs.js';
import { localTime } from '../domain/dates.js';
import type { EventBus } from '../domain/events.js';
import { evaluateClinicalSafety, type Safety } from '../domain/safety.js';
import { deviceScreen } from '../domain/check-in.js';
import { wallTime, outsideQuiet } from '../domain/wall-time.js';
import {
  appointments,
  plan,
  retireVisit,
  type Appointment,
  type Plan,
} from '../storage/appointments.js';
import { bumpSchedule, trackingFor } from '../storage/episodes.js';
import { findSource, retireRevision } from '../storage/history.js';
import { requireReading } from '../storage/notices.js';
import { catalog, selectedEntries } from '../vault/selection.js';
import { HTTPError } from './http.js';
import { checkRevision } from './pregnancies.js';
import { oncePerEvent, type Capture } from './receipts.js';

export function listAppointments({ db, profile, now }: JobContext) {
  const current = now.toISOString();
  const all = appointments(db, profile.id);
  const upcoming = (a: Appointment) => !a.cancelledAt && a.startsAt > current;
  return { upcoming: all.filter(upcoming), history: all.filter((a) => !upcoming(a)).reverse() };
}
const edit = z.union([
  z.strictObject({ cancel: z.literal(true) }),
  plan.partial().refine((fields) => Object.keys(fields).length > 0),
]);
function appointmentTime(visit: Plan) {
  const time = visit.time ?? '23:59';
  const startsAt = wallTime(visit.date, time, visit.zone);
  const observed = localTime(new Date(startsAt), visit.zone);
  if (observed.date !== visit.date || observed.time !== time)
    throw new HTTPError(422, 'This visit time is skipped by a clock change. Choose another time.');
  return startsAt;
}

export function saveAppointment(
  scope: JobContext & { events: EventBus },
  id: string | undefined,
  expected: string | undefined,
  data: unknown,
  capture?: Capture,
) {
  const { db, profile, store, now } = scope,
    owner = profile.id,
    at = now.toISOString();
  if (!capture) throw new HTTPError(422, 'Include your event receipt to save this appointment.');
  const { currentOrRecentPregnancy, minimumLevel, ...details } = deviceScreen
    .catchall(z.unknown())
    .parse(data);
  const result = id ? edit.safeParse(details) : plan.safeParse(details);
  if (
    !result.success ||
    ('cancel' in result.data && (minimumLevel != null || currentOrRecentPregnancy != null))
  )
    throw new HTTPError(422, 'Check the visit details, time zone, date range and chosen items.');
  const change = result.data;
  let urgent: Safety | undefined;
  const get = (key: string) => appointments(db, owner, key)[0];
  const { value, receipt } = oncePerEvent(
    scope,
    'appointment',
    { id, change, expected, currentOrRecentPregnancy, minimumLevel },
    capture,
    () => {
      const previous = id ? get(id) : null;
      if (id && !previous) throw new HTTPError(404, 'Appointment unavailable.');
      if (previous) {
        checkRevision(previous.revision, expected);
        if (previous.cancelledAt)
          throw new HTTPError(409, 'This appointment was cancelled. Plan a new visit.');
      }
      const cancelled = 'cancel' in change;
      const fields = plan.parse({
        ...(previous && plan.strip().parse(previous)),
        ...(cancelled ? { reminder: null } : change),
      });
      const key = id ?? randomUUID();
      const startsAt = appointmentTime(fields);
      const moved =
        previous &&
        (previous.date !== fields.date ||
          previous.time !== fields.time ||
          previous.zone !== fields.zone);
      const reminder = fields.reminder
        ? wallTime(fields.reminder.date, fields.reminder.time, fields.zone)
        : null;
      const replaced = cancelled || moved || previous?.remindAt !== reminder;
      if (reminder && replaced) {
        if (reminder <= at) throw new HTTPError(422, 'Choose a future reminder or turn it off.');
        if (outsideQuiet(profile, reminder) >= startsAt)
          throw new HTTPError(
            422,
            'Choose a reminder that arrives before the visit, allowing for your quiet hours.',
          );
      }
      if (
        !cancelled &&
        fields.selected.length &&
        (!previous || 'selected' in change || 'range' in change)
      ) {
        selectedEntries(catalog(scope, fields.range).items, fields.selected);
      }
      if (previous) {
        const source = findSource(db, owner, key);
        if (!source || source.kind !== 'appointment')
          throw new HTTPError(404, 'Visit no longer available.');
        if (replaced) retireVisit(db, owner, key);
        retireRevision(db, source, now, previous, fields.date);
        db.prepare(
          'UPDATE entry_sources SET occurred_at=?,time_zone=? WHERE profile_id=? AND source_id=?',
        ).run(startsAt, fields.zone, owner, key);
        db.prepare(
          `UPDATE appointments SET plan_json=?,starts_at=?,remind_at=?,occurrence=CASE WHEN ? THEN ? ELSE occurrence END,updated_at=?,cancelled_at=?
        WHERE profile_id=? AND id=?`,
        ).run(
          JSON.stringify(fields),
          startsAt,
          reminder,
          replaced ? 1 : 0,
          randomUUID(),
          at,
          cancelled ? at : null,
          owner,
          key,
        );
      } else {
        db.prepare(
          `INSERT INTO entry_sources(profile_id,source_id,kind,origin,occurred_at,time_zone,local_date,received_at)
        VALUES(?,?,'appointment',?,?,?,?,?)`,
        ).run(owner, key, capture.origin, startsAt, fields.zone, fields.date, at);
        db.prepare('INSERT INTO appointments VALUES(?,?,?,?,?,?,?,?,NULL)').run(
          owner,
          key,
          JSON.stringify(fields),
          startsAt,
          reminder,
          randomUUID(),
          at,
          at,
        );
        bumpSchedule(db, owner);
      }
      if (
        !cancelled &&
        (!previous || 'title' in change || 'questions' in change || 'checklist' in change)
      ) {
        const current = trackingFor(store, profile, localTime(now, profile.timezone).date);
        const text = [
          fields.title,
          ...fields.questions,
          ...fields.checklist.map((c) => c.text),
        ].join('. ');
        const safety = evaluateClinicalSafety({
          text,
          mode: profile.mode,
          currentOrRecentPregnancy: current.currentOrRecentPregnancy || currentOrRecentPregnancy,
          minimumLevel,
        });
        if (safety.level === 'urgent') {
          requireReading(db, owner, safety, now);
          urgent = safety;
        }
      }
      return { id: key, value: get(key)! };
    },
    get,
  );
  if (urgent) scope.events.emit({ type: 'safety_alert', profileId: owner, safety: urgent });
  if (!receipt.replayed) scope.events.emit({ type: 'history_changed', profileId: owner });
  return { appointment: value, receipt };
}
