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
async function pairedPhone(t) {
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
    privacy: async () => ({ active: true, locked: false }),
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
  return { s, a, origin, file, bridge, load, send, pair, phone, initial, session: () => local };
}
test('a phone follows an early server expiry and a shorter service cutoff without prompting or renewing past it', async (t) => {
  const { s, initial, load, session, origin } = await pairedPhone(t);
  const requests = [];
  const regular = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    if (new URL(input).origin === origin) requests.push(new URL(input).pathname);
    return regular(input, options);
  };
  const phone = load();
  phone.suspended = true;
  s.db
    .prepare('UPDATE managed_devices SET issued=?,expires=? WHERE id=?')
    .run(Date.now() - 43201000, Date.now() - 1000, initial.deviceId);
  const resumed = await phone.send('session', {});
  assert.equal((await resumed.json()).authenticated, true);
  assert.deepEqual(requests, ['/api/session', '/api/session/refresh', '/api/session']);
  const now = JSON.parse(session());
  assert.notEqual(now.token, initial.token);
  assert.equal(now.scope, initial.scope);
  const cutoff = Date.now() + 60000;
  s.db.prepare('UPDATE allocations SET end=? WHERE environment=?').run(cutoff, initial.scope);
  const verified = await phone.send('session', {});
  assert.equal((await verified.json()).authenticated, true);
  const shortened = JSON.parse(session());
  for (const field of ['serviceUntil', 'renewUntil', 'expiresAt'])
    assert.equal(Date.parse(shortened[field]), cutoff);
  assert.equal(shortened.token, now.token);
  const restart = load();
  await restart.prepare();
  assert.equal(restart.pairing.expiresAt, shortened.expiresAt);
  assert.equal((await restart.send('session', {})).status, 200);
  assert.equal(requests.filter((p) => p === '/api/session/refresh').length, 1);
});
test('renewing on the first rejected write never resubmits the change or replays verification', async (t) => {
  const { s, initial, phone, origin, session } = await pairedPhone(t);
  s.db
    .prepare('UPDATE managed_devices SET issued=?,expires=? WHERE id=?')
    .run(Date.now() - 43201000, Date.now() - 1000, initial.deviceId);
  const requests = [];
  const normal = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    if (new URL(input).origin === origin) requests.push(new URL(input).pathname);
    return normal(input, options);
  };
  const init = {
    method: 'POST',
    headers: {
      'X-HerSpace-Device': initial.deviceId,
      'X-HerSpace-Scope': initial.scope,
      'Content-Type': 'application/json',
      'X-HerSpace-Request': '1',
    },
    body: '{}',
  };
  await assert.rejects(phone.send('session/logout', init, initial), /Access restored/);
  assert.deepEqual(requests, ['/api/session/logout', '/api/session/refresh']);
  assert.equal(phone.paired, true);
  assert.notEqual(JSON.parse(session()).token, initial.token);
  assert.equal((await phone.send('session/logout', init, initial)).status, 200);
  assert.equal(phone.paired, false);
});
test('a relaunch recovers a dropped overnight rotation without another pairing, even after a second outage', async (t) => {
  const { s, initial, phone, load, bridge, session, origin } = await pairedPhone(t);
  const before = reservations(s);
  const value = JSON.parse(session());
  assert.equal(value.renewal, initial.renewal);
  const expires = Date.now() - 1500;
  s.db
    .prepare('UPDATE managed_devices SET issued=?,expires=? WHERE id=?')
    .run(expires - 43200000, expires, initial.deviceId);
  await bridge.store({
    session: JSON.stringify({
      ...value,
      expiresAt: new Date(expires).toISOString(),
      offlineLimit: 0,
    }),
  });
  const regular = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input, init) => {
    if (new URL(input).origin !== origin) return regular(input, init);
    const route = new URL(input).pathname;
    requests.push(route);
    const answer = await regular(input, init);
    if (requests.length === 1) {
      assert.equal(answer.status, 200);
      throw new TypeError('interrupted after commit');
    }
    return answer;
  };
  const first = load();
  first.suspended = true;
  bridge.privacy = async () => ({ active: true, locked: true });
  await assert.rejects(first.send('session', {}), /Unlock/);
  assert.deepEqual(requests, []);
  bridge.privacy = async () => ({ active: true, locked: false });
  await assert.rejects(first.send('session', {}), /interrupted/);
  assert.deepEqual(requests, ['/api/session/refresh']);
  const pending = JSON.parse(session());
  assert.ok(pending.rotation);
  assert.equal(pending.renewal, initial.renewal);
  const restarted = load();
  restarted.suspended = true;
  s.db.prepare("UPDATE allocations SET status='suspended' WHERE environment=?").run(initial.scope);
  assert.equal((await restarted.send('session', {})).status, 503);
  assert.equal(restarted.paired, true);
  assert.deepEqual(JSON.parse(session()), pending);
  s.db.prepare("UPDATE allocations SET status='ready' WHERE environment=?").run(initial.scope);
  const resumed = load();
  resumed.suspended = true;
  const result = await resumed.send('session', {});
  assert.equal((await result.json()).authenticated, true);
  assert.deepEqual(requests, [
    '/api/session/refresh',
    '/api/session/refresh',
    '/api/session/refresh',
    '/api/session',
  ]);
  const after = JSON.parse(session());
  assert.equal(after.rotation, undefined);
  assert.equal(after.recovery, initial.recovery);
  assert.equal(after.deviceId, initial.deviceId);
  assert.equal(after.scope, initial.scope);
  assert.equal(after.renewUntil, initial.renewUntil);
  assert.equal(after.offlineLimit, 0);
  assert.notEqual(after.renewal, initial.renewal);
  assert.notEqual(after.token, initial.token);
  assert.equal('renewal' in resumed.pairing, false);
  assert.equal('token' in resumed.pairing, false);
  assert.deepEqual(reservations(s), before);
  assert.equal((await (await load().send('session', {})).json()).authenticated, true);
  assert.equal(requests.filter((path) => path === '/api/session/refresh').length, 3);
  assert.equal(phone.pairing.scope, after.scope);
});
test('a phone recovers a lost rotation after both its reply and the service window have expired', async (t) => {
  const { s, load, initial, session, origin } = await pairedPhone(t);
  const before = reservations(s);
  const exchanges = s.fields.exchanges;
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(initial.expiresAt) + 1000 });
  assert.ok(Date.now() < Date.parse(initial.serviceUntil));
  const send = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input, options) => {
    if (new URL(input).origin !== origin) return send(input, options);
    const path = new URL(input).pathname;
    const result = await send(input, options);
    requests.push([path, result.status]);
    if (requests.length === 1) {
      assert.equal(result.status, 200);
      throw new TypeError('Connection interrupted after rotation');
    }
    return result;
  };
  await assert.rejects(load().send('session', {}), /interrupted after rotation/);
  const pending = JSON.parse(session());
  assert.ok(pending.rotation);
  t.mock.timers.tick(8 * 86400000);
  assert.ok(Date.now() > Date.parse(initial.serviceUntil));
  assert.equal((await load().send('session', {})).status, 503);
  assert.deepEqual(JSON.parse(session()), pending);
  const end = Date.now() + 3600000;
  s.db
    .prepare("UPDATE allocations SET end=?,status='ready',reason=NULL WHERE environment=?")
    .run(end, initial.scope);
  const phone = load();
  phone.suspended = true;
  const resumed = await (await phone.send('session', {})).json();
  assert.equal(resumed.authenticated, true);
  assert.equal(resumed.deviceId, initial.deviceId);
  assert.equal(Date.parse(resumed.expiresAt), end);
  assert.deepEqual(requests, [
    ['/api/session/refresh', 200],
    ['/api/session/refresh', 503],
    ['/api/session/refresh', 200],
    ['/api/session/refresh', 200],
    ['/api/session', 200],
  ]);
  const saved = JSON.parse(session());
  assert.equal(saved.scope, initial.scope);
  assert.equal(saved.recovery, initial.recovery);
  assert.equal(saved.rotation, undefined);
  assert.notEqual(saved.renewal, initial.renewal);
  assert.equal(s.fields.exchanges, exchanges);
  assert.deepEqual(reservations(s), before);
});
test('a protected phone resumes its own renewed service after eight days without losing pending work', async (t) => {
  const { s, load, file, origin, initial, session } = await pairedPhone(t);
  const before = reservations(s);
  const exchanges = s.fields.exchanges;
  const scope = initial.scope;
  const queue = await file.open({ scope, endpoint: origin });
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
  queue.close();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(8 * 86400000);
  const counts = s.effects.paths.length;
  const closed = load();
  closed.suspended = true;
  await closed.prepare();
  assert.equal(closed.termElapsed, true);
  assert.ok(
    s.db.prepare('SELECT end FROM allocations WHERE environment=?').get(scope).end < Date.now(),
  );
  assert.ok(
    s.db.prepare('SELECT 1 FROM managed_device_trust WHERE device=?').get(initial.deviceId),
  );
  const pause = await closed.send('session', {});
  assert.equal(pause.status, 503);
  assert.equal(closed.paired, true);
  assert.equal(s.effects.paths.length, counts);
  const pending = JSON.parse(session());
  assert.ok(pending.rotation);
  assert.equal(pending.renewal, initial.renewal);
  assert.equal((await file.binding()).pending, 1);
  assert.ok(Date.parse(closed.pairing.expiresAt) < Date.now());
  const end = Date.now() + 6 * 3600000;
  s.db
    .prepare("UPDATE allocations SET end=?,status='ready',reason=NULL WHERE environment=?")
    .run(end, scope);
  const relaunched = load();
  relaunched.suspended = true;
  const resumed = await relaunched.send('session', {});
  assert.equal(resumed.status, 200);
  const answer = await resumed.json();
  assert.equal(answer.authenticated, true);
  assert.equal(answer.deviceId, initial.deviceId);
  assert.equal(answer.scope, scope);
  assert.equal(Date.parse(answer.expiresAt), end);
  const current = JSON.parse(session());
  assert.equal(current.rotation, undefined);
  assert.equal(current.recovery, initial.recovery);
  assert.notEqual(current.token, initial.token);
  assert.notEqual(current.renewal, initial.renewal);
  assert.equal(Date.parse(current.serviceUntil), end);
  assert.equal((await (await load().send('session', {})).json()).authenticated, true);
  assert.equal(s.fields.exchanges, exchanges);
  assert.deepEqual(reservations(s), before);
  const drafts = await file.open({ scope, endpoint: origin });
  assert.deepEqual(
    drafts.read().book.items.map((item) => item.clientEventId),
    [event],
  );
  drafts.close();
});

