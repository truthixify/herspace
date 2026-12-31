import { LoadingText } from './LoadingText';
import { pregnancyContext, pregnancyLabels } from '../../../src/domain/tracking';
import { PregnancyContextField } from './PregnancyContextField';
import { periodSafety } from '../../../src/domain/period';
import { localTime } from '../../../src/domain/dates';
import {
  fieldName,
  observationText,
  checkAnswers,
  safetyFloor,
  type DeviceScreen,
} from '../../../src/domain/check-in';
import { DeclinedAnswers, declinedFields } from './DeclinedAnswers';
import { useState, useRef, useLayoutEffect, type FormEvent } from 'react';
import type { HistoryItem } from '../../../src/server/history';
import { evaluateClinicalSafety } from '../../../src/domain/safety-rules';
import {
  ApiFailure,
  interruptedRequest,
  errorMessage,
  shortDate,
  useApi,
  type Safety,
  type State,
} from '../api';
import { receiptSchema, confirmsMinimum } from '../logReceipt';
import { validateSpace } from '../access/session';
import { entryLabels } from '../access/Removal';

export function EntryFacts({ item }: { item: HistoryItem }) {
  const v = item.value;
  const rows: [string, string | number | null | undefined][] = [];
  if ('startsAt' in v)
    rows.push(
      ['Visit', v.title],
      ['Date', shortDate(v.date, true)],
      ['Time', v.time],
      ['Time zone', v.zone],
      ['Status', v.cancelledAt ? 'Cancelled' : 'Planned'],
      ['Questions', v.questions.join(' · ')],
      ['Checklist', v.checklist.map((i) => (i.done ? 'Done — ' : '') + i.text).join(' · ')],
    );
  else if ('start_date' in v)
    rows.push(
      ['First day', shortDate(v.start_date, true)],
      ['Last day', v.end_date ? shortDate(v.end_date, true) : 'No end logged'],
      ['Flow', v.flow_intensity],
      ['Notes', v.notes],
    );
  else if ('log_date' in v)
    rows.push(
      ['Day', shortDate(v.log_date, true)],
      ['Mood', v.mood],
      ['Energy', v.energy_level === null ? null : v.energy_level + '/5'],
      ['Pain', v.pain_level === null ? null : v.pain_level + '/10'],
      ['Sleep', v.sleep_hours === null ? null : v.sleep_hours + ' h'],
      ['Hydration', v.hydration_glasses === null ? null : v.hydration_glasses + ' glasses'],
      ['Pregnancy context', v.pregnancy_context ? pregnancyLabels[v.pregnancy_context] : null],
      ['Symptoms', v.symptoms_json.map((s) => s.replaceAll('_', ' ')).join(', ')],
      ['Movements', v.fetal_kicks],
      ['Cravings', v.cravings],
      ['Notes', v.free_text],
      ['Prefer not to say', v.declined_json?.map((key) => fieldName[key]).join(', ')],
    );
  else if ('activity_id' in v)
    rows.push(
      ['Activity', v.activity_title],
      [
        'Session',
        v.completed_at
          ? 'Completed'
          : item.timer?.state === 'cancelled'
            ? 'Cancelled'
            : item.timer?.state === 'running'
              ? 'Running'
              : item.timer?.state === 'paused'
                ? 'Paused'
                : 'Unfinished',
      ],
      [
        'Time recorded',
        item.timer && item.timer.state !== 'running'
          ? Math.floor(item.timer.elapsedMs / 1000) + ' seconds'
          : null,
      ],
      ['Pain before', v.pain_before === null ? null : v.pain_before + '/10'],
      ['Pain after', v.pain_after === null ? null : v.pain_after + '/10'],
      [
        'How it felt',
        v.helped === null
          ? null
          : v.helped === 1
            ? 'Helped'
            : v.helped === -1
              ? 'Didn’t help'
              : 'Unsure',
      ],
      ['Notes', v.notes],
    );
  else if ('transcript' in v) rows.push(['Message', v.transcript], ['Reply', v.reply_text]);
  else
    rows.push(
      ['Document', v.filename],
      ['Review', item.reviewStatus],
      ['Summary', v.summary],
      ['Brief', v.outdated ? 'Out of date' : null],
    );
  return (
    <dl className="entry-facts">
      {rows.map(([key, value]) =>
        value != null && value !== '' ? (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{value}</dd>
          </div>
        ) : null,
      )}
    </dl>
  );
}

