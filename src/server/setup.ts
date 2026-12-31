import { periodSafety } from '../domain/period.js';
import { requireReading } from '../storage/notices.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { localTime } from '../domain/dates.js';
import { bumpSchedule, insertEpisode } from '../storage/episodes.js';
import { schemas } from '../storage/repositories.js';
import type { Scope } from './actions.js';
import { HTTPError } from './http.js';
import { pregnancyDates } from './pregnancies.js';
import { oncePerEvent, type Capture } from './receipts.js';

const goal = z.enum(['cycle', 'pregnancy', 'wellbeing']).nullable();
const input = z.strictObject({
  displayName: z.string().trim().min(1).max(64).optional(),
  goal: goal.default(null),
  declineSharing: z.boolean().optional(),
  period: z
    .strictObject({ date: z.iso.date(), flow: schemas.cycle_periods.shape.flow_intensity })
    .optional(),
  dueDate: z.iso.date().optional(),
  lmpDate: z.iso.date().optional(),
});
export function setupFor(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT goal,completed_at FROM profile_setup WHERE profile_id=?').get(id);
  if (row) return { goal: goal.parse(row.goal), completedAt: String(row.completed_at) };
  const existing = db
    .prepare(
      `SELECT MIN(at) AS started FROM (
    SELECT received_at AS at FROM entry_sources WHERE profile_id=?
    UNION ALL SELECT started_at FROM pregnancies WHERE profile_id=?
    UNION ALL SELECT received_at FROM write_receipts WHERE profile_id=?
  )`,
    )
    .get(id, id, id);
  return existing?.started ? { goal: null, completedAt: String(existing.started) } : null;
}

export function setUpProfile(context: Scope, body: unknown, capture?: Capture) {
  if (!capture || capture.episodeId) throw new HTTPError(422, 'Check the time zone and try again.');
  const data = input.parse(body);
  const { db, profile, store, now, events } = context;
  const { id: owner } = profile;
  const time = now.toISOString();
  const today = localTime(now, capture.timeZone).date;
  if (data.period && (data.goal !== 'cycle' || data.period.date > today))
    throw new HTTPError(422, 'Check your period start date or leave it blank.');
  if ((data.dueDate || data.lmpDate) && data.goal !== 'pregnancy')
    throw new HTTPError(422, 'Select pregnancy tracking before adding these dates.');
  const result = oncePerEvent(
    context,
    'setup',
    data,
    capture,
    () => {
      if (setupFor(db, owner))
        throw new HTTPError(409, 'Your space is already set up. Open it to review preferences.');
      if (data.declineSharing) context.consent.declineInitialChoices(time);
      const pregnant = data.goal === 'pregnancy';
      const dates = pregnancyDates(
        { dueDate: data.dueDate ?? null, lmpDate: data.lmpDate ?? null },
        today,
      );
      const updated = store.profiles.update(owner, {
        timezone: capture.timeZone,
        display_name: data.displayName ?? profile.display_name,
        last_period_start: data.period?.date ?? null,
        mode: pregnant ? 'pregnancy' : 'cycle',
        // Skipping setup keeps the goal unanswered and both calendars off.
        tracking_preference: data.goal === null || data.goal === 'wellbeing' ? 'wellbeing' : null,
        ...dates,
        updated_at: time,
      });
      const id = pregnant ? insertEpisode(db, updated, time) : randomUUID();
      if (data.period)
        store.periods.create({
          id,
          profile_id: owner,
          start_date: data.period.date,
          end_date: null,
          flow_intensity: data.period.flow,
          notes: '',
          created_at: time,
        });
      if (data.period && !context.consent.demonstration)
        requireReading(db, owner, periodSafety(data.period.flow, '', false), now);
      db.prepare('INSERT INTO profile_setup VALUES(?,?,?)').run(owner, data.goal, time);
      bumpSchedule(db, owner);
      return { id, value: updated };
    },
    () => store.profiles.get(owner),
  );
  if (!result.receipt.replayed) {
    if (data.declineSharing) events.emit({ type: 'consents_changed', profileId: owner });
    events.emit({ type: 'tracking_changed', profileId: owner });
  }
  return result;
}
