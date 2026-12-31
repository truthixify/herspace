import type { Tab, api, PairedDevice } from '../api';
import { confirmSession } from './session';
import { phone } from '../native/runtime';
import { saveSetting } from '../storage';

const channelName = 'herspace-session-change';
const message = 'recheck';

function sessionChannel() {
  try {
    return new BroadcastChannel(channelName);
  } catch {
    return undefined;
  }
}

export function sessionChanged() {
  if (__HERSPACE_DEV__ || phone.installed) return;
  const channel = sessionChannel();
  if (channel) {
    channel.postMessage(message);
    channel.close();
  } else if (saveSetting(channelName, message)) saveSetting(channelName, null);
}

export function onSessionChange(recheck: () => void) {
  const channel = sessionChannel();
  if (channel)
    channel.onmessage = (event) => {
      if (event.data === message) recheck();
    };
  const storage = (event: StorageEvent) => {
    if (event.key === channelName && event.newValue === message) recheck();
  };
  window.addEventListener('storage', storage);
  return () => {
    channel?.close();
    window.removeEventListener('storage', storage);
  };
}

export function webUpdate() {
  if (__HERSPACE_DEV__ || phone.installed) return;
  return /^#update=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(location.hash)?.[1];
}

export function webTab(value = location.hash): Tab | undefined {
  if (__HERSPACE_DEV__ || phone.installed) return;
  switch (value) {
    case '#today':
      return 'Today';
    case '#friend':
      return 'Friend';
    case '#care':
      return 'Care';
    case '#vault':
      return 'Vault';
  }
}

export function setWebTab(tab?: Tab, replace = false) {
  if (__HERSPACE_DEV__ || phone.installed) return;
  const hash = tab ? '#' + tab.toLowerCase() : '';
  if (location.hash === hash || (!location.hash && tab === 'Today')) return;
  const url = '/app' + hash;
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
}

export async function renewSession(
  client: typeof api,
  expires: string,
  signal: AbortSignal,
): Promise<PairedDevice | undefined> {
  const renew = () => client<PairedDevice>('session/refresh', {}, 'POST', {}, signal);
  if (__HERSPACE_DEV__ || phone.installed) return renew();
  const refresh = async () => {
    const current = confirmSession(await client('session', undefined, 'GET', {}, signal));
    if (
      !current.authenticated ||
      current.deviceId !== client.owner?.deviceId ||
      current.scope !== client.owner.scope
    )
      return undefined;
    // A neighbouring window can already have rotated the shared HttpOnly cookie.
    if (current.expiresAt !== expires) return current;
    const next = await renew();
    if (
      next.deviceId !== current.deviceId ||
      next.scope !== current.scope ||
      !(Date.parse(next.expiresAt) > Date.now())
    )
      return undefined;
    return next;
  };
  return navigator.locks
    ? navigator.locks.request('herspace-session-refresh', { signal }, refresh)
    : refresh();
}
