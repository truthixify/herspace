import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { secret } from './identity-harness.mjs';
import { isolatedInstall } from './installed-harness.mjs';

async function appleInstall(
  t,
  { restricted = true, existing = true, ipad = false, beforeSetup = false } = {},
) {
  const installed = await isolatedInstall(t, 'ios', {
    signedOut: true,
    closed: beforeSetup,
    beforeSetup,
    authenticationSession: true,
    tablet: ipad,
    viewport: ipad ? { width: 820, height: 1180 } : undefined,
    links: true,
  });
  const { s, app, page, a } = installed;
  if (existing) s.fields.user = a.user;
  s.config.HERSPACE_RESTRICTED_MEMBER = s.fields.user;
  if (restricted) s.config.HERSPACE_IOS_AUTH_SESSION = 'restricted';
  const privacy = async (active) => {
    if (app.active !== active) app.generation++;
    app.active = active;
    await page.evaluate(() => window.testPrivacyChanged({}));
  };
  const activity = new EventEmitter();
  const covered = () => once(activity, 'covered', { signal: AbortSignal.timeout(6200) });
  let result = 'verified';
  app.openIdentity = async ({ origin, ticket }) => {
    assert.equal(origin, s.config.HERSPACE_ACCESS_ORIGIN);
    const mode = restricted ? '&session=apple' : '';
    const start = await s.perform('/api/identity/open?ticket=' + ticket + mode, {
      navigation: true,
    });
    assert.equal(start.status, 303);
    const provider = new URL(start.headers.location);
    assert.deepEqual(provider.searchParams.getAll('provider'), ['authkit']);
    assert.equal(provider.searchParams.get('screen_hint'), 'sign-in');
    assert.equal(provider.searchParams.get('organization_id'), s.config.WORKOS_ORG_ID);
    if (result === 'cancel') return { cancelled: true };
    if (result === 'invalid') return { failed: true };
    const state = provider.searchParams.get('state');
    const response = await s.perform(
      '/api/identity/callback?state=' + state + '&code=' + secret(),
      {
        navigation: true,
        headers: { cookie: start.headers['set-cookie'][0].split(';')[0] },
      },
    );
    assert.equal(response.status, 303);
    const [path, reply] = response.headers.location.split('#');
    assert.equal(
      path,
      restricted
        ? 'xyz.herspace.app.auth:/identity/return'
        : s.config.HERSPACE_LINK_ORIGIN + '/identity/return',
    );
    assert.match(reply, /^[\w-]{43}$/);
    app.returnURL = response.headers.location;
    if (result === 'covered') {
      await privacy(false);
      activity.emit('covered');
    }
    return { reply };
  };
  return { ...installed, privacy, covered, respond: (next) => (result = next) };
}

