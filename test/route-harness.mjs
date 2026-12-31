import { isolatedIntake } from './intake-harness.mjs';
import assert from 'node:assert/strict';
import { choiceBytes } from '../src/managed/choice.ts';
import { sha } from '../src/personal/delegation.ts';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { harness, secret } from './identity-harness.mjs';
import { issuerKey, ownerHarness } from './owner-harness.mjs';
import { routingSettings } from '../src/managed/settings.ts';
import { Attempts } from '../src/managed/attempts.ts';
import { challenge } from '../src/managed/authkit.ts';
import { openRegistry } from '../src/managed/registry.ts';
import { AllocationLedger } from '../src/provisioning/ledger.ts';
import { digest } from '../src/access/sessions.ts';
const uid = () => randomUUID().replaceAll('-', '');
export async function privateServices(t, intake = isolatedIntake, options) {
  const access = issuerKey(),
    schedule = issuerKey();
  const settings = {
    HERSPACE_AUTHORITY_PRIVATE_KEY: access.encoded,
    HERSPACE_SCHEDULER_PUBLIC_KEY: schedule.publicKey,
    HERSPACE_SPRITES_ORG: 'isolated-org',
    HERSPACE_OWNER_IMAGE: 'registry.invalid/owner@sha256:' + 'b'.repeat(64),
    SPRITES_ROUTE_TOKEN: secret(),
  };
  const routes = routingSettings(settings);
  const offer = {
    HERSPACE_PILOT_START: new Date(Date.now() - 60000).toISOString(),
    HERSPACE_PILOT_END: new Date(Date.now() + 86400000).toISOString(),
    HERSPACE_PILOT_SUPPORT: 'support@service.invalid',
    HERSPACE_PILOT_CAPACITY: options?.appleLoopback ? 1 : 5,
    HERSPACE_PILOT_BUDGET_CENTS: 500,
    HERSPACE_OWNER_RESERVE_CENTS: 100,
    HERSPACE_PILOT_REVISION: 'active',
  };
  const suite = await harness(t, () => ({ offer, routes, intake }), options);
  const { config, provider, server, fields, perform } = suite;
  const db = openRegistry(config.HERSPACE_ACCESS_DB_PATH);
  const ledger = new AllocationLedger(db, offer, intake);
  const attempts = new Attempts(db, config, provider);
  const trusted = new Map(),
    targets = new Map();
  const active = provider.active.bind(provider);
  provider.active = async (u, proof, checking) =>
    trusted.get(u.session) === u.user || (await active(u, proof, checking));
  const real = globalThis.fetch;
  const effects = { paths: [], blocked: false };
  t.after(() => {
    globalThis.fetch = real;
    db.close();
  });
  globalThis.fetch = async (input, opts) => {
    const url = new URL(input);
    if (url.hostname === '127.0.0.1') return real(input, opts);
    const runtime = targets.get(url.origin);
    assert.ok(runtime, 'Unrecognized remote request');
    const headers = new Headers(opts.headers);
    assert.equal(headers.get('authorization'), 'Bearer ' + settings.SPRITES_ROUTE_TOKEN);
    assert.ok(headers.has('x-herspace-delegation'));
    for (const name of [
      'cookie',
      'x-herspace-scope',
      'x-herspace-verification',
      'x-herspace-device',
      'origin',
    ])
      assert.equal(headers.has(name), false);
    assert.equal(opts.redirect, 'error');
    effects.paths.push(url.pathname);
    if (effects.blocked) throw new Error('External service was unreachable');
    const reply = await real(runtime.base + url.pathname + url.search, opts);
    if (effects.intercept) return effects.intercept(reply, url, opts);
    return reply;
  };
  const attach = async (subject) => {
    const reserved = ledger.reserve(subject, 'active');
    const claimed = ledger.claim(routes.image, routes.organization, routes.keyId);
    assert.equal(claimed.environment, reserved.environment);
    const url = 'https://' + reserved.name + '.sprites.app';
    const mapped = ledger.identify(ledger.issuing(claimed), randomUUID(), url);
    const service = await ownerHarness(t, { ...reserved, access, schedule });
    assert.equal(service.run(['--provision']).status, 0);
    await service.start();
    const ready = service.run(['--check-service']);
    assert.equal(ready.status, 0);
    assert.equal(JSON.parse(ready.stdout).empty, true);
    targets.set(url, service);
    const row = ledger.ready(
      ledger.usage(mapped, {
        period: new Date().toISOString(),
        partial: false,
        cents: 0,
        last: null,
        data: {},
      }),
    );
    return { row, service };
  };
  async function account(user = 'user_' + uid()) {
    const { row, service } = await attach(attempts.subject(user));
    function client(channel = 'web') {
      const id = randomUUID(),
        token = secret(),
        session = randomUUID(),
        identity = 'session_' + uid();
      const now = Date.now();
      trusted.set(identity, user);
      db.prepare(
        'INSERT INTO managed_devices(id,environment,client,session,digest,providerUser,providerSession,authenticated,issued,lastUsed,expires,renewUntil,name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(
        id,
        row.environment,
        channel,
        session,
        digest(token),
        user,
        identity,
        Math.floor(now / 1000),
        now,
        now,
        now + 3600000,
        now + 86400000,
        channel,
      );
      const headers = {
        'x-herspace-device': id,
        'x-herspace-scope': row.environment,
        ...(channel === 'web'
          ? { cookie: '__Host-herspace_device=' + token }
          : { authorization: 'Bearer ' + token }),
      };
      const send = (path, options = {}) =>
        perform('/api/' + path, {
          ...options,
          client: channel,
          headers: { ...headers, ...options.headers },
        });
      const captured = (path, values = {}, event = randomUUID(), method = 'POST') =>
        send(path, {
          method,
          headers: { 'idempotency-key': event },
          body: {
            clientEventId: event,
            occurredAt: new Date().toISOString(),
            timeZone: 'UTC',
            origin: channel,
            ...values,
          },
        });
      return { id, token, session, identity, headers, send, captured, channel };
    }
    return { row, service, user, client, web: client() };
  }
  function open(client, path) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: server.address().port,
          path: '/api/' + path,
          headers: {
            host: new URL(config.HERSPACE_ACCESS_ORIGIN).host,
            origin:
              client.channel === 'ios'
                ? 'capacitor://localhost'
                : client.channel === 'android'
                  ? 'https://localhost'
                  : config.HERSPACE_ACCESS_ORIGIN,
            'x-forwarded-proto': 'https',
            'x-herspace-request': '1',
            ...client.headers,
          },
        },
        (res) => {
          res.on('error', () => {});
          resolve(res);
        },
      );
      req.on('error', reject);
      req.end();
    });
  }
  async function elevated(owner, client, purpose, operation = randomUUID(), choice) {
    fields.user = owner.user;
    fields.session = 'session_' + uid();
    fields.active = true;
    const verifier = secret();
    const start = await client.send('identity/start', {
      body: {
        challenge: challenge(verifier),
        installation: secret(),
        purpose,
        operation,
        ...(choice ? { commitment: sha(choiceBytes(operation, choice)) } : {}),
      },
    });
    assert.equal(start.status, 200);
    const redirect = await perform('/api/identity/open?ticket=' + start.body.ticket, {
      navigation: true,
    });
    assert.equal(redirect.status, 303);
    const state = new URL(redirect.headers.location).searchParams.get('state');
    const returned = await perform('/api/identity/callback?state=' + state + '&code=' + secret(), {
      navigation: true,
      headers: { cookie: redirect.headers['set-cookie'][0].split(';')[0] },
    });
    assert.equal(returned.status, 303);
    const result = await client.send('identity/complete', {
      body: {
        attempt: start.body.attempt,
        reply: new URL(returned.headers.location).hash.slice(1),
        verifier,
      },
    });
    assert.equal(result.body.result, 'verified');
    return {
      operation,
      headers: { 'x-herspace-verification': result.body.proof, 'idempotency-key': operation },
    };
  }
  return {
    ...suite,
    access,
    schedule,
    db,
    ledger,
    attempts,
    settings,
    targets,
    open,
    account,
    attach,
    effects,
    trusted,
    elevated,
  };
}

