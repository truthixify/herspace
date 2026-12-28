import { library } from './box-harness.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateServices } from './route-harness.mjs';
import { qualify, withPartners, rolesFor, directoryFor, grants } from './partner-harness.mjs';
test('only the assigned runtime can see or approve a reviewed, currently accessible route', async (t) => {
  const s = await privateServices(t);
  const a = await s.account(),
    b = await s.account();
  const { settings, requests, decisions, roles, decide } = await withPartners(s, a);
  const report = await qualify(s, [settings]);
  assert.equal(report.issues, 0);
  assert.ok(!JSON.stringify(report).includes(roles[0].connection));
  const consents = await decisions();
  assert.equal(consents.length, 7);
  for (const c of consents) {
    assert.equal(c.availability, 'configured', c.purpose);
    assert.equal(c.permission, 'undecided');
    assert.ok(!c.enabled);
    assert.ok(c.approval && c.detail && c.checkedAt);
  }
  assert.equal(consents.find((c) => c.purpose === 'model').recipient, 'OpenAI');
  for (const channel of ['web', 'ios', 'android']) {
    const checks = (await b.client(channel).send('consents')).body.consents;
    assert.equal(checks.length, 7);
    assert.ok(checks.every((c) => !c.approval && !c.enabled && !c.configured));
  }
  assert.doesNotMatch(
    JSON.stringify(consents),
    /conn_|connectionUpdated|environment|provider_account/,
  );
  for (const c of consents) {
    assert.equal(
      (
        await a.web.send('consents/' + c.purpose, {
          method: 'PUT',
          body: { version: c.version, granted: true },
        })
      ).status,
      409,
    );
    assert.equal((await decide(c)).status, 200);
  }
  assert.ok((await decisions()).every((c) => c.enabled));
  assert.deepEqual(requests(), []);
  await a.service.stop();
  await a.service.start();
  assert.ok((await decisions()).every((c) => c.enabled));
  const wrong = grants(b.row, [roles[0]]);
  assert.equal((await qualify(s, [wrong])).issues, 1);
  assert.ok((await decisions()).every((c) => !c.enabled));
  assert.ok((await b.web.send('consents')).body.consents.every((c) => !c.configured));
});
test('a new model or memory destination invalidates previous approvals and does not move accepted work', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const { settings, write, requests, roles, decisions, decide } = await withPartners(s, a);
  assert.equal((await qualify(s, [settings])).issues, 0);
  const original = await decisions();
  for (const purpose of ['model', 'document-model', 'memory', 'document-memory']) {
    assert.equal((await decide(original.find((c) => c.purpose === purpose))).status, 200);
  }
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  t.after(() => db.close());
  const id = db.prepare("SELECT id FROM consent_events WHERE purpose='memory'").get().id;
  db.prepare(
    "INSERT INTO provider_jobs(profile_id,source_id,revision,destination,grant_id,status,operation_id,support_reference) VALUES('owner',?,1,'memory',?,'pending',?,?)",
  ).run(randomUUID(), id, randomUUID(), randomUUID());
  const prior = structuredClone(settings);
  const memory = roles.find((r) => r.role === 'pinecone');
  const model = roles.find((r) => r.role === 'llm');
  memory.connection = 'conn_' + randomUUID();
  model.provider = 'anthropic';
  model.model = 'changed-model';
  write();
  assert.equal((await qualify(s, [settings])).issues, 1);
  assert.ok((await decisions()).filter((c) => c.requires).every((c) => !c.enabled));
  model.version++;
  memory.version++;
  assert.equal((await qualify(s, [settings])).issues, 0);
  const current = await decisions();
  const changed = ['model', 'memory', 'document-model', 'document-memory'];
  for (const purpose of changed) {
    const item = current.find((r) => r.purpose === purpose);
    const stale = original.find((r) => r.purpose === purpose);
    assert.equal(item.reviewRequired, true);
    assert.equal(item.enabled, false);
    assert.notEqual(item.approval, stale.approval);
    assert.equal((await decide({ ...stale, version: item.version })).status, 409);
  }
  assert.equal(current.find((r) => r.purpose === 'model').recipient, 'Anthropic');
  assert.equal((await decide(current.find((c) => c.purpose === 'memory'))).status, 200);
  assert.equal(db.prepare('SELECT status FROM provider_jobs').get().status, 'cancelled');
  assert.equal(db.prepare('SELECT grant_id FROM provider_jobs').get().grant_id, id);
  assert.deepEqual(requests(), []);
  assert.equal((await qualify(s, [prior])).issues, 1);
  assert.equal((await decisions()).find((c) => c.purpose === 'memory').enabled, false);
});
test('control plane scope, organization, endpoint and runtime restrictions fail independently', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const { settings, roles, write, decisions } = await withPartners(s, a);
  const audit = roles.find((r) => r.role === 'workos');
  const box = roles.find((r) => r.role === 'box');
  const cases = [
    [box, 'box', (c) => (c.provider_account_id = '10003')],
    [box, 'box', (c) => (c.scopes = 'root_readwrite,admin')],
    [box, 'box', (c) => (c.sprite_count = 2)],
    [box, 'box', (c) => (c.access_policy.allow_all = true)],
    [box, 'box', (c) => (c.access_policy.sprite_labels = ['herspace-owner'])],
    [box, 'box', (c) => (c.access_policy.allowed_endpoints = ['/*'])],
    [audit, 'audit', (c) => (c.provider_info.base_api_url = 'https://api.workos.com.invalid')],
    [audit, 'audit', (c) => (c.needs_reauth = true)],
    [audit, 'audit', (c) => (c.updated_at = new Date().toISOString())],
  ];
  for (const [role, purpose, alter] of cases) {
    const directory = directoryFor(settings);
    alter(directory.find((c) => c.id === role.connection));
    assert.equal((await qualify(s, [settings], directory)).issues, 1);
    const result = await decisions();
    assert.equal(result.find((c) => c.purpose === purpose).configured, false);
    assert.equal(result.find((c) => c.purpose === 'voice').configured, true);
  }
  const available = roles.filter((r) => r.role !== 'deepgram');
  write(available, {}, [roles.find((r) => r.role === 'deepgram')]);
  audit.organization = 'org_other';
  audit.version++;
  assert.equal((await qualify(s, [settings])).issues, 0);
  const checked = await decisions();
  assert.ok(!checked.find((c) => c.purpose === 'voice').configured);
  assert.ok(!checked.find((c) => c.purpose === 'audit').configured);
  assert.ok(checked.find((c) => c.purpose === 'box').configured);
  const other = rolesFor(s)[0];
  await assert.rejects(qualify(s, [settings, grants(a.row, [other])]));
});
test('an unavailable or reassigned connector list prevents the very next content request', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const { settings, decisions, decide, requests, roles, write } = await withPartners(s, a);
  await qualify(s, [settings]);
  const box = (await decisions()).find((c) => c.purpose === 'box');
  assert.equal((await decide(box)).status, 200);
  write(roles.filter((r) => r.role !== 'box'));
  const sync = await a.web.send('vault/sync', { method: 'POST', body: {} });
  assert.equal(sync.status, 403);
  assert.deepEqual(requests(), []);
  assert.ok(!(await decisions()).find((c) => c.purpose === 'box').enabled);
});

