import { existsSync } from 'node:fs';
import { interval, meterReport } from '../personal/meters.js';
import { AllocationLedger } from '../provisioning/ledger.js';
import { openRegistry } from './registry.js';
import { dispatch, smallResult } from './routing.js';
import { routingSettings, type RoutingSettings } from './settings.js';

export async function serviceUsage(
  ledger: AllocationLedger,
  config: RoutingSettings,
  reference: string,
  from: string,
  through: string,
) {
  const range = interval.parse({ from, through });
  const row = ledger.byReference(reference);
  const response = await dispatch(
    config,
    row,
    {
      method: 'POST',
      path: '/internal/usage',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(range)),
    },
    'control',
    AbortSignal.timeout(15000),
  );
  const result = meterReport.parse(await smallResult(response, 8192));
  const current = ledger.byReference(reference);
  if (
    current.job !== row.job ||
    current.status !== 'ready' ||
    current.end <= Date.now() ||
    current.partial !== 0 ||
    result.interval.from !== from ||
    result.interval.through !== through ||
    Date.parse(result.since) > Date.parse(result.observed) ||
    Math.abs(Date.parse(result.observed) - Date.now()) > 60000
  )
    throw new Error('Unconfirmed measurement.');
  return { reference: row.reference, ...result };
}

export async function measure(args: string[], env: NodeJS.ProcessEnv) {
  const settings = routingSettings(env);
  const path = env.HERSPACE_ACCESS_DB_PATH;
  if (args.length !== 3 || !settings || !path || !existsSync(path))
    throw new Error('Review the measurement settings.');
  const db = openRegistry(path);
  try {
    if (!db.prepare('SELECT 1 FROM registry_binding WHERE id=1').get())
      throw new Error('Unassigned registry.');
    return await serviceUsage(new AllocationLedger(db), settings, args[0]!, args[1]!, args[2]!);
  } finally {
    db.close();
  }
}
