import { exportContents, type ExportFormat } from './exports.js';
import { sharedSources, type Cleanup, type RemovalLedger } from './removals.js';
import { repositories } from '../storage/repositories.js';
import { excludedBox, findSource } from '../storage/history.js';
import { removeSource } from '../server/history.js';
import { SpritesConnectorClient } from '../connectors/gateway.js';
import { PineconeMemoryClient } from '../connectors/pinecone.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadConfig } from '../config.js';
import { ensureProfile } from '../demo/personas.js';
import { createApp } from '../server/app.js';
import { HTTPError } from '../server/http.js';
import { openDatabase, transaction } from '../storage/db.js';
import type { Authority, Binding, PersonalGate } from './sessions.js';

export interface Environments {
  prepare: (environment: string) => Promise<'ready' | 'pending' | 'unavailable'>;
  forward: (
    environment: string,
    req: IncomingMessage,
    res: ServerResponse,
    authority: Authority | 'scheduler',
  ) => Promise<void>;
  exportFile?: (environment: string, format: ExportFormat) => Buffer;
  removeDerivatives?: (environment: string, operation: string) => string;
  shared?: (environment: string) => string[];
  eraseActive?: (environment: string) => Promise<void>;
  cleanup?: Cleanup;
  revokeSchedule?: (environment: string, id: string) => void;
  close: () => Promise<void>;
}

type Isolated = { db: ReturnType<typeof openDatabase>; app: ReturnType<typeof createApp> };

