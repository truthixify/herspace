import { readPrivateFile } from './private-file.js';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import {
  assignment,
  boxTerms,
  reviewedRoute,
  connectorKey,
  endpoints,
  inventoryLife,
  scopeReceipt,
  stamp,
  type ReviewedRoute,
} from '../connectors/assignment.js';
import type { AllocationLedger, Allocation } from './ledger.js';
import type { FlyProvisioner } from './fly.js';

export const manifest = z
  .strictObject({
    organization: z.string().min(1),
    box: boxTerms.optional(),
    assignments: z.array(assignment),
  })
  .refine((input) => {
    const roles = input.assignments.flatMap((a) => a.roles);
    return (
      new Set(input.assignments.map((a) => a.job)).size === input.assignments.length &&
      new Set(roles.map((r) => r.connection)).size === roles.length
    );
  });
export type Manifest = z.infer<typeof manifest>;
export function readManifest(path: string): Manifest {
  return manifest.parse(JSON.parse(readPrivateFile(path).toString('utf8')));
}

const instant = z.iso.datetime({ offset: true });
export const boxProviderAccount = z
  .string()
  .regex(/^(?:box_)?[0-9]{1,32}$/)
  .transform((id) => id.replace(/^box_/, ''));
const connection = z
  .object({
    id: z.string(),
    provider: z.string(),
    sprite_count: z.int().nonnegative(),
    updated_at: instant,
    inserted_at: instant.optional(),
    needs_reauth: z.boolean().optional(),
    connection_type: z.string(),
    provider_account_id: z.string().nullable(),
    provider_info: z.record(z.string(), z.unknown()),
    scopes: z.string().nullable(),
    access_policy: z.strictObject({
      allow_all: z.boolean().optional(),
      sprite_labels: z.array(z.string()).optional(),
      name_prefix: z.string().optional(),
      allowed_endpoints: z.array(z.string()).optional(),
      blocked_endpoints: z.array(z.string()).optional(),
    }),
  })
  .transform((c) => {
    if (c.provider !== 'box') return c;
    const account = boxProviderAccount.safeParse(c.provider_account_id);
    return { ...c, provider_account_id: account.success ? account.data : null };
  });
export const directory = z.object({
  connections: z.array(connection),
  has_more: z.literal(false).optional(),
  next_continuation_token: z.null().optional(),
});
export type Connection = z.infer<typeof connection>;
function matchesPolicy(c: Connection, r: ReviewedRoute, row: Allocation) {
  const p = c.access_policy;
  if (
    c.id !== r.connection ||
    c.provider !== connectorKey(r, c.provider) ||
    c.needs_reauth ||
    c.sprite_count !== 1 ||
    Date.parse(r.approvedAt) < Date.parse(r.connectionUpdated) ||
    p.allow_all ||
    p.name_prefix ||
    p.blocked_endpoints?.length ||
    !p.sprite_labels?.includes('allocation=' + row.job) ||
    !p.allowed_endpoints ||
    stamp([...p.allowed_endpoints].sort()) !== stamp(endpoints(r, row.environment).sort())
  )
    return false;
  if (r.role === 'box')
    return (
      p.sprite_labels.length === 1 &&
      c.connection_type === 'oauth' &&
      c.provider_account_id === r.account &&
      (!c.inserted_at || Date.parse(c.inserted_at) <= Date.parse(r.connectionUpdated)) &&
      c.scopes?.trim() === 'root_readwrite'
    );
  if (r.role === 'workos') {
    const base = c.provider_info.base_api_url;
    return typeof base === 'string' && /^https:\/\/api\.workos\.com\/?$/.test(base);
  }
  return c.connection_type === 'api_key' || c.connection_type === 'provisioned';
}

export function scoped(c: Connection, r: ReviewedRoute, row: Allocation) {
  return Date.parse(c.updated_at) === Date.parse(r.connectionUpdated) && matchesPolicy(c, r, row);
}

