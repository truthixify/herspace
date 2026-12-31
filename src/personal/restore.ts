import { forgetObservations } from '../qualification/activity.js';
import { randomUUID } from 'node:crypto';
import { existsSync, renameSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { protectStore } from '../access/removals.js';
import { removeSource } from '../server/history.js';
import { openDatabase, transaction } from '../storage/db.js';
import { retireAnswers } from '../storage/citations.js';
import { excludedBox, findSource } from '../storage/history.js';
import { repositories } from '../storage/repositories.js';
import { ownerSchema } from '../storage/version.js';
import { syncDirectory, unseal } from './archive.js';
import { bound, type AuthoritySettings } from './authority.js';
import { attachProtections } from './protections.js';
import { confirmTimeline } from './recovery-log.js';
import { validateFile, verifyBinding, type Binding } from './store.js';
import { privateFile } from './volume.js';
import { bindWake, type wakePolicy } from './wake.js';

function stop(): never {
  throw new Error('The restored store failed its independent checks.');
}
type Policy = ReturnType<typeof wakePolicy>;
function apply(
  db: DatabaseSync,
  binding: Binding,
  keys: AuthoritySettings,
  policy: Policy,
  revision: number,
) {
  const environment = binding.environment;
  if (
    !bound(db, keys) ||
    db.prepare('SELECT 1 FROM closed_owner').get() ||
    db.prepare("SELECT 1 FROM rights.removals WHERE kind='closure'").get() ||
    db.prepare('SELECT revision FROM main.applied_protections WHERE id=1').get()?.revision !==
      revision
  )
    stop();
  forgetObservations(db);
  if (policy) bindWake(db, policy, false);
  const now = new Date();
  const store = repositories(db);
  const profile = store.profiles.get('owner')!;
  protectStore(db, environment, db);
  db.prepare(
    "INSERT OR IGNORE INTO box_exclusions SELECT 'owner',digest FROM rights.suppressed_files WHERE environment=?",
  ).run(environment);
  const removed = new Set(
    db
      .prepare('SELECT source FROM rights.suppressed WHERE environment=?')
      .all(environment)
      .map((r) => String(r.source)),
  );
  for (const record of store.records.list({ profile_id: 'owner' }))
    if (excludedBox(db, 'owner', record.box_file_id)) removed.add(record.id);
  db.exec("UPDATE brief_files SET destination='failed' WHERE destination='sending'");
  let suppressed = 0;
  for (const id of removed) {
    const source = findSource(db, 'owner', id);
    if (!source) continue;
    removeSource({ db, store, profile, now }, source);
    suppressed++;
  }
  if (db.prepare('SELECT 1 FROM rights.retired_memory LIMIT 1').get()) retireAnswers(db, 'owner');
  db.exec(`UPDATE memory_copies SET removed_at=c.removed FROM rights.retired_copies c
       WHERE recovery_id(memory_copies.remote_id)=c.token AND memory_copies.removed_at IS NULL;
    UPDATE derivative_cleanup SET status='verified-removed' WHERE destination='memory' AND EXISTS
       (SELECT 1 FROM memory_copies m WHERE m.source_id=derivative_cleanup.source_id AND m.revision=derivative_cleanup.revision AND m.removed_at IS NOT NULL);
    UPDATE reminders SET status=a.state,due_at=a.due,delivered_at=a.delivered FROM rights.alerts a
       WHERE a.token=recovery_id(reminders.id) AND reminders.status<>'acknowledged';
    UPDATE reminders SET status='acknowledged' WHERE NOT EXISTS(SELECT 1 FROM rights.alerts a WHERE a.token=recovery_id(reminders.id));
    UPDATE provider_jobs SET status='failed',evidence='unknown',next_at=NULL,lease_until=NULL
       WHERE status IN('sending','uncertain','pending','retry') AND NOT EXISTS
         (SELECT 1 FROM rights.work w WHERE w.operation=provider_jobs.operation_id AND w.status=provider_jobs.status
          AND w.attempts=provider_jobs.attempts AND w.evidence IS provider_jobs.evidence);
    UPDATE provider_jobs SET status='uncertain',lease_until=NULL WHERE status='sending';
    UPDATE provider_requests SET outcome='unknown' WHERE outcome='sending';
    UPDATE audit_events SET status='unknown' WHERE status='sending';
    UPDATE turn_reviews SET stage='interrupted' WHERE stage='sending';
    UPDATE wake_runs SET state='interrupted',finished=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE state='started';
    UPDATE preparations SET status='superseded',lease=NULL,lease_until=0 WHERE status='leased';
    INSERT OR REPLACE INTO invalidated_sessions SELECT * FROM rights.session_exclusions;
    INSERT OR IGNORE INTO used_requests SELECT * FROM rights.proof_exclusions;
    UPDATE main.applied_protections SET revision=(SELECT revision FROM rights.protection_identity WHERE id=1) WHERE id=1;`);
  if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='exports'").get())
    db.exec("UPDATE exports SET status='expired' WHERE status IN ('ready','transferring')");
  if (
    db.prepare('PRAGMA main.foreign_key_check').get() ||
    db.prepare('PRAGMA main.integrity_check').get()?.integrity_check !== 'ok' ||
    db.prepare('PRAGMA main.user_version').get()?.user_version !== ownerSchema
  )
    stop();
  return {
    timeline: confirmTimeline(db),
    suppressed,
    pending: Number(
      db
        .prepare(
          "SELECT count(*) n FROM provider_jobs WHERE status IN ('pending','retry','uncertain')",
        )
        .get()?.n,
    ),
    held: Number(
      db
        .prepare(
          "SELECT count(*) n FROM provider_jobs WHERE status='failed' AND evidence='unknown'",
        )
        .get()?.n,
    ),
  };
}

const target = (path: string, id: string) => path + '.restoring-' + z.uuid().parse(id);
export function discardStages(register: DatabaseSync, path: string) {
  for (const row of register.prepare('SELECT id FROM rights.rebuilds').all()) {
    const stage = target(path, String(row.id));
    for (const suffix of ['-journal', '-shm', '-wal', '']) {
      const file = stage + suffix;
      if (existsSync(file)) {
        privateFile(file);
        unlinkSync(file);
      }
    }
    syncDirectory(stage);
    register.prepare('DELETE FROM rights.rebuilds WHERE id=?').run(String(row.id));
  }
}

function checkpoint(db: DatabaseSync) {
  if (db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get()?.busy) stop();
}
function ready(path: string) {
  if (['-wal', '-shm', '-journal'].some((s) => existsSync(path + s))) stop();
}
export function restore(
  register: DatabaseSync,
  path: string,
  binding: Binding,
  keys: AuthoritySettings,
  policy: Policy,
  id: string,
  key: Buffer,
) {
  const started = performance.now();
  const attempt = randomUUID(),
    stage = target(path, attempt);
  try {
    if (existsSync(path)) {
      privateFile(path);
      validateFile(path);
      const current = new DatabaseSync(path);
      try {
        verifyBinding(current, binding);
        if (!bound(current, keys) || current.prepare('SELECT 1 FROM closed_owner').get()) stop();
        checkpoint(current);
      } finally {
        current.close();
      }
    }
    ready(path);
    discardStages(register, path);
    register.prepare('INSERT INTO rights.rebuilds VALUES(?)').run(attempt);
    const revision = unseal(register, path, binding, id, key, stage);
    validateFile(stage);
    const db = openDatabase(stage, (d) => verifyBinding(d, binding));
    let summary;
    try {
      attachProtections(db, path, binding, 'recover');
      summary = transaction(db, () => apply(db, binding, keys, policy, revision));
      checkpoint(db);
    } finally {
      db.close();
    }
    ready(stage);
    ready(path);
    renameSync(stage, path);
    syncDirectory(path);
    return { ...summary, schema: ownerSchema, elapsedMs: Math.ceil(performance.now() - started) };
  } finally {
    key.fill(0);
    if (register.prepare('SELECT 1 FROM rights.rebuilds WHERE id=?').get(attempt))
      discardStages(register, path);
  }
}
