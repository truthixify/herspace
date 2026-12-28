import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import { setCookie } from '../access/sessions.js';
import { HTTPError, jsonBody } from '../server/http.js';
import type { Allocation } from '../provisioning/ledger.js';
import type { Client } from './attempts.js';
import { choiceBytes } from './choice.js';
import { sha } from '../personal/delegation.js';
import type { DeviceSessions } from './devices.js';
import { deviceCookie, enrolled, unavailable, type DeviceAccess } from './authorization.js';
import { dispatch, smallResult, type PersonalRoutes } from './routing.js';

const reply = z.strictObject({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  activeBy: z.iso.datetime(),
  backupsBy: z.iso.datetime(),
  activeAt: z.iso.datetime().nullable(),
  active: z.enum(['retained', 'blocked', 'pending', 'removed']),
  activeOverdue: z.boolean(),
  memory: z.enum([
    'not-shared',
    'awaiting-approval',
    'pending',
    'processing',
    'blocked',
    'verified-removed',
  ]),
  backups: z.enum(['not-requested', 'suppressed', 'expiry-unverified', 'verified-expired']),
  box: z.literal('owner-controlled'),
  downloads: z.literal('owner-controlled'),
  otherProviders: z.literal('check-retention'),
  devices: z.enum(['not-requested', 'clear-on-contact']),
});
const pending = z.object({
  environment: z.uuid(),
  operation: z.uuid(),
  created: z.int(),
  cleanup: z.int(),
  result: z.string().nullable(),
});
type Closure = z.infer<typeof pending>;
const unknown = () => new HTTPError(404, 'Removal receipt unavailable.');
const iso = (time: number) => new Date(time).toISOString();
function progress(row: Closure) {
  const now = Date.now();
  const day = 86400000;
  const previous = row.result ? reply.parse(JSON.parse(row.result)) : null;
  if (previous)
    return {
      ...previous,
      activeOverdue: (previous.activeAt ? Date.parse(previous.activeAt) : now) >= row.created + day,
      backups:
        previous.backups !== 'verified-expired' && now >= row.created + 30 * day
          ? 'expiry-unverified'
          : previous.backups,
    };
  return {
    id: row.operation,
    createdAt: iso(row.created),
    activeBy: iso(row.created + day),
    backupsBy: iso(row.created + 30 * day),
    activeAt: null,
    activeOverdue: now >= row.created + day,
    active: 'blocked',
    memory: 'unconfirmed',
    backups: now >= row.created + 30 * day ? 'expiry-unverified' : 'unconfirmed',
    box: 'owner-controlled',
    downloads: 'owner-controlled',
    otherProviders: 'check-retention',
    devices: 'clear-on-contact',
  };
}

