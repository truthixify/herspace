import { processing } from '../logReceipt';
import { periodSafety } from '../../../src/domain/period';
import { localTime } from '../../../src/domain/dates';
import { EstimateBasis } from '../components/TimelineDetails';
import type { HistoryItem } from '../../../src/server/history';
import { History } from '../components/History';
import { timeLabel } from '../access/Account';
import { useWrite } from '../hooks/useWrite';
import { useState, type FormEvent, type ReactNode } from 'react';
import {
  ArrowRight,
  Check,
  ChevronRight,
  Clock3,
  Droplets,
  Mic,
  Plus,
  Timer,
  CalendarDays,
  Inbox,
  Leaf,
} from 'lucide-react';
import { errorMessage, shortDate, type State, type Activity, type Safety } from '../api';
import { CycleRing } from '../components/CycleRing';
import { Sheet } from '../components/Sheet';
import { Sprig } from '../components/Botanical';

interface Props {
  source?: HistoryItem | null | 'calendar';
  patterns: boolean;
  inbox?: () => void;
  pinned?: string;
  data: State;
  connected: boolean;
  warn: (s: Safety) => void;
  warning?: string;
  alert?: ReactNode;
  checkIn: (date?: string) => void;
  draft: boolean;
  refresh: () => Promise<void>;
  talk: () => void;
  care: (activity?: Activity) => void;
  vault: () => void;
  appointment: (id: string) => void;
}
export function TodayScreen({
  source,
  patterns,
  pinned,
  inbox,
  data,
  connected,
  warn,
  warning,
  refresh,
  talk,
  care,
  vault,
  appointment,
  alert,
  checkIn,
  draft,
}: Props) {
  const write = useWrite(data);
  const [periodDay, selectPeriod] = useState<string>();
  const localDate = localTime(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone).date;
  const [dialog, setDialog] = useState<'dates' | 'history' | undefined>(
    patterns || source !== undefined ? 'history' : undefined,
  );
  const [initialSource, resetSource] = useState(source ?? undefined);
  const [initialPatterns, selectPatterns] = useState(patterns);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { profile, cycle, pregnancy } = data;
  const reminder = data.reminders[0];
  const memory = data.consents.find((choice) => choice.purpose === 'memory')?.latestJob;
  const progress =
    memory?.kind === 'memory-write' && memory.currentGrant ? processing(memory.stage) : '';
  const log = data.todayLog;
  const observed = log
    ? [
        log.pain_level != null ? 'Pain ' + log.pain_level + '/10' : '',
        log.energy_level != null ? 'Energy ' + log.energy_level + '/5' : '',
        log.sleep_hours != null ? log.sleep_hours + ' h sleep' : '',
        log.hydration_glasses != null ? log.hydration_glasses + ' glasses' : '',
        log.symptoms_json.map((s) => s.replaceAll('_', ' ')).join(', '),
        log.cravings ? 'Cravings recorded' : '',
        log.free_text ? 'Note recorded' : '',
        log.declined_json?.length ? 'Preferences recorded' : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const ongoing =
    data.activeCare?.eligible && data.suggestions.length
      ? data.care.find((a) => a.id === data.activeCare?.session.activity_id)
      : null;
  const activity = ongoing || data.suggestions[0];
  const hour = Number(data.time.slice(0, 2));
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const date = new Date(data.date + 'T12:00:00Z').toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
  async function submit(path: string, body: object) {
    setBusy(true);
    setError('');
    try {
      await write(path, body);
      await refresh();
      setDialog(undefined);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  function assessPeriod(element: HTMLFormElement) {
    const form = new FormData(element);
    warn(
      periodSafety(
        String(form.get('flow') ?? ''),
        String(form.get('periodNotes') ?? ''),
        data.currentOrRecentPregnancy,
      ),
    );
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    assessPeriod(event.currentTarget);
    const form = new FormData(event.currentTarget);
    void submit('periods', {
      start_date: form.get('date'),
      end_date: form.get('end') || null,
      flow_intensity: form.get('flow'),
      notes: form.get('periodNotes'),
    });
  }
  const close = () => {
    resetSource(undefined);
    setDialog(undefined);
    setError('');
    selectPeriod(undefined);
  };
  const ReminderIcon = reminder?.kind === 'hydration' ? Droplets : Leaf;
  return (
    <div className="today">
      <div className="welcome">
        <p className="eyebrow">{date}</p>
        <h1>
          {greeting}
          {!profile.display_name || (__HERSPACE_DEV__ && profile.display_name === 'Friend') ? (
            '.'
          ) : (
            <>
              , <em>{profile.display_name}.</em>
            </>
          )}
        </h1>
      </div>
      {alert ?? (
        <div className="ring-stage">
          <CycleRing
            data={data}
            open={() => {
              selectPeriod(undefined);
              if (data.trackingPrompt) vault();
              else setDialog('dates');
            }}
          />
        </div>
      )}
      <div className="action-pair">
        <button type="button" className="primary" onClick={() => checkIn()}>
          <Plus size={19} />
          {draft ? 'Resume check-in' : 'Quick check-in'}
        </button>
        <button type="button" className="secondary" onClick={talk}>
          <Mic size={18} />
          Talk to HerSpace
        </button>
      </div>
      {!data.demo && (
        <div className="today-progress">
          <div className="today-status" role="status">
            {data.todayLog && (
              <span>
                <Check size={15} />
                Check-in saved{data.todayLog.mood ? ' · ' + data.todayLog.mood : ''}
              </span>
            )}
            {progress && <small>{progress}</small>}
            {observed && <small className="today-observations">{observed}</small>}
            <small>
              {!connected ? 'Reconnecting · ' : ''}Last sync {timeLabel(data.syncedAt)}
            </small>
          </div>
          <div className="today-links">
            {inbox && (
              <button type="button" className="text-btn history-link" onClick={inbox}>
                <Inbox size={17} />
                Inbox
              </button>
            )}
            <button
              className="text-btn history-link"
              onClick={() => {
                selectPatterns(false);
                setDialog('history');
              }}
            >
              <CalendarDays size={17} />
              History {!inbox && <ChevronRight size={15} />}
            </button>
          </div>
        </div>
      )}
      {dialog === 'history' && (
        <History
          initialCalendar={initialSource === 'calendar'}
          initialEntry={initialSource === 'calendar' ? undefined : initialSource}
          initialPatterns={initialPatterns}
          pinned={initialPatterns ? pinned : undefined}
          add={(day) => {
            if (draft) {
              checkIn();
              return;
            }
            checkIn(day);
          }}
          period={(day) => {
            selectPeriod(day);
            setDialog('dates');
          }}
          data={data}
          close={close}
          warning={warning}
          warn={warn}
          refresh={refresh}
          vault={vault}
        />
      )}
      {draft && <p role="status">Check-in unsaved. Resume before leaving this page.</p>}
      {!alert &&
        (reminder ? (
          <article className="nudge" aria-label="Current reminder">
            <ReminderIcon size={23} className="nudge-symbol" />
            <div>
              <h2>{reminder.title}</h2>
              <p>{reminder.message}</p>
              {data.reminderVisits?.[reminder.id] && (
                <button
                  className="text-btn"
                  onClick={() => appointment(data.reminderVisits[reminder.id]!)}
                >
                  Open checklist
                </button>
              )}
            </div>
            <div className="nudge-controls">
              <button
                type="button"
                title="Snooze for 30 minutes"
                aria-label="Snooze for 30 minutes"
                className="icon-btn"
                disabled={busy}
                onClick={() =>
                  submit('reminders/' + encodeURIComponent(reminder.id) + '/ack', {
                    snoozeMinutes: 30,
                  })
                }
              >
                <Clock3 size={18} />
              </button>
              <button
                type="button"
                title="Mark as done"
                aria-label="Mark as done"
                className="icon-btn"
                disabled={busy}
                onClick={() => submit('reminders/' + encodeURIComponent(reminder.id) + '/ack', {})}
              >
                <Check size={19} />
              </button>
            </div>
          </article>
        ) : (
          <button
            className="nudge text-left"
            onClick={() => (data.trackingPrompt ? vault() : setDialog('dates'))}
          >
            <CalendarDays className="nudge-symbol" size={23} />
            <span>
              {pregnancy?.milestone?.comfort ??
                (pregnancy
                  ? 'Estimated due date · ' + shortDate(pregnancy.estimatedDueDate, true)
                  : null) ??
                data.trackingPrompt ??
                cycle?.guidance ??
                (data.setup?.goal === 'wellbeing'
                  ? 'Add dates if you’d like cycle estimates.'
                  : 'Add dates to see cycle estimates.')}
            </span>
            <ChevronRight size={18} />
          </button>
        ))}
      {!dialog && error && <p role="alert">{error}</p>}
      {!alert && activity && (
        <section className="today-care">
          <div className="section-head">
            <h2>Care for today</h2>
            <button type="button" className="text-btn" onClick={() => care()}>
              See all <ArrowRight size={16} />
            </button>
          </div>
          <button className="care-feature" onClick={() => care(activity)}>
            <span className="care-art">
              <Sprig />
            </span>
            <span>
              <span className="care-title">{activity.title}</span>
              <span className="care-meta">
                <Timer size={15} />
                {ongoing ? 'Continue · ' : ''}
                {activity.durationMinutes} min · {activity.category}
              </span>
            </span>
            <ChevronRight size={20} />
          </button>
        </section>
      )}

      {dialog === 'dates' && !data.trackingPrompt && (
        <Sheet title={pregnancy ? 'This week' : 'Your cycle'} onClose={close}>
          {pregnancy ? (
            <div className="form-stack">
              <h3>
                Week {pregnancy.gestationalWeeks} · Day {pregnancy.remainderDays}
              </h3>
              {pregnancy.milestone ? (
                <>
                  <p>{pregnancy.milestone.bodyChanges}</p>
                  <p>{pregnancy.milestone.comfort}</p>
                </>
              ) : (
                <p>
                  Based on{' '}
                  {data.episode?.due_date
                    ? 'the due date you entered'
                    : 'your reported last period'}
                  . You can update your dates at any time.
                </p>
              )}
              <p>Estimated due date · {shortDate(pregnancy.estimatedDueDate, true)}</p>
              <button
                className="primary"
                onClick={() => {
                  close();
                  vault();
                }}
              >
                Pregnancy details
              </button>
            </div>
          ) : (
            <form
              className="form-stack"
              onInvalidCapture={(event) => assessPeriod(event.currentTarget)}
              onSubmit={save}
            >
              {cycle && (
                <>
                  <p>{cycle.guidance}</p>
                  <dl className="facts">
                    <div>
                      <dt>Average length</dt>
                      <dd>{cycle.cycleLength} days</dd>
                    </div>
                    <div>
                      <dt>Next period estimate</dt>
                      <dd>{shortDate(cycle.nextPeriodDate, true)}</dd>
                    </div>
                    <div>
                      <dt>Estimated fertile window</dt>
                      <dd>
                        {shortDate(cycle.fertileWindow.start)} –{' '}
                        {shortDate(cycle.fertileWindow.end)}
                      </dd>
                    </div>
                  </dl>
                  <EstimateBasis cycle={cycle} />
                </>
              )}
              <h3>Log a period</h3>
              <label>
                First day
                <input
                  name="date"
                  type="date"
                  required
                  defaultValue={periodDay ?? localDate}
                  max={localDate}
                />
              </label>
              <label>
                Last day, if it’s ended
                <input name="end" type="date" max={localDate} />
              </label>
              <label>
                Flow
                <select
                  name="flow"
                  aria-label="Flow"
                  defaultValue=""
                  required
                  onChange={(event) => {
                    if (event.currentTarget.form) assessPeriod(event.currentTarget.form);
                  }}
                >
                  <option value="">Choose flow</option>
                  {['spotting', 'light', 'medium', 'heavy'].map((f) => (
                    <option key={f} value={f}>
                      {f[0]!.toUpperCase() + f.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Period notes
                <textarea name="periodNotes" maxLength={4000} rows={2} />
              </label>
              {error && <p role="alert">{error}</p>}
              <button className="primary" disabled={busy}>
                {busy ? 'Saving…' : 'Save period'}
              </button>
            </form>
          )}
        </Sheet>
      )}
    </div>
  );
}
