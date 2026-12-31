import { LoadingText } from '../components/LoadingText';
import { phone } from '../native/runtime';
import { useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, RefreshCw } from 'lucide-react';
import { api, ApiFailure, errorMessage, type PairedDevice } from '../api';

export type Identity = 'iris' | 'june';
export async function proofFor(identity: Identity) {
  const { proof } = await api<{ proof: string }>('identity/preview', { persona: identity });
  return { 'X-HerSpace-Verification': proof };
}
export function IdentityPicker({
  value,
  change,
}: {
  value: Identity | '';
  change: (id: Identity | '') => void;
}) {
  return (
    <label>
      Fictional identity
      <select
        required
        value={value}
        onChange={(e) =>
          change(e.target.value === 'iris' ? 'iris' : e.target.value === 'june' ? 'june' : '')
        }
      >
        <option value="">Choose a test identity</option>
        <option value="iris">Iris</option>
        <option value="june">June</option>
      </select>
    </label>
  );
}
type Setup = {
  status: 'ready' | 'pending' | 'retryable' | 'unavailable' | 'closing' | 'closed';
  reference: string;
  pairingToken?: string;
};
interface Props {
  reconnect: boolean;
  enter: (session: PairedDevice) => void;
  back: () => void;
  sample: () => void;
}
export function IdentityForm({ reconnect, enter, back, sample }: Props) {
  const [identity, select] = useState<Identity | ''>('');
  const [name, rename] = useState(
    phone.platform === 'ios'
      ? 'My iPhone'
      : phone.platform === 'android'
        ? 'My Android phone'
        : 'My browser',
  );
  const [status, progress] = useState('');
  const [error, report] = useState('');
  const [reference, ref] = useState('');
  const [retry, setRetry] = useState(false);
  const [closed, setClosed] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!identity || status) return;
    report('');
    ref('');
    progress('Opening the test session');
    try {
      const current = await api<PairedDevice & { authenticated: boolean }>('session');
      progress('Verifying this test identity');
      const headers = await proofFor(identity);
      if (current.authenticated) {
        await api<Setup>('account/status', undefined, 'GET', headers);
        return enter(current);
      }
      progress(reconnect ? 'Finding your space' : 'Preparing your space');
      let result = await api<Setup>('account/start', { reconnect }, 'POST', headers);
      ref(result.reference);
      for (const delay of [500, 1000, 2000]) {
        if (result.status !== 'pending') break;
        await new Promise((resolve) => setTimeout(resolve, delay));
        result = await api<Setup>('account/status', undefined, 'GET', headers);
        if (result.status === 'ready')
          result = await api<Setup>('account/start', { reconnect: true }, 'POST', headers);
      }
      if (result.status === 'closed' || result.status === 'closing') {
        setClosed(true);
        report(
          'This account is closed to new connections. Use your removal receipt to check its status.',
        );
        return;
      }
      if (result.status === 'unavailable') {
        report('There’s no space available right now. Retry later or choose a separate sample.');
        setRetry(true);
        return;
      }
      if (result.status !== 'ready' || !result.pairingToken) {
        report(
          result.status === 'pending'
            ? 'Your space is still being prepared. Try again to check progress.'
            : 'Setup paused. Retry with this identity to resume the same space.',
        );
        setRetry(true);
        return;
      }
      progress('Pairing this device');
      const paired = await api<PairedDevice>(
        'devices/pair',
        { pairingToken: result.pairingToken, name: name.trim() },
        'POST',
        headers,
      );
      const session = await api<PairedDevice & { authenticated: boolean }>('session');
      if (
        !session.authenticated ||
        session.deviceId !== paired.deviceId ||
        session.scope !== paired.scope
      )
        throw new Error(
          phone.installed
            ? 'This phone couldn’t keep the session. Unlock it and retry.'
            : 'This device couldn’t keep the session. Allow first-party cookies and retry.',
        );
      enter(session);
    } catch (error) {
      report(errorMessage(error));
      setRetry(true);
      if (error instanceof ApiFailure && error.reference) ref(error.reference);
    } finally {
      progress('');
    }
  }
  return (
    <>
      <span className="eyebrow">Fictional sign-in · Local only</span>
      <h1>{reconnect ? 'Reconnect my account' : 'Start privately'}</h1>
      <p>
        {reconnect
          ? 'Use the same test identity to recover synced history. Entries that never left a lost phone can’t be recovered.'
          : 'This computer stores a separate test history for each identity. Anyone with access to this example can choose either name. Use fictional information only.'}
      </p>
      <form onSubmit={submit} autoComplete="off" className="form-stack">
        <fieldset disabled={!!status} className="form-stack">
          <IdentityPicker
            value={identity}
            change={(id) => {
              select(id);
              report('');
              ref('');
              setClosed(false);
              setRetry(false);
            }}
          />
          <label>
            Device name
            <input value={name} required maxLength={48} onChange={(e) => rename(e.target.value)} />
          </label>
          <small>Use a name you’ll recognize in your device list. Leave out health details.</small>
          {error && (
            <div role="alert" className="access-error">
              {error}
              {reference && <small>Support reference {reference}</small>}
            </div>
          )}
          {status && (
            <p role="status">
              <LoadingText>{status}</LoadingText>
            </p>
          )}
          {!closed && (
            <button className="primary" disabled={!identity || !name.trim()}>
              {retry ? (
                <>
                  <RefreshCw size={17} />
                  Retry setup
                </>
              ) : (
                <>
                  Verify and continue
                  <ArrowRight size={17} />
                </>
              )}
            </button>
          )}
          {error && (
            <button type="button" className="secondary" onClick={sample}>
              Explore a sample
            </button>
          )}
          <button type="button" className="text-btn" onClick={back}>
            <ArrowLeft size={16} />
            Back
          </button>
        </fieldset>
      </form>
    </>
  );
}
