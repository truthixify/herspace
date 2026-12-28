import { invalidatePatterns } from './patterns.js';
import { suspendCare } from './care.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  guidanceKeys,
  guidance,
  safetyVersion,
  strongerGuidance,
  type Safety,
} from '../domain/safety-rules.js';
export function createNotices(db: DatabaseSync) {
  db.exec(`CREATE TABLE safety_notices(
   profile_id TEXT PRIMARY KEY REFERENCES profile(id) ON DELETE CASCADE,
   id TEXT NOT NULL UNIQUE, rules_version TEXT NOT NULL, action TEXT, read_at TEXT,
   CHECK((action IS NULL)=(read_at IS NOT NULL))
 ) STRICT`);
  // Older clients recorded reading only on the device. A migration cannot establish an acknowledgment.
  const insert = db.prepare(
    "INSERT INTO safety_notices(profile_id,id,rules_version,action) VALUES(?,?,?,'general')",
  );
  for (const prior of db
    .prepare("SELECT DISTINCT profile_id FROM conversations WHERE safety_level='urgent'")
    .all())
    insert.run(String(prior.profile_id), randomUUID(), safetyVersion);
}
const pending = z.object({ id: z.uuid(), rules_version: z.string(), action: z.enum(guidanceKeys) });
export function openNotice(db: DatabaseSync, profile: string) {
  const row = db
    .prepare(
      'SELECT id,rules_version,action FROM safety_notices WHERE profile_id=? AND read_at IS NULL',
    )
    .get(profile);
  if (!row) return null;
  const { id, rules_version, action } = pending.parse(row);
  return { id, action, rulesVersion: rules_version, message: guidance[action] };
}
export function requireReading(
  db: DatabaseSync,
  profile: string,
  safety: Safety,
  now = new Date(),
) {
  if (safety.level !== 'urgent') return;
  suspendCare(db, profile, now);
  db.prepare(
    "UPDATE reminders SET status='acknowledged' WHERE profile_id=? AND kind='relief_checkin' AND status<>'acknowledged'",
  ).run(profile);
  invalidatePatterns(db, profile);
  const previous = openNotice(db, profile);
  const action = strongerGuidance(previous?.action ?? 'general', safety.guidance ?? 'general');
  db.prepare(
    `INSERT INTO safety_notices(profile_id,id,rules_version,action) VALUES(?,?,?,?)
 ON CONFLICT(profile_id) DO UPDATE SET id=excluded.id,action=excluded.action,rules_version=excluded.rules_version,read_at=NULL`,
  ).run(profile, randomUUID(), safety.rulesVersion, action);
}
export function readNotice(db: DatabaseSync, profile: string, id: string, now: Date) {
  return (
    db
      .prepare(
        'UPDATE safety_notices SET read_at=COALESCE(read_at,?),action=NULL WHERE profile_id=? AND id=?',
      )
      .run(now.toISOString(), profile, id).changes === 1
  );
}
