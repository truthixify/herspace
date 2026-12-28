import { readSetting } from '../storage';
import { useEffect, useState, useRef } from 'react';
import type { CareEvent, Reminder } from '../api';
import { TIMING } from '../motion';

function notificationKey(profileId: string) {
  return 'herspace-reminders-' + profileId;
}
function enabled(profileId: string) {
  return (
    'Notification' in window &&
    Notification.permission === 'granted' &&
    readSetting(notificationKey(profileId)) === 'on'
  );
}

export function useRealtimeEvents(
  profileId: string | undefined,
  refresh: () => Promise<void>,
  pauseReminders: boolean,
) {
  const paused = useRef(pauseReminders);
  useEffect(() => {
    paused.current = pauseReminders;
    if (pauseReminders) setReminder(undefined);
  }, [pauseReminders]);
  const [reminder, setReminder] = useState<Reminder>();
  const [connected, setConnected] = useState(false);
  const [notifications, setNotifications] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!profileId) return;
    setNotifications(enabled(profileId));
    setReminder(undefined);
    setMessage('');
    let source: EventSource;
    let retry: number | undefined;
    let delay = 1000;
    let stopped = false;
    let reconnecting = false;
    function connect() {
      source = new EventSource('/api/events?schedule=1');
      source.onopen = () => {
        if (stopped) return;
        setConnected(true);
        delay = 1000;
        if (reconnecting) void refresh();
      };
      source.onerror = () => {
        source.close();
        if (stopped) return;
        setConnected(false);
        reconnecting = true;
        retry = window.setTimeout(connect, delay);
        delay = Math.min(30000, delay * 2);
      };
      const receive = (event: MessageEvent<string>) => {
        const data: CareEvent = JSON.parse(event.data);
        if (stopped || data.profileId !== profileId) return;
        if (data.type === 'reminder_due' && !paused.current) {
          setReminder(data.reminder);
          if (document.hidden && enabled(data.profileId)) {
            try {
              new Notification('HerSpace', {
                body: 'You have a reminder.',
                tag: 'herspace-reminder',
              });
            } catch {
              setMessage('This browser supports in-app reminders only.');
            }
          }
        }
        if (data.type === 'safety_alert' || data.type === 'tracking_changed')
          setReminder(undefined);
        void refresh();
      };
      const events: CareEvent['type'][] = [
        'reminder_due',
        'log_saved',
        'consents_changed',
        'tracking_changed',
        'history_changed',
        'schedule_changed',
        'conversation_saved',
        'safety_alert',
        'brief_ready',
        'vault_synced',
      ];
      for (const name of events) source.addEventListener(name, receive);
    }
    connect();
    const resume = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      stopped = true;
      source.close();
      clearTimeout(retry);
      setConnected(false);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [profileId, refresh]);

  useEffect(() => {
    if (!reminder && !message) return;
    const timeout = window.setTimeout(() => {
      setReminder(undefined);
      setMessage('');
    }, TIMING.notice);
    return () => window.clearTimeout(timeout);
  }, [reminder, message]);

  async function toggleNotifications() {
    if (!profileId) return;
    try {
      const next =
        !notifications &&
        'Notification' in window &&
        (await Notification.requestPermission()) === 'granted';
      localStorage.setItem(notificationKey(profileId), next ? 'on' : 'off');
      setNotifications(next);
      setMessage(
        next
          ? 'Browser reminders are on. Details stay inside the app.'
          : notifications
            ? 'Browser reminders are off.'
            : 'Browser reminders are unavailable. You’ll still see them here.',
      );
    } catch {
      setMessage('This browser supports in-app reminders only.');
    }
  }
  return {
    connected,
    notifications,
    toggleNotifications,
    reminder: reminder?.profile_id === profileId ? reminder : undefined,
    message,
    dismiss: () => {
      setReminder(undefined);
      setMessage('');
    },
  };
}
