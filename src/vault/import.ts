import { createHash } from 'node:crypto';
import { z } from 'zod';
import { FileLimitError, type BoxVaultClient } from '../connectors/box.js';
import { stamp } from '../connectors/assignment.js';
import { HTTPError } from '../server/http.js';
import { transaction } from '../storage/db.js';
import { excludedBox, findSource, retireRevision } from '../storage/history.js';
import type { MedicalRecord, Store } from '../storage/repositories.js';
import type { BoxSpace, Location, VerifiedFile } from './box-space.js';
import { extractRecord } from './pdf-extractor.js';
import { checksum, preserve, type Extraction } from './original.js';
import { documentType, downloadBytes, readableLimit, sectionBytes } from './documents.js';
import { saveRecord } from './records.js';

const changed = () =>
  new HTTPError(
    409,
    'Box has a different file or version. Check the folder and select the current version.',
  );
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
    const fragments = db
      .prepare(
        "SELECT DISTINCT selection FROM box_sections WHERE profile_id='owner' AND revision=?",
      )
      .all(where.revision);
    const current = new Set(files.map((f) => token(where, f)));
    for (const row of fragments)
      if (!current.has(String(row.selection)))
        db.prepare("DELETE FROM box_sections WHERE profile_id='owner' AND selection=?").run(
          String(row.selection),
        );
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
  !!documentType(f.name) &&
  f.size > 0 &&
  f.size <= (documentType(f.name) === 'application/pdf' ? downloadBytes : readableLimit);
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
  bytes: Uint8Array,
  now: Date,
) {
  const db = store.records.connection();
  const verifiedReplay = (record: MedicalRecord) => {
    const previousSource = previous(store, file.owned_by.id, file.id);
    if (
      !previousSource ||
      previousSource.sha256 !== sha256 ||
      previousSource.source_id !== record.id
    )
      throw changed();
    if (!storedOriginal(store, previousSource)) {
      const recovered = preserve(store, record, data, bytes, sha256);
      if (recovered !== previousSource.version) throw changed();
    }
    return { record, replayed: true };
  };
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
    if (prior) return verifiedReplay(prior);
    const previousFile = previous(store, account, file.id);
    if (previousFile?.superseded_at && previousFile.file_version === file.file_version.id) {
      if (previousFile.sha256 !== sha256 || previousFile.folder_id !== where.records)
        throw changed();
      db.prepare(
        "UPDATE box_sources SET superseded_at=NULL WHERE profile_id='owner' AND source_id=? AND version=?",
      ).run(previousFile.source_id, previousFile.version);
      const record = existing(store, account, file);
      if (!record) throw changed();
      return verifiedReplay(record);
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
    const version = preserve(store, record, data, bytes, sha256);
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
function storedOriginal(store: Store, source: z.infer<typeof observed>) {
  return !!store.records
    .connection()
    .prepare(
      "SELECT 1 FROM report_documents WHERE profile_id='owner' AND source_id=? AND version=? AND sha256=? AND length(original)=?",
    )
    .get(source.source_id, source.version, source.sha256, source.bytes);
}

export async function importBox(
  store: Store,
  box: BoxVaultClient,
  input: unknown,
  now: Date,
  onChange: () => void,
  check: () => void,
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
  const snapshot = previous(store, account, file.id);
  check();
  if (record && snapshot && storedOriginal(store, snapshot)) return { record, replayed: true };
  const { bytes, digest } = await receiveVersion(store, box, space, where, file, check);
  await space.confirm('records', where, file);
  check();
  const extracted = await extractRecord(file.name, bytes);
  check();
  await space.confirm('records', where, file);
  check();
  const current = previous(store, account, file.id);
  if (current?.version !== snapshot?.version && current?.file_version !== file.file_version.id)
    throw changed();
  return saveBoxRecord(store, space, where, file, extracted, digest, bytes, new Date());
}

const activeTransfers = new WeakSet<Store>();
async function receiveVersion(
  store: Store,
  box: BoxVaultClient,
  space: BoxSpace,
  where: Location,
  file: VerifiedFile,
  check: () => void,
) {
  const db = store.records.connection();
  const selection = token(where, file);
  if (!supports(file)) throw new HTTPError(415, 'Choose a supported file up to 64 MiB.');
  if (activeTransfers.has(store))
    throw new HTTPError(429, 'Wait for the current file transfer to finish.');
  activeTransfers.add(store);
  try {
    space.check(where);
    db.prepare(
      "DELETE FROM box_sections WHERE profile_id='owner' AND (expires<=? OR selection<>?)",
    ).run(new Date().toISOString(), selection);
    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (offset < file.size) {
      check();
      space.check(where);
      const cached = db
        .prepare(
          "SELECT content,sha256 FROM box_sections WHERE profile_id='owner' AND selection=? AND offset=?",
        )
        .get(selection, offset);
      const length = Math.min(file.size - offset, sectionBytes);
      if (
        cached?.content instanceof Uint8Array &&
        cached.content.byteLength === length &&
        checksum(cached.content) === cached.sha256
      ) {
        chunks.push(cached.content);
        offset += length;
        continue;
      }
      let part: Buffer;
      try {
        part = await box.downloadFile(file.id, file.file_version.id, { offset, total: file.size });
      } catch {
        space.check(where);
        throw new HTTPError(
          502,
          'The Box transfer stopped. Check the connection and retry this version to continue.',
        );
      }
      check();
      space.check(where);
      if (excludedBox(db, 'owner', file.id)) throw changed();
      if (offset + part.byteLength < file.size) {
        db.prepare("INSERT OR REPLACE INTO box_sections VALUES('owner',?,?,?,?,?,?,?)").run(
          where.revision,
          file.id,
          selection,
          offset,
          part,
          checksum(part),
          new Date(Date.now() + 3600000).toISOString(),
        );
      }
      chunks.push(part);
      offset += part.byteLength;
    }
    db.prepare("DELETE FROM box_sections WHERE profile_id='owner' AND selection=?").run(selection);
    const bytes = Buffer.concat(chunks, offset);
    return { bytes, digest: verifyBytes(file, bytes) };
  } finally {
    activeTransfers.delete(store);
  }
}

export async function uploadVerified(
  store: Store,
  box: BoxVaultClient,
  revision: string | undefined,
  filename: string,
  bytes: Uint8Array,
  parsed: Extraction,
  check: () => void,
) {
  const space = box.space,
    where = space?.location();
  if (!space || !where?.records || revision !== '"' + where.revision + '"')
    throw new HTTPError(409, 'Check the current private Records folder and select the file again.');
  const { files } = await space.list('records', where);
  const duplicate = () =>
    new HTTPError(
      409,
      'A different file already uses this name in Box. Check the original or rename this report.',
    );
  const same = files.filter(
    (row) => row.name.normalize('NFC').toLowerCase() === filename.normalize('NFC').toLowerCase(),
  );
  let match = same[0];
  if (same.length > 1 || (match && match.name !== filename)) throw duplicate();
  check();
  if (!match) {
    const { destination } = await space.verify('records', where);
    check();
    try {
      const reply = await box.uploadFile(
        {
          folderId: destination,
          filename,
          bytes,
          contentType: parsed.origin.mime,
        },
        () => {
          check();
          space.check(where);
        },
      );
      if (reply.type !== 'file' || reply.name !== filename) throw changed();
      match = await space.inspect('records', where, reply.id);
    } catch (error) {
      if (error instanceof FileLimitError) throw error;
      check();
      space.check(where);
      throw new HTTPError(
        502,
        'Box did not confirm this upload. Retry the same file to check for an existing copy.',
      );
    }
  }
  if (match.name !== filename || match.size !== bytes.length) throw duplicate();
  await space.confirm('records', where, match);
  check();
  const verified = await receiveVersion(store, box, space, where, match, check);
  if (verified.digest !== checksum(bytes)) throw duplicate();
  await space.confirm('records', where, match);
  check();
  return saveBoxRecord(store, space, where, match, parsed, verified.digest, bytes, new Date());
}
export async function checkBoxReview(
  store: Store,
  space: BoxSpace,
  record: MedicalRecord,
  now: Date,
  notify: () => void,
) {
  const origin = sourceInfo(store, record);
  if (!origin || origin.superseded) return;
  const where = space.location();
  if (!where || where.records !== origin.folder || space.identity().account !== origin.account)
    throw new HTTPError(409, 'Select the original private Records folder to check this version.');
  let changed = false;
  try {
    const file = await space.inspect('records', where, origin.file);
    changed = file.file_version.id !== origin.version || file.size !== origin.bytes;
    if (!changed) {
      const raw = store.records
        .connection()
        .prepare(
          'SELECT original FROM report_documents WHERE profile_id=? AND source_id=? ORDER BY version DESC LIMIT 1',
        )
        .get(record.profile_id, record.id)?.original;
      if (raw instanceof Uint8Array)
        changed =
          checksum(raw) !== origin.sha256 ||
          createHash('sha1').update(raw).digest('hex') !== file.sha1.toLowerCase();
    }
  } catch (error) {
    if (!(error instanceof HTTPError) || ![409, 403].includes(error.status)) throw error;
    space.check(where);
    changed = true;
  }
  if (!changed) return;
  const db = store.records.connection();
  const invalidated = transaction(db, () => {
    space.check(where);
    const source = findSource(db, record.profile_id, record.id);
    const current = store.records.get(record.id);
    const latest = previous(store, origin.account, origin.file);
    if (
      !source ||
      !current ||
      !latest ||
      latest.source_id !== record.id ||
      latest.superseded_at ||
      latest.file_version !== origin.version
    )
      return false;
    retireRevision(db, source, now, current);
    store.records.update(record.id, { pinecone_synced: 0 });
    db.prepare(
      'UPDATE box_sources SET superseded_at=? WHERE profile_id=? AND source_id=? AND version=?',
    ).run(now.toISOString(), record.profile_id, record.id, latest.version);
    return true;
  });
  if (invalidated) notify();
  throw new HTTPError(
    412,
    'Box could not confirm this private version. Choose the current file in Vault.',
  );
}
