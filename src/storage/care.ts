import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { reliefCatalog } from '../domain/relief-catalog.js';

export function createTimers(db: DatabaseSync) {
  db.exec(`CREATE TABLE care_timers (
    session_id TEXT PRIMARY KEY REFERENCES relief_sessions(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK(state IN ('running','paused','stopped','completed','cancelled')),
    elapsed_ms INTEGER NOT NULL CHECK(elapsed_ms>=0 AND elapsed_ms<=duration_ms),
    duration_ms INTEGER NOT NULL CHECK(duration_ms>0),
    changed_at TEXT NOT NULL, device_id TEXT, revision INTEGER NOT NULL CHECK(revision>0),
    start_action TEXT, action_id TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX care_single_timer ON care_timers(profile_id)
   WHERE state IN ('running','paused','stopped');`);
  // A previous client stored start times only. Leave other unfinished entries intact in History.
  const rows = db
    .prepare(
      `SELECT id,profile_id,activity_id,started_at FROM relief_sessions
    WHERE completed_at IS NULL ORDER BY started_at DESC,id`,
    )
    .all();
  const migrated = new Set<string>();
  for (const row of rows) {
    const owner = String(row.profile_id);
    if (migrated.has(owner)) continue;
    const activity = reliefCatalog.find((a) => a.id === row.activity_id);
    if (!activity) continue;
    db.prepare("INSERT INTO care_timers VALUES(?,?,'paused',0,?,?,NULL,1,NULL,?)").run(
      row.id!,
      owner,
      activity.durationMinutes * 60000,
      row.started_at!,
      randomUUID(),
    );
    migrated.add(owner);
  }
}

const timer = z.object({
  session_id: z.string(),
  state: z.enum(['running', 'paused', 'stopped', 'cancelled', 'completed']),
  device_id: z.string().nullable(),
  elapsed_ms: z.int().nonnegative(),
  duration_ms: z.int().positive(),
  revision: z.int().positive(),
  changed_at: z.iso.datetime(),
  action_id: z.string(),
  start_action: z.string().nullable(),
});
type Timer = z.infer<typeof timer>;
export function readTimer(db: DatabaseSync, owner: string, id?: string) {
  const row =
    id === undefined
      ? db
          .prepare(
            "SELECT * FROM care_timers WHERE profile_id=? AND state IN ('running','paused','stopped')",
          )
          .get(owner)
      : db.prepare('SELECT * FROM care_timers WHERE profile_id=? AND session_id=?').get(owner, id);
  return row ? timer.parse(row) : null;
}
export function progress(row: Timer, now: Date) {
  const advance =
    row.state === 'running' ? Math.max(0, now.getTime() - Date.parse(row.changed_at)) : 0;
  return Math.min(row.duration_ms, row.elapsed_ms + advance);
}
export function clockView(row: Timer, now: Date, device: string) {
  return {
    id: row.session_id,
    state: row.state,
    elapsedMs: progress(row, now),
    durationMs: row.duration_ms,
    revision: row.revision,
    here: row.device_id === device,
    changedAt: row.changed_at,
    measuredAt: now.toISOString(),
  };
}
export function suspendCare(db: DatabaseSync, owner: string, now: Date) {
  const row = readTimer(db, owner);
  if (!row || row.state !== 'running') return;
  db.prepare(
    "UPDATE care_timers SET state='paused',elapsed_ms=?,changed_at=?,revision=revision+1,action_id=? WHERE session_id=? AND profile_id=?",
  ).run(progress(row, now), now.toISOString(), randomUUID(), row.session_id, owner);
}
export function careRecord(db: DatabaseSync, owner: string, id: string) {
  const row = readTimer(db, owner, id);
  if (!row) return null;
  return {
    state: row.state,
    elapsedMs: row.elapsed_ms,
    durationMs: row.duration_ms,
    changedAt: row.changed_at,
  };
}
