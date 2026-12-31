import { isolatedIntake } from './intake-harness.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isolated, harness, secret } from './identity-harness.mjs';
import { challenge } from '../src/managed/authkit.ts';
import { openRegistry } from '../src/managed/registry.ts';
import { readOffer, AllocationLedger, publicStatus } from '../src/provisioning/ledger.ts';
import { provider } from './provision-harness.mjs';
import { FlyProvisioner, provisionSettings } from '../src/provisioning/fly.ts';
import { advance, reconcileInventory, retireSchedule } from '../src/provisioning/coordinator.ts';

const offer = (limit = 2, budget = 500) =>
  readOffer({
    HERSPACE_PILOT_START: new Date(Date.now() - 60000).toISOString(),
    HERSPACE_PILOT_END: new Date(Date.now() + 86400000).toISOString(),
    HERSPACE_PILOT_SUPPORT: 'support@service.invalid',
    HERSPACE_PILOT_CAPACITY: String(limit),
    HERSPACE_PILOT_BUDGET_CENTS: String(budget),
    HERSPACE_OWNER_RESERVE_CENTS: '250',
    HERSPACE_PILOT_REVISION: 'a',
  });
const verificationKey = () =>
  generateKeyPairSync('ed25519')
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64url');
function environment(t) {
  const { root } = isolated(t);
  const config = provisionSettings({
    HERSPACE_ACCESS_DB_PATH: join(root, 'store.db'),
    HERSPACE_AUTHORITY_PUBLIC_KEY: verificationKey(),
    HERSPACE_SCHEDULER_PUBLIC_KEY: verificationKey(),
    HERSPACE_SPRITES_ORG: 'unit-org',
    HERSPACE_OWNER_IMAGE: 'registry.invalid/owner@sha256:' + 'a'.repeat(64),
    SPRITES_PROVISION_TOKEN: secret(),
    HERSPACE_SPRITE_MONTHLY_CENTS: '200',
  });
  function storage(terms = offer()) {
    const db = openRegistry(config.HERSPACE_ACCESS_DB_PATH);
    t.after(() => {
      if (db.isOpen) db.close();
    });
    return new AllocationLedger(db, terms, isolatedIntake);
  }
  return { storage, root, config };
}
test('a connection reader is isolated from provisioning and can only inspect the assignment', async (t) => {
  const { config, storage, root } = environment(t);
  const ledger = storage();
  const subject = secret();
  ledger.reserve(subject, 'a');
  const service = provider(config);
  await advance(ledger, service.fly);
  const row = ledger.lookup(subject);
  assert.equal(row.status, 'ready');
  const env = {
    ...config,
    SPRITES_PROVISION_TOKEN: undefined,
    SPRITES_INVENTORY_TOKEN: secret(),
    HERSPACE_PROCESSOR_MANIFEST: join(root, 'providers.json'),
  };
  assert.throws(() => provisionSettings(env));
  for (const changed of [
    { SPRITES_PROVISION_TOKEN: secret() },
    { SPRITES_INVENTORY_TOKEN: '' },
    { HERSPACE_PROCESSOR_MANIFEST: undefined },
    { HERSPACE_IMAGE_AUTH: 'YQ==' },
    { SPRITES_ROUTE_TOKEN: secret() },
    { WORKOS_API_KEY: secret() },
  ])
    assert.throws(() => provisionSettings({ ...env, ...changed }, 'connections'));
  const calls = [];
  const reader = new FlyProvisioner(provisionSettings(env, 'connections'), async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.body, undefined);
    assert.ok(init.headers.Authorization === 'Bearer ' + env.SPRITES_INVENTORY_TOKEN);
    calls.push(url);
    if (url.endsWith('/oauth/connections')) return Response.json({ connections: [] });
    if (url.includes('?prefix=')) return Response.json({ org: { name: row.organization } });
    return Response.json(service.resources.get(row.name));
  });
  assert.deepEqual(await reader.connections(), { connections: [] });
  await reader.checkOrg(row);
  assert.equal((await reader.find(row)).id, row.sprite);
  for (const request of [
    reader.inventory(),
    reader.boxAccess('connection', {}),
    reader.authorizeBox('state', 'https://example.invalid'),
    reader.find({ ...row, name: 'out-of-scope' }),
    reader.find({ ...row, environment: randomUUID() }),
    reader.checkOrg({ ...row, organization: 'other' }),
    reader.checkOrg({ ...row, name: '' }),
  ])
    await assert.rejects(request, { reason: 'inventory_scope' });
  const origin = 'https://api.sprites.dev/v1/';
  assert.deepEqual(calls, [
    origin + 'oauth/connections',
    origin + 'sprites?prefix=' + row.name + '&max_results=1',
    origin + 'sprites/' + row.name,
  ]);
});
test('racing reservations on independent SQLite connections and simultaneous workers acquire one job', async (t) => {
  const { config, storage } = environment(t);
  const a = storage(),
    b = storage(),
    sub = secret();
  const [one, two] = await Promise.all([a, b].map(async (ledger) => ledger.reserve(sub, 'a')));
  assert.equal(one.job, two.job);
  assert.equal(one.environment, two.environment);
  assert.equal(one.reserved, 250);
  assert.equal(a.availability().places, 1);
  const transport = provider(config);
  const jobs = await Promise.all([advance(a, transport.fly), advance(b, transport.fly)]);
  assert.equal(jobs.filter(Boolean).length, 1);
  assert.equal(a.lookup(sub).status, 'ready');
  assert.equal(transport.posts, 1);
  const body = transport.calls.find(
    ([method, path]) => method === 'POST' && path === '/sprites',
  )[2];
  assert.equal(body.start, false);
  assert.equal(body.config.ephemeral_disk, false);
  assert.equal(body.url_settings.auth, 'sprite');
  assert.ok(!JSON.stringify(transport.calls).includes(sub));
  const other = b.reserve(secret(), 'a');
  assert.notEqual(other.owner, one.owner);
  assert.notEqual(other.job, one.job);
  assert.notEqual(other.environment, one.environment);
  assert.equal((await advance(a, transport.fly)).status, 'ready');
  assert.equal(transport.resources.size, 2);
  assert.equal(a.db.prepare('SELECT SUM(reserved) cents FROM allocations').get().cents, 500);
  assert.equal(a.db.prepare('SELECT count(*) n FROM allocation_usage').get().n, 2);
  assert.equal(a.availability().places, 0);
  const report = await reconcileInventory(a, transport.fly);
  assert.equal(report.verified, 2);
  assert.equal(report.unsettled, 2);
  assert.equal(report.unmatched, 0);
  assert.equal(report.missing, 0);
  assert.equal(transport.posts, 2);
  assert.ok(!JSON.stringify(report).includes(sub));
  assert.ok(!JSON.stringify(report).includes(one.environment));
  transport.resources.delete(one.name);
  assert.equal((await reconcileInventory(a, transport.fly)).missing, 1);
});
test('a Fly write receipt requires a separate matching private read before activation', async (t) => {
  for (const [extra, expected] of [
    [{}, null],
    [{ changedId: true }, 'resource_changed'],
    [{ exposure: 'public' }, 'unconfirmed_isolation'],
    [{ extraGrant: true }, 'unconfirmed_isolation'],
    [{ ignoredCap: true }, 'policy_mismatch'],
  ]) {
    const { config, storage } = environment(t);
    const ledger = storage();
    const row = ledger.reserve(secret(), 'a');
    const transport = provider(config, { writeReceipt: true, ...extra });
    const result = await advance(ledger, transport.fly);
    assert.equal(result.reason, expected);
    assert.equal(result.status, expected ? 'suspended' : 'ready');
    assert.equal(transport.posts, 1);
    const path = '/sprites/' + row.name;
    const actions = transport.calls.map(([method, url]) => method + ' ' + url);
    assert.equal(actions[actions.indexOf('POST /sprites') + 1], 'GET ' + path);
    if (expected) assert.ok(!actions.some((action) => action.includes('/automations/')));
    if (extra.changedId || extra.exposure || extra.ignoredCap)
      assert.ok(!actions.includes('POST ' + path + '/exec'));
  }
});
test('loss after creation or before ready resumes the same named resource after restart', async (t) => {
  const { config, storage } = environment(t);
  const a = storage(),
    sub = secret();
  const first = a.reserve(sub, 'a');
  const mode = { interrupt: true, starting: true };
  const transport = provider(config, mode);
  const initial = await advance(a, transport.fly);
  assert.equal(initial.creation, 'uncertain');
  assert.equal(initial.status, 'retryable');
  a.db.close();
  const b = storage();
  b.db.exec('UPDATE allocations SET next_check=0');
  const second = await advance(b, transport.fly);
  assert.equal(second.reason, 'service_starting');
  assert.equal(second.creation, 'identified');
  const id = second.sprite;
  b.db.close();
  const c = storage();
  c.db.exec('UPDATE allocations SET next_check=0');
  mode.starting = false;
  const ready = await advance(c, transport.fly);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.sprite, id);
  assert.equal(ready.reference, first.reference);
  assert.equal(ready.job, first.job);
  assert.equal(transport.posts, 1);
  assert.equal(
    transport.calls.filter(([method, path, body]) => method === 'PUT' && body.services).length,
    1,
  );
});
test('verified quota refusal is retryable but an ambiguous missing resource never causes another billable create', async (t) => {
  for (const mode of [{ full: true }, { lost: true }]) {
    const { config, storage } = environment(t);
    const ledger = storage();
    const subject = secret();
    ledger.reserve(subject, 'a');
    const transport = provider(config, mode);
    const first = await advance(ledger, transport.fly);
    assert.equal(first.status, 'retryable');
    assert.equal(first.creation, mode.full ? 'new' : 'uncertain');
    assert.equal(await advance(ledger, transport.fly), undefined);
    if (mode.full) assert.ok(first.next_check >= first.updated + 59000);
    ledger.db.exec('UPDATE allocations SET next_check=0');
    mode.full = false;
    const result = await advance(ledger, transport.fly);
    if (mode.lost) {
      assert.equal(result.reason, 'allocation_unconfirmed');
      assert.equal(transport.posts, 1);
      assert.equal(transport.resources.size, 0);
    } else {
      assert.equal(result.status, 'ready');
      assert.equal(transport.resources.size, 1);
    }
  }
});
test('wrong organization, public route, partial usage and nonempty storage cannot pass activation', async (t) => {
  for (const mode of [
    { org: 'another' },
    { exposure: 'public' },
    { partial: true },
    { seed: true },
  ]) {
    const { config, storage } = environment(t);
    const ledger = storage();
    ledger.reserve(secret(), 'a');
    const transport = provider(config, mode);
    const result = await advance(ledger, transport.fly);
    assert.notEqual(result.status, 'ready');
    assert.equal(result.active_at, null);
    if (mode.partial) {
      assert.equal(result.partial, 1);
      assert.equal(result.reason, 'usage_incomplete');
    }
    if (mode.org) assert.equal(transport.posts, 0);
    if (mode.exposure) assert.equal(result.status, 'suspended');
    if (!mode.seed)
      assert.ok(!transport.calls.some(([m, p]) => m === 'POST' && p.endsWith('exec')));
  }
});
test('capacity and budget are transactional, leave no charge, and recover with the original reference', async (t) => {
  const { storage, config } = environment(t);
  const subject = secret();
  const a = storage(offer(0));
  const stopped = a.reserve(subject, 'a');
  assert.equal(publicStatus(stopped).status, 'unavailable');
  assert.equal(stopped.reserved, 0);
  const b = storage(offer(5, 200));
  assert.equal(b.reserve(subject, 'a').reserved, 0);
  const transport = provider(config);
  assert.equal(await advance(a, transport.fly), undefined);
  assert.equal(transport.calls.length, 0);
  const c = storage(offer(1));
  assert.throws(() => c.reserve(subject, 'old'));
  const now = c.reserve(subject, 'a');
  assert.equal(stopped.reference, now.reference);
  assert.equal(now.reserved, 250);
  assert.equal(c.reserve(secret(), 'a').reserved, 0);
  assert.equal(c.availability().places, 0);
  assert.throws(() => c.db.exec('UPDATE allocations SET subject=owner'));
});
test('two real HTTP starts under the same proof share a reservation and return no internal identifiers', async (t) => {
  const { perform, config, fields } = await harness(t, () => ({
    offer: offer(1),
    intake: isolatedIntake,
  }));
  const verifier = secret(),
    operation = randomUUID();
  const {
    body: { ticket, attempt },
  } = await perform('/api/identity/start', {
    body: { purpose: 'start', operation, installation: secret(), challenge: challenge(verifier) },
  });
  const login = await perform('/api/identity/open?ticket=' + ticket, { navigation: true });
  const state = new URL(login.headers.location).searchParams.get('state');
  const callback = await perform('/api/identity/callback?state=' + state + '&code=' + secret(), {
    navigation: true,
    headers: { cookie: login.headers['set-cookie'][0].split(';')[0] },
  });
  const {
    body: { proof },
  } = await perform('/api/identity/complete', {
    body: { reply: new URL(callback.headers.location).hash.slice(1), attempt, verifier },
  });
  const headers = { 'X-HerSpace-Verification': proof, 'Idempotency-Key': operation };
  const start = () => perform('/api/account/start', { body: { terms: 'a' }, headers });
  const [one, two] = await Promise.all([start(), start()]);
  assert.equal(one.status, 200);
  assert.deepEqual(one.body, two.body);
  assert.equal(one.body.status, 'pending');
  assert.deepEqual(Object.keys(one.body).sort(), ['reference', 'status']);
  const db = new DatabaseSync(config.HERSPACE_ACCESS_DB_PATH, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM allocations').get().n, 1);
    assert.deepEqual((await perform('/api/account/status', { headers })).body, one.body);
    assert.equal(
      (await perform('/api/account/start', { headers, body: { reconnect: true } })).status,
      403,
    );
    fields.active = false;
    assert.equal((await start()).status, 403);
  } finally {
    db.close();
  }
});
test('compiled owner initialization is idempotent and never reassigns an existing volume', (t) => {
  const { root } = isolated(t);
  const file = join(root, 'owner.db');
  const env = {
    HERSPACE_DB_PATH: file,
    HERSPACE_AUTHORITY_PUBLIC_KEY: verificationKey(),
    HERSPACE_SCHEDULER_PUBLIC_KEY: verificationKey(),
    HERSPACE_SERVICE_END: new Date(Date.now() + 3600000).toISOString(),
    HERSPACE_SPRITE_REF: 'hs-' + randomUUID(),
    HERSPACE_OWNER_ID: randomUUID(),
    HERSPACE_ENVIRONMENT_ID: randomUUID(),
    HERSPACE_SURFACE: 'personal',
    HERSPACE_DEMO_MODE: 'false',
    HERSPACE_CONNECTOR_MODE: 'live',
  };
  const run = (updates) =>
    spawnSync(process.execPath, ['dist/release/owner/owner.js', '--provision'], {
      env: { ...env, ...updates },
      encoding: 'utf8',
    });
  const one = run({});
  assert.equal(one.status, 0);
  assert.deepEqual(JSON.parse(one.stdout), {
    owner: env.HERSPACE_OWNER_ID,
    environment: env.HERSPACE_ENVIRONMENT_ID,
    schema: 30,
    private: true,
    empty: true,
    ready: false,
  });
  assert.equal(run({}).stdout, one.stdout);
  const original = readFileSync(file);
  assert.equal(run({ HERSPACE_OWNER_ID: randomUUID() }).status, 1);
  assert.deepEqual(readFileSync(file), original);
});

