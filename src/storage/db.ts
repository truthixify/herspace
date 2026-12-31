import { createInbox } from './inbox.js';
import { createOccurrences } from './occurrences.js';
import { createPatternChoices } from './patterns.js';
import { createTimers } from './care.js';
import { createNotices } from './notices.js';
import { createPreparation } from './preparation.js';
import { ownerSchema } from './version.js';
import { createOperations } from './operations.js';
import { createHistory } from './history.js';
import { createEpisodes, createTrackingRevisions } from './episodes.js';
import { registerLocalDate, createSourceSchema } from './source-schema.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const initialSchema = `
CREATE TABLE profile (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('cycle','pregnancy')),
  timezone TEXT NOT NULL,
  average_cycle_length INTEGER NOT NULL DEFAULT 28 CHECK(average_cycle_length BETWEEN 21 AND 45),
  average_period_length INTEGER NOT NULL DEFAULT 5 CHECK(average_period_length BETWEEN 1 AND 14),
  last_period_start TEXT,
  lmp_date TEXT,
  due_date TEXT,
  voice_enabled INTEGER NOT NULL CHECK(voice_enabled IN (0,1)),
  quiet_hours_start TEXT NOT NULL,
  quiet_hours_end TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE cycle_periods (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id),
  start_date TEXT NOT NULL,
  end_date TEXT CHECK(end_date >= start_date),
  flow_intensity TEXT NOT NULL CHECK(flow_intensity IN ('spotting','light','medium','heavy')),
  notes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(profile_id,start_date)
) STRICT;
CREATE TABLE daily_logs (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id),
  log_date TEXT NOT NULL,
  mood TEXT CHECK(mood IN ('calm','happy','sensitive','anxious','low','exhausted')),
  energy_level INTEGER CHECK(energy_level BETWEEN 1 AND 5),
  pain_level INTEGER CHECK(pain_level BETWEEN 0 AND 10),
  sleep_hours REAL CHECK(sleep_hours BETWEEN 0 AND 24),
  hydration_glasses INTEGER CHECK(hydration_glasses >= 0),
  symptoms_json TEXT NOT NULL CHECK(json_valid(symptoms_json)),
  fetal_kicks INTEGER CHECK(fetal_kicks >= 0),
  free_text TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX daily_logs_by_date ON daily_logs(profile_id,log_date);
CREATE TABLE relief_sessions (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id),
  activity_id TEXT NOT NULL,
  activity_title TEXT NOT NULL,
  phase_or_trimester TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT CHECK(completed_at >= started_at),
  pain_before INTEGER CHECK(pain_before BETWEEN 0 AND 10),
  pain_after INTEGER CHECK(pain_after BETWEEN 0 AND 10),
  helped INTEGER CHECK(helped IN (-1,0,1)),
  notes TEXT NOT NULL
) STRICT;
CREATE INDEX relief_by_profile ON relief_sessions(profile_id,started_at);
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id),
  role TEXT NOT NULL CHECK(role IN ('user','companion')),
  input_mode TEXT NOT NULL CHECK(input_mode IN ('text','voice')),
  transcript TEXT NOT NULL,
  reply_text TEXT NOT NULL,
  audio_available INTEGER NOT NULL CHECK(audio_available IN (0,1)),
  safety_level TEXT NOT NULL CHECK(safety_level IN ('normal','caution','urgent')),
  cited_memory_ids_json TEXT NOT NULL CHECK(json_valid(cited_memory_ids_json)),
  cited_record_ids_json TEXT NOT NULL CHECK(json_valid(cited_record_ids_json)),
  suggested_activities_json TEXT NOT NULL CHECK(json_valid(suggested_activities_json)),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX conversations_by_profile ON conversations(profile_id,created_at);
