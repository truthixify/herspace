import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { privateServices } from './route-harness.mjs';
import { DatabaseSync } from 'node:sqlite';
test('live process, unavailable services, private activity and stripped traces on all client channels', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const other = await s.account();
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  t.after(() => db.close());
  const op = randomUUID();
  const ref = randomUUID();
  const time = new Date().toISOString();
  db.prepare(
    "INSERT INTO connector_traces VALUES(?,'box','POST',?,403,15,'blocked_by_gateway',?,?)",
  ).run(
    randomUUID(),
    'box/private-connection/2.0/files/private-name?secret=value',
    'private-note',
    time,
  );
  assert.equal((await s.perform('/api/sprite/inspect')).status, 401);
  for (const channel of ['web', 'ios', 'android']) {
    const device = a.client(channel);
    const inspection = await device.send('sprite/inspect');
    assert.equal(inspection.status, 200);
    const { mode, services, connector_traces } = inspection.body;
    assert.equal(mode, 'live');
    assert.equal(services.length, 7);
    assert.ok(
      services.every(
        (x) =>
          x.availability === 'unavailable' &&
          x.permission === 'undecided' &&
          !x.enabled &&
          !x.latestJob,
      ),
    );
    assert.equal(connector_traces[0].outcome, 'error');
    assert.doesNotMatch(
      JSON.stringify(inspection.body),
      /private-name|private-note|secret=value|private-connection|connectionId|blocked_by_gateway|access_token|cookie|gatewayBaseUrl/,
    );
    assert.equal((await device.send('operations/' + op)).status, 404);
  }
  const denied = await a.web.send('consents/box', {
    method: 'PUT',
    body: { granted: false, version: 1 },
  });
  assert.equal(denied.status, 200);
  const box = denied.body.consents.find((c) => c.purpose === 'box');
  assert.equal(box.permission, 'declined');
  assert.equal(box.enabled, false);
  assert.equal(box.availability, 'unavailable');
  assert.equal(box.latestJob, null);
  const decision = db
    .prepare("SELECT id,destination FROM consent_events WHERE purpose='box'")
    .get();
  db.prepare(
    `INSERT INTO provider_requests VALUES(?,?,'owner',?,'box','Box',?,1,?,?,NULL,'sending')`,
  ).run(op, ref, decision.id, decision.destination, time, time);
  for (const channel of ['web', 'ios', 'android']) {
    const detail = await a.client(channel).send('operations/' + op);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.operation.destinationState, 'unknown');
    assert.equal(detail.body.operation.currentGrant, false);
    assert.equal(detail.body.operation.reference, ref);
    assert.equal(detail.body.operation.affectedRecord, null);
    assert.ok(!JSON.stringify(detail.body).includes(decision.destination));
    assert.equal((await other.client(channel).send('operations/' + op)).status, 404);
  }
  assert.equal((await s.perform('/api/operations/' + op)).status, 401);
  assert.equal((await a.web.send('operations/' + op + '?other=1')).status, 404);
});
