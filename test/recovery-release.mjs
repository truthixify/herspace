import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { privateServices, pairedClient, verifiedClient } from './route-harness.mjs';
import { DraftFile } from '../www/src/native/queue.ts';
import { PhoneTransport } from '../www/src/native/runtime.ts';

globalThis.__HERSPACE_DEV__ = false;
function reservations(s) {
  return s.db
    .prepare(
      'SELECT owner,environment,job,sprite,status,reserved,creation FROM allocations ORDER BY environment',
    )
    .all();
}
async function prepare(t) {
  const s = await privateServices(t);
  s.provider.revoke = async (id) => {
    s.trusted.delete(id);
    if (s.fields.session === id) s.fields.active = false;
  };
  const a = await s.account();
  assert.equal((await a.web.captured('profile/setup', {}, randomUUID(), 'PUT')).status, 200);
  const saved = await a.web.captured('logs', { free_text: randomUUID(), pain_level: 0 });
  assert.equal(saved.status, 200);
  assert.equal(
    (await a.web.send('consents/voice', { method: 'PUT', body: { granted: false, version: 1 } }))
      .status,
    200,
  );
  return { s, a, record: saved.body.log };
}
test('unknown, expired, cross-purpose and mismatched protected recovery never reserve capacity or call a runtime', async (t) => {
  const s = await privateServices(t);
  const initial = reservations(s);
  const capacity = s.ledger.availability().places;
  for (const client of ['ios', 'android', 'web']) {
    const attempt = await verifiedClient(s, client, 'reconnect');
    assert.equal((await attempt.start()).status, 404);
    assert.equal((await attempt.status()).status, 404);
    const tryCreate = await s.perform('/api/account/start', {
      client,
      headers: attempt.headers,
      body: { terms: 'active' },
    });
    assert.equal(tryCreate.status, 403);
    const enroll = await verifiedClient(s, client, 'start');
    const wrongAccount = await s.perform('/api/account/start', {
      client,
      headers: { ...enroll.headers, 'x-herspace-scope': randomUUID() },
      body: { terms: 'active' },
    });
    assert.equal(wrongAccount.status, 409);
    s.db.prepare('UPDATE identity_attempts SET expires=0 WHERE operation=?').run(attempt.operation);
    assert.equal((await attempt.start()).status, 403);
  }
  assert.deepEqual(reservations(s), initial);
  assert.equal(s.db.prepare('SELECT count(*) n FROM managed_devices').get().n, 0);
  assert.equal(s.db.prepare('SELECT count(*) n FROM managed_pairings').get().n, 0);
  assert.equal(s.ledger.availability().places, capacity);
  assert.equal(s.effects.paths.length, 0);
});
test('replacement without the old device recovers accepted records, declined sharing and the same schedule at zero capacity', async (t) => {
  const { s, a, record } = await prepare(t);
  const before = reservations(s);
  s.config.offer.HERSPACE_PILOT_CAPACITY = 1;
  const state = (await a.web.send('state')).body;
  assert.equal((await s.perform('/api/session')).body.capabilities.enroll, false);
  const first = await verifiedClient(s, 'ios', 'reconnect', a.user);
  const found = await first.start();
  const old = pairedClient(s, first, await first.pair(found.body.pairingToken));
  s.db.prepare('UPDATE managed_devices SET expires=0 WHERE id=?').run(old.id);
  const fresh = await verifiedClient(s, 'android', 'reconnect', a.user);
  assert.equal((await fresh.start()).body.reference, found.body.reference);
  const offered = await fresh.status();
  assert.equal(offered.body.status, 'ready');
  const android = pairedClient(s, fresh, await fresh.pair(offered.body.pairingToken));
  assert.equal(android.headers['x-herspace-scope'], a.row.environment);
  const restored = (await android.send('state')).body;
  assert.equal(restored.consents.find((d) => d.purpose === 'voice').permission, 'declined');
  assert.equal(restored.reminderSchedule.revision, state.reminderSchedule.revision);
  const history = (await android.send('history/log/' + record.id)).body;
  assert.equal(history.value.free_text, record.free_text);
  assert.equal(history.value.pain_level, 0);
  const devices = (await android.send('devices')).body.devices;
  const previous = devices.find((d) => d.id === old.id);
  assert.equal(previous.expired, true);
  assert.equal(previous.platform, 'ios');
  assert.equal(previous.current, false);
  assert.equal(devices.find((d) => d.id === android.id).current, true);
  const approval = await s.elevated(a, android, 'revoke', old.id);
  assert.equal(
    (await android.send('devices/' + old.id, { method: 'DELETE', headers: approval.headers }))
      .status,
    200,
  );
  assert.equal((await old.send('session')).headers['x-herspace-session'], 'revoked');
  assert.equal((await old.send('state')).status, 401);
  assert.equal(
    (await android.send('devices')).body.devices.some((d) => d.id === old.id),
    false,
  );
  assert.deepEqual(reservations(s), before);
});
async function protectedPhone(t) {
  const { s, a } = await prepare(t);
  const origin = s.config.HERSPACE_ACCESS_ORIGIN;
  let local, book;
  const file = new DraftFile({
    drafts: async () => ({ value: book }),
    saveDrafts: async (args) => {
      book = args.value;
    },
  });
  const bridge = {
    open: async () => ({ origin, debug: false, session: local }),
    store: async (args) => {
      local = args.session;
    },
  };
  const load = () => {
    const phone = new PhoneTransport('ios', bridge);
    phone.protectedTarget = () => file.binding();
    phone.onForget = (keep) => (keep ? file.seal() : file.clear());
    return phone;
  };
  const prior = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prior;
  });
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.origin !== origin) return prior(input, options);
    const result = await s.perform(url.pathname + url.search, {
      client: 'ios',
      method: options.method,
      headers: Object.fromEntries(new Headers(options.headers)),
      body: options.body ? JSON.parse(options.body) : undefined,
    });
    return new Response(result.raw, {
      status: result.status,
      headers: {
        'content-type': 'application/json',
        ...(result.headers['x-herspace-session']
          ? { 'x-herspace-session': result.headers['x-herspace-session'] }
          : {}),
      },
    });
  };
  const send = (phone, attempt, path, body) =>
    phone.send(path, { headers: attempt.headers, method: 'POST', body: JSON.stringify(body) });
  const pair = (phone, attempt, offered) =>
    send(phone, attempt, 'devices/pair', {
      name: 'iOS',
      reconnect: true,
      pairingToken: offered.body.pairingToken,
    });
  const phone = load();
  const attempt = await verifiedClient(s, 'ios', 'reconnect', a.user);
  const paired = await pair(phone, attempt, await attempt.start());
  assert.equal(paired.status, 200);
  const initial = await paired.json();
  assert.ok(initial.recovery && initial.token !== initial.recovery);
  assert.equal(
    (
      await phone.send(
        'session/refresh',
        {
          method: 'POST',
          body: '{}',
          headers: { 'x-herspace-device': initial.deviceId, 'x-herspace-scope': initial.scope },
        },
        initial,
      )
    ).status,
    200,
  );
  assert.equal(JSON.parse(local).recovery, initial.recovery);
  const queue = await file.open({ scope: initial.scope, endpoint: origin });
  const event = randomUUID();
  await queue.append({
    clientEventId: event,
    origin: 'ios',
    timeZone: 'UTC',
    occurredAt: new Date().toISOString(),
    episodeId: null,
    payload: {
      free_text: randomUUID(),
      pain_level: 0,
      symptoms: [],
      energy_level: null,
      hydration_glasses: null,
      sleep_hours: null,
      mood: null,
      currentOrRecentPregnancy: false,
      minimumLevel: 'normal',
    },
  });
  s.db.prepare('UPDATE managed_devices SET expires=0 WHERE id=?').run(initial.deviceId);
  const expired = await phone.send('session', {});
  assert.equal(expired.headers.get('x-herspace-session'), 'expired');
  assert.equal(phone.paired, false);
  assert.deepEqual(Object.keys(JSON.parse(local)).sort(), ['origin', 'recovery']);
  assert.equal((await file.binding()).pending, 1);
  const resumed = load();
  await resumed.prepare();
  assert.ok(await resumed.needsRecovery());
  return {
    s,
    a,
    initial,
    resumed,
    send,
    pair,
    queue,
    file,
    event,
    origin,
    load,
    session: () => local,
  };
}
test('expired install retains the sealed local queue through restart, rejects wrong ownership and restores only with fresh verification', async (t) => {
  const { s, a, initial, resumed, send, pair, file, event, origin } = await protectedPhone(t);
  const second = await s.account();
  const before = reservations(s);
  const other = await verifiedClient(s, 'ios', 'reconnect', second.user);
  assert.equal((await send(resumed, other, 'account/start', { reconnect: true })).status, 409);
  assert.equal((await pair(resumed, other, await other.start())).status, 409);
  assert.equal(resumed.paired, false);
  assert.equal((await file.binding()).pending, 1);
  const good = await verifiedClient(s, 'ios', 'reconnect', a.user);
  assert.equal((await send(resumed, good, 'account/start', { reconnect: true })).status, 200);
  assert.equal((await pair(resumed, good, await good.status())).status, 200);
  assert.equal(resumed.paired, true);
  const queue = await file.open({ scope: initial.scope, endpoint: origin });
  assert.deepEqual(
    queue.read().book.items.map((d) => d.clientEventId),
    [event],
  );
  assert.deepEqual(reservations(s), before);
});
test('a device revoked after expiry deletes sealed local work on verified contact and the recovery value grants no access', async (t) => {
  const { s, a, initial, resumed, file, session } = await protectedPhone(t);
  const headers = { 'x-herspace-recovery': initial.recovery };
  assert.equal((await s.perform('/api/state', { headers, client: 'ios' })).status, 403);
  assert.equal((await s.perform('/api/session', { headers, client: 'web' })).status, 403);
  assert.equal((await s.perform('/api/session', { headers, client: 'android' })).status, 409);
  assert.equal(
    (await s.perform('/api/session', { headers, client: 'ios' })).body.authenticated,
    false,
  );
  assert.equal(
    (
      await s.perform('/api/state', {
        headers: { authorization: 'Bearer ' + initial.recovery },
        client: 'ios',
      })
    ).status,
    401,
  );
  const revoke = await s.elevated(a, a.web, 'revoke', initial.deviceId);
  assert.equal(
    (await a.web.send('devices/' + initial.deviceId, { method: 'DELETE', headers: revoke.headers }))
      .status,
    200,
  );
  assert.equal((await file.binding()).pending, 1);
  const contact = await resumed.send('session', {});
  assert.equal(contact.headers.get('x-herspace-session'), 'revoked');
  assert.equal((await contact.json()).authenticated, false);
  assert.equal(await file.binding(), undefined);
  assert.equal(session(), undefined);
  assert.equal(resumed.paired, false);
});

test('revocation racing a second pairing clears the old queue without connecting or moving data', async (t) => {
  const { s, a, initial, resumed, pair, file, session } = await protectedPhone(t);
  const approval = await s.elevated(a, a.web, 'revoke', initial.deviceId);
  assert.equal(
    (
      await a.web.send('devices/' + initial.deviceId, {
        method: 'DELETE',
        headers: approval.headers,
      })
    ).status,
    200,
  );
  const fresh = await verifiedClient(s, 'ios', 'reconnect', a.user);
  const offered = await fresh.start();
  assert.equal(offered.body.status, 'ready');
  const before = s.db.prepare('SELECT count(*) n FROM managed_devices').get().n;
  await assert.rejects(pair(resumed, fresh, offered), /disconnected/);
  assert.equal(s.db.prepare('SELECT count(*) n FROM managed_devices').get().n, before);
  assert.equal(resumed.paired, false);
  assert.equal(await file.binding(), undefined);
  assert.equal(session(), undefined);
});
