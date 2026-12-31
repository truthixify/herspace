import { useState, type FormEvent } from 'react';
import { ArrowLeft, Check, Copy, RefreshCw, TriangleAlert } from 'lucide-react';
import type { RemovalStatus } from '../../../src/access/removals';
import { useApi, errorMessage } from '../api';
import { IdentityPicker, type Identity } from './Identity';
import { useVerification, useAction } from './FreshVerification';
import { proofFor } from './verification';

export type ReceiptLink = { reference: string; receipt?: RemovalStatus };
export type CloseAccount = (id: string, identity: string, cleanup: boolean) => Promise<void>;
export const readableTime = (s: string) =>
  new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const identifier = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export function Reference({ value, kind = 'Receipt ID' }: { value: string; kind?: string }) {
  const [message, tell] = useState('');
  if (!identifier.test(value)) return null;
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      tell('Copied the reference only.');
    } catch {
      tell('Select the reference above to copy it.');
    }
  }
  return (
    <div className="reference">
      <strong>{kind}</strong>
      <span>{value}</span>
      <button className="text-btn" type="button" onClick={copy}>
        <Copy size={15} />
        Copy reference
      </button>
      {message && <small role="status">{message}</small>}
    </div>
  );
}
export function Support() {
  const reference = useApi().reference();
  return (
    <div className="flow">
      {reference ? (
        <>
          <p>
            When asking for help, share only this reference. Leave out names, health details and
            files.
          </p>
          <Reference kind="Support reference" value={reference} />
        </>
      ) : (
        <p className="muted">
          There’s no error reference for this session. Some connection problems happen before a
          reference is issued.
        </p>
      )}
    </div>
  );
}
function Details({ receipt: r }: { receipt: RemovalStatus }) {
  const memory: Partial<Record<RemovalStatus['memory'], string>> = {
    blocked: 'Cleanup is blocked. A copy may remain. You can authorize another attempt.',
    'awaiting-approval': 'A memory copy may remain. Authorize cleanup separately below.',
    pending: 'Cleanup is pending. Check again later.',
    processing: 'Cleanup is in progress. Check again later.',
    'not-shared': 'No shared memory copies were recorded for this request.',
    ...(__HERSPACE_DEV__
      ? {
          'simulated-removed':
            'The simulated memory copy was removed. No external deletion was verified.',
        }
      : {}),
    'verified-removed': 'The provider check found no remaining requested memory copies.',
  };
  return (
    <section className="flow status-receipt">
      <Reference value={r.id} />
      <p className="muted">Requested {readableTime(r.createdAt)}</p>
      <dl>
        <dt>HerSpace records</dt>
        <dd>
          {r.active === 'retained'
            ? 'Your local entries were retained.'
            : r.active === 'removed'
              ? 'Removed from active storage.'
              : r.active === 'blocked'
                ? 'Active removal is blocked. Retry below.'
                : 'Active removal is pending.'}
          {r.active !== 'retained' && (
            <small>
              {r.activeOverdue ? 'Deadline missed' : 'Target'} · {readableTime(r.activeBy)}
            </small>
          )}
        </dd>
        {r.service && (
          <>
            <dt>Private service</dt>
            <dd>
              {r.service === 'retired' && r.serviceAt
                ? 'Removal verified on ' + readableTime(r.serviceAt) + '.'
                : r.service === 'blocked'
                  ? 'HerSpace will check again because service removal could not be confirmed.'
                  : r.service === 'waiting'
                    ? 'Your account is locked. Service removal is waiting for the cleanup below or active records to be cleared.'
                    : 'Your account is locked. Checking that the private service and its disk are gone.'}
            </dd>
          </>
        )}
        <dt>Memory</dt>
        <dd>{memory[r.memory] ?? 'Removal has not been verified.'}</dd>
        {r.backups !== 'not-requested' && (
          <>
            <dt>Recovery copies</dt>
            <dd>
              {r.backups === 'verified-expired'
                ? 'Expiry verified.'
                : r.backups === 'expiry-unverified'
                  ? 'Deadline passed. Expiry remains unverified.'
                  : 'Recovery copy expiry still needs verification.'}
              <small>Target · {readableTime(r.backupsBy)}</small>
            </dd>
          </>
        )}
        {r.devices !== 'not-requested' && (
          <>
            <dt>Devices</dt>
            <dd>Offline devices can clear local data on their next verified connection.</dd>
          </>
        )}
        <dt>External copies</dt>
        <dd>
          Manage originals and saved briefs in Box. Delete downloaded files on each device. Other
          providers follow their own retention terms.
        </dd>
      </dl>
    </section>
  );
}
export function ReceiptChecker({ initial, done }: { initial?: ReceiptLink; done: () => void }) {
  const api = useApi();
  const action = useVerification()?.action;
  const saved = action?.purpose === 'receipt' || action?.purpose === 'retry' ? action : undefined;
  const [reference, setReference] = useState(saved?.operation ?? initial?.reference ?? '');
  const [receipt, show] = useState(initial?.receipt);
  const [identity, select] = useState<Identity | ''>('');
  const [busy, start] = useState(false);
  const [error, report] = useState('');
  const [confirmed, checked] = useState(saved?.purpose === 'retry');
  const [verified, flag] = useState(false);
  const authorize =
    (receipt && ['awaiting-approval', 'blocked'].includes(receipt.memory)) ||
    saved?.choice?.type === 'retry';
  const retry = authorize || receipt?.active === 'blocked' || saved?.purpose === 'retry';
  const again = !!retry && confirmed;
  const check = useAction(
    again ? 'retry' : 'receipt',
    reference.trim().toLowerCase(),
    again && authorize ? { type: 'retry', cleanup: true } : undefined,
  );
  async function lookup(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || (__HERSPACE_DEV__ && !identity) || check.pending) return;
    const id = reference.trim().toLowerCase();
    if (!identifier.test(id)) {
      report('Enter the full receipt ID.');
      return;
    }
    flag(false);
    start(true);
    report('');
    try {
      if (!__HERSPACE_DEV__ && !check.proof) return await check.verify();
      check.clear?.();
      const next = await api<RemovalStatus>(
        'removals/' + id + (again ? '/retry' : ''),
        again
          ? { confirm: true, ...(__HERSPACE_DEV__ ? {} : { cleanup: !!authorize }) }
          : undefined,
        again ? 'POST' : 'GET',
        await proofFor(__HERSPACE_DEV__ ? identity : check.proof!),
      );
      setReference(next.id);
      show(next);
      select('');
      checked(false);
      flag(true);
    } catch (e) {
      report(errorMessage(e));
    } finally {
      start(false);
    }
  }
  return (
    <div className="form-stack">
      <h3>Removal status</h3>
      {verified && (
        <p role="status" className="inline-state">
          <Check size={18} />
          Status checked after verification
        </p>
      )}
      {receipt ? (
        <Details receipt={receipt} />
      ) : (
        <p>
          Verify with the same identity and reference to see progress. This check cannot reopen an
          account.
        </p>
      )}
      <form className="form-stack" onSubmit={lookup} autoComplete="off">
        <fieldset className="form-stack" disabled={busy}>
          {!receipt && (
            <label>
              Receipt ID
              <input
                required
                maxLength={36}
                value={reference}
                disabled={check.pending}
                onChange={(e) => {
                  check.clear?.();
                  checked(false);
                  setReference(e.target.value);
                }}
              />
            </label>
          )}
          {__HERSPACE_DEV__ && <IdentityPicker value={identity} change={select} />}
          {retry && (
            <label className="agreement">
              <input
                type="checkbox"
                checked={confirmed}
                disabled={check.pending}
                onChange={(e) => {
                  check.clear?.();
                  checked(e.target.checked);
                }}
              />
              {authorize
                ? 'Authorize memory cleanup by record ID and retry blocked work'
                : 'Retry the blocked removal'}
            </label>
          )}
          {error && (
            <div role="alert" className="access-error">
              <TriangleAlert size={15} />
              {error}
            </div>
          )}
          {check.notice}
          <button
            className="primary"
            disabled={(__HERSPACE_DEV__ && !identity) || !reference.trim() || check.pending}
          >
            <RefreshCw size={16} />
            {check.proof
              ? again
                ? 'Confirm retry'
                : 'Check status'
              : again
                ? 'Verify and retry'
                : 'Verify and check status'}
          </button>
          <button
            type="button"
            className="text-btn"
            onClick={() => {
              check.clear?.();
              done();
            }}
          >
            <ArrowLeft size={15} />
            Done
          </button>
        </fieldset>
      </form>
    </div>
  );
}
