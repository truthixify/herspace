import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { success } from './delivery-harness.mjs';

test('Inbox works without notification permission, links a private entry, and confirms a preference on another browser', async (t) => {
  const { page, click, button, a, open, close, db } = await daily(
    t,
    { goal: 'cycle' },
    { width: 320, height: 728 },
  );
  const second = await open(a.client('web'));
  success(
    await a.web.send('profile', {
      method: 'PATCH',
      body: { timezone: 'UTC', quiet_hours_start: '00:00', quiet_hours_end: '00:00' },
    }),
  );
  const due = Date.now() + 1400;
  const log = success(
    await a.web.captured('logs', {
      pain_level: 7,
      occurredAt: new Date(due - 7200000).toISOString(),
    }),
  ).log;
  const { reminderSchedule } = success(await a.web.send('state'));
  assert.equal(
    reminderSchedule.items.find((i) => i.id.endsWith(log.id))?.dueAt,
    new Date(due).toISOString(),
  );
  await wait(Math.max(0, due - Date.now() + 1));
  assert.notEqual(await page.evaluate(() => Notification.permission), 'granted');
  await click('Inbox');
  const inbox = page.getByRole('dialog', { name: 'Inbox' });
  await button('Review check-in').waitFor();
  await auditScreen(page, 'light', 'Private inbox without system delivery');
  await inbox.getByText('Update preferences', { exact: true }).click();
  await auditScreen(page, 'light', 'Per-category choices at compact width');
  const choice = inbox.getByRole('checkbox', { name: 'Access and privacy', exact: true });
  assert.equal(await choice.isChecked(), true);
  await choice.click();
  await inbox.getByText('Access and privacy turned off.').waitFor();
  assert.equal(await choice.isChecked(), false);
  await second.click('Inbox');
  await second.page.getByText('Update preferences', { exact: true }).click();
  const other = second.page.getByRole('checkbox', { name: 'Access and privacy', exact: true });
  await other.waitFor();
  assert.equal(await other.isChecked(), false);
  await click('Review check-in');
  await page.getByRole('dialog', { name: 'History' }).waitFor();
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_actions WHERE action='open'").get().n, 1);
  await second.page
    .getByRole('article', { name: 'How are you feeling now?' })
    .getByRole('button', { name: 'Got it' })
    .click();
  await second.page.getByText('Reminder acknowledged.').waitFor();
  await second.button('Review check-in').waitFor({ state: 'detached' });
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM reminders WHERE id=? AND status='acknowledged'")
      .get('owner:relief_checkin:' + log.id).n,
    1,
  );
  await second.close();
  await close();
});

test('following a protected export from the inbox only opens review, with the download remaining deliberate', async (t) => {
  const { a, page, click, button, s, db, close } = await daily(t);
  const proof = await s.elevated(a, a.web, 'export', randomUUID(), {
    type: 'export',
    format: 'text',
  });
  const ticket = success(
    await a.web.send('exports', {
      body: { operationId: proof.operation, format: 'text' },
      headers: proof.headers,
    }),
  );
  await click('Use evening dark theme');
  await click('Inbox');
  await button('Review export').waitFor();
  await auditScreen(page, 'dark', 'Inbox with ready export');
  await click('Review export');
  await button('Download text').waitFor();
  assert.equal(db.prepare('SELECT status FROM exports WHERE id=?').get(ticket.id).status, 'ready');
  await close();
});

