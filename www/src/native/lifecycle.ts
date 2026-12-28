import { stopDelivery } from './phoneEffects';
import { LocalNotifications } from '@capacitor/local-notifications';
import { SystemBars, SystemBarsStyle } from '@capacitor/core';
import { App } from '@capacitor/app';
import { SplashScreen } from '@capacitor/splash-screen';
import type { Tab } from '../api';
import { appLink, nativeDevice, phone } from './runtime';

let queued: Tab | undefined;
let showTab: ((tab: Tab) => void) | undefined;
let goBack: (() => boolean) | undefined;

export function phoneNavigation(back: () => boolean, navigate?: (tab: Tab) => void) {
  if (!phone.installed) return;
  goBack = back;
  showTab = navigate;
  if (queued && navigate) {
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
  const tab = appLink(url);
  if (!tab) return;
  if (showTab && !document.hidden && !document.querySelector('dialog[open]')) showTab(tab);
  else queued = tab;
}

export function paintPhone(dark: boolean) {
  if (!phone.installed) return;
  void Promise.allSettled([
    nativeDevice.paint({ dark }),
    SystemBars.setStyle({ style: dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light }),
  ]);
}

export function launchPhone() {
  if (!phone.installed) return;
  phone.onForget = async () => {
    queued = undefined;
    await stopDelivery();
  };
  void LocalNotifications.addListener('localNotificationActionPerformed', () =>
    openLink('herspace://app/today'),
  );
  void nativeDevice.addListener('zoneChanged', () =>
    window.dispatchEvent(new Event('herspace-zone')),
  );
  void nativeDevice.addListener('interrupted', () =>
    window.dispatchEvent(new Event('herspace-interruption')),
  );
  document.documentElement.dataset.platform = phone.platform;
  history.replaceState(null, '', '/app');
  paintPhone(document.documentElement.dataset.theme === 'dark');
  void App.addListener('appUrlOpen', ({ url }) => openLink(url));
  void App.getLaunchUrl().then((result) => {
    if (result?.url) openLink(result.url);
  });
  if (phone.platform === 'android')
    void App.addListener('backButton', () => {
      const dialog = Array.from(document.querySelectorAll('dialog[open]')).at(-1);
      if (dialog) {
        dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
        return;
      }
      if (!goBack?.()) void App.minimizeApp();
    });
  void App.addListener('pause', () => window.dispatchEvent(new Event('herspace-pause')));
  void App.addListener('appStateChange', ({ isActive }) => {
    if (!isActive) return;
    window.dispatchEvent(new Event('herspace-resume'));
    if (queued && showTab && !document.querySelector('dialog[open]')) {
      showTab(queued);
      queued = undefined;
    }
  });
}

export function revealPhone() {
  if (!phone.installed) return;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => void SplashScreen.hide({ fadeOutDuration: 120 })),
  );
}
