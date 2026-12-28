import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { BoxVaultClient } from '../connectors/box.js';
import { stamp } from '../connectors/assignment.js';
import { HTTPError } from '../server/http.js';
import { transaction } from '../storage/db.js';
import { excludedBox, findSource, retireRevision } from '../storage/history.js';
import type { MedicalRecord, Store } from '../storage/repositories.js';
import type { BoxSpace, Location, VerifiedFile } from './box-space.js';
import { extractRecord } from './pdf-extractor.js';
import { saveRecord } from './records.js';

const changed = () =>
  new HTTPError(
    409,
    'Box has a different file or version. Check the folder and select the current version.',
  );
const maxDownload = 64 * 1024 * 1024;
const selected = z.strictObject({ selection: z.string().regex(/^[\da-f]{64}$/) });
const observed = z.object({
  source_id: z.string(),
  version: z.int(),
  folder_id: z.string(),
  file_id: z.string(),
  file_version: z.string(),
  sha256: z.string(),
  bytes: z.int(),
  account: z.string(),
  modified_at: z.string(),
  superseded_at: z.string().nullable(),
});
export function sourceInfo(store: Store, record: MedicalRecord) {
  const row = store.records
    .connection()
    .prepare(
      'SELECT * FROM box_sources WHERE profile_id=? AND source_id=? ORDER BY version DESC LIMIT 1',
    )
    .get(record.profile_id, record.id);
  if (!row) return null;
  const source = observed.parse(row);
  return {
    account: source.account,
    folder: source.folder_id,
    file: source.file_id,
    version: source.file_version,
    sha256: source.sha256,
    bytes: source.bytes,
    modified: source.modified_at,
    superseded: !!source.superseded_at,
  };
}
function previous(store: Store, account: string, id: string) {
  const row = store.records
    .connection()
    .prepare(
      "SELECT * FROM box_sources WHERE profile_id='owner' AND account=? AND file_id=? ORDER BY version DESC LIMIT 1",
    )
    .get(account, id);
  return row ? observed.parse(row) : undefined;
}
function existing(store: Store, account: string, file: VerifiedFile) {
  const prior = previous(store, account, file.id);
  if (prior?.file_version !== file.file_version.id) return;
  if (prior.superseded_at) return;
  if (prior.bytes !== file.size || prior.folder_id !== file.parent.id) throw changed();
  const row = store.records.get(prior.source_id);
  if (!row || row.profile_id !== 'owner' || row.box_file_id !== file.id) throw changed();
  return row;
}
function stale(
  store: Store,
  space: BoxSpace,
  where: Location,
  files: VerifiedFile[],
  now: Date,
  baseline: Map<string, number>,
) {
  const db = store.records.connection();
  const versions = new Map(files.map((f) => [f.id, f.file_version.id]));
  return transaction(db, () => {
    space.check(where);
    const { account } = space.identity();
    const old = z
      .array(observed)
      .parse(
        db
          .prepare(
            "SELECT * FROM box_sources WHERE profile_id='owner' AND account=? AND folder_id=? AND superseded_at IS NULL",
          )
          .all(account, where.records),
      );
    let count = 0;
    for (const row of old) {
      if (versions.get(row.file_id) === row.file_version) continue;
      if (baseline.get(row.source_id) !== row.version) throw changed();
      const source = findSource(db, 'owner', row.source_id);
      const record = store.records.get(row.source_id);
      if (!source || !record || record.profile_id !== 'owner') throw changed();
      retireRevision(db, source, now, record);
      store.records.update(row.source_id, { pinecone_synced: 0 });
      db.prepare(
        "UPDATE box_sources SET superseded_at=? WHERE profile_id='owner' AND source_id=? AND version=?",
      ).run(now.toISOString(), row.source_id, row.version);
      count++;
    }
    return count;
  });
}
const supports = (f: VerifiedFile) =>
  /\.(pdf|md|txt)$/i.test(f.name) && f.size > 0 && f.size <= maxDownload;