function Fields({ item, date }: { item: HistoryItem; date: string }) {
  const v = item.value;
  const notes = (text: string, field = 'notes') => (
    <label>
      Notes
      <textarea aria-label="Notes" name={field} defaultValue={text} maxLength={4000} rows={3} />
    </label>
  );
  const pain = (label: string, key: string, value: number | null) => (
    <label>
      {label}
      <input
        type="number"
        inputMode="numeric"
        name={key}
        min="0"
        max="10"
        defaultValue={value ?? ''}
      />
    </label>
  );
  if ('start_date' in v)
    return (
      <>
        <label>
          First day
          <input type="date" name="start_date" required defaultValue={v.start_date} max={date} />
        </label>
        <label>
          Last day
          <input type="date" name="end_date" defaultValue={v.end_date ?? ''} max={date} />
        </label>
        <label>
          Flow
          <select name="flow_intensity" defaultValue={v.flow_intensity}>
            {['spotting', 'light', 'medium', 'heavy'].map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
        </label>
        {notes(v.notes)}
      </>
    );
  if ('log_date' in v)
    return (
      <>
        <label>
          Date of entry
          <input type="date" name="log_date" required defaultValue={v.log_date} max={date} />
        </label>
        {item.kind === 'movement' ? (
          <label>
            Movements
            <input
              type="number"
              inputMode="numeric"
              name="fetal_kicks"
              defaultValue={v.fetal_kicks ?? ''}
              min="1"
              required
            />
          </label>
        ) : (
          <>
            <label>
              Mood
              <select name="mood" defaultValue={v.mood ?? ''}>
                <option value="">No mood logged</option>
                {['calm', 'happy', 'sensitive', 'anxious', 'low', 'exhausted'].map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-3">
              {pain('Pain out of 10', 'pain_level', v.pain_level)}
              <label>
                Energy out of 5
                <input
                  name="energy_level"
                  type="number"
                  min="1"
                  max="5"
                  defaultValue={v.energy_level ?? ''}
                />
              </label>
              <label>
                Hours of sleep
                <input
                  name="sleep_hours"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  max="24"
                  step="any"
                  defaultValue={v.sleep_hours ?? ''}
                />
              </label>
              <label>
                Glasses of water
                <input
                  name="hydration_glasses"
                  type="number"
                  min="0"
                  defaultValue={v.hydration_glasses ?? ''}
                />
              </label>
            </div>
            {(!item.episodeId || v.pregnancy_context) && (
              <PregnancyContextField value={v.pregnancy_context} />
            )}
            <label>
              Symptoms, separated by commas
              <textarea
                rows={2}
                name="symptoms"
                defaultValue={v.symptoms_json.map((s) => s.replaceAll('_', ' ')).join(', ')}
              />
            </label>
            {v.fetal_kicks !== null && (
              <label>
                Movements
                <input type="number" name="fetal_kicks" min="0" defaultValue={v.fetal_kicks} />
              </label>
            )}
            <label>
              What are you craving?
              <input name="cravings" defaultValue={v.cravings ?? ''} maxLength={500} />
            </label>
            {notes(v.free_text, 'free_text')}
            <DeclinedAnswers saved={v.declined_json} />
          </>
        )}
      </>
    );
  if ('activity_id' in v)
    return (
      <>
        {pain('Pain before, out of 10', 'pain_before', v.pain_before)}
        {v.completed_at && (
          <>
            {pain('Pain after, out of 10', 'pain_after', v.pain_after)}
            <label>
              How did it feel?
              <select name="helped" defaultValue={v.helped ?? ''}>
                <option value="">No feedback</option>
                <option value="1">Helped</option>
                <option value="0">Unsure</option>
                <option value="-1">Didn’t help</option>
              </select>
            </label>
          </>
        )}
        {notes(v.notes)}
      </>
    );
  return null;
}
function fields(form: HTMLFormElement) {
  const values = new FormData(form);
  const result: Record<string, string | number | string[] | null> = {};
  for (const [key, field] of values) {
    const value = String(field);
    const control = form.elements.namedItem(key);
    if (key === 'symptoms')
      result[key] = value
        .split(',')
        .map((v) => v.trim().replaceAll(' ', '_'))
        .filter(Boolean);
    else if (key === 'notes' || key === 'free_text') result[key] = value;
    else if (key === 'helped' || (control instanceof HTMLInputElement && control.type === 'number'))
      result[key] = value ? Number(value) : null;
    else result[key] = value || null;
  }
  if (values.has('free_text')) result.declined = declinedFields(values);
  return result;
}

export type DraftChanges = ReturnType<typeof fields>;
function applyChanges(form: HTMLFormElement, draft: DraftChanges) {
  for (const [key, value] of Object.entries(draft)) {
    if (key === 'declined' && Array.isArray(value)) {
      for (const input of form.querySelectorAll<HTMLInputElement>('input[name=declined]'))
        input.checked = value.includes(input.value);
    } else {
      const node = form.elements.namedItem(key);
      if (
        node instanceof HTMLInputElement ||
        node instanceof HTMLTextAreaElement ||
        node instanceof HTMLSelectElement
      )
        node.value = Array.isArray(value)
          ? value.map((s) => s.replaceAll('_', ' ')).join(', ')
          : String(value ?? '');
    }
  }
}
async function confirmCorrection<T>(
  submit: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
) {
  const delays = [1000, 3000];
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await submit(AbortSignal.any([signal, AbortSignal.timeout(15000)]));
    } catch (error) {
      if (!interruptedRequest(error)) throw error;
      if (attempt >= delays.length || document.hidden || !navigator.onLine)
        throw new Error(
          'The save may have reached HerSpace. Reconnect and use Save correction again to confirm it.',
        );
      await new Promise<void>((resolve, reject) => {
        const stop = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = window.setTimeout(() => {
          signal.removeEventListener('abort', stop);
          resolve();
        }, delays[attempt]);
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) stop();
      });
      if (document.hidden) throw new Error('Reopen the correction to check whether it was saved.');
    }
  }
}

