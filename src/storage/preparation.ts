import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { Reminder } from './repositories.js';

export function createPreparation(db: DatabaseSync) {
  db.exec(`
 CREATE TABLE wake_policy(
   id INTEGER PRIMARY KEY CHECK(id=1),assignment TEXT NOT NULL,interval_minutes INTEGER NOT NULL,
   reserve_cents INTEGER NOT NULL CHECK(reserve_cents>0)
 ) STRICT;
 CREATE TABLE wake_runs(
   id TEXT PRIMARY KEY,scheduled INTEGER NOT NULL,observed INTEGER NOT NULL,finished INTEGER,
   budget_ms INTEGER NOT NULL CHECK(budget_ms BETWEEN 1 AND 45000),
   state TEXT NOT NULL CHECK(state IN('started','prepared','idle','interrupted','failed')),
   prepared INTEGER NOT NULL DEFAULT 0, expired INTEGER NOT NULL DEFAULT 0
 ) STRICT;
 CREATE INDEX wake_recent ON wake_runs(observed);
 CREATE TABLE preparations(
   operation TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
   occurrence TEXT NOT NULL, source_revision INTEGER NOT NULL, consent_version TEXT NOT NULL,
   destination TEXT NOT NULL, due INTEGER NOT NULL, expires INTEGER NOT NULL,
   status TEXT NOT NULL CHECK(status IN('leased','prepared','expired','superseded','exhausted')),
   lease TEXT, lease_until INTEGER NOT NULL, attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 3),
   attempt_budget INTEGER NOT NULL CHECK(attempt_budget=3), provider_budget_cents INTEGER NOT NULL CHECK(provider_budget_cents=0),
   claimed INTEGER NOT NULL, reconciled INTEGER, run TEXT
 ) STRICT;
 CREATE INDEX pending_preparations ON preparations(profile_id,status,lease_until);
 CREATE INDEX prepared_occurrence ON preparations(profile_id,occurrence);
 `);
}

export const fingerprint = (...input: unknown[]) =>
  createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const leaseMs = 30000;
export const batchLimit = 32;
export type Candidate = {
  reminder: Reminder;
  occurrence: string;
  sourceRevision: number;
  permission: string;
  due: number;
  expires: number;
  operation: string;
};
const destination = 'private-reminders';
export function occurrence(
  reminder: Reminder,
  sourceRevision: number,
  permission: string,
  expires: number,
): Candidate {
  const due = Date.parse(reminder.due_at);
  const occurrence = fingerprint(reminder.profile_id, reminder.id);
  return {
    reminder,
    sourceRevision,
    permission,
    due,
    expires,
    occurrence,
    operation: fingerprint(occurrence, due, sourceRevision, permission, destination),
  };
}

export function claimPreparation(
  db: DatabaseSync,
  items: Candidate[],
  now: number,
  profileId: string,
  run?: string,
) {
  const leases = new Map<string, string>();
  let expired = 0;
  const current = new Set(items.map((c) => c.operation));
  const prior = db
    .prepare("SELECT operation FROM preparations WHERE profile_id=? AND status='leased'")
    .all(profileId);
  for (const row of prior)
    if (!current.has(String(row.operation)))
      db.prepare(
        "UPDATE preparations SET status='superseded',lease=NULL,lease_until=0,reconciled=? WHERE operation=? AND status='leased'",
      ).run(now, String(row.operation));
  const insert =
    db.prepare(`INSERT INTO preparations(operation,profile_id,occurrence,source_revision,consent_version,destination,due,expires,status,lease,lease_until,attempts,attempt_budget,provider_budget_cents,claimed,reconciled,run)
   VALUES(?,?,?,?,?,?,?,?,'leased',?,?,1,3,0,?,NULL,?)
   ON CONFLICT(operation) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until,attempts=preparations.attempts+1,
    claimed=excluded.claimed,run=excluded.run,reconciled=NULL,status='leased' WHERE preparations.status IN ('leased','superseded') AND preparations.lease_until<=excluded.claimed AND preparations.attempts<preparations.attempt_budget`);
  for (const c of items) {
    const fields = [
      c.operation,
      profileId,
      c.occurrence,
      c.sourceRevision,
      c.permission,
      destination,
      c.due,
      c.expires,
    ] as const;
    if (c.expires <= now) {
      const recorded = db
        .prepare(
          `INSERT INTO preparations(operation,profile_id,occurrence,source_revision,consent_version,destination,due,expires,status,lease,lease_until,attempts,attempt_budget,provider_budget_cents,claimed,reconciled,run)
   VALUES(?,?,?,?,?,?,?,?,'expired',NULL,0,0,3,0,?,?,?)
   ON CONFLICT(operation) DO UPDATE SET status='expired',lease=NULL,lease_until=0,reconciled=excluded.reconciled,run=excluded.run
   WHERE preparations.status IN ('leased','exhausted','superseded')`,
        )
        .run(...fields, now, now, run ?? null);
      expired += Number(recorded.changes);
      db.prepare(
        "DELETE FROM reminders WHERE profile_id=? AND id=? AND status IN ('scheduled','snoozed')",
      ).run(profileId, c.reminder.id);
      continue;
    }
    if (leases.size >= batchLimit) continue;
    const lease = randomUUID();
    if (insert.run(...fields, lease, now + leaseMs, now, run ?? null).changes)
      leases.set(c.operation, lease);
  }
  db.prepare(
    "UPDATE preparations SET status='exhausted',lease=NULL,lease_until=0,reconciled=? WHERE profile_id=? AND status='leased' AND lease_until<=? AND attempts>=attempt_budget",
  ).run(now, profileId, now);
  return { leases, expired };
}

export function reconcilePreparation(
  db: DatabaseSync,
  leases: Map<string, string>,
  items: Candidate[],
  now: number,
) {
  const current = new Map(items.map((item) => [item.operation, item]));
  const due: Reminder[] = [];
  const mark = db.prepare(`UPDATE preparations SET status=?,lease=NULL,lease_until=0,reconciled=?
  WHERE operation=? AND lease=? AND status='leased' AND lease_until>?`);
  for (const [id, lease] of leases) {
    const item = current.get(id);
    const status = !item ? 'superseded' : item.expires <= now ? 'expired' : 'prepared';
    if (mark.run(status, now, id, lease, now).changes && item && status === 'prepared')
      due.push(item.reminder);
  }
  return due;
}
