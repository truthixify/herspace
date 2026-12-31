import { LoadingText } from './LoadingText';
import {
  symptomOptions as options,
  checkAnswers,
  hasObservation,
  observationText,
} from '../../../src/domain/check-in';
import {
  bleedingOptions,
  maternalWarnings,
  pregnancyContext,
  pregnancyWarnings,
  ongoingPregnancy,
  screeningContext,
  symptomKey,
} from '../../../src/domain/tracking';
import { PregnancyContextField } from './PregnancyContextField';
import { DeclinedAnswers, declinedFields } from './DeclinedAnswers';
import { processing, type SavedLog } from '../logReceipt';
import type { BriefEntry } from './VisitSources';
import { localTime } from '../../../src/domain/dates';
import { Drafts, PendingTracking, useLog, type EntryData, type RetryLog } from '../native/drafts';
import type { DraftQueue } from '../native/queue';
import { phone } from '../native/runtime';
import { evaluateClinicalSafety, higherSafety } from '../../../src/domain/safety-rules';
import { useContext, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Check } from 'lucide-react';
import { errorMessage, type Safety } from '../api';
import { Sheet } from './Sheet';

const moods = ['Calm', 'Happy', 'Sensitive', 'Anxious', 'Low', 'Exhausted'];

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
  data: EntryData;
  access?: EntryData;
  startPregnancy?: () => void;
  close: () => void;
  refresh: () => Promise<void>;
  warn: (safety: Safety) => void;
  warning?: string;
  open: boolean;
  changed: (unsaved: boolean) => void;
  selectedDay?: string;
  prepare?: (entry: BriefEntry) => void;
}

function fields(form: FormData, pain: number | null) {
  const answer = pregnancyContext.safeParse(form.get('pregnancy_context'));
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
    ...(answer.success ? { pregnancy_context: answer.data } : {}),
    currentOrRecentPregnancy: answer.success,
  };
}

type FormDraft = {
  current?: ReturnType<typeof fields>;
  input?: { day?: string; sleep: string; water: string; cravings: string };
  episodeId?: string | null;
  retry: RetryLog;
};

function remember(draft: FormDraft, entry: ReturnType<typeof fields>, values: FormData) {
  draft.current = entry;
  draft.input = {
    day: values.get('recordedDay')?.toString(),
    sleep: values.get('sleep')?.toString() ?? '',
    water: values.get('water')?.toString() ?? '',
    cravings: values.get('cravings')?.toString() ?? '',
  };
}

// Only the same installed session can resume unsubmitted answers after the lock screen.
const unfinished = new WeakMap<object, FormDraft>();
function formDraft(queue?: DraftQueue): FormDraft {
  const scope = phone.formScope;
  const pair = phone.pairing;
  const book = queue?.read().book;
  if (!scope || !pair || book?.scope !== pair.scope || book.endpoint !== pair.endpoint)
    return { retry: {} };
  const existing = unfinished.get(scope);
  const attempted = existing?.retry.current?.capture.clientEventId;
  if (existing && (!attempted || !book.items.some((i) => i.clientEventId === attempted)))
    return existing;
  const draft: FormDraft = { retry: {} };
  unfinished.set(scope, draft);
  return draft;
}

