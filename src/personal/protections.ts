import { installMeters } from './meters.js';
import { identifier, makeRecoveryLog, trackRecoveryLog } from './recovery-log.js';
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { privateFile } from './volume.js';
import { initializeRemovalStorage } from '../access/removals.js';
import { transaction } from '../storage/db.js';
import type { Binding } from './store.js';

const application = 0x48535247;
const protectedTables = [
  'removals',
  'withdrawn',
  'suppressed',
  'suppressed_files',
  'retired_memory',
  'cleanup_targets',
  'cleanup_bindings',
] as const;
function failed(): never {
  throw new Error('The independent removal record needs recovery before this store can open.');
}
const exists = (db: DatabaseSync, name: string) =>
  !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name);
export function verifyUnprotected(db: DatabaseSync, path: string) {
  if (
    exists(db, 'applied_protections') ||
    ['', '-wal', '-shm', '-journal'].some((suffix) =>
      lstatSync(path + '.rights' + suffix, { throwIfNoEntry: false }),
    )
  )
    failed();
}
function prepare(db: DatabaseSync, binding: Binding) {
  const generation = randomUUID();
  db.exec(`PRAGMA rights.application_id=${application};
    CREATE TABLE rights.protection_identity(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,environment TEXT NOT NULL,generation TEXT NOT NULL,revision INTEGER NOT NULL) STRICT;
    CREATE TABLE main.applied_protections(id INTEGER PRIMARY KEY CHECK(id=1),generation TEXT NOT NULL,revision INTEGER NOT NULL) STRICT;
    CREATE TABLE rights.archive_keys(id INTEGER PRIMARY KEY CHECK(id=1),recipient TEXT NOT NULL) STRICT;
    CREATE TABLE rights.archives(
      id TEXT PRIMARY KEY,created INTEGER NOT NULL,expires INTEGER NOT NULL,revision INTEGER NOT NULL,
      nonce BLOB NOT NULL,wrapped BLOB,tag BLOB,digest TEXT,size INTEGER,erased INTEGER,
      CHECK(erased IS NULL OR wrapped IS NULL)
    ) STRICT;
    CREATE TABLE rights.cleanup_bindings(receipt TEXT NOT NULL,remote_id TEXT NOT NULL,routing TEXT, PRIMARY KEY(receipt,remote_id)) STRICT;`);
  db.prepare('INSERT INTO rights.protection_identity VALUES(1,?,?,?,0)').run(
    binding.owner,
    binding.environment,
    generation,
  );
  db.prepare('INSERT INTO main.applied_protections VALUES(1,?,0)').run(generation);
  initializeRemovalStorage(db, 'rights');
  makeRecoveryLog(db);
  for (const table of protectedTables) {
    if (!exists(db, table)) continue;
    db.exec(
      'INSERT INTO rights.' + table + ' SELECT * FROM main.' + table + '; DROP TABLE main.' + table,
    );
  }
  db.exec(`CREATE TABLE rights.receipt_heads(id TEXT PRIMARY KEY,revision INTEGER UNIQUE NOT NULL) STRICT;
    INSERT INTO rights.receipt_heads SELECT id,row_number() OVER (ORDER BY created,id) FROM rights.removals;
    UPDATE rights.protection_identity SET revision=(SELECT count(*) FROM rights.receipt_heads);
    UPDATE main.applied_protections SET revision=(SELECT count(*) FROM rights.receipt_heads);`);
  db.prepare(
    "INSERT OR IGNORE INTO rights.suppressed_files SELECT ?,digest FROM main.box_exclusions WHERE profile_id='owner'",
  ).run(binding.environment);
  db.prepare(
    `INSERT INTO rights.withdrawn
    SELECT ?,purpose,MAX(id),effective_at FROM main.consent_events WHERE profile_id='owner' AND granted=0 GROUP BY purpose
    ON CONFLICT(environment,purpose) DO UPDATE SET decision=excluded.decision,at=excluded.at WHERE excluded.decision>decision`,
  ).run(binding.environment);
}

