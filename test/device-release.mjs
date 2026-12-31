import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { privateServices, verifiedClient, pairedClient } from './route-harness.mjs';
import { DeviceAccess } from '../src/managed/authorization.ts';
import { DeviceSessions } from '../src/managed/devices.ts';

async function setup(t) {
  const s = await privateServices(t);
  const revoked = new Set();
  s.provider.revoke = async (id) => {
    s.trusted.delete(id);
    if (id === s.fields.session) s.fields.active = false;
    revoked.add(id);
  };
  const first = await verifiedClient(s);
  const start = await first.start();
  assert.equal(start.body.status, 'pending');
  assert.equal(start.body.pairingToken, undefined);
  const assignment = await s.attach(first.subject);
  const offer = await first.status();
  assert.equal(offer.body.status, 'ready');
  const code = offer.body.pairingToken;
  assert.match(code, /^[\w-]{43}$/);
  assert.equal((await first.start()).body.pairingToken, code);
  assert.equal((await first.pair(code, { 'x-herspace-scope': randomUUID() })).status, 409);
  const attempts = await Promise.all([first.pair(code), first.pair(code)]);
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 403]);
  const reply = attempts.find((r) => r.status === 200);
  assert.equal(reply.body.token, undefined);
  assert.equal(reply.body.renewal, undefined);
  assert.match(
    reply.headers['set-cookie'][0],
    /^__Host-herspace_device=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=\d+/,
  );
  assert.equal((await first.status()).status, 403);
  const web = pairedClient(s, first, reply);
  const owner = { ...assignment, web, user: first.user };
  const add = async (channel, user = owner.user) => {
    const request = await verifiedClient(s, channel, 'reconnect', user);
    const r = await request.start();
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'ready');
    const pair = await request.pair(r.body.pairingToken, {
      'x-herspace-scope': web.headers['x-herspace-scope'],
    });
    assert.equal(pair.headers['set-cookie'], undefined);
    assert.match(pair.body.token, /^[\w-]{43}$/);
    return { ...pairedClient(s, request, pair), issued: pair.body };
  };
  return { ...s, revoked, owner, web, first, add };
}
test('a trusted phone can resume after short access ends, with one recoverable rotation and no broader access', async (t) => {
  const s = await setup(t);
  const phone = await s.add('ios');
  const { token, renewal, recovery, renewUntil, serviceUntil } = phone.issued;
  assert.match(renewal, /^[\w-]{43}$/);
  assert.equal(new Set([token, renewal, recovery]).size, 3);
  assert.ok(Date.parse(renewUntil) <= Date.parse(serviceUntil));
  const previous = await phone.send('session');
  assert.equal(previous.body.renewal, undefined);
  s.db
    .prepare('UPDATE managed_devices SET issued=?,expires=? WHERE id=?')
    .run(Date.now() - 43201000, Date.now() - 1000, phone.id);
  assert.equal((await phone.send('state')).status, 401);
  const devices = (await s.web.send('devices')).body.devices;
  assert.equal(devices.find((d) => d.id === phone.id).expired, false);
  const refresh = (body, headers) => phone.send('session/refresh', { body, headers });
  const request = { renewal, rotation: randomUUID() };
  assert.equal((await refresh({})).status, 401);
  assert.equal((await refresh({ ...request, renewal: recovery })).status, 401);
  assert.equal((await refresh(request, { 'x-herspace-scope': randomUUID() })).status, 401);
  assert.equal((await refresh(request, { 'x-herspace-device': s.web.id })).status, 401);
  assert.equal((await s.web.send('session/refresh', { body: request })).status, 401);
  assert.equal(
    (
      await s.perform('/api/session/refresh', {
        client: 'android',
        headers: phone.headers,
        body: request,
      })
    ).status,
    401,
  );
  const answers = await Promise.all([refresh(request), refresh(request)]);
  const result = answers[0];
  assert.equal(result.status, 200);
  assert.equal(answers[1].status, 200);
  assert.deepEqual(answers[1].body, result.body);
  assert.equal(result.body.deviceId, phone.id);
  assert.equal(result.body.renewUntil, renewUntil);
  assert.notEqual(result.body.renewal, renewal);
  assert.notEqual(result.body.token, token);
  assert.equal(result.body.recovery, undefined);
  assert.equal((await refresh({ ...request, rotation: randomUUID() })).status, 401);
  assert.equal((await phone.send('state')).status, 401);
  const next = pairedClient(s, { client: 'ios', session: phone.identity }, result);
  assert.equal((await next.send('session')).body.authenticated, true);
  assert.equal((await refresh(request)).status, 401);
  assert.equal((await next.send('state')).status, 200);
  const storage = JSON.stringify(s.db.prepare('SELECT * FROM managed_renewals').all());
  for (const value of [token, renewal, request.rotation, result.body.token, result.body.renewal])
    assert.equal(storage.includes(value), false);
  const body = { renewal: result.body.renewal, rotation: randomUUID() };
  assert.equal((await next.send('session/logout', { body: {} })).status, 200);
  assert.equal((await next.send('session/refresh', { body })).status, 401);
  assert.equal(
    s.db.prepare('SELECT 1 FROM managed_renewals WHERE device=?').get(phone.id),
    undefined,
  );
});
test('renewal checks live membership, service availability and a fixed deadline without replacing a device', async (t) => {
  const s = await setup(t);
  const phone = await s.add('android');
  const body = { renewal: phone.issued.renewal, rotation: randomUUID() };
  const refresh = () => phone.send('session/refresh', { body });
  s.trusted.delete(phone.identity);
  s.fields.sessionOrganization = undefined;
  s.fields.membershipUnavailable = true;
  assert.equal((await refresh()).status, 503);
  s.fields.membershipUnavailable = false;
  const allowed = s.fields.memberships;
  s.fields.memberships = [];
  assert.equal((await refresh()).status, 401);
  s.fields.memberships = allowed;
  const service = s.db.prepare('UPDATE allocations SET status=? WHERE environment=?');
  service.run('suspended', phone.issued.scope);
  assert.equal((await refresh()).status, 503);
  service.run('ready', phone.issued.scope);
  assert.equal((await refresh()).status, 200);
  s.db
    .prepare('UPDATE managed_devices SET issued=?,expires=?,renewUntil=? WHERE id=?')
    .run(Date.now() - 5000, Date.now() - 2000, Date.now() - 1000, phone.id);
  assert.equal((await refresh()).status, 401);
  const devices = (await s.web.send('devices')).body.devices;
  assert.equal(devices.find((d) => d.id === phone.id).expired, true);
});
test('migration retains only an unexpired owner-bound renewal and pruning preserves that trust across a service break', async (t) => {
  const s = await setup(t);
  const good = await s.add('ios');
  const expired = await s.add('android');
  const changed = await s.add('ios');
  s.db.exec('DROP TABLE managed_device_trust');
  s.db
    .prepare('UPDATE managed_devices SET issued=?,expires=?,renewUntil=? WHERE id=?')
    .run(Date.now() - 80000, Date.now() - 40000, Date.now() - 1000, expired.id);
  s.db.prepare("UPDATE managed_renewals SET binding='replaced' WHERE device=?").run(changed.id);
  const access = new DeviceAccess(s.ledger, s.attempts, s.provider, s.config.routes);
  const devices = new DeviceSessions(access, {});
  assert.deepEqual(
    s.db
      .prepare('SELECT device FROM managed_device_trust')
      .all()
      .map((r) => r.device),
    [good.id],
  );
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(9 * 86400000);
  devices.prune();
  assert.deepEqual(
    s.db
      .prepare('SELECT device FROM managed_renewals')
      .all()
      .map((r) => r.device),
    [good.id],
  );
  const extend = s.db.prepare('UPDATE allocations SET end=? WHERE environment=?');
  extend.run(Date.now() + 30 * 86400000, good.issued.scope);
  const renew = (d) =>
    d.send('session/refresh', { body: { renewal: d.issued.renewal, rotation: randomUUID() } });
  assert.equal((await renew(expired)).status, 401);
  assert.equal((await renew(changed)).status, 401);
  const ok = await renew(good);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.deviceId, good.id);
  assert.equal(ok.body.trustedDevice, true);
  assert.equal(Date.parse(ok.body.expiresAt), Date.now() + 12 * 3600000);
  assert.equal((await s.web.send('session')).body.authenticated, false);
});