test('opening a fresh web notification resolves a current device change without acknowledging it or leaking a route', async (t) => {
  const { Dispatcher } = await import('../src/push/dispatch.ts');
  const { DeviceAccess } = await import('../src/managed/authorization.ts');
  const { webRegistration, deliveryApi } = await import('./delivery-harness.mjs');
  const { randomBytes } = await import('node:crypto');
  const registration = webRegistration(),
    applicationKey = webRegistration().p256dh;
  const {
    s,
    a,
    db,
    context,
    page,
    click,
    button,
    close,
    prepared: worker,
  } = await daily(t, undefined, undefined, async ({ s }) => {
    const { ledger, attempts, provider, config } = s;
    config.pushKey = randomBytes(32);
    const dispatcher = new Dispatcher(
      new DeviceAccess(ledger, attempts, provider, config.routes),
      config.pushKey,
      [
        {
          channel: 'web-push',
          applicationKey,
          async prepare(address) {
            assert.deepEqual(address, registration);
            return async (notice, permit) => {
              permit();
              assert.deepEqual(Object.keys(notice).sort(), ['expires', 'reference']);
              return { outcome: 'accepted' };
            };
          },
        },
      ],
    );
    t.after(() => dispatcher.close());
    return dispatcher;
  });
  const origin = s.config.HERSPACE_ACCESS_ORIGIN;
  await context.grantPermissions(['notifications'], { origin });
  await page.addInitScript(
    ({ registration, key }) => {
      const value = (s) =>
        Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))
          .buffer;
      PushManager.prototype.getSubscription = async () => ({
        endpoint: registration.endpoint,
        options: { applicationServerKey: value(key) },
        getKey: (name) => value(registration[name]),
      });
    },
    { registration, key: applicationKey },
  );
  await page.evaluate((id) => localStorage.setItem('herspace-alert-device', id), a.web.id);
  success(
    await a.web.send('profile', {
      method: 'PATCH',
      body: { timezone: 'UTC', quiet_hours_start: '00:00', quiet_hours_end: '00:00' },
    }),
  );
  success(await deliveryApi(a.web).enable(registration));
  a.client('ios');
  const { marker } = success(await a.web.send('inbox')).items.find((i) => i.category === 'access');
  await worker.work();
  const sent = s.db
    .prepare('SELECT ref,status FROM delivery_receipts WHERE device=? AND marker=?')
    .get(a.web.id, marker);
  assert.equal(sent.status, 'accepted');
  await page.goto(origin + '/app#update=' + sent.ref);
  await page.reload();
  await button('Check devices').waitFor();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(db.prepare('SELECT count(*) n FROM inbox_actions').get().n, 0);
  const firstTap = s.db
    .prepare('SELECT observed,tapped FROM delivery_receipts WHERE device=? AND marker=?')
    .get(a.web.id, marker);
  assert.ok(firstTap.tapped);
  assert.equal(firstTap.observed, null);
  await click('Close');
  await click('Quick check-in');
  const draft = page.getByRole('dialog', { name: 'Quick check-in' });
  const notes = draft.getByRole('textbox', { name: 'Notes', exact: true });
  const text = randomUUID();
  await notes.fill(text);
  const response = page.waitForResponse(
    (r) =>
      r.url().endsWith('/delivery') &&
      r.request().method() === 'POST' &&
      r.request().postDataJSON()?.reference === sent.ref,
  );
  await page.goto(origin + '/app#update=' + sent.ref);
  assert.equal((await (await response).json()).current, true);
  await page.waitForFunction(() => !location.hash);
  assert.equal(await notes.inputValue(), text);
  assert.equal(await page.getByRole('dialog', { name: 'Inbox' }).count(), 0);
  assert.equal(db.prepare('SELECT count(*) n FROM inbox_actions').get().n, 0);
  await click('Close');
  await button('Check devices').waitFor();
  assert.deepEqual(
    s.db
      .prepare('SELECT observed,tapped FROM delivery_receipts WHERE device=? AND marker=?')
      .get(a.web.id, marker),
    firstTap,
  );
  await click('Check devices');
  await page
    .getByRole('dialog')
    .getByText(/This browser ·/)
    .waitFor();
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_actions WHERE action='open'").get().n, 1);
  await click('Close');
  await click('Today');
  await click('Resume check-in');
  assert.equal(await notes.inputValue(), text);
  assert.equal(db.prepare('SELECT count(*) n FROM daily_logs').get().n, 0);
  await close();
});
