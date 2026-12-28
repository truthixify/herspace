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
      const gate: PersonalGate = {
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
      const app = createApp({ db, config, clock: this.clock, env: {}, gate });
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