test('natural expiry still checks membership and all revocation pages, and actual revocation removes trust', async (t) => {
  const s = await setup(t);
  const phone = await s.add('android');
  s.trusted.delete(phone.identity);
  assert.equal((await phone.send('session')).body.authenticated, true);
  const id = phone.identity;
  const request = { renewal: phone.issued.renewal, rotation: randomUUID() };
  const rotate = () => phone.send('session/refresh', { body: request });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(8 * 86400000);
  s.db
    .prepare('UPDATE allocations SET end=? WHERE environment=?')
    .run(Date.now() + 10 * 86400000, phone.issued.scope);
  s.fields.sessionOverrides = { id: 'session_other' };
  assert.equal((await rotate()).status, 503);
  const queries = [];
  let revoked = false;
  s.fields.events = async (params) => {
    queries.push(params);
    if (!params.after) return { data: [], listMetadata: { after: 'page2' } };
    return {
      data: [{ event: 'session.revoked', data: { id: revoked ? id : 'session_another' } }],
      listMetadata: {},
    };
  };
  s.fields.memberships = [];
  assert.equal((await rotate()).status, 401);
  s.fields.memberships = undefined;
  const renewed = await rotate();
  assert.equal(renewed.status, 200);
  assert.deepEqual(
    queries.map((q) => q.after),
    [undefined, 'page2', undefined, 'page2'],
  );
  assert.ok(queries.every((q) => q.organizationId === s.config.WORKOS_ORG_ID));
  assert.equal(renewed.body.deviceId, phone.id);
  const next = pairedClient(s, { client: 'android', session: id }, renewed);
  revoked = true;
  const stopped = await next.send('session');
  assert.equal(stopped.body.authenticated, false);
  assert.equal(stopped.headers['x-herspace-session'], 'revoked');
  assert.equal(
    s.db.prepare('SELECT 1 FROM managed_device_trust WHERE device=?').get(phone.id),
    undefined,
  );
  assert.equal((await next.send('state')).status, 401);
  assert.equal(
    (
      await next.send('session/refresh', {
        body: { renewal: renewed.body.renewal, rotation: randomUUID() },
      })
    ).status,
    401,
  );
});

