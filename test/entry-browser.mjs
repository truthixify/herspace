import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  installAccessibilityChecks,
  auditScreen,
  checkLoadingDots,
} from '../scripts/check-accessibility.mjs';
import { provisionOwner } from './provision-harness.mjs';
import { privateServices, verifiedClient, pairedClient } from './route-harness.mjs';
import { browserService } from './browser-harness.mjs';

async function launch(s, record = false) {
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
    ...(record && process.env.HERSPACE_ENTRY_RECORDING
      ? {
          recordVideo: {
            dir: process.env.HERSPACE_ENTRY_RECORDING,
            size: { width: 390, height: 844 },
          },
        }
      : {}),
  });
  const page = await context.newPage();
  const failures = [];
  page.on('pageerror', (e) => failures.push(e.name));
  page.setDefaultTimeout(6800);
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const open = () => page.goto(s.config.HERSPACE_ACCESS_ORIGIN + '/app');
  const privacy = async () => {
    const text = await page.locator('body').innerText();
    assert.doesNotMatch(text, /Fictional|preview|sample|mock|simulat|Amara|Nadia|test account/i);
    assert.equal(await page.locator('input,select,textarea').count(), 0);
    assert.deepEqual(failures, []);
  };
  const verify = async (start) => {
    await button('Sign in').click();
    await page.getByRole('link', { name: 'Approve' }).click();
    await page.getByText(/account was verified/).waitFor();
    if (start) {
      await button('Create my private space').waitFor();
      await privacy();
    } else {
      await button('Connect this device').waitFor();
      assert.equal(await button('Create my private space').count(), 0);
      assert.equal(await page.locator('input,select,textarea').count(), 1);
      assert.equal(await page.getByLabel('Device name').count(), 1);
      assert.doesNotMatch(
        await page.locator('body').innerText(),
        /Fictional|preview|sample|mock|simulat|Amara|Nadia|test account/i,
      );
      assert.deepEqual(failures, []);
    }
  };
  const noEntryHelp = async () => {
    assert.equal(await button('Get urgent help').count(), 0);
    assert.equal(await page.locator('#launch-help,.access-help').count(), 0);
  };
  return { context, page, button, open, privacy, verify, noEntryHelp, failures };
}
test('fresh web entry waits for a real empty owner process, then skips optional details and returns on two browsers', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const { page, open, context, button, privacy, verify, failures } = await launch(s, true);
  await open();
  await button('Sign in').waitFor();
  await privacy();
  await page.getByText('Cost, availability and privacy').click();
  await page.getByText(/5 places available/).waitFor();
  await verify(true);
  await auditScreen(page, 'light', 'cost and dates');
  assert.equal(s.ledger.lookup(s.attempts.subject(s.fields.user)), undefined);
  await button('Create my private space').click();
  await page.getByText(/Preparing your private space/).waitFor();
  await privacy();
  assert.equal(s.ledger.lookup(s.attempts.subject(s.fields.user)).status, 'reserved');
  assert.equal(s.calls.includes('/api/state'), false);
  const { row } = await s.attach(s.attempts.subject(s.fields.user));
  await page.getByLabel('Device name').waitFor();
  assert.equal(s.calls.includes('/api/state'), false);
  await auditScreen(page, 'light', 'ready to pair');
  let lost = false;
  await page.route('**/api/session', async (route) => {
    if (!lost) {
      lost = true;
      await route.abort('internetdisconnected');
    } else await route.continue();
  });
  await button('Connect this device').click();
  await button('Check this device').waitFor();
  await privacy();
  assert.equal(s.calls.includes('/api/state'), false);
  await button('Check this device').click();
  await button('Skip for now').waitFor();
  await auditScreen(page, 'light', 'first use');
  await button('Skip for now').click();
  await button('Account & privacy').waitFor();
  await page.reload();
  await button('Account & privacy').waitFor();
  assert.equal(s.calls.filter((x) => x === '/api/devices/pair').length, 1);
  assert.equal(s.calls.filter((x) => x === '/api/account/start').length, 1);
  assert.equal(await page.getByLabel('Preferred name (optional)').count(), 0);
  assert.doesNotMatch(
    await page.locator('body').innerText(),
    /Fictional|preview|sample|mock|simulat|Amara|Nadia|test account/i,
  );
  assert.deepEqual(failures, []);
  await context.close();
  s.trusted.set(s.fields.session, s.fields.user);
  s.fields.session = 'session_' + randomUUID().replaceAll('-', '');
  s.config.offer.HERSPACE_PILOT_CAPACITY = 1;
  const second = await launch(s);
  await second.open();
  await second.page.getByText(/All places are taken/).waitFor();
  await second.verify(false);
  assert.equal(await second.button('Find my space').count(), 0);
  await second.page.getByLabel('Device name').fill('Second browser');
  await second.button('Connect this device').click();
  await second.button('Devices').click();
  await second.button('Remove This browser').waitFor();
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM allocations').get().n, 1);
  assert.equal(
    s.db
      .prepare('SELECT count(*) AS n FROM managed_devices WHERE environment=?')
      .get(row.environment).n,
    2,
  );
  assert.deepEqual(second.failures, []);
  await second.context.close();
});
test('interrupted, invalid and closed entry keep tab actions hidden and do not read owner records', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const { context, page, open, button, noEntryHelp, privacy, verify } = await launch(s);
  await page.route('**/api/session', (route) => route.abort('internetdisconnected'), { times: 1 });
  await open();
  await button('Try again').waitFor();
  await privacy();
  await noEntryHelp();
  for (const invalid of [
    { synthetic: true },
    { capabilities: { verify: true, enroll: true } },
    { sample: true },
    { next: 'open' },
    { authenticated: true },
  ]) {
    await page.route(
      '**/api/session',
      async (route) => {
        const response = await s.perform('/api/session');
        await route.fulfill({ status: 200, json: { ...response.body, ...invalid } });
      },
      { times: 1 },
    );
    await button('Try again').click();
    await page.getByText(/could not confirm this account/).waitFor();
    await privacy();
  }
  s.config.offer.HERSPACE_PILOT_CAPACITY = 0;
  await button('Try again').click();
  await page.getByText(/All places are taken/).waitFor();
  assert.equal(await button('Create my private space').count(), 0);
  assert.equal(await button('Sign in').isEnabled(), true);
  await page.getByText(/Support reference/).waitFor();
  await privacy();
  await noEntryHelp();
  await auditScreen(page, 'light', 'capacity reached');
  await button('Check availability').click();
  await page
    .getByRole('status')
    .filter({ hasText: /Checked at .+New accounts are still unavailable/ })
    .waitFor();
  assert.equal(await button('Create my private space').count(), 0);
  assert.equal(await button('Sign in').isEnabled(), true);
  s.config.offer.HERSPACE_PILOT_CAPACITY = 1;
  await button('Check availability').click();
  await verify(true);
  s.config.offer.HERSPACE_PILOT_CAPACITY = 0;
  await button('Create my private space').click();
  await page.getByText(/All places are taken/).waitFor();
  const held = s.ledger.lookup(s.attempts.subject(s.fields.user));
  assert.equal(held.reserved, 0);
  await page.getByText(new RegExp(held.reference)).waitFor();
  s.config.offer.HERSPACE_PILOT_CAPACITY = 1;
  await page.route(
    '**/api/account/start',
    async (route) => {
      await route.abort('internetdisconnected');
    },
    { times: 1 },
  );
  await button('Try again').click();
  await page.getByRole('alert').waitFor();
  await privacy();
  await noEntryHelp();
  await button('Try again').click();
  await page.getByText(/Preparing your private space/).waitFor();
  const reserved = s.ledger.lookup(s.attempts.subject(s.fields.user));
  assert.equal(reserved.reference, held.reference);
  assert.equal(reserved.status, 'reserved');
  await button('Back to sign-in').click();
  await button('Sign in').waitFor();
  assert.equal(s.calls.includes('/api/state'), false);
  await context.close();
});

