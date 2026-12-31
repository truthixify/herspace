import { LocalNotifications } from '@capacitor/local-notifications';
import { phone, nativeDevice, type RemoteEvent } from './runtime';
import { readSetting, saveSetting } from '../storage';
import { webUpdate } from '../access/webSession';

export function supported() {
  if (phone.installed) return phone.remoteAvailable;
  return (
    window.isSecureContext &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}

const key = 'herspace-alert-device';
const match = (registration: ServiceWorkerRegistration) =>
  registration.scope === location.origin + '/app';
const encode = (buffer: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replaceAll('=', '');
const decode = (value: string) =>
  Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) =>
    char.charCodeAt(0),
  );
export async function stopBrowserUpdates(device: string) {
  if (phone.installed || !supported() || readSetting(key) !== device) return;
  const registration = await navigator.serviceWorker.getRegistration('/app');
  if (!registration || !match(registration)) return;
  const subscription = await registration.pushManager.getSubscription();
  if (readSetting(key) !== device) return;
  if (subscription) await subscription.unsubscribe();
  for (const n of await registration.getNotifications()) n.close();
  saveSetting(key, null);
}

export async function permission(ask: boolean) {
  if (!phone.installed) {
    return (
      (ask && Notification.permission === 'default'
        ? await Notification.requestPermission()
        : Notification.permission) === 'granted'
    );
  }
  const result = await LocalNotifications.checkPermissions();
  return (
    result.display === 'granted' ||
    (ask && (await LocalNotifications.requestPermissions()).display === 'granted')
  );
}

export async function registration(device: string, applicationKey: string | null, ask: boolean) {
  if (phone.installed) {
    const { address, muted } = await nativeDevice.remoteAddress();
    if (muted) return;
    if (!address) throw new Error('No confirmed address.');
    return phone.platform === 'ios'
      ? { channel: 'apns', token: address }
      : { channel: 'fcm', fid: address };
  }
  if (!applicationKey) throw new Error('No browser delivery key.');
  const registration = await navigator.serviceWorker.register('/app/push.js', {
    scope: '/app',
    updateViaCache: 'none',
  });
  if (!match(registration)) throw new Error('Check notification scope.');
  const ready = await navigator.serviceWorker.ready;
  if (!match(ready) || ready.active?.scriptURL !== location.origin + '/app/push.js')
    throw new Error('Check the notification handler.');
  let sub = await ready.pushManager.getSubscription();
  const prior = sub?.options.applicationServerKey;
  if (sub && (!prior || encode(prior) !== applicationKey || readSetting(key) !== device)) {
    if (!ask) return;
    if (!(await sub.unsubscribe())) throw new Error('Could not replace previous subscription.');
    sub = null;
  }
  if (!sub && !ask) return;
  if (!saveSetting(key, device)) throw new Error('Browser storage unavailable.');
  sub ??= await ready.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: decode(applicationKey),
  });
  const p256dh = sub.getKey('p256dh'),
    auth = sub.getKey('auth');
  if (!p256dh || !auth) throw new Error('Browser registration is incomplete.');
  return {
    channel: 'web-push',
    endpoint: sub.endpoint,
    p256dh: encode(p256dh),
    auth: encode(auth),
  };
}

export function receiveUpdates(callback: (message: RemoteEvent) => Promise<void>) {
  let active = true;
  if (phone.installed) {
    const subscription = nativeDevice.addListener('remoteUpdate', (data) => {
      if (active) void callback(data);
    });
    return () => {
      active = false;
      void subscription.then((listener) => listener.remove()).catch(() => undefined);
    };
  }
  const follow = async () => {
    const reference = webUpdate();
    if (!reference) return;
    // Reloading during verification must resume the reference without losing the pending tap.
    try {
      await callback({ event: 'opened', reference });
    } finally {
      if (active && webUpdate() === reference)
        history.replaceState(null, '', location.pathname + location.search);
    }
  };
  window.addEventListener('hashchange', follow);
  void follow();
  const worker = navigator.serviceWorker;
  const message = (e: MessageEvent) => {
    if (
      e.origin !== location.origin ||
      !(e.source instanceof ServiceWorker) ||
      e.source.scriptURL !== location.origin + '/app/push.js'
    )
      return;
    const data = e.data;
    if (data && ['opened', 'observed', 'changed'].includes(data.event)) void callback(data);
  };
  worker?.addEventListener('message', message);
  return () => {
    active = false;
    window.removeEventListener('hashchange', follow);
    worker?.removeEventListener('message', message);
  };
}
