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
  assert.equal(params.get('screen_hint'), 'sign-in');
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
test('only hosted sign-in can launch and no app credential endpoint accepts a request', async (t) => {
  const { perform, fields } = await harness(t);
  assert.equal('signInMethods' in (await perform('/api/session')).body, false);
  for (const method of ['email', 'google', 'apple', 'authkit', 'GoogleOAuth']) {
    const begin = await perform('/api/identity/start', { body: { ...input(secret()), method } });
    assert.equal(begin.status, 400);
  }
  for (const route of ['request', 'verify'])
    assert.equal((await perform('/api/identity/email/' + route, { body: {} })).status, 404);
  assert.equal(fields.exchanges, 0);
});

test('one hosted redirect binds the requested action and installation on every client', async (t) => {
  const { config, perform, fields } = await harness(t);
  for (const client of ['web', 'ios', 'android']) {
    for (const method of ['MagicAuth', 'Password', 'GoogleOAuth']) {
      for (const purpose of ['start', 'reconnect']) {
        const verifier = secret();
        const data = input(verifier, purpose);
        const begin = await perform('/api/identity/start', { client, body: data });
        assert.equal(begin.status, 200);
        const { ticket, attempt } = begin.body;
        const path = '/api/identity/open?ticket=' + ticket;
        for (const query of ['&method=email', '&provider=GoogleOAuth', '&provider=AppleOAuth'])
          assert.equal((await perform(path + query, { navigation: true })).status, 400);
        const redirect = await perform(path, { navigation: true });
        assert.equal(redirect.status, 303);
        assert.equal((await perform(path, { navigation: true })).status, 403);
        const params = new URL(redirect.headers.location).searchParams;
        assert.deepEqual(params.getAll('provider'), ['authkit']);
        assert.equal(params.get('organization_id'), config.WORKOS_ORG_ID);
        assert.equal(params.get('client_id'), config.WORKOS_CLIENT_ID);
        assert.equal(params.get('screen_hint'), 'sign-in');
        assert.equal(params.has('login_hint'), false);
        assert.equal(params.get('max_age'), '0');
        assert.equal(params.get('code_challenge_method'), 'S256');
        fields.authenticationMethod = method;
        const response = await perform(
          '/api/identity/callback?state=' + params.get('state') + '&code=' + secret(),
          {
            navigation: true,
            headers: { cookie: redirect.headers['set-cookie'][0].split(';')[0] },
          },
        );
        assert.equal(response.status, 303);
        const reply = new URL(response.headers.location).hash.slice(1);
        const completed = await perform('/api/identity/complete', {
          client,
          body: { attempt, verifier, reply },
        });
        assert.equal(completed.body.result, 'verified');
        assert.equal(completed.body.purpose, purpose);
        assert.equal(completed.body.operation, data.operation);
      }
    }
  }
  assert.equal(fields.exchanges, 18);
  assert.equal(fields.membershipChecks, 18);
});

test('unavailable providers, Apple and missing method evidence cannot authorize reconnect', async (t) => {
  const { config } = isolated(t);
  const { provider, fields } = issuer(config);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const attempts = new Attempts(db, config, provider);
  for (const method of ['AppleOAuth', 'Impersonation', 'GitHubOAuth', undefined]) {
    const verifier = secret();
    const { ticket, attempt } = attempts.start('ios', input(verifier, 'reconnect'));
    const { url, browser } = attempts.launch(ticket);
    fields.authenticationMethod = method;
    const { reply } = await attempts.callback(
      new URL(url).searchParams.get('state'),
      browser,
      secret(),
      false,
    );
    assert.deepEqual(attempts.complete('ios', { attempt, verifier, reply }), { result: 'failed' });
  }
  assert.equal(fields.exchanges, 4);
  const authorize = provider.authorize;
  for (const replacement of ['provider=GoogleOAuth', 'provider=authkit&provider=AppleOAuth']) {
    provider.authorize = (input) => authorize(input).replace('provider=authkit', replacement);
    assert.throws(() => attempts.launch(attempts.start('ios', input(secret())).ticket));
  }
});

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
  const expected = [config.HERSPACE_APPLE_APP_PREFIX + '.xyz.herspace.app'];
  assert.deepEqual(apple.body.applinks.details[0].appIDs, expected);
  assert.deepEqual(apple.body.webcredentials.apps, expected);
  const fallback = await get('/identity/return');
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers['cache-control'], 'no-store');
  assert.match(fallback.body, /couldn’t finish/);
  assert.doesNotMatch(fallback.body, /<a |<form|<script|workos|paste|copy|open herspace/i);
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
  const url = new URL(provider.authorize({ state: secret(), verifier: secret() }));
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

