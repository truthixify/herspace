import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { pairFiles } from './brief-library.mjs';
import { boxAccount, library } from './box-harness.mjs';
import { qualify, rolesFor, withPartners } from './partner-harness.mjs';
import { planner } from './appointments-harness.mjs';
export async function destination(t, existing) {
  const v = existing ?? (await boxAccount(t));
  if (!existing) await v.choose();
  const { p, a, s, raw, apply, route, api, db } = v;
  const post = '/v1/gateway/box/' + route.connection + '/upload/files/content';
  const disk = pairFiles(a.service.env.HERSPACE_DB_PATH);
  function configure(extra = {}) {
    raw.testPair = { account: route.account, post, api, ...extra };
    apply();
  }
  configure();
  const { post: brief, pick } = await planner(t, v);
  const keep = async (selection) => {
    const preview = await brief(
      selection ?? (await pick(null, [], undefined, ['How should I track changes?'])),
    );
    assert.equal(preview.status, 200, preview.body.error);
    const local = await brief(
      selection ?? (await pick(null, [], undefined, ['How should I track changes?'])),
      preview.body.previewId,
    );
    assert.equal(local.status, 200, local.body.error);
    return local.body;
  };
  const lookup = async (id) => {
    const r = await a.web.send('vault/records?id=' + id + '&includePdf=1');
    assert.equal(r.status, 200, r.body.error);
    return r.body;
  };
  const deliver = (file, approval = file.delivery?.offer?.approval, client = a.web) =>
    client.send('vault/visit-brief', {
      headers: approval ? { 'if-match': '"' + approval + '"' } : {},
      body: { saveToBox: true, previewId: file.record.id },
    });
  const writes = () => p.requests().filter((r) => r.path === post);
  async function remove(file) {
    const { id, revision } = file.record;
    const proof = await s.elevated(a, a.web, 'remove', randomUUID(), {
      type: 'entry',
      id,
      revision,
      cleanup: false,
    });
    return a.web.send('history/report/' + id, {
      method: 'DELETE',
      headers: { ...proof.headers, 'if-match': '"' + revision + '"' },
      body: { confirm: true, cleanup: false },
    });
  }
  return { ...v, keep, lookup, deliver, writes, remove, configure, post, disk, pick, db };
}

export function assertVerifiedPair(v, approved) {
  const stored = v.disk.read();
  const traffic = v.p.requests();
  assert.equal(stored.length, 2);
  const receipts = v.db.prepare('SELECT * FROM box_brief_parts ORDER BY part DESC').all();
  assert.equal(receipts.length, 2);
  const bytes = [Buffer.from(approved.pdfBase64, 'base64'), Buffer.from(approved.markdown)];
  for (const [index, row] of receipts.entries()) {
    const item = stored.find((i) => i.file.id === row.file_id);
    assert.ok(item);
    assert.equal(row.part, index === 0 ? 'pdf' : 'markdown');
    assert.equal(item.file.file_version.id, row.version);
    assert.equal(item.file.parent.id, '23');
    assert.equal(row.folder, item.file.parent.id);
    assert.equal(row.account, v.route.account);
    assert.equal(item.file.owned_by.id, v.route.account);
    assert.equal(item.mime, index === 0 ? 'application/pdf' : 'text/markdown');
    assert.equal(row.bytes, bytes[index].length);
    assert.ok(row.verified_at);
    assert.equal(row.sha256, createHash('sha256').update(bytes[index]).digest('hex'));
    assert.ok(Buffer.from(item.body, 'base64').equals(bytes[index]));
    const fetched = traffic.filter((r) => r.path === v.api + 'files/' + row.file_id + '/content');
    assert.ok(fetched.length > 0);
    assert.ok(fetched.every((r) => r.query === '?version=' + row.version));
  }
  assert.equal(traffic.filter((r) => r.method === 'DELETE').length, 0);
  return receipts;
}

export async function installedBoxTest(s, assignment, db) {
  const [box] = rolesFor(s).filter((role) => role.role === 'box');
  const p = await withPartners(s, assignment, [box]);
  assert.equal((await qualify(s, [p.settings])).issues, 0);
  const { api, raw, briefs } = library(box);
  const post = '/v1/gateway/box/' + box.connection + '/upload/files/content';
  p.write([box], { ...raw, testPair: { api, post, account: box.account } });
  const disk = pairFiles(assignment.service.env.HERSPACE_DB_PATH);
  const original = db
    .prepare(
      "SELECT f.source_id, f.pdf, r.extracted_text, r.filename FROM brief_files f JOIN medical_records r ON r.id=f.source_id AND r.profile_id=f.profile_id WHERE f.destination='local' AND f.outdated=0",
    )
    .get();
  assert.ok(original);
  const parts = () =>
    db.prepare('SELECT * FROM box_brief_parts WHERE source_id=?').all(original.source_id);

  function privateOnly() {
    assert.ok(p.requests().every((r) => r.method === 'GET'));
    assert.equal(parts().length, 0);
    assert.equal(disk.read().length, 0);
  }

  function approved() {
    const files = disk.read();
    const records = assertVerifiedPair(
      { disk, db, api, route: box, p },
      {
        pdfBase64: Buffer.from(original.pdf).toString('base64'),
        markdown: original.extracted_text,
      },
    );
    const traffic = p.requests();
    const writes = traffic.filter((r) => r.method !== 'GET');
    assert.equal(writes.length, 2);
    assert.ok(
      writes.every(
        (r) =>
          r.method === 'POST' &&
          r.path === post &&
          r.bytes < r.packageBytes &&
          r.packageBytes <= 52428800,
      ),
    );
    const afterWrite = traffic.slice(traffic.findLastIndex((r) => r.path === post) + 1);
    assert.ok(afterWrite.every((r) => r.method === 'GET'));
    for (const part of records) {
      assert.equal(part.source_id, original.source_id);
      assert.equal(part.folder, briefs.id);
      const copy = files.find((item) => item.file.id === part.file_id);
      assert.equal(
        copy.file.name,
        part.part === 'pdf' ? original.filename : original.filename.slice(0, -4) + '.md',
      );
      assert.ok(writes.some((r) => r.digest === part.sha256 && r.bytes === part.bytes));
      assert.ok(
        afterWrite.some(
          (r) =>
            r.path === api + 'files/' + part.file_id + '/content' &&
            r.query === '?version=' + part.version,
        ),
      );
    }
    assert.equal(
      db.prepare('SELECT destination FROM brief_files WHERE source_id=?').get(original.source_id)
        .destination,
      'box',
    );
  }
  return { privateOnly, approved };
}
