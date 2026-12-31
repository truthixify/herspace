import { nextScheduleCheck } from './delivery';
import type { TrackingChange } from '../../../src/domain/events';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Smartphone } from 'lucide-react';
import { ApiFailure, useApi, type State } from '../api';
import { Sheet } from '../components/Sheet';
import { delivery, option, changeOption } from './phoneEffects';
import { phone } from './runtime';
import { AndroidAlerts } from './AndroidAlerts';
import { Drafts, updateAccess } from './drafts';

export function PhoneControls({
  open,
  close,
  data,
  pausePeriods,
  trackingChanged,
  paused,
  refresh,
  remote,
}: {
  open: boolean;
  close: () => void;
  data: State;
  pausePeriods: boolean;
  trackingChanged?: TrackingChange;
  paused: boolean;
  remote?: React.ReactNode;
  refresh: () => Promise<void>;
}) {
  const api = useApi();
  const owner = api.owner!;
  const queue = useContext(Drafts);
  const [enabled, setEnabled] = useState(false);
  const [requested, request] = useState(false);
  const wantsReminders = phone.platform === 'android' ? requested : enabled;
  const [taps, setTaps] = useState(false);
  const [busy, wait] = useState(false);
  const [message, say] = useState('');
  const [zone, updateZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const last = useRef('');
  const [coverage, covered] = useState('');
  const [incomplete, recheck] = useState(false);
  const revision = useRef(0);
  const plan = data.reminderSchedule;
  useEffect(() => {
    if (!queue) return;
    let live = true;
    const changed = () => {
      const pair = phone.pairing;
      if (!pair) return;
      void queue.restrict(pair).catch(() => {
        if (live) say('Couldn’t update offline access. Check phone storage and reconnect.');
      });
    };
    phone.onEntryPolicy = changed;
    return () => {
      live = false;
      if (phone.onEntryPolicy === changed) phone.onEntryPolicy = undefined;
    };
  }, [queue]);
  const sync = useCallback(
    async (choice?: boolean) => {
      const ticket = ++revision.current;
      try {
        if (trackingChanged) {
          covered('');
          recheck(true);
          last.current = '';
          if (trackingChanged === 'dates') {
            say('Cycle dates changed. Reconnect to update your period reminders.');
            await delivery.silenceChanged('dates', plan, queue?.periodAlerts(owner.deviceId));
            return;
          }
          say('Tracking changed. Reconnect to check your reminders and offline access.');
          // A full draft file must not restore a previous timeline after a restart.
          await Promise.all([
            phone.pauseOffline(owner),
            queue?.configure(),
            delivery.silenceChanged(trackingChanged, plan, queue?.periodAlerts(owner.deviceId)),
          ]);
          return;
        }
        if (choice !== undefined) await changeOption('phoneReminders', choice);
        const wanted = choice ?? (await option('phoneReminders'));
        if (!phone.paired || ticket !== revision.current) return;
        if (phone.platform === 'android') request(wanted);
        const result = await delivery.sync(
          owner.scope + '|' + owner.deviceId,
          plan,
          wanted,
          choice === true,
          !data.remindersEnabled,
          !data.cycleEnabled || pausePeriods,
          queue?.periodAlerts(owner.deviceId),
        );
        if (!result || !phone.paired || ticket !== revision.current) return;
        const reconciled = result.confirmed && result.revision === plan.revision;
        if (queue) await updateAccess(queue, data, reconciled, () => ticket === revision.current);
        if (ticket !== revision.current) return;
        const active = result.permission === 'granted';
        setEnabled(active);
        recheck(!result.confirmed);
        const format = (instant: string) =>
          new Date(instant).toLocaleString(undefined, {
            dateStyle: 'medium',
            timeStyle: 'short',
            timeZone: plan.timeZone,
          });
        covered(
          active && result.confirmed && !paused && data.remindersEnabled
            ? result.coverage.nextUncovered
              ? 'The first uncovered reminder is at ' +
                format(result.coverage.nextUncovered) +
                ' in ' +
                plan.timeZone +
                '. ' +
                (result.coverage.expected - result.count) +
                ' still to schedule.'
              : 'Schedule checked through ' +
                format(result.coverage.coveredThrough) +
                ' in ' +
                plan.timeZone +
                '.'
            : '',
        );
        say(
          !result.confirmed
            ? 'Only ' +
                result.count +
                ' reminders could be verified. Check system settings and try again. Earlier alerts may still appear.'
            : paused
              ? 'Routine reminders are paused while urgent help is open.'
              : !data.remindersEnabled
                ? 'Your current tracking choices have no routine alerts.'
                : active
                  ? result.count +
                    ' reminders scheduled on this phone.' +
                    (result.limited ? ' Open the app regularly to schedule the rest.' : '')
                  : wanted
                    ? 'Notifications are unavailable. Check settings or see Today.'
                    : 'Phone reminders are off.',
        );
        if (result.awaitingDueSnapshot) return;
        const applied = JSON.stringify([result.revision, result.permission, result.registered]);
        if (last.current !== applied) {
          await api('reminders/applied', {
            revision: result.revision,
            permission: result.permission,
            registered: result.registered,
          });
          last.current = applied;
        }
      } catch (error) {
        if (ticket !== revision.current) return;
        recheck(true);
        covered('');
        if (trackingChanged) {
          say(
            'Couldn’t confirm reminder cancellation or offline access. Check phone storage and reconnect.',
          );
          return;
        }
        if (error instanceof ApiFailure && error.status === 409) {
          void refresh();
          return;
        }
        say('Reconnect to check settings. Reminders are still in Today.');
      }
    },
    [api, owner, plan, paused, refresh, data, queue, pausePeriods, trackingChanged],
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
    const changed = () => void sync();
    window.addEventListener('herspace-alert-settings', changed);
    window.addEventListener('herspace-local-received', changed);
    window.addEventListener('herspace-resume', resume);
    window.addEventListener('herspace-zone', resume);
    return () => {
      window.removeEventListener('herspace-alert-settings', changed);
      window.removeEventListener('herspace-local-received', changed);
      window.removeEventListener('herspace-resume', resume);
      window.removeEventListener('herspace-zone', resume);
    };
  }, [sync, refresh]);
  useEffect(() => {
    if (!enabled || paused || !data.remindersEnabled) return;
    const now = Date.now();
    const next = nextScheduleCheck(plan, now);
    const renew = () => {
      if (document.hidden || !phone.paired) return;
      void sync();
      void refresh();
    };
    const delay = Math.min(12 * 3600000, Math.max(1000, next - now + 10));
    const timer = window.setTimeout(renew, delay);
    return () => window.clearTimeout(timer);
  }, [enabled, paused, data.remindersEnabled, plan, sync, refresh]);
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
  if (!open) return null;
  return (
    <Sheet title="On this phone" onClose={close}>
      <div className="form-stack">
        <h3>Discreet reminders</h3>
        <p>Alerts say “You have a reminder.”</p>
        <p role="status" className="access-note">
          {message}
        </p>
        {coverage && <small>{coverage}</small>}
        {incomplete && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => change(() => sync())}
          >
            Check schedule again
          </button>
        )}
        <button
          className={wantsReminders ? 'secondary' : 'primary'}
          disabled={busy || (paused && !wantsReminders)}
          onClick={() => change(() => sync(!wantsReminders))}
        >
          {wantsReminders ? 'Turn off phone reminders' : 'Allow phone reminders'}
        </button>
        <details className="app-support">
          <summary>How reminders work</summary>
          <p>
            Scheduled reminders work with the app closed. Connect to update them. Your phone can
            delay alerts.
          </p>
        </details>
        {phone.platform === 'android' && (
          <AndroidAlerts wanted={requested} enabled={enabled} refresh={sync} />
        )}
        <p>
          Quiet hours · {data.profile.quiet_hours_start} to {data.profile.quiet_hours_end} in{' '}
          {plan.timeZone}.
        </p>
        {zone && zone !== plan.timeZone && (
          <>
            <p>Use {zone} for upcoming routines on all your devices?</p>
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
        {remote}
        <h3>Gentle taps</h3>
        <p>Taps follow your system and motion settings.</p>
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
  );
}