export function CheckIn({
  data,
  access,
  startPregnancy,
  close,
  refresh,
  warn,
  warning,
  open,
  changed,
  selectedDay,
  prepare,
}: Props) {
  const [synced, confirm] = useState<SavedLog>();
  const [observed, markObserved] = useState(false);
  const queue = useContext(Drafts);
  const [draft] = useState(() => formDraft(queue));
  const saveLog = useLog(access ?? data, open && prepare ? confirm : undefined, draft.retry);
  const [pain, setPain] = useState<number | null>(() => draft.current?.pain_level ?? null);
  const [detail, explain] = useState('');
  const [issue, report] = useState('');
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<Safety>();
  const [error, setError] = useState('');
  const [discarding, askDiscard] = useState(false);
  const checking = useContext(PendingTracking) === 'refresh';
  const pregnancy = !checking && ongoingPregnancy(data.trackingStatus);
  const [answer, setAnswer] = useState<{
    context?: ReturnType<typeof fields>['pregnancy_context'];
    selected: string[];
  }>(() => ({
    context: draft.current?.pregnancy_context,
    selected: draft.current?.symptoms ?? [],
  }));
  const screening = checking
    ? (answer.context ?? 'uncertain')
    : screeningContext(data, answer.context);
  const assess = (entry: ReturnType<typeof fields>, submit = false) =>
    evaluateClinicalSafety({
      mode: data.profile.mode,
      symptoms: entry.symptoms,
      painLevel: entry.pain_level,
      text: submit || checking ? observationText(entry) : undefined,
      pregnancyContext: screeningContext(data, entry.pregnancy_context),
      currentOrRecentPregnancy: data.currentOrRecentPregnancy || entry.currentOrRecentPregnancy,
    });
  useLayoutEffect(() => {
    const entry = draft.current;
    if (!entry) return;
    changed(true);
    // The phone may have failed to store the alert before it locked.
    const safety = assess(entry, true);
    if (safety.level !== 'urgent') return;
    let live = true;
    queueMicrotask(() => {
      if (live && draft.current === entry) warn(safety);
    });
    return () => {
      live = false;
    };
  }, [
    draft,
    changed,
    data.episodeId,
    data.trackingStatus,
    data.pregnancyContext,
    data.currentOrRecentPregnancy,
  ]);
  function update(event: FormEvent<HTMLFormElement>) {
    const form = new FormData(event.currentTarget);
    const entry = fields(
      form,
      event.target instanceof HTMLInputElement && event.target.name === 'pain'
        ? Number(event.target.value)
        : pain,
    );
    report('');
    if (!draft.current) draft.episodeId = data.episodeId;
    remember(draft, entry, form);
    changed(true);
    if (
      event.target instanceof HTMLSelectElement ||
      (event.target instanceof HTMLInputElement && event.target.name === 'symptoms')
    ) {
      setAnswer({ context: entry.pregnancy_context, selected: entry.symptoms });
    }
    if (
      checking ||
      ((event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) &&
        ['pain', 'symptoms', 'pregnancy_context'].includes(event.target.name))
    ) {
      warn(assess(entry));
    }
  }
  function changePain(next: number | null) {
    setPain(next);
    if (body.current) {
      const form = new FormData(body.current);
      const entry = fields(form, next);
      if (!draft.current) draft.episodeId = data.episodeId;
      remember(draft, entry, form);
      changed(true);
      report('');
      warn(assess(entry));
    }
  }
  function exit() {
    if (pending) return;
    askDiscard(false);
    if (result) {
      setResult(undefined);
      confirm(undefined);
      markObserved(false);
      setAnswer({ selected: [] });
      setPain(null);
      explain('');
      report('');
    }
    close();
  }
  function discard() {
    draft.current = undefined;
    draft.input = undefined;
    draft.episodeId = undefined;
    draft.retry.current = undefined;
    setAnswer({ selected: [] });
    setPain(null);
    setError('');
    report('');
    changed(false);
    exit();
  }
  const body = useRef<HTMLFormElement>(null);
  const savedNotice = useRef<HTMLParagraphElement>(null);
  const dayContext = useId();
  useLayoutEffect(() => {
    if (open && result && !warning && result.level !== 'urgent') {
      savedNotice.current?.closest('.sheet-body')?.scrollTo({ top: 0 });
      savedNotice.current?.focus({ preventScroll: true });
    } else if (open && (warning || error || issue))
      body.current?.closest('.sheet-body')?.scrollTo({ top: 0 });
  }, [open, warning, result, error, issue]);
  if (!open) return null;
  const saved = draft.current;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = localTime(new Date(), zone).date;
  const timeline = checking
    ? 'Reconnect to check your tracking.'
    : pregnancy
      ? 'Pregnancy check-in'
      : data.trackingStatus === 'cycle'
        ? 'Cycle check-in'
        : 'Daily check-in';
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    const entry = fields(form, pain);
    const local = assess(entry, true);
    warn(local);
    if (checking) return;
    const invalid = checkAnswers(entry);
    if (invalid) {
      report(invalid);
      return;
    }
    if (draft.current && draft.episodeId !== data.episodeId) {
      setError('Tracking changed. Review this draft before saving.');
      return;
    }
    draft.episodeId = data.episodeId;
    remember(draft, entry, form);
    changed(true);
    setError('');
    setPending(true);
    try {
      const response = await saveLog({
        ...entry,
        currentOrRecentPregnancy: data.currentOrRecentPregnancy || entry.currentOrRecentPregnancy,
        minimumLevel: local.level,
      });
      const safety = response?.safety;
      if (response) confirm(response);
      markObserved(hasObservation(entry));
      explain(response ? processing(response.memoryStatus) : '');
      const confirmed = safety ? higherSafety(local, safety) : local;
      warn(confirmed);
      setResult(confirmed);
      draft.current = undefined;
      draft.input = undefined;
      changed(false);
      if (safety) void refresh();
    } catch (error) {
      setError(
        'Check-in unsaved or unconfirmed. Retry with the same details. ' + errorMessage(error),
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
      {saved && draft.episodeId !== data.episodeId && (
        <div className="form-stack">
          <p role="alert">This draft belongs to a different timeline.</p>
          <button
            className="secondary"
            onClick={() => {
              draft.episodeId = data.episodeId;
              setError('Review before saving to this timeline.');
            }}
          >
            Use current timeline
          </button>
        </div>
      )}
      {discarding ? (
        <div className="form-stack">
          <p role="alert">Discard these unsaved answers? Saved entries won’t change.</p>
          <button className="primary" onClick={() => askDiscard(false)}>
            Keep editing
          </button>
          <button className="secondary" onClick={discard}>
            Discard answers
          </button>
        </div>
      ) : result ? (
        <div className="form-stack">
          <p role="status" ref={savedNotice} tabIndex={-1}>
            {phone.installed && !synced
              ? 'Saved on this phone. History updates after sync.'
              : 'Saved to your space.'}{' '}
            {detail} {result.level !== 'urgent' && result.actionAdvice.join(' ')}
          </p>
          {startPregnancy &&
            synced &&
            !checking &&
            !warning &&
            result.level !== 'urgent' &&
            synced.safety.level !== 'urgent' &&
            synced.log.log_date === today &&
            synced.log.pregnancy_context === 'current' &&
            (data.trackingStatus === 'cycle' || data.trackingStatus === 'wellbeing') && (
              <button
                className="secondary"
                onClick={() => {
                  exit();
                  startPregnancy();
                }}
              >
                Start pregnancy tracking
              </button>
            )}
          <button className="primary" onClick={exit}>
            Done
          </button>
          {prepare &&
            observed &&
            synced &&
            !warning &&
            result.level !== 'urgent' &&
            synced.safety.level !== 'urgent' && (
              <button
                className="secondary"
                onClick={() => {
                  exit();
                  prepare({
                    date: synced.log.log_date,
                    ref: {
                      kind: 'log',
                      id: synced.receipt.entryId,
                      revision: synced.receipt.revision,
                    },
                  });
                }}
              >
                Use this check-in in a visit brief
              </button>
            )}
        </div>
      ) : (
        <form
          ref={body}
          onSubmit={save}
          onInvalidCapture={(e) => warn(assess(fields(new FormData(e.currentTarget), pain), true))}
          onChange={update}
          className="form-stack"
          autoComplete="off"
        >
          <fieldset disabled={pending} className="form-stack">
            {!data.demo && (
              <label>
                <span id={dayContext + '-label'}>Check-in date</span>
                <input
                  name="recordedDay"
                  type="date"
                  aria-labelledby={dayContext + '-label'}
                  aria-describedby={dayContext}
                  defaultValue={draft.input?.day ?? selectedDay ?? today}
                  max={today}
                  required
                />
                <small id={dayContext}>{timeline}</small>
              </label>
            )}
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
            <fieldset>
              <legend>How are you feeling?</legend>
              <div className="chips">
                {moods.map((m) => (
                  <label key={m}>
                    <input
                      type="radio"
                      name="mood"
                      value={m.toLowerCase()}
                      defaultChecked={saved?.mood === m.toLowerCase()}
                    />
                    <span>{m}</span>
                  </label>
                ))}
                <label>
                  <input type="radio" name="mood" value="" />
                  <span>Leave blank</span>
                </label>
              </div>
            </fieldset>
            {(!pregnancy || answer.context) && (
              <PregnancyContextField value={saved?.pregnancy_context} />
            )}
            {!checking &&
              data.trackingStatus === 'cycle' &&
              (answer.context === 'current' || answer.context === 'uncertain') && (
                <p className="muted" role="status">
                  Saving for today pauses period estimates and reminders.
                </p>
              )}
            <fieldset>
              <legend>Bleeding or spotting</legend>
              {!pregnancy && !checking && data.trackingStatus === 'cycle' && !answer.context && (
                <small>To log a period, use Today.</small>
              )}
              <div className="chips">
                {bleedingOptions.map((s) => (
                  <label key={s}>
                    <input
                      type="checkbox"
                      name="symptoms"
                      value={symptomKey(s)}
                      defaultChecked={saved?.symptoms.includes(symptomKey(s))}
                    />
                    <span>{s}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend>What are you noticing?</legend>
              <div className="chips">
                {[
                  ...options,
                  'Chest pain',
                  'Severe abdominal pain',
                  'Difficulty breathing',
                  'Fainting',
                  'Fever with severe cramps',
                  'Self-harm thoughts',
                  ...pregnancyWarnings.filter(
                    (s) => screening === 'current' || answer.selected.includes(symptomKey(s)),
                  ),
                  ...maternalWarnings.filter(
                    (s) => screening || answer.selected.includes(symptomKey(s)),
                  ),
                ].map((s) => {
                  const value = symptomKey(s);
                  return (
                    <label key={s}>
                      <input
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
                  defaultValue={draft.input?.sleep ?? ''}
                />
              </label>
              <label>
                Glasses
                <input
                  name="water"
                  inputMode="numeric"
                  pattern="[0-9]+"
                  defaultValue={draft.input?.water ?? ''}
                />
              </label>
            </div>
            <label>
              What are you craving?
              <input name="cravings" defaultValue={draft.input?.cravings ?? ''} maxLength={500} />
            </label>
            <label>
              Notes
              <textarea
                name="notes"
                aria-label="Notes"
                defaultValue={saved?.free_text}
                rows={2}
                maxLength={4000}
                placeholder="Anything else on your mind?"
              />
            </label>
            <DeclinedAnswers saved={saved?.declined} />
          </fieldset>
          {checking && (
            <button type="button" className="secondary" onClick={() => void refresh()}>
              Check tracking again
            </button>
          )}
          {saved && !pending && (
            <button type="button" className="text-btn" onClick={() => askDiscard(true)}>
              Discard unsaved check-in
            </button>
          )}
          <div className="check-actions">
            <button className="primary" disabled={pending || checking} aria-busy={pending}>
              <Check size={19} />
              {pending ? <LoadingText>Saving</LoadingText> : error ? 'Retry save' : 'Save check-in'}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
