import { LoadingText } from '../components/LoadingText';
import { processing } from '../logReceipt';
import { periodSafety } from '../../../src/domain/period';
import { safetyFloor } from '../../../src/domain/check-in';
import { localTime } from '../../../src/domain/dates';
import { Tracking, TrackingChange } from '../components/Tracking';
import { ProfileSettings } from '../components/ProfileSettings';
import { EstimateBasis } from '../components/TimelineDetails';
import type { HistoryItem } from '../../../src/server/history';
import type { BriefEntry } from '../components/VisitSources';
import { History } from '../components/History';
import { timeLabel } from '../access/Account';
import { useWrite } from '../hooks/useWrite';
import { useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { PendingTracking } from '../native/drafts';
import {
  ArrowRight,
  Bell,
  Check,
  ChevronRight,
  ChevronDown,
  Clock3,
  Droplets,
  Mic,
  MessageCircle,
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
  choices?: ReactNode;
  phoneSettings?: () => void;
  source?: HistoryItem | null | 'calendar';
  patterns: boolean;
  inbox?: () => void;
  pinned?: string;
  data: State;
  applyTracking: (next: State) => void;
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
  prepare?: (entry: BriefEntry) => void;
  appointment: (id: string) => void;
}
export function TodayScreen({
  choices,
  phoneSettings,
  source,
  patterns,
  pinned,
  inbox,
  data,
  applyTracking,
  connected,
  warn,
  warning,
  refresh,
  talk,
  care,
  vault,
  prepare,
  appointment,
  alert,
  checkIn,
  draft,
}: Props) {
  const write = useWrite(data);
  const pendingTracking = useContext(PendingTracking);
  const datesChanged = pendingTracking === 'dates' && data.trackingStatus === 'cycle';
  const [periodDay, selectPeriod] = useState<string>();
  const localDate = localTime(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone).date;
  const [dialog, setDialog] = useState<
    'dates' | 'history' | 'tracking' | 'profile' | 'editDates' | 'period' | undefined
  >(patterns || source !== undefined ? 'history' : undefined);
  const [initialSource, resetSource] = useState(source ?? undefined);
  const [initialPatterns, selectPatterns] = useState(patterns);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { profile, cycle, pregnancy, trackingStatus: status } = data;
  const canManage = !data.demo && !alert && !pendingTracking;
  const pausedCycle = status === 'cycle' && !data.cycleEnabled;
  const trackingLabel = {
    cycle: 'My cycle',
    wellbeing: 'My tracking',
    active: 'Pregnancy',
    undated: 'Pregnancy',
    'beyond-range': 'Review dates',
    paused: 'Tracking paused',
    quiet: 'My space',
    recovery: 'Recovery',
  }[status];
  function openRing() {
    if (datesChanged || pendingTracking === 'refresh') return void refresh();
    selectPeriod(undefined);
    if (!data.trackingPrompt)
      setDialog(canManage && data.cycleEnabled && !cycle ? 'period' : 'dates');
    else if (!canManage) vault();
    else if (status === 'undated') setDialog('editDates');
    else setDialog('tracking');
  }
  const canTalk =
    (__HERSPACE_DEV__ && data.demo) ||
    data.consents.some((choice) => choice.purpose === 'voice' && choice.enabled);
  const [connection, showConnection] = useState<'offline' | 'retrying' | undefined>(
    navigator.onLine ? undefined : 'offline',
  );
  useEffect(() => {
    let timer: number | undefined;
    function updateConnection() {
      window.clearTimeout(timer);
      if (!navigator.onLine) {
        showConnection('offline');
      } else if (connected) {
        showConnection(undefined);
      } else {
        showConnection((last) => (last === 'offline' ? 'retrying' : last));
        timer = window.setTimeout(() => showConnection('retrying'), 1800);
      }
    }
    updateConnection();
    window.addEventListener('online', updateConnection);
    window.addEventListener('offline', updateConnection);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('online', updateConnection);
      window.removeEventListener('offline', updateConnection);
    };
  }, [connected]);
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
    const safety = periodSafety(
      String(form.get('flow') ?? ''),
      String(form.get('periodNotes') ?? ''),
      data.currentOrRecentPregnancy,
    );
    warn(safety);
    return safety;
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const safety = assessPeriod(event.currentTarget);
    const form = new FormData(event.currentTarget);
    void submit('periods', {
      start_date: form.get('date'),
      end_date: form.get('end') || null,
      flow_intensity: form.get('flow'),
      notes: form.get('periodNotes'),
      ...safetyFloor(safety, data.currentOrRecentPregnancy),
    });
  }
  const close = () => {
    resetSource(undefined);
    setDialog(undefined);
    setError('');
    selectPeriod(undefined);
  };
  const prioritizeCare = !!ongoing || (log?.pain_level ?? 0) > 0;
  const careCard = !alert && activity && (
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
  );
  const ReminderIcon = reminder?.kind === 'hydration' ? Droplets : Leaf;
  return (
    <div className="today">
      <div className={phoneSettings ? 'welcome with-reminders' : 'welcome'}>
        <p className="eyebrow">
          {canManage && profile.display_name ? (
            <span>
              {greeting}, {profile.display_name}.
            </span>
          ) : (
            date
          )}
        </p>
        <h1>
          {canManage ? (
            <button
              className="tracking-title"
              type="button"
              aria-haspopup="dialog"
              onClick={() => setDialog('tracking')}
            >
              {trackingLabel} <ChevronDown size={20} />
            </button>
          ) : (
            <>
              {greeting}
              {!profile.display_name || (__HERSPACE_DEV__ && profile.display_name === 'Friend') ? (
                '.'
              ) : (
                <>
                  , <em>{profile.display_name}.</em>
                </>
              )}
            </>
          )}
        </h1>
        {phoneSettings && (
          <button
            type="button"
            className="icon-btn"
            aria-label="Phone reminders and haptics"
            aria-haspopup="dialog"
            onClick={phoneSettings}
          >
            <Bell size={20} />
          </button>
        )}
      </div>
      {!alert && choices}
      {alert ?? (
        <div className="ring-stage">
          <CycleRing data={data} open={openRing} />
        </div>
      )}
      <div className="action-pair">
        <button type="button" className="primary" onClick={() => checkIn()}>
          <Plus size={19} />
          {draft ? 'Resume check-in' : 'Quick check-in'}
        </button>
        <button type="button" className="secondary" onClick={talk}>
          {canTalk ? <Mic size={18} /> : <MessageCircle size={18} />}
          {canTalk ? 'Talk to Homegirl' : 'Message Homegirl'}
        </button>
      </div>
      {prioritizeCare && careCard}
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
              {connection === 'offline' ? (
                'Offline · '
              ) : connection === 'retrying' && !connected ? (
                <>
                  <LoadingText>Reconnecting</LoadingText>{' '}
                </>
              ) : null}
              Last sync {timeLabel(data.syncedAt)}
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
          prepare={prepare}
        />
      )}
      {draft && <p role="status">Your draft is ready to resume.</p>}
      {!alert &&
        (reminder ||
          cycle ||
          pregnancy ||
          datesChanged ||
          data.trackingStatus === 'beyond-range' ||
          (data.trackingStatus === 'cycle' && !data.cycleEnabled)) &&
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
            className="nudge tracking-link text-left"
            onClick={() => {
              if (canManage && data.cycleEnabled) {
                selectPeriod(undefined);
                setDialog('period');
              } else if (canManage && pregnancy) setDialog('tracking');
              else openRing();
            }}
          >
            <CalendarDays className="nudge-symbol" size={23} />
            <span>
              {canManage && data.cycleEnabled
                ? 'Log a period'
                : canManage && pregnancy
                  ? 'Pregnancy details · Due ' + shortDate(pregnancy.estimatedDueDate, true)
                  : canManage && pausedCycle
                    ? 'Review tracking options'
                    : (pregnancy?.milestone?.comfort ??
                      data.trackingPrompt ??
                      cycle?.guidance ??
                      'View details')}
            </span>
            <ChevronRight size={18} />
          </button>
        ))}
      {!dialog && error && <p role="alert">{error}</p>}
      {!prioritizeCare && careCard}

      {dialog === 'tracking' && (
        <Sheet title="Manage tracking" onClose={close}>
          <div className="form-stack tracking-menu">
            <Tracking data={data} refresh={refresh} apply={applyTracking} onSaved={close} />
            {canManage && (status === 'cycle' || status === 'wellbeing') && (
              <button className="secondary" onClick={() => setDialog('profile')}>
                {pausedCycle ? 'Review cycle settings' : 'Cycle & wellbeing settings'}
              </button>
            )}
          </div>
        </Sheet>
      )}
      {dialog === 'profile' && <ProfileSettings data={data} refresh={refresh} close={close} />}
      {dialog === 'editDates' && (
        <TrackingChange
          action="dates"
          data={data}
          refresh={refresh}
          apply={applyTracking}
          close={close}
        />
      )}
      {(dialog === 'dates' || (dialog === 'period' && data.cycleEnabled)) &&
        !data.trackingPrompt && (
          <Sheet
            title={pregnancy ? 'This week' : dialog === 'period' ? 'Log a period' : 'Your cycle'}
            onClose={close}
          >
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
                    .
                  </p>
                )}
                <p>Estimated due date · {shortDate(pregnancy.estimatedDueDate, true)}</p>
                <button
                  className="primary"
                  onClick={() => {
                    if (canManage) setDialog('tracking');
                    else {
                      close();
                      vault();
                    }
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
                {cycle && dialog !== 'period' && (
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
                {dialog !== 'period' && <h3>Log a period</h3>}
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
                  {busy ? <LoadingText>Saving</LoadingText> : 'Save period'}
                </button>
              </form>
            )}
          </Sheet>
        )}
    </div>
  );
}
