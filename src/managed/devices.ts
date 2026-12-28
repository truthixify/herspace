import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { choice } from './choice.js';
import { digest, setCookie, token } from '../access/sessions.js';
import { transaction } from '../storage/db.js';
import { HTTPError, jsonBody } from '../server/http.js';
import type { Allocation } from '../provisioning/ledger.js';
import {
  accepted,
  denied,
  deviceCookie,
  enrolled,
  requestToken,
  unavailable,
  type DeviceAccess,
  type Enrollment,
  type Access,
} from './authorization.js';
import type { Client, Attempts } from './attempts.js';
import { verifyDestination, type PersonalRoutes } from './routing.js';
import { Revocations } from './revocations.js';
const hour = 3600000;
const pairBody = z.strictObject({
  pairingToken: z.string().regex(/^[\w-]{43}$/),
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value)),
  reconnect: z.boolean().default(false),
});
type Verification = ReturnType<Attempts['proof']>;
const invalidPair = () => new HTTPError(403, 'Confirm this device again with your own account.');
const change = () => new HTTPError(409, 'This session changed. Check the account on this device.');
function info(device: Enrollment) {
  return {
    authenticated: true,
    deviceId: device.id,
    scope: device.environment,
    expiresAt: new Date(device.expires).toISOString(),
  };
}
function deliver(res: ServerResponse, device: Enrollment, value: string, recovery?: string) {
  if (device.client === 'web')
    setCookie(res, deviceCookie, value, Math.floor((device.expires - Date.now()) / 1000));
  return {
    ...info(device),
    ...(device.client !== 'web' ? { token: value, ...(recovery ? { recovery } : {}) } : {}),
  };
}
export class DeviceSessions {
  readonly revocations: Revocations;
  constructor(
    private access: DeviceAccess,
    routes: PersonalRoutes,
  ) {
    this.revocations = new Revocations(access, routes);
    this.db.exec(`CREATE TABLE IF NOT EXISTS managed_pairings(
  attempt TEXT PRIMARY KEY REFERENCES identity_attempts(id) ON DELETE CASCADE,environment TEXT NOT NULL REFERENCES allocations(environment),
  client TEXT NOT NULL,digest TEXT NOT NULL UNIQUE,expires INTEGER NOT NULL) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_provider_session ON managed_devices(providerSession) WHERE revoked IS NULL;
  CREATE TABLE IF NOT EXISTS managed_recovery(device TEXT PRIMARY KEY REFERENCES managed_devices(id) ON DELETE CASCADE,digest TEXT NOT NULL UNIQUE) STRICT;
  CREATE TABLE IF NOT EXISTS retired_credentials(digest TEXT PRIMARY KEY,device TEXT NOT NULL REFERENCES managed_devices(id),expires INTEGER NOT NULL) STRICT;`);
  }
  private get db() {
    return this.access.ledger.db;
  }
  prune() {
    this.db.prepare('DELETE FROM managed_pairings WHERE expires<=?').run(Date.now());
    this.db.prepare('DELETE FROM retired_credentials WHERE expires<=?').run(Date.now());
  }
  offer(row: Allocation, verification: Verification, client: Client) {
    accepted(row, this.access.routes);
    const now = Date.now();
    if (verification.subject !== row.subject || verification.expires <= now) throw invalidPair();
    const expires = Math.min(verification.expires, now + 300000, row.end);
    const inserted = this.db
      .prepare(
        `INSERT OR IGNORE INTO managed_pairings(attempt,environment,client,digest,expires)
   SELECT id,?,?,?,? FROM identity_attempts WHERE id=? AND result='verified' AND expires>? AND account=?
   AND NOT EXISTS(SELECT 1 FROM managed_devices WHERE environment=? AND revoked>=?)`,
      )
      .run(
        row.environment,
        client,
        digest(verification.pairing),
        expires,
        verification.attempt,
        now,
        row.subject,
        row.environment,
        verification.issued,
      );
    if (!inserted.changes && !this.pairing(row, verification, client)) throw invalidPair();
    return {
      pairingToken: verification.pairing,
      pairingExpiresAt: new Date(expires).toISOString(),
    };
  }
  private pairing(row: Allocation, verification: Verification, client: Client) {
    return this.db
      .prepare(
        'SELECT 1 FROM managed_pairings WHERE attempt=? AND environment=? AND client=? AND digest=? AND expires>?',
      )
      .get(verification.attempt, row.environment, client, digest(verification.pairing), Date.now());
  }
  private recovery(req: IncomingMessage, client: Client) {
    const handle = req.headers['x-herspace-recovery'];
    if (handle === undefined) return;
    if (
      client === 'web' ||
      requestToken(req, client) ||
      typeof handle !== 'string' ||
      !/^[-\w]{43}$/.test(handle)
    )
      throw change();
    const item = this.db
      .prepare(
        'SELECT d.environment,d.revoked FROM managed_recovery r JOIN managed_devices d ON d.id=r.device WHERE r.digest=? AND d.client=?',
      )
      .get(digest(handle), client);
    if (!item) throw change();
    return { scope: String(item.environment), revoked: item.revoked !== null };
  }
  async pair(req: IncomingMessage, res: ServerResponse, client: Client) {
    const prior = requestToken(req, client);
    if (
      req.headers['x-herspace-device'] ||
      (prior &&
        (client !== 'web' ||
          this.db
            .prepare(
              'SELECT 1 FROM managed_devices WHERE digest=? AND revoked IS NULL AND expires>?',
            )
            .get(digest(prior), Date.now())))
    )
      throw change();
    const data = pairBody.parse(await jsonBody(req));
    const proof = req.headers['x-herspace-verification'];
    const operation = z.uuid().parse(req.headers['idempotency-key']);
    if (typeof proof !== 'string') throw invalidPair();
    const inspect = () =>
      this.access.attempts.proof(
        client,
        proof,
        data.reconnect ? 'reconnect' : 'start',
        operation,
        undefined,
        false,
      );
    const verification = inspect();
    const { routes, ledger } = this.access;
    if (!routes) throw unavailable();
    const row = accepted(ledger.lookup(verification.subject), routes);
    const scope = req.headers['x-herspace-scope'];
    if (scope !== undefined && (!data.reconnect || scope !== row.environment))
      throw new HTTPError(409, 'Reconnect the original account to keep your protected entries.');
    if (data.pairingToken !== verification.pairing || !this.pairing(row, verification, client))
      throw invalidPair();
    await verifyDestination(routes, row, AbortSignal.timeout(30000), this.db);
    await this.access.confirm(verification.identity);
    if (inspect().attempt !== verification.attempt) throw invalidPair();
    const recovery = client === 'web' ? undefined : token();
    const value = token(),
      { user, session, authenticated } = verification.identity;
    const device = transaction(this.db, () => {
      const target = this.recovery(req, client);
      if (target && (target.scope !== scope || !data.reconnect || target.revoked)) {
        if (target.revoked) res.setHeader('X-HerSpace-Session', 'revoked');
        throw change();
      }
      const current = accepted(ledger.lookup(verification.subject), routes);
      if (row.job !== current.job || !this.pairing(current, verification, client))
        throw invalidPair();
      if (this.db.prepare('SELECT 1 FROM managed_devices WHERE providerSession=?').get(session))
        throw change();
      const now = Date.now();
      const issued = this.db
        .prepare(
          `INSERT INTO managed_devices
      (id,environment,client,session,digest,providerUser,providerSession,authenticated,issued,lastUsed,expires,renewUntil,name)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
        )
        .get(
          randomUUID(),
          row.environment,
          client,
          randomUUID(),
          digest(value),
          user,
          session,
          authenticated,
          now,
          now,
          Math.min(now + 12 * hour, row.end),
          Math.min(now + 168 * hour, row.end),
          data.name,
        );
      const used = this.db
        .prepare("DELETE FROM identity_attempts WHERE id=? AND result='verified' AND expires>?")
        .run(verification.attempt, now);
      if (!used.changes) throw invalidPair();
      const device = enrolled.parse(issued);
      if (recovery)
        this.db
          .prepare('INSERT INTO managed_recovery(device,digest) VALUES(?,?)')
          .run(device.id, digest(recovery));
      return device;
    });
    return deliver(res, device, value, recovery);
  }
  markFailure(req: IncomingMessage, res: ServerResponse, client: Client) {
    let secret;
    try {
      secret = requestToken(req, client);
    } catch {
      return;
    }
    if (!secret) return;
    const hash = digest(secret);
    const expired = this.db
      .prepare(
        `SELECT 1 FROM managed_devices d WHERE d.client=? AND d.revoked IS NULL AND
     ((d.digest=? AND d.expires<=?) OR EXISTS(SELECT 1 FROM retired_credentials r WHERE r.device=d.id AND r.digest=?))`,
      )
      .get(client, hash, Date.now(), hash);
    if (expired) res.setHeader('X-HerSpace-Session', 'expired');
    else res.setHeader('X-HerSpace-Session', 'revoked');
  }
  async session(req: IncomingMessage, res: ServerResponse, client: Client) {
    const recovery = this.recovery(req, client);
    if (recovery) {
      res.setHeader('X-HerSpace-Session', recovery.revoked ? 'revoked' : 'expired');
      return;
    }
    if (!requestToken(req, client)) return;
    try {
      const grant = await this.access.authorize(req, client, false);
      return info(grant.device);
    } catch (e) {
      if (!(e instanceof HTTPError) || e.status !== 401) throw e;
      this.markFailure(req, res, client);
      // A delayed read with an older cookie must not delete a rotation that has already reached the browser.
      return;
    }
  }
  list(grant: Access) {
    grant.check();
    const rows = this.db
      .prepare(
        'SELECT * FROM managed_devices WHERE environment=? AND revoked IS NULL ORDER BY expires<=?,lastUsed DESC,id',
      )
      .all(grant.device.environment, Date.now());
    return {
      devices: rows.map((row) => {
        const d = enrolled.parse(row);
        return {
          id: d.id,
          name: d.name,
          lastUsed: new Date(d.lastUsed).toISOString(),
          expired: d.expires <= Date.now(),
          platform: d.client,
          current: d.id === grant.device.id,
        };
      }),
    };
  }
  async refresh(req: IncomingMessage, res: ServerResponse, client: Client) {
    z.strictObject({}).parse(await jsonBody(req));
    const grant = await this.access.authorize(req, client);
    const old = grant.device;
    const value = token();
    const renewed = transaction(this.db, () => {
      grant.check();
      const now = Date.now();
      if (now >= old.renewUntil) throw denied();
      this.db
        .prepare(
          'INSERT INTO retired_credentials SELECT digest,id,renewUntil FROM managed_devices WHERE id=? AND session=?',
        )
        .run(old.id, old.session);
      const result = this.db
        .prepare(
          `UPDATE managed_devices SET session=?,digest=?,lastUsed=?,expires=? WHERE id=? AND session=? AND revoked IS NULL AND expires>? RETURNING *`,
        )
        .get(
          randomUUID(),
          digest(value),
          now,
          Math.min(old.renewUntil, now + 12 * hour),
          old.id,
          old.session,
          now,
        );
      if (!result) throw denied();
      this.revocations.enqueue(old, false);
      return enrolled.parse(result);
    });
    await this.revocations.flush(old.session);
    if (
      !this.db
        .prepare('SELECT 1 FROM managed_devices WHERE session=? AND revoked IS NULL AND expires>?')
        .get(renewed.session, Date.now())
    )
      throw denied();
    return deliver(res, renewed, value);
  }
  async remove(req: IncomingMessage, res: ServerResponse, client: Client, target?: string) {
    const changeService = target
      ? undefined
      : z
          .union([
            z.strictObject({ changeEndpoint: z.literal(true), target: z.string() }),
            z.strictObject({}),
          ])
          .parse(await jsonBody(req));
    const changing =
      changeService && 'target' in changeService
        ? choice.parse({ type: 'endpoint', target: changeService.target })
        : undefined;
    const grant =
      target || changing
        ? await this.access.authorize(req, client)
        : this.access.local(req, client);
    if (target) {
      if (target === grant.device.id)
        throw new HTTPError(409, 'Sign out to disconnect this device.');
      await this.access.reverify(req, grant, 'revoke', target);
    }
    if (changing)
      await this.access.reverify(
        req,
        grant,
        'endpoint',
        z.uuid().parse(req.headers['idempotency-key']),
        changing,
      );
    const env = grant.device.environment;
    const previous = transaction(this.db, () => {
      grant.check();
      const item = this.db
        .prepare(
          'UPDATE managed_devices SET revoked=?,digest=NULL WHERE id=? AND environment=? AND revoked IS NULL RETURNING *',
        )
        .get(Date.now(), target ?? grant.device.id, env);
      if (!item) throw new HTTPError(404, 'This device is no longer paired.');
      const d = enrolled.parse(item);
      this.db
        .prepare(
          "DELETE FROM identity_attempts WHERE (account=? AND purpose IN ('start','reconnect')) OR device=?",
        )
        .run(grant.current.subject, d.id);
      this.db.prepare('DELETE FROM retired_credentials WHERE device=?').run(d.id);
      this.revocations.enqueue(d, true);
      return d;
    });
    if (!target && client === 'web') setCookie(res, deviceCookie, '', 0);
    await this.revocations.flush(previous.session);
    return { revoked: true, confirmationPending: this.revocations.pending(previous.session) };
  }
}