test('a stale coordinator cannot mark a space ready after another worker claims its lease', (t) => {
  const { config, storage } = environment(t);
  const ledger = storage();
  ledger.reserve(secret(), 'a');
  const claim = () =>
    ledger.claim(config.HERSPACE_OWNER_IMAGE, config.HERSPACE_SPRITES_ORG, config.keyId);
  const first = ledger.issuing(claim());
  ledger.db.exec('UPDATE allocations SET lease_until=0');
  const next = claim();
  assert.notEqual(first.lease, next.lease);
  assert.equal(first.job, next.job);
  assert.throws(() => ledger.assertHeld(first));
  assert.throws(() => ledger.identify(first, 'ignored', 'https://service.invalid'));
  assert.throws(() => ledger.fail(first, 'late'));
  ledger.assertHeld(next);
});
test('the worker rejects unknown operating modes before opening any database', () => {
  const run = spawnSync(
    process.execPath,
    ['dist/release/provisioner/worker.js', '--unrecognized'],
    { env: {}, encoding: 'utf8' },
  );
  assert.equal(run.status, 1);
  assert.doesNotMatch(run.stderr, /Error:|at .*\.js:/);
});

test('expired hosts stop cleanly before opening a registry or a return service', () => {
  function run(role, end, extra = {}) {
    return spawnSync(
      process.execPath,
      [
        '--permission',
        '--allow-fs-read=scripts/managed-host.mjs',
        '--allow-fs-read=node_modules/zod',
        'scripts/managed-host.mjs',
        role,
      ],
      {
        env: {
          [role === 'access' ? 'HERSPACE_ACCESS_ORIGIN' : 'HERSPACE_LINK_ORIGIN']:
            'https://service.invalid',
          HERSPACE_HOST_UNTIL: end,
          ...extra,
        },
        encoding: 'utf8',
      },
    );
  }
  for (const role of ['links', 'access']) {
    const expired = run(role, new Date(Date.now() - 60000).toISOString());
    assert.equal(expired.status, 0, expired.stderr);
    assert.equal(expired.stderr, '');
    for (const deadline of [
      'invalid',
      '',
      '2020-01-01',
      '2020-01-01T12:00:00',
      '2020-02-31T12:00:00Z',
    ]) {
      const invalid = run(role, deadline);
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /hosting deadline/);
    }
  }
  const end = new Date(Date.now() + 60000).toISOString();
  for (const capacity of ['', 'invalid', '1.5', '2', '-1']) {
    const invalid = run('access', end, {
      HERSPACE_RESTRICTED_MEMBER: 'restricted',
      HERSPACE_PILOT_CAPACITY: capacity,
      HERSPACE_PILOT_END: new Date().toISOString(),
    });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /one approved member/);
  }
  for (const serviceEnd of [
    undefined,
    'invalid',
    '2020-01-01T12:00:00',
    '2020-02-31T12:00:00Z',
    end,
    new Date(Date.now() + 120000).toISOString(),
  ]) {
    const invalid = run('access', end, {
      HERSPACE_RESTRICTED_MEMBER: 'restricted',
      HERSPACE_PILOT_CAPACITY: '1',
      HERSPACE_PILOT_END: serviceEnd,
    });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /service term must end before/);
  }
});