test('a fresh, scoped review permits the approved path and parallel reads without exposing provider credentials', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const { settings, write, requests, roles, decide, decisions } = await withPartners(s, a);
  await qualify(s, [settings]);
  const first = await Promise.all([decisions(), decisions(), decisions()]);
  assert.ok(first.every((list) => list.every((c) => c.configured && !c.enabled)));
  const box = first[0].find((c) => c.purpose === 'box');
  assert.equal((await decide(box)).status, 200);
  const route = roles.find((r) => r.role === 'box');
  const path = '/v1/gateway/box/' + route.connection + '/2.0/folders/';
  const { raw } = library(route);
  write(roles, raw);
  const firstView = await a.web.send('vault/sync', { body: {} });
  assert.equal(firstView.status, 200);
  assert.equal(firstView.body.selected, null);
  const approve = await a.web.send('vault/folders', {
    body: { action: 'use', ...firstView.body.folders, revision: firstView.body.revision },
  });
  assert.equal(approve.status, 200);
  const offset = requests().length;
  const sync = await a.web.send('vault/sync', { method: 'POST', body: {} });
  assert.equal(sync.status, 200);
  assert.equal(sync.body.count, 0);
  assert.deepEqual(
    requests()
      .slice(offset)
      .filter((r) => r.path.endsWith('/items'))
      .map((r) => r.path),
    ['0', '21', '21', '22', '23'].map((id) => path + id + '/items'),
  );
  assert.ok(requests().every((r) => r.method === 'GET' && !r.body));
  assert.equal((await a.web.send('sprite/inspect')).body.configuredConnectors.length, 5);
  await decide(box, false);
  assert.equal((await a.web.send('vault/sync', { method: 'POST', body: {} })).status, 403);
  const lookup = ['0/items', '21', '21/items', '22', '21/items', '23'];
  assert.deepEqual(
    requests().map((r) => r.path),
    [...lookup, ...lookup, ...lookup, '21', '22', '22/items', '21', '23', '23/items'].map(
      (id) => path + id,
    ),
  );
  assert.equal(requests().length - offset, 12);
});

