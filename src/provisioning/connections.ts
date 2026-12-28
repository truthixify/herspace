import { fstatSync, openSync, closeSync, constants, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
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
  if (!isAbsolute(path)) throw new Error('Use an absolute review path.');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    if (
      !s.isFile() ||
      (s.mode & 0o077) !== 0 ||
      (s.uid !== 0 && s.uid !== process.getuid?.()) ||
      s.size > 1_048_576 ||
      s.nlink !== 1
    )
      throw new Error('Use a private review file.');
    return manifest.parse(JSON.parse(readFileSync(fd, 'utf8')));
  } finally {
    closeSync(fd);
  }
}

const instant = z.iso.datetime({ offset: true });
const connection = z.object({
  id: z.string(),
  provider: z.string(),
  sprite_count: z.int().nonnegative(),
  updated_at: instant,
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
});
export const directory = z.object({ connections: z.array(connection) });
export type Connection = z.infer<typeof connection>;
export function scoped(c: Connection, r: ReviewedRoute, row: Allocation) {
  const p = c.access_policy;
  if (
    c.id !== r.connection ||
    c.provider !== connectorKey(r) ||
    c.needs_reauth ||
    c.sprite_count !== 1 ||
    Date.parse(c.updated_at) !== Date.parse(r.connectionUpdated) ||
    Date.parse(r.approvedAt) < Date.parse(c.updated_at) ||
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
      c.connection_type === 'oauth' &&
      c.provider_account_id === r.account &&
      c.scopes?.trim() === 'root_readwrite'
    );
  if (r.role === 'workos') {
    const base = c.provider_info.base_api_url;
    return typeof base === 'string' && /^https:\/\/api\.workos\.com\/?$/.test(base);
  }
  return c.connection_type === 'api_key' || c.connection_type === 'provisioned';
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
function accept(ledger: AllocationLedger, row: Allocation, r: ReviewedRoute) {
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
  if (r.role === 'box' && !boxOwner(ledger, row.job, r.account, true)) return false;
  db.prepare('INSERT OR IGNORE INTO reserved_connections VALUES(?,?,?)').run(
    external,
    row.job,
    r.role,
  );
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
  const observed = Date.now();
  if (review.organization !== fly.config.HERSPACE_SPRITES_ORG)
    throw new Error('Unexpected processor organization.');
  const rows = ledger.inventory().filter((r) => r.status === 'ready' && r.end > observed);
  const { connections } = directory.parse(await fly.connections());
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
    let selected: ReviewedRoute[] = [];
    let issue = false;
    try {
      await fly.checkOrg(row);
      const target = await fly.find(row);
      if (!target) throw new Error('Missing private destination.');
      const attached = connections.filter((c) => applicable(c, target.labels, row.name));
      if (
        (record &&
          (record.sprite !== target.id ||
            record.environment !== row.environment ||
            record.owner !== row.owner)) ||
        attached.some((c) => !record?.roles.some((r) => r.connection === c.id))
      )
        throw new Error('Different assignment.');
      selected = (record?.roles ?? []).filter((r) => {
        const c = attached.find((a) => a.id === r.connection);
        return (
          !!c &&
          Date.parse(r.approvedAt) <= observed &&
          Date.parse(r.expiresAt) > Date.now() &&
          scoped(c, r, row)
        );
      });
    } catch {
      issue = true;
    }
    const enabled = transaction(ledger.db, () => {
      const live = ledger.lookup(row.subject);
      if (
        !live ||
        live.job !== row.job ||
        live.status !== 'ready' ||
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
          nowLink.connection === link.connection);
      const roles = selected.filter((r) => (r.role !== 'box' || stable) && accept(ledger, row, r));
      const receipt = scopeReceipt.parse({
        assignment: {
          job: row.job,
          sprite: row.sprite,
          environment: row.environment,
          owner: row.owner,
          roles,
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
      issue: issue || (!!record && enabled.length !== record.roles.length),
      roles: enabled.map((r) => ({
        role: r.role,
        provider: connectorKey(r),
        version: r.version,
        reviewExpires: r.expiresAt,
      })),
    });
  }
  const unmatched = review.assignments.filter((a) => !rows.some((r) => r.job === a.job)).length;
  return { reports, unmatched, issues: unmatched + reports.filter((r) => r.issue).length };
}
