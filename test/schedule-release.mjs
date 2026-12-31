import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateServices } from './route-harness.mjs';
import { Delivery } from '../www/src/native/delivery.ts';
import { fingerprint } from '../src/storage/preparation.ts';
import { registration } from '../src/storage/occurrences.ts';
import { localTime, addDays } from '../src/domain/dates.ts';

function accepted(result) {
  assert.equal(result.status, 200, result.body?.error);
  return result.body;
}
function device(a, channel) {
  const client = a.client(channel);
  const saved = new Map();
  const registered = [];
  const local = new Delivery({
    access: async () => 'granted',
    pending: async () => [...saved.values()].map((i) => ({ id: i.id, stamp: i.extra.stamp })),
    add: async (items) => {
      for (const item of items) {
        assert.ok(!saved.has(item.id));
        assert.equal(item.body, 'You have a reminder.');
        assert.deepEqual(Object.keys(item.extra), ['stamp']);
        assert.ok(
          !/owner|relief|pain|appointment|hydration|prenatal|checkin/.test(JSON.stringify(item)),
        );
        saved.set(item.id, item);
        registered.push(item.extra.stamp);
      }
    },
    remove: async (ids) => {
      for (const id of ids) saved.delete(id);
    },
    delivered: async () => [],
    clearDelivered: async () => {},
    pulse: async () => {},
  });
  const read = async () => accepted(await client.send('state')).reminderSchedule;
  const report = (plan, markers, permission = 'granted') =>
    client.send('reminders/applied', {
      body: { permission, revision: plan.revision, registered: markers },
    });
  const apply = async (plan, enabled = true) => {
    const observed = await local.sync(client.id, plan, enabled);
    assert.equal(observed.confirmed, true);
    assert.equal(observed.count, saved.size);
    const receipt = accepted(await report(plan, observed.registered, observed.permission));
    assert.equal(receipt.deviceDelivery, 'unknown');
    assert.equal(receipt.coverage.registered, observed.count);
    assert.equal(receipt.coverage.expected, plan.items.length);
    assert.equal(receipt.coverage.nextUncovered, observed.coverage.nextUncovered);
    return receipt;
  };
  return { client, saved, read, registered, local, report, apply };
}
async function setUp(t) {
  const s = await privateServices(t),
    a = await s.account();
  accepted(
    await a.web.captured(
      'profile/setup',
      { goal: 'cycle', declineSharing: true },
      randomUUID(),
      'PUT',
    ),
  );
  const change = async (body) => accepted(await a.web.send('profile', { method: 'PATCH', body }));
  await change({ timezone: 'UTC', quiet_hours_start: '00:00', quiet_hours_end: '00:00' });
  const devices = [device(a, 'ios'), device(a, 'android'), device(a, 'ios')];
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => db.close());
  const report = (d, row) =>
    registration(db, 'owner', d.client.id, fingerprint('owner', row.id), row.dueAt, row.marker);
  const pain = async (occurredAt) =>
    accepted(await a.web.captured('logs', { pain_level: 7, occurredAt })).log.id;
  const correct = async (id, pain, revision = 1) =>
    accepted(
      await a.web.send('history/log/' + id, {
        method: 'PATCH',
        headers: { 'if-match': '"' + revision + '"' },
        body: { pain_level: pain },
      }),
    );
  return { a, db, devices, report, pain, correct, change };
}
const painRow = (plan, id) => plan.items.find((i) => i.id === 'owner:relief_checkin:' + id);
const stamps = (d) => Array.from(d.saved.values(), (i) => i.extra.stamp);
test('each connected phone replaces elapsed follow-ups on correction, travel preserves the captured date and an offline device catches up', async (t) => {
  const { a, devices, pain, change, correct, report, db } = await setUp(t);
  const [first, second, away] = devices;
  const when = new Date(Date.now() - 47000).toISOString();
  const id = await pain(when);
  const plan = await first.read();
  assert.equal(Date.parse(plan.through) - Date.parse(plan.generatedAt), 168 * 3600000);
  const follow = painRow(plan, id);
  assert.equal(follow.sourceRevision, 1);
  assert.equal(Date.parse(follow.dueAt), Date.parse(when) + 7200000);
  for (const device of devices) {
    await device.apply(plan);
    assert.equal(report(device, follow).marker, follow.marker);
    assert.ok(stamps(device).includes(follow.marker));
  }
  const hydration = plan.items.find(
    (i) => i.kind === 'hydration' && i.dueAt.slice(0, 10) === addDays(when.slice(0, 10), 2),
  );
  await change({ timezone: 'Asia/Kathmandu' });
  const travel = await second.read();
  const moved = travel.items.find((i) => i.id === hydration.id);
  assert.equal(localTime(new Date(moved.dueAt), travel.timeZone).time, '10:00');
  assert.notEqual(moved.marker, hydration.marker);
  assert.equal(painRow(travel, id).marker, follow.marker);
  assert.equal((await first.report(plan, stamps(first))).status, 409);
  assert.equal((await first.report(travel, [hydration.marker])).status, 409);
  const historic = accepted(await first.client.send('history/log/' + id));
  assert.equal(historic.localDate, when.slice(0, 10));
  assert.equal(historic.timeZone, 'UTC');
  for (const d of [first, second]) await d.apply(travel);
  await correct(id, 6);
  const newer = await first.read();
  const replacement = painRow(newer, id);
  assert.equal(replacement.dueAt, follow.dueAt);
  assert.equal(replacement.sourceRevision, 2);
  assert.notEqual(replacement.marker, follow.marker);
  assert.ok(replacement.revision > follow.revision);
  for (const d of [first, second]) {
    await d.apply(newer);
    assert.equal(report(d, follow), undefined);
    assert.equal(report(d, replacement).marker, replacement.marker);
  }
  await correct(id, 2, 2);
  const cancelled = await second.read();
  assert.ok(cancelled.cancelledIds.includes(follow.id));
  for (const d of [first, second]) {
    await d.apply(cancelled);
    assert.ok(!stamps(d).includes(replacement.marker));
    assert.equal(report(d, replacement), undefined);
  }
  assert.ok(stamps(away).includes(follow.marker));
  assert.equal(report(away, follow), undefined);
  await a.service.stop();
  await a.service.start();
  const reconnect = await away.read();
  await away.apply(reconnect);
  assert.ok(!stamps(away).includes(follow.marker));
  assert.equal(await away.local.sync(away.client.id, plan, true), undefined);
  assert.equal(
    db.prepare('SELECT ending FROM schedule_occurrences WHERE marker=?').get(replacement.marker)
      .ending,
    'cancelled',
  );
});

