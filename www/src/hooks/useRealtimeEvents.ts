import { phone } from '../native/runtime';
import type { TrackingChange } from '../../../src/domain/events';
import { readSetting } from '../storage';
import { useEffect, useState, useRef } from 'react';
import { useApi, type Safety, type CareEvent, type Reminder, type State } from '../api';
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

type Delivery = Pick<Reminder, 'profile_id' | 'id' | 'kind' | 'delivered_at' | 'due_at'>;
function currentReminder(space: State | undefined, stamp?: Delivery) {
  if (
    !space?.remindersEnabled ||
    space.safetyNotice ||
    !stamp ||
    stamp.profile_id !== space.profile.id
  )
    return;
  return space.reminders.find(
    (item) =>
      item.id === stamp.id &&
      item.kind === stamp.kind &&
      item.profile_id === stamp.profile_id &&
      item.status === 'delivered' &&
      item.delivered_at === stamp.delivered_at &&
      item.due_at === stamp.due_at &&
      (item.kind !== 'period_upcoming' || space.cycleEnabled),
  );
}

export function useRealtimeEvents(
  space: State | undefined,
  refresh: () => Promise<void>,
  pauseReminders: boolean,
  warn: (s: Safety) => void,
  invalidateTracking: (profileId: string, withdraw: TrackingChange) => void,
  remote = false,
) {
  const api = useApi();
  const profileId = space?.profile.id;
  const snapshot = useRef(space?.reminderSchedule);
  snapshot.current = space?.reminderSchedule;
  const tracking = useRef(space?.trackingRevision);
  tracking.current = space?.trackingRevision;
  const forecast = useRef(space?.calendarStamp);
  forecast.current = space?.cycle ? space.calendarStamp : undefined;
  const waiting = useRef<{ stamp: Delivery; previous?: State['reminderSchedule'] } | undefined>(
    undefined,
  );
  const shown = useRef<{ stamp: Delivery; notification: Notification } | undefined>(undefined);
  const preference = api.owner?.deviceId ?? profileId;
  const latest = useRef(warn);
  latest.current = warn;
  const pushing = useRef(remote);
  pushing.current = remote;
  const paused = useRef(pauseReminders);
  const [notice, setReminder] = useState<Delivery>();
  const reminder = pauseReminders ? undefined : currentReminder(space, notice);
  const [connected, setConnected] = useState(false);
  const [notifications, setNotifications] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    paused.current = pauseReminders;
    if (notice && !reminder) setReminder(undefined);
    if (shown.current && (pauseReminders || !currentReminder(space, shown.current.stamp))) {
      shown.current.notification.close();
      shown.current = undefined;
    }
    // Events can arrive after another device changes tracking. Only show the matching delivery from a fresh, eligible snapshot.
    const pending = waiting.current;
    if (!pending || pending.previous === space?.reminderSchedule) return;
    waiting.current = undefined;
    if (pauseReminders || !preference || !currentReminder(space, pending.stamp)) return;
    setReminder(pending.stamp);
    if (!pushing.current && document.hidden && enabled(preference)) {
      try {
        shown.current = {
          stamp: pending.stamp,
          notification: new Notification('HerSpace', {
            body: 'You have a reminder.',
            tag: 'herspace-reminder',
          }),
        };
      } catch {
        setMessage('This browser supports in-app reminders only.');
      }
    }
  }, [space, preference, pauseReminders, notice, reminder]);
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
    function canConnect() {
      if (stopped || phone.suspended) return false;
      if (!api.owner || phone.installed) return true;
      if (document.hidden) return !pushing.current && enabled(preference!);
      return !document.documentElement.hasAttribute('data-private-cover');
    }
    function connect() {
      if (!canConnect()) return;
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
        if (!canConnect()) return;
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
        const datesChanged =
          data.type === 'history_changed' && data.datesChanged && forecast.current;
        if (datesChanged) invalidateTracking(data.profileId, 'dates');
        if (data.type === 'tracking_changed')
          invalidateTracking(data.profileId, data.withdraw ?? 'all');
        if (data.type === 'safety_alert') {
          paused.current = true;
          latest.current(data.safety);
        }
        if (data.type === 'reminder_due' && !paused.current) {
          const { id, kind, due_at, delivered_at, profile_id } = data.reminder;
          waiting.current = {
            stamp: { id, kind, due_at, delivered_at, profile_id },
            previous: snapshot.current,
          };
        }
        if (data.type === 'safety_alert' || data.type === 'tracking_changed') {
          waiting.current = undefined;
          shown.current?.notification.close();
          shown.current = undefined;
          setReminder(undefined);
        } else if (datesChanged) {
          if (waiting.current?.stamp.kind === 'period_upcoming') waiting.current = undefined;
          if (shown.current?.stamp.kind === 'period_upcoming') {
            shown.current.notification.close();
            shown.current = undefined;
          }
          setReminder((item) => (item?.kind === 'period_upcoming' ? undefined : item));
        }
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
            'events?schedule=1&tracking=1&calendar=1',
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
          let first = true;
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
              if (first) {
                first = false;
                // A pause can arrive while the app is asleep and the next journal read can fail.
                const head = /^: connected (\d+)(?: ([\w-]{43}))?$/.exec(frame);
                if (head && profileId && Number(head[1]) > (tracking.current ?? 0))
                  invalidateTracking(profileId, 'all');
                else if (head?.[2] && profileId && forecast.current && forecast.current !== head[2])
                  invalidateTracking(profileId, 'dates');
                opened();
              }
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
      if (!canConnect()) return stop();
      if (document.hidden) return;
      if (!disconnect) reconnect();
      else void refresh();
    };
    const interrupt = () => {
      // A microphone interruption alone must not disconnect consent and safety updates.
      if (document.hidden || document.documentElement.hasAttribute('data-private-cover')) stop();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', reconnect);
    window.addEventListener('offline', stop);
    window.addEventListener('pagehide', stop);
    if (!phone.installed) window.addEventListener('herspace-interruption', interrupt);
    if (phone.installed) window.addEventListener('herspace-pause', stop);
    window.addEventListener('herspace-resume', reconnect);
    return () => {
      stopped = true;
      waiting.current = undefined;
      shown.current?.notification.close();
      shown.current = undefined;
      stop();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', stop);
      window.removeEventListener('pagehide', stop);
      if (!phone.installed) window.removeEventListener('herspace-interruption', interrupt);
      window.removeEventListener('herspace-pause', stop);
      window.removeEventListener('herspace-resume', reconnect);
    };
  }, [api, profileId, preference, refresh, invalidateTracking]);

  useEffect(() => {
    if (!notice && !message) return;
    const timeout = window.setTimeout(() => {
      setReminder(undefined);
      setMessage('');
    }, TIMING.notice);
    return () => window.clearTimeout(timeout);
  }, [notice, message]);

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
    reminder,
    message,
    dismiss: () => {
      setReminder(undefined);
      setMessage('');
    },
  };
}
