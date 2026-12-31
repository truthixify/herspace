import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditScreen, checkLoadingDots } from '../scripts/check-accessibility.mjs';
import { isolatedInstall } from './installed-harness.mjs';
import { daily } from './daily-harness.mjs';

test('a missing entry script offers bundled safety guidance and retry without an extra Help button or account request', async (t) => {
  const { page, close } = await daily(t);
  const entry = '**/assets/index-*.js';
  let calls = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) calls++;
  });
  await page.route(entry, (route) => route.abort('internetdisconnected'));
  await page.reload();
  await assertNoHelpOutsideTabs(page);
  const open = page.locator('.launch .form-stack');
  await open.getByRole('link', { name: 'Try again' }).waitFor();
  await open.getByRole('link', { name: 'Try again' }).focus();
  assert.match(await open.innerText(), /Call local emergency services now/);
  assert.match(await open.innerText(), /maternity team/);
  await auditScreen(page, 'light', 'Help without the entry script', { beforeStartup: true });
  const canvas = () =>
    page
      .locator('.launch .access-frame')
      .evaluate((node) => getComputedStyle(node).backgroundColor);
  assert.equal(await canvas(), 'rgb(247, 243, 238)');
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await canvas(), 'rgb(22, 19, 17)');
  assert.equal(await open.count(), 1);
  await auditScreen(page, 'dark', 'Help without the entry script', { beforeStartup: true });
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal(await canvas(), 'rgb(247, 243, 238)');
  assert.equal(await open.count(), 1);
  assert.equal(calls, 0);
  await page.unroute(entry);
  await page.getByRole('link', { name: 'Try again' }).press('Enter');
  await page.getByRole('button', { name: 'Quick check-in' }).waitFor();
  assert.equal(await page.locator('details[open]').count(), 0);
  await close();
});

