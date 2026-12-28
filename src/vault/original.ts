import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store, MedicalRecord } from '../storage/repositories.js';
import { transaction } from '../storage/db.js';
import { HTTPError } from '../server/http.js';
import { documentType } from './documents.js';
import { saveRecord } from './records.js';
import type { extractRecord } from './pdf-extractor.js';

export const checksum = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export type Extraction = Awaited<ReturnType<typeof extractRecord>>;

export function preserve(
  store: Store,
  record: MedicalRecord,
  parsed: Extraction,
  bytes: Uint8Array,
  digest: string,
) {
  const db = store.records.connection();
  const version = z
    .int()
    .positive()
    .parse(
      db
        .prepare('SELECT MAX(version) n FROM report_extractions WHERE profile_id=? AND source_id=?')
        .get(record.profile_id, record.id)?.n,
    );
  const { mime, reportedDate, pageStarts, parser } = parsed.origin;
  db.prepare('INSERT INTO report_documents VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    record.profile_id,
    record.id,
    version,
    record.filename,
    mime,
    digest,
    parser,
    reportedDate,
    JSON.stringify(pageStarts),
    bytes,
  );
  return version;
}
export function savePrivate(
  store: Store,
  profileId: string,
  filename: string,
  parsed: Extraction,
  bytes: Uint8Array,
  now: Date,
) {
  const db = store.records.connection();
  const sha = checksum(bytes);
  return transaction(db, () => {
    const match = db
      .prepare(
        "SELECT d.source_id FROM report_documents d JOIN medical_records m ON m.profile_id=d.profile_id AND m.id=d.source_id WHERE d.profile_id=? AND d.filename=? AND d.sha256=? AND m.box_file_id LIKE 'local-%'",
      )
      .get(profileId, filename, sha);
    if (match) {
      const record = store.records.get(String(match.source_id));
      if (!record || record.profile_id !== profileId)
        throw new HTTPError(409, 'Open the latest copy in Vault.');
      return { record, replayed: true };
    }
    const record = saveRecord(
      store,
      profileId,
      { id: 'local-' + randomUUID(), name: filename },
      parsed,
      now,
    );
    preserve(store, record, parsed, bytes, sha);
    return { record, replayed: false };
  });
}
const metadata = z.object({
  filename: z.string(),
  mime: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  parser: z.string(),
  reported_date: z.iso.date().nullable(),
  page_starts_json: z.string(),
  bytes: z.int().positive(),
});
export function documentInfo(store: Store, record: MedicalRecord, version: number) {
  const row = store.records
    .connection()
    .prepare(
      'SELECT filename,mime,sha256,parser,reported_date,page_starts_json,length(original) bytes FROM report_documents WHERE profile_id=? AND source_id=? AND version=?',
    )
    .get(record.profile_id, record.id, version);
  if (!row) return null;
  const { page_starts_json, reported_date, ...info } = metadata.parse(row);
  return {
    ...info,
    reportedDate: reported_date,
    pageStarts: z.array(z.int().nonnegative()).parse(JSON.parse(page_starts_json)),
  };
}
export function readOriginal(store: Store, owner: string, params: URLSearchParams) {
  if (params.size !== 2) throw new HTTPError(400, 'Select one document version.');
  const id = z.uuid().parse(params.get('id'));
  const version = z
    .string()
    .regex(/^[1-9]\d{0,8}$/)
    .parse(params.get('version'));
  const record = store.records.get(id);
  const missing = new HTTPError(404, 'This original is unavailable.');
  if (!record || record.profile_id !== owner) throw missing;
  const info = documentInfo(store, record, Number(version));
  if (!info || documentType(info.filename) !== info.mime) throw missing;
  const data = store.records
    .connection()
    .prepare(
      'SELECT original FROM report_documents WHERE profile_id=? AND source_id=? AND version=?',
    )
    .get(owner, id, Number(version))?.original;
  if (!(data instanceof Uint8Array) || data.length !== info.bytes || checksum(data) !== info.sha256)
    throw new HTTPError(409, 'The original could not be verified. Choose the file again.');
  const extension =
    info.mime === 'application/pdf' ? 'pdf' : info.mime === 'text/plain' ? 'txt' : 'md';
  return { data, extension };
}
