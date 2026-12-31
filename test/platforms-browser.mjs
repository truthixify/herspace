import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { daily } from './daily-harness.mjs';

const screens = [
  ['chrome', 375, 812],
  ['chrome', 390, 844],
  ['chrome', 820, 1180],
  ['chrome', 1024, 768],
  ['chrome', 1180, 820],
  ['chrome', 1440, 900],
  ['webkit', 390, 844],
  ['webkit', 1180, 820],
  ['firefox', 1440, 900],
];

for (const [engine, width, height] of screens) {
  for (const theme of ['light', 'dark']) {
    const label = [engine, width + 'x' + height, theme].join(' ');
    test(
      label + ' keeps Today, service status and offline urgent recovery accessible',
      async (t) => {
        const touch = width < 1200;
        const { page, context, button, click, close, db, s } = await daily(
          t,
          { goal: 'cycle' },
          { width, height },
          undefined,
          { engine, touch },
        );
        t.diagnostic(label + ' · ' + s.browser.version());
        const check = (state, fold = false) =>
          auditScreen(page, theme, label + ' ' + state, { fold });
        const logs = () => db.prepare('SELECT count(*) AS n FROM daily_logs').get().n;
        const today = page.locator('.today');
        const dock = page.getByRole('navigation', { name: 'Main' });
        const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
        const trigger = button('Quick check-in');
        const open = () => (touch ? trigger.tap() : trigger.click());

        if (theme === 'dark') await click('Use evening dark theme');
        await today.getByText('Add your dates', { exact: true }).waitFor();
        assert.equal(logs(), 0);
        assert.deepEqual(await dock.locator('button').allTextContents(), [
          'Today',
          'Homegirl',
          'Care',
          'Vault',
          'Help',
        ]);
        const help = button('Get urgent help');
        assert.equal(await help.count(), 1);
        assert.equal(await dock.getByRole('button', { name: 'Get urgent help' }).count(), 1);
        assert.equal(await dock.locator('[aria-current=page]').innerText(), 'Today');
        assert.equal(await page.locator('.ring-number,.ring-marker').count(), 0);
        await button('History').waitFor();
        await check('empty', 'empty');
        await trigger.focus();
        await page.keyboard.press('Enter');
        await sheet.waitFor();
        await page.keyboard.press('Tab');
        assert.ok(await sheet.evaluate((el) => el.contains(document.activeElement)));
        await page.keyboard.press('Escape');
        await sheet.waitFor({ state: 'detached' });
        assert.ok(
          await trigger.evaluate((el) => el === document.activeElement),
          'Restore keyboard focus to the check-in button',
        );

        await open();
        const energy = sheet.getByRole('combobox', { name: 'Energy' });
        await energy.selectOption('3');
        assert.ok((await energy.boundingBox()).height >= 44, 'Energy menu touch target');
        await sheet.getByText('Calm', { exact: true }).click();
        await click('Save check-in');
        await click('Done');
        await today.getByText('Check-in saved · calm').waitFor();
        assert.equal(logs(), 1);
        assert.equal(db.prepare('SELECT energy_level FROM daily_logs').get().energy_level, 3);
        await check('saved');
        await click('Account & privacy');
        await click('Sharing choices');
        await page.getByRole('button', { name: /Store and sync reports/ }).click();
        const facts = page.locator('.privacy-info.service-facts');
        for (const text of ['Off · declined', 'Unavailable', 'No evidence of delivery'])
          await facts.getByText(text).waitFor();
        await check('unavailable service');
        await page.reload();
        await today.getByText('Check-in saved · calm').waitFor();
        await context.setOffline(true);
        await open();
        await sheet.getByText('Chest pain', { exact: true }).click();
        const guidance = sheet.getByRole('region', { name: 'Urgent guidance' });
        const alert = guidance.getByRole('alert');
        await alert.waitFor();
        assert.ok(await guidance.evaluate((el) => el === document.activeElement));
        const rect = await alert.boundingBox();
        assert.ok(
          rect && rect.y >= 0 && rect.y + rect.height <= height,
          'Urgent guidance is in view',
        );
        assert.match(await guidance.ariaSnapshot(), /alert[\s\S]*emergency/iu);
        await check('urgent');
        await click('Save check-in');
        await sheet.getByText(/Check-in unsaved/).waitFor();
        assert.ok(await alert.isVisible());
        assert.equal(logs(), 1);
        await check('offline');
        await context.setOffline(false);
        await click('Retry save');
        await click('Done');
        await page.locator('.priority-care .urgent[role=alert]').waitFor();
        assert.equal(logs(), 2);
        assert.equal(await page.locator('[role=alert].urgent').count(), 1);
        await click('I’ve read this alert');
        await page.locator('.priority-care .urgent').waitFor({ state: 'hidden' });
        await trigger.waitFor();
        await check('reconnected');
        await close();
      },
    );
  }
}
