import { documentInfo } from './original.js';
import { reportValueProblem } from './documents.js';
import { forMemory, locateValues, reviewPermissions } from './evidence.js';
import { sourceInfo } from './import.js';
import { sampleRecordPdf } from './pdf.js';
import { extractRecord } from './pdf-extractor.js';
import { z } from 'zod';
import { transaction } from '../storage/db.js';
import {
  biomarkerSchema,
  type MedicalRecord,
  type Store,
  type Biomarker,
} from '../storage/repositories.js';
import { findSource, retireRevision } from '../storage/history.js';
import { formatBiomarker } from './pdf-extractor.js';
import type { ConsentLedger } from '../domain/consent.js';
import { HTTPError } from '../server/http.js';
import { checkRevision } from '../server/pregnancies.js';
import { enqueueMemory, committedMemory, type JobContext } from '../agent/jobs.js';

const clean = z
  .string()
  .trim()
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]*$/u);
const amendment = biomarkerSchema
  .extend({
    name: clean.min(1).max(48),
    value: z.union([z.number().finite(), clean.min(1).max(24)]),
    unit: clean.max(24),
  })
  .strict()
  .refine(
    (value) =>
      !!value.unit ||
      (typeof value.value === 'string' && !/^[\s+.,\d<>≤≥=%-]+$/u.test(value.value)),
    'Include the unit shown in the report.',
  );
