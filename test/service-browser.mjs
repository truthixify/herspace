import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { privateServices } from './route-harness.mjs';
import { browserService } from './browser-harness.mjs';
import { installAccessibilityChecks, auditScreen } from '../scripts/check-accessibility.mjs';

test('an authenticated owner sees unavailable and declined separately in both sharing and private diagnostics', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const { web } = await s.account();
  const url = s.config.HERSPACE_ACCESS_ORIGIN;
  assert.equal((await web.captured('profile/setup', {}, randomUUID(), 'PUT')).status, 200);
  assert.equal(
    (await web.send('consents/box', { method: 'PUT', body: { granted: false, version: 1 } }))
      .status,
    200,
  );
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce',
  });
  await context.addCookies([
    {
      name: '__Host-herspace_device',
      value: web.token,
      httpOnly: true,
      sameSite: 'Strict',
      secure: true,
      url,
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(6300);
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.name));
  await page.goto(url + '/app');
  await button('Account & privacy').click();
  await button('Sharing choices').click();
  await page.getByRole('button', { name: /Store and sync reports/ }).click();
  const facts = page.locator('.privacy-info.service-facts');
  await facts.getByText('Off · declined', { exact: true }).waitFor();
  await facts.getByText('Unavailable', { exact: true }).waitFor();
  await facts.getByText('No evidence of delivery').waitFor();
  assert.doesNotMatch(
    await page.locator('body').innerText(),
    /connection failed|saved to box|live fly sprite/i,
  );
  await auditScreen(page, 'light', 'sharing off');
  await page.reload();
  await button('Account & privacy').click();
  await page.getByText('Advanced connection details').click();
  await button('Inspect Sprite').click();
  const panel = page.locator('.diagnostics');
  await panel.getByText('Server mode · Live', { exact: true }).waitFor();
  await panel.getByText(/Box · box · Off · declined · Unavailable/).click();
  await panel.getByText('No requests recorded', { exact: true }).first().waitFor();
  assert.equal(await panel.locator('.service-facts').count(), 7);
  assert.doesNotMatch(
    await panel.innerText(),
    /live fly sprite|connection failed|raw provider API keys|simulated|\.invalid|Bearer /i,
  );
  await auditScreen(page, 'light', 'redacted inspector');
  assert.deepEqual(errors, []);
  await context.close();
});
