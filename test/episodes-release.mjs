import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateServices } from './route-harness.mjs';
import { DraftFile } from '../www/src/native/queue.ts';
import { addDays } from '../src/domain/dates.ts';
async function launch(t) {
  const s = await privateServices(t),
    a = await s.account(),
    phone = a.client('android');
  const init = await a.web.captured(
    'profile/setup',
    { goal: 'pregnancy', declineSharing: true },
    randomUUID(),
    'PUT',
  );
  assert.equal(init.status, 200);
  const update = async (state, action, more = {}, expected = 200) => {
    const res = await a.web.send('pregnancies/' + state.episode.id, {
      method: 'PATCH',
      headers: { 'if-match': '"' + state.episode.revision + '"' },
      body: { action, ...more },
    });
    assert.equal(res.status, expected);
    if (expected === 200) {
      assert.equal(res.body.episode.id, state.episode.id);
      assert.equal(res.body.episode.revision, state.episode.revision + 1);
      assert.ok(res.body.scheduleRevision > state.scheduleRevision);
    }
    return res.body;
  };
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => db.close());
  const day = (n) => addDays(init.body.date, n);
  const observe = async () => {
    const res = await phone.send('state');
    assert.equal(res.status, 200);
    return res.body;
  };
  return { s, a, phone, initial: init.body, day, db, observe, update };
}
test('personal pregnancy transitions use only selected dates, keep unapproved guidance private and cancel the previous timeline', async (t) => {
  const { a, phone, initial, day, update, observe } = await launch(t);
  assert.equal(initial.trackingStatus, 'undated');
  assert.equal(initial.pregnancy, null);
  assert.deepEqual(initial.weeklyLocales, []);
  assert.deepEqual(initial.reminderSchedule.items, []);
  assert.ok(initial.care.every((row) => row.pregnancySafe));
  await update(initial, 'preferences', { contentLocale: 'en-US' }, 422);
  const first = await update(initial, 'dates', { lmpDate: day(-90), dueDate: day(120) });
  assert.equal(first.pregnancy.estimatedDueDate, day(120));
  assert.equal(first.pregnancy.gestationalDays, 160);
  assert.equal(first.pregnancy.milestone, null);
  assert.equal(first.pregnancy.trimester, 2);
  const enabled = await update(first, 'preferences', { reminders: true, prenatal: true });
  assert.ok(enabled.reminderSchedule.items.some((i) => i.kind === 'prenatal_vitamin'));
  assert.ok(!enabled.reminderSchedule.items.some((i) => i.kind === 'appointment_prep'));
  const changed = await update(enabled, 'dates', { dueDate: day(-20) });
  assert.equal(changed.pregnancy.gestationalDays, 300);
  assert.equal(changed.pregnancy.gestationalWeeks, 42);
  assert.equal(changed.pregnancy.remainderDays, 6);
  assert.equal(changed.episode.lmp_date, null);
  assert.ok(
    enabled.reminderSchedule.items.every((i) =>
      changed.reminderSchedule.cancelledIds.includes(i.id),
    ),
  );
  const late = await update(changed, 'dates', { dueDate: day(-21) });
  assert.equal(late.trackingStatus, 'beyond-range');
  assert.equal(late.trackingPrompt, 'Review your dates or choose how you’d like to track.');
  assert.equal(late.episode.status, 'active');
  assert.equal(late.episode.outcome, null);
  assert.equal(late.pregnancy, null);
  assert.deepEqual(late.suggestions, []);
  assert.deepEqual(late.reminderSchedule.items, []);
  assert.equal(
    (await phone.captured('logs', { episodeId: late.episodeId, fetal_kicks: 1 })).status,
    409,
  );
  const past = await update(late, 'dates', { dueDate: day(-59) });
  assert.equal(past.pregnancy, null);
  assert.equal(past.episode.outcome, null);
  const back = await update(past, 'dates', { lmpDate: day(-60) });
  assert.equal(back.pregnancy.estimatedDueDate, day(220));
  assert.equal(back.pregnancy.trimester, 1);
  assert.ok(back.care.every((a) => a.pregnancySafe && a.trimestersAllowed.includes(1)));
  const paused = await update(back, 'pause');
  await update(back, 'end', {}, 412);
  const seen = await observe();
  assert.equal(seen.trackingStatus, 'paused');
  assert.equal(seen.episodeId, initial.episodeId);
  for (const k of ['reminders', 'suggestions']) assert.deepEqual(seen[k], []);
  assert.equal(seen.pregnancy, null);
  assert.deepEqual(seen.reminderSchedule.items, []);
  assert.ok(
    back.reminderSchedule.items.every((i) => seen.reminderSchedule.cancelledIds.includes(i.id)),
  );
  const resumed = await update(paused, 'resume');
  assert.equal(resumed.remindersEnabled, false);
  assert.equal(resumed.prenatalEnabled, false);
  const ended = await update(resumed, 'end');
  assert.equal(ended.episode.outcome, null);
  assert.equal(ended.episode.end_date, null);
  assert.equal(ended.trackingStatus, 'quiet');
  assert.equal(ended.episodeId, null);
  assert.equal(ended.cycle, null);
  assert.deepEqual((await observe()).suggestions, []);
  const recovery = await update(ended, 'support', { support: 'recovery' });
  assert.equal(recovery.trackingStatus, 'recovery');
  assert.equal(recovery.currentOrRecentPregnancy, true);
  assert.equal(recovery.remindersEnabled, false);
  assert.ok(recovery.care.every((a) => a.pregnancySafe));
  const cycle = await update(recovery, 'cycle');
  assert.equal(cycle.trackingStatus, 'cycle');
  assert.equal(cycle.cycle, null);
  assert.deepEqual(cycle.reminderSchedule.items, []);
});
test('an unaccepted offline movement cannot follow a new pregnancy, survives restart and is added once in original history only after review', async (t) => {
  const { s, a, phone, initial, day, update, observe, db } = await launch(t);
  const endpoint = s.config.HERSPACE_ACCESS_ORIGIN;
  const owner = { endpoint, scope: a.row.environment };
  let bytes;
  const file = {
    drafts: async () => ({ value: bytes }),
    saveDrafts: async (input) => {
      bytes = input.value;
    },
  };
  const queue = await new DraftFile(file).open(owner);
  const capture = {
    episodeId: initial.episodeId,
    clientEventId: randomUUID(),
    timeZone: 'UTC',
    origin: 'android',
    occurredAt: new Date().toISOString(),
  };
  const payload = { fetal_kicks: 1 };
  await queue.append({ ...capture, payload });
  await assert.rejects(queue.keepOriginalMovement(capture.clientEventId), /Compare/);
  await update(initial, 'end');
  const next = await a.web.captured('pregnancies', { dueDate: day(150) });
  assert.equal(next.status, 200);
  assert.notEqual(next.body.episodeId, initial.episodeId);
  const verify = async () => {
    const session = await phone.send('session');
    assert.equal(session.status, 200);
    assert.equal(session.body.scope, owner.scope);
    return owner;
  };
  const replies = [];
  const accepted = [];
  let lose = true;
  const sink = {
    verify,
    send: async (body) => {
      const res = await phone.captured('logs', body, body.clientEventId);
      replies.push([res.status, res.body.receipt?.replayed]);
      if (res.status !== 200)
        throw Object.assign(new Error('Needs review'), { status: res.status });
      if (lose) {
        lose = false;
        throw new Error('Lost after original timeline commit');
      }
      return res.body;
    },
    accepted: (r) => accepted.push(r.level),
  };
  await queue.sync(sink);
  assert.equal(queue.read().status, 'review');
  assert.equal(queue.read().book.items[0].episodeId, initial.episodeId);
  queue.close();
  const reopened = await new DraftFile(file).open(owner);
  await reopened.sync(sink);
  assert.equal(replies.length, 1);
  assert.equal((await observe()).kicksToday, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM daily_logs').get().n, 0);
  const original = { ...capture, ...payload, resolution: 'original' };
  for (const change of [
    { episodeId: next.body.episodeId },
    { episodeId: randomUUID() },
    { occurredAt: day(-1) + 'T00:00:00.000Z' },
    { fetal_kicks: 2 },
    { free_text: randomUUID() },
    { log_date: day(-2) },
  ]) {
    const response = await phone.captured('logs', { ...original, ...change });
    assert.ok([400, 409, 422].includes(response.status));
  }
  assert.equal(db.prepare('SELECT count(*) n FROM daily_logs').get().n, 0);
  await reopened.keepOriginalMovement(capture.clientEventId);
  await reopened.sync(sink);
  assert.equal(reopened.read().status, 'offline');
  assert.equal(reopened.read().book.items[0].resolution, 'original');
  reopened.close();
  const restored = await new DraftFile(file).open(owner);
  await restored.sync(sink);
  assert.deepEqual(replies, [
    [409, undefined],
    [200, false],
    [200, true],
  ]);
  assert.deepEqual(accepted, ['normal']);
  assert.equal(restored.read().book.items.length, 0);
  const history = async (id) =>
    (await a.web.send('history?kind=movement&episodeId=' + id)).body.items;
  const entries = await history(initial.episodeId);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].occurredAt, capture.occurredAt);
  assert.equal(entries[0].episodeId, initial.episodeId);
  assert.equal(entries[0].value.fetal_kicks, 1);
  assert.deepEqual(await history(next.body.episodeId), []);
  assert.equal((await observe()).kicksToday, 0);
  assert.equal(
    db.prepare("SELECT count(*) n FROM write_receipts WHERE operation='log'").get().n,
    1,
  );
  assert.equal(db.prepare('SELECT count(*) n FROM provider_jobs').get().n, 0);
  const real = await phone.captured('logs', { episodeId: next.body.episodeId, fetal_kicks: 1 });
  assert.equal(real.status, 200);
  assert.equal((await observe()).kicksToday, 1);
  assert.equal((await history(initial.episodeId)).length, 1);
});