test('the iPad layout completes its HTTPS system session once, without handling a global app link', async (t) => {
  const { s, app, button, click, page, a } = await appleInstall(t, {
    restricted: false,
    ipad: true,
  });
  assert.equal(await button('Sign in').count(), 1);
  assert.equal(
    await page
      .getByRole('button', { name: /Continue with|Start privately|Reconnect my account/ })
      .count(),
    0,
  );
  assert.equal(await page.locator('input,textarea,select').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
  assert.equal(await page.getByText('Access and support', { exact: true }).count(), 0);
  assert.equal(await page.locator('.access-actions details').count(), 0);
  assert.equal(await page.locator('.access-actions button').count(), 1);
  assert.equal(await button('Check removal status').count(), 0);
  assert.equal(await button('Check availability').count(), 0);
  s.fields.authenticationMethod = 'GoogleOAuth';
  await click('Sign in');
  await button('Connect this device').waitFor();
  assert.equal(await button('Create my private space').count(), 0);
  assert.equal(await button('Find my space').count(), 0);
  const open = (url) => page.evaluate((url) => window.testAppUrlOpen({ url }), url);
  await open('xyz.herspace.app.auth:/identity/return' + new URL(app.returnURL).hash);
  await open(app.returnURL);
  assert.equal(s.calls.filter((r) => r === '/api/identity/complete').length, 1);
  assert.equal(JSON.parse(app.authorization).pending, undefined);
  assert.equal(s.calls.includes('/api/account/start'), false);
  assert.equal(s.calls.includes('/api/state'), false);
  await click('Connect this device');
  await button('Quick check-in').waitFor();
  assert.equal(JSON.parse(app.session).scope, a.row.environment);
  await page.reload();
  await button('Quick check-in').waitFor();
  assert.equal(s.calls.filter((r) => r === '/api/identity/start').length, 1);
  assert.equal(s.calls.filter((r) => r === '/api/devices/pair').length, 1);
  await click('Account & privacy');
  assert.ok(await button('Check removal status').isEnabled());
  assert.deepEqual(app.errors, []);
});

test('a newly paired phone can save immediately after setup and device review', async (t) => {
  const { s, a, app, page, button, click } = await appleInstall(t, { beforeSetup: true });
  assert.equal(await button('Get urgent help').count(), 0);
  assert.equal(s.calls.includes('/api/identity/start'), false);
  await click('Sign in');
  await click('Connect this device');
  await click('Skip for now');
  await button('Devices').waitFor();
  await click('Close');
  assert.equal(await button('Get urgent help').count(), 1);
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('button', { name: 'Get urgent help' })
    .click();
  await page.getByText('Please get urgent help now', { exact: true }).waitFor();
  await click('Close');
  await click('Quick check-in');
  await click('Record no pain');
  const start = s.calls.length;
  await click('Save check-in');
  await button('Use this check-in in a visit brief').waitFor();
  const paths = s.calls.slice(start);
  assert.ok(paths.indexOf('/api/session') >= 0);
  assert.ok(paths.indexOf('/api/session') < paths.indexOf('/api/logs'));
  assert.equal(s.calls.filter((r) => r === '/api/logs').length, 1);
  assert.equal(s.calls.filter((r) => r === '/api/identity/start').length, 1);
  assert.equal((await a.web.send('state')).body.todayLog.pain_level, 0);
  assert.deepEqual(app.errors, []);
});

for (const scenario of [
  'reset',
  'unavailable',
  'forbidden',
  'different device',
  'interrupted before retry',
  'interrupted before receipt',
  'locked before receipt',
]) {
  test('a newly paired check-in handles session verification with ' + scenario, async (t) => {
    const { s, app, a, button, click, page } = await appleInstall(t, { beforeSetup: true });
    await click('Sign in');
    await click('Connect this device');
    await click('Skip for now');
    await button('Devices').waitFor();
    await click('Close');
    await click('Quick check-in');
    await click('Record no pain');
    const before = app.file;
    assert.equal(before, undefined);
    let checks = 0;
    await page.route('**/api/session', async (route) => {
      checks++;
      if (scenario === 'forbidden') return route.fulfill({ status: 403, json: {} });
      if (scenario === 'different device')
        return route.fulfill({ status: 200, json: (await a.web.send('session')).body });
      if (scenario === 'interrupted before retry' && checks === 1) app.generation++;
      if (scenario === 'interrupted before receipt' && checks === 2) app.generation++;
      if (scenario === 'locked before receipt' && checks === 2) app.locked = true;
      if (checks === 1 || scenario === 'unavailable') return route.abort('connectionreset');
      return route.fallback();
    });
    await click('Save check-in');
    if (scenario === 'reset') {
      await button('Use this check-in in a visit brief').waitFor();
      assert.ok(checks >= 2);
      assert.equal(s.calls.filter((path) => path === '/api/logs').length, 1);
      assert.equal((await a.web.send('state')).body.todayLog.pain_level, 0);
    } else {
      await button('Retry save').waitFor();
      assert.equal(
        checks,
        scenario === 'unavailable' || scenario.endsWith('before receipt') ? 2 : 1,
      );
      assert.equal(s.calls.includes('/api/logs'), false);
      assert.equal(app.file, before);
      assert.deepEqual(app.posts, []);
      assert.equal((await a.web.send('state')).body.todayLog, null);
      await button('Clear pain rating').waitFor();
    }
    assert.deepEqual(app.errors, []);
  });
}

test('an immediate Apple return verifies the account and waits for consent before setup', async (t) => {
  const { s, app, button, click, page } = await appleInstall(t, { existing: false });
  s.fields.authenticationMethod = 'MagicAuth';
  s.fields.sessionOrganization = undefined;
  await click('Sign in');
  await page.getByText(/Your account was verified/).waitFor();
  await button('Create my private space').waitFor();
  assert.ok(s.fields.membershipChecks > 0);
  assert.equal(s.calls.filter((r) => r === '/api/identity/complete').length, 1);
  assert.equal(JSON.parse(app.authorization).pending, undefined);
  assert.equal(app.session, undefined);
  assert.equal(s.calls.includes('/api/account/start'), false);
  assert.equal(s.calls.includes('/api/devices/pair'), false);
  assert.equal(s.calls.includes('/api/state'), false);
  await click('Back to sign-in');
  await button('Sign in').waitFor();
  assert.deepEqual(app.errors, []);
});

test('the iOS system session can cancel, retry, return while covered and pair exactly once', async (t) => {
  const { s, app, page, button, click, a, privacy, respond } = await appleInstall(t);
  await button('Sign in').waitFor();
  assert.equal(await page.locator('.access-actions button').count(), 1);
  assert.equal(await page.getByText('Access and support', { exact: true }).count(), 0);
  respond('cancel');
  await click('Sign in');
  await page.getByText(/Sign-in cancelled/).waitFor();
  assert.equal(JSON.parse(app.authorization).pending, undefined);
  respond('invalid');
  await click('Sign in');
  await page.getByText(/Sign-in wasn’t verified/).waitFor();
  assert.equal(s.calls.includes('/api/identity/complete'), false);
  assert.equal(s.calls.includes('/api/state'), false);
  respond('covered');
  s.fields.sessionOrganization = undefined;
  await click('Sign in');
  await button('Cancel sign-in').waitFor();
  assert.equal(s.calls.includes('/api/identity/complete'), false);
  assert.equal(app.session, undefined);
  await privacy(true);
  await button('Connect this device').waitFor();
  assert.equal(JSON.parse(app.authorization).pending, undefined);
  await privacy(true);
  assert.equal(await button('Create my private space').count(), 0);
  assert.equal(s.calls.includes('/api/account/start'), false);
  assert.equal(s.calls.includes('/api/state'), false);
  await click('Connect this device');
  await button('Quick check-in').waitFor();
  assert.equal(JSON.parse(app.session).scope, a.row.environment);
  assert.equal(s.calls.filter((r) => r === '/api/identity/complete').length, 1);
  assert.equal(s.calls.filter((r) => r === '/api/devices/pair').length, 1);
  const priorChecks = s.fields.membershipChecks;
  assert.ok(priorChecks > 0);
  await page.reload();
  await button('Quick check-in').waitFor();
  assert.ok(s.fields.membershipChecks > priorChecks);
  assert.equal(s.calls.filter((r) => r === '/api/identity/start').length, 3);
  assert.deepEqual(app.errors, []);
});

test('each approved staging member can sign in and sign out without any owner, pairing, history or cross-account grant', async (t) => {
  const { s, app, page, button, click, a } = await appleInstall(t);
  const ids = [1, 2].map(() => 'user_' + randomUUID().replaceAll('-', ''));
  s.config.HERSPACE_STAGING_MEMBERS = ids;
  const before = s.db.prepare('SELECT id,session,revoked FROM managed_devices ORDER BY id').all();
  const places = s.ledger.availability().places;
  for (const user of ids) {
    s.fields.user = user;
    s.fields.session = 'session_' + randomUUID().replaceAll('-', '');
    s.fields.active = true;
    await click('Sign in');
    await page.getByText('You’re signed in.', { exact: true }).waitFor();
    assert.equal(await button('Connect this device').count(), 0);
    assert.equal(await button('Account & privacy').count(), 0);
    assert.equal(app.session, undefined);
    const row = s.db
      .prepare(
        "SELECT account,device,expected FROM identity_attempts WHERE result='checked' AND providerUser=?",
      )
      .get(user);
    assert.deepEqual(Object.values(row), [null, null, null]);
    assert.equal(s.ledger.lookup(s.attempts.subject(user)), undefined);
    assert.equal(s.ledger.availability().places, places);
    await click('Sign out');
    await button('Sign in').waitFor();
    assert.equal(s.fields.active, false);
    assert.equal(
      s.db.prepare("SELECT count(*) AS n FROM identity_attempts WHERE result='checked'").get().n,
      0,
    );
  }
  assert.deepEqual(
    s.db.prepare('SELECT id,session,revoked FROM managed_devices ORDER BY id').all(),
    before,
  );
  assert.equal(s.config.HERSPACE_RESTRICTED_MEMBER, a.user);
  assert.equal(s.fields.exchanges, 2);
  assert.deepEqual(app.errors, []);
  for (const path of ['account/status', 'account/start', 'devices/pair', 'devices', 'state'])
    assert.equal(s.calls.includes('/api/' + path), false);
});

test('the single-member sign-in rejects an unrelated identity and inactive membership before opening any space', async (t) => {
  const { s, app, page, button, click, a } = await appleInstall(t);
  const before = s.ledger.availability().places;
  assert.ok(before > 0);
  s.fields.user = 'user_other';
  await click('Sign in');
  await page.getByText(/Sign-in wasn’t verified/).waitFor();
  assert.equal(await button('Sign in').isEnabled(), true);
  assert.equal(await button('Create my private space').count(), 0);
  assert.equal(await button('Connect this device').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
  s.fields.user = a.user;
  s.fields.memberships = [];
  await click('Sign in');
  await page.getByText(/Sign-in wasn’t verified/).waitFor();
  assert.equal(await button('Sign in').isEnabled(), true);
  assert.equal(s.fields.exchanges, 2);
  assert.equal(JSON.parse(app.authorization).pending, undefined);
  assert.equal(app.session, undefined);
  for (const path of ['account/status', 'account/start', 'devices/pair', 'state'])
    assert.equal(s.calls.includes('/api/' + path), false);
  assert.equal(s.ledger.availability().places, before);
  assert.equal(s.ledger.lookup(s.attempts.subject('user_other')), undefined);
  assert.deepEqual(app.errors, []);
});

test('an interrupted exchange and a failed owner lookup give safe retries before pairing', async (t) => {
  const { s, app, page, button, click } = await appleInstall(t, { restricted: false });
  await page.route('**/api/identity/complete', (route) => route.abort('internetdisconnected'), {
    times: 1,
  });
  await click('Sign in');
  await page.getByText(/Unable to reach HerSpace/).waitFor();
  assert.equal(JSON.parse(app.authorization).pending, undefined);
  assert.equal(await button('Cancel sign-in').count(), 0);
  assert.equal(await button('Sign in').isEnabled(), true);
  let lookups = 0;
  await page.route(
    '**/api/account/status',
    (route) => {
      lookups++;
      if (lookups === 1) return route.abort('internetdisconnected');
      return route.fulfill({ status: 404, json: { error: 'Not found' } });
    },
    { times: 2 },
  );
  await click('Sign in');
  await button('Try again').waitFor();
  assert.equal(await button('Create my private space').count(), 0);
  assert.equal(await button('Get urgent help').count(), 0);
  const missing = page.waitForResponse(
    (response) => response.url().endsWith('/api/account/status') && response.status() === 404,
  );
  await click('Try again');
  await missing;
  await page.getByRole('alert').waitFor();
  assert.equal(await button('Create my private space').count(), 0);
  await click('Try again');
  await button('Connect this device').waitFor();
  assert.equal(s.calls.filter((path) => path === '/api/identity/start').length, 2);
  assert.equal(s.calls.includes('/api/account/start'), false);
  assert.equal(s.calls.includes('/api/devices/pair'), false);
  assert.equal(s.calls.includes('/api/state'), false);
  assert.equal(app.session, undefined);
  assert.deepEqual(app.errors, []);
});

test('a terminated Apple sheet cannot survive app relaunch or complete via a replayed link', async (t) => {
  const { s, app, page, button, click, respond } = await appleInstall(t, { restricted: false });
  respond('covered');
  await click('Sign in');
  await button('Cancel sign-in').waitFor();
  assert.ok(JSON.parse(app.authorization).pending);
  app.active = true;
  await page.reload();
  await button('Sign in').waitFor();
  await page.evaluate((url) => window.testAppUrlOpen({ url }), app.returnURL);
  assert.equal(JSON.parse(app.authorization).pending, undefined);
  assert.equal(s.calls.includes('/api/identity/complete'), false);
  assert.equal(s.calls.includes('/api/account/status'), false);
  assert.equal(app.session, undefined);
  respond('verified');
  await click('Sign in');
  await button('Connect this device').waitFor();
  assert.equal(s.calls.filter((path) => path === '/api/identity/complete').length, 1);
  assert.equal(s.calls.includes('/api/account/start'), false);
  assert.deepEqual(app.errors, []);
});

test('fresh Apple verification keeps the owner and file choice through a canceled or interrupted export', async (t) => {
  const { s, a, app, button, click, page, privacy, covered, respond } = await appleInstall(t);
  const exportsSent = () => s.calls.filter((p) => p === '/api/exports').length;
  const legacy = () => page.getByText(/Choose a test identity|Continue with Email/).count();
  let downloads = 0;
  page.on('download', () => downloads++);
  await click('Sign in');
  await click('Connect this device');
  await button('Quick check-in').waitFor();
  const session = JSON.parse(app.session);
  await button('Devices').waitFor();
  await click('Close');
  const original = s.fields.session;
  s.fields.retainSession();
  s.fields.memberships = [
    { status: 'active', userId: a.user, organizationId: s.config.WORKOS_ORG_ID },
  ];
  await click('Account & privacy');
  await click('Export my history');
  const format = page.getByLabel('File format');
  await format.selectOption('json');
  assert.equal(await legacy(), 0);
  const confirm = async (response, user = a.user) => {
    Object.assign(s.fields, {
      user,
      session: 'session_' + randomUUID().replaceAll('-', ''),
      active: true,
    });
    respond(response);
    await click('Verify for export');
  };
  await confirm('cancel');
  await page.getByText('Verification cancelled.').waitFor();
  assert.equal(await format.inputValue(), 'json');
  assert.equal(exportsSent(), 0);
  assert.equal(await button('Prepare export').count(), 0);
  await confirm('verified', 'user_' + randomUUID().replaceAll('-', ''));
  await page.getByText('Your account could not be verified.').waitFor();
  assert.equal(await format.inputValue(), 'json');
  assert.equal(exportsSent(), 0);
  assert.equal(await button('Prepare export').count(), 0);
  assert.equal(await legacy(), 0);
  await Promise.all([covered(), confirm('covered')]);
  assert.equal(app.active, false);
  assert.equal(exportsSent(), 0);
  await privacy(true);
  await button('Prepare export').waitFor();
  assert.equal(await format.inputValue(), 'json');
  assert.equal(exportsSent(), 0);
  await format.selectOption('text');
  await button('Verify for export').waitFor();
  assert.equal(await button('Prepare export').count(), 0);
  await confirm('verified');
  await click('Prepare export');
  await button('Download text').waitFor();
  assert.equal(await button('Download JSON').count(), 0);
  assert.equal(exportsSent(), 1);
  assert.equal(downloads, 0);
  assert.equal(
    s.calls.some((p) => p.includes('/download')),
    false,
  );
  assert.equal(s.calls.filter((p) => p === '/api/devices/pair').length, 1);
  assert.equal(JSON.parse(app.session).scope, session.scope);
  assert.equal(JSON.parse(app.session).deviceId, session.deviceId);
  assert.equal(JSON.parse(app.authorization).pending, undefined);
  await s.provider.revoke(original);
  await page.reload();
  await button('Sign in').waitFor();
  assert.equal(app.session, undefined);
  assert.equal(await button('Download text').count(), 0);
  assert.equal(downloads, 0);
  assert.deepEqual(app.errors, []);
});
