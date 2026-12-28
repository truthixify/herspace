import { useCallback, useEffect, useRef, useState } from 'react';
import { LockKeyhole } from 'lucide-react';
import { confirmSession } from '../access/session';
import { api } from '../api';
import Companion, { Frame } from '../access/Companion';
import { HelpButton } from '../components/Sheet';
import { resumePhone, revealPhone } from './lifecycle';
import { nativeDevice, phone, type PrivacyState } from './runtime';

type View = { state: PrivacyState; page: 'lock' | 'connect' | 'open' };

export default function PhoneScreen() {
  const [view, set] = useState<View>();
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const [failed, fail] = useState(false);
  const version = useRef(0);
  const check = useCallback(async () => {
    const ticket = ++version.current;
    try {
      const state = await nativeDevice.privacy();
      if (ticket !== version.current) return;
      fail(false);
      if (!state.active || state.locked) phone.suspended = true;
      if (!state.active) return;
      if (state.locked) return set({ state, page: 'lock' });
      if (state.checkSession && phone.paired) {
        phone.suspended = true;
        try {
          const status = await api<{ authenticated: boolean }>(
            'session',
            undefined,
            'GET',
            {},
            AbortSignal.timeout(8000),
          );
          if (ticket !== version.current) return;
          if (!(__HERSPACE_DEV__ ? status : confirmSession(status)).authenticated)
            return set({ state, page: 'connect' });
        } catch {
          if (ticket === version.current) set({ state, page: 'connect' });
          return;
        }
      }
      if (ticket === version.current) {
        phone.suspended = false;
        set({ state, page: 'open' });
      }
    } catch {
      if (ticket === version.current) {
        phone.suspended = true;
        set(undefined);
        fail(true);
        revealPhone();
      }
    }
  }, []);
  useEffect(() => {
    const listener = nativeDevice.addListener('privacyChanged', check);
    void check();
    return () => {
      version.current++;
      void listener.then((handle) => handle.remove());
    };
  }, [check]);
  useEffect(() => {
    if (!view) return;
    let live = true;
    const { state, page } = view;
    const frame = requestAnimationFrame(() =>
      requestAnimationFrame(async () => {
        if (!live) return;
        const { shown } = await nativeDevice.uncover({
          generation: state.generation,
          privateView: page === 'open',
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
  async function unlock() {
    wait(true);
    report('');
    try {
      if (view?.page === 'lock') await nativeDevice.authenticate({});
      await check();
    } catch {
      report('HerSpace is still locked. You can try again when you’re ready.');
    } finally {
      wait(false);
    }
  }
  if (view?.page === 'open') return <Companion />;
  if (!view && !failed)
    return (
      <Frame>
        <p role="status">Checking this phone…</p>
      </Frame>
    );
  const locked = view?.page === 'lock';
  return (
    <Frame>
      <LockKeyhole size={30} />
      <h1>
        {locked
          ? 'HerSpace is locked.'
          : failed
            ? 'Can’t open protected storage.'
            : phone.paired
              ? 'Reconnect to open your space.'
              : 'This device was disconnected.'}
      </h1>
      <p>
        {locked
          ? view.state.available
            ? 'Use your phone’s screen lock to continue.'
            : 'Enable a passcode in your phone settings to continue.'
          : failed
            ? 'Unlock this phone and try again.'
            : phone.paired
              ? 'Your history stays covered until the service confirms your session. Saved drafts stay encrypted on this phone.'
              : 'Verify your account again before opening your space.'}
      </p>
      {error && <p role="status">{error}</p>}
      <button className="primary" onClick={unlock} disabled={busy}>
        {locked ? 'Unlock HerSpace' : 'Try again'}
      </button>
      <HelpButton label />
    </Frame>
  );
}
