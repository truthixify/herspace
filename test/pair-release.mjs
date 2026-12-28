import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { destination } from './pair-harness.mjs';
import { planner } from './appointments-harness.mjs';
import { reviewAccount } from './review-harness.mjs';
function matches(v, approved) {
  const stored = v.disk.read();
  assert.equal(stored.length, 2);
  const receipts = v.db.prepare('SELECT * FROM box_brief_parts ORDER BY part DESC').all();
  assert.equal(receipts.length, 2);
  const bytes = [Buffer.from(approved.pdfBase64, 'base64'), Buffer.from(approved.markdown)];
  for (const [index, row] of receipts.entries()) {
    const item = stored.find((i) => i.file.id === row.file_id);
    assert.equal(item.file.file_version.id, row.version);
    assert.equal(item.file.parent.id, '23');
    assert.equal(item.file.owned_by.id, v.route.account);
    assert.equal(item.mime, index === 0 ? 'application/pdf' : 'text/markdown');
    assert.equal(row.bytes, bytes[index].length);
    assert.ok(row.verified_at);
    assert.equal(row.sha256, createHash('sha256').update(bytes[index]).digest('hex'));
    assert.ok(Buffer.from(item.body, 'base64').equals(bytes[index]));
    const fetched = v.p
      .requests()
      .filter((r) => r.path === v.api + 'files/' + row.file_id + '/content');
    assert.ok(fetched.length > 0);
    assert.ok(fetched.every((r) => r.query === '?version=' + row.version));
  }
  assert.equal(v.p.requests().filter((r) => r.method === 'DELETE').length, 0);
}
test('approval covers both bytes, current folder, and owner. Repeat checks both versions and removal blocks both IDs', async (t) => {
  const v = await destination(t);
  const { a, keep, lookup, deliver, writes, disk, db, remove, sync, list, apply, choose } = v;
  const saved = await keep(),
    id = saved.record.id;
  assert.equal(writes().length, 0);
  assert.equal(saved.delivery.offer.folder, '23');
  assert.equal(saved.delivery.offer.account, v.route.account);
  assert.equal((await deliver(saved, null)).status, 412);
  assert.equal((await deliver(saved, randomUUID())).status, 412);
  assert.equal(writes().length, 0);
  const delivered = await deliver(saved);
  assert.equal(delivered.status, 200, delivered.body.error);
  assert.equal(delivered.body.destination, 'box');
  matches(v, saved);
  assert.equal(writes().length, 2);
  assert.ok(writes().every((w) => w.bytes < w.packageBytes && w.packageBytes <= 52428800));
  const replay = await deliver(saved, undefined, a.client('ios'));
  assert.equal(replay.status, 200, replay.body.error);
  matches(v, saved);
  assert.equal(writes().length, 2);
  const read = await lookup(id);
  assert.equal(read.delivery.proofs.length, 2);
  assert.equal(read.delivery.proofs[0].attempts, 1);
  t.diagnostic(
    read.delivery.proofs
      .map(
        (p) =>
          p.part + ' test destination ' + p.file_id + ' version ' + p.version + ' bytes ' + p.bytes,
      )
      .join(' · '),
  );
  const old = disk.read();
  const removed = await remove(saved);
  assert.equal(removed.status, 200, removed.body.error);
  assert.deepEqual(disk.read(), old);
  assert.equal(db.prepare('SELECT count(*) n FROM box_exclusions').get().n, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM box_brief_parts').get().n, 0);
  assert.equal((await deliver(saved)).status, 404);
  list(
    '22',
    old.map((i) => ({ ...i.file, parent: { id: '22' } })),
  );
  apply();
  const after = await sync();
  assert.equal(after.status, 200, after.body.error);
  assert.equal(after.body.entries.length, 0);
  assert.equal(after.body.briefCount, 0);
  assert.ok(v.p.requests().every((r) => r.method === 'GET' || r.path === v.post));
});
test('after one verified upload the second can be retried across a restart without rewriting the first', async (t) => {
  const v = await destination(t);
  const saved = await v.keep(),
    id = saved.record.id;
  v.configure({ rejectMarkdown: true });
  const pending = await v.deliver(saved);
  assert.equal(pending.status, 502);
  const proof = await v.lookup(id);
  assert.equal(proof.destination, 'partial');
  assert.deepEqual(
    proof.delivery.proofs.map((r) => !!r.verified_at),
    [true, false],
  );
  const [pdf] = v.disk.read();
  assert.equal(v.disk.read().length, 1);
  await v.a.service.stop();
  await v.a.service.start();
  assert.equal((await v.lookup(id)).destination, 'partial');
  v.configure();
  const retry = await v.deliver(saved);
  assert.equal(retry.status, 200, retry.body.error);
  assert.deepEqual(
    v.writes().map((w) => w.attributes.name.split('.').at(-1)),
    ['pdf', 'md', 'md'],
  );
  assert.deepEqual(v.disk.read()[0], pdf);
  matches(v, saved);
});
for (const lose of ['pdf', 'markdown']) {
  test('lost ' + lose + ' response after commit reconciles by bytes before resuming', async (t) => {
    const v = await destination(t),
      saved = await v.keep();
    v.configure({ lose });
    const failed = await v.deliver(saved);
    assert.equal(failed.status, 502);
    assert.notEqual((await v.lookup(saved.record.id)).destination, 'box');
    const before = v.disk.read();
    assert.equal(before.length, lose === 'pdf' ? 1 : 2);
    v.configure();
    const resume = await v.deliver(saved);
    assert.equal(resume.status, 200, resume.body.error);
    assert.equal(v.writes().length, 2);
    assert.deepEqual(v.disk.read().slice(0, before.length), before);
    matches(v, saved);
  });
}
test('a conflicting name, corrupt response, missing file or replacement version never triggers a rewrite', async (t) => {
  const v = await destination(t),
    saved = await v.keep();
  const preexisting = v.document({ name: saved.record.filename, text: 'unrelated' });
  preexisting.file.parent.id = '23';
  v.disk.write([{ file: preexisting.file, body: preexisting.bytes.toString('base64') }]);
  assert.equal((await v.deliver(saved)).status, 409);
  preexisting.file.has_collaborations = true;
  v.disk.write([{ file: preexisting.file, body: preexisting.bytes.toString('base64') }]);
  assert.equal((await v.deliver(saved)).status, 409);
  assert.equal(v.writes().length, 0);
  v.disk.write([]);
  v.configure({ corrupt: '.pdf' });
  assert.equal((await v.deliver(saved)).status, 409);
  const first = await v.lookup(saved.record.id);
  assert.equal(first.destination, 'partial');
  assert.equal(first.delivery.proofs[0].verified_at, null);
  assert.equal(v.writes().length, 1);
  v.configure();
  assert.equal((await v.deliver(saved)).status, 200);
  matches(v, saved);
  const original = v.disk.read();
  v.disk.write(original.slice(1));
  assert.equal((await v.deliver(saved)).status, 409);
  original[0].file.file_version.id = '300000';
  v.disk.write(original);
  assert.equal((await v.deliver(saved)).status, 409);
  assert.equal(v.writes().length, 2);
  assert.deepEqual(v.disk.read(), original);
  assert.equal((await v.lookup(saved.record.id)).destination, 'partial');
});
test('a removed brief cannot reappear after losing the upload receipt even when renamed or moved', async (t) => {
  const v = await destination(t),
    saved = await v.keep();
  v.configure({ lose: 'pdf' });
  assert.equal((await v.deliver(saved)).status, 502);
  const [entry] = v.disk.read();
  assert.equal((await v.remove(saved)).status, 200);
  assert.deepEqual(v.disk.read(), [entry]);
  v.list('22', [{ ...entry.file, name: 'moved.pdf', parent: { id: '22' } }]);
  v.apply();
  const after = await v.sync();
  assert.equal(after.body.entries.length, 0);
  assert.equal(after.body.briefCount, 0);
  assert.ok(v.p.requests().every((r) => r.method === 'GET' || r.path === v.post));
});
for (const source of ['owner correction', 'Box revision']) {
  test(source + ' invalidates a frozen report before a copy can leave', async (t) => {
    const reviewed = await reviewAccount(t);
    assert.equal((await reviewed.use((await reviewed.sync()).body)).status, 200);
    assert.equal((await reviewed.save(1)).status, 200);
    const v = await destination(t, reviewed);
    const { sources } = await planner(t, v),
      dates = { from: '2026-12-01', to: '2026-12-04' };
    const saved = await v.keep(await v.pick(null, [(await sources(dates)).items[0].ref], dates));
    assert.match(saved.markdown, /Ferritin/);
    assert.ok(saved.delivery.offer.approval);
    if (source === 'owner correction') {
      const decisions = [0, 1, 2].map((index) => ({ index, action: 'exclude' }));
      assert.equal((await reviewed.save(2, { decisions })).status, 200);
    } else {
      v.raw[v.api + 'files/101'].body.file_version.id = '1010';
      v.apply();
    }
    const sent = await v.deliver(saved);
    assert.equal(sent.status, source === 'Box revision' ? 412 : 409, sent.body.error);
    assert.equal(v.writes().length, 0);
    assert.equal((await v.lookup(saved.record.id)).outdated, true);
  });
}
test('reselection invalidates approval and consent withdrawal blocks the second upload in flight', async (t) => {
  const v = await destination(t),
    saved = await v.keep();
  assert.equal((await v.use((await v.sync()).body)).status, 200);
  assert.equal((await v.deliver(saved)).status, 412);
  assert.equal(v.writes().length, 0);
  const { approval } = (await v.lookup(saved.record.id)).delivery.offer;
  v.raw[v.post] = { hold: true };
  v.apply();
  const attempt = v.deliver(saved, approval);
  try {
    await v.untilRequest((r) => r.path === v.post);
    assert.equal((await v.lookup(saved.record.id)).destination, 'sending');
    assert.equal((await v.deliver(saved, approval, v.a.client('ios'))).status, 409);
    assert.equal((await v.p.decide(v.consent, false)).status, 200);
  } finally {
    v.proceed();
  }
  const result = await attempt;
  assert.notEqual(result.status, 200);
  assert.equal(v.writes().length, 1);
  const after = await v.lookup(saved.record.id);
  assert.equal(after.delivery.offer, null);
  assert.notEqual(after.destination, 'box');
  assert.equal(after.pdfBase64, saved.pdfBase64);
});
test('an abrupt personal process exit after the first write recovers the pending destination', async (t) => {
  const v = await destination(t),
    saved = await v.keep();
  const endpoint = v.api + 'files/301';
  v.raw[endpoint] = { hold: true };
  v.apply();
  const attempt = v.deliver(saved);
  await v.untilRequest((r) => r.path === endpoint);
  assert.equal((await v.lookup(saved.record.id)).destination, 'sending');
  await v.a.service.crash();
  assert.notEqual((await attempt).status, 200);
  assert.equal(v.disk.read().length, 1);
  delete v.raw[endpoint];
  v.apply();
  await v.a.service.start();
  const status = await v.lookup(saved.record.id);
  assert.equal(status.destination, 'partial');
  assert.equal(status.delivery.proofs[0].file_id, '301');
  assert.equal(status.delivery.proofs[0].verified_at, null);
  const retry = await v.deliver(saved);
  assert.equal(retry.status, 200, retry.body.error);
  assert.equal(v.writes().length, 2);
  matches(v, saved);
});
test('the optional generic saved action is issued only once and only after both verifications', async (t) => {
  const v = await destination(t),
    saved = await v.keep();
  const audit = v.p.roles.find((r) => r.role === 'workos');
  const endpoint = '/v1/gateway/custom_api/' + audit.connection + '/audit_logs/events';
  v.raw[endpoint] = { status: 201, body: { success: true } };
  const grant = (await v.p.decisions()).find((c) => c.purpose === 'audit');
  assert.equal((await v.p.decide(grant)).status, 200);
  v.configure({ rejectMarkdown: true });
  assert.equal((await v.deliver(saved)).status, 502);
  const sent = () => v.p.requests().filter((r) => r.path === endpoint);
  assert.equal(sent().length, 0);
  v.configure();
  assert.equal((await v.deliver(saved)).status, 200);
  assert.equal((await v.deliver(saved)).status, 200);
  assert.equal(sent().length, 1);
  const [event] = sent();
  assert.equal(event.body.event.action, 'resource.saved');
  const raw = JSON.stringify(event.body);
  for (const value of [saved.record.id, saved.record.filename, saved.markdown, v.route.account]) {
    assert.equal(raw.includes(value), false);
  }
});
