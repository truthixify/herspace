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
  value: number;
  onChange: (n: number) => void;
  label: string;
}) {
  return (
    <label className="scale">
      <span className="flex justify-between">
        {label}
        <span>{value} / 10</span>
      </span>
      <input
        type="range"
        name="pain"
        min="0"
        max="10"
        aria-label={label}
        value={value}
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
}

function fields(element: HTMLFormElement) {
  const form = new FormData(element);
  const number = (key: string) => (form.get(key) ? Number(form.get(key)) : null);
  return {
    ...(form.get('recordedDay') &&
    (!phone.installed ||
      element.querySelector<HTMLInputElement>('[name=recordedDay]')?.dataset.edited === 'yes')
      ? { log_date: String(form.get('recordedDay')) }
      : {}),
    pain_level: number('pain') ?? 0,
    mood: form.get('mood')?.toString() ?? null,
    symptoms: form.getAll('symptoms').map(String),
    energy_level: number('energy'),
    sleep_hours: number('sleep'),
    hydration_glasses: number('water'),
    free_text: form.get('notes')?.toString() ?? '',
    currentOrRecentPregnancy: form.has('recent'),
  };
}

export function CheckIn({ data, close, refresh, warn, warning, open, changed }: Props) {
  const saveLog = useLog(data);
  const draft = useRef<ReturnType<typeof fields> | undefined>(undefined);
  const draftEpisode = useRef<string | null | undefined>(undefined);
  const [pain, setPain] = useState(data.todayLog?.pain_level ?? 0);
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
      text: submit ? entry.free_text : undefined,
      currentOrRecentPregnancy: data.currentOrRecentPregnancy || entry.currentOrRecentPregnancy,
    });
  function update(event: FormEvent<HTMLFormElement>) {
    const entry = fields(event.currentTarget);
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
  function exit() {
    if (pending) return;
    if (result) {
      setResult(undefined);
      setRecent(false);
      setPain(data.todayLog?.pain_level ?? 0);
    }
    close();
  }
  const body = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    if (open && warning) body.current?.closest('.sheet-body')?.scrollTo({ top: 0 });
  }, [open, warning, result, error]);
  if (!open) return null;
  const saved = draft.current;
  const today = phone.installed
    ? localTime(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone).date
    : data.date;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const entry = fields(event.currentTarget);
    const local = assess(entry, true);
    warn(local);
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
      const safety = await saveLog({
        ...entry,
        minimumLevel: local.level,
      });
      const confirmed = safety ? higherSafety(local, safety) : local;
      warn(confirmed);
      setResult(confirmed);
      draft.current = undefined;
      changed(false);
      if (safety) await refresh();
    } catch (error) {
      setError('Check-in unsaved. ' + errorMessage(error));
    } finally {
      setPending(false);
    }
  }
  return (
    <Sheet title="Quick check-in" onClose={exit}>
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
              : 'Your check-in is saved.'}{' '}
            {result.level !== 'urgent' && result.actionAdvice.join(' ')}
          </p>
          <button className="primary" onClick={exit}>
            Done
          </button>
        </div>
      ) : (
        <form
          ref={body}
          onSubmit={save}
          onInvalidCapture={(e) => warn(assess(fields(e.currentTarget), true))}
          onChange={update}
          className="form-stack"
          autoComplete="off"
        >
          <fieldset disabled={pending} className="form-stack">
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
                      defaultChecked={
                        (saved ? saved.mood : data.todayLog?.mood) === m.toLowerCase()
                      }
                    />
                    <span>{m}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <PainScale value={pain} onChange={setPain} label="Pain right now" />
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
                        defaultChecked={
                          saved
                            ? saved.symptoms.includes(value)
                            : data.todayLog?.symptoms_json.includes(value) &&
                              evaluateClinicalSafety({
                                mode: data.profile.mode,
                                currentOrRecentPregnancy: data.currentOrRecentPregnancy,
                                symptoms: [value],
                              }).level !== 'urgent'
                        }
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
                <select
                  name="energy"
                  defaultValue={(saved ? saved.energy_level : data.todayLog?.energy_level) ?? ''}
                >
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
                  defaultValue={(saved ? saved.sleep_hours : data.todayLog?.sleep_hours) ?? ''}
                />
              </label>
              <label>
                Glasses
                <input
                  name="water"
                  inputMode="numeric"
                  pattern="[0-9]+"
                  defaultValue={
                    (saved ? saved.hydration_glasses : data.todayLog?.hydration_glasses) ?? ''
                  }
                />
              </label>
            </div>
            {!data.demo && (
              <label>
                Check-in date
                <input
                  name="recordedDay"
                  type="date"
                  defaultValue={saved?.log_date ?? today}
                  data-edited={saved?.log_date ? 'yes' : undefined}
                  onInput={(event) => {
                    event.currentTarget.dataset.edited = 'yes';
                  }}
                  max={today}
                  required
                />
                <small>Earlier check-ins stay in this timeline.</small>
              </label>
            )}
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
