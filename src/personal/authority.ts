import type { OwnerProviders } from './providers.js';
import { verify } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  claims,
  delegationHeader,
  delegationField,
  readKey,
  requestFingerprint,
  sha,
  type RequestClaims,
} from './delegation.js';
import { HTTPError, authenticateBody } from '../server/http.js';
import type { RequestAuthority, PersonalGate } from '../access/sessions.js';
import type { Binding } from './store.js';
import { transaction } from '../storage/db.js';
import { renewedAuthority } from './renewal.js';

const denied = () => new HTTPError(401, 'Verify this device to continue.');
const pin = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/),
  until: z.iso.datetime(),
  access: z.string().length(59),
  schedule: z.string().length(59),
});
export function authoritySettings(env: NodeJS.ProcessEnv) {
  const value = pin.parse({
    name: env.HERSPACE_SPRITE_REF,
    until: env.HERSPACE_SERVICE_END,
    access: env.HERSPACE_AUTHORITY_PUBLIC_KEY,
    schedule: env.HERSPACE_SCHEDULER_PUBLIC_KEY,
  });
  if (
    !value.name ||
    value.access === value.schedule ||
    Date.parse(value.until) <= Date.now() ||
    (env.SPRITE_NAME && env.SPRITE_NAME !== value.name)
  )
    throw new Error('Check the assigned service.');
  return {
    access: readKey(value.access),
    schedule: readKey(value.schedule),
    name: value.name,
    until: Date.parse(value.until),
    fingerprint: sha(JSON.stringify(value)),
    fingerprintAt: (until: string) => sha(JSON.stringify({ ...value, until })),
  };
}
export type AuthoritySettings = ReturnType<typeof authoritySettings>;

