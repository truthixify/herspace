import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { useApi, api, ApiFailure, type Safety, type State } from '../api';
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
import type { DraftFile, DraftQueue, LogInput } from './queue';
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
    (error instanceof DOMException && ['TimeoutError', 'NetworkError'].includes(error.name)) ||
    (error instanceof ApiFailure && [502, 503, 504].includes(error.status))
  );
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
  if (!scheduled || !state.setup || !phone.entryPolicy) return queue.configure();
  const guard = await nativeDevice.privacy();
  if (
    !valid() ||
    phone.suspended ||
    phone.pairing?.deviceId !== pair.deviceId ||
    !guard.active ||
    guard.locked
  )
    return;
  await queue.configure(
    recordWindow(pair, phone.entryPolicy ?? undefined, guard, state, Date.now(), book),
  );
}
export const Drafts = createContext<DraftQueue | undefined>(undefined);
export const RetrySync = createContext<(() => Promise<void>) | null>(null);
const ignore = () => () => {};
const none = () => undefined;
export function usePending() {
  const queue = useContext(Drafts);
  return useSyncExternalStore(queue?.subscribe ?? ignore, queue?.read ?? none);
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
    );
    if (!plan?.confirmed || plan.revision !== state.reminderSchedule.revision)
      throw new Error('Reopen your space to check your reminders.');
    if (!__HERSPACE_DEV__ && state.setup) {
      if (phone.entryPolicy === undefined) {
        const status = confirmSession(
          await api('session', undefined, 'GET', {}, AbortSignal.timeout(8000)),
        );
        if (
          !status.authenticated ||
          status.deviceId !== pair.deviceId ||
          status.scope !== pair.scope
        )
          throw new Error('Reconnect this phone.');
      }
      await updateAccess(queue, state, true);
    } else await queue.configure();
    if (phone.pairing?.deviceId !== pair.deviceId || phone.suspended)
      throw new Error('Reopen your space to check your reminders.');
    return queue;
  } catch (e) {
    queue.close();
    throw e;
  }
}

export function useLog(state: EntryData) {
  const request = useApi();
  const offlineOnly = useContext(OfflineOnly);
  const unlock = useContext(UnlockEntry);
  const retry = useRef<{ key: string; capture: Parameters<DraftQueue['append']>[0] } | undefined>(
    undefined,
  );
  const queue = useContext(Drafts);
  const write = useWrite(state);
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
      try {
        const confirmed = confirmSession(
          await request('session', undefined, 'GET', {}, AbortSignal.timeout(8000)),
        );
        if (
          !confirmed.authenticated ||
          confirmed.scope !== pair.scope ||
          confirmed.deviceId !== pair.deviceId ||
          phone.suspended ||
          document.hidden ||
          phone.pairing?.deviceId !== pair.deviceId
        )
          throw new Error();
      } catch (error) {
        if (
          !disconnected(error) ||
          !unlock ||
          !availableOffline(book, phone.pairing, guard, Date.now(), state)
        )
          throw new Error('Reconnect to verify this phone. The form is still here.');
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
  return sync;
}
