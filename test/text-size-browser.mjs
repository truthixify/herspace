import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isolatedInstall } from './installed-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';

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
        if (theme === 'dark') await click('Use evening dark theme');
        for (const tab of ['Today', 'Friend', 'Care', 'Vault']) {
          await click(tab);
          await page
            .locator('nav.dock button[aria-current=page]')
            .filter({ hasText: tab })
            .waitFor();
          if (tab === 'Today') await button('Quick check-in').waitFor();
          await auditScreen(page, theme, tab);
          assert.deepEqual(await page.locator('nav.dock button').allTextContents(), [
            'Today',
            'Friend',
            'Care',
            'Vault',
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
