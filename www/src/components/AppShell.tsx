import { Inbox, type FocusedUpdate } from './Inbox';
import type { Destination } from '../../../src/domain/inbox';
import { useRemoteUpdates } from '../hooks/useRemoteUpdates';
import { boxPending } from '../access/boxReturn';
import { CareClock } from '../careClock';
import { useLayoutEffect } from 'react';
import { PhoneControls } from '../native/PhoneControls';
import { phone } from '../native/runtime';
import { phoneNavigation } from '../native/lifecycle';
import type { CloseAccount } from '../access/RemovalReceipt';
import { useVerification } from '../access/FreshVerification';
import { Account } from '../access/Account';
import { validateSpace } from '../access/session';
import { RetrySync, useDraftSync } from '../native/drafts';
import { PendingEntries } from '../native/PendingEntries';
import { Writes } from '../hooks/useWrite';
import { useMemo, useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  ArrowUpRight,
  CircleUserRound,
  Bell,
  BellRing,
  X,
  Check,
  CircleDot,
  Flower2,
  FolderLock,
  Heart,
  MessageCircle,
  Moon,
  ShieldCheck,
  Sun,
  SunMedium,
  Leaf,
} from 'lucide-react';
import { useApi, errorMessage, type State, type Tab, type Activity } from '../api';
import { useRealtimeEvents } from '../hooks/useRealtimeEvents';
import { useCalmMotion } from '../motion';
import { TodayScreen } from '../screens/TodayScreen';
import type { HistoryItem } from '../../../src/server/history';
import { FriendScreen } from '../screens/FriendScreen';
import { CareScreen } from '../screens/CareScreen';
import { VaultScreen } from '../screens/VaultScreen';
import { useSafetyNotice } from '../hooks/useSafetyNotice';
import { useTheme } from '../hooks/useTheme';
import { CheckIn } from './CheckIn';
import { HelpButton, OpenGuidance, Sheet } from './Sheet';
import { Urgent } from './Urgent';
import { InspectSpriteDrawer } from './InspectSpriteDrawer';
import { Garden, Mark, Blossom, Sprig } from './Botanical';

const tabs = { Today: SunMedium, Friend: MessageCircle, Care: Heart, Vault: FolderLock };
const personas = [
  { id: 'amara', name: 'Amara', detail: 'Cycle', icon: Flower2 },
  { id: 'nadia', name: 'Nadia', detail: 'Pregnancy · Week 18', icon: Leaf },
];

