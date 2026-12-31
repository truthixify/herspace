import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { boxAccount } from './box-harness.mjs';

test('consent, private folders and a current version selection precede any file read, with repeat and supersession isolated', async (t) => {
  const { a, db, route, p, sync, load, choose, document, list, apply } = await boxAccount(t);
  const first = document(),
    extra = document({ id: '102', name: 'other.txt', version: '1002' });
  list('22', [first.file, extra.file]);
  apply();
  assert.equal((await sync()).status, 403);
  assert.deepEqual(p.requests(), []);
  const selected = await choose({ briefs: null });
  assert.equal(selected.selected.records, '22');
  assert.equal(selected.selected.briefs, null);
  assert.equal((await a.web.send('vault/box')).body.account, route.account);
  const initial = await sync();
  assert.equal(initial.body.count, 2);
  assert.equal(initial.body.entries[0].version, '1001');
  assert.equal(initial.body.entries[0].status, 'available');
  assert.ok(!p.requests().some((r) => r.path.includes('/files/') || r.path.endsWith('/23/items')));
  assert.equal((await load('1'.repeat(64))).status, 409);
  assert.equal((await a.web.send('vault/import', { body: { id: '102' } })).status, 400);
  const selection = initial.body.entries[0].selection;
  const done = await load(selection);
  assert.equal(done.status, 200);
  const report = done.body.record;
  assert.equal(report.sourceVersion, 1);
  assert.equal(report.reviewStatus, 'pending');
  assert.equal(report.boxSource.sha256, createHash('sha256').update(first.bytes).digest('hex'));
  assert.equal(report.boxSource.folder, '22');
  const info = await a.web.send('vault/records?id=' + report.id);
  assert.equal(info.body.text, first.bytes.toString());
  assert.equal(info.body.boxSource.version, '1001');
  const again = await load(selection, a.client('ios'));
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.record.id, report.id);
  assert.deepEqual(
    p
      .requests()
      .filter((r) => r.path.endsWith('/content'))
      .map((r) => r.query),
    ['?version=1001'],
  );
  assert.ok(!p.requests().some((r) => r.path.includes('files/102')));
  const review = (revision) =>
    a.web.send('vault/records/' + report.id + '/review', {
      headers: { 'if-match': '"' + revision + '"' },
      body: { sourceVersion: 1, decisions: [{ index: 0, action: 'confirm' }] },
    });
  assert.equal((await review(1)).status, 200);
  assert.equal((await a.web.send('vault/records')).body.records[0].reviewStatus, 'reviewed');
  const preview = await a.web.send('vault/visit-brief', { body: {} });
  assert.equal(preview.status, 200);
  assert.ok(preview.body.markdown.includes('Ferritin'));
  const changed = document({ version: '2001' });
  list('22', [changed.file]);
  apply();
  const next = await sync();
  assert.equal(next.body.invalidated, 1);
  assert.equal(next.body.entries[0].status, 'changed');
  assert.equal((await load(selection)).status, 409);
  assert.equal((await review(3)).status, 409);
  assert.equal((await a.web.send('vault/records?id=' + report.id)).body.boxSource.superseded, true);
  assert.equal(
    db.prepare('SELECT outdated FROM brief_files WHERE source_id=?').get(preview.body.record.id)
      .outdated,
    1,
  );
  assert.ok(
    !(await a.web.send('vault/visit-brief', { body: {} })).body.markdown.includes('Ferritin'),
  );
  const updates = await Promise.all([
    load(next.body.entries[0].selection),
    load(next.body.entries[0].selection, a.client('android')),
  ]);
  assert.deepEqual(
    updates.map((u) => u.status),
    [200, 200],
  );
  assert.deepEqual(updates.map((u) => u.body.replayed).sort(), [false, true]);
  for (const { body } of updates) {
    assert.equal(body.record.id, report.id);
    assert.equal(body.record.boxSource.version, '2001');
    assert.equal(body.record.sourceVersion, 2);
    assert.equal(body.record.reviewStatus, 'pending');
    assert.deepEqual(body.record.biomarkers_json, []);
  }
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM medical_records WHERE box_file_id=?').get(first.file.id).n,
    1,
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM report_extractions WHERE source_id=?').get(report.id).n,
    2,
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM box_sources WHERE source_id=?').get(report.id).n,
    2,
  );
  assert.equal((await sync()).body.entries[0].status, 'saved');
  assert.equal((await review(updates[0].body.record.revision)).status, 412);
});
test('private folder ownership, account, version, bytes and exclusions fail closed without disclosing other files', async (t) => {
  const {
    db,
    root,
    records,
    p,
    consent,
    choose,
    sync,
    use,
    load,
    document,
    list,
    apply,
    api,
    raw,
  } = await boxAccount(t);
  assert.equal((await p.decide(consent)).status, 200);
  const before = await sync();
  const selected = before.body;
  assert.equal((await use(selected, { records: '2999' })).status, 409);
  for (const [target, key, value] of [
    [root, 'owned_by', { id: '999' }],
    [records, 'parent', { id: '999' }],
    [root, 'is_accessible_via_shared_link', true],
    [records, 'has_collaborations', true],
  ]) {
    const original = target[key];
    target[key] = value;
    apply();
    assert.equal((await sync()).status, 403);
    target[key] = original;
  }
  apply();
  await choose();
  const foreign = document({ id: '700' });
  foreign.file.owned_by = { id: '888' };
  const unsupported = document({ name: 'image.png', id: '390' });
  const normal = document();
  list('22', [foreign.file, unsupported.file, normal.file]);
  apply();
  const checked = await sync();
  assert.equal(checked.body.entries.length, 2);
  assert.equal(checked.body.unavailable, 1);
  assert.equal(checked.body.entries[0].selection, null);
  const selection = checked.body.entries[1].selection;
  raw[api + 'files/101'].body = { ...normal.file, parent: { id: '23' } };
  apply();
  assert.equal((await load(selection)).status, 403);
  assert.equal(p.requests().filter((r) => r.path.endsWith('/content')).length, 0);
  raw[api + 'files/101'].body = normal.file;
  normal.content.bytes = Buffer.alloc(normal.bytes.length).toString('base64');
  apply();
  assert.equal((await load(selection)).status, 502);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM medical_records').get().n, 0);
  const old = await sync();
  const replaced = { ...records, id: '81' };
  list('21', [replaced, raw[api + 'folders/23'].body]);
  raw[api + 'folders/81'] = { status: 200, body: replaced };
  apply();
  assert.equal((await use(old.body)).status, 409);
  assert.equal((await sync()).body.changed, true);
  assert.ok(!p.requests().some((r) => r.path.endsWith('/81/items')));
});
test('disconnect during a selected download and re-grant cannot commit data or resume a previous selection', async (t) => {
  const { a, p, consent, db, apply, choose, sync, load, document, list, untilDownload, proceed } =
    await boxAccount(t);
  const d = document();
  d.content.hold = true;
  list('22', [d.file]);
  apply();
  await choose();
  const { selection } = (await sync()).body.entries[0];
  const result = load(selection);
  try {
    await untilDownload();
    assert.equal((await p.decide(consent, false)).status, 200);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM box_locations').get().n, 0);
    assert.equal((await p.decide(consent)).status, 409);
    const current = (await p.decisions()).find((item) => item.purpose === 'box');
    assert.equal((await p.decide(current)).status, 200);
  } finally {
    proceed();
  }
  const response = await result;
  assert.ok([403, 409, 502].includes(response.status));
  assert.equal((await a.web.send('vault/box')).body.selected, null);
  assert.equal((await load(selection)).status, 409);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM box_sources').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM medical_records').get().n, 0);
  assert.equal(p.requests().filter((r) => r.path.endsWith('/content')).length, 1);
});