export function installAuthority(db: DatabaseSync, c: AuthoritySettings) {
  transaction(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS closed_owner(id INTEGER PRIMARY KEY CHECK(id=1)) STRICT;
    CREATE TABLE IF NOT EXISTS service_authority(
 id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL,disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0,1))
 ) STRICT;
 CREATE TABLE IF NOT EXISTS used_requests(jti TEXT PRIMARY KEY,expires INTEGER NOT NULL) STRICT;
 CREATE INDEX IF NOT EXISTS request_expiry ON used_requests(expires);
 CREATE TABLE IF NOT EXISTS invalidated_sessions(id TEXT PRIMARY KEY,expires INTEGER NOT NULL) STRICT;
 CREATE TRIGGER IF NOT EXISTS retain_service BEFORE DELETE ON service_authority BEGIN SELECT RAISE(ABORT,'Fixed service assignment'); END;
 CREATE TRIGGER IF NOT EXISTS retain_authority BEFORE UPDATE OF fingerprint ON service_authority BEGIN SELECT RAISE(ABORT,'Fixed service assignment'); END;`);
    db.prepare('INSERT OR IGNORE INTO service_authority(id,fingerprint) VALUES(1,?)').run(
      c.fingerprint,
    );
    if (!bound(db, c)) throw new Error('Invalid service assignment.');
  });
}
export function bound(db: DatabaseSync, c: AuthoritySettings) {
  if (Date.now() >= c.until) return false;
  const fixed = db
    .prepare('SELECT fingerprint FROM service_authority WHERE id=1 AND disabled=0')
    .get()?.fingerprint;
  return fixed === c.fingerprint || (typeof fixed === 'string' && renewedAuthority(db, c, fixed));
}
export class OwnerAuthority implements PersonalGate {
  readonly environment: string;
  private streams = new Map<string, Set<ServerResponse>>();
  private closing = false;
  constructor(
    private db: DatabaseSync,
    private binding: Binding,
    private keys: AuthoritySettings,
    readonly connections: OwnerProviders,
  ) {
    this.environment = binding.environment;
    if (!bound(this.db, this.keys)) throw new Error('The private environment is inactive.');
    db.exec('CREATE TABLE IF NOT EXISTS closed_owner(id INTEGER PRIMARY KEY CHECK(id=1)) STRICT;');
  }
  get providers() {
    return this.connections.providers;
  }
  prepareCleanup: NonNullable<PersonalGate['prepareCleanup']> = async (receipt) => {
    const sealed = () =>
      this.operational() && !!this.db.prepare('SELECT 1 FROM closed_owner').get();
    if (
      !sealed() ||
      receipt.assignment.roles.length !== 1 ||
      receipt.assignment.roles[0]?.role !== 'pinecone'
    )
      throw denied();
    await this.connections.cleanup(receipt, sealed);
  };
  verifyConnector: NonNullable<PersonalGate['verifyConnector']> = async (...args) => {
    const allowed = () =>
      this.active() ||
      (this.operational() &&
        !!this.db.prepare('SELECT 1 FROM closed_owner').get() &&
        args[0] === 'pinecone' &&
        /\/(delete|fetch)$/.test(args[3]));
    if (!allowed()) throw denied();
    const check = await this.connections.check(...args);
    return () => {
      if (!allowed()) throw denied();
      check();
    };
  };
  private operational = () => !this.closing && bound(this.db, this.keys);
  active = () =>
    this.operational() &&
    !this.db
      .prepare(
        'SELECT 1 FROM closed_owner UNION ALL SELECT 1 FROM rights.service_pause WHERE paused=1',
      )
      .get();
  pause(input: unknown) {
    const requested = z
      .strictObject({ revision: z.int().positive(), paused: z.boolean() })
      .parse(input);
    transaction(this.db, () => {
      if (!this.operational() || this.db.prepare('SELECT 1 FROM closed_owner').get())
        throw denied();
      const prior = this.db
        .prepare('SELECT revision,paused FROM rights.service_pause WHERE id=1')
        .get();
      if (prior?.revision === requested.revision && prior.paused === Number(requested.paused))
        return;
      if (
        requested.revision <= Number(prior?.revision ?? 0) ||
        (!requested.paused && prior?.paused !== 1)
      )
        throw denied();
      this.db
        .prepare(
          'INSERT INTO rights.service_pause VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,paused=excluded.paused',
        )
        .run(requested.revision, Number(requested.paused));
    });
    if (requested.paused)
      for (const streams of this.streams.values()) for (const response of streams) response.end();
    return requested;
  }
  seal() {
    this.db.prepare('INSERT OR IGNORE INTO closed_owner VALUES(1)').run();
    for (const sessions of this.streams.values()) for (const response of sessions) response.end();
  }
  private consume(req: IncomingMessage, role: RequestClaims['iss']) {
    const raw = req.headers[delegationField];
    if (
      !(role === 'herspace:control' ? this.operational() : this.active()) ||
      typeof raw !== 'string' ||
      raw.length > 2048 ||
      !req.method ||
      !req.url ||
      req.headers.cookie ||
      req.headers['content-encoding'] ||
      req.headers['x-herspace-verification']
    )
      throw denied();
    const pieces = raw.split('.');
    const [header, payload, signature] = pieces;
    const key = role === 'herspace:schedule' ? this.keys.schedule : this.keys.access;
    if (
      pieces.length !== 3 ||
      header !== delegationHeader ||
      !payload ||
      !signature ||
      !/^[\w-]+$/.test(payload) ||
      !/^[\w-]{86}$/.test(signature) ||
      Buffer.from(signature, 'base64url').toString('base64url') !== signature ||
      !verify(null, Buffer.from(header + '.' + payload), key, Buffer.from(signature, 'base64url'))
    )
      throw denied();
    let proof: RequestClaims;
    try {
      proof = claims.parse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
    } catch {
      throw denied();
    }
    const now = Date.now();
    if (
      proof.iss !== role ||
      proof.sub !== this.binding.owner ||
      proof.aud !== this.environment ||
      proof.exp * 1000 <= now ||
      proof.exp <= proof.iat ||
      proof.iat * 1000 > now + 5000 ||
      proof.exp - proof.iat > 60 ||
      proof.request !== requestFingerprint(req.method, req.url, req.headers)
    )
      throw denied();
    if (
      !transaction(this.db, () => {
        this.db.prepare('DELETE FROM used_requests WHERE expires<=?').run(now);
        this.db.prepare('DELETE FROM invalidated_sessions WHERE expires<=?').run(now);
        return this.db
          .prepare('INSERT OR IGNORE INTO used_requests VALUES(?,?)')
          .run(proof.jti, proof.exp * 1000).changes;
      })
    )
      throw denied();
    return proof;
  }
  private async content(req: IncomingMessage, proof: RequestClaims) {
    await authenticateBody(req, proof.content);
    if (
      !(proof.iss === 'herspace:control' ? this.operational() : this.active()) ||
      proof.exp * 1000 <= Date.now()
    )
      throw denied();
  }
  async scheduler(req: IncomingMessage) {
    if (req.method !== 'POST' || req.url !== '/api/cron/tick') return false;
    try {
      const proof = this.consume(req, 'herspace:schedule');
      await this.content(req, proof);
      return true;
    } catch {
      return false;
    }
  }
  async control(req: IncomingMessage) {
    const proof = this.consume(req, 'herspace:control');
    await this.content(req, proof);
  }
  async authorize(req: IncomingMessage): Promise<RequestAuthority> {
    if (!req.url?.startsWith('/api/')) throw denied();
    const proof = this.consume(req, 'herspace:access');
    if (
      proof.iss !== 'herspace:access' ||
      proof.until > Date.now() + 12 * 3600000 + 5000 ||
      proof.until <= Date.now()
    )
      throw denied();
    const deadline = Math.min(proof.until, this.keys.until, Date.now() + 300000);
    const check = () => {
      if (
        !this.active() ||
        Date.now() >= deadline ||
        this.db.prepare('SELECT 1 FROM invalidated_sessions WHERE id=?').get(proof.session)
      )
        throw denied();
    };
    check();
    await this.content(req, proof);
    check();
    return {
      environment: this.environment,
      device: { id: proof.device },
      elevation: proof.elevation,
      activity: proof.activity,
      check,
      watch: (response) => this.watch(proof.session, response, deadline),
    };
  }
  private watch(session: string, res: ServerResponse, until: number) {
    const entries = this.streams.get(session) ?? new Set<ServerResponse>();
    this.streams.set(session, entries);
    entries.add(res);
    const end = setTimeout(() => res.end(), Math.max(0, until - Date.now())).unref();
    res.once('close', () => {
      clearTimeout(end);
      entries.delete(res);
      if (!entries.size) this.streams.delete(session);
    });
  }
  invalidate(session: string) {
    this.db
      .prepare('INSERT OR IGNORE INTO invalidated_sessions VALUES(?,?)')
      .run(session, Date.now() + 13 * 3600000);
    for (const stream of this.streams.get(session) ?? []) stream.end();
  }
  close() {
    this.closing = true;
    for (const sessions of this.streams.values()) for (const response of sessions) response.end();
  }
}
