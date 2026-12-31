import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { privateServices, verifiedClient, pairedClient } from './route-harness.mjs';
import { provisionOwner } from './provision-harness.mjs';
import { retireService } from '../src/provisioning/retirement.ts';
import { reconcileInventory } from '../src/provisioning/coordinator.ts';

async function closed(t, options) {
  const s = await privateServices(t);
  const entry = await verifiedClient(s, 'ios');
  assert.equal((await entry.start()).body.status, 'pending');
  const { row, transport, service } = await provisionOwner(t, s, entry.subject, options);
  const pair = await entry.status();
  const client = pairedClient(s, entry, await entry.pair(pair.body.pairingToken));
  const second = await verifiedClient(s, 'android', 'reconnect', entry.user);
  const offline = pairedClient(
    s,
    second,
    await second.pair((await second.start()).body.pairingToken),
  );
  const retire = () => retireService(s.ledger, transport.fly);
  assert.equal(await retire(), undefined);
  let removal;
  if (!options) {
    const event = randomUUID();
    const text = randomUUID();
    const logged = await client.send('logs', {
      method: 'POST',
      headers: { 'idempotency-key': event },
      body: {
        clientEventId: event,
        origin: 'ios',
        occurredAt: new Date().toISOString(),
        timeZone: 'UTC',
        free_text: text,
      },
    });
    assert.equal(logged.status, 200);
    const { log, receipt } = logged.body;
    const elevated = await s.elevated(entry, client, 'remove', randomUUID(), {
      type: 'entry',
      id: log.id,
      revision: receipt.revision,
      cleanup: false,
    });
    const deleted = await client.send('history/log/' + log.id, {
      method: 'DELETE',
      headers: { ...elevated.headers, 'if-match': '"' + receipt.revision + '"' },
      body: { confirm: true, cleanup: false },
    });
    assert.equal(deleted.status, 200);
    removal = { record: deleted.body.removal, operation: elevated.operation };
    assert.equal(removal.record.active, 'removed');
    const registered = s.db
      .prepare('SELECT * FROM managed_removals WHERE environment=?')
      .all(row.environment);
    assert.equal(registered.length, 1);
    for (const value of [event, log.id, text, elevated.operation])
      assert.ok(!JSON.stringify(registered).includes(value));
  }
  const approval = await s.elevated(entry, client, 'closure', randomUUID(), {
    type: 'closure',
    cleanup: false,
  });
  const origin = Date.now();
  const result = await client.send('account/closure', {
    body: { operationId: approval.operation, confirm: true, cleanup: false },
    headers: approval.headers,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.active, 'removed');
  assert.equal(result.body.service, 'pending');
  assert.equal(result.body.serviceAt, null);
  assert.ok(Date.parse(result.body.activeAt) >= origin);
  assert.equal(result.body.backups, 'suppressed');
  await service.stop();
  s.targets.clear();
  async function status(user = entry.user, operation = approval.operation) {
    const fresh = await verifiedClient(s, 'web', 'receipt', user, operation);
    return s.perform('/api/removals/' + operation, {
      client: 'web',
      headers: fresh.headers,
    });
  }
  const again = () =>
    s.db
      .prepare('UPDATE service_retirements SET check_at=0 WHERE environment=?')
      .run(row.environment);
  const deletes = () => transport.calls.filter(([m]) => m === 'DELETE').length;
  return {
    s,
    entry,
    row,
    transport,
    client,
    offline,
    retire,
    status,
    again,
    deletes,
    result,
    removal,
  };
}
test('the owner service retires once after erasure, independent receipt lookup survives and an offline device loses access', async (t) => {
  const { s, entry, row, transport, client, offline, retire, status, deletes, result, removal } =
    await closed(t);
  const work = await Promise.all([retire(), retire()]);
  assert.equal(work.filter((r) => r?.retired).length, 1);
  assert.equal(deletes(), 1);
  assert.equal(transport.resources.size, 0);
  assert.equal(s.ledger.lookup(entry.subject).status, 'closed');
  assert.equal(
    s.db.prepare('SELECT enabled FROM wake_schedules WHERE job=?').get(row.job).enabled,
    0,
  );
  assert.equal((await reconcileInventory(s.ledger, transport.fly)).missing, 0);
  for (const device of [client, offline]) assert.equal((await device.send('state')).status, 401);
  const record = await status();
  assert.equal(record.status, 200);
  assert.equal(record.body.service, 'retired');
  for (const ref of [removal.record.id, removal.operation]) {
    assert.deepEqual((await status(entry.user, ref)).body, removal.record);
    assert.equal((await status('user_' + randomUUID().replaceAll('-', ''), ref)).status, 404);
  }
  assert.ok(Date.parse(record.body.serviceAt) >= Date.parse(result.body.activeAt));
  assert.equal(record.body.backups, 'suppressed');
  assert.equal((await status('user_' + randomUUID().replaceAll('-', ''))).status, 404);
  const recovery = await verifiedClient(s, 'ios', 'reconnect', entry.user);
  assert.equal((await recovery.start()).body.status, 'unavailable');
  assert.equal(await retire(), undefined);
  assert.equal(deletes(), 1);
  t.diagnostic(
    'Local primary removal ' +
      (Date.parse(result.body.activeAt) - Date.parse(result.body.createdAt)) +
      ' ms. No live Fly request or recovery expiry.',
  );
});
test('missing or reassigned resources cannot acknowledge retirement, and a lost DELETE response reconciles without a repeat', async (t) => {
  const { s, entry, row, retire, status, transport, again, deletes } = await closed(t, {
    lostDelete: true,
  });
  const remote = transport.resources.get(row.name);
  transport.resources.delete(row.name);
  await assert.rejects(retire);
  assert.equal(deletes(), 0);
  assert.equal((await status()).body.service, 'blocked');
  again();
  transport.resources.set(row.name, { ...remote, id: randomUUID() });
  await assert.rejects(retire);
  assert.equal(deletes(), 0);
  again();
  transport.resources.set(row.name, remote);
  await assert.rejects(retire);
  assert.equal(deletes(), 1);
  assert.equal(s.ledger.lookup(entry.subject).status, 'closing');
  assert.equal((await status()).body.serviceAt, null);
  assert.equal(transport.resources.size, 0);
  again();
  assert.equal((await retire()).retired, true);
  assert.equal(deletes(), 1);
  assert.equal((await status()).body.service, 'retired');
});
test('an accepted delete with a resource still visible remains unverified', async (t) => {
  const { s, entry, retire, status, transport, deletes } = await closed(t, { keepDeleted: true });
  await assert.rejects(retire);
  assert.equal(deletes(), 1);
  assert.equal(s.ledger.lookup(entry.subject).status, 'closing');
  assert.equal(transport.resources.size, 1);
  assert.equal((await status()).body.service, 'blocked');
});