CREATE TABLE medical_records (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id),
  box_file_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  record_kind TEXT NOT NULL CHECK(record_kind IN ('lab_panel','ultrasound','prescription','visit_brief','other')),
  recorded_date TEXT NOT NULL,
  extracted_text TEXT NOT NULL,
  biomarkers_json TEXT NOT NULL CHECK(json_valid(biomarkers_json)),
  summary TEXT NOT NULL,
  pinecone_synced INTEGER NOT NULL CHECK(pinecone_synced IN (0,1)),
  created_at TEXT NOT NULL,
  UNIQUE(profile_id,box_file_id)
) STRICT;
CREATE TABLE reminders (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id),
  kind TEXT NOT NULL CHECK(kind IN ('period_upcoming','hydration','relief_checkin','prenatal_vitamin','appointment_prep','gentle_checkin')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  due_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('scheduled','delivered','acknowledged','snoozed')),
  created_at TEXT NOT NULL,
  delivered_at TEXT
) STRICT;
CREATE INDEX reminders_due ON reminders(profile_id,status,due_at);
CREATE TABLE connector_traces (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('box','deepgram','pinecone','llm','workos')),
  method TEXT NOT NULL,
  gateway_path TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL CHECK(latency_ms >= 0),
  outcome TEXT NOT NULL CHECK(outcome IN ('ok','blocked_by_gateway','error'${globalThis.__HERSPACE_DEV__ ? ",'preview_mock'" : ''})),
  note TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
