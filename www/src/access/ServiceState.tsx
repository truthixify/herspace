import { LoadingText } from '../components/LoadingText';
import { useState } from 'react';
import { useApi, type Operation, type ServiceStatus } from '../api';
import { readableTime } from './RemovalReceipt';

const availability: Record<string, string> = {
  unavailable: 'Unavailable',
  configured: 'Configured',
  degraded: 'Last request had a problem',
};
const permissions: Record<string, string> = {
  undecided: 'Off',
  declined: 'Off · declined',
  withdrawn: 'Off · disconnected',
  review: 'Off · review required',
  allowed: 'Allowed',
};
const stages: Record<string, string> = {
  pending: 'Waiting to send',
  sending: 'In progress',
  retry: 'Waiting to retry',
  uncertain: 'Checking delivery',
  unknown: 'Outcome unknown',
  complete: 'Request completed',
  cancelled: 'Stopped',
  failed: 'Attempt failed',
  response: 'Response received',
  refused: 'Request refused',
};
const destinations: Record<string, string> = {
  none: 'No delivery recorded',
  pending: 'Pending',
  unknown: 'Delivery unknown',
  response: 'Response only · delivery unverified',
  accepted: 'Provider accepted the request · delivery unverified',
  confirmed: 'Confirmed by checking the saved revision',
  refused: 'Request refused',
  failed: 'Request failed',
};
export function permissionLabel(service: ServiceStatus) {
  if (service.permission === 'allowed' && service.availability === 'unavailable')
    return 'Saved · paused';
  if (service.permission === 'allowed' && !service.enabled) return 'Waiting for another permission';
  return permissions[service.permission] ?? 'Off';
}
export function serviceLabel(service: ServiceStatus) {
  return availability[service.availability] ?? 'Unavailable';
}
export function sharingState(service: ServiceStatus) {
  if (service.availability === 'unavailable')
    return service.permission === 'allowed' || service.permission === 'review'
      ? 'Paused'
      : 'Unavailable';
  if (service.permission === 'review') return 'Needs review';
  return service.enabled ? 'On' : 'Off';
}
function describe(job: ServiceStatus['latestJob']) {
  if (!job) return 'No requests recorded';
  const action = job.kind === 'memory-write' ? 'Memory write' : 'Service request';
  return [action, stages[job.stage] ?? 'Unknown', job.at ? readableTime(job.at) : null]
    .filter(Boolean)
    .join(' · ');
}

export function ServiceState({
  service,
  technical = false,
}: {
  service: ServiceStatus;
  technical?: boolean;
}) {
  const api = useApi();
  const job = service.latestJob;
  const [detail, show] = useState<Operation>();
  const [error, report] = useState(false);
  const [checking, wait] = useState(false);
  const checked =
    detail && detail.id === job?.id && (!job.at || (!!detail.at && detail.at >= job.at))
      ? detail
      : undefined;
  const displayed = checked ?? job;
  async function inspect() {
    if (!job || checking) return;
    wait(true);
    report(false);
    try {
      const { operation } = await api<{ operation: Operation }>(
        'operations/' + job.id,
        undefined,
        'GET',
        {},
        AbortSignal.timeout(12000),
      );
      if (
        operation.id !== job.id ||
        operation.purpose !== service.purpose ||
        operation.recipient !== service.recipient ||
        operation.reference !== job.reference
      )
        throw new Error();
      show(operation);
    } catch {
      report(true);
      show(undefined);
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <dl className={technical ? 'service-facts' : 'privacy-info service-facts'}>
        <div>
          <dt>Recipient</dt>
          <dd>
            {service.recipient} · terms v{service.version}
          </dd>
        </div>
        <div>
          <dt>Availability</dt>
          <dd>{serviceLabel(service)}</dd>
        </div>
        <div>
          <dt>Permission</dt>
          <dd>{permissionLabel(service)}</dd>
        </div>
        <div>
          <dt>Latest job</dt>
          <dd>{describe(displayed)}</dd>
        </div>
        <div>
          <dt>Destination</dt>
          <dd>
            {displayed
              ? service.purpose === 'audit' && displayed.destinationState === 'confirmed'
                ? 'Confirmed by matching a WorkOS event'
                : (destinations[displayed.destinationState] ?? 'Unknown')
              : 'No evidence of delivery'}
          </dd>
        </div>
        {displayed && !displayed.currentGrant && (
          <div>
            <dt>Earlier permission</dt>
            <dd>This activity predates your current choice.</dd>
          </div>
        )}
        {displayed && displayed.kind !== 'request' && service.recentRequest && (
          <div>
            <dt>Last connection</dt>
            <dd>{describe(service.recentRequest)}</dd>
          </div>
        )}
        {checked && (
          <>
            <div>
              <dt>Attempts</dt>
              <dd>{checked.attempts}</dd>
            </div>
            {checked.revision !== null && (
              <div>
                <dt>Saved revision</dt>
                <dd>{checked.revision}</dd>
              </div>
            )}
            {checked.kind === 'memory-write' && (
              <>
                <div>
                  <dt>Sent</dt>
                  <dd>{checked.sentAt ? readableTime(checked.sentAt) : 'No send recorded'}</dd>
                </div>
                <div>
                  <dt>Provider acknowledgment</dt>
                  <dd>{checked.acceptedAt ? readableTime(checked.acceptedAt) : 'Not received'}</dd>
                </div>
                <div>
                  <dt>Revision checked</dt>
                  <dd>{checked.confirmedAt ? readableTime(checked.confirmedAt) : 'Unconfirmed'}</dd>
                </div>
                <div>
                  <dt>Found in a search</dt>
                  <dd>
                    {checked.retrievedAt ? readableTime(checked.retrievedAt) : 'No match recorded'}
                  </dd>
                </div>
              </>
            )}
            <div>
              <dt>Retry</dt>
              <dd>
                {checked.retryEligible
                  ? 'Eligible for a service check'
                  : checked.retryAt
                    ? 'Next check from ' + readableTime(checked.retryAt)
                    : 'No retry scheduled'}
              </dd>
            </div>
            <div>
              <dt>Support reference</dt>
              <dd>{checked.reference}</dd>
            </div>
          </>
        )}
      </dl>
      {job && !technical && (
        <button disabled={checking} className="text-btn" onClick={inspect}>
          {checking ? <LoadingText>Checking delivery</LoadingText> : 'Check latest job'}
        </button>
      )}
      {error && (
        <p role="alert">
          Couldn’t check this operation. Refresh the sharing choices and try again.
        </p>
      )}
    </>
  );
}