function track(db: DatabaseSync) {
  // Attached WAL files can diverge across a power loss. Both sides must agree before any later opening.
  for (const table of protectedTables) {
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TEMP TRIGGER track_${table}_${event} AFTER ${event} ON rights.${table}
        BEGIN
          UPDATE protection_identity SET revision=revision+1 WHERE id=1;
          UPDATE applied_protections SET revision=revision+1 WHERE id=1;
          ${
            table === 'removals' && event !== 'DELETE'
              ? 'INSERT INTO receipt_heads SELECT NEW.id,revision FROM protection_identity WHERE id=1 ON CONFLICT(id) DO UPDATE SET revision=excluded.revision;'
              : ''
          }
        END;`);
    }
  }
  db.exec(`CREATE TEMP TRIGGER keep_box_exclusion AFTER INSERT ON main.box_exclusions BEGIN
    INSERT OR IGNORE INTO suppressed_files SELECT environment,NEW.digest FROM protection_identity WHERE id=1;
  END;`);
}

export function currentProtections(path: string, binding: Binding) {
  const file = path + '.rights';
  privateFile(file);
  const db = new DatabaseSync(':memory:');
  try {
    db.prepare('ATTACH DATABASE ? AS rights').run(file);
    if (
      db.prepare('PRAGMA rights.application_id').get()?.application_id !== application ||
      db.prepare('PRAGMA rights.quick_check').get()?.quick_check !== 'ok' ||
      !db
        .prepare(
          'SELECT 1 FROM rights.protection_identity WHERE id=1 AND owner=? AND environment=?',
        )
        .get(binding.owner, binding.environment)
    )
      failed();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function preflight(db: DatabaseSync, path: string, binding: Binding) {
  const file = path + '.rights';
  privateFile(file);
  db.prepare('ATTACH DATABASE ? AS rights').run(file);
  if (
    db.prepare('PRAGMA rights.application_id').get()?.application_id !== application ||
    db.prepare('SELECT 1 FROM rights.rebuilds LIMIT 1').get() ||
    !db
      .prepare(
        `SELECT 1 FROM rights.protection_identity p JOIN main.applied_protections a USING(id,generation,revision)
        WHERE p.id=1 AND owner=? AND environment=?`,
      )
      .get(binding.owner, binding.environment)
  )
    failed();
}
export function attachProtections(
  db: DatabaseSync,
  path: string,
  binding: Binding,
  mode: 'initialize' | 'open' | 'recover',
) {
  identifier(db);
  const file = path + '.rights';
  const initialize = mode === 'initialize';
  if (initialize) {
    verifyUnprotected(db, path);
    closeSync(openSync(file, 'wx', 0o600));
  }
  if (mode !== 'open') {
    privateFile(file);
    db.prepare('ATTACH DATABASE ? AS rights').run(file);
  }
  if (
    !initialize &&
    db.prepare('PRAGMA rights.application_id').get()?.application_id !== application
  )
    failed();
  db.exec(
    'PRAGMA rights.journal_mode=WAL; PRAGMA rights.synchronous=FULL; PRAGMA rights.secure_delete=ON;',
  );
  transaction(db, () => {
    if (initialize) prepare(db, binding);
    else if (
      exists(db, 'cleanup_bindings') &&
      !db.prepare('SELECT 1 FROM main.cleanup_bindings LIMIT 1').get()
    ) {
      // An older health schema can recreate this empty table while upgrading.
      db.exec('DROP TABLE main.cleanup_bindings');
    }
    if (
      protectedTables.some((table) => exists(db, table)) ||
      !db
        .prepare(
          `SELECT 1 FROM rights.protection_identity p JOIN main.applied_protections a USING(id,generation)
        WHERE p.id=1 AND owner=? AND environment=? AND p.revision>=a.revision AND (p.revision=a.revision OR ?=1)`,
        )
        .get(binding.owner, binding.environment, Number(mode === 'recover')) ||
      db.prepare('PRAGMA rights.quick_check').get()?.quick_check !== 'ok'
    )
      failed();
    if (mode !== 'recover') {
      if (db.prepare('SELECT 1 FROM rights.rebuilds LIMIT 1').get()) failed();
      db.exec(
        'CREATE TABLE IF NOT EXISTS rights.service_pause(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,paused INTEGER NOT NULL CHECK(paused IN (0,1))) STRICT;',
      );
      track(db);
      trackRecoveryLog(db);
      installMeters(db);
    }
  });
}
