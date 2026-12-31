import { removeTrackingColumns } from './previous-tracking-schema.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { renderPdf } from '../src/vault/pdf.ts';
import { boxAccount } from './box-harness.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function upload(client, filename, value, type, revision = null) {
  const form = new FormData();
  form.append('file', new Blob([value], { type }), filename);
  const body = new Response(form);
  return client.send(revision === null ? 'vault/local' : 'vault/upload', {
    headers: {
      'content-type': body.headers.get('content-type'),
      ...(revision ? { 'if-match': '"' + revision + '"' } : {}),
    },
    body: Buffer.from(await body.arrayBuffer()),
  });
}
const inspect = (client, id, version = 1) =>
  client.send('vault/original?id=' + id + '&version=' + version);

test('private files survive restart with source bytes, printed date, unit and literal pages, without any partner request', async (t) => {
  const { s, a, db, p } = await boxAccount(t);
  const ios = a.client('ios'),
    android = a.client('android');
  const pdf = await renderPdf('Document', (doc) =>
    doc.text('Collected 2026-12-01').addPage().text('TSH 1.23 mIU/L'),
  );
  const sources = [
    ['report.pdf', pdf, 'application/pdf'],
    ['lab.md', Buffer.from('# Report date: 2026-12-01\n| TSH | 1.23 | mIU/L |\n'), 'text/markdown'],
    ['result.txt', Buffer.from('Test date: 2026-12-01\r\nTSH 1.23 mIU/L\r\n'), 'text/plain'],
  ];
  const ids = [];
  for (const [filename, bytes, type] of sources) {
    const result = await upload(a.web, filename, bytes, type);
    assert.equal(result.status, 200, result.body.error);
    const { record, replayed } = result.body;
    assert.equal(replayed, false);
    assert.equal(record.boxSource, null);
    assert.equal(record.recorded_date, '2026-12-01');
    assert.equal(record.reviewStatus, 'pending');
    assert.deepEqual(record.biomarkers_json, []);
    const { body } = await ios.send('vault/records?id=' + record.id);
    assert.equal(body.original.bytes, bytes.length);
    assert.equal(body.original.sha256, digest(bytes));
    assert.equal(body.original.reportedDate, record.recorded_date);
    assert.equal(body.original.pageStarts.length, type === 'application/pdf' ? 2 : 1);
    assert.deepEqual(body.extracted, [{ name: 'TSH', unit: 'mIU/L', value: 1.23, flag: 'info' }]);
    if (type === 'application/pdf') {
      assert.match(body.original.parser, /unpdf .*PDF\.js [\d.]+/);
      assert.match(body.text.slice(body.original.pageStarts[1]), /^TSH/);
    } else assert.equal(body.text, bytes.toString().replaceAll('\r\n', '\n'));
    t.diagnostic([type, bytes.length, body.original.parser].join(' · '));
    const retried = await upload(android, filename, bytes, type);
    assert.equal(retried.body.replayed, true);
    assert.equal(retried.body.record.id, record.id);
    ids.push(record.id);
  }
  await a.service.stop();
  await a.service.start();
  for (const [i, id] of ids.entries()) {
    const original = await inspect(android, id);
    assert.equal(original.status, 200);
    assert.equal(original.headers['content-type'], 'application/octet-stream');
    assert.match(
      original.headers['content-disposition'],
      /^attachment; filename="herspace-report\./,
    );
    assert.match(original.headers['cache-control'], /no-store/);
    assert.deepEqual(original.raw, sources[i][1]);
    assert.equal((await inspect(a.web, id, 2)).status, 404);
    assert.equal((await s.perform('/api/vault/original?id=' + id + '&version=1')).status, 401);
  }
  const count = () => db.prepare('SELECT count(*) n FROM report_documents').get().n;
  assert.equal(count(), 3);
  assert.deepEqual(p.requests(), []);
  const id = ids[0];
  const proof = await s.elevated(a, a.web, 'remove', randomUUID(), {
    type: 'entry',
    id,
    revision: 1,
    cleanup: false,
  });
  const removed = await a.web.send('history/report/' + id, {
    method: 'DELETE',
    headers: { ...proof.headers, 'if-match': '"1"' },
    body: { confirm: true, cleanup: false },
  });
  assert.equal(removed.status, 200);
  assert.equal(count(), 2);
  assert.equal((await inspect(ios, id)).status, 404);
});

