import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { cookie, digest } from '../access/sessions.js';
import { HTTPError } from '../server/http.js';
import { verifiedUser, type HostedIdentity, type VerifiedUser } from './authkit.js';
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
  receiptOnly = false,
) {
  const now = Date.now();
  if (
    !settings ||
    !row ||
    (row.status !== 'ready' && !(receiptOnly && ['closing', 'closed'].includes(row.status))) ||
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
    row.partial !== 0 ||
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
  CREATE TRIGGER IF NOT EXISTS enrolled_binding BEFORE UPDATE OF id,environment,client,providerUser,providerSession ON managed_devices
  BEGIN SELECT RAISE(ABORT,'Cannot transfer a device'); END;`);
  }
  async confirm(identity: VerifiedUser) {
    const active = await this.provider.active(identity).catch(() => {
      throw new HTTPError(503, 'Unable to confirm your sign-in. Please try again.');
    });
    if (!active) throw denied();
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
        row.sprite !== allocation.sprite
      )
        throw denied();
    };
    const verify = async () => {
      check();
      await this.confirm(identity);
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
