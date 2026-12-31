import { verify } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import type { AuthoritySettings } from './authority.js';
import { cadenceMinutes } from './cadence.js';
import type { wakePolicy } from './wake.js';

const receipt = z.strictObject({
  original: z.iso.datetime(),
  previous: z.iso.datetime(),
  before: z.int().positive(),
  issued: z.int().positive(),
  signature: z.string().regex(/^[\w-]{86}$/),
});
type Policy = NonNullable<ReturnType<typeof wakePolicy>>;

function reject(): never {
  throw new Error('The signed renewal does not match the assigned service.');
}

export function renewalMessage(
  fixed: string,
  previous: string,
  next: string,
  priorWake: string,
  wake: string,
  issued: number,
  extending = false,
) {
  return Buffer.from(
    JSON.stringify([
      extending ? 'herspace:extend-service:v1' : 'herspace:renew-service:v1',
      fixed,
      previous,
      next,
      priorWake,
      wake,
      issued,
    ]),
  );
}

// The original assignment stays immutable. A later term must use its exact two authorities.
export function renewedAuthority(db: DatabaseSync, keys: AuthoritySettings, fixed: string) {
  if (
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='service_renewals'").get()
  )
    return false;
  const row = db.prepare('SELECT * FROM service_renewals ORDER BY id DESC LIMIT 1').get();
  if (!row || row.current !== keys.fingerprint) return false;
  const { original, previous, issued, signature } = receipt.parse({
    original: row.original,
    previous: row.previous,
    before: row.before,
    issued: row.issued,
    signature: row.signature,
  });
  return (
    keys.fingerprintAt(original) === fixed &&
    Date.parse(original) <= Date.parse(previous) &&
    Date.parse(previous) < keys.until &&
    issued < keys.until &&
    verify(
      null,
      renewalMessage(
        fixed,
        keys.fingerprintAt(previous),
        keys.fingerprint,
        String(row.prior_wake),
        String(row.wake),
        issued,
        issued < Date.parse(previous),
      ),
      keys.access,
      Buffer.from(signature, 'base64url'),
    )
  );
}

export function renewService(
  db: DatabaseSync,
  keys: AuthoritySettings,
  policy: Policy,
  input: unknown,
) {
  const { original, previous, before, issued, signature } = receipt.parse(input);
  const fixed = keys.fingerprintAt(original);
  const prior = keys.fingerprintAt(previous);
  const oldWake = policy.assignmentFor(prior, before);
  const extending = issued < Date.parse(previous);
  const signed = renewalMessage(
    fixed,
    prior,
    keys.fingerprint,
    oldWake,
    policy.assignment,
    issued,
    extending,
  );
  if (!verify(null, signed, keys.access, Buffer.from(signature, 'base64url'))) reject();
  return transaction(db, () => {
    const now = Date.now();
    if (
      Date.parse(original) > Date.parse(previous) ||
      Date.parse(previous) >= keys.until ||
      (extending && (before !== policy.reserve || Date.parse(previous) <= now)) ||
      issued > now ||
      now - issued > 300_000 ||
      now >= keys.until ||
      !db
        .prepare('SELECT 1 FROM service_authority WHERE id=1 AND disabled=0 AND fingerprint=?')
        .get(fixed) ||
      db
        .prepare(
          "SELECT 1 FROM closed_owner UNION ALL SELECT 1 FROM wake_runs WHERE state='started'",
        )
        .get()
    )
      reject();
    db.exec(`CREATE TABLE IF NOT EXISTS service_renewals(
      id INTEGER PRIMARY KEY, original TEXT NOT NULL, previous TEXT UNIQUE NOT NULL,
      current TEXT UNIQUE NOT NULL, before INTEGER NOT NULL, issued INTEGER NOT NULL,
      prior_wake TEXT NOT NULL, wake TEXT NOT NULL, signature TEXT NOT NULL
    ) STRICT;`);
    const last = db
      .prepare('SELECT current,wake,issued FROM service_renewals ORDER BY id DESC LIMIT 1')
      .get();
    if (
      last
        ? last.current !== prior || last.wake !== oldWake || Number(last.issued) >= issued
        : prior !== fixed
    )
      reject();
    const changed = db
      .prepare(
        `UPDATE wake_policy SET assignment=?,reserve_cents=?
      WHERE id=1 AND assignment=? AND interval_minutes=? AND reserve_cents=?`,
      )
      .run(policy.assignment, policy.reserve, oldWake, cadenceMinutes, before);
    if (changed.changes !== 1) reject();
    db.prepare(
      `INSERT INTO service_renewals(original,previous,current,before,issued,prior_wake,wake,signature)
      VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      original,
      previous,
      keys.fingerprint,
      before,
      issued,
      oldWake,
      policy.assignment,
      signature,
    );
    if (!renewedAuthority(db, keys, fixed)) reject();
    return { renewed: true, until: keys.until, reserved: policy.reserve };
  });
}
