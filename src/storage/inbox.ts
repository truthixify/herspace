import { readTimer } from './care.js';
import type { DatabaseSync } from 'node:sqlite';
import { categories, type Category } from '../domain/inbox.js';
import type { Reminder } from './repositories.js';
import { visitPrefix } from './appointments.js';

export function createInbox(db: DatabaseSync) {
  db.exec(`CREATE TABLE inbox_preferences(
  profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK(category IN (${categories.options.map((key) => "'" + key + "'").join(',')})),
  enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),revision INTEGER NOT NULL CHECK(revision>0),changed INTEGER NOT NULL,
  PRIMARY KEY(profile_id,category)
 ) STRICT;
 CREATE TABLE inbox_items(
  profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,id TEXT NOT NULL,logical TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),marker TEXT NOT NULL UNIQUE,signature TEXT NOT NULL,
  audience TEXT,due INTEGER NOT NULL,expires INTEGER NOT NULL,opened INTEGER,retired INTEGER,
  PRIMARY KEY(profile_id,id),UNIQUE(profile_id,logical)
 ) STRICT;
 CREATE INDEX inbox_expiry ON inbox_items(profile_id,expires);
 CREATE TABLE inbox_actions(
  profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,event_id TEXT NOT NULL,item_id TEXT NOT NULL,revision INTEGER NOT NULL,
  action TEXT NOT NULL CHECK(action IN('open','acknowledge','snooze','dismiss')),requested_at INTEGER NOT NULL,acted_at INTEGER NOT NULL,device TEXT NOT NULL,
  PRIMARY KEY(profile_id,event_id)
 ) STRICT;
 CREATE UNIQUE INDEX one_alert_change ON inbox_actions(profile_id,item_id,revision) WHERE action!='open';
 `);
}
export function preference(db: DatabaseSync, profile: string, category: Category) {
  const row = db
    .prepare(
      'SELECT enabled,revision,changed FROM inbox_preferences WHERE profile_id=? AND category=?',
    )
    .get(profile, category);
  return {
    enabled: row ? row.enabled === 1 : category !== 'patterns',
    revision: Number(row?.revision ?? 0),
    changed: Number(row?.changed ?? 0),
  };
}
export function optionsFor(db: DatabaseSync, profile: string) {
  return Object.fromEntries(
    categories.options.map((category) => {
      const { enabled, revision } = preference(db, profile, category);
      return [category, { enabled, revision }];
    }),
  ) as Record<Category, { enabled: boolean; revision: number }>;
}
export function reminderCategory(item: Pick<Reminder, 'id' | 'kind' | 'profile_id'>): Category {
  switch (item.kind) {
    case 'period_upcoming':
      return 'period';
    case 'hydration':
    case 'gentle_checkin':
      return 'routine';
    case 'appointment_prep':
      return item.id.startsWith(item.profile_id + visitPrefix) ? 'visit' : 'pregnancy';
    case 'prenatal_vitamin':
      return 'pregnancy';
    case 'relief_checkin':
      return 'followup';
  }
}
export function reminderFilter(db: DatabaseSync, owner: string) {
  const choices = new Map(
    db
      .prepare('SELECT category,enabled,changed FROM inbox_preferences WHERE profile_id=?')
      .all(owner)
      .map((item) => [String(item.category), item]),
  );
  return (r: Pick<Reminder, 'id' | 'kind' | 'profile_id' | 'due_at'>) => {
    const option = choices.get(reminderCategory(r));
    return !option || (option.enabled === 1 && Date.parse(r.due_at) >= Number(option.changed));
  };
}
export function careEnd(db: DatabaseSync, owner: string) {
  const timer = readTimer(db, owner);
  if (!timer || timer.state !== 'running' || !timer.device_id) return null;
  const due = Date.parse(timer.changed_at) + timer.duration_ms - timer.elapsed_ms;
  return {
    key: owner + ':timer:' + timer.session_id,
    dueAt: new Date(due).toISOString(),
    expires: due + 3600000,
    device: timer.device_id,
    id: timer.session_id,
    revision: timer.revision,
  };
}
