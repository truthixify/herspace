import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LockKeyhole } from 'lucide-react';
import { ApiFailure, useApi, type PairedDevice } from '../api';
import { HelpButton } from '../components/Sheet';

export function SessionCover({ end }: { end: (message: string) => void }) {
  const api = useApi();
  const dialog = useRef<HTMLDialogElement>(null);
  const generation = useRef(0);
  const [retry, setRetry] = useState(false);
  const verify = useCallback(async () => {
    if (document.hidden || !dialog.current?.open) return;
    const ticket = ++generation.current;
    setRetry(false);
    try {
      const current = await api<
        PairedDevice & { authenticated: boolean; surface: string; synthetic: boolean }
      >('session', undefined, 'GET', {}, AbortSignal.timeout(10000));
      if (ticket !== generation.current || document.hidden) return;
      if (
        !current.authenticated ||
        current.surface !== 'managed' ||
        current.synthetic !== false ||
        current.deviceId !== api.owner?.deviceId ||
        current.scope !== api.owner?.scope
      ) {
        api.close();
        end('Your session changed. Sign in again to open your space.');
        return;
      }
      dialog.current?.close();
      delete document.documentElement.dataset.privateCover;
      window.dispatchEvent(new Event('herspace-resume'));
    } catch (error) {
      if (ticket !== generation.current) return;
      if (error instanceof ApiFailure && error.status === 403) {
        api.close();
        end('The account in this browser changed. Verify your account again.');
      } else setRetry(true);
    }
  }, [api, end]);
  useLayoutEffect(() => {
    const node = dialog.current!;
    const cover = () => {
      generation.current++;
      document.documentElement.dataset.privateCover = '';
      if (!node.open) node.showModal();
    };
    const change = () => (document.hidden ? cover() : void verify());
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) {
        cover();
        void verify();
      }
    };
    if (document.hidden) cover();
    window.addEventListener('pagehide', cover);
    window.addEventListener('pageshow', restored);
    document.addEventListener('visibilitychange', change);
    return () => {
      generation.current++;
      window.removeEventListener('pagehide', cover);
      window.removeEventListener('pageshow', restored);
      document.removeEventListener('visibilitychange', change);
      node.close();
      delete document.documentElement.dataset.privateCover;
    };
  }, [verify]);
  return createPortal(
    <dialog
      ref={dialog}
      className="session-cover"
      aria-labelledby="session-cover-title"
      onCancel={(e) => e.preventDefault()}
    >
      <section className="form-stack">
        <LockKeyhole size={27} aria-hidden />
        <h2 id="session-cover-title">HerSpace</h2>
        <p role="status">
          {retry
            ? 'Your history stays covered until we can confirm your session.'
            : 'Checking your session…'}
        </p>
        {retry && (
          <button className="primary" onClick={() => void verify()}>
            Try again
          </button>
        )}
        <HelpButton label />
      </section>
    </dialog>,
    document.body,
  );
}
