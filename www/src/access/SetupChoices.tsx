import { LocalNotifications } from '@capacitor/local-notifications';
import {
  Bell,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Files,
  History,
  MessageCircle,
  Mic,
  AudioLines,
  ShieldCheck,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { State } from '../api';
import { LoadingText } from '../components/LoadingText';
import { Sheet } from '../components/Sheet';
import { nativeDevice, phone } from '../native/runtime';
import { readSetting, saveSetting } from '../storage';
import { canApprove } from './Sharing';
import '../styles/setup-choices.css';

type Choice = State['consents'][number];
const uses = {
  model: MessageCircle,
  voice: AudioLines,
  memory: History,
  box: Files,
  'document-model': FileText,
  'document-memory': BookOpen,
  audit: ShieldCheck,
};
const devices = {
  microphone: {
    icon: Mic,
    title: 'Microphone',
    summary: 'Record a voice message',
    detail: 'Record in Homegirl. Listen before you send, or delete the recording.',
  },
  notifications: {
    icon: Bell,
    title: 'Notifications',
    summary: 'Get reminders on this device',
    detail: 'Allow alerts on this device. Choose your reminders with the bell on Today.',
  },
};
type DeviceChoice = keyof typeof devices;
const skipped = 'herspace-setup-seen';
const remembered = () => new Set((readSetting(skipped) ?? '').split(',').filter(Boolean));
function rememberIntroductions(keys: string[]) {
  const saved = remembered();
  keys.forEach((key) => saved.add(key));
  // Only opaque, non-authorizing presentation markers belong in UI preferences.
  saveSetting(skipped, [...saved].slice(-128).join(','));
}

export function useIntroductions() {
  const [seen, setSeen] = useState(remembered);
  return {
    seen,
    dismiss(keys: string[]) {
      rememberIntroductions(keys);
      setSeen((current) => new Set([...current, ...keys]));
    },
  };
}

export function SetupChoices({
  items,
  review,
  introductions: { seen, dismiss },
}: {
  items: Choice[];
  review: (item: Choice) => void;
  introductions: ReturnType<typeof useIntroductions>;
}) {
  const panel = useRef<HTMLElement>(null);
  const [pending, setPending] = useState<DeviceChoice[]>([]);
  const [selected, select] = useState<DeviceChoice>();
  const [expanded, expand] = useState(false);
  const [message, say] = useState('');
  const [busy, setBusy] = useState(false);
  const asking = useRef(false);
  const voice = items.some((item) => item.purpose === 'voice' && item.enabled);
  useEffect(() => {
    if (!phone.installed) return;
    let cancelled = false;
    const check = async () => {
      const [mic, alerts] = await Promise.all([
        voice && !seen.has('microphone')
          ? nativeDevice.microphoneAccess({ ask: false }).catch(() => undefined)
          : undefined,
        !seen.has('notifications')
          ? LocalNotifications.checkPermissions().catch(() => undefined)
          : undefined,
      ]);
      if (cancelled) return;
      const available: DeviceChoice[] = [];
      if (mic?.state === 'prompt') available.push('microphone');
      if (alerts?.display === 'prompt') available.push('notifications');
      setPending(available);
    };
    void check();
    window.addEventListener('herspace-resume', check);
    return () => {
      cancelled = true;
      window.removeEventListener('herspace-resume', check);
    };
  }, [seen, voice]);
  const choices = (Object.keys(uses) as Choice['purpose'][])
    .map((key) => items.find((row) => row.purpose === key))
    .filter(
      (row): row is Choice & { introduction: string } =>
        !!row?.introduction &&
        !seen.has(row.introduction) &&
        (row.permission === 'undecided' || row.permission === 'review') &&
        canApprove(row, items),
    );
  const visible = pending.filter((key) => !seen.has(key) && (key !== 'microphone' || voice));
  const presented = [...choices.map((row) => row.introduction), ...visible].join(',');
  useEffect(() => {
    if (!presented || !panel.current) return;
    const displayed = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting && !document.hidden && !document.querySelector('dialog[open]')) {
        rememberIntroductions(presented.split(','));
        displayed.disconnect();
      }
    });
    displayed.observe(panel.current);
    return () => displayed.disconnect();
  }, [presented]);
  const device = selected && (selected !== 'microphone' || voice) ? devices[selected] : undefined;
  const skipDevice = (key: DeviceChoice) => {
    dismiss([key]);
    setPending((prior) => prior.filter((current) => current !== key));
    select(undefined);
  };
  const request = async (key: DeviceChoice) => {
    if (asking.current || !visible.includes(key) || document.hidden || phone.suspended) return;
    asking.current = true;
    setBusy(true);
    try {
      const result =
        key === 'microphone'
          ? (await nativeDevice.microphoneAccess({ ask: true })).state
          : (await LocalNotifications.requestPermissions()).display;
      if (result === 'granted') {
        say(
          key === 'microphone'
            ? 'Microphone access allowed.'
            : 'Notifications allowed on this device.',
        );
      } else {
        say(devices[key].title + ' access is off. You can change it in device settings.');
      }
      skipDevice(key);
    } catch {
      say('Couldn’t check this permission. You can try again.');
      select(undefined);
    } finally {
      asking.current = false;
      setBusy(false);
    }
  };
  if (!choices.length && !visible.length && !device && !message) return null;
  const changes = choices.some((item) => item.reviewRequired);
  const collapsible = !changes && choices.length + visible.length > 2;
  const open = !collapsible || expanded;
  return (
    <section className="setup-choices" aria-label="Optional setup" ref={panel}>
      <div className="section-head">
        <h2>
          {collapsible ? (
            <button
              className="setup-expand"
              aria-expanded={expanded}
              type="button"
              onClick={() => expand(!expanded)}
            >
              Optional features <ChevronDown size={18} />
            </button>
          ) : changes ? (
            'Review changes'
          ) : (
            'Optional features'
          )}
        </h2>
        <button
          className="text-btn"
          type="button"
          onClick={() => {
            dismiss([...choices.map((row) => row.introduction), ...visible]);
            say('');
          }}
        >
          {choices.length || visible.length ? 'Not now' : 'Done'}
        </button>
      </div>
      {message && <p role="status">{message}</p>}
      {!open && <p>Choose which features to turn on.</p>}
      {open && !!choices.length && <p>Tap a feature to see what’s shared.</p>}
      {open && (
        <>
          {choices.map((item) => {
            const Icon = uses[item.purpose];
            return (
              <button
                className="setup-option"
                key={item.purpose}
                type="button"
                onClick={() => review(item)}
              >
                <Icon size={20} />
                <span>
                  {item.purpose === 'audit' ? 'Save a file activity log' : item.title}
                  <small>
                    {item.recipient}
                    {item.reviewRequired && ' · Review changes'}
                  </small>
                </span>
                <ChevronRight size={17} />
              </button>
            );
          })}
          {visible.map((key) => {
            const { icon: Icon, title, summary } = devices[key];
            return (
              <button className="setup-option" key={key} type="button" onClick={() => select(key)}>
                <Icon size={20} />
                <span>
                  {title}
                  <small>{summary}</small>
                </span>
                <ChevronRight size={17} />
              </button>
            );
          })}
        </>
      )}
      {selected && device && (
        <Sheet
          title={device.title}
          onClose={() => {
            if (!asking.current) skipDevice(selected);
          }}
        >
          <div className="form-stack">
            <p>{device.detail}</p>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void request(selected)}
            >
              {busy ? <LoadingText>Checking permission</LoadingText> : 'Continue'}
            </button>
            <button
              type="button"
              className="text-btn"
              disabled={busy}
              onClick={() => skipDevice(selected)}
            >
              Not now
            </button>
          </div>
        </Sheet>
      )}
    </section>
  );
}