function applicable(c: Connection, labels: string[], name: string) {
  const p = c.access_policy;
  return (
    p.allow_all ||
    (!!p.name_prefix && name.startsWith(p.name_prefix)) ||
    (!!p.sprite_labels?.length && p.sprite_labels.every((label) => labels.includes(label)))
  );
}
export function boxOwner(ledger: AllocationLedger, job: string, account: string, save = false) {
  const hash = stamp(['box', account]);
  if (save)
    ledger.db
      .prepare('INSERT OR IGNORE INTO box_accounts(job,account_digest) VALUES(?,?)')
      .run(job, hash);
  const rows = ledger.db
    .prepare('SELECT job,account_digest FROM box_accounts WHERE job=? OR account_digest=?')
    .all(job, hash);
  return (
    (!save || rows.length === 1) && rows.every((r) => r.job === job && r.account_digest === hash)
  );
}
export function linkedBox(ledger: AllocationLedger, job: string) {
  const value = ledger.db.prepare('SELECT * FROM box_links WHERE job=?').get(job);
  return value
    ? z
        .object({
          connection: z.string(),
          terms: z.string(),
          version: z.int(),
          status: z.enum(['activating', 'active', 'disconnecting', 'off']),
          route: z.string().nullable(),
          changed: z.int(),
        })
        .parse(value)
    : undefined;
}
function accept(
  ledger: AllocationLedger,
  row: Allocation,
  r: ReviewedRoute,
  connection: Connection,
) {
  const db = ledger.db;
  const previous = db
    .prepare('SELECT version,commitment FROM reviewed_processors WHERE job=? AND role=?')
    .get(row.job, r.role);
  const commitment = stamp(r);
  if (
    previous &&
    (Number(previous.version) > r.version ||
      (previous.version === r.version && previous.commitment !== commitment))
  )
    return false;
  const external = stamp(r.connection);
  const binding = db
    .prepare('SELECT job,role FROM reserved_connections WHERE digest=?')
    .get(external);
  if (binding && (binding.job !== row.job || binding.role !== r.role)) return false;
  if (r.role === 'box') {
    const updated = Date.parse(connection.updated_at);
    const inserted = connection.inserted_at ? Date.parse(connection.inserted_at) : null;
    const prior = db
      .prepare('SELECT connection_digest,inserted,updated FROM box_observations WHERE job=?')
      .get(row.job);
    if (
      prior?.connection_digest === external &&
      (updated < Number(prior.updated) || (prior.inserted !== null && inserted !== prior.inserted))
    )
      return false;

    // Box can refresh its OAuth token during a folder read. Only an already bound,
    // unchanged review can survive that timestamp change. Never mint a new grant here.
    if (updated !== Date.parse(r.connectionUpdated)) {
      const owner = db.prepare('SELECT account_digest FROM box_accounts WHERE job=?').get(row.job);
      if (
        !binding ||
        previous?.version !== r.version ||
        previous.commitment !== commitment ||
        owner?.account_digest !== stamp(['box', r.account])
      )
        return false;
    }
    if (!boxOwner(ledger, row.job, r.account, true)) return false;
  }
  db.prepare('INSERT OR IGNORE INTO reserved_connections VALUES(?,?,?)').run(
    external,
    row.job,
    r.role,
  );
  if (r.role === 'box') {
    db.prepare(
      `INSERT INTO box_observations(job,connection_digest,inserted,updated) VALUES(?,?,?,?)
       ON CONFLICT(job) DO UPDATE SET connection_digest=excluded.connection_digest,
       inserted=excluded.inserted,updated=excluded.updated`,
    ).run(
      row.job,
      external,
      connection.inserted_at ? Date.parse(connection.inserted_at) : null,
      Date.parse(connection.updated_at),
    );
  }
  db.prepare(
    'INSERT INTO reviewed_processors VALUES(?,?,?,?) ON CONFLICT(job,role) DO UPDATE SET version=excluded.version,commitment=excluded.commitment',
  ).run(row.job, r.role, r.version, commitment);
  return true;
}

export async function checkConnections(
  ledger: AllocationLedger,
  fly: FlyProvisioner,
  review: Manifest,
) {
  if (review.organization !== fly.config.HERSPACE_SPRITES_ORG)
    throw new Error('Unexpected processor organization.');
  const observed = Date.now();
  const inventory = await fly.connections();
  return reconcileConnections(ledger, fly, review, {
    organization: fly.config.HERSPACE_SPRITES_ORG,
    observed,
    inventory,
  });
}

