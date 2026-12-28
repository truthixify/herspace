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
    await button('Start privately').waitFor();
    await auditScreen(page, 'light', 'verification-' + width);
    await button('Use evening dark theme').click();
    await auditScreen(page, 'dark', 'verification-dark-' + width);
    await button('Start privately').click();
    await link('Cancel').click();
    await page.getByText(/Sign-in cancelled/).waitFor();
    assert.equal(page.url(), base + '/app');
    const initial = fields.exchanges;
    await button('Reconnect my account').click();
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
