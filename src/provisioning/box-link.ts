import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  endpoints,
  reviewedRoute,
  scopeReceipt,
  stamp,
  type BoxTerms,
} from '../connectors/assignment.js';
import type { BoxAction, BoxPrincipal, BoxResult } from '../connectors/box-flow.js';
import { transaction } from '../storage/db.js';
import {
  boxOwner,
  boxProviderAccount,
  checkConnections,
  directory,
  linkedBox,
  scoped,
  type Manifest,
  type Connection,
} from './connections.js';
import type { AllocationLedger, Allocation } from './ledger.js';
import type { FlyProvisioner } from './fly.js';

const opaque = () => randomBytes(32).toString('base64url');
type Failure = Extract<BoxResult, { type: 'failure' }>['reason'];
class Rejected extends Error {
  constructor(readonly reason: Failure) {
    super('Check the Box connection.');
  }
}
function refuse(reason: Failure): never {
  throw new Rejected(reason);
}
const oauth = z.object({
  authorize_url: z.url().max(4096),
  state: z.string(),
  expires_at: z.iso.datetime({ offset: true }).nullish(),
});
const exchange = z.object({
  connection: z.object({
    id: z.string().regex(/^[\w-]{1,128}$/),
    provider: z.literal('box'),
    provider_account_id: boxProviderAccount,
    scopes: z.literal('root_readwrite'),
    connection_type: z.literal('oauth'),
  }),
});
const device = z.object({ client: z.enum(['ios', 'android', 'web']) });
type Attempt = {
  principal: BoxPrincipal;
  expires: number;
  terms: string;
  ticket?: string;
  browser?: string;
  reply?: string;
  confirmation?: string;
  state: string;
  destination: string;
  outcome?: Failure;
  account?: string;
  connection?: string;
  updated?: string;
};
function permittedURL(value: string, review: BoxTerms, redirect: string, state: string) {
  const url = new URL(value);
  const q = url.searchParams;
  if (
    url.origin !== 'https://account.box.com' ||
    url.pathname !== '/api/oauth2/authorize' ||
    url.username ||
    url.password ||
    url.hash ||
    q.size !== new Set(q.keys()).size ||
    q.get('client_id') !== review.clientId ||
    q.get('redirect_uri') !== redirect ||
    q.get('state') !== state ||
    q.get('response_type') !== 'code' ||
    (q.has('scope') && q.get('scope') !== 'root_readwrite')
  )
    refuse('unavailable');
  return url.href;
}

