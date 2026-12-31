import { LoadingText } from './LoadingText';
import { MessageReview, askAgain, type Message } from './MessageReview';
import { urgentAssessment } from '../../../src/domain/safety-rules';
import { Patterns, type WindowFilter } from './Patterns';
import { PendingTracking, withPendingTracking } from '../native/drafts';
import { useState, useEffect, useLayoutEffect, useContext, useRef } from 'react';
import {
  ArrowLeft,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  List,
  Pencil,
  Trash2,
} from 'lucide-react';
import type { BriefEntry } from './VisitSources';
import { hasObservation } from '../../../src/domain/check-in';
import type { HistoryItem, history } from '../../../src/server/history';
import type { RemovalStatus } from '../../../src/access/removals';
import { ApiFailure, errorMessage, shortDate, useApi, type State, type Safety } from '../api';
import { ReceiptChecker } from '../access/RemovalReceipt';
import { DeleteEntry, entryLabels, entryLabel } from '../access/Removal';
import { localTime } from '../../../src/domain/dates';
import { VersionReview, planned, changeSummary, EstimateBasis } from './TimelineDetails';
import { EntryFacts, Correction, type DraftChanges } from './Correction';
import { Sheet } from './Sheet';
import '../styles/history.css';

type Page = ReturnType<typeof history>;
function Calendar({
  today,
  selected,
  days,
  pick,
  data,
  current,
  add,
  period,
}: {
  data: State;
  current: boolean;
  add: (date: string) => void;
  period: (date: string) => void;
  today: string;
  selected: string;
  days: Page['days'];
  pick: (date: string) => void;
}) {
  const [month, open] = useState(() => (selected || today).slice(0, 7));
  const first = new Date(month + '-01T12:00:00Z');
  const count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const byDay = new Map(days.map((day) => [day.date, day.count]));
  const estimate = current ? data.cycle?.nextPeriodDate : undefined;
  const plan = current ? planned(data.reminderSchedule) : [];
  const dates = new Set(plan.map((row) => row.date));
  const last = [today, days[0]?.date ?? '', plan.at(-1)?.date ?? '', estimate ?? ''].sort().at(-1)!;
  const dayPlan = plan.filter((row) => row.date === selected);
  const available = localTime(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone).date;
  function move(by: number) {
    first.setUTCMonth(first.getUTCMonth() + by);
    open(first.toISOString().slice(0, 7));
    pick('');
  }
  return (
    <div className="history-calendar">
      <div className="section-head">
        <button className="icon-btn" aria-label="Previous month" onClick={() => move(-1)}>
          <ChevronLeft size={18} />
        </button>
        <h3 aria-live="polite">
          {first.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })}
        </h3>
        <button
          className="icon-btn"
          aria-label="Next month"
          disabled={month >= last.slice(0, 7)}
          onClick={() => move(1)}
        >
          <ChevronRight size={18} />
        </button>
      </div>
      <div className="calendar-days">
        {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((day) => (
          <span aria-hidden="true" key={day}>
            {day}
          </span>
        ))}
        {Array.from({ length: count }, (_, i) => {
          const day = i + 1;
          const date = month + '-' + String(day).padStart(2, '0');
          const n = byDay.get(date) ?? 0;
          return (
            <button
              key={date}
              style={i ? undefined : { gridColumnStart: first.getUTCDay() + 1 }}
              data-entry={n > 0 || undefined}
              data-estimate={date === estimate || undefined}
              data-planned={dates.has(date) || undefined}
              aria-description={[
                date === estimate ? 'Estimated period start' : '',
                dates.has(date) ? 'Planned reminder' : '',
                !n && date !== estimate && !dates.has(date) ? 'No information' : '',
              ]
                .filter(Boolean)
                .join('. ')}
              aria-current={date === today ? 'date' : undefined}
              aria-label={shortDate(date, true) + ' · ' + n + (n === 1 ? ' entry' : ' entries')}
              aria-pressed={date === selected}
              onClick={() => pick(selected === date ? '' : date)}
            >
              {day}
              {n > 0 && <small aria-hidden="true" data-count={n} />}
            </button>
          );
        })}
      </div>
      <small className="muted">
        Numbers count matching entries.{' '}
        {estimate && 'A dashed outline marks the estimated period start. '}
        {current && 'A dot marks a planned reminder.'} Blank days have no entries in this view.
      </small>
      {selected && (
        <section className="flow history-effect" aria-label="Selected day">
          <h3>{shortDate(selected, true)}</h3>
          {selected === estimate && <p>Estimated period start. The date can change.</p>}
          {!byDay.has(selected) && <p>No matching observations recorded.</p>}
          {dayPlan.map((row) => (
            <p key={row.id}>
              Planned · {row.label} · {row.time} {data.reminderSchedule.timeZone}
            </p>
          ))}
          {current && selected <= available && (
            <>
              <button className="secondary" onClick={() => add(selected)}>
                Check in for this day
              </button>
              {data.cycleEnabled && (
                <button className="text-btn" onClick={() => period(selected)}>
                  Add a period here
                </button>
              )}
            </>
          )}
          {!current && <p>Past timeline. New entries go in your current one.</p>}
        </section>
      )}
    </div>
  );
}
function Effect({ data, vault }: { data: State; vault: () => void }) {
  const count = data.records.filter((r) => r.outdated).length;
  return (
    <div className="flow history-effect">
      {data.cycle && (
        <>
          <strong>Estimated cycle day {data.cycle.cycleDay}</strong>
          <p>
            Next period estimate · {shortDate(data.cycle.nextPeriodDate, true)}. Based on your
            latest start on {shortDate(data.cycle.lastPeriodStart)} and an estimated{' '}
            {data.cycle.cycleLength}-day cycle.
          </p>
          <EstimateBasis cycle={data.cycle} />
        </>
      )}
      {!data.cycle && data.cycleEnabled && (
        <small>No estimate yet. Add a period start when you know it.</small>
      )}
      <details className="calendar-info">
        <summary>Upcoming reminders</summary>
        <small>
          Plan through{' '}
          {shortDate(
            localTime(new Date(data.reminderSchedule.through), data.reminderSchedule.timeZone).date,
            true,
          )}{' '}
          · {data.reminderSchedule.timeZone}. Delivery depends on your device settings.
        </small>
        {planned(data.reminderSchedule).map((row) => (
          <p key={row.id}>
            {shortDate(row.date)} · {row.time} · {row.label}
          </p>
        ))}
        {!data.reminderSchedule.items.length && <p>No reminders are planned in this window.</p>}
      </details>
      {data.episode?.status === 'active' && (
        <p>
          {data.kicksToday} {data.kicksToday === 1 ? 'movement' : 'movements'} reported today
        </p>
      )}
      {count > 0 && (
        <>
          <p>
            {count} {count === 1 ? 'brief is' : 'briefs are'} out of date. Earlier downloads and Box
            copies haven’t changed.
          </p>
          <button className="text-btn" onClick={vault}>
            Prepare a new brief <ChevronRight size={16} />
          </button>
        </>
      )}
    </div>
  );
}
function briefSource(item: HistoryItem): BriefEntry | undefined {
  const { kind, id, revision, value, localDate: date } = item;
  if (
    (kind === 'log' &&
      'symptoms_json' in value &&
      hasObservation({ ...value, symptoms: value.symptoms_json })) ||
    kind === 'movement' ||
    kind === 'period' ||
    (kind === 'care' && 'completed_at' in value && value.completed_at)
  )
    return { date, ref: { kind, id, revision } };
}

