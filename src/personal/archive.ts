import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import { confirmTimeline } from './recovery-log.js';
import { privateFile } from './volume.js';
import type { Binding } from './store.js';

const lifetime = 30 * 86400000;
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const archive = z.object({
  id: z.uuid(),
  created: z.int().positive(),
  expires: z.int().positive(),
  revision: z.int().nonnegative(),
  nonce: z.instanceof(Uint8Array).refine((b) => b.length === 12),
  wrapped: z.instanceof(Uint8Array),
  tag: z.instanceof(Uint8Array).refine((b) => b.length === 16),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.int().positive(),
});
function refuse(): never {
  throw new Error('Check the protected recovery record.');
}

function location(path: string, id: string, create = false) {
  const directory = path + '.recovery';
  if (create && !existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.mode & 0o077 || realpathSync(directory) !== directory) refuse();
  return join(directory, z.uuid().parse(id) + '.hsb');
}
export function syncDirectory(path: string) {
  const fd = openSync(dirname(path), 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function write(fd: number, bytes: Buffer) {
  for (let offset = 0; offset < bytes.length;) {
    const n = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!n) refuse();
    offset += n;
  }
}
function processCopy(source: string, size: number, visit: (bytes: Buffer) => void) {
  if (privateFile(source).size !== size) refuse();
  const fd = openSync(source, 'r');
  const buffer = Buffer.alloc(256 * 1024);
  try {
    for (let offset = 0; offset < size;) {
      const n = readSync(fd, buffer, 0, Math.min(size - offset, buffer.length), null);
      if (!n) refuse();
      visit(buffer.subarray(0, n));
      offset += n;
    }
  } finally {
    buffer.fill(0);
    closeSync(fd);
  }
}
function associated(binding: Binding, id: string, created: number, revision: number) {
  return Buffer.from(
    JSON.stringify([
      'herspace-owner-copy-v1',
      binding.owner,
      binding.environment,
      id,
      created,
      revision,
    ]),
  );
}
function guard(db: DatabaseSync) {
  if (
    (db
      .prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='closed_owner'")
      .get() &&
      db.prepare('SELECT 1 FROM closed_owner').get()) ||
    db.prepare("SELECT 1 FROM rights.removals WHERE kind='closure'").get()
  )
    refuse();
  return z
    .int()
    .nonnegative()
    .parse(
      db.prepare('SELECT revision FROM rights.protection_identity WHERE id=1').get()?.revision,
    );
}

export function backup(db: DatabaseSync, path: string, binding: Binding, spki: Buffer) {
  const recipient = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  if (
    recipient.asymmetricKeyType !== 'rsa' ||
    (recipient.asymmetricKeyDetails?.modulusLength ?? 0) < 3072 ||
    !recipient.export({ type: 'spki', format: 'der' }).equals(spki)
  )
    refuse();
  const id = randomUUID(),
    key = randomBytes(32),
    nonce = randomBytes(12),
    created = Date.now();
  const expires = created + lifetime;
  let file: string | undefined;
  try {
    if (db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get()?.busy) refuse();
    return transaction(db, () => {
      const revision = guard(db);
      confirmTimeline(db);
      // Lock out writers and refuse to seal a partial database if another writer won the checkpoint race.
      if (existsSync(path + '-wal') && lstatSync(path + '-wal').size) refuse();
      db.prepare('INSERT OR IGNORE INTO rights.archive_keys VALUES(1,?)').run(digest(spki));
      if (
        !db
          .prepare('SELECT 1 FROM rights.archive_keys WHERE id=1 AND recipient=?')
          .get(digest(spki))
      )
        refuse();
      const target = location(path, id, true);
      const size = privateFile(path).size;
      const wrapped = publicEncrypt(
        { key: recipient, oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING },
        key,
      );
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
      cipher.setAAD(associated(binding, id, created, revision));
      const hash = createHash('sha256');
      const fd = openSync(target, 'wx', 0o600);
      file = target;
      try {
        processCopy(path, size, (bytes) => {
          const encrypted = cipher.update(bytes);
          hash.update(encrypted);
          write(fd, encrypted);
        });
        const end = cipher.final();
        hash.update(end);
        write(fd, end);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDirectory(target);
      if (privateFile(target).size !== size) refuse();
      db.prepare('INSERT INTO rights.archives VALUES(?,?,?,?,?,?,?,?,?,NULL)').run(
        id,
        created,
        expires,
        revision,
        nonce,
        wrapped,
        cipher.getAuthTag(),
        hash.digest('hex'),
        size,
      );
      return {
        id,
        createdAt: new Date(created).toISOString(),
        expiresAt: new Date(expires).toISOString(),
      };
    });
  } catch (error) {
    if (file && existsSync(file)) unlinkSync(file);
    throw error;
  } finally {
    key.fill(0);
  }
}
function active(db: DatabaseSync, id: string) {
  const a = archive.parse(
    db
      .prepare('SELECT * FROM rights.archives WHERE id=? AND erased IS NULL')
      .get(z.uuid().parse(id)),
  );
  if (
    a.expires !== a.created + lifetime ||
    a.expires <= Date.now() ||
    a.created > Date.now() ||
    a.revision > guard(db)
  )
    refuse();
  return a;
}
export function wrappedKey(db: DatabaseSync, id: string) {
  return active(db, id).wrapped;
}
export function unseal(
  db: DatabaseSync,
  path: string,
  binding: Binding,
  id: string,
  key: Buffer,
  stage: string,
) {
  try {
    const a = active(db, id);
    if (key.length !== 32) refuse();
    const source = location(path, id);
    const decrypt = (output?: number) => {
      const cipher = createDecipheriv('aes-256-gcm', key, a.nonce, { authTagLength: 16 });
      cipher.setAAD(associated(binding, id, a.created, a.revision));
      cipher.setAuthTag(a.tag);
      const hash = createHash('sha256');
      const receive = (bytes: Buffer) => {
        try {
          if (output !== undefined) write(output, bytes);
        } finally {
          bytes.fill(0);
        }
      };
      processCopy(source, a.size, (bytes) => {
        hash.update(bytes);
        receive(cipher.update(bytes));
      });
      receive(cipher.final());
      if (hash.digest('hex') !== a.digest) refuse();
    };
    // Authenticate before writing any plaintext. Recheck the exact bytes during the copy.
    decrypt();
    const output = openSync(stage, 'wx', 0o600);
    try {
      decrypt(output);
      fsyncSync(output);
    } finally {
      closeSync(output);
    }
    return a.revision;
  } finally {
    key.fill(0);
  }
}
export function expireArchives(db: DatabaseSync, path: string, remove?: string) {
  const now = Date.now();
  if (remove) z.uuid().parse(remove);
  const items = db
    .prepare(
      `SELECT id FROM rights.archives WHERE erased IS NULL AND
    (expires<=? OR id=? OR EXISTS(SELECT 1 FROM rights.removals WHERE kind='closure'))`,
    )
    .all(now, remove ?? null);
  for (const item of items) {
    const id = z.uuid().parse(item.id);
    const file = location(path, id);
    if (existsSync(file)) {
      privateFile(file);
      unlinkSync(file);
      syncDirectory(file);
    }
    if (existsSync(file)) refuse();
    db.prepare(
      'UPDATE rights.archives SET erased=?,wrapped=NULL WHERE id=? AND erased IS NULL',
    ).run(Date.now(), id);
  }
  if (items.length && db.prepare('PRAGMA rights.wal_checkpoint(TRUNCATE)').get()?.busy)
    throw new Error('Recovery key deletion needs verification.');
  return { erased: items.length };
}
