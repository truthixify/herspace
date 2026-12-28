import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { daily } from './daily-harness.mjs';
import { auditScreen } from '../scripts/check-accessibility.mjs';
import { recordChannel } from '../src/push/registry.ts';
import { webRegistration } from './delivery-harness.mjs';

async function available({ s }) {
  const key = (s.config.pushKey = randomBytes(32));
  recordChannel(s.db, key, 'web-push', webRegistration().p256dh);
}
test('a denied browser stays on Today with a visible fallback. The permission controls pass contrast and layout checks', async (t) => {
  const { s, page, click, context, close } = await daily(
    t,
    undefined,
    { width: 320, height: 640 },
    available,
  );
  try {
    await context.grantPermissions([], { origin: s.config.HERSPACE_ACCESS_ORIGIN });
    await click('Browser reminders');
    await click('Allow remote updates');
    await page.getByText(/Check notification permission/).waitFor();
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM delivery_devices').get().n, 0);
    assert.equal(await page.evaluate(() => Notification.permission), 'denied');
    await auditScreen(page, 'light', 'Remote delivery denied');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Quick check-in' }).waitFor();
  } finally {
    await close();
  }
});
test('a supported browser registers a scoped worker, shows generic copy, removes the subscription, and recovers from an old link', async (t) => {
  const { page, click, button, context, s, a, close } = await daily(
    t,
    undefined,
    { width: 375, height: 812 },
    available,
  );
  try {
    const origin = s.config.HERSPACE_ACCESS_ORIGIN;
    await context.grantPermissions(['notifications'], { origin });
    const sample = webRegistration();
    await page.evaluate((data) => {
      let existing;
      const bytes = (value) =>
        Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
          c.charCodeAt(0),
        ).buffer;
      PushManager.prototype.getSubscription = async () => existing ?? null;
      PushManager.prototype.subscribe = async (options) => {
        if (!options.userVisibleOnly) throw new Error('Only visible alerts');
        existing = {
          endpoint: data.endpoint,
          options: { applicationServerKey: options.applicationServerKey.buffer },
          getKey: (name) => bytes(data[name]),
          unsubscribe: async () => {
            existing = undefined;
            return true;
          },
        };
        return existing;
      };
    }, sample);
    const cd = await context.newCDPSession(page);
    const ids = new Map();
    cd.on('ServiceWorker.workerRegistrationUpdated', (e) => {
      for (const row of e.registrations) ids.set(row.scopeURL, row.registrationId);
    });
    await cd.send('ServiceWorker.enable');
    await click('Browser reminders');
    await click('Allow remote updates');
    await button('Turn off remote updates').waitFor();
    assert.equal(
      s.db.prepare('SELECT status FROM delivery_devices WHERE device=?').get(a.web.id).status,
      'enabled',
    );
    const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
    assert.equal(scope, origin + '/app');
    assert.ok(ids.get(scope));
    const ref = randomUUID();
    const receipt = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/devices/' + a.web.id + '/delivery') &&
        r.request().method() === 'POST' &&
        r.request().postDataJSON()?.reference === ref,
    );
    await cd.send('ServiceWorker.deliverPushMessage', {
      origin,
      registrationId: ids.get(scope),
      data: JSON.stringify({ reference: ref, title: 'Discarded', body: 'Discarded' }),
    });
    const registered = await receipt;
    assert.equal(registered.status(), 200);
    assert.deepEqual(await registered.json(), { current: false });
    const view = await page.evaluate(async () => {
      const entries = await (await navigator.serviceWorker.ready).getNotifications();
      if (entries.length !== 1) return null;
      const [n] = entries;
      return { title: n.title, body: n.body, data: n.data };
    });
    assert.deepEqual(view, {
      title: 'HerSpace',
      body: 'You have an update in HerSpace.',
      data: { reference: ref },
    });
    await auditScreen(page, 'light', 'Browser notification controls');
    await click('Turn off remote updates');
    await page.getByText('Remote updates are off here.').waitFor();
    await button('Allow remote updates').waitFor();
    assert.equal(
      await page.evaluate(
        async () => (await (await navigator.serviceWorker.ready).getNotifications()).length,
      ),
      0,
    );
    assert.equal(
      s.db.prepare('SELECT address FROM delivery_devices WHERE device=?').get(a.web.id).address,
      null,
    );
    await page.goto(origin + '/app#update=' + ref);
    await page.reload();
    await page.getByText(/This alert has changed or expired/).waitFor();
    assert.equal(new URL(page.url()).hash, '');
  } finally {
    await close();
  }
});
test('an unconfigured service keeps the signed-in browser usable and offers no false switch', async (t) => {
  const { page, click, button, close } = await daily(t);
  try {
    await click('Browser reminders');
    await page.getByText(/Remote updates aren’t available/).waitFor();
    assert.equal(await button('Allow remote updates').count(), 0);
    await button('Allow tab reminders').waitFor();
  } finally {
    await close();
  }
});
