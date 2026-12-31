import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { EventBus } from '../domain/events.js';
import { runSchedulerTick } from '../domain/scheduler.js';
import { scheduleFor } from '../domain/schedule.js';
import { transaction } from '../storage/db.js';
import { repositories } from '../storage/repositories.js';
import { fingerprint } from '../storage/preparation.js';
import { ownerSchema } from '../storage/version.js';
import { bound, type AuthoritySettings } from './authority.js';
import { openOwnerStore, type Binding } from './store.js';
import { cadenceMinutes, timeoutSeconds } from './cadence.js';

export function wakePolicy(env: NodeJS.ProcessEnv, binding: Binding, keys: AuthoritySettings) {
  if (!env.HERSPACE_WAKE_ALLOCATION && !env.HERSPACE_WAKE_RESERVE_CENTS) return;
  const job = z.uuid().parse(env.HERSPACE_WAKE_ALLOCATION);
  const reserve = z.coerce.number().int().positive().parse(env.HERSPACE_WAKE_RESERVE_CENTS);
  const assignmentFor = (authority: string, cents: number) =>
    fingerprint(job, binding.owner, binding.environment, authority, cents, cadenceMinutes);
  return {
    assignment: assignmentFor(keys.fingerprint, reserve),
    assignmentFor,
    reserve,
  };
}
type Policy = NonNullable<ReturnType<typeof wakePolicy>>;
function matches(db: DatabaseSync, policy: Policy) {
  return !!db
    .prepare(
      'SELECT 1 FROM wake_policy WHERE id=1 AND assignment=? AND interval_minutes=? AND reserve_cents=?',
    )
    .get(policy.assignment, cadenceMinutes, policy.reserve);
}
export function bindWake(db: DatabaseSync, policy: Policy, create: boolean) {
  if (create)
    db.prepare('INSERT OR IGNORE INTO wake_policy VALUES(1,?,?,?)').run(
      policy.assignment,
      cadenceMinutes,
      policy.reserve,
    );
  if (!matches(db, policy)) throw new Error('Unconfirmed wake policy.');
}

export function scheduledPreparation(
  path: string,
  binding: Binding,
  keys: AuthoritySettings,
  policy: Policy | undefined,
) {
  if (!policy) throw new Error('A funded wake policy is required.');
  const db = openOwnerStore(path, binding);
  const observed = Date.now();
  const budget = timeoutSeconds * 1000 - 5000;
  const scheduled = Math.floor(observed / (cadenceMinutes * 60000)) * cadenceMinutes * 60000;
  const id = randomUUID();
  const check = () => {
    if (
      !bound(db, keys) ||
      !matches(db, policy) ||
      Date.now() >= observed + budget ||
      db.prepare('PRAGMA user_version').get()?.user_version !== ownerSchema ||
      db
        .prepare(
          'SELECT 1 FROM closed_owner UNION ALL SELECT 1 FROM rights.service_pause WHERE paused=1',
        )
        .get()
    )
      throw new Error('Wake unavailable.');
  };
  try {
    const claimed = transaction(db, () => {
      check();
      if (!db.prepare("SELECT 1 FROM profile_setup WHERE profile_id='owner'").get()) return false;
      db.prepare(
        "UPDATE wake_runs SET state='interrupted',finished=? WHERE state='started' AND observed+budget_ms<=?",
      ).run(observed, observed);
      if (db.prepare("SELECT 1 FROM wake_runs WHERE state='started'").get()) return false;
      db.prepare(
        "INSERT INTO wake_runs(id,scheduled,observed,budget_ms,state)VALUES(?,?,?,?,'started')",
      ).run(id, scheduled, observed, budget);
      db.exec(
        'DELETE FROM wake_runs WHERE id IN (SELECT id FROM wake_runs ORDER BY observed DESC,rowid DESC LIMIT -1 OFFSET 256)',
      );
      return true;
    });
    if (!claimed) return;
    const events = new EventBus();
    const clock = () => new Date();
    const due = runSchedulerTick(clock(), db, events, 'owner', { check, run: id, clock });
    check();
    const store = repositories(db);
    const profile = store.profiles.get('owner');
    if (!profile) throw new Error('Owner unavailable.');
    scheduleFor(store, profile, clock(), events, due.length > 0, check);
    transaction(db, () => {
      check();
      db.prepare(
        "UPDATE wake_runs SET state=CASE WHEN prepared>0 THEN 'prepared' ELSE 'idle' END,finished=? WHERE id=?",
      ).run(Date.now(), id);
    });
  } catch (error) {
    db.prepare("UPDATE wake_runs SET state='failed',finished=? WHERE id=? AND state='started'").run(
      Date.now(),
      id,
    );
    throw error;
  } finally {
    db.close();
  }
}
