import { LoadingText } from '../components/LoadingText';
import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { ApiFailure, errorMessage, interruptedRequest, useApi, type State } from '../api';
import { Sheet } from '../components/Sheet';
import { PastApprovals } from './PastApprovals';
import { readableTime } from './RemovalReceipt';
import { ServiceState, sharingState } from './ServiceState';

type Grant = State['consents'][number];
type Purpose = Grant['purpose'];
type View = { mode: 'details' | 'review'; item: Grant };
const benefits: Record<Purpose, string> = {
  box: 'Keep reports and visit briefs in Box.',
  voice: 'Talk to Homegirl and hear replies.',
  memory: 'Find what helped you before.',
  model: 'Get replies that fit your question.',
  'document-memory': 'Find results you chose to remember.',
  'document-model': 'Ask about results you’ve reviewed.',
  audit: 'Keep a record of file activity.',
};
const changed = {
  title: 'purpose',
  fields: 'information shared',
  recipient: 'recipient',
  detail: 'service or account',
  retention: 'how long data stays',
  removal: 'how to remove copies',
  decline: 'what happens if you decline',
};

function ChangeNotice({ item }: { item: Grant }) {
  if (!item.configured || (!item.reviewRequired && !item.changes)) return null;
  const differences = [...new Set(item.changes?.map((key) => changed[key]))];
  return (
    <p className="access-note">
      {differences.length
        ? 'Since your last approval, these details changed — ' + differences.join(', ') + '.'
        : 'The connection changed since your last approval.'}{' '}
      Sharing is off until you approve again.
    </p>
  );
}
function SharingDetails({ item }: { item: Grant }) {
  return (
    <div className="form-stack">
      {item.purpose !== 'box' && item.detail && <p>{item.detail}</p>}
      {!item.fixture && <ServiceState key={item.latestJob?.id ?? item.purpose} service={item} />}
      {(item.checkedAt || item.grantedAt || item.withdrawnAt) && (
        <dl className="sharing-terms">
          {item.checkedAt && (
            <>
              <dt>Connection checked</dt>
              <dd>{readableTime(item.checkedAt)}</dd>
            </>
          )}
          {item.grantedAt && (
            <>
              <dt>Last allowed</dt>
              <dd>{readableTime(item.grantedAt)}</dd>
            </>
          )}
          {item.withdrawnAt && (
            <>
              <dt>{item.permission === 'declined' ? 'Declined' : 'Turned off'}</dt>
              <dd>{readableTime(item.withdrawnAt)}</dd>
            </>
          )}
        </dl>
      )}
      {item.grantedAt && !item.fixture && (
        <PastApprovals
          key={[item.purpose, item.approval, item.grantedAt, item.withdrawnAt].join('/')}
          purpose={item.purpose}
        />
      )}
    </div>
  );
}
export function SharingSummary({ item, boxScope }: { item: Grant; boxScope?: boolean }) {
  const box = item.purpose === 'box';
  return (
    <>
      <div className="sharing-benefit">
        <p>{benefits[item.purpose]}</p>
        {box && item.detail && <small>{item.detail.replace(/ · root_readwrite$/, '')}</small>}
        {!box && item.detail && item.changes?.includes('detail') && <small>{item.detail}</small>}
      </div>
      <ChangeNotice item={item} />
      <dl className="sharing-terms">
        <dt>{`What ${item.recipient} receives`}</dt>
        <dd>
          {item.fields
            .replace(
              'The Box root_readwrite grant covers more than the HerSpace folders used here.',
              'Box allows reading and writing across your account, even outside HerSpace.',
            )
            .replace(
              'Submitted audio for transcription and permitted reply text for playback.',
              'Voice messages you send for transcription and the replies you choose to hear.',
            )
            .replace(
              'Current message, estimates, recent measurements and permitted context for choosing a vetted reply.',
              'Your message, estimates, recent measurements and allowed context to choose a reviewed reply.',
            )}
          {box && boxScope && (
            <>
              {' '}
              (<b>root_readwrite</b>)
            </>
          )}
        </dd>
        <dt>If you leave it off</dt>
        <dd>{item.decline}</dd>
        <dt>How long it stays</dt>
        <dd>{item.retention}</dd>
      </dl>
      <details className="sharing-more" open={item.changes?.includes('removal')}>
        <summary>How to remove past copies</summary>
        <p>{item.removal}</p>
      </details>
      {box && <p>Using results with Homegirl needs separate permission.</p>}
      {item.requires && <p>You’ll still choose which reviewed results to share.</p>}
    </>
  );
}
export function SharingHistory({ item }: { item: Grant }) {
  return (
    <details className="sharing-more">
      <summary>Details and history</summary>
      <SharingDetails item={item} />
    </details>
  );
}
export function canApprove(item: Grant, items: Grant[]) {
  return (
    item.configured &&
    !item.granted &&
    (!item.requires || items.some((row) => row.purpose === item.requires && row.enabled))
  );
}

