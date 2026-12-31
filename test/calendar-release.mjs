import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { addDays, localTime } from '../src/domain/dates.ts';
import { privateServices } from './route-harness.mjs';

const start = async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const result = await a.web.captured(
    'profile/setup',
    { goal: 'cycle', declineSharing: true },
    randomUUID(),
    'PUT',
  );
  assert.equal(result.status, 200);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => db.close());
  const day = (n) => addDays(result.body.date, n);
  const state = async () => {
    const r = await a.web.send('state');
    assert.equal(r.status, 200);
    return r.body;
  };
  const patch = (client, path, revision, body) =>
    client.send(path, { method: 'PATCH', body, headers: { 'If-Match': '"' + revision + '"' } });
  const remove = async (path, id, revision) => {
    const proof = await s.elevated(a, a.web, 'remove', randomUUID(), {
      type: 'entry',
      id,
      revision,
      cleanup: false,
    });
    return a.web.send(path, {
      method: 'DELETE',
      headers: { ...proof.headers, 'if-match': '"' + revision + '"' },
      body: { confirm: true, cleanup: false },
    });
  };
  return { s, a, db, day, state, patch, remove };
};
test('calendar corrections withdraw earlier estimates, keep safety advice and leave the original in History', async (t) => {
  const { a, state, day, patch } = await start(t);
  const phone = a.client('android');
  const add = await phone.captured('periods', { start_date: day(-5), flow_intensity: 'light' });
  assert.equal(add.status, 200);
  const ask = async (text) => {
    const result = await a.web.send('companion/chat', { body: { text } });
    assert.equal(result.status, 200);
    return result.body;
  };
  const first = (await state()).cycle;
  const date = await ask('When is my next period?');
  const fertile = await ask('What is my estimated fertile window?');
  const caution = await ask('I feel dizzy. When is my next period?');
  const ordinary = await ask('Please just listen.');
  assert.ok(date.replyText.includes(first.nextPeriodDate));
  assert.ok(fertile.replyText.includes(first.fertileWindow.start));
  assert.equal(caution.safety.level, 'caution');
  assert.ok(caution.replyText.includes(first.nextPeriodDate));
  const prior = await state();
  const saved = (data, turn) => data.conversations.find((row) => row.id === turn.id);
  for (const turn of [date, fertile, caution, ordinary])
    assert.equal(saved(prior, turn).reply_text, turn.replyText);
  const changed = await patch(phone, 'history/period/' + add.body.period.id, 1, {
    start_date: day(-8),
  });
  assert.equal(changed.status, 200);
  const now = await state();
  assert.notEqual(now.cycle.nextPeriodDate, first.nextPeriodDate);
  for (const turn of [date, fertile, caution]) {
    const current = saved(now, turn);
    assert.equal(current.earlierRevision, 1);
    assert.equal(current.audio_available, 0);
    assert.ok(!current.reply_text.includes(first.nextPeriodDate));
    assert.ok(!current.reply_text.includes(first.fertileWindow.start));
    assert.deepEqual(current.suggested_activities_json, []);
    assert.equal(
      (await phone.send('history/conversation/' + turn.id)).body.value.reply_text,
      turn.replyText,
    );
  }
  assert.ok(saved(now, caution).reply_text.includes(caution.safety.actionAdvice[0]));
  assert.equal(saved(now, ordinary).reply_text, ordinary.replyText);
  const next = await ask('When is my next period?');
  assert.ok(next.replyText.includes(now.cycle.nextPeriodDate));
  assert.equal(saved(await state(), next).reply_text, next.replyText);
});