test('an explicitly created folder must be checked by ID, selected and still belong to the same private root', async (t) => {
  const {
    a,
    p,
    consent,
    sync,
    use,
    list,
    apply,
    records,
    briefs,
    raw,
    api,
    proceed,
    untilRequest,
  } = await boxAccount(t);
  assert.equal((await p.decide(consent)).status, 200);
  list('21', [briefs]);
  raw[api + 'folders'] = { status: 201, body: records, hold: true };
  apply();
  const original = (await sync()).body;
  assert.equal(original.folders.records, null);
  assert.equal((await use(original, { records: '22' })).status, 409);
  assert.ok(p.requests().every((r) => r.method === 'GET'));
  const create = a.web.send('vault/folders', {
    body: { action: 'create', revision: original.revision, folders: ['records'] },
  });
  try {
    await untilRequest((r) => r.path.endsWith('/folders') && r.method === 'POST');
    list('21', [briefs, records]);
    apply();
  } finally {
    proceed();
  }
  const made = await create;
  assert.equal(made.status, 200);
  assert.equal(made.body.folders.records, '22');
  assert.equal(made.body.selected, null);
  assert.deepEqual(
    p
      .requests()
      .filter((r) => r.method === 'POST')
      .map((r) => r.body),
    [{ name: 'Records', parent: { id: '21' } }],
  );
  assert.equal((await use(made.body, { briefs: null })).status, 200);
  assert.equal((await use(made.body)).status, 409);
  assert.equal((await a.web.send('vault/box')).body.selected.records, '22');
});
test('after a restart, local removal retires the original and excludes the same remote file across versions', async (t) => {
  const { s, db, a, p, consent, choose, sync, load, list, apply, document } = await boxAccount(t);
  const { file } = document();
  list('22', [file]);
  apply();
  await choose();
  const show = await sync(),
    selection = show.body.entries[0].selection;
  const { id, revision } = (await load(selection)).body.record;
  await a.service.stop();
  await a.service.start();
  assert.equal((await load(selection)).body.replayed, true);
  const proof = await s.elevated(a, a.web, 'remove', randomUUID(), {
    type: 'entry',
    id,
    revision,
    cleanup: false,
  });
  const removed = await a.web.send('history/report/' + id, {
    method: 'DELETE',
    headers: { ...proof.headers, 'if-match': '"' + revision + '"' },
    body: { confirm: true, cleanup: false },
  });
  assert.equal(removed.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM box_sources').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM report_extractions').get().n, 0);
  assert.equal((await sync()).body.entries.length, 0);
  const changed = document({ version: '9009' });
  list('22', [changed.file]);
  apply();
  assert.equal((await sync()).body.entries.length, 0);
  assert.equal((await load(selection)).status, 409);
  assert.equal((await p.decide(consent, false)).status, 200);
  assert.equal(p.requests().filter((r) => r.path.includes('/content')).length, 1);
  assert.ok(p.requests().every((r) => r.method === 'GET'));
});