const decision = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('confirm'), index: z.int().nonnegative() }),
  z.strictObject({ action: z.literal('amend'), index: z.int().nonnegative(), result: amendment }),
  z.strictObject({ action: z.literal('exclude'), index: z.int().nonnegative() }),
]);
const decisions = z.array(decision).max(1000);
const submission = z.strictObject({
  sourceVersion: z.int().positive(),
  decisions,
  permissions: z
    .strictObject({
      memory: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      model: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .optional(),
  shareWithMemory: z.boolean().default(false),
  shareWithModel: z.boolean().default(false),
});
export type ResultDecision = z.infer<typeof decision>;

export function reviewFor(store: Store, record: MedicalRecord) {
  const db = store.records.connection();
  const owner = record.profile_id,
    id = record.id;
  const source = findSource(db, owner, id);
  const revision = source?.revision ?? 1;
  const version = Number(
    db
      .prepare('SELECT MAX(version) n FROM report_extractions WHERE profile_id=? AND source_id=?')
      .get(owner, id)?.n ?? 0,
  );
  const row = db
    .prepare(
      'SELECT * FROM report_reviews WHERE profile_id=? AND source_id=? AND version=? AND revision=?',
    )
    .get(owner, id, version, revision);
  const choices = row ? decisions.parse(JSON.parse(String(row.decisions_json))) : [];
  const approved: Biomarker[] = [];
  for (const d of choices) {
    const value = record.biomarkers_json[d.index];
    if (value && d.action !== 'exclude') approved.push(d.action === 'confirm' ? value : d.result);
  }
  const status: 'none' | 'pending' | 'reviewed' | 'excluded' = !record.biomarkers_json.length
    ? 'none'
    : !row
      ? 'pending'
      : approved.length
        ? 'reviewed'
        : 'excluded';
  return {
    revision,
    sourceVersion: version,
    reviewStatus: status,
    decisions: choices,
    approved,
    reviewedAt: row ? String(row.reviewed_at) : null,
    provenance: row ? String(row.provenance) : null,
    modelGrant: row?.model_grant ?? null,
    documentGrant: row?.document_grant ?? null,
  };
}

export function recordView(store: Store, record: MedicalRecord) {
  const { id, profile_id, filename, record_kind, recorded_date, pinecone_synced } = record;
  const review = reviewFor(store, record);
  const boxSource = sourceInfo(store, record);
  const original = review.sourceVersion ? documentInfo(store, record, review.sourceVersion) : null;
  const brief =
    record_kind === 'visit_brief'
      ? store.records
          .connection()
          .prepare(
            'SELECT outdated,destination FROM brief_files WHERE profile_id=? AND source_id=?',
          )
          .get(profile_id, id)
      : null;
  return {
    id,
    filename,
    record_kind,
    recorded_date,
    pinecone_synced,
    biomarkers_json: review.approved,
    boxSource,
    original: original
      ? { bytes: original.bytes, sha256: original.sha256, reportedDate: original.reportedDate }
      : null,
    summary: boxSource?.superseded
      ? 'This Box source changed or is no longer available. Select the current version to review it.'
      : review.reviewStatus === 'pending'
        ? 'Review extracted results before using them.'
        : review.reviewStatus === 'excluded'
          ? 'Results excluded.'
          : review.approved.length
            ? review.approved.map(formatBiomarker).join(' · ')
            : record.summary,
    revision: review.revision,
    sourceVersion: review.sourceVersion,
    reviewStatus: review.reviewStatus,
    reviewedAt: review.reviewedAt,
    outdated: !!brief?.outdated,
    destination: brief ? String(brief.destination) : null,
  };
}

export function modelApproved(store: Store, owner: string, id: string, consent: ConsentLedger) {
  const record = store.records.get(id);
  if (!record || record.profile_id !== owner || record.record_kind === 'visit_brief') return false;
  const review = reviewFor(store, record);
  return (
    !!review.approved.length &&
    consent.allows('document-model') &&
    review.modelGrant === consent.grant('model') &&
    review.documentGrant === consent.grant('document-model')
  );
}

export function reviewSharing(store: Store, record: MedicalRecord, consent: ConsentLedger) {
  const { revision } = reviewFor(store, record);
  const memory =
    consent.allows('document-memory') &&
    !!store.records
      .connection()
      .prepare(
        "SELECT 1 FROM provider_jobs WHERE profile_id=? AND source_id=? AND revision=? AND destination='memory' AND grant_id=? AND document_grant_id=? AND status!='cancelled'",
      )
      .get(
        record.profile_id,
        record.id,
        revision,
        consent.grant('memory'),
        consent.grant('document-memory'),
      );
  return { memory, model: modelApproved(store, record.profile_id, record.id, consent) };
}

export function reviewEvidence(
  store: Store,
  record: MedicalRecord,
  now: Date,
  body: unknown,
  expected: string | undefined,
  consent?: ConsentLedger,
) {
  const input = submission.parse(body);
  const db = store.records.connection();
  const source = findSource(db, record.profile_id, record.id);
  if (!source || record.record_kind === 'visit_brief')
    throw new HTTPError(404, 'Report unavailable.');
  checkRevision(source.revision, expected);
  const previous = reviewFor(store, record);
  if (sourceInfo(store, record)?.superseded)
    throw new HTTPError(
      409,
      'This source changed. Import the current version before reviewing it.',
    );
  if (previous.sourceVersion !== input.sourceVersion)
    throw new HTTPError(412, 'The original report changed. Review the latest extraction.');
  const indexes = new Set(input.decisions.map((d) => d.index));
  if (
    !indexes.size ||
    indexes.size !== input.decisions.length ||
    indexes.size !== record.biomarkers_json.length ||
    input.decisions.some((d) => !record.biomarkers_json[d.index])
  )
    throw new HTTPError(422, 'Choose once for every result before saving.');
  const { evidence } = locateValues(store, record, input.sourceVersion);
  const included: Biomarker[] = [];
  input.decisions.sort((a, b) => a.index - b.index);
  for (const choice of input.decisions) {
    const reading = evidence[choice.index];
    if (choice.action === 'amend') {
      const issue = reportValueProblem(choice.result.value);
      if (issue) throw new HTTPError(422, issue);
    }
    if (
      choice.action === 'confirm' &&
      (!reading || reading.basis === 'uncertain' || reading.clipped)
    )
      throw new HTTPError(422, 'Check the original and correct or exclude the uncertain result.');
    if (
      choice.action === 'amend' &&
      !choice.result.unit &&
      record.biomarkers_json[choice.index]!.unit
    )
      throw new HTTPError(422, 'Add the original unit to this correction.');
    if (choice.action !== 'exclude')
      included.push(
        choice.action === 'amend' ? choice.result : record.biomarkers_json[choice.index]!,
      );
  }
  if (input.shareWithMemory || input.shareWithModel) {
    if (!consent) throw new HTTPError(403, 'Review sharing choices before sending results.');
    if (!included.length) throw new HTTPError(422, 'No reviewed values were selected for sharing.');
    if (input.shareWithMemory) consent.require('document-memory');
    if (input.shareWithModel) consent.require('document-model');
    const current = reviewPermissions(consent, record.id, input.sourceVersion, source.revision);
    if (
      !globalThis.__HERSPACE_DEV__ &&
      ((input.shareWithMemory && input.permissions?.memory !== current.memory) ||
        (input.shareWithModel && input.permissions?.model !== current.model))
    )
      throw new HTTPError(412, 'The sharing choices changed. Review them before continuing.');
    if (input.shareWithMemory && forMemory(included).length > 1000)
      throw new HTTPError(
        422,
        'Too many values for one memory. Save the review with memory sharing off.',
      );
  }
  const cleanup = retireRevision(db, source, now, { ...record, review: previous });
  db.prepare('INSERT INTO report_reviews VALUES(?,?,?,?,?,?,?,?,?)').run(
    record.profile_id,
    record.id,
    previous.sourceVersion,
    source.revision + 1,
    JSON.stringify(input.decisions),
    now.toISOString(),
    globalThis.__HERSPACE_DEV__ && !consent ? 'fixture' : 'owner',
    input.shareWithModel && consent ? consent.grant('model') : null,
    input.shareWithModel && consent ? consent.grant('document-model') : null,
  );
  const saved = store.records.update(record.id, { pinecone_synced: 0 });
  return { record: recordView(store, saved), shareWithMemory: input.shareWithMemory, cleanup };
}

export async function verifyFixture(store: Store, record: MedicalRecord, now: Date) {
  if (!['amara', 'nadia'].includes(record.profile_id)) return;
  const sample = record.record_kind === 'lab_panel' ? 'lab' : 'ultrasound';
  const original = await extractRecord('sample.pdf', await sampleRecordPdf(sample));
  if (
    original.extracted_text !== record.extracted_text ||
    store.records.get(record.id)?.extracted_text !== original.extracted_text
  )
    return;
  if (!record.biomarkers_json.length) return;
  const review = reviewFor(store, record);
  if (review.sourceVersion !== 1 || review.reviewStatus !== 'pending') return;
  transaction(store.records.connection(), () =>
    reviewEvidence(
      store,
      record,
      now,
      {
        sourceVersion: 1,
        decisions: record.biomarkers_json.map((_, index) => ({ index, action: 'confirm' })),
      },
      String(review.revision),
    ),
  );
}

export async function reviewRecord(
  scope: JobContext,
  id: string,
  body: unknown,
  expected: string | undefined,
) {
  const { db, store, profile, now, consent } = scope;
  const info = transaction(db, () => {
    const record = store.records.get(id);
    if (!record || record.profile_id !== profile.id)
      throw new HTTPError(404, 'Report unavailable.');
    const result = reviewEvidence(store, record, now, body, expected, consent);
    if (result.shareWithMemory && result.record.biomarkers_json.length)
      enqueueMemory(scope, id, now.toISOString(), true);
    return result;
  });
  const memoryStatus =
    info.shareWithMemory && info.record.biomarkers_json.length
      ? await committedMemory(scope, id)
      : 'off';
  const current = store.records.get(id);
  if (!current || reviewFor(store, current).revision !== info.record.revision)
    throw new HTTPError(409, 'This record changed. Refresh to see its latest review.');
  const record = recordView(store, current);
  return {
    record,
    memoryStatus,
    cleanup: info.cleanup,
    sharing: reviewSharing(store, current, consent),
    permissions: reviewPermissions(consent, id, record.sourceVersion, record.revision),
  };
}
