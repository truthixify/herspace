import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Store } from './repositories.js';

const evidence = z.object({
  route: z.enum(['memory', 'history', 'unavailable', 'paused', 'retired']),
  basis: z.enum([
    'helped',
    'unhelpful',
    'unsure',
    'unrated',
    'observation',
    'empty',
    'weak',
    'changed',
  ]),
  source_id: z.string().nullable(),
  revision: z.int().positive().nullable(),
});
export type Evidence = z.infer<typeof evidence>;
export const replacedReply = 'This source changed. Ask again to check the current entry.';

export function saveEvidence(db: DatabaseSync, profile: string, id: string, value: Evidence) {
  db.prepare('INSERT INTO conversation_evidence VALUES (?,?,?,?,?,?)').run(
    id,
    profile,
    value.route,
    value.basis,
    value.source_id,
    value.revision,
  );
}

export function retireAnswers(db: DatabaseSync, profile: string, sourceId?: string) {
  const where = sourceId
    ? 'profile_id=? AND source_id=?'
    : "profile_id=? AND route='memory' AND source_id IS NOT NULL";
  const params = sourceId ? [profile, sourceId] : [profile];
  db.prepare(
    `UPDATE conversations SET reply_text=?,audio_available=0,cited_memory_ids_json='[]',
    suggested_activities_json='[]' WHERE id IN (SELECT conversation_id FROM conversation_evidence WHERE ${where})
    AND safety_level!='urgent'`,
  ).run(replacedReply, ...params);
  db.prepare(
    `UPDATE conversation_evidence SET route='retired',basis='changed',source_id=NULL,revision=NULL WHERE ${where}`,
  ).run(...params);
}

export function lookupEvidence(store: Store, profile: string, id: string) {
  const db = store.profiles.connection();
  const row = db
    .prepare('SELECT * FROM conversation_evidence WHERE conversation_id=? AND profile_id=?')
    .get(id, profile);
  if (!row) return null;
  const { route, basis, source_id, revision } = evidence.parse(row);
  if (!source_id) return { route, basis, source: null };
  const source = db
    .prepare(
      'SELECT revision,kind,local_date FROM entry_sources WHERE profile_id=? AND source_id=? AND removed_at IS NULL',
    )
    .get(profile, source_id);
  const kind = source?.kind;
  if (
    !source ||
    !revision ||
    source.revision !== revision ||
    (kind !== 'log' && kind !== 'care' && kind !== 'movement')
  )
    return { route: 'retired' as const, basis: 'changed' as const, source: null };
  const title =
    kind === 'care'
      ? store.sessions.get(source_id)?.activity_title
      : kind === 'log'
        ? 'Check-in'
        : 'Movement entry';
  if (!title) return { route: 'retired' as const, basis: 'changed' as const, source: null };
  return {
    route,
    basis,
    source: { id: source_id, kind, revision, date: String(source.local_date), title },
  };
}
