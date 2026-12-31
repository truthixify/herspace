import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canRetire, removalReceipt } from '../access/removal-receipt.js';
import { transaction } from '../storage/db.js';
import { BoxLink } from './box-link.js';
import type { AllocationLedger } from './ledger.js';
import { ProvisionError, type FlyProvisioner } from './fly.js';

const job = z.object({
  environment: z.uuid(),
  operation: z.uuid(),
  created: z.int(),
  subject: z.string(),
  result: z.string(),
  issued: z.int().nullable(),
  remote_id: z.string().nullable(),
});
const refuse = () => new ProvisionError('retirement_unconfirmed');
function claim(ledger: AllocationLedger) {
  const { db } = ledger;
  return transaction(db, () => {
    const now = Date.now();
    const next = db
      .prepare(
        `SELECT a.subject,c.*,r.issued,w.remote_id FROM managed_closures c
      JOIN allocations a USING(environment)
      LEFT JOIN service_retirements r USING(environment,operation)
      JOIN managed_removals m ON m.environment=c.environment AND m.id=c.operation
      LEFT JOIN wake_schedules w ON w.job=a.job
      WHERE a.status='closing' AND a.lease_until<=? AND r.verified IS NULL AND COALESCE(r.check_at,0)<=?
      AND c.check_at IS NULL AND json_valid(c.result) AND json_extract(c.result,'$.active')='removed'
      AND json_extract(c.result,'$.memory') IN('not-shared','verified-removed')
      AND json_extract(m.result,'$.active')='removed'
      AND json_extract(m.result,'$.memory')=json_extract(c.result,'$.memory')
      AND json_extract(m.result,'$.createdAt')=json_extract(c.result,'$.createdAt')
      ORDER BY COALESCE(r.check_at,0),c.created LIMIT 1`,
      )
      .get(now, now);
    if (!next) return;
    const candidate = job.parse(next);
    const lease = randomUUID();
    const saved = db
      .prepare(
        `INSERT INTO service_retirements(environment,operation,check_at,attempts,lease)
      VALUES(?,?,?,1,?) ON CONFLICT(environment) DO UPDATE SET check_at=excluded.check_at,
      lease=excluded.lease,attempts=attempts+1 WHERE operation=excluded.operation AND verified IS NULL`,
      )
      .run(candidate.environment, candidate.operation, now + 240000, lease);
    if (!saved.changes) throw refuse();
    return { ...candidate, lease };
  });
}
export async function retireService(ledger: AllocationLedger, fly: FlyProvisioner) {
  const current = claim(ledger);
  if (!current) return;
  const { environment, operation, subject, lease, created, result, issued, remote_id } = current;
  const { db } = ledger;
  const check = () => {
    const held = db
      .prepare(
        `SELECT 1 FROM service_retirements r JOIN managed_closures c USING(environment,operation)
      JOIN allocations a USING(environment) WHERE r.environment=? AND r.operation=? AND a.status='closing'
      AND r.lease=? AND r.check_at>? AND r.verified IS NULL AND c.result=? AND c.created=?`,
      )
      .get(environment, operation, lease, Date.now(), result, created);
    if (!held) throw refuse();
  };
  try {
    const row = ledger.lookup(subject);
    if (
      !row ||
      row.environment !== environment ||
      row.status !== 'closing' ||
      !row.sprite ||
      row.name !== 'hs-' + environment.replaceAll('-', '') ||
      !row.url ||
      row.creation !== 'identified' ||
      !canRetire(removalReceipt.parse(JSON.parse(result)), operation, created)
    )
      throw refuse();
    await fly.checkOrg(row);
    const remote = await fly.find(row);
    if (remote) {
      check();
      const wake = await fly.pauseWake(row, remote_id);
      check();
      if (wake) ledger.recordWake(row, wake);
      else
        db.prepare(
          'UPDATE wake_schedules SET enabled=0,checked=?,observation=NULL WHERE job=? AND remote_id IS ?',
        ).run(Date.now(), row.job, remote_id);
      await new BoxLink(ledger, fly).detach(row, check);
      await fly.removeClosed(row, () =>
        transaction(db, () => {
          check();
          if (
            db.prepare('SELECT 1 FROM wake_schedules WHERE job=? AND enabled=1').get(row.job) ||
            db.prepare("SELECT 1 FROM box_links WHERE job=? AND status<>'off'").get(row.job)
          )
            throw refuse();
          db.prepare(
            'UPDATE service_retirements SET issued=COALESCE(issued,?) WHERE environment=? AND lease=?',
          ).run(Date.now(), environment, lease);
        }),
      );
    } else if (issued === null) throw refuse();
    await fly.confirmAbsent(row);
    transaction(db, () => {
      check();
      const at = Date.now();
      if (
        !db
          .prepare(
            `UPDATE service_retirements SET lease=NULL,verified=?,blocked=NULL WHERE environment=?
        AND operation=? AND lease=? AND issued IS NOT NULL`,
          )
          .run(at, environment, operation, lease).changes
      )
        throw refuse();
      db.prepare(
        "UPDATE allocations SET status='closed',updated=? WHERE environment=? AND status='closing'",
      ).run(at, environment);
      db.prepare('DELETE FROM processor_inventory WHERE job=?').run(row.job);
      db.prepare('DELETE FROM box_observations WHERE job=?').run(row.job);
      db.prepare('DELETE FROM box_links WHERE job=?').run(row.job);
    });
    return { reference: row.reference, retired: true };
  } catch {
    db.prepare(
      'UPDATE service_retirements SET lease=NULL,blocked=?,check_at=? WHERE environment=? AND lease=?',
    ).run(Date.now(), Date.now() + 60000, environment, lease);
    throw refuse();
  }
}
