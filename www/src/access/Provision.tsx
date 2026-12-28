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
  const offer = access.enrollment;
  const [current, update] = useState<Progress>();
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
  const allowed = reconnect ? access.capabilities.reconnect : access.capabilities.enroll;
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [],
  );
  async function request(action: 'start' | 'status' | 'pair' | 'confirm') {
    if (active.current || (!allowed && !current && !paired)) return;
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
          if (!controller.signal.aborted) enter(session, reconnect);
          return;
        }
        throw new ApiFailure(403, '');
      }
      const result = allocationStatus.parse(
        action === 'start'
          ? await api(
              'account/start',
              reconnect ? { reconnect: true } : { terms: offer?.revision },
              'POST',
              headers,
              signal,
            )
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
      allow(result.status !== 'retryable' || !result.retryAfterSeconds);
      update(result);
    } catch (e) {
      if (controller.signal.aborted) return;
      report(
        e instanceof ApiFailure && e.status === 409 && recovering
          ? 'These protected entries belong to the original account. Go back and verify that account.'
          : e instanceof ApiFailure && e.status === 404 && reconnect
            ? 'No space was found. Check which account you used.'
            : e instanceof ApiFailure && [401, 403, 409].includes(e.status)
              ? 'Please return to sign-in and confirm your account again.'
              : 'We couldn’t confirm the last change. Check your connection and try again.',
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
  return (
    <>
      <p role="status">
        Your account was verified.{' '}
        {paired
          ? error
            ? 'We need to check this device again.'
            : 'Confirming this device…'
          : pending
            ? 'Preparing your private space. You can leave and reconnect with the same account.'
            : ready
              ? 'Your space is ready. Choose a name you’ll recognize in your list of devices.'
              : retryable
                ? 'Setup was interrupted. Your place is held. Check again in a moment.'
                : unavailable
                  ? closed
                    ? 'This account is closed to new connections. You can check a removal request with its receipt.'
                    : current.reason === 'capacity'
                      ? 'All places are taken.'
                      : 'This space isn’t available right now.'
                  : !allowed
                    ? 'This service can’t complete your request right now.'
                    : reconnect
                      ? 'Find your existing space. Entries that stayed on a lost phone can’t be restored here.'
                      : 'Review the service details before reserving a place.'}
      </p>
      {!reconnect && !current && offer && <Terms offer={offer} />}
      {reconnect && !closed && !paired && (
        <p className="access-note">
          Saved history and sharing choices return with your account. Unsent check-ins and movements
          stay on the device that recorded them.{' '}
          {recovering
            ? 'Entries saved on this device can only sync to their original account.'
            : 'You won’t need your old phone. You can disconnect it after signing in.'}
        </p>
      )}
      {error && (
        <p className="access-error" role="alert">
          {error}
        </p>
      )}
      {(!allowed || error || unavailable || retryable || pending) && (
        <Support offer={offer} reference={current?.reference ?? verification.operation} />
      )}
      {closed ? (
        <button className="primary" onClick={checkStatus}>
          Check removal status
        </button>
      ) : paired ? (
        error && (
          <button className="primary" disabled={busy} onClick={() => void request('confirm')}>
            Check this device
          </button>
        )
      ) : ready ? (
        <form className="form-stack" autoComplete="off" onSubmit={pair}>
          <label>
            Device name
            <input required maxLength={64} value={name} onChange={(e) => rename(e.target.value)} />
          </label>
          <button
            className="primary"
            disabled={busy || !name.trim() || /[\p{Cc}\p{Cf}]/u.test(name)}
          >
            Connect this device <ArrowRight size={17} />
          </button>
        </form>
      ) : !allowed && !current ? (
        <button className="primary" onClick={retry}>
          Check availability
        </button>
      ) : (
        (!pending || error) && (
          <button
            className="primary"
            disabled={busy || !canRetry}
            onClick={() =>
              void request(
                current && (!unavailable || current.reason !== 'capacity') ? 'status' : 'start',
              )
            }
          >
            {error || unavailable || retryable
              ? 'Try again'
              : reconnect
                ? 'Find my space'
                : 'Create my private space'}
          </button>
        )
      )}
      {busy && !current && <p role="status">Checking availability…</p>}
      <button className="secondary" disabled={busy && (ready || !!paired)} onClick={retry}>
        {paired ? 'Return to HerSpace' : 'Back to sign-in'}
      </button>
    </>
  );
}
