import { useEffect, useState } from 'react';
import { ArrowRight, RotateCcw } from 'lucide-react';
import { api, errorMessage } from '../api';
import type { dashboard } from '../../../src/agent/context';
import { Urgent } from '../components/Urgent';

const scenarios = {
  amara: 'Cycle example',
  nadia: 'Pregnancy example',
  'check-in': 'Log back pain',
  message: 'Ask what helped',
  voice: 'Try a voice example',
  movement: 'Log a movement',
  document: 'Review a sample report',
  urgent: 'See a safety alert',
};
type Dashboard = ReturnType<typeof dashboard>;
export function GuidedSample({ onExit, resume }: { onExit: () => void; resume: boolean }) {
  const [view, show] = useState<Dashboard>();
  const [busy, setBusy] = useState(false);
  const [note, report] = useState('');
  const [event, setEvent] = useState('');
  async function execute(action: 'start' | 'reset' | 'state' | 'action' | 'exit', preset?: string) {
    setBusy(true);
    report('');
    try {
      const next = await api<Dashboard>(
        'sample/' + action,
        action === 'state' ? undefined : preset ? { preset } : {},
        undefined,
        { 'X-HerSpace-Request': '1' },
      );
      if (action === 'exit') return onExit();
      show(next);
      setEvent(preset ?? '');
    } catch (error) {
      report(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (resume) void execute('state');
  }, [resume]);
  const turn = view?.conversations.at(-1);
  return (
    <div className="guided">
      <span className="eyebrow">Guided sample · Fictional details</span>
      <h1>{view ? view.profile.display_name + '’s day' : 'Explore a sample'}</h1>
      {note && <p role="alert">{note}</p>}
      {!view && !resume && (
        <>
          <p>
            Try prepared check-ins and replies. The example lasts up to 30 minutes. Nothing carries
            into an account.
          </p>
          <button className="primary" disabled={busy} onClick={() => execute('start')}>
            Start sample <ArrowRight size={17} />
          </button>
        </>
      )}
      {view && (
        <>
          <p>
            {view.pregnancy
              ? 'Week ' +
                view.pregnancy.gestationalWeeks +
                ' · ' +
                view.kicksToday +
                ' movements logged'
              : 'Cycle day ' + view.cycle?.cycleDay + ' · ' + view.cycle?.phase + ' phase'}
          </p>
          {turn?.safety_level === 'urgent' ? (
            <Urgent message={turn.reply_text} />
          ) : (
            <div className="guided-response" role="status">
              {event === 'check-in' ? (
                <p>Back pain logged · Pain {view.todayLog?.pain_level}/10</p>
              ) : turn ? (
                <>
                  <strong>{turn.transcript}</strong>
                  <p>{turn.reply_text}</p>
                </>
              ) : (
                <p>
                  Choose a prepared example to try. This sample uses fictional records and simulated
                  replies.
                </p>
              )}
            </div>
          )}
          <div className="guided-actions">
            {Object.entries(scenarios)
              .filter(
                ([id]) =>
                  id !== view.profile.id &&
                  (id !== 'movement' || view.pregnancy) &&
                  (id !== 'check-in' || !view.pregnancy),
              )
              .map(([id, label]) => (
                <button
                  className="secondary"
                  key={id}
                  disabled={busy}
                  onClick={() => execute('action', id)}
                >
                  {label}
                </button>
              ))}
          </div>
        </>
      )}
      <div className="section-head">
        {view && (
          <button className="text-btn" disabled={busy} onClick={() => execute('reset')}>
            <RotateCcw size={14} /> Reset sample
          </button>
        )}
        <button
          className="text-btn"
          disabled={busy}
          onClick={() => (view || resume ? execute('exit') : onExit())}
        >
          Exit sample
        </button>
      </div>
    </div>
  );
}
