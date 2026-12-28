import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter, on } from 'node:events';
import { randomUUID } from 'node:crypto';
import { daily } from './daily-harness.mjs';
import { browserService } from './browser-harness.mjs';
import { privateServices } from './route-harness.mjs';
import { installAccessibilityChecks, auditScreen } from '../scripts/check-accessibility.mjs';

test('a disconnected web check-in warns on leaving and retries from memory with the original key', async (t) => {
  const { page, context, button, click, close, db } = await daily(t, { goal: 'pregnancy' });
  const posts = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/logs')) posts.push(request.postDataJSON());
  });
  const unloading = () =>
    page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  assert.equal(await unloading(), false);
  await click('Quick check-in');
  await context.setOffline(true);
  const form = page.getByRole('dialog', { name: 'Quick check-in' });
  await form.getByText('Reduced fetal movement', { exact: true }).click();
  await form.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  await click('Save check-in');
  await button('Retry save').waitFor();
  assert.equal(db.prepare('SELECT count(*) AS n FROM daily_logs').get().n, 0);
  assert.ok(await unloading());
  const prompt = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const dialog = await prompt;
  assert.equal(dialog.type(), 'beforeunload');
  await dialog.dismiss();
  assert.equal(page.isClosed(), false);
  assert.equal(await form.getByLabel('Reduced fetal movement').isChecked(), true);
  await context.setOffline(false);
  await click('Retry save');
  await button('Done').waitFor();
  assert.equal(await unloading(), false);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM daily_logs').get().n, 1);
  assert.equal(
    db.prepare('SELECT created_at FROM daily_logs').get().created_at,
    posts[0].occurredAt,
  );
  await click('Done');
  await close();
});

