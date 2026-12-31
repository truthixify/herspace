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
  if (!options.beforeSetup)
    assert.equal(
      (
        await a.web.captured(
          'profile/setup',
          { goal: options.goal ?? 'pregnancy', declineSharing: true },
          randomUUID(),
          'PUT',
        )
      ).status,
      200,
    );
  const session = (await client.send('session')).body;
  const context = await s.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: options.viewport ?? { width: 375, height: 812 },
    reducedMotion: 'reduce',
    timezoneId: 'UTC',
    colorScheme: options.appearance ?? 'light',
  });
  const storage = new EventEmitter();
  const app = {
    async whenStored(verify) {
      if (verify(app.file && JSON.parse(app.file))) return;
      for await (const [book] of on(storage, 'write', { signal: AbortSignal.timeout(6200) }))
        if (verify(book)) return;
    },
    session: options.signedOut
      ? undefined
      : JSON.stringify({ ...session, origin, token: client.token }),
    active: true,
    generation: 1,
    alerts: options.alerts,
    build: '2',
    verified: false,
    locked: false,
    offline: false,
    cancel: false,
    full: false,
    posts: [],
    errors: [],
  };
  const clock = Date.now();
  const trace = [];

  await context.exposeFunction('testDeviceCall', async (plugin, method, value) => {
    trace.push(plugin + '.' + method);
    const alerts = app.alerts;
    if (alerts) {
      if (plugin === 'Preferences') {
        if (method === 'get') return { value: alerts.preferences.get(value.key) ?? null };
        if (method === 'set') alerts.preferences.set(value.key, value.value);
        if (method === 'remove') alerts.preferences.delete(value.key);
        return {};
      }
      if (plugin === 'LocalNotifications') {
        if (method === 'getPending') return { notifications: alerts.pending };
        if (method === 'getDeliveredNotifications')
          return { notifications: alerts.delivered ?? [] };
        if (method === 'removeDeliveredNotificationsById')
          alerts.delivered = (alerts.delivered ?? []).filter(
            (n) => n.tag != null || !value.ids.includes(n.id),
          );
        if (method === 'removeAllDeliveredNotifications') alerts.delivered = [];
        if (method === 'schedule') {
          if (alerts.missing && value.notifications.some((item) => item.id === alerts.missing)) {
            assert.deepEqual(
              value.notifications.map(({ id }) => id),
              [alerts.missing],
            );
            alerts.pending = alerts.pending.filter((item) => item.id !== alerts.missing);
            alerts.repaired = alerts.missing;
            alerts.missing = undefined;
          }
          alerts.pending.push(...value.notifications);
          return { notifications: value.notifications.map(({ id }) => ({ id })) };
        }
        if (method === 'cancel')
          alerts.pending = alerts.pending.filter(
            (n) => !value.notifications.some((old) => old.id === n.id),
          );
        if (method === 'requestPermissions') alerts.asked++;
        if (['requestPermissions', 'checkPermissions'].includes(method))
          return { display: alerts.permission };
        return {};
      }
      if (plugin === 'HerSpaceDevice' && method === 'alertSettings') {
        if (alerts.fail) throw new Error('Unavailable');
        return alerts.settings;
      }
      if (plugin === 'HerSpaceDevice' && method === 'pendingAlerts') {
        assert.ok(value.ids.length <= 60);
        return { ids: value.ids.filter((id) => id !== alerts.missing) };
      }
      if (plugin === 'HerSpaceDevice' && method === 'openAlertSettings') {
        if (alerts.fail) throw new Error('Unavailable');
        alerts.targets.push(value.target);
        return {};
      }
    }
    if (plugin === 'Preferences' && method === 'get') return { value: null };
    if (
      plugin === 'LocalNotifications' &&
      ['getPending', 'getDeliveredNotifications'].includes(method)
    )
      return { notifications: [] };
    if (plugin === 'LocalNotifications' && method === 'checkPermissions')
      return { display: 'denied' };
    if (plugin === 'HerSpaceDevice') {
      if (options.copy && method.endsWith('Copy')) return options.copy(method, value);
      if (
        options.audio &&
        /^(voiceReady|beginRecording|endRecording|discardRecording|recordingPart|speechPart|playReply|stopReply)$/.test(
          method,
        )
      )
        return options.audio(method, value);
      if (method === 'paint') return { scale: options.scale, tablet: options.tablet };
      const guard = () => ({
        build: app.build,
        elapsedMs: 60000 + Date.now() - clock,
        active: app.active,
        locked: app.locked,
        available: true,
        verified: app.verified,
        biometric: false,
        delay: -1,
        generation: app.generation,
        checkSession: false,
      });
      if (method === 'open')
        return {
          origin,
          linkOrigin: options.links ? s.config.HERSPACE_LINK_ORIGIN : undefined,
          authenticationSession: options.authenticationSession,
          debug: false,
          session: app.session,
        };
      if (method === 'authorization') {
        if (!app.active) throw new Error('Unlock this phone first.');
        return { value: app.authorization };
      }
      if (method === 'saveAuthorization') {
        app.authorization = value.value;
        return {};
      }
      if (method === 'openIdentity') return app.openIdentity(value);
      if (method === 'store') {
        app.session = value.session;
        return {};
      }
      if (method === 'privacy') return guard();
      if (method === 'uncover') return { shown: true };
      if (method === 'authenticate') {
        if (app.cancel) throw new Error('Verification cancelled.');
        app.locked = false;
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
        if (app.afterStore) await app.afterStore(next);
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
        'voiceReady',
        'beginRecording',
        'endRecording',
        'discardRecording',
        'recordingPart',
        'speechPart',
        'playReply',
        'stopReply',
        'chooseCopy',
        'selectedCopy',
        'beginCopy',
        'appendCopy',
        'finishCopy',
        'discardCopy',
        'open',
        'store',
        'privacy',
        'alertSettings',
        'pendingAlerts',
        'openAlertSettings',
        'uncover',
        'authenticate',
        'drafts',
        'saveDrafts',
        'paint',
        'authorization',
        'saveAuthorization',
        'openIdentity',
        'stopRemote',
        'addListener',
        'removeListener',
      ],
      App: ['addListener', 'removeListener', 'getLaunchUrl'],
      LocalNotifications: [
        'addListener',
        'removeListener',
        'checkPermissions',
        'requestPermissions',
        'schedule',
        'getPending',
        'getDeliveredNotifications',
        'removeDeliveredNotificationsById',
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
      nativeCallback: (plugin, method, value, callback) => {
        if (method === 'addListener' && value.eventName === 'speechUpdate')
          window.testSpeechUpdate = callback;
        if (method === 'addListener' && value.eventName === 'alertSettingsChanged')
          window.testAlertSettingsChanged = callback;
        if (method === 'addListener' && value.eventName === 'backButton')
          window.testBackButton = callback;
        if (method === 'addListener' && value.eventName === 'appUrlOpen')
          window.testAppUrlOpen = callback;
        if (method === 'addListener' && value.eventName === 'privacyChanged')
          window.testPrivacyChanged = callback;
        if (method === 'addListener' && value.eventName === 'displayChanged')
          window.testDisplayChanged = callback;
        return crypto.randomUUID();
      },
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
  await button(options.signedOut ? 'Sign in' : 'Quick check-in')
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
