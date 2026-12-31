import { LoadingText } from './LoadingText';
import type { CareClock, CareTimer as Timer } from '../careClock';
import { evaluateClinicalSafety } from '../../../src/domain/safety-rules';
import { safetyFloor } from '../../../src/domain/check-in';
import type { reliefSession } from '../../../src/server/care';
import { processing } from '../logReceipt';
import { delivery } from '../native/phoneEffects';
import { useWrite } from '../hooks/useWrite';
import { PendingTracking } from '../native/drafts';
import { useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import { motion } from 'framer-motion';
import { Check, Play } from 'lucide-react';
import { errorMessage, type Activity, type ReliefSession, type State, type Safety } from '../api';
import { useCalmMotion } from '../motion';
import { PainScale } from './CheckIn';
import { Sheet } from './Sheet';

type Result = Awaited<ReturnType<typeof reliefSession>>;
export function outcome(session: ReliefSession) {
  const { pain_before: before, pain_after: after, helped } = session;
  return [
    before !== null && after !== null
      ? 'Pain ' + before + '/10 → ' + after + '/10'
      : before !== null
        ? 'Pain before ' + before + '/10'
        : after !== null
          ? 'Pain after ' + after + '/10'
          : null,
    helped === 1 ? 'Helped' : helped === -1 ? 'Didn’t help' : helped === 0 ? 'Unsure' : 'No rating',
  ]
    .filter(Boolean)
    .join(' · ');
}
function useElapsed(timer: Timer | undefined, clock: CareClock) {
  const [sample, set] = useState<{ clock: Timer; elapsed: number }>();
  useEffect(() => {
    if (!timer || !timer.here || timer.state !== 'running') return;
    let task: number | undefined;
    const update = () => {
      window.clearTimeout(task);
      if (document.hidden) return;
      const elapsed = clock.elapsed(timer);
      set((prior) => ({
        clock: timer,
        elapsed:
          prior?.clock.id === timer.id && prior.clock.revision === timer.revision
            ? Math.max(prior.elapsed, elapsed)
            : elapsed,
      }));
      if (elapsed < timer.durationMs)
        task = window.setTimeout(update, Math.ceil(1000 - (elapsed % 1000)));
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearTimeout(task);
      document.removeEventListener('visibilitychange', update);
    };
  }, [timer, clock]);
  return timer ? (sample?.clock === timer ? sample.elapsed : timer.elapsedMs) : 0;
}
function Rating({
  label,
  value,
  change,
}: {
  label: string;
  value: number | null;
  change: (value: number | null) => void;
}) {
  return (
    <div>
      <PainScale label={label} value={value} onChange={change} />
      <button type="button" className="text-btn" onClick={() => change(value === null ? 0 : null)}>
        {value === null ? 'Record zero' : 'Clear rating'}
      </button>
    </div>
  );
}

function Countdown({
  activity,
  remaining,
  total,
  paused,
}: {
  activity: Activity;
  remaining: number;
  total: number;
  paused: boolean;
}) {
  const { reduced } = useCalmMotion();
  const elapsed = total - remaining;
  const paced = !paused && activity.id === 'breathing-478' && elapsed < 4 * 19;
  const count = elapsed % 19;
  const instruction = paused
    ? 'Paused'
    : paced
      ? count < 4
        ? 'Breathe in'
        : count < 11
          ? 'Pause if easy'
          : 'Breathe out'
      : activity.category === 'Breathing'
        ? 'Breathe naturally'
        : 'Time left';
  useEffect(() => {
    if (paced && !reduced) delivery.cue('breath');
  }, [instruction, paced, reduced]);
  const scale = paced
    ? count < 4
      ? 0.83 + (0.17 * (count + 1)) / 4
      : count < 11
        ? 1
        : 1 - (0.17 * (count - 10)) / 8
    : 1;
  const label = [Math.floor(remaining / 60), remaining % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
  return (
    <div className="timer-clock">
      <svg viewBox="0 0 200 200" fill="none" aria-hidden="true">
        <motion.circle
          cx="100"
          cy="100"
          r="85"
          fill="var(--glass)"
          animate={{ scale: reduced ? 1 : scale }}
          initial={false}
          transition={{ duration: reduced ? 0 : 1, ease: 'linear' }}
        />
        <circle cx="100" cy="100" r="94" strokeWidth="5" stroke="var(--surface-2)" />
        <circle
          cx="100"
          cy="100"
          r="94"
          pathLength="1"
          transform="rotate(-90 100 100)"
          strokeDasharray={remaining / total + ' 1'}
          strokeLinecap="round"
          strokeWidth="5"
          stroke="var(--accent-sage)"
        />
      </svg>
      <span role="timer">{label}</span>
      <p aria-live="polite">{instruction}</p>
    </div>
  );
}

interface Props {
  clock: CareClock;
  activity?: Activity;
  data: State;
  refresh: () => Promise<void>;
  close: () => void;
  warn: (safety: Safety) => void;
}
type Change = 'pause' | 'resume' | 'stop' | 'extend' | 'handoff' | 'cancel' | 'start' | 'complete';
export function ActivityTimer({ activity, data, refresh, close, warn, clock }: Props) {
  const write = useWrite(data);
  const [before, setBefore] = useState<number | null>(null);
  const [after, setAfter] = useState<number | null>(null);
  const [result, finish] = useState<Result>();
  const [pending, setPending] = useState<Change>();
  const pendingContext = useContext(PendingTracking);
  const [error, report] = useState('');
  const [ending, confirm] = useState(false);
  const [wasOpen, remember] = useState(data.activeCare?.timer.id);
  const active = data.activeCare;
  const timer = active?.timer;
  const elapsed = useElapsed(timer, clock);
  const remaining = timer ? Math.max(0, Math.ceil((timer.durationMs - elapsed) / 1000)) : 0;
  const [draft, edit] = useState<{ revision: number; notes: string; helped: number | null }>();
  const changed = !!draft && draft.revision !== timer?.revision;
  function updateDraft(patch: Partial<{ notes: string; helped: number | null }>) {
    if (!timer || !active) return;
    edit((current) => ({
      ...(current ?? { revision: timer.revision, notes: active.session.notes, helped: null }),
      ...patch,
    }));
  }
  const stopped = timer?.state === 'stopped';
  const finished = !!timer && (stopped || remaining === 0);
  const paused = timer?.state === 'paused';
  const unrelated = active && active.session.activity_id !== activity?.id;
  const canExtend =
    timer &&
    activity?.canExtend &&
    !stopped &&
    timer.durationMs < activity.durationMinutes * 60000 + 300000;
  const mine = !!timer?.here;
  const endedElsewhere = wasOpen && wasOpen !== timer?.id;
  const anchor = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const caution = evaluateClinicalSafety({
    mode: data.profile.mode,
    currentOrRecentPregnancy: data.currentOrRecentPregnancy,
    painLevel: timer ? after : before,
  });
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!wasOpen && timer) remember(timer.id);
  }, [timer, wasOpen]);
  useEffect(() => {
    anchor.current?.closest('.sheet-body')?.scrollTo({ top: 0 });
  }, [timer?.id, timer?.state, finished, result, ending]);
  async function change(action: Change, fields: object = {}) {
    if (busy.current) return;
    busy.current = true;
    setPending(action);
    report('');
    try {
      const payload =
        action === 'start'
          ? {
              action,
              activity_id: activity?.id,
              pain_before: before,
              ...(pendingContext === 'uncertain' || pendingContext === 'refresh'
                ? { excludeCyclePhase: true }
                : {}),
            }
          : { action, id: timer?.id, revision: timer?.revision, ...fields };
      const saved = await write<Result>('relief/sessions', payload);
      warn(saved.safety);
      if (saved.existing) report('You already have an unfinished session. Review it in Care.');
      else if (action === 'complete' || action === 'cancel') {
        finish(saved);
        delivery.cue(action === 'complete' ? 'save' : 'stop');
      } else if (action === 'start' || action === 'resume') delivery.cue('start');
      else if (action === 'pause' || action === 'stop') delivery.cue('stop');
      await refresh();
    } catch (e) {
      report(errorMessage(e));
      await refresh();
    } finally {
      setPending(undefined);
      busy.current = false;
    }
  }
  function complete(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (changed) return;
    const notes = draft?.notes ?? active?.session.notes ?? '';
    const helped = draft?.helped ?? null;
    const safety = evaluateClinicalSafety({
      mode: data.profile.mode,
      currentOrRecentPregnancy: data.currentOrRecentPregnancy,
      painLevel: after,
      text: notes,
    });
    warn(safety);
    void change('complete', {
      notes,
      helped,
      pain_after: after,
      ...safetyFloor(safety, data.currentOrRecentPregnancy),
    });
  }
  const cancel = (
    <button className="text-btn" disabled={!!pending} onClick={() => confirm(true)}>
      Cancel session
    </button>
  );
  const extend = canExtend && (
    <button
      type="button"
      disabled={!!pending}
      className="secondary"
      onClick={() => void change('extend')}
    >
      Add one minute
    </button>
  );
  const back = (
    <button className="primary" onClick={close}>
      Back to Care
    </button>
  );
  const title = activity?.title ?? 'Review your session';
  return (
    <Sheet title={title} onClose={close}>
      <div ref={anchor} className="form-stack">
        {result ? (
          <div className="flow">
            <h3 role="status">
              <Check size={19} className="inline" />{' '}
              {result.timer.state === 'cancelled' ? 'Session cancelled' : 'Session saved'}
            </h3>
            {result.session.completed_at && (
              <>
                <p>{outcome(result.session)}</p>
                <p className="muted">
                  {result.memoryStatus === 'complete'
                    ? 'Your feedback will help shape future suggestions.'
                    : result.memoryStatus === 'off'
                      ? 'Saved to your space. No memory transfer was requested.'
                      : processing(result.memoryStatus)}
                </p>
              </>
            )}
            {back}
          </div>
        ) : endedElsewhere ? (
          <>
            <p role="status">This session has ended. See History.</p>
            {back}
          </>
        ) : ending && active ? (
          <>
            <h3>Cancel this session?</h3>
            <p>This session won’t count. You’ll lose unsaved ratings. History stays intact.</p>
            <button className="primary" disabled={!!pending} onClick={() => void change('cancel')}>
              Confirm cancellation
            </button>
            <button className="secondary" onClick={() => confirm(false)}>
              Keep session
            </button>
          </>
        ) : active && !active.eligible ? (
          <>
            <p role="status">
              This activity can’t continue after your tracking change. Notes stay in History.
            </p>
            {cancel}
            {back}
          </>
        ) : unrelated ? (
          <>
            <p role="status">Finish or cancel your other session in Care first.</p>
            {back}
          </>
        ) : active && !mine ? (
          <>
            <h3>Continue here?</h3>
            <p>The timer on your other device will pause. Saved notes carry over.</p>
            <button className="primary" disabled={!!pending} onClick={() => void change('handoff')}>
              Continue on this device
            </button>
            {back}
          </>
        ) : active && finished ? (
          <>
            <form className="form-stack" onSubmit={complete}>
              <p role="status">
                {stopped ? 'You’ve ended the timer.' : 'Time’s up.'}{' '}
                {activity?.id === 'heat-wrap' ? 'Lift away the wrap. ' : ''}How do you feel?
              </p>
              <p className="muted">Ratings and notes are optional.</p>
              <Rating
                label="Pain after"
                value={after}
                change={(n) => {
                  setAfter(n);
                  updateDraft({});
                }}
              />
              <fieldset>
                <legend>Did this help?</legend>
                <div className="chips">
                  {['No', 'Unsure', 'Yes'].map((label, index) => (
                    <label key={label}>
                      <input
                        type="radio"
                        name="helped"
                        value={index - 1}

                        checked={draft?.helped === index - 1}
                        onChange={() => updateDraft({ helped: index - 1 })}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => updateDraft({ helped: null })}
                >
                  Clear answer
                </button>
              </fieldset>
              <label>
                Notes, if you like
                <textarea
                  name="notes"
                  rows={2}
                  maxLength={4000}
                  value={draft?.notes ?? active.session.notes}
                  onChange={(event) => updateDraft({ notes: event.target.value })}
                />
              </label>
              {caution.level === 'caution' && <p role="status">{caution.actionAdvice.join(' ')}</p>}
              {changed && (
                <div className="flow">
                  <p role="alert">The notes changed. Compare both versions before choosing one.</p>
                  <p>{active.session.notes || 'No saved notes.'}</p>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      edit((old) => old && { ...old, revision: active.timer.revision })
                    }
                  >
                    Keep my edits
                  </button>
                  <button
                    type="button"
                    className="text-btn"
                    onClick={() => {
                      edit(undefined);
                      setAfter(null);
                    }}
                  >
                    Use saved notes
                  </button>
                </div>
              )}
              <button className="primary" disabled={!!pending || changed}>
                {pending === 'complete' ? <LoadingText>Saving</LoadingText> : 'Save feedback'}
              </button>
            </form>
            {extend}
            {cancel}
          </>
        ) : activity ? (
          <>
            {timer ? (
              <>
                <Countdown
                  activity={activity}
                  remaining={remaining}
                  total={timer.durationMs / 1000}
                  paused={paused}
                />
                <div className="timer-controls">
                  <button
                    disabled={!!pending}
                    className="primary"
                    onClick={() => void change(paused ? 'resume' : 'pause')}
                  >
                    {paused ? 'Resume timer' : 'Pause timer'}
                  </button>
                  <button
                    className="secondary"
                    disabled={!!pending}
                    onClick={() => void change('stop')}
                  >
                    Finish early
                  </button>
                  {extend}
                  {cancel}
                </div>
              </>
            ) : (
              <>
                <p className="eyebrow">
                  {activity.category} · {activity.durationMinutes} min
                </p>
                <p>{activity.reason}</p>
              </>
            )}
            <ol className="guide">
              {activity.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <p className="gentle">{activity.gentleNote}</p>
            <p className="muted">{activity.alternative}</p>
            {!timer && (
              <>
                <Rating label="Pain before" value={before} change={setBefore} />
                {caution.level === 'caution' && (
                  <p role="status">{caution.actionAdvice.join(' ')}</p>
                )}
                <button
                  type="button"
                  onClick={() => void change('start')}
                  disabled={!!pending}
                  className="primary"
                >
                  <Play size={18} />
                  {pending ? <LoadingText>Starting</LoadingText> : 'Start timer'}
                </button>
              </>
            )}
          </>
        ) : (
          back
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </Sheet>
  );
}
