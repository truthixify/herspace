import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LockKeyhole } from 'lucide-react';
import { confirmSession } from './session';
import { onSessionChange } from './webSession';
import { ApiFailure, useApi } from '../api';
import { OpeningStatus } from '../components/OpeningStatus';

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
      const current = confirmSession(
        await api('session', undefined, 'GET', {}, AbortSignal.timeout(10000)),
      );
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
    const recheck = () => {
      cover();
      window.dispatchEvent(new Event('herspace-interruption'));
      void verify();
    };
    const unsubscribe = onSessionChange(recheck);
    window.addEventListener('herspace-session-check', recheck);
    if (document.hidden) cover();
    window.addEventListener('pagehide', cover);
    window.addEventListener('pageshow', restored);
    document.addEventListener('visibilitychange', change);
    return () => {
      generation.current++;
      unsubscribe();
      window.removeEventListener('herspace-session-check', recheck);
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
        <h2 id="session-cover-title" className="sr-only">
          HerSpace
        </h2>
        {retry ? (
          <>
            <LockKeyhole size={27} aria-hidden />
            <p role="status">Your history stays covered until we can confirm your session.</p>
            <button className="primary" onClick={() => void verify()}>
              Try again
            </button>
          </>
        ) : (
          <OpeningStatus />
        )}
      </section>
    </dialog>,
    document.body,
  );
}
