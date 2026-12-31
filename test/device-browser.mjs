import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { browserService } from './browser-harness.mjs';
import { privateServices, verifiedClient, pairedClient } from './route-harness.mjs';
import { auditScreen, installAccessibilityChecks } from '../scripts/check-accessibility.mjs';

test('scoped device sheet and fresh device removal use the compiled application and HTTPS cookies', async (t) => {
  const s = await privateServices(t);
  const { browser, config } = await browserService(t, s);
  const origin = config.HERSPACE_ACCESS_ORIGIN;
  const web = await verifiedClient(s);
  await web.start();
  const owner = await s.attach(web.subject);
  const status = await web.status();
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  await page.goto(origin + '/');
  const pair = await page.evaluate(
    async ({ headers, code }) => {
      const res = await fetch('/api/devices/pair', {
        method: 'POST',
        headers: { ...headers, 'x-herspace-request': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Browser', pairingToken: code }),
      });
      return { status: res.status, data: await res.json() };
    },
    { headers: web.headers, code: status.body.pairingToken },
  );
  assert.equal(pair.status, 200);
  const current = pair.data;
  const same = await context.cookies(origin);
  assert.ok(
    same.some(
      (c) =>
        c.httpOnly && c.secure && c.sameSite === 'Strict' && c.name === '__Host-herspace_device',
    ),
  );
  const request = await verifiedClient(s, 'ios', 'reconnect', web.user);
  const ticket = await request.start();
  const ios = pairedClient(s, request, await request.pair(ticket.body.pairingToken));
  const body = {
    clientEventId: randomUUID(),
    timeZone: 'UTC',
    occurredAt: new Date().toISOString(),
    origin: 'ios',
    goal: null,
  };
  assert.equal(
    (
      await ios.send('profile/setup', {
        method: 'PUT',
        headers: { 'idempotency-key': body.clientEventId },
        body,
      })
    ).status,
    200,
  );
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.name));
  const labels = Array.from({ length: 6 }, (_, index) => 'D'.repeat(63) + index);
  for (const name of labels) {
    const peer = await verifiedClient(s, 'android', 'reconnect', web.user);
    const { pairingToken } = (await peer.start()).body;
    const paired = await s.perform('/api/devices/pair', {
      client: peer.client,
      headers: peer.headers,
      body: { pairingToken, name, reconnect: true },
    });
    assert.equal(paired.status, 200);
  }
  page.setDefaultTimeout(7000);
  await installAccessibilityChecks(page);
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.goto(origin + '/app');
  await button('Account & privacy').click();
  await button('Devices').waitFor();
  await page.locator('#device-count').filter({ hasText: /^8$/ }).waitFor();
  assert.equal(await page.locator('.paired-row').count(), 0);
  await page.setViewportSize({ width: 320, height: 568 });
  await button('Devices').click();
  await button('Remove My ios').waitFor();
  assert.equal(await page.locator('.paired-row').count(), 8);
  const last = page.locator('.paired-row').last();
  await last.scrollIntoViewIfNeeded();
  assert.equal(await last.isVisible(), true);
  assert.equal(
    await page
      .locator('.paired-row')
      .evaluateAll((rows) =>
        rows.every(
          (row) =>
            row.scrollWidth <= row.clientWidth && row.getBoundingClientRect().right <= innerWidth,
        ),
      ),
    true,
  );
  await button('Remove ' + labels[0]).click();
  await button('Cancel').click();
  await button('Remove ' + labels[0]).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await button('Refresh devices').click();
  await page.getByText(/This browser · Last used/).waitFor();
  assert.equal(await button('Remove Browser').count(), 0);
  await button('Back to account').click();
  assert.equal(await button('Devices').evaluate((b) => b === document.activeElement), true);
  await button('Devices').click();
  await auditScreen(page, 'light', 'device-access');
  assert.equal(await page.evaluate(() => document.cookie.includes('herspace_device')), false);
  await button('Remove My ios').click();
  s.fields.user = web.user;
  s.fields.session = 'session_' + randomUUID().replaceAll('-', '');
  s.fields.active = true;
  await button('Verify to remove').click();
  await page.getByRole('link', { name: 'Approve' }).click();
  await button('Remove device').waitFor();
  assert.equal((await ios.send('state')).status, 200);
  await button('Remove device').click();
  await page.getByText(/My ios was disconnected/).waitFor();
  assert.equal((await ios.send('state')).status, 401);
  const data = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  assert.doesNotMatch(
    data,
    /verifier|attempt|proof|providerSession|user_|access_token|refresh_token/,
  );
  assert.equal(
    (await context.cookies(origin)).filter((c) => c.name === '__Host-herspace_device').length,
    1,
  );
  assert.deepEqual(errors, []);
  assert.equal(owner.row.environment, current.scope);
  await context.close();
});

