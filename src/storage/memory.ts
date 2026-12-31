import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { fingerprint } from './preparation.js';
import type { Memory } from '../connectors/pinecone.js';

const copy = z.object({
  remote_id: z.uuid(),
  operation_id: z.uuid(),
  representation: z.int().positive(),
  proof: z.string(),
  recipient: z.string(),
  routing: z.string().nullable(),
  sent_at: z.string().nullable(),
  accepted_at: z.string().nullable(),
  removed_at: z.string().nullable(),
});

type Operation = {
  operation_id: string;
  revision: number;
  grant_id: number;
  document_grant_id: number | null;
};

export function bindMemory(
  db: DatabaseSync,
  operation: Operation,
  source: Memory,
  routing: string,
  mode: 'create' | 'existing' = 'create',
) {
  const { operation_id, revision, grant_id, document_grant_id } = operation;
  const representation = 1;
  const purpose = source.document ? 'document-memory' : 'memory';
  const route = db
    .prepare(
      'SELECT destination FROM consent_events WHERE profile_id=? AND id=? AND granted=1 AND purpose=?',
    )
    .get(source.profileId, document_grant_id ?? grant_id, purpose);
  if (!route) throw new Error('Missing approval for the memory destination.');
  const recipient = String(route.destination);
  const key = [source.profileId, source.id, revision] as const;
  const read = () =>
    db
      .prepare('SELECT * FROM memory_copies WHERE profile_id=? AND source_id=? AND revision=?')
      .get(...key);
  const previous = read();
  if (!previous && mode === 'existing') throw new Error('Memory copy unavailable.');
  const remoteId = previous ? copy.parse(previous).remote_id : randomUUID();
  const proof = fingerprint(
    remoteId,
    recipient,
    grant_id,
    document_grant_id,
    revision,
    representation,
    purpose,
    source.kind,
    source.text,
    source.metadata,
  );
  if (!previous)
    db.prepare(
      `INSERT INTO memory_copies
    (profile_id,source_id,revision,operation_id,remote_id,kind,purpose,representation,recorded_date,proof,recipient,routing)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      ...key,
      operation_id,
      remoteId,
      source.kind,
      purpose,
      representation,
      source.metadata.recordedDate,
      proof,
      recipient,
      routing,
    );
  const saved = copy.parse(read());
  if (
    saved.removed_at ||
    saved.operation_id !== operation_id ||
    saved.proof !== proof ||
    saved.routing !== routing ||
    saved.recipient !== recipient ||
    saved.representation !== representation
  )
    throw new Error('Review this changed memory before sharing.');
  const outgoing: Memory = {
    ...source,
    id: saved.remote_id,
    metadata: { ...source.metadata, revision, purpose, representation, proof },
  };
  function mark(time: 'sent_at' | 'accepted_at' | 'confirmed_at', at: string) {
    const result = db
      .prepare(
        'UPDATE memory_copies SET ' +
          time +
          '=COALESCE(' +
          time +
          ',?) WHERE operation_id=? AND proof=? AND removed_at IS NULL',
      )
      .run(at, operation_id, proof);
    if (result.changes !== 1) throw new Error('The memory has been withdrawn.');
  }
  return { outgoing, sent: saved.sent_at !== null, accepted: saved.accepted_at !== null, mark };
}

export function memoryTargets(db: DatabaseSync, id: string) {
  const rows = db
    .prepare(
      `SELECT remote_id FROM memory_copies WHERE profile_id='owner'
    AND source_id=? AND sent_at IS NOT NULL AND removed_at IS NULL`,
    )
    .all(id);
  if (!rows.length) return [id];
  return rows.map((row) => String(row.remote_id));
}
