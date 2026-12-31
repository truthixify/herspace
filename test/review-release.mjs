import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractText } from 'unpdf';
import { choices, reviewAccount } from './review-harness.mjs';

test('an accidentally joined measurement cannot change the approved review or leave the space', async (t) => {
  const { save, read, outgoing, db } = await reviewAccount(t);
  const original = await read();
  for (const value of ['21.619.2', '12,3,5', '21.6 19.2', '<1..2', '1,245.2']) {
    const decisions = structuredClone(choices);
    decisions[0].result.value = value;
    const response = await save(1, { decisions });
    assert.equal(response.status, 422);
    assert.match(response.body.error, /one number/);
  }
  assert.deepEqual(await read(), original);
  assert.equal(db.prepare('SELECT count(*) n FROM report_reviews').get().n, 0);
  assert.deepEqual(outgoing(), []);
  let revision = 1;
  for (const value of [
    '<0.05',
    '0.30–0.50',
    'Not detected',
    '1:160',
    '1+',
    '0.01234567890123456789',
  ]) {
    const decisions = structuredClone(choices);
    decisions[0].result.value = value;
    assert.equal((await save(revision++, { decisions })).status, 200);
    assert.equal((await read()).decisions[0].result.value, value);
  }
  assert.deepEqual(outgoing(), []);
});

test('an amended, an excluded and a confirmed field have distinct provenance and only included fields reach the saved pair', async (t) => {
  const { a, record, bytes, read, save, outgoing, db } = await reviewAccount(t);
  const before = await read();
  assert.deepEqual(
    before.evidence.map((r) => [r.page, r.line, r.basis, r.mark, r.token, r.printedUnit]),
    [
      [1, 2, 'printed', 'High', '19.20', 'ng/mL'],
      [1, 3, 'none', null, '8.28', 'g/dL'],
      [2, 1, 'range', '0.4–4.0', '1.29', 'mIU/L'],
    ],
  );
  assert.deepEqual(before.permissions, { memory: null, model: null });
  const brief = () => a.web.send('vault/visit-brief', { body: {} });
  assert.doesNotMatch((await brief()).body.markdown, /Ferritin|Hemoglobin|TSH/);
  const invalid = structuredClone(choices);
  invalid[0].result.unit = '';
  invalid[0].result.value = '20';
  assert.ok([400, 422].includes((await save(1, { decisions: invalid })).status));
  assert.equal((await save(1, { decisions: choices.slice(0, 2) })).status, 422);
  const included = await save(1, {}, a.client('ios'));
  assert.equal(included.status, 200, included.body.error);
  assert.deepEqual(included.body.sharing, { memory: false, model: false });
  assert.deepEqual(included.body.record.biomarkers_json, [choices[0].result, before.extracted[2]]);
  const after = await read();
  assert.equal(after.provenance, 'owner');
  assert.deepEqual(after.decisions, choices);
  assert.equal(after.revision, 2);
  assert.equal(after.sourceVersion, 1);
  assert.deepEqual(after.extracted, before.extracted);
  assert.deepEqual(after.sourceLines, before.sourceLines);
  assert.equal(after.text, before.text);
  assert.deepEqual((await a.web.send('vault/original?id=' + record.id + '&version=1')).raw, bytes);
  assert.equal((await save(1, {}, a.client('android'))).status, 412);
  const prepared = (await brief()).body;
  const pdf = await extractText(Uint8Array.from(Buffer.from(prepared.pdfBase64, 'base64')), {
    mergePages: true,
  });
  assert.equal(pdf.totalPages, 1);
  for (const version of [prepared.markdown, pdf.text]) {
    assert.match(version, /Ferritin 21\.6 ng\/mL/);
    assert.match(version, /TSH 1\.29 mIU\/L/);
    assert.doesNotMatch(version, /Hemoglobin|8\.28|19\.2|Confidential/);
  }
  assert.deepEqual(outgoing(), []);
  assert.equal(
    (await save(2, { decisions: choices.map(({ index }) => ({ index, action: 'exclude' })) })).body
      .record.reviewStatus,
    'excluded',
  );
  assert.equal(
    db.prepare('SELECT outdated FROM brief_files WHERE source_id=?').get(prepared.record.id)
      .outdated,
    1,
  );
  assert.doesNotMatch((await brief()).body.markdown, /Ferritin|Hemoglobin|TSH/);
});

test('a changed Box file between opening and saving invalidates its prior review before a sync', async (t) => {
  const { document, list, apply, record, save, read, db, outgoing, name } = await reviewAccount(t);
  assert.equal((await save(1)).status, 200);
  const before = await read();
  const newer = document({ version: '1011', name, text: 'different bytes' });
  list('22', [newer.file]);
  apply();
  assert.equal((await save(before.revision)).status, 412);
  const after = await read();
  assert.equal(after.boxSource.superseded, true);
  assert.equal(after.reviewStatus, 'pending');
  assert.deepEqual(after.decisions, []);
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM report_reviews WHERE source_id=?').get(record.id).n,
    1,
  );
  assert.equal((await save(after.revision)).status, 409);
  assert.deepEqual(outgoing(), []);
});