async function protectedPhone(t) {
  const { s, a, origin, file, load, send, pair, phone, initial, session } = await pairedPhone(t);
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
  assert.equal(JSON.parse(session()).recovery, initial.recovery);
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
  assert.deepEqual(Object.keys(JSON.parse(session())).sort(), ['origin', 'recovery']);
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
    session,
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

test('an expired installation without drafts still binds lookup and pairing to its previous owner', async (t) => {
  const { s, a, initial, resumed, pair, file } = await protectedPhone(t);
  await file.clear();
  assert.equal(await file.binding(), undefined);
  assert.equal(await resumed.needsRecovery(), true);
  const other = await s.account();
  const before = reservations(s);
  const lookup = (attempt) =>
    resumed.send('account/status', {
      method: 'GET',
      headers: { ...attempt.headers, 'x-herspace-client': 'reconnect' },
    });
  const wrong = await verifiedClient(s, 'ios', 'reconnect', other.user);
  const absent = await verifiedClient(s, 'ios', 'reconnect');
  const priorRequests = s.effects.paths.length;
  assert.equal((await lookup(wrong)).status, 409);
  assert.equal((await lookup(absent)).status, 409);
  assert.equal((await pair(resumed, wrong, await wrong.status())).status, 409);
  assert.equal(s.effects.paths.length, priorRequests);
  assert.equal(resumed.paired, false);
  const same = await verifiedClient(s, 'ios', 'reconnect', a.user);
  const current = await lookup(same);
  assert.equal(current.status, 200);
  const restored = await pair(resumed, same, { body: await current.json() });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).scope, initial.scope);
  assert.deepEqual(reservations(s), before);
});

