import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { privateServices } from './route-harness.mjs';

async function start(t, goal = 'cycle') {
  const s = await privateServices(t);
  const a = await s.account();
  const { status, body } = await a.web.captured(
    'profile/setup',
    { goal, declineSharing: true },
    randomUUID(),
    'PUT',
  );
  assert.equal(status, 200);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => db.close());
  return {
    ...a,
    db,
    state: body,
    count: (table) => db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count,
  };
}
test('undated check-ins distinguish absent, declined and measured answers across edits and replay', async (t) => {
  const { web, count, state, db } = await start(t);
  for (const value of [state.cycle, state.pregnancy, state.todayLog, state.episodeId])
    assert.equal(value, null);
  for (const list of [state.recentSessions, state.records, state.reminders])
    assert.deepEqual(list, []);
  assert.equal(state.consents.filter((c) => !c.enabled && c.permission === 'declined').length, 7);
  for (const row of [
    {},
    { free_text: '  ' },
    { declined: [] },
    { declined: ['pain_level'], pain_level: 0 },
    { mood: 'calm', declined: ['mood'] },
    { declined: ['fake'] },
    { declined: ['sleep_hours', 'sleep_hours'] },
    { declined: ['symptoms'], symptoms: ['cramps'] },
    { cravings: '   ' },
    { cravings: 'x'.repeat(501) },
    { cravings: 'fruit', declined: ['cravings'] },
  ]) {
    const response = await web.captured('logs', row);
    assert.ok([400, 422].includes(response.status), 'Invalid input must fail before insertion');
  }
  assert.equal(count('daily_logs'), 0);
  const skipped = await web.captured('logs', { declined: ['hydration_glasses', 'energy_level'] });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.memoryStatus, 'off');
  assert.deepEqual(skipped.body.log.declined_json, ['energy_level', 'hydration_glasses']);
  const event = randomUUID();
  const captured = {
    occurredAt: new Date(Date.now() - 60000).toISOString(),
    pain_level: 0,
    hydration_glasses: 0,
    sleep_hours: 0,
    cravings: '  oranges  ',
    declined: ['mood', 'energy_level'],
  };
  const first = await web.captured('logs', captured, event);
  assert.equal(first.status, 200);
  const { log, receipt } = first.body;
  assert.equal(log.cravings, 'oranges');
  assert.deepEqual(log.declined_json, ['energy_level', 'mood']);
  for (const key of ['sleep_hours', 'hydration_glasses', 'pain_level']) assert.equal(log[key], 0);
  for (const key of ['energy_level', 'mood', 'fetal_kicks']) assert.equal(log[key], null);
  assert.equal(log.created_at, captured.occurredAt);
  assert.equal(receipt.replayed, false);
  assert.deepEqual((await web.captured('logs', captured, event)).body.receipt, {
    ...receipt,
    replayed: true,
  });
  assert.equal((await web.captured('logs', { ...captured, cravings: null }, event)).status, 409);
  const second = await web.captured('logs', captured);
  assert.equal(second.status, 200);
  assert.notEqual(log.id, second.body.log.id);
  assert.equal(count('daily_logs'), 3);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM write_receipts WHERE operation='log'").get().n,
    3,
  );
  assert.equal(count('provider_jobs'), 0);
  const revise = (body) =>
    web.send('history/log/' + log.id, { headers: { 'If-Match': '"1"' }, method: 'PATCH', body });
  assert.equal((await revise({ mood: 'happy' })).status, 422);
  const edit = await revise({ mood: 'happy', declined: ['energy_level'], cravings: null });
  assert.equal(edit.status, 200);
  assert.equal(edit.body.item.revision, 2);
  assert.equal(edit.body.item.value.cravings, null);
  assert.equal(edit.body.item.value.mood, 'happy');
  assert.deepEqual(edit.body.item.value.declined_json, ['energy_level']);
  assert.equal((await web.captured('logs', captured, event)).status, 409);
  assert.equal((await web.send('history/log/' + second.body.log.id)).body.value.mood, null);
  const advice = await web.captured('logs', { mood: 'low', minimumLevel: 'caution' });
  assert.equal(advice.status, 200);
  assert.equal(
    db
      .prepare('SELECT transcript FROM conversations WHERE id=?')
      .get('checkin-' + advice.body.log.id).transcript,
    'Check-in',
  );
  const warning = await web.captured('logs', { cravings: 'I have chest pain' });
  assert.equal(warning.body.safetyLevel, 'urgent');
  assert.equal(count('provider_jobs'), 0);
});
test('a movement belongs to the original episode and never fabricates a quick check-in', async (t) => {
  const { web, state, count } = await start(t, 'pregnancy');
  assert.equal(state.pregnancy, null);
  assert.ok(state.episodeId);
  const data = { episodeId: state.episodeId, fetal_kicks: 1, occurredAt: new Date().toISOString() };
  const event = randomUUID();
  const [a, b] = await Promise.all([
    web.captured('logs', data, event),
    web.captured('logs', data, event),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(a.body.receipt.entryId, b.body.receipt.entryId);
  assert.notEqual(a.body.receipt.replayed, b.body.receipt.replayed);
  assert.equal(count('daily_logs'), 1);
  const current = (await web.send('state')).body;
  assert.equal(current.kicksToday, 1);
  assert.equal(current.todayLog, null);
  assert.equal((await web.send('history?kind=movement')).body.items[0].episodeId, state.episodeId);
  assert.equal((await web.captured('logs', { ...data, episodeId: randomUUID() })).status, 409);
  assert.equal(count('daily_logs'), 1);
});
