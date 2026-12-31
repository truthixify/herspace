import { LocalNotifications } from '@capacitor/local-notifications';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { Preferences } from '@capacitor/preferences';
import { Delivery, type DeliveryBridge } from './delivery';
import { deviceCapacity } from '../../../src/domain/reminder-plan';
import { phone, nativeDevice } from './runtime';

const platform: DeliveryBridge = {
  async access(ask) {
    const { display } = await LocalNotifications.checkPermissions();
    const permission =
      ask && display !== 'granted'
        ? (await LocalNotifications.requestPermissions()).display
        : display;
    if (permission === 'granted' && phone.platform === 'android') {
      const settings = await nativeDevice.alertSettings();
      if (!settings.notifications || settings.remindersMuted) return 'denied';
    }
    if (permission === 'granted') return 'granted';
    return permission === 'denied' ? 'denied' : 'unavailable';
  },
  async pending() {
    const { notifications } = await LocalNotifications.getPending();
    let registered: Set<number> | undefined;
    if (phone.platform === 'android' && notifications.length) {
      registered = new Set<number>();
      for (let offset = 0; offset < notifications.length; offset += deviceCapacity) {
        const ids = notifications.slice(offset, offset + deviceCapacity).map((n) => n.id);
        const result = await nativeDevice.pendingAlerts({ ids });
        for (const id of result.ids) registered.add(id);
      }
    }
    return notifications.map((item) => {
      const extra: unknown = item.extra;
      const stamp =
        extra && typeof extra === 'object' && 'stamp' in extra && typeof extra.stamp === 'string'
          ? extra.stamp
          : undefined;
      // Unregistered records can be restored at reboot and still need cancellation.
      return { id: item.id, stamp, registered: registered?.has(item.id) ?? true };
    });
  },
  async remove(ids) {
    await LocalNotifications.cancel({ notifications: ids.map((id) => ({ id })) });
    // Android retains elapsed one-shot records after cancel, even if the alarm never fired.
    if (phone.platform === 'android' && ids.length)
      await LocalNotifications.removeDeliveredNotificationsById({ ids });
  },
  async delivered() {
    const { notifications } = await LocalNotifications.getDeliveredNotifications();
    return notifications.filter((item) => item.tag == null && item.id > 0).map((item) => item.id);
  },
  async clearDelivered(ids) {
    if (ids === undefined) await LocalNotifications.removeAllDeliveredNotifications();
    else if (ids.length) await LocalNotifications.removeDeliveredNotificationsById({ ids });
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
