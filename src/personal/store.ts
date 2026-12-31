import { closeSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { openDatabase, transaction } from '../storage/db.js';
import { expireArchives } from './archive.js';
import { attachProtections, preflight } from './protections.js';
import { repositories } from '../storage/repositories.js';

const identifier = 0x48535043;
export const bindingSchema = z.strictObject({ owner: z.uuid(), environment: z.uuid() });
export type Binding = z.infer<typeof bindingSchema>;

export function validateFile(path: string) {
  if (
    !isAbsolute(path) ||
    path !== resolve(path) ||
    realpathSync(path) !== path ||
    !lstatSync(path).isFile() ||
    lstatSync(path).nlink !== 1
  )
    throw new Error('Use a dedicated private database file.');
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(4);
    // The SQLite application ID rejects foreign and development stores before any migration or journal writes.
    if (readSync(fd, bytes, 0, 4, 68) !== 4 || bytes.readUInt32BE() !== identifier)
      throw new Error('Unrecognized personal storage. No migration attempted.');
  } finally {
    closeSync(fd);
  }
}

export function verifyBinding(db: DatabaseSync, binding: Binding) {
  const stamp = db.prepare('PRAGMA application_id').get();
  if (
    stamp?.application_id !== identifier ||
    !db
      .prepare('SELECT 1 FROM owner_binding WHERE id=1 AND owner=? AND environment=?')
      .get(binding.owner, binding.environment) ||
    db.prepare("SELECT 1 FROM profile WHERE id<>'owner'").get() ||
    !db.prepare("SELECT 1 FROM profile WHERE id='owner'").get()
  )
    throw new Error('This private store is not assigned to the verified account.');
}

export function initializeOwnerStore(path: string, binding: Binding) {
  bindingSchema.parse(binding);
  if (!isAbsolute(path) || path !== resolve(path) || realpathSync(dirname(path)) !== dirname(path))
    throw new Error('Use an absolute private storage path.');
  closeSync(openSync(path, 'wx', 0o600));
  const db = openDatabase(path);
  try {
    transaction(db, () => {
      db.exec(`PRAGMA application_id=${identifier};
      CREATE TABLE owner_binding(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,environment TEXT NOT NULL) STRICT;
      CREATE TRIGGER single_personal_profile BEFORE INSERT ON profile WHEN NEW.id<>'owner' BEGIN SELECT RAISE(ABORT,'Invalid profile'); END;
      CREATE TRIGGER stable_personal_profile BEFORE UPDATE OF id ON profile WHEN NEW.id<>'owner' BEGIN SELECT RAISE(ABORT,'Invalid profile'); END;`);
      db.prepare('INSERT INTO owner_binding VALUES(1,?,?)').run(binding.owner, binding.environment);
      db.exec(`CREATE TRIGGER keep_binding BEFORE UPDATE ON owner_binding BEGIN SELECT RAISE(ABORT,'Fixed owner binding'); END;
      CREATE TRIGGER retain_binding BEFORE DELETE ON owner_binding BEGIN SELECT RAISE(ABORT,'Fixed owner binding'); END;
      CREATE TRIGGER single_binding BEFORE INSERT ON owner_binding BEGIN SELECT RAISE(ABORT,'Fixed owner binding'); END;`);
      const created = new Date().toISOString();
      repositories(db).profiles.create({
        id: 'owner',
        display_name: '',
        timezone: 'UTC',
        mode: 'cycle',
        average_cycle_length: 28,
        average_period_length: 5,
        last_period_start: null,
        lmp_date: null,
        due_date: null,
        voice_enabled: 0,
        quiet_hours_start: '22:00',
        quiet_hours_end: '07:00',
        created_at: created,
        updated_at: created,
      });
      verifyBinding(db, binding);
    });
    attachProtections(db, path, binding, 'initialize');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

export function openOwnerStore(path: string, binding: Binding) {
  bindingSchema.parse(binding);
  validateFile(path);
  const db = openDatabase(path, (db) => {
    verifyBinding(db, binding);
    preflight(db, path, binding);
  });
  try {
    attachProtections(db, path, binding, 'open');
    expireArchives(db, path);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
