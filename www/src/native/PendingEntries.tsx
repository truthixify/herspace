import { LoadingText } from '../components/LoadingText';
import { localTime } from '../../../src/domain/dates';
import { pregnancyLabels, type PregnancyContext } from '../../../src/domain/tracking';
import { fieldName, type Answer } from '../../../src/domain/check-in';
import { useContext, useState } from 'react';
import { CloudOff, RefreshCw } from 'lucide-react';
import { Sheet } from '../components/Sheet';
import { errorMessage, useApi } from '../api';
import type { history } from '../../../src/server/history';
import type { Draft } from './queue';
import { Drafts, RetrySync, usePending } from './drafts';

function details(info: {
  symptoms: string[];
  pregnancy_context?: PregnancyContext | null;
  declined?: Answer[];
  cravings?: string | null;
  pain_level: number | null;
  mood: string | null;
  free_text: string;
  energy_level: number | null;
  hydration_glasses: number | null;
  sleep_hours: number | null;
}) {
  return [
    info.pregnancy_context ? pregnancyLabels[info.pregnancy_context] : '',
    info.mood,
    info.symptoms.map((s) => s.replaceAll('_', ' ')).join(', '),
    info.pain_level != null ? 'Pain ' + info.pain_level + '/10' : '',
    info.energy_level != null ? 'Energy ' + info.energy_level + '/5' : '',
    info.hydration_glasses != null ? info.hydration_glasses + ' glasses' : '',
    info.sleep_hours != null ? info.sleep_hours + ' hours asleep' : '',
    info.cravings ? 'Cravings · ' + info.cravings : '',
    info.declined?.length
      ? 'Prefer not to say · ' + info.declined.map((key) => fieldName[key]).join(', ')
      : '',
    info.free_text,
  ]
    .filter(Boolean)
    .join(' · ');
}

