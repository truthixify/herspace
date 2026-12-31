import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import { scopeReceipt } from '../connectors/assignment.js';
import { digest, setCookie } from '../access/sessions.js';
import { HTTPError, jsonBody } from '../server/http.js';
import type { Allocation } from '../provisioning/ledger.js';
import type { Client } from './attempts.js';
import { choiceBytes } from './choice.js';
import { sha } from '../personal/delegation.js';
import type { DeviceSessions } from './devices.js';
import { deviceCookie, enrolled, unavailable, type DeviceAccess } from './authorization.js';
import {
  dispatch,
  smallResult,
  syncRemovalReceipts,
  verifyDestination,
  type PersonalRoutes,
} from './routing.js';

import { removalReceipt as reply, canRetire } from '../access/removal-receipt.js';

const pending = z.object({
  environment: z.uuid(),
  operation: z.uuid(),
  created: z.int(),
  cleanup: z.int(),
  result: z.string().nullable(),
  blocked: z.int().nullish(),
  verified: z.int().nullish(),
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
      service: row.verified
        ? 'retired'
        : row.blocked
          ? 'blocked'
          : canRetire(previous, row.operation, row.created)
            ? 'pending'
            : 'waiting',
      serviceAt: row.verified ? iso(row.verified) : null,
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
    service: 'waiting',
    serviceAt: null,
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
  ) {}
  private get db() {
    return this.accounts.ledger.db;
  }
  private receipt(environment: string) {
    const row = this.db
      .prepare(
        'SELECT c.*,s.blocked,s.verified FROM managed_closures c LEFT JOIN service_retirements s USING(environment,operation) WHERE environment=?',
      )
      .get(environment);
    return row ? pending.parse(row) : undefined;
  }
  private cleanupConnection(row: Allocation) {
    const item = this.db
      .prepare('SELECT receipt FROM processor_inventory WHERE job=?')
      .get(row.job);
    if (!item) return;
    const parsed = scopeReceipt.safeParse(JSON.parse(String(item.receipt)));
    if (!parsed.success) return;
    const { assignment, until, observed } = parsed.data;
    const roles = assignment.roles.filter((r) => r.role === 'pinecone');
    if (
      roles.length !== 1 ||
      assignment.job !== row.job ||
      assignment.environment !== row.environment ||
      assignment.owner !== row.owner ||
      assignment.sprite !== row.sprite ||
      until > row.end ||
      until <= Date.now() + 1000 ||
      observed > Date.now() + 5000
    )
      return;
    return { ...parsed.data, assignment: { ...assignment, roles } };
  }
  private async control(row: Allocation, data: object) {
    const c = this.accounts.routes;
    if (!c) throw unavailable();
    const authorized = 'cleanup' in data && data.cleanup === true;
    if (authorized && row.status === 'ready')
      await verifyDestination(c, row, AbortSignal.timeout(30000), this.db);
    const connection =
      authorized && row.status === 'closing' ? this.cleanupConnection(row) : undefined;
    const res = await dispatch(
      c,
      row,
      {
        method: 'POST',
        path: '/internal/rights',
        body: Buffer.from(JSON.stringify({ ...data, connection })),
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
    await syncRemovalReceipts(c, row, this.db, AbortSignal.timeout(30000));
    return result.data;
  }
  private async run(row: Allocation, job: Closure, retry = false, cleanup = false) {
    if (job.result && canRetire(reply.parse(JSON.parse(job.result)), job.operation, job.created))
      return progress(job);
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
          .prepare('UPDATE managed_closures SET result=?,check_at=? WHERE environment=?')
          .run(
            JSON.stringify(result),
            result.active === 'blocked' ? Date.now() : null,
            row.environment,
          );
      return progress({ ...job, result: JSON.stringify(result) });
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
      WHERE a.status='closing' AND (j.result IS NULL OR json_extract(j.result,'$.active')='blocked') AND j.check_at<=? ORDER BY check_at LIMIT 4`,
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
      if (
        this.db
          .prepare('SELECT 1 FROM managed_removals WHERE environment=? AND (id=? OR operation=?)')
          .get(env, operationId, digest(operationId))
      )
        throw new HTTPError(409, 'Choose a new request ID before closing.');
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
      const inventory = this.db
        .prepare('SELECT receipt FROM processor_inventory WHERE job=?')
        .get(grant.allocation.job);
      const previous = inventory && scopeReceipt.safeParse(JSON.parse(String(inventory.receipt)));
      if (previous?.success) {
        const route = previous.data.assignment.roles.find((r) => r.role === 'box');
        if (route)
          this.db
            .prepare(
              `INSERT INTO box_links VALUES(?,?,'',?,'disconnecting',?,?) ON CONFLICT(job) DO NOTHING`,
            )
            .run(grant.allocation.job, route.connection, route.version, JSON.stringify(route), now);
      }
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
      return retry && row.status === 'closing'
        ? this.run(row, closure, true, cleanup)
        : progress(closure);
    if (row.status === 'closed' || (!retry && row.status === 'closing')) {
      const stored = this.db
        .prepare(
          `SELECT result FROM managed_removals WHERE environment=? AND (id=? OR operation=?)
        ORDER BY id=? DESC LIMIT 1`,
        )
        .get(row.environment, operation, digest(operation), operation);
      if (!stored) throw unknown();
      const state = reply.parse(JSON.parse(String(stored.result)));
      return {
        ...state,
        activeOverdue:
          state.active !== 'retained' &&
          (state.activeAt ? Date.parse(state.activeAt) : Date.now()) >= Date.parse(state.activeBy),
        backups:
          state.backups === 'suppressed' && Date.now() >= Date.parse(state.backupsBy)
            ? 'expiry-unverified'
            : state.backups,
      };
    }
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
