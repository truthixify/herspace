import { ZodError } from 'zod';
import { cadenceMinutes } from '../personal/cadence.js';
import { ownerSchema } from '../storage/version.js';
import { FlyProvisioner, privateOrigin, ProvisionError } from './fly.js';
import { AllocationLedger } from './ledger.js';
export async function advance(ledger: AllocationLedger, fly: FlyProvisioner) {
  const c = fly.config;
  let row = ledger.claim(c.HERSPACE_OWNER_IMAGE, c.HERSPACE_SPRITES_ORG, c.keyId);
  if (!row) return;
  try {
    await fly.checkOrg(row);
    let sprite = await fly.find(row);
    if (!sprite) {
      if (row.creation === 'identified') throw new ProvisionError('destination_missing', 0, true);
      if (row.creation === 'uncertain') throw new ProvisionError('allocation_unconfirmed', 60_000);
      row = ledger.issuing(row);
      try {
        sprite = await fly.create(row);
      } catch (error) {
        if (
          error instanceof ProvisionError &&
          ['provider_capacity', 'configuration_rejected', 'provision_permission'].includes(
            error.reason,
          )
        )
          row = ledger.declined(row);
        throw error;
      }
    }
    if (row.creation === 'new') throw new ProvisionError('existing_destination', 0, true);
    row = ledger.identify(row, sprite.id, privateOrigin(sprite.url));
    const usage = await fly.recordUsage(row, sprite);
    row = ledger.usage(row, usage);
    if (usage.partial) throw new ProvisionError('usage_incomplete', 60_000);
    if (usage.reached || ledger.exposure(row) >= row.reserved)
      throw new ProvisionError('budget_reached', 0, true);
    await fly.secure(row, sprite);
    ledger.assertHeld(row);
    const first = await fly.install(row);
    ledger.assertHeld(row);
    const service = await fly.register(row, sprite);
    if (first.schema !== ownerSchema || first.schema !== service.schema)
      throw new ProvisionError('schema_mismatch', 0, true);
    const confirmed = await fly.find(row);
    if (!confirmed) throw new ProvisionError('destination_missing', 0, true);
    ledger.assertHeld(row);
    const assigned = row;
    ledger.expectWake(assigned);
    const schedule = await fly.registerWake(assigned, () => ledger.assertHeld(assigned));
    ledger.recordWake(row, schedule);
    ledger.assertHeld(row);
    return ledger.ready(row);
  } catch (error) {
    const failure =
      error instanceof ProvisionError ? error : new ProvisionError('reconciliation_required');
    try {
      return ledger.fail(row, failure.reason, failure.delay, failure.hold);
    } catch {
      throw new Error('The job lease was lost. Reconcile before resuming.');
    }
  }
}

export async function retireSchedule(ledger: AllocationLedger, fly: FlyProvisioner) {
  const current = ledger.inactiveSchedule();
  if (!current) return;
  const { row, id } = current;
  await fly.checkOrg(row);
  const sprite = await fly.observe(row);
  if (!sprite) throw new ProvisionError('destination_missing');
  const after = await fly.pauseWake(row, id);
  if (after) ledger.recordWake(row, after);
  else
    ledger.db
      .prepare(
        'UPDATE wake_schedules SET checked=?,enabled=0,observation=NULL WHERE job=? AND remote_id IS ?',
      )
      .run(Date.now(), row.job, id);
  return { reference: row.reference, paused: true };
}

export async function reconcileInventory(ledger: AllocationLedger, fly: FlyProvisioner) {
  const expected = ledger.inventory();
  const resources = await fly.inventory();
  const count = resources.size;
  let verified = 0,
    unsettled = 0,
    missing = 0,
    aboveBudget = 0,
    wakeIssues = 0;
  const receipts = [];
  let incomplete = false;
  // Keep checking other assignments for spending refusals, but never publish a partial inventory.
  function unreadable(error: unknown) {
    if (
      !(error instanceof ZodError) &&
      !(
        error instanceof ProvisionError &&
        [
          'unconfirmed_isolation',
          'resource_changed',
          'resource_not_ready',
          'usage_mismatch',
          'unexpected_wake',
        ].includes(error.reason)
      )
    )
      throw error;
    incomplete = true;
    return null;
  }
  for (const row of expected) {
    if (!row.sprite || row.lease || resources.get(row.name) !== row.sprite) {
      missing++;
      continue;
    }
    const sprite = await fly.observe(row).catch(unreadable);
    if (!sprite) {
      missing++;
      continue;
    }
    // The spending refusal is authoritative even if the separate usage request fails.
    const checked =
      row.status === 'ready' && sprite.spend_limit?.reached ? ledger.holdAtProviderLimit(row) : row;
    const usage = await fly.recordUsage(checked, sprite).catch(unreadable);
    if (!usage) continue;
    const current = ledger.usage(checked, usage);
    if (usage.partial || usage.cents === null || !usage.data.estimateAt) unsettled++;
    if (usage.reached || ledger.exposure(row) >= row.reserved) aboveBudget++;
    const wake = await fly.wake(row).catch(unreadable);
    if (wake === null) continue;
    const expectedWake = ledger.db
      .prepare('SELECT remote_id FROM wake_schedules WHERE job=?')
      .get(row.job);
    const shouldRun =
      (current.status === 'ready' || current.reason === 'resuming') && row.end > Date.now();
    if (
      (wake && wake.id !== expectedWake?.remote_id) ||
      !!wake?.enabled !== shouldRun ||
      (shouldRun &&
        (!wake?.next ||
          wake.failed ||
          Date.parse(wake.next) < Date.now() - 60000 ||
          (!wake.finished &&
            row.active_at !== null &&
            row.active_at < Date.now() - 2 * cadenceMinutes * 60000) ||
          (wake.finished && Date.parse(wake.finished) < Date.now() - 2 * cadenceMinutes * 60000)))
    )
      wakeIssues++;
    if (wake && wake.id === expectedWake?.remote_id) ledger.recordWake(row, wake);
    receipts.push({
      wake: wake
        ? {
            enabled: wake.enabled,
            next: wake.next,
            scheduled: wake.scheduled,
            triggered: wake.triggered,
            finished: wake.finished,
            exit: wake.exit,
            failed: wake.failed,
            skipped: wake.skipped,
          }
        : null,
      reference: row.reference,
      reservedCents: row.reserved,
      monthlyEstimateCents: usage.cents,
      estimateAt: usage.data.estimateAt,
      usageThrough: usage.data.end,
      partial: usage.partial,
    });
    resources.delete(row.name);
    verified++;
  }
  if (incomplete) throw new ProvisionError('inventory_incomplete');
  return {
    expected: expected.length,
    observed: count,
    verified,
    unsettled,
    missing,
    aboveBudget,
    wakeIssues,
    unmatched: resources.size,
    receipts,
  };
}
