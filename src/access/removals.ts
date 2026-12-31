import { retireReports } from '../storage/turns.js';
import { invalidatePatterns } from '../storage/patterns.js';
import { retireAnswers } from '../storage/citations.js';
import { memoryTargets } from '../storage/memory.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import { HTTPError } from '../server/http.js';
import { digest, type AccessRegistry } from './sessions.js';

const day = 86400000;
const schema = z.object({
  id: z.uuid(),
  environment: z.uuid(),
  operation: z.string(),
  kind: z.enum(['closure', 'entry', 'memory']),
  created: z.number(),
  active: z.enum(['pending', 'removed', 'blocked', 'retained']),
  active_at: z.number().nullable(),
  memory: z.enum([
    'not-shared',
    'awaiting-approval',
    'pending',
    'processing',
    'blocked',
    ...(globalThis.__HERSPACE_DEV__ ? ['simulated-removed' as const] : []),
    'verified-removed',
  ]),
  backup_at: z.number().nullable(),
  authorized: z.number(),
});
type Request = z.infer<typeof schema>;
export type CleanupRequest = { environment: string; sourceIds: string[]; receiptId: string };
export type Cleanup = (
  request: CleanupRequest,
) => Promise<'blocked' | 'simulated-removed' | 'verified-removed'>;
export interface SourceRemoval {
  source: string;
  boxIds: string[];
  shared: boolean;
  cleanup: boolean;
}
const iso = (ms: number) => new Date(ms).toISOString();
const status = (request: Request, now: number) => ({
  id: request.id,
  createdAt: iso(request.created),
  activeBy: iso(request.created + day),
  backupsBy: iso(request.created + 30 * day),
  active: request.active,
  activeAt: request.active_at === null ? null : iso(request.active_at),
  activeOverdue:
    (request.active_at ?? now) >= request.created + day && request.active !== 'retained',
  backups:
    request.kind === 'memory'
      ? 'not-requested'
      : request.backup_at !== null
        ? 'verified-expired'
        : now >= request.created + 30 * day
          ? 'expiry-unverified'
          : 'suppressed',
  memory: request.memory,
  box: 'owner-controlled',
  downloads: 'owner-controlled',
  otherProviders: 'check-retention',
  devices: request.kind === 'memory' ? 'not-requested' : 'clear-on-contact',
});
export type RemovalStatus = ReturnType<typeof status> & {
  service?: 'waiting' | 'pending' | 'blocked' | 'retired';
  serviceAt?: string | null;
};