test('each base, dependent permission and per-review authorization is necessary and independent at the outgoing wire', async (t) => {
  const { a, p, approve, read, save, copies, chat, prompts, outgoing, untilRequest } =
    await reviewAccount(t);
  for (const dest of ['memory', 'model']) {
    const key = dest === 'memory' ? 'shareWithMemory' : 'shareWithModel';
    assert.equal((await save(1, { [key]: true })).status, 403);
    await approve(dest);
    assert.equal((await save(1, { [key]: true })).status, 403);
    await approve('document-' + dest);
    assert.equal((await save(1, { [key]: true })).status, 412);
  }
  assert.equal((await save(1)).status, 200);
  assert.deepEqual(outgoing(), []);
  const first = await read();
  const memory = await save(2, {
    shareWithMemory: true,
    permissions: { memory: first.permissions.memory },
  });
  assert.equal(memory.status, 200, memory.body.error);
  assert.deepEqual(memory.body.sharing, { memory: true, model: false });
  await untilRequest((r) => r.path.endsWith('/documents/upsert'));
  assert.equal(copies().length, 1);
  assert.equal(copies()[0].text, 'Ferritin 21.6 ng/mL · TSH 1.29 mIU/L');
  assert.equal(copies()[0].recordedDate, '2026-12-02');
  assert.deepEqual((await chat()).recordCitations, []);
  assert.deepEqual(prompts().at(-1).labs, []);
  const grant = (await read()).permissions.model;
  await approve('document-model', false);
  await approve('document-model');
  assert.equal(
    (await save(3, { shareWithModel: true, permissions: { model: grant } })).status,
    412,
  );
  const both = (await read()).permissions;
  const model = await save(3, { shareWithModel: true, permissions: { model: both.model } });
  assert.equal(model.status, 200, model.body.error);
  assert.deepEqual(model.body.sharing, { memory: false, model: true });
  const reviewedTurn = await chat();
  assert.equal(reviewedTurn.recordCitations.length, 1);
  assert.equal(reviewedTurn.assistance.kind, 'assisted');
  assert.equal(reviewedTurn.assistance.selection.focus, 'records');
  assert.deepEqual(prompts().at(-1).labs, [choices[0].result, (await read()).extracted[2]]);
  for (const text of [
    'How can I record cramps?',
    'What is my next visit?',
    'Which cycle day is recorded?',
    'I want to record my period.',
  ]) {
    const previous = prompts().length;
    const other = await a.web.send('companion/chat', { body: { text } });
    assert.equal(other.status, 200);
    assert.deepEqual(other.body.recordCitations, []);
    assert.equal(prompts().length, previous + 1);
    assert.deepEqual(prompts().at(-1).labs, []);
  }
  assert.equal(copies().length, 1);
  await approve('model', false);
  assert.equal((await p.decisions()).find((c) => c.purpose === 'document-model').enabled, false);
  await approve('model');
  await approve('document-model');
  assert.deepEqual((await chat()).recordCitations, []);
  assert.deepEqual(prompts().at(-1).labs, []);
  assert.doesNotMatch(
    JSON.stringify(outgoing().map((r) => r.body)),
    /Hemoglobin|8\.28|19\.2|Confidential|private-panel/,
  );
  assert.equal((await a.web.send('vault/records')).body.records[0].reviewStatus, 'reviewed');
});

for (const change of ['withdrawal', 'edit']) {
  test('a delayed reply is discarded after a report ' + change, async (t) => {
    const { a, db, read, save, approve, model, apply, raw, untilRequest, proceed } =
      await reviewAccount(t);
    await approve('model');
    await approve('document-model');
    const { permissions } = await read();
    assert.equal(
      (await save(1, { shareWithModel: true, permissions: { model: permissions.model } })).status,
      200,
    );
    raw[model].hold = true;
    apply();
    const pending = a.web.send('companion/chat', { body: { text: 'Can I check that report?' } });
    try {
      await untilRequest((r) => r.path === model);
      if (change === 'withdrawal') await approve('document-model', false);
      else
        assert.equal(
          (
            await save(
              2,
              { decisions: choices.map(({ index }) => ({ index, action: 'exclude' })) },
              a.client('android'),
            )
          ).status,
          200,
        );
    } finally {
      proceed();
    }
    const result = await pending;
    assert.equal(result.status, 409);
    assert.doesNotMatch(JSON.stringify(result.body), /Ferritin|TSH|21\.6|1\.29/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM conversations').get().n, 0);
  });
}

test('unreadable flags and a clipped line cannot be accepted by a blind confirmation', async (t) => {
  const { a, p } = await reviewAccount(t);
  const form = new FormData();
  form.append(
    'file',
    new Blob(['TSH H 5 mIU/L\nFerritin 3 H ng/mL Low\nTSH 4 mIU/L ' + '.'.repeat(620)], {
      type: 'text/plain',
    }),
    'conflict.txt',
  );
  const encoded = new Response(form);
  const upload = await a.web.send('vault/local', {
    body: Buffer.from(await encoded.arrayBuffer()),
    headers: { 'content-type': encoded.headers.get('content-type') },
  });
  assert.equal(upload.status, 200);
  const { id } = upload.body.record;
  const before = (await a.web.send('vault/records?id=' + id)).body;
  assert.equal(before.evidence[0].basis, 'uncertain');
  assert.equal(before.evidence[1].clipped, true);
  const save = (decisions) =>
    a.web.send('vault/records/' + id + '/review', {
      headers: { 'if-match': '"1"' },
      body: { sourceVersion: 1, decisions },
    });
  assert.equal(
    (await save(before.evidence.map((_, index) => ({ index, action: 'confirm' })))).status,
    422,
  );
  const count = p.requests().length;
  const reviewed = await save([
    {
      index: 0,
      action: 'amend',
      result: { value: 3, name: 'Ferritin', unit: 'ng/mL', flag: 'info' },
    },
    { index: 1, action: 'exclude' },
  ]);
  assert.equal(reviewed.status, 200);
  assert.equal(p.requests().length, count);
  assert.deepEqual(reviewed.body.record.biomarkers_json, [
    { value: 3, name: 'Ferritin', unit: 'ng/mL', flag: 'info' },
  ]);
});