import { untilValue } from './index-harness.mjs';
import { backgroundBrowser } from './background-browser.mjs';
test('Chrome hides the open sheet and rechecks the device before displaying a private frame after returning', async (t) => {
  const s = await privateServices(t);
  const { args, config } = await browserService(t, s, true);
  const origin = config.HERSPACE_ACCESS_ORIGIN;
  const web = await verifiedClient(s);
  await web.start();
  const owner = await s.attach(web.subject);
  const status = await web.status();
  const { send, close } = await backgroundBrowser(args);
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const command = (method, params) => send(method, params, sessionId);
    const evaluate = async (expression) => {
      const response = await command('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (response.exceptionDetails)
        throw new Error('Chrome evaluation failed on the local test page.');
      return response.result.value;
    };
    const visible = async (selector) => {
      const result = await evaluate(`new Promise(resolve=>{
      const check=()=>{if(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)resolve(true);else requestAnimationFrame(check)}
      check();setTimeout(()=>resolve(false),6000)
    })`);
      assert.equal(result, true, selector);
    };
    await command('Page.navigate', { url: origin + '/' });
    await visible('#root');
    const current = await evaluate(
      `fetch('/api/devices/pair',{method:'POST',headers:${JSON.stringify({ ...web.headers, 'x-herspace-request': '1', 'content-type': 'application/json' })},body:JSON.stringify({name:'Browser',pairingToken:${JSON.stringify(status.body.pairingToken)}})}).then(r=>r.json())`,
    );
    assert.equal(current.authenticated, true);
    assert.equal(current.scope, owner.row.environment);
    const id = randomUUID();
    const body = {
      clientEventId: id,
      occurredAt: new Date().toISOString(),
      timeZone: 'UTC',
      goal: null,
    };
    const setup = await evaluate(
      `fetch('/api/profile/setup',{method:'PUT',headers:${JSON.stringify({ 'x-herspace-request': '1', 'content-type': 'application/json', 'idempotency-key': id, 'x-herspace-scope': current.scope, 'x-herspace-device': current.deviceId })},body:JSON.stringify(${JSON.stringify(body)})}).then(r=>r.status)`,
    );
    assert.equal(setup, 200);
    const feeds = [];
    s.effects.intercept = (response, url, options) => {
      if (url.pathname === '/api/events' && response.status === 200) feeds.push(options.signal);
      return response;
    };
    const activeFeeds = () => feeds.filter((signal) => !signal.aborted).length;
    const connected = () => untilValue(() => activeFeeds() === 1);
    await command('Page.navigate', { url: origin + '/app' });
    await visible('button[aria-label="Account & privacy"]');
    await connected();
    await send('Browser.grantPermissions', { origin, permissions: ['notifications'] });
    const reminderKey = JSON.stringify('herspace-reminders-' + current.deviceId);
    assert.equal(
      await evaluate(`localStorage.setItem(${reminderKey},'on');Notification.permission`),
      'granted',
    );
    const peer = await send('Target.createTarget', { url: 'about:blank' });
    await send('Target.activateTarget', peer);
    await command('Page.setWebLifecycleState', { state: 'frozen' });
    assert.equal(
      await evaluate(
        'document.hidden && document.documentElement.hasAttribute("data-private-cover")',
      ),
      true,
    );
    assert.equal(activeFeeds(), 1, 'Explicitly enabled tab reminders retain a feed without push');
    await command('Page.setWebLifecycleState', { state: 'active' });
    await send('Target.activateTarget', { targetId });
    await visible('button[aria-label="Account & privacy"]');
    await connected();
    await evaluate(`localStorage.setItem(${reminderKey},'off')`);
    await evaluate('document.querySelector(\'button[aria-label="Account & privacy"]\').click()');
    await visible('.account-panel');
    await evaluate(
      `window.events=[];for(const name of ['visibilitychange','freeze','resume'])document.addEventListener(name,()=>window.events.push([name,document.hidden]))`,
    );
    const freeze = async () => {
      const other = await send('Target.createTarget', { url: 'about:blank' });
      await send('Target.activateTarget', other);
      await command('Page.setWebLifecycleState', { state: 'frozen' });
      assert.equal(
        await evaluate(
          'document.hidden && document.documentElement.hasAttribute("data-private-cover") && !document.getElementById("root").getClientRects().length',
        ),
        true,
      );
      assert.equal(
        await evaluate("document.querySelector('.account-panel').getClientRects().length"),
        0,
      );
      await untilValue(() => activeFeeds() === 0);
      const opened = feeds.length;
      await evaluate('window.dispatchEvent(new Event("online"))');
      assert.equal(feeds.length, opened);
    };
    const resume = async () => {
      await command('Page.setWebLifecycleState', { state: 'active' });
      await send('Target.activateTarget', { targetId });
    };
    await freeze();
    await resume();
    await visible('.account-panel');
    await connected();
    await freeze();
    s.db
      .prepare('UPDATE managed_devices SET revoked=?,digest=NULL WHERE id=?')
      .run(Date.now(), current.deviceId);
    await evaluate(
      `window.privateExposed=false;const watch=()=>{if(document.querySelector('.account-panel')?.getClientRects().length)window.privateExposed=true;requestAnimationFrame(watch)};requestAnimationFrame(watch)`,
    );
    await resume();
    await visible('.access-actions');
    assert.equal(await evaluate("document.body.innerText.includes('Sign in')"), true);
    assert.equal(await evaluate('window.privateExposed'), false);
    assert.equal(await evaluate('document.querySelectorAll(".account-panel").length'), 0);
    const events = await evaluate('window.events');
    assert.equal(
      events.filter(([name, hidden]) => name === 'visibilitychange' && hidden).length,
      2,
    );
    assert.equal(events.filter(([name]) => name === 'resume').length, 2);
  } finally {
    await close();
  }
});
