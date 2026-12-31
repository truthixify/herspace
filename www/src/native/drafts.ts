import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { localTime } from '../../../src/domain/dates';
import type { TrackingChange } from '../../../src/domain/events';
import { useApi, ApiFailure, type Safety, type State } from '../api';
import { confirmSession } from '../access/session';
import {
  availableOffline,
  movementAllowed,
  permitted,
  recordWindow,
  type EntryContext,
} from './offline';
import type { SavedLog } from '../logReceipt';
import { useWrite } from '../hooks/useWrite';
import { delivery, option } from './phoneEffects';
import type { Draft, DraftFile, DraftQueue, LogInput } from './queue';
import { nativeDevice, phone } from './runtime';

let protectedFile: Promise<DraftFile> | undefined;
export function draftsOnPhone() {
  if (!phone.installed) throw new Error('Protected drafts require the installed app.');
  return (protectedFile ??= import('./queue').then(({ DraftFile }) => new DraftFile(nativeDevice)));
}
export type EntryData = EntryContext & {
  profile: Pick<State['profile'], 'id' | 'mode' | 'timezone'>;
  episode?: Pick<NonNullable<State['episode']>, 'started_at'> | null;
  demo: boolean;
};
export const OfflineOnly = createContext(false);
export const UnlockEntry = createContext<(() => Promise<void>) | undefined>(undefined);
export function disconnected(error: unknown) {
  return (
    error instanceof TypeError ||
    (error instanceof Error &&
      ['AbortError', 'TimeoutError', 'NetworkError'].includes(error.name)) ||
    (error instanceof ApiFailure && [502, 503, 504].includes(error.status))
  );
}

const checkedWindows = new WeakMap<State, NonNullable<typeof phone.entryPolicy>>();

export async function readJournal(request: ReturnType<typeof useApi>) {
  const pair = phone.pairing;
  if (!__HERSPACE_DEV__ && pair && phone.entryPolicy === undefined) {
    const status = confirmSession(
      await request('session', undefined, 'GET', {}, AbortSignal.timeout(8000)),
    );
    if (!status.authenticated || status.deviceId !== pair.deviceId || status.scope !== pair.scope)
      throw new Error('Reconnect this phone.');
  }
  const policy = phone.entryPolicy;
  const state = await request<State>('state', undefined, 'GET', {}, AbortSignal.timeout(20000));
  if (policy && policy === phone.entryPolicy) checkedWindows.set(state, policy);
  return state;
}

export async function updateAccess(
  queue: DraftQueue,
  state: State,
  scheduled: boolean,
  valid: () => boolean = () => true,
) {
  const pair = phone.pairing;
  if (!pair || phone.suspended || __HERSPACE_DEV__) return;
  const book = queue.read().book;
  if (pair.scope !== book.scope || pair.endpoint !== book.endpoint) return;
  const policy = phone.entryPolicy;
  if (!scheduled || !state.setup || !policy) return queue.configure();
  // A later verification can restrict this snapshot, but only a new journal can extend it.
  if (checkedWindows.get(state) !== policy) return queue.restrict(pair);
  const guard = await nativeDevice.privacy();
  if (
    !valid() ||
    phone.suspended ||
    phone.pairing?.deviceId !== pair.deviceId ||
    phone.entryPolicy !== policy ||
    !guard.active ||
    guard.locked
  )
    return;
  const window = recordWindow(
    { ...pair, limit: policy.minutes },
    policy,
    guard,
    state,
    Date.now(),
    book,
  );
  await queue.configure(window);
  if (window && valid() && !phone.suspended) await phone.confirmWindow(pair, policy);
}
export const Drafts = createContext<DraftQueue | undefined>(undefined);
type TrackingHold = ReturnType<typeof pendingScreen> | 'refresh' | 'dates';
export const PendingTracking = createContext<TrackingHold>(null);
export const RetrySync = createContext<{
  sync: () => Promise<void>;
  refresh: () => Promise<void>;
} | null>(null);
const ignore = () => () => {};
const none = () => undefined;
export function usePending() {
  const queue = useContext(Drafts);
  return useSyncExternalStore(queue?.subscribe ?? ignore, queue?.read ?? none);
}

export function pendingScreen(items: readonly Draft[]) {
  let recent = false;
  for (const { payload, episodeId, occurredAt, timeZone } of items) {
    if (
      episodeId ||
      !('pregnancy_context' in payload) ||
      !payload.pregnancy_context ||
      (payload.log_date && payload.log_date !== localTime(new Date(occurredAt), timeZone).date)
    )
      continue;
    if (payload.pregnancy_context !== 'recent') return 'uncertain';
    recent = true;
  }
  return recent ? 'recent' : null;
}