test('scan, corrupted or mislabeled input and malformed multipart yield no records or outgoing bytes', async (t) => {
  const { a, db, p } = await boxAccount(t);
  const scan = await renderPdf('Image', (doc) => doc.rect(0, 0, 99, 99).fill());
  for (const [name, bytes, mime, expected] of [
    ['image.pdf', scan, 'application/pdf', 422],
    ['not.pdf', Buffer.from('%PDF-1.7\nno pages\n%%EOF'), 'application/pdf', 422],
    ['truncated.pdf', scan.slice(0, -10), 'application/pdf', 422],
    ['text.txt', Buffer.from([0x41, 0xff]), 'text/plain', 422],
    ['binary.txt', Buffer.from('TSH 2 mIU/L\0'), 'text/plain', 422],
    ['mixed.txt', scan, 'application/pdf', 415],
    ['spoof\u202e.txt', Buffer.from('abc'), 'text/plain', 415],
    ['false.txt', Buffer.from('<!DOCTYPE html><script>alert(1)</script>'), 'text/plain', 422],
    ['file.txt', Buffer.alloc(2 * 1024 * 1024 + 1, 65), 'text/plain', 422],
    ['data.exe', Buffer.from('abc'), 'text/plain', 415],
  ]) {
    const denied = await upload(a.web, name, bytes, mime);
    assert.equal(denied.status, expected, denied.body.error);
    if (bytes === scan && expected === 422) assert.match(denied.body.error, /searchable copy/);
  }
  const body = new FormData();
  body.append('file', new Blob(['abc']), 'one.txt');
  body.append('file', new Blob(['def']), 'two.txt');
  const response = new Response(body);
  const multiple = await a.web.send('vault/local', {
    headers: { 'content-type': response.headers.get('content-type') },
    body: Buffer.from(await response.arrayBuffer()),
  });
  assert.equal(multiple.status, 422);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM medical_records').get().n, 0);
  assert.deepEqual(p.requests(), []);
});

