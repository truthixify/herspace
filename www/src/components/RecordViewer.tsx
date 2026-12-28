import { useEffect, useState } from 'react';
import { Download, FileText } from 'lucide-react';
import { useApi, errorMessage, shortDate, type State } from '../api';
import { Sheet } from './Sheet';

export type VaultRecord = State['records'][number];
export type Brief = { record: VaultRecord; markdown: string; pdfBase64: string };
export function Biomarkers({ record }: { record: VaultRecord }) {
  return (
    <ul className="markers">
      {record.biomarkers_json.map(({ name, value, unit, flag }, index) => (
        <li key={name + index} className={'flag-' + flag}>
          <span>{name}</span>{' '}
          <span>
            {value} {unit}
          </span>
          {flag !== 'info' && <strong> · {flag[0]!.toUpperCase() + flag.slice(1)}</strong>}
        </li>
      ))}
    </ul>
  );
}

function BriefText({ text }: { text: string }) {
  return (
    <div className="brief-text">
      {text.split(/\r?\n/).map((line, i) => {
        if (!line.trim()) return null;
        if (line.startsWith('## ')) return <h3 key={i}>{line.slice(3)}</h3>;
        if (line.startsWith('# ')) return <h2 key={i}>{line.slice(2)}</h2>;
        return <p key={i}>{line.replace(/^- /, '• ')}</p>;
      })}
    </div>
  );
}

export function RecordViewer({
  record,
  brief,
  preview,
  close,
}: {
  record: VaultRecord;
  brief?: Brief;
  preview: boolean;
  close: () => void;
}) {
  const api = useApi();
  const [text, setText] = useState(brief?.markdown);
  const [error, setError] = useState('');
  const isBrief = record.record_kind === 'visit_brief';
  useEffect(() => {
    if (brief) return;
    let active = true;
    api<{ text: string }>('vault/records?id=' + encodeURIComponent(record.id))
      .then((result) => {
        if (active) setText(result.text);
      })
      .catch((e) => {
        if (active) setError(errorMessage(e));
      });
    return () => {
      active = false;
    };
  }, [api, record.id, brief]);
  function download() {
    if (!brief) return;
    const bytes = Uint8Array.from(atob(brief.pdfBase64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const link = document.createElement('a');
    link.download = record.filename;
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <Sheet title={isBrief ? 'Visit brief' : 'Medical record'} onClose={close}>
      <div className="form-stack viewer">
        {brief ? (
          <div className="saved-brief">
            <FileText size={21} />
            <p role="status">
              {preview
                ? 'Preview saved locally. Box upload simulated.'
                : 'PDF and Markdown uploaded to Box.'}
              <span>/HerSpace/VisitBriefs/</span>
            </p>
          </div>
        ) : (
          <div className="flow">
            <h3>{record.filename}</h3>
            <p className="muted">{shortDate(record.recorded_date, true)}</p>
          </div>
        )}
        {brief && (
          <button className="secondary" onClick={download}>
            <Download size={18} />
            Download one-page PDF
          </button>
        )}
        {record.biomarkers_json.length > 0 && (
          <>
            <Biomarkers record={record} />
            <p className="muted">
              Check these values and flags against the original report with your clinician.
            </p>
          </>
        )}
        {error ? (
          <p role="alert">{error}</p>
        ) : text ? (
          isBrief ? (
            <BriefText text={text} />
          ) : (
            <div className="flow">
              <h3>Extracted text</h3>
              <p className="record-text">{text}</p>
            </div>
          )
        ) : (
          <p role="status">Opening document…</p>
        )}
      </div>
    </Sheet>
  );
}
