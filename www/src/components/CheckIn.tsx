import { useState, type FormEvent } from 'react';
import { Check } from 'lucide-react';
import { api, errorMessage, type State, type Safety } from '../api';
import { Sheet } from './Sheet';
import { Urgent } from './Urgent';

const moods = ['Calm', 'Happy', 'Sensitive', 'Anxious', 'Low', 'Exhausted'];
const options = [
  'Cramps',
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

export function CheckIn({
  data,
  close,
  refresh,
}: {
  data: State;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const [pain, setPain] = useState(data.todayLog?.pain_level ?? 0);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<Safety>();
  const [error, setError] = useState('');
  const pregnancy = !!data.pregnancy;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const number = (key: string) => (form.get(key) ? Number(form.get(key)) : null);
    setError('');
    setPending(true);
    try {
      const { safety } = await api<{ safety: Safety }>('logs', {
        pain_level: pain,
        mood: form.get('mood'),
        symptoms: form.getAll('symptoms'),
        energy_level: number('energy'),
        sleep_hours: number('sleep'),
        hydration_glasses: number('water'),
        free_text: form.get('notes'),
      });
      setResult(safety);
      await refresh();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setPending(false);
    }
  }
  return (
    <Sheet title="Quick check-in" onClose={close}>
      {result ? (
        <div className="form-stack">
          {result.level === 'urgent' ? (
            <Urgent message={result.bannerBody!} />
          ) : (
            <p role="status">Your check-in is saved. {result.actionAdvice.join(' ')}</p>
          )}
          <button className="primary" onClick={close}>
            Done
          </button>
        </div>
      ) : (
        <form onSubmit={save} className="form-stack">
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
                    defaultChecked={data.todayLog?.mood === m.toLowerCase()}
                  />
                  <span>{m}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <PainScale value={pain} onChange={setPain} label="Pain right now" />
          <fieldset>
            <legend>What are you noticing?</legend>
            <div className="chips">
              {[...options, ...(pregnancy ? ['Spotting', 'Reduced fetal movement'] : [])].map(
                (s) => {
                  const value = s.toLowerCase().replaceAll(' ', '_');
                  return (
                    <label key={s}>
                      <input
                        className="sr-only"
                        type="checkbox"
                        name="symptoms"
                        value={value}
                        defaultChecked={data.todayLog?.symptoms_json.includes(value)}
                      />
                      <span>{s}</span>
                    </label>
                  );
                },
              )}
            </div>
          </fieldset>
          <div className="grid grid-cols-3 gap-3">
            <label>
              Energy
              <select name="energy" defaultValue={data.todayLog?.energy_level ?? ''}>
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
                defaultValue={data.todayLog?.sleep_hours ?? ''}
              />
            </label>
            <label>
              Glasses
              <input
                name="water"
                inputMode="numeric"
                pattern="[0-9]+"
                defaultValue={data.todayLog?.hydration_glasses ?? ''}
              />
            </label>
          </div>
          <label>
            Notes
            <textarea
              name="notes"
              rows={2}
              maxLength={4000}
              placeholder="Anything else on your mind?"
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <button className="primary" disabled={pending} aria-busy={pending}>
            <Check size={19} />
            {pending ? 'Saving…' : 'Save check-in'}
          </button>
        </form>
      )}
    </Sheet>
  );
}
