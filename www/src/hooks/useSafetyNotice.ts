import { Drafts } from '../native/drafts';
import { phone } from '../native/runtime';
import { useContext, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { guidance, strongerGuidance, type Guidance } from '../../../src/domain/safety-rules';
import { useApi, type State, type Safety } from '../api';
import { readSetting, saveSetting } from '../storage';

type Notice = { local?: Guidance; read?: string; revision?: number };
const key = (scope: string) => 'herspace-notice-' + scope;

function restore(scope: string): Notice {
  const item = readSetting(key(scope), true);
  if (!item) return {};
  const [open, read] = item.split(' ');
  return { local: open === '1' ? 'general' : undefined, read };
}

export function useSafetyNotice(data: State | undefined, refresh: () => Promise<void>) {
  const api = useApi();
  const queue = useContext(Drafts);
  const book = queue?.read().book;
  const scope = data ? (api.owner?.deviceId ?? data.profile.id) : undefined;
  const [notices, setNotices] = useState<Record<string, Notice>>({});
  const [saving, setSaving] = useState(false);
  const [error, reportError] = useState('');
  const [unavailable, storageFailed] = useState(false);
  const generation = useRef(0);
  const notice: Notice = scope
    ? (notices[scope] ??
      (phone.installed
        ? { local: book?.alert ? 'general' : undefined, read: book?.read }
        : restore(scope)))
    : {};
  const server = data?.safetyNotice;
  const unread = server && server.id !== notice.read ? server : undefined;
  const prior =
    __HERSPACE_DEV__ && data?.demo
      ? data.conversations.findLast((row) => row.safety_level === 'urgent')
      : undefined;
  const local = notice.local;
  const message = unread
    ? (guidance[strongerGuidance(local ?? 'general', unread.action)] ?? guidance.general)
    : local && local !== 'general'
      ? guidance[local]
      : prior && prior.id !== notice.read
        ? prior.reply_text
        : local
          ? guidance.general
          : undefined;
  useEffect(() => {
    if (!scope) return;
    if (phone.installed) {
      if (queue && (!!message !== book?.alert || notice.read !== book?.read))
        void queue.notice(!!message, notice.read).then(
          () => storageFailed(false),
          () => storageFailed(true),
        );
      return;
    }
    // Persist only an open bit and the opaque ID of the last acknowledged report.
    storageFailed(!saveSetting(key(scope), (message ? '1 ' : '0 ') + (notice.read ?? ''), true));
  }, [scope, message, notice.read, queue]);

  function warn(safety: Safety) {
    if (!scope || safety.level !== 'urgent') return;
    const revision = ++generation.current;
    const next = safety.guidance ?? 'general';
    flushSync(() =>
      setNotices((previous) => {
        const current = previous[scope] ?? notice;
        return {
          ...previous,
          [scope]: {
            ...current,
            revision,
            local: strongerGuidance(current.local ?? 'general', next),
          },
        };
      }),
    );
  }
  async function acknowledge() {
    if (!scope || saving) return;
    const turn = generation.current;
    reportError('');
    if (unread) {
      setSaving(true);
      try {
        const response = await api<{ id: string; read: boolean }>('safety/read', { id: unread.id });
        if (!response.read || response.id !== unread.id) throw new Error();
      } catch {
        reportError(
          'Couldn’t confirm that you read the latest guidance. Keep it open and try again when connected.',
        );
        await refresh();
        return;
      } finally {
        setSaving(false);
      }
    }
    if (turn === generation.current)
      setNotices((previous) => ({ ...previous, [scope]: { read: server?.id ?? prior?.id } }));
    if (unread) await refresh();
  }
  const status =
    error || (unavailable ? 'This device couldn’t store the alert. Keep this screen open.' : '');
  const revision = (notice.revision ?? 0) + ':' + (unread?.id ?? '');
  return { message, revision, acknowledge, warn, saving, status };
}
