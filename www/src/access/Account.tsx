import { useEffect, useState, useCallback, type FormEvent } from 'react';
import { ArrowLeft, ChevronRight, LogOut, RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';
import { errorMessage, useApi, type State } from '../api';
import { IdentityPicker, proofFor, type Identity } from './Identity';
import { Sheet } from '../components/Sheet';

type Device = { id: string; name: string; current: boolean; lastUsed: string };
export function timeLabel(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
interface Props {
  data: State;
  close: () => void;
  inspect: () => void;
  signOut: () => Promise<void>;
  draft: boolean;
}
export function Account({ data, close, inspect, signOut, draft }: Props) {
  const api = useApi();
  const [devices, list] = useState<Device[]>();
  const [removing, remove] = useState<Device>();
  const [leaving, confirm] = useState(false);
  const [identity, select] = useState<Identity | ''>('');
  const [error, report] = useState('');
  const [notice, say] = useState('');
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
  async function disconnect(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !identity || !removing) return;
    pause(true);
    report('');
    try {
      await api('devices/' + removing.id, undefined, 'DELETE', await proofFor(identity));
      say(removing.name + ' was disconnected.');
      select('');
      remove(undefined);
      await refresh();
    } catch (e) {
      report(errorMessage(e));
    } finally {
      pause(false);
    }
  }
  async function exit() {
    pause(true);
    try {
      await signOut();
    } catch (e) {
      report(errorMessage(e));
      pause(false);
    }
  }
  function back() {
    confirm(false);
    select('');
    remove(undefined);
    report('');
    say('');
  }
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
            {draft && (
              <strong>
                There’s an unsaved check-in on this page. Go back to save it or discard it when
                signing out.
              </strong>
            )}
            <button className="secondary" disabled={busy} onClick={back}>
              Go back
            </button>
            <button className="primary" disabled={busy} onClick={exit}>
              {draft ? 'Discard and sign out' : 'Confirm sign out'}
            </button>
          </>
        ) : removing ? (
          <form className="form-stack" onSubmit={disconnect}>
            <h3>Remove {removing.name}?</h3>
            <p>
              This ends its server access immediately. An offline phone can clear its information
              only when it reconnects. Unsynced entries on it may be lost.
            </p>
            <IdentityPicker value={identity} change={select} />
            <button disabled={busy || !identity} className="primary">
              Verify and remove
            </button>
            <button disabled={busy} className="text-btn" type="button" onClick={back}>
              <ArrowLeft size={16} />
              Cancel
            </button>
          </form>
        ) : (
          <>
            <p>
              {data.mode === 'preview' ? 'Fictional test account · ' : ''}Last sync{' '}
              {timeLabel(data.syncedAt)}
            </p>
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
                      {device.current ? 'This device · ' : ''}Last used {timeLabel(device.lastUsed)}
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
            <details>
              <summary>Advanced connection details</summary>
              <button className="text-btn" onClick={inspect}>
                <ShieldCheck size={18} />
                Inspect Sprite
                <ChevronRight size={16} />
              </button>
            </details>
            <p className="muted">
              Need help? Give the person who set up this preview only your error reference. Leave
              out health information.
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
