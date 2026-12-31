import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { HTTPError } from '../server/http.js';
import { transaction } from '../storage/db.js';

const lifetime = 12 * 3600_000;
const renewWindow = 7 * 24 * 3600_000;
export const challengeLifetime = 5 * 60_000;
export const token = () => randomBytes(32).toString('base64url');
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function cookie(req: IncomingMessage, name: string) {
  return req.headers.cookie
    ?.split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(name + '='))
    ?.slice(name.length + 1);
}
export function setCookie(res: ServerResponse, name: string, value: string, seconds: number) {
  res.setHeader(
    'Set-Cookie',
    name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + seconds,
  );
}
const sessionCookie = '__Host-herspace_device';
const denied = () => new HTTPError(401, 'Verify your identity to continue.');
const binding = z.object({
  subject: z.string(),
  environment: z.uuid(),
  reference: z.uuid(),
  status: z.enum(['pending', 'ready', 'retryable', 'unavailable', 'closing', 'closed']),
});
export type Binding = z.infer<typeof binding>;
const device = z.object({
  id: z.uuid(),
  environment: z.uuid(),
  name: z.string(),
  lastUsed: z.number(),
  expires: z.number(),
  renewUntil: z.number(),
  channel: z.enum(['web', 'native']),
});
export type Device = z.infer<typeof device>;
export type RequestAuthority = {
  activity?: import('../personal/delegation.js').Principal['activity'];
  environment: string;
  device: Pick<Device, 'id'>;
  elevation?: import('../personal/delegation.js').Principal['elevation'];
  check: () => void;
  watch: (res: ServerResponse) => void;
};
export type Authority = RequestAuthority & {
  device: Device;
  reverify: () => Promise<void>;
};
export interface ProviderTerms {
  environment: string;
  connection: string;
  gatewayProvider?: string;
  retention: string;
  removal: string;
  account?: string;
  recipient?: string;
  detail?: string;
  commitment?: string;
  reviewedUse?: {
    identity: string;
    legacy: { version: number; commitment: string }[];
  };
  actions?: string[];
  checkedAt?: string;
  until?: number;
  version: number;
}
export interface PersonalGate {
  control?: (req: IncomingMessage) => Promise<void>;
  seal?: () => void;
  prepareCleanup?: (receipt: import('../connectors/assignment.js').ScopeReceipt) => Promise<void>;
  active?: () => boolean;
  withdrawn?: (purpose: string, id: number, at: string) => void;
  synthetic?: boolean;
  verifyConnector?: (
    role: import('../connectors/assignment.js').ReviewedRoute['role'],
    provider: string,
    connection: string,
    path: string,
  ) => Promise<() => void>;
  providers?: Partial<Record<'box' | 'llm' | 'pinecone' | 'deepgram' | 'workos', ProviderTerms>>;
  environment: string;
  authorize: (req: IncomingMessage) => RequestAuthority | Promise<RequestAuthority>;
  scheduler: (req: IncomingMessage) => boolean | Promise<boolean>;
}