export function Correction({
  item,
  data,
  cancel,
  latest,
  retained,
  done,
  warn,
  warning,
}: {
  item: HistoryItem;
  data: State;
  cancel: () => void;
  latest: (next: HistoryItem, changes: DraftChanges, merge: boolean) => void;
  retained?: DraftChanges;
  done: (next: HistoryItem, state: State, before: State) => void;
  warn: (s: Safety) => void;
  warning?: string;
}) {
  const api = useApi();
  const [error, report] = useState('');
  const [busy, setBusy] = useState(false);
  const [conflict, set] = useState<HistoryItem>();
  const [review, show] = useState<{ edits: DraftChanges; screen: DeviceScreen }>();
  const form = useRef<HTMLFormElement>(null);
  const base = useRef<DraftChanges>({});
  const initial = useRef(data);
  const restored = useRef(false);
  const operation = useRef<{ changes: string; id: string } | undefined>(undefined);
  const pending = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  useLayoutEffect(() => {
    if (!form.current || restored.current) return;
    restored.current = true;
    base.current = fields(form.current);
    if (retained) applyChanges(form.current, retained);
  }, [retained]);
  const url = 'history/' + item.kind + '/' + encodeURIComponent(item.id);
  useLayoutEffect(() => {
    form.current?.closest('.sheet-body')?.scrollTo({ top: 0 });
  }, [conflict, review, warning, error]);
  function assessCorrection(patch: DraftChanges) {
    const safety =
      item.kind === 'period'
        ? periodSafety(
            String(patch.flow_intensity),
            String(patch.notes ?? ''),
            data.currentOrRecentPregnancy,
          )
        : evaluateClinicalSafety({
            mode: data.profile.mode,
            currentOrRecentPregnancy: data.currentOrRecentPregnancy || !!item.episodeId,
            pregnancyContext: pregnancyContext.safeParse(patch.pregnancy_context).data,
            symptoms: Array.isArray(patch.symptoms) ? patch.symptoms : [],
            painLevel:
              [patch.pain_level, patch.pain_before, patch.pain_after]
                .filter((p): p is number => typeof p === 'number')
                .sort((a, b) => b - a)[0] ?? null,
            text: observationText({
              free_text: String(patch.free_text ?? patch.notes ?? ''),
              cravings: String(patch.cravings ?? ''),
            }),
          });
    warn(safety);
    return safety;
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || pending.current || conflict) return;
    report('');
    if (!review) {
      const patch = fields(e.currentTarget);
      const safety = assessCorrection(patch);
      if ('free_text' in patch) {
        const invalid = checkAnswers({
          ...patch,
          declined: declinedFields(new FormData(e.currentTarget)),
        });
        if (invalid) {
          report(invalid);
          return;
        }
      }
      const changes = Object.fromEntries(
        Object.entries(patch).filter(
          ([key, value]) => JSON.stringify(value) !== JSON.stringify(base.current[key]),
        ),
      );
      if (!Object.keys(changes).length) {
        report('There are no changes to save.');
        return;
      }
      show({
        edits: changes,
        screen: safetyFloor(safety, data.currentOrRecentPregnancy || !!item.episodeId),
      });
      return;
    }
    const datesOnly = Object.keys(review.edits).every((key) =>
      ['start_date', 'end_date', 'log_date'].includes(key),
    );
    // For a date-only merge the service already has the reviewed observations.
    const body =
      datesOnly && !review.screen.currentOrRecentPregnancy
        ? review.edits
        : { ...review.edits, ...review.screen };
    const changes = JSON.stringify(body);
    if (operation.current?.changes !== changes)
      operation.current = { changes, id: crypto.randomUUID() };
    const key = operation.current.id;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const {
        item: next,
        state,
        safety,
        receipt,
        memoryStatus,
      } = await confirmCorrection(
        (signal) =>
          api<{
            item: HistoryItem;
            state: State;
            safety?: Safety | null;
            receipt: unknown;
            memoryStatus: string;
          }>(
            url,
            body,
            'PATCH',
            {
              'If-Match': '"' + item.revision + '"',
              'Idempotency-Key': key,
            },
            signal,
          ),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (safety) warn(safety);
      const proof = receiptSchema.safeParse(receipt);
      if (
        !proof.success ||
        ((!proof.data.replayed || safety != null) && !confirmsMinimum(review.screen, safety)) ||
        ((review.screen.minimumLevel === 'urgent' || safety?.level === 'urgent') &&
          memoryStatus !== 'off') ||
        proof.data.clientEventId !== key ||
        proof.data.entryId !== item.id ||
        proof.data.revision !== item.revision + 1 ||
        next?.id !== item.id ||
        next.kind !== item.kind ||
        next.revision !== proof.data.revision ||
        next.episodeId !== item.episodeId ||
        next.origin !== item.origin ||
        next.occurredAt !== item.occurredAt ||
        next.timeZone !== item.timeZone ||
        next.localDate !== (review.edits.start_date ?? review.edits.log_date ?? item.localDate)
      )
        throw new Error('Couldn’t confirm the new version. Check History before saving again.');
      if (!__HERSPACE_DEV__) validateSpace(state, true);
      done(next, state, initial.current);
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ApiFailure && e.status === 412) {
        try {
          const saved = await api<HistoryItem>(url, undefined, 'GET', {}, controller.signal);
          if (
            saved.id !== item.id ||
            saved.kind !== item.kind ||
            saved.episodeId !== item.episodeId ||
            saved.revision <= item.revision
          )
            throw new Error('Couldn’t confirm the saved version. Check History.');
          set(saved);
        } catch (error) {
          report(errorMessage(error));
        }
      } else report(errorMessage(e));
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <form
      className="form-stack"
      ref={form}
      onSubmit={submit}
      autoComplete="off"
      onInvalidCapture={(e) => assessCorrection(fields(e.currentTarget))}
      onChange={(e) => {
        if (
          e.target instanceof HTMLSelectElement &&
          ['flow_intensity', 'pregnancy_context'].includes(e.target.name)
        )
          assessCorrection(fields(e.currentTarget));
      }}
    >
      {error && (
        <p className="access-error" role="alert">
          {error}
        </p>
      )}
      {conflict ? (
        <>
          <p role="alert" className="access-note">
            This entry changed while you were editing. Nothing was overwritten. Compare the saved
            entry with your changes below.
          </p>
          <h3>Saved version {conflict.revision}</h3>
          <EntryFacts item={conflict} />
          <p>
            Keep your edited fields and take the other changes from the saved version. Review again
            before saving. You can also use the saved version and reopen your draft until you close
            History.
          </p>
          <button
            type="button"
            className="primary"
            onClick={() => latest(conflict, review!.edits, true)}
          >
            Review my edits on this version
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => latest(conflict, review!.edits, false)}
          >
            Use saved version
          </button>
          <h3>Your changes</h3>
        </>
      ) : review ? (
        <>
          <h3>Review your changes</h3>
          <p>
            Updating this {entryLabels[item.kind].toLowerCase()} can change estimates, totals,
            reminders and future visit briefs. Downloaded copies stay as they were.
          </p>
          <button
            className="secondary"
            type="button"
            disabled={busy}
            onClick={() => show(undefined)}
          >
            Keep editing
          </button>
        </>
      ) : (
        <>
          <h3>Edit {entryLabels[item.kind].toLowerCase()}</h3>
          {retained && (
            <p className="access-note" role="status">
              Your draft is applied to version {item.revision}. Check the combined details before
              saving.
            </p>
          )}
          <small>Use the date in {item.timeZone}, where this entry was recorded.</small>
        </>
      )}
      <fieldset className="form-stack" disabled={!!review || busy}>
        <Fields item={item} date={localTime(new Date(data.syncedAt), item.timeZone).date} />
      </fieldset>
      {!conflict && (
        <button className="primary" disabled={busy}>
          {busy ? (
            <LoadingText>Confirming your correction</LoadingText>
          ) : review ? (
            'Save correction'
          ) : (
            'Review changes'
          )}
        </button>
      )}
      <button className="text-btn" type="button" disabled={busy} onClick={cancel}>
        Cancel
      </button>
    </form>
  );
}
