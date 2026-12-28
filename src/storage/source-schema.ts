import type { DatabaseSync } from 'node:sqlite';
import { localTime } from '../domain/dates.js';

const metadata = `
CREATE TABLE entry_sources (
 profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE, source_id TEXT NOT NULL, kind TEXT NOT NULL,
 origin TEXT NOT NULL, occurred_at TEXT NOT NULL, time_zone TEXT NOT NULL, local_date TEXT NOT NULL,
 received_at TEXT NOT NULL, episode_id TEXT, revision INTEGER NOT NULL DEFAULT 1, removed_at TEXT,
 PRIMARY KEY(profile_id,source_id)
) STRICT;
CREATE INDEX source_history ON entry_sources(profile_id,local_date DESC,occurred_at DESC,source_id DESC);
CREATE TABLE write_receipts (
 profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE, event_id TEXT NOT NULL, operation TEXT NOT NULL,
 fingerprint TEXT NOT NULL, source_id TEXT NOT NULL, source_revision INTEGER NOT NULL,
 received_at TEXT NOT NULL, removed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(profile_id,event_id)
) STRICT;
CREATE INDEX write_source ON write_receipts(profile_id,source_id);
CREATE TABLE provider_jobs (
 profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE, source_id TEXT NOT NULL, revision INTEGER NOT NULL,
 destination TEXT NOT NULL, grant_id INTEGER NOT NULL, document_grant_id INTEGER,
 status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT, lease_until TEXT,
 PRIMARY KEY(profile_id,source_id,revision,destination)
) STRICT;
CREATE INDEX jobs_pending ON provider_jobs(status,next_at);
`;
const sources = [
  ['daily_logs', 'log', 'created_at', 'log_date'],
  ['cycle_periods', 'period', 'created_at', 'start_date'],
  ['relief_sessions', 'care', 'started_at', null],
  ['conversations', 'conversation', 'created_at', null],
  ['medical_records', 'report', 'created_at', 'recorded_date'],
] as const;

export function registerLocalDate(db: DatabaseSync) {
  db.function(
    'herspace_day',
    { deterministic: true },
    (stamp, zone) => localTime(new Date(String(stamp)), String(zone)).date,
  );
}

export function createSourceSchema(db: DatabaseSync) {
  db.exec(metadata);
  for (const [table, kind, instant, date] of sources) {
    const fields = (prefix: string, origin: string) => {
      const key = prefix + '.';
      const type =
        kind === 'log'
          ? `CASE WHEN ${key}fetal_kicks IS NOT NULL AND ${key}mood IS NULL AND ${key}energy_level IS NULL AND ${key}pain_level IS NULL AND ${key}sleep_hours IS NULL AND ${key}hydration_glasses IS NULL AND json_array_length(${key}symptoms_json)=0 AND ${key}free_text='' THEN 'movement' ELSE 'log' END`
          : "'" + kind + "'";
      return `${key}profile_id,${key}id,${type},'${origin}',${key}${instant},p.timezone,${date ? key + date : 'herspace_day(' + key + instant + ',p.timezone)'},${key}${instant}`;
    };
    const insert =
      'INSERT INTO entry_sources(profile_id,source_id,kind,origin,occurred_at,time_zone,local_date,received_at)';
    db.exec(`
      ${insert} SELECT ${fields('t', 'legacy')} FROM ${table} t JOIN profile p ON p.id=t.profile_id;
      CREATE TRIGGER source_for_${table} AFTER INSERT ON ${table} BEGIN
        ${insert} SELECT ${fields('NEW', 'reported')} FROM profile p WHERE p.id=NEW.profile_id;
      END;
    `);
  }
}
