import { useEffect, type ReactNode } from 'react';
import { OpeningStatus } from '../components/OpeningStatus';
import { Mark, Garden } from '../components/Botanical';
import { urgentHelp } from '../../../src/domain/safety-rules';
import { BrowserThemeButton } from '../components/BrowserThemeButton';
import { revealPhone } from '../native/lifecycle';
import { phone } from '../native/runtime';
import './access.css';

export function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="access-wrap">
      <Garden />
      <div className="access-frame">
        <header className="app-head">
          <a href={phone.installed ? undefined : '/'} className="wordmark">
            <Mark />
            HerSpace
          </a>
          {!phone.installed && <BrowserThemeButton size={19} />}
        </header>
        <main className="access-content">{children}</main>
      </div>
    </div>
  );
}

export function Opening({ failed = false }: { failed?: boolean }) {
  useEffect(() => revealPhone(), []);
  return (
    <Frame>
      {failed ? (
        <>
          <h1>Can’t open HerSpace</h1>
          <button type="button" className="primary" onClick={() => window.location.reload()}>
            Try again
          </button>
          <p>{urgentHelp}</p>
        </>
      ) : (
        <OpeningStatus />
      )}
    </Frame>
  );
}