export async function verifiedClient(
  s,
  client = 'web',
  purpose = 'start',
  user = 'user_' + uid(),
  operation = randomUUID(),
  choice,
) {
  const verifier = secret();
  const session = 'session_' + uid();
  Object.assign(s.fields, { user, session, active: true });
  s.trusted.set(session, user);
  const result = await s.perform('/api/identity/start', {
    client,
    body: {
      operation,
      installation: secret(),
      challenge: challenge(verifier),
      purpose,
      ...(choice ? { commitment: sha(choiceBytes(operation, choice)) } : {}),
    },
  });
  assert.equal(result.status, 200);
  const open = await s.perform('/api/identity/open?ticket=' + result.body.ticket, {
    navigation: true,
  });
  assert.equal(open.status, 303);
  const state = new URL(open.headers.location).searchParams.get('state');
  const reply = await s.perform('/api/identity/callback?state=' + state + '&code=' + secret(), {
    navigation: true,
    headers: { cookie: open.headers['set-cookie'][0].split(';')[0] },
  });
  assert.equal(reply.status, 303);
  const result2 = await s.perform('/api/identity/complete', {
    client,
    body: {
      attempt: result.body.attempt,
      verifier,
      reply: new URL(reply.headers.location).hash.slice(1),
    },
  });
  assert.equal(result2.body.result, 'verified');
  const headers = { 'x-herspace-verification': result2.body.proof, 'idempotency-key': operation };
  const reconnect = purpose === 'reconnect';
  const start = () =>
    s.perform('/api/account/start', {
      client,
      headers,
      body: reconnect ? { reconnect: true } : { terms: 'active' },
    });
  const status = () =>
    s.perform('/api/account/status', {
      client,
      headers: { ...headers, ...(reconnect ? { 'x-herspace-client': 'reconnect' } : {}) },
    });
  const pair = (code, changes = {}) =>
    s.perform('/api/devices/pair', {
      client,
      headers: { ...headers, ...changes },
      body: { pairingToken: code, name: 'My ' + client, reconnect },
    });
  return {
    client,
    user,
    session,
    operation,
    headers,
    start,
    status,
    pair,
    subject: s.attempts.subject(user),
  };
}
export function pairedClient(s, verification, paired) {
  const channel = verification.client;
  const { deviceId, scope, token } = paired.body;
  assert.equal(paired.status, 200);
  assert.equal(paired.body.authenticated, true);
  const headers = {
    'x-herspace-device': deviceId,
    'x-herspace-scope': scope,
    ...(channel === 'web'
      ? { cookie: paired.headers['set-cookie'][0].split(';')[0] }
      : { authorization: 'Bearer ' + token }),
  };
  const send = (path, opts = {}) =>
    s.perform('/api/' + path, {
      ...opts,
      client: channel,
      headers: { ...headers, ...opts.headers },
    });
  return { id: deviceId, headers, send, identity: verification.session, channel };
}
