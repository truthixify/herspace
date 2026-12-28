import { useEffect, useState, useRef } from 'react';
import {
  labels,
  referenceId,
  type Plan,
  type Reference,
  dateRange,
} from '../../../src/domain/visits';
import type { briefSources } from '../../../src/vault/selection';
import { errorMessage, shortDate, useApi } from '../api';

export type List = ReturnType<typeof briefSources>;
export function VisitSources({
  fields,
  update,
  list,
  accept,
  revision,
}: {
  fields: Plan;
  update: (fields: Partial<Plan>) => void;
  list?: List;
  accept: (next?: List) => void;
  revision: string;
}) {
  const api = useApi();
  const [error, report] = useState('');
  const [attempt, load] = useState(0);
  const [busy, wait] = useState(false);
  const [filter, show] = useState('all');
  const epoch = useRef(0);
  const { from, to } = fields.range;
  const valid = dateRange.safeParse(fields.range).success;
  useEffect(() => {
    epoch.current++;
    wait(false);
    accept(undefined);
    report('');
    if (!valid) return;
    let live = true;
    wait(true);
    api<List>('vault/brief-sources?' + new URLSearchParams({ from, to }))
      .then((next) => {
        if (live) accept(next);
      })
      .catch((e) => {
        if (live) report(errorMessage(e));
      })
      .finally(() => {
        if (live) wait(false);
      });
    return () => {
      live = false;
      epoch.current++;
    };
  }, [from, to, api, attempt, revision, valid, accept]);
  async function more() {
    if (!list || !list.next || busy) return;
    const ticket = epoch.current;
    report('');
    wait(true);
    try {
      const query = new URLSearchParams({ from, to, offset: String(list.next), stamp: list.stamp });
      const next = await api<List>('vault/brief-sources?' + query);
      if (ticket === epoch.current) accept({ ...next, items: [...list.items, ...next.items] });
    } catch (e) {
      if (ticket === epoch.current) report(errorMessage(e));
    } finally {
      if (ticket === epoch.current) wait(false);
    }
  }
  const selected = new Set(fields.selected.map(referenceId));
  const current = new Set(list?.items.map((row) => referenceId(row.ref)));
  const unavailable = fields.selected.filter((ref) => !current.has(referenceId(ref)));
  const remove = (ref: Reference) =>
    update({ selected: fields.selected.filter((v) => referenceId(v) !== referenceId(ref)) });
  const shown = list?.items.filter(
    (row) =>
      filter === 'all' ||
      filter === row.ref.kind ||
      (filter === 'picked' && selected.has(referenceId(row.ref))),
  );
  return (
    <section className="form-stack">
      <div className="flow">
        <h3>Choose what to include</h3>
        <p className="muted">
          Use your dates and reviewed results. Only checked entries go into the brief.
        </p>
        <div className="visit-dates">
          <label>
            From
            <input
              type="date"
              required
              value={from}
              disabled={busy}
              onChange={(e) => {
                accept(undefined);
                update({ range: { from: e.target.value, to } });
              }}
            />
          </label>
          <label>
            Through
            <input
              type="date"
              required
              value={to}
              disabled={busy}
              onChange={(e) => {
                accept(undefined);
                update({ range: { from, to: e.target.value } });
              }}
            />
          </label>
        </div>
        {!valid && <p role="alert">Choose both dates, with the first on or before the last.</p>}
      </div>
      {list && (
        <div className="flow">
          {unavailable.length > 0 && (
            <div className="access-note">
              <p>
                {list.next
                  ? 'Load more entries to check the following selections.'
                  : 'These items changed, were removed or fall outside your dates. Remove the old selections and choose again.'}
              </p>
              {unavailable.map((ref) => (
                <button
                  type="button"
                  className="text-btn"
                  key={referenceId(ref)}
                  onClick={() => remove(ref)}
                >
                  Remove {labels[ref.kind]} · selection {fields.selected.indexOf(ref) + 1} ·
                  revision {ref.revision}
                </button>
              ))}
            </div>
          )}
          {list.total > 0 ? (
            <>
              <label>
                Show entries
                <select value={filter} onChange={(e) => show(e.target.value)}>
                  <option value="all">All categories</option>
                  <option value="picked">My selections</option>
                  {Object.entries(labels).map(([key, value]) => (
                    <option key={key} value={key}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
              <fieldset className="visit-choices">
                <legend>
                  {fields.selected.length} chosen ·{' '}
                  {Math.max(0, list.total - fields.selected.length + unavailable.length)} left out
                  of {list.total}
                </legend>
                {shown?.map(({ ref, line, date }) => {
                  const key = referenceId(ref),
                    checked = selected.has(key);
                  return (
                    <label className="visit-choice recent-check" key={key}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          checked ? remove(ref) : update({ selected: [...fields.selected, ref] })
                        }
                      />
                      <span>
                        {labels[ref.kind]} · {shortDate(date, true)} · revision {ref.revision}
                        <small>{line}</small>
                      </span>
                    </label>
                  );
                })}
                {!shown?.length && <p>No matching entries on these pages.</p>}
              </fieldset>
              {list.next && (
                <button type="button" className="secondary" disabled={busy} onClick={more}>
                  Load more entries ({list.items.length} of {list.total})
                </button>
              )}
              {!!selected.size && (
                <button type="button" className="text-btn" onClick={() => update({ selected: [] })}>
                  Clear selections
                </button>
              )}
            </>
          ) : (
            <p>
              No eligible entries in this range. You can write your own questions without a report.
            </p>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {valid && busy && <p role="status">Finding your entries…</p>}
      {valid && !busy && (
        <button type="button" className="text-btn" onClick={() => load((n) => n + 1)}>
          Compare latest entries
        </button>
      )}
    </section>
  );
}