test('interrupted versioned read resumes just the missing range after restart, including unexpected range and consent change', async (t) => {
  const { a, db, p, consent, sync, choose, document, list, load, apply } = await boxAccount(t);
  const cut = 4 * 1024 * 1024;
  const pdf = await renderPdf('Report', (d) =>
    d.text('Test date: 2026-03-04').text('TSH 1.2 mIU/L'),
  );
  const index = pdf.lastIndexOf('startxref');
  assert.ok(index > 0);
  const padded = Buffer.concat([
    pdf.subarray(0, index),
    Buffer.from(('%' + ' '.repeat(126) + '\n').repeat(cut / 128)),
    pdf.subarray(index),
  ]);
  const { file, content } = document({ name: 'full.pdf', text: padded });
  const range1 = 'bytes=0-' + (cut - 1),
    range2 = 'bytes=' + cut + '-' + (padded.length - 1);
  function section(start, end) {
    return {
      status: 206,
      headers: { 'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + padded.length },
      bytes: padded.subarray(start, end).toString('base64'),
    };
  }
  delete content.bytes;
  content.status = 502;
  content.ranges = { [range1]: section(0, cut), [range2]: { status: 503 } };
  list('22', [file]);
  apply();
  await choose();
  const { selection } = (await sync()).body.entries[0];
  const stored = () =>
    db.prepare('SELECT COALESCE(SUM(length(content)),0) n FROM box_sections').get().n;
  const docs = () => db.prepare('SELECT COUNT(*) n FROM report_documents').get().n;
  const result = await load(selection);
  assert.equal(result.status, 502);
  assert.match(result.body.error, /retry this version/);
  assert.equal(stored(), cut);
  assert.equal(docs(), 0);
  await a.service.stop();
  await a.service.start();
  const valid = section(cut, padded.length);
  content.ranges[range2] = { ...valid, headers: { 'content-range': 'bytes 0-1/' + padded.length } };
  apply();
  assert.equal((await load(selection)).status, 502);
  assert.equal(stored(), cut);
  assert.equal(docs(), 0);
  content.ranges[range2] = valid;
  apply();
  const done = await load(selection);
  assert.equal(done.status, 200, done.body.error);
  assert.equal(done.body.record.boxSource.sha256, digest(padded));
  assert.equal(digest((await inspect(a.web, done.body.record.id)).raw), digest(padded));
  assert.equal(docs(), 1);
  assert.equal(stored(), 0);
  const reads = p.requests().filter((r) => r.path.endsWith('/content'));
  assert.deepEqual(
    reads.map((r) => r.headers.range),
    [range1, range2, range2, range2],
  );
  assert.ok(reads.every((r) => r.query === '?version=1001'));
  t.diagnostic([padded.length, cut, padded.length - cut].join(' · '));
  const next = document({ name: 'full.pdf', text: padded, version: '2001' });
  list('22', [next.file]);
  next.content.ranges = { [range1]: section(0, cut), [range2]: { status: 503 } };
  apply();
  const current = (await sync()).body.entries[0];
  assert.equal((await load(current.selection)).status, 502);
  assert.equal(stored(), cut);
  assert.equal((await p.decide(consent, false)).status, 200);
  assert.equal(stored(), 0);
  assert.equal(docs(), 1);
});
test('a device upload verifies the selected Box destination and bytes, reconciling a lost response without another write', async (t) => {
  const { a, p, choose, route, document, list, raw, apply, db } = await boxAccount(t);
  const { selected } = await choose({ briefs: null });
  const file = document({ text: 'Report date: 2026-03-04\nClinical file', name: 'approved.md' });
  const post = '/v1/gateway/box/' + route.connection + '/upload/files/content';
  raw[post] = { status: 502 };
  apply();
  const send = (revision, bytes = file.bytes) =>
    upload(a.web, file.file.name, bytes, 'text/markdown', revision);
  const writes = () => p.requests().filter((r) => r.method === 'POST');
  assert.equal((await send(randomUUID())).status, 409);
  assert.equal(writes().length, 0);
  assert.equal((await send(selected.revision)).status, 502);
  assert.equal(writes().length, 1);
  const [sent] = writes();
  assert.equal(sent.path, post);
  assert.equal(sent.digest, digest(file.bytes));
  assert.deepEqual(sent.attributes, { name: file.file.name, parent: { id: selected.records } });
  assert.ok(sent.packageBytes > file.bytes.length);
  t.diagnostic([file.bytes.length, sent.packageBytes].join(' · '));
  assert.equal(db.prepare('SELECT count(*) n FROM report_documents').get().n, 0);
  list('22', [file.file]);
  apply();
  assert.equal((await send(selected.revision, Buffer.alloc(file.bytes.length, 65))).status, 409);
  const done = await send(selected.revision);
  assert.equal(done.status, 200, done.body.error);
  assert.equal(done.body.record.boxSource.file, file.file.id);
  assert.equal(done.body.record.boxSource.version, file.file.file_version.id);
  assert.deepEqual((await inspect(a.web, done.body.record.id)).raw, file.bytes);
  assert.equal((await send(selected.revision)).body.replayed, true);
  assert.equal(writes().length, 1);
});

test('an older extraction gains an original only after another explicit selection of the exact same verified version', async (t) => {
  const { a, p, choose, sync, document, list, apply, load, db } = await boxAccount(t);
  const { file, bytes } = document();
  list('22', [file]);
  apply();
  await choose();
  const { selection } = (await sync()).body.entries[0];
  const { id } = (await load(selection)).body.record;
  const review = await a.web.send('vault/records/' + id + '/review', {
    headers: { 'if-match': '"1"' },
    body: { sourceVersion: 1, decisions: [{ index: 0, action: 'confirm' }] },
  });
  assert.equal(review.status, 200);
  await a.service.stop();
  const old = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  try {
    old.exec(
      removeTrackingColumns +
        'DROP TABLE brief_previews;DROP TABLE brief_selections;DROP TABLE appointments;DROP TABLE box_brief_parts;DROP TABLE memory_copies;DROP TABLE conversation_evidence;DROP TRIGGER retract_choice;DROP TABLE conversation_choices;DROP TRIGGER retire_reply;DROP TABLE turn_reviews;DROP TABLE device_occurrences;DROP TABLE schedule_occurrences;DROP TABLE inbox_actions;DROP TABLE inbox_items;DROP TABLE inbox_preferences;DROP INDEX requests_by_permission;ALTER TABLE consent_events DROP COLUMN terms_json;DROP TRIGGER discard_box_sections; DROP TABLE box_sections; DROP TABLE report_documents; PRAGMA user_version=18;',
    );
  } finally {
    old.close();
  }
  await a.service.start();
  assert.equal((await inspect(a.web, id)).status, 404);
  const current = (await sync()).body.entries[0].selection;
  const transfers = () => p.requests().filter((r) => r.path.endsWith('/content')).length;
  assert.equal(transfers(), 1);
  const selected = await load(current);
  assert.equal(selected.status, 200);
  assert.equal(selected.body.record.id, id);
  assert.equal(selected.body.record.reviewStatus, 'reviewed');
  assert.equal(selected.body.record.sourceVersion, 1);
  assert.equal(selected.body.record.original.sha256, digest(bytes));
  assert.equal(transfers(), 2);
  assert.deepEqual((await inspect(a.web, id)).raw, bytes);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
