import { openDatabase } from '../src/storage/db.ts';
import { repositories } from '../src/storage/repositories.ts';
import { EventBus } from '../src/domain/events.ts';
import { dashboard } from '../src/agent/context.ts';
import { runSchedulerTick } from '../src/domain/scheduler.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { extractText, getDocumentProxy } from 'unpdf';
import { planner } from './appointments-harness.mjs';
import { reviewAccount } from './review-harness.mjs';
import { exportContents } from '../src/access/exports.ts';

function expect(result, status = 200) {
  assert.equal(result.status, status, result.body.error);
  return result.body;
}
const visitDue = (state) =>
  state.reminderSchedule.items.filter((entry) => entry.kind === 'appointment_prep');

test('a kept page with damaged bytes, text or approval cannot be returned as a verified copy', async (t) => {
  const { a, pick, post, range } = await planner(t);
  const choice = await pick(null, [], range, ['Which changes should I track?']);
  const preview = expect(await post(choice));
  const saved = expect(await post(choice, preview.previewId));
  const id = saved.record.id;
  const read = () => a.web.send('vault/records?id=' + id + '&includePdf=1');
  const readText = () => a.web.send('vault/records?id=' + id);
  assert.equal(expect(await read()).pdfBase64, preview.pdfBase64);
  assert.deepEqual(expect(await readText()), { text: preview.markdown });
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  t.after(() => db.close());
  const source = db.prepare('SELECT digest FROM brief_selections WHERE source_id=?').get(id);
  const bytes = Buffer.from(preview.pdfBase64, 'base64');
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 1] ^= 1;
  for (const [statement, changed, original] of [
    ['UPDATE brief_files SET pdf=? WHERE source_id=?', damaged, bytes],
    [
      'UPDATE medical_records SET extracted_text=? WHERE id=?',
      preview.markdown + ' ',
      preview.markdown,
    ],
    ['UPDATE brief_selections SET digest=? WHERE source_id=?', '', source.digest],
  ]) {
    const update = db.prepare(statement);
    assert.equal(update.run(changed, id).changes, 1);
    const refused = expect(await read(), 409);
    assert.ok(!('pdfBase64' in refused) && !('text' in refused));
    assert.ok(!('text' in expect(await readText(), 409)));
    update.run(original, id);
    assert.equal(expect(await read()).pdfBase64, preview.pdfBase64);
    assert.deepEqual(expect(await readText()), { text: preview.markdown });
  }
});
async function text(preview) {
  const result = await extractText(Uint8Array.from(Buffer.from(preview.pdfBase64, 'base64')), {
    mergePages: true,
  });
  assert.equal(result.totalPages, 1);
  return result.text;
}
test('plan privately with no reports, keep only reviewed bytes, reconcile changes on a second device and erase linked copies', async (t) => {
  const { s, a, db, day, plan, state, edit, pick, post, version } = await planner(t);
  const phone = a.client('ios');
  assert.ok((await state()).consents.every((c) => !c.enabled));
  const event = randomUUID(),
    body = { ...plan, occurredAt: new Date().toISOString() };
  const initial = expect(await a.web.captured('appointments', body, event));
  const visit = initial.appointment;
  assert.equal(initial.receipt.entryId, visit.id);
  assert.equal(expect(await a.web.captured('appointments', body, event)).receipt.replayed, true);
  assert.equal(visit.startsAt, day(3) + 'T15:30:00.000Z');
  assert.deepEqual(expect(await phone.send('appointments')).upcoming, [visit]);
  const [due] = visitDue(await state());
  assert.equal(due.dueAt, day(2) + 'T10:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(due), /Consultation|Bring notes/);
  const done = expect(
    await edit(visit, { checklist: [{ text: 'Bring notes', done: true }] }, phone),
  ).appointment;
  assert.equal(done.revision, 2);
  assert.equal(visitDue(await state())[0].id, due.id);
  assert.equal(
    expect(await phone.send('history/appointment/' + visit.id + '?version=1')).value.checklist[0]
      .done,
    false,
  );
  const choice = await pick(done);
  const preview = expect(await post(choice));
  assert.equal(preview.preview, true);
  assert.equal(db.prepare('SELECT count(*) n FROM brief_files').get().n, 0);
  assert.match(await text(preview), /How should I record changes/);
  assert.match(preview.markdown, /Consultation/);
  assert.doesNotMatch(preview.markdown, /Bring notes/);
  expect(await post({ ...choice, questions: ['Another question?'] }, preview.previewId), 409);
  const saved = expect(await post(choice, preview.previewId));
  assert.equal(saved.destination, 'local');
  assert.equal(saved.record.id, preview.previewId);
  assert.equal(saved.pdfBase64, preview.pdfBase64);
  assert.equal(saved.markdown, preview.markdown);
  assert.equal(expect(await post(choice, preview.previewId)).record.id, saved.record.id);
  assert.equal(db.prepare('SELECT count(*) n FROM brief_files').get().n, 1);
  const draft = expect(await post(choice));
  const moved = expect(
    await edit(
      done,
      { date: day(4), time: null, reminder: { date: day(3), time: '10:00' } },
      phone,
    ),
  ).appointment;
  expect(await edit(done, { cancel: true }), 412);
  const second = await state();
  assert.equal(visitDue(second).length, 1);
  const next = visitDue(second)[0];
  assert.notEqual(next.id, due.id);
  assert.equal(next.dueAt, day(3) + 'T09:00:00.000Z');
  assert.ok(second.reminderSchedule.cancelledIds.includes(due.id));
  assert.equal(second.records[0].outdated, true);
  assert.match(expect(await post(choice, draft.previewId), 409).error, /appointment changed/);
  assert.equal(
    expect(await a.web.send('vault/records?id=' + saved.record.id + '&includePdf=1')).pdfBase64,
    preview.pdfBase64,
  );
  const revised = await pick(moved);
  const another = expect(await post(revised));
  const cancelled = expect(await edit(moved, { cancel: true })).appointment;
  const after = await state();
  assert.equal(visitDue(after).length, 0);
  assert.ok(after.reminderSchedule.cancelledIds.includes(next.id));
  assert.ok(cancelled.cancelledAt);
  assert.equal(cancelled.reminder, null);
  assert.deepEqual(expect(await phone.send('appointments')), {
    upcoming: [],
    history: [cancelled],
  });
  expect(await post(revised, another.previewId), 409);
  expect(await edit(cancelled, { title: 'Resume' }), 409);
  const exported = JSON.parse(exportContents(db, 'json', new Date()).toString());
  assert.equal(exported.appointments[0].plan.checklist[0].done, true);
  assert.equal(exported.brief_selections[0].selection.appointmentId, visit.id);
  const proof = await s.elevated(a, a.web, 'remove', randomUUID(), {
    type: 'entry',
    id: visit.id,
    revision: cancelled.revision,
    cleanup: false,
  });
  expect(
    await a.web.send('history/appointment/' + visit.id, {
      method: 'DELETE',
      headers: { ...proof.headers, ...version(cancelled.revision) },
      body: { confirm: true, cleanup: false },
    }),
  );
  assert.equal(db.prepare('SELECT count(*) n FROM appointments').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM brief_selections').get().n, 0);
  assert.equal(db.prepare('SELECT pdf FROM brief_files').get().pdf, null);
  assert.doesNotMatch(
    exportContents(db, 'json', new Date()).toString(),
    /Bring notes|Consultation/,
  );
});
test('only confirmed fields of the chosen report version are printable, including owner amendments', async (t) => {
  const v = await reviewAccount(t);
  const { a, post, pick, sources } = await planner(t, v);
  const range = { from: '2026-12-01', to: '2026-12-04' };
  assert.equal((await sources(range)).total, 0);
  expect(await v.save(1));
  const available = await sources(range);
  assert.deepEqual(
    available.items.map((r) => r.ref.field),
    [0, 2],
  );
  const choice = await pick(null, [available.items[0].ref], range, ['When should I follow up?']);
  const preview = expect(await post(choice));
  for (const version of [preview.markdown, await text(preview)]) {
    assert.match(version, /Ferritin 21.6 ng\/mL/);
    assert.match(version, /owner amended/);
    assert.doesNotMatch(version, /19.20|TSH|Hemoglobin|Confidential/);
  }
  const kept = expect(await post(choice, preview.previewId));
  assert.equal(kept.pdfBase64, preview.pdfBase64);
  const draft = expect(await post(choice));
  expect(await v.save(2, { decisions: [0, 1, 2].map((index) => ({ index, action: 'exclude' })) }));
  assert.match(expect(await post(choice, draft.previewId), 409).error, /Reviewed result/);
  assert.equal((await sources(range)).total, 0);
  assert.equal(
    expect(await a.web.send('vault/records?id=' + kept.record.id + '&includePdf=1')).outdated,
    true,
  );
});

test('the owner can choose from a long timeline, see exact omissions, and must reduce overflow without losing facts', async (t) => {
  const { a, db, day, range, plan, sources, pick, post, version } = await planner(t);
  for (let i = 0; i < 64; i++) {
    const row = expect(
      await a.web.captured('logs', {
        log_date: day(-i),
        pain_level: i % 5,
        free_text:
          'Entry ' +
          i +
          ' — café · 25 µg/mL ' +
          'A full sentence in this note. '.repeat(3) +
          'End of note ' +
          i,
      }),
    );
    assert.ok(row.log.id);
  }
  const first = await sources(),
    more = await sources(range, { offset: first.next, stamp: first.stamp });
  assert.equal(first.total, 64);
  assert.equal(more.items.length, 4);
  assert.equal(more.next, null);
  const overflow = await pick(
    null,
    first.items.map((row) => row.ref),
  );
  assert.match(expect(await post(overflow), 422).error, /Check-ins · item .*one page/);
  assert.equal(db.prepare('SELECT count(*) n FROM brief_previews').get().n, 0);
  const refs = [first.items[0].ref, more.items[3].ref];
  const visit = expect(
    await a.web.captured('appointments', { ...plan, selected: refs }),
  ).appointment;
  const chosen = await pick(visit);
  assert.equal(chosen.omissions.count, 62);
  expect(await post({ ...chosen, omissions: { stamp: chosen.omissions.stamp, count: 60 } }), 409);
  const preview = expect(await post(chosen));
  const rendered = await text(preview);
  assert.match(rendered, /café · 25 μg\/mL/);
  const doc = await getDocumentProxy(Uint8Array.from(Buffer.from(preview.pdfBase64, 'base64')));
  const page = await doc.getPage(1);
  const content = await page.getTextContent({ disableNormalization: true });
  const equivalent = content.items
    .filter((i) => 'str' in i)
    .map((i) => i.str)
    .join('');
  await doc.loadingTask.destroy();
  for (const out of [preview.markdown, equivalent]) {
    assert.match(out, /café · 25 µg\/mL/);
    assert.match(out, /End of note 0/);
    assert.match(out, /End of note 63/);
    assert.doesNotMatch(out, /End of note 3/);
  }
  const saved = expect(await post(chosen, preview.previewId));
  assert.equal(saved.pdfBase64, preview.pdfBase64);
  const linkIds = db
    .prepare('SELECT source_id FROM brief_sources WHERE brief_id=?')
    .all(saved.record.id)
    .map((r) => r.source_id);
  assert.deepEqual(linkIds.sort(), [visit.id, ...refs.map((r) => r.id)].sort());
  const draft = expect(await post(chosen));
  expect(
    await a.client('android').send('history/log/' + refs[0].id, {
      method: 'PATCH',
      headers: version(1),
      body: { free_text: 'Replacement note' },
    }),
  );
  assert.match(
    expect(await post(chosen, draft.previewId), 409).error,
    /Check-in \(selection 1, revision 1\)/,
  );
  assert.equal(
    expect(
      await a.web.send(
        'vault/brief-sources?' +
          new URLSearchParams({ ...range, offset: first.next, stamp: first.stamp }),
      ),
      409,
    ).error.includes('changed'),
    true,
  );
});
test('a visit validates clocks and owners, rejects unprintable text, expires old previews and keeps private urgency active', async (t) => {
  const { a, s, db, day, plan, pick, post, edit, state } = await planner(t);
  expect(
    await a.web.captured('appointments', {
      ...plan,
      date: '2026-03-08',
      time: '02:30',
      zone: 'America/New_York',
      reminder: null,
    }),
    422,
  );
  expect(
    await a.web.captured('appointments', { ...plan, reminder: { date: day(3), time: '17:00' } }),
    422,
  );
  expect(await a.web.captured('appointments', { ...plan, zone: 'Local/Unknown' }), 422);
  const visit = expect(
    await a.web.captured('appointments', { ...plan, reminder: null }),
  ).appointment;
  const other = await s.account();
  expect(await edit(visit, { cancel: true }, other.web), 404);
  const choice = await pick(visit);
  assert.match(
    expect(await post({ ...choice, questions: ['Question 🦄'] }), 422).error,
    /character/,
  );
  const preview = expect(await post(choice));
  expect(await post(choice, preview.previewId, other.web), 409);
  const writable = new (await import('node:sqlite')).DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  try {
    writable.prepare("UPDATE brief_previews SET expires_at='2000-01-01T00:00:00.000Z'").run();
  } finally {
    writable.close();
  }
  assert.match(expect(await post(choice, preview.previewId), 409).error, /expired/);
  assert.equal(db.prepare('SELECT count(*) n FROM medical_records').get().n, 0);
  expect(await edit(visit, { questions: ['I have chest pain now. What should I do?'] }));
  assert.ok((await state()).safetyNotice);
});

test('period, reported negative care outcome, pregnancy and movement remain distinct, with a selected episode revision', async (t) => {
  const { a, day, sources, pick, post, version } = await planner(t);
  const web = a.web;
  expect(await web.captured('periods', { start_date: day(-54), flow_intensity: 'light' }));
  const step = async (data) => expect(await web.captured('relief/sessions', data)).timer;
  const timer = await step({ action: 'start', activity_id: 'slow-breath', pain_before: 4 });
  const stop = await step({ action: 'stop', id: timer.id, revision: timer.revision });
  await step({
    action: 'complete',
    id: stop.id,
    revision: stop.revision,
    pain_after: 4,
    helped: -1,
    notes: 'No change',
  });
  const birth = expect(await web.captured('pregnancies', { dueDate: day(130) }));
  expect(await web.captured('logs', { episodeId: birth.episodeId, fetal_kicks: 3 }));
  const all = await sources();
  assert.deepEqual(all.items.map((item) => item.ref.kind).sort(), [
    'care',
    'episode',
    'movement',
    'period',
  ]);
  const chosen = await pick(
    null,
    all.items.map((item) => item.ref),
  );
  const response = expect(await post(chosen));
  for (const output of [response.markdown, await text(response)]) {
    assert.match(output, /Period started/);
    assert.match(output, /did not help/);
    assert.match(output, /No change/);
    assert.match(output, /Estimated due date/);
    assert.match(output, /3 reported movements/);
  }
  expect(
    await web.send('pregnancies/' + birth.episodeId, {
      method: 'PATCH',
      headers: version(birth.episode.revision),
      body: { action: 'dates', dueDate: day(140) },
    }),
  );
  assert.match(expect(await post(chosen, response.previewId), 409).error, /Pregnancy history/);
});

test('closed-client appointment preparation is private, idempotent and retires a snoozed reminder after a move', async (t) => {
  const { a, day, plan, edit, state } = await planner(t);
  const visit = expect(
    await a.web.captured('appointments', {
      ...plan,
      zone: 'UTC',
      reminder: { date: day(1), time: '02:30' },
    }),
  ).appointment;
  const [due] = visitDue(await state());
  assert.equal(due.dueAt, day(1) + 'T07:00:00.000Z');
  await a.service.stop();
  const db = openDatabase(a.service.env.HERSPACE_DB_PATH);
  const store = repositories(db),
    bus = new EventBus(),
    owner = store.profiles.get('owner');
  const run = (now) =>
    runSchedulerTick(new Date(now), db, bus, owner.id).filter(
      (item) => item.kind === 'appointment_prep',
    );
  try {
    assert.deepEqual(run(day(1) + 'T06:45:00Z'), []);
    const [ready] = run(due.dueAt);
    assert.equal(ready.id, due.id);
    assert.doesNotMatch(JSON.stringify(ready), /Consultation|Bring notes/);
    assert.deepEqual(run(due.dueAt), []);
    const first = dashboard(store, owner, new Date(due.dueAt));
    assert.equal(first.reminderVisits[due.id], visit.id);
    assert.equal(
      dashboard(store, owner, new Date(visit.startsAt)).reminderVisits[due.id],
      undefined,
    );
  } finally {
    db.close();
  }
  await a.service.start();
  const path = 'reminders/' + encodeURIComponent(due.id) + '/ack';
  const response = expect(await a.web.captured(path, { snoozeMinutes: 30 }));
  assert.equal(response.status, 'snoozed');
  const changed = expect(
    await edit(visit, { date: day(5), reminder: { date: day(4), time: '11:00' } }),
  ).appointment;
  const after = await state();
  assert.equal(after.reminderVisits[due.id], undefined);
  assert.deepEqual(
    visitDue(after).map((i) => i.dueAt),
    [changed.remindAt],
  );
  expect(await a.web.captured(path, { snoozeMinutes: 30 }), 409);
});