test('a variable cycle correction replaces only the affected preparation, keeps old copies and supports a version review', async (t) => {
  const { a, db, day, state, patch, remove } = await start(t);
  const periods = [];
  for (const d of [-82, -57, -23]) {
    const r = await a.web.captured('periods', { start_date: day(d), flow_intensity: 'light' });
    assert.equal(r.status, 200);
    periods.push(r.body.period);
  }
  const id = periods.at(-1).id,
    path = 'history/period/' + id;
  const before = await state();
  assert.deepEqual(before.cycle.evidence, {
    starts: periods.map((p) => p.start_date),
    intervals: [25, 34],
    varies: true,
    length: 30,
    limited: false,
  });
  assert.equal(before.cycle.nextPeriodDate, day(7));
  const due = (x) => x.reminderSchedule.items.find((r) => r.kind === 'period_upcoming');
  const rest = (x) => x.reminderSchedule.items.filter((r) => r.kind !== 'period_upcoming');
  assert.equal(due(before).dueAt.slice(0, 10), day(5));
  const brief = await a.web.send('vault/visit-brief', { body: { saveToBox: false } });
  assert.equal(brief.status, 200);
  const record = brief.body.record;
  const current = async () => (await a.web.send('vault/records?id=' + record.id)).body.text;
  const previous = await current();
  assert.ok(previous.includes(day(7)));
  const edit = await patch(a.web, path, 1, { start_date: day(-25), notes: randomUUID() });
  assert.equal(edit.status, 200);
  const { state: after, item } = edit.body;
  assert.equal(item.revision, 2);
  assert.equal(after.cycle.cycleDay, 26);
  assert.deepEqual(after.cycle.evidence.intervals, [25, 32]);
  assert.equal(after.cycle.nextPeriodDate, day(4));
  assert.equal(due(after).dueAt.slice(0, 10), day(2));
  assert.ok(after.reminderSchedule.cancelledIds.includes(due(before).id));
  assert.ok(after.scheduleRevision > before.scheduleRevision);
  assert.deepEqual(rest(after), rest(before));
  assert.equal(after.records.find((r) => r.id === record.id).outdated, true);
  assert.equal(await current(), previous);
  const another = a.client('ios');
  assert.equal((await patch(another, path, 1, { start_date: day(-24) })).status, 412);
  const v1 = await another.send(path + '?version=1');
  assert.equal(v1.status, 200);
  assert.deepEqual(v1.body.value, periods.at(-1));
  assert.equal((await another.send(path + '?version=3')).status, 404);
  assert.equal((await another.send(path + '?version=1a')).status, 422);
  const notes = await patch(another, path, 2, { notes: randomUUID() });
  assert.equal(notes.status, 200);
  assert.deepEqual(due(notes.body.state), due(after));
  assert.deepEqual((await another.send(path + '?version=2')).body.value, item.value);
  assert.equal((await patch(a.web, path, 3, { start_date: day(-57) })).status, 409);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM entry_versions WHERE source_id=?').get(id).n, 2);
  const removed = await remove(path, id, 3);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.state.cycle.lastPeriodStart, day(-57));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM entry_versions WHERE source_id=?').get(id).n, 0);
  assert.equal((await another.send(path + '?version=1')).status, 404);
  assert.equal((await another.send(path)).status, 404);
});
test('backdating through a timezone switch preserves the reported day, zone, receipt and all adjacent observations', async (t) => {
  const { a, day, state, patch, remove } = await start(t);
  const phone = a.client('android');
  const occurredAt = day(-2) + 'T10:30:00.000Z';
  const create = async (timeZone, log_date) => {
    const result = await phone.captured('logs', {
      timeZone,
      occurredAt,
      log_date,
      free_text: randomUUID(),
    });
    assert.equal(result.status, 200);
    return result.body.log.id;
  };
  const west = await create('Pacific/Honolulu');
  const east = await create('Pacific/Kiritimati');
  const duplicate = await create('Pacific/Kiritimati', day(-2));
  const history = async (filters) =>
    (await a.web.send('history?kind=log&episodeId=cycle&' + filters)).body;
  const before = await history('');
  assert.deepEqual(before.days, [
    { date: day(-1), count: 1 },
    { date: day(-2), count: 2 },
  ]);
  const first = before.items.find((i) => i.id === duplicate);
  assert.equal(first.origin, 'android');
  assert.equal(first.timeZone, 'Pacific/Kiritimati');
  const travel = await a.web.send('profile', {
    method: 'PATCH',
    body: { timezone: 'America/Los_Angeles' },
  });
  assert.equal(travel.status, 200);
  assert.equal((await state()).profile.timezone, 'America/Los_Angeles');
  const path = 'history/log/' + duplicate;
  const update = await patch(a.web, path, 1, { log_date: day(-5) });
  assert.equal(update.status, 200);
  assert.deepEqual(update.body.item, {
    ...first,
    revision: 2,
    localDate: day(-5),
    value: { ...first.value, log_date: day(-5) },
  });
  const after = await history('on=' + day(-2));
  assert.deepEqual(after.days, [
    { date: day(-1), count: 1 },
    { date: day(-2), count: 1 },
    { date: day(-5), count: 1 },
  ]);
  assert.deepEqual(
    after.items,
    before.items.filter((i) => i.id === west),
  );
  assert.deepEqual(
    (await history('on=' + day(-1))).items,
    before.items.filter((i) => i.id === east),
  );
  assert.deepEqual((await a.web.send(path + '?version=1')).body, first);
  assert.equal((await remove(path, duplicate, 2)).status, 200);
  assert.deepEqual(
    (await history('')).items,
    before.items.filter((i) => i.id !== duplicate),
  );
  const now = new Date(),
    zone = 'Pacific/Kiritimati';
  const start_date = localTime(now, zone).date;
  const capture = {
    start_date,
    flow_intensity: 'heavy',
    occurredAt: now.toISOString(),
    timeZone: zone,
  };
  const result = await phone.captured('periods', capture);
  assert.equal(result.status, 200);
  const own = (await phone.send('history/period/' + result.body.period.id)).body;
  assert.equal(own.localDate, start_date);
  assert.equal(own.timeZone, zone);
  assert.equal(own.occurredAt, capture.occurredAt);
  const moved = await a.web.send('profile', { method: 'PATCH', body: { timezone: 'Etc/GMT+12' } });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.profile.last_period_start, start_date);
  assert.equal(moved.body.cycle, null);
  assert.equal(
    (await phone.send('history/period/' + result.body.period.id)).body.localDate,
    start_date,
  );
  const restored = await a.web.send('profile', { method: 'PATCH', body: { timezone: zone } });
  assert.equal(restored.body.cycle.cycleDay, 1);
  assert.equal(
    (await phone.captured('periods', { ...capture, start_date: addDays(start_date, 1) })).status,
    400,
  );
});

