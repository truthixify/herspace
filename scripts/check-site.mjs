import assert from 'node:assert/strict';
import { join } from 'node:path';
import { auditScreen, installAccessibilityChecks } from './check-accessibility.mjs';

const routes = [
  ['/', /Her whole rhythm/],
  ['/how-it-works', /Where a check-in goes/],
  ['/privacy', /Your history. Your choices/],
  ['/download', /HerSpace on your phone/],
];
export async function checkSite(browser, directory, base) {
  for (const width of [375, 1440])
    for (const theme of ['light', 'dark']) {
      const mobile = width === 375;
      const context = await browser.newContext({
        viewport: { width, height: mobile ? 812 : 900 },
        reducedMotion: 'reduce',
        hasTouch: mobile,
        isMobile: mobile,
        colorScheme: theme,
      });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        await installAccessibilityChecks(page);
        const errors = [];
        const personal = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('console', (m) => {
          if (m.type() === 'error') errors.push(m.text());
        });
        page.on('request', (r) => {
          if (new URL(r.url()).pathname.startsWith('/api/'))
            personal.push(new URL(r.url()).pathname);
        });
        const label = 'site-' + width + '-' + theme;
        const region = page.getByRole('main');
        const heading = (pattern) =>
          region.getByRole('heading', { level: 1, name: pattern }).waitFor();
        const capture = async (name) => {
          await auditScreen(page, theme, label + '-' + name);
          await page.screenshot({
            path: join(directory, label + '-' + name + '.png'),
            animations: 'disabled',
            fullPage: true,
          });
        };
        const tab = (name) => page.getByRole('tab', { name, exact: true });
        const role = (type, name) => page.getByRole(type, { name, exact: true }).first();
        for (const [path, title] of routes) {
          await page.goto(base + path);
          await heading(title);
          if (path === '/' && theme === 'dark')
            await role('button', 'Use evening dark theme').click();
          await page.reload();
          await heading(title);
          await role(
            'button',
            theme === 'dark' ? 'Use light theme' : 'Use evening dark theme',
          ).waitFor();
          assert.equal(await page.locator('.dock,.handset,.priority-care').count(), 0);
          if (path === '/download') {
            await page.getByText(/No verified Android download/).waitFor();
            assert.equal(await page.locator('a[download],a[href*="testflight.apple"]').count(), 0);
            assert.equal(await role('link', 'Open web app').getAttribute('href'), '/app');
          }
          if (path === '/how-it-works')
            assert.ok(
              await page
                .locator('.journey img')
                .evaluate((img) => img.complete && img.naturalWidth > 0),
            );
          await capture(path.slice(1) || 'home');
          if (path === '/') {
            assert.equal(await role('link', 'Get mobile app').getAttribute('href'), '/download');
            await tab('Cycle').focus();
            for (const [name, copy] of [
              ['Homegirl', /cramps/],
              ['Care', /Breathe out/],
              ['Pregnancy', /Week 18/],
              ['Cycle', /Day 2/],
            ]) {
              if (mobile) await tab(name).tap();
              else {
                await page.keyboard.press('ArrowRight');
                assert.equal(
                  await tab(name).evaluate(
                    (el) =>
                      el.matches(':focus-visible') && getComputedStyle(el).outlineWidth === '2px',
                  ),
                  true,
                );
              }
              assert.equal(await tab(name).getAttribute('aria-selected'), 'true');
              assert.match(await page.getByRole('tabpanel').innerText(), copy);
              if (name !== 'Cycle') await capture(name.toLowerCase());
            }
            if (mobile) {
              await role('button', 'Open navigation').tap();
              await page.getByRole('navigation', { name: 'Main' }).waitFor();
              await page.keyboard.press('Escape');
              assert.ok(
                await role('button', 'Open navigation').evaluate(
                  (el) => el === document.activeElement,
                ),
              );
              await role('button', 'Open navigation').tap();
            }
            await page
              .getByRole('navigation', { name: 'Main' })
              .getByRole('link', { name: 'Privacy' })
              .click();
            await heading(/Your history/);
            await page.goBack();
            await heading(title);
            await page.goForward();
            await heading(/Your history/);
          }
        }
        assert.deepEqual(personal, []);
        const fixture = {
          android: {
            version: '1.2.3',
            build: 42,
            bytes: 14010000,
            sha256: 'a'.repeat(64),
            minSdk: 26,
          },
          testFlight: {
            version: '1.2.3',
            build: 42,
            url: 'https://testflight.apple.com/join/abc123',
          },
        };
        await page.route('**/download/manifest.json', (route) => route.fulfill({ json: fixture }));
        await page.reload();
        const link = role('link', 'Download APK');
        assert.equal(await link.getAttribute('href'), '/download/herspace.apk');
        assert.equal(
          await role('link', 'Join TestFlight').getAttribute('href'),
          fixture.testFlight.url,
        );
        assert.match(await region.innerText(), /Version 1.2.3 · Build 42/);
        assert.match(await region.innerText(), /14,010,000 bytes/);
        assert.equal(await page.locator('.checksum code').innerText(), fixture.android.sha256);
        await capture('downloads-fixture');
        assert.deepEqual(personal, []);
        await role('link', 'Open web app').click();
        await role('button', 'Explore a sample').waitFor();
        assert.ok(personal.length > 0 && personal.every((request) => request === '/api/session'));
        await capture('app');
        await role('button', 'Explore a sample').click();
        await page.locator('.cycle-ring').waitFor();
        assert.equal(new URL(page.url()).pathname, '/app');
        await page.goBack();
        await heading(/HerSpace on your phone/);
        assert.doesNotMatch(await region.innerText(), /Amara|Nadia|Quick check-in/);
        await page.goForward();
        await page.locator('.cycle-ring').waitFor();
        assert.ok(await page.locator('.cycle-ring').isVisible());
        assert.deepEqual(errors, []);
        console.log(
          'Passed public routes, keyboard and touch showcase, download availability and app boundary',
          label,
        );
      } finally {
        await context.close();
      }
    }
}
