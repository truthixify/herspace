import { identityLink } from '../access/authorization';
import { stopDelivery } from './phoneEffects';
import { LocalNotifications } from '@capacitor/local-notifications';
import { SystemBars, SystemBarsStyle } from '@capacitor/core';
import { App } from '@capacitor/app';
import { SplashScreen } from '@capacitor/splash-screen';
import type { Tab } from '../api';
import { appLink, nativeDevice, phone, type PhoneDisplay } from './runtime';

let reminder: string | undefined;
export function takeReminder() {
  if (phone.suspended || document.hidden) return;
  const marker = reminder;
  reminder = undefined;
  return marker;
}
let queued: Tab | undefined;
let showTab: ((tab: Tab) => void) | undefined;
let goBack: (() => boolean) | undefined;

export function phoneNavigation(back: () => boolean, navigate?: (tab: Tab) => void) {
  if (!phone.installed) return;
  goBack = back;
  showTab = navigate;
  if (queued && navigate && !phone.suspended) {
    navigate(queued);
    queued = undefined;
  }
  return () => {
    if (back === goBack) {
      goBack = undefined;
      showTab = undefined;
    }
  };
}

function openLink(url: string) {
  if (!__HERSPACE_DEV__ && url.startsWith('https://')) return identityLink(url);
  const tab = appLink(url);
  if (!tab) return;
  if (!phone.suspended && showTab && !document.hidden && !document.querySelector('dialog[open]'))
    showTab(tab);
  else queued = tab;
}

export function applyTextScale(value?: { scale?: number } | void) {
  const scale = value?.scale;
  if (!scale || !Number.isFinite(scale) || scale < 0.5 || scale > 5) return;
  const root = document.documentElement;
  // Android WebView already zooms text. Only adjust the layout at its breakpoints.
  root.style.fontSize = phone.platform === 'android' || scale === 1 ? '' : 100 * scale + '%';
  if (scale > 1.15) root.dataset.textSize = scale > 1.4 ? 'large' : 'bigger';
  else delete root.dataset.textSize;
}

function followDisplay() {
  const appearance = window.matchMedia('(prefers-color-scheme: dark)');
  let revision = 0;
  const apply = (display?: PhoneDisplay | void) => {
    const dark = display?.dark ?? appearance.matches;
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    if (phone.platform === 'ios' && display?.tablet)
      document.documentElement.dataset.tablet = 'true';
    applyTextScale(display);
    void SystemBars.setStyle({ style: dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light }).catch(
      () => {},
    );
  };
  const refresh = () => {
    const current = ++revision;
    void nativeDevice
      .paint()
      .then((display) => {
        if (current === revision) apply(display);
      })
      .catch(() => {
        if (current === revision) apply();
      });
  };
  void nativeDevice.addListener('displayChanged', (display) => {
    ++revision;
    apply(display);
  });
  appearance.addEventListener('change', () => {
    apply();
    refresh();
  });
  void App.addListener('resume', refresh);
  apply();
  refresh();
}

export function launchPhone() {
  if (!phone.installed) return;
  const protectedFile = async () => (await import('./drafts')).draftsOnPhone();
  phone.protectedTarget = async () => (await protectedFile()).binding();
  phone.onForget = async (preserve, target) => {
    queued = undefined;
    reminder = undefined;
    const draftFile = await protectedFile();
    await Promise.all([stopDelivery(), preserve ? draftFile.seal() : draftFile.clear(target)]);
  };
  void LocalNotifications.addListener('localNotificationActionPerformed', ({ notification }) => {
    const stamp: unknown = notification.extra?.stamp;
    if (!__HERSPACE_DEV__ && typeof stamp === 'string' && /^[a-f0-9-]{36}$/.test(stamp)) {
      reminder = stamp;
      window.dispatchEvent(new Event('herspace-reminder'));
    } else openLink('herspace://app/today');
  });
  void LocalNotifications.addListener('localNotificationReceived', () => {
    window.dispatchEvent(new Event('herspace-local-received'));
  });
  void nativeDevice.addListener('zoneChanged', () =>
    window.dispatchEvent(new Event('herspace-zone')),
  );
  void nativeDevice.addListener('interrupted', () =>
    window.dispatchEvent(new Event('herspace-interruption')),
  );
  document.documentElement.dataset.platform = phone.platform;
  history.replaceState(null, '', '/app');
  followDisplay();
  void App.addListener('appUrlOpen', ({ url }) => openLink(url));
  void App.getLaunchUrl().then((result) => {
    if (result?.url) openLink(result.url);
  });
  if (phone.platform === 'android') {
    void nativeDevice.addListener('alertSettingsChanged', () => {
      if (!phone.suspended && phone.paired)
        window.dispatchEvent(new Event('herspace-alert-settings'));
    });
    void App.addListener('backButton', () => {
      const dialog =
        document.activeElement?.closest('dialog[open]') ??
        Array.from(document.querySelectorAll('dialog[open]')).at(-1);
      if (dialog) {
        dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
        return;
      }
      if (!goBack?.()) void App.minimizeApp();
    });
  }
  phone.suspended = true;
  void App.addListener('pause', () => {
    phone.suspended = true;
    window.dispatchEvent(new Event('herspace-pause'));
  });
}

export function resumePhone(recheck: boolean) {
  phone.suspended = false;
  if (!__HERSPACE_DEV__) window.dispatchEvent(new Event('herspace-signin'));
  if (recheck) window.dispatchEvent(new Event('herspace-resume'));
  if (!__HERSPACE_DEV__) window.dispatchEvent(new Event('herspace-box'));
  if (queued && showTab && !document.querySelector('dialog[open]')) {
    showTab(queued);
    queued = undefined;
  }
}

let revealing = false;
export function revealPhone() {
  if (!phone.installed || revealing) return;
  revealing = true;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      void SplashScreen.hide({ fadeOutDuration: 120 }).catch(() => {
        revealing = false;
      });
    }),
  );
}