test('period notes, corrections and a first reported heavy flow use the same urgent guard', async (t) => {
  const { s, a, day, state, patch } = await start(t);
  const response = await a.web.captured('periods', {
    start_date: day(0),
    flow_intensity: 'light',
    notes: 'I have chest pain',
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.safety.level, 'urgent');
  const current = await state();
  assert.ok(current.safetyNotice);
  assert.deepEqual(current.reminderSchedule.items, []);
  assert.equal(
    (await a.web.send('safety/read', { body: { id: current.safetyNotice.id } })).status,
    200,
  );
  const updated = await patch(a.web, 'history/period/' + response.body.period.id, 1, {
    flow_intensity: 'heavy',
    notes: '',
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.safety.level, 'urgent');
  assert.ok(updated.body.state.safetyNotice);
  assert.notEqual(updated.body.state.safetyNotice.id, current.safetyNotice.id);
  const second = await s.account();
  const setup = await second.web.captured(
    'profile/setup',
    { goal: 'cycle', period: { date: day(0), flow: 'heavy' }, declineSharing: true },
    randomUUID(),
    'PUT',
  );
  assert.equal(setup.status, 200);
  assert.ok(setup.body.safetyNotice);
  assert.deepEqual(setup.body.suggestions, []);
  assert.deepEqual(setup.body.reminderSchedule.items, []);
});

const nextPeriod = (state) =>
  state.reminderSchedule.items.find((item) => item.kind === 'period_upcoming');

test('a stale cycle form cannot start a period in a new episode and a return uses only resumed periods', async (t) => {
  const { a, day, state, db, patch } = await start(t);
  const phone = a.client('ios');
  const earlier = await phone.captured('periods', {
    start_date: day(-25),
    flow_intensity: 'medium',
  });
  assert.equal(earlier.status, 200);
  const initial = await state();
  assert.ok(nextPeriod(initial));
  const startEpisode = await a.web.captured('pregnancies', { reminders: true });
  assert.equal(startEpisode.status, 200);
  const episodeId = startEpisode.body.episodeId;
  const current = await state();
  assert.equal(current.trackingStatus, 'undated');
  assert.equal(current.pregnancyContext, 'current');
  assert.equal(current.cycleEnabled, false);
  assert.equal(current.cycle, null);
  assert.equal(nextPeriod(current), undefined);
  const stale = await phone.captured('periods', { start_date: day(0), flow_intensity: 'light' });
  assert.equal(stale.status, 409);
  assert.equal(
    (await phone.send('profile', { method: 'PATCH', body: { last_period_start: day(0) } })).status,
    409,
  );
  assert.equal(
    (await phone.send('profile', { method: 'PATCH', body: { tracking_preference: 'cycle' } }))
      .status,
    409,
  );
  const pause = await patch(phone, 'pregnancies/' + episodeId, 1, { action: 'pause' });
  assert.equal(pause.status, 200);
  assert.equal(pause.body.pregnancyContext, 'current');
  assert.equal(pause.body.cycle, null);
  assert.deepEqual(pause.body.reminderSchedule.items, []);
  const stopped = await patch(a.web, 'pregnancies/' + episodeId, 2, { action: 'end' });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.pregnancyContext, 'recent');
  assert.equal(stopped.body.episode.outcome, null);
  assert.equal(
    (await phone.captured('periods', { start_date: day(0), flow_intensity: 'light' })).status,
    409,
  );
  const resumed = await patch(a.web, 'pregnancies/' + episodeId, 3, {
    action: 'cycle',
    reminders: true,
  });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.cycle, null);
  const newPeriod = await phone.captured('periods', {
    start_date: day(0),
    flow_intensity: 'medium',
  });
  assert.equal(newPeriod.status, 200);
  assert.equal(newPeriod.body.safety.level, 'normal');
  const next = await state();
  assert.equal(next.pregnancyContext, 'recent');
  assert.equal(next.cycleEnabled, true);
  assert.equal(next.cycle.cycleDay, 1);
  assert.deepEqual(next.cycle.evidence.starts, [day(0)]);
  assert.equal(next.pregnancy, null);
  assert.equal(next.episodeId, null);
  assert.equal(nextPeriod(next), undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM cycle_periods').get().n, 2);
  assert.equal((await phone.captured('logs', { fetal_kicks: 1 })).status, 400);
  const warning = await phone.captured('logs', { symptoms: ['vision_changes'] });
  assert.equal(warning.body.safety.level, 'urgent');
  assert.ok((await state()).safetyNotice);
});

test('bleeding never chooses a pregnancy, period, outcome or timeline and a past-year answer cannot start an episode', async (t) => {
  const { a, day, state, db, patch } = await start(t);
  const period = await a.web.captured('periods', {
    start_date: day(-25),
    flow_intensity: 'medium',
  });
  assert.equal(period.status, 200);
  const before = await state();
  for (const symptom of ['spotting', 'bleeding']) {
    const saved = await a.web.captured('logs', { symptoms: [symptom] });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.log.pregnancy_context, null);
    const same = await state();
    assert.equal(same.episode, null);
    assert.deepEqual(same.cycle, before.cycle);
    assert.equal(same.profile.last_period_start, day(-25));
    assert.equal(same.pregnancyContext, null);
    assert.equal(nextPeriod(same).id, nextPeriod(before).id);
  }
  const recent = await a.web.captured('logs', {
    symptoms: ['headache'],
    pregnancy_context: 'recent',
  });
  assert.equal(recent.status, 200);
  assert.equal(recent.body.log.pregnancy_context, 'recent');
  const after = await state();
  assert.equal(after.episode, null);
  assert.equal(after.profile.mode, 'cycle');
  assert.equal(after.cycleEnabled, true);
  assert.equal(after.cycle.cycleDay, before.cycle.cycleDay);
  assert.ok(
    after.care.length > 0 && after.care.every((c) => c.pregnancySafe && c.targetPhases.length),
  );
  assert.equal(db.prepare('SELECT count(*) n FROM cycle_periods').get().n, 1);
  const revised = await patch(a.web, 'history/log/' + recent.body.log.id, 1, {
    symptoms: ['severe_headache'],
  });
  assert.equal(revised.status, 200);
  assert.equal((await state()).safetyNotice?.action, 'maternity');
});

