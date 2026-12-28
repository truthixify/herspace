import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { RemovalLedger, type RemovalStatus, type Cleanup } from '../access/removals.js';
import { HTTPError } from '../server/http.js';
import { transaction } from '../storage/db.js';
import type { PersonalGate } from '../access/sessions.js';

const command = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('closure'),
    operation: z.uuid(),
    created: z.int().positive(),
    cleanup: z.boolean(),
  }),
  z.strictObject({ action: z.literal('receipt'), operation: z.uuid() }),
  z.strictObject({
    action: z.literal('retry'),
    operation: z.uuid(),
    confirm: z.literal(true),
    cleanup: z.boolean(),
  }),
]);
const clearTables = [
  'inbox_actions',
  'inbox_items',
  'inbox_preferences',
  'device_occurrences',
  'schedule_occurrences',
  'turn_reviews',
  'conversation_choices',
  'conversation_evidence',
  'memory_copies',
  'box_brief_parts',
  'brief_previews',
  'brief_selections',
  'appointments',
  'box_sections',
  'report_documents',
  'box_sources',
  'box_locations',
  'pattern_sources',
  'pattern_choices',
  'care_timers',
  'safety_notices',
  'audit_events',
  'preparations',
  'wake_runs',
  'wake_policy',
  'provider_jobs',
  'provider_requests',
  'provider_accounts',
  'connector_traces',
  'consent_events',
  'memory_sources',
  'write_receipts',
  'brief_sources',
  'brief_files',
  'report_reviews',
  'report_extractions',
  'entry_versions',
  'medical_records',
  'daily_logs',
  'cycle_periods',
  'relief_sessions',
  'conversations',
  'reminders',
  'pregnancies',
  'profile_setup',
  'device_schedules',
  'schedule_snapshots',
  'schedule_versions',
  'entry_sources',
  'box_exclusions',
  'derivative_cleanup',
  'exports',
  'withdrawn',
  'retired_memory',
  'suppressed',
  'suppressed_files',
];
function erase(db: DatabaseSync) {
  transaction(db, () => {
    for (const table of clearTables) db.exec('DELETE FROM ' + table);
    db.exec(`UPDATE profile SET display_name='',mode='cycle',timezone='UTC',average_cycle_length=28,average_period_length=5,
  last_period_start=NULL,lmp_date=NULL,due_date=NULL,voice_enabled=0,quiet_hours_start='22:00',quiet_hours_end='07:00',updated_at=created_at
  WHERE id='owner'`);
    for (const table of clearTables)
      if (db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get())
        throw new Error('Erasure not confirmed.');
    if (db.prepare('PRAGMA foreign_key_check').get())
      throw new Error('Storage verification failed.');
  });
  db.exec('VACUUM');
  if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy)
    throw new Error('Recovery files still in use.');
}
export class OwnerRights {
  readonly ledger: RemovalLedger;
  private erasing?: Promise<RemovalStatus>;
  constructor(
    private db: DatabaseSync,
    private gate: PersonalGate,
    cleanup: Cleanup,
  ) {
    this.ledger = new RemovalLedger(
      {
        db,
        get now() {
          return Date.now();
        },
      },
      cleanup,
    );
  }
  get environment() {
    return this.gate.environment;
  }
  async removeMemory(operation: string) {
    const prior = this.ledger.prior(this.environment, 'memory', operation, true);
    if (prior) return prior;
    const id = this.ledger.memory(this.environment, operation, this.db);
    return await this.ledger.deliver(this.environment, id);
  }
  previousEntry(operation: string, source: string, cleanup: boolean) {
    const prior = this.ledger.prior(this.environment, 'entry', operation, cleanup);
    if (!prior) return;
    if (
      !this.db
        .prepare('SELECT 1 FROM suppressed WHERE environment=? AND source=? AND receipt=?')
        .get(this.environment, source, prior.id)
    )
      throw new HTTPError(409, 'Choose a new request for this entry.');
    return prior;
  }
  private async purge(id: string, drain: () => Promise<void>) {
    if (this.erasing) return this.erasing;
    const work = async () => {
      try {
        await drain();
        await this.ledger.drain();
        erase(this.db);
        this.ledger.active(this.environment, id, true);
      } catch {
        this.ledger.active(this.environment, id, false);
      }
      return this.ledger.deliver(this.environment, id);
    };
    this.erasing = work();
    try {
      return await this.erasing;
    } finally {
      this.erasing = undefined;
    }
  }
  async control(input: unknown, drain: () => Promise<void>) {
    const cmd = command.parse(input);
    const env = this.environment;
    if (cmd.action === 'closure') {
      if (!this.gate.seal) throw new HTTPError(503, 'Closure is unavailable.');
      const id = this.ledger.closeOwner(env, cmd.operation, cmd.cleanup, cmd.created);
      this.gate.seal();
      const status = this.ledger.status(env, id);
      if (status.active === 'removed') return this.ledger.deliver(env, id);
      return this.purge(id, drain);
    }
    const status = this.ledger.receipt(env, cmd.operation);
    if (cmd.action === 'receipt') return status;
    if (status.active !== 'removed' && this.ledger.closed().some((c) => c.id === status.id)) {
      this.gate.seal?.();
      await this.purge(status.id, drain);
    }
    return await this.ledger.deliver(env, status.id, cmd.cleanup);
  }
}