// A trusted control operator can read the organization directory with Fly CLI when the
// single-Sprite worker cannot. Its read time remains the start of the receipt lifetime.
export async function reconcileConnections(
  ledger: AllocationLedger,
  fly: FlyProvisioner,
  review: Manifest,
  observation: { organization: string; observed: number; inventory: unknown },
) {
  const { observed, organization } = observation;
  const now = Date.now();
  if (
    organization !== fly.config.HERSPACE_SPRITES_ORG ||
    organization !== review.organization ||
    !Number.isSafeInteger(observed) ||
    observed > now ||
    now - observed > 30000
  )
    throw new Error('Use a fresh connector inventory for the approved organization.');
  const { connections } = directory.parse(observation.inventory);
  const rows = ledger
    .inventory()
    .filter(
      (r) =>
        (r.status === 'ready' ||
          (r.status === 'closing' &&
            ledger.db
              .prepare("SELECT 1 FROM reviewed_processors WHERE job=? AND role='pinecone'")
              .get(r.job))) &&
        r.end > observed,
    );
  const unique = new Set(connections.map((c) => c.id));
  if (unique.size !== connections.length) throw new Error('Ambiguous connector inventory.');
  const reports = [];
  for (const row of rows) {
    const assigned = review.assignments.find((a) => a.job === row.job);
    const link = linkedBox(ledger, row.job);
    let record = assigned;
    if (link) {
      const roles: ReviewedRoute[] = (assigned?.roles ?? []).filter((r) => r.role !== 'box');
      if (
        link.status === 'active' &&
        link.route &&
        review.box &&
        link.terms === stamp(review.box)
      ) {
        const route = reviewedRoute.parse(JSON.parse(link.route));
        if (
          route.role === 'box' &&
          route.connection === link.connection &&
          route.version === link.version
        )
          roles.push(route);
      }
      record = {
        job: row.job,
        owner: assigned?.owner ?? row.owner,
        environment: assigned?.environment ?? row.environment,
        sprite: assigned?.sprite ?? row.sprite ?? '',
        roles,
      };
    }
    const selected = new Map<ReviewedRoute, Connection>();
    let issue = false;
    try {
      await fly.checkOrg(row);
      const target = await fly.find(row);
      if (!target || target.id !== row.sprite) throw new Error('Missing private destination.');
      const attached = connections.filter((c) => applicable(c, target.labels, row.name));
      if (
        (record &&
          (record.sprite !== target.id ||
            record.environment !== row.environment ||
            record.owner !== row.owner)) ||
        attached.some((c) => !record?.roles.some((r) => r.connection === c.id))
      )
        throw new Error('Different assignment.');
      for (const r of record?.roles ?? []) {
        const c = attached.find((a) => a.id === r.connection);
        if (!c || Date.parse(r.approvedAt) > observed || Date.parse(r.expiresAt) <= Date.now())
          continue;
        const updated = Date.parse(c.updated_at);
        if (
          matchesPolicy(c, r, row) &&
          (r.role === 'box'
            ? updated >= Date.parse(r.connectionUpdated) && updated <= observed
            : updated === Date.parse(r.connectionUpdated))
        )
          selected.set(r, c);
      }
    } catch {
      selected.clear();
      issue = true;
    }
    const enabled = transaction(ledger.db, () => {
      const live = ledger.lookup(row.subject);
      if (
        !live ||
        live.job !== row.job ||
        live.status !== row.status ||
        live.owner !== row.owner ||
        live.environment !== row.environment ||
        live.end <= Date.now() ||
        live.sprite !== row.sprite ||
        !row.sprite ||
        observed + inventoryLife <= Date.now()
      )
        throw new Error('Recheck the allocation.');
      const prev = ledger.db
        .prepare('SELECT sequence,observed FROM processor_inventory WHERE job=?')
        .get(row.job);
      if (prev && Number(prev.observed) > observed) throw new Error('Superseded inventory.');
      const nowLink = linkedBox(ledger, row.job);
      const stable =
        (!nowLink && !link) ||
        (nowLink &&
          link &&
          nowLink.status === link.status &&
          nowLink.version === link.version &&
          nowLink.terms === link.terms &&
          nowLink.route === link.route &&
          nowLink.changed === link.changed &&
          nowLink.connection === link.connection);
      const roles = [...selected]
        .filter(([r, c]) => {
          if (row.status === 'closing')
            return (
              r.role === 'pinecone' &&
              !!ledger.db
                .prepare(
                  "SELECT 1 FROM reviewed_processors WHERE job=? AND role='pinecone' AND version=? AND commitment=?",
                )
                .get(row.job, r.version, stamp(r))
            );
          return (r.role !== 'box' || stable) && accept(ledger, row, r, c);
        })
        .map(([route]) => route);
      const receipt = scopeReceipt.parse({
        assignment: {
          job: row.job,
          sprite: row.sprite,
          environment: row.environment,
          owner: row.owner,
          roles,
          ...(assigned?.previousReviews && {
            previousReviews: assigned.previousReviews.filter((item) =>
              roles.some((route) => route.role === item.role),
            ),
          }),
        },
        observed,
        until: Math.min(
          observed + inventoryLife,
          row.end,
          ...roles.map((r) => Date.parse(r.expiresAt)),
        ),
        sequence: Number(prev?.sequence ?? 0) + 1,
      });
      ledger.db
        .prepare(
          'INSERT INTO processor_inventory VALUES(?,?,?,?) ON CONFLICT(job) DO UPDATE SET sequence=excluded.sequence,observed=excluded.observed,receipt=excluded.receipt',
        )
        .run(row.job, receipt.sequence, observed, JSON.stringify(receipt));
      return roles;
    });
    reports.push({
      reference: row.reference,
      checked: new Date(observed).toISOString(),
      issue:
        issue ||
        (!!record &&
          enabled.length !==
            record.roles.filter((r) => row.status === 'ready' || r.role === 'pinecone').length),
      roles: enabled.map((r) => ({
        role: r.role,
        provider: connectorKey(r, connections.find((c) => c.id === r.connection)?.provider),
        version: r.version,
        reviewExpires: r.expiresAt,
      })),
    });
  }
  const unmatched = review.assignments.filter((a) => !rows.some((r) => r.job === a.job)).length;
  return { reports, unmatched, issues: unmatched + reports.filter((r) => r.issue).length };
}