function token(where: Location, file: VerifiedFile) {
  return stamp(['box-import', where.revision, file]);
}
async function listed(store: Store, space: BoxSpace, where: Location, now: Date) {
  // An older listing must not retire the version another device just saved.
  const baseline = new Map(
    store.records
      .connection()
      .prepare(
        "SELECT source_id,version FROM box_sources WHERE profile_id='owner' AND superseded_at IS NULL",
      )
      .all()
      .map((row) => [String(row.source_id), Number(row.version)]),
  );
  const result = await space.list('records', where);
  const invalidated = stale(store, space, where, result.files, now, baseline);
  return { ...result, invalidated };
}
export async function browseBox(store: Store, space: BoxSpace, now: Date) {
  const location = await space.discover();
  const where = location.selected;
  const { files, unavailable, invalidated } = where?.records
    ? await listed(store, space, where, now)
    : { files: [], unavailable: [], invalidated: 0 };
  const briefs = where?.briefs ? await space.list('briefs', where) : null;
  const entries = files.map((f) => {
    const old = previous(store, location.account, f.id);
    return {
      file: f.id,
      name: f.name,
      modified: f.modified_at,
      bytes: f.size,
      version: f.file_version.id,
      selection: where && supports(f) ? token(where, f) : null,
      status: !supports(f)
        ? ('unsupported' as const)
        : old?.file_version === f.file_version.id && !old.superseded_at
          ? ('saved' as const)
          : old
            ? ('changed' as const)
            : ('available' as const),
    };
  });
  return {
    ...location,
    entries,
    count: entries.length,
    briefCount: briefs?.files.length ?? 0,
    unavailable: unavailable.length + (briefs?.unavailable.length ?? 0),
    invalidated,
  };
}
export function verifyBytes(file: VerifiedFile, bytes: Uint8Array) {
  // Box publishes SHA-1 for transfer comparison. The permanent local digest is SHA-256.
  if (
    file.size !== bytes.byteLength ||
    createHash('sha1').update(bytes).digest('hex') !== file.sha1.toLowerCase()
  )
    throw new HTTPError(
      502,
      'Box returned different bytes. Nothing was imported. Check the file and retry.',
    );
  return createHash('sha256').update(bytes).digest('hex');
}
export function saveBoxRecord(
  store: Store,
  space: BoxSpace,
  where: Location,
  file: VerifiedFile,
  data: Awaited<ReturnType<typeof extractRecord>>,
  sha256: string,
  now: Date,
) {
  const db = store.records.connection();
  return transaction(db, () => {
    space.check(where);
    const { account, grant } = space.identity();
    if (
      account !== file.owned_by.id ||
      where.records !== file.parent.id ||
      excludedBox(db, 'owner', file.id)
    )
      throw changed();
    const prior = existing(store, account, file);
    if (prior) {
      if (sourceInfo(store, prior)?.sha256 !== sha256) throw changed();
      return { record: prior, replayed: true };
    }
    const previousFile = previous(store, account, file.id);
    if (previousFile?.superseded_at && previousFile.file_version === file.file_version.id) {
      if (previousFile.sha256 !== sha256 || previousFile.folder_id !== where.records)
        throw changed();
      db.prepare(
        "UPDATE box_sources SET superseded_at=NULL WHERE profile_id='owner' AND source_id=? AND version=?",
      ).run(previousFile.source_id, previousFile.version);
      const record = existing(store, account, file);
      if (!record) throw changed();
      return { record, replayed: true };
    }
    if (
      (previousFile && !previousFile.superseded_at) ||
      db
        .prepare(
          "SELECT 1 FROM box_sources WHERE profile_id='owner' AND account=? AND file_id=? AND file_version=?",
        )
        .get(account, file.id, file.file_version.id)
    )
      throw changed();
    const active = store.records.list({ profile_id: 'owner', box_file_id: file.id })[0];
    if (active?.record_kind === 'visit_brief') throw changed();
    const record = saveRecord(store, 'owner', file, data, now, true);
    const version = z
      .int()
      .positive()
      .parse(
        db
          .prepare(
            "SELECT MAX(version) n FROM report_extractions WHERE profile_id='owner' AND source_id=?",
          )
          .get(record.id)?.n,
      );
    db.prepare("INSERT INTO box_sources VALUES('owner',?,?,?,?,?,?,?,?,?,?,?,?,NULL)").run(
      record.id,
      version,
      account,
      where.records,
      file.id,
      file.file_version.id,
      file.name,
      file.modified_at,
      sha256,
      file.size,
      grant,
      now.toISOString(),
    );
    return { record, replayed: false };
  });
}
export async function importBox(
  store: Store,
  box: BoxVaultClient,
  input: unknown,
  now: Date,
  onChange: () => void,
) {
  const { selection } = selected.parse(input);
  const space = box.space,
    where = space?.location();
  if (!space || !where?.records) throw changed();
  const result = await listed(store, space, where, now);
  if (result.invalidated) onChange();
  const file = result.files.find((f) => token(where, f) === selection);
  if (!file || !supports(file)) throw changed();
  const { account } = space.identity();
  await space.confirm('records', where, file);
  const record = existing(store, account, file);
  if (record) return { record, replayed: true };
  const snapshot = previous(store, account, file.id);
  const bytes = await box.downloadFile(file.id, file.file_version.id);
  const checksum = verifyBytes(file, bytes);
  space.check(where);
  const extracted = await extractRecord(file.name, bytes);
  await space.confirm('records', where, file);
  const current = previous(store, account, file.id);
  if (current?.version !== snapshot?.version && current?.file_version !== file.file_version.id)
    throw changed();
  return saveBoxRecord(store, space, where, file, extracted, checksum, new Date());
}
