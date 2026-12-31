import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { auditScreen, installAccessibilityChecks } from '../scripts/check-accessibility.mjs';
import { privateServices } from './route-harness.mjs';
import { browserService } from './browser-harness.mjs';

async function cleanDevice(t) {
  const s = await browserService(t, await privateServices(t));
  s.provider.revoke = async (id) => {
    s.trusted.delete(id);
    if (id === s.fields.session) s.fields.active = false;
  };
  const a = await s.account();
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce',
  });
  const url = s.config.HERSPACE_ACCESS_ORIGIN;
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.name));
  page.setDefaultTimeout(7500);
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const approval = async (user = a.user) => {
    if (s.fields.session && s.fields.user && s.fields.active)
      s.trusted.set(s.fields.session, s.fields.user);
    Object.assign(s.fields, {
      user,
      session: 'session_' + randomUUID().replaceAll('-', ''),
      active: true,
    });
    await page.getByRole('link', { name: 'Approve' }).click();
  };
  const enter = async (user = a.user) => {
    assert.equal((await context.cookies(url)).length, 0);
    await page.goto(url + '/app');
    await button('Sign in').click();
    await approval(user);
    await page.getByText(/account was verified/).waitFor();
    assert.equal(await button('Find my space').count(), 0);
  };
  const finish = async () => {
    assert.deepEqual(errors, []);
    assert.equal(s.db.prepare('SELECT count(*) n FROM allocations').get().n, 1);
    await context.close();
  };
  return { s, a, page, button, enter, approval, finish };
}

test('a clean browser opens the original history, then an expired phone can be removed without access to it', async (t) => {
  const { s, a, page, button, enter, approval, finish } = await cleanDevice(t);
  const lost = a.client('ios');
  assert.equal((await a.web.captured('profile/setup', {}, randomUUID(), 'PUT')).status, 200);
  const value = randomUUID();
  assert.equal((await lost.captured('logs', { free_text: value })).status, 200);
  s.db.prepare('UPDATE managed_devices SET expires=0 WHERE id=?').run(lost.id);
  s.config.offer.HERSPACE_PILOT_CAPACITY = 1;
  await enter();
  await page.getByText(/Unsent check-ins and movements stay on the device/).waitFor();
  await page.getByLabel('Device name').fill('Replacement browser');
  await button('Connect this device').click();
  await page.getByText(/connected to your existing space/).waitFor();
  await button('Devices').click();
  await page.getByText(/Expired · Apple · Last used/).waitFor();
  await auditScreen(page, 'light', 'recover device');
  await button('Remove ios').click();
  await button('Verify to remove').click();
  await approval();
  await button('Remove device').click();
  await page.getByText(/ios was disconnected/).waitFor();
  assert.equal((await lost.send('session')).headers['x-herspace-session'], 'revoked');
  await button('Close').click();
  await button('History').click();
  await page.getByText(value, { exact: false }).first().waitFor();
  await finish();
});
test('a different verified account sees no history, no device list and no new reservation', async (t) => {
  const { s, page, button, enter, finish } = await cleanDevice(t);
  const before = s.ledger.availability().places;
  assert.ok(before > 0);
  await enter('user_' + randomUUID().replaceAll('-', ''));
  await page.getByText(/No space was found/).waitFor();
  assert.equal(await button('Connect this device').count(), 0);
  assert.equal(s.calls.includes('/api/account/start'), false);
  assert.equal(s.calls.includes('/api/state'), false);
  assert.equal(s.calls.includes('/api/devices'), false);
  assert.equal(s.effects.paths.length, 0);
  assert.equal(s.ledger.availability().places, before);
  await button('Back to sign-in').click();
  await button('Sign in').waitFor();
  await finish();
});
test('closed owner reconnect proceeds only to a separate verified receipt check', async (t) => {
  const { s, a, page, button, enter, approval, finish } = await cleanDevice(t);
  t.diagnostic('Fresh signed-out browser created');
  const proof = await s.elevated(a, a.web, 'closure', randomUUID(), {
    type: 'closure',
    cleanup: false,
  });
  const result = await a.web.send('account/closure', {
    body: { operationId: proof.operation, confirm: true, cleanup: false },
    headers: proof.headers,
  });
  assert.equal(result.body.active, 'removed');
  t.diagnostic('Closure receipt returned after active removal');
  const original = s.ledger.lookup(s.attempts.subject(a.user));
  await enter();
  await page.getByText(/account is closed to new connections/).waitFor();
  assert.equal(await button('Connect this device').count(), 0);
  t.diagnostic('Closed account showed status-only access');
  await button('Check removal status').click();
  await page.getByLabel('Receipt ID').fill(result.body.id);
  await button('Verify and check status').click();
  await approval();
  await button('Check status').click();
  await page.getByText('Status checked after verification').waitFor();
  await page.getByText(/Removed from active storage/).waitFor();
  assert.equal(s.calls.includes('/api/state'), false);
  assert.equal(s.calls.includes('/api/devices/pair'), false);
  assert.equal(s.calls.filter((p) => p === '/api/identity/complete').length, 2);
  t.diagnostic('Two independent identity returns, one status, no dashboard or pairing');
  assert.equal(
    s.db.prepare('SELECT count(*) n FROM managed_devices WHERE revoked IS NULL').get().n,
    0,
  );
  assert.deepEqual(s.ledger.lookup(s.attempts.subject(a.user)), original);
  await finish();
  t.diagnostic('Browser context closed, assignment unchanged');
});
