import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDecipheriv,
  createECDH,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  verify,
  hkdfSync,
} from 'node:crypto';
import { connect, createServer } from 'node:http2';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { issuerKey } from './owner-harness.mjs';
import { isolated, secret } from './identity-harness.mjs';
import { openRegistry } from '../src/managed/registry.ts';
import { appleProvider } from '../src/push/apple.ts';
import { firebaseProvider } from '../src/push/firebase.ts';
import { browserProvider } from '../src/push/browser.ts';
import { android, apple, webRegistration } from './delivery-harness.mjs';
import { pushSecret, seal, unseal } from '../src/push/target.ts';
import { auditSpriteEnvironment } from '../src/connectors/telemetry.ts';

const notice = () => ({ reference: randomUUID(), expires: Date.now() + 300000 });
const alert = { title: 'HerSpace', body: 'You have an update in HerSpace.' };
const checkSignal = () => AbortSignal.timeout(10000);
function jwt(value, publicKey, alg) {
  const [header, payload, signature] = value.split('.');
  const parse = (text) => JSON.parse(Buffer.from(text, 'base64url').toString());
  assert.equal(parse(header).alg, alg);
  assert.equal(
    verify(
      'sha256',
      Buffer.from(header + '.' + payload),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    ),
    true,
  );
  return { header: parse(header), claims: parse(payload) };
}
function capture(t, receive) {
  const original = globalThis.fetch;
  globalThis.fetch = receive;
  t.after(() => {
    globalThis.fetch = original;
  });
}
test('APNs HTTP/2 uses the app topic, bounded expiry, opaque callback and reusable ES256 authorization. The response never proves display', async (t) => {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const received = [];
  const service = createServer();
  const replies = [
    [200, null],
    [410, 'Unregistered'],
    [403, 'InvalidProviderToken'],
    [429, 'TooManyRequests'],
    [500, 'InternalServerError'],
  ];
  service.on('stream', (stream, headers) => {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => (body += chunk));
    stream.on('end', () => {
      const [status, reason] = replies[received.length];
      received.push({ headers, body: JSON.parse(body) });
      stream.respond({ ':status': status, 'apns-id': headers['apns-id'] });
      stream.end(reason ? JSON.stringify({ reason }) : '');
    });
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  let sessions = 0;
  const provider = appleProvider(
    'ABCDEFGHIJ',
    '1234567890',
    keys.privateKey,
    'production',
    (authority) => {
      assert.equal(authority, 'https://api.push.apple.com');
      sessions++;
      return connect('http://127.0.0.1:' + service.address().port);
    },
  );
  t.after(() => {
    provider.close();
    service.close();
  });
  const address = apple();
  let permits = 0;
  for (const outcome of ['accepted', 'lost', 'failed', 'retry', 'unknown']) {
    const item = notice();
    const send = await provider.prepare(address, checkSignal());
    const result = await send(item, () => permits++);
    assert.equal(result.outcome, outcome);
    const { headers, body } = received.at(-1);
    assert.equal(headers[':method'], 'POST');
    assert.equal(headers[':path'], '/3/device/' + address.token);
    assert.equal(headers['apns-id'], item.reference);
    assert.equal(headers['apns-push-type'], 'alert');
    assert.equal(headers['apns-collapse-id'], item.reference);
    assert.equal(headers['apns-topic'], 'xyz.herspace.app');
    assert.ok(Number(headers['apns-expiration']) * 1000 <= item.expires);
    assert.deepEqual(body, { aps: { alert, sound: 'default' }, reference: item.reference });
    assert.equal(headers.authorization, received[0].headers.authorization);
    const { header, claims } = jwt(headers.authorization.split(' ')[1], keys.publicKey, 'ES256');
    assert.equal(header.kid, '1234567890');
    assert.equal(claims.iss, 'ABCDEFGHIJ');
    assert.ok(Math.abs(Date.now() / 1000 - claims.iat) < 15);
  }
  const stopped = await provider.prepare(address, checkSignal());
  await assert.rejects(
    stopped(notice(), () => {
      throw new Error('Registration ended');
    }),
    /ended/,
  );
  assert.equal(received.length, 5);
  assert.equal(permits, 5);
  assert.equal(sessions, 1);
});
test('FCM authenticates with scoped OAuth, targets one FID and distinguishes acceptance from a retired installation, quota and indeterminate responses', async (t) => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const project = 'delivery-test',
    email = 'test@delivery-test.iam.gserviceaccount.com';
  const values = [
    Response.json({ name: 'projects/delivery-test/messages/' + randomUUID() }),
    Response.json(
      {
        error: {
          details: [
            {
              '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
              errorCode: 'UNREGISTERED',
            },
          ],
        },
      },
      { status: 404 },
    ),
    Response.json({ error: { details: [] } }, { status: 404 }),
    new Response(null, { status: 429, headers: { 'Retry-After': '120' } }),
    Response.json({ name: 'projects/other/messages/' + randomUUID() }),
    new Response('busy', { status: 503 }),
  ];
  const list = [],
    token = randomUUID();
  let issued = 0;
  capture(t, async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === 'https://oauth2.googleapis.com/token') {
      issued++;
      const { claims } = jwt(options.body.get('assertion'), keys.publicKey, 'RS256');
      assert.equal(claims.iss, email);
      assert.equal(claims.aud, url);
      assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
      assert.equal(claims.exp - claims.iat, 3600);
      return Response.json({ access_token: token, expires_in: 3600, token_type: 'Bearer' });
    }
    assert.equal(url, 'https://fcm.googleapis.com/v1/projects/delivery-test/messages:send');
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    list.push(JSON.parse(options.body).message);
    return values.shift();
  });
  const provider = firebaseProvider(project, email, keys.privateKey);
  const address = android();
  for (const outcome of ['accepted', 'lost', 'failed', 'retry', 'unknown', 'retry']) {
    const msg = notice();
    const send = await provider.prepare(address, checkSignal());
    const result = await send(msg, () => {});
    assert.equal(result.outcome, outcome);
    if (list.length === 4) assert.ok(result.retryAt > Date.now() + 110000);
    const current = list.at(-1);
    assert.deepEqual(Object.keys(current).sort(), ['android', 'data', 'fid', 'notification']);
    assert.deepEqual(current.notification, alert);
    assert.equal(current.fid, address.fid);
    assert.deepEqual(current.data, { reference: msg.reference });
    assert.equal(current.android.notification.channel_id, 'herspace_updates');
    assert.equal(current.android.restricted_package_name, 'xyz.herspace.app');
    assert.ok(parseInt(current.android.ttl) <= 300);
  }
  assert.equal(issued, 1);
});
test('Web Push uses only subscription-specific ciphertext and the application server key for its origin', async (t) => {
  const listener = createECDH('prime256v1');
  const address = { ...webRegistration(), p256dh: listener.generateKeys().toString('base64url') };
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const provider = browserProvider(key.privateKey, 'mailto:notifications@service.invalid');
  const submitted = [];
  const statuses = [201, 410, 503, 403, 200];
  capture(t, async (url, options) => {
    assert.equal(url, address.endpoint);
    assert.equal(options.redirect, 'error');
    submitted.push(options);
    return new Response(null, { status: statuses.shift() });
  });
  for (const outcome of ['accepted', 'lost', 'retry', 'failed', 'unknown']) {
    const msg = notice();
    const send = await provider.prepare(address, checkSignal());
    assert.equal((await send(msg, () => {})).outcome, outcome);
    const { headers, body } = submitted.at(-1);
    const [token, publicKey] = headers.Authorization.replace(/^vapid t=/, '').split(', k=');
    assert.equal(publicKey, provider.applicationKey);
    const { claims } = jwt(token, key.publicKey, 'ES256');
    assert.equal(claims.aud, new URL(address.endpoint).origin);
    assert.ok(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 3600);
    assert.equal(headers['Content-Encoding'], 'aes128gcm');
    assert.equal(headers.Topic, msg.reference.replaceAll('-', ''));
    const data = Buffer.from(body);
    assert.equal(data.includes(msg.reference), false);
    assert.equal(data.readUInt32BE(16), 4096);
    assert.equal(data[20], 65);
    const peer = data.subarray(21, 86);
    const shared = listener.computeSecret(peer);
    const context = Buffer.concat([Buffer.from('WebPush: info\0'), listener.getPublicKey(), peer]);
    const ikm = Buffer.from(
      hkdfSync('sha256', shared, Buffer.from(address.auth, 'base64url'), context, 32),
    );
    const derived = (kind, length) =>
      Buffer.from(
        hkdfSync('sha256', ikm, data.subarray(0, 16), 'Content-Encoding: ' + kind + '\0', length),
      );
    const decipher = createDecipheriv(
      'aes-128-gcm',
      derived('aes128gcm', 16),
      derived('nonce', 12),
    );
    decipher.setAuthTag(data.subarray(-16));
    const clear = Buffer.concat([decipher.update(data.subarray(86, -16)), decipher.final()]);
    assert.equal(clear.at(-1), 2);
    assert.deepEqual(JSON.parse(clear.subarray(0, -1).toString()), {
      ...alert,
      reference: msg.reference,
    });
  }
  assert.equal(
    new Set(submitted.map((r) => Buffer.from(r.body).subarray(0, 16).toString('hex'))).size,
    5,
  );
});
test('missing configuration fails closed and a sealed endpoint cannot be moved between registrations', () => {
  const key = randomBytes(32),
    id = randomUUID(),
    address = apple(),
    entry = seal(key, address, id, 1);
  assert.deepEqual(unseal(key, entry, id, 1), address);
  assert.throws(() => unseal(key, entry, randomUUID(), 1));
  assert.throws(() => unseal(key, entry, id, 2));
  const value = key.toString('base64url');
  assert.throws(() => pushSecret({ HERSPACE_ACCESS_SECRET: value, HERSPACE_PUSH_SECRET: value }));
  for (const name of [
    'HERSPACE_PUSH_SECRET',
    'HERSPACE_APNS_KEY_FILE',
    'HERSPACE_FCM_ACCOUNT_FILE',
    'HERSPACE_VAPID_KEY_FILE',
  ])
    assert.equal(
      auditSpriteEnvironment({
        HERSPACE_SURFACE: 'personal',
        HERSPACE_CONNECTOR_MODE: 'live',
        HERSPACE_DEMO_MODE: 'false',
        [name]: value,
      }).zeroKeysVerified,
      false,
    );
  const child = spawnSync(process.execPath, ['dist/release/dispatcher/worker.js'], {
    env: { HERSPACE_PUSH_SECRET: value },
    encoding: 'utf8',
  });
  assert.equal(child.status, 1);
  assert.ok(!child.stderr.includes(value));
  assert.match(child.stderr, /private dispatch settings/);
});

