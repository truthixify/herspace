import { LoadingText } from './LoadingText';
import { useEffect, useState } from 'react';
import { CalendarDays, ChevronRight, FileText } from 'lucide-react';
import type { listAppointments } from '../../../src/server/appointments';
import type { Appointment } from '../../../src/domain/visits';
import { errorMessage, shortDate, useApi } from '../api';
import { Sheet } from './Sheet';
import type { PendingPreview } from './VisitBriefPreview';
import type { BriefEntry } from './VisitSources';
import { VisitEditor, type VisitProps } from './VisitEditor';
import '../styles/visits.css';

export function Visits(props: VisitProps & { start: string | BriefEntry; close: () => void }) {
  const { start, close, data } = props;
  const [entry, setEntry] = useState(typeof start === 'object' ? start : undefined);
  const api = useApi();
  const [preview, setPreview] = useState<PendingPreview>();
  const [page, show] = useState<ReturnType<typeof listAppointments>>();
  const [selection, select] = useState<Appointment | 'new' | 'brief' | undefined>(
    entry || start === 'brief' ? 'brief' : undefined,
  );
  const [version, load] = useState(0);
  const [busy, lock] = useState(false),
    [changed, dirty] = useState(false);
  const [error, report] = useState(''),
    [status, say] = useState('');
  const [leave, ask] = useState<'exit' | 'close'>();
  const [target, locate] = useState(
    typeof start === 'string' && start.startsWith('visit:') ? start.slice(6) : '',
  );
  const reload = () => load((n) => n + 1);
  const selected = typeof selection === 'object' ? selection : undefined;
  const standalone = selection === 'brief';
  useEffect(() => {
    let live = true;
    report('');
    if (standalone) return;
    api<ReturnType<typeof listAppointments>>('appointments')
      .then((list) => {
        if (!live) return;
        show(list);
        if (
          selected &&
          !list.upcoming.some((v) => v.id === selected.id) &&
          !list.history.some((v) => v.id === selected.id)
        ) {
          select(undefined);
          setPreview(undefined);
          dirty(false);
          say('This visit was removed. Any linked preview is unavailable.');
        }
        if (target) {
          const found = list.upcoming.find((v) => v.id === target);
          if (found) select(found);
          else say('That appointment is no longer upcoming.');
          locate('');
        }
      })
      .catch((e) => {
        if (live) report(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [api, data.scheduleRevision, version, target, selected?.id, standalone]);
  const latest =
    selected && page && [...page.upcoming, ...page.history].find((v) => v.id === selected.id);
  const title = selected
    ? 'Your visit'
    : selection === 'brief'
      ? 'Prepare a brief'
      : selection === 'new'
        ? 'Plan a visit'
        : 'Visits';
  function decide(action: 'close' | 'exit', discard = false) {
    if (busy) return;
    if (changed && !discard) {
      ask(action);
      return;
    }
    dirty(false);
    setPreview(undefined);
    ask(undefined);
    say('');
    if (action === 'exit') {
      setEntry(undefined);
      select(undefined);
      reload();
    } else close();
  }
  function editSelection() {
    if (busy) return;
    ask(undefined);
    setPreview(undefined);
    reload();
  }
  function saved(a: Appointment) {
    setPreview(undefined);
    say(
      a.cancelledAt
        ? 'Appointment cancelled. Reminder removed.'
        : 'Visit saved in your private space.',
    );
    select(a.cancelledAt ? undefined : a);
    reload();
  }
  return (
    <Sheet
      title={preview ? 'Review brief' : title}
      onClose={() => decide('close')}
      back={
        preview
          ? { label: 'Back to selection', action: editSelection }
          : selection
            ? { label: 'All visits', action: () => decide('exit') }
            : undefined
      }
    >
      <div className="form-stack visits">
        {leave && (
          <div
            role="alert"
            className="flow access-note"
            ref={(node) => node?.scrollIntoView({ block: 'nearest' })}
          >
            <p>Discard unsaved changes?</p>
            <button type="button" className="secondary" onClick={() => ask(undefined)}>
              Keep editing
            </button>
            <button type="button" className="text-btn" onClick={() => decide(leave, true)}>
              Discard changes
            </button>
          </div>
        )}
        {error && (
          <div className="flow">
            <p role="alert">{error}</p>
            <button type="button" className="text-btn" onClick={reload}>
              Reload visits
            </button>
          </div>
        )}
        {status && !changed && !preview && (
          <p role="status" className="access-note">
            {status}
          </p>
        )}
        {selection ? (
          <VisitEditor
            {...props}
            key={selected ? selected.id + selected.revision : selection.toString()}
            preview={preview}
            show={setPreview}
            back={editSelection}
            before={selected}
            entry={entry}
            latest={latest}
            standalone={standalone}
            saved={saved}
            lock={lock}
            reload={reload}
            dirty={dirty}
          />
        ) : (
          <>
            <p>Visits stay private and off shared calendars.</p>
            <button
              type="button"
              className="primary"
              onClick={() => {
                select('new');
                say('');
              }}
            >
              <CalendarDays size={18} />
              Plan a visit
            </button>
            <button
              type="button"
              className="open-record"
              onClick={() => {
                select('brief');
                say('');
              }}
            >
              <FileText size={18} />
              <span>Brief without an appointment</span>
              <ChevronRight size={18} />
            </button>
            {page ? (
              <section className="flow">
                <h3>Upcoming</h3>
                {!page.upcoming.length && <p>No upcoming visits.</p>}
                {page.upcoming.map((v) => (
                  <button
                    type="button"
                    key={v.id}
                    className="open-record"
                    onClick={() => {
                      select(v);
                      say('');
                    }}
                  >
                    <span>
                      {v.title}
                      <small>
                        {shortDate(v.date, true)} {v.time} · {v.zone}
                      </small>
                      {v.checklist.length > 0 && (
                        <small>
                          {v.checklist.filter((i) => i.done).length} of {v.checklist.length} done
                        </small>
                      )}
                    </span>
                    <ChevronRight size={17} />
                  </button>
                ))}
                {page.history.length > 0 && (
                  <>
                    <h3>Past and cancelled</h3>
                    {page.history.map((v) => (
                      <details key={v.id}>
                        <summary>
                          {v.title} · {shortDate(v.date, true)}
                          {v.cancelledAt ? ' · Cancelled' : ''}
                        </summary>
                        <p>
                          {v.time} {v.zone}
                        </p>
                        {v.questions.map((q, i) => (
                          <p key={i}>{q}</p>
                        ))}
                        {v.checklist.map((c, i) => (
                          <p key={i}>
                            {c.done ? 'Done · ' : ''}
                            {c.text}
                          </p>
                        ))}
                      </details>
                    ))}
                  </>
                )}
              </section>
            ) : (
              !error && (
                <p role="status">
                  <LoadingText>Checking your visits</LoadingText>
                </p>
              )
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
