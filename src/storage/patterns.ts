import type { DatabaseSync } from 'node:sqlite';

export function createPatternChoices(db: DatabaseSync) {
  db.exec(`CREATE TABLE pattern_choices(
   profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
   pattern_id TEXT NOT NULL,decision TEXT NOT NULL CHECK(decision IN ('pin','dismiss','restore')),
   event_id TEXT NOT NULL,changed_at TEXT NOT NULL,review_id TEXT UNIQUE,
   PRIMARY KEY(profile_id,pattern_id)
 ) STRICT;
 CREATE TABLE pattern_sources(
   profile_id TEXT NOT NULL,pattern_id TEXT NOT NULL,source_id TEXT NOT NULL,
   PRIMARY KEY(profile_id,pattern_id,source_id),
   FOREIGN KEY(profile_id,pattern_id) REFERENCES pattern_choices(profile_id,pattern_id) ON DELETE CASCADE,
   FOREIGN KEY(profile_id,source_id) REFERENCES entry_sources(profile_id,source_id) ON DELETE CASCADE
 ) STRICT;
 CREATE INDEX pattern_by_source ON pattern_sources(profile_id,source_id);
 CREATE TRIGGER retire_pattern_notice AFTER UPDATE OF review_id ON pattern_choices
 WHEN OLD.review_id IS NOT NULL AND OLD.review_id IS NOT NEW.review_id
 BEGIN
  UPDATE reminders SET status='acknowledged' WHERE profile_id=OLD.profile_id AND id=OLD.review_id;
 END;
 CREATE TRIGGER remove_pattern_notice BEFORE DELETE ON pattern_choices
 WHEN OLD.review_id IS NOT NULL BEGIN
  UPDATE reminders SET status='acknowledged' WHERE profile_id=OLD.profile_id AND id=OLD.review_id;
 END;`);
}

export function invalidatePatterns(db: DatabaseSync, owner: string, source?: string) {
  if (source) {
    db.prepare(
      `DELETE FROM pattern_choices WHERE profile_id=? AND decision='pin' AND pattern_id IN
    (SELECT pattern_id FROM pattern_sources WHERE profile_id=? AND source_id=?)`,
    ).run(owner, owner, source);
  } else {
    db.prepare(
      'UPDATE pattern_choices SET review_id=NULL WHERE profile_id=? AND review_id IS NOT NULL',
    ).run(owner);
  }
}