test('late folder results cannot retire a newer import, and a reappearing original must be rechecked without duplication', async (t) => {
  const { db, p, choose, sync, load, list, apply, document, raw, api, untilRequest, proceed } =
    await boxAccount(t);
  const { file } = document();
  list('22', [file]);
  apply();
  await choose({ briefs: null });
  const first = (await sync()).body.entries[0];
  assert.equal((await load(first.selection)).status, 200);
  const endpoint = api + 'folders/22/items';
  raw[endpoint].hold = true;
  apply();
  const start = p.requests().length;
  const delayed = sync();
  try {
    await untilRequest((r, i) => i >= start && r.path === endpoint);
    const newer = document({ version: '2001' });
    list('22', [newer.file]);
    apply();
    const second = (await sync()).body.entries[0];
    assert.equal((await load(second.selection)).status, 200);
  } finally {
    proceed();
  }
  assert.equal((await delayed).status, 409);
  assert.equal((await sync()).body.entries[0].status, 'saved');
  const current = raw[endpoint].body.entries[0];
  list('22', []);
  apply();
  assert.equal((await sync()).body.invalidated, 1);
  list('22', [current]);
  apply();
  const restored = (await sync()).body.entries[0];
  const result = await load(restored.selection);
  assert.equal(result.status, 200);
  assert.equal(result.body.record.boxSource.superseded, false);
  assert.equal(result.body.record.reviewStatus, 'pending');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM box_sources').get().n, 2);
  assert.equal(p.requests().filter((r) => r.path.endsWith('/content')).length, 3);
});
