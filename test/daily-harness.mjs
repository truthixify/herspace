import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateServices } from './route-harness.mjs';
import { browserService } from './browser-harness.mjs';
import { installAccessibilityChecks } from '../scripts/check-accessibility.mjs';
export async function daily(
  t,
  setup = { goal: 'cycle' },
  viewport = { width: 375, height: 812 },
  prepare,
  { isolatedAudio = false, engine = 'chrome', touch = false } = {},
) {
  const s = await browserService(
    t,
    await privateServices(t),
    false,
    isolatedAudio,
    undefined,
    engine,
  );
  const a = await s.account();
  const result = await a.web.captured(
    'profile/setup',
    { declineSharing: true, ...setup },
    randomUUID(),
    'PUT',
  );
  assert.equal(result.status, 200);
  const db = new DatabaseSync(a.service.env.HERSPACE_DB_PATH, { readOnly: true });
  t.after(() => db.close());
  const prepared = await prepare?.({ s, a });
  const url = s.config.HERSPACE_ACCESS_ORIGIN;
  const open = async (web = a.web) => {
    const context = await s.browser.newContext({
      ignoreHTTPSErrors: true,
      viewport,
      hasTouch: touch,
      isMobile: touch && engine !== 'firefox',
      reducedMotion: 'reduce',
      timezoneId: 'UTC',
      colorScheme: 'light',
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
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.name));
    const button = (name) => page.getByRole('button', { name, exact: true });
    const click = (name) => button(name).click();
    await page.goto(url + '/app');
    await button('Quick check-in').waitFor();
    return {
      context,
      page,
      errors,
      click,
      button,
      close: async () => {
        assert.deepEqual(errors, []);
        await context.close();
      },
    };
  };
  return { s, a, db, open, prepared, setup: result.body, ...(await open()) };
}
