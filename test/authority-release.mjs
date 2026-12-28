import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ownerHarness, issuerKey } from './owner-harness.mjs';
import { delegationField } from '../src/personal/delegation.ts';

test('owner installation pins distinct public authorities, assignment and term before launch', async (t) => {
  const { env, access, run, start, base, binding } = await ownerHarness(t);
  for (const override of [
    { HERSPACE_AUTHORITY_PUBLIC_KEY: '' },
    { HERSPACE_SCHEDULER_PUBLIC_KEY: access.publicKey },
    { HERSPACE_AUTHORITY_PRIVATE_KEY: access.encoded },
    { SPRITE_NAME: 'other' },
    { HERSPACE_SERVICE_END: new Date(Date.now() - 1000).toISOString() },
    { HERSPACE_DEMO_MODE: 'true' },
    { HERSPACE_SCHEDULER_PUBLIC_KEY: '0'.repeat(59) },
  ]) {
    const denied = run(['--provision'], override);
    assert.equal(denied.status, 1);
    assert.equal(denied.stdout, '');
    assert.ok(!denied.stderr.includes(access.encoded));
    assert.ok(!existsSync(env.HERSPACE_DB_PATH));
  }
  assert.equal(run(['--provision']).status, 0);
  assert.equal(statSync(env.HERSPACE_DB_PATH).mode & 0o777, 0o600);
  for (const override of [
    { HERSPACE_AUTHORITY_PUBLIC_KEY: issuerKey().publicKey },
    { HERSPACE_SCHEDULER_PUBLIC_KEY: issuerKey().publicKey },
    { HERSPACE_OWNER_ID: randomUUID() },
    { HERSPACE_ENVIRONMENT_ID: randomUUID() },
    { HERSPACE_SPRITE_REF: 'other' },
    { HERSPACE_SERVICE_END: new Date(Date.now() + 3600000).toISOString() },
  ]) {
    assert.equal(run([], override).status, 1);
    assert.equal(run(['--provision'], override).status, 1);
  }
  assert.equal(run(['--check-service']).status, 1);
  await start();
  assert.deepEqual(JSON.parse(run(['--check-service']).stdout), {
    ...binding,
    empty: true,
    private: true,
    ready: true,
    schema: 10,
  });
  const health = await fetch(base + '/api/health');
  assert.deepEqual(await health.json(), { ok: true, mode: 'live' });
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.equal(
    (await fetch(base + '/internal/ready', { headers: { 'x-forwarded-for': '127.0.0.1' } })).status,
    404,
  );
  for (const route of ['/api/state', '/api/events', '/api/sprite/inspect'])
    assert.equal((await fetch(base + route)).status, 401);
  for (const route of ['/', '/app', '/internal/ready?extra=1'])
    assert.equal((await fetch(base + route)).status, 404);
});
test('compiled service authenticates exact request bytes and single-use scope across restarts', async (t) => {
  const { env, run, start, base, stop, call, request, binding, principal, access, schedule } =
    await ownerHarness(t);
  assert.equal(run(['--provision']).status, 0);
  await start();
  const signed = request();
  const state = await fetch(base + '/api/state', signed);
  assert.equal(state.status, 200);
  const data = await state.json();
  assert.equal(data.setup, null);
  assert.equal(data.demo, false);
  assert.equal(data.profile.display_name, '');
  assert.deepEqual(data.reminders, []);
  assert.deepEqual(data.reminderSchedule.items, []);
  assert.equal(data.remindersEnabled, false);
  assert.ok(data.consents.every((v) => !v.enabled && !v.granted));
  assert.equal((await fetch(base + '/api/state', signed)).status, 401);
  for (const other of [{ owner: randomUUID() }, { environment: randomUUID() }])
    assert.equal(
      (await call('/api/state', undefined, principal, access.key, { ...binding, ...other })).status,
      401,
    );
  assert.equal(
    (await call('/api/state', undefined, { ...principal, until: Date.now() - 1 })).status,
    401,
  );
  assert.equal((await call('/api/state', undefined, 'schedule', schedule.key)).status, 401);
  assert.equal((await call('/api/state', undefined, principal, issuerKey().key)).status, 401);
  assert.equal((await fetch(base + '/api/state?extra=1', request())).status, 401);
  assert.equal((await fetch(base + '/api/state', { ...request(), method: 'POST' })).status, 401);
  for (const header of [
    'content-type',
    'idempotency-key',
    'if-match',
    'x-herspace-client',
    'cookie',
    delegationField,
  ]) {
    const changed = request();
    changed.headers[header] = 'changed';
    assert.equal((await fetch(base + '/api/state', changed)).status, 401);
  }
  const update = request('/api/logs', '{}');
  assert.equal((await fetch(base + '/api/logs', { ...update, body: '{ }' })).status, 401);
  assert.equal((await fetch(base + '/api/logs', update)).status, 401);
  assert.equal((await call('/api/logs', ' '.repeat(65537))).status, 413);
  await stop();
  await start();
  assert.equal((await fetch(base + '/api/state', signed)).status, 401);
  assert.equal((await call()).status, 200);
  const db = new DatabaseSync(env.HERSPACE_DB_PATH, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM daily_logs').get().n, 0);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    db.close();
  }
});
test('scheduler, owner and control permissions are disjoint and revocation closes a live event stream', async (t) => {
  const { run, start, stop, call, principal, schedule } = await ownerHarness(t);
  assert.equal(run(['--provision']).status, 0);
  await start();
  const tick = '/api/cron/tick';
  assert.equal((await call(tick, '{}')).status, 403);
  assert.equal((await call(tick, '{}', 'schedule')).status, 403);
  assert.equal((await call(tick, '{}', principal, schedule.key)).status, 403);
  assert.equal((await call(tick, '{"simulate":true}', 'schedule', schedule.key)).status, 400);
  assert.deepEqual(await (await call(tick, '{}', 'schedule', schedule.key)).json(), {
    delivered: 0,
  });
  const events = await call('/api/events?schedule=1');
  assert.equal(events.status, 200);
  const reader = events.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), ': connected\n\n');
  const end = '/internal/revoke',
    body = JSON.stringify({ session: principal.session });
  assert.equal((await call(end, body)).status, 401);
  assert.equal((await call(end, body, 'control', schedule.key)).status, 401);
  assert.deepEqual(await (await call(end, body, 'control')).json(), { revoked: true });
  assert.equal((await reader.read()).done, true);
  assert.equal((await call()).status, 401);
  assert.equal((await call('/api/events')).status, 401);
  await stop();
  await start();
  assert.equal((await call()).status, 401);
  assert.equal(
    (
      await call('/api/state', undefined, {
        ...principal,
        device: randomUUID(),
        session: randomUUID(),
      })
    ).status,
    200,
  );
});

test('a signed first-use preference persists and cannot be treated as a new empty installation', async (t) => {
  const { run, start, stop, call } = await ownerHarness(t);
  assert.equal(run(['--provision']).status, 0);
  await start();
  const id = randomUUID();
  const setup = JSON.stringify({
    clientEventId: id,
    occurredAt: new Date().toISOString(),
    timeZone: 'UTC',
    goal: null,
  });
  const apply = () =>
    call(
      '/api/profile/setup',
      setup,
      undefined,
      undefined,
      undefined,
      { 'idempotency-key': id },
      'PUT',
    );
  const reply = await apply();
  assert.equal(reply.status, 200);
  const first = await reply.json();
  assert.equal(first.receipt.replayed, false);
  assert.equal(first.setup.goal, null);
  assert.equal(first.remindersEnabled, true);
  assert.equal(first.profile.last_period_start, null);
  assert.equal(run(['--check-service']).status, 1);
  await stop();
  assert.equal(run(['--provision']).status, 1);
  await start();
  const next = await (await apply()).json();
  assert.equal(next.receipt.replayed, true);
  assert.deepEqual(next.setup, first.setup);
});