test('an older image with matching install and probe versions cannot become active', async (t) => {
  const { config, storage } = environment(t);
  const ledger = storage();
  ledger.reserve(secret(), 'a');
  const transport = provider(config, { schema: 9 });
  const result = await advance(ledger, transport.fly);
  assert.equal(result.reason, 'schema_mismatch');
  assert.equal(result.status, 'suspended');
  assert.equal(result.active_at, null);
});

test('interrupted wake registration resumes by exact readback, checks drift without logs and pauses inactive resources', async (t) => {
  const { storage, config } = environment(t);
  const ledger = storage();
  const first = ledger.reserve(secret(), 'a');
  const transport = provider(config, { lostWake: true });
  const initial = await advance(ledger, transport.fly);
  assert.equal(initial.status, 'retryable');
  const remote = transport.resources.get(first.name);
  const { action, when } = remote.automation;
  assert.deepEqual(when, { type: 'cron', timezone: 'UTC', expression: '*/15 * * * *' });
  assert.equal(action.after, 'sleep_if_woken');
  assert.equal(action.timeout, 45);
  assert.equal(action.argv.at(-1), '--scheduled');
  assert.ok(action.argv.includes('HERSPACE_WAKE_ALLOCATION=' + first.job));
  assert.ok(action.argv.includes('HERSPACE_WAKE_RESERVE_CENTS=250'));
  assert.doesNotMatch(action.argv.join(' '), /TOKEN|PRIVATE_KEY|WORKOS|IMAGE_AUTH/);
  ledger.db.close();
  const active = storage();
  active.db.exec('UPDATE allocations SET next_check=0');
  assert.equal((await advance(active, transport.fly)).status, 'ready');
  assert.equal(transport.posts, 1);
  assert.equal(
    transport.calls.filter(
      ([method, path]) => method === 'PUT' && path.endsWith('herspace-prepare'),
    ).length,
    1,
  );
  assert.equal((await reconcileInventory(active, transport.fly)).wakeIssues, 0);
  remote.automation.last_error = 'Private provider failure';
  remote.automation.last_exit_code = 1;
  const failed = await reconcileInventory(active, transport.fly);
  assert.equal(failed.wakeIssues, 1);
  assert.equal(failed.receipts[0].wake.failed, true);
  assert.ok(!JSON.stringify(failed).includes(remote.automation.last_error));
  assert.ok(
    !active.db
      .prepare('SELECT observation FROM wake_schedules')
      .get()
      .observation.includes(remote.automation.last_error),
  );
  remote.automation.action.argv.push('invalid');
  await assert.rejects(reconcileInventory(active, transport.fly));
  remote.automation.action.argv.pop();
  active.db.exec("UPDATE allocations SET status='suspended'");
  const previous = remote.automation.id;
  remote.automation.id = randomUUID();
  await assert.rejects(retireSchedule(active, transport.fly));
  assert.equal(remote.automation.enabled, true);
  remote.automation.id = previous;
  active.db.exec('UPDATE wake_schedules SET check_after=0');
  assert.equal((await retireSchedule(active, transport.fly)).paused, true);
  assert.equal(remote.automation.enabled, false);
  assert.equal(await retireSchedule(active, transport.fly), undefined);
  assert.equal((await reconcileInventory(active, transport.fly)).wakeIssues, 0);
});
test('a capped Sprite in error can be accounted for and paused without starting it', async (t) => {
  const { storage, config } = environment(t);
  const ledger = storage();
  const subject = secret();
  const first = ledger.reserve(subject, 'a');
  const { fly, resources, calls } = provider(config);
  await advance(ledger, fly);
  const ready = ledger.lookup(subject);
  assert.equal(ready.status, 'ready');
  const remote = resources.get(first.name);
  const before = calls.length;
  remote.status = 'error';
  await assert.rejects(fly.observe(ready));
  remote.spend_limit.reached = true;
  remote.spend_limit.month_spend_cents = remote.spend_limit.amount_cents;
  remote.spend_limit.spend_estimated_at = new Date().toISOString();
  await assert.rejects(fly.find(ready));
  await assert.rejects(fly.observe({ ...ready, sprite: null }));
  await assert.rejects(fly.observe({ ...ready, sprite: randomUUID() }));
  remote.status = 'deleting';
  await assert.rejects(fly.observe(ready));
  remote.status = 'error';
  const receipt = await reconcileInventory(ledger, fly);
  assert.equal(receipt.aboveBudget, 1);
  assert.equal(receipt.wakeIssues, 1);
  const held = ledger.lookup(subject);
  assert.equal(held.status, 'suspended');
  assert.equal(held.reason, 'provider_limit');
  assert.equal((await retireSchedule(ledger, fly)).paused, true);
  assert.equal(remote.automation.enabled, false);
  assert.equal(remote.automation.next_run_at, null);
  assert.equal(await retireSchedule(ledger, fly), undefined);
  assert.equal((await reconcileInventory(ledger, fly)).wakeIssues, 0);
  assert.deepEqual(
    calls.slice(before).filter(([method]) => method !== 'GET'),
    [['PUT', '/sprites/' + first.name + '/automations/herspace-prepare', { enabled: false }]],
  );
});