export class BoxLink {
  private readonly attempts = new Map<string, Attempt>();
  private readonly busy = new Set<string>();
  constructor(
    private ledger: AllocationLedger,
    private fly: FlyProvisioner,
    private read?: () => Manifest,
  ) {}
  private access(p: BoxPrincipal) {
    const row = this.ledger.db
      .prepare(
        `SELECT a.subject,d.client FROM allocations a JOIN managed_devices d ON d.environment=a.environment
   WHERE a.job=? AND d.id=? AND d.session=? AND d.revoked IS NULL AND d.expires>? AND d.digest IS NOT NULL`,
      )
      .get(p.job, p.device, p.session, Date.now());
    if (!row || typeof row.subject !== 'string') return refuse('expired');
    const found = this.ledger.lookup(row.subject);
    if (
      !found ||
      found.job !== p.job ||
      found.status !== 'ready' ||
      found.end <= Date.now() ||
      found.start > Date.now() ||
      !found.sprite ||
      found.organization !== this.fly.config.HERSPACE_SPRITES_ORG ||
      found.image !== this.fly.config.HERSPACE_OWNER_IMAGE ||
      found.key_id !== this.fly.config.keyId
    )
      return refuse('unavailable');
    return { row: found, client: device.parse(row).client };
  }
  private terms() {
    if (!this.read) return refuse('unavailable');
    const review = this.read();
    const terms = review.box;
    if (
      review.organization !== this.fly.config.HERSPACE_SPRITES_ORG ||
      !terms ||
      Date.parse(terms.expiresAt) <= Date.now() ||
      Date.parse(terms.approvedAt) > Date.now()
    )
      return refuse('unavailable');
    return { review, terms, redirect: terms.origin + '/api/box/callback', hash: stamp(terms) };
  }
  private current(a: Attempt) {
    if (
      a.expires <= Date.now() ||
      this.attempts.get(a.principal.job) !== a ||
      a.terms !== this.terms().hash
    )
      return refuse('expired');
    return this.access(a.principal);
  }
  private async lookup(id: string, account: string, job: string, allowExpired = false) {
    const entries = directory
      .parse(await this.fly.connections())
      .connections.filter((r) => r.id === id);
    const c = entries[0];
    if (
      entries.length !== 1 ||
      !c ||
      c.provider !== 'box' ||
      c.connection_type !== 'oauth' ||
      c.provider_account_id !== account ||
      (!allowExpired && (c.needs_reauth || c.scopes !== 'root_readwrite'))
    )
      return refuse('mismatch');
    const reservation = this.ledger.db
      .prepare('SELECT job,role FROM reserved_connections WHERE digest=?')
      .get(stamp(id));
    if (reservation && (reservation.job !== job || reservation.role !== 'box'))
      return refuse('mismatch');
    const policy = c.access_policy;
    const detached =
      c.sprite_count === 0 &&
      !policy.allow_all &&
      !policy.name_prefix &&
      !policy.sprite_labels?.length;
    const owned =
      reservation &&
      c.sprite_count === 1 &&
      !policy.allow_all &&
      !policy.name_prefix &&
      policy.sprite_labels?.length === 1 &&
      policy.sprite_labels[0] === 'allocation=' + job;
    if (!detached && !owned) return refuse('mismatch');
    return c;
  }
  private link(job: string) {
    const saved = linkedBox(this.ledger, job);
    if (saved) return saved;
    const observed = this.ledger.db
      .prepare('SELECT receipt FROM processor_inventory WHERE job=?')
      .get(job);
    if (!observed) return;
    const existing = scopeReceipt
      .parse(JSON.parse(String(observed.receipt)))
      .assignment.roles.find((r) => r.role === 'box');
    if (existing)
      return {
        connection: existing.connection,
        version: existing.version,
        status: 'active' as const,
        route: JSON.stringify(existing),
      };
  }
  private invalidate(job: string) {
    const db = this.ledger.db;
    const row = db.prepare('SELECT receipt FROM processor_inventory WHERE job=?').get(job);
    if (!row) return;
    const receipt = scopeReceipt.parse(JSON.parse(String(row.receipt)));
    receipt.assignment.roles = receipt.assignment.roles.filter((r) => r.role !== 'box');
    receipt.sequence++;
    db.prepare('UPDATE processor_inventory SET sequence=?,receipt=? WHERE job=?').run(
      receipt.sequence,
      JSON.stringify(receipt),
      job,
    );
  }
  private reserve(p: BoxPrincipal, c: Connection, terms: string, account: string) {
    const { job } = p;
    return transaction(this.ledger.db, () => {
      this.access(p);
      const db = this.ledger.db;
      const prior = this.link(job);
      if (
        (prior && prior.connection !== c.id && prior.status !== 'off') ||
        !boxOwner(this.ledger, job, account, true)
      )
        return refuse('mismatch');
      const claimed = db
        .prepare('SELECT job,role FROM reserved_connections WHERE digest=?')
        .get(stamp(c.id));
      if (claimed && (claimed.job !== job || claimed.role !== 'box')) return refuse('mismatch');
      db.prepare("INSERT OR IGNORE INTO reserved_connections VALUES(?,?,'box')").run(
        stamp(c.id),
        job,
      );
      const version =
        Math.max(
          prior?.version ?? 0,
          Number(
            db
              .prepare("SELECT version FROM reviewed_processors WHERE job=? AND role='box'")
              .get(job)?.version ?? 0,
          ),
        ) + 1;
      db.prepare(
        `INSERT INTO box_links VALUES(?,?,?,?,'activating',NULL,?) ON CONFLICT(job) DO UPDATE SET
       connection=excluded.connection,terms=excluded.terms,version=excluded.version,status='activating',route=NULL,changed=excluded.changed`,
      ).run(job, c.id, terms, version, Date.now());
      this.invalidate(job);
      return version;
    });
  }
  private async connect(a: Attempt, row: Allocation, account: string, id: string) {
    const { terms, hash } = this.terms();
    const { job } = row;
    await this.fly.checkOrg(row);
    const sprite = await this.fly.find(row);
    if (!sprite || sprite.id !== row.sprite || !sprite.labels.includes('allocation=' + job))
      return refuse('mismatch');
    const prior = await this.lookup(id, account, job);
    this.current(a);
    if (a.updated !== prior.updated_at) return refuse('changed');
    const version = this.reserve(a.principal, prior, hash, account);
    const make = (date: string) =>
      reviewedRoute.parse({
        role: 'box',
        connection: id,
        account,
        connectionUpdated: date,
        review: terms.review,
        version,
        approvedAt: new Date().toISOString(),
        expiresAt: terms.expiresAt,
        retention: terms.retention,
        removal: terms.removal,
      });
    const policy = {
      sprite_labels: ['allocation=' + job],
      allowed_endpoints: endpoints(make(prior.updated_at), row.environment),
    };
    const reply = exchange.parse(await this.fly.boxAccess(id, policy)).connection;
    if (reply.id !== id || reply.provider_account_id !== account) return refuse('mismatch');
    const c = await this.lookup(id, account, job);
    this.current(a);
    const route = make(c.updated_at);
    if (!scoped(c, route, row)) return refuse('unconfirmed');
    const db = this.ledger.db;
    if (
      !db
        .prepare(
          "UPDATE box_links SET status='active',route=?,changed=? WHERE job=? AND connection=? AND version=? AND status='activating'",
        )
        .run(JSON.stringify(route), Date.now(), job, id, version).changes
    )
      return refuse('changed');
    await checkConnections(this.ledger, this.fly, this.terms().review);
    this.current(a);
    const saved = db.prepare('SELECT receipt FROM processor_inventory WHERE job=?').get(job);
    if (
      !saved ||
      !scopeReceipt
        .parse(JSON.parse(String(saved.receipt)))
        .assignment.roles.some((r) => stamp(r) === stamp(route))
    )
      return refuse('unconfirmed');
  }
  private async disconnect(p: BoxPrincipal) {
    const { job } = p;
    const { row } = this.access(p);
    this.attempts.delete(job);
    await this.detach(row, () => this.access(p));
  }
  async detach(row: Allocation, check: () => void) {
    const { job } = row;
    check();
    const link = this.link(job);
    if (!link || link.status === 'off') return;
    const db = this.ledger.db;
    transaction(db, () => {
      this.invalidate(job);
      db.prepare(
        `INSERT INTO box_links VALUES(?,?,'',?,'disconnecting',?,?) ON CONFLICT(job) DO UPDATE SET status='disconnecting',changed=excluded.changed`,
      ).run(job, link.connection, link.version, link.route, Date.now());
    });
    await this.fly.checkOrg(row);
    const original = directory
      .parse(await this.fly.connections())
      .connections.find((c) => c.id === link.connection);
    if (original) {
      const account = original.provider_account_id;
      if (!account || !boxOwner(this.ledger, job, account)) return refuse('mismatch');
      const current = await this.lookup(link.connection, account, job, true);
      if (current.sprite_count !== 0) {
        check();
        await this.fly.boxAccess(link.connection, {});
        const checked = await this.lookup(link.connection, account, job, true);
        if (checked.sprite_count !== 0) return refuse('unconfirmed');
      }
    }
    check();
    if (
      !db
        .prepare(
          "UPDATE box_links SET status='off',route=NULL,changed=? WHERE job=? AND connection=? AND status='disconnecting'",
        )
        .run(Date.now(), job, link.connection).changes
    )
      return refuse('changed');
  }
  async handle(input: BoxAction, origin: string): Promise<BoxResult> {
    try {
      for (const [key, a] of this.attempts) if (a.expires <= Date.now()) this.attempts.delete(key);
      const current =
        input.type === 'open' || input.type === 'callback'
          ? [...this.attempts.values()].find((a) =>
              input.type === 'open' ? a.ticket === stamp(input.ticket) : a.state === input.state,
            )
          : undefined;
      const p = 'principal' in input ? input.principal : current?.principal;
      if (!p) return refuse('expired');
      if (this.busy.has(p.job)) return refuse('busy');
      this.busy.add(p.job);
      try {
        return await this.act(input, p, origin);
      } finally {
        this.busy.delete(p.job);
      }
    } catch (error) {
      return { type: 'failure', reason: error instanceof Rejected ? error.reason : 'unavailable' };
    }
  }
  private async act(input: BoxAction, p: BoxPrincipal, origin: string): Promise<BoxResult> {
    const type = input.type;
    const { row, client } = this.access(p);
    const { job } = row;
    if (type === 'disconnect') {
      await this.disconnect(p);
      return { type, verified: true };
    }
    const { hash, terms, redirect } = this.terms();
    if (origin !== terms.origin) return refuse('unavailable');
    if (type === 'status') {
      const link = this.link(job);
      return {
        type,
        terms: hash,
        retention: terms.retention,
        removal: terms.removal,
        linked: link?.status === 'active',
        pendingDisconnect: !!link && ['disconnecting', 'activating'].includes(link.status),
      };
    }
    if (type === 'start') {
      if (input.terms !== hash) return refuse('changed');
      if (this.link(job)?.status === 'disconnecting') return refuse('unconfirmed');
      this.attempts.delete(job);
      const state = opaque(),
        ticket = opaque();
      const auth = oauth.parse(await this.fly.authorizeBox(state, redirect));
      if (state !== auth.state) return refuse('mismatch');
      const destination = permittedURL(auth.authorize_url, terms, redirect, state);
      const expires = Math.min(
        Date.now() + 600000,
        Date.parse(terms.expiresAt),
        row.end,
        auth.expires_at ? Date.parse(auth.expires_at) : Infinity,
      );
      this.access(p);
      if (expires <= Date.now()) return refuse('expired');
      this.attempts.set(job, {
        principal: p,
        expires,
        destination,
        state,
        terms: hash,
        ticket: stamp(ticket),
      });
      return { type, ticket };
    }
    const a = this.attempts.get(job);
    if (!a || stamp(p) !== stamp(a.principal)) return refuse('expired');
    if (type === 'cancel') {
      this.attempts.delete(job);
      return { type };
    }
    this.current(a);
    if (type === 'open') {
      if (!a.ticket || a.ticket !== stamp(input.ticket)) return refuse('expired');
      delete a.ticket;
      const browser = opaque();
      a.browser = stamp(browser);
      return { type, destination: a.destination, browser };
    }
    if (type === 'callback') {
      if (!a.browser || a.browser !== stamp(input.browser) || input.state !== a.state)
        return refuse('expired');
      delete a.browser;
      const reply = opaque();
      try {
        if (!input.code) return refuse('cancelled');
        const capture = exchange.parse(
          await this.fly.exchangeBox(a.state, redirect, input.code),
        ).connection;
        const account = capture.provider_account_id;
        if (!boxOwner(this.ledger, job, account)) return refuse('mismatch');
        const checked = await this.lookup(capture.id, account, job);
        a.account = account;
        a.connection = capture.id;
        a.updated = checked.updated_at;
      } catch (error) {
        a.outcome = error instanceof Rejected ? error.reason : 'unavailable';
      }
      this.current(a);
      a.reply = stamp(reply);
      return { type, client, reply };
    }
    if (type === 'finish') {
      if (!a.reply || a.reply !== stamp(input.reply)) return refuse('expired');
      delete a.reply;
      if (a.outcome) return refuse(a.outcome);
      if (!a.account || !a.connection) return refuse('unconfirmed');
      const confirmation = opaque();
      a.confirmation = stamp(confirmation);
      return { type, account: a.account, confirmation };
    }
    if (
      !a.confirmation ||
      a.confirmation !== stamp(input.confirmation) ||
      !a.account ||
      !a.connection
    )
      return refuse('expired');
    delete a.confirmation;
    try {
      await this.connect(a, row, a.account, a.connection);
      return { type, verified: true };
    } finally {
      this.attempts.delete(job);
    }
  }
}