test('a current or uncertain report holds estimates until a fresh choice, never auto-enrolling or reviving stale reminders', async (t) => {
  const { a, state, day, db } = await start(t);
  const other = a.client('android');
  assert.equal(
    (await other.captured('periods', { start_date: day(-24), flow_intensity: 'medium' })).status,
    200,
  );
  const original = await state();
  assert.ok(nextPeriod(original));
  const update = (body) => a.web.send('profile', { method: 'PATCH', body });
  for (const pregnancy_context of ['current', 'uncertain']) {
    const event = randomUUID();
    const values = {
      occurredAt: new Date().toISOString(),
      pregnancy_context,
      free_text: 'A quiet day',
    };
    const saved = await other.captured('logs', values, event);
    assert.equal(saved.status, 200);
    const now = await state();
    assert.equal(now.cycleEnabled, false);
    assert.equal(now.profile.mode, 'cycle');
    assert.equal(now.episode, null);
    assert.equal(now.pregnancy, null);
    assert.equal(now.cycle, null);
    assert.ok(now.profile.cycle_hold);
    assert.equal(nextPeriod(now), undefined);
    assert.ok(now.care.length && now.care.every((row) => row.pregnancySafe));
    const answer = await a.web.send('companion/chat', {
      body: { text: 'When is my next period?' },
    });
    assert.equal(answer.status, 200);
    assert.doesNotMatch(answer.body.replyText, /next period is estimated|trimester|week [0-9]/i);
    assert.equal((await update({ tracking_preference: 'cycle' })).status, 409);
    assert.equal(
      (await update({ tracking_preference: 'cycle', resume_estimates: randomUUID() })).status,
      409,
    );
    assert.equal(
      (await update({ tracking_preference: 'cycle', resume_estimates: now.profile.cycle_hold }))
        .status,
      200,
    );
    const replayed = await other.captured('logs', values, event);
    assert.equal(replayed.body.receipt.replayed, true);
    const again = await state();
    assert.equal(again.cycleEnabled, true);
    assert.deepEqual(again.cycle, original.cycle);
    assert.equal(again.profile.cycle_hold, null);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM pregnancies').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM cycle_periods').get().n, 1);
  const old = await other.captured('logs', {
    log_date: day(-5),
    pregnancy_context: 'current',
    symptoms: ['fatigue'],
  });
  assert.equal(old.status, 200);
  assert.equal((await state()).cycleEnabled, true);
  const signal = await other.captured('logs', {
    pregnancy_context: 'uncertain',
    symptoms: ['spotting'],
  });
  assert.equal(signal.body.safety.level, 'urgent');
  assert.equal(signal.body.safety.guidance, 'maternity');
  assert.doesNotMatch(signal.body.safety.reasons.join(' '), /during pregnancy/i);
  assert.deepEqual((await state()).care, []);
});