test('connection manifests check privacy, reviewed scopes, downstream pinning and status without accepting secrets', async (t) => {
  const { writeFileSync, chmodSync, symlinkSync } = await import('node:fs');
  const { readManifest } = await import('../src/provisioning/connections.ts');
  const { gatewayConnections, OwnerProviders } = await import('../src/personal/providers.ts');
  const { endpoints, connectorKey } = await import('../src/connectors/assignment.ts');
  const { loadConfig } = await import('../src/config.ts');
  const s = await privateServices(t);
  const a = await s.account();
  const roles = rolesFor(s);
  const model = roles.find((r) => r.role === 'llm');
  const item = grants(a.row, roles);
  const content = { organization: s.settings.HERSPACE_SPRITES_ORG, assignments: [item] };
  const path = a.service.env.HERSPACE_DB_PATH + '.processors';
  const save = () => writeFileSync(path, JSON.stringify(content), { mode: 0o600 });
  save();
  assert.deepEqual(readManifest(path), content);
  chmodSync(path, 0o644);
  assert.throws(() => readManifest(path));
  chmodSync(path, 0o600);
  symlinkSync(path, path + '.link');
  assert.throws(() => readManifest(path + '.link'));
  save();
  model.apiKey = 'forbidden';
  save();
  assert.throws(() => readManifest(path));
  delete model.apiKey;
  model.provider = 'openrouter';
  model.model = 'reviewed/model';
  save();
  assert.throws(() => readManifest(path));
  model.downstream = 'explicit';
  save();
  assert.deepEqual(readManifest(path), content);
  const directory = () => roles.map((r) => ({ id: r.connection, provider: connectorKey(r) }));
  const env = {
    HERSPACE_CONNECTOR_MODE: 'live',
    HERSPACE_SURFACE: 'personal',
    HERSPACE_DEMO_MODE: 'false',
  };
  const cfg = loadConfig(env);
  const calls = [];
  const beforeRegion = process.env.SPRITE_REGION;
  process.env.SPRITE_REGION = 'ord';
  t.after(() => {
    if (beforeRegion === undefined) delete process.env.SPRITE_REGION;
    else process.env.SPRITE_REGION = beforeRegion;
  });
  const owner = new OwnerProviders(a.service.binding, cfg, async (value, init) => {
    assert.equal(init.redirect, 'error');
    calls.push(value);
    return Response.json({ connections: directory() });
  });
  const receipt = {
    observed: Date.now(),
    until: Date.now() + 60000,
    assignment: item,
    sequence: 1,
  };
  await owner.apply({ receipt }, () => true);
  assert.equal(cfg.HERSPACE_LLM_DOWNSTREAM, 'explicit');
  for (const r of roles) {
    const path = endpoints(r, a.row.environment)[0];
    const check = await owner.check(r.role, connectorKey(r), r.connection, path);
    check();
    await assert.rejects(owner.check(r.role, connectorKey(r), r.connection, '/admin'));
    await assert.rejects(owner.check(r.role, 'different', r.connection, path));
    await assert.rejects(owner.check(r.role, connectorKey(r), 'other', path));
  }
  assert.equal(calls.length, roles.length + 1);
  assert.ok(calls.every((c) => c === 'http://sprite.internal/v1/gateway/list'));
  const finish = await owner.check(
    'llm',
    'openrouter',
    model.connection,
    '/api/v1/chat/completions',
  );
  const next = structuredClone(receipt);
  next.sequence++;
  next.assignment.roles.find((r) => r.role === 'llm').downstream = 'different';
  await owner.apply({ receipt: next }, () => true);
  assert.throws(finish);
  await assert.rejects(owner.apply({ receipt }, () => true));
  await assert.rejects(
    owner.apply(
      { receipt: { ...next, sequence: 3, assignment: { ...item, owner: randomUUID() } } },
      () => true,
    ),
  );
  await assert.rejects(
    owner.apply(
      { receipt: { ...next, sequence: 3, observed: Date.now() - 500, until: Date.now() - 1 } },
      () => true,
    ),
  );
  await assert.rejects(
    gatewayConnections(async () =>
      Response.json({
        connections: [
          { id: 'a', provider: 'box', gateway_base_url: 'http://sprite.internal/v1/gateway/box/b' },
        ],
      }),
    ),
  );
  await assert.rejects(gatewayConnections(async () => new Response(' '.repeat(1048577))));
  assert.equal(
    (
      await gatewayConnections(async () =>
        Response.json({ connections: [], available: directory(), restricted: directory() }),
      )
    ).size,
    0,
  );
});
