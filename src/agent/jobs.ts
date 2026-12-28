import { openNotice } from '../storage/notices.js';
import { randomUUID } from 'node:crypto';
import { forMemory } from '../vault/evidence.js';
import { recordView } from '../vault/review.js';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { GatewayError } from '../connectors/gateway.js';
import type { Memory, PineconeMemoryClient } from '../connectors/pinecone.js';
import type { ConsentLedger } from '../domain/consent.js';
import type { Store, Profile } from '../storage/repositories.js';
import { logMemory, outcomeMemory } from './memory.js';

export type JobContext = {
  db: DatabaseSync;
  profile: Profile;
  now: Date;
  store: Store;
  memory: PineconeMemoryClient;
  consent: ConsentLedger;
};
const jobRecord = z.object({
  source_id: z.string(),
  revision: z.number(),
  grant_id: z.number(),
  document_grant_id: z.number().nullable(),
  status: z.enum(['pending', 'sending', 'retry', 'uncertain', 'complete', 'failed', 'cancelled']),
  attempts: z.number(),
  next_at: z.string().nullable(),
  lease_until: z.string().nullable(),
});
type Job = z.infer<typeof jobRecord>;
export function enqueueMemory(
  scope: JobContext,
  sourceId: string,
  occurredAt: string,
  document = false,
) {
  const { db, profile, consent } = scope;
  if (openNotice(db, profile.id)) return;
  const grant = consent.atCapture('memory', occurredAt);
  const extra = document ? consent.atCapture('document-memory', occurredAt) : null;
  if (!grant || extra === 0) return;
  db.prepare(
    `INSERT OR IGNORE INTO provider_jobs(profile_id,source_id,revision,destination,grant_id,document_grant_id,status,operation_id,support_reference,updated_at,evidence)
    SELECT profile_id,source_id,revision,'memory',?,?,'pending',?,?,?,'none' FROM entry_sources
    WHERE profile_id=? AND source_id=? AND removed_at IS NULL`,
  ).run(grant, extra, randomUUID(), randomUUID(), scope.now.toISOString(), profile.id, sourceId);
}
function jobFor(scope: JobContext, sourceId: string) {
  const row = scope.db
    .prepare(
      `SELECT * FROM provider_jobs WHERE profile_id=? AND source_id=? AND destination='memory' ORDER BY revision DESC LIMIT 1`,
    )
    .get(scope.profile.id, sourceId);
  return row ? jobRecord.parse(row) : null;
}
function source(scope: JobContext, job: Job): Memory | null {
  const { store, profile, db, consent } = scope;
  if (
    consent.grant('memory') !== job.grant_id ||
    (job.document_grant_id !== null && job.document_grant_id !== consent.grant('document-memory'))
  )
    return null;
  const row = db
    .prepare(
      `SELECT s.* FROM entry_sources s JOIN provider_jobs j USING(profile_id,source_id,revision)
       WHERE s.profile_id=? AND s.source_id=? AND s.revision=? AND s.removed_at IS NULL
       AND j.destination='memory' AND j.status='sending'`,
    )
    .get(profile.id, job.source_id, job.revision);
  if (!row) return null;
  const id = job.source_id;
  if (row.kind === 'log' || row.kind === 'movement') {
    const value = store.logs.get(id);
    if (
      !value ||
      value.profile_id !== profile.id ||
      store.conversations.get('checkin-' + id)?.safety_level === 'urgent'
    )
      return null;
    const memory = logMemory(value, !!row.episode_id || profile.mode === 'pregnancy');
    return memory.text.trim() ? memory : null;
  }
  if (row.kind === 'care') {
    const value = store.sessions.get(id);
    return value?.profile_id === profile.id && value.completed_at ? outcomeMemory(value) : null;
  }
  if (row.kind === 'report' && job.document_grant_id !== null) {
    const report = store.records.get(id);
    if (!report || report.profile_id !== profile.id) return null;
    const view = recordView(store, report);
    if (view.reviewStatus !== 'reviewed' || !view.biomarkers_json.length) return null;
    return {
      id,
      profileId: profile.id,
      document: true,
      kind: report.record_kind === 'ultrasound' ? 'pregnancy_note' : 'lab_finding',
      text: forMemory(view.biomarkers_json),
      metadata: { recordedDate: view.recorded_date },
    };
  }
  if (row.kind === 'conversation') {
    const value = store.conversations.get(id);
    if (!value || value.profile_id !== profile.id || value.safety_level === 'urgent') return null;
    return {
      id,
      profileId: profile.id,
      kind: 'conversation_summary',
      text: value.transcript.slice(0, 500),
      metadata: { recordedDate: String(row.local_date) },
    };
  }
  return null;
}

