import { LoadingText } from '../components/LoadingText';
import { downloadBlob } from '../native/download';
import { useRef, useEffect, useCallback, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { CopyButton } from '../native/CopyButton';
import type { ExportLedger, ExportFormat } from '../../../src/access/exports';
import { ApiFailure, useApi, errorMessage, type State } from '../api';
import { IdentityPicker, type Identity } from './Identity';
import { useVerification, useAction } from './FreshVerification';
import { proofFor } from './verification';
import { readableTime } from './RemovalReceipt';

const descriptor = z.object({
  id: z.uuid(),
  format: z.enum(['text', 'json']),
  status: z.enum(['ready', 'transferring', 'retrieved', 'expired']),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
type Ticket = ReturnType<ExportLedger['status']>;
const available = z.object({ tickets: z.array(descriptor) });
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
            <LoadingText>Checking transfers</LoadingText>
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
  const [tickets, update] = useState<Ticket[]>();
  const [message, say] = useState('');
  const ticket = tickets?.find((row) => row.format === format);
  const refresh = useCallback(
    async (signal?: AbortSignal, selected?: string) => {
      pause(true);
      try {
        const result = available.parse(
          await api(
            'exports/available',
            undefined,
            'GET',
            {},
            signal
              ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
              : AbortSignal.timeout(12000),
          ),
        );
        if (signal?.aborted) return;
        const pending = result.tickets.filter(
          (row) => row.status === 'ready' || row.status === 'transferring',
        );
        update(pending);
        if (selected) {
          const chosen = pending.find((row) => row.id === selected);
          if (chosen) change(chosen.format);
          else report('That download is no longer available. Verify to start again.');
        }
      } catch {
        if (!signal?.aborted) {
          update(undefined);
          report(
            'Couldn’t confirm which downloads are still available. Reconnect and check again.',
          );
        }
      } finally {
        if (!signal?.aborted) pause(false);
      }
    },
    [api],
  );
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal, initial);
    return () => controller.abort();
  }, [initial, refresh]);
  function next(id: string) {
    reset(crypto.randomUUID());
    select('');
    update((current) => current?.filter((row) => row.id !== id));
  }
  async function prepare(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!tickets || ticket || (__HERSPACE_DEV__ && !identity) || busy || check.pending) return;
    pause(true);
    report('');
    say('');
    try {
      if (!__HERSPACE_DEV__ && !check.proof) return await check.verify();
      check.clear?.();
      const result = descriptor.parse(
        await api('exports', { operationId: key, format }, 'POST', {
          ...(await proofFor(__HERSPACE_DEV__ ? identity : check.proof!)),
          'Idempotency-Key': key,
        }),
      );
      if (result.format === format && result.status === 'ready')
        update((rows) => [result, ...(rows ?? []).filter((row) => row.format !== result.format)]);
      else {
        report('That download is no longer available. Verify to start again.');
        next(result.id);
      }
    } catch (e) {
      report(errorMessage(e));
      if (!(e instanceof ApiFailure) || e.status === 409 || e.status >= 500) await refresh();
    } finally {
      pause(false);
    }
  }
  const transfer = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => transfer.current?.abort(), []);
  async function download(destination?: string) {
    if (!ticket || ticket.status !== 'ready' || busy || transfer.current) return;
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
      const file = await response.blob();
      const length = response.headers.get('Content-Length');
      const json = ticket.format === 'json';
      if (
        !file.size ||
        (length && file.size !== Number(length)) ||
        file.type.split(';')[0] !== (json ? 'application/json' : 'text/plain')
      )
        throw new Error('File interrupted. Verify again to start a new download.');
      retrieved = true;
      const result = await downloadBlob(
        file,
        'herspace-history.' + (json ? 'json' : 'txt'),
        json ? 'history-json' : 'history-text',
        signal,
        undefined,
        destination,
      );
      if (!signal.aborted) say(result);
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof ApiFailure && [404, 410].includes(e.status)) {
        retrieved = true;
        report('This download has expired or was already used. Verify again for a new copy.');
      } else if (!retrieved) {
        report(
          'Download interrupted. Check whether this file is still available before requesting another copy.',
        );
        await refresh(signal);
      } else report(errorMessage(e));
    } finally {
      transfer.current = undefined;
      if (!signal.aborted) {
        if (retrieved) next(ticket.id);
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
        {tickets && (
          <label>
            File format
            <select
              value={format}
              disabled={check.pending}
              onChange={(e) => {
                check.clear?.();
                report('');
                say('');
                change(e.target.value === 'json' ? 'json' : 'text');
                reset(crypto.randomUUID());
              }}
            >
              <option value="text">Readable text (.txt)</option>
              <option value="json">Structured data (.json)</option>
            </select>
          </label>
        )}
        {tickets?.some((row) => row.format !== format) && (
          <button
            type="button"
            className="text-btn"
            disabled={check.pending}
            onClick={() => {
              check.clear?.();
              reset(crypto.randomUUID());
              report('');
              say('');
              change(format === 'json' ? 'text' : 'json');
            }}
          >
            View pending {format === 'json' ? 'text' : 'JSON'} download
          </button>
        )}
        {!tickets || ticket?.status === 'transferring' ? (
          <>
            <p role="status">
              {busy ? (
                <LoadingText>Checking downloads</LoadingText>
              ) : ticket ? (
                'This file is being transferred. Check again after it finishes.'
              ) : (
                'Check your downloads before starting a new export.'
              )}
            </p>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                report('');
                void refresh();
              }}
            >
              Check downloads
            </button>
          </>
        ) : ticket ? (
          <>
            <p role="status">Ready until {readableTime(ticket.expiresAt)}</p>
            <CopyButton
              primary
              source={ticket.id}
              kind={ticket.format === 'json' ? 'history-json' : 'history-text'}
              label={ticket.format === 'json' ? 'Download JSON' : 'Download text'}
              busy={busy}
              save={download}
            />
          </>
        ) : (
          <>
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