export class ManagedRights {
  constructor(
    private accounts: DeviceAccess,
    private sessions: DeviceSessions,
    private routes: PersonalRoutes,
  ) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS managed_closures(
     environment TEXT PRIMARY KEY REFERENCES allocations(environment),operation TEXT UNIQUE NOT NULL,
     created INTEGER NOT NULL,cleanup INTEGER NOT NULL,result TEXT,check_at INTEGER,attempts INTEGER NOT NULL DEFAULT 0
   ) STRICT;`);
  }
  private get db() {
    return this.accounts.ledger.db;
  }
  private receipt(environment: string) {
    const row = this.db
      .prepare('SELECT * FROM managed_closures WHERE environment=?')
      .get(environment);
    return row ? pending.parse(row) : undefined;
  }
  private async control(row: Allocation, data: object) {
    const c = this.accounts.routes;
    if (!c) throw unavailable();
    const res = await dispatch(
      c,
      row,
      {
        method: 'POST',
        path: '/internal/rights',
        body: Buffer.from(JSON.stringify(data)),
        headers: { 'content-type': 'application/json' },
      },
      'control',
      AbortSignal.timeout(30000),
    ).catch(() => {
      throw unavailable();
    });
    if (res.status === 404) {
      await res.body?.cancel();
      throw unknown();
    }
    const result = reply.safeParse(await smallResult(res));
    if (!result.success) throw unavailable();
    return result.data;
  }
  private async run(row: Allocation, job: Closure, retry = false, cleanup = false) {
    if (
      !this.db
        .prepare(
          `UPDATE managed_closures SET check_at=?,attempts=attempts+1 WHERE environment=?
        AND (check_at IS NULL OR check_at<=?)`,
        )
        .run(Date.now() + 60000, row.environment, Date.now()).changes
    )
      return progress(job);
    try {
      const result = await this.control(
        row,
        retry && job.result
          ? { action: 'retry', operation: job.operation, confirm: true, cleanup }
          : {
              action: 'closure',
              operation: job.operation,
              cleanup: !!job.cleanup,
              created: job.created,
            },
      );
      if (
        result.id !== job.operation ||
        Date.parse(result.createdAt) !== job.created ||
        result.active === 'retained'
      )
        throw unavailable();
      if (this.db.isOpen)
        this.db
          .prepare('UPDATE managed_closures SET result=?,check_at=NULL WHERE environment=?')
          .run(JSON.stringify(result), row.environment);
      return result;
    } catch {
      if (this.db.isOpen)
        this.db
          .prepare('UPDATE managed_closures SET check_at=? WHERE environment=?')
          .run(Date.now(), row.environment);
      return progress(job);
    }
  }
  async reconcile() {
    const due = this.db
      .prepare(
        `SELECT a.subject,j.* FROM managed_closures j JOIN allocations a USING(environment)
      WHERE a.status='closing' AND j.result IS NULL AND j.check_at<=? ORDER BY check_at LIMIT 4`,
      )
      .all(Date.now());
    for (const job of due) {
      if (!this.db.isOpen) return;
      const row = this.accounts.ledger.lookup(String(job.subject));
      if (row && row.environment === job.environment) await this.run(row, pending.parse(job));
    }
  }
  async close(req: IncomingMessage, res: ServerResponse, client: Client) {
    const grant = await this.accounts.authorize(req, client);
    const { operationId, cleanup } = z
      .strictObject({ operationId: z.uuid(), confirm: z.literal(true), cleanup: z.boolean() })
      .parse(await jsonBody(req));
    if (operationId !== req.headers['idempotency-key'])
      throw new HTTPError(409, 'Choose the original request ID.');
    await this.accounts.reverify(req, grant, 'closure', operationId, { type: 'closure', cleanup });
    const env = grant.device.environment;
    const revoked = transaction(this.db, () => {
      grant.check();
      const now = Date.now();
      if (
        !this.db
          .prepare(
            "UPDATE allocations SET status='closing',updated=? WHERE environment=? AND status='ready'",
          )
          .run(now, env).changes
      )
        throw unavailable();
      this.db
        .prepare(
          'INSERT INTO managed_closures(environment,operation,cleanup,created,check_at)VALUES(?,?,?,?,?)',
        )
        .run(env, operationId, Number(cleanup), now, now);
      this.db
        .prepare('DELETE FROM identity_attempts WHERE account=? OR expected=?')
        .run(grant.current.subject, grant.current.subject);
      this.db.prepare('DELETE FROM managed_pairings WHERE environment=?').run(env);
      this.db
        .prepare(
          'DELETE FROM retired_credentials WHERE device IN(SELECT id FROM managed_devices WHERE environment=?)',
        )
        .run(env);
      const entries = this.db
        .prepare(
          'UPDATE managed_devices SET revoked=?,digest=NULL WHERE environment=? AND revoked IS NULL RETURNING *',
        )
        .all(now, env)
        .map((row) => enrolled.parse(row));
      for (const d of entries) this.sessions.revocations.enqueue(d, true);
      return entries;
    });
    for (const d of revoked) this.routes.disconnect(d.session);
    if (client === 'web') setCookie(res, deviceCookie, '', 0);
    const row = this.accounts.ledger.lookup(grant.current.subject)!;
    const [receipt] = await Promise.all([
      this.run(row, this.receipt(env)!),
      this.sessions.revocations.flush().catch(() => undefined),
    ]);
    return receipt;
  }
  async lookup(req: IncomingMessage, client: Client, operation: string, retry: boolean) {
    const proof = req.headers['x-herspace-verification'];
    if (typeof proof !== 'string' || !z.uuid().safeParse(operation).success) throw unknown();
    const cleanup =
      retry &&
      z
        .strictObject({ confirm: z.literal(true), cleanup: z.boolean().default(false) })
        .parse(await jsonBody(req)).cleanup;
    const commitment = cleanup
      ? sha(choiceBytes(operation, { type: 'retry', cleanup: true }))
      : undefined;
    const scope =
      req.headers['x-herspace-device'] !== undefined ||
      req.headers['x-herspace-scope'] !== undefined;
    const grant = scope ? await this.accounts.authorize(req, client) : undefined;
    const check = (consume: boolean) =>
      this.accounts.attempts.proof(
        client,
        proof,
        retry ? 'retry' : 'receipt',
        operation,
        grant?.current,
        consume,
        commitment,
      );
    const original = check(false);
    await this.accounts.confirm(original.identity);
    grant?.check();
    if (check(true).attempt !== original.attempt) throw unknown();
    const row = this.accounts.ledger.lookup(original.subject);
    if (!row || !['ready', 'closing', 'closed'].includes(row.status)) throw unknown();
    const closure = this.receipt(row.environment);
    if (closure?.operation === operation)
      return retry ? this.run(row, closure, true, cleanup) : progress(closure);
    const result = await this.control(
      row,
      retry
        ? { action: 'retry', operation, confirm: true, cleanup }
        : { action: 'receipt', operation },
    );
    grant?.check();
    return result;
  }
}