test('the restricted Apple return needs both the approved member and Apple application', (t) => {
  const { config } = isolated(t);
  const env = {
    ...config,
    HERSPACE_ANDROID_CERTIFICATES: config.HERSPACE_ANDROID_CERTIFICATES.join(','),
    HERSPACE_IOS_AUTH_SESSION: 'restricted',
    HERSPACE_RESTRICTED_MEMBER: 'user_only',
  };
  assert.equal(managedSettings(env).HERSPACE_IOS_AUTH_SESSION, 'restricted');
  assert.throws(
    () => managedSettings({ ...env, SPRITES_INVENTORY_TOKEN: secret() }),
    /identity service separately/,
  );
  for (const key of ['HERSPACE_APPLE_APP_PREFIX', 'HERSPACE_RESTRICTED_MEMBER']) {
    assert.throws(() => managedSettings({ ...env, [key]: undefined }), /restricted member/);
  }
  assert.throws(() => managedSettings({ ...env, HERSPACE_IOS_AUTH_SESSION: 'enabled' }));
});

test('a session with no organization requires matching signed claims and fresh active membership', async (t) => {
  const { config } = isolated(t);
  const { provider, fields } = issuer(config);
  config.HERSPACE_RESTRICTED_MEMBER = fields.user;
  const exchange = () => provider.exchange(secret(), secret(), Date.now() - 1000);
  const original = await exchange();
  assert.equal(await provider.active(original), true);
  assert.equal(fields.membershipChecks, 1);
  fields.memberships = [];
  assert.equal(await provider.active(original), false);
  fields.memberships = undefined;
  fields.sessionOrganization = undefined;
  assert.equal(await provider.active(original), true);
  assert.deepEqual(fields.membershipQuery, {
    organizationId: config.WORKOS_ORG_ID,
    userId: fields.user,
    statuses: ['active'],
  });
  const membership = {
    userId: fields.user,
    organizationId: config.WORKOS_ORG_ID,
    status: 'active',
  };
  for (const records of [
    [],
    [{ ...membership, organizationId: 'org_wrong' }],
    [{ ...membership, userId: 'user_wrong' }],
    [{ ...membership, status: 'pending' }],
    [{ ...membership, status: 'inactive' }],
  ]) {
    fields.memberships = records;
    assert.equal(await provider.active(original), false);
  }
  fields.membershipUnavailable = true;
  await assert.rejects(provider.active(original), /unavailable/);
  fields.membershipUnavailable = false;
  fields.memberships = [membership];
  fields.sessionOrganization = null;
  assert.equal(await provider.active(original), true);
  const checked = fields.membershipChecks;
  for (const session of [
    { organizationId: 'org_wrong' },
    { organizationId: '' },
    { id: 'session_other' },
    { userId: 'user_other' },
    { impersonator: {} },
    { endedAt: new Date() },
    { expiresAt: new Date(0) },
    { status: 'revoked' },
  ]) {
    fields.sessionOverrides = session;
    assert.equal(await provider.active(original), false);
  }
  assert.equal(fields.membershipChecks, checked);
  fields.sessionOverrides = {};
  fields.claims = { org_id: undefined };
  await assert.rejects(exchange);
  fields.claims = { org_id: 'org_wrong' };
  await assert.rejects(exchange);
});

