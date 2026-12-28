import { Drafts } from '../native/drafts';
import { phone } from '../native/runtime';
import { useContext, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { urgentHelp } from '../../../src/domain/safety-rules';
import { useApi, type State, type Safety } from '../api';
import { readSetting, saveSetting } from '../storage';

type Notice = { local?: string; read?: string };
const key = (scope: string) => 'herspace-notice-' + scope;

function restore(scope: string): Notice {
  const item = readSetting(key(scope), true);
  if (!item) return {};
  const [open, read] = item.split(' ');
  return { local: open === '1' ? urgentHelp : undefined, read };
}

export function useSafetyNotice(data?: State) {
  const api = useApi();
  const queue = useContext(Drafts);
  const book = queue?.read().book;
  const scope = data ? (api.owner?.deviceId ?? data.profile.id) : undefined;
  const [notices, setNotices] = useState<Record<string, Notice>>({});
  const notice = scope
    ? (notices[scope] ??
      (phone.installed
        ? { local: book?.alert ? urgentHelp : undefined, read: book?.read }
        : restore(scope)))
    : {};
  const report = data?.conversations.findLast((entry) => entry.safety_level === 'urgent');
  const unread = report && report.id !== notice.read ? report : undefined;
  const message =
    notice.local && notice.local !== urgentHelp
      ? notice.local
      : (unread?.reply_text ?? notice.local);
  useEffect(() => {
    if (!scope) return;
    if (phone.installed) {
      if (queue && (!!message !== book?.alert || notice.read !== book?.read))
        void queue.notice(!!message, notice.read).catch(() => {});
      return;
    }
    // Persist only an open bit and the opaque ID of the last acknowledged report.
    saveSetting(key(scope), (message ? '1 ' : '0 ') + (notice.read ?? ''), true);
  }, [scope, message, notice.read, queue]);

  function warn(safety: Safety) {
    if (!scope || safety.level !== 'urgent') return;
    const local = safety.bannerBody || urgentHelp;
    flushSync(() => setNotices((previous) => ({ ...previous, [scope]: { ...notice, local } })));
  }
  function acknowledge() {
    if (!scope) return;
    setNotices((previous) => ({ ...previous, [scope]: { read: report?.id } }));
  }
  return { message, acknowledge, warn };
}
