import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditScreen, installAccessibilityChecks } from '../scripts/check-accessibility.mjs';
import { browserService } from './browser-harness.mjs';
import { daily } from './daily-harness.mjs';
import { privateServices } from './route-harness.mjs';

const action = (page, name) => page.getByRole('button', { name, exact: true });
async function signOut(page) {
  await action(page, 'Account & privacy').click();
  await action(page, 'Sign out').click();
  await action(page, 'Confirm sign out').click();
  await action(page, 'Sign in').waitFor();
}
for (const fallback of [false, true]) {
  test(
    'another window covers an open form and checks the session before revealing it after sign-out via ' +
      (fallback ? 'storage' : 'broadcast'),
    async (t) => {
      const { context, page, close } = await daily(t);
      if (fallback) {
        await context.addInitScript(() => {
          delete window.BroadcastChannel;
        });
        await page.reload();
        await action(page, 'Quick check-in').waitFor();
      }
      const peer = await context.newPage();
      peer.setDefaultTimeout(6500);
      await peer.goto(page.url() + '#vault');
      await action(peer, 'Add a private report').click();
      await peer.getByLabel('Choose a report').waitFor({ state: 'attached' });
      assert.equal(new URL(peer.url()).hash, '#vault');
      await peer.route('**/api/session', (route) => route.abort('internetdisconnected'));
      await signOut(page);
      await peer.getByText(/history stays covered/).waitFor();
      assert.equal(await peer.locator('#root').isVisible(), false);
      assert.equal(await peer.getByLabel('Choose a report').isVisible(), false);
      assert.equal(await action(peer, 'Get urgent help').count(), 0);
      await peer.keyboard.press('Escape');
      await peer.getByText(/history stays covered/).waitFor();
      await peer.unroute('**/api/session');
      await action(peer, 'Try again').click();
      await action(peer, 'Sign in').waitFor();
      assert.equal(await peer.locator('.handset').count(), 0);
      assert.equal(await peer.getByLabel('Choose a report').count(), 0);
      assert.equal(new URL(peer.url()).hash, '');
      await peer.reload();
      await action(peer, 'Sign in').waitFor();
      assert.equal(
        await peer.evaluate(() => localStorage.getItem('herspace-session-change')),
        null,
      );
      await close();
    },
  );
}

for (const engine of ['chrome', 'webkit', 'firefox']) {
  test(
    engine +
      ' blank browser opens a Vault link through hosted authorization, imports a report, navigates with keyboard and signs out',
    async (t) => {
      const s = await browserService(t, await privateServices(t), false, false, undefined, engine);
      const context = await s.browser.newContext({
        viewport: engine === 'webkit' ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        ignoreHTTPSErrors: true,
        reducedMotion: 'reduce',
        colorScheme: 'light',
        timezoneId: 'UTC',
        ...(engine === 'webkit' ? { isMobile: true, hasTouch: true } : {}),
      });
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.name));
      await installAccessibilityChecks(page);
      const button = (name) => action(page, name);
      const click = (name) => button(name).click();
      const origin = s.config.HERSPACE_ACCESS_ORIGIN;
      await page.goto(origin + '/app#vault');
      await button('Sign in').waitFor();
      await auditScreen(page, 'light', engine + ' sign-in');
      await click('Sign in');
      await page.getByRole('link', { name: 'Approve' }).click();
      await button('Create my private space').waitFor();
      assert.equal(page.url(), origin + '/app#vault');
      await click('Create my private space');
      await page.getByText(/Preparing your private space/).waitFor();
      await s.attach(s.attempts.subject(s.fields.user));
      await click('Connect this device');
      await click('Skip for now');
      await button('Add a private report').waitFor();
      await auditScreen(page, 'light', engine + ' Vault');
      await click('Use evening dark theme');
      await click('Add a private report');
      await page.getByLabel('Choose a report', { exact: true }).setInputFiles({
        name: 'source.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Report date: 2026-01-12\nExact source notes'),
      });
      await click('Keep in my private space');
      await page.locator('.record-text').filter({ hasText: 'Exact source notes' }).waitFor();
      await auditScreen(page, 'dark', engine + ' record');
      await page.keyboard.press('Escape');
      await page.getByRole('dialog', { name: 'Medical record' }).waitFor({ state: 'detached' });
      await page.reload();
      await page.getByRole('button', { name: /^source.txt/ }).waitFor();
      assert.equal(await button('Vault').getAttribute('aria-current'), 'page');
      await button('Homegirl').focus();
      await page.keyboard.press('Enter');
      await page.waitForURL(origin + '/app#friend');
      await button('Care').focus();
      await page.keyboard.press('Enter');
      await page.waitForURL(origin + '/app#care');
      await page.goBack();
      await page.locator('.dock button[aria-current]').filter({ hasText: 'Homegirl' }).waitFor();
      await page.goForward();
      await page.locator('.dock button[aria-current]').filter({ hasText: 'Care' }).waitFor();
      await click('Today');
      await button('Quick check-in').waitFor();
      await signOut(page);
      await page.goBack();
      await button('Sign in').waitFor();
      assert.equal(await page.locator('.handset').count(), 0);
      assert.deepEqual(errors, []);
      t.diagnostic('Isolated ' + engine + ' ' + s.browser.version());
      await context.close();
    },
  );
}