test('a correction pauses period alerts, and stale devices cannot reinstate or undo that choice', async (t) => {
  const { a, state, day, patch, db } = await start(t);
  const phone = a.client('ios');
  assert.equal(
    (await phone.captured('periods', { start_date: day(-24), flow_intensity: 'light' })).status,
    200,
  );
  const old = await state();
  assert.ok(nextPeriod(old));
  const log = await a.web.captured('logs', { free_text: 'Short walk' });
  const path = 'history/log/' + log.body.log.id;
  const first = await patch(a.web, path, 1, { pregnancy_context: 'uncertain' });
  assert.equal(first.status, 200);
  const paused = await state();
  assert.equal(paused.cycle, null);
  assert.equal(paused.pregnancyContext, 'uncertain');
  assert.ok(paused.profile.cycle_hold);
  assert.equal(nextPeriod(paused), undefined);
  const resume = (resume_estimates) =>
    a.web.send('profile', {
      method: 'PATCH',
      body: { tracking_preference: 'cycle', resume_estimates },
    });
  const second = await patch(phone, path, 2, { pregnancy_context: 'current' });
  assert.equal(second.status, 200);
  const changed = await state();
  assert.notEqual(changed.profile.cycle_hold, paused.profile.cycle_hold);
  assert.equal((await resume(paused.profile.cycle_hold)).status, 409);
  assert.equal((await resume(changed.profile.cycle_hold)).status, 200);
  assert.equal((await patch(a.web, path, 3, { free_text: 'Longer walk' })).status, 200);
  const last = await phone.captured('logs', {
    occurredAt: log.body.log.created_at,
    free_text: 'Earlier check-in',
    pregnancy_context: 'current',
  });
  assert.equal(last.status, 200);
  const current = await state();
  assert.equal(current.cycleEnabled, true);
  assert.equal(current.profile.cycle_hold, null);
  assert.deepEqual(current.cycle, old.cycle);
  assert.equal(current.episode, null);
  assert.equal(db.prepare('SELECT count(*) n FROM cycle_periods').get().n, 1);
  assert.equal(
    (
      await a.web.send('profile', {
        method: 'PATCH',
        body: { tracking_preference: 'wellbeing', last_period_start: day(0) },
      })
    ).status,
    409,
  );
});
test('a past-year answer carries into companion safety without pregnancy predictions or a tracking change', async (t) => {
  const { a, state } = await start(t);
  const result = await a.web.captured('logs', {
    pregnancy_context: 'recent',
    free_text: 'Taking a walk',
  });
  assert.equal(result.status, 200);
  const now = await state();
  assert.equal(now.cycleEnabled, true);
  assert.equal(now.currentOrRecentPregnancy, true);
  assert.equal(now.pregnancyContext, 'recent');
  assert.equal(now.episode, null);
  assert.equal(now.pregnancy, null);
  const chat = await a.web.send('companion/chat', { body: { text: 'I have a severe headache' } });
  assert.equal(chat.status, 200);
  assert.equal(chat.body.safety.level, 'urgent');
  assert.equal(chat.body.safety.guidance, 'maternity');
  assert.doesNotMatch(chat.body.replyText, /fetal movement|trimester|week [0-9]/i);
  assert.deepEqual(chat.body.suggestedActivities, []);
  assert.equal((await state()).safetyNotice?.action, 'maternity');
});

