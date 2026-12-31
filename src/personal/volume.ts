import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function privateFile(file: string) {
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || realpathSync(file) !== file || info.mode & 0o077)
    throw new Error('Use private storage.');
  return info;
}

export function volumeLease(file: string, exclusive: boolean) {
  if (!isAbsolute(file) || file !== resolve(file) || realpathSync(dirname(file)) !== dirname(file))
    throw new Error('Check the private volume.');
  const path = file + '.maintenance';
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  privateFile(path);
  const lock = new DatabaseSync(path);
  try {
    // A read transaction lives as long as the server or wake. OS file locks also release after a crash.
    if (lock.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete')
      throw new Error('Check maintenance state.');
    lock.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN');
    lock.prepare('SELECT count(*) FROM sqlite_schema').get();
    return () => lock.close();
  } catch (error) {
    lock.close();
    throw error;
  }
}