test('a delayed snooze starts at the tap and has one revised occurrence through replay and acknowledgement', async (t) => {
  const { devices, pain } = await setUp(t);
  const [first, second] = devices;
  const id = await pain(new Date().toISOString());
  const plan = await first.read();
  const row = painRow(plan, id);
  await first.apply(plan);
  const event = randomUUID(),
    route = 'reminders/' + encodeURIComponent(row.id) + '/ack';
  const tapped = Date.now() - 45000;
  const send = () =>
    first.client.captured(
      route,
      { snoozeMinutes: 30, occurredAt: new Date(tapped).toISOString() },
      event,
    );
  const saved = accepted(await send());
  assert.equal(Date.parse(saved.due_at), tapped + 30 * 60000);
  assert.deepEqual(accepted(await send()), saved);
  const next = await second.read();
  const snooze = painRow(next, id);
  assert.equal(snooze.id, row.id);
  assert.equal(snooze.status, 'snoozed');
  assert.equal(snooze.dueAt, saved.due_at);
  assert.notEqual(snooze.marker, row.marker);
  for (const d of [first, second]) await d.apply(next);
  assert.equal(
    (
      await second.client.captured(route, {
        snoozeMinutes: 1,
        occurredAt: new Date(tapped - 60000).toISOString(),
      })
    ).status,
    409,
  );
  assert.equal(painRow(await first.read(), id).marker, snooze.marker);
  const ack = accepted(await second.client.captured(route));
  assert.equal(ack.status, 'acknowledged');
  for (const d of [first, second]) {
    await d.apply(await d.read());
    assert.ok(!stamps(d).includes(snooze.marker));
    assert.equal(d.registered.filter((s) => s === snooze.marker).length, 1);
  }
});

test('the full schedule and applied ledger retain only confirmed registrations up to capacity and refill after cancellation', async (t) => {
  const { devices, pain, correct, report } = await setUp(t);
  const [first, second] = devices;
  const start = Date.now() - 115 * 60000;
  const ids = [];
  for (let i = 0; i < 66; i++) ids.push(await pain(new Date(start + 90000 * i).toISOString()));
  const plan = await first.read();
  assert.equal(plan.items.filter((i) => i.kind === 'relief_checkin').length, 66);
  assert.equal(new Set(plan.items.map((i) => i.marker)).size, plan.items.length);
  const all = plan.items.map((i) => i.marker);
  assert.equal((await first.report(plan, all.slice(0, 61))).status, 422);
  for (const markers of [[all[0], all[0]], [randomUUID()], [all[60]]])
    assert.equal((await first.report(plan, markers)).status, 409);
  assert.equal((await first.report(plan, [all[0]], 'denied')).status, 409);
  const result = await first.apply(plan);
  assert.equal(result.coverage.nextUncovered, plan.items[60].dueAt);
  assert.equal(result.coverage.registered, 60);
  assert.equal(Date.parse(result.coverage.coveredThrough) + 1, Date.parse(plan.items[60].dueAt));
  assert.deepEqual(stamps(first), all.slice(0, 60));
  assert.equal(report(first, plan.items[60]), undefined);
  await second.apply(plan, false);
  assert.equal(report(second, plan.items[0]), undefined);
  const old = stamps(first);
  for (const id of ids.slice(0, 7)) await correct(id, 2);
  const newer = await first.read();
  await first.apply(newer);
  await first.apply(newer);
  assert.equal(first.saved.size, 60);
  assert.deepEqual(new Set(stamps(first)), new Set(newer.items.slice(0, 60).map((i) => i.marker)));
  assert.equal(new Set(first.registered).size, first.registered.length);
  assert.ok(old.some((id) => !stamps(first).includes(id)));
  assert.equal(report(first, plan.items[60]).marker, plan.items[60].marker);
  await first.apply(newer, false);
  assert.equal(first.saved.size, 0);
  assert.equal(report(first, plan.items[60]), undefined);
});
