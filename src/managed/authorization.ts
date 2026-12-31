import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { cookie, digest } from '../access/sessions.js';
import { HTTPError } from '../server/http.js';
import {
  verifiedUser,
  type DeviceCheck,
  type HostedIdentity,
  type VerifiedUser,
} from './authkit.js';
import { transaction } from '../storage/db.js';
import type { Attempts, Client, Current, Purpose } from './attempts.js';
import { sha, type Principal } from '../personal/delegation.js';
import { choiceBytes, choicePurpose, type Choice } from './choice.js';
import type { AllocationLedger, Allocation } from '../provisioning/ledger.js';
import type { RoutingSettings } from './settings.js';
import { serviceOrigin } from '../provisioning/destination.js';

export const deviceCookie = '__Host-herspace_device';
export const denied = () => new HTTPError(401, 'Sign in again on this device.');
export const unavailable = () =>
  new HTTPError(503, 'Your private space is unavailable. Please try again.');
export const enrolled = z.object({
  id: z.uuid(),
  environment: z.uuid(),
  client: z.enum(['web', 'ios', 'android']),
  session: z.uuid(),
  providerUser: verifiedUser.shape.user,
  providerSession: verifiedUser.shape.session,
  authenticated: verifiedUser.shape.authenticated,
  name: z.string().min(1).max(64),
  lastUsed: z.int(),
  expires: z.int(),
  renewUntil: z.int(),
  issued: z.int(),
});
export type Enrollment = z.infer<typeof enrolled>;
export type Access = {
  device: Enrollment;
  current: Current;
  allocation: Allocation;
  principal: Principal;
  check: () => void;
  verify: () => Promise<void>;
};

export function requestToken(req: IncomingMessage, client: Client) {
  if (client === 'web') {
    const copies =
      req.headers.cookie?.split(';').filter((v) => v.trim().startsWith(deviceCookie + '=')) ?? [];
    if (copies.length > 1 || req.headers.authorization) throw denied();
    const value = cookie(req, deviceCookie);
    if (copies.length && (!value || !/^[-\w]{43}$/.test(value))) throw denied();
    return value;
  }
  if (req.headers.cookie) throw denied();
  const raw = req.headers.authorization;
  if (raw === undefined) return;
  const value = raw.match(/^Bearer ([\w-]{43})$/)?.[1];
  if (!value) throw denied();
  return value;
}

export function accepted(
  row: Allocation | undefined,
  settings: RoutingSettings | undefined,
  exception: boolean | 'hold' = false,
) {
  const now = Date.now();
  if (
    !settings ||
    !row ||
    (row.status !== 'ready' &&
      !(exception === true && ['closing', 'closed'].includes(row.status)) &&
      !(
        exception === 'hold' &&
        row.status === 'suspended' &&
        ['budget_reached', 'incident', 'provider_limit', 'resuming'].includes(row.reason ?? '')
      )) ||
    row.creation !== 'identified' ||
    !row.sprite ||
    !row.url ||
    row.url !== serviceOrigin(row.url) ||
    row.name !== 'hs-' + row.environment.replaceAll('-', '') ||
    row.organization !== settings.organization ||
    row.image !== settings.image ||
    row.key_id !== settings.keyId ||
    !row.active_at ||
    !row.checked ||
    (row.partial !== 0 &&
      !(exception === 'hold' && row.status === 'suspended' && row.reason !== 'resuming')) ||
    row.reserved <= 0 ||
    row.start > now ||
    row.end <= now
  )
    throw unavailable();
  return row;
}