type Props = {
  data: State;
  reload: () => Promise<void>;
  update: (value: Grant[]) => void;
  close: () => void;
} & (
  | { selected: Grant; cleanup?: never; back?: never }
  | { selected?: never; cleanup: () => void; back: () => void }
);
export function Sharing({ data, selected, reload, update, cleanup, back, close }: Props) {
  const api = useApi();
  const [view, show] = useState<View | undefined>(() =>
    selected ? { mode: 'review', item: selected } : undefined,
  );
  const [saving, save] = useState(false);
  const writing = useRef(false);
  const [refreshing, refresh] = useState(false);
  const [error, report] = useState('');
  const [notice, say] = useState('');
  const content = useRef<HTMLDivElement>(null);
  const last = useRef<{ top: number; id: string } | undefined>(undefined);
  const items = data.consents;
  const item = items.find((row) => row.purpose === view?.item.purpose);
  const parent = items.find((row) => row.purpose === item?.requires);
  const child = item && items.find((row) => row.requires === item.purpose);
  const memory = items.find((row) => row.purpose === 'memory');
  const reviewing = view?.mode === 'review';
  const stale =
    reviewing &&
    (!item ||
      !canApprove(item, items) ||
      item.approval !== view.item.approval ||
      (!item.approval && item.version !== view.item.version));
  const list = () => {
    if (writing.current) return;
    if (selected) return close();
    show(undefined);
    report('');
    say('');
  };
  function open(item: Grant, mode: View['mode'], target: HTMLButtonElement) {
    if (writing.current) return;
    if (!view) last.current = { top: target.closest('.sheet-body')?.scrollTop ?? 0, id: target.id };
    report('');
    say('');
    show({ item, mode });
  }
  useLayoutEffect(() => {
    const section = content.current?.closest<HTMLElement>('.sheet-body');
    if (!section || section.querySelector('.check-warning')) return;
    if (view) {
      section.scrollTop = 0;
      content.current?.focus({ preventScroll: true });
    } else if (last.current) {
      const { id, top } = last.current;
      const prior =
        document.getElementById(id) ?? document.getElementById(id.replace('-approve', ''));
      prior?.focus({ preventScroll: true });
      section.scrollTop = top;
      last.current = undefined;
    }
  }, [view]);

  async function decide(target: Grant, granted: boolean) {
    if (writing.current || (granted && (!reviewing || stale || target !== item))) return;
    writing.current = true;
    save(true);
    report('');
    say('');
    try {
      const result = await api<Pick<State, 'consents'>>(
        'consents/' + target.purpose,
        {
          version: target.version,
          granted,
          approval: target.approval,
          onlyIfUndecided: !granted && target.permission === 'undecided' ? true : undefined,
        },
        'PUT',
      );
      const confirmed = result.consents.find((entry) => entry.purpose === target.purpose);
      if (confirmed?.enabled !== granted || confirmed.granted !== granted)
        throw new Error('Check your sharing choices again.');
      update(result.consents);
      if (selected) return close();
      say(
        granted
          ? 'Sharing is on for new activity.'
          : target.permission === 'undecided'
            ? 'Declined. This stays off.'
            : 'Sharing is off. Earlier copies may remain.',
      );
      show({ mode: 'details', item: confirmed });
    } catch (e) {
      report(
        interruptedRequest(e)
          ? 'Couldn’t confirm. Check sharing before trying again.'
          : errorMessage(e),
      );
      if (!selected && ((e instanceof ApiFailure && e.status === 409) || interruptedRequest(e)))
        show({ mode: 'details', item: target });
    } finally {
      writing.current = false;
      save(false);
      void reload();
    }
  }
  const refreshChoices = async () => {
    if (refreshing) return;
    refresh(true);
    try {
      await reload();
    } finally {
      refresh(false);
    }
  };
  const title = !item ? 'Sharing choices' : reviewing ? item.title + '?' : item.title;
  return (
    <Sheet
      title={title}
      onClose={reviewing ? list : close}
      back={
        selected
          ? undefined
          : view
            ? { label: 'All sharing choices', action: list }
            : { label: 'Back to account', action: back }
      }
    >
      <div ref={content} className="form-stack account-panel sharing-panel" tabIndex={-1}>
        {notice && (
          <p role="status" className="access-note">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className="access-error">
            {error}
          </p>
        )}
        {item ? (
          <>
            {stale ? (
              <p role="alert">This choice changed. Open it again to review.</p>
            ) : (
              <>
                {reviewing ? (
                  <>
                    <SharingSummary item={item} boxScope />
                    <SharingHistory item={item} />
                    <button
                      className="primary"
                      disabled={saving}
                      onClick={() => void decide(item, true)}
                    >
                      {saving ? (
                        <LoadingText>Saving choice</LoadingText>
                      ) : item.grantedAt ? (
                        'Reauthorize sharing'
                      ) : (
                        'Allow this use'
                      )}
                    </button>
                    {selected && item.permission === 'undecided' && (
                      <button
                        className="secondary"
                        disabled={saving}
                        onClick={() => void decide(item, false)}
                      >
                        Decline this use
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    {parent && !parent.enabled && <p>Turn on “{parent.title}” first.</p>}
                    {!item.configured && (
                      <p>This service is unavailable. You can keep tracking here.</p>
                    )}
                    {item.status === 'degraded' && (
                      <p>Your last request failed. Sharing is still on.</p>
                    )}
                    {canApprove(item, items) && (
                      <button
                        className="primary"
                        disabled={saving}
                        onClick={(e) => open(item, 'review', e.currentTarget)}
                      >
                        {item.grantedAt ? 'Reauthorize' : 'Approve'}
                      </button>
                    )}
                    {(item.permission === 'allowed' || item.permission === 'review') && (
                      <>
                        <p>
                          Turning this off stops new requests. Sent requests may finish. Your
                          account stays open.{' '}
                          {child &&
                            (child.permission === 'allowed' || child.permission === 'review') &&
                            '“' + child.title + '” will also turn off.'}
                        </p>
                        <button
                          className="secondary"
                          disabled={saving}
                          onClick={() => void decide(item, false)}
                        >
                          {saving ? (
                            <LoadingText>Turning off</LoadingText>
                          ) : item.requires ? (
                            'Stop sharing reviewed results'
                          ) : (
                            'Disconnect ' + item.recipient
                          )}
                        </button>
                      </>
                    )}
                    {item.permission === 'undecided' && !item.fixture && (
                      <button
                        className="text-btn"
                        disabled={saving}
                        onClick={() => void decide(item, false)}
                      >
                        {saving ? <LoadingText>Saving choice</LoadingText> : 'Decline this use'}
                      </button>
                    )}
                    {item.purpose === 'document-memory' && item.grantedAt && memory?.enabled && (
                      <p>
                        To remove earlier copies, turn off “{memory.title}” and request removal
                        separately.
                      </p>
                    )}
                    {!notice && <SharingSummary item={item} boxScope />}
                    {notice ? <SharingHistory item={item} /> : <SharingDetails item={item} />}
                  </>
                )}
              </>
            )}
            {reviewing && (
              <button className="text-btn" disabled={saving} onClick={list}>
                {selected ? 'Not now' : 'Cancel'}
              </button>
            )}
          </>
        ) : (
          <>
            <p>Sharing is optional. Review each choice before you allow it.</p>
            {__HERSPACE_DEV__ && data.mode === 'preview' && (
              <p className="access-note">Fictional examples only. No external delivery.</p>
            )}
            <ul className="sharing-list">
              {items.map((row) => (
                <li key={row.purpose}>
                  <button
                    id={'choice-' + row.purpose}
                    className="sharing-info"
                    onClick={(e) => open(row, 'details', e.currentTarget)}
                  >
                    <span id={'purpose-' + row.purpose}>{row.title}</span>
                    <small className={row.enabled ? 'sharing-on' : undefined}>
                      {sharingState(row)}
                    </small>
                    <ChevronRight size={16} aria-hidden />
                  </button>
                  {canApprove(row, items) && (
                    <button
                      id={'choice-' + row.purpose + '-approve'}
                      aria-describedby={'purpose-' + row.purpose}
                      className="text-btn"
                      onClick={(e) => open(row, 'review', e.currentTarget)}
                    >
                      {row.grantedAt ? 'Reauthorize' : 'Approve'}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <button className="text-btn" disabled={refreshing} onClick={refreshChoices}>
              <RefreshCw size={16} />{' '}
              {refreshing ? <LoadingText>Refreshing choices</LoadingText> : 'Refresh choices'}
            </button>
          </>
        )}
        {!reviewing &&
          (!item || item.purpose === 'memory' || item.purpose === 'document-memory') &&
          memory?.grantedAt &&
          !memory.enabled && (
            <button className="secondary" onClick={cleanup}>
              Remove past memory copies
            </button>
          )}
      </div>
    </Sheet>
  );
}
