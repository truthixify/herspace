import { stopBrowserUpdates } from '../native/remote';
import { disconnected, Drafts, prepareWrites, readJournal } from '../native/drafts';
import type { DraftQueue } from '../native/queue';
import { phone } from '../native/runtime';
import { sessionTimeout, useReconnect } from '../native/reconnect';
import { phoneNavigation, revealPhone } from '../native/lifecycle';
import { lazy, useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { ArrowRight, LockKeyhole, Flower2 } from 'lucide-react';
import { api, clientFor, Requests, errorMessage, type State, type PairedDevice } from '../api';
import type { OwnerSession, PublicAccess } from '../../../src/managed/capabilities';
import { confirmSession, validateSpace } from './session';
import { FirstUse } from './FirstUse';
import { ReceiptChecker, type CloseAccount, type ReceiptLink } from './RemovalReceipt';
import type { RemovalStatus } from '../../../src/access/removals';
import { SessionCover } from './SessionCover';
import { renewSession, sessionChanged, setWebTab } from './webSession';
import { FreshVerification } from './FreshVerification';
import { AccountEntry } from './AccountEntry';
import { IdentityForm } from './Identity';
import { proofFor } from './verification';
import { Sprig, Blossom } from '../components/Botanical';
import { Sheet } from '../components/Sheet';
import { Frame, Opening } from './Frame';
import { OpeningStatus } from '../components/OpeningStatus';
import { readSetting, saveSetting } from '../storage';
import { GuidedSample } from './GuidedSample';

const loadShell = () =>
  import('../components/AppShell')
    .then(({ AppShell }) => ({ default: AppShell }))
    .catch(() => ({ default: () => <Opening failed /> }));
const AppShell = lazy(loadShell);

type Connected = PairedDevice & { capabilities?: OwnerSession['capabilities'] };
type Session = {
  surface: 'development' | 'managed' | 'sample';
  synthetic: boolean;
  sample?: boolean;
} & ({ authenticated: false } | ({ authenticated: true } & PairedDevice));
type Route = 'start' | 'reconnect' | 'sample' | 'welcome' | 'receipt';

function Private({
  device,
  recover,
  leave,
  journalUnavailable,
  restore,
}: {
  device: Connected;
  recover: boolean;
  leave: (notice: string, receipt?: ReceiptLink) => void;
  journalUnavailable?: () => void;
  restore?: () => void;
}) {
  const [first, ready] = useState<State>();
  const [queue, setQueue] = useState<DraftQueue>();
  useEffect(() => () => queue?.close(), [queue]);
  const prepared = useRef<Promise<DraftQueue> | undefined>(undefined);
  const [error, report] = useState('');
  const [unreachable, markUnreachable] = useState(false);
  useEffect(() => {
    if (!first && unreachable) journalUnavailable?.();
  }, [first, unreachable, journalUnavailable]);
  const [{ expiresAt: expires, renewUntil }, setLimits] = useState<PairedDevice>(device);
  useEffect(() => {
    if (!phone.installed) return;
    phone.onRenewed = (next) => {
      if (next.deviceId === device.deviceId && next.scope === device.scope) setLimits(next);
    };
    return () => {
      phone.onRenewed = undefined;
    };
  }, [device]);
  const ending = useRef(false);
  const clear = useCallback(
    (notice: string, receipt?: ReceiptLink, preserve = false) => {
      if (phone.installed && phone.paired) void phone.forget(device, preserve).catch(() => {});
      if (!phone.installed) void stopBrowserUpdates(device.deviceId).catch(() => undefined);
      saveSetting('herspace-notice-' + device.deviceId, null, true);
      saveSetting('herspace-reminders-' + device.deviceId, null);
      leave(notice, receipt);
    },
    [device.deviceId, leave],
  );
  const client = useMemo(() => {
    const next = clientFor(device, () => {
      if (ending.current) return;
      next.close();
      clear('Device disconnected. Sign in again.');
    });
    return next;
  }, [device, clear]);
  const reading = useRef(false);
  const load = useCallback(async () => {
    if (reading.current) return;
    reading.current = true;
    report('');
    markUnreachable(false);
    try {
      void loadShell();
      const response = await readJournal(client).catch((error: unknown) => {
        if (phone.installed && disconnected(error)) markUnreachable(true);
        throw error;
      });
      const state = validateSpace(response);
      if (phone.installed) {
        prepared.current ??= prepareWrites(device, state).catch(() => {
          prepared.current = undefined;
          throw new Error('Can’t open drafts or reminders. Check device storage and retry.');
        });
        setQueue(await prepared.current);
      }
      ready(state);
    } catch (e) {
      report(errorMessage(e));
    } finally {
      reading.current = false;
    }
  }, [client, device]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    // The connected shell reconciles its own journal when the event stream resumes.
    if (first?.setup) return;
    const renew = () => {
      void load();
    };
    window.addEventListener('herspace-resume', renew);
    return () => window.removeEventListener('herspace-resume', renew);
  }, [first?.setup, load]);
  useEffect(() => {
    let active = true;
    let timer: number;
    const controller = new AbortController();
    const expire = () => {
      if (!active) return;
      const current = phone.pairing;
      if (
        current &&
        current.deviceId === device.deviceId &&
        current.scope === device.scope &&
        current.expiresAt !== expires &&
        Date.parse(current.expiresAt) > Date.now()
      ) {
        setLimits({ ...device, expiresAt: current.expiresAt });
        return;
      }
      active = false;
      controller.abort();
      clearTimeout(timer);
      client.close();
      if (restore && phone.installed && phone.paired) return restore();
      clear('Sign in again to continue.', undefined, true);
    };
    const deadline = window.setTimeout(expire, Math.max(0, Date.parse(expires) - Date.now()));
    function schedule() {
      const remaining = Date.parse(expires) - Date.now();
      if (remaining <= 0) return expire();
      if (renewUntil && Date.parse(renewUntil) <= Date.parse(expires)) return;
      timer = window.setTimeout(
        async () => {
          if (!active || ending.current) return;
          try {
            const renewed = await renewSession(
              client,
              expires,
              AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
            );
            if (!active || ending.current) return;
            if (!renewed) {
              client.close();
              clear('Sign in again to continue.');
              return;
            }
            if (!phone.installed) setLimits(renewed);
          } catch {
            if (active)
              timer = window.setTimeout(
                schedule,
                Math.max(0, Math.min(60000, Date.parse(expires) - Date.now())),
              );
          }
        },
        Math.max(0, remaining - 300000),
      );
    }
    schedule();
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
      clearTimeout(deadline);
    };
  }, [client, clear, device, expires, renewUntil, restore]);
  const closeAccount: CloseAccount = async (operationId, identity, cleanup) => {
    const headers = { ...(await proofFor(identity)), 'Idempotency-Key': operationId };
    ending.current = true;
    try {
      const receipt = await client<RemovalStatus>(
        'account/closure',
        { operationId, confirm: true, cleanup },
        'POST',
        headers,
      );
      client.close();
      sessionChanged();
      clear('Account closed. Access has ended on all devices.', { reference: receipt.id, receipt });
    } catch (e) {
      if (e instanceof Error && 'status' in e && Number(e.status) < 500) {
        ending.current = false;
        throw e;
      }
      client.close();
      sessionChanged();
      clear(
        'The closing response was interrupted. Keep this ID and verify to check whether the request reached the service.',
        { reference: operationId },
      );
    }
  };
  async function signOut(discard = false) {
    if (phone.installed) await phone.confirmExit(discard);
    ending.current = true;
    try {
      await client('session/logout', {});
      sessionChanged();
      client.close();
      clear('Signed out on this device.');
    } catch (e) {
      ending.current = false;
      if (phone.installed && !phone.paired) {
        client.close();
        clear('Signed out on this device.');
        return;
      }
      if (e instanceof Error && 'status' in e && e.status === 401) {
        sessionChanged();
        client.close();
        clear('Signed out on this device.');
        return;
      }
      if (!__HERSPACE_DEV__ && !phone.installed) {
        sessionChanged();
        window.dispatchEvent(new Event('herspace-session-check'));
      }
      throw e;
    }
  }
  return (
    <Requests.Provider value={client}>
      {!__HERSPACE_DEV__ && !phone.installed && <SessionCover end={clear} />}
      {first ? (
        first.setup ? (
          <Drafts.Provider value={queue}>
            <FreshVerification>
              <AppShell
                initial={first}
                showDevices={recover}
                signOut={signOut}
                closeAccount={closeAccount}
              />
            </FreshVerification>
          </Drafts.Provider>
        ) : (
          <Frame>
            <FirstUse
              capabilities={device.capabilities}
              done={(configured) => {
                if (!phone.installed) return ready(configured);
                prepared.current = undefined;
                ready(undefined);
                void load();
              }}
              signOut={signOut}
            />
          </Frame>
        )
      ) : (
        <Frame>
          {error ? (
            <>
              <h1>Can’t open your space</h1>
              <p role="alert">{error}</p>
              <button className="primary" onClick={load}>
                Try again
              </button>
              {!phone.installed && (
                <button
                  className="text-btn"
                  onClick={() => signOut().catch((e) => report(errorMessage(e)))}
                >
                  Sign out
                </button>
              )}
            </>
          ) : (
            <OpeningStatus />
          )}
        </Frame>
      )}
    </Requests.Provider>
  );
}

