import { Visits } from '../components/Visits';
import { CalendarDays } from 'lucide-react';
import { ImportReport } from '../components/ImportReport';
import type { BoxListing } from '../components/BoxFolders';
import { BoxAccess } from '../components/BoxAccess';
import { useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { ChevronRight, FileText, FolderLock, RefreshCw, Settings2, Upload } from 'lucide-react';
import { useApi, errorMessage, shortDate, type Safety, type State } from '../api';
import { Tracking } from '../components/Tracking';
import { ModeSettings, ProfileSettings } from '../components/ProfileSettings';
import { Biomarkers, RecordViewer, type Brief, type VaultRecord } from '../components/RecordViewer';
import '../styles/vault.css';

interface Props {
  data: State;
  refresh: () => Promise<void>;
  applyTracking: (next: State) => void;
  warn: (s: Safety) => void;
  visitId?: string;
  reportId?: string;
  choose?: (id: string) => void;
}
export function VaultScreen({
  data,
  refresh,
  choose,
  applyTracking,
  warn,
  visitId,
  reportId,
}: Props) {
  const api = useApi();
  const [plan, visits] = useState<string | undefined>(visitId ? 'visit:' + visitId : undefined);
  const [destination, selectReport] = useState<BoxListing['selected']>();
  const [preferences, setPreferences] = useState(false);
  const [pending, setPending] = useState<'sync' | 'upload' | 'brief'>();
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [open, setOpen] = useState<VaultRecord | undefined>(() =>
    data.records.find((r) => r.id === reportId),
  );
  const observed = useRef<string | undefined>(undefined);
  const current = open && data.records.find((item) => item.id === open.id);
  useLayoutEffect(() => {
    if (!open) observed.current = undefined;
    else if (current) observed.current = current.id;
    else if (observed.current === open.id) {
      setOpen(undefined);
      setBrief(undefined);
      setError('This record is no longer available in your Vault.');
    }
  }, [open, current]);
  const [brief, setBrief] = useState<Brief>();
  const picker = useRef<HTMLInputElement>(null);
  const preview = __HERSPACE_DEV__ && data.mode === 'preview';
  const canSync =
    (__HERSPACE_DEV__ && data.demo) ||
    data.consents.some((row) => row.purpose === 'box' && row.enabled);
  const files = data.records.filter((record) => record.record_kind !== 'visit_brief');
  const briefs = data.records.filter((record) => record.record_kind === 'visit_brief');
  async function process(action: NonNullable<typeof pending>, file?: File) {
    setError('');
    setResult('');
    setPending(action);
    try {
      if (action === 'sync') {
        const { count } = await api<{ count: number }>('vault/sync', {});
        setResult(
          'Checked ' +
            count +
            ' ' +
            (count === 1 ? 'document' : 'documents') +
            (preview ? ' in preview.' : ' in Box.'),
        );
      } else if (action === 'upload' && file) {
        if (!file.size || file.size >= 50 * 1024 * 1024)
          throw new Error(
            'Choose a nonempty file under 50 MiB. Box counts the upload headers too.',
          );
        if (!/\.(pdf|txt|md)$/i.test(file.name))
          throw new Error('Choose a searchable PDF, text or Markdown file.');
        const form = new FormData();
        form.set('file', file);
        const { record } = await api<{ record: VaultRecord }>('vault/upload', form);
        setResult(preview ? 'File added locally. Box upload simulated.' : 'File saved to Box.');
        setOpen(record);
      } else if (action === 'brief') {
        const response = await api<Brief>('vault/visit-brief', {});
        setBrief(response);
        setOpen(response.record);
      }
      await refresh();
    } catch (e) {
      const message = errorMessage(e);
      setError(
        /readable text|could not be read/.test(message)
          ? message + ' If this is a scan, request a searchable copy from your clinic.'
          : message,
      );
    } finally {
      setPending(undefined);
    }
  }
  function upload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) void process('upload', file);
  }
  function list(records: VaultRecord[], title: string) {
    return (
      <section className="record-group">
        <h2>{title}</h2>
        {records.length === 0 && <p>No files yet. Add a lab report or sync your records.</p>}
        {records.map((record) => (
          <article key={record.id} className="record">
            <button className="open-record" onClick={() => setOpen(record)}>
              <FileText size={21} />
              <span>
                {record.filename}
                {record.outdated && <small>Out of date · Prepare a new brief</small>}
                <small>
                  {record.original && !record.original.reportedDate
                    ? record.boxSource
                      ? 'File modified · '
                      : 'Added · '
                    : ''}
                  {shortDate(record.recorded_date, true)}
                </small>
              </span>
              <ChevronRight size={18} />
            </button>
            {record.biomarkers_json.length ? (
              <Biomarkers record={record} />
            ) : (
              record.record_kind !== 'visit_brief' && <p className="muted">{record.summary}</p>
            )}
          </article>
        ))}
      </section>
    );
  }
  return (
    <div className="screen vault">
      <div className="section-head vault-head">
        <h1>Vault</h1>
        {__HERSPACE_DEV__ && data.demo && (
          <select
            aria-label="Preview profile"
            value={data.profile.id}
            onChange={(e) => choose?.(e.target.value)}
            disabled={!!pending}
          >
            <option value="amara">Amara</option>
            <option value="nadia">Nadia</option>
          </select>
        )}
        <button
          className="icon-btn"
          aria-label="Your preferences"
          title="Your preferences"
          onClick={() => setPreferences(true)}
        >
          <Settings2 size={21} />
        </button>
      </div>
      {__HERSPACE_DEV__ && data.demo ? (
        <ModeSettings data={data} refresh={refresh} />
      ) : (
        <Tracking data={data} refresh={refresh} apply={applyTracking} />
      )}
      <section className="vault-actions">
        <div className="section-head">
          <h2>
            <FolderLock size={21} />
            {__HERSPACE_DEV__ ? 'Box medical vault' : 'Medical vault'}
          </h2>
        </div>
        {__HERSPACE_DEV__ ? (
          <>
            <p className="muted">
              {preview ? 'Local preview. Use sample files only.' : 'Your private records in Box.'}
            </p>
            {canSync ? (
              <div className="action-pair">
                <button className="secondary" disabled={!!pending} onClick={() => process('sync')}>
                  <RefreshCw size={17} />
                  {pending === 'sync' ? 'Syncing…' : 'Sync from Box'}
                </button>
                <button
                  className="secondary"
                  disabled={!!pending}
                  onClick={() => picker.current?.click()}
                >
                  <Upload size={17} />
                  {pending === 'upload' ? 'Uploading…' : 'Upload Lab PDF'}
                </button>
              </div>
            ) : (
              <p>File sharing is off. You can still prepare a visit brief here.</p>
            )}
          </>
        ) : (
          <>
            <button className="secondary" disabled={!!pending} onClick={() => selectReport(null)}>
              <Upload size={17} />
              Add a private report
            </button>
            <BoxAccess
              data={data}
              refresh={refresh}
              open={setOpen}
              pending={!!pending}
              upload={selectReport}
            />
          </>
        )}
        {__HERSPACE_DEV__ && canSync && (
          <input
            aria-label="Choose a lab report"
            ref={picker}
            type="file"
            accept=".pdf,.md,.txt"
            hidden
            onChange={upload}
          />
        )}
        <button className="secondary" disabled={!!pending} onClick={() => visits('list')}>
          <CalendarDays size={18} />
          Appointments &amp; checklists
        </button>
        <button
          className="primary"
          disabled={!!pending}
          onClick={() => (__HERSPACE_DEV__ ? process('brief') : visits('brief'))}
        >
          <FileText size={18} />
          {pending === 'brief' ? 'Preparing your brief…' : 'Generate Next OB-GYN Visit Brief'}
        </button>
        {result && (
          <p className="muted" role="status">
            {result}
          </p>
        )}
        {error && (
          <p className="muted" role="alert">
            {error}
          </p>
        )}
      </section>
      {briefs.length > 0 && list(briefs, 'Visit briefs')}
      {list(files, 'Medical records')}
      {!__HERSPACE_DEV__ && destination !== undefined && (
        <ImportReport
          destination={destination}
          close={() => selectReport(undefined)}
          open={(record) => {
            setError('');
            selectReport(undefined);
            setOpen(record);
            void refresh().catch(() =>
              setError('Your report was saved. Reopen Vault to refresh the list.'),
            );
          }}
        />
      )}
      {plan && (
        <Visits
          start={plan}
          data={data}
          refresh={refresh}
          warn={warn}
          close={() => visits(undefined)}
          kept={(saved) => {
            visits(undefined);
            setOpen(saved.record);
            setBrief(saved);
            void refresh();
          }}
        />
      )}
      {preferences && (
        <ProfileSettings data={data} refresh={refresh} close={() => setPreferences(false)} />
      )}
      {open && (
        <RecordViewer
          data={data}
          refresh={refresh}
          record={current && current.revision >= open.revision ? current : open}
          brief={brief?.record.id === open.id ? brief : undefined}
          close={() => {
            setOpen(undefined);
            setBrief(undefined);
          }}
        />
      )}
    </div>
  );
}
