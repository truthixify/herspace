import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function checkSafety(browser, directory, { base, store, clock }, denied = false) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await page.clock.setFixedTime(clock());
  page.setDefaultTimeout(5500);
  const exceptions = [];
  page.on('pageerror', (error) => exceptions.push(error.message));
  const button = (name) => page.getByRole('button', { name, exact: true }).first();
  const click = (name) => button(name).click();
  const alert = page.locator('.priority-care .urgent[role="alert"]');
  const dialog = page.getByRole('dialog', { name: 'Quick check-in' });
  const warning = dialog.locator('.urgent[role="alert"]');
  const timing = async (label) => {
    const elapsed = await page.getByText(label, { exact: true }).evaluate(async (node) => {
      const start = performance.now();
      node.click();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const el = document.querySelector('dialog[open] .urgent[role="alert"]');
      const box = el?.getBoundingClientRect();
      return box && box.top >= 0 && box.bottom <= innerHeight && el.checkVisibility()
        ? performance.now() - start
        : -1;
    });
    assert.ok(elapsed >= 0 && elapsed < 250, 'First visible alert took ' + elapsed + ' ms');
    return Math.round(elapsed);
  };
  if (denied)
    await page.addInitScript(() => {
      for (const name of ['sessionStorage', 'localStorage'])
        Object.defineProperty(window, name, {
          get() {
            throw new DOMException('Storage blocked', 'SecurityError');
          },
        });
    });
  try {
    await page.goto(base + '/app');
    await click('Explore a sample');
    await click('Vault');
    await page.getByLabel('Preview profile').selectOption('nadia');
    await page.getByText('Week 18', { exact: true }).waitFor();
    await click('Quick check-in');
    await dialog.getByText('Reduced fetal movement', { exact: true }).waitFor();
    const count = () => store.logs.list({ profile_id: 'nadia' }).length;
    const before = count();
    await context.setOffline(true);
    const elapsed = await timing('Reduced fetal movement');
    assert.match(await warning.innerText(), /OB-GYN.*immediately/);
    assert.equal(count(), before);
    await page
      .getByRole('textbox', { name: 'Notes', exact: true })
      .fill('fictional note for private retry');
    const failed = page.waitForEvent('requestfailed', (req) => req.url().endsWith('/api/logs'));
    await click('Save check-in');
    const attempted = (await failed).postDataJSON();
    assert.equal(attempted.clientEventId, (await failed).headers()['idempotency-key']);
    assert.match((await failed).failure().errorText, /INTERNET_DISCONNECTED/);
    await dialog.getByText(/Check-in unsaved/).waitFor();
    assert.ok(await warning.isVisible());
    assert.equal(count(), before);
    await page.screenshot({
      path: join(directory, denied ? 'storage-denied.png' : 'offline-alert.png'),
    });
    await click('Close');
    for (const name of ['Care', 'Homegirl', 'Vault', 'Today']) {
      await click(name);
      await alert.waitFor();
      assert.equal(
        await page
          .locator('.care-feature,.nudge,.rail-nudge,.activities,.launch-care,.replay,[role=timer]')
          .count(),
        0,
      );
    }
    await click('Resume check-in');
    assert.equal(
      await page.getByRole('textbox', { name: 'Notes', exact: true }).inputValue(),
      'fictional note for private retry',
    );
    assert.equal(await page.getByLabel('Reduced fetal movement').isChecked(), true);
    if (!denied) {
      const persisted = await page.evaluate(() =>
        JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
      );
      assert.doesNotMatch(persisted, /fictional|fetal|movement|OB-GYN|emergency/);
    }
    await context.setOffline(false);
    const saved = page.waitForResponse((res) => res.url().endsWith('/api/logs'));
    await click('Retry save');
    const result = await (await saved).json();
    assert.deepEqual((await saved).request().postDataJSON(), attempted);
    assert.equal(result.receipt.clientEventId, attempted.clientEventId);
    assert.equal(result.safetyLevel, 'urgent');
    assert.equal(result.memorySynced, false);
    assert.equal(count(), before + 1);
    await click('Done');
    if (!denied) await page.reload();
    await alert.waitFor();
    assert.equal(await page.locator('.nudge,.care-feature').count(), 0);
    await click('I’ve read this alert');
    await page.locator('.cycle-ring').waitFor();
    await click('Quick check-in');
    const slow = await timing('Vision changes');
    const gate = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    await page.route('**/api/logs', async (route) => {
      waiting.resolve();
      await gate.promise;
      const response = await route.fetch();
      const actual = await response.json();
      assert.equal(actual.receipt.entryId, actual.log.id);
      await route.fulfill({
        response,
        json: {
          ...actual,
          safety: {
            ...actual.safety,
            level: 'normal',
            actionAdvice: [],
            reasons: [],
            guidance: undefined,
            bannerBody: undefined,
            bannerTitle: undefined,
          },
          safetyLevel: 'normal',
        },
      });
    });
    await click('Save check-in');
    await waiting.promise;
    assert.ok(await warning.isVisible());
    assert.ok(await button('Saving…').isDisabled());
    gate.resolve();
    await button('Done').waitFor();
    assert.ok(await warning.isVisible());
    await click('Done');
    await alert.waitFor();
    await click('I’ve read this alert');
    await click('Homegirl');
    await page.route('**/api/companion/voice', (route) =>
      route.fulfill({ status: 503, json: { error: 'Speech unavailable.' } }),
    );
    const failure = page.waitForResponse((res) => res.url().endsWith('/api/companion/voice'));
    await click('Try sample voice');
    assert.equal((await failure).status(), 503);
    await page.getByText(/recording could not be assessed/).waitFor();
    assert.ok(await button('Quick check-in').isVisible());
    assert.equal(await page.locator('.replay').count(), 0);
    await click('Get urgent help');
    await page.getByRole('dialog', { name: 'Get urgent help' }).getByRole('alert').waitFor();
    await click('Close');
    await context.setOffline(true);
    await page.getByLabel('Your message').fill('I feel like hurting myself');
    const rejected = page.waitForEvent('requestfailed', (req) =>
      req.url().endsWith('/api/companion/chat'),
    );
    await click('Send message');
    await rejected;
    await alert.waitFor();
    assert.match(await alert.innerText(), /someone you trust/);
    assert.deepEqual(exceptions, []);
    console.log(
      'Passed offline help, retry, delayed lower severity, unavailable speech and crisis. Storage ' +
        (denied ? 'denied' : 'available') +
        '. Movement ' +
        elapsed +
        ' ms, vision ' +
        slow +
        ' ms.',
    );
  } catch (error) {
    console.error(await page.locator('body').innerText());
    throw error;
  } finally {
    await context.close();
  }
}
