import { checkAnswers, observationText } from '../../../src/domain/check-in';
import { DeclinedAnswers, declinedFields } from './DeclinedAnswers';
import { processing } from '../logReceipt';
import { localTime } from '../../../src/domain/dates';
import { useLog } from '../native/drafts';
import { phone } from '../native/runtime';
import { evaluateClinicalSafety, higherSafety } from '../../../src/domain/safety-rules';
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Check } from 'lucide-react';
import { errorMessage, type State, type Safety } from '../api';
import { Sheet } from './Sheet';

const moods = ['Calm', 'Happy', 'Sensitive', 'Anxious', 'Low', 'Exhausted'];
const options = [
  'Cramps',
  'Cravings',
  'Lower back pain',
  'Bloating',
  'Headache',
  'Fatigue',
  'Nausea',
  'Tender breasts',
  'Brain fog',
  'Insomnia',
  'Heartburn',
  'Swelling',
];
export function PainScale({
  value,
  onChange,
  label,
}: {
  value: number | null;
  onChange: (n: number) => void;
  label: string;
}) {
  return (
    <label className="scale">
      <span className="flex justify-between">
        {label}
        <span>{value === null ? 'Not recorded' : value + ' / 10'}</span>
      </span>
      <input
        type="range"
        name="pain"
        min="0"
        max="10"
        aria-label={label}
        value={value ?? 0}
        aria-valuetext={value === null ? 'Not recorded' : value + ' out of 10'}
        onKeyDown={(event) => {
          if (value === null && event.key === 'Home') onChange(0);
        }}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="flex justify-between scale-ends">
        <span>No pain</span>
        <span>Worst pain</span>
      </span>
    </label>
  );
}

interface Props {
  data: State;
  close: () => void;
  refresh: () => Promise<void>;
  warn: (safety: Safety) => void;
  warning?: string;
  open: boolean;
  changed: (unsaved: boolean) => void;
  selectedDay?: string;
}

function fields(element: HTMLFormElement, pain: number | null) {
  const form = new FormData(element);
  const number = (key: string) => (form.get(key) ? Number(form.get(key)) : null);
  return {
    ...(form.get('recordedDay') ? { log_date: String(form.get('recordedDay')) } : {}),
    pain_level: pain,
    declined: declinedFields(form),
    cravings: form.get('cravings')?.toString().trim() || null,
    mood: form.get('mood')?.toString() || null,
    symptoms: form.getAll('symptoms').map(String),
    energy_level: number('energy'),
    sleep_hours: number('sleep'),
    hydration_glasses: number('water'),
    free_text: form.get('notes')?.toString() ?? '',
    currentOrRecentPregnancy: form.has('recent'),
  };
}