test('an interrupted setup check stops the dots and retries the same reservation once', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const { page, open, context, button, privacy, verify } = await launch(s);
  const dots = page.locator('.loading-dots:visible');
  const resume = Promise.withResolvers();
  try {
    await open();
    await verify(true);
    await page.route('**/api/account/status', (route) => route.abort('internetdisconnected'), {
      times: 1,
    });
    await button('Create my private space').click();
    await page.getByText(/Preparing your private space/).waitFor();
    assert.equal(await dots.count(), 1);
    await page.getByRole('alert').waitFor();
    assert.equal(await dots.count(), 0);
    await privacy();
    const held = s.ledger.lookup(s.attempts.subject(s.fields.user));
    assert.equal(held.status, 'reserved');
    await page.route(
      '**/api/account/status',
      async (route) => {
        await resume.promise;
        await route.continue();
      },
      { times: 1 },
    );
    await button('Try again').click();
    await page.getByText(/Preparing your private space/).waitFor();
    assert.equal(await dots.count(), 1);
    assert.equal(await page.getByRole('alert').count(), 0);
    await s.attach(s.attempts.subject(s.fields.user));
    resume.resolve();
    await button('Connect this device').waitFor();
    assert.equal(await dots.count(), 0);
    assert.equal(s.ledger.lookup(s.attempts.subject(s.fields.user)).reference, held.reference);
    assert.equal(s.calls.filter((path) => path === '/api/account/start').length, 1);
    assert.equal(s.calls.includes('/api/devices/pair'), false);
  } finally {
    resume.resolve();
    await context.close();
  }
});