export class LocalEnvironments implements Environments {
  private active = new Map<string, Isolated>();
  private grants = new WeakMap<IncomingMessage, Authority | 'scheduler'>();
  constructor(
    readonly directory: string,
    readonly clock: () => Date,
    readonly removals?: RemovalLedger,
  ) {}
  private open(environment: string, initializing = false) {
    if (!/^[a-f0-9-]{36}$/.test(environment)) throw new Error('Invalid private destination.');
    const existing = this.active.get(environment);
    if (existing) return existing;
    const path = join(this.directory, environment + '.db');
    if (!initializing && !existsSync(path))
      throw new HTTPError(503, 'Your space needs recovery. Retry after service is restored.');
    const db = openDatabase(path);
    try {
      if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
        throw new Error('Storage check failed.');
      transaction(db, () => {
        db.exec(
          'CREATE TABLE IF NOT EXISTS destination (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL) STRICT',
        );
        const marker = db.prepare('SELECT binding FROM destination WHERE id=1').get();
        if (!marker && initializing && !db.prepare('SELECT id FROM profile LIMIT 1').get()) {
          db.prepare('INSERT INTO destination VALUES(1,?)').run(environment);
        } else if (marker?.binding !== environment)
          throw new HTTPError(503, 'Private destination could not be confirmed.');
      });
      if (!initializing && !db.prepare("SELECT id FROM profile WHERE id='owner'").get())
        throw new Error('Owner storage unavailable.');
      if (initializing) ensureProfile(db, 'owner', this.clock());
      const removals = this.removals;
      if (removals) {
        const { entries, files } = removals.suppression(environment);
        const store = repositories(db);
        transaction(db, () => {
          removals.protect(environment, db);
          for (const digest of files)
            db.prepare("INSERT OR IGNORE INTO box_exclusions VALUES('owner',?)").run(digest);
          const removed = new Set(entries.map((entry) => entry.id));
          for (const report of store.records.list({ profile_id: 'owner' }))
            if (excludedBox(db, 'owner', report.box_file_id)) removed.add(report.id);
          for (const id of removed) {
            const source = findSource(db, 'owner', id);
            if (!source) continue;
            db.prepare(
              "UPDATE brief_files SET destination='failed' WHERE profile_id='owner' AND source_id=? AND destination='sending'",
            ).run(id);
            removeSource(
              { store, db, profile: store.profiles.get('owner')!, now: this.clock() },
              source,
            );
          }
          db.prepare(
            "UPDATE brief_files SET destination='failed' WHERE destination='sending'",
          ).run();
        });
        for (const entry of entries) removals.active(environment, entry.receipt, true);
      }
      const gate: PersonalGate = {
        active: removals
          ? () =>
              !!removals.registry.db
                .prepare("SELECT 1 FROM bindings WHERE environment=? AND status='ready'")
                .get(environment)
          : undefined,
        withdrawn: (purpose, id, at) => removals?.withdrawal(environment, purpose, id, at),
        synthetic: true,
        environment,
        authorize: (req) => {
          const grant = this.grants.get(req);
          if (!grant || grant === 'scheduler' || grant.environment !== environment)
            throw new HTTPError(401, 'Sign in with your paired device.');
          return grant;
        },
        scheduler: (req) => this.grants.get(req) === 'scheduler',
      };
      const config = loadConfig({
        HERSPACE_SURFACE: 'personal',
        HERSPACE_BOX_CONN_ID: 'example-' + environment,
        HERSPACE_DB_PATH: path,
        HERSPACE_BIND_HOST: '127.0.0.1',
        HERSPACE_DEMO_MODE: 'false',
      });
      const app = createApp({
        db,
        config,
        clock: this.clock,
        env: {},
        gate,
        removalLedger: this.removals,
      });
      const result = { db, app };
      this.active.set(environment, result);
      return result;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  async prepare(environment: string): Promise<'ready'> {
    this.open(environment, true);
    return 'ready';
  }
  async forward(
    environment: string,
    req: IncomingMessage,
    res: ServerResponse,
    grant: Authority | 'scheduler',
  ) {
    const target = this.open(environment);
    this.grants.set(req, grant);
    try {
      await target.app.handle(req, res);
    } finally {
      this.grants.delete(req);
    }
  }
  exportFile(environment: string, format: ExportFormat) {
    return exportContents(this.open(environment).db, format, this.clock());
  }
  removeDerivatives(environment: string, operation: string) {
    if (!this.removals) throw new HTTPError(503, 'Removal status is unavailable.');
    return this.removals.memory(environment, operation, this.open(environment).db);
  }
  shared(environment: string) {
    return sharedSources(this.open(environment).db);
  }
  cleanup: Cleanup = async ({ environment, sourceIds }) => {
    const space = this.active.get(environment);
    if (space) {
      const status = await space.app.removeMemory(environment, sourceIds);
      if (status !== 'blocked')
        transaction(space.db, () => {
          for (const id of sourceIds) {
            space.db
              .prepare("DELETE FROM memory_sources WHERE profile_id='owner' AND source_id=?")
              .run(id);
            space.db
              .prepare(
                "UPDATE medical_records SET pinecone_synced=0 WHERE profile_id='owner' AND id=?",
              )
              .run(id);
            space.db
              .prepare(
                "UPDATE derivative_cleanup SET status='complete' WHERE profile_id='owner' AND source_id=?",
              )
              .run(id);
          }
        });
      return status;
    }
    const transient = openDatabase(':memory:');
    try {
      const gateway = new SpritesConnectorClient(
        loadConfig({ HERSPACE_CONNECTOR_MODE: 'preview' }),
        transient,
      );
      const memory = new PineconeMemoryClient(gateway, environment);
      return await memory.removeAuthorizedSources(gateway, environment, sourceIds);
    } finally {
      transient.close();
    }
  };
  async eraseActive(environment: string) {
    if (
      !/^[a-f0-9-]{36}$/.test(environment) ||
      !this.removals?.closed().some((r) => r.environment === environment)
    )
      throw new HTTPError(403, 'Account closure is required.');
    const path = join(this.directory, environment + '.db');
    const space = this.active.get(environment);
    if (!space && !existsSync(path)) return;
    this.active.delete(environment);
    if (space) await space.app.close();
    const db = space?.db ?? openDatabase(path);
    try {
      if (db.prepare('SELECT binding FROM destination WHERE id=1').get()?.binding !== environment)
        throw new Error('Storage unavailable.');
      transaction(db, () => {
        for (const table of [
          'connector_traces',
          'consent_events',
          'memory_sources',
          'provider_accounts',
          'provider_jobs',
          'provider_requests',
          'write_receipts',
          'entry_sources',
          'medical_records',
          'daily_logs',
          'relief_sessions',
          'cycle_periods',
          'conversations',
          'reminders',
          'profile',
        ]) {
          db.exec('DELETE FROM ' + table);
        }
      });
      db.exec('VACUUM');
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (checkpoint?.busy) throw new Error('Recovery files still in use.');
    } finally {
      db.close();
    }
  }
  revokeSchedule(environment: string, id: string) {
    if (!this.active.has(environment) && !existsSync(join(this.directory, environment + '.db')))
      return;
    const space = this.open(environment);
    space.db
      .prepare("UPDATE device_schedules SET permission='revoked',updated_at=? WHERE device_id=?")
      .run(this.clock().toISOString(), id);
  }
  async close() {
    for (const { db, app } of this.active.values()) {
      await app.close();
      db.close();
    }
    this.active.clear();
  }
}

export class Provisioning {
  private active = new Map<string, Promise<void>>();
  constructor(
    private environments: Environments,
    private update: (environment: string, status: Binding['status']) => void,
  ) {}
  async start(entry: Binding) {
    if (!['pending', 'retryable'].includes(entry.status)) return;
    const id = entry.environment;
    const pending = this.active.get(id);
    if (pending) return pending;
    this.update(id, 'pending');
    const task = Promise.resolve()
      .then(() => this.environments.prepare(id))
      .then((status) => this.update(id, status))
      .catch(() => this.update(id, 'retryable'))
      .finally(() => this.active.delete(id));
    this.active.set(id, task);
    await task;
  }
}
