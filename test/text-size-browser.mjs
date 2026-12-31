import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isolatedInstall } from './installed-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

for (const platform of ['ios', 'android']) {
  for (const signedOut of [true, false]) {
    const state = signedOut ? 'signed out' : 'signed in';
    test(`${platform} follows device appearance ${state} and keeps offline help in reach`, async (t) => {
      const { page, app, button, click, context } = await isolatedInstall(t, platform, {
        signedOut,
        links: true,
        scale: 1.6,
        appearance: 'dark',
        viewport: { width: 320, height: 568 },
      });
      const main = button(signedOut ? 'Sign in' : 'Quick check-in');
      const help = button('Get urgent help');
      const reminders = button('Phone reminders and haptics');
      const checkTabs = async () => {
        if (signedOut) return;
        const selector = 'button[aria-label="Phone reminders and haptics"]';
        await reminders.click();
        const sheet = page.getByRole('dialog', { name: 'On this phone' });
        await sheet.getByText('Gentle taps').waitFor();
        await sheet.getByRole('button', { name: 'Close' }).click();
        assert.equal(await reminders.evaluate((node) => document.activeElement === node), true);
        for (const tab of ['Homegirl', 'Care', 'Vault']) {
          await click(tab);
          await page.locator(`main[aria-label="${tab}"]`).waitFor();
          assert.equal(await page.locator(selector).count(), 0);
        }
        await click('Account & privacy');
        await button('Devices').waitFor();
        assert.equal(await page.locator(selector).count(), 0);
        assert.equal(await page.getByText('Inspect Sprite', { exact: true }).count(), 0);
        assert.equal(
          await page.getByText('Advanced connection details', { exact: true }).count(),
          0,
        );
        const sharing = button('Sharing choices');
        await sharing.click();
        await page.getByRole('dialog', { name: 'Sharing choices' }).waitFor();
        if (platform === 'android') await page.evaluate(() => window.testBackButton({}));
        else await page.keyboard.press('Escape');
        await button('Devices').waitFor();
        assert.equal(await sharing.evaluate((node) => node === document.activeElement), true);
        await click('Close');
        await click('Today');
        await main.waitFor();
        assert.equal(await reminders.count(), 1);
      };
      const verify = async (theme) => {
        await main.waitFor();
        await page.locator(`html[data-theme="${theme}"]`).waitFor();
        assert.equal(await page.locator('.app-head button').count(), signedOut ? 0 : 1);
        assert.equal(await reminders.count(), signedOut ? 0 : 1);
        if (!signedOut) {
          const bell = page.locator('main[aria-label="Today"] .welcome').getByRole('button', {
            name: 'Phone reminders and haptics',
          });
          assert.equal(await bell.locator('svg').count(), 1);
          assert.equal(await bell.getAttribute('aria-haspopup'), 'dialog');
          assert.ok(
            await bell.evaluate((node) => {
              const rect = node.getBoundingClientRect();
              const greeting = node.parentElement.querySelector('h1').getBoundingClientRect();
              return (
                rect.left >= greeting.right &&
                rect.height >= 44 &&
                rect.width >= 44 &&
                node.contains(
                  document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
                )
              );
            }),
          );
        }
        assert.equal(await page.getByRole('button', { name: /theme/i }).count(), 0);
        assert.equal(await help.count(), signedOut ? 0 : 1);
        assert.equal(
          await page.locator('nav.dock [aria-label="Get urgent help"]').count(),
          signedOut ? 0 : 1,
        );
        if (!signedOut)
          assert.ok(
            await help.evaluate((node) => {
              const rect = node.getBoundingClientRect();
              return (
                rect.top >= 0 &&
                rect.bottom <= innerHeight &&
                rect.height >= 44 &&
                node.contains(
                  document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
                )
              );
            }),
          );
        await auditScreen(page, theme, state);
      };
      await verify('dark');
      await checkTabs();
      await page.evaluate(() => localStorage.setItem('herspace-theme', 'dark'));
      await page.emulateMedia({ colorScheme: 'light' });
      await page.reload();
      await verify('light');
      await checkTabs();
      await context.setOffline(true);
      if (!signedOut) await help.click();
      const guide = page.getByRole('dialog', { name: 'Get urgent help' });
      if (!signedOut) await guide.getByText('Please get urgent help now').waitFor();
      else assert.equal(await help.count(), 0);
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.locator('html[data-theme="dark"]').waitFor();
      if (!signedOut) await guide.getByRole('button', { name: 'Close', exact: true }).click();
      await verify('dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await verify('light');
      assert.equal(await page.evaluate(() => localStorage.getItem('herspace-theme')), 'dark');
      if (!signedOut) {
        await click('Account & privacy');
        await button('Devices').waitFor();
        assert.equal(
          await page.locator('dialog button[aria-label="Phone reminders and haptics"]').count(),
          0,
        );
        assert.equal(await page.getByRole('button', { name: /theme/i }).count(), 0);
      }
      assert.deepEqual(app.errors, []);
    });
  }
}

test('a delayed or failed display read cannot freeze a previous device appearance', async (t) => {
  const { page, app, click } = await isolatedInstall(t, 'ios', { links: true });
  await click('Get urgent help');
  await page.evaluate(() => {
    window.testDisplayChanged({ dark: false, scale: 1.6 });
    const call = window.testDeviceCall;
    window.testDeviceCall = (plugin, method, value) => {
      if (plugin !== 'HerSpaceDevice' || method !== 'paint') return call(plugin, method, value);
      if (window.finishDisplayRead) {
        window.failedDisplayReads = (window.failedDisplayReads ?? 0) + 1;
        return Promise.reject(new Error('Display unavailable'));
      }
      return new Promise((resolve) => {
        window.finishDisplayRead = () => resolve({ dark: true, scale: 1 });
      });
    };
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => !!window.finishDisplayRead);
  const current = (theme) =>
    page.locator('html[data-theme="' + theme + '"][data-text-size="large"]').waitFor();
  await current('dark');
  await page.evaluate(() => {
    window.testDisplayChanged({ dark: false, scale: 1.6 });
    window.finishDisplayRead();
  });
  await current('light');
  await page.emulateMedia({ colorScheme: 'light' });
  // Media changes in a single frame can collapse into one event.
  await page.waitForFunction(() => window.failedDisplayReads === 1);
  await current('light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => window.failedDisplayReads === 2);
  await current('dark');
  assert.equal(await page.getByRole('dialog', { name: 'Get urgent help' }).count(), 1);
  assert.deepEqual(app.errors, []);
});

test('Android adapts its layout to larger type without multiplying WebView text zoom', async (t) => {
  const { page, app, click } = await isolatedInstall(t, 'android', {
    scale: 1.6,
    viewport: { width: 360, height: 720 },
  });
  const root = page.locator('html');
  assert.equal(await root.getAttribute('data-text-size'), 'large');
  assert.equal(await root.evaluate((element) => element.style.fontSize), '');
  await click('Quick check-in');
  await page.locator('dialog[open]').waitFor();
  assert.equal(
    await page
      .locator('dialog[open] .sheet-body > header')
      .evaluate((element) => getComputedStyle(element).position),
    'relative',
  );
  await auditScreen(page, 'light', 'Android check-in with large text');
  assert.deepEqual(app.errors, []);
});

test('scrolling up to an input keeps the focused control below the sheet heading', async (t) => {
  const { page, click } = await isolatedInstall(t, 'android', {
    scale: 1.4,
    viewport: { width: 360, height: 640 },
  });
  await click('Quick check-in');
  const modal = page.locator('dialog[open]');
  await modal.getByRole('button', { name: 'Save check-in' }).waitFor();
  const rating = modal.getByRole('button', { name: 'Record no pain' });
  const result = await rating.evaluate((control) => {
    const section = control.closest('.sheet-body');
    section.scrollTop = section.scrollHeight;
    control.focus({ preventScroll: true });
    control.scrollIntoView({ block: 'start', behavior: 'instant' });
    const bounds = control.getBoundingClientRect();
    const heading = section.querySelector('header').getBoundingClientRect();
    return {
      focused: document.activeElement === control,
      below: bounds.top >= heading.bottom - 1,
      reachable: control.contains(
        document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2),
      ),
    };
  });
  assert.deepEqual(result, { focused: true, below: true, reachable: true });
});

for (const scale of [1, 1.25, 2]) {
  test(
    'narrow installed text and actions remain reachable at ' + scale + ' times body size',
    async (t) => {
      const { page, app, click, button } = await isolatedInstall(t, 'ios', { scale });
      await page.setViewportSize({ width: 375, height: 667 });
      assert.equal(
        await page.locator('body').evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
        15 * scale,
      );
      for (const theme of ['light', 'dark']) {
        if (theme === 'dark') {
          await page.emulateMedia({ colorScheme: 'dark' });
          await page.locator('html[data-theme="dark"]').waitFor();
        }
        for (const tab of ['Today', 'Homegirl', 'Care', 'Vault']) {
          await click(tab);
          await page
            .locator('nav.dock button[aria-current=page]')
            .filter({ hasText: tab })
            .waitFor();
          if (tab === 'Today') await button('Quick check-in').waitFor();
          await auditScreen(page, theme, tab);
          assert.deepEqual(await page.locator('nav.dock button').allTextContents(), [
            'Today',
            'Homegirl',
            'Care',
            'Vault',
            'Help',
          ]);
          assert.equal(
            await page
              .locator('nav.dock')
              .evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight + 1),
            true,
          );
        }
        await click('Today');
        await click('Quick check-in');
        await page.locator('dialog[open]').waitFor();
        await auditScreen(page, theme, 'quick check-in');
        const saveBar = page.locator('dialog[open] .check-actions');
        assert.ok(
          await saveBar.evaluate((bar) => {
            const scroll = bar.closest('.sheet-body');
            const pinned = getComputedStyle(bar).position === 'sticky';
            const bottom = bar.getBoundingClientRect().bottom;
            return (
              pinned &&
              Math.abs(bottom - scroll.getBoundingClientRect().bottom) <= 1 &&
              bottom <= window.innerHeight + 1
            );
          }),
          'Save stays flush with the bottom of the check-in sheet',
        );
        await page.keyboard.press('Escape');
        await page.locator('dialog[open]').waitFor({ state: 'hidden' });
        await button('Get urgent help').first().click();
        await button('Close').waitFor();
        await auditScreen(page, theme, 'help');
        await page.keyboard.press('Escape');
        await page.locator('dialog[open]').waitFor({ state: 'hidden' });
      }
      assert.deepEqual(app.errors, []);
    },
  );
}