export default function Companion({
  verified,
  journalUnavailable,
  restore,
}: { verified?: OwnerSession; journalUnavailable?: () => void; restore?: () => void } = {}) {
  const initiallyPaired = useRef(!!verified);
  const [receipt, setReceipt] = useState<ReceiptLink>();
  const [session, update] = useState<Session>();
  const [screen, go] = useState<Route>('welcome');
  const [failure, report] = useState('');
  const [notice, say] = useState('');
  const [device, enter] = useState<Connected | undefined>(verified);
  const [access, setAccess] = useState<PublicAccess>();
  const [recovering, protect] = useState(false);
  const [unconfigured, setUnconfigured] = useState(false);
  const [explain, showExplanation] = useState(false);
  const [lastChecked, checkedAt] = useState('');
  const [checkingAvailability, checking] = useState(false);
  const request = useRef(0);
  const ended = useRef(false);
  const attempt = useRef<AbortController | null>(null);
  const [waitingForService, waitForService] = useState(false);
  const refresh = useCallback(async (availability = false, automatic = false) => {
    if (automatic && (attempt.current || phone.suspended)) return;
    attempt.current?.abort();
    const controller = new AbortController();
    attempt.current = controller;
    const id = ++request.current;
    if (!automatic) {
      report('');
      waitForService(false);
    }
    checking(availability);
    checkedAt('');
    if (!availability) {
      setAccess(undefined);
      update(undefined);
    }
    try {
      await phone.prepare();
      if (id !== request.current) return;
      if (
        !__HERSPACE_DEV__ &&
        phone.installed &&
        !phone.paired &&
        (!phone.origin || !phone.linkOrigin)
      ) {
        setUnconfigured(true);
        return;
      }
      setUnconfigured(false);
      const raw: Session =
        __HERSPACE_DEV__ && phone.installed && !phone.paired
          ? { authenticated: false, surface: 'managed', synthetic: phone.preview }
          : await api<Session>(
              'session',
              undefined,
              'GET',
              {},
              AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(phone.installed ? sessionTimeout : 12000),
              ]),
            );
      if (id !== request.current) return;
      const checked = __HERSPACE_DEV__ ? undefined : confirmSession(raw);
      report('');
      waitForService(false);
      checkedAt(
        availability && checked && !checked.authenticated && !checked.capabilities.enroll
          ? 'Checked at ' +
              new Date().toLocaleTimeString() +
              '. New accounts are still unavailable.'
          : '',
      );
      const session = checked ?? raw;
      if (__HERSPACE_DEV__ && session.surface === 'managed' && !session.synthetic)
        throw new Error('Use the personal app for this account.');
      if (session.authenticated) {
        if (ended.current) {
          ended.current = false;
          throw new Error(
            'The account on this device changed. Continue only if you are using your own browser.',
          );
        }
        if (!session.scope || !session.deviceId || !Number.isFinite(Date.parse(session.expiresAt)))
          throw new Error('Please verify this device again.');
        enter(session);
        return;
      }
      ended.current = false;
      if (checked && !checked.authenticated) {
        const retained = await phone.needsRecovery();
        if (id !== request.current) return;
        protect(retained);
        setAccess(
          retained
            ? { ...checked, capabilities: { ...checked.capabilities, enroll: false } }
            : checked,
        );
      } else update(session);
      go(
        __HERSPACE_DEV__ &&
          (session.sample ||
            (session.surface === 'development' && readSetting('herspace-example', true) === 'open'))
          ? 'sample'
          : 'welcome',
      );
    } catch (error) {
      if (id === request.current) {
        if (availability)
          checkedAt('Couldn’t check availability. Check your connection and try again.');
        else if (phone.installed && disconnected(error) && !phone.cleanupPending) {
          waitForService(true);
          report('We’ll reconnect automatically when the service is available.');
        } else {
          waitForService(false);
          report(errorMessage(error));
        }
      }
    } finally {
      if (controller === attempt.current) attempt.current = null;
      if (id === request.current) checking(false);
    }
  }, []);
  const reconnect = useCallback(() => refresh(false, true), [refresh]);
  useReconnect(waitingForService && !device && !access && !receipt, reconnect);
  const leave = useCallback(
    (notice: string, receipt?: ReceiptLink) => {
      ended.current = true;
      setWebTab(undefined, true);
      enter(undefined);
      say(notice);
      update(undefined);
      setReceipt(receipt);
      if (receipt) {
        go('receipt');
        return;
      }
      go('welcome');
      void refresh();
    },
    [refresh],
  );
  useEffect(() => {
    document.title = 'HerSpace · Welcome';
    revealPhone();
    if (!initiallyPaired.current) void refresh();
    return () => {
      request.current++;
      attempt.current?.abort();
      attempt.current = null;
    };
  }, [refresh]);
  useEffect(() => {
    if (!device) {
      document.title = 'HerSpace · Welcome';
      window.scrollTo(0, 0);
    }
  }, [screen, device]);
  useEffect(() => {
    if (device) return;
    return phoneNavigation(() => {
      if (screen === 'welcome' || (__HERSPACE_DEV__ && screen === 'sample')) return false;
      go('welcome');
      return true;
    });
  }, [device, screen]);
  if (device)
    return (
      <Private
        device={device}
        recover={screen === 'reconnect'}
        leave={leave}
        journalUnavailable={journalUnavailable}
        restore={restore}
      />
    );
  const development = session?.surface === 'development';
  const managed = session?.surface === 'managed' && session.synthetic;
  if (__HERSPACE_DEV__ && development && screen === 'sample') return <AppShell />;
  function choose() {
    say('');
    if (development) saveSetting('herspace-example', 'open', true);
    go('sample');
  }
  const home = () => {
    say('');
    setReceipt(undefined);
    go('welcome');
    void refresh();
  };
  return (
    <Frame>
      {notice && screen !== 'receipt' && (failure || unconfigured) && (
        <p className="access-note" role="status">
          {notice}
        </p>
      )}
      {screen === 'receipt' ? (
        <>
          <h1>Check a request</h1>
          {notice && (
            <p className="access-note" role="status">
              {notice}
            </p>
          )}
          <FreshVerification>
            <ReceiptChecker initial={receipt} done={home} />
          </FreshVerification>
        </>
      ) : failure ? (
        <>
          {phone.installed && phone.paired && <p>Your drafts stay on this device.</p>}
          <h1>
            {phone.cleanupPending ? 'Finish disconnecting this device' : 'Can’t reach HerSpace'}
          </h1>
          <p role="alert">{failure}</p>
          <button className="primary" onClick={() => void refresh()}>
            Try again
          </button>
        </>
      ) : !__HERSPACE_DEV__ && access ? (
        <FreshVerification>
          <AccountEntry
            access={access}
            recovering={recovering}
            message={lastChecked || notice}
            checkingAvailability={checkingAvailability}
            checkAvailability={() => {
              say('');
              void refresh(true);
            }}
            retry={() => {
              say('');
              go('welcome');
              void refresh();
            }}
            enter={(next, recover) => {
              sessionChanged();
              go(recover ? 'reconnect' : 'start');
              enter(next);
            }}
          />
        </FreshVerification>
      ) : !session && !unconfigured ? (
        <OpeningStatus />
      ) : !__HERSPACE_DEV__ || !session || (phone.installed && !managed) ? (
        <>
          <div className="access-sprig">
            <Blossom />
            <Sprig />
          </div>
          <h1 aria-label="Welcome to HerSpace">
            <span aria-hidden="true">
              Welcome to <i>HerSpace.</i>
            </span>
          </h1>
          {unconfigured ? (
            <>
              <p>Sign-in is unavailable in this version.</p>
              <button type="button" className="secondary" onClick={() => showExplanation(true)}>
                Why can’t I sign in?
              </button>
              {explain && (
                <Sheet title="Sign-in unavailable" onClose={() => showExplanation(false)}>
                  <div className="form-stack">
                    <p>
                      {!phone.origin
                        ? 'This copy of HerSpace has no sign-in service connected.'
                        : 'This copy of HerSpace can’t return to the app after sign-in.'}
                    </p>
                    <p>Update HerSpace to sign in.</p>
                    <p>HerSpace hasn’t checked your account or sent any entries.</p>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => showExplanation(false)}
                    >
                      Got it
                    </button>
                  </div>
                </Sheet>
              )}
            </>
          ) : (
            <>
              <p>New accounts are unavailable right now.</p>
              <button className="secondary" onClick={() => void refresh()}>
                Check availability
              </button>
            </>
          )}
          {!phone.atDefault && (
            <button
              className="secondary"
              onClick={() =>
                void phone
                  .returnToDefault()
                  .then(() => refresh())
                  .catch((e) => report(errorMessage(e)))
              }
            >
              Return to the original service
            </button>
          )}
        </>
      ) : screen === 'sample' ? (
        <GuidedSample resume={!!session.sample} onExit={home} />
      ) : screen === 'start' || screen === 'reconnect' ? (
        <IdentityForm
          reconnect={screen === 'reconnect'}
          enter={enter}
          back={home}
          sample={choose}
        />
      ) : (
        <>
          {notice && (
            <div role="status" className="access-note">
              {notice}
            </div>
          )}
          <div className="access-sprig">
            <Blossom />
            <Sprig />
          </div>
          <span className="eyebrow">Local preview · Fictional data</span>
          <h1>
            Make a little space <i>for yourself.</i>
          </h1>
          <p>
            {development
              ? 'Meet Amara and Nadia in an editable example. Entries can persist on this computer. Use fictional information only.'
              : managed
                ? phone.installed
                  ? 'Track how you feel today and find what helped last time. Use a fictional test account. Optional sharing starts off.'
                  : 'Track how you feel today and find what helped last time. Each test account has its own history on this computer. Optional sharing starts off.'
                : 'Explore prepared examples with fictional records. Nothing carries into an account.'}
          </p>
          <div className="access-actions">
            {managed && (
              <>
                <button className="primary" onClick={() => go('start')}>
                  <LockKeyhole size={18} />
                  Start privately <ArrowRight size={17} />
                </button>
                <button className="secondary" onClick={() => go('reconnect')}>
                  Reconnect my account
                </button>
              </>
            )}
            <button className={managed ? 'text-btn' : 'primary'} onClick={choose}>
              <Flower2 size={17} />
              Explore a sample
            </button>
          </div>
          {managed && (
            <div className="preview-policy">
              <p>
                Free while this local service runs. Only use fictional details. Test accounts can
                persist after shutdown. Sign out or close yours in Account &amp; privacy.
              </p>
              <details>
                <summary>Cost, availability and help</summary>
                <p>
                  Personal enrollment is closed. The planned pilot is operator-funded within
                  capacity. Dates and support contacts must be published before enrollment. No
                  billing starts here. For preview help, share only an error reference with the
                  person who set this up.
                </p>
              </details>
            </div>
          )}
          {managed && (
            <button
              className="text-btn"
              onClick={() => {
                say('');
                go('receipt');
              }}
            >
              Check removal status
            </button>
          )}
          {phone.installed ? (
            <details className="preview-policy">
              <summary>How privacy works</summary>
              <p>
                This preview uses a local service and fictional identities. Anyone using the same
                test identity can see its history. Never enter personal health information here.
              </p>
            </details>
          ) : (
            <a href="/privacy" className="text-btn">
              How privacy works
            </a>
          )}
        </>
      )}
    </Frame>
  );
}
