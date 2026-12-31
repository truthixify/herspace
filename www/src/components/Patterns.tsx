import { LoadingText } from './LoadingText';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Pin, PinOff } from 'lucide-react';
import { z } from 'zod';
import type { patterns } from '../../../src/server/patterns';
import type { HistoryItem } from '../../../src/server/history';
import { errorMessage, shortDate, useApi, type State } from '../api';
import { receiptSchema } from '../logReceipt';
import { phone } from '../native/runtime';

type Summary = ReturnType<typeof patterns>;
type Card = Summary['items'][number];
type Source = Card['sources'][number];
export type WindowFilter = { from?: string; to?: string; periodId?: string };
interface Props {
  pinned?: string;
  data: State;
  range: WindowFilter;
  filter: (range: WindowFilter) => void;
  open: (item: HistoryItem) => void;
  list: () => void;
  add: () => void;
  refresh: () => Promise<void>;
}
const saved = z.object({
  id: z.string(),
  decision: z.enum(['pin', 'dismiss', 'restore']),
  receipt: receiptSchema,
});

function sentence(item: Card) {
  const { denominator: total, numerator: yes } = item;
  if (!total) return 'No comparable answers yet.';
  if (item.kind === 'symptom')
    return (
      'You selected this in ' +
      yes +
      ' of ' +
      total +
      ' check-in' +
      (total === 1 ? '' : 's') +
      ' with symptom selections.'
    );
  const no = item.sources.filter((s) => s.report === 'No').length;
  const unsure = item.sources.filter((s) => s.report === 'Unsure').length;
  return (
    'You said this helped in ' +
    yes +
    ' of ' +
    total +
    ' rated session' +
    (total === 1 ? '' : 's') +
    '. ' +
    no +
    ' no · ' +
    unsure +
    ' unsure.'
  );
}
function checked(view: Summary, data: State) {
  if (view.episodeId !== data.episodeId || view.trackingStatus !== data.trackingStatus)
    return false;
  const ids = new Set<string>();
  for (const item of [...view.items, ...view.dismissed]) {
    const yes = item.sources.filter(
      (s) => s.report === (item.kind === 'care' ? 'Yes' : 'Selected'),
    );
    const other = item.sources.filter((s) =>
      ['No', 'Unsure', 'Other selections'].includes(s.report),
    );
    const missing = item.sources.filter(
      (s) => s.report === 'No rating' || s.report === 'No selections',
    ).length;
    if (
      !item.sources.length ||
      ids.has(item.id) ||
      new Set(item.sources.map((s) => s.id)).size !== item.sources.length ||
      item.numerator !== yes.length ||
      item.denominator !== yes.length + other.length ||
      item.missing !== missing ||
      item.exceptions.length !== other.length ||
      other.some((s) => !item.exceptions.includes(s.id)) ||
      item.excluded !== item.sources.length - item.denominator - item.missing ||
      (item.strength === 'repeated' && item.denominator < 2)
    )
      return false;
    ids.add(item.id);
  }
  return true;
}

