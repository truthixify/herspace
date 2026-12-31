import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { stamp } from '../connectors/assignment.js';
import { transaction } from '../storage/db.js';
import type { MedicalRecord, Store } from '../storage/repositories.js';
import { HTTPError } from '../server/http.js';
import type { BoxSpace } from './box-space.js';
import { checksum } from './original.js';

const id = z.string().regex(/^[1-9]\d{0,31}$/);
const part = z.enum(['pdf', 'markdown']);
const receipt = z.object({
  part,
  account: id,
  folder: id,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.int().positive(),
  file_id: id.nullable(),
  version: id.nullable(),
  sent_at: z.iso.datetime().nullable(),
  verified_at: z.iso.datetime().nullable(),
  attempts: z.int().nonnegative(),
});
export type Proof = z.infer<typeof receipt>;
export type Artifact = {
  part: Proof['part'];
  filename: string;
  contentType: string;
  bytes: Buffer;
};
export const stale = () =>
  new HTTPError(409, 'This brief changed. Prepare a fresh preview before sharing.');
export const different = () =>
  new HTTPError(
    409,
    'Box has a different file, name or version. Check your VisitBriefs folder. HerSpace will not replace a file.',
  );
function parts(db: DatabaseSync, key: string) {
  return z
    .array(receipt)
    .parse(
      db
        .prepare(
          "SELECT * FROM box_brief_parts WHERE profile_id='owner' AND source_id=? ORDER BY part DESC",
        )
        .all(key),
    );
}
export function readBriefFile(db: DatabaseSync, record: MedicalRecord) {
  if (record.record_kind !== 'visit_brief') throw stale();
  const source = db
    .prepare(
      `SELECT b.*,s.selection_json,s.previewed_at,s.digest FROM brief_files b LEFT JOIN brief_selections s
    ON b.profile_id=s.profile_id AND b.source_id=s.source_id WHERE b.profile_id=? AND b.source_id=?`,
    )
    .get(record.profile_id, record.id);
  if (!source) return null;
  const pdf = source.pdf instanceof Uint8Array ? Buffer.from(source.pdf) : null;
  if (source.digest !== null) {
    if (!pdf) throw stale();
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          record.profile_id,
          record.id,
          source.previewed_at,
          JSON.parse(String(source.selection_json)),
          record.extracted_text,
        ]),
      )
      .update(pdf)
      .digest('hex');
    if (digest !== source.digest) throw stale();
  }
  return {
    pdf,
    outdated: !!source.outdated,
    destination: String(source.destination),
    markdownId: source.markdown_id ? String(source.markdown_id) : null,
  };
}
export function frozen(db: DatabaseSync, record: MedicalRecord) {
  if (record.profile_id !== 'owner' || !record.filename.endsWith('.pdf')) throw stale();
  const source = readBriefFile(db, record);
  if (!source?.pdf?.length || source.outdated) throw stale();
  const pdf = source.pdf,
    markdown = record.extracted_text;
  const pair: Artifact[] = [
    { part: 'pdf', filename: record.filename, contentType: 'application/pdf', bytes: pdf },
    {
      part: 'markdown',
      filename: record.filename.slice(0, -4) + '.md',
      contentType: 'text/markdown',
      bytes: Buffer.from(markdown),
    },
  ];
  return {
    pdf,
    markdown,
    pair,
    prior: source.destination,
    markdownId: source.markdownId,
  };
}
export function offer(space: BoxSpace, key: string, pair: Artifact[]) {
  const where = space.location();
  if (!where?.briefs) return null;
  const { account, grant } = space.identity();
  const files = pair.map(({ part, filename, bytes }) => ({
    part,
    filename,
    bytes: bytes.length,
    sha256: checksum(bytes),
  }));
  return {
    account,
    folder: where.briefs,
    files,
    approval: stamp(['brief', key, where, account, grant, files]),
  };
}
export function deliveryStatus(db: DatabaseSync, record: MedicalRecord, space?: BoxSpace) {
  const proofs = parts(db, record.id);
  if (space) {
    try {
      const proposed = offer(space, record.id, frozen(db, record).pair);
      if (proposed) {
        const changed = proofs.some(
          (row) => row.account !== proposed.account || row.folder !== proposed.folder,
        );
        return { proofs, offer: changed ? null : proposed, changed };
      }
    } catch (error) {
      if (!(error instanceof HTTPError) || ![409, 403].includes(error.status)) throw error;
    }
  }
  return { proofs, offer: null, changed: false };
}
export type Delivery = ReturnType<typeof deliveryStatus>;
export function claim(
  store: Store,
  space: BoxSpace,
  record: MedicalRecord,
  approval: string | undefined,
  verifyOnly: boolean,
) {
  const db = store.records.connection(),
    key = record.id;
  const files = frozen(db, record),
    proposed = offer(space, key, files.pair);
  const where = space.location();
  if (!proposed || !where?.briefs)
    throw new HTTPError(409, 'Select your private VisitBriefs folder before saving.');
  if (approval !== '"' + proposed.approval + '"')
    throw new HTTPError(412, 'Check the account, folder and both files again before confirming.');
  transaction(db, () => {
    if (verifyOnly) {
      const receipts = parts(db, key);
      if (
        !['box', 'partial'].includes(files.prior) ||
        receipts.length !== 2 ||
        record.box_file_id === files.markdownId ||
        receipts.some(
          (row) =>
            !row.verified_at ||
            !row.version ||
            !row.file_id ||
            row.file_id !== (row.part === 'pdf' ? record.box_file_id : files.markdownId),
        )
      )
        throw new HTTPError(
          409,
          'Both copies need a previous verified delivery before checking again.',
        );
    }
    const change = db
      .prepare(
        `UPDATE brief_files SET destination='sending' WHERE profile_id='owner' AND source_id=?
      AND destination IN ('failed','partial','local','box') AND outdated=0`,
      )
      .run(key);
    if (!change.changes)
      throw new HTTPError(409, 'This pair is being checked. Reopen the brief to see the result.');
    for (const item of proposed.files) {
      const known =
        item.part === 'pdf'
          ? record.box_file_id.startsWith('local-')
            ? null
            : record.box_file_id
          : files.markdownId;
      db.prepare(
        `INSERT INTO box_brief_parts(profile_id,source_id,part,account,folder,sha256,bytes,file_id) VALUES('owner',?,?,?,?,?,?,?)
        ON CONFLICT(profile_id,source_id,part) DO NOTHING`,
      ).run(key, item.part, proposed.account, proposed.folder, item.sha256, item.bytes, known);
    }
    for (const proof of parts(db, key)) {
      if (proof.folder !== proposed.folder || proof.account !== proposed.account)
        throw new HTTPError(409, 'Review the original account and folder before retrying.');
      const item = proposed.files.find((f) => f.part === proof.part);
      if (!item || proof.bytes !== item.bytes || proof.sha256 !== item.sha256) throw stale();
    }
  });
  function guard() {
    space.check(where!);
    const current = db
      .prepare(
        "SELECT destination,outdated FROM brief_files WHERE profile_id='owner' AND source_id=?",
      )
      .get(key);
    if (current?.outdated !== 0 || current.destination !== 'sending') throw stale();
  }
  function found(item: Artifact, fileId: string, version?: string) {
    const row = db
      .prepare(
        `UPDATE box_brief_parts SET file_id=?,version=COALESCE(?,version),verified_at=CASE WHEN ? IS NULL THEN verified_at ELSE ? END
      WHERE profile_id='owner' AND source_id=? AND part=? AND (file_id IS NULL OR file_id=?) AND (version IS NULL OR version=?)`,
      )
      .run(
        fileId,
        version ?? null,
        version ?? null,
        new Date().toISOString(),
        key,
        item.part,
        fileId,
        version ?? null,
      );
    if (!row.changes) throw different();
    if (item.part === 'pdf') store.records.update(key, { box_file_id: fileId });
    else
      db.prepare(
        "UPDATE brief_files SET markdown_id=? WHERE profile_id='owner' AND source_id=?",
      ).run(fileId, key);
  }
  function sending(item: Artifact) {
    if (verifyOnly) throw different();
    guard();
    const row = db
      .prepare(
        `UPDATE box_brief_parts SET sent_at=?,transfer_sha1=?,attempts=attempts+1 WHERE profile_id='owner' AND source_id=? AND part=? AND file_id IS NULL`,
      )
      .run(
        new Date().toISOString(),
        createHash('sha1').update(item.bytes).digest('hex'),
        key,
        item.part,
      );
    if (!row.changes) throw different();
  }
  function release(success: boolean) {
    transaction(db, () => {
      const evidence = parts(db, key);
      if (success) {
        guard();
        if (evidence.length !== 2 || evidence.some((part) => !part.verified_at)) throw different();
      }
      const state = success ? 'box' : evidence.some((part) => part.file_id) ? 'partial' : 'failed';
      db.prepare(
        "UPDATE brief_files SET destination=? WHERE profile_id='owner' AND source_id=? AND destination='sending'",
      ).run(state, key);
    });
  }
  return {
    files,
    where,
    guard,
    release,
    sending,
    proof: (item: Artifact) => parts(db, key).find((row) => row.part === item.part)!,
    found: (item: Artifact, fileId: string, version?: string) =>
      transaction(db, () => found(item, fileId, version)),
  };
}
