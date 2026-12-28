import { useLog } from '../native/drafts';
import { useState, useRef, type FormEvent } from 'react';
import { ArrowRight, CalendarDays, Pause, Plus, Settings2 } from 'lucide-react';
import { ApiFailure, errorMessage, shortDate, useApi, type State } from '../api';
import { useWrite } from '../hooks/useWrite';
import { Sheet } from './Sheet';

const title = {
  start: 'Start pregnancy tracking',
  dates: 'Update dates',
  pause: 'Pause updates',
  resume: 'Resume updates',
  end: 'Stop tracking',
  preferences: 'Reminder choices',
  support: 'Choose support',
  cycle: 'Return to cycle tracking',
};
type Action = keyof typeof title;
type Options = { data: State; refresh: () => Promise<void> };
function TrackingChange({
  action,
  data,
  refresh,
  close,
}: Options & { action: Action; close: () => void }) {
  const api = useApi();
  const write = useWrite(data);
  const [original] = useState(data.episode);
  const [reminders, enable] = useState(action === 'preferences' && !!original?.reminders);
  const [support, choose] = useState(
    action === 'support' ? (original?.support ?? 'quiet') : 'quiet',
  );
  const [error, report] = useState('');
  const [busy, pause] = useState(false);
  const dates = action === 'start' || action === 'dates';
  const ending = action === 'end' || action === 'support';
  const stale = original?.id !== data.episode?.id || original?.revision !== data.episode?.revision;
  const ask = ending ? support !== 'quiet' : action !== 'dates' && action !== 'pause';
  const prenatal = !ending && action !== 'cycle';
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (stale || busy) return;
    const form = new FormData(e.currentTarget);
    const value = (key: string) => form.get(key) || null;
    const changes = {
      ...(dates ? { dueDate: value('dueDate'), lmpDate: value('lmpDate') } : {}),
      ...(action === 'end' ? { outcome: value('outcome'), endDate: value('endDate') } : {}),
      ...(ending ? { support } : {}),
      ...(ask
        ? { reminders, ...(prenatal ? { prenatal: reminders && form.has('prenatal') } : {}) }
        : {}),
    };
    report('');
    pause(true);
    try {
      if (action === 'start') await write('pregnancies', changes);
      else if (original)
        await api<State>('pregnancies/' + original.id, { action, ...changes }, 'PATCH', {
          'If-Match': '"' + original.revision + '"',
        });
      else throw new Error('Reopen tracking settings.');
      await refresh();
      close();
    } catch (e) {
      if (e instanceof ApiFailure && e.status === 412) await refresh();
      report(errorMessage(e));
    } finally {
      pause(false);
    }
  }
  return (
    <Sheet
      title={title[action]}
      onClose={() => {
        if (!busy) close();
      }}
    >
      <form className="form-stack" onSubmit={save}>
        <fieldset className="form-stack" disabled={busy || stale}>
          {dates && (
            <>
              <p>
                {action === 'start'
                  ? 'This starts a separate timeline and pauses cycle estimates. '
                  : ''}
                Both dates are optional. A due date takes priority. Clear both to track without
                weekly estimates.
              </p>
              <label>
                Due date, if known
                <input
                  type="date"
                  name="dueDate"
                  defaultValue={action === 'dates' ? (original?.due_date ?? '') : ''}
                />
              </label>
              <label>
                First day of last period
                <input
                  type="date"
                  name="lmpDate"
                  max={data.date}
                  defaultValue={action === 'dates' ? (original?.lmp_date ?? '') : ''}
                />
              </label>
            </>
          )}
          {action === 'pause' && (
            <p>
              Stop weekly updates, suggestions and reminders right away. Keep your history and use
              check-ins when you want. You can resume whenever you’re ready.
            </p>
          )}
          {action === 'resume' && (
            <p>
              Continue in the same timeline. Your dates and entries stay together. You can change
              your dates separately.
            </p>
          )}
          {action === 'cycle' && (
            <p>
              Show estimates again once you log a new period. Earlier pregnancy entries stay in
              their own timeline.
            </p>
          )}
          {action === 'end' && (
            <>
              <p>
                End this timeline and keep your history. Weekly updates and current reminders will
                stop. You don’t need to give a reason. To resume this same timeline later, choose
                pause instead.
              </p>
              <label>
                What happened, if you’d like to share
                <select name="outcome">
                  <option value="">Prefer not to say</option>
                  <option value="birth">Birth</option>
                  <option value="loss">Loss</option>
                  <option value="other">Another outcome</option>
                </select>
              </label>
              <label>
                End date, if you’d like to add it
                <input type="date" max={data.date} name="endDate" />
              </label>
            </>
          )}
          {ending && (
            <>
              <label>
                What would feel helpful?
                <select
                  value={support}
                  onChange={(e) => {
                    const value = e.target.value;
                    choose(value === 'recovery' || value === 'postpartum' ? value : 'quiet');
                    enable(false);
                  }}
                >
                  <option value="quiet">Quiet, with no prompts</option>
                  <option value="recovery">Opt in to recovery support</option>
                  <option value="postpartum">Opt in to postpartum support</option>
                </select>
              </label>
              <p className="muted">Period estimates stay off until you ask for them.</p>
            </>
          )}
          {ask && (
            <>
              <label className="agreement">
                <input
                  type="checkbox"
                  checked={reminders}
                  onChange={(e) => enable(e.target.checked)}
                />
                Allow reminders in HerSpace
              </label>
              {reminders && prenatal && (
                <label className="agreement">
                  <input
                    name="prenatal"
                    type="checkbox"
                    defaultChecked={action === 'preferences' && !!original?.prenatal}
                  />
                  Include prenatal reminders
                </label>
              )}
            </>
          )}
          {(action === 'pause' || action === 'end' || action === 'dates') && (
            <small>Offline devices update when they reconnect.</small>
          )}
        </fieldset>
        {stale ? (
          <p role="alert">
            Your tracking settings changed on another device. Close this page to review the latest
            choices.
          </p>
        ) : (
          error && <p role="alert">{error}</p>
        )}
        <button className="primary" disabled={busy || stale}>
          {action === 'end'
            ? 'End this timeline'
            : action === 'start'
              ? 'Start this timeline'
              : action === 'pause'
                ? 'Confirm pause'
                : action === 'cycle'
                  ? 'Enable cycle estimates'
                  : 'Save changes'}
        </button>
        <button type="button" className="text-btn" onClick={close} disabled={busy}>
          Cancel
        </button>
      </form>
    </Sheet>
  );
}

