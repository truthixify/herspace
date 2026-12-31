import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export function identifier(db: DatabaseSync) {
  db.function('recovery_id', { deterministic: true }, (key) =>
    createHash('sha256').update(String(key)).digest('hex'),
  );
}
export function makeRecoveryLog(db: DatabaseSync) {
  db.exec(`CREATE TABLE rights.rebuilds(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE rights.retired_copies(token TEXT PRIMARY KEY,removed TEXT NOT NULL) STRICT;
    INSERT INTO rights.retired_copies SELECT recovery_id(remote_id),removed_at FROM main.memory_copies WHERE removed_at IS NOT NULL;
    CREATE TABLE rights.timeline(token TEXT PRIMARY KEY,revision INTEGER NOT NULL) STRICT;
    INSERT INTO rights.timeline SELECT recovery_id(source_id),revision FROM main.entry_sources WHERE removed_at IS NULL;
    CREATE TABLE rights.work(operation TEXT PRIMARY KEY,status TEXT NOT NULL,attempts INTEGER NOT NULL,evidence TEXT) STRICT;
    INSERT INTO rights.work SELECT operation_id,status,attempts,evidence FROM main.provider_jobs WHERE operation_id IS NOT NULL;
    CREATE TABLE rights.alerts(token TEXT PRIMARY KEY,due TEXT NOT NULL,state TEXT NOT NULL,delivered TEXT) STRICT;
    INSERT INTO rights.alerts SELECT recovery_id(id),due_at,status,delivered_at FROM main.reminders;
    CREATE TABLE rights.proof_exclusions(id TEXT PRIMARY KEY,expires INTEGER NOT NULL) STRICT;
    CREATE TABLE rights.session_exclusions(id TEXT PRIMARY KEY,expires INTEGER NOT NULL) STRICT;`);
  if (
    db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='used_requests'").get()
  )
    db.exec(`INSERT INTO rights.proof_exclusions SELECT jti,expires FROM main.used_requests;
      INSERT INTO rights.session_exclusions SELECT id,expires FROM main.invalidated_sessions;`);
}

export function trackRecoveryLog(db: DatabaseSync) {
  for (const action of ['INSERT', 'UPDATE'])
    db.exec(`
    CREATE TEMP TRIGGER timeline_${action} AFTER ${action} ON main.entry_sources BEGIN
      INSERT INTO timeline VALUES(recovery_id(NEW.source_id),NEW.revision)
      ON CONFLICT(token) DO UPDATE SET revision=excluded.revision;
      DELETE FROM timeline WHERE token=recovery_id(NEW.source_id) AND NEW.removed_at IS NOT NULL;
    END;
    CREATE TEMP TRIGGER work_${action} AFTER ${action} ON main.provider_jobs WHEN NEW.operation_id IS NOT NULL BEGIN
      INSERT INTO work VALUES(NEW.operation_id,NEW.status,NEW.attempts,NEW.evidence) ON CONFLICT(operation)
        DO UPDATE SET status=excluded.status,attempts=excluded.attempts,evidence=excluded.evidence;
    END;
    CREATE TEMP TRIGGER alerts_${action} AFTER ${action} ON main.reminders BEGIN
      INSERT INTO alerts VALUES(recovery_id(NEW.id),NEW.due_at,NEW.status,NEW.delivered_at) ON CONFLICT(token)
        DO UPDATE SET due=excluded.due,state=excluded.state,delivered=excluded.delivered;
    END;`);
  db.exec(`CREATE TEMP TRIGGER copy_removed AFTER UPDATE OF removed_at ON main.memory_copies WHEN NEW.removed_at IS NOT NULL BEGIN
      INSERT OR IGNORE INTO retired_copies VALUES(recovery_id(NEW.remote_id),NEW.removed_at);
    END;
    CREATE TEMP TRIGGER timeline_drop AFTER DELETE ON main.entry_sources BEGIN
      DELETE FROM timeline WHERE token=recovery_id(OLD.source_id);
    END;
    CREATE TEMP TRIGGER work_drop AFTER DELETE ON main.provider_jobs BEGIN
      DELETE FROM work WHERE operation=OLD.operation_id;
    END;
    CREATE TEMP TRIGGER alert_drop AFTER DELETE ON main.reminders BEGIN
      DELETE FROM alerts WHERE token=recovery_id(OLD.id);
    END;`);
  if (
    db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='used_requests'").get()
  )
    db.exec(`CREATE TEMP TRIGGER keep_proof AFTER INSERT ON main.used_requests BEGIN
      INSERT OR IGNORE INTO proof_exclusions VALUES(NEW.jti,NEW.expires);
    END;
    CREATE TEMP TRIGGER finish_proof AFTER DELETE ON main.used_requests BEGIN
      DELETE FROM proof_exclusions WHERE id=OLD.jti;
    END;
    CREATE TEMP TRIGGER keep_exclusion AFTER INSERT ON main.invalidated_sessions BEGIN
      INSERT OR IGNORE INTO session_exclusions VALUES(NEW.id,NEW.expires);
    END;
    CREATE TEMP TRIGGER finish_exclusion AFTER DELETE ON main.invalidated_sessions BEGIN
      DELETE FROM session_exclusions WHERE id=OLD.id;
    END;`);
}

export function confirmTimeline(db: DatabaseSync) {
  if (
    db
      .prepare(
        `SELECT token,revision FROM rights.timeline EXCEPT
     SELECT recovery_id(source_id),revision FROM entry_sources WHERE removed_at IS NULL LIMIT 1`,
      )
      .get() ||
    db
      .prepare(
        `SELECT recovery_id(source_id),revision FROM entry_sources WHERE removed_at IS NULL EXCEPT
       SELECT token,revision FROM rights.timeline LIMIT 1`,
      )
      .get()
  )
    throw new Error('A more recent recovery copy is required to preserve accepted entries.');
  return Number(db.prepare('SELECT count(*) n FROM rights.timeline').get()?.n);
}
