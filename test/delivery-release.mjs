import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  pushHarness,
  deliveryApi,
  apple,
  android,
  webRegistration,
  success,
} from './delivery-harness.mjs';

async function onlyReminderUpdates(a) {
  const preference = success(
    await a.web.captured(
      'inbox/preferences',
      { category: 'access', revision: 0, enabled: false },
      randomUUID(),
      'PUT',
    ),
  );
  assert.equal(preference.preferences.access.enabled, false);
}

test('enrollment is installation-scoped, sealed outside owner storage and protected from stale updates', async (t) => {
  const { a, s, phones, db } = await pushHarness(t);
  const { ios, browser } = phones;
  const token = apple(),
    web = webRegistration();
  assert.equal(success(await ios.read()).status, 'off');
  assert.equal((await ios.enable(android())).status, 403);
  assert.equal((await a.web.send(ios.path)).status, 403);
  const other = await s.account();
  assert.equal((await other.web.send(ios.path)).status, 403);
  assert.equal(
    (await browser.enable({ ...web, endpoint: 'https://unrelated.invalid/' + randomUUID() }))
      .status,
    400,
  );
  assert.equal((await browser.enable({ ...web, p256dh: web.p256dh.slice(1) })).status, 400);
  assert.equal((await browser.enable({ ...web, extra: 'invalid' })).status, 400);
  const enabled = success(await ios.enable(token));
  assert.equal(enabled.status, 'enabled');
  assert.equal(enabled.version, 1);
  assert.ok(!JSON.stringify(enabled).includes(token.token));
  assert.equal(success(await ios.enable(token)).version, 1);
  assert.equal(success(await browser.enable(web)).version, 1);
  const another = deliveryApi(a.client('ios'));
  assert.equal((await another.enable(token)).status, 409);
  const entries = db.prepare('SELECT * FROM delivery_devices').all();
  assert.equal(entries.length, 2);
  for (const entry of entries)
    for (const value of [token.token, web.endpoint, web.auth, web.p256dh])
      assert.equal(Buffer.from(entry.address).includes(value), false);
  const owner = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  try {
    assert.equal(
      owner.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'delivery_%'").get().n,
      0,
    );
  } finally {
    owner.close();
  }
  const rotated = apple();
  assert.equal(success(await ios.enable(rotated, 1)).version, 2);
  assert.equal((await ios.enable(token, 1)).status, 409);
  assert.equal((await ios.disable(1)).status, 409);
  assert.equal(success(await ios.disable(2)).status, 'off');
  assert.equal(success(await ios.disable(2)).version, 3);
  assert.equal((await ios.enable(token, 0)).status, 409);
  assert.equal(
    db.prepare('SELECT address FROM delivery_devices WHERE device=?').get(ios.client.id).address,
    null,
  );
  const external = await a.web.send('../internal/delivery', { body: {} });
  assert.notEqual(external.status, 200);
});
test('web creates a new future event with no phone connection. Only unregistered revisions dispatch and a delayed tap recovers current state', async (t) => {
  const { a, phones, schedule, drain, actions, receipt, state, db, s } = await pushHarness(t);
  const { ios, browser, android: pixel } = phones;
  await onlyReminderUpdates(a);
  const first = apple(),
    second = apple();
  success(await ios.enable(first));
  success(await ios.enable(second, 1));
  success(await pixel.enable(android()));
  success(await browser.enable(webRegistration()));
  const local = deliveryApi(a.client('ios'));
  success(await local.enable(apple()));
  const { plan, item, due, arrive, log } = await schedule(2200);
  success(
    await local.client.send('reminders/applied', {
      body: { revision: plan.revision, permission: 'granted', registered: [item.marker] },
    }),
  );
  await drain();
  assert.equal(actions.requests.length, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_devices WHERE due=?').get(due).n, 4);
  await arrive();
  await drain();
  assert.deepEqual(actions.requests.map((r) => r.channel).sort(), ['apns', 'fcm', 'web-push']);
  assert.deepEqual(actions.requests.find((r) => r.channel === 'apns').address, second);
  assert.ok(!JSON.stringify(actions.requests).includes(first.token));
  assert.equal(receipt(local, item.marker).status, 'local');
  assert.equal(receipt(local, item.marker).dispatched, null);
  for (const phone of [ios, browser, pixel]) {
    const row = receipt(phone, item.marker);
    assert.equal(row.status, 'accepted');
    assert.equal(row.due, due);
    assert.ok(row.dispatched >= row.due);
    assert.equal(row.observed, null);
    assert.equal(row.tapped, null);
    const notice = actions.requests.find((r) => r.notice.reference === row.ref).notice;
    assert.deepEqual(Object.keys(notice).sort(), ['expires', 'reference']);
    assert.ok(!JSON.stringify(notice).includes(log.id));
    t.diagnostic(
      phone.client.channel +
        ' test transport at +' +
        (row.dispatched - due) +
        ' ms, observation unknown',
    );
  }
  const ref = receipt(ios, item.marker).ref;
  assert.equal(success(await pixel.observed(ref)).current, false);
  const observed = success(await ios.observed(ref));
  assert.equal(observed.marker, item.marker);
  const firstReceipt = receipt(ios, item.marker);
  assert.ok(firstReceipt.observed >= due);
  assert.equal(firstReceipt.tapped, null);
  assert.equal(success(await ios.observed(ref)).marker, item.marker);
  assert.equal(receipt(ios, item.marker).observed, firstReceipt.observed);
  success(await ios.enable(apple(), 2));
  assert.deepEqual(
    success(await ios.observed(ref, 'opened')),
    { current: false },
    'An old registration can no longer resolve a current reminder',
  );
  const stale = receipt(ios, item.marker);
  assert.equal(stale.observed, firstReceipt.observed);
  assert.ok(stale.tapped >= stale.observed);
  const webRef = receipt(browser, item.marker).ref;
  success(await browser.disable());
  assert.deepEqual(success(await browser.observed(webRef, 'opened')), { current: false });
  assert.equal(receipt(browser, item.marker).tapped, null);
  success(await browser.enable(webRegistration(), 2));
  assert.deepEqual(success(await browser.observed(webRef)), { current: false });
  await drain();
  assert.equal(actions.requests.length, 3);
  assert.ok((await state()).reminders.some((r) => r.id === item.id));
  success(
    await a.web.send('history/log/' + log.id, {
      method: 'PATCH',
      headers: { 'if-match': '"1"' },
      body: { pain_level: 2 },
    }),
  );
  assert.equal(
    (await state(ios.client)).reminders.some((r) => r.id === item.id),
    false,
  );
  assert.equal(success(await ios.observed(ref, 'opened')).current, false);
  const end = receipt(ios, item.marker);
  db.prepare('UPDATE delivery_receipts SET expires=? WHERE ref=?').run(Date.now() - 1, ref);
  assert.equal(success(await ios.observed(ref, 'opened')).current, false);
  assert.ok(receipt(ios, item.marker).tapped >= end.observed);
  assert.ok(s.effects.paths.includes('/internal/delivery'));
});
test('revoke and rotate while preparing, suppress old registrations and recover from explicit rejection or uncertain transmission', async (t) => {
  const { a, phones, schedule, drain, actions, receipt, state, db } = await pushHarness(t);
  const { ios, browser, android: pixel } = phones;
  await onlyReminderUpdates(a);
  const old = apple(),
    newToken = apple(),
    retired = android(),
    web = webRegistration();
  success(await ios.enable(old));
  success(await pixel.enable(retired));
  success(await browser.enable(web));
  const lost = deliveryApi(a.client('android')),
    rejected = deliveryApi(a.client('ios'));
  const gone = android(),
    retry = apple();
  success(await lost.enable(gone));
  success(await rejected.enable(retry));
  const { item, arrive } = await schedule();
  actions.guard = async (address) => {
    if (address.token === old.token) success(await ios.enable(newToken, 1));
    if (address.fid === retired.fid)
      success(await pixel.client.send('session/logout', { body: {} }));
  };
  actions.respond = async (address) => {
    if (address.channel === 'web-push') throw new Error('Ambiguous provider response');
    if (address.fid === gone.fid) return { outcome: 'lost' };
    if (address.token === retry.token) return { outcome: 'retry' };
    return { outcome: 'accepted' };
  };
  await arrive();
  await drain();
  assert.equal(receipt(ios, item.marker).status, 'accepted');
  assert.equal(receipt(pixel, item.marker), undefined);
  assert.ok(!db.prepare('SELECT 1 FROM delivery_devices WHERE device=?').get(pixel.client.id));
  assert.equal(receipt(browser, item.marker).status, 'unknown');
  assert.equal(success(await lost.read()).status, 'lost');
  assert.equal(receipt(lost, item.marker).status, 'lost');
  assert.equal(receipt(rejected, item.marker).status, 'retry');
  assert.ok(receipt(rejected, item.marker).retry >= Date.now() + 50000);
  assert.equal(actions.requests.length, 4);
  assert.ok(
    actions.requests.every((r) => r.address.token !== old.token && r.address.fid !== retired.fid),
  );
  assert.ok((await state()).reminders.some((r) => r.id === item.id));
  const ref = receipt(rejected, item.marker).ref;
  db.prepare('UPDATE delivery_receipts SET retry=0 WHERE ref=?').run(ref);
  db.exec('UPDATE delivery_devices SET due=0');
  actions.respond = async () => ({ outcome: 'accepted' });
  await drain();
  assert.equal(actions.requests.length, 5);
  assert.equal(actions.requests.at(-1).notice.reference, ref);
  assert.equal(receipt(rejected, item.marker).attempts, 2);
  assert.equal(receipt(browser, item.marker).attempts, 1);
});

test('quiet-hour changes and a withdrawn sign-in prevent remote submission even after a service restart', async (t) => {
  const { s, a, phones, actions, drain, schedule, change, db, state } = await pushHarness(t);
  const { ios } = phones;
  success(await ios.enable(apple()));
  const { item, arrive } = await schedule();
  const before = new Date(Date.now() - 120000).toISOString().slice(11, 16);
  const later = new Date(Date.now() + 3600000).toISOString().slice(11, 16);
  await change({ quiet_hours_start: before, quiet_hours_end: later });
  await arrive();
  await a.service.stop();
  await a.service.start();
  await drain();
  assert.equal(actions.requests.length, 0);
  assert.ok(
    db.prepare('SELECT due FROM delivery_devices WHERE device=?').get(ios.client.id).due >
      Date.now() + 3000000,
  );
  await change({ quiet_hours_start: '00:00', quiet_hours_end: '00:00' });
  s.trusted.delete(ios.client.identity);
  await drain();
  assert.equal(actions.requests.length, 0);
  assert.ok((await state()).reminders.some((r) => r.id === item.id));
  assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_receipts').get().n, 0);
  db.prepare("UPDATE allocations SET status='closing' WHERE environment=?").run(a.row.environment);
  assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_devices').get().n, 0);
});