test('a current check-in queued across midnight keeps its pause until an explicit later choice', async (t) => {
  const { a, db, day, state } = await start(t);
  const phone = a.client('android');
  const period = await a.web.captured('periods', { start_date: day(-24), flow_intensity: 'light' });
  assert.equal(period.status, 200);
  const before = await state();
  assert.equal(before.cycleEnabled, true);
  assert.ok(nextPeriod(before));
  const event = randomUUID();
  const input = {
    log_date: day(-1),
    occurredAt: day(-1) + 'T23:57:00.000Z',
    pregnancy_context: 'current',
    symptoms: ['spotting'],
  };
  const saved = await phone.captured('logs', input, event);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.safety.level, 'urgent');
  const held = await state();
  assert.equal(held.cycleEnabled, false);
  assert.equal(nextPeriod(held), undefined);
  assert.notEqual(held.reminderSchedule.revision, before.reminderSchedule.revision);
  assert.ok(held.profile.cycle_hold);
  assert.equal(held.episode, null);
  assert.equal(held.pregnancy, null);
  assert.equal(held.currentOrRecentPregnancy, true);
  assert.equal(held.cycle, null);
  assert.equal(db.prepare('SELECT count(*) n FROM cycle_periods').get().n, 1);
  assert.equal(
    (
      await a.web.send('profile', {
        method: 'PATCH',
        body: { tracking_preference: 'cycle', resume_estimates: held.profile.cycle_hold },
      })
    ).status,
    200,
  );
  assert.equal((await phone.captured('logs', input, event)).body.receipt.replayed, true);
  const previous = await phone.captured('logs', {
    ...input,
    occurredAt: day(-1) + 'T23:59:00.000Z',
  });
  assert.equal(previous.status, 200);
  assert.equal(previous.body.safety.level, 'urgent');
  const resumed = await state();
  assert.equal(resumed.cycleEnabled, true);
  assert.deepEqual(resumed.cycle, before.cycle);
  assert.equal(resumed.profile.cycle_hold, null);
});

test('a context-only check-in needs no invented symptom and an empty form remains invalid', async (t) => {
  const { a, db, day, state, patch } = await start(t);
  const phone = a.client('android');
  const id = randomUUID();
  const dayTime = new Date().toISOString();
  const send = () =>
    phone.captured('logs', { pregnancy_context: 'uncertain', occurredAt: dayTime }, id);
  assert.equal((await a.web.captured('logs', { pregnancy_context: null })).status, 422);
  const entry = await send();
  assert.equal(entry.status, 200, entry.body.error);
  const { log, receipt, memoryStatus } = entry.body;
  assert.equal(memoryStatus, 'off');
  assert.equal(log.pregnancy_context, 'uncertain');
  assert.equal(log.pain_level, null);
  assert.equal(log.mood, null);
  assert.deepEqual(log.symptoms_json, []);
  assert.equal((await send()).body.receipt.entryId, receipt.entryId);
  const active = await state();
  assert.equal(active.episodeId, null);
  assert.equal(active.cycleEnabled, false);
  assert.equal(active.todayLog.id, receipt.entryId);
  assert.equal(active.safetyNotice, null);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM daily_logs').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM memory_sources').get().n, 0);
  const preview = await a.web.send(
    'vault/brief-sources?' + new URLSearchParams({ from: day(0), to: day(0) }),
  );
  assert.equal(preview.status, 200);
  assert.equal(preview.raw.toString().includes(log.id), false);
  const path = 'history/log/' + receipt.entryId;
  const corrected = await patch(a.web, path, 1, { pregnancy_context: 'recent' });
  assert.equal(corrected.status, 200);
  assert.equal(corrected.body.item.value.pregnancy_context, 'recent');
  assert.equal((await state()).cycleEnabled, false);
  assert.equal((await patch(phone, path, 2, { pregnancy_context: null })).status, 422);
  assert.equal((await state()).todayLog.pregnancy_context, 'recent');
});