test('the packaged private dispatcher advertises only configured channels to the local registry and exits cleanly', async (t) => {
  const { config, root } = isolated(t);
  const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  });
  const path = join(root, 'browser.pem');
  writeFileSync(path, ec, { mode: 0o600 });
  const env = {
    ...config,
    HERSPACE_PUSH_SECRET: secret(),
    HERSPACE_AUTHORITY_PRIVATE_KEY: issuerKey().encoded,
    HERSPACE_SCHEDULER_PUBLIC_KEY: issuerKey().publicKey,
    HERSPACE_SPRITES_ORG: 'isolated-org',
    HERSPACE_OWNER_IMAGE: 'registry.invalid/owner@sha256:' + 'a'.repeat(64),
    SPRITES_ROUTE_TOKEN: secret(),
    HERSPACE_VAPID_KEY_FILE: path,
    HERSPACE_VAPID_CONTACT: 'mailto:updates@service.invalid',
  };
  const file = 'dist/release/dispatcher/worker.js';
  const child = spawn(process.execPath, [file], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGTERM');
  });
  const done = once(child, 'exit');
  const [first] = await Promise.race([once(child.stdout, 'data'), done]);
  assert.ok(first instanceof Buffer);
  assert.equal(first.toString().trim(), 'Private delivery worker is running.');
  const db = openRegistry(config.HERSPACE_ACCESS_DB_PATH);
  try {
    const rows = db.prepare('SELECT channel,application_key FROM delivery_channels').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].channel, 'web-push');
    assert.equal(rows[0].application_key.length, 87);
    assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_devices').get().n, 0);
  } finally {
    db.close();
  }
  child.kill('SIGTERM');
  assert.deepEqual(await done, [0, null]);
  const reject = spawnSync(process.execPath, ['dist/release/access/server.js'], {
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(reject.status, 1);
  assert.ok(!reject.stderr.includes(path));
});
