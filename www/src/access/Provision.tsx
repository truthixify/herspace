import { LoadingText } from '../components/LoadingText';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight } from 'lucide-react';
import {
  allocationStatus,
  deviceDetails,
  type PublicAccess,
  type OwnerSession,
} from '../../../src/managed/capabilities';
import { api, clientFor, ApiFailure, type PairedDevice } from '../api';
import { phone } from '../native/runtime';
import { confirmSession } from './session';
import type { Verified } from './authorization';

type Progress = ReturnType<typeof allocationStatus.parse>;
type Offer = NonNullable<PublicAccess['enrollment']>;
export type EntryProps = {
  access: PublicAccess;
  retry: () => void;
  enter: (device: OwnerSession, recover: boolean) => void;
};

function moment(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
export function Terms({ offer }: { offer: Offer }) {
  return (
    <div className="access-note">
      <p>
        HerSpace covers the cost. It’s free for you from {moment(offer.from)} until{' '}
        {moment(offer.until)}.
      </p>
      <p>
        {offer.open && offer.places > 0
          ? `${offer.places.toLocaleString()} ${offer.places === 1 ? 'place' : 'places'} available for new accounts.`
          : 'New enrollment is closed.'}
      </p>
      <p>
        Your entries and settings stay in your private space. Optional sharing starts off. To leave,
        sign out or request closure in Account &amp; privacy.
      </p>
    </div>
  );
}
export function Support({ offer, reference }: { offer: Offer | null; reference?: string }) {
  if (!offer && !reference) return null;
  return (
    <p className="access-note">
      Support reference · {reference ?? offer?.revision}
      {offer && (
        <>
          <br />
          {offer.support}
          <br />
          Send only the reference. Keep health details private.
        </>
      )}
    </p>
  );
}

export function Provision({
  verification,
  recovering,
  checkStatus,
  access,
  retry,
  enter,
}: { verification: Verified; recovering: boolean; checkStatus: () => void } & EntryProps) {
  const reconnect = verification.purpose === 'reconnect';
  const [current, update] = useState<Progress>();
  const [invitation, allowSetup] = useState<Offer>();
  const newOwner = !!invitation;
  const offer = invitation ?? access.enrollment;
  const existing = reconnect || (!!current && !newOwner);
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  const [paired, remember] = useState<PairedDevice>();
  const [canRetry, allow] = useState(true);
  const [name, rename] = useState(
    phone.platform === 'ios'
      ? 'Apple device'
      : phone.platform === 'android'
        ? 'Android device'
        : 'This browser',
  );
  const active = useRef<AbortController | null>(null);
  const delay = useRef(1000);
  const headers = {
    'Idempotency-Key': verification.operation,
    'X-HerSpace-Verification': verification.proof,
  };
  const canEnroll = !reconnect && !recovering && access.capabilities.enroll && !!offer;
  const allowed = canEnroll || (access.capabilities.reconnect && (!recovering || reconnect));
  useEffect(() => {
    void request('lookup');
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, []);
  async function request(action: 'lookup' | 'start' | 'status' | 'pair' | 'confirm') {
    if (active.current || (!allowed && !current && !paired)) return;
    if (action === 'start' && (!newOwner || !canEnroll)) return;
    const controller = new AbortController();
    active.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]);
    report('');
    wait(true);
    try {
      if (action === 'pair' || action === 'confirm') {
        let device = paired;
        if (!device) {
          if (current?.status !== 'ready' || Date.parse(current.pairingExpiresAt) <= Date.now())
            throw new ApiFailure(403, '');
          device = deviceDetails.parse(
            await api(
              'devices/pair',
              { name: name.trim(), reconnect, pairingToken: current.pairingToken },
              'POST',
              headers,
              signal,
            ),
          );
          if (controller.signal.aborted) return;
          remember(device);
        }
        const session = confirmSession(
          await clientFor(device)('session', undefined, 'GET', {}, signal),
        );
        if (
          session.authenticated &&
          session.scope === device.scope &&
          session.deviceId === device.deviceId
        ) {
          if (!controller.signal.aborted) enter(session, existing);
          return;
        }
        throw new ApiFailure(403, '');
      }
      const result = allocationStatus.parse(
        action === 'start'
          ? await api('account/start', { terms: offer?.revision }, 'POST', headers, signal)
          : await api(
              'account/status',
              undefined,
              'GET',
              reconnect ? { ...headers, 'X-HerSpace-Client': 'reconnect' } : headers,
              signal,
            ),
      );
      if (controller.signal.aborted) return;
      if (current && current.reference !== result.reference) throw new ApiFailure(409, '');
      if (
        (action === 'lookup' ||
          (action === 'status' && !newOwner && current?.status === 'unavailable')) &&
        canEnroll &&
        result.status === 'unavailable' &&
        result.reason === 'unavailable' &&
        result.enrollment &&
        Date.parse(result.enrollment.until) > Date.now()
      ) {
        update(undefined);
        allowSetup(result.enrollment);
        return;
      }
      allow(result.status !== 'retryable' || !result.retryAfterSeconds);
      update(result);
    } catch (e) {
      if (controller.signal.aborted) return;
      report(
        e instanceof ApiFailure && e.status === 409 && recovering
          ? 'Use the original account for these saved entries.'
          : e instanceof ApiFailure && e.status === 404 && !canEnroll
            ? 'No space was found. Sign in with your original account.'
            : e instanceof ApiFailure && [401, 403, 409].includes(e.status)
              ? 'Sign in again to continue.'
              : 'Change unconfirmed. Check your connection and retry.',
      );
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        wait(false);
      }
    }
  }
  useEffect(() => {
    if (error || busy || !current) return;
    let timer: number | undefined;
    if (current.status === 'pending') {
      timer = window.setTimeout(() => void request('status'), delay.current);
      delay.current = Math.min(5000, delay.current * 2);
    }
    if (current.status === 'retryable' && current.retryAfterSeconds)
      timer = window.setTimeout(
        () => allow(true),
        Math.min(2147483647, current.retryAfterSeconds * 1000),
      );
    return () => clearTimeout(timer);
  }, [current, error, busy]);
  function pair(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void request('pair');
  }
  const pending = current?.status === 'pending';
  const unavailable = current?.status === 'unavailable';
  const closed = unavailable && current.reason === 'closed';
  const ready = current?.status === 'ready';
  const retryable = current?.status === 'retryable';
  const checking = busy && !current && !newOwner;
  return (
    <>
      {!ready && !error && (pending || checking || !busy) && (
        <p role="status">
          {pending ? (
            <LoadingText>Preparing your private space</LoadingText>
          ) : retryable ? (
            'Your place is held. Try again shortly.'
          ) : unavailable ? (
            closed ? (
              'This account is closed to new connections. You can check a removal request with its receipt.'
            ) : current.reason === 'capacity' ? (
              'All places are taken.'
            ) : (
              'This space isn’t available right now.'
            )
          ) : !allowed ? (
            'This service can’t complete your request right now.'
          ) : newOwner ? (
            'No space was found. Create one or use your original account.'
          ) : (
            <LoadingText>Finding your space</LoadingText>
          )}
        </p>
      )}
      {newOwner && !current && offer && <Terms offer={offer} />}
      {existing && ready && !error && (
        <p>
          {recovering
            ? 'Unsent entries can only sync to your original account.'
            : 'Unsent check-ins and movements stay on the device that recorded them.'}
        </p>
      )}
      {error && (
        <p className="access-error" role="alert">
          {error}
        </p>
      )}
      {(!allowed || error || unavailable || retryable) && (
        <Support offer={offer} reference={current?.reference ?? verification.operation} />
      )}
      {closed ? (
        <button className="primary" onClick={checkStatus}>
          Check removal status
        </button>
      ) : paired && error ? (
        <button className="primary" disabled={busy} onClick={() => void request('confirm')}>
          Check this device
        </button>
      ) : ready ? (
        <form className="form-stack" autoComplete="off" onSubmit={pair}>
          <label>
            Device name
            <input
              required
              disabled={busy || !!paired}
              maxLength={64}
              value={name}
              onChange={(e) => rename(e.target.value)}
            />
          </label>
          <button
            className="primary"
            disabled={busy || !name.trim() || /[\p{Cc}\p{Cf}]/u.test(name)}
          >
            {busy ? <LoadingText>Connecting</LoadingText> : 'Connect this device'}{' '}
            <ArrowRight size={17} />
          </button>
        </form>
      ) : !allowed && !current ? (
        <button className="primary" onClick={retry}>
          Check availability
        </button>
      ) : (
        (error || newOwner || current) &&
        (!pending || error) && (
          <button
            className="primary"
            disabled={busy || !canRetry}
            onClick={() =>
              void request(
                current && (!newOwner || !unavailable || current.reason !== 'capacity')
                  ? 'status'
                  : newOwner
                    ? 'start'
                    : 'lookup',
              )
            }
          >
            {busy ? (
              <LoadingText>Preparing your space</LoadingText>
            ) : error || unavailable || retryable ? (
              'Try again'
            ) : (
              'Create my private space'
            )}
          </button>
        )
      )}
      <button className="secondary" disabled={busy && (ready || !!paired)} onClick={retry}>
        {paired ? 'Return to HerSpace' : 'Back to sign-in'}
      </button>
    </>
  );
}
