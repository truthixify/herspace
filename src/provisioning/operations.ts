import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import type { AllocationLedger, Allocation } from './ledger.js';
import type { FlyProvisioner } from './fly.js';

const provider = z.enum([
  'fly-runtime',
  'fly-storage',
  'access',
  'workos',
  'deepgram',
  'pinecone',
  'box',
  'openai',
  'anthropic',
  'google-gemini',
  'openrouter',
  'apns',
  'fcm',
]);
const charge = z.tuple([
  z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  provider,
  z.string().regex(/^(0|[1-9]\d{0,8})$/),
  z.string().regex(/^[a-f0-9]{64}$/),
]);
function unavailable(): never {
  throw new Error('Check the assignment, incident and funding before continuing.');
}

export function recordCharge(ledger: AllocationLedger, reference: string, args: string[]) {
  const [month, source, cents, evidence] = charge.parse(args);
  return transaction(ledger.db, () => {
    const row = ledger.byReference(reference);
    if (
      !row.reserved ||
      !row.sprite ||
      month < new Date(row.created).toISOString().slice(0, 7) ||
      month > new Date().toISOString().slice(0, 7)
    )
      unavailable();
    const fields = [row.job, month, source, Number(cents), evidence];
    ledger.db
      .prepare('INSERT INTO service_charges VALUES(?,?,?,?,?,?) ON CONFLICT(evidence) DO NOTHING')
      .run(...fields, Date.now());
    if (
      !ledger.db
        .prepare(
          'SELECT 1 FROM service_charges WHERE job=? AND month=? AND provider=? AND cents=? AND evidence=?',
        )
        .get(...fields)
    )
      unavailable();
    if (ledger.exposure(row) >= row.reserved && row.status === 'ready')
      ledger.hold(row, 'budget_reached', randomUUID());
    return supportReport(ledger, reference);
  });
}
const amount = z.number().nonnegative();
const usage = z.object({
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  estimateAt: z.iso.datetime({ offset: true }).nullable(),
  estimatedMonth: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional(),
  usage: z.array(
    z.object({
      cpu_time_sec: amount,
      reserved_memory_byte_sec: amount,
      storage_byte_sec: amount,
      hot_storage_byte_sec: amount,
      network_ingress_bytes: amount,
      network_egress_bytes: amount,
    }),
  ),
});
function totals(raw: string) {
  const read = usage.safeParse(JSON.parse(raw));
  if (!read.success) return null;
  const { start, end, estimateAt, usage: buckets } = read.data;
  return {
    start,
    end,
    estimateAt,
    estimateMonth: read.data.estimatedMonth ?? start.slice(0, 7),
    cpuSeconds: buckets.reduce((n, b) => n + b.cpu_time_sec, 0),
    memoryByteSeconds: buckets.reduce((n, b) => n + b.reserved_memory_byte_sec, 0),
    diskByteSeconds: buckets.reduce((n, b) => n + b.storage_byte_sec, 0),
    hotDiskByteSeconds: buckets.reduce((n, b) => n + b.hot_storage_byte_sec, 0),
    ingressBytes: buckets.reduce((n, b) => n + b.network_ingress_bytes, 0),
    egressBytes: buckets.reduce((n, b) => n + b.network_egress_bytes, 0),
  };
}
export function supportReport(ledger: AllocationLedger, reference: string) {
  const row = ledger.byReference(reference);
  const db = ledger.db;
  const charges = db
    .prepare(
      'SELECT month,provider,SUM(cents) cents FROM service_charges WHERE job=? GROUP BY month,provider ORDER BY month,provider',
    )
    .all(row.job)
    .map((r) => ({
      month: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .parse(r.month),
      provider: provider.parse(r.provider),
      cents: z.int().nonnegative().parse(r.cents),
    }));
  const history = db
    .prepare(
      'SELECT checked,partial,estimated_cents,usage_json FROM allocation_usage WHERE job=? ORDER BY period DESC LIMIT 24',
    )
    .all(row.job)
    .map((r) => ({
      checked: r.checked,
      partial: r.partial !== 0,
      estimateCents: r.estimated_cents,
      totals: totals(String(r.usage_json)),
    }));
  const pending = db
    .prepare('SELECT incident,opened,reason FROM service_holds WHERE job=? AND recovered IS NULL')
    .get(row.job);
  const signal = db
    .prepare('SELECT acknowledged,paused,attempts FROM service_signals WHERE job=?')
    .get(row.job);
  const wake = db.prepare('SELECT enabled,checked FROM wake_schedules WHERE job=?').get(row.job);
  return {
    reference: row.reference,
    status: row.status,
    reservedCents: row.reserved,
    knownExposureCents: ledger.exposure(row),
    estimateConfirmed:
      !!history[0]?.totals?.estimateAt && !history[0].partial && history[0].estimateCents !== null,
    provisioningRetries: row.retries,
    history,
    charges,
    hold: pending
      ? {
          incident: z.uuid().parse(pending.incident),
          opened: pending.opened,
          reason: z.enum(['incident', 'provider_limit', 'budget_reached']).parse(pending.reason),
        }
      : null,
    background: signal
      ? {
          paused: signal.paused === 1,
          acknowledged: signal.acknowledged,
          attempts: signal.attempts,
        }
      : null,
    schedule: wake ? { checked: wake.checked, enabled: wake.enabled === 1 } : null,
  };
}
export function suspendService(ledger: AllocationLedger, reference: string, incident: string) {
  return transaction(ledger.db, () => {
    const row = ledger.byReference(reference);
    if (
      row.status === 'suspended' &&
      ledger.db
        .prepare(
          "SELECT 1 FROM service_holds WHERE job=? AND incident=? AND reason='incident' AND recovered IS NULL",
        )
        .get(row.job, incident)
    )
      return supportReport(ledger, reference);
    ledger.hold(row, 'incident', incident);
    const db = ledger.db;
    if (
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_devices'").get()
    ) {
      db.prepare('DELETE FROM identity_attempts WHERE account=? OR expected=?').run(
        row.subject,
        row.subject,
      );
      db.prepare(
        'DELETE FROM retired_credentials WHERE device IN(SELECT id FROM managed_devices WHERE environment=?)',
      ).run(row.environment);
      const now = Date.now();
      for (const destination of ['owner', 'identity']) {
        db.prepare(
          `INSERT OR IGNORE INTO session_revocations(session,device,destination,due,until)
          SELECT session,id,?,?,CASE WHEN ?='owner' THEN expires+60000 END FROM managed_devices WHERE environment=? AND revoked IS NULL`,
        ).run(destination, now, destination, row.environment);
      }
      db.prepare(
        'UPDATE managed_devices SET revoked=?,digest=NULL WHERE environment=? AND revoked IS NULL',
      ).run(now, row.environment);
    }
    return supportReport(ledger, reference);
  });
}
function funded(ledger: AllocationLedger, reference: string, incident: string) {
  const row = ledger.byReference(reference);
  if (
    row.status !== 'suspended' ||
    row.reason === 'resuming' ||
    !ledger.db
      .prepare(
        'SELECT 1 FROM service_signals WHERE job=? AND paused=1 AND acknowledged IS NOT NULL',
      )
      .get(row.job) ||
    !row.active_at ||
    row.creation !== 'identified' ||
    row.end <= Date.now() ||
    row.start > Date.now() ||
    ledger.exposure(row) >= row.reserved ||
    !ledger.db
      .prepare('SELECT 1 FROM service_holds WHERE job=? AND incident=? AND recovered IS NULL')
      .get(row.job, z.uuid().parse(incident))
  )
    unavailable();
  return row;
}
function wakeId(ledger: AllocationLedger, row: Allocation) {
  const id = ledger.db
    .prepare('SELECT remote_id FROM wake_schedules WHERE job=?')
    .get(row.job)?.remote_id;
  if (typeof id !== 'string' || !id) unavailable();
  return id;
}
export async function resumeService(
  ledger: AllocationLedger,
  fly: FlyProvisioner,
  reference: string,
  incident: string,
) {
  const row = funded(ledger, reference, incident);
  const id = wakeId(ledger, row);
  if (row.lease) unavailable();
  await fly.checkOrg(row);
  const found = await fly.find(row);
  if (
    !found ||
    found.status === 'suspended' ||
    (fly.config.HERSPACE_SPRITE_MONTHLY_CENTS &&
      found.spend_limit?.amount_cents !== fly.config.HERSPACE_SPRITE_MONTHLY_CENTS)
  )
    unavailable();
  const measured = await fly.recordUsage(row, found);
  ledger.usage(row, measured);
  const estimate = measured.data.estimateAt && Date.parse(measured.data.estimateAt);
  if (
    measured.partial ||
    measured.reached ||
    measured.cents === null ||
    !estimate ||
    estimate > Date.now() ||
    estimate < Date.now() - 3600000
  )
    unavailable();
  await fly.assertPolicy(row);
  const check = () => {
    const current = funded(ledger, reference, incident);
    if (
      current.job !== row.job ||
      current.partial !== 0 ||
      current.lease ||
      wakeId(ledger, row) !== id
    )
      unavailable();
  };
  const db = ledger.db;
  // Keep a lost enablement acknowledgement eligible for a compensating pause.
  transaction(db, () => {
    check();
    const now = Date.now();
    if (
      !db
        .prepare(
          'INSERT INTO wake_recovery(job,until) SELECT job,? FROM wake_schedules WHERE job=? AND enabled=0 AND check_after<=?',
        )
        .run(now + 120000, row.job, now).changes
    )
      unavailable();
  });
  try {
    const wake = await fly.resumeWake(row, id, check);
    return transaction(db, () => {
      check();
      if (
        !db.prepare('DELETE FROM wake_recovery WHERE job=? AND until>?').run(row.job, Date.now())
          .changes
      )
        unavailable();
      ledger.recordWake(row, wake);
      db.prepare("UPDATE allocations SET reason='resuming',updated=? WHERE job=?").run(
        Date.now(),
        row.job,
      );
      ledger.signal(row, false);
      return supportReport(ledger, reference);
    });
  } catch (error) {
    db.prepare('UPDATE wake_recovery SET until=0 WHERE job=?').run(row.job);
    throw error;
  }
}
