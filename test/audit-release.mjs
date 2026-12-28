import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { privateServices } from './route-harness.mjs';
import { withPartners, qualify } from './partner-harness.mjs';
import { secret } from './identity-harness.mjs';
import { stamp } from '../src/connectors/assignment.ts';

async function auditOwner(t) {
  const s = await privateServices(t);
  s.config.WORKOS_AUDIT_STREAM_SECRET = secret();
  s.config.WORKOS_AUDIT_STREAM_SOURCE = 'isolated';
  const a = await s.account();
  const partner = await withPartners(s, a);
  const { settings, roles, decisions, decide, write } = partner;
  const audit = roles.find((r) => r.role === 'workos');
  const path = '/v1/gateway/custom_api/' + audit.connection + '/audit_logs/events';
  const install = (response = { status: 201, body: { success: true } }) =>
    write(roles, { [path]: response });
  install();
  assert.equal((await qualify(s, [settings])).issues, 0);
  const setup = await a.web.captured(
    'profile/setup',
    { displayName: randomUUID() },
    randomUUID(),
    'PUT',
  );
  assert.equal(setup.status, 200);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  t.after(() => db.close());
  const current = async () => (await decisions()).find((c) => c.purpose === 'audit');
  const allow = async (granted = true) =>
    assert.equal((await decide(await current(), granted)).status, 200);
  const generate = async () => {
    const saved = await a.web.send('vault/visit-brief', {
      method: 'POST',
      body: { saveToBox: false },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.destination, 'local');
    return saved.body.record;
  };
  const post = (body, key = s.config.WORKOS_AUDIT_STREAM_SECRET, navigation = true) =>
    s.perform('/api/integrations/workos/audit', {
      navigation,
      body,
      headers: { authorization: 'Bearer ' + key },
    });
  const state = () => db.prepare('SELECT * FROM audit_events ORDER BY rowid DESC LIMIT 1').get();
  const settled = async () => {
    const start = Date.now();
    while (state()?.status === 'sending' && Date.now() - start < 2500) await wait(10);
    return state();
  };
  return {
    s,
    a,
    ...partner,
    allow,
    current,
    db,
    state,
    settled,
    generate,
    install,
    post,
    path,
    audit,
  };
}

test('a real signed owner action and an independently authenticated stream must agree before confirmation', async (t) => {
  const h = await auditOwner(t);
  const { s, a, allow, requests, current, post, path, generate, settled, db } = h;
  assert.equal((await current()).enabled, false);
  await generate();
  assert.deepEqual(requests(), []);
  await allow();
  const text = randomUUID();
  assert.equal((await a.web.captured('logs', { free_text: text })).status, 200);
  const record = await generate();
  assert.equal((await settled()).status, 'accepted');
  const [sent] = requests();
  assert.equal(requests().length, 1);
  assert.equal(sent.method, 'POST');
  assert.equal(sent.path, path);
  const { organization_id, event } = sent.body;
  const { id } = event.targets[0];
  assert.equal(id, sent.headers['idempotency-key']);
  assert.equal(organization_id, s.config.WORKOS_ORG_ID);
  assert.deepEqual(event, {
    action: 'resource.created',
    version: 1,
    occurred_at: h.state().occurred_at,
    actor: { type: 'user', id: stamp(['audit', a.row.owner, organization_id]) },
    targets: [{ type: 'resource', id }],
    context: { location: 'ord' },
  });
  const raw = JSON.stringify(sent.body);
  for (const p of [
    text,
    record.id,
    record.filename,
    a.user,
    a.row.environment,
    a.row.owner,
    s.config.WORKOS_AUDIT_STREAM_SECRET,
  ])
    assert.ok(!raw.includes(p));
  assert.doesNotMatch(raw, /mode|pregnan|symptom|diagnos|transcript|visit|brief|\b127\./i);
  const operation = () => a.web.send('operations/' + id);
  assert.equal((await operation()).body.operation.destinationState, 'accepted');
  const delivery = {
    source: 'isolated',
    timestamp: new Date().toISOString(),
    event: { ...event, id: randomUUID() },
  };
  assert.equal((await post([delivery], secret())).status, 403);
  assert.equal((await post([delivery], undefined, false)).status, 403);
  assert.equal((await post([{ ...delivery, source: 'another' }])).status, 403);
  assert.equal((await post([{ ...delivery, organization_id: 'org_other' }])).status, 403);
  const second = await s.account();
  for (const change of [
    { actor: { type: 'user', id: stamp(['audit', second.row.owner, organization_id]) } },
    { occurred_at: new Date(Date.parse(event.occurred_at) + 1).toISOString() },
    { targets: [{ type: 'resource', id: randomUUID() }] },
    { action: 'resource.saved' },
    { context: { location: 'iad' } },
    { metadata: { text } },
  ]) {
    const response = await post([{ ...delivery, event: { ...delivery.event, ...change } }]);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { matched: 0, ignored: 1 });
    assert.equal(h.state().status, 'accepted');
  }
  const result = await post([delivery]);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { matched: 1, ignored: 0 });
  const persisted = h.state();
  assert.equal(persisted.provider_digest, stamp([organization_id, delivery.event.id]));
  assert.equal(persisted.status, 'confirmed');
  assert.equal((await operation()).body.operation.destinationState, 'confirmed');
  assert.equal((await current()).latestJob.destinationState, 'confirmed');
  assert.equal((await post([delivery])).body.matched, 1);
  assert.equal(persisted.confirmed_at, h.state().confirmed_at);
  assert.equal(
    (await post([{ ...delivery, event: { ...delivery.event, id: randomUUID() } }])).body.matched,
    0,
  );
  assert.equal(db.prepare('SELECT COUNT(*) n FROM audit_events').get().n, 1);
  assert.equal(requests().length, 1);
  assert.equal((await second.web.send('operations/' + id)).status, 404);
  await allow(false);
  await generate();
  assert.equal((await current()).enabled, false);
  assert.equal((await a.web.send('session')).body.authenticated, true);
  assert.equal((await a.web.send('state')).status, 200);
  assert.equal(requests().length, 1);
  assert.equal((await post([delivery])).body.matched, 0);
});
test('urgent interactions, entry text and changes of mode never become optional audit traffic', async (t) => {
  const { a, allow, requests, state } = await auditOwner(t);
  await allow();
  const initial = await a.web.captured('logs', { free_text: 'I have chest pain', pain_level: 7 });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.safetyLevel, 'urgent');
  const turn = await a.web.send('companion/chat', {
    method: 'POST',
    body: { text: 'I fainted and have severe sudden abdominal pain' },
  });
  assert.equal(turn.status, 200);
  assert.equal(turn.body.safety.level, 'urgent');
  assert.equal((await a.web.captured('logs', { free_text: randomUUID() })).status, 200);
  assert.equal(
    (await a.web.send('profile', { method: 'PATCH', body: { mode: 'pregnancy' } })).status,
    409,
  );
  const episode = await a.web.captured('pregnancies', {});
  assert.equal(episode.status, 200);
  assert.equal(episode.body.trackingStatus, 'undated');
  assert.equal((await a.web.send('state')).body.profile.mode, 'pregnancy');
  assert.equal(state(), undefined);
  assert.deepEqual(requests(), []);
});
test('a rejected or ambiguous provider response cannot undo local work or claim delivery', async (t) => {
  const { s, settings, audit, allow, requests, generate, settled, install, a } =
    await auditOwner(t);
  await allow();
  for (const [response, status] of [
    [{ status: 403 }, 'failed'],
    [{ status: 201, body: {} }, 'unknown'],
    [{ status: 202, body: { success: false } }, 'failed'],
    [{ status: 503 }, 'unknown'],
  ]) {
    install(response);
    await generate();
    const result = await settled();
    assert.equal(result.status, status);
    assert.equal(result.confirmed_at, null);
    assert.notEqual(
      (await a.web.send('operations/' + result.reference)).body.operation.destinationState,
      'confirmed',
    );
  }
  assert.equal(requests().length, 4);
  audit.actions = ['resource.saved'];
  audit.version++;
  await qualify(s, [settings]);
  await allow();
  await generate();
  assert.equal(requests().length, 4);
});

