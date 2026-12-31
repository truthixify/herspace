import { readSync } from 'node:fs';
import { z } from 'zod';
import { openDatabase } from '../storage/db.js';
import { backup, expireArchives, wrappedKey } from './archive.js';
import { bound, type AuthoritySettings } from './authority.js';
import { attachProtections, currentProtections, verifyUnprotected } from './protections.js';
import { discardStages, restore } from './restore.js';
import { openOwnerStore, validateFile, verifyBinding, type Binding } from './store.js';
import type { wakePolicy } from './wake.js';
import { renewService } from './renewal.js';

function refuse(): never {
  throw new Error('Select a verified maintenance operation.');
}
function input(limit: number) {
  if (process.stdin.isTTY) refuse();
  const data = Buffer.alloc(limit + 1);
  let count = 0;
  while (count < limit + 1) {
    const bytes = readSync(0, data, count, data.length - count, null);
    if (!bytes) break;
    count += bytes;
  }
  if (!count || count > limit) {
    data.fill(0);
    refuse();
  }
  return data.subarray(0, count);
}
export const operations = [
  '--renew-service',
  '--protect-store',
  '--backup',
  '--wrapped-key',
  '--recover',
  '--discard-interrupted',
  '--remove-backup',
  '--expire-backups',
];
export function maintenance(
  args: string[],
  path: string,
  binding: Binding,
  keys: AuthoritySettings,
  policy: ReturnType<typeof wakePolicy>,
) {
  const [action, reference] = args;
  if (
    !action ||
    !operations.includes(action) ||
    args.length !== (['--wrapped-key', '--recover', '--remove-backup'].includes(action) ? 2 : 1)
  )
    refuse();
  if (action === '--renew-service') {
    if (!policy) refuse();
    const receipt: unknown = JSON.parse(input(2048).toString('utf8'));
    const db = openOwnerStore(path, binding);
    try {
      return renewService(db, keys, policy, receipt);
    } finally {
      db.close();
    }
  }
  if (action === '--protect-store') {
    validateFile(path);
    // Validate eligibility before openDatabase can change the old schema.
    const db = openDatabase(path, (d) => {
      verifyBinding(d, binding);
      verifyUnprotected(d, path);
      if (
        !bound(d, keys) ||
        d.prepare('PRAGMA main.integrity_check').get()?.integrity_check !== 'ok'
      )
        refuse();
    });
    try {
      if (
        !bound(db, keys) ||
        db.prepare('PRAGMA main.integrity_check').get()?.integrity_check !== 'ok'
      )
        refuse();
      attachProtections(db, path, binding, 'initialize');
      return { protected: true };
    } finally {
      db.close();
    }
  }
  if (action === '--backup') {
    const db = openOwnerStore(path, binding);
    try {
      if (!bound(db, keys)) refuse();
      return backup(db, path, binding, input(2048));
    } finally {
      db.close();
    }
  }
  const registry = currentProtections(path, binding);
  try {
    if (action === '--discard-interrupted') {
      discardStages(registry, path);
      return { discarded: true };
    }
    if (action === '--expire-backups') return expireArchives(registry, path);
    const id = z.uuid().parse(reference);
    if (action === '--remove-backup') {
      if (!registry.prepare('SELECT 1 FROM rights.archives WHERE id=?').get(id)) refuse();
      return expireArchives(registry, path, id);
    }
    if (action === '--wrapped-key') {
      if (process.stdout.isTTY) refuse();
      process.stdout.write(wrappedKey(registry, id));
      return;
    }
    return restore(registry, path, binding, keys, policy, id, input(32));
  } finally {
    registry.close();
  }
}
