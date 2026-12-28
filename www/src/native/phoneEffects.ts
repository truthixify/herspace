import { LocalNotifications } from '@capacitor/local-notifications';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { Preferences } from '@capacitor/preferences';
import { Delivery, type DeliveryBridge } from './delivery';
import { phone, nativeDevice } from './runtime';

const platform: DeliveryBridge = {
  async access(ask) {
    const { display } = await LocalNotifications.checkPermissions();
    const permission =
      ask && display !== 'granted'
        ? (await LocalNotifications.requestPermissions()).display
        : display;
    if (permission === 'granted') return 'granted';
    return permission === 'denied' ? 'denied' : 'unavailable';
  },
  async pending() {
    const pending = await LocalNotifications.getPending();
    return pending.notifications.map((item) => {
      const extra: unknown = item.extra;
      const stamp =
        extra && typeof extra === 'object' && 'stamp' in extra && typeof extra.stamp === 'string'
          ? extra.stamp
          : undefined;
      return { id: item.id, stamp };
    });
  },
  async remove(ids) {
    await LocalNotifications.cancel({ notifications: ids.map((id) => ({ id })) });
  },
  async clearDelivered() {
    await LocalNotifications.removeAllDeliveredNotifications();
  },
  async add(notifications) {
    const result = await LocalNotifications.schedule({
      notifications: notifications.map((item) => ({ ...item, isExactNotification: false })),
    });
    const accepted = new Set(result.notifications.map((item) => item.id));
    if (notifications.some((item) => !accepted.has(item.id)))
      throw new Error('Some reminders could not be scheduled.');
  },
  async pulse(kind) {
    if (document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (phone.platform === 'android' && !(await nativeDevice.tactile()).enabled) return;
    if (kind === 'urgent' || kind === 'save')
      await Haptics.notification({
        type: kind === 'urgent' ? NotificationType.Warning : NotificationType.Success,
      });
    else await Haptics.impact({ style: kind === 'start' ? ImpactStyle.Medium : ImpactStyle.Light });
  },
};
export const delivery = new Delivery(phone.installed ? platform : null);
type Option = 'phoneReminders' | 'phoneTaps';
export async function option(key: Option) {
  return (await Preferences.get({ key })).value === 'on';
}
export async function changeOption(key: Option, on: boolean) {
  await Preferences.set({ key, value: on ? 'on' : 'off' });
}
export async function stopDelivery() {
  await Promise.all([
    delivery.reset(),
    ...(phone.installed ? [nativeDevice.stopRemote().catch(() => undefined)] : []),
    Preferences.remove({ key: 'phoneReminders' }),
    Preferences.remove({ key: 'phoneTaps' }),
  ]);
}
