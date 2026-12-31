import { LoadingText } from './LoadingText';
import { useLayoutEffect, useRef, useState } from 'react';
import {
  CalendarDays,
  CheckSquare,
  ChevronDown,
  ClipboardList,
  MessageCirclePlus,
  Trash2,
} from 'lucide-react';
import { addDays } from '../../../src/domain/dates';
import { evaluateClinicalSafety } from '../../../src/domain/safety-rules';
import { safetyFloor } from '../../../src/domain/check-in';
import { confirmsMinimum } from '../logReceipt';
import {
  dateRange,
  plan,
  referenceId,
  type Appointment,
  type Plan,
} from '../../../src/domain/visits';
import type { saveAppointment } from '../../../src/server/appointments';
import type { Selection } from '../../../src/vault/appointment-brief';
import { ApiFailure, errorMessage, shortDate, useApi, type Safety, type State } from '../api';
import { useWrite } from '../hooks/useWrite';
import type { Brief } from './RecordViewer';
import { VisitSources, type BriefEntry, type List } from './VisitSources';
import { VisitBriefPreview, type PendingPreview } from './VisitBriefPreview';

function VisitDetails({
  fields,
  update,
  enabled,
  saved,
}: {
  fields: Plan;
  update: (change: Partial<Plan>) => void;
  enabled: boolean;
  saved: boolean;
}) {
  const { reminder, checklist } = fields;
  const [editing, showSchedule] = useState(!saved);
  const change = (index: number, patch: Partial<Plan['checklist'][number]>) =>
    update({ checklist: checklist.map((item, i) => (i === index ? { ...item, ...patch } : item)) });
  const zones =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return (
    <>
      {!editing && (
        <button className="visit-summary" type="button" onClick={() => showSchedule(true)}>
          <CalendarDays size={21} />
          <span>
            <strong>{fields.title}</strong>
            <small>
              {shortDate(fields.date, true)} {fields.time} · {fields.zone.replaceAll('_', ' ')}
            </small>
            {reminder && (
              <small>
                Reminder · {shortDate(reminder.date, true)} at {reminder.time}
              </small>
            )}
          </span>
          <span className="visit-edit">Edit</span>
        </button>
      )}
      {editing && (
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
                onChange={(e) => {
                  const date = e.target.value;
                  update({
                    date,
                    ...(date && reminder && !reminder.date
                      ? { reminder: { ...reminder, date: addDays(date, -1) } }
                      : {}),
                  });
                }}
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
          <details className="visit-zone">
            <summary>Time zone · {fields.zone.replaceAll('_', ' ') || 'Choose'}</summary>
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
          </details>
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
                  ? 'Uses the visit time zone and quiet hours. Clock changes use the first available time.'
                  : 'Reminders paused. The visit stays in your checklist.'}
              </p>
            </>
          )}
        </section>
      )}
      <section className="visit-extra" aria-label="Private checklist">
        {!!checklist.length && (
          <h3>
            Private checklist{' '}
            <small>
              {checklist.filter((item) => item.done).length} of {checklist.length} done
            </small>
          </h3>
        )}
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
            <textarea
              rows={2}
              required
              aria-label={'Checklist item ' + (i + 1)}
              placeholder="Something to bring"
              autoFocus={!item.text}
              value={item.text}
              maxLength={500}
              onChange={(e) => change(i, { text: e.target.value.replace(/[\r\n]+/g, ' ') })}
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
            <CheckSquare size={18} />
            Add checklist item
          </button>
        )}
        {!!checklist.length && <small>This list stays out of your brief.</small>}
      </section>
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
  preview?: PendingPreview;
  show: (preview: PendingPreview) => void;
  back: () => void;
  before?: Appointment;
  entry?: BriefEntry;
  latest?: Appointment;
  standalone: boolean;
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
  preview,
  show,
  back,
  entry,
  latest,
  standalone,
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
          range: entry
            ? { from: entry.date, to: entry.date }
            : { from: addDays(data.date, -59), to: data.date },
          selected: entry && 'ref' in entry ? [entry.ref] : [],
        },
  );
  const [list, accept] = useState<List>();
  const [records, showRecords] = useState(standalone);
  const hasContent = !!(
    fields.questions.length ||
    fields.includeAppointment ||
    fields.selected.length
  );
  const recordsSection = useRef<HTMLDivElement>(null);
  const [enteringRecords, enterRecords] = useState(false);
  useLayoutEffect(() => {
    if (enteringRecords && !data.safetyNotice) {
      recordsSection.current?.focus({ preventScroll: true });
      recordsSection.current?.scrollIntoView({ block: 'start' });
      enterRecords(false);
    }
  }, [enteringRecords, data.safetyNotice]);
  const [error, report] = useState('');
  const [pending, wait] = useState<'save' | 'cancel' | 'preview'>();
  const busy = pending !== undefined;
  const [confirm, ask] = useState(false);
  const [attempt, compare] = useState(0);
  const top = useRef<HTMLDivElement>(null),
    issue = useRef<HTMLParagraphElement>(null);
  const modified =
    !standalone &&
    (!before || JSON.stringify(fields) !== JSON.stringify(plan.strip().parse(before)));
  const conflict = !!before && !!latest && before.revision < latest.revision;
  const reportChanged = preview?.selection.selected.some((ref) => {
    if (ref.kind !== 'report') return false;
    const current = data.records.find((record) => record.id === ref.id);
    return (
      !current ||
      current.revision !== ref.revision ||
      current.sourceVersion !== ref.version ||
      current.boxSource?.superseded
    );
  });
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
    return safetyFloor(safety, data.currentOrRecentPregnancy);
  }
  async function submit(action: 'save' | 'cancel' | 'preview') {
    if (busy || conflict) return;
    const screen = action === 'cancel' ? {} : check();
    wait(action);
    lock(true);
    report('');
    try {
      if (action === 'preview') {
        if (modified || (!list && records))
          throw new Error('Check your records and save any visit changes first.');
        const current =
          list ?? (await api<List>('vault/brief-sources?' + new URLSearchParams(fields.range)));
        const available = new Set(current.items.map((row) => referenceId(row.ref)));
        if (fields.selected.some((ref) => !available.has(referenceId(ref)))) {
          showRecords(true);
          throw new Error('Review the selections outside this list.');
        }
        if (fields.questions.some((q) => !q.trim()))
          throw new Error('Write or remove any empty questions.');
        const selection: Selection = {
          appointmentId: before?.id ?? null,
          appointmentRevision: before?.revision ?? null,
          range: fields.range,
          questions: fields.questions.map((q) => q.trim()),
          includeAppointment: fields.includeAppointment,
          selected: fields.selected,
          omissions: { stamp: current.stamp, count: current.total - fields.selected.length },
        };
        const copy = await api<PendingPreview['copy']>('vault/visit-brief', {
          action: 'preview',
          selection,
          ...screen,
        });
        if (copy.safety?.level === 'urgent') warn(copy.safety);
        if (
          !copy.preview ||
          !copy.page ||
          !copy.pdfBase64 ||
          !copy.previewId ||
          !copy.markdown ||
          !confirmsMinimum(screen, copy.safety)
        )
          throw new Error('Preview incomplete. Try again.');
        show({ copy, selection });
      } else {
        const value = plan.safeParse(fields);
        if (action === 'save' && !value.success)
          throw new Error('Check the visit name, dates, time zone and any empty items.');
        const { appointment } = await write<ReturnType<typeof saveAppointment>>(
          before ? 'appointments/' + before.id : 'appointments',
          action === 'cancel' ? { cancel: true } : { ...value.data, ...screen },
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
      wait(undefined);
      lock(false);
    }
  }
  const addQuestion = (value: string) => set({ questions: [...fields.questions, value] });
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
      {preview && reportChanged ? (
        <div className="form-stack">
          <p role="alert" className="access-note">
            A reviewed result changed or was removed. Check the report and reselect results.
          </p>
          <button type="button" className="secondary" onClick={back}>
            Change selection
          </button>
        </div>
      ) : preview ? (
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
            onInvalidCapture={(e) => {
              const container = e.target instanceof Element ? e.target.closest('details') : null;
              if (container) container.open = true;
              check();
            }}
            onSubmit={(e) => {
              e.preventDefault();
              if (!modified && !hasContent && !standalone && !records) {
                check();
                showRecords(true);
                enterRecords(true);
                return;
              }
              void submit(modified ? 'save' : 'preview');
            }}
          >
            <fieldset disabled={busy || conflict} className="form-stack visit-editor">
              {entry && (
                <p className="access-note">
                  {'report' in entry
                    ? 'Choose the reviewed results to include.'
                    : 'One entry selected. Adjust dates or add a question.'}
                </p>
              )}
              {!standalone && (
                <VisitDetails
                  fields={fields}
                  update={set}
                  enabled={data.remindersEnabled}
                  saved={!!before}
                />
              )}
              <section className="visit-extra" aria-label="Questions for my visit">
                {!!fields.questions.length && <h3>Questions for my visit</h3>}
                {fields.questions.map((question, i) => (
                  <div className="visit-row" key={i}>
                    <textarea
                      rows={2}
                      aria-label={'Question ' + (i + 1)}
                      placeholder="What would you like to ask?"
                      autoFocus={!question}
                      required
                      maxLength={500}
                      value={question}
                      onChange={(e) =>
                        set({
                          questions: fields.questions.map((q, n) =>
                            i === n ? e.target.value.replace(/[\r\n]+/g, ' ') : q,
                          ),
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
                      <MessageCirclePlus size={18} />
                      Write a question
                    </button>
                    <details className="visit-ideas">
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
                          onClick={(e) => {
                            const choices = e.currentTarget.closest('details');
                            if (choices) choices.open = false;
                            addQuestion(q);
                          }}
                        >
                          {q}
                        </button>
                      ))}
                    </details>
                  </>
                )}
              </section>
              {!standalone && (
                <label className="visit-choice recent-check">
                  <input
                    type="checkbox"
                    checked={fields.includeAppointment}
                    onChange={(e) => set({ includeAppointment: e.target.checked })}
                  />
                  Include visit details in my brief
                </label>
              )}
              {before && (hasContent || records || modified) && (
                <button
                  type="button"
                  className="visit-summary visit-pick"
                  aria-expanded={records}
                  onClick={() => {
                    if (records && !dateRange.safeParse(fields.range).success) {
                      report('Choose a valid date range before closing your records.');
                      return;
                    }
                    report('');
                    if (records && !fields.selected.length) accept(undefined);
                    if (!records) enterRecords(true);
                    showRecords(!records);
                  }}
                >
                  <ClipboardList size={18} />
                  <span>
                    {fields.selected.length
                      ? 'Records in brief · ' + fields.selected.length
                      : 'Add records to brief'}
                  </span>
                  <ChevronDown size={18} />
                </button>
              )}
              {records && (
                <div ref={recordsSection} className="visit-selection" tabIndex={-1}>
                  <VisitSources
                    entry={entry}
                    fields={fields}
                    update={set}
                    list={list}
                    accept={accept}
                    revision={attempt + '-' + data.scheduleRevision}
                  />
                </div>
              )}
              {records && !hasContent && !modified && list && (
                <p className="muted" role="status">
                  {standalone
                    ? 'Choose an entry or write a question to preview.'
                    : 'Choose an entry, add a question or include the visit details.'}
                </p>
              )}
              {error && (
                <p className="access-error" role="alert" tabIndex={-1} ref={issue}>
                  {error}
                </p>
              )}
              {modified ? (
                <button className="primary" type="submit">
                  {pending === 'save' ? (
                    <LoadingText>Saving</LoadingText>
                  ) : before ? (
                    'Save changes'
                  ) : (
                    'Save appointment'
                  )}
                </button>
              ) : (
                <button
                  className="primary"
                  type="submit"
                  disabled={(records && !list) || busy || (records && !hasContent)}
                >
                  {pending === 'preview' ? (
                    <LoadingText>Preparing your brief</LoadingText>
                  ) : !standalone && !hasContent && !records ? (
                    'Prepare a visit brief'
                  ) : (
                    'Preview one-page brief'
                  )}
                </button>
              )}
              {before &&
                (confirm ? (
                  <div className="flow">
                    <p>
                      Cancel this visit and reminder? Linked briefs will be out of date. Downloads
                      stay unchanged.
                    </p>
                    <button type="button" className="secondary" onClick={() => submit('cancel')}>
                      {pending === 'cancel' ? (
                        <LoadingText>Cancelling appointment</LoadingText>
                      ) : (
                        'Confirm cancellation'
                      )}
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
        </>
      )}
    </div>
  );
}