export function Patterns({ pinned, data, range, filter, open, list, add, refresh }: Props) {
  const api = useApi();
  const params = new URLSearchParams(range).toString();
  const suffix = params ? '?' + params : '';
  const snapshot = JSON.stringify([
    data.profile.id,
    data.syncedAt,
    data.trackingStatus,
    data.episode?.id,
    data.episode?.revision,
    suffix,
  ]);
  const [result, show] = useState<{ snapshot: string; view: Summary }>();
  const view = result?.snapshot === snapshot ? result.view : undefined;
  const [request, reload] = useState(0);
  const [error, report] = useState('');
  const [message, say] = useState('');
  const [pending, wait] = useState(false);
  const [dismissed, showDismissed] = useState(false);
  const [openId, expand] = useState(pinned ?? '');
  const [limit, showMore] = useState(20);
  const attempt = useRef<{ key: string; clientEventId: string; occurredAt: string } | undefined>(
    undefined,
  );
  const busy = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    show(undefined);
    report('');
    api<Summary>('patterns' + suffix, undefined, 'GET', {}, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        if (!checked(next, data))
          throw new Error('The timeline changed. Refresh to compare your entries.');
        show({ snapshot, view: next });
      })
      .catch((e) => {
        if (!controller.signal.aborted) report(errorMessage(e));
      });
    return () => controller.abort();
  }, [api, snapshot, request]);
  function apply(next: WindowFilter) {
    expand('');
    showDismissed(false);
    say('');
    filter(next);
  }
  async function inspect(ref: Pick<Source, 'id' | 'revision' | 'date'>, kind: HistoryItem['kind']) {
    if (busy.current) return;
    busy.current = true;
    wait(true);
    report('');
    try {
      const entry = await api<HistoryItem>('history/' + kind + '/' + encodeURIComponent(ref.id));
      if (
        entry.id !== ref.id ||
        entry.kind !== kind ||
        entry.revision !== ref.revision ||
        entry.localDate !== ref.date ||
        entry.episodeId !== data.episodeId
      )
        throw new Error(
          'This record changed. Review the latest summary and open the source again.',
        );
      open(entry);
    } catch (e) {
      say(errorMessage(e));
      reload((n) => n + 1);
    } finally {
      busy.current = false;
      wait(false);
    }
  }
  async function decide(item: Card, action: 'pin' | 'dismiss' | 'restore') {
    if (busy.current) return;
    busy.current = true;
    wait(true);
    report('');
    say('');
    const key = JSON.stringify([item.id, item.revision, action, suffix]);
    const current =
      attempt.current?.key === key
        ? attempt.current
        : { key, clientEventId: crypto.randomUUID(), occurredAt: new Date().toISOString() };
    attempt.current = current;
    try {
      const response = await api<unknown>(
        'patterns/' + item.id + suffix,
        {
          action,
          clientEventId: current.clientEventId,
          occurredAt: current.occurredAt,
          origin: phone.platform,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          episodeId: data.episodeId,
        },
        'PATCH',
        { 'Idempotency-Key': current.clientEventId, 'If-Match': '"' + item.revision + '"' },
      );
      const parsed = saved.safeParse(response);
      if (
        !parsed.success ||
        parsed.data.id !== item.id ||
        parsed.data.decision !== action ||
        parsed.data.receipt.clientEventId !== current.clientEventId ||
        parsed.data.receipt.entryId !== item.id
      )
        throw new Error('Couldn’t verify your choice. Check the latest list before retrying.');
      attempt.current = undefined;
      say(
        action === 'pin'
          ? 'Pinned in this timeline.'
          : action === 'dismiss'
            ? 'Summary dismissed. Your entries are unchanged.'
            : 'Review preference cleared.',
      );
      if (action !== 'pin') showDismissed(false);
      await refresh();
    } catch (e) {
      say(errorMessage(e));
      reload((n) => n + 1);
    } finally {
      busy.current = false;
      wait(false);
    }
  }
  const items = dismissed
    ? view?.dismissed
    : pinned
      ? view?.items.slice().sort((a, b) => Number(b.id === pinned) - Number(a.id === pinned))
      : view?.items;
  return (
    <section className="form-stack patterns" aria-labelledby="patterns-title">
      <div className="flow">
        <h3 id="patterns-title">Your patterns</h3>
        <p className="muted">
          Only this tracking timeline. Your entries describe what you noticed. They can’t tell us
          what caused it or what will help next time.
        </p>
      </div>
      {view?.blocked ? (
        <p role="status">Summaries are paused. You can still browse your saved entries.</p>
      ) : (
        <>
          <details className="pattern-filter" key={suffix}>
            <summary>{params ? 'Change dates or period' : 'Filter by date or period'}</summary>
            <form
              className="form-stack"
              onSubmit={(e) => {
                e.preventDefault();
                const fd = new FormData(e.currentTarget);
                const from = String(fd.get('from') || ''),
                  to = String(fd.get('to') || ''),
                  periodId = String(fd.get('periodId') || '');
                if (from && to && from > to) {
                  report('Choose an end date on or after the start.');
                  return;
                }
                apply({
                  ...(from ? { from } : {}),
                  ...(to ? { to } : {}),
                  ...(periodId ? { periodId } : {}),
                });
              }}
            >
              <label>
                From
                <input name="from" type="date" defaultValue={range.from} />
              </label>
              <label>
                Through
                <input name="to" type="date" defaultValue={range.to} />
              </label>
              {!!view?.periods.length && (
                <label>
                  Recorded period
                  <select name="periodId" defaultValue={range.periodId}>
                    <option value="">Any recorded day</option>
                    {view.periods.map((p) => (
                      <option key={p.id} value={p.id}>
                        {shortDate(p.date, true)}
                        {p.end ? ' – ' + shortDate(p.end, true) : ' · Start only'}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button className="secondary">Apply dates</button>
            </form>
          </details>
          {params && (
            <button className="text-btn" onClick={() => apply({})}>
              Clear dates
            </button>
          )}
          {view && !!view.dismissed.length && (
            <button className="text-btn" onClick={() => showDismissed(!dismissed)}>
              {dismissed
                ? 'Show current summaries'
                : 'Review dismissed (' + view.dismissed.length + ')'}
            </button>
          )}
          {!view && !error && (
            <p role="status">
              <LoadingText>Checking your entries</LoadingText>
            </p>
          )}
          {items && !items.length && (
            <>
              <p>
                No matching observations to compare. You can log what you notice or browse History.
              </p>
              <button className="secondary" onClick={add}>
                Add a check-in
              </button>
            </>
          )}
          {message && <p role="status">{message}</p>}
          {items?.map((item) => (
            <article className="flow pattern" key={item.id}>
              <p className="eyebrow">
                {item.pinned ? 'Pinned · ' : ''}
                {item.kind === 'care' ? 'Care feedback' : 'Symptom selections'}
              </p>
              <h4>{item.title}</h4>
              {item.from && item.to && (
                <small>
                  {shortDate(item.from, true)}
                  {item.from !== item.to ? ' – ' + shortDate(item.to, true) : ' · One day'}
                </small>
              )}
              <p>{sentence(item)}</p>
              {item.strength === 'once' && (
                <p className="gentle">Recorded once. There’s too little evidence for a pattern.</p>
              )}
              <small>
                {item.missing} unanswered · {item.excluded} excluded
              </small>
              <button
                className="text-btn"
                aria-expanded={openId === item.id}
                onClick={() => {
                  showMore(20);
                  expand(openId === item.id ? '' : item.id);
                }}
              >
                {openId === item.id
                  ? 'Hide entries'
                  : 'Review entries (' + item.sources.length + ')'}
                <ArrowRight size={16} />
              </button>
              {openId === item.id && (
                <div className="flow">
                  <p className="muted">
                    {item.kind === 'care'
                      ? 'Only Yes, No and Unsure count. An unfinished session or a blank rating can’t say whether it helped.'
                      : 'Other selections mean you picked different symptoms. A missing selection can’t tell us how you felt.'}
                  </p>
                  {item.sources.slice(0, limit).map((source) => (
                    <button
                      key={source.id}
                      className="pattern-source"
                      disabled={pending}
                      onClick={() => void inspect(source, source.kind)}
                    >
                      <strong>
                        {shortDate(source.date, true)} · {source.report}
                      </strong>
                      <span>
                        Captured{' '}
                        {new Date(source.occurredAt).toLocaleString(undefined, {
                          dateStyle: 'medium',
                          timeZone: source.timeZone,
                          timeStyle: 'short',
                        })}{' '}
                        · {source.timeZone} · Version {source.revision}
                      </span>
                      {!!source.context && (
                        <span>At the time · {source.context.replaceAll('_', ' ')}</span>
                      )}
                      {!!source.periodIds.length && <span>Recorded period day</span>}
                    </button>
                  ))}
                  {item.sources.length > 20 && (
                    <p role="status">
                      Showing {Math.min(limit, item.sources.length)} of {item.sources.length}{' '}
                      entries
                    </p>
                  )}
                  {item.sources.length > limit && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => showMore((old) => old + 20)}
                    >
                      More entries
                    </button>
                  )}
                  {view?.periods
                    .filter((p) => item.sources.some((s) => s.periodIds.includes(p.id)))
                    .map((period) => (
                      <button
                        className="text-btn"
                        key={period.id}
                        disabled={pending}
                        onClick={() => void inspect(period, 'period')}
                      >
                        Period starting {shortDate(period.date, true)}
                      </button>
                    ))}
                  <p className="muted">
                    Your choice applies to this topic across dates in the current timeline. Pinning
                    keeps it at the top of this list.
                  </p>
                  <div className="section-head">
                    {item.dismissed ? (
                      <button
                        disabled={pending}
                        className="secondary"
                        onClick={() => void decide(item, 'restore')}
                      >
                        Restore summary
                      </button>
                    ) : (
                      <>
                        {item.strength === 'repeated' && (
                          <button
                            className="text-btn"
                            disabled={pending}
                            onClick={() => void decide(item, item.pinned ? 'restore' : 'pin')}
                          >
                            {item.pinned ? <PinOff size={16} /> : <Pin size={16} />}
                            {item.pinned ? 'Unpin' : 'Pin summary'}
                          </button>
                        )}
                        <button
                          className="text-btn"
                          disabled={pending}
                          onClick={() => void decide(item, 'dismiss')}
                        >
                          Dismiss
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </article>
          ))}
        </>
      )}
      {error && (
        <>
          <p role="alert">{error}</p>
          <button
            className="secondary"
            onClick={() => {
              reload((n) => n + 1);
              void refresh();
            }}
          >
            Retry review
          </button>
        </>
      )}
      <button className="text-btn" onClick={list}>
        Browse history
      </button>
    </section>
  );
}