async function hold(page, pattern) {
  const release = Promise.withResolvers();
  const sent = Promise.withResolvers();
  await page.route(
    pattern,
    async (route) => {
      sent.resolve();
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  return { request: sent.promise, resume: release.resolve };
}
async function assertNoHelpOutsideTabs(page) {
  assert.equal(
    await page.locator('#launch-help, .access-help, [aria-label="Get urgent help"]').count(),
    0,
  );
  assert.equal(await page.getByText(/^(Get urgent help|Get help|Help)$/i).count(), 0);
}
async function verifyHelpTab(page) {
  const help = page.getByRole('button', { name: 'Get urgent help' });
  assert.equal(await help.count(), 1);
  assert.equal(
    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('button', { name: 'Get urgent help' })
      .count(),
    1,
  );
  await help.click();
  const dialog = page.getByRole('dialog', { name: 'Get urgent help' });
  await dialog.getByRole('alert').waitFor();
  assert.match(await dialog.getByRole('alert').innerText(), /emergency services/);
  assert.equal(await dialog.getByText('App support', { exact: true }).count(), 1);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.ok(await help.evaluate((n) => n === document.activeElement));
}
test('Help appears only in the tab bar after the first script and session are ready', async (t) => {
  const { page, close } = await daily(t);
  const request = await hold(page, '**/assets/index-*.js');
  const session = await hold(page, '**/api/session');
  const label = page.locator('.opening-scene p');
  const loading = page.reload();
  try {
    await request.request;
    await page.locator('.launch [role=status]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const initial = await label.boundingBox();
    assert.ok(initial && initial.width > 0 && initial.height > 0);
    assert.equal(await page.locator('.launch .access-sprig svg').count(), 2);
    await verifyOpening(page);
    await assertNoHelpOutsideTabs(page);
    assert.equal(await page.locator('.handset').count(), 0);
    request.resume();
    await session.request;
    await page.locator('.launch').waitFor({ state: 'detached' });
    assert.deepEqual(await label.boundingBox(), initial);
    await verifyOpening(page);
    await assertNoHelpOutsideTabs(page);
  } finally {
    request.resume();
    session.resume();
  }
  await loading;
  await page.getByRole('button', { name: 'Quick check-in' }).waitFor();
  await verifyHelpTab(page);
  await close();
});
for (const engine of ['webkit', 'chrome', 'firefox']) {
  test(engine + ' paints one, two and three dots without moving the opening label', async (t) => {
    const { page, close } = await daily(t, undefined, undefined, undefined, {
      engine,
      touch: true,
    });
    const session = await hold(page, '**/api/session');
    try {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await session.request;
      const label = page.getByRole('status').filter({ hasText: 'Opening HerSpace' });
      await checkLoadingDots(page, label, 'Opening HerSpace…');
    } finally {
      session.resume();
    }
    await page.getByRole('button', { name: 'Quick check-in' }).waitFor();
    await close();
  });
}

async function verifyOpening(page) {
  const status = page.getByRole('status').filter({ hasText: 'Opening HerSpace' });
  await status.waitFor();
  assert.equal(await status.innerText(), 'Opening HerSpace…');
  assert.equal(await page.locator('.loading-dots:visible').count(), 1);
  assert.doesNotMatch(
    await page.locator('body').innerText(),
    /Connecting…|Taking a little longer|Loading your entries|Checking this (phone|device)/,
  );
  const dots = status.locator('.loading-dots');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const frames = await dots.evaluate((el) => {
    const animation = el.getAnimations().find((a) => a.animationName === 'loading-dots');
    if (!animation || animation.playState !== 'running') return [];
    const duration = animation.effect.getTiming().duration;
    animation.pause();
    const frames = [0.1, 0.5, 0.9].map((phase) => {
      animation.currentTime = duration * phase;
      return { clip: getComputedStyle(el).backgroundSize, width: el.getBoundingClientRect().width };
    });
    animation.play();
    return frames;
  });
  assert.equal(new Set(frames.map((frame) => frame.clip)).size, 3);
  assert.equal(new Set(frames.map((frame) => frame.width)).size, 1);
  assert.ok(frames[0].width > 0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(
    await dots.evaluate((el) => [
      el.getAnimations().length,
      getComputedStyle(el).backgroundImage,
      getComputedStyle(el).maskImage,
    ]),
    [0, 'none', 'none'],
  );
  assert.equal(await status.innerText(), 'Opening HerSpace…');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
}
async function helpThroughTransition(page, request) {
  const previous = await page.evaluate(() => performance.timeOrigin);
  await page.clock.install({ time: new Date() });
  await page.evaluate(() => {
    document.documentElement.dataset.previousLaunch = 'yes';
  });
  const release = page.locator('.handset');
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await request.request;
    assert.ok(
      await page.evaluate(
        (start) =>
          performance.timeOrigin !== start && !document.documentElement.dataset.previousLaunch,
        previous,
      ),
    );
    const status = page.getByRole('status').filter({ hasText: /Opening HerSpace/ });
    await status.waitFor();
    assert.equal(await status.locator('.access-sprig').count(), 1);
    assert.doesNotMatch(await page.locator('body').innerText(), /Checking this (phone|device)/);
    await page.clock.fastForward(3000);
    await verifyOpening(page);
    await assertNoHelpOutsideTabs(page);
    assert.equal(await release.count(), 0);
  } finally {
    request.resume();
  }
  await release.waitFor();
  await page.getByRole('button', { name: 'Quick check-in' }).waitFor();
  await verifyHelpTab(page);
}
test('web waits for the tab bar while a slow service resumes an existing session', async (t) => {
  const { page, close } = await daily(t);
  await helpThroughTransition(page, await hold(page, '**/api/session'));
  await close();
});
test('resuming during an authorized phone launch does not start a second journal read', async (t) => {
  const { page, app, button } = await isolatedInstall(t, 'ios');
  const journal = await hold(page, '**/api/state');
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.journalReads = 0;
    window.fetch = function (input, init) {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url, location.href).pathname === '/api/state') window.journalReads++;
      return fetch.call(this, input, init);
    };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  try {
    await journal.request;
    await verifyOpening(page);
    await assertNoHelpOutsideTabs(page);
    await page.evaluate(async () => {
      window.dispatchEvent(new Event('herspace-resume'));
      window.dispatchEvent(new Event('herspace-resume'));
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await page.evaluate(() => window.journalReads), 1);
    assert.equal(await button('Quick check-in').count(), 0);
  } finally {
    journal.resume();
  }
  await button('Quick check-in').waitFor();
  assert.equal(await button('Sign in').count(), 0);
  assert.deepEqual(app.errors, []);
});
for (const platform of ['ios', 'android']) {
  test(platform + ' waits for the tab bar while the device module loads', async (t) => {
    const { page, app } = await isolatedInstall(t, platform);
    await helpThroughTransition(page, await hold(page, '**/assets/PhoneScreen-*.js'));
    assert.deepEqual(app.errors, []);
  });
  test(platform + ' waits for the tab bar through a pending device check', async (t) => {
    const { page, app } = await isolatedInstall(t, platform);
    await helpThroughTransition(page, await hold(page, '**/api/session'));
    assert.deepEqual(app.errors, []);
  });
}
test('a failed app download leaves plain emergency guidance and retry without an extra Help entry or account request', async (t) => {
  const { page, close } = await daily(t);
  let calls = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) calls++;
  });
  const chunk = '**/assets/Companion-*.js';
  await page.route(chunk, (route) => route.abort('internetdisconnected'));
  await page.reload();
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  assert.equal(calls, 0);
  assert.equal(await page.locator('.handset').count(), 0);
  await assertNoHelpOutsideTabs(page);
  await page.getByText(/Call local emergency services now/).waitFor();
  await page.getByText(/maternity team/).waitFor();
  await auditScreen(page, 'light', 'Help with missing application chunk');
  await page.keyboard.press('Escape');
  await page.unroute(chunk);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('button', { name: 'Quick check-in' }).waitFor();
  assert.ok(calls > 0);
  await close();
});