interface Options {
  prepare?: (entry: BriefEntry) => void;
  initialEntry?: HistoryItem;
  initialCalendar?: boolean;
  initialPatterns?: boolean;
  pinned?: string;
  add: (date: string) => void;
  period: (date: string) => void;
  data: State;
  close: () => void;
  vault: () => void;
  refresh: () => Promise<void>;
  warn: (s: Safety) => void;
  warning?: string;
}
export function History({
  initialEntry,
  prepare,
  initialPatterns = false,
  pinned,
  initialCalendar = false,
  data,
  close,
  vault,
  refresh,
  warn,
  warning,
  add,
  period,
}: Options) {
  const api = useApi();
  const pendingContext = useContext(PendingTracking);
  const [calendar, toggle] = useState(initialCalendar);
  const [review, patterns] = useState(initialPatterns);
  const [range, setRange] = useState<WindowFilter>({});
  const [kind, filter] = useState('');
  const [episode, scope] = useState('');
  const [day, select] = useState(initialEntry?.localDate ?? '');
  const [cursor, move] = useState('');
  const [result, set] = useState<{ query: string; page: Page }>();
  const [reading, read] = useState(false);
  const filters = new URLSearchParams({ limit: '20' });
  if (kind) filters.set('kind', kind);
  if (episode) filters.set('episodeId', episode);
  if (day) filters.set('on', day);
  if (cursor) filters.set('cursor', cursor);
  const query = filters.toString();
  const page = result?.query === query ? result.page : undefined;
  const [error, report] = useState('');
  const [version, reload] = useState(0);
  const [item, choose] = useState(initialEntry);
  const [message, inspect] = useState<Message>();
  const [asking, ask] = useState(false);
  const updateMessage = async (id: string) => {
    const row = await api<HistoryItem>('history/conversation/' + id);
    if (row.id !== id || row.kind !== 'conversation' || !row.review)
      throw new Error('Couldn’t check the latest version. Refresh History.');
    choose((current) => (current?.id === id ? row : current));
    await refresh();
  };
  async function submitMessage(id: string, revision: number, text: string) {
    ask(true);
    say('');
    try {
      const turn = await askAgain(api, id, revision, text, false);
      warn(turn.safety);
      await updateMessage(id);
      say('Reply saved with this message.');
    } catch (e) {
      if (e instanceof ApiFailure && e.urgentAction) warn(urgentAssessment(e.urgentAction));
      say(errorMessage(e));
    } finally {
      ask(false);
    }
  }
  const drafts = useRef(new Map<string, DraftChanges>());
  const [changes, describe] = useState<string[]>([]);
  const [editing, edit] = useState(false);
  const [removing, remove] = useState(false);
  const [receipt, show] = useState<RemovalStatus>();
  const [notice, say] = useState('');
  const [unconfirmed, warnStale] = useState(false);
  const [days, counts] = useState<Page['days']>([]);
  const [episodes, remember] = useState<Page['episodes']>([]);
  const pane = useRef<HTMLDivElement>(null);
  const position = useRef<{ id: string; top: number; query: string } | undefined>(undefined);
  const prior = useRef<HTMLButtonElement>(null);
  function clear() {
    move('');
    select('');
    counts([]);
    say('');
  }
  function back() {
    choose(undefined);
    inspect(undefined);
    describe([]);
    edit(false);
    remove(false);
    show(undefined);
    if (position.current?.query !== query) move('');
    reload((n) => n + 1);
  }
  useLayoutEffect(() => {
    const sheet = pane.current?.closest('.sheet-body');
    if (!sheet || sheet.querySelector('.check-warning')) return;
    if (!item && !review && !receipt && position.current) {
      const saved = position.current;
      position.current = undefined;
      if (saved.query === query && prior.current) {
        prior.current.focus({ preventScroll: true });
        sheet.scrollTop = saved.top;
        return;
      }
    }
    sheet.scrollTop = 0;
  }, [item?.id, receipt, editing, removing, cursor, review]);
  useEffect(() => {
    warnStale(false);
    if (!item || removing || editing || receipt) return;
    const { id, kind } = item;
    const controller = new AbortController();
    api<HistoryItem>(
      'history/' + kind + '/' + encodeURIComponent(id),
      undefined,
      'GET',
      {},
      controller.signal,
    )
      .then((row) => {
        if (controller.signal.aborted) return;
        if (
          row.id !== id ||
          row.kind !== kind ||
          row.episodeId !== item.episodeId ||
          row.revision < item.revision ||
          (item.review && !row.review)
        )
          throw new Error('Couldn’t verify this entry.');
        if (row.revision > item.revision) {
          set(undefined);
          say('This entry changed on another device. Showing the saved version.');
          if (day) select(row.localDate);
        }
        choose((saved) =>
          saved?.id === id &&
          saved.revision <= row.revision &&
          (saved.revision < row.revision ||
            saved.review?.stage !== row.review?.stage ||
            saved.reviewStatus !== row.reviewStatus ||
            saved.timer?.changedAt !== row.timer?.changedAt)
            ? row
            : saved,
        );
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (e instanceof ApiFailure && [401, 403, 404, 410].includes(e.status)) {
          drafts.current.delete(id);
          set(undefined);
          position.current = undefined;
          back();
          say('This entry is no longer available. Check your current history.');
        } else warnStale(true);
      });
    return () => controller.abort();
  }, [item?.id, item?.kind, data, api, removing, editing, receipt]);
  useEffect(() => {
    if (item || receipt || review) return;
    const controller = new AbortController();
    report('');
    read(true);
    api<Page>(
      'history?' + query,
      undefined,
      'GET',
      {},
      AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
    )
      .then((value) => {
        if (controller.signal.aborted) return;
        set({ query, page: value });
        counts(value.days);
        remember(value.episodes);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (e instanceof ApiFailure && [401, 403, 404, 410].includes(e.status)) {
          set(undefined);
          counts([]);
          remember([]);
        }
        report(errorMessage(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) read(false);
      });
    return () => controller.abort();
  }, [api, query, version, item, receipt, review, data.syncedAt]);
  const entry = item && prepare && !unconfirmed && !warning && briefSource(item);
  const openVault = () => {
    close();
    vault();
  };
  return (
    <Sheet title="History" onClose={close}>
      <div className="form-stack history-pane" ref={pane}>
        {(asking || notice) && (
          <div className="access-note" role="status">
            <span>{asking ? <LoadingText>Preparing a reply</LoadingText> : notice}</span>
            {changes.map((change, i) => (
              <p key={i}>{change}</p>
            ))}
          </div>
        )}
        {receipt ? (
          <ReceiptChecker initial={{ reference: receipt.id, receipt }} done={back} />
        ) : item ? (
          editing ? (
            <Correction
              key={item.id + ':' + item.revision}
              retained={drafts.current.get(item.id)}
              item={item}
              data={data}
              warn={warn}
              warning={warning}
              cancel={() => edit(false)}
              latest={(value, draft, merge) => {
                drafts.current.set(value.id, draft);
                choose(value);
                edit(merge);
                say(merge ? '' : 'Showing the saved version.');
              }}
              done={(next, state, before) => {
                drafts.current.delete(next.id);
                const updated = withPendingTracking(state, pendingContext);
                describe(changeSummary(withPendingTracking(before, pendingContext), updated));
                if (day) select(next.localDate);
                set(undefined);
                choose(next);
                edit(false);
                say(
                  'Correction saved.' +
                    (updated.cycle ? ' Now on estimated day ' + updated.cycle.cycleDay + '.' : ''),
                );
                void refresh();
              }}
            />
          ) : removing ? (
            <DeleteEntry
              entry={item}
              cancel={() => remove(false)}
              removed={(result) => {
                set(undefined);
                position.current = undefined;
                back();
                show(result);
                say('Entry removed.');
                void refresh();
              }}
            />
          ) : (
            <>
              <button
                className="text-btn rights-back"
                onClick={() => {
                  back();
                  say('');
                }}
              >
                <ArrowLeft size={16} />
                {review
                  ? 'Back to patterns'
                  : initialEntry && day
                    ? 'Other entries on this day'
                    : 'All entries'}
              </button>
              <div>
                <p className="eyebrow">
                  {item.evidence === 'document' ? 'Document' : 'Reported'} · {item.origin}
                </p>
                <h3>
                  {entryLabels[item.kind]} · {shortDate(item.localDate, true)}
                </h3>
              </div>
              {unconfirmed && (
                <div className="access-note" role="status">
                  Showing the last version you opened. Check again when online.
                  <button className="text-btn" onClick={() => void refresh()}>
                    Check again
                  </button>
                </div>
              )}
              <EntryFacts item={item} />
              {item.review && !data.demo && 'transcript' in item.value && (
                <>
                  <button
                    type="button"
                    className="secondary"
                    disabled={asking}
                    onClick={() => {
                      if ('transcript' in item.value)
                        inspect({ ...item.value, review: item.review });
                    }}
                  >
                    Review message
                  </button>
                  {message && (
                    <MessageReview
                      data={data}
                      initial={message}
                      currentReview={item.review}
                      close={() => inspect(undefined)}
                      warn={warn}
                      updated={() => updateMessage(message.id)}
                      ask={(id, revision, text) => void submitMessage(id, revision, text)}
                    />
                  )}
                </>
              )}
              <small>
                Captured{' '}
                {new Date(item.occurredAt).toLocaleString(undefined, {
                  timeZone: item.timeZone,
                  dateStyle: 'medium',
                  timeStyle: 'short',
                })}{' '}
                · {item.timeZone} · Version {item.revision}
              </small>
              <VersionReview key={item.revision} item={item} />
              {prepare && entry && (
                <button
                  className="secondary"
                  onClick={() => {
                    close();
                    prepare(entry);
                  }}
                >
                  Use this entry in a visit brief
                </button>
              )}
              <Effect data={data} vault={openVault} />
              {item.kind === 'report' || item.kind === 'appointment' ? (
                <button className="secondary" onClick={openVault}>
                  Review in Vault
                </button>
              ) : (
                item.kind !== 'conversation' && (
                  <button
                    className="secondary"
                    onClick={() => {
                      edit(true);
                      say('');
                    }}
                  >
                    <Pencil size={17} />
                    {drafts.current.has(item.id) ? 'Resume my changes' : 'Edit entry'}
                  </button>
                )
              )}
              <button
                className="text-btn"
                onClick={() => {
                  remove(true);
                  say('');
                }}
              >
                <Trash2 size={16} />
                Remove entry
              </button>
            </>
          )
        ) : (
          <>
            <div className="segments history-views" aria-label="History view">
              <button
                onClick={() => {
                  patterns(false);
                  toggle(false);
                  select('');
                  move('');
                }}
                aria-pressed={!calendar && !review}
              >
                <List />
                List
              </button>
              <button
                onClick={() => {
                  patterns(false);
                  toggle(true);
                }}
                aria-pressed={calendar && !review}
              >
                <CalendarDays />
                Calendar
              </button>
              <button aria-pressed={review} onClick={() => patterns(true)}>
                Patterns
              </button>
            </div>
            {review ? (
              warning ? (
                <p role="status">Review is paused during an urgent alert.</p>
              ) : (
                <Patterns
                  pinned={pinned}
                  data={data}
                  range={range}
                  filter={setRange}
                  refresh={refresh}
                  open={choose}
                  list={() => {
                    patterns(false);
                    toggle(false);
                    clear();
                  }}
                  add={() => {
                    close();
                    add(data.date);
                  }}
                />
              )
            ) : (
              <>
                <label>
                  Entry type
                  <select
                    value={kind}
                    onChange={(e) => {
                      clear();
                      filter(e.target.value);
                    }}
                  >
                    <option value="">All entries</option>
                    {Object.entries(entryLabels).map(([kind, title]) => (
                      <option key={kind} value={kind}>
                        {title}
                      </option>
                    ))}
                  </select>
                </label>
                {episodes.length > 0 && (
                  <label>
                    Timeline
                    <select
                      value={episode}
                      onChange={(e) => {
                        clear();
                        scope(e.target.value);
                      }}
                    >
                      <option value="">All timelines</option>
                      <option value="cycle">Outside pregnancy tracking</option>
                      {episodes.map((row, i) => (
                        <option value={row.id} key={row.id}>
                          Pregnancy {episodes.length - i} · {shortDate(row.startedAt, true)} ·{' '}
                          {row.status}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {calendar && (
                  <Calendar
                    data={data}
                    current={episode === '' || episode === (data.episodeId ?? 'cycle')}
                    add={add}
                    period={period}
                    today={data.date}
                    selected={day}
                    days={days}
                    pick={(date) => {
                      select(date);
                      move('');
                    }}
                  />
                )}
                {day && (
                  <button
                    className="text-btn"
                    onClick={() => {
                      select('');
                      move('');
                    }}
                  >
                    Clear {shortDate(day, true)} filter
                  </button>
                )}
                {error && (
                  <>
                    <p role="alert">
                      {page && 'Showing the last loaded entries. '}
                      {error}
                    </p>
                    <button className="secondary" onClick={() => reload((n) => n + 1)}>
                      Reload history
                    </button>
                  </>
                )}
                {!page ? (
                  !error && (
                    <p className="muted" role="status">
                      <LoadingText>Finding your entries</LoadingText>
                    </p>
                  )
                ) : page.items.length === 0 ? (
                  <p className="muted" role="status">
                    {day
                      ? 'No entries on this day.'
                      : kind || episode
                        ? 'No entries match these filters.'
                        : 'No check-ins, activities or conversations yet.'}
                  </p>
                ) : (
                  <>
                    <div className="rights-menu" aria-busy={reading}>
                      {page.items.map((row) => (
                        <button
                          key={row.id}
                          ref={position.current?.id === row.id ? prior : undefined}
                          onClick={(event) => {
                            position.current = {
                              id: row.id,
                              top: event.currentTarget.closest('.sheet-body')?.scrollTop ?? 0,
                              query,
                            };
                            choose(row);
                            say('');
                          }}
                        >
                          <span>
                            {entryLabels[row.kind]} · {shortDate(row.localDate, true)}
                            <small>
                              {row.evidence === 'document' ? 'Document' : 'Reported'} ·{' '}
                              {row.kind === 'movement' && 'fetal_kicks' in row.value
                                ? row.value.fetal_kicks + ' logged'
                                : entryLabel(row).slice(0, 72)}
                              {row.revision > 1 ? ' · Updated' : ''}
                            </small>
                          </span>
                          <ChevronRight size={17} />
                        </button>
                      ))}
                    </div>
                    {page.nextCursor && (
                      <button className="secondary" onClick={() => move(page.nextCursor!)}>
                        Older entries
                      </button>
                    )}
                  </>
                )}
                {cursor && (
                  <button className="text-btn" onClick={() => move('')}>
                    Newest entries
                  </button>
                )}
                <Effect data={data} vault={openVault} />
              </>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