export function initializeRemovalStorage(db: DatabaseSync, schema: 'main' | 'rights') {
  db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.removals(
        id TEXT PRIMARY KEY,environment TEXT NOT NULL,operation TEXT NOT NULL,kind TEXT NOT NULL,created INTEGER NOT NULL,
        active TEXT NOT NULL,active_at INTEGER,memory TEXT NOT NULL,backup_at INTEGER,authorized INTEGER NOT NULL,
        UNIQUE(environment,operation)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ${schema}.suppressed(
        environment TEXT NOT NULL,source TEXT NOT NULL,receipt TEXT NOT NULL,PRIMARY KEY(environment,source)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ${schema}.suppressed_files(environment TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(environment,digest)) STRICT;
      CREATE TABLE IF NOT EXISTS ${schema}.withdrawn(environment TEXT NOT NULL,purpose TEXT NOT NULL,decision INTEGER NOT NULL,at TEXT NOT NULL,PRIMARY KEY(environment,purpose)) STRICT;
      CREATE TABLE IF NOT EXISTS ${schema}.retired_memory(environment TEXT NOT NULL,source TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(environment,source)) STRICT;
      CREATE TABLE IF NOT EXISTS ${schema}.cleanup_targets(receipt TEXT NOT NULL,source TEXT NOT NULL,PRIMARY KEY(receipt,source)) STRICT;
`);
}

export class RemovalLedger {
  private working = new Map<string, Promise<RemovalStatus>>();
  constructor(
    readonly registry: Pick<AccessRegistry, 'db' | 'now'> &
      Partial<Pick<AccessRegistry, 'disconnect'>>,
    private readonly cleanup: Cleanup,
  ) {
    if (!registry.db.prepare("SELECT 1 FROM pragma_database_list WHERE name='rights'").get())
      initializeRemovalStorage(registry.db, 'main');
    registry.db.exec("UPDATE removals SET memory='blocked' WHERE memory='processing';");
  }
  private get(environment: string, id: string) {
    const row = this.registry.db
      .prepare('SELECT * FROM removals WHERE id=? AND environment=?')
      .get(id, environment);
    if (!row) throw new HTTPError(404, 'Removal receipt unavailable.');
    return schema.parse(row);
  }
  status(environment: string, id: string) {
    return status(this.get(environment, id), this.registry.now);
  }
  receipt(environment: string, reference: string) {
    const item = this.registry.db
      .prepare(
        'SELECT id FROM removals WHERE environment=? AND (id=? OR operation=?) ORDER BY id=? DESC LIMIT 1',
      )
      .get(environment, reference, digest(reference), reference);
    if (!item) throw new HTTPError(404, 'Removal receipt unavailable.');
    return this.status(environment, String(item.id));
  }
  prior(environment: string, kind: Request['kind'], operation: string, authorized: boolean) {
    const row = this.registry.db
      .prepare('SELECT * FROM removals WHERE environment=? AND operation=?')
      .get(environment, digest(operation));
    if (!row) return null;
    const request = schema.parse(row);
    if (request.kind !== kind || request.authorized !== Number(authorized))
      throw new HTTPError(409, 'Choose a different operation ID for this action.');
    return status(request, this.registry.now);
  }
  private create(
    environment: string,
    kind: Request['kind'],
    operation: string,
    authorized: boolean,
    ids: string[],
    forcedId?: string,
    created?: number,
  ) {
    const { db } = this.registry;
    const now = created ?? this.registry.now;
    const id = forcedId ?? randomUUID();
    const memory = ids.length ? (authorized ? 'pending' : 'awaiting-approval') : 'not-shared';
    db.prepare('INSERT INTO removals VALUES(?,?,?,?,?,?,NULL,?,NULL,?)').run(
      id,
      environment,
      digest(operation),
      kind,
      now,
      kind === 'memory' ? 'retained' : 'pending',
      memory,
      Number(authorized),
    );
    const ownerDb = !!db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_copies'")
      .get();
    for (const source of ids)
      for (const remote of ownerDb ? memoryTargets(db, source) : [source]) {
        db.prepare('INSERT OR IGNORE INTO cleanup_targets VALUES(?,?)').run(id, remote);
        if (ownerDb)
          db.prepare(
            `INSERT OR IGNORE INTO cleanup_bindings
          SELECT ?,remote_id,routing FROM memory_copies WHERE profile_id='owner' AND source_id=? AND remote_id=?`,
          ).run(id, source, remote);
      }
    if (kind !== 'memory')
      db.prepare(
        "UPDATE exports SET status='expired' WHERE environment=? AND status IN ('ready','transferring')",
      ).run(environment);
    return id;
  }
  entry(environment: string, input: SourceRemoval, operation?: string) {
    const { db } = this.registry;
    const capture = () => {
      const previous = db
        .prepare('SELECT receipt FROM suppressed WHERE environment=? AND source=?')
        .get(environment, input.source);
      if (previous) return String(previous.receipt);
      const id = this.create(
        environment,
        'entry',
        operation ?? randomUUID(),
        input.cleanup,
        input.shared ? [input.source] : [],
      );
      db.prepare('INSERT INTO suppressed VALUES(?,?,?)').run(environment, input.source, id);
      for (const file of input.boxIds)
        db.prepare('INSERT OR IGNORE INTO suppressed_files VALUES(?,?)').run(
          environment,
          digest(file),
        );
      return id;
    };
    return db.isTransaction ? capture() : transaction(db, capture);
  }
  suppression(environment: string) {
    const { db } = this.registry;
    return {
      entries: db
        .prepare('SELECT source,receipt FROM suppressed WHERE environment=?')
        .all(environment)
        .map((r) => ({ id: String(r.source), receipt: String(r.receipt) })),
      files: db
        .prepare('SELECT digest FROM suppressed_files WHERE environment=?')
        .all(environment)
        .map((r) => String(r.digest)),
    };
  }
  withdrawal(environment: string, purpose: string, decision: number, at: string) {
    this.registry.db
      .prepare('INSERT OR REPLACE INTO withdrawn VALUES(?,?,?,?)')
      .run(environment, purpose, decision, at);
  }
  protect(environment: string, space: DatabaseSync) {
    protectStore(this.registry.db, environment, space);
  }
  memory(environment: string, operation: string, space: DatabaseSync) {
    const { db } = this.registry;
    const sources = sharedSources(space);
    const apply = () => {
      retireAnswers(space, 'owner');
      this.protect(environment, space);
    };
    const id = transaction(db, () => {
      const targets = space
        .prepare(
          `SELECT source_id,MAX(revision) AS version FROM (
        SELECT source_id,revision FROM memory_sources WHERE profile_id='owner'
        UNION ALL SELECT source_id,revision FROM provider_jobs WHERE profile_id='owner' AND destination='memory'
        UNION ALL SELECT source_id,revision FROM derivative_cleanup WHERE profile_id='owner' AND destination='memory'
      ) GROUP BY source_id`,
        )
        .all();
      for (const target of targets)
        db.prepare(
          `INSERT INTO retired_memory VALUES(?,?,?) ON CONFLICT(environment,source)
          DO UPDATE SET revision=MAX(revision,excluded.revision)`,
        ).run(environment, String(target.source_id), Number(target.version));
      const receipt = this.create(environment, 'memory', operation, true, sources);
      if (db === space) apply();
      return receipt;
    });
    if (db !== space) transaction(space, apply);
    return id;
  }
  closeOwner(environment: string, operation: string, authorized: boolean, at: number) {
    const prior = this.prior(environment, 'closure', operation, authorized);
    if (prior) return prior.id;
    const { db } = this.registry;
    return transaction(db, () => {
      if (this.closed().length) throw new HTTPError(409, 'This account is already closing.');
      db.prepare('INSERT OR IGNORE INTO closed_owner VALUES(1)').run();
      return this.create(
        environment,
        'closure',
        operation,
        authorized,
        sharedSources(db),
        operation,
        at,
      );
    });
  }
  closure(environment: string, operation: string, authorized: boolean, sources: string[]) {
    if (!this.registry.disconnect) throw new HTTPError(403, 'Use verified account closure.');
    const { db } = this.registry;
    const devices = db.prepare('SELECT id FROM devices WHERE environment=?').all(environment);
    const id = transaction(db, () => {
      const result = db
        .prepare("UPDATE bindings SET status='closing' WHERE environment=? AND status='ready'")
        .run(environment);
      if (!result.changes) throw new HTTPError(409, 'This account is already closing.');
      const receipt = this.create(environment, 'closure', operation, authorized, sources);
      db.prepare('DELETE FROM pairings WHERE environment=?').run(environment);
      db.prepare('DELETE FROM devices WHERE environment=?').run(environment);
      return receipt;
    });
    for (const device of devices) this.registry.disconnect(String(device.id));
    return id;
  }
  active(environment: string, id: string, complete: boolean) {
    const { db, now } = this.registry;
    const action = this.get(environment, id);
    if (action.kind === 'memory') return;
    transaction(db, () => {
      db.prepare(
        'UPDATE removals SET active=?,active_at=CASE WHEN ? THEN COALESCE(active_at,?) ELSE NULL END WHERE id=?',
      ).run(complete ? 'removed' : 'blocked', Number(complete), now, id);
      if (complete && action.kind === 'closure' && this.registry.disconnect)
        db.prepare("UPDATE bindings SET status='closed' WHERE environment=?").run(environment);
    });
  }
  closed() {
    return this.registry.db
      .prepare("SELECT id,environment FROM removals WHERE kind='closure'")
      .all()
      .map((r) => ({ environment: String(r.environment), id: String(r.id) }));
  }
  async deliver(environment: string, id: string, authorize = false, prepare?: () => Promise<void>) {
    const action = this.get(environment, id);
    const current = this.working.get(id);
    if (current) return current;
    if (
      action.memory !== 'pending' &&
      !(authorize && ['blocked', 'awaiting-approval'].includes(action.memory))
    )
      return status(action, this.registry.now);
    const { db } = this.registry;
    const ids = db
      .prepare('SELECT source FROM cleanup_targets WHERE receipt=?')
      .all(id)
      .map((r) => String(r.source));
    db.prepare("UPDATE removals SET memory='processing' WHERE id=?").run(id);
    const work = Promise.resolve()
      .then(async () => {
        await prepare?.();
        return this.cleanup({ environment, sourceIds: ids, receiptId: id });
      })
      .catch(() => 'blocked' as const)
      .then((result) => {
        transaction(db, () => {
          db.prepare('UPDATE removals SET memory=? WHERE id=?').run(result, id);
          if (result !== 'blocked') {
            if (
              db
                .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_copies'")
                .get()
            ) {
              db.prepare(
                `UPDATE memory_copies SET removed_at=? WHERE remote_id IN
                (SELECT remote_id FROM cleanup_bindings WHERE receipt=?)`,
              ).run(new Date(this.registry.now).toISOString(), id);
              db.prepare(
                `UPDATE derivative_cleanup SET status='verified-removed' WHERE destination='memory'
                AND EXISTS(SELECT 1 FROM memory_copies m WHERE m.profile_id=derivative_cleanup.profile_id AND m.source_id=derivative_cleanup.source_id
                  AND m.revision=derivative_cleanup.revision AND m.removed_at IS NOT NULL)`,
              ).run();
              db.prepare('DELETE FROM cleanup_bindings WHERE receipt=?').run(id);
            }
            db.prepare('DELETE FROM cleanup_targets WHERE receipt=?').run(id);
          }
        });
        return this.status(environment, id);
      })
      .finally(() => this.working.delete(id));
    this.working.set(id, work);
    return work;
  }
  async drain() {
    await Promise.all(this.working.values());
  }
}

export function protectStore(db: DatabaseSync, environment: string, space: DatabaseSync) {
  for (const row of db
    .prepare('SELECT purpose,decision,at FROM withdrawn WHERE environment=? ORDER BY decision')
    .all(environment)) {
    const last = space
      .prepare(
        "SELECT * FROM consent_events WHERE profile_id='owner' AND purpose=? ORDER BY id DESC LIMIT 1",
      )
      .get(String(row.purpose));
    if (!last?.granted || Number(last.id) > Number(row.decision)) continue;
    space
      .prepare(
        `INSERT INTO consent_events(id,profile_id,purpose,version,granted,destination,effective_at)
        SELECT MAX(?,COALESCE(MAX(id)+1,1)),'owner',?,?,0,?,? FROM consent_events`,
      )
      .run(
        Number(row.decision),
        String(row.purpose),
        Number(last.version),
        String(last.destination),
        String(row.at),
      );
    if (row.purpose === 'box')
      space.prepare("DELETE FROM box_locations WHERE profile_id='owner'").run();
    if (row.purpose === 'memory') {
      retireAnswers(space, 'owner');
      invalidatePatterns(space, 'owner');
    }
    if (row.purpose === 'model' || row.purpose === 'document-model') retireReports(space, 'owner');
    if (row.purpose === 'memory' || row.purpose === 'document-memory')
      space
        .prepare(
          `UPDATE provider_jobs SET status='cancelled',next_at=NULL,lease_until=NULL WHERE destination='memory'
        AND status NOT IN ('complete','cancelled') AND (document_grant_id IS NOT NULL OR ?='memory')`,
        )
        .run(row.purpose);
  }
  for (const row of db
    .prepare('SELECT source,revision FROM retired_memory WHERE environment=?')
    .all(environment)) {
    const args = [String(row.source), Number(row.revision)] as const;
    space
      .prepare(
        "DELETE FROM memory_sources WHERE profile_id='owner' AND source_id=? AND revision<=?",
      )
      .run(...args);
    space
      .prepare(
        `UPDATE provider_jobs SET status='cancelled',next_at=NULL,lease_until=NULL
        WHERE profile_id='owner' AND destination='memory' AND source_id=? AND revision<=?`,
      )
      .run(...args);
    space
      .prepare(
        `UPDATE medical_records SET pinecone_synced=0 WHERE profile_id='owner' AND id=? AND
        NOT EXISTS(SELECT 1 FROM entry_sources WHERE source_id=medical_records.id AND revision>?)`,
      )
      .run(...args);
  }
}
export function sharedSources(db: DatabaseSync) {
  return db
    .prepare(
      `SELECT source_id FROM memory_sources WHERE profile_id='owner'
      UNION SELECT source_id FROM memory_copies WHERE profile_id='owner' AND sent_at IS NOT NULL AND removed_at IS NULL
      UNION SELECT source_id FROM provider_jobs WHERE profile_id='owner' AND status IN ('uncertain','complete','sending')
      UNION SELECT source_id FROM derivative_cleanup WHERE profile_id='owner' AND destination='memory' AND status='pending'`,
    )
    .all()
    .map((r) => String(r.source_id));
}
