import { transaction } from '../storage/db.js';
import { findSource, retireRevision, excludedBox } from '../storage/history.js';
import { HTTPError } from '../server/http.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { MedicalRecord, Store } from '../storage/repositories.js';
import type { BoxVaultClient } from '../connectors/box.js';
import { extractRecord, printedDate } from './pdf-extractor.js';

type Extraction = Pick<
  MedicalRecord,
  'record_kind' | 'extracted_text' | 'biomarkers_json' | 'summary'
>;
export function saveRecord(
  store: Store,
  profileId: string,
  file: { id: string; name: string; modified_at?: string },
  data: Extraction,
  now: Date,
  replacement = false,
) {
  const db = store.records.connection();
  if (excludedBox(db, profileId, file.id))
    throw new HTTPError(409, 'This file has been removed from your space.');
  const current = store.records.list({ profile_id: profileId, box_file_id: file.id })[0];
  if (
    !replacement &&
    current &&
    current.extracted_text === data.extracted_text &&
    current.filename === file.name
  )
    return current;
  const recorded_date =
    printedDate(data.extracted_text) ??
    z.iso.date().safeParse(file.modified_at?.slice(0, 10)).data ??
    now.toISOString().slice(0, 10);
  const { record_kind, extracted_text, biomarkers_json, summary } = data;
  const row = {
    record_kind,
    extracted_text,
    biomarkers_json,
    summary,
    filename: file.name,
    recorded_date,
    pinecone_synced: 0 as const,
  };
  if (current) {
    const replace = () => {
      const source = findSource(db, profileId, current.id);
      if (!source) throw new HTTPError(409, 'The report has changed. Review the updated file.');
      retireRevision(db, source, now, current, recorded_date);
      const updated = store.records.update(current.id, row);
      if (row.record_kind !== 'visit_brief')
        db.prepare(
          `INSERT INTO report_extractions SELECT ?,?,COALESCE(MAX(version),0)+1,?,? FROM report_extractions WHERE profile_id=? AND source_id=?`,
        ).run(
          profileId,
          current.id,
          now.toISOString(),
          JSON.stringify({
            text: updated.extracted_text,
            filename: updated.filename,
            date: updated.recorded_date,
            results: updated.biomarkers_json,
          }),
          profileId,
          current.id,
        );
      return updated;
    };
    return db.isTransaction ? replace() : transaction(db, replace);
  }
  return store.records.create({
    ...row,
    id: randomUUID(),
    profile_id: profileId,
    box_file_id: file.id,
    created_at: now.toISOString(),
  });
}

export async function syncRecords(store: Store, box: BoxVaultClient, profileId: string, now: Date) {
  const folders = await box.ensureFolderStructure();
  const result = [];
  const ignored = (id: string) => excludedBox(store.records.connection(), profileId, id);
  for (const file of await box.listRecords(folders.records)) {
    if (ignored(file.id)) continue;
    const doc = await extractRecord(file.name, await box.downloadFile(file.id));
    if (!ignored(file.id)) result.push(saveRecord(store, profileId, file, doc, now));
  }
  const briefs = await box.listRecords(folders.briefs);
  const files = new Map(briefs.map((file) => [file.name.toLowerCase(), file]));
  for (const file of briefs) {
    if (ignored(file.id)) continue;
    const name = file.name.toLowerCase();
    if (name.endsWith('.md') && files.has(name.slice(0, -3) + '.pdf')) continue;
    const pending = store.records
      .connection()
      .prepare(
        `SELECT 1 FROM brief_files b JOIN medical_records m ON m.profile_id=b.profile_id AND m.id=b.source_id
       WHERE b.profile_id=? AND b.destination IN ('sending','failed','partial') AND lower(m.filename)=?`,
      )
      .get(profileId, name.replace(/\.md$/, '.pdf'));
    if (pending) continue;
    const existing = store.records.list({ profile_id: profileId, box_file_id: file.id })[0];
    if (existing?.record_kind === 'visit_brief' && existing.filename === file.name) {
      result.push(existing);
      continue;
    }
    const readable = files.get(name.replace(/\.pdf$/, '.md')) ?? file;
    if (ignored(readable.id)) continue;
    const document = await extractRecord(readable.name, await box.downloadFile(readable.id));
    if (ignored(file.id) || ignored(readable.id)) continue;
    result.push(
      saveRecord(
        store,
        profileId,
        file,
        {
          extracted_text: document.extracted_text,
          biomarkers_json: [],
          record_kind: 'visit_brief',
          summary: 'OB-GYN Visit Brief',
        },
        now,
      ),
    );
    store.records
      .connection()
      .prepare(
        "INSERT OR IGNORE INTO brief_files(profile_id,source_id,destination,markdown_id,outdated) VALUES(?,?,'box',?,1)",
      )
      .run(profileId, result[result.length - 1]!.id, readable.id === file.id ? null : readable.id);
  }
  return result;
}

export async function uploadRecord(
  store: Store,
  box: BoxVaultClient,
  profileId: string,
  now: Date,
  filename: string,
  bytes: Uint8Array,
) {
  const data = await extractRecord(filename, bytes);
  const records = await box.folderFor('records');
  const file = await box.uploadFile({
    folderId: records,
    filename,
    bytes,
    contentType: /\.pdf$/i.test(filename) ? 'application/pdf' : 'text/plain',
  });
  return saveRecord(store, profileId, file, data, now);
}
