import { useLayoutEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { addDays } from '../../../src/domain/dates';
import { evaluateClinicalSafety } from '../../../src/domain/safety-rules';
import { plan, referenceId, type Appointment, type Plan } from '../../../src/domain/visits';
import type { saveAppointment } from '../../../src/server/appointments';
import type { Selection } from '../../../src/vault/appointment-brief';
import { ApiFailure, errorMessage, useApi, type Safety, type State } from '../api';
import { useWrite } from '../hooks/useWrite';
import type { Brief } from './RecordViewer';
import { VisitSources, type List } from './VisitSources';
import { VisitBriefPreview, type PendingPreview } from './VisitBriefPreview';

function VisitDetails({
  fields,
  update,
  enabled,
}: {
  fields: Plan;
  update: (change: Partial<Plan>) => void;
  enabled: boolean;
}) {
  const { reminder, checklist } = fields;
  const change = (index: number, patch: Partial<Plan['checklist'][number]>) =>
    update({ checklist: checklist.map((item, i) => (i === index ? { ...item, ...patch } : item)) });
  const zones =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return (
    <>
      <section className="flow">
        <label>
          Visit name
          <input
            required
            maxLength={120}
            value={fields.title}
            onChange={(e) => update({ title: e.target.value })}
          />
        </label>
        <div className="visit-dates">
          <label>
            Visit date
            <input
              type="date"
              required
              value={fields.date}
              onChange={(e) => update({ date: e.target.value })}
            />
          </label>
          <label>
            Time (optional)
            <input
              type="time"
              value={fields.time ?? ''}
              onChange={(e) => update({ time: e.target.value || null })}
            />
          </label>
        </div>
        <label>
          Visit time zone
          <input
            list="visit-zones"
            required
            value={fields.zone}
            onChange={(e) => update({ zone: e.target.value })}
          />
        </label>
        <datalist id="visit-zones">
          {['UTC', ...zones].map((zone) => (
            <option key={zone} value={zone} />
          ))}
        </datalist>
        <label className="visit-choice recent-check">
          <input
            type="checkbox"
            checked={!!reminder}
            onChange={(e) =>
              update({
                reminder: e.target.checked
                  ? { date: fields.date ? addDays(fields.date, -1) : '', time: '09:00' }
                  : null,
              })
            }
          />
          Remind me to prepare
        </label>
        {reminder && (
          <>
            <div className="visit-dates">
              <label>
                Reminder date
                <input
                  type="date"
                  required
                  value={reminder.date}
                  onChange={(e) => update({ reminder: { ...reminder, date: e.target.value } })}
                />
              </label>
              <label>
                Remind at
                <input
                  type="time"
                  required
                  value={reminder.time}
                  onChange={(e) => update({ reminder: { ...reminder, time: e.target.value } })}
                />
              </label>
            </div>
            <p className="muted">
              {enabled
                ? 'Uses the visit time zone and respects your quiet hours. If the clock changes, the first available time is used.'
                : 'Your reminders are paused. This visit will stay in your checklist.'}
            </p>
          </>
        )}
      </section>
      <section className="flow">
        <h3>Private checklist</h3>
        <p className="muted">These items stay out of the brief.</p>
        {checklist.map((item, i) => (
          <div className="visit-row" key={i}>
            <label className="recent-check">
              <input
                type="checkbox"
                checked={item.done}
                onChange={(e) => change(i, { done: e.target.checked })}
                aria-label={'Complete item ' + (i + 1)}
              />
            </label>
            <input
              required
              aria-label={'Checklist item ' + (i + 1)}
              value={item.text}
              maxLength={500}
              onChange={(e) => change(i, { text: e.target.value })}
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={'Remove item ' + (i + 1)}
              onClick={() => update({ checklist: checklist.filter((_, n) => n !== i) })}
            >
              <Trash2 size={18} />
            </button>
          </div>
        ))}
        {checklist.length < 30 && (
          <button
            type="button"
            className="text-btn"
            onClick={() => update({ checklist: [...checklist, { text: '', done: false }] })}
          >
            <Plus size={16} />
            Add checklist item
          </button>
        )}
      </section>
      <label className="visit-choice recent-check">
        <input
          type="checkbox"
          checked={fields.includeAppointment}
          onChange={(e) => update({ includeAppointment: e.target.checked })}
        />
        Include visit name, date and time in the brief
      </label>
    </>
  );
}
export type VisitProps = {
  data: State;
  refresh: () => Promise<void>;
  warn: (value: Safety) => void;
  kept: (brief: Brief) => void;
};
type EditProps = VisitProps & {
  before?: Appointment;
  latest?: Appointment;
  standalone: boolean;
  exit: () => void;
  saved: (a: Appointment) => void;
  lock: (v: boolean) => void;
  reload: () => void;
  dirty: (d: boolean) => void;
};
export function VisitEditor({
  data,
  refresh,
  warn,
  kept,
  before,
  latest,
  standalone,
  exit,
  saved,
  lock,
  reload,
  dirty,
}: EditProps) {
  const api = useApi(),
    write = useWrite(data);
  const [fields, edit] = useState<Plan>(() =>
    before
      ? plan.strip().parse(before)
      : {
          title: '',
          date: '',
          time: null,
          zone: data.profile.timezone,
          questions: [],
          checklist: [],
          reminder: null,
          includeAppointment: false,
          range: { from: addDays(data.date, -59), to: data.date },
          selected: [],
        },
  );
  const [list, accept] = useState<List>();
  const [preview, show] = useState<PendingPreview>();
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const [confirm, ask] = useState(false);
  const [attempt, compare] = useState(0);
  const top = useRef<HTMLDivElement>(null),
    issue = useRef<HTMLParagraphElement>(null);
  const modified =
    !standalone &&
    (!before || JSON.stringify(fields) !== JSON.stringify(plan.strip().parse(before)));
  const conflict = !!before && !!latest && before.revision < latest.revision;
  const set = (patch: Partial<Plan>) => {
    report('');
    edit({ ...fields, ...patch });
    dirty(true);
  };
  useLayoutEffect(() => {
    if (!data.safetyNotice) top.current?.closest('.sheet-body')?.scrollTo({ top: 0 });
  }, [preview?.copy.previewId, conflict]);
  useLayoutEffect(() => {
    if (error && !data.safetyNotice) issue.current?.focus();
  }, [error]);
  function check() {
    const safety = evaluateClinicalSafety({
      mode: data.profile.mode,
      currentOrRecentPregnancy: data.currentOrRecentPregnancy,
      text: [fields.title, ...fields.questions, ...fields.checklist.map((c) => c.text)].join('. '),
    });
    if (safety.level === 'urgent') warn(safety);
  }
  async function submit(action: 'save' | 'cancel' | 'preview') {
    if (busy || conflict) return;
    if (action !== 'cancel') check();
    wait(true);
    lock(true);
    report('');
    try {
      if (action === 'preview') {
        if (!list || modified)
          throw new Error('Save any visit changes and check your entries first.');
        const available = new Set(list.items.map((row) => referenceId(row.ref)));
        if (fields.selected.some((ref) => !available.has(referenceId(ref))))
          throw new Error('Review the selections outside this list before preparing a brief.');
        if (fields.questions.some((q) => !q.trim()))
          throw new Error('Write or remove any empty questions.');
        const selection: Selection = {
          appointmentId: before?.id ?? null,
          appointmentRevision: before?.revision ?? null,
          range: fields.range,
          questions: fields.questions.map((q) => q.trim()),
          includeAppointment: fields.includeAppointment,
          selected: fields.selected,
          omissions: { stamp: list.stamp, count: list.total - fields.selected.length },
        };
        const copy = await api<PendingPreview['copy']>('vault/visit-brief', {
          action: 'preview',
          selection,
        });
        if (!copy.preview || !copy.page || !copy.pdfBase64 || !copy.previewId || !copy.markdown)
          throw new Error('Preview incomplete. Try again.');
        show({ copy, selection });
      } else {
        const value = plan.safeParse(fields);
        if (action === 'save' && !value.success)
          throw new Error('Check the visit name, dates, time zone and any empty items.');
        const { appointment } = await write<ReturnType<typeof saveAppointment>>(
          before ? 'appointments/' + before.id : 'appointments',
          action === 'cancel' ? { cancel: true } : value.data!,
          before?.revision,
        );
        dirty(false);
        saved(appointment);
        await refresh();
      }
    } catch (e) {
      report(errorMessage(e));
      if (e instanceof ApiFailure && [404, 409, 412].includes(e.status)) {
        reload();
        compare((n) => n + 1);
      }
    } finally {
      wait(false);
      lock(false);
    }
  }
  const addQuestion = (value: string) => set({ questions: [...fields.questions, value] });
  const back = () => {
    show(undefined);
    reload();
    compare((n) => n + 1);
  };
  return (
    <div ref={top} className="form-stack">
      {conflict && latest && (
        <div role="alert" className="access-note">
          <h3>{latest.cancelledAt ? 'Visit cancelled' : 'This visit changed elsewhere'}</h3>
          <p>
            {latest.title} · {latest.date} {latest.time} · {latest.zone}
          </p>
          <p>Your earlier changes have not been applied.</p>
          {!latest.cancelledAt && (
            <details>
              <summary>Compare saved notes</summary>
              {latest.questions.map((q, i) => (
                <p key={i}>{q}</p>
              ))}
              {latest.checklist.map((c, i) => (
                <p key={i}>
                  {c.done ? 'Done · ' : ''}
                  {c.text}
                </p>
              ))}
            </details>
          )}
          <button
            type="button"
            className="secondary"
            onClick={() => {
              dirty(false);
              saved(latest);
            }}
          >
            Discard my edits and open latest
          </button>
        </div>
      )}
      {preview ? (
        <VisitBriefPreview
          preview={preview}
          back={back}
          kept={kept}
          lock={lock}
          changed={conflict}
        />
      ) : (
        <>
          <form
            className="form-stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit(modified ? 'save' : 'preview');
            }}
          >
            <fieldset disabled={busy || conflict} className="form-stack">
              {!standalone && (
                <VisitDetails fields={fields} update={set} enabled={data.remindersEnabled} />
              )}
              <section className="flow">
                <h3>Questions for my visit</h3>
                {fields.questions.map((question, i) => (
                  <div className="visit-row" key={i}>
                    <input
                      aria-label={'Question ' + (i + 1)}
                      required
                      maxLength={500}
                      value={question}
                      onChange={(e) =>
                        set({
                          questions: fields.questions.map((q, n) => (i === n ? e.target.value : q)),
                        })
                      }
                    />
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={'Remove question ' + (i + 1)}
                      onClick={() => set({ questions: fields.questions.filter((_, n) => n !== i) })}
                    >
                      <Trash2 size={18} />
                    </button>
                  </div>
                ))}
                {fields.questions.length < 30 && (
                  <>
                    <button type="button" className="text-btn" onClick={() => addQuestion('')}>
                      <Plus size={16} />
                      Write a question
                    </button>
                    <details>
                      <summary>Choose a question to edit</summary>
                      {[
                        'Which changes should I call about?',
                        'Which activities are right for me?',
                        'When should we follow up?',
                      ].map((q) => (
                        <button
                          type="button"
                          className="text-btn"
                          key={q}
                          disabled={fields.questions.includes(q)}
                          onClick={() => addQuestion(q)}
                        >
                          {q}
                        </button>
                      ))}
                    </details>
                  </>
                )}
              </section>
              <VisitSources
                fields={fields}
                update={set}
                list={list}
                accept={accept}
                revision={attempt + '-' + data.scheduleRevision}
              />
              {error && (
                <p className="access-error" role="alert" tabIndex={-1} ref={issue}>
                  {error}
                </p>
              )}
              {modified ? (
                <button className="primary" type="submit">
                  {busy ? 'Saving…' : before ? 'Save changes' : 'Save appointment'}
                </button>
              ) : (
                <button className="primary" type="submit" disabled={!list || busy}>
                  {busy ? 'Preparing…' : 'Preview one-page brief'}
                </button>
              )}
              {before &&
                (confirm ? (
                  <div className="flow">
                    <p>
                      Cancel the appointment and its reminder? Previous briefs will be marked out of
                      date. Downloaded copies stay unchanged.
                    </p>
                    <button type="button" className="secondary" onClick={() => submit('cancel')}>
                      Confirm cancellation
                    </button>
                    <button type="button" className="text-btn" onClick={() => ask(false)}>
                      Keep appointment
                    </button>
                  </div>
                ) : (
                  <button type="button" className="text-btn" onClick={() => ask(true)}>
                    Cancel appointment
                  </button>
                ))}
            </fieldset>
          </form>
          <button type="button" className="text-btn" disabled={busy} onClick={exit}>
            All visits
          </button>
        </>
      )}
    </div>
  );
}
