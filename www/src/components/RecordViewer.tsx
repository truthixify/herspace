import { LoadingText } from './LoadingText';
import type { Delivery } from '../../../src/vault/brief-delivery';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CopyButton } from '../native/CopyButton';
import { FileText } from 'lucide-react';
import { ApiFailure, useApi, errorMessage, type State } from '../api';
import { ReportReview, type Source } from './ReportReview';
import type { BriefReport } from './VisitSources';
import { downloadBlob } from '../native/download';
import { OriginalFile } from './ImportReport';
import { Sheet } from './Sheet';
import { BriefText } from './BriefText';
import { RecordComparison, recordDate } from './RecordComparison';

export type VaultRecord = State['records'][number];
export type Brief = {
  record: VaultRecord;
  markdown: string;
  pdfBase64: string;
  destination: string;
  delivery?: Delivery;
  verifiedBox?: true;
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
  boxAccess,
  prepare,
  data,
  close,
  refresh,
}: {
  record: VaultRecord;
  brief?: Brief;
  boxAccess?: () => void;
  prepare: (entry: BriefReport) => void;
  data: State;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const api = useApi();
  const [source, read] = useState<Source>();
  const [stored, store] = useState<Detail | undefined>(
    brief
      ? {
          text: brief.markdown,
          pdfBase64: brief.pdfBase64,
          destination: brief.destination,
          delivery: brief.delivery,
        }
      : undefined,
  );
  const [checking, check] = useState(false);
  const document = checking ? undefined : stored;
  const [readingError, report] = useState('');
  const [deliveryError, warn] = useState('');
  const [version, load] = useState(0);
  const [sending, send] = useState(false);
  const [approve, ask] = useState(false);
  const [comparison, compared] = useState<{ approval: string; matched: boolean }>();
  const isBrief = record.record_kind === 'visit_brief';
  const recordPath = 'vault/records?id=' + encodeURIComponent(record.id);
  const enabled = data.consents.some((choice) => choice.purpose === 'box' && choice.enabled);
  const preview = __HERSPACE_DEV__ && data.mode === 'preview';
  const outdated = Boolean(record.outdated || document?.outdated);
  const destination = document?.destination ?? record.destination;
  const delivery = document?.delivery;
  const target = delivery?.offer;
  const delivered = destination === 'box' && (__HERSPACE_DEV__ || verifiedPair(delivery));
  const knownCopies =
    !__HERSPACE_DEV__ &&
    (destination === 'box' || destination === 'partial') &&
    verifiedPair(delivery);
  const canCompare = knownCopies && !outdated && enabled && !!target && !!document?.pdfBase64;
  const checked =
    canCompare && comparison?.approval === target.approval && (delivered || !comparison.matched)
      ? comparison
      : undefined;
  const error = readingError || (!delivered && enabled && !outdated ? deliveryError : '');
  const verified = delivery?.proofs.filter((p) => p.verified_at).length ?? 0;
  const uncertain =
    destination === 'partial' || destination === 'failed' || destination === 'sending';
  useLayoutEffect(() => {
    if (
      brief &&
      !version &&
      (__HERSPACE_DEV__ ||
        (record.destination === brief.destination &&
          !record.outdated &&
          (!enabled || brief.delivery?.offer)))
    ) {
      check(false);
      return;
    }
    let active = true;
    report('');
    check(isBrief);
    if (!isBrief || record.outdated) store(undefined);
    read(undefined);
    const request = isBrief
      ? api<Detail>(recordPath + '&includePdf=1').then((d) => {
          if (!active) return;
          store(d);
          check(false);
        })
      : api<Source>(recordPath).then((d) => {
          if (active) {
            read(d);
            store(d);
          }
        });
    request.catch((e) => {
      if (!active) return;
      store(undefined);
      check(false);
      report(errorMessage(e));
    });
    return () => {
      active = false;
    };
  }, [
    record.id,
    recordPath,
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
  useEffect(() => compared(undefined), [record.id, enabled, outdated, version]);
  async function deliver(verifyOnly: boolean) {
    if (!enabled || sending || outdated || (!__HERSPACE_DEV__ && !target)) return;
    if (verifyOnly ? !canCompare : !approve || knownCopies) return;
    report('');
    warn('');
    compared(undefined);
    send(true);
    try {
      const sent = await api<Brief>(
        'vault/visit-brief',
        verifyOnly
          ? { verifyBox: true, previewId: record.id }
          : { saveToBox: true, previewId: record.id },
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
          (verifyOnly &&
            (sent.verifiedBox !== true ||
              sent.delivery.offer?.approval !== target?.approval ||
              !sent.delivery.proofs.every((proof) =>
                delivery?.proofs.some(
                  (prior) =>
                    prior.part === proof.part &&
                    prior.file_id === proof.file_id &&
                    prior.version === proof.version &&
                    prior.sha256 === proof.sha256 &&
                    !!prior.verified_at &&
                    !!proof.verified_at &&
                    proof.verified_at >= prior.verified_at,
                ),
              ))) ||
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
      if (verifyOnly && target) compared({ approval: target.approval, matched: true });
    } catch (e) {
      if (!__HERSPACE_DEV__) {
        const check = await api<Detail>(
          'vault/records?id=' + encodeURIComponent(record.id) + '&includePdf=1',
        ).catch(() => undefined);
        if (check || !verifyOnly) store(check);
      }
      if (verifyOnly && target) compared({ approval: target.approval, matched: false });
      else
        warn(
          errorMessage(e) +
            ' Verify both files in Box. A retry checks the folder before continuing.',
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
  async function download(destination?: string) {
    if (!document?.pdfBase64 || outdated || transfer.current) return;
    const { signal } = (transfer.current = new AbortController());
    setSaving(true);
    say('');
    saveWarning('');
    try {
      // A second device can change the source while this page or the system picker is open.
      const current = await api<Detail>(
        recordPath + '&includePdf=1',
        undefined,
        'GET',
        {},
        signal,
      ).catch((reason: unknown) => {
        if (reason instanceof ApiFailure && [401, 403, 404, 409].includes(reason.status))
          throw reason;
        throw new Error('Couldn’t verify this copy. Reconnect and reopen the brief before saving.');
      });
      signal.throwIfAborted();
      if (current?.outdated === true) {
        store({
          text: current.text === document.text ? document.text : '',
          pdfBase64: null,
          outdated: true,
        });
        void refresh();
        return;
      }
      if (
        current?.outdated !== false ||
        current.pdfBase64 !== document.pdfBase64 ||
        current.text !== document.text
      )
        throw new Error('Couldn’t verify this copy. Reopen the brief and review it again.');
      const bytes = Uint8Array.from(atob(current.pdfBase64), (c) => c.charCodeAt(0));
      const result = await downloadBlob(
        new Blob([bytes], { type: 'application/pdf' }),
        record.filename,
        'brief',
        signal,
        undefined,
        destination,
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
          <p className="muted">{recordDate(record)}</p>
        </div>
        <RecordComparison
          key={record.id}
          record={record}
          records={data.records}
          outdated={outdated}
        />
        {isBrief && document && (
          <>
            <div className="saved-brief">
              <FileText size={21} />
              <p role="status">
                {checked?.matched === false ? (
                  'The saved copies need another check.'
                ) : delivered ? (
                  preview ? (
                    'Preview saved locally. Box upload simulated.'
                  ) : (
                    'PDF and Markdown saved in Box.'
                  )
                ) : uncertain || destination === 'box' ? (
                  destination === 'sending' ? (
                    <LoadingText>Checking Box files</LoadingText>
                  ) : verified === 1 ? (
                    'Only one file has been verified. Check both copies before continuing.'
                  ) : (
                    'The pair is unconfirmed. Check for both files in Box.'
                  )
                ) : (
                  'Saved privately in Vault. Nothing sent to Box.'
                )}
                {(delivered || uncertain) && (
                  <span className="brief-folder">/HerSpace/VisitBriefs/</span>
                )}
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
                    <p>{`Box account ${p.account} · Folder ${p.folder}`}</p>
                    {p.file_id && (
                      <p>{`File ${p.file_id}${p.version ? ' · Version ' + p.version : ''}`}</p>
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
            {canCompare && (
              <div className="flow">
                <p className="muted">
                  Compare both files with this brief. Nothing will be uploaded or replaced.
                </p>
                <button className="secondary" disabled={sending} onClick={() => deliver(true)}>
                  {sending ? (
                    <LoadingText>Checking saved copies</LoadingText>
                  ) : (
                    'Check saved copies in Box'
                  )}
                </button>
                {checked?.matched && <p role="status">Both Box copies match this brief.</p>}
                {checked?.matched === false && (
                  <p role="alert" className="access-error">
                    Couldn’t verify both Box copies. Check the folder, versions and connection.
                  </p>
                )}
              </div>
            )}
            {outdated && (
              <p className="access-note" role="status">
                This brief is out of date. Make a new one before sharing.
              </p>
            )}
            {document.pdfBase64 && !outdated && (
              <>
                <CopyButton
                  source={record.id + '-' + record.revision}
                  kind="brief"
                  busy={saving}
                  save={download}
                  label={
                    saving ? <LoadingText>Preparing PDF</LoadingText> : 'Download one-page PDF'
                  }
                />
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
              Check values and flags against the original with your clinician.
            </p>
          </>
        )}
        {error && (
          <p role="alert" className="access-error">
            {error}
          </p>
        )}
        {checking && stored && !record.outdated ? (
          <>
            <p role="status">
              <LoadingText>Checking delivery status</LoadingText>
            </p>
            <BriefText text={stored.text} />
          </>
        ) : !document ? (
          error ? (
            <button className="secondary" onClick={() => load((v) => v + 1)}>
              Try again
            </button>
          ) : (
            <p role="status">
              <LoadingText>Opening document</LoadingText>
            </p>
          )
        ) : isBrief ? (
          <>
            <BriefText text={document.text} />
            {!delivered &&
              !canCompare &&
              !outdated &&
              document.pdfBase64 &&
              (enabled ? (
                !__HERSPACE_DEV__ && (!target || destination === 'sending') ? (
                  <div className="flow">
                    {destination !== 'sending' && (
                      <p>
                        {delivery?.changed
                          ? 'Select the original account and folder to retry.'
                          : 'Check your private VisitBriefs folder in Vault before sending.'}
                      </p>
                    )}
                    {boxAccess && destination !== 'sending' && (
                      <button className="secondary" onClick={boxAccess} disabled={sending}>
                        Review Box folders
                      </button>
                    )}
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
                      Both files contain sensitive health details and stay in Box until you remove
                      them. {preview ? 'This delivery is simulated.' : ''}
                    </p>
                    {target && (
                      <div className="box-source">
                        <p>{`Box account ${target.account} · Folder ${target.folder}`}</p>
                        {target.files.map((file) => (
                          <p
                            key={file.part}
                          >{`${file.filename} · ${file.bytes.toLocaleString()} bytes`}</p>
                        ))}
                        <p>Only missing copies are sent. Changed files won’t be replaced.</p>
                      </div>
                    )}
                    {approve ? (
                      <>
                        <p>Save this PDF and Markdown pair to /HerSpace/VisitBriefs/?</p>
                        <button
                          className="primary"
                          disabled={sending}
                          onClick={() => deliver(false)}
                        >
                          {sending ? (
                            <LoadingText>Checking files</LoadingText>
                          ) : (
                            'Confirm Box delivery'
                          )}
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
                <div className="flow">
                  <p>Box sharing is off. You can keep your brief here or download the PDF.</p>
                  {boxAccess && (
                    <button className="text-btn" onClick={boxAccess}>
                      Review Box access
                    </button>
                  )}
                </div>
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
                prepare={prepare}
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
