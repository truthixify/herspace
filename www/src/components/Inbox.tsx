import { LoadingText } from './LoadingText';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Clock3,
  Inbox as Tray,
  SlidersHorizontal,
} from 'lucide-react';
import {
  categories,
  labels,
  type Category,
  type Destination,
  type InboxChoice,
  type InboxItem,
  type InboxPage,
} from '../../../src/domain/inbox';
import type { HistoryItem } from '../../../src/server/history';
import { ApiFailure, errorMessage, useApi, type State } from '../api';
import { readableTime } from '../access/RemovalReceipt';
import { useWrite } from '../hooks/useWrite';
import { requiresAttention } from '../native/attention';
import { usePending } from '../native/drafts';
import { PendingEntries } from '../native/PendingEntries';
import { phone } from '../native/runtime';
import { Sheet } from './Sheet';
import '../styles/inbox.css';

export type FocusedUpdate = { marker: string; revision?: number };
interface Props {
  data: State;
  refresh: () => Promise<void>;
  route: (destination: Destination, entry?: HistoryItem) => void;
  close: () => void;
  target?: FocusedUpdate;
}
const changed = 'This update has changed or expired. Refresh for the latest updates.';
const hidden = () => document.hidden || phone.suspended;
export function Inbox({ data, refresh, route, close, target }: Props) {
  const api = useApi();
  const write = useWrite(data);
  const pending = usePending();
  const attention = requiresAttention(pending);
  const [feed, show] = useState<InboxPage>();
  const [focus, select] = useState(target);
  const [changes, reload] = useState(0);
  const [busy, wait] = useState(false);
  const [loading, read] = useState(true);
  const [message, say] = useState('');
  const [error, report] = useState('');
  const task = useRef(false);
  const alive = useRef(false);
  const generation = useRef(0);
  const update = useCallback(() => reload((n) => n + 1), []);
  useEffect(() => {
    alive.current = true;
    const hide = () => {
      generation.current++;
      show(undefined);
      say('');
      report('');
      read(true);
    };
    const resume = () => {
      if (hidden()) hide();
      else update();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('herspace-pause', hide);
    window.addEventListener('herspace-resume', resume);
    window.addEventListener('online', resume);
    return () => {
      alive.current = false;
      generation.current++;
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('herspace-pause', hide);
      window.removeEventListener('herspace-resume', resume);
      window.removeEventListener('online', resume);
    };
  }, [update]);
  useEffect(() => {
    if (hidden() || busy) return;
    const id = ++generation.current;
    const cancel = new AbortController();
    const current = () => id === generation.current && !cancel.signal.aborted && !hidden();
    read(true);
    async function load() {
      try {
        const item = focus
          ? await api<InboxItem>('inbox/resolve', focus, 'POST', {}, cancel.signal)
          : undefined;
        const batch = await api<InboxPage>('inbox', undefined, 'GET', {}, cancel.signal);
        if (!current()) return;
        if (item) {
          if (
            item.marker !== focus?.marker ||
            (focus.revision !== undefined && item.revision !== focus.revision) ||
            (batch.items.length === batch.total &&
              !batch.items.some((i) => i.marker === item.marker))
          )
            throw new ApiFailure(409, changed);
          batch.items = [item, ...batch.items.filter((i) => i.id !== item.id)];
        }
        report('');
        show(batch);
      } catch (e) {
        if (current()) {
          show(undefined);
          report(e instanceof ApiFailure && e.status === 409 ? changed : errorMessage(e));
        }
      } finally {
        if (current()) read(false);
      }
    }
    void load();
    return () => cancel.abort();
  }, [api, busy, changes, data, focus]);
  useEffect(() => {
    if (!feed?.next || busy) return;
    const time = Date.parse(feed.next) - Date.now();
    const timer = setTimeout(update, Math.max(1000, Math.min(time + 50, 86400000)));
    return () => clearTimeout(timer);
  }, [feed, busy, update]);
  async function perform(operation: (current: () => boolean) => Promise<void>) {
    if (task.current || hidden() || !alive.current) return;
    task.current = true;
    const id = ++generation.current;
    const current = () => id === generation.current && alive.current && !hidden();
    wait(true);
    say('');
    report('');
    try {
      await operation(current);
    } catch (e) {
      if (current()) {
        select(undefined);
        const stale = e instanceof ApiFailure && [404, 409, 410, 412].includes(e.status);
        if (stale) show(undefined);
        say(stale ? changed : errorMessage(e));
        if (stale) await refresh();
      }
    } finally {
      task.current = false;
      if (alive.current) wait(false);
    }
  }
  function act(item: InboxItem, action: InboxChoice) {
    void perform(async (current) => {
      const reply = await write<{ destination?: Destination }>('inbox/' + item.id + '/action', {
        action,
        revision: item.revision,
        ...(action === 'snooze' ? { snoozeMinutes: 15 } : {}),
      });
      if (!current()) return;
      select(undefined);
      if (action !== 'open') {
        say(
          action === 'snooze'
            ? 'Snoozed for 15 minutes. Quiet hours still apply.'
            : action === 'dismiss'
              ? 'Update dismissed.'
              : 'Reminder acknowledged.',
        );
        await refresh();
        return;
      }
      const dest = reply.destination;
      if (!dest) throw new ApiFailure(409, changed);
      let entry: HistoryItem | undefined;
      if (dest.kind === 'log' || dest.kind === 'conversation') {
        entry = await api<HistoryItem>('history/' + dest.kind + '/' + encodeURIComponent(dest.id));
        if (entry.id !== dest.id || entry.kind !== dest.kind || entry.revision !== dest.version)
          throw new ApiFailure(409, changed);
      }
      await refresh();
      if (!current()) return;
      const confirmed = await api<InboxItem>(
        'inbox/resolve',
        { marker: item.marker, revision: item.revision },
        'POST',
      );
      if (confirmed.id !== item.id || confirmed.revision !== item.revision)
        throw new ApiFailure(409, changed);
      if (current()) route(dest, entry);
    });
  }
  function change(category: Category, enabled: boolean, revision: number) {
    void perform(async (current) => {
      const updated = await write<Pick<InboxPage, 'preferences'>>('inbox/preferences', {
        category,
        enabled,
        revision,
      });
      if (!current()) return;
      if (
        updated.preferences?.[category]?.enabled !== enabled ||
        updated.preferences[category].revision !== revision + 1
      )
        throw new ApiFailure(409, changed);
      show(
        (before) =>
          before && {
            ...before,
            preferences: updated.preferences,
            items: enabled
              ? before.items
              : before.items.filter((item) => item.category !== category),
          },
      );
      select(undefined);
      say(labels[category] + (enabled ? ' turned on.' : ' turned off.'));
      await refresh();
    });
  }
  async function more() {
    if (!feed?.after || busy || loading) return;
    const start = ++generation.current;
    read(true);
    try {
      const page = await api<InboxPage>(
        'inbox?' + new URLSearchParams({ cursor: feed.cursor, after: feed.after }),
      );
      if (start !== generation.current || hidden()) return;
      if (page.cursor !== feed.cursor) throw new ApiFailure(409, changed);
      const seen = new Set(feed.items.map((i) => i.id));
      show({ ...page, items: [...feed.items, ...page.items.filter((i) => !seen.has(i.id))] });
    } catch (e) {
      if (start !== generation.current) return;
      if (e instanceof ApiFailure && e.status === 409) {
        say(changed);
        update();
      } else report(errorMessage(e));
    } finally {
      if (start === generation.current) read(false);
    }
  }
  return (
    <Sheet title="Inbox" onClose={close}>
      <div className="inbox form-stack">
        <p className="muted">Updates appear here even when notifications are off.</p>
        {attention && (
          <section className="inbox-attention">
            <h3>Saved on this phone</h3>
            <PendingEntries />
          </section>
        )}
        <div role="status" className="inbox-status">
          {message || (loading && !feed ? <LoadingText>Checking for updates</LoadingText> : '')}
        </div>
        {error && (
          <p role="alert" className="error-note">
            {error}
          </p>
        )}
        {feed?.total === 0 && !attention && (
          <div className="inbox-rest">
            <Tray size={25} aria-hidden="true" />
            <h3>You’re caught up</h3>
            <p>New updates will appear here.</p>
          </div>
        )}
        {feed?.items
          .filter((item) => item.category !== 'period' || data.cycleEnabled)
          .map((item) => (
            <article
              key={item.id + ':' + item.revision}
              className="inbox-entry"
              aria-label={item.title}
            >
              <small>
                {item.openedAt ? 'Opened' : 'New'} ·{' '}
                <time dateTime={item.dueAt}>{readableTime(item.dueAt)}</time>
              </small>
              <h3>{item.title}</h3>
              <div className="inbox-actions">
                <button
                  className="text-btn"
                  disabled={busy || loading}
                  onClick={() => act(item, 'open')}
                >
                  {item.actionLabel}
                  <ArrowUpRight size={16} />
                </button>
                {item.actions.includes('snooze') && (
                  <button
                    className="text-btn"
                    disabled={busy || loading}
                    onClick={() => act(item, 'snooze')}
                  >
                    <Clock3 size={16} />
                    Snooze 15 min
                  </button>
                )}
                {item.actions.includes('acknowledge') && (
                  <button
                    className="text-btn"
                    disabled={busy || loading}
                    onClick={() => act(item, 'acknowledge')}
                  >
                    <Check size={16} />
                    Got it
                  </button>
                )}
                {item.actions.includes('dismiss') && (
                  <button
                    className="text-btn"
                    disabled={busy || loading}
                    onClick={() => act(item, 'dismiss')}
                  >
                    Dismiss
                  </button>
                )}
              </div>
            </article>
          ))}
        {feed?.after && (
          <button className="secondary" disabled={busy || loading} onClick={() => void more()}>
            Show earlier updates
          </button>
        )}
        {feed && (
          <details className="inbox-options">
            <summary>
              <SlidersHorizontal size={18} />
              Update preferences
              <ChevronDown size={18} />
            </summary>
            <p className="muted">
              Choose the updates you want. This won’t give anyone access to your information or turn
              on system notifications. Urgent guidance stays on.
            </p>
            {categories.options.map((key) => {
              const { enabled, revision } = feed.preferences[key];
              return (
                <label key={key}>
                  {labels[key]}
                  <input
                    type="checkbox"
                    checked={enabled}
                    disabled={busy || loading}
                    onChange={(e) => change(key, e.currentTarget.checked, revision)}
                  />
                </label>
              );
            })}
            <p className="muted">
              To schedule reminders or change quiet hours, visit your preferences in Vault.
            </p>
          </details>
        )}
        <button
          className="text-btn"
          disabled={busy || loading}
          onClick={() => {
            select(undefined);
            say('');
            update();
          }}
        >
          Refresh inbox
        </button>
      </div>
    </Sheet>
  );
}