`;

const consentSchema = `
CREATE TABLE consent_events (
 id INTEGER PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profile(id),
 purpose TEXT NOT NULL, version INTEGER NOT NULL, granted INTEGER NOT NULL CHECK(granted IN (0,1)),
 destination TEXT NOT NULL, effective_at TEXT NOT NULL
) STRICT;
CREATE INDEX consent_events_by_purpose ON consent_events(profile_id,purpose,id DESC);
CREATE TABLE memory_sources (
 profile_id TEXT NOT NULL REFERENCES profile(id), source_id TEXT NOT NULL, grant_id INTEGER NOT NULL,
 document_grant_id INTEGER, PRIMARY KEY(profile_id,source_id)
) STRICT;
`;

export function transaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(path: string, verify?: (db: DatabaseSync) => void): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    if (
      globalThis.__HERSPACE_DEV__ &&
      !verify &&
      db.prepare('PRAGMA application_id').get()?.application_id !== 0
    )
      throw new Error('Private data cannot be opened by a development service.');
    verify?.(db);
    db.exec(
      'PRAGMA busy_timeout = 5000; PRAGMA secure_delete=ON; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;',
    );
    registerLocalDate(db);
    transaction(db, () => {
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      if (typeof version !== 'number' || version > ownerSchema)
        throw new Error('Unsupported database schema version');
      if (version === 0) db.exec(initialSchema);
      if (version < 2) db.exec(consentSchema);
      if (version < 3)
        db.exec(
          'CREATE TABLE provider_accounts (provider TEXT PRIMARY KEY, account_digest TEXT NOT NULL) STRICT',
        );
      if (version < 4) createSourceSchema(db);
      if (version < 5) createEpisodes(db);
      if (version < 6) createHistory(db);
      if (version < 7)
        db.exec(`
      CREATE TABLE schedule_snapshots(
        profile_id TEXT PRIMARY KEY REFERENCES profile(id) ON DELETE CASCADE,
        snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json))
      ) STRICT;
      CREATE TABLE device_schedules(
        profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,device_id TEXT NOT NULL,
        revision INTEGER NOT NULL, permission TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(profile_id,device_id)
      ) STRICT;
      `);
      if (version < 8)
        db.exec(`
      CREATE TABLE brief_sources (
        profile_id TEXT NOT NULL,brief_id TEXT NOT NULL,source_id TEXT NOT NULL,
        PRIMARY KEY(profile_id,brief_id,source_id),
        FOREIGN KEY(profile_id,brief_id) REFERENCES brief_files(profile_id,source_id) ON DELETE CASCADE
      ) STRICT;
      CREATE TRIGGER track_brief_sources AFTER INSERT ON brief_files BEGIN
        INSERT OR IGNORE INTO brief_sources SELECT NEW.profile_id,NEW.source_id,s.source_id FROM entry_sources s
          WHERE s.profile_id=NEW.profile_id AND s.source_id!=NEW.source_id AND s.source_id NOT LIKE 'checkin-%' AND NOT EXISTS(
            SELECT 1 FROM medical_records WHERE id=s.source_id AND record_kind='visit_brief');
      END;
      INSERT INTO brief_sources SELECT b.profile_id,b.source_id,s.source_id FROM brief_files b JOIN entry_sources s
        ON b.profile_id=s.profile_id WHERE b.source_id!=s.source_id AND s.source_id NOT LIKE 'checkin-%' AND NOT EXISTS(
          SELECT 1 FROM medical_records WHERE id=s.source_id AND record_kind='visit_brief');
      `);
      if (version < 9)
        db.exec(`
          CREATE TABLE profile_setup (
            profile_id TEXT PRIMARY KEY REFERENCES profile(id) ON DELETE CASCADE,
            goal TEXT CHECK(goal IN ('cycle','pregnancy','wellbeing')), completed_at TEXT NOT NULL
          ) STRICT;
          INSERT INTO profile_setup SELECT id,NULL,updated_at FROM profile WHERE id='owner'
            AND (updated_at<>created_at OR EXISTS(SELECT 1 FROM entry_sources WHERE profile_id='owner')
              OR EXISTS(SELECT 1 FROM pregnancies WHERE profile_id='owner'));
        `);
      if (version < 10) createOperations(db);
      if (version < 11) createPreparation(db);
      if (version < 12)
        db.exec(`CREATE TABLE audit_events(
      reference TEXT PRIMARY KEY,resource TEXT NOT NULL,action TEXT NOT NULL CHECK(action IN('resource.created','resource.saved')),
      grant_id INTEGER NOT NULL,occurred_at TEXT NOT NULL,region TEXT NOT NULL,actor TEXT NOT NULL,organization TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN('sending','accepted','failed','unknown','confirmed')),
      provider_digest TEXT UNIQUE,confirmed_at TEXT,UNIQUE(action,resource)
      ) STRICT;`);
      if (version < 13) createNotices(db);
      if (version < 14)
        db.exec(`
        ALTER TABLE daily_logs ADD COLUMN declined_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(declined_json) AND json_type(declined_json)='array');
        ALTER TABLE daily_logs ADD COLUMN cravings TEXT CHECK(length(cravings) BETWEEN 1 AND 500);
        `);
      if (version < 15)
        db.exec(
          'ALTER TABLE pregnancies ADD COLUMN content_locale TEXT CHECK(content_locale IS NULL OR length(content_locale)=5)',
        );
      if (version < 16) createTimers(db);
      if (version < 17) createPatternChoices(db);
      if (version < 18)
        db.exec(`CREATE TABLE box_locations(
        profile_id TEXT PRIMARY KEY REFERENCES profile(id) ON DELETE CASCADE,
        account TEXT NOT NULL, grant_id INTEGER NOT NULL, revision TEXT UNIQUE NOT NULL, root TEXT NOT NULL,
        records TEXT, briefs TEXT, checked_at TEXT NOT NULL, CHECK(records IS NOT NULL OR briefs IS NOT NULL)
      ) STRICT;
      CREATE TABLE box_sources(
        profile_id TEXT NOT NULL,source_id TEXT NOT NULL,version INTEGER NOT NULL,account TEXT NOT NULL,
        folder_id TEXT NOT NULL,file_id TEXT NOT NULL,file_version TEXT NOT NULL,filename TEXT NOT NULL,
        modified_at TEXT NOT NULL,sha256 TEXT NOT NULL,bytes INTEGER NOT NULL,grant_id INTEGER NOT NULL,
        captured_at TEXT NOT NULL,superseded_at TEXT,
        PRIMARY KEY(profile_id,source_id,version),UNIQUE(profile_id,account,file_id,file_version),
        FOREIGN KEY(profile_id,source_id) REFERENCES entry_sources(profile_id,source_id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX latest_box_source ON box_sources(profile_id,account,folder_id,file_id,superseded_at);`);
      if (version < 19)
        db.exec(`CREATE TABLE report_documents(
        profile_id TEXT NOT NULL,source_id TEXT NOT NULL,version INTEGER NOT NULL,
        filename TEXT NOT NULL,mime TEXT NOT NULL,sha256 TEXT NOT NULL,
        parser TEXT NOT NULL,reported_date TEXT,page_starts_json TEXT NOT NULL,
        original BLOB NOT NULL CHECK(length(original)>0 AND length(original)<=67108864),
        PRIMARY KEY(profile_id,source_id,version),
        FOREIGN KEY(profile_id,source_id,version) REFERENCES report_extractions(profile_id,source_id,version) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX matching_document ON report_documents(profile_id,filename,sha256);
      CREATE TABLE box_sections(
        profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
        revision TEXT NOT NULL REFERENCES box_locations(revision) ON DELETE CASCADE,
        file_id TEXT NOT NULL,selection TEXT NOT NULL,offset INTEGER NOT NULL CHECK(offset>=0),
        content BLOB NOT NULL CHECK(length(content)>0 AND length(content)<=4194304),
        sha256 TEXT NOT NULL,expires TEXT NOT NULL, PRIMARY KEY(profile_id,selection,offset)
      ) STRICT;
      CREATE TRIGGER discard_box_sections BEFORE UPDATE OF revision ON box_locations
        BEGIN DELETE FROM box_sections WHERE revision=OLD.revision; END;`);
      if (version < 20)
        db.exec(`
      CREATE TABLE appointments(
        profile_id TEXT NOT NULL,id TEXT NOT NULL,plan_json TEXT NOT NULL CHECK(json_valid(plan_json)),
        starts_at TEXT NOT NULL,remind_at TEXT,occurrence TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,updated_at TEXT NOT NULL,cancelled_at TEXT,PRIMARY KEY(profile_id,id),
        FOREIGN KEY(profile_id,id) REFERENCES entry_sources(profile_id,source_id) ON DELETE CASCADE,
        CHECK(remind_at IS NULL OR (remind_at<starts_at AND cancelled_at IS NULL))
      ) STRICT;
      CREATE INDEX visit_schedule ON appointments(profile_id,remind_at,starts_at) WHERE cancelled_at IS NULL;
      CREATE TABLE brief_previews(
        profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE, id TEXT NOT NULL,
        digest TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,PRIMARY KEY(profile_id,id)
      ) STRICT;
      CREATE TABLE brief_selections(
        profile_id TEXT NOT NULL,source_id TEXT NOT NULL,selection_json TEXT NOT NULL CHECK(json_valid(selection_json)),
        digest TEXT NOT NULL,previewed_at TEXT NOT NULL,PRIMARY KEY(profile_id,source_id),
        FOREIGN KEY(profile_id,source_id) REFERENCES brief_files(profile_id,source_id) ON DELETE CASCADE
      ) STRICT;`);
      if (version < 21)
        db.exec(`CREATE TABLE box_brief_parts(
          profile_id TEXT NOT NULL, source_id TEXT NOT NULL, part TEXT NOT NULL CHECK(part IN ('pdf','markdown')),
          account TEXT NOT NULL, folder TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0),
          file_id TEXT, version TEXT, sent_at TEXT, transfer_sha1 TEXT, verified_at TEXT, attempts INTEGER NOT NULL DEFAULT 0,
          CHECK(verified_at IS NULL OR (file_id IS NOT NULL AND version IS NOT NULL)),
          PRIMARY KEY(profile_id,source_id,part),
          FOREIGN KEY(profile_id,source_id) REFERENCES brief_files(profile_id,source_id) ON DELETE CASCADE
        ) STRICT;
        CREATE UNIQUE INDEX unique_box_brief_file ON box_brief_parts(profile_id,account,file_id) WHERE file_id IS NOT NULL;`);
      if (version < 22)
        db.exec(`
      CREATE TABLE memory_copies (
        profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL, revision INTEGER NOT NULL,
        operation_id TEXT NOT NULL UNIQUE, remote_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL, purpose TEXT NOT NULL, representation INTEGER NOT NULL,
        recorded_date TEXT NOT NULL, proof TEXT NOT NULL, recipient TEXT NOT NULL,
        sent_at TEXT, accepted_at TEXT, confirmed_at TEXT, retrieved_at TEXT, removed_at TEXT,
        PRIMARY KEY(profile_id,source_id,revision)
      ) STRICT;
      CREATE INDEX memory_by_source ON memory_copies(profile_id,source_id,removed_at);
      `);
      if (version < 23)
        db.exec(`
        CREATE TABLE conversation_evidence (
          conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE, profile_id TEXT NOT NULL REFERENCES profile(id),
          route TEXT NOT NULL, basis TEXT NOT NULL, source_id TEXT, revision INTEGER
        ) STRICT;
        CREATE INDEX cited_entries ON conversation_evidence(profile_id,source_id);
        ALTER TABLE memory_copies ADD COLUMN routing TEXT;
        CREATE TABLE cleanup_bindings(receipt TEXT NOT NULL,remote_id TEXT NOT NULL,routing TEXT, PRIMARY KEY(receipt,remote_id)) STRICT;
      `);
      if (version < 24)
        db.exec(`CREATE TABLE conversation_choices (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        profile_id TEXT NOT NULL REFERENCES profile(id),
        outcome TEXT NOT NULL CHECK(json_valid(outcome)), response_digest TEXT
      ) STRICT;
      CREATE TRIGGER retract_choice AFTER UPDATE OF reply_text ON conversations
        WHEN OLD.reply_text<>NEW.reply_text
        BEGIN DELETE FROM conversation_choices WHERE conversation_id=NEW.id AND profile_id=NEW.profile_id; END;`);
      if (version < 25)
        db.exec(`
      CREATE TABLE turn_reviews(
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        profile_id TEXT NOT NULL REFERENCES profile(id),revision INTEGER NOT NULL CHECK(revision>0),
        stage TEXT NOT NULL CHECK(stage IN ('original','corrected','sending','answered','interrupted','warning','retired','unsupported')),
        assessed_at TEXT NOT NULL,rules_version TEXT NOT NULL,listen_digest TEXT,speech_digest TEXT,report_revision INTEGER
      ) STRICT;
      CREATE TRIGGER retire_reply AFTER UPDATE OF reply_text ON conversations WHEN OLD.reply_text<>NEW.reply_text
        BEGIN UPDATE turn_reviews SET stage='retired',speech_digest=NULL,report_revision=NULL WHERE conversation_id=NEW.id AND profile_id=NEW.profile_id;END;
      `);
      if (version < 26) createOccurrences(db);
      if (version < 27) createInbox(db);
      if (version < 28)
        db.exec(`
          ALTER TABLE consent_events ADD COLUMN terms_json TEXT CHECK(terms_json IS NULL OR json_valid(terms_json));
          CREATE INDEX requests_by_permission ON provider_requests(profile_id,purpose,grant_id,started);
        `);
      if (version < 29)
        db.exec(`ALTER TABLE profile ADD COLUMN tracking_preference TEXT
          CHECK(tracking_preference IN ('cycle','wellbeing'));
          ALTER TABLE profile ADD COLUMN cycle_hold TEXT;
          ALTER TABLE profile ADD COLUMN cycle_confirmed_at TEXT;
          UPDATE profile SET tracking_preference='wellbeing'
          WHERE EXISTS(SELECT 1 FROM profile_setup WHERE profile_id=profile.id AND goal='wellbeing')
          AND NOT EXISTS(SELECT 1 FROM pregnancies WHERE profile_id=profile.id);
          ALTER TABLE daily_logs ADD COLUMN pregnancy_context TEXT
          CHECK(pregnancy_context IS NULL OR pregnancy_context IN ('current','recent','uncertain'))`);
      if (version < 30) createTrackingRevisions(db);
      if (version < ownerSchema) db.exec(`PRAGMA user_version = ${ownerSchema}`);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
