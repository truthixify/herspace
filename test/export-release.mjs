import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { personalExport } from './export-harness.mjs';

test('both portable formats reconcile prior and current measurements against the accepted timeline', async (t) => {
  const { a, accepted, logDate, transfer } = await personalExport(t);
  const current = accepted;
  assert.equal(current.revision, 2);
  const prior = (await a.web.send('history/log/' + current.id + '?version=1')).body;
  const json = JSON.parse((await transfer('json')).toString());
  assert.equal(json.schemaVersion, 1);
  const row = json.sources.find((s) => s.source_id === current.id);
  assert.equal(row.time_zone, current.timeZone);
  assert.equal(row.local_date, logDate);
  assert.equal(row.revision, current.revision);
  assert.equal(row.origin, 'android');
  assert.equal(row.occurred_at, current.occurredAt);
  assert.equal(row.received_at, current.receivedAt);
  const exported = json[row.section].find((c) => c.id === current.id);
  assert.equal(exported.pain_level, current.value.pain_level);
  assert.equal(exported.hydration_glasses, 0);
  assert.equal(json.units.sleep_hours, 'hours');
  assert.equal(json.corrections[0].snapshot.value.pain_level, prior.value.pain_level);
  assert.equal(json.corrections[0].revision, 1);
  assert.equal(json.corrections[0].source_id, current.id);
  assert.equal(json.corrections[0].snapshot.source.time_zone, current.timeZone);
  assert.deepEqual(
    json.alert_preferences.map((p) => [p.category, p.enabled, p.revision]),
    [['routine', false, 1]],
  );
  assert.ok(Number.isFinite(Date.parse(json.alert_preferences[0].changed_at)));
  assert.doesNotMatch(
    JSON.stringify(json),
    /approval|providerSession|connection_id|device_id|listen_digest|speech_digest|token|cookie/,
  );
  const text = (await transfer('text')).toString();
  const [timeline, history] = text.split('CORRECTIONS');
  for (const item of [
    logDate + ' · Check-in · Revision 2',
    current.id,
    'Asia/Tokyo',
    'Pain  2 out of 10',
    'Sleep  6.5 hours',
    'Hydration  0 glasses',
    'π\n    second line',
  ])
    assert.ok(timeline.includes(item), item);
  assert.ok(history.includes('Replaced revision 1'));
  assert.ok(history.includes('Pain  4 out of 10'));
  assert.ok(history.includes('ALERT PREFERENCES'));
  assert.ok(!timeline.includes('Pain  4 out of 10'));
});

test('pending files are scoped to the requesting device, survive restart, refuse duplicate preparation and expire', async (t) => {
  const { s, a, client, prepare } = await personalExport(t);
  const other = await s.account();
  const { body: ticket, status } = await prepare('text');
  assert.equal(status, 200);
  const url = 'exports/' + ticket.id + '/download';
  for (const device of [client, other.web]) {
    assert.deepEqual((await device.send('exports/available')).body.tickets, []);
    assert.equal((await device.send(url)).status, 404);
  }
  assert.equal((await prepare('text')).status, 409);
  await a.service.stop();
  await a.service.start();
  assert.deepEqual((await a.web.send('exports/available')).body.tickets, [ticket]);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM exports').get().n, 1);
    db.prepare('UPDATE exports SET expires=? WHERE id=?').run(Date.now() - 1, ticket.id);
  } finally {
    db.close();
  }
  assert.deepEqual((await a.web.send('exports/available')).body.tickets, []);
  assert.equal((await a.web.send(url)).status, 410);
  assert.equal((await prepare('text')).status, 200);
});
