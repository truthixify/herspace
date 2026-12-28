import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { useApi, type Safety, type State } from '../api';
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
  const queue = await file.open({ scope: owner.scope, endpoint: phone.origin });
  const saved = queue.read().book;
  const urgent = state.safetyNotice;
  delivery.urgent(saved.alert || (!!urgent && urgent.id !== saved.read));
  await delivery
    .sync(
      owner.scope + '|' + owner.deviceId,
      state.reminderSchedule,
      await option('phoneReminders').catch(() => false),
      false,
      !state.remindersEnabled,
    )
    .catch(() => undefined);
  // An unavailable notification service cannot block urgent guidance or protected drafts.
  if (!phone.paired) throw new Error('Reopen your space to check your reminders.');
  return queue;
}

export function useLog(state: State) {
  const queue = useContext(Drafts);
  const write = useWrite(state);
  const saving = useRef<Promise<SavedLog | undefined> | null>(null);
  const save = async (payload: LogInput) => {
    if (!phone.installed) {
      return write<SavedLog>('logs', payload);
    }
    if (!queue || phone.platform === 'web' || !phone.paired || phone.suspended)
      throw new Error('Unlock and reconnect before saving.');
    await queue.append({
      payload,
      occurredAt: new Date().toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      clientEventId: crypto.randomUUID(),
      episodeId: state.episodeId ?? null,
      origin: phone.platform,
    });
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
      status === 'syncing'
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
    if (connected && queue?.read().status === 'offline') void sync();
  }, [connected, queue, sync]);
  return sync;
}
