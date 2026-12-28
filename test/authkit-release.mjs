import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { harness, isolated, issuer, secret } from './identity-harness.mjs';
import { challenge } from '../src/managed/authkit.ts';
import { Attempts } from '../src/managed/attempts.ts';
import { managedSettings } from '../src/managed/settings.ts';
import { spawnSync } from 'node:child_process';
const input = (verifier, purpose = 'start') => ({
  operation: randomUUID(),
  purpose,
  installation: secret(),
  challenge: challenge(verifier),
});
const open = async (perform, client = 'web', purpose = 'start') => {
  const verifier = secret();
  const data = input(verifier, purpose);
  const begin = await perform('/api/identity/start', { client, body: data });
  assert.equal(begin.status, 200);
  const { attempt, ticket } = begin.body;
  const path = '/api/identity/open?ticket=' + ticket;
  const start = await perform(path, { navigation: true });
  assert.equal(start.status, 303);
  assert.equal((await perform(path, { navigation: true })).status, 403);
  const cookie = start.headers['set-cookie'][0];
  assert.match(cookie, /Secure; Path=\/; HttpOnly; SameSite=Lax/);
  const redirect = new URL(start.headers.location);
  assert.equal(redirect.origin, 'https://api.workos.com');
  const params = redirect.searchParams;
  assert.equal(params.get('screen_hint'), purpose === 'start' ? 'sign-up' : 'sign-in');
  assert.equal(params.get('provider'), 'authkit');
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('max_age'), '0');
  assert.ok(params.get('code_challenge') !== data.challenge);
  assert.equal(params.get('redirect_uri'), 'https://access.herspace.invalid/api/identity/callback');
  const callback = (result = 'code=' + secret(), stored = cookie.split(';')[0]) =>
    perform('/api/identity/callback?state=' + params.get('state') + '&' + result, {
      navigation: true,
      headers: { cookie: stored },
    });
  return { callback, params, client, data, attempt, verifier };
};
test('missing access configuration stops without creating a registry or exposing secrets', (t) => {
  const { config } = isolated(t);
  const p = spawnSync(process.execPath, ['dist/release/access/server.js'], {
    env: {
      HERSPACE_ACCESS_DB_PATH: config.HERSPACE_ACCESS_DB_PATH,
      WORKOS_API_KEY: config.WORKOS_API_KEY,
    },
    encoding: 'utf8',
  });
  assert.equal(p.status, 1);
  assert.match(p.stderr, /WORKOS_CLIENT_ID/);
  assert.ok(!p.stderr.includes(config.WORKOS_API_KEY));
  assert.equal(existsSync(config.HERSPACE_ACCESS_DB_PATH), false);
  assert.throws(() =>
    managedSettings({ ...config, HERSPACE_LINK_ORIGIN: config.HERSPACE_ACCESS_ORIGIN }),
  );
});
test('web, iOS and Android use independent returns with client proof and no profile in the redirect', async (t) => {
  const { config, perform, fields } = await harness(t);
  const web = await perform('/api/session');
  assert.equal(web.body.synthetic, false);
  assert.equal(web.body.authenticated, false);
  assert.ok(!('profile' in web.body));
  for (const client of ['web', 'ios', 'android']) {
    const { callback, params, attempt, verifier, data } = await open(
      perform,
      client,
      client === 'ios' ? 'reconnect' : 'start',
    );
    assert.equal(params.get('organization_id'), config.WORKOS_ORG_ID);
    assert.equal((await callback('code=a&code=b')).status, 400);
    assert.equal((await callback('code=a', '__Host-herspace_auth=' + secret())).status, 403);
    const response = await callback();
    assert.equal(response.status, 303);
    const location = response.headers.location;
    const dest = new URL(location);
    assert.equal(
      dest.origin + dest.pathname,
      client === 'web'
        ? config.HERSPACE_ACCESS_ORIGIN + '/app/return'
        : config.HERSPACE_LINK_ORIGIN + '/identity/return',
    );
    assert.equal(dest.search, '');
    assert.ok(
      [
        fields.user,
        fields.session,
        verifier,
        attempt,
        data.operation,
        fields.options.code,
        fields.options.codeVerifier,
      ].every((s) => !location.includes(s)),
    );
    assert.equal(challenge(fields.options.codeVerifier), params.get('code_challenge'));
    assert.equal((await callback()).status, 403);
    const body = { attempt, verifier, reply: dest.hash.slice(1) };
    const send = (b = body, channel = client) =>
      perform('/api/identity/complete', { client: channel, body: b });
    assert.equal((await send(body, client === 'web' ? 'ios' : 'web')).status, 403);
    assert.equal((await send({ ...body, verifier: secret() })).status, 403);
    const result = await send();
    assert.equal(result.status, 200);
    assert.equal(result.body.result, 'verified');
    assert.equal(result.body.operation, data.operation);
    assert.equal(result.body.purpose, data.purpose);
    assert.ok(!JSON.stringify(result.body).includes(fields.user));
    assert.equal((await send()).status, 403);
    assert.ok(!readFileSync(config.HERSPACE_ACCESS_DB_PATH + '-wal').includes(result.body.proof));
  }
  assert.equal(fields.exchanges, 3);
});
test('cancelled, superseded, revoked and mismatched accounts cannot reuse an earlier result', async (t) => {
  const { perform, fields } = await harness(t);
  const prior = await open(perform);
  const cancel = await perform('/api/identity/cancel', {
    body: { attempt: prior.attempt, verifier: prior.verifier },
  });
  assert.equal(cancel.status, 200);
  assert.equal((await prior.callback()).status, 403);
  const older = await open(perform);
  const next = await perform('/api/identity/start', {
    body: { ...input(secret()), installation: older.data.installation },
  });
  assert.equal(next.status, 200);
  assert.equal((await older.callback()).status, 403);
  assert.equal(fields.exchanges, 0);
  for (const [success, error] of [
    [false, 'error=access_denied'],
    [false, 'error=other'],
    [false, undefined],
    [true, undefined],
  ]) {
    fields.active = success;
    if (success) fields.user = 'user_' + randomUUID().replaceAll('-', '');
    const { attempt, verifier, callback } = await open(perform);
    const out = await callback(error);
    const result = await perform('/api/identity/complete', {
      body: { attempt, verifier, reply: new URL(out.headers.location).hash.slice(1) },
    });
    assert.equal(
      result.body.result,
      success ? 'verified' : error === 'error=access_denied' ? 'cancelled' : 'failed',
    );
    assert.equal(Boolean(result.body.proof), success);
  }
  assert.equal(fields.exchanges, 2);
});
test('WorkOS SDK verification and independent session checks reject stale, expired, wrong org, issuer, app, subject, impersonation and unverified email', async (t) => {
  const { config } = isolated(t);
  const { provider, fields } = issuer(config);
  const exchange = () => provider.exchange(secret(), secret(), Date.now());
  for (const claims of [
    { iss: 'https://other.invalid' },
    { exp: 2 },
    { client_id: 'other' },
    { org_id: 'org_wrong' },
    { sub: 'user_wrong' },
    { auth_time: 1 },
    { act: {} },
    { sub_profile: 'agent' },
    { iat: 0 },
  ]) {
    fields.claims = claims;
    await assert.rejects(exchange);
  }
  fields.claims = {};
  fields.verified = false;
  await assert.rejects(exchange);
  fields.verified = true;
  assert.equal((await exchange()).user, fields.user);
});
test('proof is fresh, single-use and bound to the initiating owner, operation, purpose and device', async (t) => {
  const { config } = isolated(t);
  const { provider, fields } = issuer(config);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new Attempts(db, config, provider);
  const current = { subject: store.subject(fields.user), device: randomUUID() };
  const flow = async () => {
    const verifier = secret();
    const data = input(verifier, 'export');
    const { attempt, ticket } = store.start('web', data, current);
    const { url, browser } = store.launch(ticket);
    const { reply } = await store.callback(
      new URL(url).searchParams.get('state'),
      browser,
      secret(),
      false,
    );
    return store.complete('web', { attempt, reply, verifier }, current);
  };
  assert.throws(() => store.start('web', input(secret(), 'export')));
  const result = await flow();
  assert.equal(result.result, 'verified');
  const prove = (d = current, purpose = 'export', op = result.operation) =>
    store.proof('web', result.proof, purpose, op, d);
  assert.throws(() => prove({ ...current, subject: secret() }));
  assert.throws(() => prove({ ...current, device: randomUUID() }));
  assert.throws(() => prove(current, 'closure'));
  assert.throws(() => prove(current, 'export', randomUUID()));
  assert.equal(prove().subject, current.subject);
  assert.throws(() => prove());
  const expired = await flow();
  db.exec('UPDATE identity_attempts SET expires=1');
  assert.throws(() => store.proof('web', expired.proof, 'export', expired.operation, current));
  fields.user = 'user_' + randomUUID().replaceAll('-', '');
  assert.equal((await flow()).result, 'failed');
});
test('application link origins serve only verified distribution declarations', async (t) => {
  const { perform, config } = await harness(t);
  const headers = { host: new URL(config.HERSPACE_LINK_ORIGIN).host };
  const get = (path) => perform(path, { headers, navigation: true });
  const apple = await get('/.well-known/apple-app-site-association');
  const android = await get('/.well-known/assetlinks.json');
  assert.equal(apple.body.applinks.details[0].components[0]['/'], '/identity/return');
  assert.deepEqual(
    android.body[0].target.sha256_cert_fingerprints,
    config.HERSPACE_ANDROID_CERTIFICATES,
  );
  assert.equal((await get('/api/session')).status, 404);
  assert.equal(
    (await perform('/api/session', { headers: { origin: 'https://other.invalid' } })).status,
    403,
  );
  assert.equal((await perform('/api/session', { headers: { host: 'other.invalid' } })).status, 403);
  assert.equal(
    (
      await perform('/api/identity/start', {
        body: { ...input(secret()), redirect_uri: 'https://other.invalid' },
      })
    ).status,
    400,
  );
});

test('public liveness cannot enumerate private assignments, sessions or configuration', async (t) => {
  const { perform } = await harness(t);
  const result = await perform('/api/health', { navigation: true });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, mode: 'live' });
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['set-cookie'], undefined);
});

test('a single-member deployment checks its restriction on exchange and on every session confirmation', async (t) => {
  const { config } = isolated(t);
  config.HERSPACE_RESTRICTED_MEMBER = 'user_only';
  const { provider, fields } = issuer(config);
  const url = new URL(provider.authorize({ state: secret(), verifier: secret(), enroll: true }));
  assert.equal(url.searchParams.get('screen_hint'), 'sign-in');
  assert.equal(url.searchParams.get('organization_id'), config.WORKOS_ORG_ID);
  assert.equal(url.href.includes(config.HERSPACE_RESTRICTED_MEMBER), false);
  const exchange = () => provider.exchange(secret(), secret(), Date.now() - 1000);
  await assert.rejects(exchange);
  assert.equal(await provider.active({ user: fields.user, session: fields.session }), false);
  fields.user = config.HERSPACE_RESTRICTED_MEMBER;
  const accepted = await exchange();
  assert.equal(accepted.user, fields.user);
  assert.equal(await provider.active(accepted), true);
});
