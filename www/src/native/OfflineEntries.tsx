import { useEffect, useRef, useState } from 'react';
import { CloudOff, Plus } from 'lucide-react';
import { guidance, strongerGuidance, type Guidance } from '../../../src/domain/safety-rules';
import { Frame } from '../access/Companion';
import { errorMessage, type Safety } from '../api';
import { Urgent } from '../components/Urgent';
import { CheckIn } from '../components/CheckIn';
import { HelpButton, OpenGuidance } from '../components/Sheet';
import { Drafts, OfflineOnly, type EntryData, useLog, usePending } from './drafts';
import { movementAllowed, remaining, type WindowRecord } from './offline';
import { delivery } from './phoneEffects';
import { nativeDevice, phone } from './runtime';
import type { DraftQueue } from './queue';

interface Props {
  queue: DraftQueue;
  access: WindowRecord;
  reconnect: () => void;
}
export function OfflineEntries(props: Props) {
  return (
    <Drafts.Provider value={props.queue}>
      <OfflineOnly.Provider value={true}>
        <Entries {...props} />
      </OfflineOnly.Provider>
    </Drafts.Provider>
  );
}
function Entries({ queue, access, reconnect }: Props) {
  const snapshot = usePending();
  const [checking, open] = useState(false);
  const [unsaved, edit] = useState(false);
  const [busy, wait] = useState(false);
  const [result, say] = useState('');
  const [issue, report] = useState('');
  const [action, setAction] = useState<Guidance | undefined>(
    queue.read().book.alert ? 'general' : undefined,
  );
  const message = action ? guidance[action] : undefined;
  const active = useRef(false);
  const data: EntryData = {
    profile: {
      id: queue.read().book.scope,
      mode: access.episodeId ? 'pregnancy' : 'cycle',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    demo: false,
    episodeId: access.episodeId,
    trackingStatus: access.trackingStatus,
    currentOrRecentPregnancy: access.currentOrRecentPregnancy,
  };
  const save = useLog(data);
  const movement = movementAllowed(access);
  useEffect(() => {
    let live = true;
    let timer: number;
    async function expire() {
      const guard = await nativeDevice.privacy().catch(() => undefined);
      if (!live) return;
      const left = guard?.verified
        ? remaining(queue.read().book, phone.pairing, guard, Date.now())
        : 0;
      if (!left) {
        queue.close();
        reconnect();
      } else timer = window.setTimeout(expire, Math.min(30000, left));
    }
    void expire();
    return () => {
      live = false;
      clearTimeout(timer);
      queue.close();
    };
  }, [queue, reconnect]);
  useEffect(() => {
    if (unsaved || checking || busy) return;
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, [unsaved, checking, busy, reconnect]);
  function warn(safety: Safety) {
    if (safety.level !== 'urgent') return;
    setAction((old) => strongerGuidance(old ?? 'general', safety.guidance ?? 'general'));
    delivery.urgent(true);
    void queue
      .notice(true, queue.read().book.read)
      .catch(() => report('This phone couldn’t save the alert. Keep this screen open.'));
  }
  async function log() {
    if (active.current || !movement) return;
    active.current = true;
    say('');
    report('');
    wait(true);
    try {
      await save({ fetal_kicks: 1 });
      say('Movement saved on this phone. Reconnect to sync.');
    } catch (e) {
      report('Movement unsaved. ' + errorMessage(e));
    } finally {
      active.current = false;
      wait(false);
    }
  }
  const entries = snapshot?.book.items ?? [];
  return (
    <OpenGuidance.Provider value={{ message }}>
      <Frame>
        {message && <Urgent message={message} announce={!checking} />}
        <p className="eyebrow flex">
          <CloudOff size={17} aria-hidden="true" /> Offline
        </p>
        <h1>Save on this phone</h1>
        <p>
          Entry access ends {new Date(access.access.until).toLocaleString()}. Save before then.
          Reconnect to check your timeline and sync.
        </p>
        <button type="button" className="primary" disabled={busy} onClick={() => open(true)}>
          {unsaved ? 'Continue check-in' : 'Quick check-in'}
        </button>
        {movement && (
          <>
            <p>
              If movements slow, stop or change, contact your maternity team immediately. Don’t wait
              to log a count.
            </p>
            <button
              className="secondary"
              disabled={busy}
              onClick={(e) => {
                if (e.detail < 2) void log();
              }}
            >
              <Plus size={18} />
              Log a movement
            </button>
          </>
        )}
        {result && <p role="status">{result}</p>}
        {issue && <p role="alert">{issue}</p>}
        {entries.length > 0 && (
          <details className="account-panel">
            <summary>{entries.length} pending</summary>
            {entries.map((entry) => (
              <p key={entry.clientEventId}>
                {'fetal_kicks' in entry.payload ? 'Movement' : 'Check-in'} ·{' '}
                {new Date(entry.occurredAt).toLocaleString(undefined, { timeZone: entry.timeZone })}{' '}
                · {entry.timeZone}
                {entry.review ? ' · Review when connected' : ''}
              </p>
            ))}
          </details>
        )}
        <button
          className="secondary"
          disabled={busy}
          onClick={() => {
            if (
              !unsaved ||
              window.confirm(
                'Discard the open, unsaved check-in and reconnect? Saved entries will stay on this phone until synced.',
              )
            )
              reconnect();
          }}
        >
          Reconnect and sync
        </button>
        <HelpButton label />
        <CheckIn
          data={data}
          open={checking}
          changed={edit}
          warn={warn}
          warning={message}
          close={() => open(false)}
          refresh={async () => reconnect()}
        />
      </Frame>
    </OpenGuidance.Provider>
  );
}