export function pendingEstimatePause(items: readonly Draft[]) {
  return pendingScreen(items) === 'uncertain';
}

export function usePendingView(source: State | undefined) {
  const pending = usePending();
  const queue = useContext(Drafts);
  const pair = phone.pairing;
  const active =
    pair && pending?.book.scope === pair.scope && pending.book.endpoint === pair.endpoint
      ? queue
      : undefined;
  const items = active && pending?.book.items;
  const screen = items ? pendingScreen(items) : null;
  const [held, setHeld] = useState<{ queue: DraftQueue; screen: NonNullable<typeof screen> }>();
  const prior = active && held?.queue === active ? held.screen : null;
  const context = prior === 'uncertain' ? prior : (screen ?? prior);
  const [change, setChange] = useState<{ profileId: string; withdraw: TrackingChange }>();
  const generation = useRef(0);
  const invalidateTracking = useCallback((profileId: string, withdraw: TrackingChange) => {
    generation.current++;
    setChange((prior) => {
      if (prior?.profileId !== profileId || withdraw === 'all') return { profileId, withdraw };
      if (prior.withdraw === 'all' || prior.withdraw === withdraw) return prior;
      return { profileId, withdraw: 'estimates' };
    });
  }, []);
  // Only an applied snapshot requested after both the event and the queue change can relax the screen.
  const verified = useRef<
    { state: State; items?: readonly Draft[]; generation: number } | undefined
  >(undefined);
  const beginTrackingRead = useCallback(() => {
    const requested = active?.read().book.items;
    const started = generation.current;
    return (state: State) => {
      if (started === generation.current && active?.read().book.items === requested)
        verified.current = { state, items: requested, generation: started };
    };
  }, [active]);
  useLayoutEffect(() => {
    const read = verified.current;
    verified.current = undefined;
    const fresh =
      read?.state === source && read?.generation === generation.current && read.items === items;
    if (fresh) setChange(undefined);
    if (!active) setHeld(undefined);
    else if (fresh) setHeld(screen ? { queue: active, screen } : undefined);
    else if (context && context !== prior) setHeld({ queue: active, screen: context });
  }, [active, items, source, screen, context, prior]);
  const withdraw = change && source?.profile.id === change.profileId ? change.withdraw : undefined;
  const pendingContext: TrackingHold =
    withdraw &&
    withdraw !== 'dates' &&
    !(withdraw === 'estimates' && context === 'uncertain' && !source?.episodeId)
      ? ('refresh' as const)
      : source && !source.episodeId
        ? context
        : null;
  const data = useMemo(() => {
    if (!source) return;
    const screened = withPendingTracking(source, pendingContext);
    return withdraw === 'dates' && screened.cycleEnabled
      ? withPendingTracking(screened, 'dates')
      : screened;
  }, [source, pendingContext, withdraw]);
  const visibleContext: TrackingHold = pendingContext ?? (withdraw === 'dates' ? 'dates' : null);
  return {
    data,
    pendingContext: visibleContext,
    beginTrackingRead,
    invalidateTracking,
    withdraw,
  } as const;
}

function withoutEstimates(source: State, trackingPrompt: string) {
  return {
    cycle: null,
    cycleEnabled: false,
    trackingPrompt,
    reminders: source.reminders.filter((r) => r.kind !== 'period_upcoming'),
    reminderSchedule: {
      ...source.reminderSchedule,
      items: source.reminderSchedule.items.filter((r) => r.kind !== 'period_upcoming'),
      inFlight: source.reminderSchedule.inFlight?.filter((r) => r.kind !== 'period_upcoming'),
    },
  };
}

