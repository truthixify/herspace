import {
  manifest,
  reconcileConnections,
  boxProviderAccount,
} from '../src/provisioning/connections.ts';
import { boxAccount, library } from './box-harness.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { reviewedRoute, stamp } from '../src/connectors/assignment.ts';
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
function renewReviews(roles) {
  for (const role of roles) {
    role.version++;
    role.review = randomUUID();
    role.approvedAt = new Date().toISOString();
    role.expiresAt = new Date(Date.now() + 48 * 3600000).toISOString();
    role.connectionUpdated = new Date(Date.now() - 100).toISOString();
  }
}
test('verified renewals preserve the same grants through a restart but never restore a decline', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const { settings, roles, decisions, decide, requests } = await withPartners(s, a);
  await qualify(s, [settings]);
  for (const item of await decisions())
    assert.equal((await decide(item, item.purpose !== 'audit')).status, 200);
  const before = await decisions();
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  t.after(() => db.close());
  const saved = () => db.prepare('SELECT * FROM consent_events ORDER BY id').all();
  const history = saved();
  await a.service.stop();
  renewReviews(roles);
  await a.service.start();
  const inventory = directoryFor(settings);
  inventory.forEach((row) => {
    row.needs_reauth = true;
  });
  await qualify(s, [settings], inventory);
  assert.ok((await decisions()).every((item) => !item.enabled && !item.reviewRequired));
  assert.equal((await qualify(s, [settings])).issues, 0);
  const renewed = await decisions();
  for (const item of renewed) {
    const original = before.find((row) => row.purpose === item.purpose);
    assert.equal(item.version, original.version + 1);
    assert.equal(item.approval, original.approval);
    assert.equal(item.grantedAt, original.grantedAt);
    assert.equal(item.reviewRequired, false);
    assert.equal(item.permission, item.purpose === 'audit' ? 'declined' : 'allowed');
    assert.equal(item.enabled, item.purpose !== 'audit');
  }
  assert.deepEqual(saved(), history);
  const current = renewed.find((item) => item.purpose === 'model');
  assert.equal((await decide(current, false)).status, 200);
  renewReviews(roles);
  await qualify(s, [settings]);
  const after = await decisions();
  assert.equal(after.find((item) => item.purpose === 'model').permission, 'withdrawn');
  assert.equal(after.find((item) => item.purpose === 'document-model').permission, 'withdrawn');
  assert.equal((await decide({ ...current, version: current.version + 1 })).status, 409);
  assert.deepEqual(requests(), []);
});

test('an open review survives only an identical renewal and an old decline cannot withdraw a newer approval', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const { settings, roles, decisions, decide, requests } = await withPartners(s, a);
  await qualify(s, [settings]);
  const model = async () => (await decisions()).find((item) => item.purpose === 'model');
  const open = await model();
  assert.equal(open.permission, 'undecided');
  const initialDecline = () =>
    a.web.send('consents/model', {
      method: 'PUT',
      body: {
        version: open.version,
        approval: open.approval,
        granted: false,
        onlyIfUndecided: true,
      },
    });
  renewReviews(roles);
  await qualify(s, [settings]);
  assert.equal((await model()).introduction, open.introduction);
  assert.equal((await decide({ ...open, approval: undefined })).status, 409);
  assert.equal((await decide(open)).status, 200);
  assert.equal((await initialDecline()).status, 409);
  assert.equal((await model()).enabled, true);
  roles.find((r) => r.role === 'llm').retention += ' New retention policy.';
  renewReviews(roles);
  await qualify(s, [settings]);
  const changed = await model();
  assert.equal(changed.enabled, false);
  assert.equal(changed.reviewRequired, true);
  assert.notEqual(changed.introduction, open.introduction);
  assert.equal((await decide(open)).status, 409);
  assert.deepEqual(requests(), []);
});

