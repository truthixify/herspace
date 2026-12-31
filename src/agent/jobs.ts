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
import { bindMemory } from '../storage/memory.js';
import { transaction } from '../storage/db.js';
import { logMemory, outcomeMemory, outcomeSummary, memoryTopics } from './memory.js';

export type JobContext = {
  queueMemory?: () => void;
  db: DatabaseSync;
  profile: Profile;
  now: Date;
  store: Store;
  memory: PineconeMemoryClient;
  consent: ConsentLedger;
};
const jobRecord = z.object({
  operation_id: z.uuid(),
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
function jobFor(scope: Pick<JobContext, 'db' | 'profile'>, sourceId: string) {
  const row = scope.db
    .prepare(
      `SELECT * FROM provider_jobs WHERE profile_id=? AND source_id=? AND destination='memory' ORDER BY revision DESC LIMIT 1`,
    )
    .get(scope.profile.id, sourceId);
  return row ? jobRecord.parse(row) : null;
}

export async function recallConfirmedOutcome(
  scope: Omit<JobContext, 'now'>,
  id: string,
  revision: number,
  date: string,
) {
  const { db, profile, store, consent, memory } = scope;
  const job = jobFor(scope, id);
  const session = store.sessions.get(id);
  if (
    !session?.completed_at ||
    session.profile_id !== profile.id ||
    job?.status !== 'complete' ||
    job.revision !== revision ||
    job.document_grant_id !== null ||
    job.grant_id !== consent.grant('memory') ||
    !consent.canRecall(id, false, revision)
  )
    return null;
  const copy = bindMemory(db, job, outcomeSummary(session, date), memory.routing, 'existing');
  const result = await memory.recallOutcome(copy.outgoing, copy.accepted);
  return result?.id === id ? result : null;
}

function source(scope: JobContext, job: Job): Memory | null {
  const { store, profile, db, consent } = scope;
  const preview = globalThis.__HERSPACE_DEV__ && scope.memory.preview;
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
    const memory = logMemory(
      preview
        ? value
        : {
            ...value,
            symptoms_json: value.symptoms_json
              .map((item) => memoryTopics(item.replaceAll('_', ' ')))
              .filter(Boolean),
            free_text: memoryTopics(value.free_text),
            cravings: value.cravings ? 'reported' : null,
          },
      !!row.episode_id || (preview && profile.mode === 'pregnancy'),
    );
    return memory.text.trim() ? memory : null;
  }
  if (row.kind === 'care') {
    const value = store.sessions.get(id);
    if (value?.profile_id !== profile.id || !value.completed_at) return null;
    if (!preview) return outcomeSummary(value, String(row.local_date));
    const outcome = outcomeMemory(value);
    outcome.metadata.recordedDate = String(row.local_date);
    outcome.text = outcome.text.replace(/\s+/g, ' ').trim();
    return outcome;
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
    const text = preview ? value.transcript.slice(0, 500) : memoryTopics(value.transcript);
    if (!text) return null;
    return {
      id,
      profileId: profile.id,
      kind: 'conversation_summary',
      text,
      metadata: { recordedDate: String(row.local_date) },
    };
  }
  return null;
}

export function memoryStatus(
  scope: JobContext,
  sourceId: string,
  revision?: number,
  schedule?: () => void,
) {
  const job = jobFor(scope, sourceId);
  if (!job || (revision !== undefined && job.revision !== revision)) return 'off' as const;
  if (
    job.grant_id !== scope.consent.grant('memory') ||
    (job.document_grant_id !== null &&
      job.document_grant_id !== scope.consent.grant('document-memory'))
  )
    return 'cancelled' as const;
  if (job.status === 'complete' && !scope.consent.canRecall(sourceId, false, job.revision))
    return 'uncertain' as const;
  if (!['complete', 'cancelled', 'failed'].includes(job.status)) schedule?.();
  return job.status;
}

export async function committedMemory(scope: JobContext, sourceId: string) {
  if (!scope.queueMemory) return processMemory(scope, sourceId);
  return memoryStatus(scope, sourceId, undefined, scope.queueMemory);
}

export async function processMemory(scope: JobContext, sourceId: string) {
  const { db, profile, now, memory, consent } = scope;
  const job = jobFor(scope, sourceId);
  const timestamp = now.toISOString();
  const time = () => (globalThis.__HERSPACE_DEV__ ? timestamp : new Date().toISOString());
  if (!job || openNotice(db, profile.id)) return 'off' as const;
  if (job.status === 'complete')
    return consent.canRecall(sourceId, false, job.revision) ? job.status : 'cancelled';
  if (
    !consent.grant('memory') ||
    (job.document_grant_id !== null && !consent.grant('document-memory'))
  )
    return job.status;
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
      "UPDATE provider_jobs SET status='sending',attempts=attempts+1,lease_until=?,next_at=NULL,updated_at=?,evidence=CASE WHEN status IN ('sending','uncertain') AND evidence!='accepted' THEN 'unknown' ELSE evidence END " +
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
      ? new Date(Date.parse(time()) + (attempts === 0 ? 30000 : 120000)).toISOString()
      : null;
    db.prepare(
      'UPDATE provider_jobs SET status=?,next_at=?,lease_until=NULL,evidence=?,updated_at=? ' +
        condition +
        " AND status='sending' AND lease_until=?",
    ).run(state, next, evidence, time(), ...args, lease);
    return jobFor(scope, sourceId)?.status ?? 'cancelled';
  }
  const current = source(scope, job);
  if (!current) return finish('cancelled', false, attempts ? 'unknown' : 'none');
  const uncertain = job.status === 'uncertain' || job.status === 'sending';
  let accepted = false;
  let dispatched = uncertain;
  const verify = () => {
    if (
      !source(scope, job) ||
      openNotice(db, profile.id) ||
      !db
        .prepare(
          "SELECT 1 FROM provider_jobs WHERE operation_id=? AND lease_until=? AND status='sending'",
        )
        .get(job.operation_id, lease)
    )
      throw new Error('The approved source changed.');
  };
  try {
    if (globalThis.__HERSPACE_DEV__ && memory.preview) {
      await memory.upsertMemory({
        ...current,
        metadata: { ...current.metadata, revision: job.revision },
      });
      verify();
      if (current.document) scope.store.records.update(sourceId, { pinecone_synced: 1 });
      return finish('complete', false, 'accepted');
    }
    const copy = bindMemory(db, job, current, memory.routing);
    accepted = copy.accepted;
    const deliver = async () => {
      const reconcile =
        job.status === 'uncertain' &&
        attempts === 3 &&
        copy.sent &&
        !accepted &&
        !current.document &&
        (current.kind === 'symptom_episode' || current.kind === 'relief_outcome');
      if (reconcile) {
        // A missing acknowledgement alone never authorizes another write. Match the exact
        // destination and revision again after the delayed reads, before reusing its ID.
        verify();
        if (await memory.hasRevision(copy.outgoing, { accepted })) return true;
        verify();
      }
      if (reconcile || (!uncertain && !accepted && (!copy.sent || job.status === 'retry'))) {
        await memory.upsertMemory(copy.outgoing, () => {
          verify();
          copy.mark('sent_at', time());
          dispatched = true;
        });
        accepted = true;
        verify();
        transaction(db, () => {
          copy.mark('accepted_at', time());
          db.prepare(
            "UPDATE provider_jobs SET evidence='accepted',updated_at=? WHERE operation_id=? AND lease_until=?",
          ).run(time(), job.operation_id, lease);
        });
      }
      verify();
      return memory.hasRevision(copy.outgoing, { accepted });
    };
    const found = await consent.whileCurrent(verify, () =>
      current.document ? consent.withDocument('document-memory', deliver) : deliver(),
    );
    verify();
    if (!found)
      return finish(
        attempts >= 4 ? 'failed' : 'uncertain',
        attempts < 4,
        accepted ? 'accepted' : 'unknown',
      );
    return transaction(db, () => {
      verify();
      copy.mark('confirmed_at', time());
      consent.remember(sourceId, current.document, job.revision);
      if (!consent.canRecall(sourceId, false, job.revision))
        throw new Error('Memory approval expired.');
      if (current.document) scope.store.records.update(sourceId, { pinecone_synced: 1 });
      return finish('complete', false, 'confirmed');
    });
  } catch (error) {
    if (!source(scope, job)) return finish('cancelled', false, dispatched ? 'unknown' : 'none');
    consent.report('pinecone', false);
    const status = error instanceof GatewayError ? error.status : 0;
    const limited = status === 429 && !uncertain && !accepted;
    const refused = status >= 400 && status < 500 && ![408, 429].includes(status);
    if (limited || (refused && !uncertain && !accepted))
      return finish(
        limited && attempts < 2 ? 'retry' : 'failed',
        limited && attempts < 2,
        'refused',
      );
    if (!dispatched) return finish('failed', false, 'none');
    return finish(
      attempts >= 4 || refused ? 'failed' : 'uncertain',
      attempts < 4 && !refused,
      accepted ? 'accepted' : 'unknown',
    );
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
  let processed = 0;
  for (const row of due) {
    if (openNotice(scope.db, scope.profile.id)) break;
    const id = String(row.source_id);
    const job = jobFor(scope, id);
    if (
      !job ||
      !scope.consent.allows('memory') ||
      (job.document_grant_id !== null && !scope.consent.allows('document-memory'))
    )
      continue;
    await processMemory(
      { ...scope, now: globalThis.__HERSPACE_DEV__ ? scope.now : new Date() },
      id,
    );
    processed++;
  }
  return processed;
}
