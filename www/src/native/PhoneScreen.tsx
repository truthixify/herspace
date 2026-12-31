import { LoadingText } from '../components/LoadingText';
import { lazy, useCallback, useEffect, useRef, useState } from 'react';
import { LockKeyhole } from 'lucide-react';
import { confirmSession } from '../access/session';
import { api } from '../api';
import type { OwnerSession } from '../../../src/managed/capabilities';
import { disconnected, draftsOnPhone, UnlockEntry } from './drafts';
import { effectiveWindow, remaining, type WindowRecord } from './offline';
import type { DraftQueue } from './queue';
import Companion from '../access/Companion';
import { Frame, Opening } from '../access/Frame';
import { resumePhone, revealPhone } from './lifecycle';
import { nativeDevice, phone, type PrivacyState } from './runtime';
import { sessionTimeout, useReconnect } from './reconnect';

const OfflineEntries = lazy(() =>
  import('./OfflineEntries')
    .then(({ OfflineEntries }) => ({ default: OfflineEntries }))
    .catch(() => ({ default: () => <Opening failed /> })),
);

type View = { state: PrivacyState } & (
  | { page: 'checking' | 'lock' | 'failed' }
  | { page: 'connect'; canUnlock?: boolean }
  | { page: 'open'; verified?: OwnerSession }
  | { page: 'offline'; queue: DraftQueue; access: WindowRecord }
);
export default function PhoneScreen() {
  const [view, set] = useState<View>();
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const [failed, fail] = useState(false);
  const [connection, resetConnection] = useState(0);
  const version = useRef(0);
  const challenge = useRef(false);
  const check = useCallback(async (local = false) => {
    const ticket = ++version.current;
    let guardState: PrivacyState | undefined;
    try {
      const state = await nativeDevice.privacy();
      guardState = state;
      if (ticket !== version.current) return;
      fail(false);
      if (!state.active || state.locked) phone.suspended = true;
      if (!state.active) return;
      if (state.locked) return set({ state, page: 'lock' });
      set((previous) =>
        previous?.page === 'open' || previous?.page === 'connect'
          ? previous
          : { state, page: 'checking' },
      );
      await phone.prepare();
      if (ticket !== version.current) return;
      let verified: OwnerSession | undefined;
      if (phone.paired && (state.checkSession || phone.suspended || phone.termElapsed || local)) {
        phone.suspended = true;
        try {
          if (!local) {
            const status = await api<{ authenticated: boolean }>(
              'session',
              undefined,
              'GET',
              {},
              AbortSignal.timeout(sessionTimeout),
            );
            if (ticket !== version.current) return;
            const session = __HERSPACE_DEV__ ? undefined : confirmSession(status);
            if (!(session ?? status).authenticated) {
              if (phone.paired || phone.cleanupPending) return set({ state, page: 'connect' });
              resetConnection((value) => value + 1);
            }
            if (session?.authenticated) verified = session;
          }
        } catch (error) {
          if (ticket !== version.current) return;
          if (!disconnected(error)) return set({ state, page: 'connect' });
          local = true;
        }
        const confirmedPair = phone.pairing;
        if (verified && confirmedPair) {
          const file = await draftsOnPhone();
          if (ticket !== version.current) return;
          if (!(await file.restrict(confirmedPair))) {
            // The old window is still on disk. Remove its unlock grant while keeping drafts.
            await phone.forget(verified, true);
            if (ticket !== version.current) return;
            report(
              'Couldn’t update offline access. Free up space and sign in again to recover any pending entries.',
            );
            return set({ state, page: 'connect' });
          }
        }
        if (local) {
          if (phone.termElapsed) return set({ state, page: 'connect' });
          const pair = phone.pairing;
          if (!pair || !state.available) return set({ state, page: 'connect' });
          const file = await draftsOnPhone();
          if (ticket !== version.current) return;
          const queue = await file.open(pair, pair.platform);
          if (ticket !== version.current) {
            queue.close();
            return;
          }
          const book = queue.read().book;
          const guard = await nativeDevice.privacy();
          if (ticket !== version.current) {
            queue.close();
            return;
          }
          const access = effectiveWindow(book, phone.pairing);
          const allowed = !!access && remaining(book, phone.pairing, guard, Date.now()) > 0;
          if (allowed && guard.verified && access) {
            return set({ state: guard, page: 'offline', queue, access });
          }
          queue.close();
          return set({ state: guard, page: 'connect', canUnlock: allowed });
        }
      }
      if (ticket === version.current) {
        phone.suspended = false;
        set({ state, page: 'open', verified });
      }
    } catch {
      if (ticket === version.current) {
        phone.suspended = true;
        set(guardState?.active ? { state: guardState, page: 'failed' } : undefined);
        fail(true);
        revealPhone();
      }
    }
  }, []);
  useEffect(() => {
    const listener = nativeDevice.addListener('privacyChanged', () => {
      if (!challenge.current) void check();
    });
    void check();
    return () => {
      version.current++;
      void listener.then((handle) => handle.remove());
    };
  }, [check]);
  const retryConnection = useCallback(async () => {
    if (!challenge.current) await check();
  }, [check]);
  useReconnect(view?.page === 'connect' && !busy && phone.paired, retryConnection);
  useEffect(() => {
    if (!view) return;
    let live = true;
    const { state, page } = view;
    const frame = requestAnimationFrame(() =>
      requestAnimationFrame(async () => {
        if (!live) return;
        const { shown } = await nativeDevice.uncover({
          generation: state.generation,
          privateView: page === 'open' || page === 'offline',
        });
        if (!shown || !live) return;
        if (page === 'open') resumePhone(state.checkSession);
        revealPhone();
      }),
    );
    return () => {
      live = false;
      cancelAnimationFrame(frame);
    };
  }, [view]);
  const reconnect = useCallback(() => {
    phone.suspended = true;
    set(undefined);
    void check();
  }, [check]);
  const unavailable = useCallback(() => {
    if (!phone.paired || phone.suspended || challenge.current) return;
    phone.suspended = true;
    set(undefined);
    void check(true);
  }, [check]);
  const unlockEntry = useCallback(async () => {
    if (challenge.current) throw new Error('Finish unlocking this phone first.');
    challenge.current = true;
    try {
      await nativeDevice.authenticate({});
    } catch {
      throw new Error('Verification cancelled. Retry to unlock offline entries.');
    } finally {
      const current = await nativeDevice.privacy().catch(() => undefined);
      challenge.current = false;
      if (current?.active && !current.locked && !current.checkSession) {
        phone.suspended = false;
        set((previous) => (previous?.page === 'open' ? { ...previous, state: current } : previous));
      } else void check();
    }
  }, [check]);
  async function unlock(offline = false) {
    wait(true);
    report('');
    try {
      if (view?.page === 'lock' || offline) {
        challenge.current = true;
        await nativeDevice.authenticate({});
        challenge.current = false;
      }
      await check(offline);
    } catch {
      challenge.current = false;
      report('Still locked. Try again when you’re ready.');
      if (offline || view?.page === 'lock') await check(offline);
    } finally {
      wait(false);
    }
  }
  if (view?.page === 'offline')
    return <OfflineEntries queue={view.queue} access={view.access} reconnect={reconnect} />;
  if (view?.page === 'open')
    return (
      <UnlockEntry.Provider value={unlockEntry}>
        <Companion
          key={connection}
          verified={view.verified}
          journalUnavailable={unavailable}
          restore={reconnect}
        />
      </UnlockEntry.Provider>
    );
  if ((!view && !failed) || view?.page === 'checking') return <Opening />;
  const locked = view?.page === 'lock';
  return (
    <Frame>
      <LockKeyhole size={30} />
      <h1>
        {locked
          ? 'HerSpace is locked'
          : failed
            ? 'Can’t open protected storage.'
            : phone.paired
              ? 'Can’t connect right now'
              : 'This device was disconnected.'}
      </h1>
      <p>
        {locked
          ? view.state.available
            ? 'Use your device lock to continue.'
            : 'Set a passcode in Settings to continue.'
          : failed
            ? 'Unlock this phone and try again.'
            : phone.paired
              ? view?.page === 'connect' && view.canUnlock === false
                ? 'Offline entry access isn’t available. Saved drafts stay here.'
                : 'We’ll retry automatically. Your drafts stay on this device.'
              : 'Sign in to continue.'}
      </p>
      {error && <p role="status">{error}</p>}
      {view?.page === 'connect' && phone.paired && view.canUnlock && (
        <button className="secondary" disabled={busy} onClick={() => void unlock(true)}>
          Unlock offline entries
        </button>
      )}
      <button className="primary" onClick={() => void unlock()} disabled={busy}>
        {busy ? (
          locked ? (
            <LoadingText>Unlocking</LoadingText>
          ) : (
            <LoadingText>Reconnecting</LoadingText>
          )
        ) : locked ? (
          'Unlock HerSpace'
        ) : (
          'Try again'
        )}
      </button>
    </Frame>
  );
}