test('pre-upgrade choices require an exact reconstructed review, original disclosure and latest grant', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const { settings, roles, decisions, decide, requests } = await withPartners(s, a);
  await qualify(s, [settings]);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH);
  t.after(() => db.close());
  const previous = [];
  for (const item of await decisions()) {
    if (item.requires || item.purpose === 'audit') continue;
    const r = reviewedRoute.parse(roles.find((role) => role.role === item.provider));
    const { role, review, version, connectionUpdated, approvedAt, expiresAt } = r;
    previous.push({ role, review, version, connectionUpdated, approvedAt, expiresAt });
    const destination = stamp([
      settings.environment,
      role,
      item.recipient,
      r.connection,
      r.account,
      stamp([settings.job, settings.sprite, r]),
      item.detail,
      item.purpose,
      r.retention,
      r.removal,
      item.fields,
      version,
    ]);
    const { title, recipient, detail, fields, retention, removal, decline } = item;
    const terms = { title, recipient, detail, fields, retention, removal, decline };
    if (role === 'box') terms.decline = 'Different historical disclosure.';
    db.prepare(
      "INSERT INTO consent_events(profile_id,purpose,version,granted,destination,effective_at,terms_json) VALUES('owner',?,1,1,?,?,?)",
    ).run(item.purpose, destination, new Date().toISOString(), JSON.stringify(terms));
  }
  const saved = () => db.prepare('SELECT * FROM consent_events ORDER BY id').all();
  const history = saved();
  renewReviews(roles);
  renewReviews(roles);
  await qualify(s, [settings]);
  assert.ok(
    (await decisions())
      .filter((item) => item.grantedAt)
      .every((item) => item.reviewRequired && !item.enabled),
  );
  settings.previousReviews = previous.map((row) => ({ ...row, review: randomUUID() }));
  await qualify(s, [settings]);
  assert.ok((await decisions()).every((item) => !item.enabled));
  settings.previousReviews = previous;
  await qualify(s, [settings]);
  const now = await decisions();
  for (const item of now) {
    const matches = ['model', 'voice', 'memory'].includes(item.purpose);
    assert.equal(item.enabled, matches, item.purpose);
    assert.equal(item.reviewRequired, item.purpose === 'box');
  }
  assert.deepEqual(saved(), history);
  assert.doesNotMatch(JSON.stringify(now), /previousReviews|commitment|connectionUpdated/);
  assert.equal(
    (
      await decide(
        now.find((item) => item.purpose === 'voice'),
        false,
      )
    ).status,
    200,
  );
  roles.find((r) => r.role === 'llm').model = 'other-model';
  roles.find((r) => r.role === 'pinecone').index = 'other-index';
  renewReviews(roles);
  await qualify(s, [settings]);
  const changed = await decisions();
  assert.ok(changed.every((item) => !item.enabled));
  assert.equal(changed.find((item) => item.purpose === 'voice').permission, 'withdrawn');
  for (const purpose of ['model', 'memory'])
    assert.equal(changed.find((item) => item.purpose === purpose).permission, 'review');
  assert.deepEqual(requests(), []);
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
test('repeated verified Box rotations keep the approved account, folder and original decision across restart', async (t) => {
  const { s, a, p, choose, sync } = await boxAccount(t);
  const { selected } = await choose();
  const consent = async () => (await p.decisions()).find((item) => item.purpose === 'box');
  const before = await consent();
  assert.ok(before.enabled && selected.briefs);
  const rows = directoryFor(p.settings);
  const box = rows.find((c) => c.provider === 'box');
  box.provider_account_id = 'box_' + box.provider_account_id;
  box.inserted_at = new Date(Date.parse(box.updated_at) - 5000).toISOString();
  const first = new Date(Date.now() - 1000).toISOString();
  const second = new Date(Date.now() - 500).toISOString();
  const check = async (updated, issues) => {
    box.updated_at = updated;
    assert.equal((await qualify(s, [p.settings], rows)).issues, issues);
  };
  // A deployment can have a reviewed binding from before the first timestamp observation.
  s.ledger.db.prepare('DELETE FROM box_observations WHERE job=?').run(a.row.job);
  await check(first, 0);
  assert.deepEqual((await sync()).body.selected, selected);
  await a.service.stop();
  await a.service.start();
  await check(second, 0);
  await check(second, 0);
  const after = await consent();
  assert.ok(after.enabled && !after.reviewRequired);
  assert.equal(after.grantedAt, before.grantedAt);
  assert.equal(after.version, before.version);
  assert.equal(after.approval, before.approval);
  assert.deepEqual((await sync()).body.selected, selected);
  await check(first, 1);
  assert.equal((await consent()).configured, false);
  await check(second, 0);
  assert.equal((await p.decide(after, false)).status, 200);
  await check(new Date().toISOString(), 0);
  assert.equal((await consent()).enabled, false);
  assert.equal((await sync()).status, 403);
});