test('the hosted entry lookup requires a current offer before consent and spends nothing', async (t) => {
  const s = await privateServices(t);
  const first = await verifiedClient(s, 'ios', 'start');
  const before = reservations(s);
  const lookup = async () => {
    const response = await first.status();
    assert.equal(response.status, 200);
    assert.equal(response.body.status, 'unavailable');
    assert.equal(response.body.reference, first.operation);
    assert.equal('pairingToken' in response.body, false);
    return response.body;
  };
  const initial = await lookup();
  assert.deepEqual(initial.enrollment, s.ledger.availability());
  s.config.offer.HERSPACE_PILOT_CAPACITY = 0;
  assert.equal((await lookup()).enrollment, undefined);
  s.config.offer.HERSPACE_PILOT_CAPACITY = 1;
  s.config.offer.HERSPACE_PILOT_BUDGET_CENTS = 0;
  assert.equal((await lookup()).enrollment, undefined);
  s.config.offer.HERSPACE_PILOT_BUDGET_CENTS = 100;
  s.config.offer.HERSPACE_PILOT_REVISION = 'changed';
  assert.equal((await lookup()).enrollment.revision, 'changed');
  assert.equal((await first.start()).status, 409);
  assert.deepEqual(reservations(s), before);
  assert.equal(s.effects.paths.length, 0);
});
