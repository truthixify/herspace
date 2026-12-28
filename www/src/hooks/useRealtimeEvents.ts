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
    let disconnect: (() => void) | undefined;
    let retry: number | undefined;
    let watchdog: number | undefined;
    let delay = 1000;
    let stopped = false;
    let generation = 0;
    function stop() {
      generation++;
      clearTimeout(retry);
      clearTimeout(watchdog);
      disconnect?.();
      disconnect = undefined;
      setConnected(false);
    }
    function connect() {
      if (stopped || phone.suspended) return;
      const ticket = ++generation;
      const current = () => !stopped && generation === ticket;
      const opened = () => {
        if (!current()) return;
        setConnected(true);
        delay = 1000;
        void refresh();
      };
      const interrupted = () => {
        if (!current()) return;
        stop();
        retry = window.setTimeout(connect, delay);
        delay = Math.min(30000, delay * 2);
      };
      const heartbeat = () => {
        clearTimeout(watchdog);
        // The service sends a comment every 15 seconds, even when no records change.
        watchdog = window.setTimeout(interrupted, 35000);
      };
      const receive = (data: CareEvent) => {
        if (!current() || data.profileId !== profileId) return;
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
          heartbeat();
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
          const reader = response.body.getReader();
          const decoder = new TextDecoder('utf-8', { fatal: true });
          opened();
          let tail = '';
          while (current()) {
            const { value, done } = await reader.read();
            if (done || !current()) return;
            const parts = (tail + decoder.decode(value, { stream: true }))
              .replaceAll('\r\n', '\n')
              .split('\n\n');
            tail = parts.pop()!;
            if (tail.length > 65536) throw new Error('Incomplete update.');
            if (parts.length) heartbeat();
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
    const reconnect = () => {
      stop();
      if (phone.suspended || stopped) return;
      delay = 1000;
      connect();
    };
    const resume = () => {
      if (document.hidden || phone.suspended) return;
      if (!disconnect) reconnect();
      else void refresh();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', reconnect);
    window.addEventListener('offline', stop);
    window.addEventListener('herspace-pause', stop);
    window.addEventListener('herspace-resume', reconnect);
    return () => {
      stopped = true;
      stop();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', stop);
      window.removeEventListener('herspace-pause', stop);
      window.removeEventListener('herspace-resume', reconnect);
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
