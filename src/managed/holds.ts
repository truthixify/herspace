import { z } from 'zod';
import { transaction } from '../storage/db.js';
import type { AllocationLedger } from '../provisioning/ledger.js';
import type { RoutingSettings } from './settings.js';
import { dispatch, smallResult } from './routing.js';

function unconfirmed(): never {
  throw new Error('Service pause or recovery needs confirmation.');
}
export async function deliverHold(ledger: AllocationLedger, config: RoutingSettings) {
  const db = ledger.db;
  const job = transaction(db, () => {
    const now = Date.now();
    const task = db
      .prepare(
        `SELECT s.job,s.paused,s.revision,s.attempts,a.reference FROM service_signals s JOIN allocations a USING(job)
      WHERE s.acknowledged IS NULL AND s.check_after<=? AND a.status='suspended' AND a.end>?
      ORDER BY s.check_after,s.job LIMIT 1`,
      )
      .get(now, now);
    if (!task) return;
    const row = ledger.byReference(String(task.reference));
    const paused = task.paused === 1;
    if (
      !paused &&
      (row.reason !== 'resuming' || row.partial !== 0 || ledger.exposure(row) >= row.reserved)
    ) {
      db.prepare("UPDATE allocations SET reason='budget_reached',updated=? WHERE job=?").run(
        now,
        row.job,
      );
      ledger.signal(row, true);
      return;
    }
    if (paused && row.reason === 'resuming') unconfirmed();
    const backoff = 30000 * 2 ** Math.min(Number(task.attempts), 6);
    db.prepare('UPDATE service_signals SET check_after=?,attempts=attempts+1 WHERE job=?').run(
      now + backoff,
      row.job,
    );
    return { row, command: { revision: z.int().positive().parse(task.revision), paused } };
  });
  if (!job) return;
  const { row, command } = job;
  const response = await dispatch(
    config,
    row,
    {
      method: 'POST',
      path: '/internal/hold',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(command)),
    },
    'control',
    AbortSignal.timeout(12000),
  );
  z.strictObject({
    revision: z.literal(command.revision),
    paused: z.literal(command.paused),
  }).parse(await smallResult(response));
  if (!db.isOpen) unconfirmed();
  return transaction(db, () => {
    const current = ledger.byReference(row.reference);
    if (
      current.job !== row.job ||
      current.status !== 'suspended' ||
      current.reason !== row.reason ||
      !db
        .prepare(
          'UPDATE service_signals SET acknowledged=? WHERE job=? AND revision=? AND acknowledged IS NULL',
        )
        .run(Date.now(), row.job, command.revision).changes
    )
      unconfirmed();
    if (!command.paused) {
      if (
        current.end <= Date.now() ||
        current.partial !== 0 ||
        ledger.exposure(current) >= current.reserved
      ) {
        db.prepare("UPDATE allocations SET reason='budget_reached',updated=? WHERE job=?").run(
          Date.now(),
          row.job,
        );
        ledger.signal(row, true);
        return;
      }
      if (
        !db
          .prepare('UPDATE service_holds SET recovered=? WHERE job=? AND recovered IS NULL')
          .run(Date.now(), row.job).changes
      )
        unconfirmed();
      db.prepare("UPDATE allocations SET status='ready',reason=NULL,updated=? WHERE job=?").run(
        Date.now(),
        row.job,
      );
    }
    return command;
  });
}