export class AccessRegistry {
  readonly db: DatabaseSync;
  private streams = new Map<string, Set<ServerResponse>>();
  constructor(
    path: string,
    readonly clock: () => Date,
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA secure_delete=ON;
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS bindings (
        subject TEXT PRIMARY KEY, environment TEXT NOT NULL UNIQUE, reference TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pairings (
        digest TEXT PRIMARY KEY, environment TEXT NOT NULL REFERENCES bindings(environment), expires INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, environment TEXT NOT NULL REFERENCES bindings(environment), name TEXT NOT NULL,
        lastUsed INTEGER NOT NULL, expires INTEGER NOT NULL, renewUntil INTEGER NOT NULL, channel TEXT NOT NULL,
        digest TEXT UNIQUE, revoked INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS devices_by_owner ON devices(environment);
    `);
  }
  get now() {
    return this.clock().getTime();
  }
  lookup(subject: string) {
    const row = this.db.prepare('SELECT * FROM bindings WHERE subject=?').get(subject);
    return row ? binding.parse(row) : null;
  }
  reserve(subject: string, capacity: number) {
    return transaction(this.db, () => {
      const previous = this.lookup(subject);
      if (previous && previous.status !== 'unavailable') return previous;
      const count = this.db
        .prepare(
          "SELECT COUNT(*) AS total FROM bindings WHERE status NOT IN ('unavailable','closed')",
        )
        .get();
      const status = Number(count?.total) < capacity ? 'pending' : 'unavailable';
      this.db
        .prepare(
          'INSERT INTO bindings VALUES(?,?,?,?) ON CONFLICT(subject) DO UPDATE SET status=excluded.status',
        )
        .run(subject, randomUUID(), randomUUID(), status);
      return this.lookup(subject)!;
    });
  }
  transition(environment: string, status: Binding['status']) {
    this.db
      .prepare(
        "UPDATE bindings SET status=? WHERE environment=? AND status IN ('pending','retryable')",
      )
      .run(status, environment);
  }
  pairing(entry: Binding) {
    if (entry.status !== 'ready') throw new HTTPError(409, 'Your private space is not ready.');
    const code = token();
    this.db.prepare('DELETE FROM pairings WHERE expires<=?').run(this.now);
    this.db
      .prepare('INSERT INTO pairings VALUES(?,?,?)')
      .run(digest(code), entry.environment, this.now + challengeLifetime);
    return code;
  }
  pair(subject: string, code: string, name: string, channel: Device['channel']) {
    return transaction(this.db, () => {
      const entry = this.lookup(subject);
      if (entry?.status !== 'ready') throw denied();
      const used = this.db
        .prepare('DELETE FROM pairings WHERE digest=? AND environment=? AND expires>?')
        .run(digest(code), entry.environment, this.now);
      if (used.changes !== 1) throw denied();
      const secret = token();
      const id = randomUUID();
      this.db
        .prepare('INSERT INTO devices VALUES(?,?,?,?,?,?,?,?,NULL)')
        .run(
          id,
          entry.environment,
          name,
          this.now,
          this.now + lifetime,
          this.now + renewWindow,
          channel,
          digest(secret),
        );
      return { secret, device: this.session(secret, channel) };
    });
  }
  private session(secret: string, channel: Device['channel']) {
    const row = this.db
      .prepare(
        `SELECT d.* FROM devices d JOIN bindings b USING(environment)
      WHERE d.digest=? AND d.channel=? AND d.revoked IS NULL AND d.expires>? AND b.status='ready'`,
      )
      .get(digest(secret), channel, this.now);
    if (!row) throw denied();
    return device.parse(row);
  }
  expiredPhone(req: IncomingMessage) {
    const secret = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if (!secret) return false;
    return !!this.db
      .prepare(
        `SELECT 1 FROM devices d JOIN bindings b USING(environment)
      WHERE d.digest=? AND d.channel='native' AND d.revoked IS NULL AND d.expires<=? AND b.status='ready'`,
      )
      .get(digest(secret), this.now);
  }
  credentials(req: IncomingMessage) {
    const web = cookie(req, sessionCookie);
    const bearer = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if (req.headers.authorization && (!bearer || web)) throw denied();
    const secret = bearer ?? web;
    if (!secret) throw denied();
    return this.session(secret, bearer ? 'native' : 'web');
  }
  deliver(res: ServerResponse, grant: { device: Device; secret: string }) {
    const { device, secret } = grant;
    if (device.channel === 'web')
      setCookie(res, sessionCookie, secret, Math.floor((device.expires - this.now) / 1000));
    return { ...this.info(device), ...(device.channel === 'native' ? { token: secret } : {}) };
  }
  clearCookie(res: ServerResponse) {
    setCookie(res, sessionCookie, '', 0);
  }
  info(current: Device) {
    return {
      authenticated: true,
      deviceId: current.id,
      scope: current.environment,
      expiresAt: new Date(current.expires).toISOString(),
    };
  }
  touch(current: Device) {
    this.db
      .prepare('UPDATE devices SET lastUsed=? WHERE id=? AND revoked IS NULL')
      .run(this.now, current.id);
  }
  refresh(current: Device) {
    if (current.renewUntil <= this.now) throw denied();
    const secret = token();
    const expires = Math.min(current.renewUntil, this.now + lifetime);
    const result = this.db
      .prepare(
        'UPDATE devices SET digest=?,expires=?,lastUsed=? WHERE id=? AND revoked IS NULL AND expires>?',
      )
      .run(digest(secret), expires, this.now, current.id, this.now);
    if (result.changes !== 1) throw denied();
    this.disconnect(current.id);
    return { device: this.session(secret, current.channel), secret };
  }
  list(current: Device) {
    return this.db
      .prepare(
        'SELECT * FROM devices WHERE environment=? AND revoked IS NULL AND expires>? ORDER BY lastUsed DESC',
      )
      .all(current.environment, this.now)
      .map((row) => {
        const d = device.parse(row);
        return {
          id: d.id,
          name: d.name,
          lastUsed: new Date(d.lastUsed).toISOString(),
          current: d.id === current.id,
        };
      });
  }
  revoke(environment: string, id: string) {
    const result = this.db
      .prepare(
        'UPDATE devices SET digest=NULL,revoked=? WHERE id=? AND environment=? AND revoked IS NULL',
      )
      .run(this.now, id, environment);
    if (result.changes !== 1) throw new HTTPError(404, 'Device not found.');
    this.db.prepare('DELETE FROM pairings WHERE environment=?').run(environment);
    this.disconnect(id);
  }
  watch(d: Device, res: ServerResponse) {
    const set = this.streams.get(d.id) ?? new Set<ServerResponse>();
    this.streams.set(d.id, set);
    set.add(res);
    const timer = setTimeout(() => res.end(), Math.max(0, d.expires - this.now));
    timer.unref();
    res.once('close', () => {
      clearTimeout(timer);
      set.delete(res);
      if (!set.size && this.streams.get(d.id) === set) this.streams.delete(d.id);
    });
  }
  disconnect(id: string) {
    for (const stream of this.streams.get(id) ?? []) stream.end();
    this.streams.delete(id);
  }
  close() {
    for (const id of this.streams.keys()) this.disconnect(id);
    this.db.close();
  }
}