test('only the restricted iOS authentication session can use the private return scheme', async (t) => {
  const { config, fields, perform } = await harness(t);
  const begin = async (client) => {
    const verifier = secret();
    const data = input(verifier);
    const start = await perform('/api/identity/start', { client, body: data });
    assert.equal(start.status, 200);
    const { ticket, attempt } = start.body;
    const launch = (suffix = '&session=apple') =>
      perform('/api/identity/open?ticket=' + ticket + suffix, { navigation: true });
    return { launch, verifier, attempt, data };
  };
  const first = await begin('ios');
  assert.equal((await first.launch()).status, 400);
  config.HERSPACE_RESTRICTED_MEMBER = fields.user;
  assert.equal((await first.launch()).status, 400);
  config.HERSPACE_IOS_AUTH_SESSION = 'restricted';
  for (const client of ['web', 'android']) {
    const other = await begin(client);
    assert.equal((await other.launch()).status, 403);
    assert.equal((await other.launch('')).status, 303);
  }
  for (const suffix of ['&session=apple&session=apple', '&session=other', '&redirect_uri=other:'])
    assert.equal((await first.launch(suffix)).status, 400);
  const outcomes = {
    verified: 'verified',
    cancelled: 'cancelled',
    failed: 'failed',
    member: 'verified',
    inactive: 'failed',
    unavailable: 'failed',
    https: 'verified',
  };
  for (const [outcome, expected] of Object.entries(outcomes)) {
    const { launch, verifier, attempt, data } = outcome === 'verified' ? first : await begin('ios');
    const response = await launch(outcome === 'https' ? '' : undefined);
    assert.equal(response.status, 303);
    const original = response.headers['set-cookie'][0].split(';')[0];
    const state = new URL(response.headers.location).searchParams.get('state');
    const result = outcome === 'cancelled' ? 'error=access_denied' : 'code=' + secret();
    const callback = (cookie) =>
      perform('/api/identity/callback?state=' + state + '&' + result, {
        navigation: true,
        headers: { cookie },
      });
    const altered =
      outcome === 'https' ? original.replace('=', '=apple.') : original.replace('=apple.', '=');
    assert.notEqual(altered, original);
    assert.equal((await callback(altered)).status, 403);
    fields.active = outcome !== 'failed';
    fields.sessionOrganization = ['member', 'inactive', 'unavailable'].includes(outcome)
      ? undefined
      : config.WORKOS_ORG_ID;
    fields.memberships = outcome === 'inactive' ? [] : undefined;
    fields.membershipUnavailable = outcome === 'unavailable';
    const returned = await callback(original);
    assert.equal(returned.status, 303);
    const target = returned.headers.location;
    const [path, reply] = target.split('#');
    assert.equal(
      path,
      outcome === 'https'
        ? config.HERSPACE_LINK_ORIGIN + '/identity/return'
        : 'xyz.herspace.app.auth:/identity/return',
    );
    assert.match(reply, /^[\w-]{43}$/);
    assert.ok(
      ![attempt, verifier, fields.user, fields.session, data.operation].some((v) =>
        target.includes(v),
      ),
    );
    assert.equal((await callback(original)).status, 403);
    const body = { attempt, verifier, reply };
    const complete = (client, args = body) =>
      perform('/api/identity/complete', { client, body: args });
    assert.equal((await complete('web')).status, 403);
    assert.equal((await complete('ios', { ...body, verifier: secret() })).status, 403);
    assert.equal((await complete('ios')).body.result, expected);
    assert.equal((await complete('ios')).status, 403);
  }
});

test('organization selection stays inside the broker and cannot switch the invited identity', async (t) => {
  const { config } = isolated(t);
  const { provider, fields } = issuer(config);
  config.HERSPACE_RESTRICTED_MEMBER = fields.user;
  const selection = {
    code: 'organization_selection_required',
    pending_authentication_token: secret(),
    user: { id: fields.user },
    organizations: [{ id: 'org_other' }, { id: config.WORKOS_ORG_ID }],
  };
  const exchange = () => provider.exchange(secret(), secret(), Date.now() - 1000);
  for (const wrong of [
    { organizations: [{ id: 'org_other' }] },
    { user: { id: 'user_other' } },
    { pending_authentication_token: '' },
    { code: 'email_verification_required' },
  ]) {
    fields.selection = { ...selection, ...wrong };
    await assert.rejects(exchange);
    assert.equal(fields.selectionOptions, undefined);
  }
  fields.selection = selection;
  const verified = await exchange();
  assert.equal(verified.user, config.HERSPACE_RESTRICTED_MEMBER);
  assert.deepEqual(fields.selectionOptions, {
    clientId: config.WORKOS_CLIENT_ID,
    organizationId: config.WORKOS_ORG_ID,
    pendingAuthenticationToken: selection.pending_authentication_token,
  });
  assert.equal(await provider.active(verified), true);
  fields.user = 'user_other';
  await assert.rejects(exchange);
  config.HERSPACE_RESTRICTED_MEMBER = undefined;
  await assert.rejects(exchange);
});
