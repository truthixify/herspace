import { noteTurn } from '../qualification/activity.js';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { safetyVersion } from '../domain/safety-rules.js';
import type { Tables, Store } from './repositories.js';
import { HTTPError } from '../server/http.js';

const stage = z.enum([
  'original',
  'corrected',
  'sending',
  'answered',
  'interrupted',
  'warning',
  'retired',
  'unsupported',
]);
const proof = (reference?: string) =>
  reference ? createHash('sha256').update(reference).digest('hex') : null;
export type Correction = { id: string; revision: number };
export function assertCorrection(
  db: DatabaseSync,
  owner: string,
  correction: Correction,
  answered = false,
) {
  const row = db
    .prepare(
      `SELECT stage FROM turn_reviews r JOIN entry_sources s
    ON r.conversation_id=s.source_id AND r.profile_id=s.profile_id AND r.revision=s.revision
    WHERE r.profile_id=? AND r.conversation_id=? AND r.revision=? AND s.removed_at IS NULL`,
    )
    .get(owner, correction.id, correction.revision);
  if (!row || row.stage !== (answered ? 'answered' : 'sending'))
    throw new HTTPError(409, 'The message changed. Review the saved text before asking again.');
}

export function saveTurn(
  store: Store,
  row: Tables['conversations'],
  details: {
    correction?: Correction;
    listen?: string;
    speech?: string;
    reportRevision?: number;
  },
) {
  const db = store.profiles.connection();
  const { correction } = details;
  if (correction) assertCorrection(db, row.profile_id, correction);
  const saved = correction
    ? store.conversations.update(row.id, {
        reply_text: row.reply_text,
        safety_level: row.safety_level,
        audio_available: row.audio_available,
        suggested_activities_json: row.suggested_activities_json,
        cited_memory_ids_json: row.cited_memory_ids_json,
        cited_record_ids_json: row.cited_record_ids_json,
      })
    : store.conversations.create(row);
  db.prepare(
    `INSERT INTO turn_reviews VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET
    stage=excluded.stage,assessed_at=excluded.assessed_at,rules_version=excluded.rules_version,speech_digest=excluded.speech_digest,report_revision=excluded.report_revision`,
  ).run(
    row.id,
    row.profile_id,
    correction?.revision ?? 1,
    row.safety_level === 'urgent' ? 'warning' : correction ? 'answered' : 'original',
    row.created_at,
    safetyVersion,
    proof(details.listen),
    proof(details.speech),
    details.reportRevision ?? null,
  );
  if (correction)
    db.prepare(
      `UPDATE entry_sources SET tracking_revision=coalesce((
      SELECT tracking_revision FROM schedule_versions WHERE profile_id=entry_sources.profile_id
    ),0) WHERE profile_id=? AND source_id=? AND kind='conversation' AND episode_id IS NULL`,
    ).run(row.profile_id, row.id);
  noteTurn(db, row.id, correction?.revision ?? 1);
  return saved;
}

export function reviewOf(db: DatabaseSync, owner: string, id: string) {
  const r = db
    .prepare(
      `SELECT t.*,s.revision AS current FROM entry_sources s LEFT JOIN turn_reviews t
    ON t.conversation_id=s.source_id AND t.profile_id=s.profile_id AND t.revision=s.revision
    WHERE s.profile_id=? AND s.source_id=? AND s.kind='conversation' AND s.removed_at IS NULL`,
    )
    .get(owner, id);
  if (!r) return null;
  return {
    revision: Number(r.current),
    stage: stage.parse(r.stage ?? 'original'),
    assessedAt: r.assessed_at ? String(r.assessed_at) : null,
    rulesVersion: r.rules_version ? String(r.rules_version) : null,
    transcribed: !!r.listen_digest,
    synthesized: !!r.speech_digest,
    reportRevision: r.report_revision ? Number(r.report_revision) : null,
  };
}

export function retireReports(db: DatabaseSync, owner: string) {
  db.prepare(
    `UPDATE conversations SET reply_text='This report is no longer in use. Review sharing choices before asking again.',
    cited_record_ids_json='[]',audio_available=0,suggested_activities_json='[]' WHERE profile_id=?
    AND safety_level!='urgent' AND json_array_length(cited_record_ids_json)>0`,
  ).run(owner);
}
