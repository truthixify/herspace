import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, BellRing, Smartphone } from 'lucide-react';
import { ApiFailure, useApi, type State } from '../api';
import { Sheet } from '../components/Sheet';
import { delivery, option, changeOption } from './phoneEffects';
import { phone } from './runtime';

export function PhoneControls({
  data,
  paused,
  refresh,
}: {
  data: State;
  paused: boolean;
  refresh: () => Promise<void>;
}) {
  const api = useApi();
  const owner = api.owner!;
  const [open, show] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [taps, setTaps] = useState(false);
  const [busy, wait] = useState(false);
  const [message, say] = useState('');
  const [zone, updateZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const last = useRef('');
  const revision = useRef(0);
  const plan = data.reminderSchedule;
  const sync = useCallback(
    async (choice?: boolean) => {
      const ticket = ++revision.current;
      try {
        if (choice !== undefined) await changeOption('phoneReminders', choice);
        const wanted = choice ?? (await option('phoneReminders'));
        if (!phone.paired || (ticket !== revision.current && choice === undefined)) return;
        const result = await delivery.sync(
          owner.scope + '|' + owner.deviceId,
          plan,
          wanted,
          choice === true,
          !data.remindersEnabled,
        );
        if (!result || !phone.paired || ticket !== revision.current) return;
        const active = result.permission === 'granted';
        setEnabled(active);
        say(
          paused
            ? 'Routine reminders are paused while urgent help is open.'
            : !data.remindersEnabled
              ? 'Your current tracking choices have no routine alerts.'
              : active
                ? result.count +
                  ' reminders scheduled on this phone.' +
                  (result.limited ? ' Open the app regularly to schedule the rest.' : '')
                : wanted
                  ? 'Notifications are unavailable. Check system settings. You can still see reminders in Today.'
                  : 'Phone reminders are off.',
        );
        const applied = result.revision + '|' + result.permission;
        if (last.current !== applied) {
          await api('reminders/applied', {
            revision: result.revision,
            permission: result.permission,
          });
          last.current = applied;
        }
      } catch (error) {
        if (ticket !== revision.current) return;
        if (error instanceof ApiFailure && error.status === 409) {
          void refresh();
          return;
        }
        say(
          'Couldn’t confirm your reminder settings. Reconnect and try again. You can still check Today.',
        );
      }
    },
    [api, owner, plan, paused, refresh, data.remindersEnabled],
  );

  useEffect(() => {
    delivery.urgent(paused);
    void sync();
    return () => {
      revision.current++;
    };
  }, [paused, sync]);
  useEffect(() => {
    let active = true;
    void option('phoneTaps')
      .then((value) => {
        if (!active) return;
        setTaps(value);
        delivery.setTactile(value);
      })
      .catch(() => say('Couldn’t read device settings.'));
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    const resume = () => {
      updateZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
      void sync();
      void refresh();
    };
    window.addEventListener('herspace-resume', resume);
    window.addEventListener('herspace-zone', resume);
    return () => {
      window.removeEventListener('herspace-resume', resume);
      window.removeEventListener('herspace-zone', resume);
    };
  }, [sync, refresh]);
  async function change(work: () => Promise<void>) {
    if (busy) return;
    wait(true);
    try {
      await work();
    } catch {
      say('Couldn’t change that setting. Try again.');
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="icon-btn"
        aria-label="Phone reminders and haptics"
        onClick={() => show(true)}
      >
        {enabled ? <BellRing size={19} /> : <Bell size={19} />}
      </button>
      {open && (
        <Sheet title="On this phone" onClose={() => show(false)}>
          <div className="form-stack">
            <h3>Discreet reminders</h3>
            <p>
              Alerts say “You have a reminder.” Known reminders can appear with the app closed. New
              changes arrive the next time you connect. Your phone may delay alerts.
            </p>
            <p role="status" className="access-note">
              {message}
            </p>
            <button
              className={enabled ? 'secondary' : 'primary'}
              disabled={busy || (paused && !enabled)}
              onClick={() => change(() => sync(!enabled))}
            >
              {enabled ? 'Turn off phone reminders' : 'Allow phone reminders'}
            </button>
            <p>
              Quiet hours · {data.profile.quiet_hours_start} to {data.profile.quiet_hours_end} in{' '}
              {plan.timeZone}.
            </p>
            {zone && zone !== plan.timeZone && (
              <>
                <p>
                  This phone is in {zone}. Changing your time zone moves upcoming routines for all
                  your devices.
                </p>
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    change(async () => {
                      await api('profile', { timezone: zone }, 'PATCH');
                      await refresh();
                    })
                  }
                >
                  Use this phone’s time zone
                </button>
              </>
            )}
            <h3>Gentle taps</h3>
            <p>
              Feel a cue when you save, record, breathe along or see an urgent alert. System
              settings and reduced motion can silence taps.
            </p>
            <button
              className="secondary"
              disabled={busy}
              aria-pressed={taps}
              onClick={() =>
                change(async () => {
                  await changeOption('phoneTaps', !taps);
                  delivery.setTactile(!taps);
                  setTaps(!taps);
                  if (!taps) delivery.cue('save');
                })
              }
            >
              <Smartphone size={17} />
              {taps ? 'Turn off haptics' : 'Turn on haptics'}
            </button>
          </div>
        </Sheet>
      )}
    </>
  );
}
