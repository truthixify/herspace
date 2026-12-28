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
import { ReceiptChecker } from './RemovalReceipt';
import { useVerification } from './FreshVerification';
import { Provision, Support, Terms, type EntryProps } from './Provision';
export function AccountEntry({
  message,
  access,
  enter,
  retry,
  recovering,
}: EntryProps & { message: string; recovering: boolean }) {
  const { enroll, reconnect } = access.capabilities;
  const [working, setWorking] = useState<'start' | 'reconnect' | 'cancel'>();
  const busy = !!working;
  const [pending, wait] = useState<number>();
  const [notice, say] = useState(message);
  const [verified, setVerified] = useState<Verified>();
  const lock = useRef(false);
  const verification = useVerification();
  const [checking, showReceipt] = useState(false);
  const verifyReceipt =
    verification?.action?.purpose === 'receipt' || verification?.action?.purpose === 'retry';
  useEffect(() => {
    if (verifyReceipt) showReceipt(true);
  }, [verifyReceipt]);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(
      () => {
        wait(undefined);
        say('Your verification expired. Please sign in again.');
      },
      Math.max(0, pending - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [pending]);
  useEffect(() => {
    let active = true;
    const receive = async () => {
      try {
        const pending = await pendingIdentity();
        if (!active || (pending && pending.purpose !== 'start' && pending.purpose !== 'reconnect'))
          return;
        if (pending && pending.expires <= Date.now()) {
          say('Your verification expired. Please sign in again.');
          wait(undefined);
          return;
        }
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
        if (active) wait(state?.expires);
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
    setWorking(purpose ?? 'cancel');
    say('');
    try {
      if (purpose) {
        const expires = await beginIdentity(purpose);
        wait(expires);
      } else {
        wait(undefined);
        await cancelIdentity();
        say('Sign-in cancelled.');
      }
    } catch (error) {
      say(errorMessage(error));
    } finally {
      lock.current = false;
      setWorking(undefined);
    }
  }
  if (checking || verifyReceipt)
    return (
      <>
        <h1>Check a request</h1>
        <ReceiptChecker
          done={() => {
            showReceipt(false);
            verification?.clear();
          }}
        />
        <HelpButton label />
      </>
    );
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
        <Provision
          access={access}
          verification={verified}
          enter={enter}
          retry={retry}
          recovering={recovering}
          checkStatus={() => {
            setVerified(undefined);
            showReceipt(true);
          }}
        />
      ) : pending ? (
        <p role="status">
          Finish signing in with WorkOS, then return to HerSpace. If your browser didn’t open,
          cancel and try again.
        </p>
      ) : (
        <>
          <p>
            {recovering
              ? 'This device has protected information from an earlier session. Reconnect the same account to continue.'
              : enroll
                ? 'Sign in with WorkOS to keep your entries private. You choose what to share.'
                : access.enrollment?.open && access.enrollment.places === 0
                  ? 'All places are taken right now.'
                  : 'New enrollment isn’t available right now.'}{' '}
            {!recovering &&
              !enroll &&
              reconnect &&
              'You can still reconnect to your existing space.'}
          </p>
          {enroll && access.enrollment && (
            <details className="access-terms">
              <summary>Cost, availability and privacy</summary>
              <Terms offer={access.enrollment} />
            </details>
          )}
          {!enroll && <Support offer={access.enrollment} />}
        </>
      )}
      <div className="access-actions">
        {busy && (
          <p className="access-note" role="status">
            {working === 'cancel'
              ? 'Cancelling sign-in…'
              : 'Opening secure sign-in. This can take a few seconds.'}
          </p>
        )}
        {pending && !verified ? (
          <button disabled={busy} className="secondary" onClick={() => void verify()}>
            Cancel sign-in
          </button>
        ) : (
          !verified && (
            <>
              {enroll && (
                <button disabled={busy} className="primary" onClick={() => void verify('start')}>
                  <LockKeyhole size={18} />
                  {working === 'start' ? 'Opening sign-in…' : 'Start privately'}{' '}
                  <ArrowRight size={17} />
                </button>
              )}
              {reconnect && (
                <button
                  disabled={busy}
                  className={enroll ? 'secondary' : 'primary'}
                  onClick={() => void verify('reconnect')}
                >
                  {working === 'reconnect' ? 'Opening sign-in…' : 'Reconnect my account'}
                </button>
              )}
              {access.capabilities.verify && (
                <button className="text-btn" onClick={() => showReceipt(true)} disabled={busy}>
                  Check removal status
                </button>
              )}
              {!enroll && (
                <button className="secondary" onClick={retry}>
                  Check availability
                </button>
              )}
            </>
          )
        )}
        <HelpButton label />
      </div>
    </>
  );
}
