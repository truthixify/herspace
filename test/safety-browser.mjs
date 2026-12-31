import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { privateServices } from './route-harness.mjs';
import { browserService } from './browser-harness.mjs';
import { installAccessibilityChecks, auditScreen } from '../scripts/check-accessibility.mjs';

async function launch(t, denied = false, goal = 'pregnancy') {
  const s = await browserService(t, await privateServices(t));
  const a = await s.account();
  const setup = await a.web.captured(
    'profile/setup',
    { goal, declineSharing: true },
    randomUUID(),
    'PUT',
  );
  assert.equal(setup.status, 200);
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce',
  });
  const url = s.config.HERSPACE_ACCESS_ORIGIN;
  await context.addCookies([
    {
      name: '__Host-herspace_device',
      value: a.web.token,
      httpOnly: true,
      sameSite: 'Strict',
      secure: true,
      url,
    },
  ]);
  const page = await context.newPage();
  if (denied)
    await page.addInitScript(() => {
      for (const name of ['sessionStorage', 'localStorage'])
        Object.defineProperty(window, name, {
          get() {
            throw new DOMException('Storage blocked', 'SecurityError');
          },
        });
    });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.name));
  page.setDefaultTimeout(6300);
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(url + '/app');
  await button('Quick check-in').waitFor();
  const check = page.getByRole('dialog', { name: 'Quick check-in' });
  const alert = page.locator('.priority-care .urgent[role="alert"]');
  const warning = check.getByRole('region', { name: 'Urgent guidance' });
  const select = async (label) => {
    const result = await check.getByText(label, { exact: true }).evaluate(async (node) => {
      const start = performance.now();
      node.click();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const el = document.querySelector('dialog[open] .urgent[role="alert"]');
      const box = el?.getBoundingClientRect();
      return {
        elapsed: performance.now() - start,
        visible: !!box && box.top >= 0 && box.bottom <= innerHeight && el.checkVisibility(),
        focused: el?.parentElement === document.activeElement,
        count: document.querySelectorAll('[role="alert"].urgent').length,
      };
    });
    assert.ok(result.visible, 'Show the alert in the first frame');
    assert.equal(result.focused, true, 'Guidance should take focus on selection');
    assert.equal(result.count, 1);
    return result.elapsed;
  };
  return {
    s,
    a,
    context,
    page,
    button,
    check,
    alert,
    warning,
    select,
    errors,
    episodeId: setup.body.episodeId,
  };
}
test('loaded release gives urgent help before a failed save even with no network and blocked storage', async (t) => {
  const { a, context, page, button, check, alert, warning, select, errors } = await launch(t, true);
  const elapsed = [];
  await context.setOffline(true);
  for (let i = 0; i < 20; i++) {
    if (i === 10) await button('Use evening dark theme').click();
    await button(i ? 'Resume check-in' : 'Quick check-in').click();
    const label = 'Reduced fetal movement';
    if (i) await check.getByText(label, { exact: true }).click();
    elapsed.push(await select(label));
    assert.match(await warning.innerText(), /maternity unit immediately/);
    await warning.getByText(/couldn’t store the alert/).waitFor();
    if (i === 0 || i === 10) await auditScreen(page, i === 0 ? 'light' : 'dark', 'urgent check-in');
    if (i < 19) {
      await button('Close').click();
      await button('I’ve read this alert').click();
      await alert.waitFor({ state: 'hidden' });
    }
  }
  const sorted = elapsed.sort((a, b) => a - b);
  t.diagnostic(
    'Loaded 375x812 Chromium, first-frame alert, 20 trials. p95 ' +
      sorted[18].toFixed(1) +
      ' ms, max ' +
      sorted[19].toFixed(1) +
      ' ms.',
  );
  assert.ok(sorted[18] < 250);
  const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/api/logs'));
  await button('Save check-in').click();
  const original = (await failed).postDataJSON();
  assert.equal(original.minimumLevel, 'urgent');
  await check.getByText(/Check-in unsaved/).waitFor();
  assert.equal(await warning.isVisible(), true);
  assert.deepEqual((await a.web.send('history?kind=log')).body.items, []);
  await button('Close').click();
  for (const name of ['Care', 'Homegirl', 'Vault', 'Today']) {
    await button(name).click();
    await alert.waitFor();
    assert.equal(
      await page
        .locator('.care-feature,.nudge,.rail-nudge,.activities,.launch-care,.replay,[role=timer]')
        .count(),
      0,
    );
  }
  await button('Resume check-in').click();
  assert.equal(await check.getByLabel('Reduced fetal movement').isChecked(), true);
  await context.setOffline(false);
  const retry = page.waitForResponse((r) => r.url().endsWith('/api/logs'));
  await button('Retry save').click();
  assert.deepEqual((await retry).request().postDataJSON(), original);
  const response = await (await retry).json();
  assert.equal(response.receipt.clientEventId, original.clientEventId);
  assert.equal(response.safety.level, 'urgent');
  await button('Done').click();
  await alert.waitFor();
  await page.reload();
  await alert.waitFor();
  await page.route('**/api/safety/read', (route) => route.abort('internetdisconnected'), {
    times: 1,
  });
  await button('I’ve read this alert').click();
  await page.getByText(/Couldn’t confirm that you read/).waitFor();
  assert.equal(await alert.isVisible(), true);
  await button('I’ve read this alert').click();
  await alert.waitFor({ state: 'hidden' });
  assert.equal((await a.web.send('state')).body.safetyNotice, null);
  assert.equal((await a.web.send('history?kind=log')).body.items.length, 1);
  await page.reload();
  await button('Quick check-in').waitFor();
  assert.equal(await alert.count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});
test('a second client warning takes priority in an open sheet and a late lower assessment cannot clear a local alert', async (t) => {
  const { s, a, context, page, button, alert, select, errors, episodeId, warning } =
    await launch(t);
  await button('Account & privacy').click();
  const other = a.client('android');
  const saved = await other.captured('logs', { episodeId, symptoms: ['chest_pain'] });
  assert.equal(saved.status, 200);
  const region = page.getByRole('region', { name: 'Urgent guidance' });
  await region.waitFor();
  assert.match(await region.innerText(), /emergency services now/);
  await button('Close').click();
  await button('I’ve read this alert').click();
  await alert.waitFor({ state: 'hidden' });
  await button('Quick check-in').click();
  await select('Vision changes');
  await select('Severe headache');
  const pause = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  s.effects.intercept = async (response, url) => {
    if (url.pathname !== '/api/logs') return response;
    const body = await response.json();
    waiting.resolve();
    await pause.promise;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return Response.json(
      {
        ...body,
        safetyLevel: 'normal',
        safety: {
          ...body.safety,
          level: 'normal',
          bannerBody: undefined,
          guidance: undefined,
          actionAdvice: [],
          reasons: [],
        },
      },
      { headers, status: response.status },
    );
  };
  await button('Save check-in').click();
  await waiting.promise;
  assert.ok(await warning.isVisible());
  assert.ok(await button('Saving…').isDisabled());
  pause.resolve();
  await button('Done').waitFor();
  assert.ok(await warning.isVisible());
  await button('Done').click();
  await alert.waitFor();
  assert.match(await alert.innerText(), /maternity unit immediately/);
  assert.deepEqual(errors, []);
  await context.close();
});

test('offline pregnancy warning in a cycle check-in leaves the unsubmitted draft and timeline intact', async (t) => {
  const { a, context, button, check, warning, page, errors } = await launch(t, false, 'cycle');
  const notes = 'My pregnancy test was positive and I’m spotting.';
  await button('Quick check-in').click();
  await check.getByRole('textbox', { name: 'Notes', exact: true }).fill(notes);
  assert.equal(await check.getByText('Reduced fetal movement', { exact: true }).count(), 0);
  await context.setOffline(true);
  const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/api/logs'));
  await button('Save check-in').click();
  await warning.waitFor();
  assert.match(await warning.innerText(), /maternity unit immediately/);
  const attempted = (await failed).postDataJSON();
  assert.equal(attempted.minimumLevel, 'urgent');
  assert.equal(attempted.pregnancy_context, undefined);
  assert.equal(Object.hasOwn(attempted, 'episodeId'), false);
  assert.equal(attempted.currentOrRecentPregnancy, false);
  assert.equal(attempted.free_text, notes);
  await check.getByText(/Check-in unsaved/).waitFor();
  await button('Close').click();
  await button('Resume check-in').click();
  assert.equal(
    await check.getByRole('textbox', { name: 'Notes', exact: true }).inputValue(),
    notes,
  );
  assert.equal(await check.getByText('Reduced fetal movement', { exact: true }).count(), 0);
  const { body } = await a.web.send('state');
  assert.equal(body.trackingStatus, 'cycle');
  assert.equal(body.episodeId, null);
  assert.equal(body.todayLog, null);
  assert.deepEqual(errors, []);
});

test('a resumed cycle retains maternal text screening on a failed offline save without fetal prompts', async (t) => {
  const { a, button, page, context, check, warning, errors, episodeId } = await launch(t);
  const phone = a.client('android');
  const change = async (action) => {
    const { episode } = (await phone.send('state')).body;
    assert.equal(episode.id, episodeId);
    const r = await phone.send('pregnancies/' + episodeId, {
      method: 'PATCH',
      headers: { 'If-Match': '"' + episode.revision + '"' },
      body: { action },
    });
    assert.equal(r.status, 200);
    return r.body;
  };
  await change('end');
  const resumed = await change('cycle');
  assert.equal(
    (await phone.captured('periods', { start_date: resumed.date, flow_intensity: 'medium' }))
      .status,
    200,
  );
  await page.locator('.ring-number').filter({ hasText: '1' }).waitFor();
  await button('Quick check-in').click();
  await check.getByText('Vision changes', { exact: true }).waitFor();
  assert.equal(await check.getByLabel('Reduced fetal movement').count(), 0);
  assert.equal(await check.getByLabel('Fluid leakage').count(), 0);
  await context.setOffline(true);
  const notes = 'My vision suddenly went dark';
  await check.getByRole('textbox', { name: 'Notes', exact: true }).fill(notes);
  const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/api/logs'));
  await button('Save check-in').click();
  await warning.waitFor();
  assert.match(await warning.innerText(), /maternity unit immediately/);
  const original = (await failed).postDataJSON();
  assert.equal(original.minimumLevel, 'urgent');
  assert.equal(original.free_text, notes);
  assert.equal(original.episodeId, undefined);
  await check.getByText(/Check-in unsaved/).waitFor();
  await button('Close').click();
  await button('Resume check-in').click();
  assert.equal(
    await check.getByRole('textbox', { name: 'Notes', exact: true }).inputValue(),
    notes,
  );
  const { body } = await phone.send('state');
  assert.equal(body.trackingStatus, 'cycle');
  assert.equal(body.pregnancyContext, 'recent');
  assert.equal(body.profile.last_period_start, resumed.date);
  assert.equal(body.todayLog, null);
  assert.deepEqual(errors, []);
  await context.close();
});