export function withPendingTracking(source: State, context: TrackingHold): State {
  const stale = context === 'refresh';
  if (!context || (source.episodeId && !stale)) return source;
  if (context === 'dates') {
    const trackingPrompt = 'Cycle dates changed. Reconnect to check your estimates.';
    return {
      ...source,
      ...withoutEstimates(source, trackingPrompt),
      suggestions: [],
      care: source.care
        .map((a) => ({ ...a, reason: trackingPrompt }))
        .sort((a, b) => a.title.localeCompare(b.title)),
    };
  }
  const hold = stale || (context === 'uncertain' && source.trackingStatus === 'cycle');
  const safe = (a: State['care'][number]) => a.pregnancySafe && a.trimestersAllowed.length === 3;
  const eligible = source.care.filter(safe);
  const care = hold
    ? eligible
        .map((a) => ({
          ...a,
          lastId: null,
          outcomeId: null,
          reason: stale
            ? 'Timing-based suggestions are paused until tracking is up to date.'
            : 'Timing-based suggestions are paused while your check-in syncs.',
        }))
        .sort((a, b) => a.title.localeCompare(b.title))
    : eligible;
  return {
    ...source,
    currentOrRecentPregnancy: true,
    pregnancyContext: stale ? 'uncertain' : context,
    care,
    suggestions: hold ? [] : source.suggestions.filter(safe),
    activeCare:
      source.activeCare && !care.some((a) => a.id === source.activeCare?.session.activity_id)
        ? { ...source.activeCare, eligible: false }
        : source.activeCare,
    ...(stale
      ? {
          currentSessionIds: [],
          prenatalEnabled: false,
          cycle: null,
          cycleEnabled: false,
          pregnancy: null,
          trackingPrompt: 'Tracking changed. Reconnect to check your settings.',
          reminders: [],
          remindersEnabled: false,
          reminderSchedule: { ...source.reminderSchedule, items: [], inFlight: [] },
        }
      : hold
        ? withoutEstimates(
            source,
            'Cycle estimates and period reminders are paused until your check-in syncs.',
          )
        : {}),
  };
}
export async function prepareWrites(owner: { scope: string; deviceId: string }, state: State) {
  const file = await draftsOnPhone();
  const pair = phone.pairing;
  if (!pair || pair.scope !== owner.scope || pair.deviceId !== owner.deviceId)
    throw new Error('Reconnect to the original account on this phone.');
  const queue = await file.open({ scope: owner.scope, endpoint: phone.origin }, pair.platform);
  const saved = queue.read().book;
  const urgent = state.safetyNotice;
  delivery.urgent(saved.alert || (!!urgent && urgent.id !== saved.read));
  try {
    const plan = await delivery.sync(
      owner.scope + '|' + owner.deviceId,
      state.reminderSchedule,
      await option('phoneReminders'),
      false,
      !state.remindersEnabled,
      !state.cycleEnabled || pendingEstimatePause(saved.items),
      queue.periodAlerts(owner.deviceId),
    );
    if (!plan?.confirmed || plan.revision !== state.reminderSchedule.revision)
      throw new Error('Reopen your space to check your reminders.');
    if (!__HERSPACE_DEV__ && state.setup) await updateAccess(queue, state, true);
    else await queue.configure();
    if (phone.pairing?.deviceId !== pair.deviceId || phone.suspended)
      throw new Error('Reopen your space to check your reminders.');
    return queue;
  } catch (e) {
    queue.close();
    throw e;
  }
}

