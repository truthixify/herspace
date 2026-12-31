import { setTimeout as pause } from 'node:timers/promises';
import { authKit } from '../managed/authkit.js';
import { Attempts } from '../managed/attempts.js';
import { DeviceAccess } from '../managed/authorization.js';
import { openRegistry } from '../managed/registry.js';
import { managedSettings } from '../managed/settings.js';
import { AllocationLedger } from '../provisioning/ledger.js';
import { configureProviders } from './config.js';
import { Dispatcher } from './dispatch.js';

async function main() {
  const settings = managedSettings(process.env);
  if (!settings.pushKey || !settings.routes || process.argv.length !== 2)
    throw new Error('Configure private delivery.');
  const providers = configureProviders(process.env);
  const db = openRegistry(settings.HERSPACE_ACCESS_DB_PATH);
  let worker: Dispatcher | undefined;
  const stop = new AbortController();
  const finish = () => stop.abort();
  let heartbeat: NodeJS.Timeout | undefined;
  try {
    const provider = authKit(settings);
    const ledger = new AllocationLedger(db, settings.offer, settings.intake);
    const attempts = new Attempts(db, settings, provider);
    const accounts = new DeviceAccess(ledger, attempts, provider, settings.routes);
    worker = new Dispatcher(accounts, settings.pushKey, providers);
    for (const name of ['SIGINT', 'SIGTERM']) process.once(name, finish);
    heartbeat = setInterval(() => {
      try {
        worker?.ready();
      } catch {
        process.exitCode = 1;
        finish();
      }
    }, 30000);
    console.log('Private delivery worker is running.');
    while (!stop.signal.aborted) {
      if (!(await worker.work(stop.signal)))
        await pause(2000, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  } finally {
    clearInterval(heartbeat);
    worker?.close();
    db.close();
  }
}
if (import.meta.main)
  main().catch(() => {
    console.error('Check private dispatch settings, delivery credentials and registry access.');
    process.exitCode = 1;
  });
