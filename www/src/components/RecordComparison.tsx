import { LoadingText } from './LoadingText';
import { useEffect, useState } from 'react';
import { errorMessage, shortDate, useApi } from '../api';
import { BriefText } from './BriefText';
import type { VaultRecord } from './RecordViewer';
import { Sheet } from './Sheet';

function current(record: VaultRecord) {
  return !record.outdated && !record.boxSource?.superseded;
}

const brief = (record: VaultRecord) => record.record_kind === 'visit_brief';

export function recordDate(record: VaultRecord) {
  const label = !record.original
    ? ''
    : record.original.reportedDate
      ? 'Report date · '
      : record.boxSource
        ? 'File modified · '
        : 'Added · ';
  return label + shortDate(record.recorded_date, true);
}

type Reading = {
  text: string;
  outdated?: boolean;
  revision?: number;
  sourceVersion?: number;
  boxSource?: { superseded: boolean } | null;
};

function ReadingPane({ record }: { record: VaultRecord }) {
  const api = useApi();
  const [text, show] = useState<string>();
  const [error, warn] = useState('');
  const [attempt, retry] = useState(0);
  const isBrief = brief(record);
  const { id, revision, sourceVersion } = record;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const url = 'vault/records?id=' + encodeURIComponent(id) + (isBrief ? '&includePdf=1' : '');
    warn('');
    void api<Reading>(url, undefined, 'GET', {}, signal)
      .then((result) => {
        if (signal.aborted) return;
        if (
          isBrief
            ? result.outdated !== false
            : result.revision !== revision ||
              result.sourceVersion !== sourceVersion ||
              result.boxSource?.superseded
        ) {
          throw new Error('This copy has changed. Reopen the current version in Vault.');
        }
        show(result.text);
      })
      .catch((reason: unknown) => {
        if (!signal.aborted) warn(errorMessage(reason));
      });
    return () => controller.abort();
  }, [api, id, isBrief, revision, sourceVersion, attempt]);
  if (error)
    return (
      <div className="flow">
        <p role="alert" className="access-error">
          {error}
        </p>
        <button className="secondary" onClick={() => retry((n) => n + 1)}>
          Try again
        </button>
      </div>
    );
  if (text === undefined)
    return (
      <p role="status">
        <LoadingText>Opening document</LoadingText>
      </p>
    );
  return (
    <div
      className="comparison-reading flow"
      role="region"
      tabIndex={0}
      aria-label={isBrief ? 'Visit brief text' : 'Extracted report text'}
    >
      <h3>{record.filename}</h3>
      <small>
        {recordDate(record)}
        {record.boxSource && ' · Box version ' + record.boxSource.version}
      </small>
      {isBrief ? (
        <BriefText text={text} />
      ) : (
        <>
          <p className="muted">Extracted text. Check the original before using these results.</p>
          <p className="record-text">{text}</p>
        </>
      )}
    </div>
  );
}

function Selection({
  choices,
  initial,
  title,
}: {
  choices: VaultRecord[];
  initial?: string;
  title: string;
}) {
  const [id, choose] = useState(initial ?? '');
  const selected = choices.find((item) => item.id === id);
  return (
    <section className="comparison-part">
      <label>
        {title}
        <select value={selected?.id ?? ''} onChange={(event) => choose(event.currentTarget.value)}>
          <option value="">Choose a {title.toLowerCase()}</option>
          {choices.map((item) => (
            <option key={item.id} value={item.id}>
              {shortDate(item.recorded_date, true)} · {item.filename}
              {item.boxSource && ' · v' + item.boxSource.version}
            </option>
          ))}
        </select>
      </label>
      {selected ? (
        <ReadingPane
          key={[selected.id, selected.revision, selected.sourceVersion].join(':')}
          record={selected}
        />
      ) : id ? (
        <p role="alert">This copy is no longer current. Choose another file or return to Vault.</p>
      ) : null}
    </section>
  );
}

export function RecordComparison({
  record,
  records,
  outdated,
}: {
  record: VaultRecord;
  records: VaultRecord[];
  outdated: boolean;
}) {
  const [open, compare] = useState(false);
  const available = records.filter(current);
  const reports = available.filter((item) => !brief(item));
  const briefs = available.filter(brief);
  const isBrief = brief(record);
  const enabled =
    !outdated &&
    current(record) &&
    available.some((item) => item.id === record.id) &&
    reports.length > 0 &&
    briefs.length > 0;
  return (
    <>
      {enabled && (
        <button className="secondary" onClick={() => compare(true)}>
          {isBrief ? 'Compare with a report' : 'Compare with a visit brief'}
        </button>
      )}
      {open && (
        <Sheet title="Compare files" wide onClose={() => compare(false)}>
          <div className="comparison">
            <Selection title="Report" choices={reports} initial={isBrief ? undefined : record.id} />
            <Selection
              title="Visit brief"
              choices={briefs}
              initial={isBrief ? record.id : undefined}
            />
          </div>
        </Sheet>
      )}
    </>
  );
}
