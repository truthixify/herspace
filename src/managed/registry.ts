import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const registryId = 0x48534143;
export function openRegistry(file: string) {
  if (!isAbsolute(file) || resolve(file) !== file || realpathSync(dirname(file)) !== dirname(file))
    throw new Error('Use a dedicated registry volume.');
  const parent = lstatSync(dirname(file));
  if (!parent.isDirectory() || parent.mode & 0o077)
    throw new Error('Use a private registry directory.');
  let fresh = false;
  try {
    closeSync(openSync(file, 'wx', 0o600));
    fresh = true;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077)
    throw new Error('Use a private registry file.');
  const db = new DatabaseSync(file);
  try {
    if (fresh) db.exec('PRAGMA application_id=' + registryId);
    if (db.prepare('PRAGMA application_id').get()?.application_id !== registryId)
      throw new Error('Incorrect registry volume.');
    db.exec(
      'PRAGMA busy_timeout=5000;PRAGMA secure_delete=ON;PRAGMA foreign_keys=ON;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;',
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
