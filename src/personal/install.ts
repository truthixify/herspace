import { bindWake, type wakePolicy } from './wake.js';
import { bound, installAuthority, type AuthoritySettings } from './authority.js';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { Config } from '../config.js';
import { initializeOwnerStore, openOwnerStore, type Binding } from './store.js';

export function verifyFreshStore(
  config: Config,
  binding: Binding,
  create: boolean,
  keys: AuthoritySettings,
  wake?: ReturnType<typeof wakePolicy>,
) {
  const path = config.HERSPACE_DB_PATH;
  if (create && !existsSync(path)) initializeOwnerStore(path, binding);
  const db = openOwnerStore(path, binding);
  try {
    const empty = !db
      .prepare(
        `SELECT 1 FROM profile WHERE id='owner' AND (
  display_name<>'' OR last_period_start IS NOT NULL OR due_date IS NOT NULL OR lmp_date IS NOT NULL
  OR EXISTS(SELECT 1 FROM daily_logs) OR EXISTS(SELECT 1 FROM medical_records)
  OR EXISTS(SELECT 1 FROM relief_sessions) OR EXISTS(SELECT 1 FROM pregnancies)
  OR EXISTS(SELECT 1 FROM cycle_periods) OR EXISTS(SELECT 1 FROM conversations)
  OR EXISTS(SELECT 1 FROM consent_events) OR EXISTS(SELECT 1 FROM profile_setup)
  OR EXISTS(SELECT 1 FROM provider_jobs) OR EXISTS(SELECT 1 FROM reminders)
  OR EXISTS(SELECT 1 FROM entry_sources) OR EXISTS(SELECT 1 FROM write_receipts))`,
      )
      .get();
    if (
      !empty ||
      (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='closed_owner'").get() &&
        db.prepare('SELECT 1 FROM closed_owner').get()) ||
      db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()
    )
      throw new Error('Private storage must be empty and healthy.');
    if (create) installAuthority(db, keys);
    if (wake) bindWake(db, wake, create);
    if (!bound(db, keys)) throw new Error('Invalid service assignment.');
    const schema = z.int().positive().parse(db.prepare('PRAGMA user_version').get()?.user_version);
    return { ...binding, schema, private: true, empty };
  } finally {
    db.close();
  }
}
export async function checkRuntime(
  config: Config,
  binding: Binding,
  schema: number,
  update: string | undefined,
) {
  const response = await fetch('http://127.0.0.1:' + config.PORT + '/internal/ready', {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Private runtime unavailable.');
  const expected = z.strictObject({
    owner: z.literal(binding.owner),
    environment: z.literal(binding.environment),
    private: z.literal(true),
    schema: z.literal(schema),
    update: update ? z.literal(update) : z.never().optional(),
    ready: z.literal(true),
  });
  return expected.parse(await response.json()).ready;
}