function Comparison({ entry }: { entry: Draft }) {
  const api = useApi();
  const queue = useContext(Drafts);
  const retry = useContext(RetrySync);
  const [when, setOriginal] = useState('');
  const [pending, lock] = useState(false);
  const [saved, show] = useState('');
  const [confirming, confirm] = useState(false);
  const [error, report] = useState('');
  async function compare() {
    report('');
    show('');
    setOriginal('');
    lock(true);
    try {
      const kind = 'fetal_kicks' in entry.payload ? 'movement' : 'log';
      let cursor: string | null = null;
      const date = localTime(new Date(entry.occurredAt), entry.timeZone).date;
      let closed: string | undefined;
      do {
        const page: ReturnType<typeof history> = await api(
          'history?kind=' +
            kind +
            '&limit=50&episodeId=' +
            encodeURIComponent(entry.episodeId ?? 'cycle') +
            (kind === 'movement' ? '&on=' + date : '') +
            (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
        );
        closed = page.episodes.find(
          (row) => row.id === entry.episodeId && row.status === 'ended',
        )?.startedAt;
        const match = page.items.find(
          (i) =>
            i.occurredAt === entry.occurredAt &&
            i.origin === entry.origin &&
            i.episodeId === entry.episodeId,
        );
        if (match && 'symptoms_json' in match.value) {
          const value = match.value;
          show(
            'In history at this time · Version ' +
              match.revision +
              ' · ' +
              (value.fetal_kicks !== null
                ? value.fetal_kicks + ' movement'
                : details({
                    ...value,
                    declined: value.declined_json,
                    symptoms: value.symptoms_json,
                  })),
          );
          return;
        }
        cursor = page.nextCursor;
      } while (cursor);
      if (closed && kind === 'movement')
        setOriginal(localTime(new Date(closed), entry.timeZone).date);
      show(
        'No entry at this time in the original timeline. Check History before entering it again.',
      );
    } catch (e) {
      report(errorMessage(e));
    } finally {
      lock(false);
    }
  }
  async function keep() {
    lock(true);
    try {
      await queue?.keepOriginalMovement(entry.clientEventId);
    } catch (e) {
      report(errorMessage(e));
    } finally {
      lock(false);
    }
  }
  return (
    <>
      <strong>Needs review</strong>
      <p>
        Tracking or the saved entry may have changed. Sync is paused. This copy stays in its
        original timeline.
      </p>
      <button className="secondary" disabled={pending} onClick={compare}>
        Compare with history
      </button>
      {saved && <p role="status">{saved}</p>}
      {when && (
        <>
          <p>
            Timeline started {when}. This movement can only go in that history. It won’t count
            toward a later pregnancy.
          </p>
          <button disabled={pending} className="secondary" onClick={keep}>
            Save in the original history
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {confirming ? (
        <>
          <p>
            Discard this phone’s copy? This cannot be undone. Entries in history will stay there.
          </p>
          <button className="secondary" onClick={() => confirm(false)}>
            Keep pending
          </button>
          <button
            className="text-btn"
            onClick={() =>
              void queue
                ?.discard(entry.clientEventId)
                .then(() => retry?.refresh())
                .catch((e) => report(errorMessage(e)))
            }
          >
            Confirm discard
          </button>
        </>
      ) : (
        <button className="text-btn" disabled={pending} onClick={() => confirm(true)}>
          Discard this copy
        </button>
      )}
    </>
  );
}

export function PendingEntries({ exit = false }: { exit?: boolean }) {
  const [open, show] = useState(false);
  const state = usePending();
  const retry = useContext(RetrySync);
  if (!state || !retry) return null;
  const { status, book } = state;
  if (!book.items.length && status !== 'storage') return null;
  const label =
    book.items.length +
    ' pending · ' +
    {
      ready: 'Saved on this phone',
      syncing: 'Syncing',
      offline: 'Waiting for connection',
      stalled: 'Sync paused',
      review: 'Review needed',
      unverified: 'Save not confirmed',
      storage: 'Check storage',
    }[status];
  const controls = (
    <div className="form-stack">
      {status === 'stalled' && (
        <p role="alert">
          We couldn’t confirm these entries after several attempts. They’re still on this phone.
          Check your connection, then choose Sync now.
        </p>
      )}
      {status === 'unverified' && (
        <p role="alert">
          Your entry is still on this phone. Choose Sync now to verify this device and check the
          same entry. Check History before entering it again.
        </p>
      )}
      {status === 'storage' && (
        <p role="alert">
          Couldn’t update protected storage. Check free space. Unsaved changes may be lost.
        </p>
      )}
      {exit && (
        <strong>
          {label}. Leaving will discard unsynced entries from this phone. Anything already accepted
          stays in History.
        </strong>
      )}
      {status !== 'review' && (
        <button
          type="button"
          className="secondary"
          disabled={status === 'syncing'}
          onClick={() => void retry.sync()}
        >
          <RefreshCw size={16} />
          Sync now
        </button>
      )}
      {book.items.map((entry) => {
        const info = entry.payload;
        return (
          <section className="form-stack access-note" key={entry.clientEventId}>
            <h3>{'fetal_kicks' in info ? 'Movement' : 'Check-in'}</h3>
            <small>
              {new Date(entry.occurredAt).toLocaleString(undefined, {
                timeZone: entry.timeZone,
                dateStyle: 'medium',
                timeStyle: 'short',
              })}{' '}
              · {entry.timeZone}
            </small>
            {'symptoms' in info && (
              <p>
                {info.log_date && 'For ' + info.log_date + ' · '}
                {details(info)}
              </p>
            )}
            {entry.review && <Comparison entry={entry} />}
          </section>
        );
      })}
    </div>
  );
  if (exit) return controls;
  return (
    <div className="pending-strip">
      <button className="text-btn" aria-live="polite" aria-atomic="true" onClick={() => show(true)}>
        <CloudOff size={17} />
        <span>{status === 'syncing' ? <LoadingText>{label}</LoadingText> : label}</span>
      </button>
      {open && (
        <Sheet title="Saved on this phone" onClose={() => show(false)}>
          {controls}
        </Sheet>
      )}
    </div>
  );
}
