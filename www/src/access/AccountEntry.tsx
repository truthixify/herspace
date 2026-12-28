import { useState, useEffect, useRef } from 'react';
import { LockKeyhole, ArrowRight } from 'lucide-react';
import {
  beginIdentity,
  finishIdentity,
  cancelIdentity,
  pendingIdentity,
  type Verified,
} from './authorization';
import { errorMessage } from '../api';
import { Blossom, Sprig } from '../components/Botanical';
import { HelpButton } from '../components/Sheet';
export function AccountEntry() {
  const [busy, setBusy] = useState(false);
  const [pending, wait] = useState(false);
  const [notice, say] = useState('');
  const [verified, setVerified] = useState<Verified>();
  const lock = useRef(false);
  useEffect(() => {
    let active = true;
    const receive = async () => {
      try {
        const result = await finishIdentity();
        if (!active) return;
        if (result?.result === 'verified') {
          if (result.purpose !== 'start' && result.purpose !== 'reconnect')
            throw new Error('Start again from the action you want to confirm.');
          setVerified(result);
          say('');
        } else if (result)
          say(
            result.result === 'cancelled'
              ? 'Sign-in cancelled. You can try again.'
              : 'Sign-in wasn’t verified. Try again with your own account.',
          );
        const state = await pendingIdentity();
        if (active) wait(Boolean(state));
      } catch (error) {
        if (active) say(errorMessage(error));
      }
    };
    void receive();
    window.addEventListener('herspace-signin', receive);
    return () => {
      active = false;
      window.removeEventListener('herspace-signin', receive);
    };
  }, []);
  useEffect(() => {
    if (!verified) return;
    const timer = window.setTimeout(
      () => {
        setVerified(undefined);
        say('Your verification expired. Please sign in again.');
      },
      Math.max(0, verified.expires - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [verified]);
  async function verify(purpose?: 'start' | 'reconnect') {
    if (lock.current) return;
    lock.current = true;
    setVerified(undefined);
    setBusy(true);
    say('');
    try {
      if (purpose) {
        await beginIdentity(purpose);
        wait(true);
      } else {
        wait(false);
        await cancelIdentity();
        say('Sign-in cancelled.');
      }
    } catch (error) {
      say(errorMessage(error));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <div className="access-sprig">
        <Blossom />
        <Sprig />
      </div>
      <h1>
        Make a little space <i>for yourself.</i>
      </h1>
      {notice && (
        <p className="access-note" role="status">
          {notice}
        </p>
      )}
      {verified ? (
        <p role="status">
          Your account was verified. Personal spaces are not available on this service yet.
        </p>
      ) : pending ? (
        <p role="status">Finish signing in in your browser, then return to HerSpace.</p>
      ) : (
        <p>
          Sign in with WorkOS to keep your entries private. You can choose what to share after
          signing in.
        </p>
      )}
      <div className="access-actions">
        {pending ? (
          <button disabled={busy} className="secondary" onClick={() => void verify()}>
            Cancel sign-in
          </button>
        ) : (
          <>
            <button disabled={busy} className="primary" onClick={() => void verify('start')}>
              <LockKeyhole size={18} />
              Start privately <ArrowRight size={17} />
            </button>
            <button disabled={busy} className="secondary" onClick={() => void verify('reconnect')}>
              Reconnect my account
            </button>
          </>
        )}
        <HelpButton label />
      </div>
    </>
  );
}