test('a provider cap stops just the assigned schedule even when metering breaks', async (t) => {
  const { storage, config } = environment(t);
  const ledger = storage();
  const mode = {};
  const { fly, resources, calls } = provider(config, mode);
  const first = ledger.reserve(secret(), 'a');
  await advance(ledger, fly);
  const other = ledger.reserve(secret(), 'a');
  await advance(ledger, fly);
  const before = calls.length;
  const limited = resources.get(first.name);
  limited.status = 'error';
  limited.spend_limit.reached = true;
  mode.usage = [{ cpu_time_sec: 1 }];
  await assert.rejects(reconcileInventory(ledger, fly));
  assert.equal(ledger.byReference(first.reference).reason, 'provider_limit');
  assert.equal(ledger.byReference(other.reference).status, 'ready');
  assert.equal((await retireSchedule(ledger, fly)).reference, first.reference);
  assert.equal(limited.automation.enabled, false);
  assert.equal(resources.get(other.name).automation.enabled, true);
  assert.deepEqual(
    calls.slice(before).filter(([method]) => method !== 'GET'),
    [['PUT', '/sprites/' + first.name + '/automations/herspace-prepare', { enabled: false }]],
  );
});

test('an unreadable assignment never hides a later owner’s spending refusal', async (t) => {
  for (const problem of ['status', 'meter', 'schedule']) {
    const { storage, config } = environment(t);
    const ledger = storage();
    const mode = {};
    const { fly, resources, calls } = provider(config, mode);
    for (let index = 0; index < 2; index++) {
      ledger.reserve(secret(), 'a');
      await advance(ledger, fly);
    }
    const [first, second] = ledger.inventory();
    const unconfirmed = resources.get(first.name);
    const limited = resources.get(second.name);
    const before = calls.length;
    if (problem === 'status') unconfirmed.status = 'error';
    if (problem === 'meter') mode.usage = [{ cpu_time_sec: 1 }];
    if (problem === 'schedule') unconfirmed.automation.action.argv.push('changed');
    limited.status = 'error';
    limited.spend_limit.reached = true;
    await assert.rejects(reconcileInventory(ledger, fly));
    assert.equal(ledger.byReference(second.reference).reason, 'provider_limit', problem);
    assert.equal((await retireSchedule(ledger, fly)).reference, second.reference);
    assert.equal(unconfirmed.automation.enabled, true);
    assert.equal(limited.automation.enabled, false);
    assert.deepEqual(
      calls.slice(before).filter(([method]) => method !== 'GET'),
      [['PUT', '/sprites/' + second.name + '/automations/herspace-prepare', { enabled: false }]],
    );
  }
});

