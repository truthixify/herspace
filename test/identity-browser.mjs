import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditScreen, installAccessibilityChecks } from '../scripts/check-accessibility.mjs';
import { privateServices } from './route-harness.mjs';
import { browserService } from './browser-harness.mjs';
test('the release browser can cancel, restart and return through an isolated HTTPS authorization service', async (t) => {
  const { config, fields, browser, calls } = await browserService(t, await privateServices(t));
  for (const width of [375, 820, 1440]) {
    const page = await browser.newPage({
      ignoreHTTPSErrors: true,
      viewport: { width, height: 850 },
      reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.name));
    await installAccessibilityChecks(page);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const link = (name) => page.getByRole('link', { name, exact: true });
    const base = config.HERSPACE_ACCESS_ORIGIN;
    await page.goto(base + '/app');
    await button('Sign in').waitFor();
    await auditScreen(page, 'light', 'verification-' + width);
    await button('Use evening dark theme').click();
    await auditScreen(page, 'dark', 'verification-dark-' + width);
    assert.equal(await button('Sign in').count(), 1);
    assert.equal(
      await page
        .getByRole('button', { name: /Continue with|Reconnect my account|Start privately/ })
        .count(),
      0,
    );
    assert.equal(await page.locator('input,textarea,select').count(), 0);
    assert.equal(await button('Check removal status').isEnabled(), true);
    assert.equal(await button('Get urgent help').count(), 0);
    await button('Sign in').click();
    await link('Cancel').waitFor();
    const url = new URL(page.url());
    assert.equal(url.origin, 'https://api.workos.com');
    assert.deepEqual(url.searchParams.getAll('provider'), ['authkit']);
    assert.equal(url.searchParams.get('screen_hint'), 'sign-in');
    await link('Cancel').click();
    await page.getByText(/Sign-in cancelled/).waitFor();
    assert.equal(page.url(), base + '/app');
    const initial = fields.exchanges;
    await button('Sign in').click();
    await link('Approve').click();
    await page.getByText(/account was verified/).waitFor();
    assert.equal(page.url(), base + '/app');
    assert.equal(fields.exchanges, initial + 1);
    const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    assert.doesNotMatch(
      storage,
      /verifier|attempt|proof|expires|session_|user_|code_verifier|refresh.token|access.token|deviceId/,
    );
    assert.ok(!calls.includes('/api/state'));
    assert.equal(await page.locator('input,textarea').count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('a hosted Google return opens an existing space for pairing without a second chooser or a reservation', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const { config, browser, calls, fields } = s;
  const owner = await s.account(fields.user);
  const page = await browser.newPage({
    ignoreHTTPSErrors: true,
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(6500);
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(config.HERSPACE_ACCESS_ORIGIN + '/app');
  await button('Sign in').waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /WorkOS|Google|Continue with|Apple/);
  assert.equal(calls.includes('/api/identity/start'), false);
  await button('Sign in').click();
  const approve = page.getByRole('link', { name: 'Approve' });
  await approve.waitFor();
  assert.deepEqual(new URL(page.url()).searchParams.getAll('provider'), ['authkit']);
  fields.authenticationMethod = 'GoogleOAuth';
  await approve.click();
  await button('Connect this device').waitFor();
  assert.equal(await button('Create my private space').count(), 0);
  assert.equal(await button('Find my space').count(), 0);
  assert.equal(fields.exchanges, 1);
  assert.equal(calls.filter((path) => path === '/api/identity/start').length, 1);
  assert.equal(calls.filter((path) => path === '/api/account/status').length, 1);
  assert.equal(calls.includes('/api/account/start'), false);
  assert.equal(calls.includes('/api/state'), false);
  assert.equal(s.ledger.lookup(s.attempts.subject(fields.user)).environment, owner.row.environment);
  await auditScreen(page, 'light', 'returning owner');
  await page.close();
});
