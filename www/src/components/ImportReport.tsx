import { useEffect, useRef, useState } from 'react';
import { Download, FilePlus2, FolderLock } from 'lucide-react';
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
  async function select(file: File) {
    active.current?.abort();
    const current = (active.current = new AbortController());
    setReady(undefined);
    report('');
    progress('Checking the file type and size…');
    try {
      const issue = fileProblem(file.name, file.type, file.size);
      if (issue) throw new Error(issue);
      const form = new FormData();
      form.set('file', file);
      const envelope = await new Response(form).blob();
      if (envelope.size > uploadBytes)
        throw new Error(
          'This upload is over 50 MiB including its headers. Choose a smaller report.',
        );
      const sha256 = await digest(file);
      if (!current.signal.aborted) setReady({ file, sha256, form });
    } catch (reason) {
      if (!current.signal.aborted) report(errorMessage(reason));
    } finally {
      if (!current.signal.aborted) progress('');
    }
  }
  async function save() {
    if (status || !ready || !active.current) return;
    const { signal } = active.current;
    const { file, form, sha256 } = ready;
    report('');
    progress(
      destination
        ? 'Reading the report and verifying the copy in Box…'
        : 'Reading the report in your private space…',
    );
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
        throw new Error('Couldn’t verify the saved report. Check your Vault before trying again.');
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
              ? 'The original will go to your Box account in /HerSpace/Records, folder ' +
                destination.records +
                '. Remove that copy in Box if you no longer want it.'
              : 'HerSpace keeps the original and its text in your private space. This import sends nothing to Box or other partners.'}
          </p>
          <p className="muted">
            Choose a searchable PDF up to 250 pages, or UTF-8 text or Markdown. Allow up to 2 MiB of
            readable text. The whole upload must fit within 50 MiB including headers.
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
          </div>
        )}
        {status && <p role="status">{status}</p>}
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
  async function retrieve() {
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
      <button className="secondary" disabled={busy} onClick={retrieve}>
        <Download size={18} />
        {busy ? 'Verifying…' : 'Download original'}
      </button>
      <small>
        Choose a private folder. It may sync to other devices until you remove the copy.
      </small>
      {message && <p role="status">{message}</p>}
      {error && (
        <p role="alert" className="error-note">
          {error}
        </p>
      )}
    </div>
  );
}
