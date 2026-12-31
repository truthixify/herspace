import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { assertVerifiedPair, destination } from './pair-harness.mjs';
import { planner } from './appointments-harness.mjs';
import { reviewAccount } from './review-harness.mjs';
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
  assertVerifiedPair(v, saved);
  assert.equal(writes().length, 2);
  assert.ok(writes().every((w) => w.bytes < w.packageBytes && w.packageBytes <= 52428800));
  const replay = await deliver(saved, undefined, a.client('ios'));
  assert.equal(replay.status, 200, replay.body.error);
  assertVerifiedPair(v, saved);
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
  assertVerifiedPair(v, saved);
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
    assertVerifiedPair(v, saved);
  });
}
test('checking a saved pair reads both approved versions and cannot upload even after removal', async (t) => {
  const v = await destination(t);
  const saved = await v.keep();
  const id = saved.record.id;
  const proof = saved.delivery.offer.approval;
  const phone = v.a.client('android');
  const check = (approval = proof, other = {}) =>
    phone.send('vault/visit-brief', {
      headers: { 'if-match': '"' + approval + '"' },
      body: { verifyBox: true, previewId: id, ...other },
    });
  assert.equal((await check()).status, 409);
  assert.equal((await v.lookup(id)).destination, 'local');
  assert.equal(v.writes().length, 0);
  assert.equal((await v.deliver(saved)).status, 200);
  const before = v.disk.read();
  const start = v.p.requests().length;
  assert.equal((await check(randomUUID())).status, 412);
  assert.equal((await check(proof, { saveToBox: true })).status, 400);
  assert.equal(v.p.requests().length, start);
  const confirmed = await check();
  assert.equal(confirmed.status, 200, confirmed.body.error);
  assert.equal(confirmed.body.verifiedBox, true);
  assert.equal(confirmed.body.markdown, saved.markdown);
  assert.equal(confirmed.body.pdfBase64, saved.pdfBase64);
  const reads = v.p.requests().slice(start);
  assert.ok(reads.every((r) => r.method === 'GET'));
  for (const { file } of before) {
    assert.equal(
      reads.filter(
        (r) =>
          r.path.endsWith('/' + file.id + '/content') &&
          r.query === '?version=' + file.file_version.id,
      ).length,
      1,
    );
  }
  v.configure({ corrupt: '.md' });
  assert.equal((await check()).status, 409);
  assert.equal((await v.lookup(id)).destination, 'partial');
  v.configure();
  v.disk.write(before.slice(1));
  assert.equal((await check()).status, 409);
  assert.deepEqual(v.disk.read(), before.slice(1));
  v.disk.write(before);
  assert.equal((await check()).body.verifiedBox, true);
  assert.equal((await v.lookup(id)).destination, 'box');
  assert.equal(v.writes().length, 2);
  assert.deepEqual(v.disk.read(), before);
  assert.ok(
    v.db
      .prepare('SELECT attempts FROM box_brief_parts')
      .all()
      .every((row) => row.attempts === 1),
  );
  assert.equal((await v.p.decide(v.consent, false)).status, 200);
  const revoked = v.p.requests().length;
  assert.equal((await check()).status, 403);
  assert.equal(v.p.requests().length, revoked);
});
test('another device can withdraw Box while a comparison is waiting for the first version', async (t) => {
  const v = await destination(t);
  const brief = await v.keep();
  assert.equal((await v.deliver(brief)).status, 200);
  const [pdf, markdown] = v.disk.read();
  const first = v.api + 'files/' + pdf.file.id + '/content';
  const second = v.api + 'files/' + markdown.file.id + '/content';
  v.raw[first] = { hold: true };
  v.apply();
  const phone = v.a.client('ios');
  const requests = v.p.requests().length;
  const check = () =>
    phone.send('vault/visit-brief', {
      headers: { 'if-match': '"' + brief.delivery.offer.approval + '"' },
      body: { verifyBox: true, previewId: brief.record.id },
    });
  const pending = check();
  try {
    await v.untilRequest((r, index) => index >= requests && r.path === first);
    assert.equal((await check()).status, 409);
    assert.equal((await v.p.decide(v.consent, false)).status, 200);
  } finally {
    v.proceed();
  }
  assert.notEqual((await pending).status, 200);
  assert.ok(
    v.p
      .requests()
      .slice(requests)
      .every((r) => r.path !== second),
  );
  assert.equal(v.writes().length, 2);
  assert.deepEqual(v.disk.read(), [pdf, markdown]);
  const existing = await v.lookup(brief.record.id);
  assert.equal(existing.pdfBase64, brief.pdfBase64);
  assert.equal(existing.delivery.offer, null);
  assert.equal(existing.destination, 'partial');
});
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
  assertVerifiedPair(v, saved);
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
  assertVerifiedPair(v, saved);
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
  const verify = () =>
    v.a.web.send('vault/visit-brief', {
      headers: { 'if-match': '"' + saved.delivery.offer.approval + '"' },
      body: { verifyBox: true, previewId: saved.record.id },
    });
  v.configure({ corrupt: '.md' });
  assert.equal((await verify()).status, 409);
  v.configure();
  assert.equal((await verify()).body.verifiedBox, true);
  assert.equal(sent().length, 1);
  const [event] = sent();
  assert.equal(event.body.event.action, 'resource.saved');
  const raw = JSON.stringify(event.body);
  for (const value of [saved.record.id, saved.record.filename, saved.markdown, v.route.account]) {
    assert.equal(raw.includes(value), false);
  }
});
