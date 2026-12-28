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
