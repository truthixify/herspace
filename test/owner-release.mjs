import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/storage/db.ts';
import { ensureProfile } from '../src/demo/personas.ts';
import { initializeOwnerStore, openOwnerStore } from '../src/personal/store.ts';
import { createOwnerService } from '../dist/release/owner/owner.js';

function setup(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'herspace-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private.db');
  const binding = { owner: randomUUID(), environment: randomUUID() };
  const env = {
    HERSPACE_SURFACE: 'personal',
    HERSPACE_CONNECTOR_MODE: 'live',
    HERSPACE_DEMO_MODE: 'false',
    HERSPACE_OWNER_ID: binding.owner,
    HERSPACE_ENVIRONMENT_ID: binding.environment,
    HERSPACE_DB_PATH: file,
  };
  return { env, dir, file, binding };
}
function rejectStartup(env, expected) {
  const result = spawnSync(process.execPath, [resolve('dist/release/owner/owner.js')], {
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, expected);
  assert.doesNotMatch(result.stderr, /do-not-log|test-subject|test-private-data/);
}

test('built owner rejects missing, preview, time overrides and provider credentials before opening any database', (t) => {
  const { env, file, dir } = setup(t);
  rejectStartup({ HERSPACE_DB_PATH: file }, /Owner startup requires/);
  for (const override of [
    { HERSPACE_DEMO_MODE: 'true' },
    { HERSPACE_SURFACE: 'managed' },
    { HERSPACE_CONNECTOR_MODE: 'preview' },
  ])
    rejectStartup({ ...env, ...override }, /Owner startup requires/);
  for (const name of [
    'HERSPACE_CLOCK',
    'HERSPACE_NOW',
    'HERSPACE_TEST_CLOCK',
    'HERSPACE_SIMULATE',
    'HERSPACE_LOCAL_CAPACITY',
  ])
    rejectStartup({ ...env, [name]: '1' }, /Development settings/);
  rejectStartup({ ...env, BOX_API_KEY: 'do-not-log' }, /connector identifiers/);
  assert.throws(() => createOwnerService(undefined, env), /active owner and device/);
  assert.throws(
    () => createOwnerService({ synthetic: true, environment: env.HERSPACE_ENVIRONMENT_ID }, env),
    /active owner and device/,
  );
  rejectStartup(
    { ...env, HERSPACE_DB_PATH: join(dir, 'test-private-data') },
    /Unrecognized personal storage/,
  );
  assert.deepEqual(readdirSync(dir), []);
});

test('a seeded file and even an empty development owner are never migrated to a private account', (t) => {
  const { env, file, dir, binding } = setup(t);
  for (const [id, name] of [
    ['amara', 'seed'],
    ['owner', 'development'],
  ]) {
    const path = join(dir, name + '.db');
    const db = openDatabase(path);
    ensureProfile(db, id, new Date());
    db.close();
    const original = readFileSync(path);
    rejectStartup({ ...env, HERSPACE_DB_PATH: path }, /Unrecognized personal storage/);
    assert.throws(() => initializeOwnerStore(path, binding), /EEXIST/);
    assert.deepEqual(readFileSync(path), original);
    assert.equal(
      readdirSync(dir).some((f) => f.endsWith('-wal') || f.endsWith('-shm')),
      false,
    );
  }
  initializeOwnerStore(file, binding);
  const other = { owner: randomUUID(), environment: randomUUID() };
  for (const change of [{ owner: other.owner }, { environment: other.environment }])
    assert.throws(() => openOwnerStore(file, { ...binding, ...change }), /not assigned/);
  const alias = join(dir, 'alias.db');
  symlinkSync(file, alias);
  assert.throws(() => openOwnerStore(alias, binding), /dedicated/);
  const db = openOwnerStore(file, binding);
  try {
    for (const query of [
      'DELETE FROM owner_binding',
      'INSERT OR REPLACE INTO owner_binding SELECT * FROM owner_binding',
      'UPDATE owner_binding SET environment=owner',
    ])
      assert.throws(() => db.exec(query), /Fixed owner binding/);
    assert.equal(db.prepare('SELECT count(*) n FROM profile').get().n, 1);
    for (const table of [
      'cycle_periods',
      'daily_logs',
      'relief_sessions',
      'conversations',
      'medical_records',
      'pregnancies',
      'consent_events',
      'provider_jobs',
    ])
      assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 0, table);
  } finally {
    db.close();
  }
});

test('the actual release router excludes sample, persona and preview issuer routes and refuses synthetic time', async (t) => {
  const { env, file, binding } = setup(t);
  initializeOwnerStore(file, binding);
  const active = new Set([binding.environment]);
  const gate = {
    environment: binding.environment,
    active: () => active.has(binding.environment),
    scheduler: (req) => req.url === '/api/cron/tick',
    authorize: () => ({
      environment: binding.environment,
      device: { id: randomUUID() },
      check: () => assert.ok(active.has(binding.environment)),
    }),
  };
  const app = createOwnerService(gate, env);
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const api = 'http://127.0.0.1:' + app.server.address().port + '/api/';
  const post = (path, data) =>
    fetch(api + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
  const initial = await fetch(api + 'state');
  assert.equal(initial.status, 200);
  const body = await initial.json();
  assert.equal(body.demo, false);
  assert.equal(body.mode, 'live');
  assert.equal(body.setup, null);
  assert.equal(body.profile.display_name, '');
  assert.equal(body.profile.last_period_start, null);
  assert.equal(body.consents.length, 7);
  assert.ok(body.consents.every((row) => !row.enabled && !row.granted));
  for (const path of [
    'demo/load-persona',
    'sample/action',
    'sample/start',
    'identity/preview',
    'sprite/verify-box-guard',
  ])
    assert.equal((await post(path, {})).status, 404, path);
  for (const params of ['now=0', 'clock=0', 'simulate=true'])
    assert.equal((await fetch(api + 'state?' + params)).status, 422);
  for (const data of [{ simulate: true }, { now: '2000-01-01' }, { clock: '2000-01-01' }])
    assert.equal((await post('cron/tick', data)).status, 400);
  assert.deepEqual((await (await fetch(api + 'state')).json()).reminders, body.reminders);
});
