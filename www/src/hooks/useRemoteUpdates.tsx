import { LoadingText } from '../components/LoadingText';
import { useEffect, useCallback, useRef, useState } from 'react';
import { z } from 'zod';
import { takeReminder } from '../native/lifecycle';
import { useApi } from '../api';
import { phone, nativeDevice, type RemoteEvent } from '../native/runtime';
import {
  permission,
  receiveUpdates,
  registration,
  stopBrowserUpdates,
  supported,
} from '../native/remote';

const settings = z.strictObject({
  channel: z.enum(['web-push', 'apns', 'fcm']),
  applicationKey: z.string().nullable(),
  version: z.int().nonnegative(),
  status: z.enum(['enabled', 'off', 'lost']),
  configured: z.boolean(),
  registeredAt: z.iso.datetime().nullable(),
});
type Options = z.infer<typeof settings>;
export function useRemoteUpdates(refresh: () => Promise<void>, paused: boolean) {
  const api = useApi();
  const device = __HERSPACE_DEV__ ? undefined : api.owner?.deviceId;
  const [state, setState] = useState<Options>();
  const [message, say] = useState('');
  const [opening, opened] = useState('');
  const [target, focus] = useState<{ marker: string; revision?: number }>();
  const [busy, wait] = useState(false);
  const running = useRef(false);
  const mounted = useRef(false);
  const latest = useRef<Options | undefined>(undefined);
  const path = 'devices/' + device + '/delivery';
  const stop = useCallback(async () => {
    if (phone.installed) await nativeDevice.stopRemote();
    else if (device) await stopBrowserUpdates(device);
  }, [device]);

  const check = useCallback(
    async (choice?: boolean) => {
      if (!device || running.current || phone.suspended || document.hidden) return;
      running.current = true;
      wait(true);
      const remember = (value: unknown) => {
        const current = settings.parse(value);
        if (!mounted.current) throw new Error('Account changed.');
        latest.current = current;
        setState(current);
        return current;
      };
      try {
        const current =
          choice === undefined || !latest.current ? remember(await api(path)) : latest.current;
        const enabled = current.status === 'enabled';
        if (!enabled && choice !== true) {
          if (current.status === 'lost') await stop();
          say(
            current.status === 'lost'
              ? 'This registration stopped working. Turn updates on again.'
              : '',
          );
          return;
        }
        const remove = async () => {
          if (enabled) remember(await api(path, { version: current.version }, 'DELETE'));
          await stop();
        };
        if (choice === false) {
          await remove();
          say('Remote updates are off here.');
          return;
        }
        if (!supported() || !(await permission(choice === true))) {
          if (enabled) await remove();
          say('Check notification permission in system settings. Updates still appear in Today.');
          return;
        }
        if (!current.configured) {
          say('The delivery service is unavailable. Check Today for updates.');
          return;
        }
        const target = await registration(device, current.applicationKey, choice === true);
        if (!mounted.current || phone.suspended) return;
        if (!target) {
          await remove();
          say(
            'This channel is muted or needs a new registration. Check system settings and try again.',
          );
          return;
        }
        remember(await api(path, { version: current.version, registration: target }, 'PUT'));
        say('');
      } catch {
        if (choice === true && !latest.current?.registeredAt) await stop().catch(() => undefined);
        if (mounted.current) {
          latest.current = undefined;
          say(
            'Couldn’t confirm remote updates. Check your connection and try again. Earlier alerts may still arrive.',
          );
        }
      } finally {
        running.current = false;
        if (mounted.current) wait(false);
      }
    },
    [api, device, path, stop],
  );
  useEffect(() => {
    if (!device) return;
    mounted.current = true;
    let active = true;
    let latestOpening = 0;
    let queued: RemoteEvent | undefined;
    const receive = async (update: RemoteEvent) => {
      if (phone.suspended || document.hidden) {
        if (!queued || update.event === 'opened') queued = update;
        return;
      }
      if (update.event === 'changed') {
        void check();
        return;
      }
      const opening = update.event === 'opened' ? ++latestOpening : undefined;
      try {
        const result =
          update.reference && /^[0-9a-f-]{36}$/.test(update.reference)
            ? await api<{ current: boolean; marker?: string; revision?: number }>(
                path,
                { reference: update.reference, event: update.event },
                'POST',
              )
            : undefined;
        if (!active || (opening !== undefined && opening !== latestOpening)) return;
        await refresh();
        if (active && opening === latestOpening) {
          if (result?.current && result.marker && result.revision) {
            opened('');
            focus({ marker: result.marker, revision: result.revision });
          } else {
            focus(undefined);
            opened('This alert has changed or expired. Check Today for current updates.');
          }
        }
      } catch {
        if (active && opening === latestOpening) {
          focus(undefined);
          opened('Reconnect to check this update.');
        }
      }
    };
    const local = () => {
      const marker = takeReminder();
      if (marker && active) {
        latestOpening++;
        opened('');
        focus({ marker });
        void refresh();
      }
    };
    const resume = () => {
      if (phone.suspended || document.hidden) return;
      local();
      void check();
      if (queued) {
        const update = queued;
        queued = undefined;
        void receive(update);
      }
    };
    const unsubscribe = receiveUpdates(receive);
    resume();
    window.addEventListener('herspace-reminder', local);
    window.addEventListener('online', resume);
    window.addEventListener('herspace-resume', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      active = false;
      mounted.current = false;
      unsubscribe();
      window.removeEventListener('herspace-reminder', local);
      window.removeEventListener('online', resume);
      window.removeEventListener('herspace-resume', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [device, path, api, refresh, check]);
  const enabled = state?.status === 'enabled';
  const available = state?.configured && supported();
  const label =
    phone.platform === 'ios'
      ? 'Apple'
      : phone.platform === 'android'
        ? 'Google'
        : 'your browser’s push service';
  const controls = device && (
    <>
      <h3>Remote updates</h3>
      <p>
        Get new alerts when HerSpace is closed. {label} receives a device registration and a private
        reference. Alerts say “You have an update in HerSpace.” Delivery can be delayed.
      </p>
      <p className="access-note" role="status">
        {message ||
          (enabled ? (
            'Registered on this device.'
          ) : !state ? (
            <LoadingText>Checking delivery</LoadingText>
          ) : available ? (
            'Remote updates are off.'
          ) : (
            'Remote updates aren’t available here. Check Today when you reconnect.'
          ))}
      </p>
      {(enabled || available) && (
        <button
          type="button"
          className="secondary"
          disabled={busy || (paused && !enabled)}
          onClick={() => void check(!enabled)}
        >
          {enabled ? 'Turn off remote updates' : 'Allow remote updates'}
        </button>
      )}
      {message && (
        <button type="button" className="text-btn" disabled={busy} onClick={() => void check()}>
          Check remote updates again
        </button>
      )}
    </>
  );
  return {
    controls,
    enabled,
    opening,
    target,
    consume: () => focus(undefined),
    dismiss: () => opened(''),
  };
}
