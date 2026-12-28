import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { privateServices, verifiedClient, pairedClient } from './route-harness.mjs';
import { provisionOwner } from './provision-harness.mjs';

async function enroll(t, s, channel) {
  const entry = await verifiedClient(s, channel);
  assert.equal((await entry.start()).body.status, 'pending');
  const runtime = await provisionOwner(t, s, entry.subject);
  const offer = await entry.status();
  assert.equal(offer.body.status, 'ready');
  const client = pairedClient(s, entry, await entry.pair(offer.body.pairingToken));
  assert.equal((await client.send('state')).body.setup, null);
  const capture = (path, fields, method, clientEventId = randomUUID()) =>
    client.send(path, {
      method,
      headers: { 'idempotency-key': clientEventId },
      body: {
        clientEventId,
        timeZone: 'Pacific/Kiritimati',
        origin: channel,
        occurredAt: new Date().toISOString(),
        ...fields,
      },
    });
  const setup = await capture('profile/setup', { declineSharing: true }, 'PUT');
  assert.equal(setup.status, 200);
  assert.equal(setup.body.setup.goal, null);
  assert.equal(setup.body.consents.length, 7);
  assert.ok(setup.body.consents.every((x) => x.permission === 'declined' && !x.enabled));
  assert.deepEqual((await client.send('history')).body.items, []);
  return { entry, client, capture, ...runtime };
}
test('fresh allocation through the worker and compiled owner survives cold restart, recovered sessions and another empty account', async (t) => {
  const s = await privateServices(t);
  const a = await enroll(t, s, 'ios');
  const note = randomUUID();
  const occurredAt = new Date().toISOString();
  const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Kiritimati' }).format(
    new Date(occurredAt),
  );
  const event = randomUUID();
  const fields = { free_text: note, pain_level: 2, occurredAt };
  const save = await a.capture('logs', fields, 'POST', event);
  assert.equal(save.status, 200);
  const { receipt, log } = save.body;
  assert.equal(receipt.entryId, log.id);
  assert.equal(receipt.clientEventId, event);
  assert.equal(receipt.replayed, false);
  assert.equal(log.log_date, localDate);
  await a.coldWake();
  for (const channel of ['android', 'web']) {
    const reconnect = await verifiedClient(s, channel, 'reconnect', a.entry.user);
    const found = await reconnect.start();
    assert.equal(found.body.status, 'ready');
    const fresh = pairedClient(s, reconnect, await reconnect.pair(found.body.pairingToken));
    assert.notEqual(fresh.id, a.client.id);
    assert.equal(fresh.headers['x-herspace-scope'], a.row.environment);
    const state = (await fresh.send('state')).body;
    assert.equal(state.consents.filter((x) => x.permission === 'declined' && !x.enabled).length, 7);
    const restored = (await fresh.send('history/log/' + log.id)).body;
    assert.deepEqual(
      [
        restored.id,
        restored.value.free_text,
        restored.origin,
        restored.localDate,
        restored.timeZone,
        restored.occurredAt,
        restored.receivedAt,
        restored.revision,
      ],
      [
        log.id,
        note,
        'ios',
        localDate,
        'Pacific/Kiritimati',
        occurredAt,
        receipt.receivedAt,
        receipt.revision,
      ],
    );
  }
  assert.deepEqual((await a.capture('logs', fields, 'POST', event)).body.receipt, {
    ...receipt,
    replayed: true,
  });
  const b = await enroll(t, s, 'web');
  assert.notEqual(a.row.environment, b.row.environment);
  assert.equal((await b.client.send('history/log/' + log.id)).status, 404);
  assert.deepEqual((await b.client.send('history')).body.items, []);
  assert.deepEqual(
    (await a.client.send('history')).body.items.map((x) => x.id),
    [log.id],
  );
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM allocations').get().n, 2);
});