export function Tracking({ data, refresh }: Options) {
  const [action, open] = useState<Action>();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const { episode, pregnancy, trackingStatus: status } = data;
  const [error, report] = useState('');
  const [busy, pause] = useState(false);
  const saveLog = useLog(data);
  const current = episode && episode.status !== 'ended';
  const quiet = status === 'quiet' || status === 'recovery';
  const heading =
    status === 'cycle'
      ? 'Cycle tracking'
      : status === 'quiet'
        ? 'At your pace'
        : status === 'recovery'
          ? episode?.support === 'postpartum'
            ? 'Postpartum support'
            : 'Recovery support'
          : status === 'paused'
            ? 'Updates paused'
            : status === 'beyond-range'
              ? 'Check your dates'
              : 'Pregnancy tracking';
  async function movement() {
    if (busy) return;
    pause(true);
    report('');
    try {
      const confirmed = await saveLog({ fetal_kicks: 1 });
      if (confirmed) await refresh();
    } catch (e) {
      report(errorMessage(e));
    } finally {
      pause(false);
    }
  }
  const option = (action: Action) => {
    const Icon = action === 'pause' ? Pause : action === 'preferences' ? Settings2 : CalendarDays;
    return (
      <button key={action} onClick={() => open(action)}>
        <Icon size={17} />
        <span>{title[action]}</span>
        <ArrowRight size={16} />
      </button>
    );
  };
  return (
    <section className="flow tracking" aria-label="Tracking settings">
      <h2 tabIndex={-1} ref={titleRef} aria-live="polite">
        {heading}
      </h2>
      {pregnancy ? (
        <>
          <strong>
            Week {pregnancy.gestationalWeeks} · Day {pregnancy.remainderDays}
          </strong>
          <p>Estimated due date · {shortDate(pregnancy.estimatedDueDate, true)}</p>
          <p>{pregnancy.milestone.bodyChanges}</p>
        </>
      ) : (
        data.trackingPrompt && (
          <p>
            {status === 'paused'
              ? 'Your entries are still in History. Weekly updates and reminders are off.'
              : data.trackingPrompt}
          </p>
        )
      )}
      {status === 'recovery' && (
        <p>
          Check in when you want. You can bring a note to your clinician about what’s changed, how
          you’re feeling and what support would help.
        </p>
      )}
      {(status === 'active' || status === 'undated') && (
        <div className="movement-panel">
          <div className="section-head">
            <strong>
              {data.kicksToday} {data.kicksToday === 1 ? 'movement' : 'movements'} today
            </strong>
            <button
              className="text-btn"
              disabled={busy}
              onClick={(event) => {
                if (event.detail < 2) void movement();
              }}
            >
              <Plus size={16} />
              Log a movement
            </button>
          </div>
          <p>
            If movements slow, stop or change, contact your maternity team immediately. Don’t wait
            to log a count.
          </p>
          {error && <p role="alert">{error}</p>}
        </div>
      )}
      <div className="rights-menu">
        {current ? (
          <>
            {option('dates')}
            {episode.status === 'active' && status !== 'beyond-range' && option('preferences')}
            {option(episode.status === 'paused' ? 'resume' : 'pause')}
            {option('end')}
          </>
        ) : (
          <>
            {quiet && (
              <>
                {option('support')}
                {option('cycle')}
              </>
            )}
            {option('start')}
          </>
        )}
      </div>
      {action && (
        <TrackingChange
          action={action}
          data={data}
          refresh={refresh}
          close={() => {
            open(undefined);
            requestAnimationFrame(() => {
              titleRef.current?.focus({ preventScroll: true });
              titleRef.current?.scrollIntoView({ block: 'start' });
            });
          }}
        />
      )}
    </section>
  );
}