test('retiring after interrupted registration can still find and pause the assigned wake', async (t) => {
  const { storage, config } = environment(t);
  const ledger = storage();
  const first = ledger.reserve(secret(), 'a');
  const transport = provider(config, { lostWake: true });
  await advance(ledger, transport.fly);
  ledger.db.exec("UPDATE allocations SET status='suspended'");
  assert.equal((await retireSchedule(ledger, transport.fly)).paused, true);
  assert.equal(transport.resources.get(first.name).automation.enabled, false);
});

test('an application update stays on its assigned private disk for HTTP, verification and scheduled preparation', async (t) => {
  const { config, storage } = environment(t);
  const ledger = storage();
  const account = secret();
  const subject = ledger.reserve(account, 'a');
  const digest = 'c'.repeat(64);
  const pin = subject.environment + '@sha256:' + digest;
  for (const other of [digest, 'all@sha256:' + digest, pin + '/bad', pin.toUpperCase()]) {
    assert.throws(() => provisionSettings({ ...config, HERSPACE_OWNER_UPDATE: other }));
  }
  const settings = provisionSettings({ ...config, HERSPACE_OWNER_UPDATE: pin });
  const transport = provider(settings);
  const activated = await advance(ledger, transport.fly);
  assert.equal(activated.status, 'ready');
  const sprite = transport.resources.get(subject.name);
  const path = '/opt/herspace/owner-' + digest + '.js';
  assert.equal(sprite.config.image_url, config.HERSPACE_OWNER_IMAGE);
  assert.deepEqual(sprite.services.http.process.argv, ['node', path]);
  assert.equal(sprite.services.http.process.env.HERSPACE_OWNER_UPDATE, pin);
  const issuance = transport.calls
    .filter(([, address]) => address.endsWith('/exec'))
    .map(([, , body]) => body);
  assert.deepEqual(
    issuance.map((body) => body.argv),
    [
      ['node', path, '--provision'],
      ['node', path, '--check-service'],
    ],
  );
  for (const body of issuance) assert.equal(body.env.HERSPACE_OWNER_UPDATE, pin);
  const wake = sprite.automation.action.argv;
  assert.ok(wake.includes('HERSPACE_OWNER_UPDATE=' + pin));
  assert.deepEqual(wake.slice(-3), ['/usr/local/bin/node', path, '--scheduled']);
  const second = ledger.reserve(secret(), 'a');
  assert.equal((await advance(ledger, transport.fly)).status, 'ready');
  const untouched = transport.resources.get(second.name);
  assert.deepEqual(untouched.services.http.process.argv, ['node', '/opt/herspace/owner.js']);
  assert.equal(untouched.services.http.process.env.HERSPACE_OWNER_UPDATE, undefined);
  assert.ok(!JSON.stringify(untouched).includes(pin));
  const row = ledger.lookup(account);
  sprite.services.http.process.argv[1] = '/opt/herspace/owner.js';
  await assert.rejects(transport.fly.register(row, sprite), { reason: 'unexpected_service' });
  wake[wake.length - 2] = '/opt/herspace/owner.js';
  await assert.rejects(transport.fly.wake(row), { reason: 'unexpected_wake' });
});
