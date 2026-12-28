import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { isolated, secret } from './identity-harness.mjs';

async function exerciseInside(role) {
  const { get } = await import('node:http');
  const { setTimeout: wait } = await import('node:timers/promises');
  const { statSync } = await import('node:fs');
  const origin =
    role === 'links' ? process.env.HERSPACE_LINK_ORIGIN : process.env.HERSPACE_ACCESS_ORIGIN;
  const host = new URL(origin).host;
  const send = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      get(
        {
          hostname: '127.0.0.1',
          port: 8080,
          path,
          headers: { host, 'x-forwarded-proto': 'https', ...headers },
        },
        (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
        },
      ).on('error', reject);
    });
  const start = role === 'links' ? '/.well-known/apple-app-site-association' : '/api/health';
  let result;
  const end = Date.now() + 14000;
  while (!result && Date.now() < end) {
    try {
      result = await send(start);
    } catch (e) {
      if (e.code !== 'ECONNREFUSED') throw e;
      await wait(120);
    }
  }
  assert.equal(result?.status, 200);
  assert.equal(
    (await send(start, { host: 'others.invalid' })).status,
    role === 'links' ? 404 : 403,
  );
  assert.equal(
    (await send(start, { 'x-forwarded-proto': 'http' })).status,
    role === 'links' ? 404 : 403,
  );
  if (role === 'links') {
    assert.equal(
      JSON.parse(result.body).applinks.details[0].components[0]['/'],
      '/identity/return',
    );
    const [{ target }] = JSON.parse((await send('/.well-known/assetlinks.json')).body);
    assert.equal(target.package_name, 'xyz.herspace.app');
    assert.deepEqual(
      target.sha256_cert_fingerprints,
      process.env.HERSPACE_ANDROID_CERTIFICATES.split(','),
    );
    assert.equal((await send('/identity/return')).status, 200);
    assert.equal((await send('/identity/return?ticket=unused')).status, 404);
    assert.equal((await send('/api/session')).status, 404);
  } else {
    assert.equal(statSync('/data/registry').mode & 0o777, 0o700);
    assert.equal(statSync('/data/registry/access.sqlite').mode & 0o777, 0o600);
    assert.equal((await send('/app')).status, 200);
    const session = await send('/api/session', { 'x-herspace-request': '1' });
    assert.equal(session.status, 200);
    const state = JSON.parse(session.body);
    assert.equal(state.synthetic, false);
    assert.equal(state.authenticated, false);
    assert.equal(state.capabilities.enroll, true);
    assert.equal(state.enrollment.places, 1);
    assert.ok(!session.body.includes(process.env.HERSPACE_RESTRICTED_MEMBER));
    assert.ok(!session.body.includes(process.env.WORKOS_API_KEY));
    assert.equal((await send('/api/state', { 'x-herspace-request': '1' })).status, 401);
    const ios = await send('/api/session', {
      'x-herspace-request': '1',
      origin: 'capacitor://localhost',
      'x-herspace-client': 'ios',
    });
    assert.equal(ios.status, 200);
    assert.equal(ios.headers['access-control-allow-origin'], 'capacitor://localhost');
  }
}
for (const role of ['links', 'access'])
  test(
    'bundled ' + role + ' service from a private network with no provider connectivity',
    async (t) => {
      const { config } = isolated(t);
      const selected = [
        'HERSPACE_LINK_ORIGIN',
        'HERSPACE_APPLE_APP_PREFIX',
        'HERSPACE_ANDROID_CERTIFICATES',
      ];
      const settings = Object.fromEntries(
        Object.entries(config).filter(([name]) => selected.includes(name)),
      );
      if (role === 'access') {
        const publicKey = () =>
          generateKeyPairSync('ed25519')
            .publicKey.export({ type: 'spki', format: 'der' })
            .toString('base64url');
        Object.assign(settings, config, {
          HERSPACE_AUTHORITY_PRIVATE_KEY: generateKeyPairSync('ed25519')
            .privateKey.export({ type: 'pkcs8', format: 'der' })
            .toString('base64url'),
          HERSPACE_SCHEDULER_PUBLIC_KEY: publicKey(),
          HERSPACE_AUTHORITY_PUBLIC_KEY: publicKey(),
          HERSPACE_RESTRICTED_MEMBER: 'user_' + randomUUID().replaceAll('-', ''),
          SPRITES_PROVISION_TOKEN: secret(),
          SPRITES_ROUTE_TOKEN: secret(),
          HERSPACE_SPRITES_ORG: 'limited',
          HERSPACE_OWNER_IMAGE: 'registry.invalid/owner@sha256:' + 'b'.repeat(64),
          HERSPACE_PILOT_SUPPORT: 'support@example.invalid',
          HERSPACE_PILOT_START: new Date(Date.now() - 60000).toISOString(),
          HERSPACE_PILOT_END: new Date(Date.now() + 3600000).toISOString(),
          HERSPACE_PILOT_BUDGET_CENTS: '250',
          HERSPACE_OWNER_RESERVE_CENTS: '200',
          HERSPACE_PILOT_REVISION: 'restricted',
          HERSPACE_PILOT_CAPACITY: '1',
        });
      }
      settings.HERSPACE_ANDROID_CERTIFICATES = config.HERSPACE_ANDROID_CERTIFICATES.join(',');
      const env = Object.fromEntries(
        Object.entries(settings).filter(
          ([k, v]) => /^(WORKOS_|SPRITES_|HERSPACE_)/.test(k) && typeof v === 'string',
        ),
      );
      const name = process.env[role === 'access' ? 'ACCESS_IMAGE' : 'LINKS_IMAGE'];
      assert.ok(name);
      const id = execFileSync(
        'docker',
        [
          'run',
          '-d',
          '--network',
          'none',
          '--platform',
          'linux/amd64',
          ...Object.keys(env).flatMap((name) => ['-e', name]),
          name,
        ],
        { encoding: 'utf8', env: { ...process.env, ...env } },
      ).trim();
      t.after(() => {
        execFileSync('docker', ['rm', '-f', id]);
      });
      const input =
        "import assert from 'node:assert/strict';await (" +
        exerciseInside.toString() +
        ')(' +
        JSON.stringify(role) +
        ');';
      execFileSync('docker', ['exec', '-i', id, 'node', '--input-type=module'], {
        input,
        stdio: ['pipe', 'inherit', 'inherit'],
      });
    },
  );
