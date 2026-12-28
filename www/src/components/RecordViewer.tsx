import type { Delivery } from '../../../src/vault/brief-delivery';
import { useEffect, useRef, useState } from 'react';
import { Download, FileText } from 'lucide-react';
import { useApi, errorMessage, shortDate, type State } from '../api';
import { ReportReview, type Source } from './ReportReview';
import { downloadBlob } from '../native/download';
import { OriginalFile } from './ImportReport';
import { Sheet } from './Sheet';

export type VaultRecord = State['records'][number];
export type Brief = {
  record: VaultRecord;
  markdown: string;
  pdfBase64: string;
  destination: string;
  delivery?: Delivery;
};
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

export function BriefText({ text }: { text: string }) {
  return (
    <div className="brief-text">
      {text.split(/\r?\n/).map((line, i) => {
        if (!line.trim()) return null;
        if (line.startsWith('## ')) return <h3 key={i}>{line.slice(3)}</h3>;
        if (line.startsWith('# ')) return <h2 key={i}>{line.slice(2)}</h2>;
        return <p key={i}>{line.replace(/^- /, '• ').replace(/\\([\\`*_{}\[\]<>~|&])/g, '$1')}</p>;
      })}
    </div>
  );
}

type Detail = {
  delivery?: Delivery;
  text: string;
  pdfBase64?: string | null;
  destination?: string;
  outdated?: boolean;
};
function verifiedPair(delivery?: Delivery) {
  const proofs = delivery?.proofs;
  if (!proofs || proofs.length !== 2) return false;
  const pdf = proofs.find((p) => p.part === 'pdf'),
    markdown = proofs.find((p) => p.part === 'markdown');
  return !!(
    pdf &&
    markdown &&
    pdf.file_id !== markdown.file_id &&
    pdf.account === markdown.account &&
    pdf.folder === markdown.folder &&
    proofs.every((p) => p.verified_at && p.file_id && p.version)
  );
}
export function RecordViewer({
  record,
  brief,
  data,
  close,
  refresh,
}: {
  record: VaultRecord;
  brief?: Brief;
  data: State;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const api = useApi();
  const [source, read] = useState<Source>();
  const [document, store] = useState<Detail | undefined>(
    brief
      ? {
          text: brief.markdown,
          pdfBase64: brief.pdfBase64,
          destination: brief.destination,
          delivery: brief.delivery,
        }
      : undefined,
  );
  const [readingError, report] = useState('');
  const [deliveryError, warn] = useState('');
  const [version, load] = useState(0);
  const [sending, send] = useState(false);
  const [approve, ask] = useState(false);
  const isBrief = record.record_kind === 'visit_brief';
  const enabled = data.consents.some((choice) => choice.purpose === 'box' && choice.enabled);
  const preview = __HERSPACE_DEV__ && data.mode === 'preview';
  const outdated = Boolean(record.outdated || document?.outdated);
  const destination = document?.destination ?? record.destination;
  const delivery = document?.delivery;
  const target = delivery?.offer;
  const delivered = destination === 'box' && (__HERSPACE_DEV__ || verifiedPair(delivery));
  const error = readingError || (!delivered && enabled && !outdated ? deliveryError : '');
  const verified = delivery?.proofs.filter((p) => p.verified_at).length ?? 0;
  const uncertain =
    destination === 'partial' || destination === 'failed' || destination === 'sending';
  useEffect(() => {
    if (
      brief &&
      !version &&
      (__HERSPACE_DEV__ ||
        (record.destination === brief.destination &&
          !record.outdated &&
          (!enabled || brief.delivery?.offer)))
    )
      return;
    let active = true;
    report('');
    store(undefined);
    read(undefined);
    const url = 'vault/records?id=' + encodeURIComponent(record.id);
    const request = isBrief
      ? api<Detail>(url + '&includePdf=1').then((d) => {
          if (active) store(d);
        })
      : api<Source>(url).then((d) => {
          if (active) {
            read(d);
            store(d);
          }
        });
    request.catch((e) => {
      if (active) report(errorMessage(e));
    });
    return () => {
      active = false;
    };
  }, [
    record.id,
    record.sourceVersion,
    record.boxSource?.superseded,
    isBrief,
    brief,
    version,
    api,
    __HERSPACE_DEV__ ? undefined : record.destination,
    record.outdated,
    enabled,
  ]);
  useEffect(() => {
    ask(false);
  }, [record.id, target?.approval, enabled, outdated]);
  useEffect(() => warn(''), [record.id, enabled, delivered, outdated, version]);
  async function deliver() {
    if (!enabled || !approve || sending || outdated || (!__HERSPACE_DEV__ && !target)) return;
    report('');
    warn('');
    send(true);
    try {
      const sent = await api<Brief>(
        'vault/visit-brief',
        { saveToBox: true, previewId: record.id },
        'POST',
        target ? { 'If-Match': '"' + target.approval + '"' } : {},
      );
      if (
        !__HERSPACE_DEV__ &&
        (sent.destination !== 'box' ||
          sent.record.id !== record.id ||
          sent.pdfBase64 !== document?.pdfBase64 ||
          sent.markdown !== document?.text ||
          !sent.delivery ||
          !verifiedPair(sent.delivery) ||
          !sent.delivery.proofs.every(
            (p) =>
              p.verified_at &&
              p.file_id &&
              p.version &&
              p.account === target?.account &&
              p.folder === target.folder &&
              target.files.some(
                (f) => f.part === p.part && f.sha256 === p.sha256 && f.bytes === p.bytes,
              ),
          ))
      )
        throw new Error('We could not verify the saved versions.');
      store({
        text: sent.markdown,
        pdfBase64: sent.pdfBase64,
        destination: sent.destination,
        delivery: sent.delivery,
      });
    } catch (e) {
      if (!__HERSPACE_DEV__) {
        const check = await api<Detail>(
          'vault/records?id=' + encodeURIComponent(record.id) + '&includePdf=1',
        ).catch(() => undefined);
        store(check);
      }
      warn(
        errorMessage(e) + ' Verify both files in Box. A retry checks the folder before continuing.',
      );
    } finally {
      await refresh().catch((e) => report(errorMessage(e)));
      send(false);
      ask(false);
    }
  }
  const [saving, setSaving] = useState(false);
  const [saved, say] = useState('');
  const [saveError, saveWarning] = useState('');
  const transfer = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    say('');
    saveWarning('');
    setSaving(false);
    return () => {
      transfer.current?.abort();
      transfer.current = undefined;
    };
  }, [record.id, outdated]);
  async function download() {
    if (!document?.pdfBase64 || outdated || transfer.current) return;
    const { signal } = (transfer.current = new AbortController());
    setSaving(true);
    say('');
    saveWarning('');
    try {
      const bytes = Uint8Array.from(atob(document.pdfBase64), (c) => c.charCodeAt(0));
      const result = await downloadBlob(
        new Blob([bytes], { type: 'application/pdf' }),
        record.filename,
        'brief',
        signal,
      );
      if (!signal.aborted) say(result);
    } catch (e) {
      if (!signal.aborted) saveWarning(errorMessage(e));
    } finally {
      if (!signal.aborted) {
        setSaving(false);
        transfer.current = undefined;
      }
    }
  }
  return (
    <Sheet title={isBrief ? 'Visit brief' : 'Medical record'} onClose={close}>
      <div className="form-stack viewer">
        <div className="flow">
          <h3>{record.filename}</h3>
          <p className="muted">
            {record.original
              ? record.original.reportedDate
                ? 'Report date · '
                : record.boxSource
                  ? 'File modified · '
                  : 'Added · '
              : ''}
            {shortDate(record.recorded_date, true)}
          </p>
        </div>
        {isBrief && document && (
          <>
            <div className="saved-brief">
              <FileText size={21} />
              <p role="status">
                {delivered
                  ? preview
                    ? 'Preview saved locally. Box upload simulated.'
                    : 'PDF and Markdown saved in Box.'
                  : uncertain || destination === 'box'
                    ? destination === 'sending'
                      ? 'Comparing the files in Box…'
                      : verified === 1
                        ? 'Only one file has been verified. Check both copies before continuing.'
                        : 'The pair is unconfirmed. Check for both files in Box.'
                    : 'Private preview saved here. Nothing sent to Box.'}
                {(delivered || uncertain) && <span>/HerSpace/VisitBriefs/</span>}
              </p>
            </div>
            {!__HERSPACE_DEV__ && delivery && delivery.proofs.length > 0 && (
              <details className="box-source">
                <summary>Delivery details</summary>
                {delivery.proofs.map((p) => (
                  <div className="flow" key={p.part}>
                    <h3>
                      {p.part === 'pdf' ? 'PDF' : 'Markdown'} ·{' '}
                      {p.verified_at ? 'Last verified' : p.sent_at ? 'Unconfirmed' : 'Not sent'}
                    </h3>
                    <p>
                      Box account {p.account} · Folder {p.folder}
                    </p>
                    {p.file_id && (
                      <p>
                        File {p.file_id}
                        {p.version ? ' · Version ' + p.version : ''}
                      </p>
                    )}
                    {p.verified_at && (
                      <p>
                        {new Date(p.verified_at).toLocaleString()} · {p.bytes.toLocaleString()}{' '}
                        bytes
                      </p>
                    )}
                  </div>
                ))}
              </details>
            )}
            {outdated && (
              <p className="access-note">
                This brief is out of date. Prepare a new one in Vault before sharing.
              </p>
            )}
            {document.pdfBase64 && !outdated && (
              <>
                <button className="secondary" disabled={saving} onClick={download}>
                  <Download size={18} />
                  {saving ? 'Preparing PDF…' : 'Download one-page PDF'}
                </button>
                <small>Choose a private folder. A saved copy can sync to other devices.</small>
                {saved && <p role="status">{saved}</p>}
                {saveError && (
                  <p role="alert" className="access-error">
                    {saveError}
                  </p>
                )}
              </>
            )}
          </>
        )}
        {!isBrief && record.biomarkers_json.length > 0 && (
          <>
            <Biomarkers record={record} />
            <p className="muted">
              Check these reviewed values and flags against your original report with your
              clinician.
            </p>
          </>
        )}
        {error && (
          <p role="alert" className="access-error">
            {error}
          </p>
        )}
        {!document ? (
          error ? (
            <button className="secondary" onClick={() => load((v) => v + 1)}>
              Try again
            </button>
          ) : (
            <p role="status">Opening document…</p>
          )
        ) : isBrief ? (
          <>
            <BriefText text={document.text} />
            {!delivered &&
              !outdated &&
              document.pdfBase64 &&
              (enabled ? (
                !__HERSPACE_DEV__ && (!target || destination === 'sending') ? (
                  <div className="flow">
                    <p>
                      {destination === 'sending'
                        ? 'Wait for this check to finish.'
                        : delivery?.changed
                          ? 'Select the original account and folder to retry.'
                          : 'Check your private VisitBriefs folder in Vault before sending.'}
                    </p>
                    <button
                      className="secondary"
                      disabled={sending}
                      onClick={() => load((n) => n + 1)}
                    >
                      Recheck delivery status
                    </button>
                  </div>
                ) : (
                  <div className="form-stack">
                    <h3>Save a copy in Box</h3>
                    <p>
                      Check the preview above. Both files include sensitive health details and stay
                      in Box until you remove them. {preview ? 'This delivery is simulated.' : ''}
                    </p>
                    {target && (
                      <div className="box-source">
                        <p>
                          Box account {target.account} · Folder {target.folder}
                        </p>
                        {target.files.map((file) => (
                          <p key={file.part}>
                            {file.filename} · {file.bytes.toLocaleString()} bytes
                          </p>
                        ))}
                        <p>
                          HerSpace checks existing files and sends only missing copies. It won’t
                          replace a changed file.
                        </p>
                      </div>
                    )}
                    {approve ? (
                      <>
                        <p>Save this PDF and Markdown pair to /HerSpace/VisitBriefs/?</p>
                        <button className="primary" disabled={sending} onClick={deliver}>
                          {sending ? 'Checking files…' : 'Confirm Box delivery'}
                        </button>
                        <button className="text-btn" disabled={sending} onClick={() => ask(false)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button className="secondary" onClick={() => ask(true)}>
                        {uncertain || error ? 'Check and retry Box delivery' : 'Save to Box'}
                      </button>
                    )}
                  </div>
                )
              ) : (
                <p>Box sharing is off. You can keep your brief here or download the PDF.</p>
              ))}
          </>
        ) : (
          <>
            {record.boxSource && (
              <div className="flow box-source">
                <h3>Original in Box</h3>
                <p>
                  Account ending {record.boxSource.account.slice(-4)} · Records folder{' '}
                  {record.boxSource.folder}
                </p>
                <small>
                  File {record.boxSource.file} · Version {record.boxSource.version} ·{' '}
                  {record.boxSource.bytes.toLocaleString()} bytes
                </small>
                {record.boxSource.superseded && (
                  <p role="alert">
                    This original changed or became unavailable. Open the current version in Vault
                    to review its values.
                  </p>
                )}
              </div>
            )}
            {record.original && source && (
              <>
                {!record.boxSource && (
                  <small>Private space · {record.original.bytes.toLocaleString()} bytes</small>
                )}
                {!record.original.reportedDate && (
                  <p className="muted">
                    Check the original for the report date. No single date was identified.
                  </p>
                )}
                <OriginalFile key={record.id + ':' + record.sourceVersion} record={record} />
              </>
            )}
            {source && !record.boxSource?.superseded && !data.demo && (
              <ReportReview
                data={data}
                source={source}
                record={record}
                reload={() => load((v) => v + 1)}
                refresh={refresh}
              />
            )}
            <div className="flow">
              <h3>Extracted text</h3>
              <p className="record-text">{document.text}</p>
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}
