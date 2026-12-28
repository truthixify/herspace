import type { DatabaseSync } from 'node:sqlite';
import type { DeviceActivity } from '../domain/inbox.js';

export function latestActivity(db: DatabaseSync, environment: string): DeviceActivity | undefined {
  const row = db
    .prepare(
      `SELECT count(*)+count(revoked) AS revision,max(coalesce(revoked,issued)) AS at
 FROM managed_devices WHERE environment=?`,
    )
    .get(environment);
  if (!row?.at || Number(row.revision) < 2) return;
  return { revision: Number(row.revision), at: Number(row.at) };
}
