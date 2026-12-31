import { LoadingText } from '../components/LoadingText';
import { useEffect, useLayoutEffect, useRef, useState, useCallback, type FormEvent } from 'react';
import { ArrowLeft, ChevronRight, LogOut, RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';
import { errorMessage, useApi, type State } from '../api';
import { IdentityPicker, type Identity } from './Identity';
import { useVerification, useAction } from './FreshVerification';
import { proofFor } from './verification';
import { Sharing } from './Sharing';
import { Removal, EntryList } from './Removal';
import { ReceiptChecker, type CloseAccount } from './RemovalReceipt';
import { CopiesList, Export } from './Export';
import {
  SlidersHorizontal,
  Files,
  ArrowDownToLine,
  Trash2,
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
  ['closure', 'Close my account', UserRoundMinus],
] as const;
const here = () =>
  phone.platform === 'ios'
    ? /iPad/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
      ? 'This iPad'
      : 'This iPhone'
    : phone.platform === 'android'
      ? 'This Android device'
      : 'This browser';

type Panel = (typeof menu)[number][0] | 'devices' | 'memory' | 'lock' | 'connection';
interface Props {
  initial?: import('../../../src/domain/inbox').Destination;
  closeAccount: CloseAccount;
  recovered?: boolean;
  reload: () => Promise<void>;
  updateSharing: (consents: State['consents']) => void;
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
  updateSharing,
}: Props) {
  const [panel, open] = useState<Panel | undefined>(
    initial?.kind === 'devices'
      ? 'devices'
      : initial?.kind === 'export'
        ? 'export'
        : initial?.kind === 'sharing'
          ? 'sharing'
          : initial?.kind === 'removal'
            ? 'status'
            : undefined,
  );
  const account = useRef<HTMLDivElement>(null);
  const previous = useRef<{ action: string; top: number } | undefined>(undefined);
  const priorRow = useRef<{ action: string; top: number } | undefined>(undefined);
  const queue = usePending();
  const pending = queue?.book.items.length;
  const api = useApi();
  const [devices, list] = useState<Device[]>();
  const [removing, remove] = useState<Device>();
  const verification = useVerification();
  const action = verification?.action?.purpose === 'revoke' ? verification.action : undefined;
  const confirmed = action && action.operation === removing?.id ? action.verified : undefined;
  const [leaving, confirm] = useState(false);
  useLayoutEffect(() => {
    const body = account.current?.closest<HTMLElement>('.sheet-body');
    if (!body || body.querySelector('.check-warning')) return;
    if (leaving || removing) {
      body.scrollTop = 0;
      account.current?.focus({ preventScroll: true });
    } else if (!panel || panel === 'devices') {
      const bookmark = panel === 'devices' ? priorRow : previous;
      if (!bookmark.current) return;
      const { action, top } = bookmark.current;
      const prior = Array.from(body.querySelectorAll<HTMLButtonElement>('[data-action]')).find(
        (button) => button.dataset.action === action,
      );
      if (prior?.closest('details')) prior.closest('details')!.open = true;
      (prior ?? account.current)?.focus({ preventScroll: true });
      body.scrollTop = prior ? top : 0;
      bookmark.current = undefined;
    }
  }, [panel, leaving, removing]);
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
  const [checking, check] = useState(false);
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++revision.current;
    check(true);
    report('');
    try {
      const result = await api<{ devices: Device[] }>('devices');
      if (request === revision.current)
        list(result.devices.toSorted((a, b) => Number(b.current) - Number(a.current)));
    } catch (e) {
      if (request === revision.current) report(errorMessage(e));
    } finally {
      if (request === revision.current) check(false);
    }
  }, [api]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!action) return;
    open('devices');
    if (!devices) return;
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
    if (
      busy ||
      (__HERSPACE_DEV__ && !identity) ||
      !removing ||
      removing.current ||
      removing.id === api.owner?.deviceId ||
      !devices?.some((d) => !d.current && d.id === removing.id)
    )
      return;
    pause(true);
    report('');
    try {
      if (!__HERSPACE_DEV__ && !confirmed) {
        if (!verification) throw new Error('Reopen your account to verify this change.');
        await verification.start('revoke', removing.id);
        return;
      }
      verification?.clear();
      const result = await api<{ revoked: boolean; confirmationPending?: boolean }>(
        'devices/' + removing.id,
        undefined,
        'DELETE',
        await proofFor(__HERSPACE_DEV__ ? identity : confirmed!.proof),
      );
      if (result.revoked !== true)
        throw new Error('Couldn’t confirm disconnection. Refresh devices to check.');
      list((prior) => prior?.filter((d) => d.id !== removing.id));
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
  if (panel === 'sharing')
    return (
      <Sharing
        data={data}
        reload={reload}
        update={updateSharing}
        cleanup={() => open('memory')}
        back={done}
        close={close}
      />
    );
  if (panel && panel !== 'devices')
    return (
      <Sheet
        key={panel}
        title="Account & privacy"
        back={{ label: 'Back to account', action: done }}
        onClose={() => {
          if (!busy) close();
        }}
      >
        <div className="form-stack account-panel">
          {panel === 'connection' ? (
            <form onSubmit={changeService} className="form-stack">
              <h3>Change service</h3>
              <p>
                Switching from {phone.origin} signs you out. Sign in again at the new service. Your
                entries stay here.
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
          ) : panel === 'copies' ? (
            <CopiesList data={data} />
          ) : panel === 'export' ? (
            <Export initial={initial?.kind === 'export' ? initial.id : undefined} />
          ) : panel === 'entry' ? (
            <EntryList reload={reload} done={done} />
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
      key={panel ?? 'account'}
      title={panel === 'devices' ? 'Devices' : 'Account & privacy'}
      back={
        removing
          ? {
              label: 'Back to devices',
              action: () => {
                if (!busy) back();
              },
            }
          : leaving || panel === 'devices'
            ? { label: 'Back to account', action: done }
            : undefined
      }
      onClose={() => {
        if (!busy) close();
      }}
    >
      <div
        className="form-stack account-panel"
        ref={account}
        tabIndex={-1}
        onClickCapture={(event) => {
          if (!(event.target instanceof Element)) return;
          const target = event.target.closest<HTMLButtonElement>('button[data-action]');
          const action = target?.dataset.action;
          if (action) {
            const bookmark = panel === 'devices' ? priorRow : previous;
            bookmark.current = { action, top: target?.closest('.sheet-body')?.scrollTop ?? 0 };
          }
        }}
      >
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
            <p>Your saved entries stay in your account. Sign in again to return.</p>
            <PendingEntries exit />
            {draft && <strong>Signing out discards your unsaved check-in or message.</strong>}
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
            <h3>
              Remove <bdi>{removing.name}</bdi>?
            </h3>
            <p>Access ends now. Offline data clears on reconnection. Unsent entries may be lost.</p>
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
        ) : panel === 'devices' ? (
          <div className="device-list">
            <div className="section-head">
              <h3>Paired devices</h3>
              <button
                type="button"
                className="icon-btn"
                aria-label="Refresh devices"
                disabled={checking}
                onClick={refresh}
              >
                <RefreshCw size={17} />
              </button>
            </div>
            {checking && (
              <p role="status">
                <LoadingText>Checking devices</LoadingText>
              </p>
            )}
            {devices?.map((device) => {
              const current = device.current || device.id === api.owner?.deviceId;
              return (
                <div className="paired-row" key={device.id}>
                  <Smartphone aria-hidden size={20} />
                  <div>
                    <strong>
                      <bdi>{device.name}</bdi>
                    </strong>
                    <small>
                      {current ? here() + ' · ' : ''}
                      {device.expired ? 'Expired · ' : ''}
                      {!current && device.platform
                        ? { ios: 'Apple', android: 'Android', web: 'Web' }[device.platform] + ' · '
                        : ''}
                      Last used {timeLabel(device.lastUsed)}
                    </small>
                  </div>
                  {!current && (
                    <button
                      className="text-btn"
                      data-action={'remove-' + device.id}
                      disabled={busy || checking}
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
              );
            })}
          </div>
        ) : (
          <>
            <p>
              {__HERSPACE_DEV__ && data.mode === 'preview' ? 'Fictional test account · ' : ''}Last
              sync {timeLabel(data.syncedAt)}
            </p>
            {recovered && (
              <p className="access-note" role="status">
                You’re connected to your existing space. Remove lost devices. Unsent entries stay on
                the original device.
              </p>
            )}
            <div className="rights-menu">
              <button
                data-action="devices"
                aria-label="Devices"
                aria-describedby="device-count"
                onClick={() => {
                  back();
                  open('devices');
                }}
              >
                <Smartphone size={18} />
                <span>Devices</span>
                <small id="device-count">
                  {devices ? (
                    devices.length
                  ) : checking ? (
                    <LoadingText>Checking</LoadingText>
                  ) : (
                    'Retry'
                  )}
                </small>
                <ChevronRight size={17} />
              </button>
              {phone.installed && (
                <button data-action="lock" onClick={() => open('lock')}>
                  <LockKeyhole size={18} />
                  <span>App lock</span>
                  <ChevronRight size={17} />
                </button>
              )}
              {menu.map(([id, label, Icon]) => (
                <button
                  key={id}
                  data-action={id}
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
            {(!phone.installed || phone.alternatives.length > 0) && (
              <details>
                <summary>Advanced connection details</summary>
                {phone.installed && (
                  <button
                    className="text-btn"
                    data-action="connection"
                    onClick={() => {
                      back();
                      open('connection');
                    }}
                  >
                    Change service
                    <ChevronRight size={16} />
                  </button>
                )}
                {!phone.installed && (
                  <button className="text-btn" onClick={inspect}>
                    <ShieldCheck size={18} />
                    Inspect Sprite
                    <ChevronRight size={16} />
                  </button>
                )}
              </details>
            )}
            <button
              className="secondary"
              data-action="signout"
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
