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
import { provisionSettings, FlyProvisioner } from '../src/provisioning/fly.ts';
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
    return new AllocationLedger(db, terms);
  }
  return { storage, root, config };
}
function provider(config, mode = {}) {
  const resources = new Map();
  const calls = [];
  let posts = 0;
  const fetch = async (value, init) => {
    const u = new URL(value);
    const method = init.method;
    const path = u.pathname.slice(3);
    assert.equal(init.redirect, 'error');
    assert.equal(u.origin, 'https://api.sprites.dev');
    assert.equal(init.headers['Sprites-Api-Version'], '2026-12-01');
    assert.equal(init.headers.Authorization, 'Bearer ' + config.SPRITES_PROVISION_TOKEN);
    const body = init.body && JSON.parse(init.body);
    assert.ok(!JSON.stringify(body ?? {}).includes(config.SPRITES_PROVISION_TOKEN));
    calls.push([method, path, body]);
    if (path === '/sprites' && method === 'GET')
      return Response.json({
        org: { name: mode.org ?? config.HERSPACE_SPRITES_ORG },
        sprites: [...resources.values()],
        has_more: false,
        next_continuation_token: null,
      });
    if (path === '/sprites' && method === 'POST') {
      posts++;
      if (mode.full) return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
      if (mode.lost) throw new TypeError('connection lost');
      const { name } = body;
      const item = {
        name,
        ref: 'default/' + name,
        id: 'sprite-' + randomUUID(),
        organization: config.HERSPACE_SPRITES_ORG,
        url: 'https://' + name + '.sprites.app/',
        backend: 'sprites_2',
        labels: body.labels,
        config: body.config,
        status: 'cold',
        services: {
          http: { ...body.services.http, exposure: mode.exposure ?? 'authenticated', grants: [] },
        },
        url_settings: body.url_settings,
        policy: { rules: [] },
        spend_limit: { amount_cents: null, month_spend_cents: 0 },
      };
      if (resources.has(name)) return new Response(null, { status: 409 });
      resources.set(name, item);
      if (mode.interrupt) throw new TypeError('lost after create');
      return Response.json(item, { status: 201 });
    }
    const [, kind, name, ...suffix] = path.split('/');
    const item = resources.get(name);
    if (!item) return new Response(null, { status: 404 });
    if (kind === 'usage')
      return Response.json({
        start: u.searchParams.get('start'),
        end: u.searchParams.get('end'),
        partial: !!mode.partial,
        usage: [],
      });
    if (suffix.join('/') === 'policy/network') {
      if (method === 'POST') item.policy = body;
      return Response.json(item.policy);
    }
    if (suffix.join('/') === 'services/http')
      return Response.json({
        data: { ...item.services.http, runtime: { running: true, ready: !mode.starting } },
      });
    if (suffix.join('/') === 'automations/herspace-prepare') {
      if (method === 'PUT') {
        item.automation = {
          id: randomUUID(),
          name: 'herspace-prepare',
          ...item.automation,
          ...body,
          next_run_at: body.enabled === false ? null : new Date(Date.now() + 600000).toISOString(),
        };
        if (mode.lostWake) {
          mode.lostWake = false;
          throw new TypeError('Response interrupted');
        }
      }
      if (!item.automation) return new Response(null, { status: 404 });
      return Response.json({ data: item.automation });
    }
    if (suffix.join('/') === 'exec') {
      const report = {
        owner: body.env.HERSPACE_OWNER_ID,
        environment: body.env.HERSPACE_ENVIRONMENT_ID,
        schema: mode.schema ?? 12,
        private: true,
        empty: !mode.seed,
        ready: body.argv.at(-1) === '--check-service',
      };
      return new Response(
        JSON.stringify({ type: 'exec_status' }) +
          '\n' +
          JSON.stringify({ type: 'exec', exit_status: 0, stdout: JSON.stringify(report) }) +
          '\n',
      );
    }
    if (method === 'PUT') {
      if (body.spend_limit) item.spend_limit.amount_cents = body.spend_limit.amount_cents;
      if (body.services) item.services.http = { ...body.services.http, exposure: 'authenticated' };
    }
    return Response.json(item);
  };
  return {
    fly: new FlyProvisioner(config, fetch),
    resources,
    calls,
    get posts() {
      return posts;
    },
  };
}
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
  const { perform, config, fields } = await harness(t, () => ({ offer: offer(1) }));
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
    schema: 12,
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