export type RetryLog = {
  current?: { key: string; capture: Parameters<DraftQueue['append']>[0] };
};
export function useLog(
  state: EntryData,
  confirmed?: (reply: SavedLog) => void,
  formRetry?: RetryLog,
) {
  const request = useApi();
  const offlineOnly = useContext(OfflineOnly);
  const unlock = useContext(UnlockEntry);
  const localRetry = useRef<RetryLog['current']>(undefined);
  const retry = formRetry ?? localRetry;
  const queue = useContext(Drafts);
  const write = useWrite(state);
  const pendingId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!confirmed || !queue) return;
    const stop = queue.onConfirmed((reply) => {
      if (reply.receipt.clientEventId !== pendingId.current) return;
      pendingId.current = undefined;
      confirmed(reply);
    });
    return () => {
      pendingId.current = undefined;
      stop();
    };
  }, [confirmed, queue]);
  const saving = useRef<Promise<SavedLog | undefined> | null>(null);
  const save = async (payload: LogInput) => {
    if (!phone.installed) {
      return write<SavedLog>('logs', payload);
    }
    const pair = phone.pairing;
    if (!queue || !pair || (!offlineOnly && phone.suspended) || document.hidden)
      throw new Error('Unlock and reconnect before saving.');
    if (!__HERSPACE_DEV__ && 'fetal_kicks' in payload && !movementAllowed(state))
      throw new Error('Check your current tracking settings.');
    const key = JSON.stringify([
      pair.deviceId,
      pair.scope,
      pair.endpoint,
      state.episodeId,
      payload,
    ]);
    if (retry.current?.key !== key)
      retry.current = {
        key,
        capture: {
          payload,
          occurredAt: new Date().toISOString(),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          clientEventId: crypto.randomUUID(),
          episodeId: state.episodeId ?? null,
          origin: pair.platform,
        },
      };
    pendingId.current = retry.current.capture.clientEventId;
    await queue.append(retry.current.capture, async (book) => {
      const guard = await nativeDevice.privacy();
      if (
        !guard.active ||
        guard.locked ||
        document.hidden ||
        phone.pairing?.deviceId !== pair.deviceId ||
        pair.endpoint !== book.endpoint ||
        pair.scope !== book.scope
      )
        throw new Error('Unlock the original account on this phone.');
      if (__HERSPACE_DEV__ && phone.preview) return;
      if (permitted(book, pair, guard, Date.now(), state)) return;
      if (offlineOnly) throw new Error('Reconnect to verify your offline access.');
      const verifyScreen = async () => {
        const now = await nativeDevice.privacy();
        const current = phone.pairing;
        if (
          !now.active ||
          now.locked ||
          now.generation !== guard.generation ||
          phone.suspended ||
          document.hidden ||
          current?.deviceId !== pair.deviceId ||
          current.scope !== pair.scope ||
          current.endpoint !== pair.endpoint
        )
          throw new Error('Reopen this check-in on the original device.');
      };
      try {
        const deadline = AbortSignal.timeout(8000);
        const lookup = () => request('session', undefined, 'GET', {}, deadline);
        // Retry only the read on a dropped connection, within the original deadline.
        const status = await lookup().catch(async (error: unknown) => {
          if (
            !(
              error instanceof TypeError ||
              (error instanceof DOMException && error.name === 'NetworkError')
            ) ||
            deadline.aborted ||
            !navigator.onLine
          )
            throw error;
          await verifyScreen();
          return lookup();
        });
        const confirmed = confirmSession(status);
        if (
          !confirmed.authenticated ||
          confirmed.scope !== pair.scope ||
          confirmed.deviceId !== pair.deviceId
        )
          throw new Error();
        await verifyScreen();
      } catch (error) {
        if (
          !disconnected(error) ||
          !unlock ||
          !availableOffline(book, phone.pairing, guard, Date.now(), state)
        )
          throw new Error('Reconnect to verify this phone. The form is still here.');
        await verifyScreen();
        await unlock();
        const checked = await nativeDevice.privacy();
        if (
          document.hidden ||
          phone.suspended ||
          !permitted(book, phone.pairing, checked, Date.now(), state)
        )
          throw new Error('Unlock or reconnect and retry the entry.');
      }
    });
    retry.current = undefined;
    delivery.cue('save');
  };
  return (payload: LogInput) =>
    (saving.current ??= save(payload).finally(() => {
      saving.current = null;
    }));
}

export function useDraftSync(
  warn: (safety: Safety) => void,
  refresh: () => Promise<void>,
  connected: boolean,
) {
  const api = useApi();
  const queue = useContext(Drafts);
  const pending = usePending();
  const latest = useRef(warn);
  latest.current = warn;
  const sync = useCallback(async () => {
    const owner = api.owner;
    if (!queue || !owner || phone.suspended || !phone.paired) return;
    let changed = false;
    await queue.sync({
      async verify(signal) {
        const session = await api<{ authenticated: boolean; scope: string; deviceId: string }>(
          'session',
          undefined,
          'GET',
          {},
          signal,
        );
        if (
          !session.authenticated ||
          session.deviceId !== owner.deviceId ||
          session.scope !== owner.scope ||
          phone.suspended
        )
          throw new Error('Verify this phone again.');
        return { scope: session.scope, endpoint: phone.origin };
      },
      send(input, signal) {
        return api('logs', input, 'POST', { 'Idempotency-Key': input.clientEventId }, signal);
      },
      accepted(safety) {
        changed = true;
        latest.current(safety);
      },
    });
    if (changed && phone.paired && !phone.suspended) await refresh();
  }, [api, queue, refresh]);
  const attempt = useRef(0);
  const count = pending?.book.items.length;
  const status = pending?.status;
  useEffect(() => {
    if (!queue || !count) {
      attempt.current = 0;
      return;
    }
    if (status === 'review' || status === 'storage' || status === 'unverified') return;
    function retry() {
      attempt.current = 0;
      void sync();
    }
    window.addEventListener('online', retry);
    window.addEventListener('herspace-resume', retry);
    const timer =
      status === 'syncing' || status === 'stalled'
        ? undefined
        : window.setTimeout(
            () => {
              if (status === 'offline') attempt.current++;
              void sync();
            },
            status === 'offline' ? Math.min(60000, 3000 * 2 ** attempt.current) : 0,
          );
    return () => {
      clearTimeout(timer);
      window.removeEventListener('online', retry);
      window.removeEventListener('herspace-resume', retry);
    };
  }, [count, status, queue, sync]);
  useEffect(() => {
    const current = queue?.read().status;
    if (connected && (current === 'offline' || current === 'stalled')) void sync();
  }, [connected, queue, sync]);
  return useMemo(() => ({ sync, refresh }), [sync, refresh]);
}
