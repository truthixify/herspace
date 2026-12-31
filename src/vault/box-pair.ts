import { noteVerifiedCopy } from '../qualification/activity.js';
import { createHash } from 'node:crypto';
import type { BoxVaultClient } from '../connectors/box.js';
import { HTTPError } from '../server/http.js';
import type { Store } from '../storage/repositories.js';
import { checkBoxReview, sourceInfo, verifyBytes } from './import.js';
import type { VerifiedFile } from './box-space.js';
import { claim, different, stale, type Artifact } from './brief-delivery.js';

const unresolved = () =>
  new HTTPError(
    502,
    'Box has not confirmed both files. Check the original folder and retry this brief to compare the files.',
  );
export async function savePair(
  store: Store,
  box: BoxVaultClient,
  id: string,
  approval: string | undefined,
  authorize: () => void,
  changed: () => void,
  verifyOnly: boolean,
) {
  authorize();
  const db = store.records.connection();
  const record = store.records.get(id);
  if (!record || record.profile_id !== 'owner' || record.record_kind !== 'visit_brief')
    throw new HTTPError(404, 'Brief unavailable.');
  if (!box.space) throw new HTTPError(403, 'Choose a private Box folder.');
  const space = box.space;
  const job = claim(store, space, record, approval, verifyOnly);
  const {
    where,
    files: { pair, pdf, markdown },
  } = job;
  const names = pair.map((file) => file.filename);
  const check = () => {
    authorize();
    job.guard();
  };
  async function checkReports() {
    check();
    const reports = db
      .prepare(
        `SELECT m.id FROM brief_sources s JOIN medical_records m ON m.profile_id=s.profile_id AND m.id=s.source_id
      WHERE s.profile_id='owner' AND s.brief_id=? AND m.record_kind!='visit_brief' AND m.box_file_id NOT LIKE 'local-%'`,
      )
      .all(id);
    for (const row of reports) {
      const source = store.records.get(String(row.id));
      const info = source && sourceInfo(store, source);
      if (!source || !info || info.superseded) throw stale();
      await checkBoxReview(store, space, source, new Date(), changed);
      check();
    }
  }
  async function inspect() {
    check();
    const { files } = await space.list('briefs', where, names);
    check();
    const matches = new Map<Artifact, VerifiedFile>();
    for (const item of pair) {
      const prior = job.proof(item);
      const candidates = files.filter(
        (f) => f.name.normalize('NFC').toLowerCase() === item.filename.toLowerCase(),
      );
      if (candidates.length > 1) throw different();
      const file = candidates[0];
      if (!file) {
        // A known file which has disappeared may have been removed deliberately by its owner.
        if (prior.file_id) throw different();
        continue;
      }
      if (
        (!prior.file_id && !prior.sent_at) ||
        file.name !== item.filename ||
        file.size !== item.bytes.length ||
        createHash('sha1').update(item.bytes).digest('hex') !== file.sha1.toLowerCase() ||
        (prior.file_id && prior.file_id !== file.id) ||
        (prior.version && prior.version !== file.file_version.id)
      )
        throw different();
      matches.set(item, file);
    }
    return matches;
  }
  async function readBack(item: Artifact, file: VerifiedFile) {
    if (file.name !== item.filename || file.size !== item.bytes.length) throw different();
    await space.confirm('briefs', where, file);
    check();
    const bytes = await box.downloadFile(file.id, file.file_version.id, {
      offset: 0,
      total: file.size,
    });
    check();
    if (!bytes.equals(item.bytes) || verifyBytes(file, bytes) !== job.proof(item).sha256)
      throw different();
    await space.confirm('briefs', where, file);
    check();
    job.found(item, file.id, file.file_version.id);
    noteVerifiedCopy(db, id, item.part, file.id, file.file_version.id);
  }
  try {
    await checkReports();
    const matches = await inspect();
    const missing = pair.filter((item) => !matches.has(item));
    if (verifyOnly && missing.length) throw different();
    for (const [item, existing] of matches) await readBack(item, existing);
    for (const item of missing) {
      // Reconcile both names again after every asynchronous transfer, before sending the next file.
      const current = await inspect();
      const existing = current.get(item);
      if (existing) {
        await readBack(item, existing);
        continue;
      }
      await checkReports();
      const { destination } = await space.verify('briefs', where);
      check();
      const created = await box.uploadFile({ ...item, folderId: destination }, () => {
        check();
        job.sending(item);
      });
      if (
        created.type !== 'file' ||
        created.name !== item.filename ||
        !/^[1-9]\d{0,31}$/.test(created.id)
      )
        throw unresolved();
      job.found(item, created.id);
      check();
      const file = await space.inspect('briefs', where, created.id);
      await readBack(item, file);
    }
    const final = await inspect();
    if (final.size !== 2) throw unresolved();
    for (const [item, file] of final) {
      await space.confirm('briefs', where, file);
      check();
      if (job.proof(item).version !== file.file_version.id) throw different();
    }
    await checkReports();
    check();
    job.release(true);
    return { record: store.records.get(id)!, pdf, markdown, destination: 'box' as const };
  } catch (error) {
    job.release(false);
    changed();
    if (error instanceof HTTPError) throw error;
    throw unresolved();
  }
}
