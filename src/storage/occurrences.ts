import type { DatabaseSync } from 'node:sqlite';
import { fingerprint } from './preparation.js';
import type { ReminderSchedule } from '../domain/reminder-plan.js';

export function createOccurrences(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE schedule_occurrences(
      profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
      marker TEXT NOT NULL UNIQUE, occurrence TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),
      due_at TEXT NOT NULL,planned_at TEXT NOT NULL,ended_at TEXT,ending TEXT CHECK(ending IN ('cancelled','replaced','due')),
      CHECK((ending IS NULL)=(ended_at IS NULL)),
      PRIMARY KEY(profile_id,marker), UNIQUE(profile_id,occurrence,revision)
    ) STRICT;
    CREATE UNIQUE INDEX current_occurrence ON schedule_occurrences(profile_id,occurrence) WHERE ending IS NULL;
    CREATE TABLE device_occurrences(
      profile_id TEXT NOT NULL,device_id TEXT NOT NULL,marker TEXT NOT NULL,
      registered_at TEXT NOT NULL,checked_at TEXT NOT NULL,ended_at TEXT,
      PRIMARY KEY(profile_id,device_id,marker),
      FOREIGN KEY(profile_id,marker) REFERENCES schedule_occurrences(profile_id,marker) ON DELETE CASCADE,
      FOREIGN KEY(profile_id,device_id) REFERENCES device_schedules(profile_id,device_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX device_pending ON device_occurrences(profile_id,device_id) WHERE ended_at IS NULL;
  `);
}

export function reconcileOccurrences(
  db: DatabaseSync,
  profile: string,
  snapshot: ReminderSchedule,
) {
  const next = new Map(snapshot.items.map((i) => [fingerprint(profile, i.id), i]));
  const close = db.prepare(
    `UPDATE schedule_occurrences SET ended_at=?,ending=? WHERE profile_id=? AND marker=? AND ending IS NULL`,
  );
  for (const row of db
    .prepare(
      'SELECT occurrence,marker,due_at FROM schedule_occurrences WHERE profile_id=? AND ending IS NULL',
    )
    .all(profile)) {
    const key = String(row.occurrence);
    const current = next.get(key);
    if (current?.marker === row.marker) {
      next.delete(key);
      continue;
    }
    const ending = current
      ? 'replaced'
      : String(row.due_at) <= snapshot.generatedAt
        ? 'due'
        : 'cancelled';
    close.run(snapshot.generatedAt, ending, profile, String(row.marker));
  }
  const add = db.prepare(
    'INSERT INTO schedule_occurrences(profile_id,marker,occurrence,revision,due_at,planned_at) VALUES(?,?,?,?,?,?)',
  );
  for (const [key, item] of next) {
    if (!item.marker) throw new Error('Missing occurrence reference.');
    add.run(profile, item.marker, key, item.revision, item.dueAt, snapshot.generatedAt);
  }
  db.prepare('DELETE FROM schedule_occurrences WHERE profile_id=? AND ended_at<?').run(
    profile,
    new Date(Date.parse(snapshot.generatedAt) - 7 * 86400000).toISOString(),
  );
}

export function registerPending(
  db: DatabaseSync,
  profile: string,
  device: string,
  at: string,
  markers: string[],
) {
  db.prepare(
    `UPDATE device_occurrences SET ended_at=? WHERE profile_id=? AND device_id=? AND ended_at IS NULL
    AND marker NOT IN(SELECT value FROM json_each(?))`,
  ).run(at, profile, device, JSON.stringify(markers));
  const register = db.prepare(`INSERT INTO device_occurrences VALUES(?,?,?,?,?,NULL)
      ON CONFLICT(profile_id,device_id,marker) DO UPDATE SET checked_at=excluded.checked_at,
      registered_at=CASE WHEN ended_at IS NULL THEN registered_at ELSE excluded.registered_at END,ended_at=NULL`);
  for (const marker of markers) register.run(profile, device, marker, at, at);
}

export function actionableUntil(db: DatabaseSync, profile: string, id: string, dueAt: string) {
  const due = Date.parse(dueAt);
  const row = db
    .prepare(
      "SELECT expires FROM preparations WHERE profile_id=? AND occurrence=? AND due=? AND status='prepared' ORDER BY reconciled DESC LIMIT 1",
    )
    .get(profile, fingerprint(profile, id), due);
  return row ? Number(row.expires) : due + 86400000;
}

export function registration(
  db: DatabaseSync,
  profile: string,
  device: string,
  occurrence: string,
  dueAt: string,
  marker: string,
) {
  return db
    .prepare(
      `SELECT o.marker,o.revision,d.registered_at,d.checked_at FROM schedule_occurrences o
    JOIN device_occurrences d ON o.profile_id=d.profile_id AND o.marker=d.marker
    JOIN device_schedules s ON d.profile_id=s.profile_id AND d.device_id=s.device_id
    WHERE o.profile_id=? AND d.device_id=? AND o.occurrence=? AND o.due_at=? AND o.marker=? AND s.permission='granted'
      AND (o.ending IS NULL OR o.ending='due') AND d.registered_at<=o.due_at
      AND (d.ended_at IS NULL OR d.ended_at>=o.due_at) ORDER BY o.revision DESC LIMIT 1`,
    )
    .get(profile, device, occurrence, dueAt, marker);
}

export function dueRegistrations(db: DatabaseSync, profile: string, device: string, now: Date) {
  return db
    .prepare(
      `SELECT o.occurrence, o.marker, o.due_at FROM schedule_occurrences o
     JOIN device_occurrences d ON d.profile_id=o.profile_id AND d.marker=o.marker
     JOIN device_schedules s ON s.profile_id=d.profile_id AND s.device_id=d.device_id
     WHERE o.profile_id=? AND d.device_id=? AND s.permission='granted'
       AND o.ending='due' AND o.due_at>? AND o.due_at<=? AND d.registered_at<=o.due_at
       AND NOT EXISTS(SELECT 1 FROM inbox_items i WHERE i.profile_id=o.profile_id AND i.marker=o.marker AND i.retired IS NOT NULL)
       AND (d.ended_at IS NULL OR d.ended_at>=o.due_at)`,
    )
    .all(profile, device, new Date(now.getTime() - 86400000).toISOString(), now.toISOString());
}