export class DeviceAccess {
  constructor(
    readonly ledger: AllocationLedger,
    readonly attempts: Attempts,
    readonly provider: HostedIdentity,
    readonly routes?: RoutingSettings,
  ) {
    ledger.db.exec(`CREATE TABLE IF NOT EXISTS managed_devices(
  id TEXT PRIMARY KEY,environment TEXT NOT NULL REFERENCES allocations(environment),client TEXT NOT NULL CHECK(client IN ('web','ios','android')),
  session TEXT UNIQUE NOT NULL,digest TEXT UNIQUE,providerUser TEXT NOT NULL,providerSession TEXT NOT NULL,
  authenticated INTEGER NOT NULL,issued INTEGER NOT NULL,lastUsed INTEGER NOT NULL,expires INTEGER NOT NULL,renewUntil INTEGER NOT NULL,
  name TEXT NOT NULL,revoked INTEGER, CHECK(expires<=renewUntil),CHECK(revoked IS NULL OR digest IS NULL)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS owner_devices ON managed_devices(environment,revoked,expires);
  CREATE TABLE IF NOT EXISTS managed_renewals(
    device TEXT PRIMARY KEY REFERENCES managed_devices(id) ON DELETE CASCADE,session TEXT NOT NULL UNIQUE,
    binding TEXT NOT NULL,digest TEXT NOT NULL UNIQUE,receipt TEXT
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS end_device_renewal AFTER UPDATE OF revoked ON managed_devices
  WHEN NEW.revoked IS NOT NULL BEGIN DELETE FROM managed_renewals WHERE device=NEW.id; END;
  CREATE TRIGGER IF NOT EXISTS enrolled_binding BEFORE UPDATE OF id,environment,client,providerUser,providerSession ON managed_devices
  BEGIN SELECT RAISE(ABORT,'Cannot transfer a device'); END;`);
    this.installTrust();
  }
  binding(device: Enrollment, row: Allocation) {
    if (row.environment !== device.environment || !row.sprite || !row.url) throw denied();
    return this.attempts.deviceBinding(
      device.id,
      device.client,
      device.providerUser,
      device.providerSession,
      row.environment,
      row.owner,
      row.job,
      row.sprite,
      row.url,
    );
  }
  private installTrust() {
    const db = this.ledger.db;
    transaction(db, () => {
      if (
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_device_trust'")
          .get()
      )
        return;
      db.exec(`CREATE TABLE managed_device_trust(
        device TEXT PRIMARY KEY REFERENCES managed_renewals(device) ON DELETE CASCADE,
        session TEXT NOT NULL UNIQUE, term INTEGER NOT NULL, providerUntil INTEGER, verifiedAt INTEGER
      ) STRICT;`);
      // Migrate only live, two-credential pairings, never recovery handles or a lapsed legacy grant.
      const now = Date.now();
      const candidates = db
        .prepare(
          `SELECT d.*,r.binding FROM managed_devices d JOIN managed_renewals r
        ON r.device=d.id AND r.session=d.session WHERE d.client IN ('ios','android') AND d.revoked IS NULL
        AND d.digest IS NOT NULL AND d.digest<>r.digest AND d.expires>d.issued AND d.issued<=?
        AND d.renewUntil>? AND d.renewUntil<=d.authenticated*1000+604800000`,
        )
        .all(now, now);
      for (const candidate of candidates) {
        const device = enrolled.parse(candidate);
        const allocation = this.ledger.lookup(this.attempts.subject(device.providerUser));
        if (allocation?.environment !== device.environment) continue;
        try {
          const row = accepted(allocation, this.routes);
          if (this.binding(device, row) === candidate.binding) this.remember(device);
        } catch (error) {
          if (!(error instanceof HTTPError) || error.status !== 503) throw error;
        }
      }
    });
  }
  remember(device: Enrollment, proof?: DeviceCheck) {
    this.ledger.db
      .prepare(
        `INSERT INTO managed_device_trust(device,session,term,providerUntil,verifiedAt)
      VALUES(?,?,?,?,?)`,
      )
      .run(
        device.id,
        device.session,
        device.renewUntil,
        proof?.providerUntil ?? null,
        proof?.verifiedAt ?? null,
      );
  }
  trusted(device: Enrollment, row: Allocation): DeviceCheck | undefined {
    if (device.client === 'web') return;
    const found = this.ledger.db
      .prepare(
        `SELECT r.binding,t.term,t.session,t.providerUntil,t.verifiedAt
      FROM managed_renewals r LEFT JOIN managed_device_trust t ON t.device=r.device
      WHERE r.device=? AND r.session=?`,
      )
      .get(device.id, device.session);
    if (!found) return;
    if (found.binding !== this.binding(device, row)) throw denied();
    if (found.term === null) return;
    if (found.term !== device.renewUntil || found.session !== device.session) throw denied();
    return {
      paired: true,
      providerUntil: typeof found.providerUntil === 'number' ? found.providerUntil : undefined,
      verifiedAt: typeof found.verifiedAt === 'number' ? found.verifiedAt : undefined,
    };
  }
  async confirm(identity: VerifiedUser, proof?: DeviceCheck) {
    const active = await this.provider.active(identity, proof).catch(() => {
      throw new HTTPError(503, 'Unable to confirm your sign-in. Please try again.');
    });
    if (!active) throw denied();
  }
  async confirmDevice(device: Enrollment, row: Allocation) {
    const proof = this.trusted(device, row);
    const last = proof?.verifiedAt;
    const previous = proof?.providerUntil;
    try {
      await this.confirm(
        {
          user: device.providerUser,
          session: device.providerSession,
          authenticated: device.authenticated,
        },
        proof,
      );
    } catch (failure) {
      if (proof?.revoked) {
        const db = this.ledger.db;
        transaction(db, () => {
          const removed = db
            .prepare(
              `UPDATE managed_devices SET revoked=?,digest=NULL
            WHERE id=? AND environment=? AND providerSession=? AND revoked IS NULL RETURNING session, expires`,
            )
            .get(Date.now(), device.id, device.environment, device.providerSession);
          if (!removed) return;
          db.prepare('DELETE FROM retired_credentials WHERE device=?').run(device.id);
          db.prepare('DELETE FROM identity_attempts WHERE device=?').run(device.id);
          db.prepare(
            `INSERT OR IGNORE INTO session_revocations(session,device,destination,due,until)
            VALUES(?,?,'owner',?,?)`,
          ).run(String(removed.session), device.id, Date.now(), Number(removed.expires) + 60000);
        });
      }
      throw failure;
    }
    if (
      proof?.verifiedAt &&
      proof.providerUntil &&
      (!last || proof.verifiedAt > last + 60000 || previous !== proof.providerUntil)
    )
      this.ledger.db
        .prepare(
          `UPDATE managed_device_trust SET providerUntil=?,verifiedAt=?
        WHERE device=? AND session=? AND (verifiedAt IS NULL OR verifiedAt<=?)`,
        )
        .run(proof.providerUntil, proof.verifiedAt, device.id, device.session, proof.verifiedAt);
  }
  local(req: IncomingMessage, client: Client, scoped = true): Access {
    const secret = requestToken(req, client);
    if (!secret) throw denied();
    const hash = digest(secret);
    const db = this.ledger.db;
    const read = () => {
      const found = db
        .prepare(
          'SELECT * FROM managed_devices WHERE digest=? AND client=? AND revoked IS NULL AND expires>?',
        )
        .get(hash, client, Date.now());
      if (!found) throw denied();
      return enrolled.parse(found);
    };
    const device = read();
    const expected = req.headers['x-herspace-device'],
      scope = req.headers['x-herspace-scope'];
    if (
      (scoped || expected !== undefined || scope !== undefined) &&
      (expected !== device.id || scope !== device.environment)
    )
      throw new HTTPError(403, 'Open the account paired on this device.');
    const identity = verifiedUser.parse({
      user: device.providerUser,
      session: device.providerSession,
      authenticated: device.authenticated,
    });
    const subject = this.attempts.subject(identity.user);
    const assignment = () => accepted(this.ledger.lookup(subject), this.routes);
    const allocation = assignment();
    if (allocation.environment !== device.environment) throw denied();
    const remembered = !!this.trusted(device, allocation);
    const principal: Principal = {
      device: device.id,
      session: device.session,
      channel: client === 'web' ? 'web' : 'native',
      until: device.expires,
    };
    const check = () => {
      if (
        Date.now() >= device.expires ||
        !db
          .prepare(
            'SELECT 1 FROM managed_devices WHERE id=? AND session=? AND digest=? AND environment=? AND expires>? AND revoked IS NULL',
          )
          .get(device.id, device.session, hash, device.environment, Date.now())
      )
        throw denied();
      const row = assignment();
      if (
        row.environment !== allocation.environment ||
        row.owner !== allocation.owner ||
        row.job !== allocation.job ||
        row.url !== allocation.url ||
        row.sprite !== allocation.sprite ||
        (remembered && !this.trusted(device, row))
      )
        throw denied();
    };
    const verify = async () => {
      check();
      await this.confirmDevice(device, allocation);
      check();
    };
    return {
      device,
      current: { device: device.id, subject },
      principal,
      allocation,
      check,
      verify,
    };
  }
  async authorize(req: IncomingMessage, client: Client, scoped = true): Promise<Access> {
    const grant = this.local(req, client, scoped);
    await grant.verify();
    const { device } = grant,
      now = Date.now();
    if (client !== 'web')
      this.ledger.db
        .prepare('UPDATE managed_renewals SET receipt=NULL WHERE session=? AND receipt IS NOT NULL')
        .run(device.session);
    if (now - device.lastUsed >= 60000)
      this.ledger.db
        .prepare(
          'UPDATE managed_devices SET lastUsed=? WHERE id=? AND session=? AND revoked IS NULL',
        )
        .run(now, device.id, device.session);
    return grant;
  }
  async reverify(
    req: IncomingMessage,
    grant: Access,
    purpose: Purpose,
    operation: string,
    choice?: Choice,
  ) {
    if (
      choice
        ? choicePurpose(choice) !== purpose
        : ['export', 'remove', 'closure', 'endpoint'].includes(purpose)
    )
      throw new HTTPError(403, 'Review the request and verify again.');
    const commitment = choice ? sha(choiceBytes(operation, choice)) : undefined;
    grant.check();
    const value = req.headers['x-herspace-verification'];
    if (typeof value !== 'string') throw new HTTPError(403, 'Confirm this operation first.');
    const inspect = (consume: boolean) =>
      this.attempts.proof(
        grant.device.client,
        value,
        purpose,
        operation,
        grant.current,
        consume,
        commitment,
      );
    const original = inspect(false);
    await this.confirm(original.identity);
    grant.check();
    if (inspect(true).attempt !== original.attempt) throw denied();
  }
}
