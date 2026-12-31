import { LoadingText } from '../components/LoadingText';
import { useState } from 'react';
import type { ConsentLedger } from '../../../src/domain/consent';
import { useApi } from '../api';
import { readableTime } from './RemovalReceipt';

type History = ReturnType<ConsentLedger['history']>;

export function PastApprovals({ purpose }: { purpose: History['purpose'] }) {
  const api = useApi();
  const [page, show] = useState<History>();
  const [loading, wait] = useState(false);
  const [failed, report] = useState(false);
  const [visible, expand] = useState(false);
  async function load(before?: number) {
    if (loading) return;
    if (!before) show(undefined);
    expand(true);
    wait(true);
    report(false);
    try {
      const next = await api<History>(
        'consents/' + purpose + '/history' + (before ? '?before=' + before : ''),
        undefined,
        'GET',
        {},
        AbortSignal.timeout(12000),
      );
      if (next.purpose !== purpose || !Array.isArray(next.grants)) throw new Error();
      show(before && page ? { ...next, grants: [...page.grants, ...next.grants] } : next);
    } catch {
      report(true);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="form-stack">
      <button
        type="button"
        className="text-btn"
        aria-expanded={visible}
        disabled={loading}
        onClick={() => (visible ? expand(false) : load())}
      >
        {visible ? 'Hide past approvals' : 'Past approvals and copies'}
      </button>
      {visible && (
        <>
          <p>
            Turning sharing off stops future transfers. A provider may keep a copy even if the app
            received no reply. Check the terms from the time you allowed sharing.
          </p>
          {page?.grants.map((grant, index) => (
            <dl className="privacy-info" key={index}>
              <dt>Allowed {readableTime(grant.grantedAt)}</dt>
              <dd>
                {grant.recipient ?? 'Recipient unavailable'} · terms v{grant.version}
              </dd>
              {grant.withdrawnAt && (
                <>
                  <dt>Turned off</dt>
                  <dd>{readableTime(grant.withdrawnAt)}</dd>
                </>
              )}
              <dt>Transfer attempts</dt>
              <dd>
                {grant.lastRequest
                  ? grant.requests + ' · Latest ' + readableTime(grant.lastRequest)
                  : 'None recorded'}
              </dd>
              {grant.terms ? (
                <>
                  {grant.terms.detail && (
                    <>
                      <dt>Service at approval</dt>
                      <dd>{grant.terms.detail}</dd>
                    </>
                  )}
                  <dt>{grant.terms.title}</dt>
                  <dd>{grant.terms.fields}</dd>
                  <dt>Retention at approval</dt>
                  <dd>{grant.terms.retention}</dd>
                  <dt>How to remove earlier copies</dt>
                  <dd>{grant.terms.removal}</dd>
                </>
              ) : (
                <>
                  <dt>Original terms unavailable</dt>
                  <dd>
                    Ask support for the terms in effect on this date. Leave out personal health
                    information.
                  </dd>
                </>
              )}
            </dl>
          ))}
          {loading && (
            <p role="status">
              <LoadingText>Checking past approvals</LoadingText>
            </p>
          )}
          {failed && <p role="alert">Couldn’t check past approvals. Try again when connected.</p>}
          {!loading && !failed && page?.grants.length === 0 && (
            <p role="status">No approvals recorded.</p>
          )}
          {(failed || page?.before) && (
            <button
              type="button"
              className="secondary"
              disabled={loading}
              onClick={() => load(page?.before ?? undefined)}
            >
              {failed ? 'Try again' : 'Older approvals'}
            </button>
          )}
        </>
      )}
    </div>
  );
}