test('an interrupted owner read or an invalid state never reveals setup or previous history', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const { page, open, context, button, privacy, verify, noEntryHelp } = await launch(s);
  await open();
  await verify(true);
  await button('Create my private space').click();
  await page.getByText(/Preparing your private space/).waitFor();
  await s.attach(s.attempts.subject(s.fields.user));
  await page.getByLabel('Device name').waitFor();
  s.effects.blocked = true;
  await button('Connect this device').click();
  await page.getByRole('alert').waitFor();
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM managed_devices').get().n, 0);
  assert.equal(s.calls.includes('/api/state'), false);
  await noEntryHelp();
  s.effects.blocked = false;
  await page.route('**/api/state', (route) => route.abort('internetdisconnected'), { times: 1 });
  await button('Connect this device').click();
  await button('Try again').waitFor();
  await privacy();
  await noEntryHelp();
  for (const alter of [
    (data) => {
      data.demo = true;
    },
    (data) => {
      data.setup = {};
    },
    (data) => {
      data.consents[0].fixture = true;
    },
    (data) => {
      data.profile.id = 'other';
    },
  ]) {
    s.effects.intercept = async (response, url) => {
      if (url.pathname !== '/api/state') return response;
      s.effects.intercept = undefined;
      const data = await response.json();
      alter(data);
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      return Response.json(data, { headers });
    };
    await button('Try again').click();
    await page.getByText(/private space could not be confirmed/).waitFor();
    assert.equal(s.effects.intercept, undefined);
    await privacy();
  }
  await button('Try again').click();
  await button('Skip for now').waitFor();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await button('Sign in').waitFor();
  await page.getByText(/Signed out on this device/).waitFor();
  await privacy();
  assert.equal(s.calls.includes('/api/profile/setup'), false);
  await context.close();
});

