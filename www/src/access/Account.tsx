import { useEffect, useState, useCallback, type FormEvent } from 'react';
import { ArrowLeft, ChevronRight, LogOut, RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';
import { errorMessage, useApi, type State } from '../api';
import { IdentityPicker, type Identity } from './Identity';
import { useVerification, useAction } from './FreshVerification';
import { proofFor } from './verification';
import { Sharing } from './Sharing';
import { Removal, EntryList } from './Removal';
import { Support, ReceiptChecker, type CloseAccount } from './RemovalReceipt';
import { CopiesList, Export } from './Export';
import {
  SlidersHorizontal,
  Files,
  ArrowDownToLine,
  Trash2,
  LifeBuoy,
  UserRoundMinus,
  ListChecks,
} from 'lucide-react';
import { PendingEntries } from '../native/PendingEntries';
import { usePending } from '../native/drafts';
import { AppLock } from '../native/AppLock';
import { phone } from '../native/runtime';
import { LockKeyhole } from 'lucide-react';
import { Sheet } from '../components/Sheet';

type Device = {
  id: string;
  name: string;
  current: boolean;
  lastUsed: string;
  expired?: boolean;
  platform?: 'web' | 'android' | 'ios';
};
export function timeLabel(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
const menu = [
  ['sharing', 'Sharing choices', SlidersHorizontal],
  ['copies', 'Box files & downloads', Files],
  ['export', 'Export my history', ArrowDownToLine],
  ['entry', 'Remove an entry', Trash2],
  ['status', 'Check removal status', ListChecks],
  ['support', 'Get help', LifeBuoy],
  ['closure', 'Close my account', UserRoundMinus],
] as const;
type Panel = (typeof menu)[number][0] | 'memory' | 'lock' | 'connection';
interface Props {
  initial?: import('../../../src/domain/inbox').Destination;
  closeAccount: CloseAccount;
  recovered?: boolean;
  reload: () => Promise<void>;
  data: State;
  close: () => void;
  inspect: () => void;
  signOut: (discard?: boolean) => Promise<void>;
  draft: boolean;
}
export function Account({
  initial,
  data,
  recovered,
  close,
  inspect,
  signOut,
  draft,
  closeAccount,
  reload,
}: Props) {
  const [panel, open] = useState<Panel | undefined>(
    initial?.kind === 'export'
      ? 'export'
      : initial?.kind === 'sharing'
        ? 'sharing'
        : initial?.kind === 'removal'
          ? 'status'
          : undefined,
  );
  const queue = usePending();
  const pending = queue?.book.items.length;
  const api = useApi();
  const [devices, list] = useState<Device[]>();
  const [removing, remove] = useState<Device>();
  const verification = useVerification();
  const action = verification?.action?.purpose === 'revoke' ? verification.action : undefined;
  const confirmed = action && action.operation === removing?.id ? action.verified : undefined;
  const [leaving, confirm] = useState(false);
  const [identity, select] = useState<Identity | ''>('');
  const [error, report] = useState('');
  const [notice, say] = useState('');
  const current = verification?.action;
  const [address, choose] = useState(
    current?.choice?.type === 'endpoint' ? current.choice.target : '',
  );
  const [operation, replace] = useState<string>(() =>
    current?.purpose === 'endpoint' ? current.operation : crypto.randomUUID(),
  );
  const endpoint = useAction(
    'endpoint',
    operation,
    address ? { type: 'endpoint', target: address } : undefined,
  );
  useEffect(() => {
    if (!current) return;
    if (current.purpose === 'receipt' || current.purpose === 'retry') open('status');
    else if (current.choice?.type === 'endpoint') {
      choose(current.choice.target);
      replace(current.operation);
      open('connection');
    } else if (current.choice && current.choice.type !== 'retry') open(current.choice.type);
  }, [current]);
  const [busy, pause] = useState(false);
  const refresh = useCallback(async () => {
    report('');
    try {
      list((await api<{ devices: Device[] }>('devices')).devices);
    } catch (e) {
      report(errorMessage(e));
    }
  }, [api]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!action || !devices) return;
    const target = devices.find((d) => !d.current && d.id === action.operation);
    if (!target) {
      verification?.clear();
      report('This device is no longer available.');
      return;
    }
    remove(target);
  }, [devices, action, verification?.clear]);
  async function disconnect(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || (__HERSPACE_DEV__ && !identity) || !removing) return;
    pause(true);
    report('');
    try {
      if (!__HERSPACE_DEV__ && !confirmed) {
        if (!verification) throw new Error('Reopen your account to verify this change.');
        await verification.start('revoke', removing.id);
        return;
      }
      verification?.clear();
      const result = await api<{ confirmationPending?: boolean }>(
        'devices/' + removing.id,
        undefined,
        'DELETE',
        await proofFor(__HERSPACE_DEV__ ? identity : confirmed!.proof),
      );
      say(
        removing.name +
          ' was disconnected.' +
          (result.confirmationPending ? ' Sign-out confirmation is still pending.' : ''),
      );
      select('');
      remove(undefined);
      await refresh();
    } catch (e) {
      report(errorMessage(e));
    } finally {
      pause(false);
    }
  }
  async function changeService(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!api.owner || (__HERSPACE_DEV__ && !identity) || busy || !address || endpoint.pending)
      return;
    pause(true);
    report('');
    try {
      if (!__HERSPACE_DEV__ && !endpoint.proof) return await endpoint.verify();
      const proof = await proofFor(__HERSPACE_DEV__ ? identity : endpoint.proof!);
      endpoint.clear?.();
      await phone.changeEndpoint(
        address,
        api.owner,
        proof['X-HerSpace-Verification'],
        !!pending,
        operation,
      );
      api.close();
      location.reload();
    } catch (error) {
      if (!phone.paired) {
        location.reload();
        return;
      }
      report(errorMessage(error));
      pause(false);
    }
  }
  async function exit() {
    pause(true);
    try {
      await signOut(!!pending);
    } catch (e) {
      report(errorMessage(e));
      pause(false);
    }
  }
  function back() {
    verification?.clear();
    confirm(false);
    select('');
    remove(undefined);
    report('');
    say('');
  }
  const done = () => {
    if (!busy) {
      back();
      open(undefined);
    }
  };
  if (panel)
    return (
      <Sheet
        key={panel}
        title="Account & privacy"
        onClose={() => {
          if (!busy) close();
        }}
      >
        <div className="form-stack account-panel">
          <button className="text-btn rights-back" onClick={done}>
            <ArrowLeft size={16} />
            Back to account
          </button>
          {panel === 'connection' ? (
            <form onSubmit={changeService} className="form-stack">
              <h3>Change service</h3>
              <p>
                Currently connected to {phone.origin}. You’ll sign out here before connecting to
                another approved service. Verify your account again there. No entries will be moved.
              </p>
              {!phone.alternatives.length ? (
                <p>This build has no other approved services.</p>
              ) : (
                <>
                  <label>
                    Approved service
                    <select
                      required
                      value={address}
                      disabled={endpoint.pending || busy}
                      onChange={(e) => {
                        endpoint.clear?.();
                        replace(crypto.randomUUID());
                        choose(e.target.value);
                      }}
                    >
                      <option value="">Choose a service</option>
                      {phone.alternatives
                        .filter((origin) => origin.startsWith('https://'))
                        .map((origin) => (
                          <option key={origin}>{origin}</option>
                        ))}
                    </select>
                  </label>
                  {__HERSPACE_DEV__ && <IdentityPicker value={identity} change={select} />}
                  {endpoint.notice}
                  <PendingEntries exit />
                  {draft && <p role="alert">Your unsaved form will be discarded.</p>}
                  {error && <p role="alert">{error}</p>}
                  <button
                    type="submit"
                    className="primary"
                    disabled={
                      busy || !address || (__HERSPACE_DEV__ && !identity) || endpoint.pending
                    }
                  >
                    {endpoint.proof
                      ? pending || draft
                        ? 'Discard and change service'
                        : 'Change service now'
                      : pending || draft
                        ? 'Verify, discard and change service'
                        : 'Verify and change service'}
                  </button>
                </>
              )}
              <button className="secondary" type="button" onClick={done}>
                Cancel
              </button>
            </form>
          ) : panel === 'lock' ? (
            <AppLock />
          ) : panel === 'sharing' ? (
            <Sharing data={data} reload={reload} cleanup={() => open('memory')} />
          ) : panel === 'copies' ? (
            <CopiesList data={data} />
          ) : panel === 'export' ? (
            <Export initial={initial?.kind === 'export' ? initial.id : undefined} />
          ) : panel === 'entry' ? (
            <EntryList reload={reload} done={done} />
          ) : panel === 'support' ? (
            <Support reference={api.reference()} />
          ) : panel === 'status' ? (
            <ReceiptChecker
              initial={initial?.kind === 'removal' ? { reference: initial.id } : undefined}
              done={done}
            />
          ) : (
            <Removal
              draft={draft}
              closeAccount={panel === 'closure' ? closeAccount : undefined}
              data={data}
              devices={devices?.filter((d) => !d.expired).length}
              done={done}
              reload={reload}
            />
          )}
        </div>
      </Sheet>
    );
  return (
    <Sheet
      title="Account & privacy"
      onClose={() => {
        if (!busy) close();
      }}
    >
      <div className="form-stack account-panel">
        {error && (
          <div className="access-error" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="access-note" role="status">
            {notice}
          </div>
        )}
        {leaving ? (
          <>
            <h3>Sign out of this device?</h3>
            <p>Synced entries stay in your account. You’ll need to verify again to return.</p>
            <PendingEntries exit />
            {draft && (
              <strong>
                You have an unsaved check-in or message on this device. Go back to review it or
                discard it when signing out.
              </strong>
            )}
            <button className="secondary" disabled={busy} onClick={back}>
              {pending ? 'Cancel' : 'Go back'}
            </button>
            <button
              className="primary"
              disabled={busy || queue?.status === 'syncing'}
              onClick={exit}
            >
              {draft || pending ? 'Discard and sign out' : 'Confirm sign out'}
            </button>
          </>
        ) : removing ? (
          <form className="form-stack" onSubmit={disconnect}>
            <h3>Remove {removing.name}?</h3>
            <p>
              This ends its server access immediately. An offline phone can clear its information
              only when it reconnects. Unsynced entries on it may be lost.
            </p>
            {__HERSPACE_DEV__ && <IdentityPicker value={identity} change={select} />}
            {action?.message && <p role="alert">{action.message}</p>}
            {action?.pending && (
              <p role="status">Finish verification in your browser, then return here.</p>
            )}
            <button
              disabled={busy || (__HERSPACE_DEV__ ? !identity : action?.pending)}
              className="primary"
            >
              {__HERSPACE_DEV__
                ? 'Verify and remove'
                : confirmed
                  ? 'Remove device'
                  : 'Verify to remove'}
            </button>
            <button disabled={busy} className="text-btn" type="button" onClick={back}>
              <ArrowLeft size={16} />
              Cancel
            </button>
          </form>
        ) : (
          <>
            <p>
              {__HERSPACE_DEV__ && data.mode === 'preview' ? 'Fictional test account · ' : ''}Last
              sync {timeLabel(data.syncedAt)}
            </p>
            {recovered && (
              <p className="access-note" role="status">
                You’re connected to your existing space. Review these devices and remove any you’ve
                lost. Unsent entries on another device can’t be restored here.
              </p>
            )}
            <section>
              <div className="section-head">
                <h3>Paired devices</h3>
                <button className="icon-btn" aria-label="Refresh devices" onClick={refresh}>
                  <RefreshCw size={17} />
                </button>
              </div>
              {!devices && !error && <p role="status">Loading devices…</p>}
              {devices?.map((device) => (
                <div className="paired-row" key={device.id}>
                  <Smartphone size={20} />
                  <div>
                    <strong>{device.name}</strong>
                    <small>
                      {device.current ? 'This device · ' : ''}
                      {device.expired ? 'Expired · ' : ''}
                      {device.platform
                        ? { ios: 'Apple', android: 'Android', web: 'Web' }[device.platform] + ' · '
                        : ''}
                      Last used {timeLabel(device.lastUsed)}
                    </small>
                  </div>
                  {!device.current && (
                    <button
                      className="text-btn"
                      aria-label={'Remove ' + device.name}
                      onClick={() => {
                        back();
                        remove(device);
                      }}
                    >
                      Remove
                    </button>
                  )}
                </div>
              ))}
            </section>
            <div className="rights-menu">
              {phone.installed && (
                <button onClick={() => open('lock')}>
                  <LockKeyhole size={18} />
                  <span>App lock</span>
                  <ChevronRight size={17} />
                </button>
              )}
              {menu.map(([id, label, Icon]) => (
                <button
                  key={id}
                  onClick={() => {
                    back();
                    open(id);
                  }}
                >
                  <Icon size={18} />
                  <span>{label}</span>
                  <ChevronRight size={17} />
                </button>
              ))}
            </div>
            <details>
              <summary>Advanced connection details</summary>
              {phone.installed && (
                <button
                  className="text-btn"
                  onClick={() => {
                    back();
                    open('connection');
                  }}
                >
                  Change service
                  <ChevronRight size={16} />
                </button>
              )}
              <button className="text-btn" onClick={inspect}>
                <ShieldCheck size={18} />
                Inspect Sprite
                <ChevronRight size={16} />
              </button>
            </details>
            <p className="muted">
              Need help? Share only your error reference with support. Leave out health information.
            </p>
            <button
              className="secondary"
              onClick={() => {
                back();
                confirm(true);
              }}
            >
              <LogOut size={17} />
              Sign out
            </button>
          </>
        )}
      </div>
    </Sheet>
  );
}