test('simultaneous renewal in two visible windows rotates the browser cookie once and keeps both on the same owner', async (t) => {
  const { s, context, page, close } = await daily(t);
  const origin = s.config.HERSPACE_ACCESS_ORIGIN;
  const control = await context.newPage();
  control.setDefaultTimeout(6500);
  await control.goto(origin + '/app');
  await action(control, 'Quick check-in').waitFor();
  await control.evaluate(
    () =>
      new Promise((started) => {
        void navigator.locks.request(
          'herspace-session-refresh',
          () =>
            new Promise((release) => {
              window.releaseRefresh = release;
              started();
            }),
        );
      }),
  );
  const initial = s.db
    .prepare("UPDATE managed_devices SET expires=? WHERE client='web' RETURNING id")
    .get(Date.now() + 190000);
  const peer = await context.newPage();
  peer.setDefaultTimeout(6500);
  await Promise.all([page.reload(), peer.goto(origin + '/app#vault')]);
  await action(page, 'Quick check-in').waitFor();
  await action(peer, 'Add a private report').waitFor();
  await control.waitForFunction(
    async () =>
      (await navigator.locks.query()).pending.filter(
        (lock) => lock.name === 'herspace-session-refresh',
      ).length === 2,
  );
  const renewed = page.waitForResponse(
    (response) => response.url().endsWith('/api/session/refresh') && response.status() === 200,
  );
  const other = peer.waitForResponse(
    (response) => response.url().endsWith('/api/session/refresh') && response.status() === 200,
  );
  await control.evaluate(() => window.releaseRefresh());
  await Promise.race([renewed, other]);
  await control.waitForFunction(async () => {
    const locks = await navigator.locks.query();
    return ![...locks.pending, ...locks.held].some(
      (lock) => lock.name === 'herspace-session-refresh',
    );
  });
  assert.equal(s.calls.filter((path) => path === '/api/session/refresh').length, 1);
  assert.equal(
    s.db.prepare('SELECT COUNT(*) n FROM retired_credentials WHERE device=?').get(initial.id).n,
    1,
  );
  await Promise.all([page.reload(), peer.reload()]);
  await action(page, 'Quick check-in').waitFor();
  await action(peer, 'Add a private report').waitFor();
  await close();
});

test('a lost logout acknowledgement rechecks both visible windows and clears the old account', async (t) => {
  const { s, page, context, close } = await daily(t);
  const peer = await context.newPage();
  peer.setDefaultTimeout(6500);
  await peer.goto(page.url() + '#friend');
  await action(peer, 'Account & privacy').waitFor();
  s.loseResponse.add('/api/session/logout');
  await signOut(page);
  assert.equal(s.loseResponse.size, 0);
  await action(peer, 'Sign in').waitFor();
  for (const target of [page, peer]) {
    assert.equal(await target.locator('.handset').count(), 0);
    assert.equal(new URL(target.url()).hash, '');
  }
  await close();
});

test('a stalled renewal cannot keep a private sheet visible past expiry', async (t) => {
  const { s, page, close } = await daily(t);
  await page.clock.install({ time: new Date() });
  s.db.prepare("UPDATE managed_devices SET expires=? WHERE client='web'").run(Date.now() + 120000);
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/api/session/refresh', async (route) => {
    waiting.resolve();
    await release.promise;
    await route.abort();
  });
  try {
    await page.reload();
    await action(page, 'Account & privacy').click();
    await waiting.promise;
    await page.clock.fastForward(121000);
    await page.locator('.handset').waitFor({ state: 'detached' });
    assert.equal(await page.getByRole('dialog', { name: 'Account & privacy' }).count(), 0);
    assert.equal(await action(page, 'Get urgent help').count(), 0);
    assert.equal(await page.getByRole('navigation', { name: 'Main' }).count(), 0);
  } finally {
    release.resolve();
    await close();
  }
});
