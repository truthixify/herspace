import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, get } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { secret } from './identity-harness.mjs';
import { inspectApprovedCopy } from './installed-brief-harness.mjs';
import { temporaryAppleInstall } from './managed-ios-harness.mjs';
import { privateServices } from './route-harness.mjs';
import { withPartners, qualify } from './partner-harness.mjs';
import { installedBoxTest } from './pair-harness.mjs';

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

// Publish only on the Mac's loopback. The actual TLS endpoint and its key stay in the test process.
async function publish(t, port) {
  assert.equal(docker('context', 'show'), 'desktop-linux');
  const image = readFileSync('dist/release/links-image.id', 'utf8').trim();
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const name = 'herspace-loopback-' + randomUUID();
  const run = spawn(
    'docker',
    [
      'run',
      '--rm',
      '--interactive',
      '--name',
      name,
      '--pull=never',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--platform',
      'linux/amd64',
      '--publish',
      '127.0.0.1:443:8443',
      '--entrypoint',
      'node',
      image,
      '--input-type=module',
      '-e',
      `import {createServer,connect} from 'node:net';
    process.stdin.resume().on('end',()=>process.exit());
    createServer(socket=>{
      const upstream = connect(${port}, 'host.docker.internal');
      const close=()=>{socket.destroy();upstream.destroy()};
      for(const s of [upstream,socket]) s.on('error',close).on('close',close);
      socket.pipe(upstream).pipe(socket);
    }).listen(8443,()=>console.log('ready'));`,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const done = once(run, 'close');
  t.after(async () => {
    run.stdin.end();
    const [status] = await done;
    assert.equal(status, 0, 'The isolated loopback listener exited unexpectedly.');
  });
  const [line] = await Promise.race([
    once(run.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
    done.then(() => {
      throw new Error('The local HTTPS port could not be opened.');
    }),
  ]);
  assert.equal(line.toString().trim(), 'ready');
  assert.equal(docker('port', name, '8443/tcp'), '127.0.0.1:443');
}

function approval(response, req, res, origin) {
  response.resume();
  if (response.statusCode !== 303 || !URL.canParse(response.headers.location ?? ''))
    return res.writeHead(400).end();
  const target = new URL(response.headers.location);
  const state = target.searchParams.get('state');
  if (
    target.origin !== 'https://api.workos.com' ||
    target.pathname !== '/user_management/authorize' ||
    target.searchParams.get('provider') !== 'authkit' ||
    target.searchParams.get('redirect_uri') !== origin + '/api/identity/callback' ||
    new URL(req.url, origin).searchParams.get('session') !== 'apple' ||
    !/^[A-Za-z0-9_-]{43}$/.test(state ?? '')
  )
    return res.writeHead(400).end();
  const link = '/api/identity/callback?state=' + state + '&amp;code=' + secret();
  res.writeHead(200, {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Type': 'text/html; charset=utf-8',
    'Set-Cookie': response.headers['set-cookie'],
    'Content-Security-Policy': "default-src 'none'",
  });
  res.end(
    '<!doctype html><meta name="viewport" content="width=device-width"><a href="' +
      link +
      '">Confirm isolated sign-in</a>',
  );
}

async function localAccess(t, service, tls, offline = true) {
  const origin = 'https://access.localhost';
  assert.equal(service.config.HERSPACE_ACCESS_ORIGIN, origin);
  const calls = [];
  const session = [];
  let interrupted = 0;
  let failedTLS = 0;
  let established = 0;
  const server = createServer(tls, (req, res) => {
    if (req.headers.host !== 'access.localhost' || !req.url.startsWith('/api/'))
      return res.writeHead(404).end();
    const path = new URL(req.url, origin).pathname;
    if (path === '/api/ready') return res.writeHead(204).end();
    if (req.method !== 'OPTIONS') {
      calls.push(path);
      if (offline) return res.destroy();
    }
    const proxy = request(
      {
        hostname: '127.0.0.1',
        port: service.server.address().port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, 'x-forwarded-proto': 'https' },
      },
      (response) => {
        if (path === '/api/session') session.push(req.method + ' ' + response.statusCode);
        if (path === '/api/identity/open') return approval(response, req, res, origin);
        if (
          response.headers.location &&
          !response.headers.location.startsWith('xyz.herspace.app.auth:/identity/return#')
        ) {
          response.resume();
          return res.writeHead(400).end();
        }
        res.writeHead(response.statusCode, response.headers);
        response.on('error', () => res.destroy()).pipe(res);
      },
    );
    proxy.on('error', () => {
      if (path !== '/api/events') interrupted++;
      res.destroy();
    });
    res.once('close', () => {
      if (!res.writableFinished) proxy.destroy();
    });
    req.pipe(proxy);
  });
  server.on('tlsClientError', () => failedTLS++);
  server.on('secureConnection', () => established++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    t.diagnostic('Local TLS connections ' + established + ', errors ' + failedTLS);
    t.diagnostic(
      'Session responses ' + session.join(', ') + ', interrupted proxy responses ' + interrupted,
    );
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await publish(t, server.address().port);
  await new Promise((resolve, reject) => {
    get(origin + '/api/ready', { ca: tls.cert, agent: false, family: 4 }, (res) => {
      res.resume();
      if (res.statusCode === 204) resolve();
      else reject(new Error('Unexpected response on test loopback'));
    }).on('error', reject);
  });
  return {
    calls,
    connect() {
      assert.ok(calls.length >= 2, 'The phone must try access again after a failed connection.');
      assert.ok(
        calls.every((path) => path === '/api/session'),
        'An unavailable service must not initiate sign-in.',
      );
      t.diagnostic('Disconnected session attempts ' + calls.length + ', identity requests 0');
      offline = false;
    },
  };
}

test('Apple optional sharing setup and system denials preserve typed Homegirl conversations', async (t) => {
  const apple = temporaryAppleInstall(t);
  const tls = await apple.prepare();
  const s = await privateServices(t, undefined, { appleLoopback: true });
  s.config.HERSPACE_RESTRICTED_MEMBER = s.fields.user;
  s.config.HERSPACE_IOS_AUTH_SESSION = 'restricted';
  const assignment = await s.attach(s.attempts.subject(s.fields.user));
  const providers = await withPartners(s, assignment);
  assert.equal((await qualify(s, [providers.settings])).issues, 0);
  const { calls } = await localAccess(t, s, tls, false);
  await apple.choices();
  const count = (path) => calls.filter((call) => call === '/api/' + path).length;
  assert.equal(count('devices/pair'), 1);
  assert.equal(count('profile/setup'), 1);
  assert.equal(count('consents/voice'), 1);
  assert.equal(count('companion/chat'), 1);
  assert.equal(count('companion/voice'), 0);
  assert.deepEqual(providers.requests(), []);
  const db = new DatabaseSync(assignment.service.env.HERSPACE_DB_PATH, { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare('SELECT purpose,granted FROM consent_events')
        .all()
        .map((row) => [row.purpose, row.granted]),
      [['voice', 1]],
    );
  } finally {
    db.close();
  }
});

test('Apple personal build returns to one private account and restores its accepted check-in after relaunch', async (t) => {
  const apple = temporaryAppleInstall(t);
  const tls = await apple.prepare();
  const s = await privateServices(t, undefined, { appleLoopback: true });
  s.config.HERSPACE_RESTRICTED_MEMBER = s.fields.user;
  s.config.HERSPACE_IOS_AUTH_SESSION = 'restricted';
  const assignment = await s.attach(s.attempts.subject(s.fields.user));
  const { service } = assignment;
  assert.equal(s.ledger.availability().places, 0);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM managed_devices').get().n, 0);
  const { calls, connect } = await localAccess(t, s, tls);
  await apple.offline();
  connect();
  const count = (endpoint) => calls.filter((path) => path === '/api/' + endpoint).length;
  try {
    await apple.exercise();
  } finally {
    for (const path of [
      'identity/start',
      'identity/open',
      'identity/cancel',
      'identity/callback',
      'identity/complete',
      'devices/pair',
      'session/logout',
      'session',
      'profile/setup',
      'logs',
      'vault/visit-brief',
    ]) {
      t.diagnostic(path + ' ' + count(path));
    }
  }
  assert.equal(count('profile/setup'), 1);
  assert.equal(count('logs'), 1);
  assert.equal(count('identity/start'), 2);
  assert.equal(count('identity/open'), 2);
  assert.equal(count('identity/cancel'), 1);
  assert.equal(count('identity/callback'), 1);
  assert.equal(count('identity/complete'), 1);
  assert.equal(s.fields.exchanges, 1);
  assert.equal(count('devices/pair'), 1);
  assert.equal(count('session/logout'), 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM allocations').get().n, 1);
  assert.equal(
    s.db.prepare('SELECT COUNT(*) AS n FROM managed_devices WHERE revoked IS NULL').get().n,
    0,
  );
  const db = new DatabaseSync(service.env.HERSPACE_DB_PATH, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM daily_logs').get().n, 1);
    assert.equal(db.prepare('SELECT pain_level FROM daily_logs').get().pain_level, 0);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    const kept = inspectApprovedCopy(db, 'ios');
    t.diagnostic('Private copy verified after relaunch, before authorizing any Box access.');
    const box = await installedBoxTest(s, assignment, db);
    box.privateOnly();
    s.fields.session = 'session_' + randomUUID().replaceAll('-', '');
    s.fields.active = true;
    await apple.choose();
    assert.equal(s.fields.exchanges, 2);
    assert.equal(count('devices/pair'), 2);
    assert.equal(count('profile/setup'), 1);
    assert.equal(count('logs'), 1);
    assert.equal(count('consents/box'), 1, 'Neither cancelled review can grant Box access');
    t.diagnostic(
      'Account and Vault reviews cancelled. Only one later confirmed Box permission write.',
    );
    box.privateOnly();
    assert.deepEqual(inspectApprovedCopy(db, 'ios'), kept);
    t.diagnostic('Folder selected, delivery cancelled, zero writes to the isolated connector.');
    await apple.approve();
    box.approved();
    assert.equal(count('identity/start'), 3);
    assert.equal(count('identity/callback'), 2);
    assert.equal(count('identity/complete'), 2);
    assert.equal(count('session/logout'), 2);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM allocations').get().n, 1);
    assert.equal(
      s.db.prepare('SELECT COUNT(*) AS n FROM managed_devices WHERE revoked IS NULL').get().n,
      0,
    );
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    t.diagnostic(
      'Two files matched the approved bytes and versions in the isolated connector on readback.',
    );
  } finally {
    db.close();
  }
});