test('decline every optional use, save a new observation, quit and recover after a cold start', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const first = await launch(s);
  const { page, button } = first;
  await first.open();
  await first.verify(true);
  const user = s.fields.user;
  s.trusted.set(s.fields.session, user);
  await button('Create my private space').click();
  await page.getByText(/Preparing your private space/).waitFor();
  const { row, coldWake } = await provisionOwner(t, s, s.attempts.subject(user));
  await button('Connect this device').click();
  const decline = page.getByRole('checkbox', { name: /Skip sharing requests/ });
  assert.equal(await decline.isChecked(), false);
  await decline.check();
  const setup = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/profile/setup');
  await button('Skip for now').click();
  const state = await (await setup).json();
  assert.equal(state.setup.goal, null);
  assert.equal(state.consents.filter((c) => c.permission === 'declined' && !c.enabled).length, 7);
  await button('Quick check-in').click();
  const note = randomUUID();
  const date = await page.getByLabel(/Check-in date/).inputValue();
  await page.getByLabel('Pain right now', { exact: true }).press('ArrowRight');
  await page.getByLabel('Notes', { exact: true }).pressSequentially(note);
  const write = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/logs');
  await button('Save check-in').click();
  const { receipt, log } = await (await write).json();
  assert.equal(receipt.entryId, log.id);
  assert.equal(log.log_date, date);
  assert.equal(receipt.replayed, false);
  await button('Done').click();
  assert.deepEqual(first.failures, []);
  await first.context.close();
  await coldWake();
  const android = await verifiedClient(s, 'android', 'reconnect', user);
  const found = await android.start();
  const connected = pairedClient(s, android, await android.pair(found.body.pairingToken));
  assert.equal(connected.headers['x-herspace-scope'], row.environment);
  const original = (await connected.send('history/log/' + log.id)).body;
  assert.deepEqual(
    [
      original.id,
      original.origin,
      original.localDate,
      original.value.free_text,
      original.receivedAt,
    ],
    [log.id, 'web', date, note, receipt.receivedAt],
  );
  s.fields.session = 'session_' + randomUUID().replaceAll('-', '');
  const second = await launch(s);
  await second.open();
  await second.verify(false);
  assert.equal(await second.button('Find my space').count(), 0);
  await second.page.getByLabel('Device name').fill('Second browser');
  await second.button('Connect this device').click();
  await second.button('Devices').click();
  await second.button('Remove This browser').waitFor();
  await second.button('Close').click();
  await second.button('History').click();
  await second.page.getByText(note, { exact: false }).first().waitFor();
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM allocations').get().n, 1);
  assert.deepEqual(second.failures, []);
  await second.context.close();
});

test('conflicting setup from a second device never confirms declines that were not recorded', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const a = await s.account(s.fields.user);
  const { open, verify, page, button, context, failures } = await launch(s);
  await open();
  await verify(false);
  assert.equal(s.calls.includes('/api/account/start'), false);
  await button('Connect this device').click();
  const decline = page.getByRole('checkbox', { name: /Skip sharing requests/ });
  await decline.check();
  assert.equal((await a.web.captured('profile/setup', {}, randomUUID(), 'PUT')).status, 200);
  await button('Skip for now').click();
  await page.getByText(/Sharing choices changed on another device/).waitFor();
  assert.equal(await decline.isChecked(), false);
  assert.equal(await button('Quick check-in').count(), 0);
  await button('Skip for now').click();
  await button('Quick check-in').waitFor();
  assert.equal(
    (await a.web.send('state')).body.consents.filter((c) => c.permission === 'undecided').length,
    7,
  );
  assert.deepEqual(failures, []);
  await context.close();
});

test('a stalled sign-in shows immediate progress, prevents another launch and recovers from connection loss', async (t) => {
  const s = await browserService(t, await privateServices(t));
  const { context, page, open, privacy, verify, button } = await launch(s);
  await open();
  const release = Promise.withResolvers();
  let tries = 0;
  await page.route(
    '**/api/identity/start',
    async (route) => {
      tries++;
      await release.promise;
      await route.abort('internetdisconnected');
    },
    { times: 1 },
  );
  await button('Sign in').click();
  try {
    const progress = button('Opening sign-in…');
    await progress.waitFor();
    assert.equal(await progress.getAttribute('aria-live'), 'polite');
    assert.equal(await progress.getAttribute('aria-atomic'), 'true');
    assert.equal(await progress.locator('.loading-dots').count(), 1);
    await checkLoadingDots(page, progress, 'Opening sign-in…');
    assert.equal(await page.locator('.loading-dots:visible').count(), 1);
    assert.equal(await page.getByText('Opening secure sign-in…').count(), 0);
    assert.equal(await button('Opening sign-in…').isDisabled(), true);
    assert.equal(await button('Sign in').count(), 0);
    assert.equal(await button('Check removal status').isDisabled(), true);
    assert.equal(await button('Get urgent help').count(), 0);
    await privacy();
  } finally {
    release.resolve();
  }
  await page.getByText(/Unable to reach HerSpace/).waitFor();
  assert.equal(tries, 1);
  assert.equal(await button('Sign in').isEnabled(), true);
  await verify(true);
  await context.close();
});