test('a transient screen raises safety, binds to a single correction and never edits the stored pregnancy answer', async (t) => {
  const { a, state, patch, day } = await start(t);
  const saved = await a.web.captured('logs', { free_text: 'Lunch' });
  assert.equal(saved.status, 200);
  const path = 'history/log/' + saved.body.log.id;
  const screen = { currentOrRecentPregnancy: true, minimumLevel: 'urgent' };
  assert.equal((await patch(a.web, path, 1, screen)).status, 422);
  for (const invalid of [
    { free_text: 'I am spotting', currentOrRecentPregnancy: 'true' },
    { free_text: 'I am spotting', minimumLevel: 'low' },
    { free_text: 'I am spotting', unrelated: true },
  ])
    assert.equal((await patch(a.web, path, 1, invalid)).status, 400);
  const id = randomUUID();
  const save = (body) =>
    a.web.send(path, {
      method: 'PATCH',
      body,
      headers: { 'If-Match': '"1"', 'Idempotency-Key': id },
    });
  const edited = { free_text: 'I am spotting', ...screen };
  const first = await save(edited);
  assert.equal(first.status, 200);
  assert.equal(first.body.safety.guidance, 'maternity');
  assert.equal(first.body.memoryStatus, 'off');
  assert.equal(first.body.item.value.pregnancy_context, null);
  assert.equal(first.body.item.revision, 2);
  const notice = (await state()).safetyNotice;
  assert.equal(notice.action, 'maternity');
  const repeat = await save(edited);
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.receipt.replayed, true);
  assert.equal(repeat.body.memoryStatus, 'off');
  assert.equal((await state()).safetyNotice.id, notice.id);
  assert.equal((await save({ ...edited, minimumLevel: 'normal' })).status, 409);
  assert.equal((await save({ ...edited, currentOrRecentPregnancy: false })).status, 409);
  const prior = await a.web.send(path + '?version=1');
  assert.equal(prior.body.value.free_text, 'Lunch');
  assert.equal(prior.body.value.pregnancy_context, null);
  assert.equal((await a.web.send('safety/read', { body: { id: notice.id } })).status, 200);
  const period = { start_date: day(-27), flow_intensity: 'light', minimumLevel: 'urgent' };
  const event = randomUUID();
  const savedPeriod = await a.web.captured('periods', period, event);
  assert.equal(savedPeriod.status, 200);
  assert.equal(savedPeriod.body.safety.level, 'urgent');
  assert.equal('minimumLevel' in savedPeriod.body.period, false);
  assert.equal(
    (await a.web.captured('periods', { ...period, minimumLevel: 'normal' }, event)).status,
    409,
  );
  const before = await state();
  assert.equal(before.episode, null);
  assert.equal(before.currentOrRecentPregnancy, false);
  assert.equal(before.profile.cycle_hold, null);
  assert.equal(before.cycleEnabled, true);
  assert.equal(
    (await a.web.send('safety/read', { body: { id: before.safetyNotice.id } })).status,
    200,
  );
  const answer = await a.web.captured('logs', { pregnancy_context: 'recent' });
  assert.equal(answer.status, 200);
  const weaker = { currentOrRecentPregnancy: false, minimumLevel: 'normal' };
  const spot = await a.web.captured('periods', {
    ...weaker,
    start_date: day(0),
    flow_intensity: 'spotting',
  });
  assert.equal(spot.status, 200);
  assert.equal(spot.body.safety.guidance, 'maternity');
  assert.equal(
    (await patch(a.web, path, 2, { ...weaker, free_text: 'I noticed spotting' })).body.safety
      .guidance,
    'maternity',
  );
  const after = await state();
  assert.equal(after.episode, null);
  assert.equal(after.currentOrRecentPregnancy, true);
  assert.equal(after.cycleEnabled, true);
  assert.equal(after.safetyNotice.action, 'maternity');
});
