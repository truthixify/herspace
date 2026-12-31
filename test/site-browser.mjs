import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  auditScreen,
  installAccessibilityChecks,
  checkLoadingDots,
} from '../scripts/check-accessibility.mjs';
import { browserService } from './browser-harness.mjs';
import { privateServices } from './route-harness.mjs';

const pages = [
  ['/', 'Cycle, pregnancy and everyday care'],
  ['/how-it-works', 'How it works'],
  ['/privacy', 'Privacy'],
  ['/download', 'Download'],
];
async function visit(t, width, theme) {
  const s = await browserService(t, await privateServices(t));
  const origin = s.config.HERSPACE_ACCESS_ORIGIN;
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    colorScheme: theme,
    reducedMotion: 'reduce',
    viewport: { width, height: width < 600 ? 812 : 900 },
    isMobile: width < 600,
    hasTouch: width < 600,
  });
  t.after(() => context.close());
  if (theme === 'dark')
    await context.addInitScript(() => localStorage.setItem('herspace-theme', 'dark'));
  const page = await context.newPage();
  page.setDefaultTimeout(6200);
  await installAccessibilityChecks(page);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.name));
  return { page, s, origin, errors };
}
test('a slow download check shows one set of dots and recovers without inventing an install link', async (t) => {
  const { page, origin, errors } = await visit(t, 375, 'light');
  await page.clock.install({ time: new Date() });
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  await page.route(
    '**/download/manifest.json',
    async (route) => {
      started.resolve();
      await release.promise;
      await route.abort('internetdisconnected');
    },
    { times: 1 },
  );
  try {
    await page.goto(origin + '/download', { waitUntil: 'domcontentloaded' });
    await started.promise;
    const wait = page.getByRole('status').filter({ hasText: 'Checking available builds…' });
    await wait.waitFor();
    assert.equal(await page.locator('.loading-dots:visible').count(), 1);
    assert.equal(
      await wait.locator('.loading-dots').evaluate((el) => el.getAnimations().length),
      0,
    );
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    assert.equal(
      await wait.locator('.loading-dots').evaluate((el) => getComputedStyle(el).animationName),
      'loading-dots',
    );
    await checkLoadingDots(page, wait, 'Checking available builds…');
    await page.clock.fastForward(8001);
    await page.getByText('Couldn’t check downloads.').waitFor();
    assert.equal(await page.locator('.loading-dots:visible').count(), 0);
    assert.equal(await page.locator('a[download],a[href*="testflight.apple"]').count(), 0);
    assert.equal(
      await page.getByRole('link', { name: 'Open web app' }).getAttribute('href'),
      '/app',
    );
  } finally {
    release.resolve();
  }
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText(/No verified Android download/).waitFor();
  await page.getByText(/No verified iPhone or iPad/).waitFor();
  assert.equal(await page.getByText('Couldn’t check downloads.').count(), 0);
  assert.deepEqual(errors, []);
});
for (const width of [375, 1440])
  for (const theme of ['light', 'dark']) {
    test(
      'signed-out site at ' +
        width +
        ' in ' +
        theme +
        ' keeps the public pages independent and installation links closed',
      async (t) => {
        const { page, s, origin, errors } = await visit(t, width, theme);
        for (const [path, title] of pages) {
          const ready = page.waitForResponse(origin + '/availability.json');
          await page.goto(origin + path);
          const reply = await ready;
          assert.equal(reply.headers()['cache-control'], 'no-store');
          assert.equal(reply.status(), 200);
          assert.equal((await reply.json()).enrollment, 'open');
          await page.locator('.site-actions').getByRole('link', { name: 'Sign in' }).waitFor();
          assert.equal(await page.title(), 'HerSpace · ' + title);
          assert.ok(await page.locator('meta[name=description]').getAttribute('content'));
          await page.evaluate(() => document.fonts.ready);
          assert.ok(
            await page.evaluate(
              () => document.fonts.check('42px Newsreader') && document.fonts.check('15px Inter'),
            ),
          );
          assert.equal(await page.locator('.handset,.dock,.account-entry').count(), 0);
          assert.doesNotMatch(
            await page.locator('body').innerText(),
            /test account|development profile|fictional details|Personal enrollment is closed|web preview/i,
          );
          if (path === '/') {
            await page.getByText('New accounts available').waitFor();
            const ring = await page.locator('.scene-ring').boundingBox();
            const phone = await page.locator('.scene-screen').boundingBox();
            const tabs = await page.getByRole('tablist').boundingBox();
            assert.ok(
              ring.x >= phone.x &&
                ring.y >= phone.y &&
                ring.x + ring.width <= phone.x + phone.width,
            );
            if (width < 600) {
              assert.ok(tabs.y + tabs.height < phone.y);
              assert.ok(Math.abs(ring.x + ring.width / 2 - width / 2) < 1);
            } else assert.ok(ring.y + ring.height < tabs.y);
            assert.equal(await page.locator('.scene-footer svg').count(), 4);
            assert.equal(await page.getByRole('tab').count(), 4);
            assert.equal(
              await page.getByRole('link', { name: 'Get mobile app' }).getAttribute('href'),
              '/download',
            );
          }
          if (path === '/how-it-works')
            assert.ok(
              await page
                .locator('.journey img')
                .evaluate((img) => img.complete && img.naturalWidth > 0),
            );
          if (path === '/privacy') {
            await page.getByText(/HerSpace covers the cost/).waitFor();
            assert.ok(
              (await page.locator('a.support-address').getAttribute('href')) ===
                'mailto:' + s.config.offer.HERSPACE_PILOT_SUPPORT,
            );
          }
          if (path === '/download') {
            await page.getByText(/No verified Android download/).waitFor();
            await page.getByText(/No verified iPhone or iPad/).waitFor();
            assert.equal(await page.locator('a[download],a[href*="testflight.apple"]').count(), 0);
            assert.equal(
              await page.getByRole('link', { name: 'Open web app' }).getAttribute('href'),
              '/app',
            );
          }
          await auditScreen(page, theme, 'public ' + path + ' ' + width);
          if (process.env.HERSPACE_SITE_SCREENSHOTS)
            await page.screenshot({
              path: join(
                process.env.HERSPACE_SITE_SCREENSHOTS,
                'site-' + width + '-' + theme + '-' + (path.slice(1) || 'home') + '.png',
              ),
              animations: 'disabled',
              fullPage: true,
            });
          if (path === '/') {
            const tab = (name) => page.getByRole('tab', { name, exact: true });
            await tab('Cycle').focus();
            for (const name of ['Homegirl', 'Care', 'Pregnancy', 'Cycle']) {
              if (width < 600) await tab(name).tap();
              else await page.keyboard.press('ArrowRight');
              assert.equal(await tab(name).getAttribute('aria-selected'), 'true');
              assert.equal(
                await tab(name).evaluate((node) => node === document.activeElement),
                true,
              );
            }
          }
        }
        assert.deepEqual(s.calls, []);
        assert.deepEqual(errors, []);
        await page.getByRole('link', { name: 'Terms' }).click();
        await page.locator('#access').waitFor();
        await page.getByRole('link', { name: 'Help', exact: true }).click();
        await page.waitForURL(origin + '/privacy#help');
        assert.equal(s.calls.length, 0);
        await page.locator('.site-actions').getByRole('link', { name: 'Sign in' }).click();
        await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
        assert.deepEqual(s.calls, ['/api/session']);
      },
    );
  }
