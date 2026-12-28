import { useEffect, useState } from 'react';
import { ArrowRight, Moon, Sun } from 'lucide-react';
import { api, errorMessage } from '../api';
import { Mark, Garden } from '../components/Botanical';
import { AppShell } from '../components/AppShell';
import { HelpButton } from '../components/Sheet';
import { useTheme } from '../hooks/useTheme';
import { readSetting, saveSetting } from '../storage';
import { GuidedSample } from './GuidedSample';
import './access.css';

export type Session = {
  surface: 'development' | 'managed' | 'sample';
  synthetic: boolean;
  sample?: boolean;
  authenticated: boolean;
  scope?: string;
  deviceId?: string;
};
export default function Companion() {
  const { dark, setDark } = useTheme();
  const [session, update] = useState<Session>();
  const [sample, explore] = useState(false);
  const [failure, report] = useState('');
  async function refresh() {
    report('');
    try {
      const session = await api<Session>('session');
      update(session);
      explore(
        !!session.sample ||
          (session.surface === 'development' && readSetting('herspace-example', true) === 'open'),
      );
    } catch (error) {
      report(errorMessage(error));
    }
  }
  useEffect(() => {
    document.title = 'HerSpace · Welcome';
    void refresh();
  }, []);
  const development = session?.surface === 'development';
  if (development && sample) return <AppShell />;
  function choose() {
    if (development) saveSetting('herspace-example', 'open', true);
    explore(true);
  }
  async function logout() {
    try {
      await api('session/logout', {}, 'POST', {
        'X-HerSpace-Request': '1',
        'X-HerSpace-Scope': session?.scope ?? '',
      });
      await refresh();
    } catch (error) {
      report(errorMessage(error));
    }
  }
  return (
    <div className="access-wrap">
      <Garden />
      <div className="access-frame">
        <header className="app-head">
          <a href="/" className="wordmark">
            <Mark />
            HerSpace
          </a>
          <div className="flex">
            <HelpButton />
            <button
              className="icon-btn"
              aria-label={dark ? 'Use light theme' : 'Use evening dark theme'}
              onClick={() => setDark(!dark)}
            >
              {dark ? <Sun size={19} /> : <Moon size={19} />}
            </button>
          </div>
        </header>
        <main className="access-content">
          {failure && (
            <div className="error-note" role="alert">
              {failure}
              <button className="text-btn" onClick={refresh}>
                Try again
              </button>
            </div>
          )}
          {session ? (
            session.authenticated ? (
              <>
                <h1>Paired device</h1>
                <p>Sign out of this paired test account before trying an isolated sample.</p>
                <button className="secondary" onClick={logout}>
                  Sign out
                </button>
              </>
            ) : sample ? (
              <GuidedSample
                resume={!!session.sample}
                onExit={() => {
                  explore(false);
                  void refresh();
                }}
              />
            ) : (
              <>
                <span className="eyebrow">Local preview</span>
                <h1>
                  Make a little space <i>for yourself.</i>
                </h1>
                <p>
                  {development
                    ? 'Meet Amara and Nadia in an editable example. Entries can persist on this computer. Use fictional information only.'
                    : 'Explore a prepared example with fictional records. Your actions won’t carry over to a personal account.'}
                </p>
                <button className="primary" onClick={choose}>
                  Explore a sample <ArrowRight size={18} />
                </button>
                <a href="/privacy" className="text-btn">
                  How privacy works
                </a>
              </>
            )
          ) : (
            !failure && <p role="status">Checking this device…</p>
          )}
        </main>
      </div>
    </div>
  );
}
