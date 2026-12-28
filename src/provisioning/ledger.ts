import type { WakeObservation } from './fly.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import { HTTPError } from '../server/http.js';

const money = z.coerce.number().int().min(1).max(100_000_000);
const terms = z.object({
  HERSPACE_PILOT_START: z.iso.datetime(),
  HERSPACE_PILOT_END: z.iso.datetime(),
  HERSPACE_PILOT_SUPPORT: z.email().max(254),
  HERSPACE_PILOT_CAPACITY: z.coerce.number().int().min(0).max(1000000),
  HERSPACE_PILOT_BUDGET_CENTS: money,
  HERSPACE_OWNER_RESERVE_CENTS: money,
  HERSPACE_PILOT_REVISION: z.string().regex(/^[a-zA-Z0-9._-]{1,40}$/),
});
export type Offer = z.infer<typeof terms>;
export function readOffer(env: NodeJS.ProcessEnv) {
  if (
    !Object.keys(env).some(
      (k) => k.startsWith('HERSPACE_PILOT_') || k === 'HERSPACE_OWNER_RESERVE_CENTS',
    )
  )
    return;
  const value = terms.safeParse(env);
  if (
    !value.success ||
    Date.parse(value.data.HERSPACE_PILOT_START) >= Date.parse(value.data.HERSPACE_PILOT_END)
  )
    throw new Error(
      'Check the published service period, capacity, budget, contact and terms revision.',
    );
  return value.data;
}
const allocation = z.object({
  subject: z.string(),
  owner: z.uuid(),
  environment: z.uuid(),
  reference: z.uuid(),
  job: z.uuid(),
  name: z.string(),
  status: z.enum([
    'unavailable',
    'reserved',
    'provisioning',
    'retryable',
    'ready',
    'suspended',
    'closing',
    'closed',
  ]),
  revision: z.string(),
  reserved: z.int(),
  created: z.int(),
  updated: z.int(),
  start: z.int(),
  end: z.int(),
  creation: z.enum(['new', 'uncertain', 'identified']),
  sprite: z.string().nullable(),
  url: z.string().nullable(),
  image: z.string().nullable(),
  organization: z.string().nullable(),
  key_id: z.string().nullable(),
  lease: z.string().nullable(),
  lease_until: z.int(),
  retries: z.int(),
  next_check: z.int(),
  reason: z.string().nullable(),
  checked: z.int().nullable(),
  partial: z.int().nullable(),
  estimated_cents: z.int().nullable(),
  observed_at: z.string().nullable(),
  active_at: z.int().nullable(),
});
export type Allocation = z.infer<typeof allocation>;
export function publicStatus(row: Allocation) {
  const status =
    row.status === 'reserved' || row.status === 'provisioning'
      ? 'pending'
      : row.status === 'suspended' ||
          row.status === 'closed' ||
          row.status === 'closing' ||
          row.end <= Date.now()
        ? 'unavailable'
        : row.status;
  return {
    status,
    reference: row.reference,
    ...(status === 'unavailable'
      ? {
          reason:
            row.status === 'closing' || row.status === 'closed'
              ? 'closed'
              : row.reason === 'capacity'
                ? 'capacity'
                : 'unavailable',
        }
      : {}),
    ...(status === 'retryable'
      ? { retryAfterSeconds: Math.max(0, Math.ceil((row.next_check - Date.now()) / 1000)) }
      : {}),
  };
}
const leaseLength = 180_000;
const unavailable = () => new HTTPError(409, 'This request changed. Verify your account again.');
export class AllocationLedger {
  constructor(
    readonly db: DatabaseSync,
    private offer?: Offer,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS allocations(
 subject TEXT PRIMARY KEY,owner TEXT UNIQUE NOT NULL, environment TEXT UNIQUE NOT NULL,reference TEXT UNIQUE NOT NULL,
 job TEXT UNIQUE NOT NULL,name TEXT UNIQUE NOT NULL,status TEXT NOT NULL,revision TEXT NOT NULL,reserved INTEGER NOT NULL CHECK(reserved>=0),
 created INTEGER NOT NULL,updated INTEGER NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,
 creation TEXT NOT NULL DEFAULT 'new',sprite TEXT UNIQUE,url TEXT UNIQUE,image TEXT,organization TEXT,key_id TEXT,
 lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0,retries INTEGER NOT NULL DEFAULT 0,next_check INTEGER NOT NULL DEFAULT 0,
 reason TEXT,checked INTEGER,partial INTEGER,estimated_cents INTEGER,observed_at TEXT,active_at INTEGER
 ) STRICT;
 CREATE INDEX IF NOT EXISTS allocation_claim ON allocations(status,next_check,lease_until);
 CREATE TABLE IF NOT EXISTS allocation_usage(
 job TEXT NOT NULL REFERENCES allocations(job), period TEXT NOT NULL, checked INTEGER NOT NULL,
 partial INTEGER NOT NULL,estimated_cents INTEGER, usage_json TEXT NOT NULL CHECK(json_valid(usage_json)),
 PRIMARY KEY(job,period)
 ) STRICT;
 CREATE TABLE IF NOT EXISTS processor_inventory(
 job TEXT PRIMARY KEY REFERENCES allocations(job),sequence INTEGER NOT NULL, observed INTEGER NOT NULL,
 receipt TEXT NOT NULL CHECK(json_valid(receipt))
 ) STRICT;
 CREATE TABLE IF NOT EXISTS reviewed_processors(
 job TEXT NOT NULL REFERENCES allocations(job),role TEXT NOT NULL,version INTEGER NOT NULL,commitment TEXT NOT NULL,
 PRIMARY KEY(job,role)
 ) STRICT;
 CREATE TABLE IF NOT EXISTS reserved_connections(
 digest TEXT PRIMARY KEY,job TEXT NOT NULL REFERENCES allocations(job),role TEXT NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS box_accounts(
 job TEXT PRIMARY KEY REFERENCES allocations(job),account_digest TEXT UNIQUE NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS box_links(
 job TEXT PRIMARY KEY REFERENCES allocations(job), connection TEXT UNIQUE NOT NULL,
 terms TEXT NOT NULL, version INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('activating','active','disconnecting','off')),
 route TEXT CHECK(json_valid(route)), changed INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS wake_schedules(
   job TEXT PRIMARY KEY REFERENCES allocations(job),remote_id TEXT,enabled INTEGER NOT NULL,
   checked INTEGER NOT NULL,observation TEXT CHECK(json_valid(observation)),check_after INTEGER NOT NULL DEFAULT 0
 ) STRICT;
 CREATE TRIGGER IF NOT EXISTS fixed_allocation BEFORE UPDATE OF subject,owner,environment,reference,job,name ON allocations
 BEGIN SELECT RAISE(ABORT,'Cannot reassign a private environment'); END;
 CREATE TRIGGER IF NOT EXISTS fixed_destination BEFORE UPDATE OF sprite,url,image,organization,key_id ON allocations
 WHEN OLD.sprite IS NOT NULL AND (NEW.sprite IS NOT OLD.sprite OR NEW.url IS NOT OLD.url OR NEW.image IS NOT OLD.image
 OR NEW.organization IS NOT OLD.organization OR NEW.key_id IS NOT OLD.key_id)
 BEGIN SELECT RAISE(ABORT,'Cannot redirect a private environment'); END;`);
  }
  expectWake(row: Allocation) {
    transaction(this.db, () => {
      this.assertHeld(row);
      this.db
        .prepare('INSERT OR IGNORE INTO wake_schedules(job,enabled,checked) VALUES(?,1,0)')
        .run(row.job);
    });
  }
  recordWake(row: Allocation, observation: WakeObservation) {
    const saved = this.db
      .prepare(
        `INSERT INTO wake_schedules(job,remote_id,enabled,checked,observation)VALUES(?,?,?,?,?)
    ON CONFLICT(job)DO UPDATE SET remote_id=excluded.remote_id,enabled=excluded.enabled,checked=excluded.checked,observation=excluded.observation
    WHERE (wake_schedules.remote_id IS NULL OR wake_schedules.remote_id=excluded.remote_id) AND wake_schedules.checked<=excluded.checked`,
      )
      .run(
        row.job,
        observation.id,
        Number(observation.enabled),
        observation.checked,
        JSON.stringify(observation),
      );
    if (!saved.changes) throw unavailable();
  }
  inactiveSchedule() {
    return transaction(this.db, () => {
      const now = Date.now();
      const record = this.db
        .prepare(
          `SELECT a.*,w.remote_id FROM allocations a JOIN wake_schedules w USING(job)
       WHERE (a.status IN('closing','closed','suspended') OR a.end<=?) AND w.enabled=1 AND w.check_after<=?
       AND a.lease_until<=? ORDER BY w.check_after,a.updated LIMIT 1`,
        )
        .get(now, now, now);
      if (!record) return;
      const row = allocation.parse(record);
      this.db
        .prepare('UPDATE wake_schedules SET check_after=? WHERE job=?')
        .run(now + 120000, row.job);
      return { row, id: record.remote_id === null ? null : String(record.remote_id) };
    });
  }
  lookup(subject: string) {
    const row = this.db.prepare('SELECT * FROM allocations WHERE subject=?').get(subject);
    return row ? allocation.parse(row) : undefined;
  }
  availability() {
    const o = this.offer;
    if (!o) return null;
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS count,coalesce(sum(reserved),0) AS used FROM allocations WHERE reserved>0',
      )
      .get()!;
    const now = Date.now();
    const open =
      Date.parse(o.HERSPACE_PILOT_START) <= now && now < Date.parse(o.HERSPACE_PILOT_END);
    const remaining = Math.min(
      o.HERSPACE_PILOT_CAPACITY - Number(row.count),
      Math.floor(
        (o.HERSPACE_PILOT_BUDGET_CENTS - Number(row.used)) / o.HERSPACE_OWNER_RESERVE_CENTS,
      ),
    );
    return {
      from: o.HERSPACE_PILOT_START,
      until: o.HERSPACE_PILOT_END,
      support: o.HERSPACE_PILOT_SUPPORT,
      revision: o.HERSPACE_PILOT_REVISION,
      fundedBy: 'operator',
      userCostCents: 0,
      open,
      places: Math.max(0, remaining),
    };
  }
  reserve(subject: string, revision: string) {
    return transaction(this.db, () => {
      const prior = this.lookup(subject);
      if (prior && prior.status !== 'unavailable') return prior;
      const current = this.availability();
      if (!current || !this.offer || !current.open || current.revision !== revision)
        throw new HTTPError(409, 'Check the current service dates and terms before starting.');
      const now = Date.now(),
        budget = current.places > 0 ? this.offer.HERSPACE_OWNER_RESERVE_CENTS : 0;
      if (!prior) {
        const environment = randomUUID();
        this.db
          .prepare(
            `INSERT INTO allocations(subject,owner,environment,reference,job,name,status,revision,reserved,created,updated,start,end,reason)
        VALUES(?,?,?,?,?,?,'unavailable',?,0,?,?,?,?,'capacity')`,
          )
          .run(
            subject,
            randomUUID(),
            environment,
            randomUUID(),
            randomUUID(),
            'hs-' + environment.replaceAll('-', ''),
            revision,
            now,
            now,
            Date.parse(current.from),
            Date.parse(current.until),
          );
      }
      if (budget > 0)
        this.db
          .prepare(
            `UPDATE allocations SET status='reserved',revision=?,reserved=?,updated=?,start=?,end=?,reason=NULL
      WHERE subject=? AND status='unavailable' AND reserved=0 AND creation='new'`,
          )
          .run(revision, budget, now, Date.parse(current.from), Date.parse(current.until), subject);
      return this.lookup(subject)!;
    });
  }
  claim(image: string, organization: string, keyId: string) {
    return transaction(this.db, () => {
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE allocations SET status='suspended',reason='period_ended',updated=? WHERE end<=? AND status IN ('reserved','provisioning','retryable','ready') AND lease_until<=?`,
        )
        .run(now, now, now);
      const row = this.db
        .prepare(
          `UPDATE allocations SET lease=?,lease_until=?,status='provisioning',updated=?,
   image=COALESCE(image,?),organization=COALESCE(organization,?),key_id=COALESCE(key_id,?)
   WHERE job=(SELECT job FROM allocations WHERE status IN ('reserved','provisioning','retryable') AND reserved>0
    AND start<=? AND end>? AND lease_until<=? AND next_check<=? ORDER BY next_check,created,job LIMIT 1) RETURNING *`,
        )
        .get(randomUUID(), now + leaseLength, now, image, organization, keyId, now, now, now, now);
      return row ? allocation.parse(row) : undefined;
    });
  }
  assertHeld(row: Allocation) {
    const now = Date.now();
    if (
      !row.lease ||
      !this.db
        .prepare(
          "SELECT 1 FROM allocations WHERE job=? AND lease=? AND status='provisioning' AND lease_until>? AND end>?",
        )
        .get(row.job, row.lease, now, now)
    )
      throw unavailable();
  }
  private update(row: Allocation, set: string, ...values: (number | string | null)[]) {
    const now = Date.now();
    const changed = this.db
      .prepare(
        'UPDATE allocations SET ' +
          set +
          ",updated=? WHERE job=? AND lease=? AND status='provisioning' AND lease_until>? AND end>? RETURNING *",
      )
      .get(...values, now, row.job, row.lease, now, now);
    if (!changed) throw unavailable();
    return allocation.parse(changed);
  }
  issuing(row: Allocation) {
    if (row.creation !== 'new' || row.sprite) throw unavailable();
    return this.update(row, "creation='uncertain'");
  }
  declined(row: Allocation) {
    if (row.creation !== 'uncertain' || row.sprite) throw unavailable();
    return this.update(row, "creation='new'");
  }
  identify(row: Allocation, id: string, url: string) {
    if (row.creation === 'new' || (row.sprite && row.sprite !== id) || (row.url && row.url !== url))
      throw unavailable();
    return this.update(row, "sprite=?,url=?,creation='identified'", id, url);
  }
  inventory() {
    return this.db
      .prepare(
        "SELECT * FROM allocations WHERE reserved>0 AND creation<>'new' AND status<>'closed' ORDER BY created,job",
      )
      .all()
      .map((row) => allocation.parse(row));
  }
  usage(
    row: Allocation,
    usage: {
      period: string;
      partial: boolean;
      cents: number | null;
      last: string | null;
      data: object;
    },
  ) {
    return transaction(this.db, () => {
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO allocation_usage(job,period,checked,partial,estimated_cents,usage_json) VALUES(?,?,?,?,?,?)
    ON CONFLICT(job,period) DO UPDATE SET checked=excluded.checked,partial=excluded.partial,estimated_cents=excluded.estimated_cents,usage_json=excluded.usage_json`,
        )
        .run(
          row.job,
          usage.period,
          now,
          Number(usage.partial),
          usage.cents,
          JSON.stringify(usage.data),
        );
      if (row.status !== 'provisioning' || !row.lease) {
        const record = this.db
          .prepare(
            'UPDATE allocations SET checked=?,partial=?,estimated_cents=?,observed_at=? WHERE job=? AND sprite=? AND lease IS NULL AND status=? RETURNING *',
          )
          .get(
            now,
            Number(usage.partial),
            usage.cents,
            usage.last,
            row.job,
            row.sprite,
            row.status,
          );
        if (!record) throw unavailable();
        return allocation.parse(record);
      }
      return this.update(
        row,
        'checked=?,partial=?,estimated_cents=?,observed_at=?',
        now,
        Number(usage.partial),
        usage.cents,
        usage.last,
      );
    });
  }
  ready(row: Allocation) {
    if (!row.sprite || !row.url || !row.checked || row.partial !== 0) throw unavailable();
    return this.update(
      row,
      "status='ready',active_at=?,reason=NULL,lease=NULL,lease_until=0",
      Date.now(),
    );
  }
  fail(row: Allocation, code: string, delay = 0, hold = false) {
    if (!/^[a-z_]{1,42}$/.test(code)) throw unavailable();
    const backoff = Math.min(3600_000, 5000 * 2 ** Math.min(10, row.retries));
    return this.update(
      row,
      'status=?,reason=?,lease=NULL,lease_until=0,retries=retries+1,next_check=?',
      hold ? 'suspended' : 'retryable',
      code,
      Date.now() + Math.max(delay, backoff),
    );
  }
}