test('a missing service region leaves optional audit unavailable and never blocks ordinary use', async (t) => {
  const { a, current, requests, allow, generate } = await auditOwner(t);
  await allow();
  await a.service.stop();
  delete a.service.env.SPRITE_REGION;
  await a.service.start();
  assert.equal((await current()).availability, 'unavailable');
  assert.equal((await current()).enabled, false);
  await generate();
  assert.deepEqual(requests(), []);
  assert.equal((await a.web.send('session')).body.authenticated, true);
});
test('a receipt can reconcile an uncertain send after an owner restart without a second transfer', async (t) => {
  const { a, install, post, requests, allow, generate, settled } = await auditOwner(t);
  install({ status: 503 });
  await allow();
  await generate();
  const entry = await settled();
  assert.equal(entry.status, 'unknown');
  await a.service.stop();
  await a.service.start();
  const sent = requests()[0];
  const row = {
    source: 'isolated',
    timestamp: new Date().toISOString(),
    event: { ...sent.body.event, id: randomUUID() },
  };
  assert.equal((await post([row, { ...row, source: 'mismatch' }])).status, 403);
  assert.equal((await settled()).status, 'unknown');
  assert.equal((await post([row])).body.matched, 1);
  assert.equal((await settled()).status, 'confirmed');
  assert.equal(requests().length, 1);
  assert.equal(
    (await a.web.send('operations/' + entry.reference)).body.operation.destinationState,
    'confirmed',
  );
});
