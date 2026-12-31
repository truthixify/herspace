import { retireAnswers } from './citations.js';
import { invalidatePatterns } from './patterns.js';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { bumpSchedule } from './episodes.js';

export const kinds = z.enum([
  'log',
  'period',
  'movement',
  'care',
  'conversation',
  'report',
  'appointment',
]);
export type Kind = z.infer<typeof kinds>;
export const sourceSchema = z.object({
  source_id: z.string(),
  profile_id: z.string(),
  kind: kinds,
  origin: z.string(),
  revision: z.number(),
  occurred_at: z.string(),
  received_at: z.string(),
  local_date: z.iso.date(),
  time_zone: z.string(),
  episode_id: z.string().nullable(),
  episode_revision: z.number().nullable(),
});
export type Source = z.infer<typeof sourceSchema>;

export function createHistory(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE entry_versions(
      profile_id TEXT NOT NULL, source_id TEXT NOT NULL, revision INTEGER NOT NULL,
      changed_at TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(profile_id,source_id,revision),
      FOREIGN KEY(profile_id,source_id) REFERENCES entry_sources(profile_id,source_id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE report_extractions(
      profile_id TEXT NOT NULL, source_id TEXT NOT NULL, version INTEGER NOT NULL, captured_at TEXT NOT NULL,
      original_json TEXT NOT NULL, PRIMARY KEY(profile_id,source_id,version),
      FOREIGN KEY(profile_id,source_id) REFERENCES entry_sources(profile_id,source_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
    ) STRICT;
    CREATE TABLE report_reviews(
      profile_id TEXT NOT NULL, source_id TEXT NOT NULL, version INTEGER NOT NULL, revision INTEGER NOT NULL,
      decisions_json TEXT NOT NULL, reviewed_at TEXT NOT NULL, provenance TEXT NOT NULL, model_grant INTEGER, document_grant INTEGER,
      PRIMARY KEY(profile_id,source_id,revision),
      FOREIGN KEY(profile_id,source_id,version) REFERENCES report_extractions(profile_id,source_id,version) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE brief_files(
      profile_id TEXT NOT NULL,source_id TEXT NOT NULL,pdf BLOB,destination TEXT NOT NULL,outdated INTEGER NOT NULL DEFAULT 0,
      markdown_id TEXT, PRIMARY KEY(profile_id,source_id),
      FOREIGN KEY(profile_id,source_id) REFERENCES entry_sources(profile_id,source_id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE box_exclusions(
      profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,digest TEXT NOT NULL,PRIMARY KEY(profile_id,digest)
    ) STRICT;
    CREATE TABLE derivative_cleanup(
      profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,source_id TEXT NOT NULL,revision INTEGER NOT NULL,
      destination TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(profile_id,source_id,revision,destination)
    ) STRICT;
    ALTER TABLE memory_sources ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
    CREATE TRIGGER stale_on_entry AFTER INSERT ON entry_sources
      WHEN NEW.kind!='report' OR EXISTS(SELECT 1 FROM medical_records WHERE id=NEW.source_id AND record_kind!='visit_brief')
    BEGIN
      UPDATE brief_files SET outdated=1 WHERE profile_id=NEW.profile_id;
    END;
    CREATE TRIGGER stale_on_revision AFTER UPDATE OF revision,removed_at ON entry_sources
    BEGIN
      UPDATE brief_files SET outdated=1 WHERE profile_id=NEW.profile_id AND source_id!=NEW.source_id;
    END;
    CREATE TRIGGER stale_on_profile AFTER UPDATE ON profile WHEN
      NEW.display_name IS NOT OLD.display_name OR NEW.timezone IS NOT OLD.timezone OR NEW.mode IS NOT OLD.mode OR
      NEW.average_cycle_length IS NOT OLD.average_cycle_length OR NEW.average_period_length IS NOT OLD.average_period_length OR
      NEW.last_period_start IS NOT OLD.last_period_start OR NEW.lmp_date IS NOT OLD.lmp_date OR NEW.due_date IS NOT OLD.due_date
    BEGIN
      UPDATE brief_files SET outdated=1 WHERE profile_id=NEW.id;
    END;
    CREATE TRIGGER stale_on_episode AFTER UPDATE ON pregnancies BEGIN
      UPDATE brief_files SET outdated=1 WHERE profile_id=NEW.profile_id;
    END;
    CREATE TRIGGER remember_extraction AFTER INSERT ON medical_records WHEN NEW.record_kind!='visit_brief' BEGIN
      INSERT INTO report_extractions VALUES(NEW.profile_id,NEW.id,1,NEW.created_at,
        json_object('text',NEW.extracted_text,'filename',NEW.filename,'date',NEW.recorded_date,'results',json(NEW.biomarkers_json)));
    END;
    INSERT INTO report_extractions SELECT profile_id,id,1,created_at,
      json_object('text',extracted_text,'filename',filename,'date',recorded_date,'results',json(biomarkers_json))
      FROM medical_records WHERE record_kind!='visit_brief';
    INSERT INTO brief_files SELECT profile_id,id,NULL,CASE WHEN box_file_id LIKE 'local-%' THEN 'local' ELSE 'box' END,1,NULL
      FROM medical_records WHERE record_kind='visit_brief';
    DELETE FROM memory_sources WHERE source_id IN (SELECT id FROM medical_records);
    UPDATE medical_records SET pinecone_synced=0;
  `);
}

export function findSource(db: DatabaseSync, profileId: string, id: string) {
  const row = db
    .prepare(
      'SELECT * FROM entry_sources WHERE profile_id=? AND source_id=? AND removed_at IS NULL',
    )
    .get(profileId, id);
  return row ? sourceSchema.parse(row) : null;
}
export function unconfirmedBoxName(account: string, name: string) {
  return 'pending-name:' + account + ':' + name.normalize('NFC').toLowerCase();
}
export function unconfirmedBoxBytes(account: string, sha1: string, size: number) {
  return 'pending-bytes:' + account + ':' + size + ':' + sha1.toLowerCase();
}
export function excludeBox(db: DatabaseSync, owner: string, fileId: string) {
  db.prepare('INSERT OR IGNORE INTO box_exclusions VALUES(?,?)').run(
    owner,
    createHash('sha256').update(fileId).digest('hex'),
  );
}
export function excludedBox(db: DatabaseSync, owner: string, fileId: string) {
  return !!db
    .prepare('SELECT 1 FROM box_exclusions WHERE profile_id=? AND digest=?')
    .get(owner, createHash('sha256').update(fileId).digest('hex'));
}
export function retireRevision(
  db: DatabaseSync,
  source: Source,
  now: Date,
  before: object | null,
  localDate = source.local_date,
) {
  const { source_id: id, profile_id: owner, revision } = source;
  const at = now.toISOString();
  invalidatePatterns(db, owner, id);
  retireAnswers(db, owner, id);
  const indexed = db
    .prepare(
      `SELECT 1 FROM memory_sources WHERE profile_id=? AND source_id=? UNION ALL
    SELECT 1 FROM memory_copies WHERE profile_id=? AND source_id=? AND sent_at IS NOT NULL AND removed_at IS NULL UNION ALL
    SELECT 1 FROM provider_jobs WHERE profile_id=? AND source_id=? AND status IN ('sending','complete','uncertain') LIMIT 1`,
    )
    .get(owner, id, owner, id, owner, id);
  if (indexed)
    db.prepare("INSERT OR IGNORE INTO derivative_cleanup VALUES(?,?,?,'memory','pending')").run(
      owner,
      id,
      revision,
    );
  db.prepare('DELETE FROM memory_sources WHERE profile_id=? AND source_id=?').run(owner, id);
  db.prepare(
    "UPDATE provider_jobs SET status='cancelled',next_at=NULL,lease_until=NULL WHERE profile_id=? AND source_id=?",
  ).run(owner, id);
  db.prepare("UPDATE reminders SET status='acknowledged' WHERE profile_id=? AND id=?").run(
    owner,
    owner + ':relief_checkin:' + id,
  );
  db.prepare(
    `UPDATE conversations SET audio_available=0,cited_memory_ids_json='[]',cited_record_ids_json='[]',suggested_activities_json='[]',
      reply_text=CASE WHEN safety_level='urgent' THEN reply_text ELSE 'A source for this reply changed. Ask again to use your current entries.' END
      WHERE profile_id=? AND (EXISTS(SELECT 1 FROM json_each(cited_memory_ids_json) WHERE value=?) OR
      EXISTS(SELECT 1 FROM json_each(cited_record_ids_json) WHERE value=?))`,
  ).run(owner, id, id);
  if (before) {
    db.prepare('INSERT INTO entry_versions VALUES(?,?,?,?,?)').run(
      owner,
      id,
      revision,
      at,
      JSON.stringify({ source, value: before }),
    );
    db.prepare(
      'UPDATE entry_sources SET revision=revision+1,local_date=? WHERE profile_id=? AND source_id=?',
    ).run(localDate, owner, id);
  } else {
    db.prepare(
      "UPDATE write_receipts SET removed=1,fingerprint='' WHERE profile_id=? AND source_id=?",
    ).run(owner, id);
    db.prepare('DELETE FROM provider_jobs WHERE profile_id=? AND source_id=?').run(owner, id);
    db.prepare(
      `UPDATE brief_files SET pdf=NULL,outdated=1 WHERE profile_id=? AND source_id IN
      (SELECT brief_id FROM brief_sources WHERE profile_id=? AND source_id=?)`,
    ).run(owner, owner, id);
    // Invalidate open copies even when already outdated. Never retain deleted text in revision history.
    db.prepare(
      `UPDATE entry_sources SET revision=revision+1 WHERE profile_id=? AND kind='report' AND source_id IN
      (SELECT brief_id FROM brief_sources WHERE profile_id=? AND source_id=?)`,
    ).run(owner, owner, id);
    db.prepare(
      `UPDATE medical_records SET extracted_text='A source was removed. Prepare a new brief.' WHERE profile_id=? AND id IN
      (SELECT brief_id FROM brief_sources WHERE profile_id=? AND source_id=?)`,
    ).run(owner, owner, id);
    db.prepare(
      `DELETE FROM brief_selections WHERE profile_id=? AND source_id IN
      (SELECT brief_id FROM brief_sources WHERE profile_id=? AND source_id=?)`,
    ).run(owner, owner, id);
    db.prepare('DELETE FROM brief_sources WHERE profile_id=? AND source_id=?').run(owner, id);
    db.prepare('UPDATE brief_files SET outdated=1 WHERE profile_id=? AND source_id!=?').run(
      owner,
      id,
    );
    db.prepare('DELETE FROM entry_sources WHERE profile_id=? AND source_id=?').run(owner, id);
  }
  bumpSchedule(db, owner);
  return indexed ? ('pending' as const) : ('none' as const);
}
