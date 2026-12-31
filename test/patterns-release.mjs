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

const read = async (client, filter = '') => {
  const reply = await client.send('patterns' + filter);
  assert.equal(reply.status, 200);
  return reply.body;
};
const change = (
  client,
  summary,
  action,
  event = randomUUID(),
  occurredAt = new Date().toISOString(),
  suffix = '',
) =>
  client.send('patterns/' + summary.id + suffix, {
    method: 'PATCH',
    headers: { 'if-match': '"' + summary.revision + '"', 'idempotency-key': event },
    body: { action, clientEventId: event, occurredAt, timeZone: 'UTC', origin: client.channel },
  });
async function record(client, helped, episodeId) {
  const started = await client.captured('relief/sessions', {
    action: 'start',
    activity_id: 'slow-breath',
    episodeId,
  });
  assert.equal(started.status, 200);
  const id = started.body.session.id;
  const result = await client.captured('relief/sessions', {
    id,
    action: helped === 'cancel' ? 'cancel' : 'complete',
    revision: 1,
    ...(typeof helped === 'number' ? { helped } : {}),
    episodeId,
  });
  assert.equal(result.status, 200);
  return id;
}
test('care summaries disclose one, mixed and missing evidence. Changes invalidate a pin and stale actions', async (t) => {
  const { s, a, db, patch, remove } = await start(t);
  const phone = a.client('ios');
  assert.deepEqual((await read(phone)).items, []);
  const first = await record(a.web, 1);
  const solo = (await read(phone)).items[0];
  assert.equal(solo.strength, 'once');
  assert.equal(solo.sources[0].id, first);
  assert.equal((await change(phone, solo, 'pin')).status, 409);
  const no = await record(phone, -1),
    unsure = await record(phone, 0),
    skipped = await record(a.web, null),
    cancelled = await record(a.web, 'cancel');
  const group = (await read(a.web)).items[0];
  assert.deepEqual(
    [group.numerator, group.denominator, group.missing, group.excluded, group.strength],
    [1, 3, 1, 1, 'repeated'],
  );
  assert.deepEqual(group.exceptions.sort(), [no, unsure].sort());
  assert.equal(group.sources.find((s) => s.id === skipped).report, 'No rating');
  assert.equal(group.sources.find((s) => s.id === cancelled).report, 'Cancelled');
  for (const row of group.sources) {
    const detail = await phone.send('history/care/' + row.id);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.localDate, row.date);
    assert.equal(detail.body.revision, row.revision);
    assert.equal(detail.body.value.id, row.id);
    assert.equal(detail.body.value.phase_or_trimester, row.context);
  }
  const other = await s.account();
  assert.deepEqual((await read(other.web)).items, []);
  await record(other.web, 1);
  await record(other.web, 1);
  assert.notEqual((await read(other.web)).items[0].id, group.id);
  assert.equal((await change(other.web, group, 'dismiss')).status, 404);
  const event = randomUUID(),
    at = new Date().toISOString();
  const pinned = await change(phone, group, 'pin', event, at);
  assert.equal(pinned.status, 200);
  assert.equal((await change(phone, group, 'pin', event, at)).body.receipt.replayed, true);
  assert.equal((await change(phone, group, 'dismiss', event, at)).status, 409);
  const confirmed = (await read(a.web)).items[0];
  assert.equal(confirmed.pinned, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM pattern_sources').get().n, 5);
  assert.equal((await patch(a.web, 'history/care/' + no, 1, { helped: 1 })).status, 200);
  assert.equal((await change(phone, confirmed, 'dismiss')).status, 412);
  const revised = (await read(phone)).items[0];
  assert.deepEqual([revised.numerator, revised.denominator, revised.pinned], [2, 3, false]);
  assert.equal(revised.sources.find((s) => s.id === no).revision, 2);
  assert.equal((await change(a.web, revised, 'dismiss')).status, 200);
  const hidden = await read(phone);
  assert.equal(hidden.items.length, 0);
  assert.equal(hidden.dismissed.length, 1);
  assert.equal((await change(phone, hidden.dismissed[0], 'restore')).status, 200);
  assert.equal((await remove('history/care/' + no, no, 2)).status, 200);
  const latest = (await read(phone)).items[0];
  assert.deepEqual([latest.numerator, latest.denominator], [1, 2]);
  assert.ok(!JSON.stringify(latest).includes(no));
  assert.equal((await phone.send('history/care/' + no)).status, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM provider_jobs').get().n, 0);
});

test('filter by recorded dates and period. Blank days and a declined symptom answer stay out of the denominator', async (t) => {
  const { a, day, patch, remove } = await start(t);
  const saved = await a.web.captured('periods', {
    start_date: day(-5),
    end_date: day(-2),
    flow_intensity: 'light',
  });
  assert.equal(saved.status, 200);
  const period = saved.body.period.id;
  const ids = [];
  for (const [d, fields] of [
    [-6, { symptoms: ['cramps'] }],
    [-5, { symptoms: ['cramps', 'cramps'] }],
    [-4, { declined: ['symptoms'] }],
    [-3, { symptoms: ['fatigue'] }],
    [-2, { symptoms: ['cramps'] }],
    [-1, { pain_level: 0 }],
  ]) {
    const log = await a.web.captured('logs', { log_date: day(d), ...fields });
    assert.equal(log.status, 200);
    ids.push(log.body.log.id);
  }
  const query = '?periodId=' + period;
  const group = (await read(a.web, query)).items.find((item) => item.title === 'Cramps');
  assert.deepEqual(
    [group.from, group.to, group.numerator, group.denominator, group.missing],
    [day(-5), day(-2), 2, 3, 1],
  );
  assert.deepEqual(group.exceptions, [ids[3]]);
  assert.deepEqual(group.dates, [day(-2), day(-3), day(-5)]);
  assert.ok(group.sources.every((s) => s.periodIds.length === 1 && s.periodIds[0] === period));
  assert.equal(
    (await read(a.web, '?from=' + day(-5) + '&to=' + day(-4))).items[0].strength,
    'once',
  );
  assert.equal((await a.web.send('patterns?to=' + day(-4) + '&from=' + day(-1))).status, 422);
  assert.equal((await a.web.send('patterns?from=' + day(-1) + '&from=' + day(-2))).status, 422);
  assert.equal(
    (await patch(a.web, 'history/period/' + period, 1, { end_date: day(-4) })).status,
    200,
  );
  const next = (await read(a.web, query)).items[0];
  assert.deepEqual(
    [next.strength, next.numerator, next.denominator, next.missing],
    ['once', 1, 1, 1],
  );
  assert.equal((await remove('history/period/' + period, period, 2)).status, 200);
  assert.equal((await a.web.send('patterns' + query)).status, 404);
});

test('evidence stays on the selected timeline and stops during urgent guidance and pause', async (t) => {
  const { a } = await start(t);
  const outside = await record(a.web, 1);
  const active = await a.web.captured('pregnancies', {});
  const episode = active.body.episode;
  assert.deepEqual((await read(a.web)).items, []);
  const inside = await record(a.web, -1, episode.id);
  const view = await read(a.web);
  assert.equal(view.episodeId, episode.id);
  assert.deepEqual(
    view.items[0].sources.map((s) => s.id),
    [inside],
  );
  assert.ok(!JSON.stringify(view).includes(outside));
  const pause = await a.web.send('pregnancies/' + episode.id, {
    method: 'PATCH',
    headers: { 'if-match': '"1"' },
    body: { action: 'pause' },
  });
  assert.equal(pause.status, 200);
  assert.deepEqual((await read(a.web)).items, []);
  const warning = await a.web.captured('logs', { episodeId: episode.id, symptoms: ['chest_pain'] });
  assert.equal(warning.body.safetyLevel, 'urgent');
  const stopped = await read(a.web);
  assert.equal(stopped.blocked, 'urgent');
  assert.deepEqual([stopped.items, stopped.dismissed, stopped.periods], [[], [], []]);
});

test('resuming cycles on the same day keeps recovery, past care and earlier preferences out of current outcomes', async (t) => {
  const { a, patch, state } = await start(t);
  const phone = a.client('android');
  const first = await record(a.web, 1);
  const started = await phone.captured('pregnancies', {});
  assert.equal(started.status, 200);
  const path = 'pregnancies/' + started.body.episodeId;
  assert.equal((await patch(phone, path, 1, { action: 'end', support: 'recovery' })).status, 200);
  const recovery = await record(a.web, -1);
  assert.deepEqual((await state()).currentSessionIds, [recovery]);
  const resumed = await patch(phone, path, 2, { action: 'cycle' });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.pregnancyContext, 'recent');
  assert.deepEqual((await state()).currentSessionIds, []);
  const own = await record(phone, 1);
  const current = (await read(a.web)).items[0];
  assert.equal(current.denominator, 1);
  assert.equal(current.strength, 'once');
  assert.deepEqual((await state()).currentSessionIds, [own]);
  const choose = (tracking_preference) =>
    phone.send('profile', { method: 'PATCH', body: { tracking_preference } });
  assert.equal((await choose('wellbeing')).status, 200);
  assert.deepEqual((await state()).currentSessionIds, []);
  const general = await record(a.web, 0);
  assert.equal((await read(phone)).items[0].denominator, 1);
  assert.equal((await choose('cycle')).status, 200);
  assert.deepEqual((await state()).currentSessionIds, []);
  const newest = await record(phone, -1);
  const later = (await read(a.web)).items[0];
  assert.notEqual(later.id, current.id);
  assert.equal(later.denominator, 1);
  assert.equal(later.numerator, 0);
  assert.deepEqual((await state()).currentSessionIds, [newest]);
  for (const id of [first, recovery, own, general, newest])
    assert.equal((await phone.send('history/care/' + id)).status, 200);
});

test('a westward trip keeps the original date and zone for accepted check-ins, including a local date ahead of the new calendar', async (t) => {
  const { a } = await start(t);
  const captureZone = 'Pacific/Kiritimati';
  const reviewingZone = 'Pacific/Pago_Pago';
  const received = new Date();
  const date = localTime(received, captureZone).date;
  const current = localTime(received, reviewingZone).date;
  assert.ok(date > current);
  const reply = await a.web.captured('logs', {
    symptoms: ['fatigue'],
    timeZone: captureZone,
    occurredAt: received.toISOString(),
  });
  assert.equal(reply.status, 200);
  const profile = await a.web.send('profile', {
    method: 'PATCH',
    body: { timezone: reviewingZone },
  });
  assert.equal(profile.status, 200);
  const group = (await read(a.web)).items[0];
  assert.deepEqual(group.dates, [date]);
  assert.equal(group.sources[0].timeZone, captureZone);
  assert.equal(group.sources[0].id, reply.body.log.id);
  assert.deepEqual((await read(a.web, '?to=' + current)).items, []);
  assert.equal((await read(a.web, '?from=' + date + '&to=' + date)).items[0].denominator, 1);
});
