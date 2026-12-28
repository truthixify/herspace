import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { MedicalRecord, Store } from '../storage/repositories.js';
import type { BoxVaultClient } from '../connectors/box.js';
import { extractRecord } from './pdf-extractor.js';

type Extraction = Pick<
  MedicalRecord,
  'record_kind' | 'extracted_text' | 'biomarkers_json' | 'summary'
>;
function saveRecord(
  store: Store,
  profileId: string,
  file: { id: string; name: string; modified_at?: string },
  data: Extraction,
  now: Date,
) {
  const current = store.records.list({ profile_id: profileId, box_file_id: file.id })[0];
  if (current && current.extracted_text === data.extracted_text && current.filename === file.name)
    return current;
  const documentDate = data.extracted_text.match(
    /(?:collected|recorded|date)[: ]+(\d{4}-\d\d-\d\d)/i,
  )?.[1];
  const recorded_date =
    z.iso.date().safeParse(documentDate).data ??
    z.iso.date().safeParse(file.modified_at?.slice(0, 10)).data ??
    now.toISOString().slice(0, 10);
  const row = { ...data, filename: file.name, recorded_date, pinecone_synced: 0 as const };
  if (current) return store.records.update(current.id, row);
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
  for (const file of await box.listRecords(folders.records)) {
    const doc = await extractRecord(file.name, await box.downloadFile(file.id));
    result.push(saveRecord(store, profileId, file, doc, now));
  }
  const briefs = await box.listRecords(folders.briefs);
  const files = new Map(briefs.map((file) => [file.name.toLowerCase(), file]));
  for (const file of briefs) {
    const name = file.name.toLowerCase();
    if (name.endsWith('.md') && files.has(name.slice(0, -3) + '.pdf')) continue;
    const existing = store.records.list({ profile_id: profileId, box_file_id: file.id })[0];
    if (existing?.record_kind === 'visit_brief' && existing.filename === file.name) {
      result.push(existing);
      continue;
    }
    const readable = files.get(name.replace(/\.pdf$/, '.md')) ?? file;
    const document = await extractRecord(readable.name, await box.downloadFile(readable.id));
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
  const { records } = await box.ensureFolderStructure();
  const file = await box.uploadFile({
    folderId: records,
    filename,
    bytes,
    contentType: /\.pdf$/i.test(filename) ? 'application/pdf' : 'text/plain',
  });
  return saveRecord(store, profileId, file, data, now);
}
