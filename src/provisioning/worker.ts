import { reviewCheck } from '../qualification/intake.js';
import { recordCharge, resumeService, supportReport, suspendService } from './operations.js';
import { retireService } from './retirement.js';
import { BoxLink } from './box-link.js';
import { serveLinks } from './box-worker.js';
import { readManifest, checkConnections } from './connections.js';
import { setTimeout as pause } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { openRegistry } from '../managed/registry.js';
import { AllocationLedger } from './ledger.js';
import { FlyProvisioner, provisionSettings } from './fly.js';
import { advance, reconcileInventory, retireSchedule } from './coordinator.js';

async function run() {
  const args = process.argv.slice(2);
  const [action, reference, ...extra] = args;
  const connections = action === '--connections' || action === '--watch-connections';
  if (!connections && process.env.SPRITES_INVENTORY_TOKEN !== undefined)
    throw new Error('Reserve inventory access for connection checks.');
  if (action && reference && ['--report', '--charge', '--suspend', '--resume'].includes(action)) {
    const path = process.env.HERSPACE_ACCESS_DB_PATH;
    if (!path || !existsSync(path)) throw new Error('Use an initialized registry.');
    const db = openRegistry(path);
    try {
      if (!db.prepare('SELECT 1 FROM registry_binding WHERE id=1').get())
        throw new Error('Verify the registry assignment.');
      const ledger = new AllocationLedger(db);
      const result =
        action === '--report' && !extra.length
          ? supportReport(ledger, reference)
          : action === '--charge'
            ? recordCharge(ledger, reference, extra)
            : action === '--suspend' && extra.length === 1
              ? suspendService(ledger, reference, extra[0]!)
              : action === '--resume' && extra.length === 1
                ? await resumeService(
                    ledger,
                    new FlyProvisioner(provisionSettings(process.env)),
                    reference,
                    extra[0]!,
                  )
                : undefined;
      if (!result) throw new Error('Check operational arguments.');
      console.log(JSON.stringify(result));
    } finally {
      db.close();
    }
    return;
  }
  if (
    args.length > 1 ||
    args.some(
      (arg) =>
        !['--once', '--inventory', '--box', '--connections', '--watch-connections'].includes(arg),
    )
  )
    throw new Error('Choose a supported provisioning command.');
  const settings = provisionSettings(process.env, connections ? 'connections' : 'provision');
  if (!existsSync(settings.HERSPACE_ACCESS_DB_PATH))
    throw new Error('An initialized allocation registry is required.');
  const db = openRegistry(settings.HERSPACE_ACCESS_DB_PATH);
  try {
    if (!db.prepare('SELECT 1 FROM registry_binding WHERE id=1').get())
      throw new Error('Verify the registry assignment.');
    const ledger = new AllocationLedger(db, undefined, reviewCheck(process.env, true)),
      fly = new FlyProvisioner(settings);
    if (process.argv.includes('--inventory')) {
      const report = await reconcileInventory(ledger, fly);
      console.log(JSON.stringify(report));
      if (
        report.wakeIssues ||
        report.unsettled ||
        report.missing ||
        report.aboveBudget ||
        report.unmatched
      )
        process.exitCode = 1;
      return;
    }
    const stop = new AbortController();
    process.once('SIGTERM', () => stop.abort());
    process.once('SIGINT', () => stop.abort());
    if (args[0] === '--box') {
      const path = settings.HERSPACE_PROCESSOR_MANIFEST;
      if (!path || !readManifest(path).box) throw new Error('Use a reviewed Box registration.');
      const server = await serveLinks(
        settings.HERSPACE_ACCESS_DB_PATH,
        new BoxLink(ledger, fly, () => readManifest(path)),
      );
      await new Promise<void>((resolve) => {
        const exit = () => server.close(() => resolve());
        if (stop.signal.aborted) exit();
        else stop.signal.addEventListener('abort', exit, { once: true });
      });
      return;
    }
    if (connections) {
      if (!settings.HERSPACE_PROCESSOR_MANIFEST) throw new Error('Use an approved manifest.');
      do {
        try {
          const report = await checkConnections(
            ledger,
            fly,
            readManifest(settings.HERSPACE_PROCESSOR_MANIFEST),
          );
          console.log(JSON.stringify(report));
          if (report.issues && args[0] === '--connections') process.exitCode = 1;
        } catch {
          console.error('The approved connection inventory could not be verified.');
          if (args[0] === '--connections') process.exitCode = 1;
        }
        if (args[0] === '--connections') return;
        await pause(60000, undefined, { signal: stop.signal }).catch(() => undefined);
      } while (!stop.signal.aborted);
      return;
    }
    let nextInventory = 0;
    do {
      if (!args.length && nextInventory <= Date.now()) {
        nextInventory = Date.now() + 15 * 60000;
        try {
          if (ledger.inventory().some((row) => row.status === 'ready')) {
            const report = await reconcileInventory(ledger, fly);
            if (
              report.missing ||
              report.unsettled ||
              report.aboveBudget ||
              report.unmatched ||
              report.wakeIssues
            )
              console.error('Review service usage, assignments and scheduled work.');
          }
        } catch {
          console.error('Service usage could not be confirmed.');
        }
      }
      try {
        const retired = await retireSchedule(ledger, fly);
        if (retired) console.log(JSON.stringify(retired));
      } catch {
        console.error('An inactive schedule could not be confirmed paused.');
        if (process.argv.includes('--once')) process.exitCode = 1;
      }
      try {
        const retired = await retireService(ledger, fly);
        if (retired) console.log(JSON.stringify(retired));
      } catch {
        console.error('Service retirement is unconfirmed. Review the restricted removal register.');
        if (process.argv.includes('--once')) process.exitCode = 1;
      }
      const row = await advance(ledger, fly);
      if (row)
        console.log(
          JSON.stringify({
            reference: row.reference,
            status: row.status,
            reason: row.reason,
            usagePartial: row.partial !== 0,
          }),
        );
      else if (!process.argv.includes('--once'))
        await pause(2000, undefined, { signal: stop.signal }).catch(() => undefined);
    } while (!stop.signal.aborted && !process.argv.includes('--once'));
  } finally {
    db.close();
  }
}

if (import.meta.main)
  run().catch(() => {
    console.error(
      'Check provisioner credentials, release image and registry assignment. Reconcile any outstanding job.',
    );
    process.exitCode = 1;
  });