async function connected(s, device) {
  const res = await s.open(device, 'events?schedule=1');
  assert.equal(res.statusCode, 200);
  const [bytes] = await once(res, 'data', { signal: AbortSignal.timeout(3000) });
  assert.match(bytes.toString(), /^: connected/);
  const closed = new Promise((resolve) => res.once('close', resolve));
  return { res, closed };
}
test('an iPhone session without a listed organization loses access when membership cannot be confirmed', async (t) => {
  const s = await setup(t);
  const phone = await s.add('ios');
  s.trusted.delete(phone.identity);
  s.fields.sessionOrganization = undefined;
  assert.equal((await phone.send('session')).body.authenticated, true);
  assert.equal((await phone.send('state')).status, 200);
  const forwarded = s.effects.paths.length;
  s.fields.membershipUnavailable = true;
  assert.equal((await phone.send('session')).status, 503);
  assert.equal((await phone.send('state')).status, 503);
  s.fields.membershipUnavailable = false;
  s.fields.memberships = [];
  assert.equal((await phone.send('session')).body.authenticated, false);
  assert.equal((await phone.send('state')).status, 401);
  assert.equal((await phone.send('session/refresh', { body: {} })).status, 401);
  assert.equal(s.effects.paths.length, forwarded);
});

test('pair web, iOS and Android, rotate the phone, revoke it during a second stream and leave the other devices available', async (t) => {
  const s = await setup(t);
  const ios = await s.add('ios'),
    android = await s.add('android');
  for (const device of [s.web, ios, android]) {
    const status = await device.send('session');
    assert.equal(status.body.authenticated, true);
    assert.equal(status.body.synthetic, false);
    assert.equal(status.body.scope, s.owner.row.environment);
    assert.equal(status.body.deviceId, device.id);
    assert.equal(status.body.token, undefined);
    assert.equal((await device.send('state')).status, 200);
  }
  const list = (await s.web.send('devices')).body.devices;
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((d) => d.name).sort(), ['My android', 'My ios', 'My web']);
  assert.ok(
    list.every((d) => d.current === (d.id === s.web.id) && Number.isFinite(Date.parse(d.lastUsed))),
  );
  const firstStream = await connected(s, ios);
  const rotation = await ios.send('session/refresh', { body: {} });
  const next = pairedClient(s, { client: 'ios', session: ios.identity }, rotation);
  await firstStream.closed;
  assert.notEqual(next.headers.authorization, ios.headers.authorization);
  assert.equal(next.id, ios.id);
  assert.equal((await ios.send('state')).status, 401);
  assert.equal((await next.send('state')).status, 200);
  assert.equal((await android.send('state')).status, 200);
  const pending = await verifiedClient(s, 'android', 'reconnect', s.owner.user);
  const ticket = (await pending.start()).body.pairingToken;
  const stream = await connected(s, next);
  const remove = async (id, headers) => s.web.send('devices/' + id, { method: 'DELETE', headers });
  assert.equal((await remove(next.id)).status, 403);
  const fresh = await s.elevated(s.owner, s.web, 'revoke', next.id);
  assert.equal((await remove(android.id, fresh.headers)).status, 403);
  assert.equal(
    (await android.send('devices/' + next.id, { method: 'DELETE', headers: fresh.headers })).status,
    403,
  );
  const now = performance.now();
  const result = await remove(next.id, fresh.headers);
  assert.equal(result.status, 200);
  assert.equal(result.body.confirmationPending, false);
  await stream.closed;
  t.diagnostic(
    'Revocation through observed stream termination and confirmation ' +
      Math.ceil(performance.now() - now) +
      ' ms',
  );
  assert.equal(stream.res.complete, false);
  assert.ok(s.revoked.has(next.identity));
  assert.equal((await remove(next.id, fresh.headers)).status, 403);
  const invalid = await next.send('session');
  assert.equal(invalid.body.authenticated, false);
  assert.equal(invalid.headers['x-herspace-session'], 'revoked');
  assert.equal((await next.send('state')).status, 401);
  assert.equal((await next.send('session/refresh', { body: {} })).status, 401);
  assert.equal((await pending.pair(ticket)).status, 403);
  assert.equal((await s.web.send('devices')).body.devices.length, 2);
  assert.equal((await s.web.send('state')).status, 200);
  assert.equal((await android.send('state')).status, 200);
  const signout = await s.web.send('session/logout', { body: {} });
  assert.equal(signout.status, 200);
  assert.match(signout.headers['set-cookie'][0], /Max-Age=0/);
  assert.ok(s.revoked.has(s.first.session));
  assert.equal((await s.web.send('state')).status, 401);
  assert.equal((await android.send('state')).status, 200);
});
test('web cookie renewal is exclusive, wrong channels are rejected and unrevoked expiry is distinct from revocation', async (t) => {
  const s = await setup(t);
  const replies = await Promise.all([
    s.web.send('session/refresh', { body: {} }),
    s.web.send('session/refresh', { body: {} }),
  ]);
  assert.deepEqual(replies.map((v) => v.status).sort(), [200, 401]);
  const after = pairedClient(
    s,
    s.first,
    replies.find((r) => r.status === 200),
  );
  assert.equal(after.id, s.web.id);
  assert.notEqual(s.web.headers.cookie, after.headers.cookie);
  assert.equal((await s.web.send('state')).status, 401);
  const delayed = await s.web.send('session');
  assert.equal(delayed.body.authenticated, false);
  assert.equal(delayed.headers['set-cookie'], undefined);
  assert.equal((await after.send('state')).status, 200);
  const phone = await s.add('android');
  assert.equal(
    (await s.perform('/api/state', { client: 'ios', headers: after.headers })).status,
    403,
  );
  assert.equal((await s.perform('/api/state', { headers: phone.headers })).status, 403);
  s.db.prepare('UPDATE managed_devices SET expires=? WHERE id=?').run(Date.now() - 10, phone.id);
  const expired = await phone.send('session');
  assert.equal(expired.body.authenticated, false);
  assert.equal(expired.headers['x-herspace-session'], 'expired');
  const denied = await phone.send('state');
  assert.equal(denied.status, 401);
  assert.equal(denied.headers['x-herspace-session'], 'expired');
  const db = s.db.prepare('SELECT * FROM managed_devices').all();
  assert.ok(!JSON.stringify(db).includes(after.headers.cookie.split('=')[1]));
  assert.ok(!JSON.stringify(db).includes(phone.headers.authorization.split(' ')[1]));
});
test('a remote revocation outage fails closed locally with durable pending confirmation and safe retry', async (t) => {
  const s = await setup(t);
  const phone = await s.add('android');
  const revoke = await s.elevated(s.owner, s.web, 'revoke', phone.id);
  const working = s.provider.revoke;
  s.provider.revoke = async () => {
    throw new Error('unavailable');
  };
  s.effects.blocked = true;
  const removed = await s.web.send('devices/' + phone.id, {
    headers: revoke.headers,
    method: 'DELETE',
  });
  assert.deepEqual(removed.body, { revoked: true, confirmationPending: true });
  assert.equal((await phone.send('state')).status, 401);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM session_revocations').get().n, 2);
  s.effects.blocked = false;
  s.provider.revoke = working;
  s.db.prepare('UPDATE session_revocations SET due=0').run();
  const { DeviceAccess } = await import('../src/managed/authorization.ts');
  const { DeviceSessions } = await import('../src/managed/devices.ts');
  const { PersonalRoutes } = await import('../src/managed/routing.ts');
  const service = new DeviceAccess(s.ledger, s.attempts, s.provider, s.config.routes);
  const recovery = new DeviceSessions(service, new PersonalRoutes(service));
  await recovery.revocations.flush();
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM session_revocations').get().n, 0);
  assert.ok(s.revoked.has(phone.identity));
  assert.equal((await phone.send('state')).status, 401);
});