async function isolatedInstall(t, channel, options = {}) {
  const s = await browserService(t, await privateServices(t), false, false, channel);
  const origin = s.config.HERSPACE_ACCESS_ORIGIN;
  const a = await s.account();
  const client = a.client(channel);
  if (!options.closed) s.config.HERSPACE_OFFLINE_MINUTES = 30;
  assert.equal(
    (
      await a.web.captured(
        'profile/setup',
        { goal: 'pregnancy', declineSharing: true },
        randomUUID(),
        'PUT',
      )
    ).status,
    200,
  );
  const session = (await client.send('session')).body;
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce',
    timezoneId: 'UTC',
    colorScheme: 'light',
  });
  const storage = new EventEmitter();
  const app = {
    async whenStored(verify) {
      if (verify(app.file && JSON.parse(app.file))) return;
      for await (const [book] of on(storage, 'write', { signal: AbortSignal.timeout(6200) }))
        if (verify(book)) return;
    },
    session: JSON.stringify({ ...session, origin, token: client.token }),
    build: '2',
    verified: false,
    offline: false,
    cancel: false,
    full: false,
    posts: [],
    errors: [],
  };
  const clock = Date.now();
  const trace = [];

  await context.exposeFunction('testDeviceCall', (plugin, method, value) => {
    trace.push(plugin + '.' + method);
    if (plugin === 'Preferences' && method === 'get') return { value: null };
    if (plugin === 'LocalNotifications' && method === 'getPending') return { notifications: [] };
    if (plugin === 'LocalNotifications' && method === 'checkPermissions')
      return { display: 'denied' };
    if (plugin === 'HerSpaceDevice') {
      const guard = () => ({
        build: app.build,
        elapsedMs: 60000 + Date.now() - clock,
        active: true,
        locked: false,
        available: true,
        verified: app.verified,
        biometric: false,
        delay: -1,
        generation: 1,
        checkSession: false,
      });
      if (method === 'open') return { origin, debug: false, session: app.session };
      if (method === 'store') {
        app.session = value.session;
        return {};
      }
      if (method === 'privacy') return guard();
      if (method === 'uncover') return { shown: true };
      if (method === 'authenticate') {
        if (app.cancel) throw new Error('Verification cancelled.');
        app.verified = true;
        return guard();
      }
      if (method === 'drafts') return { value: app.file };
      if (method === 'saveDrafts') {
        if (app.full) {
          if (value.value) app.failedSave = JSON.parse(value.value).items.at(-1);
          throw new Error('Disk full');
        }
        app.file = value.value;
        const next = app.file ? JSON.parse(app.file) : undefined;
        storage.emit('write', next);
        return {};
      }
    }
    return {};
  });
  await context.addInitScript((platform) => {
    if (platform === 'android') window.androidBridge = {};
    else window.webkit = { messageHandlers: { bridge: {} } };
    const plugins = {
      HerSpaceDevice: [
        'open',
        'store',
        'privacy',
        'uncover',
        'authenticate',
        'drafts',
        'saveDrafts',
        'paint',
        'authorization',
        'saveAuthorization',
        'stopRemote',
        'addListener',
        'removeListener',
      ],
      App: ['addListener', 'removeListener', 'getLaunchUrl'],
      LocalNotifications: [
        'addListener',
        'removeListener',
        'checkPermissions',
        'getPending',
        'removeAllDeliveredNotifications',
        'cancel',
      ],
      Preferences: ['get', 'set', 'remove'],
      SplashScreen: ['hide'],
      SystemBars: ['setStyle'],
    };
    window.Capacitor = {
      PluginHeaders: Object.entries(plugins).map(([name, list]) => ({
        name,
        methods: list.map((method) => ({
          name: method,
          rtype: method === 'addListener' ? 'callback' : 'promise',
        })),
      })),
      nativePromise: (p, m, v) => window.testDeviceCall(p, m, v),
      nativeCallback: () => crypto.randomUUID(),
    };
  }, channel);
  const page = await context.newPage();
  page.on('response', (res) => {
    const route = new URL(res.url()).pathname;
    if (route.startsWith('/api/'))
      trace.push(route.split('/').slice(0, 3).join('/') + ' ' + res.status());
  });
  page.on('pageerror', (e) => app.errors.push(e.name));
  page.setDefaultTimeout(6200);
  await installAccessibilityChecks(page);
  await page.route('**/api/**', (route) => {
    const request = route.request();
    if (app.offline) return route.abort('internetdisconnected');
    if (request.url().endsWith('/api/logs')) app.posts.push(request.postDataJSON());
    return route.continue();
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const click = (name) => button(name).click();
  await page.goto(origin + '/app');
  await button('Quick check-in')
    .waitFor()
    .catch(async (error) => {
      t.diagnostic(
        JSON.stringify({
          trace: trace.slice(-18),
          errors: app.errors,
        }),
      );
      throw error;
    });
  assert.equal(await page.locator('html').getAttribute('data-platform'), channel);
  t.after(() => context.close());
  return { s, a, client, context, app, page, button, click };
}

test('installed entry screen limits local access after a cold start, cancel, disk failure and reconnect', async (t) => {
  const { a, app, page, button, click } = await isolatedInstall(t, 'ios');
  assert.equal(JSON.parse(app.file).offline.access.minutes, 30);
  app.offline = true;
  app.cancel = true;
  await page.reload();
  await click('Unlock offline entries');
  await page.getByText(/still locked/).waitFor();
  assert.equal(await button('Quick check-in').count(), 0);
  assert.equal(await button('History').count(), 0);
  assert.ok(await button('Get urgent help').first().isVisible());
  app.cancel = false;
  await click('Unlock offline entries');
  await button('Quick check-in').waitFor();
  await auditScreen(page, 'light', 'Private offline capture');
  assert.equal(await button('History').count(), 0);
  assert.equal(await button('Account & privacy').count(), 0);
  await click('Log a movement');
  await page.getByText(/Movement saved on this phone/).waitFor();
  assert.equal(JSON.parse(app.file).items.length, 1);
  app.full = true;
  await click('Quick check-in');
  const sheet = page.getByRole('dialog', { name: 'Quick check-in' });
  await sheet.getByText('Reduced fetal movement', { exact: true }).click();
  await sheet.getByRole('region', { name: 'Urgent guidance' }).waitFor();
  await click('Save check-in');
  await button('Retry save').waitFor();
  assert.equal(JSON.parse(app.file).items.length, 1);
  assert.ok(await sheet.getByRole('region', { name: 'Urgent guidance' }).isVisible());
  app.full = false;
  await click('Retry save');
  await click('Done');
  const copy = JSON.parse(app.file).items;
  assert.equal(copy.length, 2);
  assert.deepEqual(copy[1], app.failedSave);
  assert.deepEqual(app.posts, []);
  assert.equal((await a.web.send('history?kind=movement')).body.items.length, 0);
  app.verified = false;
  await page.reload();
  await button('Unlock offline entries').waitFor();
  assert.equal(await page.getByText(/2 pending/).count(), 0);
  await click('Unlock offline entries');
  await page.getByText('2 pending').waitFor();
  await click('Reconnect and sync');
  await page.getByText('2 pending').waitFor();
  app.offline = false;
  await click('Reconnect and sync');
  await button('History').waitFor();
  await app.whenStored((book) => book?.items.length === 0);
  assert.equal(JSON.parse(app.file).items.length, 0);
  assert.deepEqual(
    app.posts.map((i) => i.clientEventId),
    copy.map((i) => i.clientEventId),
  );
  assert.deepEqual(
    app.posts.map((i) => i.occurredAt),
    copy.map((i) => i.occurredAt),
  );
  assert.equal((await a.web.send('history?kind=movement')).body.items.length, 1);
  assert.equal((await a.web.send('history?kind=log')).body.items.length, 1);
  assert.deepEqual(app.errors, []);
});
test('without approval a cold start stays covered and a loaded form cannot announce a local save', async (t) => {
  const { app, page, button, click } = await isolatedInstall(t, 'android', { closed: true });
  app.offline = true;
  await click('Quick check-in');
  await click('Record no pain');
  await click('Save check-in');
  await button('Retry save').waitFor();
  assert.equal(await page.getByText(/Saved on this phone/).count(), 0);
  assert.equal(app.file ? JSON.parse(app.file).items.length : 0, 0);
  await page.reload();
  await page.getByText(/Offline entry access isn’t available/).waitFor();
  assert.equal(await button('Quick check-in').count(), 0);
  assert.equal(await button('Unlock offline entries').count(), 0);
  assert.deepEqual(app.posts, []);
  assert.deepEqual(app.errors, []);
});
test('an upgraded build cannot reopen a prior offline window without reconciling', async (t) => {
  const { app, page, button } = await isolatedInstall(t, 'android');
  const old = app.file;
  assert.equal(JSON.parse(old).offline.build, '2');
  app.build = '3';
  app.offline = true;
  await page.reload();
  await page.getByText(/Offline entry access isn’t available/).waitFor();
  assert.equal(app.file, old);
  assert.equal(await button('Quick check-in').count(), 0);
  app.offline = false;
  await button('Try again').click();
  await button('Quick check-in').waitFor();
  assert.equal(JSON.parse(app.file).offline.build, '3');
  assert.deepEqual(app.errors, []);
});

test('a connection lost while typing requires device verification and preserves the original capture through cancellation', async (t) => {
  const { app, page, button, click } = await isolatedInstall(t, 'android');
  await click('Quick check-in');
  await click('Record no pain');
  app.offline = true;
  app.cancel = true;
  await click('Save check-in');
  await page.getByText(/Verification cancelled/).waitFor();
  const canceledAt = Date.now();
  assert.equal(JSON.parse(app.file).items.length, 0);
  assert.equal(await button('Retry save').count(), 1);
  app.cancel = false;
  await click('Retry save');
  await button('Done').waitFor();
  assert.ok(app.verified);
  const { items } = JSON.parse(app.file);
  assert.equal(items.length, 1);
  assert.ok(Date.parse(items[0].occurredAt) <= canceledAt);
  assert.deepEqual(app.posts, []);
  assert.deepEqual(app.errors, []);
});

test('a confirmed change to tracking removes a stale offline movement option without changing a pending entry', async (t) => {
  const { app, a, page, button, click } = await isolatedInstall(t, 'ios');
  const old = JSON.parse(app.file).offline;
  const { episode } = (await a.web.send('state')).body;
  assert.equal(old.episodeId, episode.id);
  app.offline = true;
  await click('Quick check-in');
  await click('Record no pain');
  await click('Save check-in');
  await click('Done');
  const items = JSON.parse(app.file).items;
  assert.equal(items.length, 1);
  assert.equal(
    (
      await a.web.send('pregnancies/' + episode.id, {
        method: 'PATCH',
        headers: { 'if-match': '"' + episode.revision + '"' },
        body: { action: 'end' },
      })
    ).status,
    200,
  );
  app.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('herspace-resume')));
  await app.whenStored((book) => book?.offline?.episodeId === null);
  const updated = JSON.parse(app.file);
  assert.equal(updated.offline.episodeId, null);
  for (const request of app.posts) assert.equal(request.episodeId, episode.id);
  if (updated.items.length) assert.equal(updated.items[0].episodeId, episode.id);
  else
    assert.equal(
      (await a.web.send('history?kind=log&episodeId=' + episode.id)).body.items.length,
      1,
    );
  app.verified = false;
  app.offline = true;
  await page.reload();
  await click('Unlock offline entries');
  await button('Quick check-in').waitFor();
  assert.equal(await button('Log a movement').count(), 0);
  assert.deepEqual(app.errors, []);
});

test('a withdrawn offline interval clears the stored permission before a disconnected restart', async (t) => {
  const { s, app, button, page, click } = await isolatedInstall(t, 'ios');
  assert.equal(JSON.parse(app.file).offline.access.minutes, 30);
  delete s.config.HERSPACE_OFFLINE_MINUTES;
  await click('Quick check-in');
  await click('Record no pain');
  await click('Save check-in');
  await click('Done');
  await app.whenStored((book) => !book?.offline && !book?.items.length);
  assert.equal(app.posts.length, 1);
  assert.equal(app.file ? JSON.parse(app.file).offline : undefined, undefined);
  app.offline = true;
  await page.reload();
  await page.getByText(/Offline entry access isn’t available/).waitFor();
  assert.equal(await button('Unlock offline entries').count(), 0);
  assert.deepEqual(app.errors, []);
});
