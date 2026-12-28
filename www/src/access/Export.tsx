import { downloadBlob } from '../native/download';
import { useRef, useEffect, useCallback, useState, type FormEvent } from 'react';
import { Download } from 'lucide-react';
import type { ExportLedger, ExportFormat } from '../../../src/access/exports';
import { ApiFailure, useApi, errorMessage, type State } from '../api';
import { IdentityPicker, type Identity } from './Identity';
import { useVerification, useAction } from './FreshVerification';
import { proofFor } from './verification';
import { readableTime } from './RemovalReceipt';

type Ticket = ReturnType<ExportLedger['status']>;
type Copies = ReturnType<ExportLedger['copies']>;
export function CopiesList({ data }: { data: State }) {
  const api = useApi();
  const [copies, set] = useState<Copies>();
  const [error, report] = useState('');
  const load = useCallback(async () => {
    report('');
    try {
      set((await api<{ copies: Copies }>('exports')).copies);
    } catch (e) {
      report(errorMessage(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  const files = data.records.filter((r) =>
    r.record_kind === 'visit_brief' ? r.destination !== 'local' : !!r.boxSource || !r.original,
  );
  return (
    <div className="form-stack">
      <h3>Files outside HerSpace</h3>
      <p>
        Delete these yourself if you no longer need them. HerSpace can’t check which files you still
        have.
      </p>
      <dl className="privacy-info">
        <dt>Box {__HERSPACE_DEV__ && data.mode === 'preview' ? '· Simulated' : ''}</dt>
        <dd>
          {files.length
            ? files.map((record) => (
                <div className="copy-row" key={record.id}>
                  {record.filename}
                  {record.record_kind === 'visit_brief' && (
                    <small>
                      {record.destination === 'box'
                        ? record.filename.replace(/\.pdf$/, '.md')
                        : 'Delivery uncertain. Check both files in Box.'}
                    </small>
                  )}
                </div>
              ))
            : 'No linked files in this space.'}
        </dd>
        <dt>History transfers</dt>
        <dd>
          {error ? (
            <>
              <p role="alert">{error}</p>
              <button className="text-btn" onClick={load}>
                Try again
              </button>
            </>
          ) : !copies ? (
            'Checking transfers…'
          ) : copies.length ? (
            copies.map((copy, i) => (
              <div className="copy-row" key={i}>
                {copy.format === 'json' ? 'JSON' : 'Text'} ·{' '}
                {copy.status === 'retrieved' ? 'Sent' : 'Sending'}
                <small>Requested {readableTime(copy.createdAt)}</small>
              </div>
            ))
          ) : (
            'No exports sent.'
          )}
        </dd>
      </dl>
      <p className="muted">
        Also check your downloads, device backups, shared files and earlier Box records, including
        those you removed from here. Local brief downloads aren’t tracked.
      </p>
    </div>
  );
}

export function Export({ initial }: { initial?: string }) {
  const api = useApi();
  const action = useVerification()?.action;
  const [format, change] = useState<ExportFormat>(
    action?.choice?.type === 'export' ? action.choice.format : 'text',
  );
  const [key, reset] = useState<string>(() =>
    action?.purpose === 'export' ? action.operation : crypto.randomUUID(),
  );
  const check = useAction('export', key, { type: 'export', format });
  const [identity, select] = useState<Identity | ''>('');
  const [busy, pause] = useState(false);
  const [error, report] = useState('');
  const [ticket, ready] = useState<Ticket>();
  useEffect(() => {
    if (!initial) return;
    const controller = new AbortController();
    pause(true);
    api<Ticket>('exports/' + encodeURIComponent(initial), undefined, 'GET', {}, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        if (
          value.id !== initial ||
          value.status !== 'ready' ||
          Date.parse(value.expiresAt) <= Date.now()
        )
          throw new Error('That download is no longer available. Verify to start again.');
        ready(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) report(errorMessage(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) pause(false);
      });
    return () => controller.abort();
  }, [api, initial]);
  const [message, say] = useState('');
  function next() {
    reset(crypto.randomUUID());
    select('');
    ready(undefined);
  }
  async function prepare(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if ((__HERSPACE_DEV__ && !identity) || busy || check.pending) return;
    pause(true);
    report('');
    say('');
    try {
      if (!__HERSPACE_DEV__ && !check.proof) return await check.verify();
      check.clear?.();
      const result = await api<Ticket>('exports', { operationId: key, format }, 'POST', {
        ...(await proofFor(__HERSPACE_DEV__ ? identity : check.proof!)),
        'Idempotency-Key': key,
      });
      if (result.status === 'ready') ready(result);
      else {
        report('That download is no longer available. Verify to start again.');
        next();
      }
    } catch (e) {
      report(errorMessage(e));
    } finally {
      pause(false);
    }
  }
  const transfer = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => transfer.current?.abort(), []);
  async function download() {
    if (!ticket || busy || transfer.current) return;
    report('');
    say('');
    pause(true);
    const { signal } = (transfer.current = new AbortController());
    let retrieved = false;
    try {
      const response = await api.raw(
        'exports/' + ticket.id + '/download',
        undefined,
        'GET',
        {},
        signal,
      );
      retrieved = true;
      const file = await response.blob();
      const length = response.headers.get('Content-Length');
      const json = ticket.format === 'json';
      if (
        !file.size ||
        (length && file.size !== Number(length)) ||
        file.type.split(';')[0] !== (json ? 'application/json' : 'text/plain')
      )
        throw new Error('File interrupted. Verify again to start a new download.');
      const result = await downloadBlob(
        file,
        'herspace-history.' + (json ? 'json' : 'txt'),
        json ? 'history-json' : 'history-text',
        signal,
      );
      if (!signal.aborted) say(result);
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof ApiFailure && [404, 410].includes(e.status)) {
        retrieved = true;
        report('This download has expired or was already used. Verify again for a new copy.');
      } else report(errorMessage(e));
    } finally {
      transfer.current = undefined;
      if (!signal.aborted) {
        if (retrieved) next();
        pause(false);
      }
    }
  }
  return (
    <form className="form-stack" onSubmit={prepare}>
      <h3>Export my history</h3>
      <p>
        Your file includes sensitive entries, previous versions, conversations and report text. Only
        save to a private location. A folder may sync to other devices. Delete the copy yourself
        when you no longer need it.
      </p>
      <p>
        Each request works once on this device and expires after 24 hours. Your file reflects the
        records at download time.
      </p>
      {message && (
        <p role="status" className="access-note">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="access-error">
          {error}
        </p>
      )}
      <fieldset disabled={busy} className="form-stack">
        {ticket ? (
          <>
            <p role="status">Ready until {readableTime(ticket.expiresAt)}</p>
            <button className="primary" type="button" onClick={download}>
              <Download size={16} />
              Download {ticket.format === 'json' ? 'JSON' : 'text'}
            </button>
          </>
        ) : (
          <>
            <label>
              File format
              <select
                value={format}
                disabled={check.pending}
                onChange={(e) => {
                  check.clear?.();
                  report('');
                  change(e.target.value === 'json' ? 'json' : 'text');
                  reset(crypto.randomUUID());
                }}
              >
                <option value="text">Readable text (.txt)</option>
                <option value="json">Structured data (.json)</option>
              </select>
            </label>
            {__HERSPACE_DEV__ && <IdentityPicker value={identity} change={select} />}
            {check.notice}
            <button className="primary" disabled={(__HERSPACE_DEV__ && !identity) || check.pending}>
              {__HERSPACE_DEV__
                ? 'Verify and prepare export'
                : check.proof
                  ? 'Prepare export'
                  : 'Verify for export'}
            </button>
          </>
        )}
      </fieldset>
    </form>
  );
}
