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
    if (usage.cents !== null && usage.cents >= row.reserved)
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

export async function reconcileInventory(ledger: AllocationLedger, fly: FlyProvisioner) {
  const expected = ledger.inventory();
  const resources = await fly.inventory();
  const count = resources.size;
  let verified = 0,
    unsettled = 0,
    missing = 0,
    aboveBudget = 0;
  const receipts = [];
  for (const row of expected) {
    if (!row.sprite || row.lease || resources.get(row.name) !== row.sprite) {
      missing++;
      continue;
    }
    const sprite = await fly.find(row);
    if (!sprite) {
      missing++;
      continue;
    }
    const usage = await fly.recordUsage(row, sprite);
    ledger.usage(row, usage);
    if (usage.partial || usage.cents === null || !usage.data.estimateAt) unsettled++;
    if (usage.cents !== null && usage.cents >= row.reserved) aboveBudget++;
    receipts.push({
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
  return {
    expected: expected.length,
    observed: count,
    verified,
    unsettled,
    missing,
    aboveBudget,
    unmatched: resources.size,
    receipts,
  };
}