export async function processMemory(scope: JobContext, sourceId: string) {
  const { db, profile, now, memory, consent } = scope;
  const job = jobFor(scope, sourceId);
  const timestamp = now.toISOString();
  if (!job || openNotice(db, profile.id)) return 'off' as const;
  if (job.status === 'complete') return consent.canRecall(sourceId) ? job.status : 'cancelled';
  if (
    ['failed', 'cancelled'].includes(job.status) ||
    (job.next_at && job.next_at > timestamp) ||
    (job.lease_until && job.lease_until > timestamp)
  )
    return job.status;
  const attempts = job.attempts;
  const lease = new Date(now.getTime() + 180000).toISOString();
  const condition = "WHERE profile_id=? AND source_id=? AND revision=? AND destination='memory'";
  const args = [profile.id, sourceId, job.revision];
  const claimed = db
    .prepare(
      "UPDATE provider_jobs SET status='sending',attempts=attempts+1,lease_until=?,next_at=NULL,updated_at=?,evidence=CASE WHEN status IN ('sending','uncertain') THEN 'unknown' ELSE evidence END " +
        condition +
        ' AND status=? AND attempts=?',
    )
    .run(lease, timestamp, ...args, job.status, job.attempts);
  if (!claimed.changes) return jobFor(scope, sourceId)?.status ?? 'cancelled';
  function finish(
    state: Job['status'],
    retry = false,
    evidence: 'confirmed' | 'accepted' | 'unknown' | 'refused' | 'none' = 'unknown',
  ) {
    const next = retry
      ? new Date(now.getTime() + (attempts === 0 ? 30000 : 120000)).toISOString()
      : null;
    db.prepare(
      'UPDATE provider_jobs SET status=?,next_at=?,lease_until=NULL,evidence=?,updated_at=? ' +
        condition +
        " AND status='sending' AND lease_until=?",
    ).run(state, next, evidence, timestamp, ...args, lease);
    return jobFor(scope, sourceId)?.status ?? 'cancelled';
  }
  const current = source(scope, job);
  if (!current) return finish('cancelled', false, attempts ? 'unknown' : 'none');
  try {
    const uncertain = job.status === 'uncertain' || job.status === 'sending';
    const lookup = () => memory.hasRevision(profile.id, sourceId, job.revision);
    const received =
      uncertain &&
      (await (current.document ? consent.withDocument('document-memory', lookup) : lookup()));
    if (!source(scope, job)) return finish('cancelled');
    if (received) consent.remember(sourceId, current.document, job.revision);
    else if (attempts >= 3) return finish('failed');
    else {
      const save = () =>
        memory.upsertMemory({
          ...current,
          metadata: { ...current.metadata, revision: job.revision },
        });
      if (current.document)
        await consent.whileCurrent(() => {
          if (!source(scope, job)) throw new Error('The review changed before transfer.');
        }, save);
      else await save();
    }
    if (!source(scope, job)) return finish('cancelled');
    if (current.document) scope.store.records.update(sourceId, { pinecone_synced: 1 });
    return finish('complete', false, received ? 'confirmed' : 'accepted');
  } catch (error) {
    if (!source(scope, job)) return finish('cancelled');
    const refused =
      error instanceof GatewayError &&
      error.status >= 400 &&
      error.status < 500 &&
      ![408, 429].includes(error.status);
    const limited =
      error instanceof GatewayError &&
      error.status === 429 &&
      ['pending', 'retry'].includes(job.status);
    const evidence =
      (refused || limited) && !['uncertain', 'sending'].includes(job.status)
        ? 'refused'
        : 'unknown';
    if (job.attempts >= 2 || !(error instanceof GatewayError) || refused)
      return finish('failed', false, evidence);
    return finish(limited ? 'retry' : 'uncertain', true, evidence);
  }
}

export async function drainMemory(scope: JobContext) {
  const now = scope.now.toISOString();
  const due = scope.db
    .prepare(
      `SELECT j.source_id FROM provider_jobs j JOIN entry_sources s USING(profile_id,source_id,revision)
    WHERE j.profile_id=? AND j.destination='memory' AND j.status IN ('pending','retry','uncertain','sending')
    AND (j.next_at IS NULL OR j.next_at<=?) AND (j.lease_until IS NULL OR j.lease_until<=?) AND s.removed_at IS NULL
    ORDER BY s.received_at LIMIT 10`,
    )
    .all(scope.profile.id, now, now);
  for (const row of due) await processMemory(scope, String(row.source_id));
}
