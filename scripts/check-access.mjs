import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { createLocalAccess } from '../dist/development/service/access/service.js';
import { auditScreen, installAccessibilityChecks } from './check-accessibility.mjs';

export async function withAccountService(directory, label, run, options = {}) {
  const app = createLocalAccess({ directory: join(directory, label), ...options });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + app.server.address().port;
  try {
    await run(base);
  } finally {
    app.server.closeAllConnections();
    await app.close();
  }
}
export async function accountPage(browser, base, theme = 'light', width = 375, timezoneId) {
  const page = await browser.newPage({
    viewport: { width, height: width >= 1024 ? 900 : 812 },
    hasTouch: width < 640,
    isMobile: width < 640,
    reducedMotion: 'reduce',
    colorScheme: theme,
    timezoneId,
  });
  const errors = [];
  const paths = [];
  page.setDefaultTimeout(6500);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/api/')) paths.push(path.slice(5));
    if (
      !req.url().startsWith(base) &&
      !req.url().startsWith('blob:') &&
      !req.url().startsWith('data:')
    )
      errors.push('Unexpected external request');
  });
  await page.addInitScript((theme) => {
    localStorage.setItem('herspace-theme', theme);
    window.permissionRequests = 0;
    if ('Notification' in window)
      Notification.requestPermission = async () => {
        window.permissionRequests++;
        return 'denied';
      };
    if (navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async () => {
        window.permissionRequests++;
        throw new DOMException('Fictional denial', 'NotAllowedError');
      };
  }, theme);
  await installAccessibilityChecks(page);
  await page.goto(base + '/app');
  const button = (name) => page.getByRole('button', { name, exact: true }).first();
  const click = (name) => button(name).click();
  const visible = (name) => page.getByText(name, { exact: true }).first().waitFor();
  const verify = async (name, id = 'iris') => {
    await page.getByLabel('Fictional identity').selectOption(id);
    await page.getByLabel('Device name').fill(name);
    await click('Verify and continue');
  };
  const pair = async (name = 'My browser', id = 'iris') => {
    await click('Start privately');
    await verify(name, id);
    await click('Skip for now');
    await button('Quick check-in').waitFor();
  };
  const account = async () => {
    await click('Account & privacy');
    await page.getByText(/This device · Last used/).waitFor();
  };
  const signOut = async () => {
    await click('Sign out');
    await click('Confirm sign out');
    await visible('Signed out on this device.');
  };
  const close = async () => {
    await page.context().close();
    assert.deepEqual(errors, []);
  };
  const capture = async (directory, name) => {
    await auditScreen(page, theme, name);
    await page.screenshot({
      path: join(directory, name + '.png'),
      animations: 'disabled',
      fullPage: true,
    });
  };
  return { page, button, click, visible, verify, pair, account, signOut, close, paths, capture };
}

async function guided(client) {
  const { page, button, click, visible, paths } = client;
  await click('Explore a sample');
  await click('Start sample');
  await click('Log back pain');
  await visible('Back pain logged · Pain 3/10');
  await click('Ask what helped');
  await page.locator('.guided-response strong').waitFor();
  await click('Try a voice example');
  await page.getByText('What helped my back last time?').waitFor();
  await click('Review a sample report');
  await page.getByText('What can I ask about the report in my vault?').waitFor();
  assert.equal(await page.locator('input,textarea,select').count(), 0);
  await page.reload();
  await visible('Guided sample · Fictional details');
  await click('Pregnancy example');
  await click('Log a movement');
  await click('See a safety alert');
  await page.locator('.urgent').waitFor();
  await click('Reset sample');
  await page.locator('.urgent').waitFor({ state: 'detached' });
  await click('Exit sample');
  await button('Explore a sample').waitFor();
  assert.ok(paths.every((path) => path === 'session' || path.startsWith('sample/')));
  assert.equal(await page.evaluate(() => window.permissionRequests), 0);
}

