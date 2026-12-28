import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Purpose } from '../domain/consent.js';

export function createOperations(db: DatabaseSync) {
  db.exec(`
 ALTER TABLE provider_jobs ADD COLUMN operation_id TEXT;
 ALTER TABLE provider_jobs ADD COLUMN support_reference TEXT;
 ALTER TABLE provider_jobs ADD COLUMN updated_at TEXT;
 ALTER TABLE provider_jobs ADD COLUMN evidence TEXT CHECK(evidence IN ('none','unknown','accepted','confirmed','refused'));
 CREATE UNIQUE INDEX operation_id ON provider_jobs(operation_id);
 CREATE INDEX latest_job ON provider_jobs(profile_id,destination,updated_at DESC);
 CREATE TABLE provider_requests(
   id TEXT PRIMARY KEY,reference TEXT NOT NULL UNIQUE,profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
   grant_id INTEGER NOT NULL,purpose TEXT NOT NULL,recipient TEXT NOT NULL,destination TEXT NOT NULL,
   version INTEGER NOT NULL,started TEXT NOT NULL,deadline TEXT NOT NULL,finished TEXT,
   outcome TEXT NOT NULL CHECK(outcome IN ('sending','response','unknown','refused','failed'))
 ) STRICT;
 CREATE INDEX recent_request ON provider_requests(profile_id,purpose,destination,started DESC);
 `);
  // Earlier jobs have no independent delivery evidence. Keep that uncertainty after upgrading.
  const add = db.prepare(
    'UPDATE provider_jobs SET operation_id=?,support_reference=? WHERE rowid=?',
  );
  for (const row of db.prepare('SELECT rowid FROM provider_jobs').all())
    add.run(randomUUID(), randomUUID(), row.rowid!);
}

const exchange = z.object({
  id: z.uuid(),
  reference: z.uuid(),
  recipient: z.string(),
  version: z.int().positive(),
  grant_id: z.int().positive(),
  started: z.iso.datetime(),
  deadline: z.iso.datetime(),
  finished: z.iso.datetime().nullable(),
  outcome: z.enum(['sending', 'response', 'unknown', 'refused', 'failed']),
});
const memory = z.object({
  operation_id: z.uuid(),
  sent_at: z.iso.datetime().nullable(),
  accepted_at: z.iso.datetime().nullable(),
  confirmed_at: z.iso.datetime().nullable(),
  retrieved_at: z.iso.datetime().nullable(),
  support_reference: z.uuid(),
  version: z.int().positive(),
  source_id: z.string(),
  revision: z.int().positive(),
  grant_id: z.int().positive(),
  document_grant_id: z.int().positive().nullable(),
  attempts: z.int().nonnegative(),
  next_at: z.iso.datetime().nullable(),
  updated_at: z.iso.datetime().nullable(),
  lease_until: z.iso.datetime().nullable(),
  evidence: z.enum(['none', 'unknown', 'accepted', 'confirmed', 'refused']).nullable(),
  status: z.enum(['pending', 'sending', 'retry', 'uncertain', 'complete', 'failed', 'cancelled']),
});
type Context = {
  db: DatabaseSync;
  purpose: Purpose;
  destination: string;
  now: string;
  grant: number;
  parentGrant: number;
};
export function beginExchange(
  db: DatabaseSync,
  purpose: Purpose,
  recipient: string,
  grant: number,
  destination: string,
  version: number,
  timeout: number,
  clock: () => Date,
  id: string = randomUUID(),
) {
  const start = clock();
  const until = new Date(start.getTime() + timeout);
  db.prepare(
    `INSERT INTO provider_requests(id,reference,profile_id,grant_id,purpose,recipient,destination,version,started,deadline,outcome)
   VALUES(?,?,'owner',?,?,?,?,?,?,?,'sending')`,
  ).run(
    id,
    randomUUID(),
    grant,
    purpose,
    recipient,
    destination,
    version,
    start.toISOString(),
    until.toISOString(),
  );
  return (status: number) => {
    const at = clock().toISOString();
    const outcome =
      status >= 200 && status < 300
        ? 'response'
        : status === 0 || status >= 500 || status === 408
          ? 'unknown'
          : status === 401 || status === 403 || status === 405
            ? 'refused'
            : 'failed';
    db.prepare(
      "UPDATE provider_requests SET outcome=?,finished=? WHERE id=? AND outcome='sending'",
    ).run(outcome, at, id);
    db.prepare(
      `DELETE FROM provider_requests WHERE rowid IN (
   SELECT rowid FROM provider_requests WHERE profile_id='owner' AND purpose=? AND (finished IS NOT NULL OR deadline<=?)
   ORDER BY rowid DESC LIMIT -1 OFFSET 40)`,
    ).run(purpose, at);
  };
}
function lastRequest(ctx: Context, id?: string) {
  const row = ctx.db
    .prepare(
      `SELECT * FROM provider_requests WHERE profile_id='owner' AND purpose=? AND destination=?
  ${id ? 'AND id=?' : ''} ORDER BY started DESC,rowid DESC LIMIT 1`,
    )
    .get(ctx.purpose, ctx.destination, ...(id ? [id] : []));
  if (!row) return null;
  const request = exchange.parse(row);
  const audit =
    ctx.purpose === 'audit'
      ? ctx.db
          .prepare('SELECT status,confirmed_at FROM audit_events WHERE reference=? AND grant_id=?')
          .get(request.id, request.grant_id)
      : undefined;
  const verified = audit?.status === 'confirmed';
  const stage = verified
    ? 'complete'
    : audit?.status === 'failed'
      ? 'failed'
      : audit?.status === 'unknown'
        ? 'unknown'
        : request.outcome === 'sending' && request.deadline <= ctx.now
          ? 'unknown'
          : request.outcome;
  return {
    id: request.id,
    reference: request.reference,
    kind: 'request' as const,
    purpose: ctx.purpose,
    recipient: request.recipient,
    version: request.version,
    at: verified ? String(audit?.confirmed_at) : (request.finished ?? request.started),
    currentGrant: request.grant_id === ctx.grant,
    stage,
    attempts: 1,
    destinationState: verified
      ? ('confirmed' as const)
      : audit?.status === 'accepted'
        ? ('accepted' as const)
        : stage === 'sending'
          ? ('pending' as const)
          : stage === 'response'
            ? ('response' as const)
            : stage,
    retryEligible: false,
    retryAt: null,
    revision: null,
  };
}

