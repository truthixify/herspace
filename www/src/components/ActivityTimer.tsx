import { delivery } from '../native/phoneEffects';
import { useWrite } from '../hooks/useWrite';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { motion } from 'framer-motion';
import { Check, Play } from 'lucide-react';
import { errorMessage, type Activity, type ReliefSession, type State } from '../api';
import { useCalmMotion } from '../motion';
import { PainScale } from './CheckIn';
import { Sheet } from './Sheet';

type Result = { session: ReliefSession; memoryStatus: string };

function Countdown({ activity, remaining }: { activity: Activity; remaining: number }) {
  const { reduced } = useCalmMotion();
  const total = activity.durationMinutes * 60;
  const elapsed = total - remaining;
  const paced = activity.id === 'breathing-478' && elapsed < 4 * 19;
  const count = elapsed % 19;
  const instruction = paced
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
  activity: Activity;
  data: State;
  refresh: () => Promise<void>;
  close: () => void;
}
export function ActivityTimer({ activity, data, refresh, close }: Props) {
  const write = useWrite(data);
  const [session, setSession] = useState(() =>
    data.recentSessions.find(
      (s) =>
        data.currentSessionIds.includes(s.id) && !s.completed_at && s.activity_id === activity.id,
    ),
  );
  const [pain, setPain] = useState(session?.pain_before ?? data.todayLog?.pain_level ?? 0);
  const [result, setResult] = useState<Result>();
  const [early, setEarly] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  const anchor = useRef<HTMLDivElement>(null);
  const total = activity.durationMinutes * 60;
  const remaining = session
    ? Math.max(0, total - Math.max(0, Math.floor((now - Date.parse(session.started_at)) / 1000)))
    : total;
  const finished = early || remaining === 0;
  useEffect(() => {
    if (!session || finished) return;
    const tick = () => setNow(Date.now());
    tick();
    const interval = window.setInterval(tick, 250);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [session, finished]);
  useEffect(() => {
    anchor.current?.closest('.sheet-body')?.scrollTo({ top: 0 });
  }, [session, finished, result]);

  async function start() {
    setPending(true);
    setError('');
    try {
      const response = await write<{ session: ReliefSession }>('relief/sessions', {
        action: 'start',
        activity_id: activity.id,
        pain_before: pain,
      });
      setNow(Date.now());
      setSession(response.session);
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }
  async function complete(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!session) return;
    const form = new FormData(e.currentTarget);
    setPending(true);
    setError('');
    try {
      const response = await write<Result>('relief/sessions', {
        action: 'complete',
        id: session.id,
        pain_after: pain,
        helped: Number(form.get('helped')),
        notes: form.get('notes'),
      });
      setResult(response);
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Sheet title={activity.title} onClose={close}>
      <div ref={anchor} className="form-stack">
        {result ? (
          <div className="flow">
            <h3 role="status">
              <Check size={19} className="inline" /> Session saved
            </h3>
            <p>
              Pain before {result.session.pain_before}/10 · after {result.session.pain_after}/10
            </p>
            <p className="muted">
              {result.memoryStatus === 'complete'
                ? 'Your feedback will help shape future suggestions.'
                : result.memoryStatus === 'off'
                  ? 'Saved to your space. No memory transfer was requested.'
                  : result.memoryStatus === 'cancelled'
                    ? 'Saved to your space. Memory transfer stopped.'
                    : 'Saved to your space. Check memory delivery in Sharing choices.'}
            </p>
            <button className="primary" onClick={close}>
              Back to Care
            </button>
          </div>
        ) : finished ? (
          <form className="form-stack" onSubmit={complete}>
            <p role="status">
              {early ? 'You’ve ended the timer.' : 'Time’s up.'}{' '}
              {activity.id === 'heat-wrap' ? 'Lift away the wrap. ' : ''}How do you feel?
            </p>
            <PainScale label="Pain after" value={pain} onChange={setPain} />
            <fieldset>
              <legend>Did this help?</legend>
              <div className="chips">
                {['No', 'Unsure', 'Yes'].map((label, index) => (
                  <label key={label}>
                    <input
                      type="radio"
                      name="helped"
                      value={index - 1}
                      required
                      className="sr-only"
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <label>
              Notes, if you like
              <textarea name="notes" rows={2} maxLength={4000} />
            </label>
            <button className="primary" disabled={pending}>
              {pending ? 'Saving…' : 'Save feedback'}
            </button>
          </form>
        ) : (
          <>
            {session ? (
              <Countdown activity={activity} remaining={remaining} />
            ) : (
              <p className="eyebrow">
                {activity.category} · {activity.durationMinutes} min
              </p>
            )}
            <ol className="guide">
              {activity.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <p className="gentle">{activity.gentleNote}</p>
            {session ? (
              <button className="secondary" onClick={() => setEarly(true)}>
                Finish early
              </button>
            ) : (
              <>
                <PainScale label="Pain before" value={pain} onChange={setPain} />
                <button type="button" onClick={start} disabled={pending} className="primary">
                  <Play size={18} />
                  {pending ? 'Starting…' : 'Start timer'}
                </button>
              </>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </Sheet>
  );
}
