import { phone } from '../native/runtime';
import { readSetting } from '../storage';
import { useEffect, useState, useRef } from 'react';
import { useApi, type Safety, type CareEvent, type Reminder } from '../api';
import { TIMING } from '../motion';

function notificationKey(profileId: string) {
  return 'herspace-reminders-' + profileId;
}
function enabled(profileId: string) {
  return (
    !phone.installed &&
    'Notification' in window &&
    Notification.permission === 'granted' &&
    readSetting(notificationKey(profileId)) === 'on'
  );
}

export function useRealtimeEvents(
  profileId: string | undefined,
  refresh: () => Promise<void>,
  pauseReminders: boolean,
  warn: (s: Safety) => void,
  remote = false,
) {
  const api = useApi();
  const preference = api.owner?.deviceId ?? profileId;
  const latest = useRef(warn);
  latest.current = warn;
  const pushing = useRef(remote);
  pushing.current = remote;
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
    if (!profileId || !preference) return;
    setNotifications(enabled(preference));
    setReminder(undefined);
    setMessage('');
    let disconnect: () => void;
    let retry: number | undefined;
    let delay = 1000;
    let stopped = false;
    let reconnecting = false;
    function connect() {
      const opened = () => {
        if (stopped) return;
        setConnected(true);
        delay = 1000;
        if (reconnecting) void refresh();
      };
      const interrupted = () => {
        disconnect();
        if (stopped) return;
        setConnected(false);
        reconnecting = true;
        retry = window.setTimeout(connect, delay);
        delay = Math.min(30000, delay * 2);
      };
      const receive = (data: CareEvent) => {
        if (stopped || data.profileId !== profileId) return;
        if (data.type === 'safety_alert') {
          paused.current = true;
          latest.current(data.safety);
        }
        if (data.type === 'reminder_due' && !paused.current) {
          setReminder(data.reminder);
          if (!pushing.current && document.hidden && enabled(preference!)) {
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
        'safety_read',
        'brief_ready',
        'vault_synced',
      ];
      if (api.owner) {
        const controller = new AbortController();
        disconnect = () => controller.abort();
        async function listen() {
          const response = await api.raw(
            'events?schedule=1',
            undefined,
            'GET',
            {},
            controller.signal,
          );
          if (
            !response.body ||
            !response.headers.get('content-type')?.startsWith('text/event-stream')
          )
            throw new Error('Reconnecting…');
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          opened();
          let tail = '';
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) return;
            const parts = (tail + value).split('\n\n');
            tail = parts.pop()!;
            for (const frame of parts) {
              const raw = frame.split('\n').find((line) => line.startsWith('data: '));
              if (raw) receive(JSON.parse(raw.slice(6)));
            }
          }
        }
        void listen().then(interrupted, interrupted);
      } else {
        const source = new EventSource('/api/events?schedule=1');
        disconnect = () => source.close();
        source.onopen = opened;
        source.onerror = interrupted;
        for (const name of events)
          source.addEventListener(name, (event: MessageEvent<string>) =>
            receive(JSON.parse(event.data)),
          );
      }
    }
    connect();
    const resume = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      stopped = true;
      disconnect();
      clearTimeout(retry);
      setConnected(false);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [api, profileId, preference, refresh]);

  useEffect(() => {
    if (!reminder && !message) return;
    const timeout = window.setTimeout(() => {
      setReminder(undefined);
      setMessage('');
    }, TIMING.notice);
    return () => window.clearTimeout(timeout);
  }, [reminder, message]);

  async function toggleNotifications() {
    if (!preference) return;
    try {
      const next =
        !notifications &&
        'Notification' in window &&
        (await Notification.requestPermission()) === 'granted';
      localStorage.setItem(notificationKey(preference), next ? 'on' : 'off');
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