function lastWrite(ctx: Context, id?: string) {
  if (ctx.purpose !== 'memory' && ctx.purpose !== 'document-memory') return null;
  const document = ctx.purpose === 'document-memory';
  const row = ctx.db
    .prepare(
      `SELECT j.*, c.version,m.sent_at,m.accepted_at,m.confirmed_at,m.retrieved_at FROM provider_jobs j
  LEFT JOIN memory_copies m ON m.profile_id=j.profile_id AND m.operation_id=j.operation_id
  JOIN consent_events c ON c.id=${document ? 'j.document_grant_id' : 'j.grant_id'} AND c.profile_id=j.profile_id
  JOIN entry_sources s ON s.profile_id=j.profile_id AND s.source_id=j.source_id AND s.revision=j.revision
  WHERE j.profile_id='owner' AND j.destination='memory' AND c.destination=? AND c.purpose=? AND s.removed_at IS NULL
  AND j.document_grant_id IS ${document ? 'NOT ' : ''}NULL ${id ? 'AND j.operation_id=?' : ''}
  ORDER BY j.updated_at DESC, j.rowid DESC LIMIT 1`,
    )
    .get(ctx.destination, ctx.purpose, ...(id ? [id] : []));
  if (!row) return null;
  const job = memory.parse(row);
  const expired = job.status === 'sending' && (!job.lease_until || job.lease_until <= ctx.now);
  const stage = expired ? 'uncertain' : job.status;
  const currentGrant = document
    ? ctx.grant === job.document_grant_id && ctx.parentGrant === job.grant_id
    : ctx.grant === job.grant_id;
  const scheduled = currentGrant && ['retry', 'pending', 'uncertain'].includes(stage);
  const destinationState =
    job.evidence === 'accepted'
      ? 'accepted'
      : stage === 'pending'
        ? 'pending'
        : stage === 'sending'
          ? job.evidence === 'unknown'
            ? 'unknown'
            : 'pending'
          : stage === 'uncertain'
            ? 'unknown'
            : (job.evidence ?? 'unknown');
  const summary = {
    id: job.operation_id,
    reference: job.support_reference,
    kind: 'memory-write' as const,
    purpose: ctx.purpose,
    recipient: 'Pinecone',
    version: job.version,
    at: job.updated_at,
    currentGrant,
    stage,
    attempts: job.attempts,
    destinationState,
    retryEligible: scheduled && (!job.next_at || job.next_at <= ctx.now),
    retryAt: scheduled ? job.next_at : null,
    revision: job.revision,
    sentAt: job.sent_at,
    acceptedAt: job.accepted_at,
    confirmedAt: job.confirmed_at,
    retrievedAt: job.retrieved_at,
  };
  return { summary, sourceId: job.source_id };
}
export function serviceActivity(ctx: Context) {
  const recentRequest = lastRequest(ctx);
  const write = lastWrite(ctx);
  return { recentRequest, latestJob: write?.summary ?? recentRequest };
}
export function operationDetails(ctx: Context, id: string) {
  const write = lastWrite(ctx, id);
  if (write) return { ...write.summary, affectedRecord: write.sourceId };
  const request = lastRequest(ctx, id);
  return request ? { ...request, affectedRecord: null } : null;
}
