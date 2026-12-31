import { LoadingText } from './LoadingText';
import { useEffect, useRef, useState } from 'react';
import { CopyButton } from '../native/CopyButton';
import { FilePlus2, FolderLock } from 'lucide-react';
import { fileProblem, uploadBytes } from '../../../src/vault/documents';
import { useApi, interruptedRequest, errorMessage } from '../api';
import { digest, downloadBlob } from '../native/download';
import { Sheet } from './Sheet';
import type { BoxListing } from './BoxFolders';
import type { VaultRecord } from './RecordViewer';

type Ready = { file: File; sha256: string; form: FormData };
export function ImportReport({
  destination,
  close,
  open,
}: {
  destination: BoxListing['selected'];
  close: () => void;
  open: (record: VaultRecord) => void;
}) {
  const api = useApi();
  const picker = useRef<HTMLInputElement>(null);
  const [ready, setReady] = useState<Ready>();
  const [status, progress] = useState('');
  const [error, report] = useState('');
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), []);
  async function select(source: File) {
    active.current?.abort();
    const current = (active.current = new AbortController());
    setReady(undefined);
    report('');
    progress('Checking the file');
    try {
      const issue = fileProblem(source.name, source.type, source.size);
      if (issue) throw new Error(issue);
      const headers = new FormData();
      headers.set('file', new Blob([], { type: source.type }), source.name);
      const envelope = await new Response(headers).blob();
      if (current.signal.aborted) return;
      if (envelope.size + source.size > uploadBytes)
        throw new Error('Upload over 50 MiB. Choose a smaller report.');
      // A Files provider may replace or revoke the selected file while the confirmation is open.
      const bytes = await source.arrayBuffer();
      if (current.signal.aborted) return;
      if (bytes.byteLength !== source.size) throw new Error('The report changed. Choose it again.');
      const sha256 = await digest(bytes);
      if (current.signal.aborted) return;
      const file = new File([bytes], source.name, { type: source.type });
      const form = new FormData();
      form.set('file', file);
      setReady({ file, sha256, form });
    } catch (reason) {
      if (!current.signal.aborted)
        report(
          reason instanceof DOMException
            ? 'Can’t read this report. Check it in Files and try again.'
            : errorMessage(reason),
        );
    } finally {
      if (!current.signal.aborted) progress('');
    }
  }
  async function save() {
    if (status || !ready || !active.current) return;
    const { signal } = active.current;
    const { file, form, sha256 } = ready;
    report('');
    progress(destination ? 'Reading the report and checking Box' : 'Reading the report');
    try {
      const { record } = await api<{ record: VaultRecord }>(
        destination ? 'vault/upload' : 'vault/local',
        form,
        'POST',
        destination ? { 'If-Match': '"' + destination.revision + '"' } : {},
        signal,
      );
      if (signal.aborted) return;
      if (
        !record?.id ||
        record.filename !== file.name ||
        record.original?.sha256 !== sha256 ||
        record.original.bytes !== file.size ||
        (destination
          ? record.boxSource?.folder !== destination.records ||
            record.boxSource?.sha256 !== sha256 ||
            record.boxSource.superseded
          : record.boxSource !== null)
      )
        throw new Error('Couldn’t verify the report. Check Vault before retrying.');
      open(record);
    } catch (reason) {
      if (!signal.aborted)
        report(
          errorMessage(reason) +
            (interruptedRequest(reason)
              ? destination
                ? ' Check Vault and Box for a saved copy before retrying.'
                : ' Check Vault for a saved copy before retrying.'
              : ''),
        );
    } finally {
      if (!signal.aborted) progress('');
    }
  }
  return (
    <Sheet title={destination ? 'Save a report to Box' : 'Add a private report'} onClose={close}>
      <div className="form-stack report-file">
        <div className="flow">
          <h3>{destination ? 'Box and your private space' : 'Only in your private space'}</h3>
          <p>
            {destination
              ? 'Save the original to your Box account in /HerSpace/Records, folder ' +
                destination.records +
                '. Remove that copy in Box.'
              : 'The file and its text stay private. This sends nothing to Box or other partners.'}
          </p>
          <p className="muted">
            Searchable PDF (250 pages), UTF-8 text or Markdown. Limits of 2 MiB of text and 50 MiB
            including headers.
          </p>
        </div>
        <input
          ref={picker}
          hidden
          type="file"
          aria-label="Choose a report"
          accept=".pdf,.txt,.md,.markdown,application/pdf,text/plain,text/markdown"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void select(file);
          }}
        />
        <button className="secondary" disabled={!!status} onClick={() => picker.current?.click()}>
          <FilePlus2 size={18} />
          {ready ? 'Choose a different file' : 'Choose a file'}
        </button>
        {ready && (
          <div className="flow">
            <strong>{ready.file.name}</strong>
            <small>{ready.file.size.toLocaleString()} bytes</small>
            <small>If the file changed, select it again.</small>
          </div>
        )}
        {status && (
          <p role="status">
            <LoadingText>{status}</LoadingText>
          </p>
        )}
        {error && (
          <p role="alert" className="error-note">
            {error}
          </p>
        )}
        {ready && (
          <button className="primary" disabled={!!status} onClick={save}>
            <FolderLock size={18} />
            {error
              ? 'Retry this report'
              : destination
                ? 'Confirm Box upload'
                : 'Keep in my private space'}
          </button>
        )}
        {status && ready && (
          <p className="muted">
            Closing this view may leave a saved copy. Check Vault{destination ? ' and Box' : ''}{' '}
            before retrying.
          </p>
        )}
      </div>
    </Sheet>
  );
}

export function OriginalFile({ record }: { record: VaultRecord }) {
  const api = useApi();
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  const [message, say] = useState('');
  const lifetime = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => lifetime.current?.abort(), []);
  async function retrieve(destination?: string) {
    if (!record.original || busy) return;
    say('');
    const { signal } = (lifetime.current = new AbortController());
    report('');
    wait(true);
    try {
      const response = await api.raw(
        'vault/original?id=' + encodeURIComponent(record.id) + '&version=' + record.sourceVersion,
        undefined,
        'GET',
        {},
        signal,
      );
      const file = await response.blob();
      if (file.size !== record.original.bytes || (await digest(file)) !== record.original.sha256)
        throw new Error('Couldn’t verify the original. Reopen the record and try again.');
      const result = await downloadBlob(
        file,
        record.filename,
        'report',
        signal,
        record.original.sha256,
        destination,
      );
      if (!signal.aborted) say(result);
    } catch (reason) {
      if (!signal.aborted) report(errorMessage(reason));
    } finally {
      if (!signal.aborted) wait(false);
    }
  }
  return (
    <div className="flow">
      <CopyButton
        source={record.id + '-' + record.sourceVersion}
        kind="report"
        filename={record.filename}
        busy={busy}
        save={retrieve}
        label={busy ? <LoadingText>Verifying</LoadingText> : 'Download original'}
      />
      <small>Choose a private folder. Copies may sync to other devices.</small>
      {message && <p role="status">{message}</p>}
      {error && (
        <p role="alert" className="error-note">
          {error}
        </p>
      )}
    </div>
  );
}
