import { LoadingText } from './LoadingText';
import { useEffect, useState, useRef } from 'react';
import {
  labels,
  referenceId,
  type Plan,
  type Reference,
  dateRange,
} from '../../../src/domain/visits';
import type { briefSources, Choice } from '../../../src/vault/selection';
import { errorMessage, shortDate, useApi } from '../api';

export type BriefReport = {
  date: string;
  report: Pick<Extract<Reference, { kind: 'report' }>, 'id' | 'version' | 'revision'>;
};
export type BriefEntry = Pick<Choice, 'ref' | 'date'> | BriefReport;
export type List = ReturnType<typeof briefSources>;

async function nextPage(
  api: ReturnType<typeof useApi>,
  from: string,
  to: string,
  list: List,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ from, to, offset: String(list.next), stamp: list.stamp });
  const next = await api<List>('vault/brief-sources?' + query, undefined, 'GET', {}, signal);
  const count = list.items.length + next.items.length;
  if (
    !next.items.length ||
    next.stamp !== list.stamp ||
    next.total !== list.total ||
    count > list.total ||
    next.next !== (count < list.total ? count : null)
  )
    throw new Error('The list changed. Compare the latest entries and check your choices.');
  return { ...next, items: [...list.items, ...next.items] };
}

export function VisitSources({
  entry,
  fields,
  update,
  list,
  accept,
  revision,
}: {
  entry?: BriefEntry;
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
  const source = entry && 'report' in entry ? entry.report : undefined;
  const epoch = useRef(0);
  const { from, to } = fields.range;
  const sameDay = entry && from === entry.date && to === entry.date;
  const fromEntry = sameDay && 'ref' in entry ? referenceId(entry.ref) : null;
  const fromReport = sameDay && source !== undefined;
  const [filter, show] = useState(
    fromReport ? 'source' : entry && fields.selected.length ? 'picked' : 'all',
  );
  const valid = dateRange.safeParse(fields.range).success;
  useEffect(() => {
    epoch.current++;
    wait(false);
    accept(undefined);
    report('');
    if (!valid) return;
    const controller = new AbortController();
    const { signal } = controller;
    wait(true);
    api<List>(
      'vault/brief-sources?' + new URLSearchParams({ from, to }),
      undefined,
      'GET',
      {},
      signal,
    )
      .then(async (first) => {
        let page = first;
        while (
          !signal.aborted &&
          page.next &&
          (fromReport ||
            (fromEntry && !page.items.some(({ ref }) => referenceId(ref) === fromEntry)))
        ) {
          page = await nextPage(api, from, to, page, signal);
        }
        if (!signal.aborted) accept(page);
      })
      .catch((e) => {
        if (!signal.aborted) report(errorMessage(e));
      })
      .finally(() => {
        if (!signal.aborted) wait(false);
      });
    return () => {
      controller.abort();
      epoch.current++;
    };
  }, [from, to, fromEntry, fromReport, api, attempt, revision, valid, accept]);
  async function more() {
    if (!list || !list.next || busy) return;
    const ticket = epoch.current;
    report('');
    wait(true);
    try {
      const next = await nextPage(api, from, to, list);
      if (ticket === epoch.current) accept(next);
    } catch (e) {
      if (ticket === epoch.current) report(errorMessage(e));
    } finally {
      if (ticket === epoch.current) wait(false);
    }
  }
  const selected = new Set(fields.selected.map(referenceId));
  const current = new Set(list?.items.map((row) => referenceId(row.ref)));
  const unavailable = fields.selected.filter((ref) => !current.has(referenceId(ref)));
  const remove = (ref?: Reference) => {
    const remaining = ref ? fields.selected.filter((v) => referenceId(v) !== referenceId(ref)) : [];
    if (!remaining.length && filter === 'picked') show('all');
    update({ selected: remaining });
  };
  const shown = list?.items.filter(
    (row) =>
      filter === 'all' ||
      filter === row.ref.kind ||
      (filter === 'source' &&
        row.ref.kind === 'report' &&
        row.ref.id === source?.id &&
        row.ref.revision === source.revision &&
        row.ref.version === source.version) ||
      (filter === 'picked' && selected.has(referenceId(row.ref))),
  );
  return (
    <section className="form-stack">
      <div className="flow">
        <h3>Choose what to include</h3>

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
                if (filter === 'source') show('all');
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
                if (filter === 'source') show('all');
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
                  : 'Some selections changed or fall outside these dates. Remove them and choose again.'}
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
                  {fromReport && <option value="source">This report</option>}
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
                        {line}
                        <small>
                          {labels[ref.kind]} · {shortDate(date, true)} · revision {ref.revision}
                        </small>
                      </span>
                    </label>
                  );
                })}
                {!shown?.length && <p>No matches here. Try another category or date range.</p>}
              </fieldset>
              {list.next && (filter !== 'picked' || unavailable.length > 0) && (
                <button type="button" className="secondary" disabled={busy} onClick={more}>
                  Load more entries ({list.items.length} of {list.total})
                </button>
              )}
              {!!selected.size && (
                <button type="button" className="text-btn" onClick={() => remove()}>
                  Clear selections
                </button>
              )}
            </>
          ) : filter !== 'source' ? (
            <p>No entries for these dates. You can still add questions.</p>
          ) : null}
          {filter === 'source' && !shown?.length && (
            <p role="alert">This review is no longer available. Reopen the report in Vault.</p>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {valid && busy && (
        <p role="status">
          <LoadingText>Finding your entries</LoadingText>
        </p>
      )}
      {valid && !busy && (
        <button type="button" className="text-btn" onClick={() => load((n) => n + 1)}>
          Compare latest entries
        </button>
      )}
    </section>
  );
}
