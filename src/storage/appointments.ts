import type { DatabaseSync } from 'node:sqlite';
import { visitPrefix, appointment, plan } from '../domain/visits.js';
export { visitPrefix, appointment, plan, type Appointment, type Plan } from '../domain/visits.js';
export function appointments(db: DatabaseSync, owner: string, id?: string) {
  return db
    .prepare(
      `SELECT a.*,s.revision FROM appointments a JOIN entry_sources s
    ON a.profile_id=s.profile_id AND a.id=s.source_id WHERE a.profile_id=? AND s.removed_at IS NULL
    AND (? IS NULL OR a.id=?) ORDER BY a.starts_at,a.id`,
    )
    .all(owner, id ?? null, id ?? null)
    .map((r) =>
      appointment.parse({
        ...plan.parse(JSON.parse(String(r.plan_json))),
        id: r.id,
        profile_id: r.profile_id,
        revision: r.revision,
        startsAt: r.starts_at,
        remindAt: r.remind_at,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        cancelledAt: r.cancelled_at,
      }),
    );
}
export function retireVisit(db: DatabaseSync, owner: string, id: string) {
  db.prepare(
    "UPDATE reminders SET status='acknowledged' WHERE profile_id=? AND id=? || (SELECT occurrence FROM appointments WHERE profile_id=? AND id=?)",
  ).run(owner, owner + visitPrefix, owner, id);
}
export function liveVisit(db: DatabaseSync, owner: string, reminder: string, at: string) {
  if (!reminder.startsWith(owner + visitPrefix)) return;
  return db
    .prepare(
      `SELECT a.id,a.starts_at,s.revision FROM appointments a JOIN entry_sources s
    ON s.profile_id=a.profile_id AND s.source_id=a.id WHERE a.profile_id=?
    AND a.occurrence=? AND a.cancelled_at IS NULL AND a.remind_at IS NOT NULL
    AND s.removed_at IS NULL AND a.starts_at>?`,
    )
    .get(owner, reminder.slice((owner + visitPrefix).length), at);
}