export function CheckIn({
  data,
  close,
  refresh,
  warn,
  warning,
  open,
  changed,
  selectedDay,
}: Props) {
  const saveLog = useLog(data);
  const draft = useRef<ReturnType<typeof fields> | undefined>(undefined);
  const draftEpisode = useRef<string | null | undefined>(undefined);
  const [pain, setPain] = useState<number | null>(null);
  const [detail, explain] = useState('');
  const [issue, report] = useState('');
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<Safety>();
  const [error, setError] = useState('');
  const pregnancy = data.profile.mode === 'pregnancy';
  const [recent, setRecent] = useState(false);
  const assess = (entry: ReturnType<typeof fields>, submit = false) =>
    evaluateClinicalSafety({
      mode: data.profile.mode,
      symptoms: entry.symptoms,
      painLevel: entry.pain_level,
      text: submit ? observationText(entry) : undefined,
      currentOrRecentPregnancy: data.currentOrRecentPregnancy || entry.currentOrRecentPregnancy,
    });
  function update(event: FormEvent<HTMLFormElement>) {
    const entry = fields(
      event.currentTarget,
      event.target instanceof HTMLInputElement && event.target.name === 'pain'
        ? Number(event.target.value)
        : pain,
    );
    report('');
    if (!draft.current) draftEpisode.current = data.episodeId;
    draft.current = entry;
    changed(true);
    setRecent(entry.currentOrRecentPregnancy);
    if (
      event.target instanceof HTMLInputElement &&
      ['pain', 'symptoms', 'recent'].includes(event.target.name)
    ) {
      warn(assess(entry));
    }
  }
  function changePain(next: number | null) {
    setPain(next);
    if (body.current) {
      const entry = fields(body.current, next);
      if (!draft.current) draftEpisode.current = data.episodeId;
      draft.current = entry;
      changed(true);
      report('');
      warn(assess(entry));
    }
  }
  function exit() {
    if (pending) return;
    if (result) {
      setResult(undefined);
      setRecent(false);
      setPain(null);
      explain('');
      report('');
    }
    close();
  }
  const body = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    if (open && (warning || error || issue))
      body.current?.closest('.sheet-body')?.scrollTo({ top: 0 });
  }, [open, warning, result, error, issue]);
  if (!open) return null;
  const saved = draft.current;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = localTime(new Date(), zone).date;
  const timeline = data.episodeId
    ? 'Pregnancy timeline' +
      (data.episode?.started_at
        ? ' · Started ' + localTime(new Date(data.episode.started_at), data.profile.timezone).date
        : '')
    : data.trackingStatus === 'cycle'
      ? 'Cycle timeline'
      : 'Personal timeline';
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const entry = fields(event.currentTarget, pain);
    const local = assess(entry, true);
    warn(local);
    const invalid = checkAnswers(entry);
    if (invalid) {
      report(invalid);
      return;
    }
    if (draft.current && draftEpisode.current !== data.episodeId) {
      setError(
        'Tracking changed. Review this draft and choose whether to keep it in the current timeline.',
      );
      return;
    }
    draftEpisode.current = data.episodeId;
    draft.current = entry;
    changed(true);
    setError('');
    setPending(true);
    try {
      const response = await saveLog({
        ...entry,
        minimumLevel: local.level,
      });
      const safety = response?.safety;
      explain(response ? processing(response.memoryStatus) : '');
      const confirmed = safety ? higherSafety(local, safety) : local;
      warn(confirmed);
      setResult(confirmed);
      draft.current = undefined;
      changed(false);
      if (safety) void refresh();
    } catch (error) {
      setError(
        'Check-in unsaved or awaiting confirmation. Retry with the same details. ' +
          errorMessage(error),
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <Sheet title="Quick check-in" onClose={exit}>
      {issue && (
        <p role="alert" className="form-error">
          {issue}
        </p>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {saved && draftEpisode.current !== data.episodeId && (
        <div className="form-stack">
          <p role="alert">This draft started in a different timeline. It hasn’t been saved.</p>
          <button
            className="secondary"
            onClick={() => {
              draftEpisode.current = data.episodeId;
              setError('Review the details, then save to your current timeline.');
            }}
          >
            Use current timeline
          </button>
        </div>
      )}
      {result ? (
        <div className="form-stack">
          <p role="status">
            {phone.installed
              ? 'Saved on this phone. Your check-in will appear in history after sync.'
              : 'Saved to your space.'}{' '}
            {detail} {result.level !== 'urgent' && result.actionAdvice.join(' ')}
          </p>
          <button className="primary" onClick={exit}>
            Done
          </button>
        </div>
      ) : (
        <form
          ref={body}
          onSubmit={save}
          onInvalidCapture={(e) => warn(assess(fields(e.currentTarget, pain), true))}
          onChange={update}
          className="form-stack"
          autoComplete="off"
        >
          <fieldset disabled={pending} className="form-stack">
            {!data.demo && (
              <label>
                Check-in date
                <input
                  name="recordedDay"
                  type="date"
                  defaultValue={saved?.log_date ?? selectedDay ?? today}
                  max={today}
                  required
                />
                <small>
                  {timeline} · {zone}
                </small>
              </label>
            )}
            <fieldset>
              <legend>How are you feeling?</legend>
              <div className="chips">
                {moods.map((m) => (
                  <label key={m}>
                    <input
                      className="sr-only"
                      type="radio"
                      name="mood"
                      value={m.toLowerCase()}
                      defaultChecked={saved?.mood === m.toLowerCase()}
                    />
                    <span>{m}</span>
                  </label>
                ))}
                <label>
                  <input className="sr-only" type="radio" name="mood" value="" />
                  <span>Leave blank</span>
                </label>
              </div>
            </fieldset>
            <div>
              <PainScale value={pain} onChange={changePain} label="Pain right now" />
              <button
                type="button"
                className="text-btn"
                onClick={() => changePain(pain === null ? 0 : null)}
              >
                {pain === null ? 'Record no pain' : 'Clear pain rating'}
              </button>
            </div>
            {!pregnancy && !data.currentOrRecentPregnancy && (
              <label className="recent-check">
                <input name="recent" type="checkbox" defaultChecked={recent} /> I’m pregnant or have
                been pregnant in the past year
              </label>
            )}
            <fieldset>
              <legend>What are you noticing?</legend>
              <div className="chips">
                {[
                  ...options,
                  'Chest pain',
                  'Severe abdominal pain',
                  'Heavy bleeding',
                  'Difficulty breathing',
                  'Fainting',
                  'Fever with severe cramps',
                  'Self-harm thoughts',
                  ...(pregnancy || recent
                    ? ['Spotting', 'Reduced fetal movement', 'Fluid leakage']
                    : data.currentOrRecentPregnancy
                      ? ['Spotting', 'Fluid leakage']
                      : []),
                  ...(pregnancy || recent || data.currentOrRecentPregnancy
                    ? [
                        'Vision changes',
                        'Severe headache',
                        'High fever',
                        'Swollen hands',
                        'Face swelling',
                        'Cannot keep fluids down',
                      ]
                    : []),
                ].map((s) => {
                  const value = s.toLowerCase().replaceAll(' ', '_');
                  return (
                    <label key={s}>
                      <input
                        className="sr-only"
                        type="checkbox"
                        name="symptoms"
                        value={value}
                        defaultChecked={saved?.symptoms.includes(value)}
                      />
                      <span>{s}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
            <div className="grid grid-cols-3 gap-3">
              <label>
                Energy
                <select name="energy" defaultValue={saved?.energy_level ?? ''}>
                  <option value="">1–5</option>
                  {[1, 2, 3, 4, 5].map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
              <label>
                Sleep (h)
                <input
                  name="sleep"
                  inputMode="decimal"
                  pattern="[0-9]{1,2}([.][0-9]+)?"
                  defaultValue={saved?.sleep_hours ?? ''}
                />
              </label>
              <label>
                Glasses
                <input
                  name="water"
                  inputMode="numeric"
                  pattern="[0-9]+"
                  defaultValue={saved?.hydration_glasses ?? ''}
                />
              </label>
            </div>
            <label>
              What are you craving?
              <input name="cravings" defaultValue={saved?.cravings ?? ''} maxLength={500} />
            </label>
            <label>
              Notes
              <textarea
                name="notes"
                defaultValue={saved?.free_text}
                rows={2}
                maxLength={4000}
                placeholder="Anything else on your mind?"
              />
            </label>
            <DeclinedAnswers saved={saved?.declined} />
          </fieldset>
          <button className="primary" disabled={pending} aria-busy={pending}>
            <Check size={19} />
            {pending ? 'Saving…' : error ? 'Retry save' : 'Save check-in'}
          </button>
        </form>
      )}
    </Sheet>
  );
}