export async function checkAccess(browser, directory) {
  for (const theme of ['light', 'dark']) {
    const label = 'entry-' + theme;
    await withAccountService(directory, label, async (base) => {
      const primary = await accountPage(browser, base, theme);
      const second = await accountPage(browser, base, theme, 1440);
      try {
        const { page, button, click, visible, paths, capture } = primary;
        await button('Start privately').waitFor();
        await capture(directory, label + '-welcome');
        await guided(primary);
        await click('Start privately');
        assert.equal(await page.locator('input[type=date],textarea').count(), 0);
        await capture(directory, label + '-verify');
        let reference;
        await page.route(
          '**/api/account/start',
          async (route) => {
            const response = await route.fetch();
            assert.equal(response.status(), 200);
            reference = (await response.json()).reference;
            await route.abort('connectionfailed');
          },
          { times: 1 },
        );
        await primary.verify('Daily phone');
        await button('Retry setup').waitFor();
        assert.equal(await page.locator('.cycle-ring,.guided-actions').count(), 0);
        const retry = page.waitForResponse((r) => r.url().endsWith('/api/account/start'));
        await click('Retry setup');
        assert.match(reference, /^[a-f0-9-]{36}$/);
        assert.equal((await (await retry).json()).reference, reference);
        await button('Skip for now').waitFor();
        await capture(directory, label + '-preferences');
        assert.deepEqual(
          paths.filter((p) => p.startsWith('devices/pair')),
          ['devices/pair'],
        );
        await click('Skip for now');
        await button('Quick check-in').waitFor();
        assert.equal(await page.locator('.ring-number,.rail .persona').count(), 0);
        assert.equal(await button('Inspect Sprite').count(), 0);
        assert.equal(await page.locator('.guided,.sample-control').count(), 0);
        assert.equal(await page.evaluate(() => window.permissionRequests), 0);
        assert.equal(
          paths.some((p) => /^(consents|companion|vault|demo|sprite)/.test(p)),
          false,
        );
        await capture(directory, label + '-today');
        await click('Quick check-in');
        await visible('How are you feeling?');
        await page.getByText('Calm', { exact: true }).click();
        await page.getByLabel('Notes', { exact: true }).fill('Fictional lilac journal');
        await click('Save check-in');
        await click('Done');
        await visible('Check-in saved · calm');
        assert.equal(await page.evaluate(() => window.permissionRequests), 0);
        assert.equal(paths.filter((path) => path === 'logs').length, 1);
        const state = page.waitForResponse((r) => r.url().endsWith('/api/state'));
        await page.reload();
        await visible('Check-in saved · calm');
        const saved = await (await state).json();
        assert.equal(saved.todayLog.free_text, 'Fictional lilac journal');
        assert.equal(
          saved.consents.some((c) => c.enabled),
          false,
        );
        assert.equal(saved.conversations.length, 0);
        assert.equal(saved.records.length, 0);
        assert.equal(saved.pregnancy, null);
        assert.equal(saved.cycle, null);
        await click('Friend');
        assert.equal(await page.getByText('Hold to talk or tap to record').count(), 0);
        await click('Vault');
        assert.equal(await page.locator('[aria-label="Preview profile"]').count(), 0);
        await click('Today');
        await second.click('Reconnect my account');
        await second.verify('Second phone');
        await second.button('Remove Daily phone').waitFor();
        await second.visible('Second phone');
        await second.capture(directory, label + '-devices');
        await second.click('Close');
        await second.visible('Check-in saved · calm');
        await second.account();
        await second.click('Remove Daily phone');
        await second.page.getByLabel('Fictional identity').selectOption('iris');
        await second.click('Verify and remove');
        await second.visible('Daily phone was disconnected.');
        await page.getByText(/no longer connected/).waitFor();
        await button('Reconnect my account').waitFor();
        assert.equal(await page.locator('.handset,.thread,dialog,.cycle-ring').count(), 0);
        assert.doesNotMatch(await page.locator('body').innerText(), /lilac|calm|Daily phone/);
        assert.ok(paths.filter((path) => path === 'events').length >= 2);
        await second.signOut();
        await second.click('Start privately');
        await second.verify('Shared tablet', 'june');
        await second.page.getByLabel('Preferred name (optional)').fill('Juno');
        await second.page
          .getByRole('combobox', { name: 'Time zone', exact: true })
          .selectOption('America/New_York');
        await second.page
          .getByRole('combobox', { name: 'Tracking goal (optional)', exact: true })
          .selectOption('pregnancy');
        await second.click('Continue to Today');
        await second.page
          .getByText(/Juno\./)
          .first()
          .waitFor();
        assert.equal(await second.page.locator('.ring-number').count(), 0);
        assert.doesNotMatch(
          await second.page.locator('body').innerText(),
          /lilac|calm|Daily phone/,
        );
        assert.equal(await second.page.evaluate(() => window.permissionRequests), 0);
        console.log(
          'Passed interrupted setup, two-device recovery, removal, private check-in and sample isolation',
          theme,
        );
      } finally {
        await primary.close();
        await second.close();
      }
    });
  }
  await withAccountService(
    directory,
    'unavailable',
    async (base) => {
      const client = await accountPage(browser, base);
      try {
        const { page, paths, click } = client;
        await click('Start privately');
        await client.verify('My phone');
        await page.getByText(/no space available/).waitFor();
        await page.getByText(/Support reference/).waitFor();
        await click('Retry setup');
        await page.getByText(/no space available/).waitFor();
        assert.equal(
          paths.some((p) => ['devices/pair', 'state', 'logs', 'sample/start'].includes(p)),
          false,
        );
        await page.route('**/api/session', (r) => r.abort('internetdisconnected'), { times: 1 });
        await page.reload();
        await page.getByText('Can’t reach HerSpace').waitFor();
        await click('Get urgent help');
        await page.getByText('Please get urgent help now').waitFor();
        await click('Close');
        await click('Try again');
        await client.button('Start privately').waitFor();
        assert.equal(await page.locator('.cycle-ring,.guided').count(), 0);
        console.log('Passed capacity, connection failure and access to urgent help');
      } finally {
        await client.close();
      }
    },
    { capacity: 0 },
  );
}