test('availability reflects invitation, capacity, dates and failures without leaking owner or operational fields', async (t) => {
  const { s, page, origin } = await visit(t, 320, 'light');
  s.config.HERSPACE_RESTRICTED_MEMBER = s.fields.user;
  await page.goto(origin + '/');
  await page.getByText('New accounts by invitation').waitFor();
  const info = await page.evaluate(async () => await (await fetch('/availability.json')).json());
  assert.deepEqual(Object.keys(info).sort(), ['enrollment', 'signIn', 'terms']);
  assert.deepEqual(Object.keys(info.terms).sort(), [
    'from',
    'revision',
    'support',
    'until',
    'userCostCents',
  ]);
  assert.equal(JSON.stringify(info).includes(s.fields.user), false);
  s.config.offer.HERSPACE_PILOT_CAPACITY = 0;
  await page.reload();
  await page.getByText('All places are taken for new accounts').waitFor();
  s.config.offer.HERSPACE_PILOT_END = new Date(Date.now() - 100).toISOString();
  await page.reload();
  await page.getByText('Existing accounts can sign in').waitFor();
  await page.route('**/availability.json', (route) => route.abort('internetdisconnected'));
  await page.reload();
  await page.getByText('Open the app to check availability').waitFor();
  assert.equal(await page.locator('a[href="/app"]').first().isVisible(), true);
  assert.deepEqual(s.calls, []);
});
