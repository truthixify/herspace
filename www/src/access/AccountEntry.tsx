import { LoadingText } from '../components/LoadingText';
import { useState, useEffect, useRef } from 'react';
import { LockKeyhole, ArrowRight } from 'lucide-react';
import {
  beginIdentity,
  finishIdentity,
  cancelIdentity,
  pendingIdentity,
  type Verified,
  type SignInCheck,
} from './authorization';
import { api, errorMessage } from '../api';
import { phone } from '../native/runtime';
import { Blossom, Sprig } from '../components/Botanical';
import { ReceiptChecker } from './RemovalReceipt';
import { useVerification } from './FreshVerification';
import { Provision, Support, Terms, type EntryProps } from './Provision';
type Intent = 'start' | 'reconnect';

export function AccountEntry({
  message,
  access,
  enter,
  retry,
  recovering,
  checkingAvailability,
  checkAvailability,
}: EntryProps & {
  message: string;
  recovering: boolean;
  checkingAvailability: boolean;
  checkAvailability: () => void;
}) {
  const { enroll, reconnect } = access.capabilities;
  const intent: Intent = recovering || !enroll ? 'reconnect' : 'start';
  const canSignIn = intent === 'start' ? enroll : reconnect;
  const [working, setWorking] = useState<Intent | 'cancel'>();
  const signIn = useRef<HTMLButtonElement>(null);
  const busy = !!working;
  const [pending, wait] = useState<number>();
  const [notice, say] = useState(message);
  useEffect(() => say(message), [message]);
  const [verified, setVerified] = useState<Verified>();
  const [check, setCheck] = useState<SignInCheck>();
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!check) return;
    const timer = window.setTimeout(
      () => {
        setCheck(undefined);
        say('Your sign-in check ended.');
      },
      Math.max(0, check.expires - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [check]);
  const lock = useRef(false);
  const verification = useVerification();
  const [checking, showReceipt] = useState(false);
  useEffect(() => {
    if (notice && !busy && !pending) signIn.current?.focus();
  }, [notice, busy, pending]);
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
        say('Verification expired. Sign in again.');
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
          say('Verification expired. Sign in again.');
          wait(undefined);
          return;
        }
        const result = await finishIdentity();
        if (!active) return;
        if (result?.result === 'checked') {
          setCheck(result);
          say('');
        } else if (result?.result === 'verified') {
          if (result.purpose !== 'start' && result.purpose !== 'reconnect')
            throw new Error('Start again from the action you want to confirm.');
          setVerified(result);
          say('');
        } else if (result)
          say(
            result.result === 'cancelled'
              ? 'Sign-in cancelled.'
              : 'Sign-in wasn’t verified. Try again.',
          );
        const state = await pendingIdentity();
        if (active) wait(state?.expires);
      } catch (error) {
        if (active) {
          wait(undefined);
          say(errorMessage(error));
        }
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
        say('Verification expired. Sign in again.');
      },
      Math.max(0, verified.expires - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [verified]);
  async function verify(purpose?: Intent) {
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
        say('HerSpace sign-in cancelled.');
      }
    } catch (error) {
      say(errorMessage(error));
    } finally {
      lock.current = false;
      setWorking(undefined);
    }
  }
  if (check) {
    const leave = async () => {
      if (lock.current) return;
      lock.current = true;
      setLeaving(true);
      try {
        const result = await api<{ signedOut: boolean }>(
          'identity/sign-out-check',
          { value: check.signOut },
          'POST',
          {},
          AbortSignal.timeout(16000),
        );
        if (result.signedOut !== true) throw new Error();
        setCheck(undefined);
        say('Signed out.');
      } catch {
        say('Couldn’t confirm sign-out. Please try again.');
      } finally {
        setLeaving(false);
        lock.current = false;
      }
    };
    return (
      <>
        <div className="access-sprig">
          <Blossom />
          <Sprig />
        </div>
        <h1>You’re signed in.</h1>
        <p>
          This staging account can verify sign-in only. It has no private space or health records.
        </p>
        {notice && <p role="alert">{notice}</p>}
        <div className="access-actions">
          <button className="primary" disabled={leaving} onClick={() => void leave()}>
            {leaving ? <LoadingText>Signing out</LoadingText> : 'Sign out'}
          </button>
        </div>
      </>
    );
  }
  const otherActions = (
    <>
      {access.capabilities.verify && (
        <button className="text-btn" onClick={() => showReceipt(true)} disabled={busy}>
          Check removal status
        </button>
      )}
      {!enroll && (
        <button
          className="secondary"
          disabled={busy || checkingAvailability}
          onClick={checkAvailability}
        >
          {checkingAvailability ? (
            <LoadingText>Checking availability</LoadingText>
          ) : (
            'Check availability'
          )}
        </button>
      )}
    </>
  );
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
      </>
    );
  return (
    <>
      <div className="access-sprig">
        <Blossom />
        <Sprig />
      </div>
      {verified ? (
        <h1>Your account was verified</h1>
      ) : (
        <h1>
          Make a little space <i>for yourself.</i>
        </h1>
      )}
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
        working === 'cancel' ? null : (
          <p role="status">
            <LoadingText>Signing in</LoadingText>
          </p>
        )
      ) : (
        <>
          <p>
            {recovering
              ? 'Use your original account to recover your entries.'
              : enroll
                ? 'You choose what to share.'
                : phone.installed && reconnect
                  ? 'Sign in to your existing account.'
                  : access.enrollment?.open && access.enrollment.places === 0
                    ? 'All places are taken for new accounts.'
                    : 'New enrollment isn’t available right now.'}
          </p>
          {enroll && access.enrollment && (
            <details className="access-terms">
              <summary>Cost, availability and privacy</summary>
              <Terms offer={access.enrollment} />
            </details>
          )}
          {(!phone.installed || !canSignIn) && !enroll && <Support offer={access.enrollment} />}
        </>
      )}
      <div className="access-actions">
        {pending && !verified ? (
          <button disabled={busy} className="secondary" onClick={() => void verify()}>
            {working === 'cancel' ? <LoadingText>Cancelling</LoadingText> : 'Cancel sign-in'}
          </button>
        ) : (
          !verified && (
            <>
              {canSignIn && (
                <button
                  ref={signIn}
                  aria-live="polite"
                  aria-atomic="true"
                  disabled={busy || checkingAvailability}
                  className="primary"
                  onClick={() => void verify(intent)}
                >
                  <LockKeyhole size={18} />
                  {working ? (
                    <LoadingText>
                      {working === 'cancel' ? 'Cancelling sign-in' : 'Opening sign-in'}
                    </LoadingText>
                  ) : (
                    'Sign in'
                  )}{' '}
                  <ArrowRight size={17} />
                </button>
              )}
              {(!phone.installed || !canSignIn) && otherActions}
            </>
          )
        )}
      </div>
    </>
  );
}
