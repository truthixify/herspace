import { ServiceState, permissionLabel, serviceLabel } from './ServiceState';
import { useState } from 'react';
import { ChevronRight, Link2Off, ShieldCheck } from 'lucide-react';
import { errorMessage, useApi, type State } from '../api';
import { readableTime } from './RemovalReceipt';

type Grant = State['consents'][number];
const labels: Record<string, string> = {
  off: 'Off',
  on: 'On',
  degraded: 'Connection failed',
  waiting: 'Waiting',
  unavailable: 'Unavailable',
  ...(__HERSPACE_DEV__ ? { simulated: 'Simulated' } : {}),
};
interface Props {
  data: State;
  reload: () => Promise<void>;
  cleanup: () => void;
}

export function Sharing({ data, reload, cleanup }: Props) {
  const api = useApi();
  const [selected, open] = useState<Grant['purpose']>();
  const [busy, pause] = useState(false);
  const [error, report] = useState('');
  const [notice, say] = useState('');
  const grant = data.consents.find((item) => item.purpose === selected);
  const parent = grant?.requires && data.consents.find((item) => item.purpose === grant.requires);
  const child = data.consents.find((item) => item.requires === selected);
  const memory = data.consents.find((item) => item.purpose === 'memory');
  async function decide(item: Grant, granted: boolean) {
    if (busy) return;
    pause(true);
    report('');
    say('');
    try {
      const result = await api<Pick<State, 'consents'>>(
        'consents/' + item.purpose,
        { version: item.version, granted, approval: item.approval },
        'PUT',
      );
      const confirmed = result.consents.find((entry) => entry.purpose === item.purpose);
      if (confirmed?.enabled !== granted) throw new Error('Check your sharing choices again.');
      say(
        granted
          ? 'Sharing turned on for new activity.'
          : item.permission === 'undecided'
            ? 'Declined. No permission granted.'
            : 'Sharing turned off. Earlier copies may remain.',
      );
    } catch (e) {
      report(errorMessage(e));
    } finally {
      await reload();
      pause(false);
    }
  }
  return (
    <div className="form-stack">
      {notice && (
        <div className="access-note" role="status">
          {notice}
        </div>
      )}
      {error && (
        <p role="alert" className="access-error">
          {error}
        </p>
      )}
      {grant ? (
        <div className="form-stack">
          <div>
            <small className="eyebrow">
              {grant.recipient} ·{' '}
              {__HERSPACE_DEV__ && grant.fixture ? labels[grant.status] : permissionLabel(grant)}
            </small>
            <h3>{grant.title}</h3>
          </div>
          {!grant.fixture && (
            <ServiceState key={grant.latestJob?.id ?? grant.purpose} service={grant} />
          )}
          <dl className="privacy-info">
            {grant.detail && (
              <>
                <dt>Service</dt>
                <dd>{grant.detail}</dd>
              </>
            )}
            {grant.checkedAt && (
              <>
                <dt>Connection checked</dt>
                <dd>{readableTime(grant.checkedAt)}</dd>
              </>
            )}
            <dt>What goes to {grant.recipient}</dt>
            <dd>{grant.fields}</dd>
            <dt>How long it stays</dt>
            <dd>{grant.retention}</dd>
            <dt>Removing past copies</dt>
            <dd>{grant.removal}</dd>
            <dt>With sharing off</dt>
            <dd>{grant.decline}</dd>
            {grant.grantedAt && (
              <>
                <dt>Last allowed</dt>
                <dd>{readableTime(grant.grantedAt)}</dd>
              </>
            )}
            {grant.withdrawnAt && (
              <>
                <dt>{grant.permission === 'declined' ? 'Declined' : 'Turned off'}</dt>
                <dd>{readableTime(grant.withdrawnAt)}</dd>
              </>
            )}
          </dl>
          {grant.purpose === 'box' && (
            <p>
              Storing a report is separate from letting memory or assisted replies use reviewed
              values. Reconnect to the same Box account.
            </p>
          )}
          {parent && !parent.enabled && (
            <p>First allow “{parent.title}”. You can then approve individual reviewed results.</p>
          )}
          {grant.reviewRequired && (
            <p>Provider details changed. Review them before allowing new transfers.</p>
          )}
          {(!grant.configured || grant.status === 'degraded') && (
            <p>
              This connection is unavailable. You can keep tracking here. Ask the operator to check
              access and try again.
            </p>
          )}
          {(grant.granted || grant.reviewRequired) && (
            <>
              <p>
                Disconnecting stops new transfers and cancels pending work. A transfer already sent
                can finish. Your provider account stays open.{' '}
                {child?.granted ? '“' + child.title + '” will also turn off.' : ''}
              </p>
              <button className="secondary" disabled={busy} onClick={() => decide(grant, false)}>
                <Link2Off size={17} />
                {grant.requires ? 'Stop sharing reviewed results' : 'Disconnect ' + grant.recipient}
              </button>
            </>
          )}
          {grant.permission === 'undecided' && !grant.fixture && (
            <button className="secondary" disabled={busy} onClick={() => decide(grant, false)}>
              Decline this use
            </button>
          )}
          {grant.configured && !grant.granted && (
            <button
              className="primary"
              disabled={busy || (!!parent && !parent.enabled)}
              onClick={() => decide(grant, true)}
            >
              <ShieldCheck size={17} />
              {grant.grantedAt ? 'Reauthorize sharing' : 'Allow this use'}
            </button>
          )}
          {grant.purpose === 'memory' && grant.grantedAt && !grant.enabled && (
            <button className="secondary" onClick={cleanup}>
              Remove past memory copies
            </button>
          )}
          <button
            className="text-btn"
            disabled={busy}
            onClick={() => {
              open(undefined);
              say('');
              report('');
            }}
          >
            All sharing choices
          </button>
        </div>
      ) : (
        <>
          <h3>Optional sharing</h3>
          {data.mode === 'live' && (
            <p className="access-note">
              Server mode · Live. Each service has its own availability and permission.
            </p>
          )}
          <p>
            Keep tracking, reviewing your history and preparing a visit with everything off. Choose
            each use separately.
          </p>
          {__HERSPACE_DEV__ && data.mode === 'preview' && (
            <p className="access-note">Fictional examples only. No external delivery.</p>
          )}
          <div className="rights-menu">
            {data.consents.map((item) => (
              <button key={item.purpose} onClick={() => open(item.purpose)}>
                <span>
                  {item.title}
                  <small>
                    {item.recipient} ·{' '}
                    {__HERSPACE_DEV__ && item.fixture
                      ? labels[item.status]
                      : permissionLabel(item) + ' · ' + serviceLabel(item)}
                  </small>
                </span>
                <ChevronRight size={17} />
              </button>
            ))}
          </div>
          <button className="text-btn" disabled={busy} onClick={reload}>
            Refresh connections
          </button>
          {memory?.grantedAt && !memory.enabled && (
            <button className="secondary" onClick={cleanup}>
              Remove past memory copies
            </button>
          )}
        </>
      )}
    </div>
  );
}
