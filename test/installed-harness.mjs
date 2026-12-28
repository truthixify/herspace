import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import { randomUUID } from 'node:crypto';
import { browserService } from './browser-harness.mjs';
import { privateServices } from './route-harness.mjs';
import { installAccessibilityChecks } from '../scripts/check-accessibility.mjs';

export async function isolatedInstall(t, channel, options = {}) {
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
      if (method === 'paint') return { scale: options.scale };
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
      if (method === 'open')
        return {
          origin,
          linkOrigin: options.links ? 'https://links.invalid' : undefined,
          debug: false,
          session: app.session,
        };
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