test('a changed Box timestamp cannot create a binding or cover a different, revoked or expired grant', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const settings = grants(
    a.row,
    rolesFor(s).filter((r) => r.role === 'box'),
  );
  const [role] = settings.roles;
  const [box] = directoryFor(settings);
  box.inserted_at = new Date(Date.parse(box.updated_at) - 10000).toISOString();
  const renewal = { ...box, updated_at: new Date(Date.now() - 100).toISOString() };
  const blocked = async (item, route = role) => {
    const review = { ...settings, roles: [route] };
    const report = await qualify(s, [review], [item]);
    assert.equal(report.issues, 1);
    assert.deepEqual(report.reports[0].roles, []);
  };
  await blocked(renewal);
  assert.equal((await qualify(s, [settings], [box])).issues, 0);
  for (const delta of [
    { needs_reauth: true },
    { provider_account_id: 'box_9003' },
    { id: 'conn_' + randomUUID() },
    { connection_type: 'api_key' },
    { scopes: 'root_readwrite,admin' },
    { sprite_count: 2 },
    { updated_at: new Date(Date.now() + 60000).toISOString() },
    { inserted_at: new Date(Date.parse(box.inserted_at) - 1000).toISOString() },
    { inserted_at: undefined },
    {
      access_policy: {
        ...box.access_policy,
        sprite_labels: [...box.access_policy.sprite_labels, 'herspace-owner'],
      },
    },
    { access_policy: { ...box.access_policy, allowed_endpoints: ['/2.0/*'] } },
  ])
    await blocked({ ...renewal, ...delta });
  await blocked(renewal, { ...role, expiresAt: new Date(Date.now() - 1).toISOString() });
  await blocked(renewal, { ...role, retention: 'Changed retention.', version: role.version + 1 });
  assert.equal((await qualify(s, [settings], [renewal])).issues, 0);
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
test('a sleeping service pauses sharing, keeps unchanged choices and respects withdrawal during an outage', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const { settings, decisions, decide, requests } = await withPartners(s, a);
  await qualify(s, [settings]);
  for (const grant of (await decisions()).filter((c) =>
    ['voice', 'memory', 'document-memory', 'box'].includes(c.purpose),
  ))
    assert.equal((await decide(grant)).status, 200);
  const before = await decisions();
  await qualify(s, []);
  const during = await decisions();
  for (const item of during.filter((c) => c.grantedAt)) {
    assert.equal(item.permission, 'allowed');
    assert.equal(item.status, 'unavailable');
    assert.equal(item.enabled, false);
    assert.equal(item.granted, false);
    assert.equal(item.reviewRequired, false);
    assert.equal(item.approval, undefined);
  }
  assert.equal(during.filter((c) => c.grantedAt).length, 4);
  const former = during.find((c) => c.purpose === 'memory');
  assert.equal(
    (
      await a.web.send('consents/memory', {
        method: 'PUT',
        body: { version: former.version, granted: false },
      })
    ).status,
    200,
  );
  await a.service.stop();
  await a.service.start();
  await qualify(s, [settings]);
  const after = await decisions();
  for (const item of after.filter((c) => ['voice', 'box'].includes(c.purpose))) {
    const old = before.find((c) => c.purpose === item.purpose);
    assert.equal(item.grantedAt, old.grantedAt);
    assert.equal(item.approval, old.approval);
    assert.equal(item.enabled, true);
    assert.equal(item.reviewRequired, false);
  }
  for (const purpose of ['memory', 'document-memory']) {
    const item = after.find((c) => c.purpose === purpose);
    assert.equal(item.permission, 'withdrawn');
    assert.equal(item.enabled, false);
  }
  assert.deepEqual(requests(), []);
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

test('approval history keeps the original terms and past request evidence private when scope changes', async (t) => {
  const s = await privateServices(t);
  const a = await s.account(),
    b = await s.account();
  const { settings, roles, decide, decisions, requests, write } = await withPartners(s, a);
  const model = roles.find((r) => r.role === 'llm');
  assert.equal((await qualify(s, [settings])).issues, 0);
  const current = async (purpose) => (await decisions()).find((c) => c.purpose === purpose);
  const doc = await current('document-model');
  assert.equal((await decide(doc)).status, 409);
  const base = await current('model');
  assert.equal((await decide(base)).status, 200);
  assert.equal((await decide(doc)).status, 200);
  assert.equal((await decide(base, false)).status, 200);
  assert.equal((await decide(base)).status, 409);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH + '.rights', { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare('SELECT purpose FROM withdrawn ORDER BY purpose')
        .all()
        .map((row) => row.purpose),
      ['document-model', 'model'],
    );
  } finally {
    db.close();
  }
  const past = 'consents/document-model/history';
  const previous = (await a.client('ios').send(past)).body;
  assert.equal(previous.grants.length, 1);
  assert.equal(previous.grants[0].terms.recipient, 'OpenAI');
  assert.ok(previous.grants[0].withdrawnAt);
  assert.equal(previous.grants[0].requests, 0);
  assert.equal(previous.grants[0].terms.detail, 'isolated-model');
  assert.deepEqual((await b.web.send(past)).body.grants, []);
  assert.equal((await a.web.send(past + '?before=0')).status, 400);
  assert.equal((await a.web.send(past + '?before=5&before=1')).status, 400);
  assert.equal((await a.web.send('consents/missing/history')).status, 400);
  model.version++;
  model.retention = 'Updated terms.';
  model.removal = 'Updated instructions.';
  write();
  assert.equal((await qualify(s, [settings])).issues, 0);
  assert.deepEqual((await a.client('android').send(past)).body, previous);
  assert.doesNotMatch(
    JSON.stringify(previous),
    /conn_|approval|account_digest|destination|commitment|Updated|environment|org_/,
  );
  for (let i = 0; i < 11; i++) {
    const item = await current('model');
    assert.equal((await decide(item)).status, 200);
    assert.equal((await decide(item, false)).status, 200);
  }
  const page = (await a.web.send('consents/model/history')).body;
  assert.equal(page.grants.length, 10);
  assert.ok(page.grants.every((g) => g.version === 2 && g.terms.retention === 'Updated terms.'));
  const more = (await a.web.send('consents/model/history?before=' + page.before)).body;
  assert.deepEqual(
    more.grants.map((g) => g.version),
    [2, 1],
  );
  assert.equal(more.before, null);
  assert.deepEqual(requests(), []);
});

test('a fresh inventory keeps an in-flight operation valid, stops at expiry and rechecks the gateway on wake', async (t) => {
  const { OwnerProviders } = await import('../src/personal/providers.ts');
  const { endpoints, inventoryLife } = await import('../src/connectors/assignment.ts');
  const { loadConfig } = await import('../src/config.ts');
  const s = await privateServices(t);
  const a = await s.account();
  const voice = rolesFor(s).find((r) => r.role === 'deepgram');
  const assignment = grants(a.row, [voice]);
  const cfg = loadConfig({
    HERSPACE_CONNECTOR_MODE: 'live',
    HERSPACE_SURFACE: 'personal',
    HERSPACE_DEMO_MODE: 'false',
  });
  let authorized = true;
  let changes = 0;
  const owner = new OwnerProviders(a.service.binding, cfg, async (url) => {
    assert.equal(url, 'http://sprite.internal/v1/gateway/list');
    return Response.json({
      connections: [{ id: voice.connection, provider: 'deepgram', needs_reauth: !authorized }],
    });
  });
  owner.onChange = () => changes++;
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const update = (sequence) => ({
    receipt: { sequence, assignment, observed: Date.now(), until: Date.now() + inventoryLife },
  });
  const check = () =>
    owner.check('deepgram', 'deepgram', voice.connection, endpoints(voice, a.row.environment)[0]);
  const first = update(1);
  await owner.apply(first, () => true);
  const finish = await check();
  const previous = owner.providers.deepgram.commitment;
  t.mock.timers.setTime(now + 60000);
  const renewal = update(2);
  await owner.apply(renewal, () => true);
  assert.equal(owner.providers.deepgram.commitment, previous);
  assert.equal(changes, 1);
  t.mock.timers.setTime(first.receipt.until + 1);
  finish();
  assert.ok(owner.current);
  await assert.rejects(owner.apply(first, () => true));
  t.mock.timers.setTime(renewal.receipt.until);
  assert.equal(owner.current, undefined);
  assert.throws(finish);
  await assert.rejects(check());
  authorized = false;
  await owner.apply(update(3), () => true);
  assert.equal(owner.providers.deepgram, undefined);
  await assert.rejects(check());
  authorized = true;
  await owner.apply(update(4), () => true);
  assert.equal(owner.providers.deepgram.commitment, previous);
  (await check())();
});

test('operator reads use Fly account identity, original observation time and the same scope checks', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const [box] = rolesFor(s).filter((r) => r.role === 'box');
  const approved = grants(a.row, [box]);
  const organization = s.settings.HERSPACE_SPRITES_ORG;
  const review = manifest.parse({ organization, assignments: [approved] });
  const connections = directoryFor(approved);
  connections[0].provider_account_id = 'box_' + box.account;
  const fly = {
    config: { HERSPACE_SPRITES_ORG: organization },
    checkOrg: async (row) => assert.equal(row.organization, organization),
    find: async (row) => ({ id: row.sprite, labels: ['herspace-owner', 'allocation=' + row.job] }),
  };
  const snapshot = { organization, inventory: { connections }, observed: Date.now() - 1000 };
  const reconcile = (extra = {}) =>
    reconcileConnections(s.ledger, fly, review, { ...snapshot, ...extra });
  for (const extra of [
    { organization: 'different' },
    { observed: Date.now() + 100000 },
    { observed: Date.now() - 30001 },
    { observed: null },
  ])
    await assert.rejects(reconcile(extra), /fresh connector inventory/);
  const record = () =>
    s.ledger.db.prepare('SELECT receipt FROM processor_inventory WHERE job=?').get(a.row.job);
  for (const page of [{ has_more: true }, { next_continuation_token: 'more' }])
    await assert.rejects(reconcile({ inventory: { connections, ...page } }));
  assert.equal(record(), undefined);
  assert.equal((await reconcile()).issues, 0);
  const first = JSON.parse(record().receipt);
  assert.equal(first.observed, snapshot.observed);
  assert.equal(first.until, snapshot.observed + 180000);
  assert.equal(first.assignment.roles[0].account, box.account);
  connections[0].access_policy.allow_all = true;
  assert.equal((await reconcile({ observed: Date.now() })).issues, 1);
  assert.deepEqual(JSON.parse(record().receipt).assignment.roles, []);
  for (const entry of [
    'box_',
    'box_box_1',
    'BOX_123',
    'box_1a',
    'abc-132',
    'box_123 ',
    'box_' + '4'.repeat(33),
  ])
    assert.equal(boxProviderAccount.safeParse(entry).success, false);
});