interface Props {
  initial?: State;
  showDevices?: boolean;
  closeAccount?: CloseAccount;
  signOut?: (discard?: boolean) => Promise<void>;
}
export function AppShell({ initial, showDevices = false, signOut, closeAccount }: Props) {
  const api = useApi();
  const [data, setData] = useState<State | undefined>(initial);
  const [account, showAccount] = useState(showDevices);
  const [recovered, setRecovered] = useState(showDevices);
  const verification = useVerification();
  useEffect(() => {
    if (verification?.action) showAccount(true);
  }, [verification?.action]);
  const outstanding = useMemo(
    () => new Map<string, import('../../../src/server/receipts').Capture>(),
    [data?.profile.id],
  );
  const [tab, setTab] = useState<Tab>('Today');
  const [reportId, openReport] = useState<string>();
  const [visitId, openVisit] = useState<string>();
  const [activity, setActivity] = useState<Activity>();
  const [source, openHistory] = useState<HistoryItem | null | 'calendar'>();
  const [patterns, showPatterns] = useState(false);
  const [pinned, showPinned] = useState<string>();
  const [updates, showInbox] = useState<FocusedUpdate | true>();
  const [accountEntry, selectAccount] = useState<Destination>();
  const [opening, resetScreen] = useState(0);
  const [careClock] = useState(() => new CareClock());
  useLayoutEffect(
    () => careClock.observe(data?.activeCare?.timer),
    [data?.activeCare?.timer, careClock],
  );
  const { dark, setDark } = useTheme();
  const [inspecting, setInspecting] = useState(false);
  const [error, setError] = useState('');
  const [switching, setSwitching] = useState(false);
  const sequence = useRef(0);
  const pendingRead = useRef<{ ticket: number; done: Promise<void> } | undefined>(undefined);
  const content = useRef<HTMLElement>(null);
  const { spring, reduced } = useCalmMotion();

  const refresh = useCallback(() => {
    const ticket = ++sequence.current;
    const load = async () => {
      try {
        const next = await api<State>('state', undefined, 'GET', {}, AbortSignal.timeout(20000));
        if (!__HERSPACE_DEV__ && api.owner) validateSpace(next, true);
        if (ticket === sequence.current) {
          setData((current) =>
            current?.profile.id === next.profile.id &&
            current.reminderSchedule.revision > next.reminderSchedule.revision
              ? current
              : next,
          );
          setError('');
        }
      } catch (e) {
        if (ticket === sequence.current) setError(errorMessage(e));
      }
      // A push can supersede the caller’s read before React receives the saved turn.
      if (pendingRead.current && pendingRead.current.ticket > ticket)
        await pendingRead.current.done;
    };
    const done = load();
    pendingRead.current = { ticket, done };
    return done;
  }, [api]);
  useEffect(() => {
    if (!initial) void refresh();
  }, [refresh, initial]);
  const {
    message: active,
    acknowledge,
    warn,
    saving: reading,
    status: readingStatus,
  } = useSafetyNotice(data, refresh);
  const [selectedDay, selectDay] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [draft, setDraft] = useState(false);
  const messageDraft = useMemo(() => ({ text: '', uncertain: '' }), [data?.profile.id, api]);
  useEffect(() => {
    if (phone.installed) return;
    const protect = (event: BeforeUnloadEvent) => {
      if (!draft && !messageDraft.text.trim()) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [draft, messageDraft]);
  const remote = useRemoteUpdates(refresh, !!active);
  const [browserSettings, browserOpen] = useState(false);
  const feed = useRealtimeEvents(data?.profile.id, refresh, !!active, warn, remote.enabled);
  const sync = useDraftSync(warn, refresh, feed.connected);
  const pendingStrip = phone.installed && (
    <RetrySync.Provider value={sync}>
      <PendingEntries />
    </RetrySync.Provider>
  );
  const alert = active && (
    <div className="priority-care">
      <Urgent message={active} announce={!checking} />
      {readingStatus && <p role="status">{readingStatus}</p>}
      <button className="secondary" onClick={acknowledge} disabled={reading}>
        I’ve read this alert
      </button>
    </div>
  );
  const [simulating, setSimulating] = useState(false);
  async function simulate() {
    setSimulating(true);
    try {
      await api('cron/tick', { simulate: true });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSimulating(false);
    }
  }
  useEffect(() => {
    document.title = 'HerSpace · ' + tab;
    content.current?.scrollTo({ top: 0 });
  }, [tab, data?.profile.id, active]);
  const navigate = (next: Tab, selected?: Activity) => {
    openHistory(undefined);
    showPatterns(false);
    showPinned(undefined);
    setActivity(selected);
    openVisit(undefined);
    openReport(undefined);
    setTab(next);
  };
  useEffect(
    () =>
      phoneNavigation(
        () => {
          if (tab === 'Today') return false;
          navigate('Today');
          return true;
        },
        api.owner && !active ? navigate : undefined,
      ),
    [tab, api, active],
  );
  useEffect(() => {
    if (__HERSPACE_DEV__ || !api.owner || active) return;
    const review = () => {
      if (boxPending()) navigate('Vault');
    };
    review();
    window.addEventListener('herspace-box', review);
    window.addEventListener('herspace-resume', review);
    return () => {
      window.removeEventListener('herspace-box', review);
      window.removeEventListener('herspace-resume', review);
    };
  }, [api, active]);
  useEffect(() => {
    if (!remote.target || active || !data || !api.owner || account || checking || browserSettings)
      return;
    const reveal = () => {
      if (
        phone.suspended ||
        document.hidden ||
        (!updates && document.querySelector('dialog[open]'))
      )
        return;
      showInbox(remote.target);
      remote.consume();
    };
    const observer = new MutationObserver(reveal);
    observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['open'] });
    window.addEventListener('herspace-resume', reveal);
    document.addEventListener('visibilitychange', reveal);
    reveal();
    return () => {
      observer.disconnect();
      window.removeEventListener('herspace-resume', reveal);
      document.removeEventListener('visibilitychange', reveal);
    };
  }, [remote.target, data, api, updates, active, account, checking, browserSettings]);
  function destination(next: Destination, entry?: HistoryItem) {
    showInbox(undefined);
    if (active || !api.owner || phone.suspended || document.hidden) return;
    resetScreen((n) => n + 1);
    content.current?.scrollTo({ top: 0 });
    switch (next.kind) {
      case 'log':
      case 'conversation':
        navigate('Today');
        openHistory(entry);
        break;
      case 'pattern':
        navigate('Today');
        showPatterns(true);
        showPinned(next.id);
        break;
      case 'calendar':
        navigate('Today');
        openHistory('calendar');
        break;
      case 'checkin':
        navigate('Today');
        selectDay(undefined);
        setChecking(true);
        break;
      case 'episode':
        navigate('Vault');
        break;
      case 'visit':
        navigate('Vault');
        openVisit(next.id);
        break;
      case 'report':
      case 'brief':
        navigate('Vault');
        openReport(next.id);
        break;
      case 'care':
        navigate('Care');
        break;
      case 'devices':
      case 'export':
      case 'removal':
      case 'sharing':
        selectAccount(next);
        showAccount(true);
        break;
    }
  }
  const care = (selected?: Activity) => navigate('Care', selected);
  async function choose(persona: string) {
    if (switching || persona === data?.profile.id) return;
    if (draft && !window.confirm('Discard this unsaved check-in and change profile?')) return;
    setSwitching(true);
    try {
      const next = await api<State>('demo/load-persona', { persona });
      ++sequence.current;
      setData(next);
      setError('');
      setDraft(false);
      navigate('Today');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSwitching(false);
    }
  }
  const inspect = () => setInspecting(true);
  const notice = error && (
    <div className="error-note" role="alert">
      {error}
      <button className="text-btn" onClick={refresh}>
        Try again
      </button>
    </div>
  );
  const surface = (
    <div className="stage">
      <Garden />
      <div className="workspace">
        <div className="handset">
          <header className="app-head">
            <span className="wordmark">
              <Mark />
              HerSpace
            </span>
            <div className="flex items-center">
              <HelpButton />
              {data && api.owner && phone.installed && (
                <PhoneControls
                  data={data}
                  paused={!!active}
                  refresh={refresh}
                  remote={remote.controls}
                />
              )}
              {data && !phone.installed && 'Notification' in window && (
                <button
                  className="icon-btn"
                  aria-label="Browser reminders"
                  aria-pressed={remote.controls ? undefined : feed.notifications}
                  title={
                    remote.controls
                      ? 'Browser reminders'
                      : feed.notifications
                        ? 'Turn browser reminders off'
                        : 'Turn browser reminders on'
                  }
                  onClick={remote.controls ? () => browserOpen(true) : feed.toggleNotifications}
                >
                  {feed.notifications || remote.enabled ? (
                    <BellRing size={19} />
                  ) : (
                    <Bell size={19} />
                  )}
                </button>
              )}
              <button
                className="icon-btn"
                aria-label={dark ? 'Use light theme' : 'Use evening dark theme'}
                title="Change theme"
                onClick={() => setDark((value) => !value)}
              >
                {dark ? <Sun size={20} /> : <Moon size={20} />}
              </button>
              {api.owner ? (
                <button
                  aria-label="Account & privacy"
                  title="Account & privacy"
                  className="icon-btn"
                  onClick={() => showAccount(true)}
                >
                  <CircleUserRound size={22} />
                </button>
              ) : (
                <button
                  className="icon-btn"
                  title="Inspect Sprite"
                  aria-label="Inspect Sprite"
                  onClick={inspect}
                >
                  <ShieldCheck size={21} />
                </button>
              )}
            </div>
          </header>
          <Writes.Provider value={outstanding}>
            <main className="content" ref={content} aria-label={tab}>
              {!data && <HelpButton label />}
              {active && tab === 'Vault' && <div className="screen">{alert}</div>}
              {!active && notice}
              {!active && pendingStrip}
              {!data && !error && (
                <div className="skeleton" role="status">
                  <span className="sr-only">Loading your space</span>
                  <div />
                  <div />
                  <div />
                </div>
              )}
              {data && (
                <>
                  {tab === 'Today' && (
                    <TodayScreen
                      key={opening}
                      inbox={
                        !active && api.owner && !__HERSPACE_DEV__
                          ? () => showInbox(true)
                          : undefined
                      }
                      pinned={pinned}
                      source={source}
                      patterns={patterns}
                      data={data}
                      warn={warn}
                      warning={active}
                      connected={feed.connected}
                      refresh={refresh}
                      alert={alert}
                      checkIn={(day) => {
                        selectDay(day);
                        setChecking(true);
                      }}
                      draft={draft}
                      talk={() => navigate('Friend')}
                      care={care}
                      appointment={(id) => {
                        navigate('Vault');
                        openVisit(id);
                      }}
                      vault={() => navigate('Vault')}
                    />
                  )}
                  {tab === 'Friend' && (
                    <FriendScreen
                      draft={messageDraft}
                      vault={(id) => {
                        navigate('Vault');
                        openReport(id);
                      }}
                      history={(entry) => {
                        navigate('Today');
                        openHistory(entry);
                      }}
                      key={data.profile.id}
                      data={data}
                      refresh={refresh}
                      care={care}
                      alert={alert}
                      warn={warn}
                      checkIn={() => setChecking(true)}
                    />
                  )}
                  {tab === 'Care' && alert && (
                    <div className="screen">
                      <h1>Care</h1>
                      {alert}
                    </div>
                  )}
                  {tab === 'Care' && !active && (
                    <CareScreen
                      key={[
                        data.profile.id,
                        data.episode?.id,
                        data.episode?.revision,
                        data.trackingStatus,
                      ].join('-')}
                      data={data}
                      warn={warn}
                      reviewPatterns={() => {
                        navigate('Today');
                        showPatterns(true);
                      }}
                      clock={careClock}
                      selected={activity}
                      refresh={refresh}
                    />
                  )}
                  {tab === 'Vault' && (
                    <VaultScreen
                      reportId={reportId}
                      warn={warn}
                      visitId={visitId}
                      key={data.profile.id + ':' + opening}
                      data={data}
                      applyTracking={(next) => {
                        setData((current) =>
                          !current ||
                          current.profile.id !== next.profile.id ||
                          current.scheduleRevision > next.scheduleRevision
                            ? current
                            : next,
                        );
                      }}
                      choose={__HERSPACE_DEV__ ? choose : undefined}
                      refresh={refresh}
                    />
                  )}
                </>
              )}
              {active && notice}
              {active && pendingStrip}
              {data && (
                <CheckIn
                  key={data.profile.id}
                  open={checking}
                  selectedDay={selectedDay}
                  data={data}
                  refresh={refresh}
                  warning={active}
                  warn={warn}
                  changed={setDraft}
                  close={() => {
                    setChecking(false);
                    selectDay(undefined);
                  }}
                />
              )}
            </main>
            {updates && data && api.owner && !active && !account && (
              <RetrySync.Provider value={sync}>
                <Inbox
                  key={updates === true ? 'list' : updates.marker}
                  data={data}
                  refresh={refresh}
                  target={updates === true ? undefined : updates}
                  route={destination}
                  close={() => showInbox(undefined)}
                />
              </RetrySync.Provider>
            )}
          </Writes.Provider>
          {browserSettings && remote.controls && (
            <Sheet title="Browser reminders" onClose={() => browserOpen(false)}>
              <div className="form-stack">
                <h3>While a tab is open</h3>
                <p>
                  Show a discreet reminder if this tab is in the background. Remote updates take
                  priority if both are on.
                </p>
                <button type="button" className="secondary" onClick={feed.toggleNotifications}>
                  {feed.notifications ? 'Turn off tab reminders' : 'Allow tab reminders'}
                </button>
                {feed.message && <p role="status">{feed.message}</p>}
                {remote.controls}
              </div>
            </Sheet>
          )}
          <div aria-live="polite" aria-atomic="true" className="toast-region">
            {!active && !browserSettings && (remote.opening || feed.message || feed.reminder) && (
              <motion.div
                className="toast"
                initial={reduced ? false : { y: -8, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                transition={spring}
              >
                <BellRing size={20} />
                {remote.opening || feed.message ? (
                  <p>{remote.opening || feed.message}</p>
                ) : (
                  <button
                    onClick={() => {
                      feed.dismiss();
                      navigate('Today');
                    }}
                  >
                    <strong>{feed.reminder?.title}</strong>
                    <span>{feed.reminder?.message}</span>
                  </button>
                )}
                <button
                  className="icon-btn"
                  aria-label="Dismiss notification"
                  onClick={remote.opening ? remote.dismiss : feed.dismiss}
                >
                  <X size={18} />
                </button>
              </motion.div>
            )}
          </div>
          <nav className="dock" aria-label="Main">
            {(Object.keys(tabs) as Tab[]).map((name) => {
              const Icon = tabs[name];
              return (
                <button
                  key={name}
                  aria-current={name === tab ? 'page' : undefined}
                  onClick={() => navigate(name)}
                >
                  {name === tab && (
                    <motion.span
                      className="tab-line"
                      layoutId={reduced ? undefined : 'current-tab'}
                      transition={spring}
                    />
                  )}
                  <Icon size={22} strokeWidth={1.75} />
                  {name}
                </button>
              );
            })}
          </nav>
        </div>
        {data && (
          <aside className="rail" aria-label="Companion overview">
            <div className="rail-intro">
              <div className="rail-floral">
                <Sprig />
                <Blossom />
              </div>
              <h2>HerSpace</h2>
              <p>Cycle, pregnancy &amp; everyday care</p>
            </div>
            {__HERSPACE_DEV__ && data.demo && (
              <section className="rail-section">
                <h3 className="eyebrow">Preview profiles</h3>
                {personas.map(({ id, name, detail, icon: Icon }) => (
                  <button
                    className="persona"
                    key={id}
                    onClick={() => choose(id)}
                    disabled={switching}
                    aria-pressed={data.profile.id === id}
                  >
                    <span className={'identity ' + id}>
                      <Icon size={21} />
                    </span>
                    <span className="persona-name">{name}</span>
                    <span className="persona-detail">
                      {data.profile.id === id
                        ? data.pregnancy
                          ? 'Pregnancy · Week ' + data.pregnancy.gestationalWeeks
                          : 'Cycle'
                        : detail}
                    </span>
                    {data.profile.id === id && <Check size={17} />}
                  </button>
                ))}
              </section>
            )}
            <section className="rail-section">
              <h3 className="eyebrow">Today’s reminders</h3>
              {active ? (
                <p className="muted">Routine reminders are paused while an urgent alert is open.</p>
              ) : data.reminders.length ? (
                data.reminders.slice(0, 3).map((r) => (
                  <p key={r.id} className="rail-nudge">
                    <CircleDot size={15} />
                    {r.title}
                  </p>
                ))
              ) : (
                <p className="muted">You’re all caught up.</p>
              )}
              {__HERSPACE_DEV__ && data.demo && (
                <button
                  className="text-btn simulate"
                  disabled={!!active || !feed.connected || simulating}
                  onClick={simulate}
                >
                  <BellRing size={16} />
                  {feed.connected ? 'Simulate Check-In' : 'Connecting…'}
                </button>
              )}
            </section>
            {api.owner ? (
              <button className="inspect-link" onClick={() => showAccount(true)}>
                <CircleUserRound size={21} />
                <span>
                  Account &amp; privacy<small>Paired devices and support</small>
                </span>
                <ArrowUpRight size={18} />
              </button>
            ) : (
              <button className="inspect-link" onClick={inspect}>
                <ShieldCheck size={22} />
                <span>
                  Inspect Sprite
                  <small>
                    {__HERSPACE_DEV__ && data.mode === 'preview'
                      ? 'Local Preview Connectors'
                      : 'Server mode · Live'}
                  </small>
                </span>
                <ArrowUpRight size={18} />
              </button>
            )}
          </aside>
        )}
      </div>
      {data && account && signOut && closeAccount && (
        <RetrySync.Provider value={sync}>
          <Account
            initial={accountEntry}
            recovered={recovered}
            data={data}
            signOut={signOut}
            closeAccount={closeAccount}
            reload={refresh}
            draft={draft || !!messageDraft.text.trim()}
            inspect={inspect}
            close={() => {
              verification?.clear();
              setRecovered(false);
              selectAccount(undefined);
              showAccount(false);
            }}
          />
        </RetrySync.Provider>
      )}
      {inspecting && <InspectSpriteDrawer close={() => setInspecting(false)} />}
    </div>
  );
  return (
    <OpenGuidance.Provider value={{ message: active, status: readingStatus }}>
      {surface}
    </OpenGuidance.Provider>
  );
}
